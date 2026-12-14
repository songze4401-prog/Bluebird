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
    if (meta.generatable !== true) {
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
    return { name, format, sourceId };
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
 * 顺序不参与匹配（用户可能换顺序），但漏项/多项/错格式都必须失败。
 */
function assertFilesMatchPlan(plan, files) {
  if (!Array.isArray(plan) || plan.length === 0) return true;
  const actual = Array.isArray(files) ? files : [];
  const planned = new Map();
  for (const item of plan) {
    planned.set(String(item.name).toLowerCase(), item);
  }
  const used = new Set();
  const problems = { missing: [], extra: [], formatMismatch: [] };
  for (const file of actual) {
    const key = String((file && file.name) || '').toLowerCase();
    const item = planned.get(key);
    if (!item) {
      problems.extra.push(String((file && file.name) || ''));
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
  if (problems.missing.length || problems.extra.length || problems.formatMismatch.length) {
    throw mismatch(problems);
  }
  return true;
}

/** 清单条目与计划同样一一匹配（提交前第二道闸）。 */
function assertManifestMatchesPlan(plan, manifestFiles) {
  return assertFilesMatchPlan(plan, manifestFiles);
}

module.exports = {
  SOURCE_ID_RE,
  normalizeOutputPlan,
  assertFilesMatchPlan,
  assertManifestMatchesPlan,
};
