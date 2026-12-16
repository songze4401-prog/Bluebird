// 预加载脚本：只把「是不是桌面壳」这类静态信息和少量窗口外观同步交给页面，
// 窗口控制仍走 Electron 的 titleBarOverlay（系统原生按钮）。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bluebirdDesktop', {
  isDesktop: true,
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
  // 浅色页面里窗口按钮必须换成深色图标，否则按钮存在但看不见。
  setWindowTheme: (theme) => ipcRenderer.send('desktop:window-theme', theme),
  // 顶栏「查看」菜单：重载 / 全屏 / 开发者工具 / 退出。
  performWindowAction: (action) => ipcRenderer.send('desktop:window-action', action),
  // 顶栏「编辑」菜单：撤销/重做/剪切/复制/粘贴/全选，交给 WebContents 执行。
  performEdit: (command) => ipcRenderer.send('desktop:edit', command),
  getAppVersion: () => ipcRenderer.invoke('desktop:app-version'),
});
