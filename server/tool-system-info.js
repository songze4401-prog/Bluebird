/**
 * 只读 Agent 工具：返回本机操作系统、CPU、内存、Node.js 版本与系统 uptime。
 *
 * 安全边界：只访问 Node 内建 os 提供的系统指标和 process.version；不读取环境变量、
 * 文件、工作区或 Git 状态，也不启动脚本/子进程或进行网络访问。
 */
const os = require('os');

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数必须是 JSON 对象' };
  }
  if (Object.keys(args).length !== 0) {
    return { ok: false, error: 'system_info 不接受参数' };
  }
  return { ok: true, args: {} };
}

function collectSystemInfo() {
  const cpus = os.cpus();
  const firstCpu = cpus.length > 0 ? cpus[0] : null;
  return {
    system: {
      platform: os.platform(),
      type: os.type(),
      release: os.release(),
      architecture: os.arch(),
    },
    cpu: {
      model: firstCpu && typeof firstCpu.model === 'string' ? firstCpu.model : null,
      logical_cores: cpus.length,
    },
    memory: {
      total_bytes: os.totalmem(),
      free_bytes: os.freemem(),
    },
    node_version: process.version,
    uptime_seconds: Math.floor(os.uptime()),
  };
}

const definition = Object.freeze({
  name: 'system_info',
  description:
    '读取当前服务器的操作系统、CPU、内存、Node.js 版本和系统运行时间。只读，不访问文件、工作区、环境变量或 Git。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  timeoutMs: 1000,
  readOnly: true,
  risk: 'read',
  validate,
  handler(args) {
    const checked = validate(args);
    if (!checked.ok) {
      return { ok: false, code: 'invalid_args', error: checked.error };
    }
    return {
      ok: true,
      ...collectSystemInfo(),
      summary: '已读取系统、CPU、内存、Node.js 版本与系统 uptime 信息',
    };
  },
});

module.exports = { definition, validate, collectSystemInfo };
