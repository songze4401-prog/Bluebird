// Metro 默认会扫描整个项目根目录。桌面壳的依赖、WinUI 的构建产物、
// 服务端数据目录都与前端打包无关，却会把 Windows 上的文件扫描拖到数分钟
// （实测 web bundle 一次 700s）。这里把它们从 file map 里排除，
// dev 与 export 都只扫真正会参与打包的目录。
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

const IGNORED_PATHS = [
  'desktop/node_modules',
  'desktop/web-build',
  'desktop/dist',
  'desktop-win',
  'desktop-win.untracked-bak',
  'server/data',
  'artifacts',
  'eval-baselines',
  'documents',
];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

config.resolver.blockList = IGNORED_PATHS.map(
  (relative) => new RegExp(`^${escapeRegExp(path.join(__dirname, relative))}[/\\\\].*`)
);

module.exports = config;
