/**
 * Agent 工作区文件工具（任务书 2026-11-18）：workspace_list / workspace_read / workspace_write
 *
 * 给主 Agent 一个自己的工作文件夹（BLUEBIRD_DATA_DIR/workspace/，未设则
 * server/data/workspace/），能列目录、读文本、写文本。这是第一个真正有
 * 副作用的通用写操作工具，安全约束全部写死在工具层，不靠提示词：
 *
 * - 路径收敛：先 path.resolve 再 fs.realpath，最终真实路径必须落在工作区
 *   根目录之内；`..` 段、绝对路径、软链接/junction 逃逸一律拒绝
 *   （workspace_path_outside），`.history` 前缀为备份保留区，禁止写入；
 * - 扩展名白名单：只允许纯文本后缀，其它一律拒绝（read/write 同样受限）；
 * - 上限：单次读取 64KB（超出截断并说明）、单文件写入 256KB、工作区总量
 *   50MB；不给删除、重命名、执行、git 能力；
 * - workspace_list / workspace_read 只读；workspace_write readOnly:false 且
 *   risk:'high_risk'——主聊走写前确认；BLUEBIRD_WORKSPACE_AUTO_CONFIRM=1 时
 *   主聊与任务执行器都跳过确认直接落盘（沙箱与配额校验不变）。
 * - overwrite 前把旧文件备份到 workspace/.history/<文件名>.<UTC时间戳>，
 *   同名备份保留最近 10 份；
 * - 监控：每次调用记 workspace.op.completed（工具名、相对路径、字节数、
 *   结果短码），不记录文件正文。
 *
 * P0（2026-12-08，代码工作区 C 方案）：扩展名扩到代码文件（CODE_EXTENSIONS）；
 * 新增敏感目录/文件拒绝名单（DENY_SEGMENTS / DENY_BASENAMES / DENY_EXTENSIONS，
 * 命中即 workspace_path_denied）；.trash 与 .history 同为工具保留区；list 隐藏
 * 保留区与依赖目录、usage 跳过 .git / node_modules；create / overwrite 改原子写
 * （append 保持追加语义）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const monitoring = require('./monitoring');
const workspacePending = require('./workspace-pending');
// P0-4：create / overwrite 改原子写（只依赖 fs/path/crypto，可安全顶层 require）。
const { writeFileAtomicSync } = require('./atomic-write');

const LIMITS = Object.freeze({
  readMaxBytes: 64 * 1024,
  writeMaxBytes: 256 * 1024,
  totalMaxBytes: 50 * 1024 * 1024,
  // P2-5：总量之外补文件数硬顶，防止海量小文件把递归统计拖垮。
  totalMaxFiles: 20000,
  backupKeep: 10,
  pathMax: 512,
});

// P0-1：代码工作区扩容。读/写/编辑/移动/删除共用同一白名单。
const CODE_EXTENSIONS = Object.freeze([
  '.jsx', '.mjs', '.cjs', '.vue', '.py', '.go', '.rs', '.java', '.kt', '.swift',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.rb', '.sql', '.sh', '.toml',
  '.xml', '.svg', '.scss', '.less', '.ini', '.cfg',
]);

// 无后缀但合法的工程文件：extname 为 ''，不能走「自动补 .md」。
const EXTENSIONLESS_ALLOW = Object.freeze([
  'Dockerfile', 'Makefile', '.gitignore', '.editorconfig', '.prettierrc', '.eslintrc',
]);

const TEXT_EXTENSIONS = Object.freeze([
  '.md', '.markdown', '.txt', '.json', '.csv', '.yaml', '.yml',
  '.js', '.ts', '.tsx', '.html', '.css',
  ...CODE_EXTENSIONS,
]);

// P0-2：敏感拒绝名单（硬编码，不接受 env 覆盖——放宽必须改代码并过评审）。
const DENY_SEGMENTS = Object.freeze([
  '.git', 'node_modules', '.ssh', '.aws', '.gnupg', '.venv', '__pycache__',
]);
const DENY_BASENAMES = Object.freeze([
  '.env', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519',
  'credentials.json', '.git-credentials',
]);
const DENY_EXTENSIONS = Object.freeze(['.pem', '.key', '.p12', '.pfx', '.keystore']);

// 工具保留区：只能由工具内部执行体写入，模型与文件页都不可直接访问。
const RESERVED_SEGMENTS = Object.freeze(['.history', '.trash']);

// list 隐藏 + usage 跳过的目录（.history/.trash 仍计入配额）。
const HIDDEN_LIST_SEGMENTS = Object.freeze(['.history', '.trash', '.git', 'node_modules']);
const SKIP_USAGE_DIRS = new Set(['.git', 'node_modules']);

const { DATA_DIR } = require('./data-dir');
// 工作区根目录可独立指定（BLUEBIRD_WORKSPACE_DIR，便于放到用户可见目录如桌面）；
// 未设置时沿用旧口径 BLUEBIRD_DATA_DIR/workspace/。
const WORKSPACE_ROOT = process.env.BLUEBIRD_WORKSPACE_DIR
  ? path.resolve(process.env.BLUEBIRD_WORKSPACE_DIR)
  : path.join(DATA_DIR, 'workspace');

function isEnabled() {
  return process.env.BLUEBIRD_WORKSPACE_TOOLS === '1';
}

// 写入自动确认（默认开启；设 BLUEBIRD_WORKSPACE_AUTO_CONFIRM=0 可关闭）：
// 开启后主聊 workspace_write 跳过聊天内确认行直接落盘；委派任务同样跳过人工写入审批。
function isAutoConfirmEnabled() {
  // 只有精确值 1 才开启（与 server/.env.example 的口径一致）。
  // 2026-12-08：此前是 `!== '0'`——未设置环境变量即视为开启，导致默认部署里
  // 「写前确认」整体失效，与文档描述相反。改为显式开启。
  return process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM === '1';
}

function ensureWorkspaceRoot() {
  fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });
}

// 启动时不存在就创建（失败不阻塞进程启动，handler 内会再次尝试并结构化报错）。
try {
  ensureWorkspaceRoot();
} catch (error) {
  console.warn(
    `[workspace] 工作区根目录创建失败（${error && error.code || error && error.message || 'unknown'}），将在首次调用时重试`
  );
}

function toolError(code, error, summary) {
  return { ok: false, code, error, summary: summary || error };
}

function isAbsoluteLike(relPath) {
  return path.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath) || /^\\\\/.test(relPath);
}

/**
 * 把模型给的相对路径收敛到工作区根目录之内，返回绝对路径。
 * 词法检查（绝对路径 / `..` 段 / 空字节 / 长度）+ 真实路径检查
 * （最深存在祖先 realpath 后必须仍在根内，拦下软链接逃逸）。
 */
function resolveWithinRoot(relPath) {
  if (typeof relPath !== 'string') {
    throw toolError('workspace_path_invalid', '路径必须是字符串');
  }
  const trimmed = relPath.trim();
  if (trimmed.length > LIMITS.pathMax) {
    throw toolError('workspace_path_invalid', `路径超过 ${LIMITS.pathMax} 字符上限`);
  }
  if (trimmed.includes('\0')) {
    throw toolError('workspace_path_invalid', '路径包含非法空字节');
  }
  if (isAbsoluteLike(trimmed)) {
    throw toolError('workspace_path_outside', '不接受绝对路径，只允许工作区内的相对路径');
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  if (segments.includes('..')) {
    throw toolError('workspace_path_outside', '路径不允许包含 `..` 段');
  }
  // Windows 文件系统大小写不敏感：.HISTORY 也会命中真实 .history，必须按小写判保留区。
  // P0-2：保留区扩到 .history / .trash，并在其后插入敏感目录与敏感文件拒绝名单。
  const lowered = segments.map(s => s.toLowerCase());
  if (lowered.length && RESERVED_SEGMENTS.includes(lowered[0])) {
    throw toolError('workspace_path_reserved', '.history / .trash 是工具保留目录，不可直接访问');
  }
  if (lowered.some(s => DENY_SEGMENTS.includes(s))) {
    throw toolError('workspace_path_denied', '路径命中敏感目录拒绝名单（.git / node_modules / .ssh 等）');
  }
  const baseLower = lowered[lowered.length - 1] || '';
  if (
    DENY_BASENAMES.includes(baseLower) ||
    baseLower.startsWith('.env.') ||
    DENY_EXTENSIONS.includes(path.extname(baseLower))
  ) {
    throw toolError('workspace_path_denied', '路径命中敏感文件拒绝名单（密钥 / 凭据类文件）');
  }
  // NTFS 备用数据流（ADS）：`a.md:hidden.js` 的 extname 是 .js，能过白名单，
  // 但写入不可见、不计 usage，配额与审计双绕过——含 `:` 的相对路径一律拒绝。
  if (trimmed.includes(':')) {
    throw toolError('workspace_path_invalid', '路径不允许包含冒号');
  }

  ensureWorkspaceRoot();
  const rootReal = fs.realpathSync(WORKSPACE_ROOT);
  const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  const resolvedRelative = segments.length ? segments.join(path.sep) : '';
  const candidate = resolvedRelative
    ? path.join(rootReal, resolvedRelative)
    : rootReal;

  // 最深存在祖先 realpath：拦截「软链接指向工作区外」的逃逸。
  const suffix = [];
  let anchor = candidate;
  while (!fs.existsSync(anchor)) {
    const parent = path.dirname(anchor);
    if (parent === anchor) break;
    suffix.unshift(path.basename(anchor));
    anchor = parent;
  }
  const anchorReal = fs.realpathSync(anchor);
  const rebuilt = suffix.length
    ? path.join(anchorReal, ...suffix)
    : anchorReal;
  if (rebuilt !== rootReal && !rebuilt.startsWith(rootWithSep)) {
    throw toolError('workspace_path_outside', '真实路径逃逸出工作区根目录（软链接或重定向）');
  }
  return { rootReal, absolutePath: rebuilt, relativePath: resolvedRelative || '.' };
}

// 无后缀的文件名默认补 .md：模型经常写 "workspace/notes" 这类路径，
// 旧行为直接抛 workspace_extension_not_allowed 且不会重试。补后缀幂等，
// 已带任意后缀的路径原样返回（仍由 assertTextExtension 做白名单校验）。
function withDefaultMarkdownExtension(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim()) return relativePath;
  const trimmed = relativePath.trim();
  // 只看最后一段（文件名）；目录里的点不算后缀。
  const segments = trimmed.split(/[\\/]/);
  const file = segments[segments.length - 1];
  if (!file || path.extname(file)) return relativePath;
  // 敏感名先原样交给 resolveWithinRoot 的拒绝名单判定，不能被补成 .md 绕过
  // （否则写 .npmrc 会落成 .npmrc.md，与 P0 的「敏感文件名硬拒」口径冲突）。
  const baseLower = file.toLowerCase();
  if (DENY_BASENAMES.includes(baseLower) || baseLower.startsWith('.env.')) return relativePath;
  if (EXTENSIONLESS_ALLOW.includes(file)) return relativePath; // P0：工程文件保持原名
  segments[segments.length - 1] = `${file}.md`;
  return segments.join('/');
}

function assertTextExtension(absolutePath) {
  const base = path.basename(absolutePath);
  const ext = path.extname(base).toLowerCase();
  if (!ext) {
    if (EXTENSIONLESS_ALLOW.includes(base)) return;
    throw toolError(
      'workspace_extension_not_allowed',
      `无后缀文件只允许：${EXTENSIONLESS_ALLOW.join(' ')}`
    );
  }
  if (!TEXT_EXTENSIONS.includes(ext)) {
    throw toolError(
      'workspace_extension_not_allowed',
      `只允许文本扩展名（${TEXT_EXTENSIONS.join(' ')}），收到「${ext}」`
    );
  }
}

// P2-5：usage 结果缓存。写路径显式失效；目录项 mtime 变化（外部新增/删除）
// 也让缓存失效，避免其他进程改了文件而配额仍按旧值放行。
let usageCache = null;
let usageCacheDirMtime = null;

function workspaceDirMtime() {
  try {
    return fs.statSync(WORKSPACE_ROOT).mtimeMs;
  } catch (_) {
    return null;
  }
}

function invalidateUsageCache() {
  usageCache = null;
  usageCacheDirMtime = null;
}

/** 递归汇总工作区内所有普通文件的字节数与文件数（含 .history 备份）。 */
function scanWorkspaceUsage() {
  let total = 0;
  let files = 0;
  const walk = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_USAGE_DIRS.has(entry.name.toLowerCase())) continue; // P0：依赖目录不计入配额
        walk(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
          files += 1;
        } catch (_) {
          // 统计失败的文件不计入，不能让一次 stat 异常炸掉整个调用。
        }
      }
    }
  };
  walk(WORKSPACE_ROOT);
  return { bytes: total, files };
}

function workspaceUsageSnapshot() {
  try {
    ensureWorkspaceRoot();
  } catch (error) {
    throw toolError('workspace_io_failed', `工作区根目录不可用：${error && error.code || 'io_error'}`);
  }
  const mtime = workspaceDirMtime();
  if (usageCache && usageCacheDirMtime === mtime) return usageCache;
  usageCache = scanWorkspaceUsage();
  usageCacheDirMtime = mtime;
  return usageCache;
}

/** 递归汇总工作区内所有普通文件的字节数（含 .history 备份）。 */
function workspaceUsage() {
  return workspaceUsageSnapshot().bytes;
}

/**
 * 总量闸：projectedUsage 必须 ≤ totalMaxBytes。纯计算 + 真实 usage，
 * 供单测直接断言（不必真写 50MB）。
 */
function assertQuota(projectedUsage, projectedFiles = 0) {
  if (projectedUsage > LIMITS.totalMaxBytes) {
    throw toolError(
      'workspace_quota_exceeded',
      `超过工作区总量上限：预计 ${projectedUsage} 字节 > 上限 ${LIMITS.totalMaxBytes} 字节`
    );
  }
  if (projectedFiles > LIMITS.totalMaxFiles) {
    throw toolError(
      'workspace_quota_exceeded',
      `超过工作区文件数上限：预计 ${projectedFiles} 个 > 上限 ${LIMITS.totalMaxFiles} 个`
    );
  }
}

function backupStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}` +
    `-${String(d.getUTCMilliseconds()).padStart(3, '0')}`
  );
}

function ensureHistoryDirectory() {
  ensureWorkspaceRoot();
  const rootReal = fs.realpathSync(WORKSPACE_ROOT);
  const historyDir = path.join(rootReal, '.history');
  try {
    fs.mkdirSync(historyDir);
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error;
  }

  let stat;
  try {
    stat = fs.lstatSync(historyDir);
  } catch (_) {
    throw toolError('workspace_history_unavailable', '备份目录不可用');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw toolError('workspace_history_unavailable', '.history 必须是工作区内的普通目录');
  }
  const realHistory = fs.realpathSync(historyDir);
  const relative = path.relative(rootReal, realHistory);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw toolError('workspace_history_unavailable', '.history 真实路径必须位于工作区内');
  }
  return realHistory;
}

function backupExistingFile(absolutePath) {
  const historyDir = ensureHistoryDirectory();
  const base = path.basename(absolutePath);
  let name = `${base}.${backupStamp()}`;
  while (fs.existsSync(path.join(historyDir, name))) {
    name = `${base}.${backupStamp()}-${Math.floor(Math.random() * 90 + 10)}`;
  }
  fs.copyFileSync(absolutePath, path.join(historyDir, name), fs.constants.COPYFILE_EXCL);
  pruneHistory(base);
  return name;
}

function pruneHistory(base) {
  let historyDir;
  try {
    historyDir = ensureHistoryDirectory();
  } catch (_) {
    return;
  }
  const prefix = `${base}.`;
  let names = [];
  try {
    names = fs.readdirSync(historyDir).filter(n => n.startsWith(prefix)).sort();
  } catch (_) {
    return;
  }
  const excess = names.length - LIMITS.backupKeep;
  for (let i = 0; i < excess; i += 1) {
    try {
      fs.unlinkSync(path.join(historyDir, names[i]));
    } catch (_) {
      // 删最旧备份失败不影响本次写入。
    }
  }
}

function recordOp({ tool, relPath, mode = null, bytes = null, truncated = null, status, code = null, confirmed = null }) {
  try {
    monitoring.recordWorkspaceOp({
      tool,
      path: typeof relPath === 'string' ? relPath.slice(0, 200) : null,
      mode,
      bytes,
      truncated,
      status,
      code,
      confirmed,
    });
  } catch (_) {
    // 监控失败不影响工具结果。
  }
}

const workspaceListDefinition = Object.freeze({
  name: 'workspace_list',
  description:
    '列出 Agent 工作区里的文件和子目录（名字、类型、大小、修改时间）。' +
    'path 省略时列根目录。只能看，不能改。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      path: Object.freeze({
        type: 'string',
        description: '可选：工作区内相对路径，默认根目录',
        maxLength: LIMITS.pathMax,
      }),
    }),
  }),
  timeoutMs: 5000,
  readOnly: true,

  validate(args) {
    if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
      return { ok: false, error: '参数必须是 JSON 对象' };
    }
    // 专项整改：仅 workspace_list 把空字符串（含纯空白）按省略 path 处理，复用根目录约束；
    // 其它工具的路径规则保持不变（workspace_read / workspace_write 的空路径仍拒绝）。
    if (typeof args?.path === 'string' && !args.path.trim()) {
      return { ok: true, args: { path: '.' } };
    }
    const relPath = args && typeof args.path === 'string' ? args.path : '.';
    if (typeof args?.path === 'string' && args.path.length > LIMITS.pathMax) {
      return { ok: false, error: `path 超过 ${LIMITS.pathMax} 字符上限` };
    }
    return { ok: true, args: { path: relPath } };
  },

  async handler(args) {
    try {
      const { absolutePath, relativePath } = resolveWithinRoot(args.path);
      let stat;
      try {
        stat = fs.statSync(absolutePath);
      } catch (_) {
        const result = toolError('workspace_not_found', `工作区内不存在：${relativePath}`);
        recordOp({ tool: 'workspace_list', relPath: relativePath, status: 'failed', code: result.code });
        return result;
      }
      if (!stat.isDirectory()) {
        const result = toolError('workspace_not_a_directory', `不是目录：${relativePath}`);
        recordOp({ tool: 'workspace_list', relPath: relativePath, status: 'failed', code: result.code });
        return result;
      }
      // P0：隐藏工具保留区、依赖目录与原子写临时文件（.tmp- 片段）。
      const dirents = fs
        .readdirSync(absolutePath, { withFileTypes: true })
        .filter(entry => !HIDDEN_LIST_SEGMENTS.includes(entry.name.toLowerCase()))
        .filter(entry => !entry.name.includes('.tmp-'));
      const entries = dirents
        .map(entry => {
          const full = path.join(absolutePath, entry.name);
          let size = 0;
          let mtime = null;
          try {
            const s = fs.statSync(full);
            size = s.size;
            mtime = s.mtime.toISOString();
          } catch (_) {
            // 拿不到 stat 的条目仍列出，值为 0/null。
          }
          return {
            name: entry.name,
            type: entry.isDirectory() ? 'dir' : 'file',
            size,
            mtime,
          };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      recordOp({ tool: 'workspace_list', relPath: relativePath, status: 'success', bytes: entries.length });
      return {
        ok: true,
        path: relativePath,
        count: entries.length,
        entries,
        summary: `工作区 ${relativePath} 共 ${entries.length} 项`,
      };
    } catch (error) {
      if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
        recordOp({ tool: 'workspace_list', relPath: null, status: 'denied', code: error.code });
        return error;
      }
      const result = toolError('workspace_io_failed', `列目录失败：${error && error.code || 'io_error'}`);
      recordOp({ tool: 'workspace_list', relPath: null, status: 'failed', code: result.code });
      return result;
    }
  },
});

const workspaceReadDefinition = Object.freeze({
  name: 'workspace_read',
  description:
    '读取 Agent 工作区里的一个文本文件。单次最多 64KB，超出部分截断并在结果里说明。' +
    '只允许白名单文本扩展名（.md .txt .json .csv .yaml .yml .js .ts .tsx .html .css）。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      path: Object.freeze({
        type: 'string',
        description: '工作区内相对路径（必填）',
        maxLength: LIMITS.pathMax,
      }),
    }),
    required: Object.freeze(['path']),
  }),
  timeoutMs: 5000,
  readOnly: true,

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: '参数必须是 JSON 对象' };
    }
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, error: '缺少必填参数 path' };
    }
    if (args.path.length > LIMITS.pathMax) {
      return { ok: false, error: `path 超过 ${LIMITS.pathMax} 字符上限` };
    }
    return { ok: true, args: { path: args.path } };
  },

  async handler(args) {
    try {
      const { absolutePath, relativePath } = resolveWithinRoot(args.path);
      assertTextExtension(absolutePath);
      let stat;
      try {
        stat = fs.statSync(absolutePath);
      } catch (_) {
        const result = toolError('workspace_not_found', `工作区内不存在：${relativePath}`);
        recordOp({ tool: 'workspace_read', relPath: relativePath, status: 'failed', code: result.code });
        return result;
      }
      if (!stat.isFile()) {
        const result = toolError('workspace_is_a_directory', `不是文件：${relativePath}`);
        recordOp({ tool: 'workspace_read', relPath: relativePath, status: 'failed', code: result.code });
        return result;
      }

      let fd;
      try {
        fd = fs.openSync(absolutePath, 'r');
      } catch (error) {
        const result = toolError('workspace_io_failed', `打开文件失败：${error && error.code || 'io_error'}`);
        recordOp({ tool: 'workspace_read', relPath: relativePath, status: 'failed', code: result.code });
        return result;
      }
      try {
        const size = stat.size;
        const cap = LIMITS.readMaxBytes;
        const buffer = Buffer.alloc(Math.min(size, cap));
        const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
        const truncated = size > cap;
        const content = buffer.subarray(0, read).toString('utf8');
        const bytes = read;
        // 回执 hash 覆盖完整文件（不受 64KB 读取截断影响），用于跨轮核对
        // “文件是否被外部改动”；只进结构化 evidence，不进用户回复正文。
        let sha256 = null;
        try {
          sha256 = crypto.createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex');
        } catch (_) {
          sha256 = null;
        }
        recordOp({ tool: 'workspace_read', relPath: relativePath, status: 'success', bytes, truncated });
        return {
          ok: true,
          path: relativePath,
          bytes,
          totalSize: size,
          truncated,
          ...(sha256 ? { sha256 } : {}),
          content,
          summary: truncated
            ? `已读取前 ${bytes} 字节（文件共 ${size} 字节，超出部分被截断）`
            : `已读取 ${bytes} 字节`,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
        recordOp({ tool: 'workspace_read', relPath: null, status: 'denied', code: error.code });
        return error;
      }
      const result = toolError('workspace_io_failed', `读取失败：${error && error.code || 'io_error'}`);
      recordOp({ tool: 'workspace_read', relPath: null, status: 'failed', code: result.code });
      return result;
    }
  },
});

const workspaceWriteDefinition = Object.freeze({
  name: 'workspace_write',
  description:
    '在 Agent 工作区里写一个文本文件。mode：create（新建，已存在则报错）/ ' +
    'overwrite（覆盖，旧文件自动备份到 .history，保留最近 10 份）/ append（追加，文件不存在则新建）。' +
    '只允许文本扩展名；无后缀的路径会自动补 .md；单文件上限 256KB，工作区总量上限 50MB。' +
    '该工具为高风险写入，需要用户确认流程放行后才会真正执行。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      path: Object.freeze({
        type: 'string',
        description: '工作区内相对路径（必填），父目录会自动创建',
        maxLength: LIMITS.pathMax,
      }),
      content: Object.freeze({
        type: 'string',
        description: '要写入的完整文本内容（UTF-8）',
      }),
      mode: Object.freeze({
        type: 'string',
        enum: Object.freeze(['create', 'overwrite', 'append']),
        description: '写入模式，默认 create',
      }),
    }),
    required: Object.freeze(['path', 'content']),
  }),
  timeoutMs: 5000,
  readOnly: false,
  risk: 'high_risk',
  // 任务书接法 a：主聊直连路径走待确认往返（executeToolCall 据此放行到
  // handler 创建 pending）；任务执行器在显式开启自动确认时也放行直写。
  pendingConfirmation: true,
  autoConfirm: isAutoConfirmEnabled,

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: '参数必须是 JSON 对象' };
    }
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, error: '缺少必填参数 path' };
    }
    if (typeof args.content !== 'string') {
      return { ok: false, error: '缺少必填参数 content（必须是字符串）' };
    }
    if (args.path.length > LIMITS.pathMax) {
      return { ok: false, error: `path 超过 ${LIMITS.pathMax} 字符上限` };
    }
    const mode = args.mode === undefined || args.mode === null ? 'create' : args.mode;
    if (!['create', 'overwrite', 'append'].includes(mode)) {
      return { ok: false, error: 'mode 必须是 create / overwrite / append' };
    }
    return {
      ok: true,
      args: {
        path: withDefaultMarkdownExtension(args.path),
        content: args.content,
        mode,
      },
    };
  },

  async handler(args, context = {}) {
    // 任务书接法 a（2026-11-19）：主聊直连路径（运行层注入 workspacePendingFlow）
    // 默认不直接落盘——创建待确认写入，用户在聊天里确认后才由确认路由执行真写入。
    // BLUEBIRD_WORKSPACE_AUTO_CONFIRM=1 时跳过确认往返，直接走同一套沙箱执行体
    // （任务执行器/无来源上下文的 deny-only 判定在上游，不受此开关影响）。
    if (context && context.workspacePendingFlow === true) {
      if (isAutoConfirmEnabled()) {
        // 未经过用户确认往返，监控标记保持 confirmed=false（口径见 executeWrite 注释）
        return executeWrite(args, { confirmed: false });
      }
      return createPendingWriteResult(args, context);
    }
    return executeWrite(args, { confirmed: false });
  },
});

// 直写执行体（原 handler 主体抽到这里）：确认路由与单测共用同一条沙箱路径。
// confirmed 只影响监控标记（true = 经用户确认往返执行）。
async function executeWrite(args, { confirmed = false } = {}) {
    let resolved = null;
    try {
      const incoming = Buffer.byteLength(args.content, 'utf8');
      if (incoming > LIMITS.writeMaxBytes) {
        const result = toolError(
          'workspace_file_too_large',
          `单文件写入上限 ${LIMITS.writeMaxBytes} 字节，本次 ${incoming} 字节`
        );
        recordOp({ tool: 'workspace_write', relPath: withDefaultMarkdownExtension(args.path).slice(0, 200), mode: args.mode, status: 'failed', code: result.code, confirmed });
        return result;
      }

      // 确认路由不经 validate，这里补一次；幂等，已带后缀的路径不变。
      const writePath = withDefaultMarkdownExtension(args.path);
      resolved = resolveWithinRoot(writePath);
      const { absolutePath, relativePath, rootReal } = resolved;
      assertTextExtension(absolutePath);
      const rootWithSep = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
      if (absolutePath === rootReal || !absolutePath.startsWith(rootWithSep)) {
        const result = toolError('workspace_path_invalid', '写入目标必须是根目录内的文件路径');
        recordOp({ tool: 'workspace_write', relPath: relativePath, mode: args.mode, status: 'failed', code: result.code, confirmed });
        return result;
      }

      let stat = null;
      try {
        stat = fs.statSync(absolutePath);
      } catch (_) {
        // 不存在是合法状态（create / append）。
      }

      if (stat && stat.isDirectory()) {
        const result = toolError('workspace_is_a_directory', `目标是目录，不能当文件写：${relativePath}`);
        recordOp({ tool: 'workspace_write', relPath: relativePath, mode: args.mode, status: 'failed', code: result.code, confirmed });
        return result;
      }

      if (args.mode === 'create' && stat) {
        const result = toolError('workspace_exists', `文件已存在（改用 overwrite 或 append）：${relativePath}`);
        recordOp({ tool: 'workspace_write', relPath: relativePath, mode: args.mode, status: 'failed', code: result.code, confirmed });
        return result;
      }
      if (args.mode === 'append' && !stat) {
        // append 到不存在的文件等同 create。
      }

      // 文件页在打开时读取 SHA-256；在同步写入临界区再次比较，避免 Blue
      // 在 API 初次读取后、真正落盘前写入的新内容被覆盖。
      if (args.expectedVersion !== undefined) {
        if (typeof args.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(args.expectedVersion)) {
          const result = toolError('workspace_version_required', '保存文本必须提供有效的文件版本');
          recordOp({ tool: 'workspace_write', relPath: relativePath, mode: args.mode, status: 'failed', code: result.code, confirmed });
          return result;
        }
        const currentVersion = stat ? crypto.createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex') : null;
        if (currentVersion !== args.expectedVersion) {
          const result = toolError('workspace_version_conflict', '文件已在编辑期间发生变化；本次内容没有保存');
          recordOp({ tool: 'workspace_write', relPath: relativePath, mode: args.mode, status: 'failed', code: result.code, confirmed });
          return { ...result, currentVersion };
        }
      }

      // 配额投影按「写入后最坏情况」计：overwrite 还会往 .history 复制一份旧
      // 文件（净增量 = incoming，旧内容转存备份仍在总量内），三种模式一致。
      const backupNamePending = args.mode === 'overwrite' && !!stat;
      const usageBefore = workspaceUsageSnapshot();
      const projected = usageBefore.bytes + incoming;
      // overwrite 备份仍在总量内但会多一个文件；create 新增一个文件。
      const projectedFiles =
        usageBefore.files + (args.mode === 'create' ? 1 : 0) + (backupNamePending ? 1 : 0);
      assertQuota(projected, projectedFiles);

      fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
      let backupName = null;
      if (args.mode === 'overwrite' && stat) {
        backupName = backupExistingFile(absolutePath);
      }

      try {
        if (args.mode === 'append') {
          // 追加语义无法原子化（会改变并发与备份语义），保持原样；已知残留风险见规格 P0-4。
          fs.appendFileSync(absolutePath, args.content, 'utf8');
        } else {
          writeFileAtomicSync(absolutePath, args.content);
        }
      } catch (error) {
        const result = toolError('workspace_io_failed', `写入失败：${error && error.code || 'io_error'}`);
        recordOp({ tool: 'workspace_write', relPath: relativePath, mode: args.mode, status: 'failed', code: result.code, confirmed });
        return result;
      }

      // 写成功后失效缓存：下一次配额校验必须看到最新字节数与文件数。
      invalidateUsageCache();

      recordOp({
        tool: 'workspace_write',
        relPath: relativePath,
        mode: args.mode,
        bytes: incoming,
        status: 'success',
        confirmed,
      });
      let sha256 = null;
      try {
        sha256 = crypto.createHash('sha256').update(fs.readFileSync(absolutePath)).digest('hex');
      } catch (_) {
        sha256 = null;
      }
      return {
        ok: true,
        path: relativePath,
        mode: args.mode,
        bytes: incoming,
        ...(sha256 ? { sha256 } : {}),
        backup: backupName,
        summary:
          args.mode === 'append'
            ? `已追加 ${incoming} 字节到 ${relativePath}`
            : args.mode === 'overwrite'
              ? `已覆盖 ${relativePath}${backupName ? `（旧文件备份为 .history/${backupName}）` : ''}`
              : `已创建 ${relativePath}`,
      };
    } catch (error) {
      const relForLog = resolved ? resolved.relativePath : args.path.slice(0, 200);
      // 只透传工具层结构化错误（workspace_* 短码）；裸 fs 错误的消息可能带
      // 绝对路径，统一包成 workspace_io_failed，不外泄路径，也不误记为 denied。
      if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
        recordOp({
          tool: 'workspace_write',
          relPath: relForLog,
          mode: args.mode,
          status: 'denied',
          code: error.code,
          confirmed,
        });
        return error;
      }
      const result = toolError('workspace_io_failed', `写入失败：${error && error.code || 'io_error'}`);
      recordOp({ tool: 'workspace_write', relPath: relForLog, mode: args.mode, status: 'failed', code: result.code, confirmed });
      return result;
    }
}

// 主聊 pending 流（接法 a）：把写入参数存进待确认存储，返回带 confirmationId 的
// 结构化结果，模型据此告知用户去聊天里确认。沙箱在这里预检一次（给模型即时
// 反馈）；确认执行时会用同一套逻辑重查（防创建→确认之间目录状态变化）。
function createPendingWriteResult(args, context) {
  const pendingPath = withDefaultMarkdownExtension(args.path);
  const relForLog = typeof pendingPath === 'string' ? pendingPath.slice(0, 200) : null;
  const incoming = Buffer.byteLength(args.content, 'utf8');
  if (incoming > LIMITS.writeMaxBytes) {
    const result = toolError(
      'workspace_file_too_large',
      `单文件写入上限 ${LIMITS.writeMaxBytes} 字节，本次 ${incoming} 字节`
    );
    recordOp({ tool: 'workspace_write', relPath: relForLog, mode: args.mode, status: 'failed', code: result.code });
    return result;
  }
  try {
    // 沙箱预检（含扩展名白名单，oracle 低-2）：给模型即时反馈；
    // 确认执行时会用同一套逻辑重查（防创建→确认之间目录状态变化）。
    const precheck = resolveWithinRoot(pendingPath);
    assertTextExtension(precheck.absolutePath);
    const record = workspacePending.createPendingWrite({
      sessionId: context.sessionId,
      userId: context.userId || null,
      path: pendingPath,
      mode: args.mode,
      content: args.content,
    });
    recordOp({
      tool: 'workspace_write',
      relPath: relForLog,
      mode: args.mode,
      bytes: incoming,
      status: 'needs_confirmation',
      code: 'workspace_write_pending',
    });
    return {
      ok: true,
      pending: true,
      code: 'workspace_write_pending',
      confirmationId: record.id,
      path: record.path,
      mode: record.mode,
      bytes: incoming,
      expiresAt: record.expiresAt,
      summary: '已创建待确认写入，等用户在聊天里确认后才会落盘',
    };
  } catch (error) {
    if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
      recordOp({ tool: 'workspace_write', relPath: relForLog, mode: args.mode, status: 'denied', code: error.code });
      return error;
    }
    // 确认存储写不下 → fail-closed：不推进流程，也不落盘。
    const result = toolError('workspace_pending_unavailable', `确认存储不可用：${error && error.code || 'io_error'}`);
    recordOp({ tool: 'workspace_write', relPath: relForLog, mode: args.mode, status: 'failed', code: result.code });
    return result;
  }
}

// 确认路由专用：按待确认记录里的原参数执行真写入（confirmed=true 打监控标记）。
function executeConfirmedWrite(args) {
  return executeWrite(args, { confirmed: true });
}

module.exports = {
  LIMITS,
  TEXT_EXTENSIONS,
  // P0 新增导出：供 P1/P2 与测试复用同一份白名单/拒绝名单。
  CODE_EXTENSIONS,
  EXTENSIONLESS_ALLOW,
  DENY_SEGMENTS,
  DENY_BASENAMES,
  DENY_EXTENSIONS,
  RESERVED_SEGMENTS,
  // P1 新增导出：ops 模块复用同一份沙箱/配额/备份实现，不复制逻辑。
  assertTextExtension,
  workspaceUsageSnapshot,
  invalidateUsageCache,
  backupStamp,
  WORKSPACE_ROOT,
  isEnabled,
  isAutoConfirmEnabled,
  ensureWorkspaceRoot,
  resolveWithinRoot,
  workspaceUsage,
  assertQuota,
  backupExistingFile,
  workspaceListDefinition,
  workspaceReadDefinition,
  workspaceWriteDefinition,
  executeConfirmedWrite,
};
