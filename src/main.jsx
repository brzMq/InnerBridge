import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './styles.css';

window.addEventListener('error', (event) => {
  const msg = event?.error?.message || event?.message || '未知界面错误';
  const loc = event?.filename ? ` (${String(event.filename).split('/').pop()}:${event.lineno || 0})` : '';
  window.api?.logs?.report?.('error', 'renderer', `${msg}${loc}`)?.catch?.(() => {});
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event?.reason;
  const msg = reason?.message || String(reason || '未处理的异步异常');
  window.api?.logs?.report?.('error', 'renderer', `异步异常：${msg}`)?.catch?.(() => {});
});

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
