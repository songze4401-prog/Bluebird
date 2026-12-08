/**
 * 工作区「会改动内容」的工具集合：审批触发与授权范围的单一真源。
 *
 * 为什么单独一个模块：审批触发（router）、授权冻结（approvals）、任务白名单（manifest）
 * 三处都要判断「这个任务要不要动工作区」。以前每处各写一份工具名，P1 加了 edit/move/delete、
 * P2 加了 exec 之后任务侧全部掉队——新增工具必须只登记一次，其余三处自动跟随。
 *
 * 本模块刻意不 require 任何东西（纯常量叶节点），任何模块引它都不会引入循环依赖。
 */
// 写类：改动工作区文件内容，授权范围 = workspace.write（可被 BLUEBIRD_WORKSPACE_AUTO_CONFIRM 豁免）。
const WORKSPACE_WRITE_TOOLS = Object.freeze([
  'workspace_write',
  'workspace_edit',
  'workspace_move',
  'workspace_delete',
]);

// 命令类：在工作区里启动子进程，授权范围 = workspace.exec（永不被自动确认豁免）。
const WORKSPACE_COMMAND_TOOLS = Object.freeze(['workspace_exec']);

const WORKSPACE_MUTATING_TOOLS = Object.freeze([
  ...WORKSPACE_WRITE_TOOLS,
  ...WORKSPACE_COMMAND_TOOLS,
]);

module.exports = {
  WORKSPACE_WRITE_TOOLS,
  WORKSPACE_COMMAND_TOOLS,
  WORKSPACE_MUTATING_TOOLS,
};
