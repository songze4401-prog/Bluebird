/* global module, Buffer */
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
const conversionQueue = require('./conversion-queue');
const { OfficeError } = require('./errors');

function conflict(message, details) {
  return new OfficeError('office_request_conflict', message, 409, details);
}

function cancelled() {
  return new OfficeError('office_cancelled', '文件生成已取消', 409);
}

function timedOut() {
  return new OfficeError('office_timeout', '文件生成超时', 504);
}

function assertLive(signal) {
  if (signal && signal.aborted) throw cancelled();
}

/**
 * 同请求判定（阶段 6A 兼容分支）：
 *   - 哈希相同 → 同请求；
 *   - 渲染器版本升级后哈希会变，但内容没变：按已发布组记录的旧版本重算一次，
 *     相同则复用旧字节，不因升级强制重生成。
 * 旧组一定带 rendererVersion（5A 起就有）；缺失时按空串重算，同样只做等值比较。
 */
function isSamePreparedRequest(existing, normalized) {
  if (existing.requestHash === normalized.requestHash) return true;
  const legacyHash = spec.requestHashOf(normalized.files, {
    rendererVersion: String(existing.rendererVersion || ''),
  });
  return legacyHash === existing.requestHash;
}

// 每实例一个队列：所有异步转换共享并发上限（首版 2）。
const queue = conversionQueue.createConversionQueue();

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
    if (!isSamePreparedRequest(existing, normalized)) {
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
    const { prepared, reused } = writer.commit({
      // 提交前逐文件回读校验格式容器：字节校验通过但容器不符的，不得发布。
      verifyPart: (buffer, part) => renderers.verify(part.format, buffer),
    });
    const builtManifest = manifest.validateManifest(manifest.buildManifest(prepared));
    const verified = verifyBundle(builtManifest);
    return { groupKey, manifest: builtManifest, prepared, reused, bytes: verified.bytes };
  } catch (error) {
    // 整组不可见：staging 目录删掉，目标目录从未出现。
    writer.abort();
    throw error;
  }
}

function rankOf(file) {
  if (file && file.format === 'docx') return 0;
  if (file && file.format === 'pdf') return 1;
  return 2;
}

/**
 * 阶段 6A：异步准备一组交付文件。
 *
 * 与同步版的区别只有三点，其余（规格、组查找、写入器、清单、发布）全部复用：
 *   1. 逐文件只渲染一次：不再 measure + render 两遍，写入时按实际字节计量；
 *   2. 渲染器可以是异步的：块/行之间让出事件循环，取消与超时能在中途生效；
 *   3. 并发受队列约束（每实例 2 个），排队时间计入本次转换预算。
 *
 * 旧格式与二进制格式走同一条路径、同一个写入器、同一份清单：
 * 一组文件里可以同时有 md 与 testbin，仍然整组原子发布。
 */
async function prepareBundleAsync({
  taskId,
  spec: input,
  signal = null,
  now = Date.now(),
  // 省略时按是否含 PDF 选 20s / 90s；调用方显式给出的预算不再被放宽。
  timeoutMs = null,
  // 可控时钟：专项用假时钟证明「超过 20s 但未过硬截止」与「短任务按时停止」。
  clock = Date.now,
  // 任务截止时间（epoch ms）：与 timeoutMs 取较小值，排队/启动/生成/验证共用。
  deadlineAt = null,
  // 测试隔离：可控渲染器注册表；生产路径永远使用默认 renderers。
  rendererRegistry = renderers,
} = {}) {
  const normalized = spec.normalizeSpec(input);
  const hasPdf = normalized.files.some(file => file.format === 'pdf');
  if (timeoutMs !== null) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new OfficeError('office_spec_invalid', '转换预算必须是正数', 400, { timeoutMs });
    }
  }
  const baseTimeout =
    timeoutMs === null
      ? hasPdf
        ? spec.LIMITS.pdfConversionTimeoutMs
        : spec.LIMITS.conversionTimeoutMs
      : timeoutMs;
  const groupKey = blobStore.groupKeyFor(taskId);

  const existing = blobStore.readPrepared(groupKey);
  if (existing) {
    if (!isSamePreparedRequest(existing, normalized)) {
      throw conflict('同一任务的交付文件已存在且内容不同，请新建任务重做', { groupKey });
    }
    assertLive(signal);
    if (Number.isFinite(deadlineAt) && deadlineAt <= clock()) throw timedOut();
    const reusedManifest = manifest.validateManifest(manifest.buildManifest(existing));
    const verified = await verifyBundleDeep(reusedManifest, { rendererRegistry });
    // 深校验完成后再复核一次：复用也不能在取消/过期后回报成功。
    assertLive(signal);
    if (Number.isFinite(deadlineAt) && deadlineAt <= clock()) throw timedOut();
    return {
      groupKey,
      manifest: reusedManifest,
      prepared: existing,
      reused: true,
      bytes: verified.bytes,
    };
  }

  // 渲染前二次校验（格式实现自己的 validate）：不占并发槽，也不落任何字节。
  for (const file of normalized.files) {
    rendererRegistry.validate(file);
  }

  const startedAt = clock();
  const deadlineBudget = Number.isFinite(deadlineAt)
    ? Math.max(0, deadlineAt - startedAt)
    : Number.POSITIVE_INFINITY;
  const budgetMs = Math.max(1, Math.min(baseTimeout, deadlineBudget));
  // 排队时间计入转换预算；排队期间取消/超时都会立刻退出。
  const release = await queue.acquire({ signal, timeoutMs: budgetMs });
  const controller = new AbortController();
  let timedOutFlag = false;
  const onAbort = () => controller.abort();
  let timer = null;

  if (signal) {
    if (signal.aborted) {
      release();
      throw cancelled();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const remaining = Math.max(0, budgetMs - (clock() - startedAt));
  timer = setTimeout(() => {
    timedOutFlag = true;
    controller.abort();
  }, remaining);
  if (typeof timer.unref === 'function') timer.unref();

  let writer = null;
  try {
    writer = blobStore.createGroupWriter({
      groupKey,
      requestHash: normalized.requestHash,
      rendererVersion: normalized.rendererVersion,
      now,
    });
    let totalBytes = 0;
    // 同源 DOCX 先渲染一次，PDF 直接取本次已验证的字节；渲染顺序不影响清单匹配。
    const renderOrder = normalized.files.slice().sort((a, b) => rankOf(a) - rankOf(b));
    const docxBytesBySource = new Map();
    const assertTime = () => {
      if (timedOutFlag || clock() - startedAt >= budgetMs) throw timedOut();
    };

    for (const file of renderOrder) {
      assertLive(controller.signal);
      assertTime();
      const sink = writer.createSink({
        name: file.name,
        format: file.format,
        mime: spec.mimeFor(file.format),
        maxBytes: spec.LIMITS.maxFileBytes,
      });
      const capture = [];
      const bounded = createTotalBudgetSink(
        {
          write(buffer) {
            if (file.format === 'docx') capture.push(Buffer.from(buffer));
            return sink.write(buffer);
          },
        },
        {
          name: file.name,
          used: () => totalBytes,
          maxTotalBytes: spec.LIMITS.maxTotalBytes,
        }
      );
      // 6D2A P1：只有显式 sourceId 相同、模板相同、DocumentSpec 相同的
      // docx/pdf 才能复用本次已验证字节；无 ID 内联文件一律各自渲染。
      const sourceKey = file.sourceId || null;
      let renderFile = file;
      if (file.format === 'pdf' && sourceKey && docxBytesBySource.has(sourceKey)) {
        const source = docxBytesBySource.get(sourceKey);
        if (
          source.template !== file.template ||
          spec.stableStringify(source.document) !== spec.stableStringify(file.document)
        ) {
          throw new OfficeError(
            'office_source_conflict',
            '同源文件的模板或内容不一致，不能复用 DOCX 字节',
            409,
            { sourceId: sourceKey, name: file.name }
          );
        }
        renderFile = { ...file, document: null, docxBytes: source.bytes };
      }
      const rendered = await rendererRegistry.renderAsync(renderFile, bounded, {
        signal: controller.signal,
        // 统一绝对剩余预算；PDF 引擎再与自己的 deadlineAt/timeoutMs 取最早值。
        remainingMs: Math.max(0, budgetMs - (clock() - startedAt)),
      });
      const written = sink.close();
      if (rendered.bytes !== written.bytes) {
        throw new OfficeError('office_blob_write_failed', '渲染字节数与落盘字节数不一致', 500, {
          name: file.name,
          rendered: rendered.bytes,
          written: written.bytes,
        });
      }
      totalBytes += written.bytes;
      if (file.format === 'docx' && sourceKey) {
        docxBytesBySource.set(sourceKey, {
          bytes: Buffer.concat(capture),
          document: file.document,
          template: file.template,
        });
      }
      assertLive(controller.signal);
      assertTime();
    }
    if (totalBytes > spec.LIMITS.maxTotalBytes) {
      throw new OfficeError('office_limit_exceeded', '整组文件超过总大小上限', 413, {
        bytes: totalBytes,
        maxBytes: spec.LIMITS.maxTotalBytes,
      });
    }
    assertTime();
    const { prepared, reused } = await writer.commitAsync({
      // 同步清单/长度/哈希仍在 commitAsync 内；PDF.js 深校验在这里显式 await。
      verifyPart: async (buffer, part) => rendererRegistry.verifyDeep(part.format, buffer),
      // 深校验完成后、目录 rename 前最后一道闸门：取消/过期不得发布。
      assertBeforePublish: async () => {
        assertLive(controller.signal);
        assertTime();
      },
    });
    // 发布动作已完成：这里不再删除正式组，但取消/过期不能回报成功。
    assertLive(controller.signal);
    assertTime();
    const builtManifest = manifest.validateManifest(manifest.buildManifest(prepared));
    const verified = await verifyBundleDeep(builtManifest, { rendererRegistry });
    assertLive(controller.signal);
    assertTime();
    return { groupKey, manifest: builtManifest, prepared, reused, bytes: verified.bytes };
  } catch (error) {
    if (writer) writer.abort();
    if (timedOutFlag) throw timedOut();
    if (controller.signal.aborted && !(error instanceof OfficeError && error.code === 'office_cancelled')) {
      throw cancelled();
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    release();
  }
}

/**
 * 总字节预算 sink：单文件上限由 writer 的 sink 负责，这里补「整组累计」。
 * 只统计实际写入的字节，渲染器返回值只用于交叉核对。
 */
function createTotalBudgetSink(sink, { name, used, maxTotalBytes }) {
  let written = 0;
  return {
    write(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buffer.length === 0) return 0;
      if (used() + written + buffer.length > maxTotalBytes) {
        throw new OfficeError('office_limit_exceeded', '整组文件超过总大小上限', 413, {
          name,
          bytes: used() + written + buffer.length,
          maxBytes: maxTotalBytes,
        });
      }
      const result = sink.write(buffer);
      written += buffer.length;
      return result;
    },
    get bytes() {
      return sink.bytes;
    },
  };
}

/**
 * 复核一组文件仍然可读：逐文件按清单的 size + sha256 复读。
 * 失败抛 office_blob_missing / office_blob_corrupted，由 5B 决定是「确认中断
 * 重试」还是「交付不可用」。
 */
function verifyBundle(value, { skipFormats = [] } = {}) {
  const validated = manifest.validateManifest(value);
  const skip = new Set(Array.isArray(skipFormats) ? skipFormats : []);
  let bytes = 0;
  for (const file of validated.files) {
    const buffer = blobStore.readBlob(file.blobKey, {
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    });
    // 阶段 6A：长度/哈希只证明「读回的是同一串字节」，格式校验证明
    // 「这串字节确实是该格式的容器」。未知格式不回落成文本校验。
    // 6C2：路由读取可跳过已在 Worker/缓存验证的 xlsx 容器解析，但始终保留
    // 清单、归属与逐文件长度/SHA-256 校验。
    if (!skip.has(file.format)) renderers.verify(file.format, buffer);
    bytes += file.sizeBytes;
  }
  return { groupKey: validated.groupKey, files: validated.files.length, bytes };
}

/**
 * 阶段 6C2：一次读回并校验整组字节（长度 + SHA-256），按需跳过指定格式的
 * 同步容器解析，返回目标 fileId 的完整元数据与字节；其余文件的哈希仍全部核对。
 * 文件不属于清单时抛 office_file_not_found(404)。
 */
function resolveVerifiedFile(value, fileId, { skipFormats = [] } = {}) {
  const validated = manifest.validateManifest(value);
  const skip = new Set(Array.isArray(skipFormats) ? skipFormats : []);
  const key = String(fileId || '');
  let target = null;
  let bytes = 0;
  for (const file of validated.files) {
    const buffer = blobStore.readBlob(file.blobKey, {
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    });
    if (!skip.has(file.format)) renderers.verify(file.format, buffer);
    bytes += file.sizeBytes;
    if (file.fileId === key) {
      target = {
        fileId: file.fileId,
        name: file.name,
        format: file.format,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        bytes: buffer,
      };
    }
  }
  if (!target) {
    throw new OfficeError('office_file_not_found', '任务里没有这个交付文件', 404, { fileId: key });
  }
  return { file: target, bytes };
}

/**
 * 6D2A：异步深校验。清单、归属、逐文件长度与 SHA-256 与同步版完全一致；
 * 对 PDF 等格式显式 await verifyDeep，Promise 不再被当作 true 静默忽略。
 */
async function verifyBundleDeep(value, { skipFormats = [], rendererRegistry = renderers } = {}) {
  const validated = manifest.validateManifest(value);
  const skip = new Set(Array.isArray(skipFormats) ? skipFormats : []);
  let bytes = 0;
  for (const file of validated.files) {
    const buffer = blobStore.readBlob(file.blobKey, {
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    });
    if (!skip.has(file.format)) await rendererRegistry.verifyDeep(file.format, buffer);
    bytes += file.sizeBytes;
  }
  return { groupKey: validated.groupKey, files: validated.files.length, bytes };
}

/** 6D2A：下载/另存路径的异步深校验版本（保留整组哈希核对）。 */
async function resolveVerifiedFileDeep(value, fileId, { skipFormats = [], rendererRegistry = renderers } = {}) {
  const validated = manifest.validateManifest(value);
  const skip = new Set(Array.isArray(skipFormats) ? skipFormats : []);
  const key = String(fileId || '');
  let target = null;
  let bytes = 0;
  for (const file of validated.files) {
    const buffer = blobStore.readBlob(file.blobKey, {
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
    });
    if (!skip.has(file.format)) await rendererRegistry.verifyDeep(file.format, buffer);
    bytes += file.sizeBytes;
    if (file.fileId === key) {
      target = {
        fileId: file.fileId,
        name: file.name,
        format: file.format,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        bytes: buffer,
      };
    }
  }
  if (!target) {
    throw new OfficeError('office_file_not_found', '任务里没有这个交付文件', 404, { fileId: key });
  }
  return { file: target, bytes };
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
  prepareBundleAsync,
  verifyBundle,
  verifyBundleDeep,
  resolveVerifiedFile,
  resolveVerifiedFileDeep,
  resolveFile,
  summarize,
  readBundle,
  manifestForTask,
  audit,
  measure,
  conversionStats: () => queue.stats(),
};
