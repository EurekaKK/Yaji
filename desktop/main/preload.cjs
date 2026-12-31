const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('yajiDesktop', {
  getConnection: () => ipcRenderer.invoke('yaji:connection'),
  openDirectory: () => ipcRenderer.invoke('yaji:open-directory'),
  pickAttachments: () => ipcRenderer.invoke('yaji:pick-attachments'),
  revealPath: path => ipcRenderer.invoke('yaji:reveal-path', path),
  openTarget: target => ipcRenderer.invoke('yaji:open-target', target),
  notify: payload => ipcRenderer.invoke('yaji:notify', payload),
  getPathForFile: file => {
    try { return webUtils.getPathForFile(file) } catch { return '' }
  },
  onShortcut: (channel, handler) => {
    const allowed = ['shortcut:open-dir', 'shortcut:quick-switch', 'shortcut:toggle-drawer', 'yaji:focus-space']
    if (!allowed.includes(channel)) return () => {}
    const listener = (_event, payload) => handler(payload)
    ipcRenderer.on(channel, listener)
    return () => ipcRenderer.removeListener(channel, listener)
  },
})
