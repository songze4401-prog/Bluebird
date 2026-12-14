/* global module */
/**
 * 阶段 5A：办公文件服务（规格 → 渲染 → 存储 → 清单）。
 *
 * 这一层是 5B 的工具（office_generate）与路由（/tasks/:id/office-files）唯一
 * 会碰到的门面。它刻意不认识任务状态机：taskId 只用来派生存储标识，
 * 提交/确认由既有的产物协议在 5B 接入（runtime 在任务最终提交时合并清单），
 * 因此这里不写第二份任务状态、不建队列、不改全局去重语义。
 *
 * 幂等语义（任务书 §5.1）：
 *   - 幂等键 = 任务存储标识（由 taskId 派生）+ 固定输出槽（整组一份清单）；
 *   - 同键 + 同 requestHash → 直接复用已准备好的文件组，不重新渲染；
 *   - 同键 + 不同 requestHash → 冲突（409）。要重做就建新任务，原件保留。
 */
const spec = require('./spec');
const renderers = require('./renderers');
const blobStore = require('./blob-store');
const manifest = require('./manifest');
const { OfficeError } = require('./errors');

function conflict(message, details) {
  return new OfficeError('office_request_conflict', message, 409, details);
}

/**
 * 渲染前测量：用纯计数 sink 跑一遍渲染器，得到精确字节数。
 * 为什么不在 spec 里估算：CSV 的转义/引号/公式前缀都会改变字节数，
 * 估算值一旦偏小，超限就会在写盘途中才暴露，那正是「半组文件」的来源。
 */
function measure(files, signal) {
  let total = 0;
  for (const file of files) {
    const sink = renderers.createCountingSink();
    renderers.render(file, sink, signal);
    if (sink.bytes === 0) {
      throw new OfficeError('office_spec_invalid', '文件内容不能为空', 400, {
        name: file.name,
      });
    }
    if (sink.bytes > spec.LIMITS.maxFileBytes) {
      throw new OfficeError('office_spec_limit_exceeded', '单个文件超过大小上限', 413, {
        name: file.name,
        bytes: sink.bytes,
        maxBytes: spec.LIMITS.maxFileBytes,
      });
    }
    total += sink.bytes;
  }
  if (total > spec.LIMITS.maxTotalBytes) {
    throw new OfficeError('office_spec_limit_exceeded', '整组文件超过总大小上限', 413, {
      bytes: total,
      maxBytes: spec.LIMITS.maxTotalBytes,
    });
  }
  return total;
}

/**
 * 准备一组交付文件。
 *
 * @param {{taskId: string, spec: object, signal?: AbortSignal|null, now?: number}} options
 * @returns {{groupKey: string, manifest: object, prepared: object, reused: boolean, bytes: number}}
 */
function prepareBundle({ taskId, spec: input, signal = null, now = Date.now() } = {}) {
  const normalized = spec.normalizeSpec(input);
  const groupKey = blobStore.groupKeyFor(taskId);

  const existing = blobStore.readPrepared(groupKey);
  if (existing) {
    if (existing.requestHash !== normalized.requestHash) {
      throw conflict('同一任务的交付文件已存在且内容不同，请新建任务重做', { groupKey });
    }
    const reusedManifest = manifest.validateManifest(manifest.buildManifest(existing));
    // 复用也必须复核可读性：准备记录存在不等于字节还在。
    const verified = verifyBundle(reusedManifest);
    return {
      groupKey,
      manifest: reusedManifest,
      prepared: existing,
      reused: true,
      bytes: verified.bytes,
    };
  }

  // 渲染前测量：超限在落盘前就被拒绝，不产生半组文件。
  measure(normalized.files, signal);

  const writer = blobStore.createGroupWriter({
    groupKey,
    requestHash: normalized.requestHash,
    rendererVersion: normalized.rendererVersion,
    now,
  });

  try {
    for (const file of normalized.files) {
      const sink = writer.createSink({
        name: file.name,
        format: file.format,
        mime: spec.mimeFor(file.format),
        // 写入中再检查一次上限：测量与写入之间如果代码被改成放大输出，
        // 这里是最后一道闸门。
        maxBytes: spec.LIMITS.maxFileBytes,
      });
      const rendered = renderers.render(file, sink, signal);
      const written = sink.close();
      if (rendered.bytes !== written.bytes) {
        throw new OfficeError('office_blob_write_failed', '渲染字节数与落盘字节数不一致', 500, {
          name: file.name,
          rendered: rendered.bytes,
          written: written.bytes,
        });
      }
    }
    const { prepared, reused } = writer.commit();
    const builtManifest = manifest.validateManifest(manifest.buildManifest(prepared));
    const verified = verifyBundle(builtManifest);
    return { groupKey, manifest: builtManifest, prepared, reused, bytes: verified.bytes };
  } catch (error) {
    // 整组不可见：staging 目录删掉，目标目录从未出现。
    writer.abort();
    throw error;
  }
}

/**
 * 复核一组文件仍然可读：逐文件按清单的 size + sha256 复读。
 * 失败抛 office_blob_missing / office_blob_corrupted，由 5B 决定是「确认中断
 * 重试」还是「交付不可用」。
 */
function verifyBundle(value) {
  const validated = manifest.validateManifest(value);
  let bytes = 0;
  for (const file of validated.files) {
    blobStore.readBlob(file.blobKey, { sha256: file.sha256, sizeBytes: file.sizeBytes });
    bytes += file.sizeBytes;
  }
  return { groupKey: validated.groupKey, files: validated.files.length, bytes };
}

/**
 * 按 fileId 取文件字节。归属校验由调用方（5B 路由）先用任务已提交的清单
 * 确认 fileId 属于该任务——文件 ID 本身不授予访问权。
 */
function resolveFile(value, fileId) {
  const validated = manifest.validateManifest(value);
  const key = String(fileId || '');
  const file = validated.files.find(item => item.fileId === key);
  if (!file) {
    throw new OfficeError('office_file_not_found', '任务里没有这个交付文件', 404, { fileId: key });
  }
  const bytes = blobStore.readBlob(file.blobKey, {
    sha256: file.sha256,
    sizeBytes: file.sizeBytes,
  });
  return {
    fileId: file.fileId,
    name: file.name,
    format: file.format,
    mime: file.mime,
    sizeBytes: file.sizeBytes,
    bytes,
  };
}

function summarize(value) {
  return manifest.summarize(value);
}

/**
 * 读回某任务已经准备好的文件组（阶段 5B 用）。
 *
 * 用途有两个，都不需要工具返回值携带内部字段：
 *   - runtime 在任务收尾时据此把清单登记为产物候选（模型看不到 blobKey/哈希）；
 *   - 交付服务据此把清单与磁盘字节对上（不信任任何客户端传入的清单）。
 *
 * 没有准备记录时返回 null；记录损坏按 office_group_corrupted 抛错（fail-closed）。
 */
function readBundle(taskId) {
  const groupKey = blobStore.groupKeyFor(taskId);
  const prepared = blobStore.readPrepared(groupKey);
  if (!prepared) return null;
  return {
    groupKey,
    prepared,
    manifest: manifest.validateManifest(manifest.buildManifest(prepared)),
  };
}

/** 只取清单（不存在返回 null）。 */
function manifestForTask(taskId) {
  const bundle = readBundle(taskId);
  return bundle ? bundle.manifest : null;
}

/** 只读审计：无引用文件组、残留临时目录与占用空间（不删除任何已提交原件）。 */
function audit(options = {}) {
  return blobStore.auditGroups(options);
}

module.exports = {
  KIND: manifest.KIND,
  prepareBundle,
  verifyBundle,
  resolveFile,
  summarize,
  readBundle,
  manifestForTask,
  audit,
  measure,
};
