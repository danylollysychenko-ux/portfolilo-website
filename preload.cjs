const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("portfolioDesktop", {
  setFullscreen: (enabled) =>
    ipcRenderer.invoke("window:set-fullscreen", enabled),
  isFullscreen: () => ipcRenderer.invoke("window:is-fullscreen"),
  onFullscreenChanged: (callback) =>
    ipcRenderer.on("window:fullscreen-changed", (_, enabled) => callback(enabled)),
  loadCurrent: () => ipcRenderer.invoke("portfolio:load-current"),
  saveCurrent: (portfolio) =>
    ipcRenderer.invoke("portfolio:save-current", portfolio),
  saveFile: (payload) => ipcRenderer.invoke("portfolio:save-file", payload),
  readFile: (fileRef) => ipcRenderer.invoke("portfolio:read-file", fileRef),
  removeFile: (fileRef) => ipcRenderer.invoke("portfolio:remove-file", fileRef),
  clearCurrent: () => ipcRenderer.invoke("portfolio:clear-current"),
  exportArchive: (portfolio, name) =>
    ipcRenderer.invoke("portfolio:export-archive", portfolio, name),
  exportPdf: (portfolio, name) =>
    ipcRenderer.invoke("portfolio:export-pdf", portfolio, name),
  preview: (portfolio, contents) =>
    ipcRenderer.invoke("portfolio:preview", portfolio, contents),
  updateProfilePosition: (position) =>
    ipcRenderer.send("portfolio:update-profile-position", position),
  updateProfileImage: (profile) =>
    ipcRenderer.send("portfolio:update-profile-image", profile),
  onProfilePositionChanged: (callback) =>
    ipcRenderer.on("portfolio:profile-position", (_, position) =>
      callback(position),
    ),
  onProfileImageChanged: (callback) =>
    ipcRenderer.on("portfolio:profile-image", (_, profile) => callback(profile)),
  printPreview: () => ipcRenderer.invoke("portfolio:print-preview"),
  importArchive: () => ipcRenderer.invoke("portfolio:import-archive"),
  loadExample: () => ipcRenderer.invoke("portfolio:load-example"),
  loadUserProfile: () => ipcRenderer.invoke("profile:load"),
  saveUserProfile: (profile) => ipcRenderer.invoke("profile:save", profile),
  confirmUnsavedChanges: () => ipcRenderer.invoke("portfolio:confirm-unsaved"),
  onDocumentCommand: (callback) =>
    ipcRenderer.on("portfolio:document-command", (_, command) => callback(command)),
  onCloseRequested: (callback) =>
    ipcRenderer.on("portfolio:close-requested", () => callback()),
  resolveCloseRequest: (allow) =>
    ipcRenderer.send("portfolio:resolve-close", Boolean(allow)),
});
