// 预加载脚本：只把「是不是桌面壳」这类静态信息交给页面，
// 窗口控制走 Electron 的 titleBarOverlay（系统原生按钮），页面不需要 IPC 权限。
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('bluebirdDesktop', {
  isDesktop: true,
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
});
