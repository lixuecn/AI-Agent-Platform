import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** 由种子确定性地生成一张带渐变与条纹的 RGB PNG（mock 模式的模拟图片）。 */
export function mockPng(seed, size = 256) {
  const h = createHash('sha256').update(seed).digest();
  const [r0, g0, b0, r1, g1, b1] = h;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      const t = (x + y) / (2 * size);
      const stripe = ((x >> 4) + (y >> 4)) % 2 === 0 ? 1 : 0.85;
      row[1 + x * 3] = Math.round((r0 + (r1 - r0) * t) * stripe);
      row[2 + x * 3] = Math.round((g0 + (g1 - g0) * t) * stripe);
      row[3 + x * 3] = Math.round((b0 + (b1 - b0) * t) * stripe);
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 按文件头识别图片类型；不是 PNG / JPEG / WebP 时返回 null。 */
export function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return { mimeType: 'image/png', ext: 'png' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (
    buf.length >= 12 &&
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  )
    return { mimeType: 'image/webp', ext: 'webp' };
  return null;
}
