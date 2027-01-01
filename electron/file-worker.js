const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { collectChatAttachmentFiles, MAX_BYTES } = require('./chat-folder');
const { execFileSync } = require('child_process');
const { TRASH_DIR, parseTrashStamp, purgeStamps, scanTree, buildIgnoreMatcher, isInternalPath } = require('../core/sync-engine');
const { safeTarget } = require('../core/sync-path');
const { hashFile } = require('../core/transfer');

const versions = require('./sync-versions');
const path = require('path');
const JSZip = require('jszip');

// 必须在全部 require 完成后关闭 Electron 的 ASAR 虚拟文件系统拦截，
// 否则用户目录中的 .asar 文件会被 stat 当作目录而非普通文件，导致哈希校验误报“从端缺失”。
process.noAsar = true;

function reportProgress(progress) {
  if (parentPort) parentPort.postMessage({ type: 'progress', progress });
}

function trashRoot(dir) {
  const root = safeTarget(dir, TRASH_DIR, { internal: true });
  if (!root) throw new Error('回收目录无效');
  return root;
}

const operations = {
  preserveVersion({ root, rel, limit }) {
    reportProgress({ phase: 'start', percent: 0 });
    const value = versions.preserveVersion(root, rel, limit);
    reportProgress({ phase: 'done', percent: 100 });
    return value;
  },
  restoreVersion({ root, id, rel, limit }) {
    reportProgress({ phase: 'start', percent: 0 });
    const value = versions.restoreVersion(root, id, rel, limit);
    reportProgress({ phase: 'done', percent: 100 });
    return value;
  },
  listVersions({ root }) { return versions.listVersions(root); },
  purgeVersions({ root }) { versions.purgeVersions(root); },
  listTrash({ dir }) {
    const root = trashRoot(dir);
    if (!fs.existsSync(root)) return [];
    const out = [];
    for (const stamp of fs.readdirSync(root).sort().reverse()) {
      const ts = parseTrashStamp(stamp);
      if (ts === null || fs.lstatSync(path.join(root, stamp)).isSymbolicLink()) continue;
      const files = [];
      const walk = (absDir, relDir) => {
        for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
          const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
          const abs = path.join(absDir, entry.name);
          if (entry.isDirectory()) walk(abs, rel);
          else if (entry.isFile()) files.push(rel);
        }
      };
      try {
        walk(path.join(root, stamp), '');
      } catch {
        continue;
      }
      out.push({ stamp, at: new Date(ts).toISOString(), count: files.length, files });
    }
    return out;
  },
  purgeTrash({ dir, all, retentionDays }) {
    const root = trashRoot(dir);
    if (!fs.existsSync(root)) return { purged: [] };
    const entries = fs.readdirSync(root);
    const targets = all
      ? entries.filter((name) => parseTrashStamp(name) !== null)
      : purgeStamps(entries, retentionDays);
    const purged = [];
    const total = targets.length;
    for (let i = 0; i < total; i += 1) {
      const stamp = targets[i];
      try {
        fs.rmSync(path.join(root, stamp), { recursive: true, force: true });
        purged.push(stamp);
      } catch {
        /* 个别失败不阻断 */
      }
      reportProgress({ done: i + 1, total, percent: Math.round(((i + 1) / Math.max(1, total)) * 100) });
    }
    return { purged };
  },
  versionBytes({ root }) { return versions.versionBytes(root); },
  scan({ root, ignore }) {
    const matcher = buildIgnoreMatcher(ignore);
    return scanTree(root, { ignore: (rel, isDir) => isInternalPath(rel) || matcher(rel, isDir) });
  },
  async hashFile({ file }) {
    const stat = await fs.promises.stat(file);
    const total = stat.size;
    const step = Math.max(65536, total / 50);
    let done = 0;
    let lastReport = 0;
    const digest = await new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const input = fs.createReadStream(file);
      input.on('data', (chunk) => {
        hash.update(chunk);
        done += chunk.length;
        if (total > 0 && done - lastReport >= step) {
          lastReport = done;
          reportProgress({ done, total, percent: Math.min(99, Math.round((done / total) * 100)) });
        }
      });
      input.on('error', reject);
      input.on('end', () => resolve(hash.digest('hex')));
    });
    reportProgress({ done: total, total, percent: 100 });
    return digest;
  },
  async hashes({ root, paths }) {
    const total = paths.length;
    const files = new Array(total);
    let nextIndex = 0;
    let done = 0;
    const concurrency = Math.min(8, Math.max(1, total));
    const work = async () => {
      while (true) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= total) return;
        const rel = paths[idx];
        const target = safeTarget(root, rel);
        if (!target) throw new Error('文件路径不可用');
        let before;
        try { before = await fs.promises.stat(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!before?.isFile()) {
          files[idx] = { path: rel, sha256: null, reason: 'missing' };
        } else {
          let sha256 = null;
          let reason = null;
          try {
            sha256 = await hashFile(target);
            const after = await fs.promises.stat(target);
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
              sha256 = null;
              reason = 'modified';
            }
          } catch (error) {
            reason = error.code === 'ENOENT' ? 'missing' : 'modified';
          }
          files[idx] = reason ? { path: rel, sha256: null, reason } : { path: rel, sha256 };
        }
        done += 1;
        reportProgress({ done, total, percent: Math.round((done / Math.max(1, total)) * 100) });
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => work()));
    return files;
  },
  async chatZip({ root, output }) {
    const files = collectChatAttachmentFiles(root);
    if (!files.length) throw new Error('不能发送空文件夹');
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    const step = Math.max(65536, totalBytes / 50);
    let doneBytes = 0;
    let lastReport = 0;
    const zip = new JSZip();
    for (const file of files) {
      const source = Readable.from((async function* () {
        let bytes = 0;
        for await (const chunk of fs.createReadStream(file.absolutePath)) {
          bytes += chunk.length;
          if (bytes > file.size) throw new Error('打包期间源文件已变化');
          doneBytes += chunk.length;
          if (totalBytes > 0 && doneBytes - lastReport >= step) {
            lastReport = doneBytes;
            reportProgress({ done: doneBytes, total: totalBytes, percent: Math.min(99, Math.round((doneBytes / Math.max(1, totalBytes)) * 100)) });
          }
          yield chunk;
        }
        if (bytes !== file.size) throw new Error('打包期间源文件已变化');
      })());
      zip.file(file.relativePath, source);
    }
    let size = 0;
    const limit = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > MAX_BYTES) return done(Object.assign(new Error('压缩后文件超过 200MB'), { code: 'CHAT_FOLDER_LIMIT' }));
        done(null, chunk);
      },
    });
    await pipeline(zip.generateNodeStream({ streamFiles: true, compression: 'DEFLATE' }), limit, fs.createWriteStream(output, { flags: 'wx' }));
    reportProgress({ done: totalBytes, total: totalBytes, percent: 100 });
  },
  command({ command, args, timeout, maxBuffer }) {
    return execFileSync(command, args, { windowsHide: true, timeout, maxBuffer, encoding: 'utf8' });
  },
};

if (parentPort) {
  (async () => {
    try { parentPort.postMessage({ value: await operations[workerData.operation](workerData.args) }); }
    catch (error) { parentPort.postMessage({ error: error.message, code: error.code }); }
  })();
}
