'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, payload) {
  return ipcRenderer.invoke(channel, payload);
}

contextBridge.exposeInMainWorld('gptTunnel', {
  getState: () => invoke('app:get-state'),
  previewProfile: (input) => invoke('profiles:preview', input),
  getProfile: (id) => invoke('profiles:get', id),
  saveProfile: (payload) => invoke('profiles:save', payload),
  deleteProfile: (id) => invoke('profiles:delete', id),
  activate: (id) => invoke('profiles:activate', id),
  reconnect: () => invoke('proxy:reconnect'),
  dismissError: () => invoke('proxy:dismiss-error'),
  installXray: () => invoke('xray:install'),
  chooseXray: () => invoke('xray:choose'),
  resetXrayPath: () => invoke('xray:reset-path'),
  setLaunchAtLogin: (value) => invoke('settings:set', { key: 'launchAtLogin', value }),
  openChat: () => invoke('app:open-chat'),
  openManager: () => invoke('app:open-manager'),
  quit: () => invoke('app:quit'),
  onState: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  onInstallProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('xray-install-progress', listener);
    return () => ipcRenderer.removeListener('xray-install-progress', listener);
  }
});
