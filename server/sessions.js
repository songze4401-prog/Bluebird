/* global __dirname */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { logDataEvent } = require('./data-events');
const { registerCorruptionHandler, handleCorruption } = require('./corruption');
const { writeFileAtomicSync } = require('./atomic-write');
const { truncateText } = require('./text-utils');
const { getInstanceUserId } = require('./user-scope');
const { sanitizeToolEvidence } = require('./tool-step');

// 数据目录统一由 server/data-dir.js 解析：BLUEBIRD_DATA_DIR 优先，否则 server/data。
const { createDiary, afterCommit: syncDiary } = require('./diary-store');
const { DATA_DIR } = require('./data-dir');

const STORE_FILE = path.join(DATA_DIR, 'sessions.json');
// P2-2：大库按会话拆文件，sessions.json 退化为索引（元数据 + messageFiles 指针）。
// 小库仍写完整单文件，保持既有测试与备份格式零变化。
const SESSION_DIR = path.join(DATA_DIR, 'sessions');
const SPLIT_THRESHOLD_BYTES = 1024 * 1024;
// 多会话改造前的唯一历史文件：只读取与备份，永不删除或覆盖。
const LEGACY_HISTORY_FILE = path.join(DATA_DIR, 'chat-history.json');

const DEFAULT_SESSION_ID = 'default';
const DEFAULT_SESSION_TITLE = '默认会话';
const NEW_SESSION_TITLE = '新会话';
const SESSION_MESSAGE_MAX = 1000;
// 主会话数量上限：sessions.json 每条聊天都会整份重写，会话数无上限会让
// 单文件无限变大。超过上限时先回收最老且没有消息的空会话（不含默认会话）；
// 没有可回收的空会话就明确报错，绝不为了腾位置删掉有对话的会话。
const SESSION_MAX = 200;
// /history 单次响应上限：旧客户端仍可一次拿 200 条；更大的保留量靠向
// 前翻页读取，不用一次把 1000 条全塞进响应和前端列表。
const HISTORY_PAGE_MAX = 200;
const HISTORY_PAGE_DEFAULT = 50;
const STORE_VERSION = 1;

// 内存缓存：与旧 chat-historyCache 同思路，避免每次 /chat、/history 都读盘。
// 所有写操作都经 saveStore 落盘，保证缓存与文件一致。
let store = null;

// 只读保护：数据文件存在但读不出来（损坏/结构不对）时置位。
// 期间拒绝一切写入、且不做任何自动落盘，避免用重建出的空库覆盖掉
// 待人工恢复的原始文件；内存里仅保留按旧历史拼出的只读回退视图。
let storeReadOnly = false;

function nowIso() {
  return new Date().toISOString();
}

function emptyStore() {
  return { version: STORE_VERSION, sessions: [], messages: {} };
}

function statMtime(file) {
  try {
    return fs.statSync(file).mtime.toISOString();
  } catch {
    return nowIso();
  }
}

// 备份文件名唯一化：绝不覆盖已存在的备份
function uniquePath(base) {
  if (!fs.existsSync(base)) return base;

  let index = 1;
  let candidate = `${base}-${index}`;

  while (fs.existsSync(candidate)) {
    index++;
    candidate = `${base}-${index}`;
  }

  return candidate;
}

// 迁移旧数据时的补齐逻辑：与旧 loadChatHistory 完全一致，保证不丢字段、不丢条目
function migrateLegacyItems(list, fallbackCreatedAt) {
  return list
    .map(item =>
      item && typeof item === 'object'
        ? {
            ...item,
            id: item.id || crypto.randomUUID(),
            createdAt: item.createdAt || fallbackCreatedAt,
          }
        : item
    )
    .slice(-SESSION_MESSAGE_MAX);
}

function sanitizeStore(parsed) {
  const next = emptyStore();

  if (parsed && Array.isArray(parsed.sessions)) {
    for (const item of parsed.sessions) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id !== 'string' || !item.id) continue;

      const createdAt =
        typeof item.createdAt === 'string' && item.createdAt
          ? item.createdAt
          : nowIso();

      next.sessions.push({
        id: item.id,
        ...(typeof item.diaryEpoch === 'string' ? { diaryEpoch: item.diaryEpoch } : {}),
        title:
          typeof item.title === 'string' && item.title.trim()
            ? item.title.trim()
            : DEFAULT_SESSION_TITLE,
        // 会话归属（多用户上线前的 P0 阻断项）：旧数据没有这个字段，
        // 读盘时归到实例用户。单用户部署下等价于"全部属于本人"。
        userId:
          typeof item.userId === 'string' && item.userId.trim()
            ? item.userId.trim().slice(0, 120)
            : getInstanceUserId(),
        createdAt,
        updatedAt:
          typeof item.updatedAt === 'string' && item.updatedAt
            ? item.updatedAt
            : createdAt,
      });
    }
  }

  const source =
    parsed && parsed.messages && typeof parsed.messages === 'object'
      ? parsed.messages
      : {};

  const knownIds = new Set(next.sessions.map(meta => meta.id));

  // C5：messages 里存在但 sessions 里没有对应会话的 key（孤儿数据）。
  // 以 sessions 为权威：孤儿消息不并入任何会话，但必须显式告警，
  // 因为下一次 saveStore 会把它永久清掉，静默丢弃等于无声丢数据。
  const orphanIds = Object.keys(source).filter(id => !knownIds.has(id));

  if (orphanIds.length) {
    // 结构化记录（原两行人工告警保留）：孤儿 key 数是数据丢失风险，需可定位。
    logDataEvent({
      module: 'sessions',
      file: STORE_FILE,
      event: 'orphan_messages_detected',
      level: 'warn',
      action: 'pruned_on_next_write',
      extra: { count: orphanIds.length },
    });

    console.error(
      `Session store orphan messages detected: ${orphanIds.length} key(s) ` +
        `without a matching session -> ${orphanIds.join(', ')}`
    );
    console.error(
      '  这些消息不会并入任何会话，并将在下次写入时从文件中移除。' +
        '如需保留，请先手动备份 sessions.json。'
    );
  }

  for (const meta of next.sessions) {
    const list = Array.isArray(source[meta.id]) ? source[meta.id] : [];
    next.messages[meta.id] = list.slice(-SESSION_MESSAGE_MAX);
  }

  return next;
}

// 结构校验：文件必须是我们存下来的「会话库」形状。
// 合法 JSON 但不是该形状（例如被误写成数组或别的对象）同样按损坏处理，
// 否则会被当成空库静默覆盖，等于把用户数据丢掉。
function isStoreShape(value) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray(value.sessions)
  );
}

// 只读保护原因的短码 -> 人工可读文案。短码同时进结构化日志，便于 grep。
const READ_ONLY_REASON_TEXT = {
  read_error: '文件读取失败',
  json_parse_error: 'JSON 解析失败',
  invalid_shape: '内容不是会话库结构（缺少 sessions 数组）',
};

// 进入只读保护：原始文件保持原样不动，靠重命名/移走备份的动作一概不做，
// 因为文件留在原路径才最容易被人工发现与恢复；写入由 saveStore 统一拒绝。
//
// 结构化损坏事件已改由 corruption 契约调度器统一记录（见 server/corruption.js），
// 这里只负责置位 + 打印人工提示横幅。提示文案刻意不带 error.message：JSON 解析
// 报错的 message 会夹带文件片段，也就是用户的聊天内容。
function enterReadOnly(reason) {
  storeReadOnly = true;

  console.error('==================================================');
  console.error('会话数据文件不可用，已进入只读保护模式（写入全部被拒绝）');
  console.error(`  文件：${STORE_FILE}（保持原样，未被修改或删除）`);
  console.error(`  原因：${READ_ONLY_REASON_TEXT[reason] || reason}`);
  console.error(
    '  影响：/chat 的回复不会落盘；新建会话、清空、撤回都会返回失败。'
  );
  console.error('  处理：先手动备份该文件，再修复或移走它，然后重启服务。');
  console.error('==================================================');
}

// ---- P2-2 按会话分文件的存储辅助 ----
function sessionFileName(sessionId) {
  return `${crypto.createHash('sha256').update(String(sessionId)).digest('hex')}.json`;
}

// 旧库使用固定文件名。新分片在同一会话哈希后附加本次写入的版本号。
function indexedFileName(id, files) {
  const legacy = sessionFileName(id);
  const name = files?.[id] ?? legacy;
  const prefix = legacy.slice(0, -5) + '-';
  if (name === legacy || (typeof name === 'string' && name.startsWith(prefix) &&
      /^[0-9a-f]{32}\.json$/.test(name.slice(prefix.length)))) return name;
  return null;
}

function isSessionFileShape(value) {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.version === STORE_VERSION &&
    Array.isArray(value.messages)
  );
}

function readSessionMessages(fileName) {
  const file = path.join(SESSION_DIR, fileName);
  let text = null;
  let error = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (readError) {
    error = readError;
  }
  const outcome = handleCorruption(
    'sessions.session',
    { text, error },
    { file, module: 'sessions' }
  );
  if (outcome.corrupt) return [];
  return outcome.parsed.messages.slice(-SESSION_MESSAGE_MAX);
}

function estimatedStoreBytes(current) {
  let bytes = 0;
  for (const meta of current.sessions) {
    const list = current.messages[meta.id] || [];
    for (const item of list) bytes += (item && item.content ? item.content.length : 0) + 200;
  }
  return bytes;
}

// 损坏处理契约：本模块只负责判定"为什么坏了 / 是不是会话库形状"（detect），
// 恢复动作固定为"原地只读保护"（recover：不搬迁、不覆盖原始文件）。
// 统一入口 handleCorruption 会在恢复后记录一行结构化损坏事件。
registerCorruptionHandler('sessions', {
  detect(data) {
    if (data.error) {
      // 读取本身失败（EACCES / EISDIR / ...）与解析失败分开报，便于定位。
      return { corrupt: true, reason: 'read_error', error: data.error };
    }

    let parsed;

    try {
      parsed = JSON.parse(data.text);
    } catch (error) {
      return { corrupt: true, reason: 'json_parse_error', error };
    }

    // 合法 JSON 但不是会话库形状（如被误写成数组）同样按损坏处理，
    // 否则会被当成空库静默覆盖，等于把用户数据丢掉。
    if (!isStoreShape(parsed)) {
      return { corrupt: true, reason: 'invalid_shape' };
    }

    return { corrupt: false, parsed };
  },

  recover(context) {
    enterReadOnly(context.reason);

    return { action: 'read_only_protection' };
  },
});

// 单会话分文件的损坏处理：同样进入只读保护，不搬迁、不覆盖原文件。
registerCorruptionHandler('sessions.session', {
  detect(data) {
    if (data.error) return { corrupt: true, reason: 'read_error', error: data.error };
    let parsed;
    try {
      parsed = JSON.parse(data.text);
    } catch (error) {
      return { corrupt: true, reason: 'json_parse_error', error };
    }
    if (!isSessionFileShape(parsed)) return { corrupt: true, reason: 'invalid_shape' };
    return { corrupt: false, parsed };
  },
  recover(context) {
    enterReadOnly(context.reason);
    return { action: 'read_only_protection' };
  },
});

function tryReadStore() {
  let text = null;
  let error = null;

  try {
    text = fs.readFileSync(STORE_FILE, 'utf8');
  } catch (readError) {
    error = readError;
  }

  const outcome = handleCorruption(
    'sessions',
    { text, error },
    { file: STORE_FILE }
  );

  if (outcome.corrupt) return null;

  const result = sanitizeStore(outcome.parsed);
  if (outcome.parsed.storage === 'split') {
    result.storage = 'split';
    result.messageFiles = Object.create(null);
    for (const meta of result.sessions) {
      const name = indexedFileName(meta.id, outcome.parsed.messageFiles);
      if (!name) {
        enterReadOnly('invalid_shape');
        result.messages[meta.id] = [];
        continue;
      }
      result.messageFiles[meta.id] = name;
      result.messages[meta.id] = readSessionMessages(name);
    }
  }
  return result;
}

// 旧 chat-history.json 的损坏处理：跳过迁移、原文件保留（不搬迁、不删除）。
// 结构化事件里的 module 记为 'sessions'（对使用者而言它属于会话模块）。
registerCorruptionHandler('sessions.legacy', {
  detect(data) {
    if (data.error) {
      return { corrupt: true, reason: 'read_error', error: data.error };
    }

    try {
      const parsed = JSON.parse(data.text);
      return { corrupt: false, parsed: Array.isArray(parsed) ? parsed : [] };
    } catch (error) {
      return { corrupt: true, reason: 'json_parse_error', error };
    }
  },

  recover() {
    return { action: 'legacy_import_skipped', file: LEGACY_HISTORY_FILE };
  },
});

// 首次启动（无 sessions.json）：把旧的单份 chat-history.json 迁进「默认会话」。
// 先复制一份备份，原始文件原地保留，不做任何删除或覆盖。
function importLegacyHistory() {
  if (!fs.existsSync(LEGACY_HISTORY_FILE)) return false;

  let text = null;
  let error = null;

  try {
    text = fs.readFileSync(LEGACY_HISTORY_FILE, 'utf8');
  } catch (readError) {
    error = readError;
  }

  // 原实现打印 error.message：chat-history.json 的 JSON 解析报错会夹带
  // 聊天内容。改走统一损坏契约（只留 error.name / error.code），
  // 并保持"跳过迁移、不动原文件"。
  const outcome = handleCorruption(
    'sessions.legacy',
    { text, error },
    { file: LEGACY_HISTORY_FILE, module: 'sessions' }
  );

  if (outcome.corrupt) return false;

  const list = outcome.parsed;

  // 旧历史备份只留一份：迁移是在只读文件上做的，重复备份只会堆文件。
  // （只读保护模式下每次启动都会走一次迁移，故需要这个去重。）
  const backupPrefix = `${path.basename(LEGACY_HISTORY_FILE)}.pre-multisession.bak`;
  let hasBackup = false;

  try {
    hasBackup = fs
      .readdirSync(DATA_DIR)
      .some(name => name.startsWith(backupPrefix));
  } catch (error) {
    console.error('Legacy backup scan error:', error.message);
  }

  if (!hasBackup) {
    const backupPath = uniquePath(`${LEGACY_HISTORY_FILE}.pre-multisession.bak`);

    try {
      fs.copyFileSync(LEGACY_HISTORY_FILE, backupPath);
      console.log(`Legacy history backed up: ${backupPath}`);
    } catch (error) {
      console.error('Legacy history backup error:', error.message);
    }
  }

  const fallbackCreatedAt = statMtime(LEGACY_HISTORY_FILE);
  const messages = migrateLegacyItems(list, fallbackCreatedAt);

  store.sessions.push({
    id: DEFAULT_SESSION_ID,
    title: DEFAULT_SESSION_TITLE,
    userId: getInstanceUserId(),
    createdAt: (messages[0] && messages[0].createdAt) || fallbackCreatedAt,
    updatedAt:
      (messages[messages.length - 1] && messages[messages.length - 1].createdAt) ||
      fallbackCreatedAt,
  });
  store.messages[DEFAULT_SESSION_ID] = messages;

  console.log(
    `Legacy history migrated: ${messages.length} messages -> session "${DEFAULT_SESSION_ID}"`
  );

  return true;
}

function ensureDefaultSession() {
  if (store.sessions.some(item => item.id === DEFAULT_SESSION_ID)) return false;

  const t = nowIso();

  store.sessions.push({
    id: DEFAULT_SESSION_ID,
    title: DEFAULT_SESSION_TITLE,
    userId: getInstanceUserId(),
    createdAt: t,
    updatedAt: t,
  });
  store.messages[DEFAULT_SESSION_ID] = [];

  return true;
}

function loadStore() {
  if (store) return store;

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (error) {
    console.error('Session data dir error:', error.message);
    logDataEvent({
      module: 'sessions',
      file: DATA_DIR,
      event: 'data_dir_error',
      error,
      action: 'continuing',
    });
  }

  let loadedFromDisk = false;

  if (fs.existsSync(STORE_FILE)) {
    const parsed = tryReadStore();

    if (parsed) {
      store = parsed;
      loadedFromDisk = true;
    }
  }

  if (!loadedFromDisk) {
    store = emptyStore();
    importLegacyHistory();
  }

  // 保证「默认会话」始终存在：无 sessionId 的旧客户端请求全部落到它上面
  const addedDefault = ensureDefaultSession();

  // 只读保护下不做任何自动落盘：磁盘上的原始文件必须原封不动，
  // 内存里这份只是给 /sessions、/history 读的回退视图。
  if (storeReadOnly) return store;

  if (!loadedFromDisk || addedDefault) {
    saveStore({ dirtySessionId: DEFAULT_SESSION_ID });
  }

  return store;
}

function removeRetiredFile(name) {
  try {
    fs.rmSync(path.join(SESSION_DIR, name), { force: true });
  } catch (error) {
    console.warn('Session file cleanup failed:', error.message);
  }
}

// 落盘。返回是否成功——调用方据此回滚内存并向上报错，
// 绝不允许"写失败了还当成功"这种静默丢数据的行为。
function saveStore(options = {}) {
  if (storeReadOnly) {
    console.error(
      'Session store write refused: read-only protection is active ->',
      STORE_FILE
    );
    return false;
  }

  const dirtySessionId = options && options.dirtySessionId;

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });

    // 小库保持单文件；大库（或已经迁移过的库）按会话拆文件，索引只存元数据，
    // 每次 /chat 只重写当前会话的那一个文件。
    const split =
      store.storage === 'split' || estimatedStoreBytes(store) > SPLIT_THRESHOLD_BYTES;

    if (!split) {
      writeFileAtomicSync(STORE_FILE, JSON.stringify(store, null, 2));
      console.log('Session store saved:', store.sessions.length, 'sessions');
      return true;
    }

    fs.mkdirSync(SESSION_DIR, { recursive: true });
    // 索引是提交点。不能覆盖当前索引指向的分片，否则索引写失败时
    // 回滚内存后，重启仍会读到未提交的消息。创建和追加也会改变元数据。
    const previous = store.messageFiles || Object.create(null);
    const messageFiles = Object.create(null);
    const staged = [];
    try {
      for (const { id } of store.sessions) {
        if (id !== dirtySessionId && previous[id]) {
          messageFiles[id] = previous[id];
          continue;
        }
        const suffix = crypto.randomBytes(16).toString('hex');
        const name = sessionFileName(id).replace('.json', '-' + suffix + '.json');
        writeFileAtomicSync(
          path.join(SESSION_DIR, name),
          JSON.stringify({ version: STORE_VERSION, sessionId: id, messages: store.messages[id] || [] })
        );
        staged.push(name);
        messageFiles[id] = name;
      }
      writeFileAtomicSync(STORE_FILE, JSON.stringify({
        version: STORE_VERSION,
        storage: 'split',
        sessions: store.sessions,
        messages: {},
        messageFiles,
      }, null, 2));
    } catch (error) {
      for (const name of staged) removeRetiredFile(name);
      throw error;
    }
    store.storage = 'split';
    store.messageFiles = messageFiles;

    // 只回收本次明确替换或删除的分片。旧版漏登记的文件可能仍含用户数据。
    for (const [id, name] of Object.entries(previous)) {
      if (name !== messageFiles[id]) removeRetiredFile(name);
    }

    console.log(
      `Session store saved (split): ${store.sessions.length} sessions, wrote ${staged.length} message file(s)`
    );
    return true;
  } catch (error) {
    console.error(
      'Session store save FAILED:',
      error.message,
      '->',
      STORE_FILE
    );
    logDataEvent({
      module: 'sessions',
      file: STORE_FILE,
      event: 'store_write_failed',
      error,
      action: 'write_failed',
    });
    return false;
  }
}

function findMeta(sessionId) {
  return store.sessions.find(item => item.id === sessionId) || null;
}

// ---- 对外 API ----

// userId 非空时只列出该用户名的会话（HTTP 层必须传）。
// 不传保持旧行为：返回全部（内部索引/兼容调用）。
function listSessions(userId = null) {
  const current = loadStore();
  const owner =
    typeof userId === 'string' && userId.trim() ? userId.trim() : null;

  return current.sessions
    .filter(meta => !owner || meta.userId === owner)
    .map(meta => ({
      id: meta.id,
      title: meta.title,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      messageCount: (current.messages[meta.id] || []).length,
    }))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
}

function getSession(sessionId) {
  const current = loadStore();
  const meta = findMeta(sessionId);

  if (!meta) return null;

  return {
    id: meta.id,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    messageCount: (current.messages[meta.id] || []).length,
  };
}

// ---- 会话归属校验（多用户上线前的 P0 阻断项） ----
// 会话本身没有归属维度时，`GET /history?sessionId=X` 等于「知道 id 就能读」。
// 这里补上归属判断，读/写两侧共用：
//   userId 为空  → 不做限制（内部调用，保持既有行为）
//   userId 非空  → 必须与会话 userId 一致
function sessionOwnerAllows(meta, userId) {
  const owner =
    typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  if (!owner) return true;
  return Boolean(meta && meta.userId === owner);
}

// 返回 { ok, reason }：'not-found' / 'forbidden'。
// 调用方通常把两者都映射成 404——会话 id 是 UUID，不泄露"存在但无权"。
function checkSessionOwnership(sessionId, userId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return { ok: false, reason: 'invalid' };
  }

  // findMeta 只读内存，必须先确保 store 已加载（与 getSession 同一前置）。
  loadStore();

  const meta = findMeta(sessionId.trim());

  if (!meta) return { ok: false, reason: 'not-found' };
  if (!sessionOwnerAllows(meta, userId)) return { ok: false, reason: 'forbidden' };

  return { ok: true, reason: null };
}

// 归属感知的会话读取：无权时返回 null（与不存在同形）。
function getSessionForUser(sessionId, userId) {
  const access = checkSessionOwnership(sessionId, userId);
  if (!access.ok) return null;
  return getSession(sessionId);
}

// 回收最老的空会话：只回收没有消息、且不是默认会话的空壳。
// 有对话的会话一律不删——容量压力不能变成"删掉用户的聊天记录"。
function pruneEmptySessions(current) {
  const candidates = current.sessions
    .filter(meta => meta.id !== DEFAULT_SESSION_ID)
    .filter(meta => (current.messages[meta.id] || []).length === 0)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  const removed = [];
  while (current.sessions.length >= SESSION_MAX && candidates.length) {
    const victim = candidates.shift();
    current.sessions = current.sessions.filter(item => item.id !== victim.id);
    delete current.messages[victim.id];
    removed.push(victim);
  }
  return removed;
}

function createSession({ title, userId = null } = {}) {
  const current = loadStore();
  const t = nowIso();

  // 会话数量上限：先回收空会话；没有可回收的就明确拒绝，绝不删有内容的会话。
  let pruned = [];
  if (current.sessions.length >= SESSION_MAX) {
    pruned = pruneEmptySessions(current);
    if (current.sessions.length >= SESSION_MAX) {
      const limitError = new Error('会话数量已达上限');
      limitError.code = 'session_limit';
      throw limitError;
    }
  }

  const meta = {
    id: crypto.randomUUID(),
    title:
      typeof title === 'string' && title.trim()
        ? title.trim().slice(0, 60)
        : NEW_SESSION_TITLE,
    // 归属用户由服务端身份决定；不传时归到实例用户（内部调用/旧调用点）。
    userId:
      typeof userId === 'string' && userId.trim()
        ? userId.trim().slice(0, 120)
        : getInstanceUserId(),
    createdAt: t,
    updatedAt: t,
  };

  current.sessions.push(meta);
  current.messages[meta.id] = [];

  if (!saveStore({ dirtySessionId: meta.id })) {
    // 落盘失败：回滚内存，保证内存视图与磁盘事实一致
    current.sessions.pop();
    delete current.messages[meta.id];
    for (const restored of pruned) {
      current.sessions.push(restored);
      current.messages[restored.id] = [];
    }
    return null;
  }

  if (pruned.length) {
    logDataEvent({
      module: 'sessions',
      file: STORE_FILE,
      event: 'session_pruned',
      level: 'info',
      reason: 'session_limit',
      action: 'prune_empty_sessions',
      extra: { removed: pruned.length },
    });
  }

  return { ...meta, messageCount: 0 };
}

// 首条用户消息到达后给占位标题的会话自动命名。
// 只改占位标题，绝不覆盖用户自定义过的名字。
function renameSessionFromFirstMessage(sessionId, userText) {
  if (typeof userText !== 'string') return null;
  const clean = userText.replace(/\s+/g, ' ').trim();
  if (!clean) return null;

  const current = loadStore();
  const meta = current.sessions.find((item) => item.id === sessionId);
  if (!meta) return null;

  const placeholders = [NEW_SESSION_TITLE, '新对话', DEFAULT_SESSION_TITLE];
  if (!placeholders.includes(meta.title)) return meta.title;

  const previous = { title: meta.title, updatedAt: meta.updatedAt };
  const title = clean.slice(0, 16);
  meta.title = title;
  meta.updatedAt = nowIso();
  if (!saveStore()) {
    Object.assign(meta, previous);
    return null;
  }
  return title;
}

// 返回给调用方的消息副本：附件也复制，避免 /history 标注 expired 时
// 反向修改内存缓存，再被后续 saveStore 写回文件。
// 2026-11-22：历史里可能残留模型写成正文的工具协议块。读取时统一剥掉，
// 既避免旧气泡继续显示裸协议，也避免模型读到自己的旧协议文本后反复模仿。
const { stripToolProtocolText, looksLikeToolProtocol } = require('./textual-tool-calls');

function cloneMessage(item) {
  const copy = { ...item };
  if (
    copy.role === 'assistant' &&
    typeof copy.content === 'string' &&
    looksLikeToolProtocol(copy.content)
  ) {
    copy.content =
      stripToolProtocolText(copy.content) ||
      '（这条消息原本是一次未能执行的工具调用）';
  }
  if (Array.isArray(item.attachments)) {
    copy.attachments = item.attachments.map(att =>
      att && typeof att === 'object' ? { ...att } : att
    );
  }
  if (Array.isArray(item.files)) {
    copy.files = item.files.map(file =>
      file && typeof file === 'object' ? { ...file } : file
    );
  }
  if (Array.isArray(item.toolSteps)) {
    copy.toolSteps = item.toolSteps.map(step =>
      step && typeof step === 'object' ? { ...step } : step
    );
  }
  if (item.voice && typeof item.voice === 'object') {
    copy.voice = { ...item.voice };
  }
  return copy;
}

// 读取某会话消息。会话不存在返回 null（调用方据此回 404）；
// 会话存在但为空返回 []（合法空会话）。
// 默认返回全部保留消息（上限 SESSION_MESSAGE_MAX），供上下文/撤回等内部
// 路径使用；/history 页面读取走 getHistoryPage，不拿全量。
function getMessages(sessionId, limit) {
  const current = loadStore();

  if (!findMeta(sessionId)) return null;

  const list = current.messages[sessionId] || [];
  const cap =
    Number.isFinite(limit) && limit > 0
      ? Math.min(limit, SESSION_MESSAGE_MAX)
      : SESSION_MESSAGE_MAX;

  return list.slice(-cap).map(cloneMessage);
}

// /history 的游标分页：before 是当前页最早一条消息的 id。
// 返回 { items, hasMore, nextCursor, invalidCursor, total }。
// nextCursor 只在 hasMore=true 时给出，客户端据此继续向前加载。
function getHistoryPage(sessionId, { limit, before } = {}) {
  const current = loadStore();

  if (!findMeta(sessionId)) return null;

  const list = current.messages[sessionId] || [];
  const requested =
    Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : HISTORY_PAGE_DEFAULT;
  const pageSize = Math.min(Math.max(requested, 1), HISTORY_PAGE_MAX);

  let end = list.length;

  if (typeof before === 'string' && before) {
    const index = list.findIndex(item => item && item.id === before);
    if (index < 0) {
      return {
        items: [],
        hasMore: false,
        nextCursor: null,
        invalidCursor: true,
        total: list.length,
      };
    }
    end = index;
  }

  const start = Math.max(0, end - pageSize);
  const items = list.slice(start, end).map(cloneMessage);
  const hasMore = start > 0;
  const nextCursor =
    hasMore && items.length && typeof items[0].id === 'string'
      ? items[0].id
      : null;

  return {
    items,
    hasMore,
    nextCursor,
    invalidCursor: false,
    total: list.length,
  };
}

// 追加消息到指定会话，返回带 id/createdAt 的消息数组；会话不存在返回 null
// 附件（多模态图片）形状校验：只透传干净字段，防脏数据落库
function sanitizeAttachments(list) {
  if (!Array.isArray(list) || !list.length) return undefined;

  const items = [];
  for (const raw of list.slice(0, 4)) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.id !== 'string' || !raw.id) continue;
    const kind = raw.kind === 'sticker' ? 'sticker' : 'image';
    const mime = typeof raw.mime === 'string' ? raw.mime : 'image/png';
    const name =
      typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 100)
        : undefined;
    items.push(name ? { id: raw.id, kind, mime, name } : { id: raw.id, kind, mime });
  }

  return items.length ? items : undefined;
}

// 文件附件（非图片）：只落可展示元数据，正文与本地路径都不进会话历史。
// 下一轮上下文靠这些元数据告诉模型「资料已上传过」，不用再让用户重传。
function sanitizeFiles(list) {
  if (!Array.isArray(list) || !list.length) return undefined;

  const items = [];
  for (const raw of list.slice(0, 4)) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.id !== 'string' || !raw.id) continue;
    const name = typeof raw.name === 'string' ? raw.name.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
    if (!name) continue;
    const mime = typeof raw.mime === 'string' ? raw.mime.slice(0, 80) : '';
    const size = Number.isFinite(raw.size) && raw.size >= 0 ? Math.round(raw.size) : 0;
    items.push({ id: raw.id, name, mime, size });
  }

  return items.length ? items : undefined;
}

// Agent 工具摘要：这是 appendMessages 白名单里继 attachments 之后第二个可选字段——
// 之前未知字段会被静默丢弃，导致摘要存不下、读不回（已实测确认）。
// 硬约束：只存 {name, ok, summary, durationMs, evidence?} + 受控例外 pendingConfirmation
// （evidence 仅状态/计数/字节/截断等白名单元数据；pendingConfirmation 为工作区写入确认凭据），
// 禁敏感参数原文、记忆原文与模型内部推理；条数、字段长度全部钳制。
const TOOL_STEPS_MAX = 10;

// pendingConfirmation 白名单：只有形状完全合法的凭据才透传，其余静默丢弃
// （缺凭据的确认行前端无法执行，存脏数据不如不存）。
// P1：凭据带 op（write/edit/move/delete/exec），mode 不再限定三种写入模式——
// edit/move/delete 的 mode 是展示标签（edit / move / soft_delete），exec 是命令名。
const PENDING_OPS = Object.freeze(['write', 'edit', 'move', 'delete', 'exec']);
function sanitizePendingConfirmation(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const id =
    typeof raw.id === 'string' && /^wsw_[0-9a-f]{24}$/.test(raw.id) ? raw.id : '';
  const op =
    typeof raw.op === 'string' && PENDING_OPS.includes(raw.op) ? raw.op : 'write';
  const relPath =
    typeof raw.path === 'string' && raw.path.trim() && raw.path.length <= 512
      ? raw.path
      : '';
  const mode =
    typeof raw.mode === 'string' && /^[a-z0-9_.-]{1,32}$/i.test(raw.mode)
      ? raw.mode
      : '';
  const bytes =
    typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes >= 0
      ? Math.round(raw.bytes)
      : -1;
  if (!id || !relPath || !mode || bytes < 0) return undefined;
  return { id, op, path: relPath, mode, bytes };
}

function sanitizeToolSteps(list) {
  if (!Array.isArray(list) || !list.length) return undefined;

  const items = [];
  for (const raw of list.slice(0, TOOL_STEPS_MAX)) {
    if (!raw || typeof raw !== 'object') continue;

    const name =
      typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 40)
        : '';
    if (!name) continue;

    const ok = raw.ok === true;
    const summary =
      typeof raw.summary === 'string' && raw.summary.trim()
        ? truncateText(raw.summary.trim(), 120)
        : '';
    const durationMs =
      typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
        ? Math.max(0, Math.round(raw.durationMs))
        : null;

    const pendingConfirmation = sanitizePendingConfirmation(raw.pendingConfirmation);
    const evidence = sanitizeToolEvidence(raw.evidence);
    items.push({
      name,
      ok,
      summary,
      ...(durationMs !== null ? { durationMs } : {}),
      ...(pendingConfirmation ? { pendingConfirmation } : {}),
      ...(evidence ? { evidence } : {}),
    });
  }

  return items.length ? items : undefined;
}

// W1：本轮工具回执状态。旧消息没有该字段时保持缺失（不推断），
// 新 Agent 轮次由 completeChatTurn 显式写入。
const RECEIPT_STATUSES = new Set([
  'executed',
  'failed',
  'pending',
  'no_tool_calls',
  'not_applicable',
]);

function sanitizeReceiptStatus(value) {
  return typeof value === 'string' && RECEIPT_STATUSES.has(value) ? value : undefined;
}

// 语音元数据只接受服务端自己的音频路径（/voice/audio/<sha256>.wav），
// 防止会话文件被塞入任意 URL；muted 是单条消息的“转成文字”开关。
const VOICE_URL_RE = /^\/voice\/audio\/[a-f0-9]{64}\.wav$/;

function sanitizeVoice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const url = typeof value.url === 'string' ? value.url.trim() : '';
  if (!VOICE_URL_RE.test(url)) return null;
  return { url, muted: value.muted === true };
}

function appendMessagesDetailed(sessionId, messages) {
  const current = loadStore();
  const meta = findMeta(sessionId);

  if (!meta) return { messages: null, trimmed: [] };

  const createdAt = nowIso();

  const stamped = messages.map(item => {
    const attachments = sanitizeAttachments(item.attachments);
    const files = sanitizeFiles(item.files);
    const toolSteps = sanitizeToolSteps(item.toolSteps);
    const receiptStatus = sanitizeReceiptStatus(item.receiptStatus);
    const voice = sanitizeVoice(item.voice);

    return {
      id: item.id || crypto.randomUUID(),
      role: item.role,
      content: String(item.content),
      createdAt: item.createdAt || createdAt,
      // 无附件的消息不带该字段，保持旧消息结构完全一致
      ...(attachments ? { attachments } : {}),
      // 文件附件元数据（id/名称/类型/大小）：正文不落库，只用于后续轮次提醒模型资料已存在
      ...(files ? { files } : {}),
      // 无工具摘要的消息同样不带该字段（普通聊天零变化）
      ...(toolSteps ? { toolSteps } : {}),
      // W1：只有新 Agent 轮次显式写入；旧消息保持无字段
      ...(receiptStatus ? { receiptStatus } : {}),
      // 语音条：只有真正合成成功的 assistant 消息才带
      ...(voice ? { voice } : {}),
    };
  });

  const existing = current.messages[sessionId] || [];
  const prevUpdatedAt = meta.updatedAt;
  const combined = [...existing, ...stamped];
  const overflow = Math.max(0, combined.length - SESSION_MESSAGE_MAX);
  const trimmed = overflow ? combined.slice(0, overflow) : [];

  current.messages[sessionId] = combined.slice(-SESSION_MESSAGE_MAX);
  meta.updatedAt = createdAt;

  if (!saveStore({ dirtySessionId: sessionId })) {
    // 落盘失败：回滚内存，避免内存里多出磁盘上不存在的消息
    current.messages[sessionId] = existing;
    meta.updatedAt = prevUpdatedAt;
    return { messages: null, trimmed: [] };
  }

  if (trimmed.length) syncDiary(meta, trimmed, 'trim');
  return { messages: stamped, trimmed };
}

// 更新单条 assistant 消息的语音元数据（首次挂载或切换 muted）。
// 只允许合并到已有语音条上：没有合法 voice.url 时返回 voice_missing。
function updateMessageVoice(sessionId, messageId, patch = {}) {
  const current = loadStore();

  if (!findMeta(sessionId)) return { ok: false, reason: 'not_found' };

  const list = current.messages[sessionId] || [];
  const index = list.findIndex(
    item => item && item.id === messageId && item.role === 'assistant'
  );
  if (index < 0) return { ok: false, reason: 'not_found' };

  const target = list[index];
  const nextVoice = sanitizeVoice({ ...(target.voice || {}), ...(patch || {}) });
  if (!nextVoice) return { ok: false, reason: 'voice_missing' };

  const nextList = list.slice();
  nextList[index] = { ...target, voice: nextVoice };
  current.messages[sessionId] = nextList;

  if (!saveStore({ dirtySessionId: sessionId })) {
    // 落盘失败：恢复原数组，避免内存与磁盘分叉
    current.messages[sessionId] = list;
    return { ok: false, reason: 'store_unavailable' };
  }

  return { ok: true, voice: nextVoice };
}

function appendMessages(sessionId, messages) {
  return appendMessagesDetailed(sessionId, messages).messages;
}

// 用给定数组整体替换某会话消息（撤回/清理用）。刻意不改 updatedAt：
// updatedAt 语义是"最后一条消息时间"，只由 appendMessages 推进。
function replaceMessages(sessionId, messages, { clearDiary = false } = {}) {
  const current = loadStore();

  const meta = findMeta(sessionId);
  if (!meta) return false;
  const before = { ...meta };
  if (clearDiary) meta.diaryEpoch = crypto.randomUUID();

  const prev = current.messages[sessionId] || [];

  current.messages[sessionId] = messages.slice(-SESSION_MESSAGE_MAX);

  if (!saveStore({ dirtySessionId: sessionId })) {
    // 落盘失败：回滚内存，避免撤回/清空只在内存里生效
    current.messages[sessionId] = prev;
    if (clearDiary) Object.assign(meta, { diaryEpoch: before.diaryEpoch });
    return false;
  }

  if (clearDiary) syncDiary(before, [], 'clear');
  else {
    const kept = new Map(current.messages[sessionId].map(m => [m.id, m]));
    syncDiary(before, prev.filter(m => {
      const next = kept.get(m.id);
      return !next || next.content !== m.content || next.createdAt !== m.createdAt || next.role !== m.role;
    }), 'recall');
  }
  return true;
}

// 全库消息视图：撤回/清理后判断图片附件是否还有别处引用（决定能否删文件）。
// 会话数 × 保留上限，全量合并只用于撤回/清理后的附件引用检查。
function getAllMessages() {
  const current = loadStore();
  const all = [];
  for (const meta of current.sessions) {
    const list = current.messages[meta.id];
    if (Array.isArray(list)) all.push(...list);
  }
  return all;
}

// 删除整个会话：元信息与该会话消息一并移除。跨会话共享的长期记忆
// （memory.json 的贡献归属）与全局情绪状态不属于会话库，刻意不动。
// 「默认会话始终存在」是本模块不变量：删掉 default 会立即重建一个空的，
// 客户端切回 DEFAULT_SESSION_ID 永远不会踩到悬空 id。
// 会话不存在返回 null（调用方据此回 404）；落盘失败回滚内存并返回 false，
// 绝不允许"内存删了磁盘还在"的静默不一致。
function deleteSession(sessionId) {
  const current = loadStore();
  const index = current.sessions.findIndex(item => item.id === sessionId);

  if (index < 0) return null;

  const removedMeta = current.sessions[index];
  const removedMessages = current.messages[sessionId];

  current.sessions.splice(index, 1);
  delete current.messages[sessionId];

  // 维持默认会话不变量：删除的是 default 时补一个空的回来
  const recreated = ensureDefaultSession();

  if (!saveStore({ dirtySessionId: recreated ? DEFAULT_SESSION_ID : null })) {
    if (recreated) current.sessions.pop();
    // 落盘失败：回滚内存，保证内存视图与磁盘事实一致
    current.sessions.splice(index, 0, removedMeta);
    current.messages[sessionId] = removedMessages;
    return false;
  }

  syncDiary(removedMeta, [], 'clear');
  return true;
}

const diary = createDiary(sessionId => {
  const current = loadStore();
  const meta = findMeta(sessionId);
  return meta && { meta, messages: current.messages[sessionId] || [] };
});

module.exports = {
  diary,
  DEFAULT_SESSION_ID,
  DEFAULT_SESSION_TITLE,
  NEW_SESSION_TITLE,
  SESSION_MESSAGE_MAX,
  SESSION_MAX,
  HISTORY_PAGE_MAX,
  HISTORY_PAGE_DEFAULT,
  getHistoryPage,
  DATA_DIR,
  STORE_FILE,
  LEGACY_HISTORY_FILE,
  listSessions,
  getSession,
  getSessionForUser,
  checkSessionOwnership,
  createSession,
  getMessages,
  appendMessages,
  appendMessagesDetailed,
  updateMessageVoice,
  replaceMessages,
  getAllMessages,
  deleteSession,
  renameSessionFromFirstMessage,
};
