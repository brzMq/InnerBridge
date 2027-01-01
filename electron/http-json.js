const { StringDecoder } = require('string_decoder');

// JSON.parse 必须在事件回调内捕获，再通过 Promise 交给路由处理。
function readJson(req, max = 128 * 1024) {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder('utf8');
    let text = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > max) { reject(new Error('请求体过大')); req.destroy(); return; }
      text += decoder.write(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(text + decoder.end() || '{}')); } catch (error) { reject(error); }
    });
    req.on('aborted', () => reject(new Error('请求已中断')));
    req.on('error', reject);
  });
}
module.exports = { readJson };
