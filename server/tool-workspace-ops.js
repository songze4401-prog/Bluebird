/**
 * 工作区结构化操作工具：workspace_edit / workspace_move / workspace_delete。
 *
 * 全部 readOnly:false + risk:'high_risk' + pendingConfirmation:true：
 * 主聊走待确认往返（confirm 路由按 op 分派执行体），任务侧需 writeAuthorization 显式授权。
 * 沙箱、扩展名白名单、敏感拒绝名单、配额、备份、监控口径与 tool-workspace 完全一致：
 * 这里只做「结构化变更」，不复制沙箱实现。
 *
 * 防循环依赖：本模块**不** require tool-workspace / monitoring——二者都在既有 SCC
 * 圈内（scripts/scc-baseline.json），任何一条边都会把本模块拖进圈。改由运行层在加载时
 * 注入同一套实现（bindWorkspaceOps），行为与直接 require 完全一致。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');

// 运行层注入的依赖：{ workspace: tool-workspace 模块, recordWorkspaceOp: 监控记录函数 }
let deps = null;

function bindWorkspaceOps(next) {
  if (!next || typeof next !== 'object' || !next.workspace) {
    throw new TypeError('[workspace-ops] bindWorkspaceOps 需要 { workspace, recordWorkspaceOp }');
  }
  deps = next;
}

function ws() {
  if (!deps || !deps.workspace) {
    throw new Error('[workspace-ops] 未注入 tool-workspace 依赖（运行层需先 bindWorkspaceOps）');
  }
  return deps.workspace;
}

function pendingStore() {
  return require('./workspace-pending');
}

function recordOp(payload) {
  if (!deps || typeof deps.recordWorkspaceOp !== 'function') return;
  try {
    deps.recordWorkspaceOp({
      tool: payload.tool,
      path: typeof payload.relPath === 'string' ? payload.relPath.slice(0, 200) : null,
      mode: payload.mode === undefined ? null : payload.mode,
      bytes: payload.bytes === undefined ? null : payload.bytes,
      truncated: payload.truncated === undefined ? null : payload.truncated,
      status: payload.status,
      code: payload.code === undefined ? null : payload.code,
      confirmed: payload.confirmed === undefined ? null : payload.confirmed,
    });
  } catch (_) {
    // 监控失败不影响工具结果
  }
}

function toolError(code, error, summary) {
  return { ok: false, code, error, summary: summary || error };
}

function normalizeError(error, tool, resolved, confirmed) {
  const relPath = resolved && resolved.relativePath ? resolved.relativePath : null;
  if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
    recordOp({ tool, relPath, status: 'denied', code: error.code, confirmed });
    return error;
  }
  const result = toolError('workspace_io_failed', `操作失败：${(error && error.code) || 'io_error'}`);
  recordOp({ tool, relPath, status: 'failed', code: result.code, confirmed });
  return result;
}

function fail(code, error) {
  return toolError(code, error);
}

/** 待确认结果统一形状：id + op + 展示用 path/mode + bytes，供运行层拼 toolSteps 凭据。 */
function pendingResult({ record, code, path: displayPath, mode, bytes, summary }) {
  return {
    ok: true,
    pending: true,
    code,
    confirmationId: record.id,
    op: record.op,
    path: displayPath,
    mode,
    bytes,
    expiresAt: record.expiresAt,
    summary,
  };
}

function pendingUnavailable(error) {
  return toolError(
    'workspace_pending_unavailable',
    `确认存储不可用：${(error && error.code) || 'io_error'}`
  );
}

// ---------------- workspace_edit ----------------

const workspaceEditDefinition = Object.freeze({
  name: 'workspace_edit',
  description:
    '在 Agent 工作区里对一个已存在的文本文件做精确替换：oldString 必须在文件里出现，' +
    '默认要求唯一匹配（多处匹配请显式 replaceAll:true）。写入前旧文件自动备份到 .history。' +
    '该工具为高风险写入，需要用户确认后才会执行。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      path: Object.freeze({ type: 'string', description: '工作区内相对路径（必填）', maxLength: 512 }),
      oldString: Object.freeze({ type: 'string', description: '要被替换的原文本（必填，不可为空）' }),
      newString: Object.freeze({ type: 'string', description: '替换后的新文本（必填，可为空串表示删除该段）' }),
      replaceAll: Object.freeze({ type: 'boolean', description: '多处匹配时全部替换，默认 false' }),
      expectedVersion: Object.freeze({ type: 'string', description: '可选：上次读取返回的 sha256，用于乐观并发校验' }),
    }),
    required: Object.freeze(['path', 'oldString', 'newString']),
  }),
  timeoutMs: 5000,
  readOnly: false,
  risk: 'high_risk',
  pendingConfirmation: true,
  autoConfirm: () => ws().isAutoConfirmEnabled(),

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: '参数必须是 JSON 对象' };
    if (typeof args.path !== 'string' || !args.path.trim()) return { ok: false, error: '缺少必填参数 path' };
    if (args.path.length > 512) return { ok: false, error: 'path 超过 512 字符上限' };
    if (typeof args.oldString !== 'string' || !args.oldString) return { ok: false, error: 'oldString 必须是非空字符串' };
    if (typeof args.newString !== 'string') return { ok: false, error: '缺少必填参数 newString（必须是字符串）' };
    if (args.replaceAll !== undefined && typeof args.replaceAll !== 'boolean') return { ok: false, error: 'replaceAll 必须是布尔值' };
    if (args.expectedVersion !== undefined && !/^[a-f0-9]{64}$/.test(String(args.expectedVersion))) {
      return { ok: false, error: 'expectedVersion 必须是 64 位小写十六进制 sha256' };
    }
    return {
      ok: true,
      args: {
        path: args.path,
        oldString: args.oldString,
        newString: args.newString,
        replaceAll: args.replaceAll === true,
        ...(args.expectedVersion ? { expectedVersion: String(args.expectedVersion) } : {}),
      },
    };
  },

  async handler(args, context = {}) {
    if (context && context.workspacePendingFlow === true) {
      if (ws().isAutoConfirmEnabled()) return executeEdit(args, { confirmed: false });
      return createPendingEditResult(args, context);
    }
    return executeEdit(args, { confirmed: false });
  },
});

function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

async function executeEdit(args, { confirmed = false } = {}) {
  let resolved = null;
  try {
    const w = ws();
    resolved = w.resolveWithinRoot(args.path);
    const { absolutePath, relativePath } = resolved;
    w.assertTextExtension(absolutePath);

    let stat = null;
    try {
      stat = fs.statSync(absolutePath);
    } catch (_) {
      // 下方统一报 not_found
    }
    if (!stat) return fail('workspace_not_found', `工作区内不存在：${relativePath}`);
    if (stat.isDirectory()) return fail('workspace_is_a_directory', `不是文件：${relativePath}`);
    if (stat.size > w.LIMITS.writeMaxBytes) {
      return fail('workspace_file_too_large', `文件超过 ${w.LIMITS.writeMaxBytes} 字节，无法编辑`);
    }

    const current = fs.readFileSync(absolutePath, 'utf8');
    const currentVersion = crypto.createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex');
    if (args.expectedVersion && args.expectedVersion !== currentVersion) {
      return { ...fail('workspace_version_conflict', '文件已在编辑期间发生变化；本次修改没有落盘'), currentVersion };
    }

    if (args.oldString === args.newString) {
      return fail('workspace_edit_noop', 'oldString 与 newString 相同，无需修改');
    }

    const matches = countOccurrences(current, args.oldString);
    if (matches === 0) {
      return fail('workspace_edit_no_match', 'oldString 在文件里没有出现；请先 workspace_read 确认原文');
    }
    if (matches > 1 && args.replaceAll !== true) {
      return {
        ...fail('workspace_edit_ambiguous', `oldString 出现 ${matches} 处，请补充上下文或显式 replaceAll:true`),
        matches,
      };
    }

    const next =
      args.replaceAll === true
        ? current.split(args.oldString).join(args.newString)
        : current.replace(args.oldString, () => args.newString); // 函数形式，避免 $& 注入
    const nextBytes = Buffer.byteLength(next, 'utf8');
    if (nextBytes > w.LIMITS.writeMaxBytes) {
      return fail('workspace_file_too_large', `编辑后 ${nextBytes} 字节超过单文件上限`);
    }

    const usage = w.workspaceUsageSnapshot();
    w.assertQuota(usage.bytes + Buffer.byteLength(args.newString, 'utf8'), usage.files + 1);

    const backupName = w.backupExistingFile(absolutePath);
    writeFileAtomicSync(absolutePath, next);
    w.invalidateUsageCache();

    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex');
    recordOp({
      tool: 'workspace_edit',
      relPath: relativePath,
      mode: args.replaceAll ? 'replace_all' : 'replace_one',
      bytes: nextBytes,
      status: 'success',
      confirmed,
    });
    return {
      ok: true,
      path: relativePath,
      bytes: nextBytes,
      replaced: args.replaceAll ? matches : 1,
      sha256,
      backup: backupName,
      summary: `已修改 ${relativePath}（替换 ${args.replaceAll ? matches : 1} 处，旧文件备份为 .history/${backupName}）`,
    };
  } catch (error) {
    return normalizeError(error, 'workspace_edit', resolved, confirmed);
  }
}

function createPendingEditResult(args, context) {
  const relForLog = typeof args.path === 'string' ? args.path.slice(0, 200) : null;
  const bytes = Buffer.byteLength(args.newString, 'utf8');
  try {
    const w = ws();
    const precheck = w.resolveWithinRoot(args.path);
    w.assertTextExtension(precheck.absolutePath);
    const record = pendingStore().createPendingOp({
      sessionId: context.sessionId,
      userId: context.userId || null,
      op: 'edit',
      payload: {
        path: args.path,
        oldString: args.oldString,
        newString: args.newString,
        replaceAll: args.replaceAll === true,
        ...(args.expectedVersion ? { expectedVersion: args.expectedVersion } : {}),
      },
    });
    recordOp({
      tool: 'workspace_edit',
      relPath: relForLog,
      mode: 'edit',
      bytes,
      status: 'needs_confirmation',
      code: 'workspace_edit_pending',
    });
    return pendingResult({
      record,
      code: 'workspace_edit_pending',
      path: record.path,
      mode: 'edit',
      bytes,
      summary: '已创建待确认编辑，等用户在聊天里确认后才会落盘',
    });
  } catch (error) {
    if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
      recordOp({ tool: 'workspace_edit', relPath: relForLog, mode: 'edit', status: 'denied', code: error.code });
      return error;
    }
    const result = pendingUnavailable(error);
    recordOp({ tool: 'workspace_edit', relPath: relForLog, mode: 'edit', status: 'failed', code: result.code });
    return result;
  }
}

function executeConfirmedEdit(record) {
  return executeEdit(
    {
      path: record.path,
      oldString: record.oldString,
      newString: record.newString,
      replaceAll: record.replaceAll === true,
      ...(record.expectedVersion ? { expectedVersion: record.expectedVersion } : {}),
    },
    { confirmed: true }
  );
}

// ---------------- workspace_move ----------------

const workspaceMoveDefinition = Object.freeze({
  name: 'workspace_move',
  description:
    '把工作区里的一个文件移动到另一个工作区内路径（同卷 rename，父目录自动创建）。' +
    '两端都必须是白名单文本扩展名；目标已存在时拒绝且两端都不动。' +
    '该工具为高风险写入，需要用户确认后才会执行。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      from: Object.freeze({ type: 'string', description: '源文件相对路径（必填）', maxLength: 512 }),
      to: Object.freeze({ type: 'string', description: '目标相对路径（必填）', maxLength: 512 }),
    }),
    required: Object.freeze(['from', 'to']),
  }),
  timeoutMs: 5000,
  readOnly: false,
  risk: 'high_risk',
  pendingConfirmation: true,
  autoConfirm: () => ws().isAutoConfirmEnabled(),

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: '参数必须是 JSON 对象' };
    if (typeof args.from !== 'string' || !args.from.trim()) return { ok: false, error: '缺少必填参数 from' };
    if (typeof args.to !== 'string' || !args.to.trim()) return { ok: false, error: '缺少必填参数 to' };
    if (args.from.length > 512 || args.to.length > 512) return { ok: false, error: 'from / to 超过 512 字符上限' };
    return { ok: true, args: { from: args.from, to: args.to } };
  },

  async handler(args, context = {}) {
    if (context && context.workspacePendingFlow === true) {
      if (ws().isAutoConfirmEnabled()) return executeMove(args, { confirmed: false });
      return createPendingMoveResult(args, context);
    }
    return executeMove(args, { confirmed: false });
  },
});

async function executeMove(args, { confirmed = false } = {}) {
  let resolved = null;
  try {
    const w = ws();
    const from = w.resolveWithinRoot(args.from);
    resolved = from;

    // 先判存在与类型，再判扩展名：目录/缺失要给出精确短码，
    // 不能被「无后缀」先拦成 workspace_extension_not_allowed。
    let fromStat = null;
    try {
      fromStat = fs.statSync(from.absolutePath);
    } catch (_) {
      // 统一报 not_found
    }
    if (!fromStat) return fail('workspace_not_found', `工作区内不存在：${from.relativePath}`);
    if (fromStat.isDirectory()) return fail('workspace_is_a_directory', `不是文件：${from.relativePath}`);
    w.assertTextExtension(from.absolutePath);

    const to = w.resolveWithinRoot(args.to);
    w.assertTextExtension(to.absolutePath);
    if (fs.existsSync(to.absolutePath)) {
      return fail('workspace_exists', `目标已存在，本次移动未执行：${to.relativePath}`);
    }

    fs.mkdirSync(path.dirname(to.absolutePath), { recursive: true });
    try {
      fs.renameSync(from.absolutePath, to.absolutePath);
    } catch (error) {
      if (error && error.code === 'EXDEV') {
        return fail('workspace_io_failed', '源与目标不在同一磁盘卷，无法原子移动');
      }
      throw error;
    }
    w.invalidateUsageCache();

    recordOp({
      tool: 'workspace_move',
      relPath: `${from.relativePath} -> ${to.relativePath}`,
      mode: 'move',
      bytes: 0,
      status: 'success',
      confirmed,
    });
    return { ok: true, from: from.relativePath, to: to.relativePath, summary: `已移动 ${from.relativePath} → ${to.relativePath}` };
  } catch (error) {
    return normalizeError(error, 'workspace_move', resolved, confirmed);
  }
}

function createPendingMoveResult(args, context) {
  const relForLog = `${args.from} -> ${args.to}`.slice(0, 200);
  try {
    const w = ws();
    w.assertTextExtension(w.resolveWithinRoot(args.from).absolutePath);
    w.assertTextExtension(w.resolveWithinRoot(args.to).absolutePath);
    const record = pendingStore().createPendingOp({
      sessionId: context.sessionId,
      userId: context.userId || null,
      op: 'move',
      payload: { from: args.from, to: args.to },
    });
    recordOp({
      tool: 'workspace_move',
      relPath: relForLog,
      mode: 'move',
      bytes: 0,
      status: 'needs_confirmation',
      code: 'workspace_move_pending',
    });
    return pendingResult({
      record,
      code: 'workspace_move_pending',
      path: `${record.from} → ${record.to}`,
      mode: 'move',
      bytes: 0,
      summary: '已创建待确认移动，等用户在聊天里确认后才会执行',
    });
  } catch (error) {
    if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
      recordOp({ tool: 'workspace_move', relPath: relForLog, mode: 'move', status: 'denied', code: error.code });
      return error;
    }
    const result = pendingUnavailable(error);
    recordOp({ tool: 'workspace_move', relPath: relForLog, mode: 'move', status: 'failed', code: result.code });
    return result;
  }
}

function executeConfirmedMove(record) {
  return executeMove({ from: record.from, to: record.to }, { confirmed: true });
}

// ---------------- workspace_delete（只软删除到 .trash）----------------

const workspaceDeleteDefinition = Object.freeze({
  name: 'workspace_delete',
  description:
    '把工作区里的一个文件软删除：移动到 .trash/<原相对路径>.<UTC时间戳>，不真删、不释放配额。' +
    '只接受普通文件（目录一律拒绝），目标必须是白名单文本扩展名。' +
    '该工具为高风险写入，需要用户确认后才会执行。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      path: Object.freeze({ type: 'string', description: '要删除的文件相对路径（必填）', maxLength: 512 }),
    }),
    required: Object.freeze(['path']),
  }),
  timeoutMs: 5000,
  readOnly: false,
  risk: 'high_risk',
  pendingConfirmation: true,
  autoConfirm: () => ws().isAutoConfirmEnabled(),

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: '参数必须是 JSON 对象' };
    if (typeof args.path !== 'string' || !args.path.trim()) return { ok: false, error: '缺少必填参数 path' };
    if (args.path.length > 512) return { ok: false, error: 'path 超过 512 字符上限' };
    return { ok: true, args: { path: args.path } };
  },

  async handler(args, context = {}) {
    if (context && context.workspacePendingFlow === true) {
      if (ws().isAutoConfirmEnabled()) return executeDelete(args, { confirmed: false });
      return createPendingDeleteResult(args, context);
    }
    return executeDelete(args, { confirmed: false });
  },
});

async function executeDelete(args, { confirmed = false } = {}) {
  let resolved = null;
  try {
    const w = ws();
    resolved = w.resolveWithinRoot(args.path);
    const { absolutePath, relativePath, rootReal } = resolved;

    // 同 move：先判存在与类型，再判扩展名（目录/缺失要精确短码）。
    let stat = null;
    try {
      stat = fs.statSync(absolutePath);
    } catch (_) {
      // 统一报 not_found
    }
    if (!stat) return fail('workspace_not_found', `工作区内不存在：${relativePath}`);
    if (stat.isDirectory()) return fail('workspace_is_a_directory', `不是文件：${relativePath}`);
    w.assertTextExtension(absolutePath);

    // .trash 是工具保留区：这里直接拼真实路径，不经过 resolveWithinRoot。
    const trashDir = path.join(rootReal, '.trash');
    let trashRelative = path.join('.trash', `${relativePath}.${w.backupStamp()}`);
    let trashAbsolute = path.join(rootReal, trashRelative);
    let suffix = 1;
    while (fs.existsSync(trashAbsolute)) {
      trashRelative = path.join('.trash', `${relativePath}.${w.backupStamp()}-${suffix}`);
      trashAbsolute = path.join(rootReal, trashRelative);
      suffix += 1;
    }
    fs.mkdirSync(path.dirname(trashAbsolute), { recursive: true });
    fs.renameSync(absolutePath, trashAbsolute);
    // 文件仍在工作区内（只是换了位置），配额不释放，但缓存里的路径信息要失效。
    w.invalidateUsageCache();

    const trashPath = trashRelative.split(path.sep).join('/');
    recordOp({
      tool: 'workspace_delete',
      relPath: relativePath,
      mode: 'soft_delete',
      bytes: stat.size,
      status: 'success',
      confirmed,
    });
    return { ok: true, path: relativePath, trashPath, summary: `已移入回收站（未真删）：${trashPath}` };
  } catch (error) {
    return normalizeError(error, 'workspace_delete', resolved, confirmed);
  }
}

function createPendingDeleteResult(args, context) {
  const relForLog = typeof args.path === 'string' ? args.path.slice(0, 200) : null;
  try {
    const w = ws();
    w.assertTextExtension(w.resolveWithinRoot(args.path).absolutePath);
    const record = pendingStore().createPendingOp({
      sessionId: context.sessionId,
      userId: context.userId || null,
      op: 'delete',
      payload: { path: args.path },
    });
    recordOp({
      tool: 'workspace_delete',
      relPath: relForLog,
      mode: 'soft_delete',
      bytes: 0,
      status: 'needs_confirmation',
      code: 'workspace_delete_pending',
    });
    return pendingResult({
      record,
      code: 'workspace_delete_pending',
      path: record.path,
      mode: 'soft_delete',
      bytes: 0,
      summary: '已创建待确认删除（软删除到 .trash），等用户在聊天里确认后才会执行',
    });
  } catch (error) {
    if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
      recordOp({ tool: 'workspace_delete', relPath: relForLog, mode: 'soft_delete', status: 'denied', code: error.code });
      return error;
    }
    const result = pendingUnavailable(error);
    recordOp({ tool: 'workspace_delete', relPath: relForLog, mode: 'soft_delete', status: 'failed', code: result.code });
    return result;
  }
}

function executeConfirmedDelete(record) {
  return executeDelete({ path: record.path }, { confirmed: true });
}

module.exports = {
  bindWorkspaceOps,
  workspaceEditDefinition,
  workspaceMoveDefinition,
  workspaceDeleteDefinition,
  executeConfirmedEdit,
  executeConfirmedMove,
  executeConfirmedDelete,
};
