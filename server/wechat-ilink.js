'use strict';

/**
 * 微信 iLink 通道协议（P1）。
 *
 * 这套协议由腾讯官方 `@tencent-weixin/openclaw-weixin` 插件使用：
 * - 扫码登录：ilink/bot/get_bot_qrcode + ilink/bot/get_qrcode_status
 * - 长轮询收消息：ilink/bot/getupdates
 * - 发送消息：ilink/bot/sendmessage（必须回传入站消息的 context_token）
 *
 * 本模块只做协议与报文构造，不读写业务存储；便于单测注入 fetch。
 */

const crypto = require('crypto');

const BASE_URL = 'https://ilinkai.weixin.qq.com';
const APP_ID = 'bot';
const APP_VERSION = '2.4.10';
// 0x00MMNNPP：2.4.10 -> (2<<16) | (4<<8) | 10
const CLIENT_VERSION = (2 << 16) | (4 << 8) | 10;
const BOT_AGENT = 'Bluebird';
const DEFAULT_BOT_TYPE = '3';
const DEFAULT_TIMEOUT_MS = 15_000;
const LONG_POLL_TIMEOUT_MS = 35_000;

const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;
const MESSAGE_ITEM_TEXT = 1;

class WechatIlinkError extends Error {
  constructor(code, message, status = 0, ret = null) {
    super(message || code);
    this.name = 'WechatIlinkError';
    this.code = code;
    this.status = status;
    this.ret = ret;
  }
}

function ensureTrailingSlash(value) {
  const text = String(value || BASE_URL);
  return text.endsWith('/') ? text : `${text}/`;
}

/** X-WECHAT-UIN：随机 uint32 -> 十进制字符串 -> base64。 */
function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf8').toString('base64');
}

/** 所有请求共用的 iLink 头；token 只在校验通过后携带。 */
function buildHeaders(token = '', { uin = null } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': uin || randomWechatUin(),
    'iLink-App-Id': APP_ID,
    'iLink-App-ClientVersion': String(CLIENT_VERSION),
  };
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (trimmed) headers.Authorization = `Bearer ${trimmed}`;
  return headers;
}

/** 每个请求都带的通道元信息；bot_agent 只用于观测，不参与鉴权。 */
function buildBaseInfo() {
  return { channel_version: APP_VERSION, bot_agent: BOT_AGENT };
}

async function requestJson({
  baseUrl = BASE_URL,
  endpoint,
  method = 'POST',
  token = '',
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = global.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new WechatIlinkError('wechat_fetch_unavailable', '当前运行环境不支持 fetch');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = new URL(endpoint, ensureTrailingSlash(baseUrl));
    const response = await fetchImpl(url.toString(), {
      method,
      headers: buildHeaders(token),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });

    const text = await response.text();
    if (!response.ok) {
      throw new WechatIlinkError(
        'wechat_http_error',
        `微信接口返回 ${response.status}`,
        response.status
      );
    }

    let payload = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new WechatIlinkError('wechat_bad_response', '微信接口返回了非 JSON 内容', response.status);
      }
    }

    if (payload && typeof payload.ret === 'number' && payload.ret !== 0) {
      throw new WechatIlinkError(
        'wechat_api_error',
        `微信接口返回 ret=${payload.ret}${payload.errmsg ? ` ${payload.errmsg}` : ''}`,
        response.status,
        payload.ret
      );
    }

    return payload;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new WechatIlinkError('wechat_timeout', '微信接口请求超时');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 校验二维码响应，缺字段时直接报协议错误。 */
function parseQrCodePayload(payload) {
  const qrcode = payload && typeof payload.qrcode === 'string' ? payload.qrcode.trim() : '';
  const url =
    payload && typeof payload.qrcode_img_content === 'string'
      ? payload.qrcode_img_content.trim()
      : '';
  if (!qrcode || !url) {
    throw new WechatIlinkError('wechat_qr_invalid', '微信没有返回有效二维码');
  }
  return { qrcode, url };
}

async function fetchQrCode({
  baseUrl = BASE_URL,
  botType = DEFAULT_BOT_TYPE,
  localTokenList = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = global.fetch,
} = {}) {
  const payload = await requestJson({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: { local_token_list: Array.isArray(localTokenList) ? localTokenList.slice(0, 10) : [] },
    timeoutMs,
    fetchImpl,
  });
  return parseQrCodePayload(payload);
}

/**
 * 轮询扫码状态。客户端超时视为 wait（长轮询正常控制流）；
 * 其他网络错误交给调用方重试。
 */
async function pollQrStatus({
  baseUrl = BASE_URL,
  qrcode,
  verifyCode = '',
  timeoutMs = LONG_POLL_TIMEOUT_MS,
  fetchImpl = global.fetch,
} = {}) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode || '')}`;
  const code = typeof verifyCode === 'string' ? verifyCode.trim() : '';
  if (code) endpoint += `&verify_code=${encodeURIComponent(code)}`;

  try {
    return await requestJson({ baseUrl, endpoint, method: 'GET', timeoutMs, fetchImpl });
  } catch (error) {
    if (error && error.code === 'wechat_timeout') return { status: 'wait' };
    throw error;
  }
}

/** 长轮询收消息；客户端超时返回空批，调用方继续下一轮。 */
async function getUpdates({
  baseUrl = BASE_URL,
  token,
  buffer = '',
  timeoutMs = LONG_POLL_TIMEOUT_MS,
  fetchImpl = global.fetch,
} = {}) {
  try {
    return await requestJson({
      baseUrl,
      endpoint: 'ilink/bot/getupdates',
      token,
      timeoutMs,
      fetchImpl,
      body: { get_updates_buf: buffer || '', base_info: buildBaseInfo() },
    });
  } catch (error) {
    if (error && error.code === 'wechat_timeout') {
      return { ret: 0, msgs: [], get_updates_buf: buffer || '' };
    }
    throw error;
  }
}

function isBotMessage(message) {
  return Boolean(message) && message.message_type === MESSAGE_TYPE_BOT;
}

/** 只取文本项；媒体消息在 P1 先返回空串，由上层决定提示文案。 */
function extractText(message) {
  if (!message || isBotMessage(message)) return '';
  const items = Array.isArray(message.item_list) ? message.item_list : [];
  for (const item of items) {
    if (
      item &&
      item.type === MESSAGE_ITEM_TEXT &&
      item.text_item &&
      typeof item.text_item.text === 'string'
    ) {
      return item.text_item.text.trim();
    }
  }
  return '';
}

/** 构造出站文本报文；context_token 必须带回，否则超过窗口会被服务端丢弃。 */
function buildSendTextBody({ to, text, contextToken = '', clientId = null } = {}) {
  return {
    msg: {
      from_user_id: '',
      to_user_id: String(to || ''),
      client_id: clientId || crypto.randomUUID(),
      message_type: MESSAGE_TYPE_BOT,
      message_state: MESSAGE_STATE_FINISH,
      item_list: [{ type: MESSAGE_ITEM_TEXT, text_item: { text: String(text || '') } }],
      ...(contextToken ? { context_token: contextToken } : {}),
    },
    base_info: buildBaseInfo(),
  };
}

async function sendText({
  baseUrl = BASE_URL,
  token,
  to,
  text,
  contextToken = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = global.fetch,
} = {}) {
  const payload = await requestJson({
    baseUrl,
    endpoint: 'ilink/bot/sendmessage',
    token,
    timeoutMs,
    fetchImpl,
    body: buildSendTextBody({ to, text, contextToken }),
  });
  const id =
    (payload && payload.message_id) ||
    (payload && payload.msg && payload.msg.message_id) ||
    null;
  return { messageId: id === null || id === undefined ? null : String(id) };
}

/**
 * 按字符数切分长文本（优先在换行处断开）。
 * 微信单条文本有字节上限，中文按 500 字切分留足余量。
 */
function splitText(text, maxChars = 500) {
  const content = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!content) return [];
  const chars = Array.from(content);
  if (chars.length <= maxChars) return [content];

  const chunks = [];
  let rest = chars;
  while (rest.length > maxChars) {
    let slice = rest.slice(0, maxChars);
    let cut = -1;
    for (let i = slice.length - 1; i >= Math.floor(maxChars / 2); i--) {
      if (slice[i] === '\n') {
        cut = i;
        break;
      }
    }
    if (cut < 0) cut = maxChars - 1;
    const piece = slice.slice(0, cut + 1).join('').trim();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut + 1);
  }
  const tail = rest.join('').trim();
  if (tail) chunks.push(tail);
  return chunks;
}

module.exports = {
  BASE_URL,
  APP_ID,
  APP_VERSION,
  CLIENT_VERSION,
  BOT_AGENT,
  DEFAULT_BOT_TYPE,
  DEFAULT_TIMEOUT_MS,
  LONG_POLL_TIMEOUT_MS,
  WechatIlinkError,
  buildHeaders,
  buildBaseInfo,
  buildSendTextBody,
  parseQrCodePayload,
  fetchQrCode,
  pollQrStatus,
  getUpdates,
  isBotMessage,
  extractText,
  sendText,
  splitText,
};
