const fs = require('node:fs');
const path = require('node:path');
const { startBackend } = require('./backend-process');

const stage = process.env.BLUEBIRD_PACKAGE_STAGE;
if (!stage || !path.isAbsolute(stage)) throw new Error('请通过 npm run dist 准备安装资源');

module.exports = {
  appId: 'com.bluebird.desktop',
  productName: 'Bluebird',
  extraMetadata: { version: require('../package.json').version },
  directories: { output: process.env.BLUEBIRD_PACKAGE_OUTPUT },
  ...(process.env.BLUEBIRD_PACKAGE_ELECTRON_DIST
    ? { electronDist: process.env.BLUEBIRD_PACKAGE_ELECTRON_DIST }
    : {}),
  files: ['main.js', 'preload.js', 'backend-process.js', 'web-build/**/*', 'package.json'],
  extraResources: ['backend', 'node', 'office', 'fonts', 'notices'].map(name => ({
    from: path.join(stage, name),
    to: name,
  })),
  afterPack: async ({ appOutDir }) => {
    // The backend runs under its bundled Node, outside Electron's application
    // archive. The default resource matcher excludes nested node_modules.
    const dependencies = path.join(stage, 'backend', 'node_modules');
    const target = path.join(appOutDir, 'resources', 'backend', 'node_modules');
    fs.cpSync(dependencies, target, { recursive: true });
    // Start only the staged files, before they become an installer.
    const userData = fs.mkdtempSync(path.join(stage, 'smoke-profile-'));
    let backend;
    try {
      backend = startBackend({ resourcesPath: path.join(appOutDir, 'resources'), userData });
      const { url, token } = await backend.ready;
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const { capabilities } = await response.json();
      if (!['docx', 'pdf', 'xlsx'].every(format => capabilities.officeFormats.includes(format))) {
        throw new Error('打包后的后端缺少 Word、PDF 或 Excel 生成能力');
      }
      const policy = await fetch(`${url}/agent-policy`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!policy.ok) throw new Error('打包后的本地后端鉴权验证失败');
    } finally {
      if (backend) await backend.stop();
      if (path.dirname(userData) === stage) fs.rmSync(userData, { recursive: true, force: true });
    }
  },
  win: { target: 'nsis' },
  nsis: { oneClick: false, perMachine: false },
};
