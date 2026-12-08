/**
 * 审批请求清单的运行层校验（P2 的 ② 请求清单级授权）。
 *
 * 背景：审批记录此前只冻结「工具名集合 + 字节上限」，批准的是空白支票——
 * 审批人看不到要写哪个文件、要跑哪条命令，事后也无法审计批准过什么。
 * 任务现在可以声明 writePaths / execCommands，审批执行时把清单冻结到任务上，
 * 运行层用本模块校验「本次调用 ⊆ 清单」。
 *
 * 语义：
 * - 清单为空（未声明）→ 放行，维持原有「工具级 + 字节上限」授权，老任务不受影响；
 * - 写类工具：path / from / to 里出现的每个路径都必须命中清单（规范化后精确匹配）；
 * - 命令类工具：command 必须命中清单（args 仍由工具层逐项校验，不在此列）。
 *
 * 纯函数、只依赖 workspace-tool-sets 常量，便于单测。
 */
const {
  WORKSPACE_WRITE_TOOLS,
  WORKSPACE_COMMAND_TOOLS,
} = require('./workspace-tool-sets');

/** 清单路径规范化：去空白、去掉开头的 `./`，其余保持原样（不做路径解析）。 */
function normalizePlanPath(value) {
  return String(value === undefined || value === null ? '' : value)
    .trim()
    .replace(/^\.\//, '');
}

function planAllowsToolCall(plan, name, args) {
  if (!plan || typeof plan !== 'object') return { ok: true };
  const paths = Array.isArray(plan.paths) ? plan.paths : [];
  const commands = Array.isArray(plan.commands) ? plan.commands : [];
  const callArgs = args && typeof args === 'object' ? args : {};

  if (WORKSPACE_WRITE_TOOLS.includes(name)) {
    if (!paths.length) return { ok: true };
    const used = [callArgs.path, callArgs.from, callArgs.to]
      .filter(value => typeof value === 'string' && value.trim())
      .map(normalizePlanPath);
    if (!used.length) {
      return {
        ok: false,
        code: 'write_plan_exceeded',
        error: '审批清单限制了写入路径，但本次调用没有可识别的路径参数',
      };
    }
    for (const item of used) {
      if (!paths.includes(item)) {
        return {
          ok: false,
          code: 'write_plan_exceeded',
          error: `路径不在审批清单内：${item}（清单：${paths.join('、')}）`,
        };
      }
    }
    return { ok: true };
  }

  if (WORKSPACE_COMMAND_TOOLS.includes(name)) {
    if (!commands.length) return { ok: true };
    const command = String(callArgs.command === undefined || callArgs.command === null ? '' : callArgs.command).trim();
    if (!commands.includes(command)) {
      return {
        ok: false,
        code: 'exec_plan_exceeded',
        error: `命令不在审批清单内：${command || '(空)'}（清单：${commands.join('、')}）`,
      };
    }
    return { ok: true };
  }

  return { ok: true };
}

module.exports = { normalizePlanPath, planAllowsToolCall };
