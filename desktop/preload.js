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

  // 内置网页视图：只暴露命令白名单。外部网页运行在独立 session、不挂本 preload，
  // 因此拿不到这些能力；主进程还会再校验 event.sender 必须是主窗口。
  webPreview: {
    open: (payload) => ipcRenderer.invoke('web-preview:open', payload),
    layout: (payload) => ipcRenderer.send('web-preview:layout', payload),
    back: (viewId) => ipcRenderer.send('web-preview:back', { viewId }),
    reload: (viewId) => ipcRenderer.send('web-preview:reload', { viewId }),
    close: (viewId) => ipcRenderer.send('web-preview:close', { viewId }),
    openExternal: (viewId) => ipcRenderer.send('web-preview:open-external', { viewId }),
    setHidden: (viewId, hidden) => ipcRenderer.send('web-preview:set-hidden', { viewId, hidden }),
    onState: (listener) => {
      const handler = (_event, payload) => listener(payload);
      ipcRenderer.on('web-preview:state', handler);
      return () => ipcRenderer.removeListener('web-preview:state', handler);
    },
  },
});
