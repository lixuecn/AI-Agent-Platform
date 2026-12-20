import { createInflate, crc32 } from 'node:zlib';
import sharp from 'sharp';
import { ToolError, ToolErrorCode } from '../errors';

// 只做一次性校验，不需要 libvips 的操作缓存（避免解码数据常驻内存）
sharp.cache(false);

/** 单边与总像素上限：防止异常尺寸的图片进入存储与下游处理。 */
export const IMAGE_MAX_SIDE = 8192;
export const IMAGE_MAX_PIXELS = 50_000_000;

type Size = { width: number; height: number };

function bad(reason: string): ToolError {
  return new ToolError(ToolErrorCode.TOOL_PROVIDER_ERROR, `图片服务返回的图片无效：${reason}`);
}

function checkSize(size: Size): Size {
  if (
    size.width < 1 ||
    size.height < 1 ||
    size.width > IMAGE_MAX_SIDE ||
    size.height > IMAGE_MAX_SIDE ||
    size.width * size.height > IMAGE_MAX_PIXELS
  )
    throw bad(`尺寸 ${size.width}x${size.height} 超出范围`);
  return size;
}

// ---------- PNG ----------

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 颜色类型 → [通道数, 允许的位深]（PNG 规范 11.2.2）。 */
const PNG_COLOR: Record<number, [number, number[]]> = {
  0: [1, [1, 2, 4, 8, 16]],
  2: [3, [8, 16]],
  3: [1, [1, 2, 4, 8]],
  4: [2, [8, 16]],
  6: [4, [8, 16]],
};
/** Adam7 各遍的起点与步长 [x0, y0, dx, dy]。 */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

/** 解压后应有的字节数：每行 1 字节滤波类型 + 像素数据。 */
function pngRawLength(w: number, h: number, bitsPerPixel: number, interlaced: boolean): number {
  const row = (width: number) => Math.ceil((width * bitsPerPixel) / 8) + 1;
  if (!interlaced) return h * row(w);
  let total = 0;
  for (const [x0, y0, dx, dy] of ADAM7) {
    const pw = Math.ceil((w - x0) / dx);
    const ph = Math.ceil((h - y0) / dy);
    if (pw > 0 && ph > 0) total += ph * row(pw);
  }
  return total;
}

/** 流式解压只计数，不在内存中保留像素；超过预期立即停止。 */
function inflatedLength(data: Buffer, limit: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const z = createInflate();
    let n = 0;
    z.on('data', (c: Buffer) => {
      n += c.length;
      if (n > limit) {
        z.destroy();
        reject(bad('PNG 图像数据超出声明尺寸'));
      }
    });
    z.on('end', () => resolve(n));
    z.on('error', () => reject(bad('PNG 图像数据损坏')));
    z.end(data);
  });
}

async function validatePng(b: Buffer): Promise<Size> {
  if (b.length < 8 || !b.subarray(0, 8).equals(PNG_SIGNATURE)) throw bad('PNG 文件头错误');
  let i = 8;
  let ihdr: Buffer | null = null;
  let plte = false;
  let ended = false;
  const idat: Buffer[] = [];
  while (i < b.length) {
    if (i + 12 > b.length) throw bad('PNG 数据不完整');
    const len = b.readUInt32BE(i);
    const type = b.toString('latin1', i + 4, i + 8);
    if (i + 12 + len > b.length) throw bad('PNG 数据不完整');
    const data = b.subarray(i + 8, i + 8 + len);
    if (crc32(b.subarray(i + 4, i + 8 + len)) >>> 0 !== b.readUInt32BE(i + 8 + len))
      throw bad(`PNG ${type} 块校验失败`);
    if (!ihdr && type !== 'IHDR') throw bad('PNG 缺少 IHDR');
    if (type === 'IHDR') {
      if (ihdr || len !== 13) throw bad('PNG IHDR 错误');
      ihdr = data;
    } else if (type === 'PLTE') plte = true;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      ended = true;
      i += 12 + len;
      break;
    }
    i += 12 + len;
  }
  if (!ihdr || !ended || i !== b.length) throw bad('PNG 数据不完整');
  const size = checkSize({ width: ihdr.readUInt32BE(0), height: ihdr.readUInt32BE(4) });
  const [depth, color, compression, filter, interlace] = [
    ihdr[8]!,
    ihdr[9]!,
    ihdr[10]!,
    ihdr[11]!,
    ihdr[12]!,
  ];
  const spec = PNG_COLOR[color];
  if (!spec || !spec[1].includes(depth) || compression !== 0 || filter !== 0 || interlace > 1)
    throw bad('PNG 头部参数不合法');
  if (color === 3 && !plte) throw bad('PNG 缺少调色板');
  const zdata = Buffer.concat(idat);
  if (zdata.length === 0) throw bad('PNG 缺少图像数据');
  const expected = pngRawLength(size.width, size.height, spec[0] * depth, interlace === 1);
  if ((await inflatedLength(zdata, expected)) !== expected) throw bad('PNG 图像数据不完整');
  return size;
}

// ---------- JPEG ----------

const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
/** 霍夫曼编码的帧需要 DHT；算术编码（C9 起）不需要。 */
const JPEG_HUFFMAN_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7]);

/** 按段遍历到首个扫描（SOS），要求帧头、量化表、霍夫曼表齐全且扫描后有熵编码数据。 */
function validateJpeg(b: Buffer): Size {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw bad('JPEG 文件头错误');
  if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) throw bad('JPEG 数据不完整');
  let i = 2;
  let size: Size | null = null;
  let components = 0;
  let huffman = false;
  let dqt = false;
  let dht = false;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) throw bad('JPEG 结构错误');
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1; // 填充字节
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xd8) throw bad('JPEG 缺少扫描数据');
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > b.length) throw bad('JPEG 段长度错误');
    if (JPEG_SOF.has(marker)) {
      if (size) throw bad('JPEG 帧头重复');
      components = len >= 8 ? b[i + 9]! : 0;
      if (components < 1 || components > 4 || len !== 8 + 3 * components)
        throw bad('JPEG 帧头错误');
      size = checkSize({ height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) });
      huffman = JPEG_HUFFMAN_SOF.has(marker);
    } else if (marker === 0xdb) dqt = true;
    else if (marker === 0xc4) dht = true;
    else if (marker === 0xda) {
      const ns = b[i + 4]!;
      if (!size) throw bad('JPEG 缺少帧头');
      if (ns < 1 || ns > components || len !== 6 + 2 * ns) throw bad('JPEG 扫描头错误');
      if (!dqt || (huffman && !dht)) throw bad('JPEG 缺少量化表或霍夫曼表');
      // 扫描头之后到 EOI 之前必须有熵编码数据
      if (b.length - 2 - (i + 2 + len) < 2) throw bad('JPEG 缺少扫描数据');
      return size;
    }
    i += 2 + len;
  }
  throw bad(size ? 'JPEG 缺少扫描数据' : 'JPEG 缺少帧头');
}

// ---------- WebP ----------

/** VP8（有损）关键帧头：帧标签 + 起始码 9d 01 2a + 尺寸；首分区必须完整（RFC 6386 9.1）。 */
function vp8Size(p: Buffer): Size {
  if (p.length < 10) throw bad('WebP VP8 数据不完整');
  const tag = p[0]! | (p[1]! << 8) | (p[2]! << 16);
  const partition = (tag >> 5) & 0x7ffff;
  if (tag & 1 || p[3] !== 0x9d || p[4] !== 0x01 || p[5] !== 0x2a) throw bad('WebP VP8 帧头错误');
  if (partition === 0 || 10 + partition > p.length) throw bad('WebP VP8 数据不完整');
  return { width: p.readUInt16LE(6) & 0x3fff, height: p.readUInt16LE(8) & 0x3fff };
}

/** VP8L（无损）：签名 0x2f + 14 位宽高，版本必须为 0，头部之后要有图像数据。 */
function vp8lSize(p: Buffer): Size {
  if (p.length < 6 || p[0] !== 0x2f) throw bad('WebP VP8L 头错误');
  const bits = p.readUInt32LE(1);
  if (bits >>> 29 !== 0) throw bad('WebP VP8L 版本错误');
  return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
}

function validateWebp(b: Buffer): Size {
  if (
    b.length < 20 ||
    b.toString('latin1', 0, 4) !== 'RIFF' ||
    b.toString('latin1', 8, 12) !== 'WEBP'
  )
    throw bad('WebP 文件头错误');
  const end = b.readUInt32LE(4) + 8;
  if (end > b.length || end < 20) throw bad('WebP 数据不完整');
  let i = 12;
  let canvas: Size | null = null;
  let image: Size | null = null;
  while (i + 8 <= end) {
    const fourcc = b.toString('latin1', i, i + 4);
    const len = b.readUInt32LE(i + 4);
    if (i + 8 + len > end) throw bad('WebP 块长度错误');
    const p = b.subarray(i + 8, i + 8 + len);
    if (i === 12 && fourcc === 'VP8X') {
      if (len < 10) throw bad('WebP VP8X 错误');
      if (p[0]! & 0x02) throw bad('不支持动图');
      canvas = { width: 1 + p.readUIntLE(4, 3), height: 1 + p.readUIntLE(7, 3) };
    } else if (fourcc === 'VP8 ' || fourcc === 'VP8L') {
      if (i !== 12 && !canvas) throw bad('WebP 结构错误');
      image = fourcc === 'VP8 ' ? vp8Size(p) : vp8lSize(p);
      break;
    } else if (i === 12) throw bad('WebP 结构错误');
    i += 8 + len + (len & 1);
  }
  if (!image) throw bad('WebP 缺少图像数据');
  if (canvas && (canvas.width !== image.width || canvas.height !== image.height))
    throw bad('WebP 画布与图像尺寸不一致');
  return checkSize(image);
}

/** 与 file-type 识别结果对应的 sharp 格式名。 */
const SHARP_FORMAT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
};

/**
 * 完整解码（R2 P2-01）：用 sharp（libvips）解码全部像素，任何解码警告都视为无效。
 * stats() 会顺序读取全部像素但不保留整幅位图，内存占用低；像素上限在解码前由结构校验和 limitInputPixels 双重限制。
 */
async function decodeFully(data: Buffer, mime: string, expected: Size): Promise<void> {
  let info: { format?: string; width?: number; height?: number; pages?: number };
  try {
    const img = sharp(data, {
      failOn: 'warning',
      limitInputPixels: IMAGE_MAX_PIXELS,
      sequentialRead: true,
      animated: false,
    });
    info = await img.metadata();
    await img.stats();
  } catch {
    throw bad('无法解码');
  }
  if (info.format !== SHARP_FORMAT[mime]) throw bad('格式与内容不符');
  if ((info.pages ?? 1) > 1) throw bad('不支持多帧图片');
  if (info.width !== expected.width || info.height !== expected.height)
    throw bad('解码尺寸与文件头不一致');
}

/**
 * 图片有效性校验（REQ-003.02）分两步：
 * 1. 结构校验（R1-03）：PNG 逐块校验 CRC 并核对解压字节数；JPEG 遍历段到扫描数据；WebP 校验 VP8/VP8L 位流头。
 *    成本低，并在解码前拒绝超出尺寸与像素上限的图片。
 * 2. 完整解码（R2 P2-01）：结构合法但像素数据无法解码的图片（非法滤波类型、空量化表等）同样拒绝。
 * 任一步失败都返回不可重试的 TOOL_PROVIDER_ERROR，图片不入库、不计费。
 */
export async function validateImage(data: Buffer, mime: string): Promise<Size> {
  let size: Size;
  if (mime === 'image/png') size = await validatePng(data);
  else if (mime === 'image/jpeg') size = validateJpeg(data);
  else if (mime === 'image/webp') size = validateWebp(data);
  else throw bad(`不支持的图片类型 ${mime}`);
  await decodeFully(data, mime, size);
  return size;
}
