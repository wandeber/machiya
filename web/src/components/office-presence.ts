import { useCallback, useState } from "react";

// Keep a departing actor's space (or a closing department's floor) until the
// walk finishes. Live data always wins if the same identity comes back.
export function reconcileOfficePresence<T>(live: T[], present: T[], key: (item: T) => string) {
  const ids = new Set(live.map(key));
  const visible = [...live];
  present.forEach((item, index) => {
    if (!ids.has(key(item))) visible.splice(index, 0, item);
  });
  return visible;
}

export function useOfficePresence<T>(live: T[], key: (item: T) => string) {
  const [present, setPresent] = useState(live);
  const ids = new Set(live.map(key));
  const visible = reconcileOfficePresence(live, present, key);
  if (present.length !== visible.length || visible.some((item, i) => item !== present[i])) {
    setPresent(visible);
  }
  const dismiss = useCallback((id: string) => {
    setPresent(current => current.filter(item => key(item) !== id));
  }, [key]);
  return { visible, ids, dismiss };
}
