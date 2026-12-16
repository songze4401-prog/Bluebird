const fs = require('node:fs');
const path = require('node:path');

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
    require.resolve('dotenv', { paths: [path.dirname(target)] });
  },
  win: { target: 'nsis' },
  nsis: { oneClick: false, perMachine: false },
};
