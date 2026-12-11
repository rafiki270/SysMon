'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('sysmon', {
  dashboardInfo: () => ipcRenderer.invoke('dashboard:info'),
  connectDashboard: code => ipcRenderer.invoke('dashboard:connect', code),
  copyDashboard: () => ipcRenderer.invoke('dashboard:copy'),
  accountConfig: () => ipcRenderer.invoke('dashboard:accounts'),
  changeAccount: change => ipcRenderer.invoke('dashboard:change', change),
  refreshAccounts: () => ipcRenderer.invoke('dashboard:refresh'),
  snapshot: () => ipcRenderer.invoke('snapshot'),
  settings: () => ipcRenderer.invoke('settings'),
  updateSettings: patch => ipcRenderer.invoke('settings:update', patch),
  layout: layout => ipcRenderer.invoke('layout', layout),
  displays: () => ipcRenderer.invoke('displays'),
  selectDisplay: id => ipcRenderer.invoke('display', id),
  connectClaude: hostId => ipcRenderer.invoke('connect-claude', hostId),
  testDisplays: (list, opts) => ipcRenderer.invoke('test:displays', list, opts),
  testRealDisplays: () => ipcRenderer.invoke('test:real-displays'),
  testPlacement: () => ipcRenderer.invoke('test:placement'),
  testClaudeLogins: () => ipcRenderer.invoke('test:claude-logins'),
  onUpdate: fn => { const listener = (_, s) => fn(s); ipcRenderer.on('update', listener); return () => ipcRenderer.removeListener('update', listener); },
});
