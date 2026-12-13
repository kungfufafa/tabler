/** Reads shared table settings without losing the window's fallback when storage is unavailable. */
export function createTableMemory<T>(key: string, validEntry: (entry: unknown) => entry is T) {
  let memory: Record<string, T> = {};
  let storageText: string | null | undefined;

  const load = () => {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      if (raw !== undefined && raw !== storageText) {
        storageText = raw;
        const parsed: unknown = raw === null ? null : JSON.parse(raw);
        const entries =
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? Object.entries(parsed)
            : [];
        memory = Object.fromEntries(
          entries.filter((entry): entry is [string, T] => validEntry(entry[1])),
        );
      }
    } catch {
      // Unreadable storage: keep the in-memory settings.
    }
    return memory;
  };

  const save = (entries: Record<string, T>) => {
    memory = entries;
    try {
      const storage = globalThis.localStorage;
      if (!storage) return;
      const raw = JSON.stringify(entries);
      storage.setItem(key, raw);
      storageText = raw;
    } catch {
      // Storage unavailable or full: the in-memory copy still serves this window.
    }
  };

  const reset = () => {
    memory = {};
    storageText = undefined;
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      // Nothing to clear in storage.
    }
  };

  return { load, save, reset };
}
