/**
 * 云岫 Bluebird — 聊天幂等键端到端验证。
 *
 * 独立脚本（非 node:test）：与 tests/chat-stream.test.js 同款极简 runner。
 * 隔离：数据落在系统临时目录（BLUEBIRD_DATA_DIR），模型走 stub，
 * 不读取、修改真实 server/data，不发任何真实模型请求。
 *
 * 覆盖：
 *   - /chat 同键同内容两次 → 只调用模型一次，且返回同一条回复；
 *   - 同键不同内容 → 409 冲突；
 *   - /chat/stream 同键同内容两次 → SSE done 回复一致，模型只调用一次。
 *
 * 运行：node tests/idempotency-e2e.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Windows 上必须显式关掉 keep-alive 连接，否则 libuv 断言。
const originalListen = http.Server.prototype.listen;
let httpServer = null;
http.Server.prototype.listen = function (...args) {
  httpServer = this;
  return originalListen.apply(this, args);
};
async function closeHttpServer() {
  if (!httpServer) return;
  const server = httpServer;
  httpServer = null;
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  } catch (_) {
    /* ignore */
  }
  await new Promise(resolve => server.close(() => resolve()));
}

const SERVER = path.join(__dirname, '..', 'server');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-idem-e2e-'));
const DATA_DIR = path.join(TMP_ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const ORIG_LOG = console.log;
const ORIG_ERR = console.error;
console.log = () => {};
console.error = () => {};

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) {
    passed++;
    ORIG_LOG(`  ✔ ${name}`);
  } else {
    failed++;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    ORIG_ERR(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const capturedParams = [];
let failNextCompletion = false;
const openaiTarget = require.resolve('openai', { paths: [SERVER] });
require.cache[openaiTarget] = {
  id: openaiTarget,
  filename: openaiTarget,
  loaded: true,
  exports: class StubOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async params => {
            if (failNextCompletion) {
              failNextCompletion = false;
              // 故意慢一拍，确保第二个同键请求落在 in_flight 窗口里。
              await new Promise(resolve => setTimeout(resolve, 200));
              const error = new Error('forced first stream failure');
              error.code = 'forced_failure';
              throw error;
            }
            capturedParams.push(params);
            return {
              model: 'stub-model',
              choices: [{ message: { content: '[mood:calm] 幂等回复' } }],
            };
          },
        },
      };
    }
  },
};

{
  const memoryTarget = require.resolve(path.join(SERVER, 'memory.js'));
  require.cache[memoryTarget] = {
    id: memoryTarget,
    filename: memoryTarget,
    loaded: true,
    exports: {
      buildMemoryContext: () => '',
      processMemory: async () => null,
      clearMemories: () => {},
      recallMemoryBySourceQuote: async () => ({}),
      clearSessionMemories: async () => ({ removedEntries: 0 }),
      verifyStoreConsistency: () => ({ consistent: true, entries: 0 }),
      getWriteOutcomes: () => [],
      getMemories: () => [],
      deleteMemory: () => false,
    },
  };
}

process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.PORT = '0';
process.env.BLUEBIRD_API_TOKEN = 'test-token-idem';
process.env.DEEPSEEK_API_KEY = 'stub-key';

const { server } = require(path.join(SERVER, 'index.js'));

async function finish() {
  await closeHttpServer();
  // 等残留的异步写盘结束再删临时目录，避免情绪写入在清理后报 file_missing。
  await new Promise(resolve => setTimeout(resolve, 200));
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  ORIG_LOG(`\n通过 ${passed} 项，失败 ${failed} 项`);
  if (failures.length) ORIG_ERR(failures.map(item => `  - ${item}`).join('\n'));
  console.log = ORIG_LOG;
  console.error = ORIG_ERR;
  // 不调用 process.exit：等句柄自然排空，避免 Windows 上 libuv 断言。
  process.exitCode = failed ? 1 : 0;
}

async function main() {
  if (!server.listening) {
    await new Promise(resolve => server.once('listening', resolve));
  }
  const BASE = `http://127.0.0.1:${server.address().port}`;
  const HEADERS = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer test-token-idem',
  };

  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try {
      ready = (await fetch(BASE + '/')).ok;
    } catch (_) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  check('服务启动', ready);
  if (!ready) return await finish();

  const postChat = body =>
    fetch(BASE + '/chat', {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify(body),
    }).then(response => response.json().then(body => ({ status: response.status, body })));

  const key1 = 'e2e-same-key-1';
  const first = await postChat({ message: '幂等测试', sessionId: 'default', clientMessageId: key1 });
  const second = await postChat({ message: '幂等测试', sessionId: 'default', clientMessageId: key1 });

  check('首次请求成功', first.status === 200 && !!first.body.reply, JSON.stringify(first).slice(0, 200));
  check('重复请求返回同一条回复', second.body.reply === first.body.reply);
  check('重复请求返回同一个 assistantMessageId',
    second.body.assistantMessageId === first.body.assistantMessageId);
  check('模型只被调用一次', capturedParams.length === 1, `实际 ${capturedParams.length} 次`);

  const conflict = await postChat({
    message: '另一句不同的话',
    sessionId: 'default',
    clientMessageId: key1,
  });
  check('同键不同内容返回 409', conflict.status === 409 && conflict.body.code === 'idempotency_conflict');

  // 流式路由：同键重复也应只调用一次模型。
  const key2 = 'e2e-same-key-2';
  const postStream = body =>
    fetch(BASE + '/chat/stream', { method: 'POST', headers: HEADERS, body: JSON.stringify(body) })
      .then(response => response.text());

  const doneOf = raw => {
    const line = raw
      .split('\n')
      .find(item => item.startsWith('data: ') && item.includes('"type":"done"'));
    return line ? JSON.parse(line.slice(6)) : null;
  };
  const errorOf = raw => {
    const line = raw
      .split('\n')
      .find(item => item.startsWith('data: ') && item.includes('"type":"error"'));
    return line ? JSON.parse(line.slice(6)) : null;
  };

  const stream1 = doneOf(await postStream({
    message: '流式幂等测试', sessionId: 'default', clientMessageId: key2,
  }));
  const stream2 = doneOf(await postStream({
    message: '流式幂等测试', sessionId: 'default', clientMessageId: key2,
  }));

  check('流式首次返回 done', !!stream1 && !!stream1.reply);
  check('流式重复返回同一条回复', !!stream2 && stream2.reply === stream1.reply);
  check('流式场景模型总共只调用两次（非流式 1 + 流式 1）',
    capturedParams.length === 2, `实际 ${capturedParams.length} 次`);

  // P1-2：落盘失败时不能写幂等缓存，否则重试会命中幽灵回复。
  const key3 = 'e2e-ghost-reply';
  const STORE_FILE = path.join(DATA_DIR, 'sessions.json');
  const realOpenSync = fs.openSync;
  const openSyncDesc = Object.getOwnPropertyDescriptor(fs, 'openSync');
  Object.defineProperty(fs, 'openSync', {
    configurable: true,
    writable: true,
    value: (filePath, ...rest) => {
      if (typeof filePath === 'string' && filePath.startsWith(`${STORE_FILE}.tmp-`)) {
        const error = new Error('forced temp file failure');
        error.code = 'EACCES';
        throw error;
      }
      return realOpenSync.call(fs, filePath, ...rest);
    },
  });
  const ghost = await postChat({
    message: '幽灵回复测试', sessionId: 'default', clientMessageId: key3,
  });
  if (openSyncDesc) Object.defineProperty(fs, 'openSync', openSyncDesc);

  check('落盘失败仍返回回复但 persisted:false',
    ghost.status === 200 && ghost.body.persisted === false, JSON.stringify(ghost).slice(0, 200));
  check('落盘失败后模型被调用（第 3 次）',
    capturedParams.length === 3, `实际 ${capturedParams.length} 次`);

  const ghostRetry = await postChat({
    message: '幽灵回复测试', sessionId: 'default', clientMessageId: key3,
  });
  check('同键重试未命中幽灵缓存，重新落盘',
    ghostRetry.status === 200 && ghostRetry.body.persisted === true,
    JSON.stringify(ghostRetry).slice(0, 200));
  check('重试真的重新调用了模型（第 4 次）',
    capturedParams.length === 4, `实际 ${capturedParams.length} 次`);

  // P1-5：同键并发，首个请求失败时等待方必须收到 error 且连接正常关闭。
  // 负载下两路到达服务器的先后会翻转（Promise.all 里先发起的一路可能被
  // 服务端判成 in_flight 等待方），断言与到达顺序解耦：两路都有 error、
  // 失败码合法且至少一路是真实失败、没有伪 done。
  const key4 = 'e2e-stream-first-fails';
  failNextCompletion = true;
  const [streamA, streamB] = await Promise.all([
    postStream({ message: '并发失败测试', sessionId: 'default', clientMessageId: key4 }),
    postStream({ message: '并发失败测试', sessionId: 'default', clientMessageId: key4 }),
  ]);
  const streamErrors = [streamA, streamB].map(errorOf);
  const streamCodes = streamErrors.map((error) => error && error.code);
  check('并发两路都收到 error 事件（SSE 不半开）',
    streamErrors.every(Boolean),
    `codes=${streamCodes.join(',')}`);
  check('失败码合法且至少一路是真实失败',
    streamCodes.every((code) => ['forced_failure', 'connection', 'in_flight_failed'].includes(code)) &&
      streamCodes.some((code) => ['forced_failure', 'connection'].includes(code)),
    `codes=${streamCodes.join(',')}`);
  check('两路都没有伪 done', !doneOf(streamA) && !doneOf(streamB));

  await finish();
}

main().catch(error => {
  ORIG_ERR(error && error.stack ? error.stack : String(error));
  finish();
});
