/* global setTimeout */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRateLimiter } = require('../core/rate-limiter');

test('rateLimiter 在不限速时立即放行，限速时按速率节流并支持中止', async () => {
  const limiter = createRateLimiter({ bytesPerSecond: 0 });
  const t0 = Date.now();
  await limiter.consume(1024 * 1024);
  assert.ok(Date.now() - t0 < 50);

  limiter.setLimit(10000);
  const t1 = Date.now();
  await limiter.consume(1000);
  await limiter.consume(1000);
  assert.ok(Date.now() - t1 >= 150);

  const controller = new globalThis.AbortController();
  const pending = limiter.consume(100000, controller.signal);
  setTimeout(() => controller.abort(new Error('stopped')), 20);
  await assert.rejects(pending, /stopped/);

  limiter.setLimit(0);
  assert.equal(limiter.getLimit(), 0);
});
