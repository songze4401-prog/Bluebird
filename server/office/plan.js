/* global module */
/**
 * 阶段 6A：结构化输出计划（outputPlan）。
 *
 * 三层对象必须分开（任务书 §一）：
 *   1. 用户制作规格 —— outputPlan：要做哪几个文件（名称/格式/来源）；
 *   2. 模型提交内容 —— office_generate 的 files（正文/表格）；
 *   3. 最终文件 —— 清单里的字节与哈希。
 *
 * 本模块只负责第 1 层：规范化、去重、与第 2 层做一一匹配。
 * 它不读磁盘、不认识任务/会话，也不渲染任何东西。
 *
 * 兼容：旧请求没有 outputPlan；此时工具与提交校验都跳过匹配，
 * 沿用 5B 的「模型提交什么就交付什么」规则，行为不变。
 */
const spec = require('./spec');
const docxTemplates = require('./docx/templates');
const { OfficeError } = require('./errors');

// sourceId 是模型侧的内容键（sources 的键名），不是路径或文件名。
const SOURCE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function invalid(message, details = null) {
  return new OfficeError('office_output_plan_invalid', message, 400, details);
}

function limitExceeded(message, details = null) {
  return new OfficeError('office_spec_limit_exceeded', message, 413, details);
}

/**
 * 规范化 outputPlan。返回 [{ name, format, sourceId }]，顺序即用户给出的顺序。
 *
 * 规则：
 *   - 1..maxFiles 项，不能为空；
 *   - 格式必须在服务端格式表里且当前可生成（关闭的格式不能新建）；
 *   - 文件名走与交付完全相同的规则（扩展名/非法字符/保留名/长度）；
 *   - 组内重名（大小写不敏感）直接拒绝；
 *   - sourceId 可选；给了就必须是安全标识符。
 */
function normalizeOutputPlan(raw, { limits = spec.LIMITS } = {}) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('outputPlan 必须是非空数组', { field: 'outputPlan' });
  }
  if (raw.length > limits.maxFiles) {
    throw limitExceeded(`outputPlan 最多 ${limits.maxFiles} 项`, {
      field: 'outputPlan',
      items: raw.length,
    });
  }
  const seen = new Set();
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalid('outputPlan 的每一项必须是对象', { index });
    }
    const format = typeof item.format === 'string' ? item.format.trim().toLowerCase() : '';
    const meta = spec.FORMATS[format];
    if (!meta) {
      throw new OfficeError('office_format_unsupported', '不支持的文件格式', 400, {
        index,
        format: format || null,
        allowed: spec.capabilityFormats(),
      });
    }
    if (!spec.isGeneratable(format)) {
      throw new OfficeError('office_format_unavailable', '该格式当前不可生成', 409, {
        index,
        format,
      });
    }
    const name = spec.normalizeFileName(item.name, format, { limits });
    const key = name.toLowerCase();
    if (seen.has(key)) {
      throw invalid(`outputPlan 里存在重名：${name}`, { index, name });
    }
    seen.add(key);
    let sourceId = null;
    if (item.sourceId !== undefined && item.sourceId !== null && item.sourceId !== '') {
      const value = String(item.sourceId).trim();
      if (!SOURCE_ID_RE.test(value)) {
        throw invalid('sourceId 必须是 1–64 位字母、数字、下划线或短横线', {
          index,
          sourceId: value,
        });
      }
      sourceId = value;
    }
    // 阶段 6B：Word 模板随计划持久化；缺省取默认模板，非法值显式拒绝。
    const template =
      format === 'docx' || format === 'pdf'
        ? docxTemplates.normalizeTemplate(item.template, `outputPlan[${index}].template`)
        : null;
    return { name, format, sourceId, ...(template ? { template } : {}) };
  });
}

function mismatch(problems) {
  return new OfficeError(
    'office_output_mismatch',
    '交付文件与制作计划不一致：名称、格式、数量必须一一匹配',
    409,
    problems
  );
}

/**
 * 计划与一组文件的一一匹配：按规范化名称（大小写不敏感）对齐，再比格式与数量。
 *
 * 三条硬规则（阶段 6A 验收 P2）：
 *   - 实际文件数量必须与计划数量一致；
 *   - 同一个计划项只能被匹配一次：`report.md` 与 `REPORT.md` 同时出现时，
 *     第二个不是"顺序不同"，而是重复交付；
 *   - 顺序不参与匹配（用户可以换顺序），但漏项/多项/错格式/重复都必须失败。
 */
function assertFilesMatchPlan(plan, files) {
  if (!Array.isArray(plan) || plan.length === 0) return true;
  const actual = Array.isArray(files) ? files : [];
  const planned = new Map();
  const problems = { missing: [], extra: [], formatMismatch: [], duplicates: [] };

  // 计划内部重名理论上已被 normalizeOutputPlan 拒绝；这里仍防御性记录，
  // 避免调用方绕过规范化直接传入重复计划时把同一个计划项匹配两次。
  for (const item of plan) {
    const key = String(item.name).toLowerCase();
    if (planned.has(key)) problems.duplicates.push(String(item.name));
    planned.set(key, item);
  }

  if (actual.length !== plan.length) {
    problems.countMismatch = { planned: plan.length, actual: actual.length };
  }

  const used = new Set();
  for (const file of actual) {
    const name = String((file && file.name) || '');
    const key = name.toLowerCase();
    const item = planned.get(key);
    if (!item) {
      problems.extra.push(name);
      continue;
    }
    if (used.has(key)) {
      // 同一个计划项第二次出现（大小写不敏感）：拒绝，不静默忽略。
      problems.duplicates.push(name);
      continue;
    }
    used.add(key);
    if (String(item.format) !== String(file.format)) {
      problems.formatMismatch.push({
        name: file.name,
        expected: item.format,
        actual: file.format,
      });
    }
  }
  for (const item of plan) {
    if (!used.has(String(item.name).toLowerCase())) problems.missing.push(item.name);
  }
  const hasProblem =
    problems.missing.length > 0 ||
    problems.extra.length > 0 ||
    problems.formatMismatch.length > 0 ||
    problems.duplicates.length > 0 ||
    Boolean(problems.countMismatch);
  if (hasProblem) {
    throw mismatch(problems);
  }
  return true;
}

/**
 * 6D2A P1：来源也必须按规范化名称逐项对齐。
 *
 * 名称/格式匹配只证明"交付的是计划点的那份文件"，不证明内容来自计划指定的源。
 * 模型把 PDF 引到另一个 sourceId 时，即使名称和模板都对，也必须拒绝。
 * 计划没写 sourceId 的独立文件不能从其它文件或全局唯一 ID 推断同源。
 */
function assertSourcesMatchPlan(plan, files) {
  if (!Array.isArray(plan) || plan.length === 0) return true;
  const byName = new Map(plan.map(item => [String(item.name).toLowerCase(), item]));
  const problems = [];
  for (const file of Array.isArray(files) ? files : []) {
    const item = byName.get(String((file && file.name) || '').toLowerCase());
    if (!item) continue; // 名称/格式不符已由 assertFilesMatchPlan 拒绝
    const expected = item.sourceId || null;
    const actual = file && file.sourceId ? String(file.sourceId) : null;
    if (expected !== actual) {
      problems.push({
        name: file.name,
        field: 'sourceId',
        expected,
        actual,
      });
    }
  }
  if (problems.length) {
    throw new OfficeError(
      'office_source_conflict',
      '交付文件的同源引用与制作计划不一致',
      409,
      problems
    );
  }
  return true;
}

/** 清单条目与计划同样一一匹配（提交前第二道闸）。 */
function assertManifestMatchesPlan(plan, manifestFiles) {
  return assertFilesMatchPlan(plan, manifestFiles);
}

/**
 * 用用户计划解析每份 DOCX 的最终模板（阶段 6B P1）：
 *   - 计划里有同名项 → 计划模板是权威来源；模型显式冲突才拒绝，省略则继承；
 *   - 计划里没有该项（无计划 / 旧任务）→ 用模型显式值，缺省 minutes。
 * 按规范化文件名匹配，与数组顺序无关；返回新数组，不修改入参。
 */
function applyPlanTemplates(plan, files) {
  const byName = new Map(
    (Array.isArray(plan) ? plan : []).map(item => [String(item.name).toLowerCase(), item])
  );
  return (Array.isArray(files) ? files : []).map(file => {
    if (!file || (file.format !== 'docx' && file.format !== 'pdf')) return file;
    const item = byName.get(String(file.name).toLowerCase());
    if (!item) {
      return { ...file, template: file.template || docxTemplates.DEFAULT_TEMPLATE };
    }
    const planned = item.template || docxTemplates.DEFAULT_TEMPLATE;
    if (file.templateExplicit === true && file.template !== planned) {
      throw new OfficeError('office_template_mismatch', '文档模板与制作计划不一致', 409, {
        name: file.name,
        expected: planned,
        actual: file.template,
      });
    }
    return { ...file, template: planned };
  });
}

/**
 * 模板一致性（阶段 6B）：DOCX 文件必须使用任务计划里用户选的模板。
 * 模型只能在 document 里写内容，不能通过 template 覆盖用户选择。
 */
function assertTemplatesMatchPlan(plan, files) {
  if (!Array.isArray(plan) || plan.length === 0) return true;
  const byName = new Map(plan.map(item => [String(item.name).toLowerCase(), item]));
  for (const file of Array.isArray(files) ? files : []) {
    if (!file || file.format !== 'docx') continue;
    const item = byName.get(String(file.name).toLowerCase());
    if (!item) continue; // 名称/格式不符已由 assertFilesMatchPlan 拒绝
    const expected = item.template || docxTemplates.DEFAULT_TEMPLATE;
    const actual = file.template || docxTemplates.DEFAULT_TEMPLATE;
    if (expected !== actual) {
      throw new OfficeError('office_template_mismatch', '文档模板与制作计划不一致', 409, {
        name: file.name,
        expected,
        actual,
      });
    }
  }
  return true;
}

module.exports = {
  SOURCE_ID_RE,
  normalizeOutputPlan,
  assertFilesMatchPlan,
  assertSourcesMatchPlan,
  assertManifestMatchesPlan,
  applyPlanTemplates,
  assertTemplatesMatchPlan,
};
