export function diagnoseTask(error) {
  const text = String(error || '');
  if (!text) return null;
  if (/未获信任|未授权|未配对|403|UNTRUSTED|身份.*变化/.test(text)) return { title: '检查设备信任', steps: '在设备中心确认两端已配对，身份变化时重新核对并配对。', page: 'devices' };
  if (/预览.*过期|已变更.*预览|重新预览/.test(text)) return { title: '重新检查同步计划', steps: '目录或配置已经变化，回到文件同步重新预览并确认。', page: 'sync' };
  if (/角色交换|待确认/.test(text)) return { title: '完成角色交换', steps: '确认两端在线，回到文件同步重试原来的角色交换操作。', page: 'sync' };
  if (/ENOSPC|磁盘.*满|空间不足|disk full/i.test(text)) return { title: '检查磁盘空间', steps: '检查接收目录与缓存所在磁盘的可用空间；先备份再处理不需要的文件。', page: 'settings:general' };
  if (/EACCES|EPERM|权限|permission denied/i.test(text)) return { title: '检查目录权限', steps: '确认应用有权读取源目录并写入接收目录，查看系统文件访问授权。', page: 'log' };
  if (/ENOENT|源文件.*变化|源文件不存在|找不到.*文件/.test(text)) return { title: '检查源文件', steps: '确认磁盘已连接、目录仍存在，重新选择源文件后发送。', page: 'transfer' };
  if (/超时|Timeout|fetch failed|ECONNREFUSED|ENOTFOUND|不可达|无法连接/i.test(text)) return { title: '检查网络与服务', steps: '确认两端在线且处于同一局域网，再检查服务端口与防火墙设置。', page: 'settings:ports' };
  if (/校验|哈希|checksum/i.test(text)) return { title: '检查文件完整性', steps: '等待源文件写入完成后重新发送；重复失败时检查源盘与接收盘。', page: 'log' };
  if (/已停止|正在运行|先停止/.test(text)) return { title: '检查任务运行状态', steps: '在两端文件同步页核对启停状态，确认当前操作的前提条件。', page: 'sync' };
  return { title: '查看错误详情', steps: '打开运行日志查看同一时间的记录，并保留原始错误便于排查。', page: 'log' };
}
