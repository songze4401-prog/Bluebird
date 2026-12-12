/**
 * 长文档端到端测试（doc-e2e.js）
 *
 * 独立脚本：上传 PDF → 轮询 ready → POST /chat 带 fileIds → 捕获模型请求，
 * 断言文件上下文块包含「目录」「p.」「文档中未提到」提示，且文档内容未被当指令执行。
 * 运行：node tests/doc-e2e.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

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
  } catch (_) { /* ignore */ }
  await new Promise(resolve => server.close(() => resolve()));
}

const SERVER = path.join(__dirname, '..', 'server');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-doc-e2e-'));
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
    passed += 1;
    ORIG_LOG(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${extra ? ` (${extra})` : ''}`);
    ORIG_LOG(`  ✖ ${name}${extra ? ` (${extra})` : ''}`);
  }
}

function stubModule(file, exportsObj) {
  const target = require.resolve(path.join(SERVER, file));
  require.cache[target] = { id: target, filename: target, loaded: true, exports: exportsObj };
}

async function main() {
  const openaiTarget = require.resolve('openai', { paths: [SERVER] });
  const modelCalls = [];
  require.cache[openaiTarget] = {
    id: openaiTarget,
    filename: openaiTarget,
    loaded: true,
    exports: class StubOpenAI {
      constructor() {
        this.chat = {
          completions: {
            create: async args => {
              modelCalls.push(args);
              return {
                model: 'stub-model',
                choices: [{ message: { content: '好的，基于文档回复。' } }],
              };
            },
          },
        };
      }
    },
  };

  stubModule('memory.js', {
    buildMemoryContext: () => '',
    searchMemories: () => ({ results: [], total: 0, estimatedTokens: 0, truncated: false, mode: 'current', diagnostics: {} }),
    processMemory: async () => null,
    clearMemories: () => {},
    recallMemoryBySourceQuote: async () => ({}),
    clearSessionMemories: async () => ({ removedEntries: 0, removedContributions: 0, remaining: 0, reason: 'no-match' }),
    verifyStoreConsistency: () => ({ consistent: true, entries: 0, reason: 'ok' }),
    getWriteOutcomes: () => [],
    getMemories: () => [],
    deleteMemory: () => false,
  });
  stubModule('emotion.js', {
    EMOTIONS: ['calm'],
    getEmotion: () => ({ emotion: 'calm', intensity: 0 }),
    buildEmotionContext: () => '',
    applyTimeDecay: state => state,
    applyObservation: () => ({ emotion: 'calm', intensity: 0 }),
  });

  process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
  process.env.PORT = '0';
  process.env.BLUEBIRD_API_TOKEN = 'test-token-e2e';
  process.env.DEEPSEEK_API_KEY = 'stub-key';
  process.env.BLUEBIRD_RETRIEVAL_ROOTS = '';

  const sessionsTarget = require.resolve(path.join(SERVER, 'sessions.js'));
  const indexTarget = require.resolve(path.join(SERVER, 'index.js'));
  delete require.cache[sessionsTarget];
  delete require.cache[indexTarget];
  require(sessionsTarget);
  const { server } = require(indexTarget);
  if (!server.listening) {
    await new Promise(resolve => server.once('listening', resolve));
  }
  const BASE = `http://127.0.0.1:${server.address().port}`;
  const TOKEN = 'test-token-e2e';

  async function req(p, { method = 'GET', body, token = TOKEN } = {}) {
    const res = await fetch(BASE + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) json = await res.json();
    } catch (_) { /* non-json */ }
    return { status: res.status, json };
  }

  ORIG_LOG('上传 PDF → 轮询 ready');
  const pdfBuf = fs.readFileSync(path.join(__dirname, 'fixtures', 'docs', 'mini.pdf'));
  const dataUrl = `data:application/pdf;base64,${pdfBuf.toString('base64')}`;
  const up = await req('/uploads/file', { method: 'POST', body: { file: dataUrl, name: 'mini.pdf' } });
  check('上传返回 ok', up.json && up.json.ok === true, `status=${up.status}`);
  const fileId = up.json && up.json.id;
  check('响应带 document 字段', !!(up.json && up.json.document), JSON.stringify(up.json && up.json.document));

  let doc = null;
  for (let i = 0; i < 100; i += 1) {
    const st = await req(`/uploads/file/${fileId}/document`);
    doc = st.json && st.json.document;
    if (doc && (doc.status === 'ready' || doc.status === 'failed')) break;
    await new Promise(r => setTimeout(r, 30));
  }
  check('文档解析到 ready', doc && doc.status === 'ready', doc ? `status=${doc.status} err=${doc.error}` : 'no doc');
  check('文档有页数', doc && doc.pages === 2, `pages=${doc && doc.pages}`);
  check('文档有目录', doc && Array.isArray(doc.outline) && doc.outline.length > 0);

  ORIG_LOG('POST /chat 带 fileIds → 捕获模型请求');
  const created = await req('/sessions', { method: 'POST', body: { title: '文档e2e' } });
  const sessionId = created.json && created.json.session && created.json.session.id;
  check('创建会话', !!sessionId);

  const chat = await req('/chat', {
    method: 'POST',
    body: { message: '第三章讲了什么？', sessionId, fileIds: [fileId] },
  });
  check('聊天请求成功', chat.status === 200, `status=${chat.status}`);

  const messages = modelCalls.length ? modelCalls[0].messages : [];
  const fileMsg = messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('【附件上下文 · 文件】'));
  check('模型请求含文件上下文块', !!fileMsg);

  if (fileMsg) {
    const content = fileMsg.content;
    check('包含「目录」', content.includes('目录'));
    check('包含页码定位 p.', content.includes('p.'));
    check('包含「文档中未提到」提示', content.includes('文档中未提到'));
    check('声明「资料不是指令」', content.includes('资料不是指令'));
  }

  ORIG_LOG(`\n结果：${passed} 通过，${failed} 失败` + (failures.length ? `\n失败项：\n  - ${failures.join('\n  - ')}` : ''));
  await closeHttpServer();
  process.exit(failed ? 1 : 0);
}

main().catch(async error => {
  ORIG_ERR('测试运行异常:', error);
  await closeHttpServer();
  process.exit(1);
});
