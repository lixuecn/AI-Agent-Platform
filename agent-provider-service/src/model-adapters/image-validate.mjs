import { crc32, inflateSync } from 'node:zlib';
import { sniffImage } from './png.mjs';

/**
 * 图片完整性校验（零依赖）：识别类型后做结构校验，拒绝截断或损坏的图片（CR R2）。
 * - PNG：逐块校验 CRC、IHDR 合法、IDAT 解压后字节数与尺寸一致、存在 IEND；
 * - JPEG：遍历段结构，必须有 SOF（尺寸 > 0）、SOS 及其后的扫描数据与 EOI；
 * - WebP：RIFF 长度一致，VP8 / VP8L 位流头合法（VP8X 须带图像数据块）。
 * 尺寸上限 8192，像素上限 5000 万。返回 { mimeType, ext, width, height }，不合法时返回 null。
 */
export const MAX_DIMENSION = 8192;
export const MAX_PIXELS = 50_000_000;

const dimsOk = (w, h) =>
  w > 0 && h > 0 && w <= MAX_DIMENSION && h <= MAX_DIMENSION && w * h <= MAX_PIXELS;

function validatePng(buf) {
  let off = 8;
  let ihdr = null;
  const idat = [];
  let sawEnd = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (off + 12 + len > buf.length) return null;
    const crc = buf.readUInt32BE(off + 8 + len);
    if (crc32(buf.subarray(off + 4, off + 8 + len)) >>> 0 !== crc) return null;
    const data = buf.subarray(off + 8, off + 8 + len);
    if (!ihdr && type !== 'IHDR') return null;
    if (type === 'IHDR') {
      if (len !== 13 || ihdr) return null;
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        depth: data[8],
        color: data[9],
        interlace: data[12],
      };
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    off += 12 + len;
  }
  if (!ihdr || !sawEnd || idat.length === 0 || !dimsOk(ihdr.width, ihdr.height)) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.color];
  if (!channels || ![1, 2, 4, 8, 16].includes(ihdr.depth)) return null;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: 512 * 1024 * 1024 });
  } catch {
    return null;
  }
  if (ihdr.interlace === 0) {
    const rowBytes = 1 + Math.ceil((ihdr.width * channels * ihdr.depth) / 8);
    if (raw.length !== rowBytes * ihdr.height) return null;
    for (let y = 0; y < ihdr.height; y++) if (raw[y * rowBytes] > 4) return null; // 滤波类型 0–4
  } else if (raw.length === 0) return null;
  return { width: ihdr.width, height: ihdr.height };
}

function validateJpeg(buf) {
  let off = 2;
  let dims = null;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) return null;
    let marker = buf[off + 1];
    while (marker === 0xff && off + 2 < buf.length) marker = buf[++off + 1]; // 填充字节
    if (marker === 0xd9) return null; // EOI 出现在 SOS 之前
    if (marker >= 0xd0 && marker <= 0xd7) {
      off += 2;
      continue;
    }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > buf.length) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof) {
      if (len < 8) return null;
      dims = { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
    }
    if (marker === 0xda) {
      if (!dims || !dimsOk(dims.width, dims.height)) return null;
      const scanStart = off + 2 + len;
      const eoi = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
      // SOS 之后必须有扫描数据并以 EOI 结束
      if (eoi < scanStart + 2) return null;
      return dims;
    }
    off += 2 + len;
  }
  return null;
}

function vp8Dims(data) {
  // 帧头：3 字节帧标签（关键帧 bit0 = 0）+ 起始码 9d 01 2a + 14 位宽高
  if (data.length < 10 || (data[0] & 1) !== 0) return null;
  if (data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null;
  return { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff };
}

function vp8lDims(data) {
  if (data.length < 5 || data[0] !== 0x2f) return null;
  const bits = data.readUInt32LE(1);
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
}

function validateWebp(buf) {
  if (buf.readUInt32LE(4) + 8 !== buf.length) return null;
  let off = 12;
  let dims = null;
  while (off + 8 <= buf.length) {
    const type = buf.toString('latin1', off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    if (off + 8 + len > buf.length) return null;
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'VP8 ') dims = vp8Dims(data);
    else if (type === 'VP8L') dims = vp8lDims(data);
    if (type === 'VP8 ' || type === 'VP8L') break;
    off += 8 + len + (len % 2);
  }
  return dims && dimsOk(dims.width, dims.height) ? dims : null;
}

export function validateImage(buf) {
  const type = sniffImage(buf);
  if (!type) return null;
  let dims;
  try {
    dims =
      type.ext === 'png'
        ? validatePng(buf)
        : type.ext === 'jpg'
          ? validateJpeg(buf)
          : validateWebp(buf);
  } catch {
    return null;
  }
  return dims ? { ...type, ...dims } : null;
}
