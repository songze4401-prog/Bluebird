/**
 * 工具结果 → 模型消息体的转换（tool-result-message.js）。
 *
 * 未超限：原样序列化，行为与历史一致。
 * 超限：原文写进 tool-result-store，消息体换成 ref + 预览；模型用
 * read_tool_result 按 ref 分段读回。外置失败（结果过大或写盘失败）时
 * 退回原有的硬截断，保证不因存储问题中断本轮。
 */
'use strict';

const toolResultStore = require('./tool-result-store');
const { textLength, truncateText } = require('./text-utils');

// 回传给模型的工具结果体硬上限（防御工具自身返回巨型内容）。
const TOOL_RESULT_MAX = 4000;
// 外置结果回传给模型的预览长度（码点）。超限时模型先看预览，再按 ref 读全文。
const TOOL_RESULT_PREVIEW = 800;

/**
 * @param {unknown} result 工具 handler 的返回值
 * @param {{sessionId?: string, toolName?: string, callId?: string,
 *   storeOptions?: {dir?: string, now?: number}}} [options]
 * @returns {string} 写入 conversation 的 tool 消息内容
 */
function buildToolMessageContent(result, { sessionId, toolName, callId, storeOptions } = {}) {
  const serialized = JSON.stringify(result);
  const text = typeof serialized === 'string' ? serialized : '';

  if (textLength(text) <= TOOL_RESULT_MAX) return text;

  const saved = toolResultStore.saveToolResult(
    {
      toolName,
      callId,
      sessionId,
      text,
    },
    storeOptions
  );
  if (!saved.ok) {
    console.warn(`[agent] 工具结果外置失败（${saved.code}），退回截断：${saved.error}`);
    return truncateText(text, TOOL_RESULT_MAX);
  }

  return JSON.stringify({
    ok: Boolean(result && result.ok === true),
    code: 'result_externalized',
    ref: saved.ref,
    chars: saved.chars,
    bytes: saved.bytes,
    preview: truncateText(text, TOOL_RESULT_PREVIEW),
    hint: '原始结果过大，已外置保存。需要细节时调用 read_tool_result，用 ref 分段读取。',
  });
}

module.exports = {
  TOOL_RESULT_MAX,
  TOOL_RESULT_PREVIEW,
  buildToolMessageContent,
};
