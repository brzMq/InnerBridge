const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const MAX_BYTES = 200 * 1024 * 1024;

function createAttachmentSelections(collectFiles) {
  const selections = new Map();
  function register(file) {
    for (const [token, record] of selections) if (record.expiresAt <= Date.now()) selections.delete(token);
    const token = crypto.randomBytes(24).toString('hex');
    selections.set(token, { path: file.absolutePath, expiresAt: Date.now() + 300000 });
    return { token, name: file.name, relativePath: file.relativePath || file.name, size: file.size };
  }
  function take(token, consume = true) {
    const record = selections.get(String(token));
    if (consume) selections.delete(String(token));
    if (!record || record.expiresAt <= Date.now()) throw new Error('附件选择已失效，请重新选择');
    return record.path;
  }
  return {
    select(paths) {
      return paths.map((selectedPath) => {
        const stat = fs.statSync(selectedPath);
        const name = path.basename(selectedPath);
        if (stat.isDirectory()) {
          try {
            const files = collectFiles(selectedPath);
            if (!files.length) throw new Error('不能发送空文件夹');
            return { kind: 'folder', name, transferToken: register({ absolutePath: selectedPath, name, size: 0 }).token, files: files.map(register) };
          } catch (error) {
            if (error.code !== 'CHAT_FOLDER_LIMIT') throw error;
            return { kind: 'p2p-folder', name, transferToken: register({ absolutePath: selectedPath, name, size: 0 }).token, files: [] };
          }
        }
        if (!stat.isFile()) throw new Error('请选择普通文件或文件夹');
        return { kind: 'file', name, files: [register({ absolutePath: selectedPath, name, size: stat.size })] };
      });
    },
    source(token) {
      const file = take(token, false);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('源文件不可用');
      if (stat.isFile() && stat.size > MAX_BYTES) throw Object.assign(new Error('单个文件不能超过 200MB'), { code: 'CHAT_FOLDER_LIMIT' });
      return { file, folder: stat.isDirectory(), name: path.basename(file) };
    },
    read(token) {
      const file = take(token);
      if (fs.statSync(file).size > MAX_BYTES) throw new Error('文件超过 200MB，请改用 P2P 传输');
      return fs.readFileSync(file);
    },
    forTransfer(token) {
      const file = take(token);
      const stat = fs.statSync(file);
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('源文件不可用');
      return { path: file, name: path.basename(file), kind: stat.isDirectory() ? 'folder' : 'file', size: stat.size, sha256: null };
    },
  };
}
module.exports = { createAttachmentSelections };
