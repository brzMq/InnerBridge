import { useCallback, useState } from 'react';

// 应用级界面状态：页面切换会卸载组件，草稿/当前选择等需要在应用生命周期内保留
const store = new Map();

export function usePersistentState(key, initial) {
  const [value, setValue] = useState(() => (store.has(key) ? store.get(key) : (typeof initial === 'function' ? initial() : initial)));
  const update = useCallback((next) => {
    setValue((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      store.set(key, resolved);
      return resolved;
    });
  }, [key]);
  return [value, update];
}
