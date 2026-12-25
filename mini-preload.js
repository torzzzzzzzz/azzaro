const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('mini', { close: () => ipcRenderer.send('mini-close') });
