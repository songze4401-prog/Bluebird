/**
 * 云岫 Bluebird — 历史对话连接器（retrieval/connectors/conversation.js）
 *
 * 两条通道：
 * - 会话内通道：只索引当前会话，chunk scope 固定为本会话（默认）；
 * - 跨会话通道：按用户索引其历史会话，chunk scope 为 user，供
 *   search_past_messages 兜底。两条通道使用不同的 sourceId 前缀，
 *   互不覆盖。
 *
 * 检索只提供“更早对话原文”的证据通道，是否注入上下文仍由 Context Engine
 * 的历史选择/去重决定，不在这里改变对话轮次结构。
 */
const sessions = require('../../sessions');
const { createChunk, contentHashOf, sha256 } = require('../contract');
const { splitPlainText, detectLanguage, exactTerms } = require('../text');
const { textLength } = require('../../text-utils');

function collectConversationChunks(sessionId, { maxChunkChars, scope } = {}) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return { exists: false, empty: true, source: null, chunks: [] };

  const meta = sessions.getSession(id);
  if (!meta) return { exists: false, empty: true, source: null, chunks: [] };

  const messages = sessions.getMessages(id) || [];
  const selected = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) {
      continue;
    }
    if (typeof message.content !== 'string' || !message.content.trim()) continue;

    const parts = splitPlainText(message.content, maxChunkChars);
    if (!parts.length) continue;
    selected.push({ message, index, parts });
  }

  if (!selected.length) {
    return { exists: true, empty: true, source: null, chunks: [] };
  }

  const resolvedScope = scope || { visibility: 'session', sessions: [id] };
  const sourceId =
    resolvedScope.visibility === 'user' ? `conversation-user:${id}` : `conversation:${id}`;

  const sourceVersion = sha256(
    selected
      .map(entry => hashMessage(entry.message))
      .join('|') +
      '|' +
      textLength(messages.map(item => item.content || '').join(''))
  ).slice(0, 32);

  const chunks = [];
  for (const { message, index, parts } of selected) {
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      chunks.push(
        createChunk({
          sourceType: 'conversation',
          sourceId,
          content: part,
          title: meta.title || '会话历史',
          uri: `session://${id}`,
          locator: `message/${message.id}${parts.length > 1 ? `#p${partIndex + 1}` : ''}`,
          language: detectLanguage(part),
          mimeType: 'text/plain',
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
          validFrom: message.createdAt,
          status: 'active',
          sourceVersion,
          scope: resolvedScope,
          metadata: {
            messageId: message.id,
            role: message.role,
            messageIndex: index,
            sessionId: id,
            hasImage: message.attachments && message.attachments.length > 0,
            exactTerms: exactTerms(part, 16),
          },
        })
      );
    }
  }

  return {
    exists: true,
    empty: false,
    source: {
      id: sourceId,
      type: 'conversation',
      title: meta.title || '会话历史',
      uri: `session://${id}`,
      state: 'indexed',
      sourceVersion,
      contentHash: contentHashOf(chunks.map(chunk => chunk.content).join('\n')),
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      metadata: {
        messageCount: messages.length,
        chunkCount: chunks.length,
        scope: resolvedScope.visibility,
        sessionId: id,
      },
    },
    chunks,
  };
}

/**
 * 跨会话通道：取该用户最近的若干会话，逐个收集 chunk，scope 统一为用户级。
 * 只对会话内通道之外的会话建索引，避免与 collectConversationChunks 的同名 source 冲突。
 *
 * @param {string} userId 可信用户身份
 * @param {{excludeSessionId?: string, maxSessions?: number, maxChunkChars?: number}} options
 */
function collectUserConversationChunks(
  userId,
  { excludeSessionId = '', maxSessions = 50, maxChunkChars } = {}
) {
  const owner = typeof userId === 'string' ? userId.trim() : '';
  if (!owner) return { sessions: 0, chunks: [], items: [] };

  const excluded = typeof excludeSessionId === 'string' ? excludeSessionId.trim() : '';
  const metas = sessions
    .listSessions(owner)
    .filter(meta => meta.id !== excluded)
    .slice(0, Math.max(1, Math.min(200, Number(maxSessions) || 50)));

  const chunks = [];
  const items = [];

  for (const meta of metas) {
    const collected = collectConversationChunks(meta.id, {
      maxChunkChars,
      scope: { visibility: 'user', userId: owner },
    });
    if (!collected.exists || collected.empty) continue;
    items.push({ sessionId: meta.id, source: collected.source, chunks: collected.chunks });
    chunks.push(...collected.chunks);
  }

  return { sessions: metas.length, chunks, items };
}

function hashMessage(message) {
  return sha256(
    [message.id, message.createdAt, message.role, String(message.content || '')].join('|')
  ).slice(0, 24);
}

module.exports = { collectConversationChunks, collectUserConversationChunks };
