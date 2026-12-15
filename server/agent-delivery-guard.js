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
const SAFE_PATH_HINT_RE = /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 ._\-/]*\.(?:md|markdown|txt|csv|json)$/i;

const DRAFT_ONLY_RE =
  /(?:只要|只需要|仅要|仅需|只给|仅给|只需|不要给我文件)[^。！？\n]{0,8}(?:草稿|文本|回复|内容|答案)|(?:^|[，,。；;\s])(?:不要|不用|无需|不需要|不必|别|切勿)(?:帮我)?[^。！？\n]{0,6}(?:保存|写入|写文件|生成文件|落盘|存文件|存到|写到|创建文件|导出文件)|(?:只|仅)(?:在)?(?:聊天|对话|这里)(?:里|中)?(?:给|输出|贴|回复|回答)?[^。！？\n]{0,10}(?:即可|就行|就好|就可以)|(?:在)?(?:聊天|对话)(?:里|中)?(?:直接)?(?:给|回复|贴)[^。！？\n]{0,12}(?:即可|就行|就好)|draft\s+only|only\s+(?:reply|respond|answer)|do\s+not\s+(?:save|write|create)[^.\n]{0,16}file/i;

// 明显是在问「怎么做」而非要求执行：意图不明确不自动进入写入流程。
const HOW_TO_QUESTION_RE =
  /(?:怎么|如何|怎样|为什么)(?:才能|去|来|样)?[^。！？\n]{0,12}(?:保存|写入|导出|生成)|(?:保存|写入)[^。！？\n]{0,8}(?:的方法|教程|步骤)/;

const SAVE_VERB_RE =
  /(?:保存|写入|写到|存到|存为|另存为|落盘|存入|写进|输出到|导出到|导出为|生成并保存|创建)(?:到|至|为|成|在)?|(?:save|write|export|store)\b[^.\n]{0,40}\b(?:to|as|into)\b/i;

const FILE_TARGET_RE =
  /(?:工作区|workspace|磁盘|本地文件|(?:md|markdown|txt|文本|json|csv)\s*文件|\.(?:md|markdown|txt|csv|json)\b|文件路径|(?:保存|存|写|生成)(?:为|成)?(?:一份)?文件)/i;

const SIZE_RE = /(?:大小|字节数|多少字节|文件大小|size|bytes)\b/i;

const PATH_HINT_RE =
  /(?:^|[\s"'`（(【:：,，、])((?:[\w\u4e00-\u9fa5.-]+\/)*[\w\u4e00-\u9fa5.-]+\.(?:md|markdown|txt|csv|json))(?=$|[\s"'`）)】,，。；;：:])/gi;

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
    multiFile: false,
    wantsSize: false,
    officeRequested: false,
    reason: 'no_file_request',
  };
}

function extractPathHints(text) {
  const hints = [];
  const seen = new Set();
  PATH_HINT_RE.lastIndex = 0;
  let match = PATH_HINT_RE.exec(text);
  while (match && hints.length < MAX_PATH_HINTS) {
    const raw = normalizePath(match[1]);
    if (raw && !raw.split('/').includes('..') && SAFE_PATH_HINT_RE.test(raw)) {
      const key = raw.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        hints.push(raw);
      }
    }
    match = PATH_HINT_RE.exec(text);
  }
  return hints;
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

  if (normalizedTaskType === 'office.file.generate') {
    return {
      kind: 'officeAttachment',
      required: true,
      explicit: true,
      draftOnly: false,
      pathHints: [],
      multiFile: false,
      wantsSize: false,
      officeRequested: true,
      reason: 'task_type_office_file_generate',
    };
  }

  if (!text) return emptyIntent();

  if (HOW_TO_QUESTION_RE.test(text)) {
    return { ...emptyIntent(), reason: 'ambiguous_how_to_question' };
  }

  if (DRAFT_ONLY_RE.test(text)) {
    return {
      kind: 'draftOnly',
      required: false,
      explicit: true,
      draftOnly: true,
      pathHints: [],
      multiFile: false,
      wantsSize: false,
      officeRequested: false,
      reason: 'draft_only_or_refused_save',
    };
  }

  const pathHints = extractPathHints(text);
  const wantsSize = SIZE_RE.test(text);

  if (OFFICE_ATTACHMENT_RE.test(text) && normalizedTaskType !== 'workspace.file') {
    return {
      kind: 'officeAttachment',
      required: true,
      explicit: true,
      draftOnly: false,
      pathHints: [],
      multiFile: false,
      wantsSize,
      officeRequested: true,
      reason: 'office_attachment_request',
    };
  }

  const saveVerb = SAVE_VERB_RE.test(text);
  const fileTarget = FILE_TARGET_RE.test(text) || pathHints.length > 0;
  // 只有「保存动作 + 文件/工作区/具体文件名」同时出现才算明确要求写入；
  // 单纯说「写一份报告」「生成一段总结」不自动进入写文件流程。
  if (saveVerb && fileTarget) {
    return {
      kind: 'workspaceFile',
      required: true,
      explicit: true,
      draftOnly: false,
      pathHints,
      multiFile: pathHints.length > 1 || /(?:多个文件|两份|三份|分别保存|逐项|每个文件|每个.*一份)/i.test(text),
      wantsSize: wantsSize || true,
      officeRequested: false,
      reason: pathHints.length ? 'explicit_save_with_path' : 'explicit_save_request',
    };
  }

  // 目录写入：明确「保存到工作区」等。
  if (saveVerb && /(?:工作区|workspace)/i.test(text)) {
    return {
      kind: 'workspaceFile',
      required: true,
      explicit: true,
      draftOnly: false,
      pathHints,
      multiFile: pathHints.length > 1,
      wantsSize,
      officeRequested: false,
      reason: 'explicit_save_to_workspace',
    };
  }

  return emptyIntent();
}

function hintMatchesReceipt(hint, receiptPath) {
  const normalizedHint = normalizePath(hint).toLowerCase();
  const normalizedReceipt = normalizePath(receiptPath).toLowerCase();
  if (!normalizedHint || !normalizedReceipt) return false;
  if (normalizedHint === normalizedReceipt) return true;
  if (!normalizedHint.includes('/') && normalizedReceipt.split('/').pop() === normalizedHint) {
    return true;
  }
  if (normalizedReceipt.endsWith(`/${normalizedHint}`)) return true;
  return false;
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
    readOnly: raw.readOnly === true,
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
  };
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
function verifyDelivery({ intent, receipts = [], inspectFile = null } = {}) {
  const result = emptyDelivery(intent);
  if (!intent || !intent.required) return result;

  const list = Array.isArray(receipts)
    ? receipts.map(normalizeReceipt).filter(Boolean)
    : [];

  if (intent.kind === 'officeAttachment') {
    const officeOk = list.filter(item => item.name === 'office_generate' && item.ok === true && item.prepared === true);
    const officeAnyOk = list.filter(item => item.name === 'office_generate' && item.ok === true);
    const delegateOk = list.filter(item => item.name === 'delegate_to_bot' && item.ok === true);
    if (officeOk.length || officeAnyOk.length) {
      result.state = 'delivered';
      result.delivered = true;
      return result;
    }
    if (delegateOk.length) {
      result.state = 'dispatched_pending';
      return result;
    }
    const failed = list.filter(
      item =>
        (item.name === 'office_generate' || item.name === 'delegate_to_bot') && item.ok !== true
    );
    result.failedCodes = failed.map(item => item.code || 'failed').slice(0, 6);
    result.state = 'missing';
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
  const missingHints = hints.filter(
    hint => !verifiedFiles.some(file => hintMatchesReceipt(hint, file.path))
  );
  result.missingHints = missingHints;
  result.failedCodes = failedReceipts
    .map(item => item.code || 'workspace_write_failed')
    .filter((code, index, arr) => arr.indexOf(code) === index)
    .slice(0, 6);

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
  const missing =
    verification && Array.isArray(verification.missingHints) && verification.missingHints.length
      ? `尚未完成目标：${verification.missingHints.join('、')}。`
      : '';
  const existing =
    verification && verification.reason === 'existing_file_not_written_this_turn'
      ? '目标同名文件可能已存在，但本轮还没有写入回执；不要把它算成本轮成果。需要交付新内容时请使用 workspace_write 的 overwrite（旧文件会备份到 .history）或换一个文件名。'
      : '如果文件已存在，请按工具规则处理（create 会报错；overwrite 会备份旧文件）；不要盲目重复相同调用。';
  return (
    '【交付检查】用户明确要求把结果保存为工作区文件，但本轮还没有检测到成功的 workspace_write 回执。' +
    `${missing}${hints}` +
    '基于你已经取回的资料，立即调用 workspace_write 写入完整内容（不要只说已经保存，也不要在正文里封装工具调用）。' +
    `${existing}` +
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
    if (delivery.state === 'dispatched_pending') {
      if (!claims) return { reply: original, patched: false };
      return {
        reply: `生成任务已经派发，但尚未完成；文件要等任务完成后才能在任务里领取，当前还不能确认附件已生成。`,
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
