import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { HttpError } from '../http.mjs';

/** GET /artifacts/:file?exp=&sig=：校验短期签名后返回图片（REQ-003.02）。 */
export function createArtifactHandler({ artifacts }) {
  return async (req, res, file, query) => {
    const found = artifacts.resolve(file, query.get('exp'), query.get('sig'));
    // 签名错误、过期与文件不存在统一返回 404，不泄露文件是否存在
    if (!found) throw new HttpError(404, 'ARTIFACT_NOT_FOUND', '产物不存在或链接已过期');
    // 先打开文件再写响应头：签名校验与打开之间文件被清理时仍返回 404
    const stream = createReadStream(found.path);
    try {
      await new Promise((resolve, reject) => {
        stream.once('open', resolve);
        stream.once('error', reject);
      });
    } catch {
      throw new HttpError(404, 'ARTIFACT_NOT_FOUND', '产物不存在或链接已过期');
    }
    res.writeHead(200, {
      'content-type': found.mimeType,
      'content-length': found.size,
      'content-disposition': `inline; filename="${file}"`,
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      stream.destroy();
      return res.end();
    }
    try {
      await pipeline(stream, res);
    } catch {
      // 读取失败或客户端断开：响应头已发出，只能中断连接
      res.destroy();
    }
  };
}
