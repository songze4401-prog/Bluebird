/* global module, Buffer */
/**
 * 阶段 5B：办公交付文件的 HTTP 接口（列表 / 预览 / 下载 / 另存工作区）。
 *
 * 边界（任务书 §6）：
 *   - 统一 requireAuth；文件 ID 本身不授予访问权——每次请求都先取**该任务已提交的
 *     清单**，再核对 fileId 是否属于它。A 任务的 fileId 拿到 B 任务下必然 404。
 *   - 只有「任务成功 + 引用已确认（committed）+ 字节可读」才允许下载；
 *     确认中断 → `confirming`（文件确认中），字节缺失/哈希不符 → `unavailable`。
 *     两者都返回 409 并带中文操作提示，绝不把损坏文件当成功交付。
 *   - 清单正文从产物库按 {id,version} 复读（contentHash 校验），不信任任何
 *     客户端传入的清单。
 *   - 另存工作区复用既有 workspace 文件服务的写入路径（原子落盘、配额、同名 409），
 *     二进制按字节复制，不经过文本编码。
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const toolWorkspace = require('../tool-workspace');

const tasks = require('../agents/tasks');
const artifactStore = require('../agents/artifact-store');
const office = require('../office/service');
const officeManifest = require('../office/manifest');
const preview = require('../office/preview');
const workbookPreviewModule = require('../office/xlsx/workbook-service');
const pagePreviewServiceModule = require('../office/preview/page-service');
const {
  createWorkspaceFileService,
  WorkspaceFileError,
} = require('./workspace-files');

const KIND = officeManifest.KIND;

class DeliveryError extends Error {
  constructor(status, code, message, extra = null) {
    super(message);
    this.name = 'DeliveryError';
    this.status = status;
    this.code = code;
    this.details = extra && typeof extra === 'object' ? extra : null;
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 纯函数：根据「任务里的引用 + 产物索引记录」判定交付状态。
 * 抽出来是为了能在不构造 HTTP 请求的情况下验证四种状态的判定（含确认中断）。
 */
function deliveryStateOf({ ref = null, artifact = null } = {}) {
  if (!ref) return 'empty';
  if (!artifact) return 'unavailable';
  if (artifact.status !== 'active') return 'unavailable';
  if (artifact.commit !== 'committed') return 'confirming';
  return 'ready';
}

const STATE_MESSAGES = Object.freeze({
  empty: '这个任务没有交付文件',
  confirming: '文件确认中，请稍后刷新',
  unavailable: '交付文件不可用（缺失或损坏），请重新生成',
});

/**
 * 读任务 + 已提交清单 + 校验字节。返回 { task, state, manifest, message }。
 * 不抛 404：调用方按 state 决定响应。
 */
function loadDelivery(taskId, { verify = false } = {}) {
  const task = tasks.getTask(taskId);
  if (!task) {
    throw new DeliveryError(404, 'task_not_found', '任务不存在');
  }
  const refs = task.result && Array.isArray(task.result.artifacts) ? task.result.artifacts : [];
  const ref = refs.find(item => item && item.kind === KIND) || null;
  const artifact = ref ? artifactStore.get(ref.id) : null;
  const state = deliveryStateOf({ ref, artifact });

  if (state !== 'ready') {
    return { task, state, manifest: null, message: STATE_MESSAGES[state] };
  }

  let manifest;
  try {
    const content = artifactStore.readContent(ref.id, { version: ref.version });
    manifest = officeManifest.validateManifest(content.content);
  } catch (_) {
    // 正文读不回来 / 结构不对 / 版本对不上：一律按不可用处理，不猜内容。
    return {
      task,
      state: 'unavailable',
      manifest: null,
      message: STATE_MESSAGES.unavailable,
    };
  }

  if (verify) {
    try {
      office.verifyBundle(manifest);
    } catch (_) {
      return {
        task,
        state: 'unavailable',
        manifest: null,
        message: STATE_MESSAGES.unavailable,
      };
    }
  }

  return { task, state: 'ready', manifest, message: null };
}

function unavailableDelivery(delivery) {
  return {
    ...delivery,
    state: 'unavailable',
    manifest: null,
    message: STATE_MESSAGES.unavailable,
  };
}

async function ensureWorkbookParsed(workbookService, file) {
  if (!workbookService || !file || file.format !== 'xlsx') return null;
  try {
    return await workbookService.ensureParsed(file);
  } catch (error) {
    if (error && (error.code === 'office_timeout' || error.code === 'office_cancelled')) {
      throw error;
    }
    throw new DeliveryError(409, 'office_files_unavailable', STATE_MESSAGES.unavailable);
  }
}

/**
 * 阶段 6C2：逐次复核交付资格 + 整组字节长度/SHA-256（绝不跳过清单、归属或哈希）。
 * xlsx 的同步容器解析改由可终止 Worker/哈希缓存负责；其余格式仍走原同步容器校验。
 */
async function requireReadyFile(
  taskId,
  fileId,
  { ensureWorkbook = true, workbookService = null } = {}
) {
  const delivery = loadDelivery(taskId, { verify: false });
  if (delivery.state !== 'ready') {
    throw new DeliveryError(
      409,
      `office_files_${delivery.state}`,
      delivery.message || STATE_MESSAGES[delivery.state]
    );
  }
  let resolved;
  try {
    resolved = await office.resolveVerifiedFileDeep(delivery.manifest, fileId, {
      skipFormats: ['xlsx'],
    });
  } catch (error) {
    if (error && error.code === 'office_file_not_found') {
      // fileId 不属于该任务的清单 → 404（不区分「不存在」与「不属于你」）。
      throw new DeliveryError(404, 'office_file_not_found', '任务里没有这个交付文件');
    }
    throw new DeliveryError(409, 'office_files_unavailable', STATE_MESSAGES.unavailable);
  }
  if (ensureWorkbook) await ensureWorkbookParsed(workbookService, resolved.file);
  return { delivery, file: resolved.file };
}

/** 列表也要复核字节/容器；xlsx 由 Worker 校验后进入缓存，失败则列表显示不可用。 */
async function loadDeliveryForList(taskId, workbookService) {
  const delivery = loadDelivery(taskId, { verify: false });
  if (delivery.state !== 'ready') return delivery;
  try {
    await office.verifyBundleDeep(delivery.manifest, { skipFormats: ['xlsx'] });
    for (const listed of delivery.manifest.files) {
      if (listed.format !== 'xlsx') continue;
      const resolved = office.resolveFile(delivery.manifest, listed.fileId);
      await ensureWorkbookParsed(workbookService, resolved);
    }
    return delivery;
  } catch (_) {
    return unavailableDelivery(delivery);
  }
}

function publicFile(taskId, file) {
  return {
    fileId: file.fileId,
    name: file.name,
    format: file.format,
    mime: file.mime,
    sizeBytes: file.sizeBytes,
    previewable: officeManifest.PREVIEWABLE_FORMATS.includes(file.format),
    // 6D2B：PDF 摘要接口仍不可用（previewable=false），但可直达分页阅读。
    // 实际能否阅读由客户端按 pagePreview 能力判断，旧客户端忽略该字段。
    pagePreviewUrl:
      file.format === 'docx' || file.format === 'pdf'
        ? `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${file.fileId}/page-preview`
        : null,
    previewUrl: `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${file.fileId}/preview`,
    downloadUrl: `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${file.fileId}/download`,
  };
}

/** RFC 5987：中文文件名走 filename*，同时给一个纯 ASCII 回退名。 */
function contentDisposition(name) {
  const fallback = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function sendError(res, error) {
  if (error instanceof DeliveryError) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.details || {}),
    });
  }
  if (error instanceof WorkspaceFileError) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
      ...(error.extra || {}),
    });
  }
  if (error && typeof error.code === 'string' && error.code.startsWith('office_')) {
    const body = { error: error.message, code: error.code };
    // 阶段 6B+2：分页预览错误只透传白名单字段（不暴露路径、查询词、内部句柄）。
    if (
      (error.code.startsWith('office_preview_') || error.code.startsWith('office_workbook_')) &&
      error.details &&
      typeof error.details === 'object'
    ) {
      for (const key of [
        'status',
        'reason',
        'retryable',
        'retryAfterMs',
        'leaseTtlMs',
        'page',
        'pageCount',
        'width',
        'allowed',
        'currentVersion',
        'version',
        'suppliedVersion',
        'field',
        'sheetIndex',
        'sheetCount',
        'sheetIndex',
        'maxCells',
        'rowLimit',
        'colLimit',
        'maxBytes',
        'maxPixels',
      ]) {
        if (error.details[key] !== undefined) body[key] = error.details[key];
      }
    }
    return res.status(error.status || 409).json(body);
  }
  console.error('[office-files] request failed:', (error && error.code) || 'io_error');
  return res.status(500).json({ error: '办公文件操作失败', code: 'office_io_failed' });
}

function createOfficeFilesRouter({
  requireAuth,
  workspaceFiles = null,
  pagePreviewService = null,
  workbookPreviewService = null,
} = {}) {
  if (typeof requireAuth !== 'function') {
    throw new TypeError('createOfficeFilesRouter 需要 requireAuth');
  }
  const router = express.Router();
  const workspace = workspaceFiles || createWorkspaceFileService();
  const resolvePagePreview = () =>
    pagePreviewService || pagePreviewServiceModule.getSharedPagePreviewService();
  const resolveWorkbookPreview = () =>
    workbookPreviewService || workbookPreviewModule.getSharedWorkbookService();
  const previewLoggingEnabled = () =>
    String(process.env.BLUEBIRD_OFFICE_PREVIEW_ACCESS_LOG || '').trim() === '1';
  const logPreviewAccess = req => {
    if (!previewLoggingEnabled()) return;
    // 访问日志只记录脱敏 URL（q/cursor/token 等值不落日志）。
    console.log(
      '[office-preview-access]',
      req.method,
      pagePreviewServiceModule.redactPreviewUrl(req.originalUrl)
    );
  };
  const logPreviewError = (req, error) => {
    const status = Number(error && error.status) || 500;
    if (!previewLoggingEnabled() && status < 500) return;
    // 错误日志同样脱敏：不打印 req.query / 原始搜索词 / 游标。
    console.error(
      '[office-preview-error]',
      (error && error.code) || 'office_preview_error',
      pagePreviewServiceModule.redactPreviewUrl(req.originalUrl)
    );
  };

  // 交付状态 + 文件摘要。旧任务（没有 office 产物）返回空列表而不是 404。
  router.get('/agent-tasks/:taskId/office-files', requireAuth, async (req, res) => {
    try {
      // 列表也要复核字节：文件被外部删掉/改坏时必须显示「不可用」，
      // 不能只因为清单还在就报 ready。
      const delivery = await loadDeliveryForList(
        req.params.taskId,
        resolveWorkbookPreview()
      );
      const files =
        delivery.state === 'ready' ? delivery.manifest.files.map(file => publicFile(req.params.taskId, file)) : [];
      return res.json({
        taskId: req.params.taskId,
        status: delivery.task.status,
        deliveryState: delivery.state,
        fileCount: files.length,
        files,
        ...(delivery.message ? { message: delivery.message } : {}),
      });
    } catch (error) {
      return sendError(res, error);
    }
  });

  // ---- 阶段 6B+2：分页预览服务（docx）----
  // 每个接口都先 requireReadyFile 复核任务归属、清单与原件字节，再进入缓存/搜索；
  // 缓存命中、304 或搜索结果都不能绕过逐次授权。

  // POST /page-preview：首次打开或显式重试（202 准备中 / 200 已就绪）。
  router.post(
    '/agent-tasks/:taskId/office-files/:fileId/page-preview',
    requireAuth,
    async (req, res) => {
      try {
        logPreviewAccess(req);
        const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
          workbookService: resolveWorkbookPreview(),
        });
        const result = await resolvePagePreview().prepare({ file });
        if (result.httpStatus === 202 && result.body && result.body.retryAfterMs) {
          res.setHeader(
            'Retry-After',
            String(Math.max(1, Math.ceil(result.body.retryAfterMs / 1000)))
          );
        }
        res.setHeader('Cache-Control', 'private, no-store');
        return res.status(result.httpStatus || 200).json(result.body);
      } catch (error) {
        logPreviewError(req, error);
        return sendError(res, error);
      }
    }
  );

  // GET /page-preview：preparing / ready / failed / unsupported（准备中续租）。
  router.get('/agent-tasks/:taskId/office-files/:fileId/page-preview', requireAuth, async (req, res) => {
    try {
      logPreviewAccess(req);
      const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
          workbookService: resolveWorkbookPreview(),
        });
      const result = await resolvePagePreview().status({ file });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(result.httpStatus || 200).json(result.body);
    } catch (error) {
      logPreviewError(req, error);
      return sendError(res, error);
    }
  });

  // GET /page-preview/pages/:page?width=960&version=…：按页 PNG + ETag/304。
  router.get(
    '/agent-tasks/:taskId/office-files/:fileId/page-preview/pages/:page',
    requireAuth,
    async (req, res) => {
      try {
        logPreviewAccess(req);
        const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
          workbookService: resolveWorkbookPreview(),
        });
        const width = req.query.width === undefined ? 960 : Number(req.query.width);
        const version = typeof req.query.version === 'string' ? req.query.version : '';
        const result = await resolvePagePreview().page({
          file,
          page: req.params.page,
          width,
          version,
          ifNoneMatch: req.headers['if-none-match'] || null,
        });
        for (const [key, value] of Object.entries(result.headers || {})) {
          res.setHeader(key, value);
        }
        if (result.status === 304) return res.status(304).end();
        return res.status(result.status || 200).end(result.body);
      } catch (error) {
        logPreviewError(req, error);
        return sendError(res, error);
      }
    }
  );

  // GET /page-preview/search?q=…&cursor=…&version=…：有限片段与可选定位框。
  router.get(
    '/agent-tasks/:taskId/office-files/:fileId/page-preview/search',
    requireAuth,
    async (req, res) => {
      try {
        logPreviewAccess(req);
        const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
          workbookService: resolveWorkbookPreview(),
        });
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
        const version = typeof req.query.version === 'string' ? req.query.version : '';
        const result = await resolvePagePreview().search({ file, q, cursor, version });
        res.setHeader('Cache-Control', 'private, no-store');
        return res.status(result.httpStatus || 200).json(result.body);
      } catch (error) {
        logPreviewError(req, error);
        return sendError(res, error);
      }
    }
  );

  // 阶段 6C2：XLSX 只读工作表窗口（表头与合计行不计入数据行偏移）。
  router.get(
    '/agent-tasks/:taskId/office-files/:fileId/sheet-window',
    requireAuth,
    async (req, res) => {
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClose);
      try {
        const workbookService = resolveWorkbookPreview();
        const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
          ensureWorkbook: false,
          workbookService,
        });
        if (file.format !== 'xlsx') {
          return res.status(415).json({
            error: '仅 XLSX 工作簿支持工作表窗口读取',
            code: 'office_workbook_unsupported',
          });
        }
        // 查询严格校验/上限检查发生在启动工作簿解析之前。
        const query = workbookService.parseWindowQuery(req.query);
        const currentVersion = workbookService.versionOf(file.bytes);
        if (query.version !== currentVersion) {
          throw workbookPreviewModule.staleVersion(currentVersion, query.version);
        }
        let entry;
        try {
          entry = await workbookService.ensureParsed(file, { signal: controller.signal });
        } catch (error) {
          if (error && (error.code === 'office_timeout' || error.code === 'office_cancelled')) {
            throw error;
          }
          throw new DeliveryError(409, 'office_files_unavailable', STATE_MESSAGES.unavailable);
        }
        const body = workbookService.windowFromEntry(entry, query, currentVersion);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.json(body);
      } catch (error) {
        if (error && error.code === 'office_cancelled' && res.destroyed) return;
        return sendError(res, error);
      } finally {
        res.off('close', onClose);
      }
    }
  );

  // 预览：txt/md 纯文本，csv 结构化表格，docx 限长摘要，xlsx 轻量摘要；超限显式 truncated。
  router.get('/agent-tasks/:taskId/office-files/:fileId/preview', requireAuth, async (req, res) => {
    try {
      const workbookService = resolveWorkbookPreview();
      const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
        ensureWorkbook: false,
        workbookService,
      });
      if (!officeManifest.PREVIEWABLE_FORMATS.includes(file.format)) {
        return res.status(409).json({
          error: '该格式暂不支持预览，请直接下载',
          code: 'office_preview_unsupported',
        });
      }
      let result;
      if (file.format === 'xlsx') {
        // 轻量摘要：不返回任何行数据/公式明细/整本正文。
        const entry = await ensureWorkbookParsed(workbookService, file);
        result = workbookService.previewFromEntry(entry, entry.version);
      } else if (file.format === 'docx') {
        // DOCX 摘要要解压 + 解析，异步执行；失败只影响预览，不影响下载。
        result = await preview.docxSummaryOf(file.bytes);
      } else {
        result = preview.previewOf(file.bytes, file.format);
      }
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json({
        fileId: file.fileId,
        name: file.name,
        format: file.format,
        mime: file.mime,
        sizeBytes: file.sizeBytes,
        ...result,
      });
    } catch (error) {
      return sendError(res, error);
    }
  });

  // 下载：校验后按清单的 MIME/长度输出原件。
  router.get('/agent-tasks/:taskId/office-files/:fileId/download', requireAuth, async (req, res) => {
    try {
      const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
        workbookService: resolveWorkbookPreview(),
      });
      res.setHeader('Content-Type', file.mime);
      res.setHeader('Content-Length', String(file.sizeBytes));
      res.setHeader('Content-Disposition', contentDisposition(file.name));
      res.setHeader('Cache-Control', 'private, no-store');
      // 已校验过哈希的字节直接输出；≤5 MiB，无需再走一次磁盘流。
      return res.end(file.bytes);
    } catch (error) {
      return sendError(res, error);
    }
  });

  // 另存到工作区：用户显式操作。同名且内容相同 → 幂等返回同一副本；
  // 同名但内容不同 → 409，提示改名（绝不覆盖）。
  router.post(
    '/agent-tasks/:taskId/office-files/:fileId/save-to-workspace',
    requireAuth,
    async (req, res) => {
      try {
        const { file } = await requireReadyFile(req.params.taskId, req.params.fileId, {
          workbookService: resolveWorkbookPreview(),
        });
        const body = req.body || {};
        const directory =
          typeof body.directory === 'string' && body.directory.trim()
            ? body.directory.trim()
            : '.';
        const name =
          typeof body.name === 'string' && body.name.trim() ? body.name.trim() : file.name;
        const expected = sha256(file.bytes);

        try {
          // 另存允许选择工作区目录；目标目录不存在时按工作区沙箱规则创建。
          // 先走 resolveWithinRoot 做路径收敛（拦 .. / 绝对路径 / 软链接逃逸），
          // 再由 workspace.upload 走同一套写入校验，不放宽既有安全边界。
          let targetDirectory;
          try {
            targetDirectory = toolWorkspace.resolveWithinRoot(directory);
          } catch (pathError) {
            throw new DeliveryError(
              400,
              String((pathError && pathError.code) || 'workspace_path_invalid'),
              String((pathError && pathError.error) || '目录路径无效')
            );
          }
          fs.mkdirSync(targetDirectory.absolutePath, { recursive: true });
          // upload 是异步的（内部 withWriteLock），必须 await，否则拿到的是 Promise。
          const saved = await workspace.upload({
            directory,
            name,
            base64: file.bytes.toString('base64'),
          });
          return res.status(201).json({ ...saved, fileId: file.fileId, idempotent: false });
        } catch (error) {
          if (!(error instanceof WorkspaceFileError) || error.code !== 'workspace_file_exists') {
            throw error;
          }
          const existingPath = error.extra && error.extra.existingPath;
          const existing = existingPath ? await readWorkspaceFile(workspace, existingPath) : null;
          if (existing && sha256(existing) === expected) {
            // 同一次另存请求的重试：目标已存在且字节一致 → 返回同一副本。
            return res.json({
              ok: true,
              path: existingPath,
              name: path.posix.basename(String(existingPath || name)),
              size: existing.length,
              fileId: file.fileId,
              idempotent: true,
            });
          }
          return res.status(409).json({
            error: '工作区已有同名文件且内容不同，请改名后重试',
            code: 'office_save_conflict',
            existingPath: existingPath || null,
          });
        }
      } catch (error) {
        return sendError(res, error);
      }
    }
  );

  return router;
}

/** 读回工作区里已存在的同名文件（用于判断另存重试是否幂等）。 */
async function readWorkspaceFile(workspace, relativePath) {
  try {
    const opened = workspace.readBinary({ path: relativePath });
    const chunks = [];
    for await (const chunk of opened.stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  } catch (_) {
    return null;
  }
}

module.exports = {
  KIND,
  STATE_MESSAGES,
  deliveryStateOf,
  contentDisposition,
  createOfficeFilesRouter,
};
