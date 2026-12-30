/* global Buffer, process */
/**
 * 通话回合端点（P1）：策略覆盖、响应形状、模型缺失、ASR 上传。
 * 回合管线用桩注入，验证的是本端点的编排与边界，不是模型本身。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-call-turn-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const { createCallRouter } = require('../server/routes/call');
const { CALL_TOOL_NAMES } = require('../server/call-prompt');
const { resolveTurnSettings } = require('../server/kernel/turn-runner');

const state = {
  turnPolicy: null,
  turnPath: null,
  voiceCalls: 0,
  voiceUpdates: [],
  asrCalls: 0,
};

const ctx = {
  sessionId: 's1',
  clientMessageId: null,
  idemFingerprint: 'fp',
  requestId: 'req1',
  providerId: 'p-qwen',
  modelId: 'Qwen',
  userText: '帮我查天气',
};

const idempotency = {
  check: () => ({ state: 'new' }),
  begin: () => ({ settle: () => {}, reject: () => {} }),
  complete: () => {},
};

const tasks = {
  listTasksScoped: () => [
    {
      taskId: 't1',
      status: 'running',
      goal: '查明天天气',
      createdAt: new Date().toISOString(),
      checkpoint: { round: 1 },
    },
  ],
};

const voiceConfig = {
  shouldSpeak: () => true,
  getConfig: () => ({ apiKey: 'k' }),
};

const voiceTts = {
  synthesize: async () => {
    state.voiceCalls += 1;
    return { url: '/voice/audio/x.wav', cached: false };
  },
};

const voiceAsr = {
  MAX_BYTES: 10 * 1024 * 1024,
  transcribe: async () => {
    state.asrCalls += 1;
    return { text: '帮我查天气' };
  },
};

const deps = {
  requireAuth: (req, res, next) => next(),
  auditAction: () => {},
  resolveCallModel: () => ({ providerId: 'p-qwen', modelId: 'Qwen' }),
  prepareChatRequest: async () => ({ ctx }),
  getAgentPolicy: () => ({ autonomy: { autoRunLowRisk: false } }),
  prepareTurn: (input, { path }) => {
    state.turnPolicy = input.agentPolicy;
    state.turnPath = path;
    return {
      ctx: input,
      agentOn: true,
      agentToolsSupported: true,
      agentGate: { reason: 'ok' },
      settings: { temperature: 0.4 },
    };
  },
  executeTurn: async () => ({
    rawReply: '好，我去查。',
    toolSteps: [{ name: 'delegate_to_bot', ok: true }],
    upstreamModel: 'qwen-upstream',
  }),
  sanitizeReply: (_, reply) => reply,
  completeChatTurn: () => ({
    reply: '好，我去查。',
    replies: [{ id: 'm2', text: '好，我去查。' }],
    persisted: true,
  }),
  updateMessageVoice: (sessionId, messageId, voice) => {
    state.voiceUpdates.push({ sessionId, messageId, voice });
    return { ok: true };
  },
  idempotency,
  tasks,
  voiceConfig,
  voiceTts,
  voiceAsr,
  classifyError: error => ({
    status: error.status || 500,
    error: error.message,
    code: error.code || 'call_failed',
  }),
};

let server;
let base;

function multipartBody(bytes) {
  const boundary = '----call-test';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="a.wav"\r\n` +
      'Content-Type: audio/wav\r\n\r\n'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { boundary, body: Buffer.concat([head, bytes, tail]) };
}

test.before(async () => {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/call', createCallRouter(deps));
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
});

test('通话回合：策略固定 6 个工具、路径为 call、回复与语音一起返回', async () => {
  const res = await fetch(`${base}/call/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', callId: 'c1', text: '帮我查天气' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.reply, '好，我去查。');
  assert.equal(body.voice.url, '/voice/audio/x.wav');
  assert.equal(body.tasks[0].taskId, 't1');
  assert.equal(state.turnPath, 'call');
  assert.deepEqual([...state.turnPolicy.tools.allowedTools].sort(), [...CALL_TOOL_NAMES].sort());
  assert.equal(state.turnPolicy.tools.maxToolCalls, 3);
  assert.equal(state.turnPolicy.autonomy.autoRunLowRisk, false);
  assert.equal(state.voiceCalls, 1);
  assert.equal(state.voiceUpdates[0].messageId, 'm2');
});

test('缺少文本 / 没有可用工具模型分别 400 / 409', async () => {
  const missing = await fetch(`${base}/call/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1' }),
  });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'call_text_required');

  const noModel = createCallRouter({ ...deps, resolveCallModel: () => null });
  const app = express();
  app.use(express.json());
  app.use('/call', noModel);
  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/call/turn`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', text: '你好' }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'call_model_unavailable');
  await new Promise(resolve => srv.close(resolve));
});

test('ASR：multipart 上传返回识别文本，不写会话', async () => {
  const { boundary, body } = multipartBody(Buffer.from('wav-bytes'));
  const res = await fetch(`${base}/call/asr`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.text, '帮我查天气');
  assert.equal(state.asrCalls, 1);
});

test('通话参数：call 覆盖温度/长度/超时，chat 保持原值', () => {
  assert.deepEqual(resolveTurnSettings('call'), {
    isCall: true,
    switchOn: true,
    temperature: 0.4,
    maxTokens: 400,
    timeout: 20000,
  });
  const chat = resolveTurnSettings('chat');
  assert.equal(chat.isCall, false);
  assert.equal(chat.temperature, 0.8);
  assert.equal(chat.maxTokens, 8192);
  assert.equal(chat.timeout, 90000);
});
