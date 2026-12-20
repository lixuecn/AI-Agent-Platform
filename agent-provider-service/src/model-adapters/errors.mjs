/** 模型调用错误：code 进入协议错误结构，message 面向平台与用户，不含供应商原始响应或密钥。 */
export class ModelError extends Error {
  constructor(code, message, retryable) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}
