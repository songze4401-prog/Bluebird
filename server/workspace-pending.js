/**
 * 工作区写入确认往返（任务书接法 a：主聊轻量确认，2026-11-19）。
 *
 * 主聊直连路径里 workspace_write 不再直接落盘：工具层创建一条**待确认写入**
 * 记录（含完整写入参数），随 toolSteps 附到 assistant 消息；用户在聊天里
 * 点「确认写入 / 取消」→ POST /workspace/pending/:id/confirm|reject →
 * 确认后才执行真正的沙箱写入（路径/配额/备份在确认时全部重查）。
 *
 * 设计约束（与仓库既有存储纪律一致）：
 * - 独立 JSON 文件 `BLUEBIRD_DATA_DIR/workspace-pending.json`（不在 workspace/
 *   目录里，避免被 workspace_list 看见、也避免被写工具触碰）；
 * - atomic-write 原子落盘；损坏时隔离改名（.corrupt-<ts>）并按空库继续，
 *   绝不覆盖用户文件；
 * - 记录带 sessionId + userId 归属：确认/取消必须同会话同用户，跨会话/跨用户
 *   一律 forbidden；
 * - TTL 15 分钟，惰性清除；全局 20 条 / 单会话 3 条上限，超限顶掉最旧；
 * - content 明文存于待确认记录（确认时要按原参数执行），与工作区文件本身的
 *   明文存储同级；记录不进日志、不进监控正文。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');

const LIMITS = Object.freeze({
  pendingMax: 20,
  perSessionMax: 3,
  ttlMs: 15 * 60 * 1000,
  pathMax: 512,
  contentMaxBytes: 256 * 1024,
});

const MODES = Object.freeze(['create', 'overwrite', 'append']);

// P1：待确认记录从「只支持写入」升为多 op。v1 记录（无 op 字段）读出来按 write 处理，
// 磁盘上不改写（回滚时 v1 代码仍能读自己写过的记录，只有新记录需要清库，见规格 §4.8）。
const OPS = Object.freeze(['write', 'edit', 'move', 'delete', 'exec']);
const SCHEMA_VERSION = 2;

const { DATA_DIR } = require('./data-dir');
const STORE_FILE = path.join(DATA_DIR, 'workspace-pending.json');

function nowIso() {
  return new Date().toISOString();
}

function loadStore() {
  let raw;
  try {
    raw = fs.readFileSync(STORE_FILE, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    // 读不出（权限等）→ 按空库继续，不让确认存储拖死主链路；下次保存会重建。
    console.warn(`[workspace-pending] 存储读取失败（${error.code || 'io_error'}），按空库处理`);
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed && parsed.pending) ? parsed.pending : [];
    return list
      .filter(item => item && typeof item === 'object' && typeof item.id === 'string')
      // v1 记录没有 op：只在内存补 write，不回写磁盘。
      .map(item => (typeof item.op === 'string' && OPS.includes(item.op) ? item : { ...item, op: 'write' }));
  } catch (_) {
    // 损坏隔离：改名留证，按空库继续（与 memory/emotion 的 .corrupt-<ts> 同语义）。
    try {
      fs.renameSync(STORE_FILE, `${STORE_FILE}.corrupt-${Date.now()}`);
    } catch (_) {
      // 改名失败也不阻塞：下次成功保存会覆盖坏文件。
    }
    console.warn('[workspace-pending] 存储损坏，已隔离为 .corrupt-* 并按空库继续');
    return [];
  }
}

function saveStore(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomicSync(
    STORE_FILE,
    `${JSON.stringify({ schemaVersion: SCHEMA_VERSION, pending: list }, null, 2)}\n`
  );
}

function purgeExpired(list) {
  const now = Date.now();
  const kept = list.filter(item => {
    const expires = Date.parse(item.expiresAt || '');
    return Number.isFinite(expires) && expires > now;
  });
  return kept;
}

function persist(list) {
  saveStore(list);
  return list;
}

/**
 * 校验各 op 的 payload，返回要展开进记录的字段（失败抛 workspace_pending_invalid）。
 * 这里只做形状与上限校验：路径沙箱、扩展名白名单、配额仍由工具层在确认执行时重查
 * （创建到确认之间目录可能变化，不能把预检当放行凭据）。
 */
function validatePayload(op, payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const isRelPath = value =>
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= LIMITS.pathMax &&
    !value.includes('\0');

  if (op === 'write') {
    if (!isRelPath(data.path)) {
      throw toolStoreError('workspace_pending_invalid', `path 必须是 1-${LIMITS.pathMax} 字符的相对路径`);
    }
    if (!MODES.includes(data.mode)) {
      throw toolStoreError('workspace_pending_invalid', 'mode 必须是 create / overwrite / append');
    }
    if (typeof data.content !== 'string') {
      throw toolStoreError('workspace_pending_invalid', 'content 必须是字符串');
    }
    const bytes = Buffer.byteLength(data.content, 'utf8');
    if (bytes > LIMITS.contentMaxBytes) {
      throw toolStoreError('workspace_pending_invalid', `content 超过单文件 ${LIMITS.contentMaxBytes} 字节上限`);
    }
    return { path: data.path, mode: data.mode, content: data.content, bytes };
  }

  if (op === 'edit') {
    if (!isRelPath(data.path)) {
      throw toolStoreError('workspace_pending_invalid', `path 必须是 1-${LIMITS.pathMax} 字符的相对路径`);
    }
    if (typeof data.oldString !== 'string' || !data.oldString) {
      throw toolStoreError('workspace_pending_invalid', 'oldString 必须是非空字符串');
    }
    if (typeof data.newString !== 'string') {
      throw toolStoreError('workspace_pending_invalid', 'newString 必须是字符串');
    }
    const oldBytes = Buffer.byteLength(data.oldString, 'utf8');
    const newBytes = Buffer.byteLength(data.newString, 'utf8');
    if (
      oldBytes > LIMITS.contentMaxBytes ||
      newBytes > LIMITS.contentMaxBytes ||
      oldBytes + newBytes > LIMITS.contentMaxBytes
    ) {
      throw toolStoreError(
        'workspace_pending_invalid',
        `oldString 与 newString 合计不得超过 ${LIMITS.contentMaxBytes} 字节`
      );
    }
    if (data.replaceAll !== undefined && typeof data.replaceAll !== 'boolean') {
      throw toolStoreError('workspace_pending_invalid', 'replaceAll 必须是布尔值');
    }
    if (data.expectedVersion !== undefined && !/^[a-f0-9]{64}$/.test(String(data.expectedVersion))) {
      throw toolStoreError('workspace_pending_invalid', 'expectedVersion 必须是 64 位小写十六进制 sha256');
    }
    return {
      path: data.path,
      oldString: data.oldString,
      newString: data.newString,
      replaceAll: data.replaceAll === true,
      ...(data.expectedVersion ? { expectedVersion: String(data.expectedVersion) } : {}),
      bytes: newBytes,
    };
  }

  if (op === 'move') {
    if (!isRelPath(data.from)) {
      throw toolStoreError('workspace_pending_invalid', `from 必须是 1-${LIMITS.pathMax} 字符的相对路径`);
    }
    if (!isRelPath(data.to)) {
      throw toolStoreError('workspace_pending_invalid', `to 必须是 1-${LIMITS.pathMax} 字符的相对路径`);
    }
    return { from: data.from, to: data.to, bytes: 0 };
  }

  if (op === 'delete') {
    if (!isRelPath(data.path)) {
      throw toolStoreError('workspace_pending_invalid', `path 必须是 1-${LIMITS.pathMax} 字符的相对路径`);
    }
    return { path: data.path, bytes: 0 };
  }

  if (op === 'exec') {
    // P2 才注册该工具；存储层只校验形状，命令白名单由工具层在 P2 收紧。
    if (typeof data.command !== 'string' || !data.command.trim()) {
      throw toolStoreError('workspace_pending_invalid', 'command 必须是非空字符串');
    }
    return {
      command: data.command,
      args: Array.isArray(data.args) ? data.args.map(String) : [],
      cwd: typeof data.cwd === 'string' && data.cwd.trim() ? data.cwd : '.',
      timeoutMs: Number.isFinite(data.timeoutMs) ? Math.floor(data.timeoutMs) : 0,
      bytes: 0,
    };
  }

  throw toolStoreError('workspace_pending_invalid', 'op 非法');
}

/**
 * 创建待确认操作（多 op 统一入口）。参数校验在这里做（fail-fast 给模型清晰错误），
 * 确认执行时会用同一套沙箱逻辑重查（防 TOCTOU）。
 */
function createPendingOp({ sessionId, userId, op, payload } = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw toolStoreError('workspace_pending_invalid', '缺少 sessionId');
  }
  if (!OPS.includes(op)) {
    throw toolStoreError('workspace_pending_invalid', 'op 非法');
  }
  const checked = validatePayload(op, payload);

  let list = purgeExpired(loadStore());
  const record = {
    id: `wsw_${crypto.randomBytes(12).toString('hex')}`,
    sessionId,
    userId: typeof userId === 'string' && userId ? userId : null,
    op,
    ...checked,
    createdAt: nowIso(),
    expiresAt: new Date(Date.now() + LIMITS.ttlMs).toISOString(),
  };

  // 单会话上限：同会话最旧的未确认记录被顶掉（模型连发多个操作时只留最近几条）。
  const sameSession = list.filter(item => item.sessionId === sessionId);
  if (sameSession.length >= LIMITS.perSessionMax) {
    list = list.filter(item => item !== sameSession[0]);
  }
  // 全局上限：最旧的被顶掉。
  if (list.length >= LIMITS.pendingMax) {
    list = list.slice(list.length - LIMITS.pendingMax + 1);
  }
  list.push(record);
  persist(list);
  return record;
}

/**
 * 创建待确认写入（op:'write' 的薄封装）：让既有调用点与测试零改动。
 */
function createPendingWrite(args = {}) {
  return createPendingOp({
    sessionId: args.sessionId,
    userId: args.userId,
    op: 'write',
    payload: { path: args.path, mode: args.mode, content: args.content },
  });
}

/**
 * 取一条待确认写入（校验归属 + TTL）。返回：
 * { status: 'ok'|'not_found'|'expired'|'forbidden', record? }
 */
function getPendingWrite(id, { sessionId, userId } = {}) {
  if (typeof id !== 'string' || !id.trim()) {
    return { status: 'not_found' };
  }
  // 刻意不做全局预清洗：目标记录若已过期要显式返回 expired（API 层据此给
  // 409「请重新发起」，而不是伪装成不存在）；其余过期条目在移除目标时顺手清理。
  const list = loadStore();
  const index = list.findIndex(item => item.id === id);
  if (index === -1) return { status: 'not_found' };
  const record = list[index];
  const expires = Date.parse(record.expiresAt || '');
  if (!Number.isFinite(expires) || expires <= Date.now()) {
    persist(purgeExpired(list));
    return { status: 'expired' };
  }
  if (record.sessionId !== sessionId) {
    return { status: 'forbidden' };
  }
  if (record.userId && userId && record.userId !== userId) {
    return { status: 'forbidden' };
  }
  return { status: 'ok', record };
}

/** 消费（确认执行后移除）。返回形状同 getPendingWrite。 */
function consumePendingWrite(id, scope) {
  const found = getPendingWrite(id, scope);
  if (found.status !== 'ok') return found;
  const list = purgeExpired(loadStore()).filter(item => item.id !== id);
  persist(list);
  return found;
}

/** 取消（用户拒绝）。返回形状同 getPendingWrite。 */
function cancelPendingWrite(id, scope) {
  return consumePendingWrite(id, scope);
}

/** 会话视角的未确认列表（TTL 内、同会话同用户），旧→新。 */
function listPendingWrites({ sessionId, userId } = {}) {
  const list = purgeExpired(loadStore()).filter(
    item =>
      item.sessionId === sessionId &&
      (!item.userId || !userId || item.userId === userId)
  );
  return list;
}

function toolStoreError(code, error) {
  return { ok: false, code, error, summary: error };
}

const RECEIPT_TEXT_MAX = 1200;
const OP_LABELS = Object.freeze({
  exec: '命令执行',
  write: '写入',
  edit: '编辑',
  move: '移动',
  delete: '删除',
});

function clipReceiptText(value, max = RECEIPT_TEXT_MAX) {
  const text = String(value || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join('')}…（已截断）`;
}

/**
 * 确认成功后写入会话的工作区回执（纯函数）。
 *
 * 主聊确认发生在对话之外：若只把结果返回给确认请求，模型下一轮仍然只看到
 * 「pending 待确认」，会误以为没执行而重复发起，于是每点一次确认就再弹一条。
 * 回执以 assistant 消息落库，下一轮模型能在历史里看到真实结果。
 */
function buildConfirmReceipt(record, result = {}) {
  if (!record || typeof record.id !== 'string' || !record.id) return null;
  const op = OPS.includes(record.op) ? record.op : 'write';
  const label = OP_LABELS[op] || '操作';
  const lines = [`【工作区回执】${label}已执行`];
  if (op === 'exec') {
    const args = Array.isArray(record.args) ? record.args.map(String) : [];
    lines.push(`命令：${record.command || ''}${args.length ? ` ${args.join(' ')}` : ''}`);
    lines.push(`退出码：${Number.isInteger(result.exitCode) ? result.exitCode : 0}`);
    const stdout = clipReceiptText(result.stdout);
    const stderr = clipReceiptText(result.stderr);
    if (stdout) lines.push(`标准输出：\n${stdout}`);
    if (stderr) lines.push(`标准错误：\n${stderr}`);
    if (!stdout && !stderr) lines.push('输出：空');
    if (result.truncated) lines.push('（输出已截断）');
  } else {
    if (result.summary) lines.push(String(result.summary));
    if (result.path) lines.push(`路径：${result.path}`);
    if (Number.isFinite(result.bytes)) lines.push(`字节：${result.bytes}`);
  }
  lines.push('以上为服务端执行回执，不需要再次发起同一操作。');
  return {
    id: `workspace-result-${record.id}`,
    role: 'assistant',
    content: lines.join('\n'),
    createdAt: new Date().toISOString(),
  };
}

/** 用户取消后的会话回执：避免模型下一轮把「没执行」当成「还没确认」而自动重试。 */
function buildCancelReceipt(record) {
  if (!record || typeof record.id !== 'string' || !record.id) return null;
  const op = OPS.includes(record.op) ? record.op : 'write';
  const label = OP_LABELS[op] || '操作';
  return {
    id: `workspace-cancel-${record.id}`,
    role: 'assistant',
    content: `【工作区回执】用户已取消${label}（${record.id}）。不要自动重试；只有用户再次明确要求时才重新发起。`,
    createdAt: new Date().toISOString(),
  };
}

module.exports = {
  LIMITS,
  MODES,
  OPS,
  SCHEMA_VERSION,
  STORE_FILE,
  createPendingOp,
  createPendingWrite,
  getPendingWrite,
  consumePendingWrite,
  cancelPendingWrite,
  listPendingWrites,
  buildConfirmReceipt,
  buildCancelReceipt,
};
