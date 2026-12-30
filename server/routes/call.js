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
    getAgentPolicy,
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
    callLedger = null,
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

      // 记录通话起点：/call/end 与 /call/pending 靠它判断「这轮通话以来完成的任务」。
      // 台账失败只影响事后提示，不影响本次回合。
      if (callLedger) {
        try {
          const record = callLedger.touch({
            sessionId,
            callId: faux.callMode.callId || undefined,
            at: userMessageReceivedAt,
          });
          // 客户端没带 callId 时用台账生成的那个，后续 announce/end 才接得上。
          if (record && !faux.callMode.callId) faux.callMode.callId = record.callId;
        } catch (error) {
          console.warn(`[call] ledger touch failed: ${error.message}`);
        }
      }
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
      idemTx = idempotency.begin(clientMessageId, idemFingerprint);

      // 通话策略保留专用白名单与预算，同时遵循全局自主执行开关。
      const globalPolicy = typeof getAgentPolicy === 'function' ? getAgentPolicy() : null;
      ctx.agentPolicy = {
        mode: 'bounded_autonomy',
        autonomy: {
          autoRunLowRisk: !globalPolicy || !globalPolicy.autonomy ||
            globalPolicy.autonomy.autoRunLowRisk !== false,
        },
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

      // 记下这轮通话里播过的任务：下次进入对话页不再重复提示。
      if (callLedger && typeof body.callId === 'string' && body.callId.trim()) {
        try {
          callLedger.markAnnounced({
            sessionId,
            callId: body.callId.trim(),
            taskIds: owned.map(task => task.taskId),
          });
        } catch (error) {
          console.warn(`[call] ledger announce failed: ${error.message}`);
        }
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

  /**
   * 结束通话（P3）：只记结束时间 + 回一份「还欠着的播报条数」。
   * 不取消任何任务（决策 4）：挂断只是本地停止，任务继续跑。
   */
  router.post('/end', requireAuth, async (req, res) => {
    try {
      const body = req.body || {};
      const sessionId =
        typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) {
        res.status(400).json({ error: '缺少 sessionId', code: 'call_session_required' });
        return;
      }
      const callId = typeof body.callId === 'string' ? body.callId.trim() : '';

      if (!callLedger) {
        // 没装台账时如实回 0，不编造条数。
        res.json({ ok: true, callId: callId || null, pendingResults: 0 });
        return;
      }

      const result = callLedger.end({
        sessionId,
        callId: callId || undefined,
        tasks: tasks.listTasksScoped({ parentSessionId: sessionId, limit: 100 }),
      });

      auditAction(req, 'call.end', { target: 'voice' });
      res.json({
        ok: true,
        callId: result.callId,
        startedAt: result.startedAt || null,
        endedAt: result.endedAt,
        durationMs: result.durationMs || 0,
        pendingResults: result.pendingResults || 0,
      });
    } catch (error) {
      const mapped = mapError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  /**
   * 通话结果待提示（P3）：进入对话页时问一次「通话以来完成、还没听到的有几件」。
   * `ack=1` 表示前端已把提示展示给用户，服务端钉住「已提示到哪」。
   */
  router.get('/pending', requireAuth, (req, res) => {
    try {
      const sessionId =
        typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
      if (!sessionId) {
        res.status(400).json({ error: '缺少 sessionId', code: 'call_session_required' });
        return;
      }

      if (!callLedger) {
        res.json({ ok: true, count: 0, items: [], callId: null });
        return;
      }

      const scoped = tasks.listTasksScoped({ parentSessionId: sessionId, limit: 100 });
      const result = callLedger.pending({ sessionId, tasks: scoped });

      const ack = req.query.ack === '1' || req.query.ack === 'true';
      if (ack && result.callId && result.count > 0) {
        callLedger.ack({
          sessionId,
          callId: result.callId,
          until: result.lastFinishedAtMs || 0,
        });
      }

      res.json({
        ok: true,
        callId: result.callId,
        count: result.count,
        items: result.items,
        startedAt: result.startedAt || null,
        endedAt: result.endedAt || null,
      });
    } catch (error) {
      const mapped = mapError(error);
      res.status(mapped.status).json(mapped.body);
    }
  });

  return router;
}

module.exports = { createCallRouter };
