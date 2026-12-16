/* global module */
/**
 * Memory Bot HTTP API。
 * 路径按现有项目风格使用 /agents 与 /agent-tasks（不是 /api 前缀）；
 * 所有接口复用 Bearer 鉴权与全局限流，响应不含 API Key 明文。
 */
const express = require('express');
const crypto = require('crypto');
const registry = require('./registry');
const config = require('./config');
const credentials = require('./credentials');
const sessions = require('./sessions');
const tasks = require('./tasks');
const workerScope = require('./worker-scope');
const runtime = require('./runtime');
const agentRouter = require('./router');
const resultDelivery = require('./result-delivery');
const mainSessions = require('../sessions');
const approvals = require('./approvals');
const permissions = require('./permissions');
const improvements = require('./improvement-loop');
const planCompiler = require('./plan-compiler');
const orchestrationEngine = require('./orchestration-engine');
const { resolveUserId } = require('../user-scope');
const { describeAgentError } = require('./errors');
const officePlan = require('../office/plan');
const officeSpec = require('../office/spec');
const { OfficeError } = require('../office/errors');

function sendError(res, error) {
  const { status, ...body } = describeAgentError(error);
  // 既有键 code/error 保持不变；② CAS 的 conflict 会额外带出七个契约字段。
  res.status(status).json(body);
}

function route(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      sendError(res, error);
    }
  };
}

// 阶段 5C P2-1：办公制作任务的「原消息」必须真实存在且可持久化。
// 制作入口在聊天里没有现成消息，因此由服务端按幂等键落盘一条用户消息：
//   - 消息 id = 客户端 clientMessageId（重试复用同一个键，不会追加第二条）；
//   - 任务 parentMessageId 指向这条消息，刷新/历史分页后仍能反查任务；
//   - 只有 office.file.generate 走这条路径，普通任务（/chat 委派）行为不变。
const OFFICE_TASK_TYPE = 'office.file.generate';
const PARENT_MESSAGE_ID_MAX = 200;

function findSessionMessage(sessionId, messageId) {
  try {
    const messages = mainSessions.getMessages(sessionId);
    if (!Array.isArray(messages)) return null;
    return messages.find(message => message && message.id === messageId) || null;
  } catch (_) {
    return null;
  }
}

/** 派发失败时回滚本次新追加的消息：不能留下只有「制作文件」却没有任务的气泡。 */
function removeSessionMessage(sessionId, messageId) {
  try {
    const messages = mainSessions.getMessages(sessionId);
    if (!Array.isArray(messages)) return;
    const next = messages.filter(message => !message || message.id !== messageId);
    if (next.length !== messages.length) mainSessions.replaceMessages(sessionId, next);
  } catch (_) {
    /* 回滚失败不覆盖原始错误；重试会复用同一条消息，不会重复追加。 */
  }
}

/**
 * 办公制作请求的业务指纹（阶段 5C P1 二次验收 / 6A 输出计划）。
 * 覆盖任务类型、会话归属、制作需求与文件规格：文件规格（名称/格式/数量）
 * 由客户端构造成 context 与 parentUserText，二者一起进指纹，无法用别的字段绕过。
 *
 * 6A 兼容：outputPlan 只在**提供时**进入指纹。旧请求（没有计划）算出的哈希
 * 与 5C 完全一致，历史任务的同键重试不会被误判成「不同请求」。
 */
function officeRequestFingerprint(body, parentSessionId, outputPlan = null) {
  const text = value => (typeof value === 'string' ? value.trim() : '');
  const payload = {
    taskType: OFFICE_TASK_TYPE,
    parentSessionId,
    goal: text(body.goal),
    context: text(body.context),
    parentUserText: text(body.parentUserText),
  };
  if (Array.isArray(outputPlan) && outputPlan.length) {
    payload.outputPlan = outputPlan;
    // 6D2A：含 PDF 的计划把渲染版本纳入指纹；旧计划没有 PDF 时哈希完全不变。
    if (outputPlan.some(item => item && item.format === 'pdf')) {
      payload.pdfRendererVersion = officeSpec.PDF_RENDERER_VERSION;
    }
  }
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * 同键请求是否等价：新任务比对持久化指纹；没有指纹的旧任务退化为
 * 任务类型 + 会话 + 制作需求逐项比较（旧记录没有文件规格可比）。
 */
function isSameOfficeRequest(task, body, parentSessionId, fingerprint) {
  if (task.requestFingerprint) return task.requestFingerprint === fingerprint;
  const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
  return (
    task.taskType === OFFICE_TASK_TYPE &&
    (task.parentSessionId || null) === parentSessionId &&
    String(task.goal || '').trim() === goal
  );
}

function officeIdempotencyConflict(task) {
  return {
    error: '相同幂等键对应的制作需求不同，请修改需求后重新发起',
    code: 'office_idempotency_conflict',
    taskId: task.taskId,
  };
}

function createAgentRouter({ requireAuth, auditAction = null } = {}) {
  const router = express.Router();
  // 路由挂在根路径以便同时提供 /agents 与 /agent-tasks；只对这两个前缀鉴权，
  // 不能把全站其他请求（如公开的 /）卷进 Agent 鉴权中间件。
  router.use((req, res, next) => {
    const pathName = req.path;
    const isAgentPath =
      pathName === '/agents' ||
      pathName.startsWith('/agents/') ||
      pathName === '/agent-tasks' ||
      pathName.startsWith('/agent-tasks/') ||
      pathName === '/agent-approvals' ||
      pathName.startsWith('/agent-approvals/') ||
      pathName === '/agent-improvements' ||
      pathName.startsWith('/agent-improvements/') ||
      pathName === '/agent-plans' ||
      pathName.startsWith('/agent-plans/') ||
      pathName === '/agent-orchestrations' ||
      pathName.startsWith('/agent-orchestrations/') ||
      pathName === '/agent-results' ||
      pathName.startsWith('/agent-results/');
    if (!isAgentPath) return next();
    return requireAuth(req, res, next);
  });

  function audit(req, action, options = {}) {
    if (typeof auditAction === 'function') {
      try {
        auditAction(req, action, options);
      } catch (_) {
        /* 审计失败不影响主业务 */
      }
    }
  }

  // 主控结果 SSE：任务完成/失败结果由 Result Delivery 推送到当前会话。
  // 建连时先发最近结果 snapshot，客户端按消息 id 去重，覆盖断线重连。
  router.get('/agent-results/stream', (req, res) => {
    const sessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    // P3-9：与 /sessions 路由同口径，拒绝跨用户订阅结果流（单用户产品下
    // 不可利用，属一致性修复）；不改变 404 响应形状。
    if (!sessionId || !mainSessions.getSessionForUser(sessionId, resolveUserId(req))) {
      res.status(404).json({ error: '会话不存在', code: 'session_missing' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    let closed = false;
    const send = payload => {
      if (closed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      send({
        type: 'snapshot',
        sessionId,
        results: resultDelivery.snapshotForSession(sessionId),
      });
    } catch (_) {
      send({ type: 'snapshot', sessionId, results: [] });
    }

    const unsubscribe = resultDelivery.subscribe(event => {
      if (event && event.sessionId === sessionId) send(event);
    });
    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      res.write(': ping\n\n');
    }, 15000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  });

  router.get(
    '/agents',
    route(async (req, res) => {
      res.json({ agents: registry.listAgents() });
    })
  );

  router.get(
    '/agents/:botId',
    route(async (req, res) => {
      res.json({ agent: registry.getAgent(req.params.botId) });
    })
  );

  router.get(
    '/agents/:botId/config',
    route(async (req, res) => {
      res.json({
        config: config.publicConfig(req.params.botId),
        agent: registry.getAgent(req.params.botId),
      });
    })
  );

  router.put(
    '/agents/:botId/config',
    route(async (req, res) => {
      const botId = req.params.botId;
      const updated = config.updateConfig(botId, req.body || {});
      audit(req, 'agent.config.update', {
        target: 'agent_config',
        reason: 'configuration_changed',
      });
      res.json({ config: updated, agent: registry.getAgent(botId) });
    })
  );

  router.post(
    '/agents/:botId/credentials',
    route(async (req, res) => {
      const botId = req.params.botId;
      const body = req.body || {};
      const credential = credentials.putCredential({
        botId,
        providerId: body.providerId,
        apiKey: body.apiKey,
      });
      config.setCredentialId(botId, credential.credentialId);
      audit(req, 'agent.credential.create', {
        target: 'agent_credential',
        reason: 'credential_replaced',
      });
      res.status(201).json({
        credential,
        agent: registry.getAgent(botId),
      });
    })
  );

  router.post(
    '/agents/:botId/credentials/verify',
    route(async (req, res) => {
      const botId = req.params.botId;
      const agent = registry.getAgent(botId);
      const credentialId =
        (req.body && req.body.credentialId) ||
        (agent.credential && agent.credential.credentialId);
      if (!credentialId) {
        return res.status(409).json({
          error: `${botId} 未配置 API Key`,
          code: 'credential_not_configured',
        });
      }
      const runtimeConfig = config.getRuntimeConfig(botId);
      const result = await credentials.verifyCredential(
        credentialId,
        botId,
        runtimeConfig.modelProfile.providerId
      );
      audit(req, 'agent.credential.verify', {
        target: 'agent_credential',
        result: result.ok ? 'success' : 'failed',
        reason: result.code || null,
      });
      res.json({ ...result, agent: registry.getAgent(botId) });
    })
  );

  router.delete(
    '/agents/:botId/credentials/:credentialId',
    route(async (req, res) => {
      const botId = req.params.botId;
      const runtimeConfig = config.getRuntimeConfig(botId);
      const currentCredentialId = runtimeConfig.modelProfile.credentialId;
      const result = credentials.deleteCredential(req.params.credentialId, botId);
      if (!result.deleted) {
        return res.status(404).json({ error: '凭证不存在', code: 'credential_not_found' });
      }
      if (currentCredentialId === result.credentialId) {
        config.setCredentialId(botId, null);
      }
      audit(req, 'agent.credential.delete', {
        target: 'agent_credential',
        reason: 'credential_deleted',
      });
      res.json({ ok: true, credentialId: result.credentialId, agent: registry.getAgent(botId) });
    })
  );

  router.post(
    '/agents/:botId/sessions',
    route(async (req, res) => {
      const session = sessions.createSession(req.params.botId, {
        title: req.body && req.body.title,
      });
      res.status(201).json({ session });
    })
  );

  router.get(
    '/agents/:botId/sessions',
    route(async (req, res) => {
      // 这是 direct 用户的对话列表。worker 会话是任务内部轨迹：详情端点对
      // 已归属会话只认服务端签发的作用域令牌（direct 调用方拿不到 → 401），
      // 若列出来，用户选中就只会得到「读取会话失败」。
      const list = sessions
        .listSessions(req.params.botId)
        .filter(item => item.scope !== 'worker' && !item.owner);
      res.json({ sessions: list });
    })
  );

  router.get(
    '/agents/:botId/sessions/:sessionId',
    route(async (req, res) => {
      const botId = req.params.botId;
      // Worker 会话读作用域：direct 会话保持既有行为；worker 会话只认服务端签发的
      // 作用域令牌（x-worker-scope-token），不接受调用方自报的 requesterTaskId /
      // grantedBy。非法令牌 401、越界 409，均写审计且不回显对方内容。
      const session = workerScope.authorizeSessionRead({
        botId,
        sessionId: req.params.sessionId,
        token: req.get('x-worker-scope-token') || null,
      });
      res.json({
        session,
        messages: sessions.getMessages(botId, req.params.sessionId),
      });
    })
  );

  router.delete(
    '/agents/:botId/sessions/:sessionId',
    route(async (req, res) => {
      const removed = sessions.deleteSession(req.params.botId, req.params.sessionId);
      if (!removed) {
        return res.status(404).json({ error: 'Bot 会话不存在', code: 'agent_session_not_found' });
      }
      res.json({ ok: true });
    })
  );

  router.post(
    '/agents/:botId/chat/stream',
    async (req, res) => {
      const botId = req.params.botId;
      const body = req.body || {};
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      const send = (type, payload) => {
        if (res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
      };
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      send('meta', { botId, sessionId: body.sessionId || null, stream: 'token' });

      let deltaCount = 0;
      try {
        const result = await runtime.chat(botId, {
          sessionId: body.sessionId,
          message: body.message,
          // 直接对话也是用户级记忆读：身份只来自服务端，不读 body.userId。
          userId: resolveUserId(req),
          signal: controller.signal,
          stream: true,
          onDelta: delta => {
            deltaCount += 1;
            send('delta', { delta });
          },
          onToolEvent: event => send(event.type, event),
        });
        if (!deltaCount && result.message.content) {
          send('delta', { delta: result.message.content });
        }
        send('done', result);
      } catch (error) {
        const { status, ...rest } = describeAgentError(error);
        send('error', { ...rest, status });
      } finally {
        if (!res.writableEnded) res.end();
      }
    }
  );

  router.post(
    '/agents/:botId/chat',
    route(async (req, res) => {
      const body = req.body || {};
      const result = await runtime.chat(req.params.botId, {
        sessionId: body.sessionId,
        message: body.message,
        // 与流式入口一致：Bot 直接对话按服务端可信用户身份读长期记忆。
        userId: resolveUserId(req),
      });
      res.json(result);
    })
  );

  router.get(
    '/agents/:botId/events',
    route(async (req, res) => {
      const events = tasks.listEvents(req.params.botId, {
        limit: req.query.limit,
      });
      res.json({ events });
    })
  );

  router.get(
    '/agents/:botId/permissions',
    route(async (req, res) => {
      res.json({ permission: permissions.getPermissionProfile(req.params.botId) });
    })
  );

  // ---- 轮 2（Orchestrator 立项书）：计划编译器的生产入口（HTTP）----
  // 链路：POST /agent-plans 编译（纯服务端校验与落盘，不执行任务）→
  // GET /agent-plans/:planId 读回 head 版本。执行者由路由解析（模型 agent 名
  // 丢弃并审计）；plan.rejected 事件在编译失败时落审计。Bearer 鉴权 + auditAction。
  router.post(
    '/agent-plans',
    route(async (req, res) => {
      const body = req.body || {};
      const nodes = Array.isArray(body.nodes) ? body.nodes : [];
      // 历史 memory.* 能力不允许进入新计划：长期记忆由主控直接处理。
      if (
        nodes.some(
          node =>
            node &&
            typeof node.taskType === 'string' &&
            node.taskType.trim().startsWith('memory.')
        )
      ) {
        return res.status(403).json({
          error: '长期记忆由主控 Agent 直接处理，不能创建 memory.* 子任务',
          code: 'memory_main_agent_only',
        });
      }
      const compiled = planCompiler.compilePlan({
        goal: typeof body.goal === 'string' ? body.goal : '',
        mode: body.mode,
        nodes,
        declaredAgents: Array.isArray(body.declaredAgents) ? body.declaredAgents : null,
      });
      audit(req, 'agent.plan.compile', { target: 'agent_plan' });
      res.status(201).json({ plan: compiled });
    })
  );

  router.get(
    '/agent-plans/:planId',
    route(async (req, res) => {
      const plan = planCompiler.getCompiledPlan(req.params.planId);
      if (!plan) {
        return res.status(404).json({ error: '计划不存在', code: 'plan_not_found' });
      }
      res.json({ plan });
    })
  );

  // ---- 轮 3（Orchestrator 立项书）：编排执行的生产入口（HTTP）----
  // POST /agent-orchestrations：按编译产物图建任务（拓扑序、跨 Agent 边 dag-v1、
  // 幂等重入）；GET /agent-orchestrations/:planId：编排记录读回。执行全走既有
  // Runtime（租约/fencing/预算/审批不变）；Bearer 鉴权 + auditAction。
  router.post(
    '/agent-orchestrations',
    route(async (req, res) => {
      const body = req.body || {};
      const result = orchestrationEngine.orchestrateDAG({
        planId: typeof body.planId === 'string' ? body.planId : '',
        definitions: Array.isArray(body.definitions) ? body.definitions : null,
        parentSessionId: typeof body.parentSessionId === 'string' ? body.parentSessionId : null,
        parentUserText: typeof body.parentUserText === 'string' ? body.parentUserText : '',
        parentUserId: typeof body.parentUserId === 'string' ? body.parentUserId : null,
      });
      audit(req, 'agent.orchestration.create', { target: 'agent_orchestration' });
      res.status(result.idempotent ? 200 : 201).json({ orchestration: result.orchestration, idempotent: result.idempotent });
    })
  );

  router.get(
    '/agent-orchestrations/:planId',
    route(async (req, res) => {
      const orchestration = orchestrationEngine.getOrchestration(req.params.planId);
      if (!orchestration) {
        return res.status(404).json({ error: '编排不存在', code: 'orchestration_not_found' });
      }
      res.json({ orchestration });
    })
  );

  // ---- P5-G / §2.6：受控自我改进闭环的生产入口（HTTP）----
  // 链路：POST 创建提案（起草）→ POST evaluate（离线评测）→ POST approve（仅
  // local-owner，鉴权层保证）→ POST release（灰度比例）→ POST rollback-check。
  // 全部经 Bearer 鉴权（上方中间件按前缀拦截）；审计走既有 auditAction。
  router.get(
    '/agent-improvements',
    route(async (req, res) => {
      res.json({
        improvements: improvements.listProposals({
          status: typeof req.query.status === 'string' ? req.query.status : null,
          limit: req.query.limit,
        }),
      });
    })
  );

  router.get(
    '/agent-improvements/:proposalId',
    route(async (req, res) => {
      const proposal = improvements.getProposal(req.params.proposalId);
      if (!proposal) {
        return res.status(404).json({ error: '提案不存在', code: 'improvement_not_found' });
      }
      res.json({ proposal });
    })
  );

  router.post(
    '/agent-improvements',
    route(async (req, res) => {
      const body = req.body || {};
      const proposal = improvements.createProposal({
        category: body.category,
        target: body.target,
        reason: body.reason,
        evidenceRefs: body.evidenceRefs,
        proposedChange: body.proposedChange,
        botId: body.botId,
      });
      audit(req, 'agent.improvement.propose', {
        target: 'agent_improvement',
        reason: proposal.category,
      });
      res.status(201).json({ proposal });
    })
  );

  router.post(
    '/agent-improvements/draft-from-failures',
    route(async (req, res) => {
      const summary = improvements.draftFromRecentFailures({
        eventsLimit: Number(req.body && req.body.eventsLimit) || undefined,
        botIds: req.body && Array.isArray(req.body.botIds) ? req.body.botIds : undefined,
      });
      audit(req, 'agent.improvement.draft', { target: 'agent_improvement' });
      res.json(summary);
    })
  );

  router.post(
    '/agent-improvements/:proposalId/evaluate',
    route(async (req, res) => {
      const body = req.body || {};
      const proposal = improvements.evaluateProposal({
        proposalId: req.params.proposalId,
        suitePaths: Array.isArray(body.suitePaths) ? body.suitePaths : null,
        baseTime: body.baseTime,
      });
      audit(req, 'agent.improvement.evaluate', { target: 'agent_improvement', reason: proposal.category });
      res.json({ proposal });
    })
  );

  router.post(
    '/agent-improvements/:proposalId/approve',
    route(async (req, res) => {
      // 单用户实例：鉴权通过的调用方即 local-owner（与审批路由同一模型）。
      const proposal = improvements.approveProposal({
        proposalId: req.params.proposalId,
        actor: permissions.SINGLE_USER_ACTOR,
      });
      audit(req, 'agent.improvement.approve', { target: 'agent_improvement', reason: proposal.category });
      res.json({ proposal });
    })
  );

  router.post(
    '/agent-improvements/:proposalId/reject',
    route(async (req, res) => {
      const proposal = improvements.rejectProposal({
        proposalId: req.params.proposalId,
        actor: permissions.SINGLE_USER_ACTOR,
        reason: req.body && req.body.reason,
      });
      audit(req, 'agent.improvement.reject', {
        target: 'agent_improvement',
        result: 'denied',
        reason: proposal.category,
      });
      res.json({ proposal });
    })
  );

  router.post(
    '/agent-improvements/:proposalId/release',
    route(async (req, res) => {
      const proposal = improvements.releaseProposal({
        proposalId: req.params.proposalId,
        grayRatio: req.body && req.body.grayRatio,
      });
      audit(req, 'agent.improvement.release', { target: 'agent_improvement', reason: proposal.category });
      res.json({ proposal });
    })
  );

  router.post(
    '/agent-improvements/:proposalId/rollback-check',
    route(async (req, res) => {
      const result = improvements.checkAutoRollback({ proposalId: req.params.proposalId });
      audit(req, 'agent.improvement.rollback_check', {
        target: 'agent_improvement',
        result: result.rolledBack ? 'rolled_back' : 'checked',
      });
      res.json(result);
    })
  );

  router.post(
    '/agents/:botId/approvals',
    route(async (req, res) => {
      const body = req.body || {};
      const approval = approvals.createApproval({
        botId: req.params.botId,
        operation: body.operation,
        payload: body.payload,
        taskId: body.taskId,
        sessionId: body.sessionId,
        requestedBy: body.requestedBy,
      });
      audit(req, 'agent.approval.request', {
        target: 'agent_approval',
        sessionId: approval.sessionId,
        reason: approval.operation,
      });
      res.status(201).json({ approval });
    })
  );

  router.get(
    '/agents/:botId/approvals',
    route(async (req, res) => {
      res.json({
        approvals: approvals.listApprovals(req.params.botId, {
          limit: req.query.limit,
          status: typeof req.query.status === 'string' ? req.query.status : null,
        }),
      });
    })
  );

  router.get(
    '/agent-approvals/:approvalId',
    route(async (req, res) => {
      const approval = approvals.getApproval(req.params.approvalId);
      if (!approval) {
        return res.status(404).json({ error: '审批不存在', code: 'approval_not_found' });
      }
      res.json({ approval });
    })
  );

  router.post(
    '/agent-approvals/:approvalId/approve',
    route(async (req, res) => {
      const approval = approvals.approve(req.params.approvalId, {
        reason: req.body && req.body.reason,
      });
      audit(req, 'agent.approval.approve', {
        target: 'agent_approval',
        sessionId: approval.sessionId,
        reason: approval.operation,
      });
      res.json({ approval });
    })
  );

  router.post(
    '/agent-approvals/:approvalId/reject',
    route(async (req, res) => {
      const approval = approvals.reject(req.params.approvalId, {
        reason: req.body && req.body.reason,
      });
      audit(req, 'agent.approval.reject', {
        target: 'agent_approval',
        result: 'denied',
        sessionId: approval.sessionId,
        reason: req.body && req.body.reason ? String(req.body.reason).slice(0, 120) : 'rejected',
      });
      res.json({ approval });
    })
  );

  router.post(
    '/agent-approvals/:approvalId/execute',
    route(async (req, res) => {
      const approval = await approvals.execute(req.params.approvalId);
      audit(req, 'agent.approval.execute', {
        target: 'agent_approval',
        result: approval.status === 'completed' ? 'success' : 'failed',
        sessionId: approval.sessionId,
        reason: approval.errorCode || approval.operation,
      });
      res.json({ approval });
    })
  );

  router.post(
    '/agent-tasks',
    route(async (req, res) => {
      const body = req.body || {};
      const agentId = body.agentId || body.botId || 'memory';
      // 历史 memory.* 任务类型只保留存量兼容，不再允许通过 HTTP 新建：
      // 长期记忆由主控 Agent 自己用 memory_search/memory_remember 完成。
      if (
        typeof body.taskType === 'string' &&
        body.taskType.trim().startsWith('memory.')
      ) {
        return res.status(403).json({
          error: '长期记忆由主控 Agent 直接处理，不能创建子 Agent 任务',
          code: 'memory_main_agent_only',
        });
      }
      if (body.sessionId && !sessions.getSession(agentId, body.sessionId)) {
        return res.status(404).json({
          error: 'Bot 会话不存在',
          code: 'agent_session_not_found',
        });
      }

      // 阶段 5C P2-1：办公制作任务必须绑定真实原消息。
      // 消息先落盘再派发，任务创建时就能写入 parentMessageId；任一步失败都不留半成品。
      const isOfficeTask =
        typeof body.taskType === 'string' && body.taskType.trim() === OFFICE_TASK_TYPE;
      let parentMessageId =
        typeof body.parentMessageId === 'string' && body.parentMessageId.trim()
          ? body.parentMessageId.trim()
          : null;
      let parentMessage = null;
      let createdParentMessageId = null;
      let parentSessionId = null;
      let officeFingerprint = null;
      let officeOutputPlan = null;
      if (isOfficeTask) {
        parentSessionId =
          typeof body.parentSessionId === 'string' ? body.parentSessionId.trim() : '';
        if (!parentSessionId) {
          return res.status(400).json({
            error: '办公制作任务必须指定原会话（parentSessionId）',
            code: 'parent_session_missing',
          });
        }
        if (!mainSessions.getSessionForUser(parentSessionId, resolveUserId(req))) {
          return res.status(404).json({
            error: '原会话不存在',
            code: 'parent_session_missing',
          });
        }

        // 阶段 6A：用户制作计划。先规范化再进指纹——同一份计划无论键序如何
        // 都得到同一份持久化形状；计划非法时不落消息、不建任务。
        if (body.outputPlan !== undefined && body.outputPlan !== null) {
          try {
            officeOutputPlan = officePlan.normalizeOutputPlan(body.outputPlan);
          } catch (error) {
            if (error instanceof OfficeError) {
              return res.status(error.status || 400).json({
                error: error.message,
                code: error.code,
                ...(error.details || {}),
              });
            }
            throw error;
          }
        }

        // 阶段 5C P1 二次验收：同键必须同请求。
        // 一致性检查放在任何消息落盘之前：冲突直接 409，不产生孤立消息。
        const idempotencyKey =
          typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
        const fingerprint = officeRequestFingerprint(body, parentSessionId, officeOutputPlan);
        officeFingerprint = fingerprint;
        if (idempotencyKey) {
          const existingTask = tasks.findAnyByIdempotencyKey(idempotencyKey);
          if (existingTask) {
            if (!isSameOfficeRequest(existingTask, body, parentSessionId, fingerprint)) {
              return res.status(409).json(officeIdempotencyConflict(existingTask));
            }
            // 同键同请求：复用原任务与原消息，不追加任何东西。
            const existingMessage = existingTask.parentMessageId
              ? findSessionMessage(parentSessionId, existingTask.parentMessageId)
              : null;
            audit(req, 'agent.task.create', {
              target: 'agent_task',
              sessionId: existingTask.sessionId,
              reason: existingTask.taskType,
            });
            return res.status(202).json({
              task: existingTask,
              parentMessage: existingMessage,
              idempotent: true,
            });
          }
        }

        // 消息 id 优先用调用方给的 parentMessageId，其次用幂等键：两者都能让重试命中同一条消息。
        const messageId =
          parentMessageId ||
          (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
            ? body.idempotencyKey.trim()
            : crypto.randomUUID());
        if (messageId.length > PARENT_MESSAGE_ID_MAX) {
          return res.status(400).json({
            error: '原消息 id 过长',
            code: 'invalid_parent_message',
          });
        }
        const existing = findSessionMessage(parentSessionId, messageId);
        if (existing) {
          if (existing.role !== 'user') {
            return res.status(400).json({
              error: '原消息不是用户消息',
              code: 'invalid_parent_message',
            });
          }
          parentMessage = existing;
        } else {
          const content =
            (typeof body.parentUserText === 'string' ? body.parentUserText.trim() : '') ||
            (typeof body.goal === 'string' ? body.goal.trim() : '') ||
            '制作文件';
          const appended = mainSessions.appendMessages(parentSessionId, [
            {
              id: messageId,
              role: 'user',
              content: content.slice(0, 4000),
              createdAt: new Date().toISOString(),
            },
          ]);
          if (!appended || !appended[0]) {
            return res.status(500).json({
              error: '原消息落盘失败',
              code: 'parent_message_write_failed',
            });
          }
          parentMessage = appended[0];
          createdParentMessageId = messageId;
        }
        parentMessageId = messageId;
      }

      // 直接建任务的 API 与 delegate_to_bot 走同一条 Router 决策链，
      // 不再各自校验能力/工具/预算。
      let dispatched;
      try {
        dispatched = agentRouter.dispatch(
          {
            agentId,
            taskType: body.taskType,
            goal: body.goal,
            context: body.context,
            contextRef: body.contextRef,
            expectedDeliverables: body.expectedDeliverables,
            allowedTools: body.allowedTools,
            deadlineMs: body.deadlineMs,
            priority: body.priority,
            idempotencyKey: body.idempotencyKey,
            // 办公制作任务把业务指纹一起落库，后续同键请求据此判定等价/冲突。
            requestFingerprint: isOfficeTask ? officeFingerprint : null,
            outputPlan: isOfficeTask ? officeOutputPlan : null,
            workerSessionId: body.sessionId,
            parentSessionId: isOfficeTask ? parentSessionId : body.parentSessionId,
            parentMessageId,
            parentUserText: body.parentUserText,
            dependsOn: body.dependsOn,
          },
          { source: 'api' }
        );
      } catch (error) {
        // 派发失败且没有留下任务时，撤回本次新追加的消息：不留下没有任务的假「制作文件」。
        // 用全量任务按幂等键核对（不依赖调用方是否传 agentId）：任务真的落库了就保留消息。
        if (createdParentMessageId && parentSessionId) {
          const key =
            typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
          const existingTask = key
            ? tasks.allTasks().some(item => (item.idempotencyKey || null) === key)
            : false;
          if (!existingTask) removeSessionMessage(parentSessionId, createdParentMessageId);
        }
        throw error;
      }
      const { task } = dispatched;
      // 预检之后仍命中已有任务（异常/并发路径）：再核对一次，不同请求不得当成重试。
      if (isOfficeTask && dispatched.idempotent) {
        if (!isSameOfficeRequest(task, body, parentSessionId, officeFingerprint)) {
          if (createdParentMessageId && parentSessionId) {
            removeSessionMessage(parentSessionId, createdParentMessageId);
          }
          return res.status(409).json(officeIdempotencyConflict(task));
        }
      }
      audit(req, 'agent.task.create', {
        target: 'agent_task',
        sessionId: task.sessionId,
        reason: task.taskType,
      });
      res.status(202).json({
        task: tasks.getTask(task.taskId),
        // 客户端据此把原消息即时放进聊天流；刷新后从历史读到同一条（id 相同）。
        parentMessage: parentMessage || null,
      });
    })
  );

  router.get(
    '/agent-tasks',
    route(async (req, res) => {
      const botId =
        typeof req.query.botId === 'string' && req.query.botId.trim()
          ? req.query.botId.trim()
          : null;
      const parentSessionId =
        typeof req.query.parentSessionId === 'string'
          ? req.query.parentSessionId
          : null;
      const taskType =
        typeof req.query.taskType === 'string' && req.query.taskType.trim()
          ? req.query.taskType.trim()
          : null;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;
      // 不带 botId 即查全部 Agent：任务页要能看见 researcher/executor/reviewer
      // 的任务，默认只看历史 memory id 会把真实任务藏掉。
      // 阶段 5C P2-2：taskType 在服务端过滤，cursor 做游标分页；
      // 返回 nextCursor=null 表示已到末尾，普通调用方忽略该字段即可。
      res.json(
        tasks.listTasksPage({
          botId,
          parentSessionId,
          taskType,
          cursor,
          limit: req.query.limit ?? 100,
        })
      );
    })
  );

  router.get(
    '/agent-tasks/:taskId',
    route(async (req, res) => {
      const task = tasks.getTask(req.params.taskId);
      if (!task) {
        return res.status(404).json({ error: '任务不存在', code: 'task_not_found' });
      }
      res.json({ task });
    })
  );

  router.post(
    '/agent-tasks/:taskId/cancel',
    route(async (req, res) => {
      const task = runtime.cancelTask(req.params.taskId);
      audit(req, 'agent.task.cancel', {
        target: 'agent_task',
        result: 'success',
        sessionId: task.sessionId,
      });
      res.json({ task });
    })
  );

  return router;
}

module.exports = { createAgentRouter };
