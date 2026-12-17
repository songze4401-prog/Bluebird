const { fork } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function startBackend({ resourcesPath, userData }) {
  const executable = path.join(resourcesPath, 'node', 'node.exe');
  const backend = path.join(resourcesPath, 'backend');
  const soffice = path.join(resourcesPath, 'office', 'program', 'soffice.com');
  const fonts = path.join(resourcesPath, 'fonts');
  for (const required of [executable, path.join(backend, 'server', 'index.js'), soffice, fonts]) {
    if (!fs.existsSync(required)) throw new Error(`安装资源缺失：${path.basename(required)}`);
  }

  const token = randomBytes(32).toString('hex');
  // Packaged instances must not pick up development settings from the parent shell.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:BLUEBIRD_|NODE_|ELECTRON_)/i.test(key)
  ));
  Object.assign(env, {
    NODE_ENV: 'production',
    PORT: '0',
    BLUEBIRD_BIND_HOST: '127.0.0.1',
    BLUEBIRD_DATA_DIR: path.join(userData, 'backend-data'),
    BLUEBIRD_WORKSPACE_DIR: path.join(userData, 'workspace'),
    BLUEBIRD_API_TOKEN: token,
    BLUEBIRD_AGENT_TOOLS: '1',
    // 包体默认全开工具：模型未声明 tools 时按支持处理，工作区/技能工具直接注册。
    // workspace_exec 仍受只读白名单、工作区 cwd、逐次确认与超时约束。
    BLUEBIRD_DEFAULT_TOOLS: '1',
    // 发行版不展示内置 DeepSeek 供应商卡片；默认模型回退到自定义供应商。
    BLUEBIRD_HIDE_BUILTIN_PROVIDER: '1',
    BLUEBIRD_WORKSPACE_TOOLS: '1',
    BLUEBIRD_WORKSPACE_EXEC_ALLOW: '1',
    BLUEBIRD_SKILLS: '1',
    BLUEBIRD_OFFICE_TOOLS: '1',
    BLUEBIRD_OFFICE_DOCX: '1',
    BLUEBIRD_OFFICE_XLSX: '1',
    BLUEBIRD_OFFICE_PDF: '1',
    BLUEBIRD_OFFICE_PAGE_PREVIEW: '1',
    BLUEBIRD_OFFICE_SOFFICE: soffice,
    BLUEBIRD_OFFICE_PREVIEW_FONTS: fonts,
  });

  const child = fork(path.join(backend, 'backend-entry.js'), [backend], {
    execPath: executable,
    execArgv: [],
    cwd: backend,
    env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  // There are no stdio streams to drain. The Windows IPC channel may already
  // be disconnected by stop(), so wait for process exit directly.
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('本地后端启动超时')), 30000);
    const finish = (error, port) => {
      clearTimeout(timeout);
      child.removeListener('message', onMessage);
      if (error) reject(error);
      else resolve({ token, url: `http://127.0.0.1:${port}` });
    };
    function onMessage(message) {
      const port = message?.port;
      if (message?.type === 'ready' && Number.isInteger(port) && port > 0 && port <= 65535) {
        finish(null, port);
      }
    }
    child.on('message', onMessage);
    child.on('error', () => finish(new Error('无法启动本地后端进程')));
    child.once('exit', code => finish(new Error(`本地后端已退出（${code ?? '信号终止'}）`)));
  });

  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.connected) child.disconnect();
    const timeout = setTimeout(() => child.kill(), 3000);
    let shutdownDeadline;
    try {
      await Promise.race([exited, new Promise((_, reject) => {
        shutdownDeadline = setTimeout(() => reject(new Error('本地后端退出超时')), 5000);
      })]);
    } finally {
      clearTimeout(timeout);
      clearTimeout(shutdownDeadline);
    }
  }
  return { ready, stop };
}

module.exports = { startBackend };
