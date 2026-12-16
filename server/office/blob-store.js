/* global module, Buffer */
/**
 * 阶段 5A：办公文件私有存储（blob store）。
 *
 * 它只做一件事：把一组已经渲染好的字节，**整组原子地**放进
 * `<DATA_DIR>/agents/office-files/<groupKey>/`，并保证「要么整组可见，要么一个都看不见」。
 * 它不认识任务、会话、产物表，也不写任何状态机——任务归属与清单提交由
 * service / 产物协议负责（依赖方向：路由与工具 → 服务 → 渲染器与存储）。
 *
 * 写入顺序（任务书 §5.2）：
 *   1. 在**同盘**的 `.staging.tmp-<pid>-<ts>-<rand>/` 里逐文件写 `.part`，
 *      每个文件写完 fsync 并关闭；
 *   2. 提交前重新读盘核对长度与 SHA-256（相信「已经写下去的字节」，不是「我打算写的字节」）；
 *   3. 写好 `prepared.json`（准备记录），最后 `rename` 整个目录到 `<groupKey>/`。
 *      目录 rename 在同一文件系统上是原子的：外面永远看不到半组文件。
 *   4. 并发发布只允许一个成功：另一个拿到 EEXIST/ENOTEMPTY/EPERM 时，读取已存在的
 *      记录比较哈希——完全相同则复用（幂等重试），不同则显式冲突。
 *
 * 失败语义：任何一步失败都删掉 staging 目录并抛错，目标目录不会出现。
 * 临时目录名带 `.staging.tmp-` 前缀，备份采集会显式跳过（见 server/backup.js）。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../data-dir');
const { OfficeError } = require('./errors');

const ROOT_DIR = path.join(DATA_DIR, 'agents', 'office-files');
const PREPARED_NAME = 'prepared.json';
const PREPARED_SCHEMA_VERSION = 1;
const STAGING_PREFIX = '.staging.tmp-';

const GROUP_KEY_RE = /^grp_[0-9a-f]{32}$/;
const FILE_ID_RE = /^of_[0-9a-f]{24}$/;
// blobKey 是「存储内部键」，形如 `grp_<32hex>/of_<24hex>.bin`。
// 它同时是相对 ROOT_DIR 的路径，因此读的时候必须用白名单正则校验——
// 否则清单里塞一个 `../..` 就能读到数据目录之外。
const BLOB_KEY_RE = /^(grp_[0-9a-f]{32})\/(of_[0-9a-f]{24})\.bin$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 任务存储标识由服务端派生（调用方给 taskId），存储层不解析它。 */
function groupKeyFor(seed) {
  const value = String(seed === undefined || seed === null ? '' : seed).trim();
  if (!value) {
    throw new OfficeError('office_group_invalid', '缺少任务存储标识', 400);
  }
  return `grp_${sha256Hex(value).slice(0, 32)}`;
}

/**
 * fileId 由 (groupKey, 文件名, 内容哈希) 派生：同一任务重试产出同样内容时拿到
 * 同一个 fileId，重复准备不会产生第二份文件。
 */
function fileIdFor(groupKey, name, contentSha256) {
  return `of_${sha256Hex(`${groupKey}|${name}|${contentSha256}`).slice(0, 24)}`;
}

function blobKeyFor(groupKey, fileId) {
  return `${groupKey}/${fileId}.bin`;
}

function rootDir() {
  return ROOT_DIR;
}

function groupDir(groupKey) {
  const key = String(groupKey === undefined || groupKey === null ? '' : groupKey);
  if (!GROUP_KEY_RE.test(key)) {
    throw new OfficeError('office_group_invalid', '任务存储标识无效', 400);
  }
  return path.join(ROOT_DIR, key);
}

function blobPath(blobKey) {
  const key = String(blobKey === undefined || blobKey === null ? '' : blobKey);
  if (!BLOB_KEY_RE.test(key)) {
    throw new OfficeError('office_blob_key_invalid', '文件标识无效', 400);
  }
  const abs = path.resolve(ROOT_DIR, key);
  const rel = path.relative(ROOT_DIR, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new OfficeError('office_blob_key_invalid', '文件标识越出存储目录', 400);
  }
  return abs;
}

function normalizePrepared(raw, groupKey) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OfficeError('office_group_corrupted', '文件组记录结构无效', 500);
  }
  if (raw.schemaVersion !== PREPARED_SCHEMA_VERSION) {
    throw new OfficeError('office_group_corrupted', '文件组记录版本不支持', 500);
  }
  if (raw.groupKey !== groupKey || !GROUP_KEY_RE.test(String(raw.groupKey || ''))) {
    throw new OfficeError('office_group_corrupted', '文件组记录归属不一致', 500);
  }
  if (!SHA256_RE.test(String(raw.requestHash || ''))) {
    throw new OfficeError('office_group_corrupted', '文件组记录缺少规格指纹', 500);
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    throw new OfficeError('office_group_corrupted', '文件组记录没有文件条目', 500);
  }
  const files = raw.files.map(entry => {
    if (!entry || typeof entry !== 'object') {
      throw new OfficeError('office_group_corrupted', '文件条目结构无效', 500);
    }
    if (!FILE_ID_RE.test(String(entry.fileId || ''))) {
      throw new OfficeError('office_group_corrupted', '文件条目 id 无效', 500);
    }
    if (entry.blobKey !== blobKeyFor(groupKey, entry.fileId)) {
      throw new OfficeError('office_group_corrupted', '文件条目存储键不一致', 500);
    }
    if (!SHA256_RE.test(String(entry.sha256 || ''))) {
      throw new OfficeError('office_group_corrupted', '文件条目哈希无效', 500);
    }
    if (!Number.isInteger(entry.sizeBytes) || entry.sizeBytes <= 0) {
      throw new OfficeError('office_group_corrupted', '文件条目大小无效', 500);
    }
    return {
      fileId: entry.fileId,
      blobKey: entry.blobKey,
      name: String(entry.name || ''),
      format: String(entry.format || ''),
      mime: String(entry.mime || ''),
      sizeBytes: entry.sizeBytes,
      sha256: entry.sha256,
    };
  });
  return {
    schemaVersion: raw.schemaVersion,
    groupKey: raw.groupKey,
    requestHash: raw.requestHash,
    rendererVersion: String(raw.rendererVersion || ''),
    createdAt: String(raw.createdAt || ''),
    files,
  };
}

/** 读准备记录；不存在返回 null，损坏抛错（绝不把损坏当空）。 */
function readPrepared(groupKey) {
  const file = path.join(groupDir(groupKey), PREPARED_NAME);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    throw new OfficeError('office_group_corrupted', '文件组记录无法解析', 500, { groupKey });
  }
  return normalizePrepared(parsed, groupKey);
}

function writePreparedFile(stagingDir, prepared) {
  const target = path.join(stagingDir, PREPARED_NAME);
  const fd = fs.openSync(target, 'wx');
  try {
    fs.writeSync(fd, `${JSON.stringify(prepared, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function isExistingTargetError(error) {
  return (
    error &&
    (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EPERM')
  );
}

function sameFiles(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  const byId = new Map(b.map(item => [item.fileId, item]));
  return a.every(item => {
    const other = byId.get(item.fileId);
    return (
      other &&
      other.sha256 === item.sha256 &&
      other.sizeBytes === item.sizeBytes &&
      other.name === item.name
    );
  });
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败只留下一个不可见的临时目录，由审计发现 */
  }
}

/**
 * 创建一个文件组的写入器。
 * @param {{groupKey: string, requestHash: string, rendererVersion?: string, now?: number}} options
 */
function createGroupWriter({ groupKey, requestHash, rendererVersion = '1', now = Date.now() } = {}) {
  groupDir(groupKey); // 校验 key 形状
  if (!SHA256_RE.test(String(requestHash || ''))) {
    throw new OfficeError('office_spec_invalid', '缺少规格指纹', 400);
  }
  fs.mkdirSync(ROOT_DIR, { recursive: true });
  const stagingDir = path.join(
    ROOT_DIR,
    `${STAGING_PREFIX}${process.pid}-${now}-${crypto.randomBytes(4).toString('hex')}`
  );
  fs.mkdirSync(stagingDir, { recursive: true });

  const parts = [];
  let finished = false;

  function assertOpen() {
    if (finished) {
      throw new OfficeError('office_group_closed', '文件组已结束写入', 500);
    }
  }

  /**
   * 关掉所有还开着的文件句柄。失败路径必须走这里：Windows 上删除一个仍被
   * 打开的句柄所在的文件会 EBUSY/EPERM，不先关就删不掉 staging 目录，
   * 半组文件会以「临时目录」的形态留在盘上。
   */
  function closeAllSafely() {
    for (const part of parts) {
      try {
        part.sink.close();
      } catch (_) {
        /* 关不掉也要继续尝试清理其余句柄 */
      }
    }
  }

  /**
   * 建一个文件槽。sink.write 同步落盘（staging 里的 `.part`），
   * 超预算立刻抛错——半组文件本来就要整组丢弃，早失败少写无用字节。
   */
  function createSink({ name, format, mime, maxBytes = null }) {
    assertOpen();
    const index = parts.length;
    const partPath = path.join(stagingDir, `${String(index).padStart(3, '0')}.part`);
    const fd = fs.openSync(partPath, 'wx');
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let digest = null;
    let closed = false;

    const sink = {
      write(chunk) {
        if (closed) throw new OfficeError('office_group_closed', '文件已关闭', 500);
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        if (buffer.length === 0) return 0;
        if (maxBytes !== null && bytes + buffer.length > maxBytes) {
          throw new OfficeError('office_limit_exceeded', '单个文件超过大小上限', 413, {
            name,
            bytes: bytes + buffer.length,
            maxBytes,
          });
        }
        let written = 0;
        while (written < buffer.length) {
          written += fs.writeSync(fd, buffer, written, buffer.length - written);
        }
        hash.update(buffer);
        bytes += buffer.length;
        return buffer.length;
      },
      close() {
        if (closed) return { bytes, sha256: digest };
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        closed = true;
        digest = hash.digest('hex');
        return { bytes, sha256: digest };
      },
      get bytes() {
        return bytes;
      },
    };

    parts.push({ name, format, mime, partPath, sink });
    return sink;
  }

  /**
   * 提交整组：核对落盘字节 → 格式校验 → 改名成 fileId → 写准备记录 → 原子发布。
   * verifyPart 在**目录发布之前**执行：容器/编码不符的字节不得进入正式组。
   * @returns {{prepared: object, reused: boolean}}
   */
  function commit({ createdAt = new Date(now).toISOString(), verifyPart = null } = {}) {
    assertOpen();
    finished = true;
    const target = groupDir(groupKey);

    try {
      const files = [];
      for (const part of parts) {
        const done = part.sink.close();
        const stat = fs.statSync(part.partPath);
        if (stat.size !== done.bytes) {
          throw new OfficeError('office_blob_write_failed', '文件写入长度与预期不一致', 500, {
            name: part.name,
            expected: done.bytes,
            actual: stat.size,
          });
        }
        const onDiskBuffer = fs.readFileSync(part.partPath);
        const onDisk = sha256Hex(onDiskBuffer);
        if (onDisk !== done.sha256) {
          throw new OfficeError('office_blob_write_failed', '文件写入内容与预期不一致', 500, {
            name: part.name,
          });
        }
        // 阶段 6A：字节一致 ≠ 容器正确。格式实现自己的回读校验在这里跑，
        // 失败时整组丢弃（staging 清理），不会出现「哈希对但打不开」的组。
        if (typeof verifyPart === 'function') {
          const verdict = verifyPart(onDiskBuffer, part);
          // 6D2A：同步提交绝不能静默忽略异步校验 Promise。
          if (verdict && typeof verdict.then === 'function') {
            throw new OfficeError('office_verify_async_required', '该格式需要显式异步深校验', 500, {
              name: part.name,
              format: part.format,
            });
          }
        }
        const fileId = fileIdFor(groupKey, part.name, done.sha256);
        if (files.some(item => item.fileId === fileId)) {
          throw new OfficeError('office_spec_invalid', '同一组文件里存在内容与名称都相同的文件', 400, {
            name: part.name,
          });
        }
        files.push({
          fileId,
          blobKey: blobKeyFor(groupKey, fileId),
          name: part.name,
          format: part.format,
          mime: part.mime,
          sizeBytes: done.bytes,
          sha256: done.sha256,
          partPath: part.partPath,
        });
      }

      for (const file of files) {
        fs.renameSync(file.partPath, path.join(stagingDir, `${file.fileId}.bin`));
      }

      const prepared = {
        schemaVersion: PREPARED_SCHEMA_VERSION,
        groupKey,
        requestHash,
        rendererVersion: String(rendererVersion),
        createdAt,
        files: files.map(file => ({
          fileId: file.fileId,
          blobKey: file.blobKey,
          name: file.name,
          format: file.format,
          mime: file.mime,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
        })),
      };
      writePreparedFile(stagingDir, prepared);

      /**
       * 目标目录已存在时的裁决：哈希相同 → 复用（同一次请求的重试）；
       * 不同 → 409 冲突，绝不覆盖。
       */
      const settleExisting = () => {
        const existing = readPrepared(groupKey);
        if (
          existing &&
          existing.requestHash === requestHash &&
          sameFiles(existing.files, prepared.files)
        ) {
          removeDir(stagingDir);
          return { prepared: existing, reused: true };
        }
        throw new OfficeError('office_request_conflict', '同一任务的交付文件已存在且内容不同', 409, {
          groupKey,
        });
      };

      // 先显式判断目标是否存在：POSIX 的 rename 会**替换**一个空目录，
      // 只依赖 EEXIST/ENOTEMPTY 会在「目标目录恰好为空」时静默覆盖。
      if (fs.existsSync(target)) return settleExisting();

      try {
        fs.renameSync(stagingDir, target);
      } catch (error) {
        if (!isExistingTargetError(error)) throw error;
        return settleExisting();
      }

      return { prepared: normalizePrepared(prepared, groupKey), reused: false };
    } catch (error) {
      closeAllSafely();
      removeDir(stagingDir);
      throw error;
    }
  }

  /**
   * 6D2A：与 commit 完全相同的长度/哈希/清单/原子发布语义，唯一区别是
   * verifyPart 可以是 async；PDF 的 PDF.js 深校验在目录发布之前 await。
   */
  async function commitAsync({
    createdAt = new Date(now).toISOString(),
    verifyPart = null,
    assertBeforePublish = null,
  } = {}) {
    assertOpen();
    finished = true;
    const target = groupDir(groupKey);
    try {
      const files = [];
      for (const part of parts) {
        const done = part.sink.close();
        const stat = fs.statSync(part.partPath);
        if (stat.size !== done.bytes) {
          throw new OfficeError('office_blob_write_failed', '文件写入长度与预期不一致', 500, {
            name: part.name,
            expected: done.bytes,
            actual: stat.size,
          });
        }
        const onDiskBuffer = fs.readFileSync(part.partPath);
        const onDisk = sha256Hex(onDiskBuffer);
        if (onDisk !== done.sha256) {
          throw new OfficeError('office_blob_write_failed', '文件写入内容与预期不一致', 500, {
            name: part.name,
          });
        }
        if (typeof verifyPart === 'function') await verifyPart(onDiskBuffer, part);
        const fileId = fileIdFor(groupKey, part.name, done.sha256);
        if (files.some(item => item.fileId === fileId)) {
          throw new OfficeError('office_spec_invalid', '同一组文件里存在内容与名称都相同的文件', 400, {
            name: part.name,
          });
        }
        files.push({
          fileId,
          blobKey: blobKeyFor(groupKey, fileId),
          name: part.name,
          format: part.format,
          mime: part.mime,
          sizeBytes: done.bytes,
          sha256: done.sha256,
          partPath: part.partPath,
        });
      }
      // 6D2A P1：深校验 await 之后、任何发布动作之前最后复核取消/截止。
      if (typeof assertBeforePublish === 'function') await assertBeforePublish();
      for (const file of files) {
        fs.renameSync(file.partPath, path.join(stagingDir, `${file.fileId}.bin`));
      }
      const prepared = {
        schemaVersion: PREPARED_SCHEMA_VERSION,
        groupKey,
        requestHash,
        rendererVersion: String(rendererVersion),
        createdAt,
        files: files.map(file => ({
          fileId: file.fileId,
          blobKey: file.blobKey,
          name: file.name,
          format: file.format,
          mime: file.mime,
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
        })),
      };
      writePreparedFile(stagingDir, prepared);
      const settleExisting = () => {
        const existing = readPrepared(groupKey);
        if (existing && existing.requestHash === requestHash && sameFiles(existing.files, prepared.files)) {
          removeDir(stagingDir);
          return { prepared: existing, reused: true };
        }
        throw new OfficeError('office_request_conflict', '同一任务的交付文件已存在且内容不同', 409, {
          groupKey,
        });
      };
      if (fs.existsSync(target)) return settleExisting();
      try {
        fs.renameSync(stagingDir, target);
      } catch (error) {
        if (!isExistingTargetError(error)) throw error;
        return settleExisting();
      }
      return { prepared: normalizePrepared(prepared, groupKey), reused: false };
    } catch (error) {
      closeAllSafely();
      removeDir(stagingDir);
      throw error;
    }
  }

  function abort() {
    if (!finished) finished = true;
    closeAllSafely();
    removeDir(stagingDir);
  }

  return { groupKey, stagingDir, createSink, commit, commitAsync, abort };
}

/**
 * 读一个文件并校验。expected 来自清单：长度与 SHA-256 必须同时对得上，
 * 否则「读得回来」不等于「读的是原来那份」。
 */
function readBlob(blobKey, { sha256 = null, sizeBytes = null } = {}) {
  const abs = blobPath(blobKey);
  if (!fs.existsSync(abs)) {
    throw new OfficeError('office_blob_missing', '交付文件缺失', 409, { blobKey });
  }
  const buffer = fs.readFileSync(abs);
  if (Number.isInteger(sizeBytes) && buffer.length !== sizeBytes) {
    throw new OfficeError('office_blob_corrupted', '交付文件长度与清单不一致', 409, {
      blobKey,
      expected: sizeBytes,
      actual: buffer.length,
    });
  }
  if (sha256 && sha256Hex(buffer) !== sha256) {
    throw new OfficeError('office_blob_corrupted', '交付文件内容与清单不一致', 409, { blobKey });
  }
  return buffer;
}

function statBlob(blobKey) {
  const abs = blobPath(blobKey);
  try {
    const stat = fs.statSync(abs);
    return { exists: true, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch (_) {
    return { exists: false, sizeBytes: 0, mtimeMs: null };
  }
}

function dirBytes(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += dirBytes(full);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch (_) {
        /* 统计不到就按 0 计，审计不因为单个文件失败而中断 */
      }
    }
  }
  return total;
}

/**
 * 审计（只读，不删除）：无引用的文件组、残留临时目录与占用空间。
 * 首版刻意不做自动清理——已提交原件永不自动删除，删不删由人决定。
 */
function auditGroups({ referencedBlobKeys = [] } = {}) {
  const referenced = new Set(
    (Array.isArray(referencedBlobKeys) ? referencedBlobKeys : []).map(String)
  );
  const result = {
    groups: 0,
    files: 0,
    bytes: 0,
    unreferenced: [],
    staging: [],
    stagingBytes: 0,
    corrupted: [],
  };
  let entries = [];
  try {
    entries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
  } catch (_) {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(ROOT_DIR, entry.name);
    if (entry.name.startsWith(STAGING_PREFIX)) {
      const bytes = dirBytes(full);
      result.staging.push({ name: entry.name, bytes });
      result.stagingBytes += bytes;
      continue;
    }
    if (!GROUP_KEY_RE.test(entry.name)) continue;
    let prepared;
    try {
      prepared = readPrepared(entry.name);
    } catch (_) {
      result.corrupted.push({ groupKey: entry.name });
      continue;
    }
    if (!prepared) continue;
    const bytes = prepared.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    result.groups += 1;
    result.files += prepared.files.length;
    result.bytes += bytes;
    const isReferenced = prepared.files.some(file => referenced.has(file.blobKey));
    if (!isReferenced) {
      result.unreferenced.push({
        groupKey: entry.name,
        files: prepared.files.length,
        bytes,
      });
    }
  }
  return result;
}

module.exports = {
  ROOT_DIR,
  PREPARED_NAME,
  PREPARED_SCHEMA_VERSION,
  STAGING_PREFIX,
  GROUP_KEY_RE,
  FILE_ID_RE,
  BLOB_KEY_RE,
  sha256Hex,
  groupKeyFor,
  fileIdFor,
  blobKeyFor,
  rootDir,
  groupDir,
  blobPath,
  readPrepared,
  createGroupWriter,
  readBlob,
  statBlob,
  auditGroups,
};
