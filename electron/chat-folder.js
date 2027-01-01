const fs = require('fs');
const path = require('path');

const MAX_BYTES = 200 * 1024 * 1024;

function collectChatAttachmentFiles(rootPath) {
  const files = [];
  let total = 0;
  const visit = (currentPath, relativeDir) => {
    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(currentPath, entry.name);
      const relativePath = path.posix.join(relativeDir, entry.name);
      if (entry.isDirectory()) visit(absolutePath, relativePath);
      else if (entry.isFile()) {
        const size = fs.statSync(absolutePath).size;
        total += size;
        files.push({ absolutePath, relativePath, name: entry.name, size });
        if (files.length > 500) throw Object.assign(new Error('文件夹最多包含 500 个文件'), { code: 'CHAT_FOLDER_LIMIT' });
        if (total > MAX_BYTES) throw Object.assign(new Error('文件夹原始内容不能超过 200MB'), { code: 'CHAT_FOLDER_LIMIT' });
      }
    }
  };
  visit(rootPath, path.basename(rootPath));
  return files;
}

module.exports = { collectChatAttachmentFiles, MAX_BYTES };
