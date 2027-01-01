export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const MAX_FOLDER_FILES = 500;
export const FILE_LIMIT_MESSAGE = '单个文件不能超过 200MB';

export function partitionChatAttachments(items) {
  const ready = [];
  const limited = [];
  const errors = [];
  for (const item of items) {
    if (!item) continue;
    if (item.error) { errors.push(item); continue; }
    const selected = item.files?.[0];
    if (item.kind === 'p2p-folder') limited.push({ name: item.name, reason: '文件夹超过群聊限制（500 个文件 / 200MB）', token: item.transferToken });
    else if (item.kind !== 'folder' && (selected?.size ?? item.file?.size) > MAX_ATTACHMENT_BYTES) {
      limited.push({ name: item.name, reason: FILE_LIMIT_MESSAGE, token: selected?.token });
    } else ready.push(item);
  }
  return { ready, limited, errors };
}
