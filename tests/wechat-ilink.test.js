/**
 * 微信 iLink 通道（server/wechat-*.js、routes/wechat.js）行为测试。
 *
 * 全程使用临时数据目录（BLUEBIRD_DATA_DIR），不读写 server/data。
 * 协议测试注入 fetch 桩；监控与路由测试注入假 config/ilink。
 */
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-wechat-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const ilink = require('../server/wechat-ilink');
const config = require('../server/wechat-config');
const context = require('../server/wechat-context');
const { createWechatMonitor } = require('../server/wechat-monitor');
const { createWechatRouter } = require('../server/routes/wechat');

beforeEach(() => {
  fs.rmSync(config.CONFIG_FILE, { force: true });
  fs.rmSync(context.CONTEXT_FILE, { force: true });
});

function jsonFetch(payload, { status = 200 } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return JSON.stringify(payload);
      },
    };
  };
  fn.calls = calls;
  return fn;
}

test('buildHeaders 只在校验有 token 时携带 Authorization', () => {
  const without = ilink.buildHeaders();
  assert.equal(without['iLink-App-Id'], 'bot');
  assert.equal(without['iLink-App-ClientVersion'], String(ilink.CLIENT_VERSION));
  assert.equal(without.Authorization, undefined);

  const withToken = ilink.buildHeaders(' abc ');
  assert.equal(withToken.Authorization, 'Bearer abc');
});

test('parseQrCodePayload 缺字段时抛协议错误', () => {
  assert.throws(() => ilink.parseQrCodePayload({ qrcode: 'q' }), /有效二维码/);
  assert.deepEqual(
    ilink.parseQrCodePayload({ qrcode: 'q1', qrcode_img_content: 'https://liteapp' }),
    { qrcode: 'q1', url: 'https://liteapp' }
  );
});

test('fetchQrCode 使用 get_bot_qrcode 并返回二维码', async () => {
  const fetchImpl = jsonFetch({ qrcode: 'q1', qrcode_img_content: 'https://liteapp/x', ret: 0 });
  const qr = await ilink.fetchQrCode({ baseUrl: 'https://ilinkai.weixin.qq.com', fetchImpl });
  assert.deepEqual(qr, { qrcode: 'q1', url: 'https://liteapp/x' });
  assert.match(fetchImpl.calls[0].url, /get_bot_qrcode\?bot_type=3$/);
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body).local_token_list, []);
});

test('pollQrStatus 客户端超时视为 wait', async () => {
  const fetchImpl = async () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  };
  const result = await ilink.pollQrStatus({ qrcode: 'q1', fetchImpl, timeoutMs: 10 });
  assert.equal(result.status, 'wait');
});

test('getUpdates 透传消息与增量游标', async () => {
  const fetchImpl = jsonFetch({
    ret: 0,
    msgs: [{ message_id: 1, from_user_id: 'u', context_token: 'c' }],
    get_updates_buf: 'next',
  });
  const result = await ilink.getUpdates({
    token: 't',
    buffer: 'prev',
    fetchImpl,
    timeoutMs: 100,
  });
  assert.equal(result.get_updates_buf, 'next');
  assert.equal(result.msgs.length, 1);
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'Bearer t');
  assert.equal(JSON.parse(fetchImpl.calls[0].init.body).get_updates_buf, 'prev');
});

test('extractText 只取文本项并忽略机器人消息', () => {
  assert.equal(
    ilink.extractText({
      message_type: 1,
      item_list: [{ type: 1, text_item: { text: ' 你好 ' } }],
    }),
    '你好'
  );
  assert.equal(ilink.extractText({ message_type: 2, item_list: [{ type: 1, text_item: { text: 'x' } }] }), '');
  assert.equal(ilink.extractText({ message_type: 1, item_list: [{ type: 2 }] }), '');
});

test('buildSendTextBody 回传 context_token 与文本项', () => {
  const body = ilink.buildSendTextBody({ to: 'u1', text: '收到', contextToken: 'ctx' });
  assert.equal(body.msg.to_user_id, 'u1');
  assert.equal(body.msg.message_type, 2);
  assert.equal(body.msg.context_token, 'ctx');
  assert.deepEqual(body.msg.item_list, [{ type: 1, text_item: { text: '收到' } }]);
  assert.equal(body.base_info.bot_agent, 'Bluebird');
});

test('splitText 按上限切分且不丢内容', () => {
  const source = `${'甲'.repeat(480)}\n${'乙'.repeat(480)}`;
  const chunks = ilink.splitText(source, 500);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every(chunk => Array.from(chunk).length <= 500));
  assert.equal(chunks.join('').replace(/\s/g, ''), source.replace(/\s/g, ''));
});

test('配置保存账号后公开状态不包含 token', () => {
  config.saveAccount({ botToken: 'secret-token', botId: 'bot1@im.bot', userId: 'u1', baseUrl: 'https://ilinkai.weixin.qq.com' });
  const status = config.getPublicStatus();
  assert.equal(status.connected, true);
  assert.equal(status.account.botId, 'bot1@im.bot');
  assert.equal('botToken' in status.account, false);
  assert.equal(JSON.stringify(status).includes('secret-token'), false);
});

test('游标持久化与断开清空账号', () => {
  config.saveAccount({ botToken: 't', botId: 'b', userId: 'u' });
  config.saveCursor('cursor-1');
  assert.equal(config.getConfig().cursor, 'cursor-1');

  config.clearAccount();
  const after = config.getConfig();
  assert.equal(after.account, null);
  assert.equal(after.cursor, '');
});

test('上下文按 24 小时窗口判定能否回复', () => {
  const now = Date.now();
  context.rememberInbound('u1', { contextToken: 'ctx', messageId: 'm1', at: now - 23 * 60 * 60 * 1000 });
  assert.equal(context.canReply('u1', now), true);

  context.rememberInbound('u1', { contextToken: 'ctx', messageId: 'm2', at: now - 25 * 60 * 60 * 1000 });
  assert.equal(context.canReply('u1', now), false);
  assert.equal(context.canReply('missing', now), false);
});

test('监控 tick 保存游标、去重并跳过机器人消息', async () => {
  const saved = [];
  const remembered = [];
  const received = [];
  let cursor = '';
  const fakeConfig = {
    getConfig: () => ({ account: { botToken: 't', baseUrl: 'https://ilinkai' }, cursor }),
    saveCursor: next => {
      cursor = next;
      saved.push(next);
    },
  };
  const fakeContext = {
    rememberInbound: (userId, value) => remembered.push({ userId, ...value }),
  };
  const textMessage = {
    message_id: 'm1',
    from_user_id: 'u1',
    context_token: 'ctx',
    message_type: 1,
    item_list: [{ type: 1, text_item: { text: '你好' } }],
  };
  const messages = [
    textMessage,
    { ...textMessage, message_id: 'm2', message_type: 2 },
    { ...textMessage, message_id: 'm1' },
  ];
  const fakeIlink = {
    getUpdates: async () => ({ ret: 0, msgs: messages, get_updates_buf: 'next' }),
    isBotMessage: ilink.isBotMessage,
    extractText: ilink.extractText,
  };
  const monitor = createWechatMonitor({
    config: fakeConfig,
    context: fakeContext,
    ilink: fakeIlink,
    onMessage: async message => received.push(message),
    logger: { warn() {}, error() {} },
  });

  const result = await monitor.tick();
  assert.equal(result.count, 3);
  assert.deepEqual(saved, ['next']);
  assert.equal(remembered.length, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].text, '你好');
  assert.equal(received[0].contextToken, 'ctx');
});

test('监控遇到 token 过期（ret=-14）进入暂停状态', async () => {
  let slept = 0;
  let monitor = null;
  const fakeConfig = {
    getConfig: () => ({ account: { botToken: 't' }, cursor: '' }),
    saveCursor: () => {},
  };
  const fakeIlink = {
    getUpdates: async () => {
      const error = new Error('stale token');
      error.ret = -14;
      throw error;
    },
    isBotMessage: () => false,
    extractText: () => '',
  };
  monitor = createWechatMonitor({
    config: fakeConfig,
    context: { rememberInbound: () => {} },
    ilink: fakeIlink,
    onMessage: async () => {},
    logger: { warn() {}, error() {} },
    retryDelayMs: 1,
    sleep: async () => {
      slept += 1;
      if (slept > 1) monitor.stop();
    },
  });

  monitor.start();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(slept > 1, true);
  assert.ok(monitor.status().pausedUntil);
});

test('路由：生成二维码、确认后保存账号并启动监控、断开清空', async () => {
  let account = null;
  let started = 0;
  let stopped = 0;
  const fakeConfig = {
    getConfig: () => ({ account, sessionId: 'default', cursor: '' }),
    getPublicStatus: () => ({
      connected: Boolean(account),
      account: account ? { botId: account.botId, userId: account.userId } : null,
      sessionId: 'default',
      updatedAt: null,
    }),
    saveAccount: next => {
      account = { ...next, connectedAt: new Date().toISOString() };
    },
    clearAccount: () => {
      account = null;
    },
    saveCursor: () => {},
  };
  const fakeIlink = {
    fetchQrCode: async () => ({ qrcode: 'q1', url: 'https://liteapp/x' }),
    pollQrStatus: async () => ({
      status: 'confirmed',
      bot_token: 'token',
      ilink_bot_id: 'bot1@im.bot',
      ilink_user_id: 'u1',
      baseurl: 'https://ilinkai.weixin.qq.com',
    }),
  };
  const fakeMonitor = {
    start: () => {
      started += 1;
    },
    stop: () => {
      stopped += 1;
    },
    status: () => ({ running: false, pausedUntil: null }),
  };
  const app = express();
  app.use(express.json());
  app.use(
    '/wechat',
    createWechatRouter({
      requireAuth: (_req, _res, next) => next(),
      config: fakeConfig,
      context: { clearAll: () => {} },
      ilink: fakeIlink,
      monitor: fakeMonitor,
      logger: { warn() {}, error() {} },
    })
  );
  const server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const qr = await fetch(`${base}/wechat/login/qr`, { method: 'POST' });
    assert.equal(qr.status, 200);
    const qrBody = await qr.json();
    assert.equal(qrBody.qrcode, 'q1');

    const confirmed = await fetch(`${base}/wechat/login/qr/status?qrcode=q1`);
    assert.equal(confirmed.status, 200);
    const confirmedBody = await confirmed.json();
    assert.equal(confirmedBody.status, 'confirmed');
    assert.equal(confirmedBody.account.botId, 'bot1@im.bot');
    assert.equal(started, 1);

    const status = await fetch(`${base}/wechat/status`);
    const statusBody = await status.json();
    assert.equal(statusBody.connected, true);

    const disconnected = await fetch(`${base}/wechat/disconnect`, { method: 'POST' });
    const disconnectedBody = await disconnected.json();
    assert.equal(disconnectedBody.connected, false);
    assert.equal(stopped, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
