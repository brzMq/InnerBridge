import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fileJob, getFileJobStats } = require('../electron/file-jobs');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'innerbridge-file-jobs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('fileJob 支持 hashFile / hashes / chatZip / purgeTrash 进度反馈', async (t) => {
  const root = temp(t);
  const data = globalThis.Buffer.alloc(200 * 1024, 'a');
  const file = path.join(root, 'sample.bin');
  fs.writeFileSync(file, data);
  const expected = crypto.createHash('sha256').update(data).digest('hex');

  const hashProgress = [];
  const digest = await fileJob('hashFile', { file }, { onProgress: (p) => hashProgress.push(p.percent) });
  assert.equal(digest, expected);
  assert.equal(hashProgress.at(-1), 100);
  assert.ok(hashProgress.length >= 2);

  const hashesProgress = [];
  const list = await fileJob('hashes', { root, paths: ['sample.bin', 'missing.bin'] }, {
    onProgress: (p) => hashesProgress.push(p.percent),
  });
  assert.equal(list[0].sha256, expected);
  assert.equal(list[1].sha256, null);
  assert.deepEqual(hashesProgress, [50, 100]);

  const folder = path.join(root, 'pack');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'big.bin'), data);
  const zipProgress = [];
  const out = path.join(root, 'pack.zip');
  await fileJob('chatZip', { root: folder, output: out }, { onProgress: (p) => zipProgress.push(p.percent) });
  assert.ok(fs.existsSync(out));
  assert.equal(zipProgress.at(-1), 100);

  const trashRoot = path.join(root, '.innernet-trash');
  fs.mkdirSync(path.join(trashRoot, '20260101-100000'), { recursive: true });
  fs.mkdirSync(path.join(trashRoot, '20260102-100000'), { recursive: true });
  const purgeProgress = [];
  const purged = await fileJob('purgeTrash', { dir: root, all: true }, { onProgress: (p) => purgeProgress.push(p.percent) });
  assert.equal(purged.purged.length, 2);
  assert.deepEqual(purgeProgress, [50, 100]);
});

test('fileJob 并发上限为 4 且排队取消不会误删其他任务', async (t) => {
  const root = temp(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'ok');

  let peakActive = 0;
  const jobs = [];
  const queuedController = new globalThis.AbortController();
  const sample = () => {
    const stats = getFileJobStats();
    assert.ok(stats.active <= stats.maxConcurrency);
    if (stats.active > peakActive) peakActive = stats.active;
  };

  for (let i = 0; i < 6; i += 1) {
    jobs.push(fileJob('scan', { root }));
    sample();
  }
  const cancelledJob = fileJob('scan', { root }, queuedController.signal);
  queuedController.abort(new Error('cancel queued'));
  const trailingJob = fileJob('scan', { root });
  sample();

  await assert.rejects(cancelledJob, /cancel queued/);
  const results = await Promise.all([...jobs, trailingJob]);
  assert.equal(results.length, 7);
  for (const map of results) assert.equal(map.get('a.txt').size, 2);
  assert.ok(peakActive >= 1 && peakActive <= 4);
  assert.equal(getFileJobStats().pending, 0);
  assert.equal(getFileJobStats().active, 0);
});
