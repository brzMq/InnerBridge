const fs = require('fs');
const path = require('path');

const SESSION_TTL = 24 * 60 * 60 * 1000;
const ID = /^transfer_[a-f0-9]{24}$/;

function createTaskJournal(root, { seal, unseal, now = Date.now, pattern = ID }) {
  const filename = (id) => path.join(root, `${id}.session`);
  return {
    save(id, data) {
      if (!pattern.test(id)) throw new Error('传输记录 ID 无效');
      fs.mkdirSync(root, { recursive: true });
      const file = filename(id);
      const temp = `${file}.tmp`;
      fs.writeFileSync(temp, seal(JSON.stringify({ data, expiresAt: now() + SESSION_TTL })), { mode: 0o600 });
      fs.renameSync(temp, file);
    },
    remove(id) {
      if (pattern.test(id)) fs.rmSync(filename(id), { force: true });
    },
    load() {
      if (!fs.existsSync(root)) return [];
      const records = [];
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile() || !pattern.test(path.basename(entry.name, '.session')) || !entry.name.endsWith('.session')) continue;
        const file = path.join(root, entry.name);
        try {
          const record = JSON.parse(unseal(fs.readFileSync(file)));
          if (record.expiresAt > now()) records.push(record.data);
          else fs.rmSync(file, { force: true });
        } catch { /* Unreadable records cannot authorize a resumed transfer. */ }
      }
      return records;
    },
  };
}

module.exports = { createTaskJournal, createTransferJournal: createTaskJournal, SESSION_TTL };
