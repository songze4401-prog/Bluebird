/* global module */
/**
 * 阶段 5B：受控工具 office_generate —— 把「发起制作」与「交付文件」分开的那一步。
 *
 * 边界（任务书 §3）：
 *   - 只在**已绑定任务的执行上下文**内可调用：`context.taskId` 缺失直接拒绝。
 *     主控直聊没有 taskId，所以即便模型知道这个名字也生成不了文件。
 *   - 模型只提供内容、名称和格式。任务、会话、用户范围、调用标识、来源引用与
 *     预期版本全部由服务端上下文注入；不接受磁盘路径、可执行代码或远程地址。
 *   - 返回 `prepared` 与文件数量，**不返回下载地址**：文件还没提交成产物，
 *     任务也没完成。真正的交付入口在任务结果确认之后（HTTP 查询接口）。
 *
 * 幂等：同一任务 + 同一份规格 → 复用已准备的文件组（requestHash 相同）；
 * 同一任务 + 不同规格 → office_request_conflict（要重做请新建任务）。
 * 这一层与运行层的 side-effect ledger 叠加：崩溃重试时账本先复用上次结果，
 * 账本没命中时 prepareBundle 仍会用哈希兜底，两条路径都不会多生成一份。
 */
const service = require('./office/service');
const { OfficeError } = require('./office/errors');
const spec = require('./office/spec');
const plan = require('./office/plan');
const documentSpec = require('./office/document-spec');
const { resolveSoffice } = require('./office/preview/libreoffice');
const deliveryGuard = require('./agent-delivery-guard');

const MAX_FILES = spec.LIMITS.maxFiles;
// 当前可生成的格式（排除测试格式）：PDF 额外要求本机存在引擎路径。
// resolveSoffice 只做静态文件探测，不启动 LibreOffice，也不触碰预览缓存。
const GENERATABLE_FORMATS = Object.freeze(
  spec.capabilityFormats().filter(format =>
    format !== 'pdf' || Boolean(resolveSoffice({}))
  )
);
const XLSX_ENABLED = GENERATABLE_FORMATS.includes('xlsx');

/**
 * 开关：默认关闭（阶段 5B 只交付服务端能力，用户入口留到 5C）。
 * 关闭时不注册该工具，模型看不到、也调不到。
 */
function isEnabled() {
  return String(process.env.BLUEBIRD_OFFICE_TOOLS || '').trim() === '1';
}

/**
 * 6D2A：同源 sources 解析。只接受安全 sourceId + 结构化 DocumentSpec；
 * 文档字节、路径、URL、自定义超时和额外字段都在入口拒绝。
 */
function normalizeSources(rawSources) {
  if (rawSources === undefined || rawSources === null) return new Map();
  if (!Array.isArray(rawSources)) {
    return { error: 'sources 必须是数组', code: 'office_source_invalid' };
  }
  if (rawSources.length > spec.LIMITS.maxSources) {
    return { error: `sources 最多 ${spec.LIMITS.maxSources} 项`, code: 'office_spec_limit_exceeded' };
  }
  const map = new Map();
  let chars = 0;
  for (const item of rawSources) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'sources 的每一项必须是对象', code: 'office_source_invalid' };
    }
    const keys = Object.keys(item);
    if (keys.some(key => key !== 'sourceId' && key !== 'document')) {
      return { error: 'sources 只接受 sourceId/document', code: 'office_source_invalid' };
    }
    const sourceId = String(item.sourceId || '').trim();
    if (!plan.SOURCE_ID_RE.test(sourceId)) {
      return { error: 'sourceId 必须是 1–64 位字母、数字、下划线或短横线', code: 'office_source_invalid' };
    }
    if (map.has(sourceId)) {
      return { error: `sourceId 重复：${sourceId}`, code: 'office_source_invalid' };
    }
    let document;
    try {
      document = documentSpec.normalizeDocumentSpec(item.document);
    } catch (error) {
      return { error: error.message, code: error.code || 'office_document_invalid' };
    }
    chars += JSON.stringify(document).length;
    if (chars > spec.LIMITS.maxSourceChars) {
      return { error: 'sources 总量超过上限', code: 'office_spec_limit_exceeded' };
    }
    map.set(sourceId, document);
  }
  return map;
}

function resolveSourceFiles(files, sources, taskPlan = null) {
  const used = new Set();
  const plannedSources = new Set(
    (Array.isArray(taskPlan) ? taskPlan : [])
      .map(item => (item && item.sourceId) || null)
      .filter(Boolean)
  );
  const onlyPlannedSource = plannedSources.size === 1 ? Array.from(plannedSources)[0] : null;
  const resolved = (Array.isArray(files) ? files : []).map(file => {
    if (!file || !['docx', 'pdf'].includes(file.format)) return file;
    const hasInline = file.document !== undefined && file.document !== null;
    const hasRef = file.sourceId !== undefined && file.sourceId !== null && file.sourceId !== '';
    if (hasInline && hasRef) {
      throw new OfficeError('office_source_conflict', 'sourceId 与内联 document 不能同时使用', 400);
    }
    let sourceId = hasRef ? String(file.sourceId).trim() : null;
    if (!sourceId && onlyPlannedSource) sourceId = onlyPlannedSource;
    if (!sourceId) return file;
    if (!sources.has(sourceId)) {
      throw new OfficeError('office_source_missing', `找不到 sourceId：${sourceId}`, 400, { sourceId });
    }
    used.add(sourceId);
    return { ...file, sourceId, document: sources.get(sourceId) };
  });
  for (const sourceId of sources.keys()) {
    if (!used.has(sourceId)) {
      throw new OfficeError('office_source_unused', `sources 里的 ${sourceId} 未被任何文件使用`, 400, { sourceId });
    }
  }
  return resolved;
}

/** 只有校验通过且确实包含 PDF 的计划/调用才放宽外层工具预算。 */
function timeoutMsFor(args = {}, context = {}) {
  try {
    const normalized = spec.normalizeSpec({ files: args.files });
    const hasPdf = normalized.files.some(file => file.format === 'pdf');
    return hasPdf ? spec.LIMITS.pdfToolTimeoutMs : spec.LIMITS.conversionTimeoutMs;
  } catch (_) {
    return spec.LIMITS.conversionTimeoutMs;
  }
}

const parameters = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    sources: Object.freeze({
      type: 'array',
      maxItems: 5,
      description:
        '可选的同源 DocumentSpec 列表：[{sourceId,document}]。仅供 docx/pdf 的 sourceId 引用；' +
        '不接受路径、URL、字节或超时字段。',
      items: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          sourceId: Object.freeze({ type: 'string' }),
          document: Object.freeze({ type: 'object' }),
        }),
        required: Object.freeze(['sourceId', 'document']),
      }),
    }),
    files: Object.freeze({
      type: 'array',
      minItems: 1,
      maxItems: MAX_FILES,
      description: `一次要生成的文件（1–${MAX_FILES} 个）。一次调用即一组完整交付，不要分多次调用。`,
      items: Object.freeze({
        type: 'object',
        properties: Object.freeze({
          format: Object.freeze({
            type: 'string',
            enum: GENERATABLE_FORMATS,
            description: `文件格式；当前支持 ${GENERATABLE_FORMATS.join(' / ')}。`,
          }),
          name: Object.freeze({
            type: 'string',
            description: '文件名，扩展名必须与 format 一致，例如 会议纪要.md / 行动项.csv。',
          }),
          text: Object.freeze({
            type: 'string',
            description: 'txt / md 的正文。md 首版按纯文本存储与预览。',
          }),
          document: Object.freeze({
            type: 'object',
            description:
              'format=docx 时的文档内容（DocumentSpec v1）：{version:1,title,blocks:[...]}。' +
              'blocks 支持 heading(level 1-3)、paragraph(runs[{text,bold,italic}])、' +
              'bulletList/numberedList(items[{text,level}])、table(columns,rows)、pageBreak。' +
              '只写用户提供的事实，不编造日期、负责人或决定。示例：' +
              '{"version":1,"title":"周会纪要","blocks":[{"type":"heading","level":1,"text":"会议决定"},' +
              '{"type":"paragraph","runs":[{"text":"周五前完成联调","bold":true}]},' +
              '{"type":"table","columns":["事项","负责人"],"rows":[["联调","小王"]]}]}',
          }),
          sourceId: Object.freeze({
            type: 'string',
            description:
              'docx/pdf 可选的同源内容键，引用顶层 sources；与内联 document 互斥。' +
              '同一 sourceId 可同时用于 Docx 与 PDF，服务端只渲染一次文档。',
          }),
          template: Object.freeze({
            type: 'string',
            enum: Object.freeze(['minutes', 'report']),
            description:
              'format=docx/pdf 的模板；省略时自动继承任务计划里的模板（推荐省略）。' +
              '显式提供时必须与计划一致，模型不能覆盖用户选择。',
          }),
          columns: Object.freeze({
            type: 'array',
            items: Object.freeze({ type: 'string' }),
            description: 'csv 表头（1–100 列）。',
          }),
          rows: Object.freeze({
            type: 'array',
            description: 'csv 数据行（最多 10000 行），每行单元格数量必须与表头一致。',
            items: Object.freeze({ type: 'array', items: Object.freeze({}) }),
          }),
          ...(XLSX_ENABLED
            ? {
                workbook: Object.freeze({
                  type: 'object',
                  description:
                    'format=xlsx 时的结构化工作簿内容（WorkbookSpec v1，不是正文伪装）：' +
                    '{version:1,sheets:[{name,freezeHeader?,autoFilter?,columns:[{key,title,type}],' +
                    'rows:[[...]],totals?:[{column,op}]}]}。type 允许 text/number/money/percent/date/boolean；' +
                    '日期 YYYY-MM-DD，null 为空白，字符串原样保真；totals 仅支持同列 SUM/AVERAGE/COUNT。' +
                    'xlsx 文件只接受 format/name/workbook，不传 text/document/template 或任何内部字段。' +
                    '示例：{"version":1,"sheets":[{"name":"费用明细","columns":[{"key":"date","title":"日期","type":"date"},' +
                    '{"key":"amount","title":"金额","type":"money"}],"rows":[["2026-12-01",1250.5]],' +
                    '"totals":[{"column":"amount","op":"SUM"}]}]}',
                }),
              }
            : {}),
        }),
        required: Object.freeze(['format', 'name']),
      }),
    }),
  }),
  required: Object.freeze(['files']),
});

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数必须是对象' };
  }
  // 工具参数只接受 files/sources；模型不能把预算/开关/路径/测试钩子等顶层字段透传。
  for (const key of Object.keys(args)) {
    if (key !== 'files' && key !== 'sources') {
      return { ok: false, error: '不支持的参数字段', code: 'office_spec_invalid' };
    }
  }
  try {
    const sources = normalizeSources(args.sources);
    if (sources instanceof Map === false) {
      return { ok: false, error: sources.error, code: sources.code };
    }
    const resolvedFiles = resolveSourceFiles(args.files, sources);
    // 直接复用 5A 的规格校验：白名单、文件名、行列与限额都在这里一次说清，
    // 归一化结果同时作为去重键与账本键的输入（同一份内容 = 同一个键）。
    const normalized = spec.normalizeSpec({ files: resolvedFiles });
    return { ok: true, args: { files: normalized.files } };
  } catch (error) {
    if (error instanceof OfficeError) {
      return { ok: false, error: error.message, code: error.code };
    }
    throw error;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 字节';
  if (bytes < 1024) return `${bytes} 字节`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const definition = Object.freeze({
  name: 'office_generate',
  description:
    `生成办公文件（${GENERATABLE_FORMATS.join(' / ')}）并作为本次任务的交付物。一次调用提交整组文件；` +
    '返回「已准备」和文件数量，文件要等任务完成后才能在任务里领取。' +
    '只能在已派发的任务里使用；模型只提供内容、文件名和格式，不提供路径。' +
    (XLSX_ENABLED
      ? 'format=xlsx 时提供结构化 workbook（WorkbookSpec v1：{version:1,sheets:[...]}），不得用纯文本/模板字段伪装表格或透传内部参数。'
      : ''),
  parameters,
  // 非 PDF 保持 20s；PDF 计划/调用经校验后才放宽到 95s，再由运行层取最早硬截止。
  timeoutMs: 20000,
  timeoutMsFor,
  readOnly: false,
  risk: 'reversible_write',
  // 只在任务策略显式列出时才对模型可见：主控直聊 allowedTools=null，看不到它。
  callOnly: true,
  validate,
  async handler(args, context = {}) {
    const taskId = context && context.taskId ? String(context.taskId) : '';
    const sourceText = context && typeof context.userText === 'string' ? context.userText : '';
    const sourceIntent = deliveryGuard.detectDeliveryIntent(sourceText);
    const executionForbidden = deliveryGuard.isFileExecutionForbidden(sourceText);
    if (
      sourceText &&
      (executionForbidden ||
        (!taskId &&
          context.taskType !== 'office.file.generate' &&
          sourceIntent.officeDeliveryRequested !== true))
    ) {
      return {
        ok: false,
        code: executionForbidden ? 'file_execution_not_requested' : 'office_delivery_not_requested',
        error: executionForbidden
          ? '本轮原文为能力咨询或明确禁止执行，拒绝创建办公文件。'
          : '本轮原文没有明确要求生成或转换办公文件，拒绝创建交付产物。',
        summary: executionForbidden
          ? '原文禁止办公文件生成'
          : '原文未授权办公文件生成',
      };
    }
    if (!taskId) {
      return {
        ok: false,
        code: 'office_task_context_required',
        error: '办公文件只能在已派发的任务中生成：请先把需求派发成任务，再由任务执行',
        summary: '未在任务上下文中调用',
      };
    }
    try {
      // 阶段 6A：任务带输出计划时，模型提交的文件必须先与计划一一匹配。
      // 模型只能提供内容，不能改目标格式/数量/名称。
      const normalized = spec.normalizeSpec({ files: args.files });
      const taskPlan =
        Array.isArray(context.outputPlan) && context.outputPlan.length
          ? context.outputPlan
          : null;
      if (taskPlan) plan.assertFilesMatchPlan(taskPlan, normalized.files);
      // 6D2A P1：缺失来源按"同名计划项"继承，绝不按全局唯一 ID 推断；
      // 多来源或独立文件保持无 sourceId，各自独立渲染。
      let resolvedWithSource = normalized.files;
      if (taskPlan) {
        const plannedByName = new Map(
          taskPlan.map(item => [String(item.name).toLowerCase(), item])
        );
        resolvedWithSource = normalized.files.map(file => {
          const item = plannedByName.get(String(file.name).toLowerCase());
          if (!file.sourceId && item && item.sourceId) {
            return { ...file, sourceId: item.sourceId };
          }
          return file;
        });
        plan.assertSourcesMatchPlan(taskPlan, resolvedWithSource);
      }
      // 阶段 6B P1：模板以用户计划为权威来源。模型省略 template 时按规范化
      // 文件名继承计划里的模板；显式冲突才拒绝；无计划才回落到模型值/默认。
      const resolvedFiles = plan.applyPlanTemplates(taskPlan, resolvedWithSource);
      if (taskPlan) plan.assertTemplatesMatchPlan(taskPlan, resolvedFiles);
      // 异步路径：单次渲染 + 实际字节计量；同步 prepareBundle 保留给旧调用方。
      const bundle = await service.prepareBundleAsync({
        taskId,
        spec: { files: resolvedFiles },
        signal: context.signal || null,
        // 任务截止时间与工具超时取较小值，排队/Worker/验证共用同一预算。
        deadlineAt: Number.isFinite(context.deadlineAt) ? context.deadlineAt : null,
      });
      const count = bundle.manifest.files.length;
      return {
        ok: true,
        // PR #304 二次复核：任务身份只取运行时绑定，模型不能指定或覆盖。
        taskId,
        taskType: typeof context.taskType === 'string' ? context.taskType : null,
        expectedDeliverables: Array.isArray(context.expectedDeliverables)
          ? context.expectedDeliverables.slice()
          : [],
        submitted: false,
        prepared: true,
        groupKey: bundle.groupKey,
        fileCount: count,
        // 只给模型看「有哪些文件」，不给 blobKey / 哈希 / 路径 / 下载地址。
        files: bundle.manifest.files.map(file => ({
          name: file.name,
          format: file.format,
          sizeBytes: file.sizeBytes,
        })),
        reused: bundle.reused === true,
        bytes: bundle.bytes,
        summary: bundle.reused
          ? `已复用 ${count} 个交付文件（${formatBytes(bundle.bytes)}）`
          : `已准备 ${count} 个交付文件（${formatBytes(bundle.bytes)}）`,
      };
    } catch (error) {
      if (error instanceof OfficeError) {
        return {
          ok: false,
          code: error.code,
          error: error.message,
          status: error.status,
          taskId,
          taskType: typeof context.taskType === 'string' ? context.taskType : null,
          ...(error.details ? { details: error.details } : {}),
          summary: error.code === 'office_output_mismatch' ? '交付文件与制作计划不一致' : '文件生成未完成',
        };
      }
      throw error;
    }
  },
});

module.exports = {
  definition,
  isEnabled,
  // 服务端能力声明（GET / 的 capabilities.officeFormats）：只列可生成的非测试格式。
  formats: () => GENERATABLE_FORMATS.slice(),
};
