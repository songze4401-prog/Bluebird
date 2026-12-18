// 打桌面用的 web 产物。
// 默认 API 走同源 /api：由 Electron 主进程（或本地预览服务）代理到
// 127.0.0.1:3000，避免后端 CORS 只放行 8081/19006 的问题。
// 想直连远端时覆盖：EXPO_PUBLIC_API_URL=http://x.x.x.x:3000 npm run build:web
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const result = spawnSync(
  'npx',
  ['expo', 'export', '--platform', 'web', '--output-dir', 'desktop/web-build'],
  {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: true,
    env: {
      ...process.env,
      EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL || '/api',
    },
  }
);

process.exit(result.status ?? 1);
