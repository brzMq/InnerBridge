// Keep the original UTF-16 limit used by older hosts, including surrogate pairs.
export const MAX_TEXT = 2000;

export function longTextFile(text) {
  if (text.length <= MAX_TEXT) return null;
  return new globalThis.File([text], '长文本-' + Date.now() + '.txt', { type: 'text/plain;charset=utf-8' });
}
