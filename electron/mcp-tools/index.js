const fs = require('fs');
const { peerFetch } = require('../peer-transport');
const defaultWolService = require('../wol-service');
const { taskManager: defaultTaskManager } = require('../../core/task-manager.mjs');
const { createPeerDirectory } = require('../peer-directory');
const { createDeviceTools } = require('./devices');
const { createFileTools } = require('./files');
const { createSyncTools, SYNC_PREVIEW_CAP } = require('./sync');
const { createChatTools } = require('./chat');

function createMcpTools({
  dataDir = '',
  getDiscovery = () => null,
  getTrustedStore = () => null,
  getDiagnostics = () => null,
  getEasyTier = () => null,
  getRemoteFs = () => null,
  getDeviceMetrics = () => null,
  getSyncService = () => null,
  getTaskManager = () => defaultTaskManager,
  getLogBuffer = () => [],
  getChatInfo = () => null,
  getChatPort = () => 7890,
  getLocalDevice = () => null,
  getOfferTransfer = () => null,
  peerFetchImpl = peerFetch,
  wolService = defaultWolService,
  fsImpl = fs,
} = {}) {
  const peerDir = createPeerDirectory({ getDiscovery, getTrustedStore });
  return [
    ...createDeviceTools({
      dataDir,
      peerDir,
      getLocalDevice,
      getDiagnostics,
      getDeviceMetrics,
      getEasyTier,
      getChatPort,
      wolService,
    }),
    ...createFileTools({
      peerDir,
      getRemoteFs,
      getOfferTransfer,
      fsImpl,
    }),
    ...createSyncTools({ getSyncService }),
    ...createChatTools({
      peerDir,
      getLocalDevice,
      getChatInfo,
      getChatPort,
      getTaskManager,
      getLogBuffer,
      peerFetchImpl,
    }),
  ];
}

module.exports = { createMcpTools, SYNC_PREVIEW_CAP };
