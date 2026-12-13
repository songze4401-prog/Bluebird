/**
 * 云岫 Bluebird — 多会话后端（server/sessions.js + server/index.js）行为测试
 *
 * 独立脚本（非 node:test）：与 tests/api.test.js 同款极简 runner，测完显式退出。
 * 关键隔离点：全程使用临时数据目录（BLUEBIRD_DATA_DIR），
 * 不读写 server/data 下任何真实聊天/记忆/情绪文件。
 *
 * 覆盖：旧历史安全迁移与兼容、会话列表/新建、按会话读写与清空、
 *       删除会话（HTTP + 落盘 + default 重建不变量）、
 *       不同会话严格隔离、重启（重新加载模块）后的持久化。
 *
 * 运行：node tests/sessions.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

// 测试在进程内 require server/index.js，会真的起一个 HTTP 服务。
// 退出前必须关掉它（含 keep-alive 连接），否则 Windows 上 process.exit
// 会撞上 libuv 的 UV_HANDLE_CLOSING 断言，导致非零退出码。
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
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  } catch (_) {
    /* ignore */
  }

  await new Promise(resolve => server.close(() => resolve()));
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-sessions-'));

process.env.BLUEBIRD_DATA_DIR = TMP;
// 端口交给操作系统分配：固定端口被占用时 waitReady 会连上占用者的服务，
// 把本套件的读写打到别人实例上。
process.env.PORT = '0';
process.env.BLUEBIRD_API_TOKEN = 'test-token-sessions';
delete process.env.DEEPSEEK_API_KEY; // 不配 key，验证降级路径不触碰落盘逻辑

// BASE 在服务 listening 后回填（见下方 IIFE 开头）
let BASE = '';
const TOKEN = 'test-token-sessions';

// ---- 预置「旧版」数据：单份 chat-history.json，且故意混合缺 id / createdAt 的条目 ----
const LEGACY = [
  { role: 'user', content: '旧消息一' }, // 缺 id、缺 createdAt
  {
    id: 'legacy-a2',
    role: 'assistant',
    content: '旧回复一',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  { role: 'user', content: '旧消息二' }, // 缺 id、缺 createdAt
];
const LEGACY_FILE = path.join(TMP, 'chat-history.json');
fs.writeFileSync(LEGACY_FILE, JSON.stringify(LEGACY, null, 2), 'utf8');
const legacyRawBefore = fs.readFileSync(LEGACY_FILE, 'utf8');

const origLog = console.log;
const origErr = console.error;
console.log = () => {};
console.error = () => {};

const sessions = require(path.join(__dirname, '..', 'server', 'sessions.js'));
const { server } = require(path.join(__dirname, '..', 'server', 'index.js'));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) {
    passed++;
    origLog(`  ✔ ${name}`);
  } else {
    failed++;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    origLog(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

async function req(p, { method = 'GET', token = TOKEN, body } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  let json = null;
  try {
    json = await res.json();
  } catch (_) {
    /* 非 JSON 响应 */
  }

  return { status: res.status, json };
}

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(BASE + '/');
      if (res.ok) return true;
    } catch (_) {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 50));
  }
  return false;
}

(async () => {
  // 等 listening 后从实例读取真实端口：固定端口被占用时，waitReady 的
  // 轮询会连上占用者的服务，把本套件的读写打到别人实例上。
  if (!server.listening) {
    await new Promise(resolve => server.once('listening', resolve));
  }
  BASE = `http://127.0.0.1:${server.address().port}`;

  const ready = await waitReady();
  if (!ready) {
    origLog('服务未能在 5 秒内启动');
    process.exit(1);
  }

  let sessionAId = null;
  let sessionBId = null;

  origLog('\n旧数据迁移与兼容');
  {
    const list = sessions.listSessions();
    check('首次加载将旧历史迁入唯一会话', list.length === 1, `实际 ${list.length}`);
    check(
      '迁移后的会话 id 为 default',
      list[0] && list[0].id === sessions.DEFAULT_SESSION_ID,
      JSON.stringify(list[0])
    );
    check(
      '旧消息条数完整保留（3 条）',
      list[0] && list[0].messageCount === 3,
      JSON.stringify(list[0])
    );

    const msgs = sessions.getMessages(sessions.DEFAULT_SESSION_ID);
    check('按会话可读到旧消息', Array.isArray(msgs) && msgs.length === 3);
    check(
      '迁移补齐了缺失的 id 与 createdAt',
      msgs.every(m => typeof m.id === 'string' && m.id && typeof m.createdAt === 'string' && m.createdAt)
    );
    check(
      '已存在的 id 未被改写',
      msgs.some(m => m.id === 'legacy-a2')
    );

    const legacyRawAfter = fs.readFileSync(LEGACY_FILE, 'utf8');
    check('旧 chat-history.json 原地保留、内容未被改写', legacyRawAfter === legacyRawBefore);
    check('迁移前自动生成了备份文件', fs.existsSync(`${LEGACY_FILE}.pre-multisession.bak`));
  }

  origLog('\n新建会话与读写隔离');
  {
    const a = sessions.createSession({ title: '会话A' });
    sessionAId = a.id;
    check('新建会话返回独立 id 与标题', !!a.id && a.title === '会话A' && a.id !== sessions.DEFAULT_SESSION_ID);
    check('新建会话初始为空', a.messageCount === 0);

    sessions.appendMessages(sessions.DEFAULT_SESSION_ID, [
      { role: 'user', content: '默认会话新消息' },
    ]);
    sessions.appendMessages(sessionAId, [{ role: 'user', content: 'A 的消息' }]);

    const defMsgs = sessions.getMessages(sessions.DEFAULT_SESSION_ID);
    const aMsgs = sessions.getMessages(sessionAId);

    check('默认会话追加成功', defMsgs.length === 4, `实际 ${defMsgs.length}`);
    check('A 会话追加成功', aMsgs.length === 1, `实际 ${aMsgs.length}`);
    check(
      '严格隔离：默认会话不含 A 的消息',
      !defMsgs.some(m => m.content === 'A 的消息')
    );
    check(
      '严格隔离：A 会话不含默认会话消息',
      !aMsgs.some(m => m.content === '默认会话新消息')
    );
    check('读取不存在的会话返回 null', sessions.getMessages('no-such-session') === null);

    // 历史里残留的工具协议文本：读取时统一剥离，绝不回显给客户端/模型
    const proto = sessions.createSession({ title: '协议清理' });
    sessions.appendMessages(proto.id, [
      {
        role: 'assistant',
        content: '记一下。\n<tool_call>memory_remember\n{"content":"x"}</tool_call>',
      },
      {
        role: 'assistant',
        content: '<tool_call>memory_remember\n{"content":"y"}</tool_call>',
      },
      {
        role: 'assistant',
        // 未闭合的截断形态：尾部整段丢弃，只留前面的正文
        content: ['结果如下。', '<tool_callmemory_remember', '{"z":1}'].join(String.fromCharCode(10)),
      },
      {
        role: 'assistant',
        // 模型把内部提示词里的候选标记原样 echoed 出来
        content: '[memory_remember 候选] 林舟喜欢 Python。',
      },
      {
        role: 'assistant',
        // 代码示例里的协议写法必须原样保留
        content: ['写法示例：', '```', '<tool_callmemory_remember', '```', '以上。'].join(String.fromCharCode(10)),
      },
    ]);
    const protoMsgs = sessions.getMessages(proto.id);
    check(
      '历史读取剥离工具协议块（纯协议消息给兜底文案）',
      protoMsgs.length === 5 &&
        protoMsgs[0].content === '记一下。' &&
        protoMsgs[1].content === '（这条消息原本是一次未能执行的工具调用）',
      JSON.stringify(protoMsgs.map(m => m.content))
    );
    check(
      '历史读取同样剥离未闭合协议与内部候选标记',
      protoMsgs[2].content === '结果如下。' &&
        protoMsgs[3].content === '林舟喜欢 Python。',
      JSON.stringify(protoMsgs.map(m => m.content))
    );
    check(
      '历史读取保留代码示例里的协议写法',
      protoMsgs[4].content.includes('<tool_' + 'callmemory_remember') &&
        protoMsgs[4].content.includes('以上。'),
      JSON.stringify(protoMsgs.map(m => m.content))
    );
    sessions.deleteSession(proto.id);
  }

  origLog('\nHTTP 接口（会话列表 / 新建 / 按会话读取）');
  {
    const noAuth = await req('/sessions', { token: null });
    check('GET /sessions 无 token 返回 401', noAuth.status === 401, `实际 ${noAuth.status}`);

    const list = await req('/sessions');
    check(
      'GET /sessions 返回会话列表',
      list.status === 200 && Array.isArray(list.json.sessions) && list.json.sessions.length === 2,
      JSON.stringify(list.json)
    );

    const created = await req('/sessions', { method: 'POST', body: { title: '会话B' } });
    sessionBId = created.json && created.json.session && created.json.session.id;
    check('POST /sessions 返回 201 且含 id', created.status === 201 && !!sessionBId, JSON.stringify(created.json));

    const one = await req(`/sessions/${sessionBId}`);
    check('GET /sessions/:id 返回会话元数据', one.status === 200 && one.json.session.title === '会话B');

    const missing = await req('/sessions/unknown-id');
    check('GET /sessions/:id 未知 id 返回 404', missing.status === 404, `实际 ${missing.status}`);

    const defHistory = await req('/history');
    check(
      'GET /history 默认落到 default 会话',
      defHistory.status === 200 &&
        defHistory.json.sessionId === sessions.DEFAULT_SESSION_ID &&
        defHistory.json.history.length === 4,
      JSON.stringify(defHistory.json)
    );

    const aHistory = await req(`/history?sessionId=${sessionAId}`);
    check(
      'GET /history?sessionId 按会话读取',
      aHistory.status === 200 &&
        aHistory.json.sessionId === sessionAId &&
        aHistory.json.history.length === 1 &&
        aHistory.json.history[0].content === 'A 的消息',
      JSON.stringify(aHistory.json)
    );

    const unknownHistory = await req('/history?sessionId=unknown-id');
    check('GET /history 未知会话返回 404', unknownHistory.status === 404, `实际 ${unknownHistory.status}`);

    const cleared = await req('/history/clear', { method: 'POST', body: { sessionId: sessionAId, confirm: true } });
    check('POST /history/clear 指定会话返回 200', cleared.status === 200, `实际 ${cleared.status}`);

    const aAfter = sessions.getMessages(sessionAId);
    const defAfter = sessions.getMessages(sessions.DEFAULT_SESSION_ID);
    check('清空只作用于目标会话', aAfter.length === 0 && defAfter.length === 4, `A=${aAfter.length}, default=${defAfter.length}`);
  }

  origLog('\n删除会话（HTTP + 落盘 + 不变量）');
  {
    sessions.appendMessages(sessionBId, [{ role: 'user', content: 'B 的留言' }]);

    const noAuth = await req(`/sessions/${sessionBId}`, {
      method: 'DELETE',
      token: null,
    });
    check('DELETE /sessions/:id 无 token 返回 401', noAuth.status === 401, `实际 ${noAuth.status}`);

    const unknown = await req('/sessions/unknown-id', { method: 'DELETE' });
    check('DELETE 未知会话返回 404', unknown.status === 404, `实际 ${unknown.status}`);

    const del = await req(`/sessions/${sessionBId}`, { method: 'DELETE' });
    check(
      'DELETE /sessions/:id 返回 200 ok',
      del.status === 200 && del.json && del.json.ok === true,
      JSON.stringify(del.json)
    );

    check('被删会话读取返回 null', sessions.getMessages(sessionBId) === null);
    check(
      '被删会话不再出现在列表中',
      !sessions.listSessions().some(s => s.id === sessionBId)
    );
    check(
      '删除只作用于目标会话',
      sessions.getMessages(sessionAId).length === 0 &&
        sessions.getMessages(sessions.DEFAULT_SESSION_ID).length === 4
    );

    const raw = JSON.parse(fs.readFileSync(sessions.STORE_FILE, 'utf8'));
    check(
      '落盘后文件中已无该会话（元数据与消息一并移除）',
      !raw.sessions.some(s => s.id === sessionBId) &&
        !(sessionBId in raw.messages)
    );
  }

  origLog('\n重启持久化（重新加载模块，等价重启进程）');
  {
    const sessionsPath = require.resolve(path.join(__dirname, '..', 'server', 'sessions.js'));
    delete require.cache[sessionsPath];
    const fresh = require(sessionsPath);

    const list = fresh.listSessions();
    check('重启后会话列表仍在（2 个）', list.length === 2, `实际 ${list.length}`);

    const defMsgs = fresh.getMessages(fresh.DEFAULT_SESSION_ID);
    check(
      '重启后默认会话消息持久化且未被重复导入',
      defMsgs.length === 4,
      `实际 ${defMsgs.length}`
    );

    check(
      '重启后 B 会话已删除且不再出现',
      fresh.getSession(sessionBId) === null
    );

    const backups = fs
      .readdirSync(TMP)
      .filter(name => name.startsWith('chat-history.json.pre-multisession.bak'));
    check('迁移只执行一次（备份文件仅 1 份）', backups.length === 1, backups.join(', '));

    check(
      '旧 chat-history.json 始终未被改写',
      fs.readFileSync(LEGACY_FILE, 'utf8') === legacyRawBefore
    );

    // 删除 default：不变量保证「默认会话始终存在」——立即重建为空会话并落盘
    const delDef = fresh.deleteSession(fresh.DEFAULT_SESSION_ID);
    check(
      '重启后删除 default：立即重建为空会话',
      delDef === true &&
        Array.isArray(fresh.getMessages(fresh.DEFAULT_SESSION_ID)) &&
        fresh.getMessages(fresh.DEFAULT_SESSION_ID).length === 0
    );
    check(
      '重建后的 default 已落盘',
      JSON.parse(fs.readFileSync(fresh.STORE_FILE, 'utf8')).sessions.some(
        s => s.id === fresh.DEFAULT_SESSION_ID
      )
    );
  }

  origLog('\n保留上限 1000 与历史分页');
  {
    const paged = sessions.createSession({ title: '分页会话' });
    const pageMessages = Array.from({ length: 250 }, (_, i) => ({
      id: `page-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `分页消息 ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }));
    const appended = sessions.appendMessages(paged.id, pageMessages);
    check('分页会话追加 250 条成功', Array.isArray(appended) && appended.length === 250);

    const firstPage = sessions.getHistoryPage(paged.id, { limit: 100 });
    check(
      '分页第一页返回最近 100 条',
      firstPage &&
        firstPage.items.length === 100 &&
        firstPage.items[0].id === 'page-150' &&
        firstPage.items[99].id === 'page-249'
    );
    check(
      '分页第一页标记 hasMore 与 nextCursor',
      firstPage.hasMore === true && firstPage.nextCursor === 'page-150'
    );

    const secondPage = sessions.getHistoryPage(paged.id, {
      limit: 100,
      before: firstPage.nextCursor,
    });
    check(
      '分页第二页向前读取 50..149',
      secondPage.items.length === 100 &&
        secondPage.items[0].id === 'page-50' &&
        secondPage.items[99].id === 'page-149' &&
        secondPage.hasMore === true
    );

    const thirdPage = sessions.getHistoryPage(paged.id, {
      limit: 100,
      before: secondPage.nextCursor,
    });
    check(
      '分页最后一页只有 50 条且 hasMore=false',
      thirdPage.items.length === 50 &&
        thirdPage.items[0].id === 'page-0' &&
        thirdPage.hasMore === false &&
        thirdPage.nextCursor === null
    );

    const invalid = sessions.getHistoryPage(paged.id, {
      limit: 100,
      before: 'does-not-exist',
    });
    check('不存在的 before 游标显式返回 invalidCursor', invalid.invalidCursor === true);

    const httpDefault = await req(`/history?sessionId=${paged.id}`);
    check(
      'HTTP 未传 limit 时默认返回 50 条并保留游标',
      httpDefault.status === 200 &&
        httpDefault.json.history.length === 50 &&
        httpDefault.json.hasMore === true
    );

    const httpFirst = await req(`/history?sessionId=${paged.id}&limit=100`);
    check(
      'HTTP 分页第一页结构与游标正确',
      httpFirst.status === 200 &&
        httpFirst.json.history.length === 100 &&
        httpFirst.json.history[0].id === 'page-150' &&
        httpFirst.json.hasMore === true &&
        httpFirst.json.nextCursor === 'page-150',
      JSON.stringify({
        status: httpFirst.status,
        hasMore: httpFirst.json && httpFirst.json.hasMore,
      })
    );

    const httpSecond = await req(
      `/history?sessionId=${paged.id}&limit=100&before=page-150`
    );
    check(
      'HTTP 分页第二页不重复且继续向前',
      httpSecond.status === 200 &&
        httpSecond.json.history.length === 100 &&
        httpSecond.json.history[0].id === 'page-50' &&
        httpSecond.json.nextCursor === 'page-50'
    );

    const httpOld = await req(`/history?sessionId=${paged.id}&limit=200`);
    check(
      '旧客户端 limit=200 仍一次返回 200 条',
      httpOld.status === 200 &&
        httpOld.json.history.length === 200 &&
        httpOld.json.history[0].id === 'page-50'
    );

    const httpInvalid = await req(
      `/history?sessionId=${paged.id}&limit=100&before=not-there`
    );
    check('HTTP 非法游标返回 400', httpInvalid.status === 400, `实际 ${httpInvalid.status}`);

    const httpCapped = await req(`/history?sessionId=${paged.id}&limit=1000`);
    check(
      'HTTP 单页上限仍为 200，不能一次拉全 1000 条',
      httpCapped.status === 200 && httpCapped.json.history.length === 200
    );

    const capped = sessions.createSession({ title: '上限会话' });
    const capMessages = Array.from({ length: 1001 }, (_, i) => ({
      id: `cap-${i}`,
      role: 'user',
      content: `上限消息 ${i}`,
    }));
    const capResult = sessions.appendMessagesDetailed(capped.id, capMessages);
    const kept = sessions.getMessages(capped.id);
    check(
      '超过 1000 条只裁掉最旧一条',
      capResult.messages.length === 1001 &&
        kept.length === 1000 &&
        kept[0].id === 'cap-1' &&
        kept[999].id === 'cap-1000'
    );
    check(
      '裁剪明细返回被裁消息（含附件引用）',
      capResult.trimmed.length === 1 && capResult.trimmed[0].id === 'cap-0'
    );

    const attached = sessions.createSession({ title: '裁剪附件' });
    const withAttachment = Array.from({ length: 1000 }, (_, i) => ({
      id: `att-${i}`,
      role: 'user',
      content: `附件消息 ${i}`,
      ...(i === 0
        ? { attachments: [{ id: 'trim-image', kind: 'image', mime: 'image/png' }] }
        : {}),
    }));
    sessions.appendMessages(attached.id, withAttachment);
    const trimResult = sessions.appendMessagesDetailed(attached.id, [
      { id: 'att-new', role: 'user', content: '新消息' },
    ]);
    check(
      '裁剪明细保留被裁消息的附件，供上层回收',
      trimResult.trimmed.length === 1 &&
        trimResult.trimmed[0].id === 'att-0' &&
        Array.isArray(trimResult.trimmed[0].attachments) &&
        trimResult.trimmed[0].attachments[0].id === 'trim-image'
    );
    check(
      '裁剪后会话仍保留 1000 条且包含新消息',
      sessions.getMessages(attached.id).length === 1000 &&
        sessions.getMessages(attached.id).some(item => item.id === 'att-new')
    );
  }

  origLog('\n会话数量上限（P3-09）：回收空会话，无可回收时明确拒绝');
  {
    const cap = sessions.SESSION_MAX;

    while (sessions.listSessions().length < cap) {
      sessions.createSession({ title: '容量用例' });
    }

    check(
      '会话数量补齐到上限',
      sessions.listSessions().length === cap,
      `实际 ${sessions.listSessions().length} / 上限 ${cap}`
    );

    const beforeIds = sessions.listSessions().map(meta => meta.id);
    const emptyIds = new Set(
      sessions
        .listSessions()
        .filter(meta => meta.id !== 'default' && sessions.getMessages(meta.id).length === 0)
        .map(meta => meta.id)
    );

    const overCap = sessions.createSession({ title: '超上限' });
    const afterMetas = sessions.listSessions();
    const removed = beforeIds.filter(id => !afterMetas.some(meta => meta.id === id));

    check(
      '超过上限时先回收一个空会话，再成功新建',
      overCap &&
        typeof overCap.id === 'string' &&
        afterMetas.length === cap &&
        removed.length === 1,
      `实际 ${afterMetas.length} / 被回收 ${removed.length} 个`
    );

    check(
      '被回收的会话此前确实没有消息',
      removed.length === 1 && emptyIds.has(removed[0]),
      `被回收：${removed.join(',')}`
    );

    check(
      '默认会话不受容量回收影响',
      Boolean(sessions.getSession('default')),
      '默认会话丢失'
    );

    // 让每个会话都有消息：此时没有任何可回收的空会话。
    for (const meta of sessions.listSessions()) {
      sessions.appendMessages(meta.id, [
        { role: 'user', content: `占位消息 ${meta.id}` },
      ]);
    }

    let limitError = null;
    try {
      sessions.createSession({ title: '无可回收' });
    } catch (error) {
      limitError = error;
    }

    check(
      '没有可回收的空会话时明确拒绝（code=session_limit）',
      limitError && limitError.code === 'session_limit',
      `实际 ${limitError ? limitError.code : '未抛错'}`
    );

    check(
      '拒绝创建后会话数量保持不变',
      sessions.listSessions().length === cap,
      `实际 ${sessions.listSessions().length}`
    );
  }

  origLog('\nP2-2 大库按会话拆分');
  {
    const childScript = [
      "const fs=require('fs'),os=require('os'),path=require('path');",
      'const d=fs.mkdtempSync(path.join(os.tmpdir(),"p22-sessions-"));',
      'process.env.BLUEBIRD_DATA_DIR=d;',
      "process.env.DEEPSEEK_API_KEY='';",
      'const sessions=require(' + JSON.stringify(path.join(__dirname, '..', 'server', 'sessions.js')) + ');',
      'const meta=[{id:"default",title:"D",createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}];',
      'const messages={default:Array.from({length:1000},(_,i)=>({id:"m"+i,role:"user",content:"x".repeat(1200),createdAt:new Date().toISOString()}))};',
      'fs.writeFileSync(path.join(d,"sessions.json"),JSON.stringify({version:1,sessions:meta,messages}));',
      "const appended=sessions.appendMessages('default',[{role:'user',content:'追加'}]);",
      'const index=JSON.parse(fs.readFileSync(path.join(d,"sessions.json"),"utf8"));',
      'const parts=fs.readdirSync(path.join(d,"sessions")).filter(n=>n.endsWith(".json"));',
      'const reread=sessions.getMessages("default");',
      'process.stdout.write(JSON.stringify({ok:Array.isArray(appended)&&index.storage==="split"&&parts.length===1&&reread.length===1000&&reread[999].content==="追加",storage:index.storage,parts:parts.length,count:reread.length}));',
    ].join('\n');
    const out = spawnSync(process.execPath, ['-e', childScript], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
    });
    let split = null;
    try {
      const lines = String(out.stdout || '')
        .split('\n')
        .filter(Boolean);
      split = JSON.parse(lines[lines.length - 1]);
    } catch (_) {
      /* 输出异常走失败分支 */
    }
    check(
      '超过阈值自动拆分为会话文件且消息不丢',
      split && split.ok === true,
      out.stdout + out.stderr
    );
  }

  // 独立进程重新加载磁盘，不能让模块缓存掩盖索引丢失。
  {
    const dir = path.join(TMP, 'split-restart');
    const run = (label, code) => {
      const out = spawnSync(process.execPath, ['-e', [
        "const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');",
        "const s = require('./server/sessions'), dir = s.DATA_DIR;",
        "const index = () => JSON.parse(fs.readFileSync(s.STORE_FILE, 'utf8'));",
        "const sample = content => ({role:'user',content});",
        code,
      ].join('\n')], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, BLUEBIRD_DATA_DIR: dir },
        encoding: 'utf8',
      });
      check(label, out.status === 0, out.stderr);
    };
    run('分片：兼容旧版固定文件名并在首次写入后迁移', `
      const name = require('node:crypto').createHash('sha256').update('default').digest('hex')+'.json';
      fs.mkdirSync(path.join(dir,'sessions'),{recursive:true});
      fs.writeFileSync(path.join(dir,'sessions',name),JSON.stringify({
        version:1,sessionId:'default',messages:[sample('legacy')]
      }));
      fs.writeFileSync(s.STORE_FILE,JSON.stringify({
        version:1,storage:'split',sessions:[{id:'default',title:'D'}],
        messages:{},messageFiles:{default:name}
      }));
      assert.equal(s.getMessages('default')[0].content,'legacy');
      assert.ok(s.replaceMessages('default',[]));
      assert.notEqual(index().messageFiles.default,name);
    `);
    run('分片：创建、追加并保留未登记的旧分片', `
      s.appendMessages('default', [sample('x'.repeat(1050000))]);
      assert.equal(index().storage, 'split');
      assert.equal(s.getMessages('default').length,1);
      fs.writeFileSync(path.join(dir,'sessions','orphan.json'), 'preserve');
      const a = s.createSession({title:'保留'});
      assert.ok(s.appendMessages(a.id, [sample('hello')]));
      const empty = s.createSession();
      fs.writeFileSync(path.join(dir,'expected.json'), JSON.stringify([s.getSession(a.id),empty.id]));
      assert.equal(fs.readFileSync(path.join(dir,'sessions','orphan.json'),'utf8'), 'preserve');
    `);
    run('分片：重启后自定义标题、消息、时间和空会话均可读', `
      const [a,empty] = JSON.parse(fs.readFileSync(path.join(dir,'expected.json')));
      assert.equal(s.getSession(a.id).updatedAt,a.updatedAt);
      assert.equal(s.getSession(a.id).title,'保留');
      assert.equal(s.getMessages(a.id)[0].content,'hello');
      assert.deepEqual(s.getMessages(empty),[]);
    `);
    run('分片：索引写失败时默认会话不重复、内存不变', `
      s.listSessions();
      const rename = fs.renameSync;
      fs.renameSync = (from,to) => {
        if (to === s.STORE_FILE) throw new Error('injected index failure');
        return rename(from,to);
      };
      assert.equal(s.deleteSession('default'),false);
      assert.equal(s.listSessions().filter(x=>x.id==='default').length,1);
      assert.equal(s.getMessages('default').length,1);
      assert.equal(s.createSession(),null);
      assert.equal(s.appendMessages('default',[sample('failed')]),null);
    `);
    run('分片：失败后重启保留原记录，再删除默认会话', `
      assert.equal(s.getMessages('default').length,1);
      assert.equal(s.listSessions().length,3);
      assert.equal(s.deleteSession('default'),true);
    `);
    run('分片：删除后重启为空，其他会话不变', `
      assert.equal(s.getMessages('default').length,0);
      const [a] = JSON.parse(fs.readFileSync(path.join(dir,'expected.json')));
      assert.equal(s.getMessages(a.id)[0].content,'hello');
      assert.ok(s.appendMessages('default',[sample('new')]));
    `);
    run('分片：二次重启只保留新消息', `
      assert.deepEqual(s.getMessages('default').map(m=>m.content),['new']);
      assert.equal(fs.readFileSync(path.join(dir,'sessions','orphan.json'),'utf8'),'preserve');
    `);
  }

  origLog(`\n通过 ${passed} 项，失败 ${failed} 项`);
  if (failures.length) {
    origLog('\n失败明细：');
    failures.forEach(f => origLog('  - ' + f));
  }

  console.log = origLog;
  console.error = origErr;

  await closeHttpServer();

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败不影响结果 */
  }

  process.exit(failed === 0 ? 0 : 1);
})().catch(error => {
  console.log = origLog;
  console.error = origErr;
  origLog('测试执行异常：' + error.message);

  try {
    if (httpServer) {
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      httpServer.close();
    }
  } catch (_) {
    /* ignore */
  }

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }

  process.exit(1);
});
