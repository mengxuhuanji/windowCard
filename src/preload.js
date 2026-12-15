'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cardAPI', {
  getState: () => ipcRenderer.invoke('card:get-state'),
  onState: (callback) => {
    ipcRenderer.on('card:state', (_event, state) => callback(state));
  },
  reload: () => ipcRenderer.send('card:reload'),
  quit: () => ipcRenderer.send('card:quit'),
  dragStart: () => ipcRenderer.send('card:drag-start'),
  dragMove: () => ipcRenderer.send('card:drag-move'),
  dragEnd: () => ipcRenderer.send('card:drag-end'),
});
