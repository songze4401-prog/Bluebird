/* global module */
/**
 * 办公文件生成（阶段 5）领域错误。
 *
 * 为什么这里单独定义而不复用 `server/agents/errors.js` 的 AgentError：
 * `server/office/` 是 5A 的独立底座（规格 → 渲染器 → 文件存储 → 清单），
 * 它不依赖任务/Runtime/Agent 任何模块，5B 的工具与路由都从上层装配它。
 * 若在这里 require agents/errors，就把「文件生成」绑到了任务栈上，也让
 * office 成为 agents 的兄弟依赖（分层方向是 transport → service → domain，
 * 不是 domain 之间互拉）。
 *
 * 字段形状与 AgentError 完全一致（code / message / status / details），
 * 5B 的 HTTP 映射与既有 `{ error, code }` 错误契约可以直接复用，不需要翻译层。
 */
class OfficeError extends Error {
  constructor(code, message, status = 400, details = null) {
    super(message || code);
    this.name = 'OfficeError';
    this.code = code;
    this.status = status;
    this.details = details && typeof details === 'object' ? details : null;
  }
}

function isOfficeError(error) {
  return error instanceof OfficeError;
}

module.exports = {
  OfficeError,
  isOfficeError,
};
