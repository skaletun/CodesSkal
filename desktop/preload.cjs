const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codeskalDesktop', {
  isDesktop: true,
  platform: process.platform,
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  getInfo: () => ipcRenderer.invoke('app:info'),
  notify: (payload) => ipcRenderer.invoke('notify:show', payload || {}),
  onNavigate: (callback) => {
    const listener = (_event, route) => callback(String(route || '/'));
    ipcRenderer.on('codeskal:navigate', listener);
    return () => ipcRenderer.removeListener('codeskal:navigate', listener);
  },
});
