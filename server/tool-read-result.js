/**
 * 读取被外置的工具结果（只读）。
 *
 * 当工具结果超过 agent-runtime 的内联上限时，原文会写进 tool-result-store，
 * 回传给模型的只有 ref 与预览。模型需要细节时用这个工具按 ref 分段读取，
 * 不需要重跑原工具。
 *
 * 安全边界：ref 只接受 64 位十六进制摘要，由存储层强校验；本工具不做
 * 任何路径拼接，避免越权读取。
 */
const store = require('./tool-result-store');
const { TOOL_RESULT_MAX } = require('./tool-result-message');
const { textLength } = require('./text-utils');

// 读回的片段会再次经过工具结果的内联判定。留出 JSON 包装与转义的余量，
// 并逐次收缩本次读取长度，避免「读回的结果又被外置」的循环。
const INLINE_RESERVE = 256;
const MIN_READ_CHARS = 200;

function readFittingInline(args, options) {
  let limit = args.limit;
  for (;;) {
    const read = store.readToolResult({ ...args, limit }, options);
    if (!read.ok) return read;
    if (textLength(JSON.stringify(read)) <= TOOL_RESULT_MAX - INLINE_RESERVE) return read;
    if (limit <= MIN_READ_CHARS) return read;
    limit = Math.max(MIN_READ_CHARS, Math.floor(limit * 0.7));
  }
}

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数必须是 JSON 对象' };
  }
  const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
  if (!ref) return { ok: false, error: '缺少必填参数 ref' };

  const offset = args.offset === undefined ? 0 : Number(args.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    return { ok: false, error: 'offset 必须是非负整数' };
  }

  const limit = args.limit === undefined ? store.READ_DEFAULT_CHARS : Number(args.limit);
  if (!Number.isInteger(limit) || limit <= 0) {
    return { ok: false, error: 'limit 必须是正整数' };
  }

  return { ok: true, args: { ref, offset, limit } };
}

const definition = Object.freeze({
  name: 'read_tool_result',
  description:
    '读取被外置保存的完整工具结果。当某个工具返回的结果过大时，你会收到 ' +
    'code=result_externalized、ref 和一段预览；原文已保存在服务端，用本工具按 ref 分段读取。' +
    '结果未读完时返回 nextOffset，用它作为下一次的 offset 继续。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      ref: Object.freeze({
        type: 'string',
        description: '外置结果引用（工具结果里返回的 64 位十六进制 ref）',
      }),
      offset: Object.freeze({
        type: 'integer',
        description: '从第几个字符开始读（按 Unicode 码点计），默认 0',
      }),
      limit: Object.freeze({
        type: 'integer',
        description: `本次最多读取多少字符，默认 ${store.READ_DEFAULT_CHARS}，上限 ${store.READ_MAX_CHARS}`,
      }),
    }),
    required: Object.freeze(['ref']),
  }),
  timeoutMs: 3000,
  readOnly: true,
  risk: 'read',
  validate,
  handler(args) {
    const checked = validate(args);
    if (!checked.ok) {
      return { ok: false, code: 'invalid_args', error: checked.error };
    }
    return readFittingInline(checked.args);
  },
});

module.exports = { definition, validate, readFittingInline };
