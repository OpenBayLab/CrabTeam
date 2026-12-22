import type { ProgressView } from "./types";

type Entry = { dirty: boolean; job: Promise<ProgressView | null> };

export function createOverviewQueue(
  read: (key: string) => Promise<ProgressView>,
  publish: (key: string, value: ProgressView) => void,
) {
  const pending = new Map<string, Entry>();

  async function drain(key: string, entry: Entry) {
    try {
      for (;;) {
        entry.dirty = false;
        const result = await read(key);
        if (pending.get(key) !== entry) return null;
        publish(key, result);
        if (!entry.dirty) return result;
      }
    } finally {
      if (pending.get(key) === entry) pending.delete(key);
    }
  }

  return {
    refresh(key: string) {
      const current = pending.get(key);
      if (current) {
        current.dirty = true;
        return current.job;
      }
      const entry: Entry = { dirty: false, job: Promise.resolve(null) };
      pending.set(key, entry);
      entry.job = drain(key, entry);
      return entry.job;
    },
    retain(keys: Set<string>) {
      for (const key of pending.keys()) if (!keys.has(key)) pending.delete(key);
    },
  };
}
