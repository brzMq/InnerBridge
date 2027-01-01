const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  diagnostics: {
    device: (device) => ipcRenderer.invoke('diagnostics:device', device),
  },
  remoteFs: {
    getConfig: () => ipcRenderer.invoke('remoteFs:getConfig'),
    addRoot: (input) => ipcRenderer.invoke('remoteFs:addRoot', input),
    updateRoot: (id, patch) => ipcRenderer.invoke('remoteFs:updateRoot', { id, patch }),
    removeRoot: (id) => ipcRenderer.invoke('remoteFs:removeRoot', id),
    pickRootDir: () => ipcRenderer.invoke('remoteFs:pickRootDir'),
    toggleFavorite: (fav) => ipcRenderer.invoke('remoteFs:toggleFavorite', fav),
    roots: (device) => ipcRenderer.invoke('remoteFs:roots', device),
    list: (device, rootId, relPath) => ipcRenderer.invoke('remoteFs:list', { device, rootId, relPath }),
    search: (device, rootId, opts) => ipcRenderer.invoke('remoteFs:search', { device, rootId, ...(opts || {}) }),
    searchAll: (opts) => ipcRenderer.invoke('remoteFs:searchAll', opts || {}),
    stat: (device, rootId, relPath) => ipcRenderer.invoke('remoteFs:stat', { device, rootId, relPath }),
    preview: (device, rootId, relPath) => ipcRenderer.invoke('remoteFs:preview', { device, rootId, relPath }),
    download: (device, rootId, relPath, fileName, size) => ipcRenderer.invoke('remoteFs:download', { device, rootId, relPath, fileName, size }),
    upload: (device, rootId, relPath, localPath) => ipcRenderer.invoke('remoteFs:upload', { device, rootId, relPath, localPath }),
  },
  easytier: {
    status: () => ipcRenderer.invoke('easytier:status'),
    refresh: () => ipcRenderer.invoke('easytier:refresh'),
    enable: (enabled) => ipcRenderer.invoke('easytier:enable', enabled),
    configure: (patch) => ipcRenderer.invoke('easytier:configure', patch),
    generateNetwork: () => ipcRenderer.invoke('easytier:generateNetwork'),
    getSecret: () => ipcRenderer.invoke('easytier:getSecret'),
    install: () => ipcRenderer.invoke('easytier:install'),
    cancelInstall: () => ipcRenderer.invoke('easytier:cancelInstall'),
    importPackage: () => ipcRenderer.invoke('easytier:importPackage'),
    releasePage: () => ipcRenderer.invoke('easytier:releasePage'),
    communityRelay: () => ipcRenderer.invoke('easytier:communityRelay'),
    testConnectivity: () => ipcRenderer.invoke('easytier:testConnectivity'),
    onChange: (callback) => {
      const listener = (_event, status) => callback(status);
      ipcRenderer.on('easytier:change', listener);
      return () => ipcRenderer.removeListener('easytier:change', listener);
    },
  },
  notifications: {
    preferences: () => ipcRenderer.invoke('notifications:preferences'),
    setPreferences: (settings) => ipcRenderer.invoke('notifications:setPreferences', settings),
    chatAttachmentState: (state) => ipcRenderer.invoke('notifications:chatAttachmentState', state),
    chatUnread: () => ipcRenderer.invoke('notifications:chatUnread'),
    onActivate: (callback) => {
      const listener = (_event, id) => callback(id);
      ipcRenderer.on('notifications:activate', listener);
      return () => ipcRenderer.removeListener('notifications:activate', listener);
    },
    list: () => ipcRenderer.invoke('notifications:list'),
    read: (id) => ipcRenderer.invoke('notifications:read', id),
    readAll: () => ipcRenderer.invoke('notifications:readAll'),
    open: (id) => ipcRenderer.invoke('notifications:open', id),
    dismiss: (id) => ipcRenderer.invoke('notifications:dismiss', id),
    onChange: (callback) => {
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('notifications:change', listener);
      return () => ipcRenderer.removeListener('notifications:change', listener);
    },
  },
  device: { info: () => ipcRenderer.invoke('device:info') },
  discovery: { list: () => ipcRenderer.invoke('discovery:list') },
  pairing: {
    request: (remote) => ipcRenderer.invoke('pairing:request', remote),
    status: (session) => ipcRenderer.invoke('pairing:status', session),
    pending: () => ipcRenderer.invoke('pairing:pending'),
    confirmIncoming: (data) => ipcRenderer.invoke('pairing:confirmIncoming', data),
    rejectIncoming: (data) => ipcRenderer.invoke('pairing:rejectIncoming', data),
    unpair: (data) => ipcRenderer.invoke('pairing:unpair', data),
    onIncoming: (callback) => { const listener = (_event, request) => callback(request); ipcRenderer.on('pairing:incoming', listener); return () => ipcRenderer.removeListener('pairing:incoming', listener); },
    onRevoked: (callback) => { const listener = (_event, info) => callback(info); ipcRenderer.on('pairing:revoked', listener); return () => ipcRenderer.removeListener('pairing:revoked', listener); },
  },
  tasks: {
    snapshot: () => ipcRenderer.invoke('tasks:snapshot'),
    cancel: (id) => ipcRenderer.invoke('tasks:cancel', id),
    revealFile: (id) => ipcRenderer.invoke('tasks:revealFile', id),
  },
  transfer: {
    fromChatSelection: (token) => ipcRenderer.invoke('transfer:fromChatSelection', token),
    info: () => ipcRenderer.invoke('transfer:info'),
    selectFile: (kind) => ipcRenderer.invoke('transfer:selectFile', kind),
    offer: (input) => ipcRenderer.invoke('transfer:offer', input),
    cancel: (id) => ipcRenderer.invoke('transfer:cancel', id),
    cancelReceive: (id) => ipcRenderer.invoke('transfer:cancelReceive', id),
    pause: (id) => ipcRenderer.invoke('transfer:pause', id),
    resume: (id) => ipcRenderer.invoke('transfer:resume', id),
    checkResult: (id) => ipcRenderer.invoke('transfer:checkResult', id),
    retry: (id) => ipcRenderer.invoke('transfer:retry', id),
    sends: () => ipcRenderer.invoke('transfer:sends'),
    removeSend: (transferId) => ipcRenderer.invoke('transfer:removeSend', transferId),
    getSettings: () => ipcRenderer.invoke('transfer:getSettings'),
    setSettings: (settings) => ipcRenderer.invoke('transfer:setSettings', settings),
    selectCacheDir: () => ipcRenderer.invoke('transfer:selectCacheDir'),
    selectReceiveDir: (defaultPath) => ipcRenderer.invoke('transfer:selectReceiveDir', defaultPath),
    setAutoReceive: (rule) => ipcRenderer.invoke('transfer:setAutoReceive', rule),
    openReceiveFolder: (id) => ipcRenderer.invoke('transfer:openReceiveFolder', id),
    listOffers: () => ipcRenderer.invoke('transfer:listOffers'),
    decide: (input) => ipcRenderer.invoke('transfer:decide', input),
    status: (transferId) => ipcRenderer.invoke('transfer:status', transferId),
  },
  services: { health: () => ipcRenderer.invoke('services:health'), ports: () => ipcRenderer.invoke('services:ports'), setPorts: (ports) => ipcRenderer.invoke('services:setPorts', ports) },
  security: { tlsInfo: () => ipcRenderer.invoke('security:tlsInfo'), setTlsPolicy: (policy) => ipcRenderer.invoke('security:setTlsPolicy', policy) },
  mcp: {
    status: () => ipcRenderer.invoke('mcp:status'),
    configure: (patch) => ipcRenderer.invoke('mcp:configure', patch),
    getToken: () => ipcRenderer.invoke('mcp:getToken'),
    rotateToken: () => ipcRenderer.invoke('mcp:rotateToken'),
    snippets: () => ipcRenderer.invoke('mcp:snippets'),
  },
  platform: process.platform,

  getSysInfo: () => ipcRenderer.invoke('sys:info'),
  selectFolder: () => ipcRenderer.invoke('dialog:selectFolder'),

  shares: {
    list: () => ipcRenderer.invoke('share:list'),
    add: (p) => ipcRenderer.invoke('share:add', p),
    remove: (id) => ipcRenderer.invoke('share:remove', id),
    resetPassword: (p) => ipcRenderer.invoke('share:resetPassword', p),
    apiPull: (p) => ipcRenderer.invoke('share:apiPull', p),
  },

  mounts: {
    list: () => ipcRenderer.invoke('mount:list'),
    save: (m) => ipcRenderer.invoke('mount:save', m),
    applyAutofs: (m) => ipcRenderer.invoke('mount:applyAutofs', m),
    mountOne: (m) => ipcRenderer.invoke('mount:mountOne', m),
    unmount: (mp) => ipcRenderer.invoke('mount:unmount', mp),
  },
  host: {
    list: () => ipcRenderer.invoke('host:list'),
    set: (data) => ipcRenderer.invoke('host:set', data),
    remove: (data) => ipcRenderer.invoke('host:remove', data),
  },
  access: {
    list: () => ipcRenderer.invoke('access:list'),
    clear: () => ipcRenderer.invoke('access:clear'),
  },
  wol: {
    localNics: () => ipcRenderer.invoke('wol:localNics'),
    list: () => ipcRenderer.invoke('wol:list'),
    saveTarget: (data) => ipcRenderer.invoke('wol:saveTarget', data),
    removeTarget: (data) => ipcRenderer.invoke('wol:removeTarget', data),
    send: (data) => ipcRenderer.invoke('wol:send', data),
  },
  sync: {
    state: () => ipcRenderer.invoke('sync:state'),
    addTask: (patch, invitationId) => ipcRenderer.invoke('sync:task:add', patch, invitationId),
    invite: (id) => ipcRenderer.invoke('sync:task:invite', id),
    updateTask: (id, patch) => ipcRenderer.invoke('sync:task:update', { id, patch }),
    appendIgnore: (id, rules) => ipcRenderer.invoke('sync:task:appendIgnore', { id, rules }),
    removeTask: (id) => ipcRenderer.invoke('sync:task:remove', id),
    start: (id, token) => ipcRenderer.invoke('sync:task:start', { id, token }),
    stop: (id) => ipcRenderer.invoke('sync:task:stop', id),
    checkIntegrity: (id) => ipcRenderer.invoke('sync:task:checkIntegrity', id),
    cancelIntegrity: (id) => ipcRenderer.invoke('sync:task:cancelIntegrity', id),
    cancelPreview: (id) => ipcRenderer.invoke('sync:task:cancelPreview', id),
    preview: (id) => ipcRenderer.invoke('sync:task:preview', id),
    versions: (id) => ipcRenderer.invoke('sync:task:versions', id),
    restoreVersion: (id, version, path) => ipcRenderer.invoke('sync:task:restoreVersion', { id, version, path }),
    swapRoles: (id) => ipcRenderer.invoke('sync:task:swapRoles', id),
    runNow: (id, token) => ipcRenderer.invoke('sync:task:runNow', { id, token }),
    resetIndex: (id) => ipcRenderer.invoke('sync:task:resetIndex', id),
    trash: (id) => ipcRenderer.invoke('sync:task:trash', id),
    restore: (id, data) => ipcRenderer.invoke('sync:task:restore', { id, ...data }),
    purgeTrash: (id, opts) => ipcRenderer.invoke('sync:task:purgeTrash', { id, ...opts }),
    pickDir: () => ipcRenderer.invoke('sync:pickDir'),
    listDir: (dir) => ipcRenderer.invoke('sync:listDir', dir),
    onState: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('sync:state', listener);
      return () => ipcRenderer.removeListener('sync:state', listener);
    },
  },

  cache: {
    stats: () => ipcRenderer.invoke('cache:stats'),
    sweep: () => ipcRenderer.invoke('cache:sweep'),
    setLimits: (limits) => ipcRenderer.invoke('cache:limits', limits),
  },
  mobile: {
    getSettings: () => ipcRenderer.invoke('mobile:getSettings'),
    setSettings: (patch) => ipcRenderer.invoke('mobile:setSettings', patch),
    selectReceiveDir: () => ipcRenderer.invoke('mobile:selectReceiveDir'),
    openReceiveDir: () => ipcRenderer.invoke('mobile:openReceiveDir'),
    createInvite: (opts) => ipcRenderer.invoke('mobile:createInvite', opts),
    pendingRequests: () => ipcRenderer.invoke('mobile:pendingRequests'),
    approveRequest: (requestId, trustTtlMs) => ipcRenderer.invoke('mobile:approveRequest', typeof requestId === 'object' ? requestId : { requestId, trustTtlMs }),
    rejectRequest: (requestId) => ipcRenderer.invoke('mobile:rejectRequest', requestId),
    revokeDevice: (deviceId) => ipcRenderer.invoke('mobile:revokeDevice', deviceId),
    onPending: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('mobile:pending', listener);
      return () => ipcRenderer.removeListener('mobile:pending', listener);
    },
    kickClient: (clientId) => ipcRenderer.invoke('mobile:kickClient', clientId),
    pushFiles: () => ipcRenderer.invoke('mobile:pushFiles'),
    pushFilePath: (filePath) => ipcRenderer.invoke('mobile:pushFilePath', filePath),
    pushText: (text) => ipcRenderer.invoke('mobile:pushText', text),
    removeOutbound: (id) => ipcRenderer.invoke('mobile:removeOutbound', id),
  },
  chat: {
    info: () => ipcRenderer.invoke('chat:info'),
    authDesktop: (origin) => ipcRenderer.invoke('chat:authDesktop', origin),
    getAccessSettings: () => ipcRenderer.invoke('chat:getAccessSettings'),
    setAccessSettings: (settings) => ipcRenderer.invoke('chat:setAccessSettings', settings),
    inviteCodeImage: (opts) => ipcRenderer.invoke('chat:inviteCodeImage', opts),
    selectAttachments: (kind) => ipcRenderer.invoke('chat:selectAttachments', kind),
    selectDroppedAttachments: (files) => ipcRenderer.invoke('chat:selectDroppedAttachments', files.map((file) => {
      try { return file ? webUtils.getPathForFile(file) : ''; } catch { return ''; }
    })),
    recoverJobs: () => ipcRenderer.invoke('chat:recoverJobs'),
    checkpointJob: (row) => ipcRenderer.invoke('chat:checkpointJob', row),
    forgetJob: (id) => ipcRenderer.invoke('chat:forgetJob', id),
    uploadSelection: (data) => ipcRenderer.invoke('chat:uploadSelection', data),
    cancelUpload: (id) => ipcRenderer.invoke('chat:cancelUpload', id),
    onUploadProgress: (callback) => {
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on('chat:uploadProgress', listener);
      return () => ipcRenderer.removeListener('chat:uploadProgress', listener);
    },
    storageStats: () => ipcRenderer.invoke('chat:storageStats'),
    clearStorage: (scope) => ipcRenderer.invoke('chat:clearStorage', scope),
    exportHistory: (options) => ipcRenderer.invoke('chat:export', options),
    copyImage: (payload) => ipcRenderer.invoke('chat:copyImage', payload),
    saveImage: (payload) => ipcRenderer.invoke('chat:saveImage', payload),
    deleteMessages: (ids) => ipcRenderer.invoke('chat:deleteMessages', ids),
  },

  logs: {
    history: () => ipcRenderer.invoke('log:history'),
    info: () => ipcRenderer.invoke('log:info'),
    report: (level, source, message) => ipcRenderer.invoke('log:report', { level, source, message }),
    openDataDir: () => ipcRenderer.invoke('log:openDataDir'),
    openLogDir: () => ipcRenderer.invoke('log:openLogDir'),
    /** 订阅实时日志，返回取消订阅函数 */
    onLog: (cb) => {
      const handler = (_e, entry) => cb(entry);
      ipcRenderer.on('log:event', handler);
      return () => ipcRenderer.removeListener('log:event', handler);
    },
  },

});
