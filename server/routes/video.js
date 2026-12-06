'use strict';

/* global Buffer */

const fs = require('fs');
const crypto = require('crypto');
const express = require('express');

const defaultJobs = require('../video/jobs');
const { CONFIG } = require('../video/config');
const { toPublicError } = require('../video/errors');
const { renderConsoleHtml } = require('../video/console');
const { resolveUserId: defaultResolveUserId } = require('../user-scope');

/**
 * 视频任务路由。
 *
 * 上传是裸流（application/octet-stream / video/*），必须挂载在全局
 * express.json 之前：body-parser 会先消费请求体，反序挂载会让 req 流提前结束，
 * 上传直接变成空文件（原 routes.js 的真实集成阻塞点）。
 *
 * 流式写入 + 边写边计数：不等整段进内存再判断大小，超限立刻停止落盘。
 * 落盘后仍以魔数复验容器，Content-Type 只做初筛。
 */

const ALLOWED_CONTENT_TYPES = Object.freeze([
  'application/octet-stream',
  'application/mp4',
  'application/x-matroska',
  'application/x-msvideo',
  'application/x-flv',
  'video/mp2t',
]);

function contentTypeAllowed(raw) {
  const value = String(raw || '').split(';')[0].trim().toLowerCase();
  if (!value) return true; // 部分客户端不带 Content-Type，靠魔数兜底
  if (value.startsWith('video/')) return true;
  return ALLOWED_CONTENT_TYPES.includes(value);
}

function createVideoRouter(deps = {}) {
  const {
    requireAuth,
    auditAction = () => {},
    resolveUserId = defaultResolveUserId,
    jobStore = defaultJobs,
    limits = CONFIG,
  } = deps;

  const router = express.Router();

  // 追问是 JSON 请求，但 /video 整体挂在全局 JSON parser 之前（为了裸流上传），
  // 所以这里必须给这一条路由单独装 parser；解析失败统一返回 JSON 错误体。
  const askJson = express.json({ limit: '32kb' });
  const parseAskBody = (req, res, next) => {
    askJson(req, res, error => {
      if (!error) return next();
      const status = error.status === 413 ? 413 : 400;
      return res.status(status).json({
        error: status === 413 ? '请求体过大' : '请求体不是合法 JSON',
        code: status === 413 ? 'video_body_too_large' : 'video_invalid_json',
      });
    });
  };

  // P3 运维控制台：静态页面，不含任何数据；数据请求由页面自己带 Bearer Token。
  // 全局鉴权对这条 GET 放行（见 server/index.js），否则浏览器无法直接打开页面。
  router.get('/console', (req, res) => {
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; connect-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(renderConsoleHtml());
  });

  router.get('/quota', requireAuth, (req, res) => {
    try {
      res.json({ quota: jobStore.getQuota(resolveUserId(req)) });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  router.get('/stats', requireAuth, (req, res) => {
    try {
      res.json({ stats: jobStore.statsForUser(resolveUserId(req)) });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  router.post('/jobs', requireAuth, (req, res) => {
    if (!contentTypeAllowed(req.headers['content-type'])) {
      res.status(415).json({
        error: '只接受视频文件（mp4/mov/mkv/webm/avi/flv/ts）',
        code: 'video_unsupported_content_type',
      });
      return;
    }

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limits.maxUploadBytes) {
      res.status(413).json({
        error: `视频超过大小上限（${Math.floor(limits.maxUploadBytes / 1024 / 1024)}MB）`,
        code: 'video_too_large',
      });
      return;
    }

    fs.mkdirSync(jobStore.UPLOAD_DIR, { recursive: true });
    const fileId = crypto.randomUUID();
    const tempPath = jobStore.uploadPathFor(fileId, 'part');
    let out;
    try {
      out = fs.createWriteStream(tempPath, { flags: 'wx' });
    } catch (error) {
      res.status(500).json({ error: '无法创建上传文件', code: 'video_upload_failed' });
      return;
    }

    let bytes = 0;
    let rejected = false;
    let completed = false;
    let responded = false;

    const cleanup = target => {
      try {
        fs.rmSync(target, { force: true });
      } catch (_) {
        /* 忽略清理失败 */
      }
    };

    // 上传中途失败的清理：Windows 上流未关闭时 unlink 会 EPERM，
    // 必须等 close 后再删；500ms 兜底，避免句柄异常导致文件永久残留。
    const cleanupUpload = () => {
      const unlink = () => {
        try {
          fs.rmSync(tempPath, { force: true });
        } catch (_) {
          /* 忽略清理失败 */
        }
      };
      try {
        out.destroy();
      } catch (_) {
        /* 已销毁 */
      }
      if (out.closed) {
        unlink();
        return;
      }
      out.once('close', unlink);
      const timer = setTimeout(unlink, 500);
      if (timer.unref) timer.unref();
    };

    const respond = (status, body) => {
      if (responded) return;
      responded = true;
      res.status(status).json(body);
    };

    out.on('error', error => {
      if (completed) return;
      completed = true;
      cleanupUpload();
      respond(500, {
        error: '上传写入失败',
        code: 'video_upload_failed',
        detail: process.env.NODE_ENV === 'development' ? String(error && error.code) : undefined,
      });
    });

    req.on('data', chunk => {
      if (rejected || completed) return;
      bytes += chunk.length;
      if (bytes > limits.maxUploadBytes) {
        rejected = true;
        completed = true;
        cleanupUpload();
        respond(413, {
          error: `视频超过大小上限（${Math.floor(limits.maxUploadBytes / 1024 / 1024)}MB）`,
          code: 'video_too_large',
        });
        // 继续读并丢弃，避免客户端在写满 socket 时卡死
        req.resume();
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });

    req.on('end', () => {
      if (rejected || completed) return;
      out.end();
    });

    // 客户端中途断开：不留半成品文件
    req.on('close', () => {
      if (completed || rejected || req.complete) return;
      completed = true;
      cleanupUpload();
    });

    out.on('finish', () => {
      if (rejected || completed) return;
      completed = true;
      let meta;
      try {
        meta = jobStore.validateVideoFile(tempPath, {
          maxUploadBytes: limits.maxUploadBytes,
        });
      } catch (error) {
        cleanup(tempPath);
        const mapped = toPublicError(error);
        respond(mapped.status, mapped.body);
        return;
      }

      const finalPath = jobStore.uploadPathFor(fileId, meta.ext);
      try {
        fs.renameSync(tempPath, finalPath);
      } catch (error) {
        cleanup(tempPath);
        respond(500, { error: '上传文件保存失败', code: 'video_upload_failed' });
        return;
      }

      try {
        const job = jobStore.createJob({
          userId: resolveUserId(req),
          uploadPath: finalPath,
          uploadBytes: meta.bytes,
          container: meta.container,
          mime: meta.mime,
          name: typeof req.query.name === 'string' ? req.query.name : null,
        });
        auditAction(req, 'video.create', { target: 'video' });
        respond(202, { ok: true, job });
      } catch (error) {
        cleanup(finalPath);
        const mapped = toPublicError(error);
        respond(mapped.status, mapped.body);
      }
    });
  });

  router.get('/jobs', requireAuth, (req, res) => {
    try {
      const limit = Number.parseInt(String(req.query.limit || '20'), 10);
      res.json({
        jobs: jobStore.listForUser(resolveUserId(req), {
          limit: Number.isFinite(limit) ? limit : 20,
        }),
      });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  router.get('/jobs/:id/timeline', requireAuth, (req, res) => {
    try {
      const timeline = jobStore.getTimeline(req.params.id, resolveUserId(req));
      res.json(timeline);
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  router.get('/jobs/:id/asks', requireAuth, (req, res) => {
    try {
      const asks = jobStore.listAsks(req.params.id, resolveUserId(req));
      res.json({ asks });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  // P1：基于画面时间线的追问（不含音频）。不重抽帧，只读已完成的时间线产物。
  router.post('/jobs/:id/ask', parseAskBody, requireAuth, async (req, res) => {
    try {
      const question = req.body && req.body.question;
      if (typeof question !== 'string') {
        res.status(400).json({
          error: '缺少 question 字段',
          code: 'video_question_invalid',
        });
        return;
      }
      const deep = req.body && req.body.deep === true;
      const record = await jobStore.ask(req.params.id, resolveUserId(req), question, { deep });
      auditAction(req, 'video.ask', { target: 'video' });
      res.json({ ok: true, ask: record });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  router.get('/jobs/:id', requireAuth, (req, res) => {
    try {
      const job = jobStore.getForUser(req.params.id, resolveUserId(req));
      if (!job) {
        res.status(404).json({ error: '视频任务不存在', code: 'video_job_not_found' });
        return;
      }
      res.json({ job: jobStore.publicView(job) });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  // 取消 / 删除共用 DELETE：进行中 → 取消（202），终态 → 物理删除（200）。
  router.delete('/jobs/:id', requireAuth, (req, res) => {
    try {
      const userId = resolveUserId(req);
      const job = jobStore.getForUser(req.params.id, userId);
      if (!job) {
        res.status(404).json({ error: '视频任务不存在', code: 'video_job_not_found' });
        return;
      }

      if (jobStore.TERMINAL_STATUSES.includes(job.status)) {
        jobStore.remove(job.id, userId);
        auditAction(req, 'video.delete', { target: 'video' });
        res.json({ ok: true, id: job.id, deleted: true });
        return;
      }

      const outcome = jobStore.cancel(job.id, userId);
      auditAction(req, 'video.cancel', { target: 'video' });
      res.status(202).json({
        ok: true,
        id: job.id,
        cancelling: outcome.cancelling === true,
        cancelledNow: outcome.cancelledNow === true,
        job: outcome.job,
      });
    } catch (error) {
      const mapped = toPublicError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  return router;
}

module.exports = { createVideoRouter, contentTypeAllowed, ALLOWED_CONTENT_TYPES };
