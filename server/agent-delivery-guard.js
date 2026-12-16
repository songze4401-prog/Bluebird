'use strict';

/**
 * Agent 文件交付守卫（agent-delivery-guard.js）。
 *
 * 纯函数模块：不读盘、不发起模型请求、不落盘、不做网络调用。只负责：
 * - 从用户原文 / 显式任务类型识别交付意图（工作区直写、办公附件、仅草稿、无要求）；
 * - 从本轮真实工具回执 + 可选磁盘检查器核验交付是否真的发生、目标路径 / 实际字节数 /
 *   内容哈希是否一致、多文件是否逐项完成、待确认与已有同名是否被误当成成果；
 * - 生成纠偏指令 / 如实兜底回复 / 在最终回复中保留或纠正交付事实。
 *
 * 限制：
 * - 只识别 Markdown / TXT 等文本工作区直写与办公附件线索；不解析用户自由文本之外的
 *   任何持久化状态；
 * - 返回结构与日志只包含路径、字节数、哈希、短码等元数据，绝不包含文件正文；
 * - 所有核验以「本轮写入回执」为准：以前就存在的同名文件不算本轮成果；
 * - 审批待确认（pending）不是落盘成功，不触发绕过确认的纠偏。
 */

const MAX_PATH_HINTS = 5;
const OFFICE_KIND = 'office.bundle.v1';
const SAFE_PATH_HINT_RE = /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 ._\-/]*\.(?:md|markdown|txt|csv|json)$/i;
// 带引号的路径要允许文件名内部空格（例如《Bluebird 产品战略与发展规划.md》）；
// 未加引号的路径仍禁止空白以外的分隔符，避免把整句正文当路径。
const FILE_TOKEN_RE =
  /(?:[`"'《「『]([^`"'》」』\n]{1,120}?\.(?:md|markdown|txt|csv|json))[`"'》」』])|((?:[\w\u4e00-\u9fa5.-]+\/)*[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5.-]*\.(?:md|markdown|txt|csv|json))/gi;
const OUTPUT_MARKER_RE =
  /(?:保存|写入|写到|存到|存为|另存为|落盘|存入|写进|输出到|导出到|导出为|覆盖|改写|更新|生成|创建|交付|overwrite|save|write|export|create)/gi;
const SOURCE_MARKER_RE =
  /(?:读取|阅读|读入|打开|参考|参照|基于|根据|依据|从|查看|检索|搜索|查询|引用|示例|样例|模板|例如|比如|来源|原始|输入|已有|现有|source|input|reference|example|sample)/gi;
const ROOT_ONLY_RE = /(?:根目录|root)/i;

const DRAFT_ONLY_RE =
  /(?:只要|只需要|仅要|仅需|只给|仅给|只需|不要给我文件)[^。！？\n]{0,8}(?:草稿|文本|回复|内容|答案)|(?:^|[，,。；;\s])(?:不要|不用|无需|不需要|不必|别|切勿)(?:帮我)?[^。！？\n]{0,6}(?:保存|写入|写文件|生成文件|落盘|存文件|存到|写到|创建文件|导出文件)|(?:只|仅)(?:在)?(?:聊天|对话|这里)(?:里|中)?(?:给|输出|贴|回复|回答)?[^。！？\n]{0,10}(?:即可|就行|就好|就可以)|(?:在)?(?:聊天|对话)(?:里|中)?(?:直接)?(?:给|回复|贴)[^。！？\n]{0,12}(?:即可|就行|就好)|draft\s+only|only\s+(?:reply|respond|answer)|do\s+not\s+(?:save|write|create)[^.\n]{0,16}file/i;

// 明显是在问「怎么做」而非要求执行：意图不明确不自动进入写入流程。
const HOW_TO_QUESTION_RE =
  /(?:怎么|如何|怎样|为什么)(?:才能|去|来|样)?[^。！？\n]{0,12}(?:保存|写入|导出|生成)|(?:保存|写入)[^。！？\n]{0,8}(?:的方法|教程|步骤)/;

const SAVE_VERB_RE =
  /(?:保存|写入|写到|存到|存为|另存为|落盘|存入|写进|输出到|导出到|导出为|覆盖|改写|更新|生成并保存|创建)(?:到|至|为|成|在)?|(?:save|write|export|store)\b[^.\n]{0,40}\b(?:to|as|into)\b/i;

const FILE_TARGET_RE =
  /(?:工作区|workspace|磁盘|本地文件|(?:md|markdown|txt|文本|json|csv)\s*文件|\.(?:md|markdown|txt|csv|json)\b|文件路径|(?:保存|存|写|生成)(?:为|成)?(?:一份)?文件)/i;

const SIZE_RE = /(?:大小|字节数|多少字节|文件大小|size|bytes)\b/i;

const OFFICE_ATTACHMENT_RE =
  /(?:生成|制作|导出|创建|准备|做成|输出)[^。！？\n]{0,16}(?:word|docx|excel|xlsx|pptx|ppt|pdf|文档|表格|附件|演示文稿|幻灯片)|(?:word|docx|excel|xlsx|pptx|ppt|pdf)[^。！？\n]{0,8}(?:文件|文档|表格|附件|演示文稿)|office\.file\.generate/i;

const CLAIM_SAVED_RE =
  /(?:已(?:经)?(?:保存|写入|写好|写到|落盘|创建文件|生成文件|生成并保存|完成文件|完成交付)|保存成功|写入成功|文件已(?:保存|写入|生成|创建|准备)|已为你(?:保存|写入|生成|创建)|成功(?:保存|写入|创建)|(?:保存|写入|写)好了|交付完成|file\s+(?:saved|written|created)\b|saved\s+(?:to|as)\b|written\s+to\b)/i;

const CLAIM_OFFICE_DONE_RE =
  /(?:已(?:经)?(?:生成|制作|创建|准备|导出|完成)|生成好了|制作好了|文件已准备好|附件已(?:生成|准备好)|完成交付|download\s+(?:the\s+)?file)/i;

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function normalizePath(value) {
  return String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/');
}

function emptyIntent() {
  return {
    kind: 'none',
    required: false,
    explicit: false,
    draftOnly: false,
    pathHints: [],
    outputTargets: [],
    readOnlyHints: [],
    ambiguousTargets: [],
    needsConfirmation: false,
    multiFile: false,
    wantsSize: false,
    officeRequested: false,
    reason: 'no_file_request',
  };
}

function lastMarkerIndex(text, re) {
  re.lastIndex = 0;
  let match = null;
  let last = -1;
  while ((match = re.exec(text)) !== null) last = match.index;
  return last;
}

/**
 * 把路径提及按上下文分成「待写输出」「只读来源」「冲突待确认」三类。
 * 只按路径前的最后一个动作词判定，避免把“读取 source.md 后保存到 result.md”
 * 中的来源文件误记为待写目标。
 */
function extractPathTargets(text) {
  const outputs = new Map();
  const inputs = new Map();
  const conflicts = new Map();
  FILE_TOKEN_RE.lastIndex = 0;
  let match = FILE_TOKEN_RE.exec(text);
  while (match !== null) {
    const raw = normalizePath((match[1] || match[2] || '').trim());
    if (raw && !raw.split('/').includes('..') && SAFE_PATH_HINT_RE.test(raw)) {
      const before = text.slice(Math.max(0, match.index - 100), match.index);
      const outputAt = lastMarkerIndex(before, OUTPUT_MARKER_RE);
      const sourceAt = lastMarkerIndex(before, SOURCE_MARKER_RE);
      const role =
        outputAt < 0 && sourceAt < 0
          ? 'output'
          : sourceAt < 0 || (outputAt >= 0 && outputAt > sourceAt)
            ? 'output'
            : 'source';
      const key = raw.toLowerCase();
      if (role === 'output') {
        const existing = inputs.get(key);
        if (existing) {
          conflicts.set(key, { path: raw, rootOnly: existing.rootOnly || raw.includes('/') });
          inputs.delete(key);
          outputs.delete(key);
        } else if (!conflicts.has(key)) {
          outputs.set(key, {
            path: raw,
            rootOnly: raw.includes('/') || ROOT_ONLY_RE.test(before) || /工作区|workspace/i.test(before),
          });
        }
      } else if (!outputs.has(key)) {
        inputs.set(key, { path: raw, rootOnly: raw.includes('/') });
      }
    }
    match = FILE_TOKEN_RE.exec(text);
  }
  const slice = map => Array.from(map.values()).slice(0, MAX_PATH_HINTS);
  const outputList = slice(outputs);
  const inputList = slice(inputs);
  const conflictList = slice(conflicts);
  return {
    pathHints: outputList.map(item => item.path),
    outputTargets: outputList,
    readOnlyHints: inputList.map(item => item.path),
    ambiguousTargets: conflictList.map(item => item.path),
    needsConfirmation: conflictList.length > 0,
  };
}

function withTargets(intent, targets) {
  return { ...intent, ...targets, multiFile: targets.pathHints.length > 1 || intent.multiFile === true };
}

/**
 * 识别交付意图。优先级：
 * 1. 仅草稿/明确拒绝保存 → draftOnly（不要求写入，不纠偏）；
 * 2. 显式办公附件（docx/xlsx/pptx/pdf 等）→ officeAttachment；
 * 3. 显式工作区文件保存 → workspaceFile；
 * 4. 其它 → none（不自动写入）。
 */
function detectDeliveryIntent(userText, { taskType = null } = {}) {
  const text = normalizeText(userText);
  const normalizedTaskType = typeof taskType === 'string' ? taskType.trim() : '';

  const targets = text ? extractPathTargets(text) : {
    pathHints: [],
    outputTargets: [],
    readOnlyHints: [],
    ambiguousTargets: [],
    needsConfirmation: false,
  };

  if (normalizedTaskType === 'office.file.generate') {
    return withTargets({
      kind: 'officeAttachment',
      required: true,
      explicit: true,
      draftOnly: false,
      multiFile: false,
      wantsSize: false,
      officeRequested: true,
      reason: 'task_type_office_file_generate',
    }, { ...targets, pathHints: [], outputTargets: [] });
  }

  if (!text) return emptyIntent();

  if (HOW_TO_QUESTION_RE.test(text)) {
    return { ...emptyIntent(), reason: 'ambiguous_how_to_question' };
  }

  if (DRAFT_ONLY_RE.test(text)) {
    return withTargets({
      kind: 'draftOnly',
      required: false,
      explicit: true,
      draftOnly: true,
      multiFile: false,
      wantsSize: false,
      officeRequested: false,
      reason: 'draft_only_or_refused_save',
    }, { ...targets, pathHints: [], outputTargets: [] });
  }

  const pathHints = targets.pathHints;
  const wantsSize = SIZE_RE.test(text);

  if (OFFICE_ATTACHMENT_RE.test(text) && normalizedTaskType !== 'workspace.file') {
    return withTargets({
      kind: 'officeAttachment',
      required: true,
      explicit: true,
      draftOnly: false,
      multiFile: false,
      wantsSize,
      officeRequested: true,
      reason: 'office_attachment_request',
    }, { ...targets, pathHints: [], outputTargets: [] });
  }

  const saveVerb = SAVE_VERB_RE.test(text);
  const fileTarget = FILE_TARGET_RE.test(text) || pathHints.length > 0;
  // 只有「保存动作 + 文件/工作区/具体文件名」同时出现才算明确要求写入；
  // 单纯说「写一份报告」「生成一段总结」不自动进入写文件流程。
  if (saveVerb && fileTarget) {
    return withTargets({
      kind: 'workspaceFile',
      required: true,
      explicit: true,
      draftOnly: false,
      multiFile: /(?:多个文件|两份|三份|分别保存|逐项|每个文件|每个.*一份)/i.test(text),
      wantsSize: wantsSize || true,
      officeRequested: false,
      reason: pathHints.length ? 'explicit_save_with_path' : 'explicit_save_request',
    }, targets);
  }

  // 目录写入：明确「保存到工作区」等。
  if (saveVerb && /(?:工作区|workspace)/i.test(text)) {
    return withTargets({
      kind: 'workspaceFile',
      required: true,
      explicit: true,
      draftOnly: false,
      multiFile: false,
      wantsSize,
      officeRequested: false,
      reason: 'explicit_save_to_workspace',
    }, targets);
  }

  return emptyIntent();
}

function hintMatchesReceipt(hint, receiptPath, { rootOnly = false } = {}) {
  const normalizedHint = normalizePath(hint).toLowerCase();
  const normalizedReceipt = normalizePath(receiptPath).toLowerCase();
  if (!normalizedHint || !normalizedReceipt) return false;
  if (normalizedHint === normalizedReceipt) return true;
  // 明确相对路径或根目录限定：必须完整归一后相等，禁止任意后缀匹配。
  if (rootOnly === true || normalizedHint.includes('/')) return false;
  return normalizedReceipt.split('/').pop() === normalizedHint;
}

function normalizeReceipt(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (!name) return null;
  return {
    name,
    ok: raw.ok === true,
    code: typeof raw.code === 'string' ? raw.code : null,
    pending: raw.pending === true,
    path: typeof raw.path === 'string' && !/[\u0000-\u001f]/.test(raw.path) ? raw.path : null,
    bytes: Number.isFinite(raw.bytes) && raw.bytes >= 0 ? Math.floor(raw.bytes) : null,
    sha256: typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.sha256) ? raw.sha256 : null,
    mode: typeof raw.mode === 'string' && /^[a-z]{1,16}$/.test(raw.mode) ? raw.mode : null,
    prepared: raw.prepared === true,
    submitted: raw.submitted === true,
    readOnly: raw.readOnly === true,
    taskId: typeof raw.taskId === 'string' && raw.taskId ? raw.taskId : null,
    runId: typeof raw.runId === 'string' && raw.runId ? raw.runId : null,
    botId: typeof raw.botId === 'string' ? raw.botId : null,
    status: typeof raw.status === 'string' ? raw.status : null,
    resultPending: raw.resultPending === true,
    approvalRequired: raw.approvalRequired === true,
    taskType: typeof raw.taskType === 'string' ? raw.taskType : null,
    expectedDeliverables: Array.isArray(raw.expectedDeliverables)
      ? raw.expectedDeliverables.filter(item => typeof item === 'string')
      : [],
    groupKey: typeof raw.groupKey === 'string' ? raw.groupKey : null,
    fileCount: Number.isInteger(raw.fileCount) ? raw.fileCount : null,
    artifactRef: raw.artifactRef && typeof raw.artifactRef === 'object' ? raw.artifactRef : null,
    kind: typeof raw.kind === 'string' ? raw.kind : null,
    version: Number.isInteger(raw.version) && raw.version > 0 ? raw.version : null,
    verified: raw.verified === true,
    round: Number.isInteger(raw.round) ? raw.round : null,
  };
}

function emptyDelivery(intent) {
  return {
    required: Boolean(intent && intent.required),
    kind: intent ? intent.kind : 'none',
    state: 'not_required',
    delivered: false,
    partial: false,
    pending: false,
    files: [],
    missingHints: [],
    failedCodes: [],
    writeCount: 0,
    corrections: 0,
    pathHints: intent && Array.isArray(intent.pathHints) ? intent.pathHints.slice() : [],
    outputTargets: intent && Array.isArray(intent.outputTargets) ? intent.outputTargets.slice() : [],
    readOnlyHints: intent && Array.isArray(intent.readOnlyHints) ? intent.readOnlyHints.slice() : [],
    sourceOverwritten: [],
    office: null,
    needsConfirmation: Boolean(intent && intent.needsConfirmation === true),
  };
}

function normalizeOfficeArtifact(ref) {
  if (!ref || typeof ref !== 'object') return null;
  const source = ref.content && typeof ref.content === 'object' ? ref.content : ref;
  return {
    kind: typeof source.kind === 'string' ? source.kind : null,
    id: typeof source.id === 'string' ? source.id : typeof ref.id === 'string' ? ref.id : null,
    taskId:
      typeof source.taskId === 'string'
        ? source.taskId
        : typeof ref.taskId === 'string'
          ? ref.taskId
          : null,
    runId: typeof source.runId === 'string' ? source.runId : null,
    version: Number.isInteger(source.version) && source.version > 0 ? source.version : null,
    verified: source.verified === true || ref.verified === true,
    status: typeof source.status === 'string' ? source.status : null,
  };
}

function readTaskById(getTask, taskId) {
  if (typeof getTask !== 'function' || !taskId) return null;
  try {
    return getTask(taskId) || null;
  } catch (_) {
    return null;
  }
}

/**
 * 判断一条派发回执是否是办公生成任务。判据只来自成功工具回执的可信元数据
 * 或按该回执 taskId 回查到的任务；不能用当前任务的 task 代替别的派发回执，
 * 否则 research.analyze 等无关派发会被误判成办公附件。
 */
function isOfficeDelegate(receipt, task, getTask = null) {
  if (!receipt || receipt.ok !== true || receipt.pending === true) return false;
  const receiptKinds = Array.isArray(receipt.expectedDeliverables)
    ? receipt.expectedDeliverables
    : [];
  const boundTask =
    task && task.taskId === receipt.taskId
      ? task
      : readTaskById(getTask, receipt.taskId);
  const taskKinds =
    boundTask && Array.isArray(boundTask.expectedDeliverables)
      ? boundTask.expectedDeliverables
      : [];
  const typeIsOffice =
    receipt.taskType === 'office.file.generate' ||
    (boundTask && boundTask.taskType === 'office.file.generate');
  const contractIsOffice = receiptKinds.includes(OFFICE_KIND) || taskKinds.includes(OFFICE_KIND);
  return typeIsOffice || contractIsOffice;
}

// 仓库状态词表：recovery 是正式终态（副作用未知、等待人工核对），retrying 才是恢复中。
// 终态失败的派发不能再报告“等待结果”，否则会把失败包装成稍后交付。
const OFFICE_TERMINAL_FAILURE_STATES = new Set(['failed', 'cancelled', 'timed_out', 'recovery']);

function safeOfficeFailureCode(task, receipt) {
  const candidates = [
    receipt && receipt.code,
    task && task.errorCode,
    task && task.lastErrorCode,
    task && task.result && task.result.errorCode,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(candidate)) return candidate;
  }
  return 'office_delivery_failed';
}

/**
 * 评估一条成功办公派发回执自己的任务终态。
 * 关键约束：只读该回执 taskId 回查到的任务及其产物，不借用另一条派发的状态或产物。
 * 返回 priority：0=已交付，1=明确失败/未核验，2=仍在等待。
 */
function evaluateOfficeDelegate(delegate, { getTask, task, artifacts, inspectOfficeArtifact }) {
  const delegateTaskId = delegate.taskId || null;
  const delegateTask =
    delegateTaskId && task && task.taskId === delegateTaskId
      ? task
      : readTaskById(getTask, delegateTaskId);
  const associated = Boolean(delegateTask && delegateTaskId && delegateTask.taskId === delegateTaskId);
  const base = {
    taskId: delegateTaskId,
    taskType: delegate.taskType || (delegateTask && delegateTask.taskType) || null,
    taskAssociated: associated,
    resultPending: false,
  };
  if (!delegateTaskId || !delegateTask) {
    return {
      priority: 2,
      state: 'dispatched_pending',
      office: { ...base, stage: 'dispatched', resultPending: delegate.resultPending === true },
    };
  }

  const status =
    delegateTask.status ||
    (delegateTask.result && delegateTask.result.status) ||
    null;

  if (status === 'completed') {
    const taskArtifacts =
      delegateTask.result && Array.isArray(delegateTask.result.artifacts)
        ? delegateTask.result.artifacts
        : Array.isArray(delegateTask.artifacts)
          ? delegateTask.artifacts
          : null;
    const ownArtifacts = taskArtifacts
      ? taskArtifacts
      : (Array.isArray(artifacts) ? artifacts : []).filter(ref => {
          const normalized = normalizeOfficeArtifact(ref);
          return normalized && normalized.kind === OFFICE_KIND && normalized.taskId === delegateTaskId;
        });
    const submitted = ownArtifacts.map(normalizeOfficeArtifact).find(ref => {
      if (!ref || ref.kind !== OFFICE_KIND || !(ref.version > 0) || ref.status === 'failed') return false;
      if (ref.taskId && ref.taskId !== delegateTaskId) return false;
      if (typeof inspectOfficeArtifact !== 'function') return ref.verified === true;
      try {
        const inspected = inspectOfficeArtifact(ref, delegateTaskId);
        if (!inspected || inspected.verified !== true) return false;
        if (inspected.taskId && inspected.taskId !== delegateTaskId) return false;
        if (Number.isInteger(inspected.version) && inspected.version !== ref.version) return false;
        return true;
      } catch (_) {
        return false;
      }
    });
    if (submitted) {
      return {
        priority: 0,
        state: 'delivered',
        delivered: true,
        office: { stage: 'submitted', taskId: delegateTaskId, version: submitted.version },
      };
    }
    // 任务完成但产物未通过核验：明确“未核验”，不能伪装为等待稍后交付。
    return {
      priority: 1,
      state: 'completed_unverified',
      reason: 'office_delivery_unverified',
      office: { ...base, stage: 'unverified' },
    };
  }

  if (OFFICE_TERMINAL_FAILURE_STATES.has(status)) {
    return {
      priority: 1,
      state: 'failed',
      reason: status === 'recovery' ? 'office_task_recovery' : 'office_task_terminal',
      failedCodes: [safeOfficeFailureCode(delegateTask, delegate)],
      office: { ...base, stage: status },
    };
  }

  // waiting_approval / retrying / queued / accepted / running 都还在处理中；
  // retrying 是恢复中而非终态，仍可等待，但不把审批中误说成结果即将产生。
  return {
    priority: 2,
    state: 'dispatched_pending',
    reason: status === 'waiting_approval' ? 'office_approval_pending' : null,
    office: {
      ...base,
      stage: status || 'dispatched',
      resultPending: status === 'waiting_approval' ? false : true,
    },
  };
}

/**
 * 办公附件核验。派发、准备、提交、失败是四个不同阶段：
 * - delegate_to_bot 成功只代表已派发；
 * - office_generate 的 prepared:true 只代表文件组已准备，尚未提交；
 * - 只有当前任务已 completed，且结果里有 office.bundle.v1 版本引用并通过校验才算交付；
 * - 任何准备后失败/其它任务派发/历史同名产物都不得冒充本轮成果。
 */
function verifyOfficeDelivery(result, { list, getTask, task, artifacts, inspectOfficeArtifact = null }) {
  const officeReceipts = list.filter(item => item.name === 'office_generate');
  const delegateReceipts = list.filter(item => item.name === 'delegate_to_bot');
  const preparedReceipts = officeReceipts.filter(item => item.ok && item.prepared === true);
  const preparingReceipts = officeReceipts.filter(
    item => item.ok && item.prepared !== true
  );
  const failedReceipts = officeReceipts.filter(item => !item.ok);
  const failedDelegates = delegateReceipts.filter(item => !item.ok);
  const successfulDelegates = delegateReceipts.filter(item => item.ok && item.pending !== true);
  const primary = preparedReceipts[0] || preparingReceipts[0] || null;
  const primaryTaskId = (primary && primary.taskId) || (task && task.taskId) || null;
  const resolvedTask =
    task && (!primaryTaskId || task.taskId === primaryTaskId)
      ? task
      : readTaskById(getTask, primaryTaskId);
  const artifactList = Array.isArray(artifacts)
    ? artifacts
    : resolvedTask && resolvedTask.result && Array.isArray(resolvedTask.result.artifacts)
      ? resolvedTask.result.artifacts
      : resolvedTask && Array.isArray(resolvedTask.artifacts)
        ? resolvedTask.artifacts
        : [];
  const refs = artifactList.map(normalizeOfficeArtifact).filter(Boolean);
  const submitted = refs.find(ref => {
    if (ref.kind !== OFFICE_KIND || !(ref.version > 0) || ref.status === 'failed') return false;
    const ownerTaskId = primaryTaskId || (resolvedTask && resolvedTask.taskId) || null;
    if (!ownerTaskId || (ref.taskId && ref.taskId !== ownerTaskId)) return false;
    if (typeof inspectOfficeArtifact !== 'function') return ref.verified === true;
    try {
      // 提交后的产物由产物存储与办公清单复核：引用版本、任务归属、
      // 清单字节哈希必须同时一致；模型回执与任务正文都不能替代这一层。
      const inspected = inspectOfficeArtifact(ref, ownerTaskId);
      if (!inspected || inspected.verified !== true) return false;
      if (inspected.taskId && inspected.taskId !== ownerTaskId) return false;
      if (Number.isInteger(inspected.version) && inspected.version !== ref.version) return false;
      return true;
    } catch (_) {
      return false;
    }
  });
  const taskCompleted =
    Boolean(resolvedTask) &&
    (resolvedTask.status === 'completed' ||
      (resolvedTask.result && resolvedTask.result.status === 'completed'));
  if (submitted && taskCompleted && primaryTaskId) {
    result.state = 'delivered';
    result.delivered = true;
    result.office = { stage: 'submitted', taskId: primaryTaskId, version: submitted.version };
    return result;
  }

  const officeDelegates = successfulDelegates.filter(item =>
    isOfficeDelegate(item, task, getTask)
  );
  const taskFailed = Boolean(
    resolvedTask && OFFICE_TERMINAL_FAILURE_STATES.has(resolvedTask.status)
  );
  result.failedCodes = [...failedReceipts, ...failedDelegates]
    .map(item => item.code || (item.name === 'delegate_to_bot' ? 'delegate_failed' : 'office_generate_failed'))
    .filter((code, index, arr) => arr.indexOf(code) === index)
    .slice(0, 6);

  if (preparedReceipts.length && (failedReceipts.length || taskFailed)) {
    result.state = 'prepared_failed';
    result.reason = 'office_prepared_but_failed';
    result.office = { stage: 'failed', taskId: primaryTaskId || null };
    return result;
  }
  if (preparedReceipts.length) {
    result.state = 'prepared';
    result.office = {
      stage: 'prepared',
      taskId: primaryTaskId || null,
      taskAssociated: Boolean(primaryTaskId && resolvedTask && primaryTaskId === resolvedTask.taskId),
      groupKey: primary.groupKey || null,
    };
    return result;
  }
  if (preparingReceipts.length) {
    result.state = 'preparing';
    result.office = { stage: 'preparing', taskId: primaryTaskId || null };
    return result;
  }
  if (officeDelegates.length) {
    const evaluations = officeDelegates.map(delegate =>
      evaluateOfficeDelegate(delegate, { getTask, task, artifacts, inspectOfficeArtifact })
    );
    // 多派发时按“已交付 > 明确失败/未核验 > 仍等待”取最有结论的一条；
    // 每条评估只读自己的 taskId，不串用其它任务的状态与产物。
    let best = evaluations[0];
    for (const candidate of evaluations.slice(1)) {
      if (candidate.priority < best.priority) best = candidate;
    }
    const delegateCodes = evaluations
      .flatMap(item => (Array.isArray(item.failedCodes) ? item.failedCodes : []))
      .filter((code, index, arr) => arr.indexOf(code) === index)
      .slice(0, 6);
    if (delegateCodes.length) {
      result.failedCodes = [...result.failedCodes, ...delegateCodes]
        .filter((code, index, arr) => arr.indexOf(code) === index)
        .slice(0, 6);
    }
    result.state = best.state;
    result.delivered = best.delivered === true;
    if (best.reason) result.reason = best.reason;
    result.office = best.office;
    return result;
  }
  if (delegateReceipts.length) {
    result.state = failedDelegates.length ? 'failed' : 'dispatched_unrelated';
    result.reason = failedDelegates.length ? 'delegate_failed' : 'delegate_not_office_task';
    return result;
  }
  if (failedReceipts.length) {
    result.state = 'failed';
    result.reason = 'office_generate_failed';
    result.failedCodes = result.failedCodes.length
      ? result.failedCodes
      : failedReceipts.map(item => item.code || 'office_generate_failed').slice(0, 6);
    return result;
  }
  result.state = 'missing';
  return result;
}

/**
 * 核验本轮交付。
 *
 * @param {object} input
 * @param {object} input.intent detectDeliveryIntent 的结果
 * @param {Array} input.receipts 本轮工具回执（仅元数据：name/ok/path/bytes/sha256/mode/pending...）
 * @param {(relPath: string) => {exists: boolean, isFile?: boolean, size?: number, sha256?: string}} [input.inspectFile]
 * @returns {object} 只含元数据的交付判定结果
 */
function verifyDelivery({
  intent,
  receipts = [],
  inspectFile = null,
  getTask = null,
  task = null,
  artifacts = [],
  inspectOfficeArtifact = null,
} = {}) {
  const result = emptyDelivery(intent);
  if (!intent || !intent.required) return result;

  const list = Array.isArray(receipts)
    ? receipts.map(normalizeReceipt).filter(Boolean)
    : [];

  if (intent.kind === 'officeAttachment') {
    return verifyOfficeDelivery(result, { list, getTask, task, artifacts, inspectOfficeArtifact });
  }

  if (intent.needsConfirmation === true) {
    result.state = 'needs_confirmation';
    result.reason = 'ambiguous_source_output_target';
    result.missingHints = intent.ambiguousTargets || [];
    return result;
  }

  if (intent.kind !== 'workspaceFile') return result;

  const writeReceipts = list.filter(item => item.name === 'workspace_write');
  const pendingReceipts = writeReceipts.filter(item => item.pending === true);
  const successReceipts = writeReceipts.filter(item => item.ok === true && item.pending !== true);
  const failedReceipts = writeReceipts.filter(item => item.ok !== true);
  result.writeCount = successReceipts.length;

  const byPath = new Map();
  for (const receipt of successReceipts) {
    if (!receipt.path) continue;
    const key = normalizePath(receipt.path).toLowerCase();
    const entry = byPath.get(key) || {
      path: normalizePath(receipt.path),
      bytes: 0,
      declaredBytes: 0,
      sha256: null,
      verified: false,
      writeCount: 0,
      modes: [],
      reason: null,
    };
    entry.writeCount += 1;
    entry.declaredBytes = receipt.bytes === null ? entry.declaredBytes : receipt.bytes;
    if (receipt.mode) entry.modes.push(receipt.mode);
    if (receipt.sha256) entry.sha256 = receipt.sha256;
    byPath.set(key, entry);
  }

  for (const entry of byPath.values()) {
    if (typeof inspectFile !== 'function') {
      entry.reason = 'no_inspector';
      continue;
    }
    let disk = null;
    try {
      disk = inspectFile(entry.path);
    } catch (_) {
      disk = null;
    }
    if (!disk || disk.exists !== true) {
      entry.reason = 'missing_on_disk';
      continue;
    }
    if (disk.isFile === false) {
      entry.reason = 'not_a_file';
      continue;
    }
    const actualSize = Number.isFinite(disk.size) ? Math.floor(disk.size) : 0;
    entry.bytes = actualSize;
    const lastMode = entry.modes[entry.modes.length - 1] || 'create';
    const sizeOk =
      lastMode === 'append'
        ? actualSize >= (entry.declaredBytes || 0)
        : entry.declaredBytes === null || actualSize === entry.declaredBytes;
    const hashOk =
      entry.sha256 === null ||
      (typeof disk.sha256 === 'string' && disk.sha256 === entry.sha256);
    if (sizeOk && hashOk) {
      entry.verified = true;
    } else {
      entry.reason = !sizeOk ? 'size_mismatch' : 'content_mismatch';
    }
  }

  const files = Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
  const verifiedFiles = files.filter(file => file.verified === true);
  const unverifiedFiles = files.filter(file => file.verified !== true);

  const hints = Array.isArray(intent.pathHints) ? intent.pathHints : [];
  const outputTargets = Array.isArray(intent.outputTargets) && intent.outputTargets.length
    ? intent.outputTargets
    : hints.map(path => ({ path, rootOnly: String(path).includes('/') }));
  const targetFor = hint =>
    outputTargets.find(target => target.path === hint) || { path: hint, rootOnly: String(hint).includes('/') };
  const missingHints = hints.filter(
    hint =>
      !verifiedFiles.some(file =>
        hintMatchesReceipt(hint, file.path, { rootOnly: targetFor(hint).rootOnly })
      )
  );
  result.missingHints = missingHints;
  result.failedCodes = failedReceipts
    .map(item => item.code || 'workspace_write_failed')
    .filter((code, index, arr) => arr.indexOf(code) === index)
    .slice(0, 6);

  const readOnlyHints = Array.isArray(intent.readOnlyHints) ? intent.readOnlyHints : [];
  result.sourceOverwritten = successReceipts
    .filter(receipt => {
      if (!receipt.path) return false;
      const isSource = readOnlyHints.some(source =>
        hintMatchesReceipt(source, receipt.path, { rootOnly: false })
      );
      const isTarget = outputTargets.some(target =>
        hintMatchesReceipt(target.path, receipt.path, { rootOnly: target.rootOnly })
      );
      return isSource && !isTarget;
    })
    .map(receipt => normalizePath(receipt.path));
  if (result.sourceOverwritten.length) {
    result.state = 'source_overwritten';
    result.reason = 'source_file_written_as_output';
    result.files = files.map(file => ({ ...file }));
    return result;
  }

  if (verifiedFiles.length === 0) {
    if (pendingReceipts.length > 0) {
      result.state = 'pending_confirmation';
      result.pending = true;
      result.files = pendingReceipts
        .filter(item => item.path)
        .map(item => ({
          path: normalizePath(item.path),
          bytes: item.bytes || 0,
          verified: false,
          pending: true,
          writeCount: 0,
          modes: item.mode ? [item.mode] : [],
        }));
      return result;
    }
    // 没有本轮写入回执：即使同名文件已存在，也不能冒充本轮成果。
    let existingUntouched = false;
    if (typeof inspectFile === 'function') {
      for (const hint of hints) {
        try {
          const disk = inspectFile(hint);
          if (disk && disk.exists === true) {
            existingUntouched = true;
            break;
          }
        } catch (_) {
          /* ignore */
        }
      }
    }
    result.state = 'missing';
    result.reason = existingUntouched
      ? 'existing_file_not_written_this_turn'
      : failedReceipts.length
        ? 'write_failed'
        : 'no_write_receipt';
    result.files = files.map(file => ({ ...file }));
    return result;
  }

  result.files = files.map(file => ({ ...file }));
  if (missingHints.length > 0 || unverifiedFiles.length > 0 || pendingReceipts.length > 0) {
    result.state = 'partial';
    result.partial = true;
    result.pending = pendingReceipts.length > 0;
    return result;
  }
  if (failedReceipts.length > 0 && hints.length > 0) {
    const allHintsVerified = missingHints.length === 0;
    if (!allHintsVerified) {
      result.state = 'partial';
      result.partial = true;
      return result;
    }
  }
  result.state = 'delivered';
  result.delivered = true;
  return result;
}

function formatFiles(files) {
  return (Array.isArray(files) ? files : [])
    .map(file => `${file.path}（${file.bytes} 字节，UTF-8）`)
    .join('、');
}

function buildCorrectiveInstruction({ intent, verification, remainingRounds = 0 } = {}) {
  const hints =
    intent && Array.isArray(intent.pathHints) && intent.pathHints.length
      ? `用户指定的目标路径：${intent.pathHints.join('、')}。`
      : '请在 Agent 工作区选择一个清晰的相对路径（如 report.md）。';
  const written = (verification && Array.isArray(verification.files) ? verification.files : [])
    .filter(file => file.verified === true)
    .map(file => file.path);
  const writtenText = written.length ? `已写入并核对：${written.join('、')}。` : '本轮尚无已核对的写入。';
  const missing =
    verification && Array.isArray(verification.missingHints) && verification.missingHints.length
      ? `尚未完成目标：${verification.missingHints.join('、')}。`
      : '';
  const deniedCodes = (verification && Array.isArray(verification.failedCodes) ? verification.failedCodes : [])
    .filter(code => /approval|confirm|unauthor|denied|forbidden/i.test(String(code)));
  const deniedText = deniedCodes.length
    ? `这些目标当前无权写入或仍需审批（${deniedCodes.join('、')}）；不要绕过审批，也不要盲写。`
    : '';
  const pendingText = verification && verification.pending === true
    ? '有写入处于待确认状态，尚未落盘；先等待用户确认，不要重复提交。'
    : '待确认状态：无。';
  const wrongText = written.length && verification && Array.isArray(verification.missingHints) && verification.missingHints.length
    ? '已写入的文件与目标不符时不要删除或盲目覆盖，先按目标路径补齐缺少项；来源文件只可读取，不得当作输出覆盖。'
    : '如果文件已存在，请按工具规则处理（create 会报错；overwrite 会备份旧文件）；不要盲目重复相同调用。';
  return (
    '【交付检查】用户明确要求把结果保存为工作区文件，但尚未完成目标核验。' +
    `${writtenText}${missing}${hints}${deniedText}${pendingText}` +
    '基于你已经取回的资料，立即用 workspace_write 补齐缺少的目标（不要只说已经保存，也不要在正文里封装工具调用）。' +
    `${wrongText}` +
    (remainingRounds > 0 ? `当前仍剩余 ${remainingRounds} 轮可用预算。` : '')
  );
}

function buildBudgetReminder({ round, maxRounds, delivery, intent } = {}) {
  const remaining = Math.max(0, maxRounds - round);
  if (!delivery) return '';
  const done = Array.isArray(delivery.files)
    ? delivery.files.filter(file => file.verified === true).map(file => file.path)
    : [];
  const pendingFiles = intent && Array.isArray(intent.pathHints) ? intent.pathHints : [];
  const parts = [
    `【执行预算提醒】当前第 ${round}/${maxRounds} 轮，剩余 ${remaining} 轮。`,
    done.length ? `已核对交付：${done.join('、')}。` : '尚未完成文件交付。',
    pendingFiles.length ? `待交付目标：${pendingFiles.join('、')}。` : '',
    '请优先完成 workspace_write 写入与必要核验；不要重复没有进展的检索。',
  ];
  return parts.filter(Boolean).join('');
}

function buildFinalRoundReminder() {
  return '【最后一轮】本轮不再提供工具，禁止在正文中封装任何工具调用，也不要声称完成了尚未写入的文件交付；如未完成，请如实说明未完成项。';
}

function buildDeliveryFallbackReply({ delivery, conclusionSkippedReason = 'total_time_budget' } = {}) {
  if (delivery && delivery.delivered) {
    const reason =
      conclusionSkippedReason === 'client_gone'
        ? '连接已断开'
        : conversationReasonText(conclusionSkippedReason);
    return `文件已写入并核对：${formatFiles(delivery.files)}。模型未能在剩余预算内生成完整结论（${reason}），但写入结果已生效。`;
  }
  return null;
}

function conversationReasonText(reason) {
  switch (reason) {
    case 'total_time_budget':
      return '结论补轮超出总预算';
    case 'token_budget':
      return '达到累计 Token 预算';
    case 'client_gone':
      return '连接已断开';
    case 'empty_response':
      return '结论补轮未返回正文';
    default:
      return '结论补轮失败';
  }
}

function claimTextFor(intent) {
  return intent && intent.kind === 'officeAttachment' ? CLAIM_OFFICE_DONE_RE : CLAIM_SAVED_RE;
}

function mentionsFileFacts(reply, files) {
  const text = String(reply || '');
  return (Array.isArray(files) ? files : []).every(file => {
    const pathOk = text.includes(file.path) || text.includes(file.path.replace(/\//g, '\\'));
    const sizeOk = new RegExp(`(?:^|[^0-9])${file.bytes}(?:[^0-9]|$)`).test(text);
    return pathOk && sizeOk;
  });
}

/**
 * 用核验结果约束最终回复：保留真实交付事实，绝不把未落盘/待确认/部分完成说成已完成。
 * 返回新的回复文本（不修改入参）。
 */
function applyDeliveryToReply(reply, { intent, delivery } = {}) {
  const original = typeof reply === 'string' ? reply : '';
  if (!intent || !intent.required || !delivery || delivery.state === 'not_required') {
    return { reply: original, patched: false };
  }
  const claims = claimTextFor(intent).test(original);

  if (intent.kind === 'officeAttachment') {
    if (delivery.state === 'delivered') return { reply: original, patched: false };
    const stateReplies = {
      dispatched_pending:
        '生成任务已经派发，但尚未完成；文件要等任务完成后才能在任务里领取，当前还不能确认附件已生成。',
      dispatched_unrelated:
        '本轮派发的是其它任务，不能作为本次办公附件的交付证明；请等待正确的生成任务完成。',
      prepared:
        '文件组已准备，但尚未提交为任务产物；任务完成后才能在任务里领取，当前不能确认已交付。',
      preparing:
        '文件正在准备中，还没有可领取的提交产物；当前不能确认已交付。',
      prepared_failed:
        '文件准备后未能成功提交，当前不能确认已交付；请查看任务失败原因后重新发起。',
      completed_unverified:
        '生成任务已完成，但产物未通过核验，当前不能确认附件可领取；请检查任务产物后重新发起。',
      failed:
        delivery.reason === 'delegate_failed'
          ? '生成任务派发失败，当前没有可领取的办公附件。'
          : delivery.reason === 'office_task_recovery'
            ? '生成任务进入恢复终态（副作用未确认），不能等待稍后交付；请核对任务产物后重新发起。'
            : delivery.reason === 'office_task_terminal'
              ? '生成任务已失败、取消或超时，不能等待稍后交付；请查看任务失败原因后重新发起。'
              : '未能确认办公附件已生成：office_generate 本轮失败，当前没有可领取的产物。',
    };
    const stateReply = stateReplies[delivery.state];
    if (stateReply) {
      // 失败与未核验状态必须改写“稍后会交付”的承诺，即使模型没有显式声称成功。
      const mustCorrect =
        delivery.state === 'failed' ||
        delivery.state === 'prepared_failed' ||
        delivery.state === 'completed_unverified' ||
        delivery.state === 'prepared' ||
        delivery.state === 'preparing';
      if (!claims && !mustCorrect) {
        return { reply: original, patched: false };
      }
      // 终态失败与未核验必须移除模型原文里的“稍后交付”承诺，不能只在其前面加一句更正。
      const dropOriginal =
        !claims &&
        (delivery.state === 'failed' ||
          delivery.state === 'prepared_failed' ||
          delivery.state === 'completed_unverified');
      return {
        reply: dropOriginal || claims ? stateReply : `${stateReply}\n\n${original}`,
        patched: true,
      };
    }
    if (claims) {
      return {
        reply: `未能确认办公附件已生成：本轮没有 office_generate 成功回执，也没有已派发的生成任务。`,
        patched: true,
      };
    }
    return { reply: original, patched: false };
  }

  // workspaceFile
  if (delivery.state === 'delivered') {
    if (mentionsFileFacts(original, delivery.files)) {
      return { reply: original, patched: false };
    }
    const receipt = `[交付核对] 已写入并核对：${formatFiles(delivery.files)}（按 UTF-8 字节计）。`;
    return {
      reply: original ? `${original}\n\n${receipt}` : receipt,
      patched: true,
    };
  }

  if (delivery.state === 'pending_confirmation') {
    const pendingFiles = formatFiles(delivery.files);
    const notice = `[待确认] 写入尚未落盘，需要你在聊天里确认后才会执行并生效：${pendingFiles}。`;
    if (claims) {
      return {
        reply: `写入尚未生效：当前只是待确认操作，还没有保存到工作区（待确认：${pendingFiles}）。请在聊天里确认后再核对实际文件。`,
        patched: true,
      };
    }
    return { reply: original ? `${original}\n\n${notice}` : notice, patched: true };
  }

  if (delivery.state === 'needs_confirmation') {
    const targets = (delivery.missingHints || []).join('、') || '目标路径';
    return {
      reply: `目标来源与输出存在冲突，尚未自动写入：${targets}。请确认要保留来源还是覆盖后再发起。`,
      patched: true,
    };
  }

  if (delivery.state === 'source_overwritten') {
    const files = (delivery.sourceOverwritten || []).join('、') || '来源文件';
    return {
      reply: `本轮把只应读取的来源文件当成了输出（${files}），不能算完成交付；已请模型改用新的目标路径，不自动覆盖来源。`,
      patched: true,
    };
  }

  if (delivery.state === 'partial') {
    const verified = (delivery.files || []).filter(file => file.verified === true);
    const missing = [
      ...(delivery.missingHints || []),
      ...(delivery.files || [])
        .filter(file => file.verified !== true)
        .map(file => `${file.path}（未通过核验：${file.reason || '未写入完成'}）`),
    ];
    const detail = `已核对：${formatFiles(verified) || '无'}；未完成：${missing.join('、') || '存在未通过核验的文件'}。`;
    if (claims) {
      return {
        reply: `文件交付未全部完成。${detail}`,
        patched: true,
      };
    }
    return { reply: `${original}\n\n[交付核对] 文件交付未全部完成。${detail}`, patched: true };
  }

  if (delivery.state === 'missing') {
    const failed =
      Array.isArray(delivery.failedCodes) && delivery.failedCodes.length
        ? `（失败原因：${delivery.failedCodes.join('、')}）`
        : '';
    const existing =
      delivery.reason === 'existing_file_not_written_this_turn'
        ? '同名文件在本轮之前就存在，不能算作本次成果；本轮没有成功写入回执。'
        : '本轮没有检测到 workspace_write 的成功回执，文件没有写入工作区。';
    if (claims) {
      return {
        reply: `未能完成文件交付：${existing}${failed}`,
        patched: true,
      };
    }
    return {
      reply: `${original}\n\n[交付核对] ${existing}${failed}`,
      patched: true,
    };
  }

  return { reply: original, patched: false };
}

module.exports = {
  MAX_PATH_HINTS,
  OFFICE_KIND,
  CLAIM_SAVED_RE,
  CLAIM_OFFICE_DONE_RE,
  detectDeliveryIntent,
  verifyDelivery,
  buildCorrectiveInstruction,
  buildBudgetReminder,
  buildFinalRoundReminder,
  buildDeliveryFallbackReply,
  applyDeliveryToReply,
  formatFiles,
  hintMatchesReceipt,
  normalizePath,
};
