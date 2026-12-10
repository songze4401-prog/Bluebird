'use strict';

/**
 * 微信消息监控：getupdates 长轮询 -> 文本消息 -> onMessage。
 *
 * 只负责取消息与去重，不直接调用聊天接口——组合根注入 onMessage，
 * 便于单测用假 ilink 与假回调验证游标、去重、暂停与错误隔离。
 */

const DEFAULT_RETRY_MS = 3_000;
const DEFAULT_STALE_PAUSE_MS = 60 * 60 * 1000;
const RECENT_LIMIT = 200;
const STALE_TOKEN_RET = -14;

function createWechatMonitor({
  config,
  context,
  ilink,
  onMessage,
  logger = console,
  pollTimeoutMs = undefined,
  retryDelayMs = DEFAULT_RETRY_MS,
  stalePauseMs = DEFAULT_STALE_PAUSE_MS,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (!config || !context || !ilink) {
    throw new Error('wechat_monitor_deps_missing');
  }
  if (typeof onMessage !== 'function') {
    throw new Error('wechat_monitor_handler_missing');
  }

  let running = false;
  let pausedUntil = 0;
  let loopPromise = null;
  const recentIds = new Set();
  const recentOrder = [];

  function rememberMessageId(messageId) {
    recentIds.add(messageId);
    recentOrder.push(messageId);
    while (recentOrder.length > RECENT_LIMIT) {
      const evicted = recentOrder.shift();
      recentIds.delete(evicted);
    }
  }

  /** 执行一轮长轮询；独立导出，测试可直接调用而不用启动循环。 */
  async function tick() {
    const cfg = config.getConfig();
    const account = cfg.account;
    if (!account || !account.botToken) return { skipped: true, count: 0 };

    const result = await ilink.getUpdates({
      baseUrl: account.baseUrl || undefined,
      token: account.botToken,
      buffer: cfg.cursor,
      ...(pollTimeoutMs ? { timeoutMs: pollTimeoutMs } : {}),
    });

    if (
      result &&
      typeof result.get_updates_buf === 'string' &&
      result.get_updates_buf &&
      result.get_updates_buf !== cfg.cursor
    ) {
      config.saveCursor(result.get_updates_buf);
    }

    const messages = Array.isArray(result && result.msgs) ? result.msgs : [];
    for (const message of messages) {
      if (!message || ilink.isBotMessage(message)) continue;

      const messageId =
        message.message_id === undefined || message.message_id === null
          ? ''
          : String(message.message_id);
      if (messageId && recentIds.has(messageId)) continue;
      if (messageId) rememberMessageId(messageId);

      const text = ilink.extractText(message);
      const userId =
        typeof message.from_user_id === 'string' ? message.from_user_id.trim() : '';
      const contextToken =
        typeof message.context_token === 'string' ? message.context_token : '';
      // P1 只处理文本；媒体消息缺少文本时跳过，不阻塞后续消息。
      if (!userId || !text || !contextToken) continue;

      context.rememberInbound(userId, { contextToken, messageId, at: now() });

      try {
        await onMessage({ userId, text, contextToken, messageId, message });
      } catch (error) {
        logger.error(`[wechat] handle message failed: ${(error && error.message) || error}`);
      }
    }

    return { skipped: false, count: messages.length };
  }

  async function loop() {
    while (running) {
      if (pausedUntil && now() < pausedUntil) {
        await sleep(retryDelayMs);
        continue;
      }
      try {
        await tick();
      } catch (error) {
        if (error && error.ret === STALE_TOKEN_RET) {
          pausedUntil = now() + stalePauseMs;
          logger.warn(
            `[wechat] bot token stale; paused until ${new Date(pausedUntil).toISOString()}`
          );
        } else {
          logger.warn(`[wechat] poll failed: ${(error && error.message) || error}`);
        }
        await sleep(retryDelayMs);
      }
    }
  }

  function start() {
    if (running) return false;
    running = true;
    pausedUntil = 0;
    loopPromise = loop();
    if (loopPromise && typeof loopPromise.catch === 'function') {
      loopPromise.catch(error => {
        logger.error(`[wechat] monitor loop crashed: ${(error && error.message) || error}`);
      });
    }
    return true;
  }

  function stop() {
    running = false;
    loopPromise = null;
  }

  function status() {
    return {
      running,
      pausedUntil:
        pausedUntil && pausedUntil > now() ? new Date(pausedUntil).toISOString() : null,
    };
  }

  return { start, stop, status, tick };
}

module.exports = { createWechatMonitor, STALE_TOKEN_RET };
