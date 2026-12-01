'use strict';

// O preload roda no sandbox: só o módulo "electron" está disponível aqui.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('bishop', {
  // Players embutidos, relativos a src/index.html.
  libs: {
    hls: '../node_modules/hls.js/dist/hls.min.js',
    mpegts: '../node_modules/mpegts.js/dist/mpegts.js'
  },

  pickM3U: () => ipcRenderer.invoke('dialog:pickM3U'),
  readFile: (p) => ipcRenderer.invoke('fs:readFile', p),

  // Só um File real (arrastado ou escolhido) tem caminho: a página não
  // consegue forjar um. Por isso é aqui que a leitura dele é autorizada.
  pathForFile: (file) => {
    try {
      const filePath = webUtils.getPathForFile(file);
      if (filePath) ipcRenderer.send('fs:approveDropped', filePath);
      return filePath;
    } catch { return ''; }
  },

  get: (url, opts) => ipcRenderer.invoke('net:get', url, opts),
  getEpg: (url, opts) => ipcRenderer.invoke('net:getEpg', url, opts),
  getJson: (url) => ipcRenderer.invoke('net:getJson', url),
  probe: (url) => ipcRenderer.invoke('net:probe', url),
  // VLC/mpv para o que o Chromium não toca (MKV, áudio AC3/E-AC3).
  externalPlayer: {
    open: (opts) => ipcRenderer.invoke('player:external', opts),
    detect: () => ipcRenderer.invoke('player:detectExternal'),
    // Sem parâmetros: o programa só é escolhido na janela do sistema.
    choose: () => ipcRenderer.invoke('player:choose'),
    reset: () => ipcRenderer.invoke('player:reset')
  },
  // Avisa quando o app passou a usar o DNS do Google/Cloudflare.
  onDnsFallback: (cb) => ipcRenderer.on('net:dnsFallback', () => cb()),

  store: {
    read: () => ipcRenderer.invoke('store:read'),
    write: (data) => ipcRenderer.invoke('store:write', data),
    // Como a configuração foi lida: ok, fresh (1ª abertura), recovered ou failed.
    status: () => ipcRenderer.invoke('store:status'),
    exportFile: () => ipcRenderer.invoke('store:export'),
    importFile: () => ipcRenderer.invoke('store:import'),
    openBackups: () => ipcRenderer.invoke('store:openBackups')
  },

  cache: {
    read: (key) => ipcRenderer.invoke('cache:read', key),
    write: (key, payload) => ipcRenderer.invoke('cache:write', key, payload),
    clear: () => ipcRenderer.invoke('cache:clear')
  },

  // A área de transferência do Electron não depende de foco nem de permissão.
  copyText: (text) => ipcRenderer.invoke('clipboard:writeText', text),

  setUserAgent: (ua) => ipcRenderer.invoke('config:setUserAgent', ua),
  keepAwake: (on) => ipcRenderer.invoke('power:keepAwake', on),
  appInfo: () => ipcRenderer.invoke('app:info'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  window: {
    minimize: () => ipcRenderer.invoke('window:action', 'minimize'),
    maximize: () => ipcRenderer.invoke('window:action', 'maximize'),
    close: () => ipcRenderer.invoke('window:action', 'close'),
    toggleFullscreen: () => ipcRenderer.invoke('window:action', 'fullscreen'),
    exitFullscreen: () => ipcRenderer.invoke('window:action', 'exit-fullscreen'),
    onState: (cb) => ipcRenderer.on('window:state', (_e, state) => cb(state))
  }
});
