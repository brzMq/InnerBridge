/* global module */
const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

function formatGigabytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '未知';
  if (value >= GiB) return `${(value / GiB).toFixed(1)} GB`;
  return `${Math.round(value / MiB)} MB`;
}

function evaluateDiskSpace(freeBytes) {
  const value = Number(freeBytes);
  if (!Number.isFinite(value) || value < 0) {
    return { status: 'warn', value: '无法读取', advice: '未能获取缓存目录所在磁盘的剩余空间。' };
  }
  const label = formatGigabytes(value);
  if (value < GiB) {
    return { status: 'error', value: label, advice: '磁盘剩余空间不足 1 GB，建议清理缓存或更换传输缓存目录。' };
  }
  if (value < 10 * GiB) {
    return { status: 'warn', value: label, advice: '磁盘剩余空间偏紧（不足 10 GB），传输大文件前建议预留空间。' };
  }
  return { status: 'ok', value: label, advice: '' };
}

function summarizeDiagnostics(checks = []) {
  let overall = 'ok';
  const advice = [];
  for (const check of checks) {
    if (check.status === 'error') overall = 'error';
    else if (check.status === 'warn' && overall !== 'error') overall = 'warn';
    if (check.status !== 'ok' && check.advice) advice.push(check.advice);
  }
  return { overall, advice };
}

module.exports = { formatGigabytes, evaluateDiskSpace, summarizeDiagnostics };
