/**
 * 结构化日志（JSON 行）。只记录方法、路径（不含 query，签名地址的 sig 不入日志）、状态、耗时与请求 ID；
 * 从不记录请求头、请求体或模型密钥（REQ-002）。
 */
export function createLogger(write = (line) => process.stdout.write(`${line}\n`)) {
  const emit = (level, msg, fields = {}) => {
    write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
  };
  return {
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  };
}

/** 错误只记录类型与经过清洗的消息，去掉可能夹带的 Bearer 值与 sk- 形式的密钥。 */
export function describeError(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    errorName: err instanceof Error ? err.name : typeof err,
    errorMessage: message
      .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .slice(0, 300),
  };
}
