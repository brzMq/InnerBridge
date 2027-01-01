import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('任务中心在远程快照尚未返回时可打开并展示群聊附件', async () => {
  const server = await createServer({
    configFile: false,
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const { default: TaskCenter } = await server.ssrLoadModule('/src/components/TaskCenter.jsx');
    const render = jobs => renderToStaticMarkup(React.createElement(TaskCenter, { uploads: { jobs } }));
    assert.match(render([]), /任务中心/);
    assert.match(render([{ id: 'one', name: 'attachment.png', state: 'uploading', origin: 'chat' }]), /attachment.png/);
  } finally {
    await server.close();
  }
});
