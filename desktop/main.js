// Bluebird 桌面主进程：
//   dev  → 直接加载 Metro（http://localhost:8081）
//   生产 → 启一个只读静态服务，加载 expo export 出来的 web-build
// 窗口用无边框 + Windows 原生标题栏按钮（titleBarOverlay），保留 Snap Layouts。
const { app, BrowserWindow, Menu, nativeTheme, shell } = require('electron');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');

const isDev = process.argv.includes('--dev');
const DEV_URL = process.env.BLUEBIRD_DEV_URL || 'http://localhost:8081';
const BACKEND_URL = process.env.BLUEBIRD_BACKEND_URL || 'http://127.0.0.1:3000';
const WEB_ROOT = path.join(__dirname, 'web-build');
const TITLEBAR_HEIGHT = 40;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

function startStaticServer() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(path.join(WEB_ROOT, 'index.html'))) {
      reject(new Error(`找不到 web 产物：${WEB_ROOT}，先执行 npm run build:web`));
      return;
    }

    const server = http.createServer((request, response) => {
      const url = new URL(request.url || '/', 'http://127.0.0.1');

      // /api/* 同源代理到后端：页面与 API 同源，不触发后端 CORS 放行列表。
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        proxyToBackend(request, response);
        return;
      }

      let filePath = path.join(WEB_ROOT, decodeURIComponent(url.pathname));
      // 目录穿越保护：解析后必须仍在 web-build 内。
      if (!path.resolve(filePath).startsWith(path.resolve(WEB_ROOT))) {
        response.writeHead(403).end();
        return;
      }
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      }
      if (!fs.existsSync(filePath)) {
        // SPA 回退：路径全部交给前端。
        filePath = path.join(WEB_ROOT, 'index.html');
      }
      response.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      fs.createReadStream(filePath).pipe(response);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

/**
 * 把 /api/xxx 转发到 BACKEND_URL/xxx。
 * 请求体与响应体都用 pipe：/chat/stream 的 SSE、上传的 multipart 都不能攒包。
 */
function proxyToBackend(request, response) {
  const incoming = new URL(request.url || '/', 'http://127.0.0.1');
  const upstream = new URL(incoming.pathname.replace(/^\/api/, '') + incoming.search, BACKEND_URL);

  const headers = { ...request.headers };
  delete headers.host;
  headers.host = upstream.host;

  const proxyRequest = http.request({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port,
    path: upstream.pathname + upstream.search,
    method: request.method,
    headers,
  }, (proxyResponse) => {
    response.writeHead(proxyResponse.statusCode || 502, proxyResponse.headers);
    proxyResponse.pipe(response);
  });

  proxyRequest.on('error', () => {
    if (!response.headersSent) response.writeHead(502, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: '后端不可用', code: 'backend_unreachable' }));
  });

  request.pipe(proxyRequest);
}

function stateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function readWindowState() {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (Number.isFinite(state.width) && Number.isFinite(state.height)) {
      return { width: state.width, height: state.height, x: state.x, y: state.y };
    }
  } catch {
    // 首次启动或文件损坏：用默认尺寸。
  }
  return { width: 1280, height: 840 };
}

function saveWindowState(win) {
  try {
    const bounds = win.getNormalBounds();
    fs.writeFileSync(stateFile(), JSON.stringify({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
    }));
  } catch {
    // 状态没存上不影响使用。
  }
}

function titleBarColors() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: '#00000000', symbolColor: dark ? '#f1f1ec' : '#151715' };
}

function createWindow(url) {
  const state = readWindowState();
  const win = new BrowserWindow({
    ...state,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    title: 'Bluebird',
    // Windows 上交给 titleBarStyle:hidden + titleBarOverlay：
    // 保留系统原生最小化/最大化/关闭（Snap Layouts 可用），页面自绘标题栏。
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...titleBarColors(), height: TITLEBAR_HEIGHT },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17181a' : '#f7f7f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => win.show());
  win.loadURL(url);

  // 外链与 target=_blank 一律交给系统浏览器，不在壳里开新窗口。
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: 'deny' };
  });

  nativeTheme.on('updated', () => {
    if (!win.isDestroyed()) win.setTitleBarOverlay({ ...titleBarColors(), height: TITLEBAR_HEIGHT });
  });

  win.on('close', () => saveWindowState(win));
  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.bluebird.desktop');
  Menu.setApplicationMenu(null);

  let mainWindow = null;
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    try {
      const url = isDev ? DEV_URL : `http://127.0.0.1:${await startStaticServer()}/`;
      mainWindow = createWindow(url);
    } catch (error) {
      console.error(error);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
