// 启动期致命错误（M1b）：内核完整性漂移、全局账本损坏等。
// CLI 将这类错误映射为退出码 1；不写入 session/run/boot 事件。
export class StartupError extends Error {
  constructor(message, code = 'STARTUP_ERROR', details = {}) {
    super(message);
    this.name = 'StartupError';
    this.code = code;
    this.details = details;
  }
}
