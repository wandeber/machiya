export function canonicalStorageKey(key: string) {
  return key.replace(/^agent-control(?=[:.])/, "machiya");
}

export function legacyStorageKey(key: string) {
  return key.replace(/^machiya(?=[:.])/, "agent-control");
}

/** Copy an existing preference on first access, without removing its legacy
 * value. Updates to a pre-upgrade preference also remain readable on rollback. */
export function getPreference(storage: Storage, key: string): string | null {
  const value = storage.getItem(key);
  if (value !== null) return value;
  const legacy = legacyStorageKey(key);
  if (legacy === key) return null;
  const previous = storage.getItem(legacy);
  if (previous !== null) {
    try { storage.setItem(key, previous); } catch { /* The legacy value is still readable. */ }
  }
  return previous;
}

export function setPreference(storage: Storage, key: string, value: string) {
  storage.setItem(key, value);
  const legacy = legacyStorageKey(key);
  if (legacy !== key && storage.getItem(legacy) !== null) storage.setItem(legacy, value);
}

export function removePreference(storage: Storage, key: string) {
  storage.removeItem(key);
  const legacy = legacyStorageKey(key);
  if (legacy !== key) storage.removeItem(legacy);
}
