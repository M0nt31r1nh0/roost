'use strict';
// Narrow bridge between the UI and the desktop shell.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel, fn) => {
  const h = (_e, ...args) => fn(...args);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('roostHost', {
  daemon: () => ipcRenderer.invoke('roost:daemon'),
  restartDaemon: () => ipcRenderer.invoke('roost:restart-daemon'),
  pickFolder: () => ipcRenderer.invoke('roost:pick-folder'),
  reveal: (p) => ipcRenderer.invoke('roost:reveal', p),
  openPath: (p) => ipcRenderer.invoke('roost:open-path', p),
  openIn: (app, dir) => ipcRenderer.invoke('roost:open-in', { app, dir }),
  openExternal: (url) => ipcRenderer.invoke('roost:open-external', url),
  installCli: () => ipcRenderer.invoke('roost:install-cli'),
  focusWindow: () => ipcRenderer.invoke('roost:focus-window'),
  setBadge: (n) => ipcRenderer.send('roost:badge', n),
  attention: () => ipcRenderer.send('roost:attention'),
  on: (event, fn) => on('roost:' + event, fn),
});
