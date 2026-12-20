import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const FILE_RE = /^[0-9a-f-]{36}\.(png|jpg|webp)$/;

/**
 * publicBaseUrl 为函数：默认前缀要等服务监听后才知道实际端口。
 *
 * 产物存储：文件保存在 DATA_DIR/artifacts（持久卷），下载地址为短期 HMAC 签名 URL（REQ-003.02）。
 * 签名只授权读取单个文件，与平台访问 Token、模型 Key 无关。
 */
export function createArtifactStore({ dataDir, secret, publicBaseUrl, ttlSeconds }) {
  const dir = path.join(dataDir, 'artifacts');
  mkdirSync(dir, { recursive: true });
  const sign = (file, exp) =>
    createHmac('sha256', secret).update(`${file}.${exp}`).digest('base64url');

  return {
    save(data, ext) {
      const file = `${randomUUID()}.${ext}`;
      writeFileSync(path.join(dir, file), data, { mode: 0o600 });
      return { file, size: data.length, mimeType: MIME_BY_EXT[ext] };
    },
    signedUrl(file, nowMs = Date.now()) {
      const exp = Math.floor(nowMs / 1000) + ttlSeconds;
      return `${publicBaseUrl()}/artifacts/${file}?exp=${exp}&sig=${sign(file, exp)}`;
    },
    /** 校验签名与有效期；通过时返回文件路径与类型，否则 null。 */
    resolve(file, exp, sig, nowMs = Date.now()) {
      if (!FILE_RE.test(file) || !/^\d{1,12}$/.test(exp ?? '') || typeof sig !== 'string')
        return null;
      if (Number(exp) * 1000 < nowMs) return null;
      const expected = Buffer.from(sign(file, exp));
      const given = Buffer.from(sig);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      const full = path.join(dir, file);
      try {
        const st = statSync(full);
        return { path: full, size: st.size, mimeType: MIME_BY_EXT[file.split('.').pop()] };
      } catch {
        return null;
      }
    },
    remove(file) {
      if (FILE_RE.test(file)) rmSync(path.join(dir, file), { force: true });
    },
  };
}
