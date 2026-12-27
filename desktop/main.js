// Bluebird 桌面主进程：
//   dev  → 直接加载 Metro（http://localhost:8081）
//   生产 → 启一个只读静态服务，加载 expo export 出来的 web-build
// 窗口用无边框 + Windows 原生标题栏按钮（titleBarOverlay），保留 Snap Layouts。
const { app, BrowserWindow, Menu, nativeTheme, shell, ipcMain, session, dialog } = require('electron');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');
const { startBackend } = require('./backend-process');
const { createWebPreviewManager } = require('./web-preview');

const isDev = process.argv.includes('--dev');
const DEV_URL = process.env.BLUEBIRD_DEV_URL || 'http://localhost:8081';
const BACKEND_URL = process.env.BLUEBIRD_BACKEND_URL || 'http://127.0.0.1:3000';
const WEB_ROOT = path.join(__dirname, 'web-build');
const TITLEBAR_HEIGHT = 40;
let localBackend = null;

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
      const relativePath = path.relative(WEB_ROOT, filePath);
      if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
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
  if (localBackend && request.headers['x-bluebird-desktop'] !== localBackend.token) {
    response.writeHead(403).end();
    return;
  }
  const upstream = new URL(localBackend?.url || BACKEND_URL);
  upstream.pathname = incoming.pathname.replace(/^\/api/, '');
  upstream.search = incoming.search;

  const headers = { ...request.headers };
  delete headers.host;
  // 同源代理的请求也会带 Origin/Referer（POST 一定有），
  // 后端 CORS 只放行 8081/19006，原样转发会被 403。
  // 这里去掉后按「原生客户端」处理（后端对无 Origin 请求直接放行）。
  delete headers.origin;
  delete headers.referer;
  delete headers['x-bluebird-desktop'];
  if (localBackend) headers.authorization = `Bearer ${localBackend.token}`;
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

// 页面里的浅/深偏好和系统主题是两套：壳把原生主题固定成深色，
// 只有渲染层把真实主题报上来才改窗口按钮颜色，否则浅色页面里
// 最小化/最大化/关闭会变成「看不见但能点」的白色按钮。
function applyWindowTheme(win, theme) {
  if (!win || win.isDestroyed()) return;
  win.setTitleBarOverlay({
    color: '#00000000',
    symbolColor: theme === 'light' ? '#151715' : '#f1f1ec',
    height: TITLEBAR_HEIGHT,
  });
}

ipcMain.on('desktop:window-theme', (event, theme) => {
  if (theme !== 'light' && theme !== 'dark') return;
  applyWindowTheme(BrowserWindow.fromWebContents(event.sender), theme);
});

// 顶栏「查看」菜单的真实窗口动作。
ipcMain.on('desktop:window-action', (event, action) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  switch (action) {
    case 'reload':
      win.webContents.reload();
      break;
    case 'toggle-fullscreen':
      win.setFullScreen(!win.isFullScreen());
      break;
    case 'toggle-devtools':
      win.webContents.toggleDevTools();
      break;
    case 'quit':
      app.quit();
      break;
    default:
      break;
  }
});

// 顶栏「编辑」菜单：角色命令由 WebContents 执行，粘贴等浏览器限制的能力也可用。
ipcMain.on('desktop:edit', (event, command) => {
  const contents = event.sender;
  switch (command) {
    case 'undo':
      contents.undo();
      break;
    case 'redo':
      contents.redo();
      break;
    case 'cut':
      contents.cut();
      break;
    case 'copy':
      contents.copy();
      break;
    case 'paste':
      contents.paste();
      break;
    case 'selectAll':
      contents.selectAll();
      break;
    default:
      break;
  }
});

ipcMain.handle('desktop:app-version', () => app.getVersion());

// ---------------------------------------------------------------- 内置网页视图
// 只有主窗口渲染进程能驱动网页视图；外部网页运行在独立 session，拿不到这些 IPC。
let webPreviewManager = null;
let webPreviewAppOrigins = [];

function webPreviewSenderOk(event) {
  const win = webPreviewManager && webPreviewManager._window;
  return Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
}

function bindWebPreview(win, appOrigins) {
  webPreviewAppOrigins = Array.isArray(appOrigins) ? appOrigins : [];
  webPreviewManager = createWebPreviewManager({
    window: win,
    electron: { WebContentsView: require('electron').WebContentsView, session, shell, app },
    appOrigins: webPreviewAppOrigins,
    emit: ({ type, payload }) => {
      if (!win.isDestroyed()) win.webContents.send(type, payload);
    },
  });
  webPreviewManager._window = win;
}

const WEB_PREVIEW_CHANNELS = [
  'web-preview:open',
  'web-preview:layout',
  'web-preview:back',
  'web-preview:reload',
  'web-preview:close',
  'web-preview:open-external',
  'web-preview:set-hidden',
];

ipcMain.handle('web-preview:open', (event, payload) => {
  if (!webPreviewSenderOk(event)) return { ok: false, reason: 'unauthorized_sender' };
  const data = payload && typeof payload === 'object' ? payload : {};
  return webPreviewManager.open({
    url: data.url,
    title: data.title,
    bounds: data.bounds,
  });
});

for (const channel of WEB_PREVIEW_CHANNELS.slice(1)) {
  ipcMain.on(channel, (event, payload) => {
    if (!webPreviewSenderOk(event)) return;
    const data = payload && typeof payload === 'object' ? payload : {};
    const viewId = data.viewId;
    if (!Number.isInteger(viewId)) return;
    switch (channel) {
      case 'web-preview:layout':
        webPreviewManager.layout({ viewId, bounds: data.bounds });
        break;
      case 'web-preview:back':
        webPreviewManager.back({ viewId });
        break;
      case 'web-preview:reload':
        webPreviewManager.reload({ viewId });
        break;
      case 'web-preview:close':
        webPreviewManager.close({ viewId });
        break;
      case 'web-preview:open-external':
        webPreviewManager.openExternal({ viewId });
        break;
      case 'web-preview:set-hidden':
        webPreviewManager.setHidden({ viewId, hidden: data.hidden });
        break;
      default:
        break;
    }
  });
}

function releaseWebPreview() {
  if (webPreviewManager) {
    webPreviewManager.dispose();
    webPreviewManager = null;
  }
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
  if (app.isPackaged) {
    const appOrigin = new URL(url).origin;
    win.webContents.on('will-navigate', (event, target) => {
      if (new URL(target).origin !== appOrigin) event.preventDefault();
    });
  }
  win.loadURL(url);

  // 外链与 target=_blank 一律交给系统浏览器，不在壳里开新窗口。
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: 'deny' };
  });

  // Electron 默认不弹右键菜单，输入框里的撤销/复制/粘贴全都用不了。
  // 输入框给完整编辑菜单，页面里只选中文字时给复制，其它区域不弹。
  win.webContents.on('context-menu', (_event, params) => {
    const contents = win.webContents;
    const flags = params.editFlags;
    const template = [];
    if (params.isEditable) {
      template.push(
        { label: '撤销', enabled: flags.canUndo, click: () => contents.undo() },
        { label: '重做', enabled: flags.canRedo, click: () => contents.redo() },
        { type: 'separator' },
        { label: '剪切', enabled: flags.canCut, click: () => contents.cut() },
        { label: '复制', enabled: flags.canCopy, click: () => contents.copy() },
        { label: '粘贴', enabled: flags.canPaste, click: () => contents.paste() },
        { type: 'separator' },
        { label: '全选', enabled: flags.canSelectAll, click: () => contents.selectAll() }
      );
    } else if (params.selectionText.trim()) {
      template.push(
        { label: '复制', click: () => contents.copy() },
        { type: 'separator' },
        { label: '全选', click: () => contents.selectAll() }
      );
    } else {
      return;
    }
    Menu.buildFromTemplate(template).popup({ window: win });
  });

  nativeTheme.on('updated', () => {
    if (!win.isDestroyed()) win.setTitleBarOverlay({ ...titleBarColors(), height: TITLEBAR_HEIGHT });
  });

  win.on('close', () => {
    saveWindowState(win);
    releaseWebPreview();
  });
  return win;
}

// 桌面 UI 固定深色主题：窗口底色与原生窗口按钮颜色必须跟着走，
// 否则浅色系统下会出现深色图标压在深色底上。
nativeTheme.themeSource = 'dark';

// 滚轮平滑滚动：Electron 默认没有 Chromium 的滚轮惯性动画，
// 每个刻度直接把列表瞬移约 100px，观感很"卡"。
// 必须在 app ready 前设置，ready 后加就不生效了。
app.commandLine.appendSwitch('enable-smooth-scrolling');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setAppUserModelId('com.bluebird.desktop');
  Menu.setApplicationMenu(null);

  let mainWindow = null;
  let backendProcess = null;
  let backendStopping = false;
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    try {
      if (app.isPackaged) {
        backendProcess = startBackend({ resourcesPath: process.resourcesPath, userData: app.getPath('userData') });
        localBackend = await backendProcess.ready;
      }
      const url = isDev ? DEV_URL : `http://127.0.0.1:${await startStaticServer()}/`;
      if (localBackend) {
        const appOrigin = new URL(url).origin;
        session.defaultSession.webRequest.onBeforeSendHeaders(
          { urls: ['http://127.0.0.1/*'] },
          (details, callback) => {
            const requestUrl = new URL(details.url);
            const isLocalApi = requestUrl.origin === appOrigin &&
              (requestUrl.pathname === '/api' || requestUrl.pathname.startsWith('/api/'));
            const sender = mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents;
            if (isLocalApi && sender && details.webContentsId === sender.id &&
                sender.getURL().startsWith(`${appOrigin}/`)) {
              details.requestHeaders['X-Bluebird-Desktop'] = localBackend.token;
            }
            callback({ requestHeaders: details.requestHeaders });
          }
        );
      }
      mainWindow = createWindow(url);
      // 网页视图禁止回指应用自身：dev 的 Metro origin 与生产静态服务 origin 都算应用 origin。
      bindWebPreview(mainWindow, [new URL(url).origin, 'http://127.0.0.1:3000', 'http://localhost:3000']);
    } catch (error) {
      console.error(error);
      if (app.isPackaged) dialog.showErrorBox('Bluebird 无法启动', error.message);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', event => {
    if (!backendProcess) return;
    event.preventDefault();
    if (backendStopping) return;
    backendStopping = true;
    const processToStop = backendProcess;
    processToStop.stop().catch(error => console.error(error.message)).finally(() => {
      backendProcess = null;
      app.quit();
    });
  });
}
