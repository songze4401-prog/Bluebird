'use strict';

/* global Buffer */

const fs = require('fs');
const { CONFIG } = require('./config');
const { VideoError } = require('./errors');
const { createChatCompletion, classifyError } = require('../model-adapter');

/**
 * 视觉分析：把一批帧交给 Bluebird 模型网关，产出结构化事件。
 *
 * 关键点是「不自己造模型客户端」：
 * - SSRF 防护、密钥脱敏、Provider 闸门、超时、usage 记账全部由 model-adapter 负责；
 * - 这里只做三件网关不该管的事：拼时间戳提示词、解析结构化 JSON、对瞬态错误退避重试。
 *
 * 模型返回的内容形状不假设是字符串：部分 OpenAI 兼容实现返回 content 数组，
 * 直接 String() 会得到 "[object Object]"（原 llm.js 的真实缺陷）。
 */

const SYSTEM_PROMPT = [
  '你是一个视频画面分析器。用户会给你一批按时间顺序排列的视频帧，以及每帧对应的时间点（秒）。',
  '请只根据画面可见内容，输出这批帧覆盖时间段内发生的事件。',
  '严格只返回一个 JSON 对象，不要 markdown 代码块，不要解释文字。格式：',
  '{"events":[{"start":12.5,"end":18.0,"text":"某人拿起桌上的杯子","confidence":0.8}]}',
  '要求：',
  '1. start/end 使用视频绝对时间（秒），必须落在本批帧的时间范围内；',
  '2. text 是中文短句，不超过 40 字，只描述画面能确认的事实，不推测动机；',
  '3. confidence 是 0 到 1 的数字，看不清的细节降低置信度；',
  '4. 若这批帧没有可描述的事件，返回 {"events":[]}；',
  '5. 不要输出任何 JSON 之外的字符。',
].join('\n');

const TRANSIENT_KINDS = new Set(['rate_limit', 'timeout', 'connection', 'server']);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 从模型 content 中提取纯文本：字符串直接用，数组拼 text 分片。 */
function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

/** 去掉代码块包裹并截取第一个 JSON 对象；解析失败返回 null。 */
function parseModelJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const withoutFence = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  const start = withoutFence.indexOf('{');
  const end = withoutFence.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(withoutFence.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

function toNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * 规范化事件列表：字段裁剪、时间范围收敛、去掉空文本。
 * 返回的条目只含 {start,end,text,confidence}，不含任何模型原始字段。
 */
function normalizeEvents(input, { durationSec = null, maxEvents = 12 } = {}) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  const limit = durationSec && durationSec > 0 ? durationSec : null;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const start = toNumber(item.start);
    const end = toNumber(item.end);
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (start === null || end === null || !text) continue;

    let from = Math.max(0, Math.min(start, end));
    let to = Math.max(start, end);
    if (limit !== null) {
      from = Math.min(from, limit);
      to = Math.min(to, limit);
    }
    if (to <= from) continue;

    const confidence = toNumber(item.confidence);
    out.push({
      start: Number(from.toFixed(3)),
      end: Number(to.toFixed(3)),
      text: text.slice(0, 240),
      confidence: confidence === null ? null : Math.max(0, Math.min(1, confidence)),
    });
    if (out.length >= maxEvents) break;
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

function frameDataUrl(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    if (!buf.length) throw new Error('empty');
    return `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch (error) {
    throw new VideoError(
      'video_frame_unreadable',
      '抽帧结果不可读',
      500,
      (error && error.code) || ''
    );
  }
}

function buildMessages(frames) {
  const timeline = frames
    .map((frame, index) => `第 ${index + 1} 帧：${frame.atSec} 秒`)
    .join('\n');
  const content = [
    { type: 'text', text: `本批共 ${frames.length} 帧。帧与时间点对应关系：\n${timeline}` },
  ];
  for (const frame of frames) {
    content.push({ type: 'image_url', image_url: { url: frameDataUrl(frame.path) } });
  }
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content },
  ];
}

/**
 * 分析一批帧。
 *
 * @returns {{events:Array, model:string|null, usage:object|null}}
 * @throws {VideoError} video_model_failed / video_model_invalid_json / video_cancelled
 */
async function analyzeFrames({
  frames = [],
  providerId = null,
  modelId = null,
  durationSec = null,
  signal = null,
  retries = CONFIG.modelRetries,
  timeoutMs = CONFIG.modelTimeoutMs,
  maxTokens = CONFIG.modelMaxTokens,
  maxEvents = CONFIG.maxEventsPerBatch,
  request = createChatCompletion,
  wait = sleep,
} = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new VideoError('video_no_frames', '没有可分析的帧', 400);
  }

  const messages = buildMessages(frames);
  let attempt = 0;

  // 只对瞬态失败重试；参数错误、能力不支持、鉴权失败重试不会有不同结果。
  for (;;) {
    if (signal && signal.aborted) {
      throw new VideoError('video_cancelled', '任务已取消', 499);
    }

    try {
      const completion = await request({
        providerId,
        modelId,
        messages,
        wantVision: true,
        temperature: 0.2,
        maxTokens,
        timeout: timeoutMs,
        monitoringKind: 'video_frame',
        signal,
      });

      const choice = completion && completion.choices && completion.choices[0];
      const message = choice && choice.message ? choice.message : null;
      const text = extractText(message ? message.content : '');
      const payload = parseModelJson(text);

      if (!payload) {
        throw new VideoError(
          'video_model_invalid_json',
          '模型未返回可解析的结构化结果',
          502,
          text.slice(0, 200)
        );
      }

      const rawEvents = Array.isArray(payload)
        ? payload
        : Array.isArray(payload.events)
          ? payload.events
          : null;
      if (!rawEvents) {
        throw new VideoError(
          'video_model_invalid_json',
          '模型结果缺少 events 数组',
          502,
          text.slice(0, 200)
        );
      }

      return {
        events: normalizeEvents(rawEvents, { durationSec, maxEvents }),
        model: (completion && completion.model) || modelId || null,
        usage: (completion && completion.usage) || null,
      };
    } catch (error) {
      if (error instanceof VideoError) throw error;
      if (signal && signal.aborted) {
        throw new VideoError('video_cancelled', '任务已取消', 499);
      }

      const classified = classifyError(error);
      const transient = TRANSIENT_KINDS.has(classified.code);
      if (!transient || attempt >= retries) {
        throw new VideoError(
          'video_model_failed',
          '视觉模型调用失败',
          502,
          `${classified.code}:${classified.error}`.slice(0, 300)
        );
      }

      attempt += 1;
      const backoff = Math.min(8000, 800 * 2 ** (attempt - 1));
      await wait(backoff + Math.floor(Math.random() * 300));
    }
  }
}

module.exports = {
  SYSTEM_PROMPT,
  TRANSIENT_KINDS,
  extractText,
  parseModelJson,
  normalizeEvents,
  buildMessages,
  analyzeFrames,
};
