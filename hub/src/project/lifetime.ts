import { Errors } from "../shared/errors.js";

export function createLifetime() {
  const active = new Map<string, Set<Promise<unknown>>>();
  const closing = new Set<string>();

  return {
    async use<T>(id: string, operation: () => Promise<T>) {
      if (closing.has(id)) throw Errors.notFound();
      const pending = active.get(id) ?? new Set<Promise<unknown>>();
      active.set(id, pending);
      const job = Promise.resolve().then(operation);
      pending.add(job);
      try {
        return await job;
      } finally {
        pending.delete(job);
        if (!pending.size) active.delete(id);
      }
    },

    async close(id: string, purge: () => Promise<void>) {
      if (closing.has(id)) throw Errors.notFound();
      closing.add(id);
      try {
        await Promise.allSettled(active.get(id) ?? []);
        await purge();
      } finally {
        closing.delete(id);
      }
    },
  };
}
