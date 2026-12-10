'use strict';

/* global process */

const express = require('express');
const { readAudioMultipart } = require('../call-multipart');
const {
  CALL_TOOL_NAMES,
  summarizeTasks,
  isTerminalStatus,
  buildTaskBlock,
} = require('../call-prompt');
const {
  ANNOUNCE_MAX_CHARS,
  ANNOUNCE_MAX_TASKS,
  buildAnnouncement,
} = require('../call-announce');

/**
 * 通话端点（P1）。
 *
 * 依赖全部显式注入，便于单测替换模型回合、语音与任务列表；
 * 本文件不直接 require index.js，避免组合根反向依赖。
 */
function createCallRouter(deps) {
  const {
    requireAuth,
    auditAction = () => {},
    resolveCallModel,
    prepareChatRequest,
    prepareTurn,
    executeTurn,
    sanitizeReply,
    completeChatTurn,
    updateMessageVoice,
    idempotency,
    tasks,
    voiceConfig,
    voiceTts,
    voiceAsr,
    classifyError,
    callTools = null,
    // 测试缝隙：默认用模板生成播报稿；单测可注入固定文案。
    announceText = buildAnnouncement,
  } = deps;

  const router = express.Router();

  const mapError = error => {
    if (classifyError) {
      const info = classifyError(error);
      if (info && info.status) return { status: info.status, body: { error: info.error, code: info.code } };
    }
    return {
      status: Number.isInteger(error && error.status) ? error.status : 500,
      body: {
        error: (error && error.message) || '通话请求失败',
        code: (error && error.code) || 'call_failed',
      },
    };
  };

  router.post('/asr', requireAuth, async (req, res) => {
    try {
      const file = await readAudioMultipart(req, {
        limitBytes: (voiceAsr.MAX_BYTES || 10 * 1024 * 1024) + 1024 * 1024,
      });
      const config = voiceConfig.getConfig();
      const started = Date.now();
      const result = await voiceAsr.transcribe(file.buffer, {
        mime: file.mime,
        config,
      });
      auditAction(req, 'voice.asr', { target: 'voice' });
      res.json({
        ok: true,
        text: result.text,
        durationMs: null,
        elapsedMs: Date.now() - started,
      });
    } catch (error) {
      const mapped = mapError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  router.post('/turn', requireAuth, async (req, res) => {
    let clientGone = false;
    const disconnect = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        disconnect.abort();
      }
    });

    const userMessageReceivedAt = Date.now();
    let idemTx = null;

    try {
      const body = req.body || {};
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        res.status(400).json({ error: '缺少语音识别文本 text', code: 'call_text_required' });
        return;
      }
      if (!body.sessionId || typeof body.sessionId !== 'string') {
        res.status(400).json({ error: '缺少 sessionId', code: 'call_session_required' });
        return;
      }

      const callModel = resolveCallModel();
      if (!callModel) {
        res.status(409).json({
          error: '没有可用的工具模型，无法在通话中派任务',
          code: 'call_model_unavailable',
        });
        return;
      }

      const faux = {
        body: {
          message: text,
          sessionId: body.sessionId,
          clientMessageId: body.clientMessageId,
          providerId: callModel.providerId,
          modelId: callModel.modelId,
        },
        headers: req.headers,
        callMode: {
          callId: typeof body.callId === 'string' ? body.callId : null,
          // prepareChatRequest 在会话校验之后调用，避免给未知会话读任务。
          buildTasksBlock: sessionId =>
            buildTaskBlock(
              tasks.listTasksScoped({ parentSessionId: sessionId, limit: 50 })
            ),
        },
      };

      const prepared = await prepareChatRequest(faux);
      if (prepared.error) {
        const [status, payload] = prepared.error;
        res.status(status).json(payload);
        return;
      }

      const { ctx } = prepared;
      const { clientMessageId, idemFingerprint, sessionId } = ctx;
      const idem = idempotency.check(clientMessageId, idemFingerprint);
      if (idem.state === 'conflict') {
        res.status(409).json({
          error: '幂等键与请求内容不一致',
          code: 'idempotency_conflict',
        });
        return;
      }
      if (idem.state === 'hit') {
        res.json(idem.body);
        return;
      }
      if (idem.state === 'in_flight') {
        res.json(await idem.promise);
        return;
      }
      idemTx = idempotency.begin(clientMessageId);

      // 通话策略：固定白名单、收紧轮数与工具次数；不改全局 agent policy。
      ctx.agentPolicy = {
        mode: 'bounded_autonomy',
        tools: {
          allowedTools: [...CALL_TOOL_NAMES],
          maxToolCalls: 3,
          maxReadOnlyRetries: 0,
        },
        budgets: { maxRounds: 3, maxTotalMs: 20000 },
      };

      const turn = prepareTurn(ctx, { path: 'call' });
      if (!turn.agentToolsSupported || !turn.agentOn) {
        res.status(409).json({
          error: '当前模型不支持工具调用，无法在通话中派任务',
          code: 'call_tools_unavailable',
          reason: turn.agentGate.reason,
        });
        return;
      }

      const outcome = await executeTurn(turn, {
        isClientGone: () => clientGone,
        abortSignal: disconnect.signal,
        requireCompletion: true,
      });

      if (typeof outcome.rawReply !== 'string' || !outcome.rawReply.trim()) {
        res.status(502).json({ error: '模型没有返回有效内容', code: 'call_empty_response' });
        return;
      }

      const rawReply = sanitizeReply(ctx, outcome.rawReply, outcome.toolSteps);
      const result = completeChatTurn({
        ctx,
        rawReply,
        isClientGone: () => clientGone,
        userMessageReceivedAt,
        ...(outcome.toolSteps ? { toolSteps: outcome.toolSteps } : {}),
      });

      // 通话回复一律尽量合成语音；失败不阻断文字回复。
      let voice = null;
      try {
        if (!clientGone && result.reply && voiceConfig.shouldSpeak(result.reply)) {
          voice = await voiceTts.synthesize(result.reply, voiceConfig.getConfig());
        }
      } catch (error) {
        console.warn(`[call] tts skipped: ${error.code || error.message}`);
      }

      if (voice && Array.isArray(result.replies) && result.replies.length) {
        const lastReply = result.replies[result.replies.length - 1];
        try {
          updateMessageVoice(ctx.sessionId, lastReply.id, { url: voice.url, muted: false });
        } catch (error) {
          console.warn(`[call] voice persist failed: ${error.message}`);
        }
      }

      const recentTasks = tasks
        .listTasksScoped({ parentSessionId: ctx.sessionId, limit: 20 })
        .filter(
          task =>
            !isTerminalStatus(task.status) ||
            Date.parse(task.createdAt || 0) >= userMessageReceivedAt - 2000
        );

      const responseBody = {
        ok: true,
        callId: (faux.callMode.callId || `call_${Date.now()}`).slice(0, 120),
        reply: result.reply,
        replies: result.replies,
        voice,
        toolSteps: outcome.toolSteps || null,
        tasks: summarizeTasks(recentTasks),
        model: ctx.modelId,
        providerId: ctx.providerId,
        upstreamModel: outcome.upstreamModel,
        sessionId: ctx.sessionId,
        requestId: ctx.requestId,
      };

      const cacheable = !clientGone && result.persisted === true;
      idempotency.complete(clientMessageId, idemFingerprint, responseBody, {
        sessionId,
        skipCache: !cacheable,
      });
      idemTx.settle(responseBody);
      auditAction(req, 'call.turn', { target: 'voice' });
      res.json(responseBody);
    } catch (error) {
      if (idemTx) idemTx.reject(error);
      if (clientGone) return;
      const mapped = mapError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  /**
   * 把任务结果压成口语播报稿（+ 语音）。
   * 只读任务；不写会话、不改任务状态——结果本身已由 result-delivery 落过盘。
   * 失败 / 超时 / 取消同样给稿，不允许空串（否则通话里会静默丢结果）。
   */
  router.post('/announce', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const sessionId =
        typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) {
        res.status(400).json({ error: '缺少 sessionId', code: 'call_session_required' });
        return;
      }

      const rawIds = Array.isArray(body.taskIds) ? body.taskIds : [];
      const taskIds = [
        ...new Set(
          rawIds
            .filter(id => typeof id === 'string')
            .map(id => id.trim())
            .filter(Boolean)
        ),
      ].slice(0, ANNOUNCE_MAX_TASKS);
      if (!taskIds.length) {
        res.status(400).json({
          error: '缺少 taskIds（非空字符串数组）',
          code: 'call_task_ids_required',
        });
        return;
      }

      // 跨会话任务一律当作不存在：通话只能播报自己派出去的事。
      const owned = [];
      for (const taskId of taskIds) {
        const task = tasks.getTask(taskId);
        if (!task) continue;
        if (task.parentSessionId !== sessionId) continue;
        owned.push(task);
      }
      if (!owned.length) {
        res.status(404).json({
          error: '没有属于当前会话的任务',
          code: 'call_task_not_found',
        });
        return;
      }

      const text = announceText(owned, { maxChars: ANNOUNCE_MAX_CHARS });
      if (!text) {
        res.status(502).json({
          error: '任务结果为空，无法播报',
          code: 'call_announce_empty',
        });
        return;
      }

      // 语音合成失败不阻断播报：前端拿 text 走本地兜底（通用 TTS 端点）。
      let voice = null;
      let voiceError = null;
      try {
        const config = voiceConfig.getConfig();
        if (config && config.enabled !== false && config.mode !== 'off') {
          voice = await voiceTts.synthesize(text, config);
        }
      } catch (error) {
        voiceError = (error && error.code) || 'voice_failed';
        console.warn(`[call] announce tts skipped: ${voiceError}`);
      }

      auditAction(req, 'call.announce', { target: 'voice' });
      res.json({
        ok: true,
        text,
        voice,
        taskIds: owned.map(task => task.taskId),
        count: owned.length,
        ...(voiceError ? { voiceError } : {}),
      });
    } catch (error) {
      const mapped = mapError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  return router;
}

module.exports = { createCallRouter };
