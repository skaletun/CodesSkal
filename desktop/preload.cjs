const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codeskalDesktop', {
  isDesktop: true,
  platform: process.platform,
  openFolder: () => ipcRenderer.invoke('dialog:openFolder'),
  getInfo: () => ipcRenderer.invoke('app:info'),
  notify: (payload) => ipcRenderer.invoke('notify:show', payload || {}),
  updates: {
    getState: () => ipcRenderer.invoke('updates:get'),
    start: (target) => ipcRenderer.invoke('updates:start', target),
    install: (snapshot) => ipcRenderer.invoke('updates:install', snapshot),
    resume: () => ipcRenderer.invoke('updates:resume'),
    clearResume: (id) => ipcRenderer.invoke('updates:resume-clear', id),
    subscribe: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('updates:state', listener);
      return () => ipcRenderer.removeListener('updates:state', listener);
    },
  },
  onNavigate: (callback) => {
    const listener = (_event, route) => callback(String(route || '/'));
    ipcRenderer.on('codeskal:navigate', listener);
    return () => ipcRenderer.removeListener('codeskal:navigate', listener);
  },
});
