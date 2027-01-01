/* global module, setTimeout, clearTimeout */
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('已取消'));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('已取消'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function createRateLimiter({ bytesPerSecond = 0 } = {}) {
  let limit = Math.max(0, Number(bytesPerSecond) || 0);
  let nextAvailableAt = Date.now();

  function setLimit(bps) {
    limit = Math.max(0, Number(bps) || 0);
    if (!limit) nextAvailableAt = Date.now();
  }

  async function consume(bytes, signal) {
    const amount = Math.max(0, Number(bytes) || 0);
    if (!limit || !amount) return;
    const now = Date.now();
    const base = Math.max(now, nextAvailableAt);
    const durationMs = (amount / limit) * 1000;
    nextAvailableAt = base + durationMs;
    while (true) {
      signal?.throwIfAborted?.();
      if (!limit) return;
      const remaining = nextAvailableAt - Date.now();
      if (remaining <= 1) return;
      await sleepAbortable(Math.min(250, remaining), signal);
    }
  }

  return {
    setLimit,
    getLimit: () => limit,
    consume,
  };
}

module.exports = { createRateLimiter };
