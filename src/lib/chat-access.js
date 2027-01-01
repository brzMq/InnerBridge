const tokenKey = (origin) => `innerbridge-chat-session:${origin}`;

export function getChatToken(origin) {
  try { return globalThis.sessionStorage?.getItem(tokenKey(origin)) || ''; } catch { return ''; }
}

export function saveChatToken(origin, token) {
  try {
    if (token) globalThis.sessionStorage.setItem(tokenKey(origin), token);
    else globalThis.sessionStorage.removeItem(tokenKey(origin));
  } catch { /* Session storage is available in the desktop renderer. */ }
}

export function chatHeaders(origin, headers = {}) {
  const token = getChatToken(origin);
  return token ? { ...headers, Authorization: `Bearer ${token}` } : headers;
}

export function chatResourceUrl(origin, resource) {
  const url = new URL(resource, origin);
  const token = getChatToken(origin);
  if (token && url.origin === origin) url.searchParams.set('chatToken', token);
  return url.href;
}
