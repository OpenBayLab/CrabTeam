import { randomBytes } from "node:crypto";

export interface HubEvent {
  type: string;
  team_id?: string;
  project_id?: string;
  conversation_id?: string;
  message_id?: string;
  seq?: number;
  user_id?: string;
  online?: boolean;
  reason?: string;
  agent_type?: string;
  progress?: { started_ms: number; step: number; action: string };
  upload_id?: string;
  received?: number;
  status?: string;
  error?: string;
  next_wake_at?: string | null;
}

export interface PresenceProject {
  project_id: string;
  user_ids: string[];
}

interface Item {
  n: number;
  event: HubEvent;
}

interface Waiter {
  cursorN: number;
  resolve: (value: PollResult) => void;
  handle: unknown;
}

interface Ring {
  items: Item[];
  next: number;
  waiters: Waiter[];
}

export type PollResult = { events: HubEvent[]; cursor: string } | { resync: true };

const SCAN_MS = 10_000;

export function createEvent(opts: {
  ringSize: number;
  now?: () => number;
  presenceTimeoutMs?: number;
  teamOwner?: (userId: string) => Promise<{ team_id: string; user_id: string } | undefined>;
  roster?: () => Promise<PresenceProject[]>;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  onPresence?: (userId: string, online: boolean) => void;
}) {
  const bootId = randomBytes(8).toString("hex");
  const rings = new Map<string, Ring>();
  const lastSeen = new Map<string, number>();
  const online = new Set<string>();
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = opts.presenceTimeoutMs ?? 60_000;
  const schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = opts.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let scanTimer: unknown = null;
  let stopped = true;

  function ring(userId: string): Ring {
    let found = rings.get(userId);
    if (!found) {
      found = { items: [], next: 1, waiters: [] };
      rings.set(userId, found);
    }
    return found;
  }

  function cursorOf(n: number): string {
    return `${bootId}:${n}`;
  }

  function take(userId: string, cursorN: number): PollResult {
    const current = ring(userId);
    const oldest = current.items[0]?.n ?? current.next;
    if (current.items.length > 0 && oldest > cursorN + 1) return { resync: true };
    const picked = current.items.filter((item) => item.n > cursorN);
    const last = picked.length ? picked[picked.length - 1].n : cursorN;
    return { events: picked.map((item) => item.event), cursor: cursorOf(last) };
  }

  function publish(userIds: string[], event: HubEvent): void {
    for (const userId of new Set(userIds)) {
      const current = ring(userId);
      if (event.type === "project.removed") current.items = current.items.filter(item => item.event.project_id !== event.project_id);
      const n = current.next;
      current.next += 1;
      current.items.push({ n, event });
      while (current.items.length > opts.ringSize) current.items.shift();
      const pending = current.waiters.splice(0);
      for (const waiter of pending) {
        cancel(waiter.handle);
        waiter.resolve(take(userId, waiter.cursorN));
      }
    }
  }

  async function broadcast(userId: string, isOnline: boolean): Promise<void> {
    const admin = await opts.teamOwner?.(userId);
    if (admin) publish([admin.user_id], { type: "team.changed", team_id: admin.team_id });
    if (!opts.roster) return;
    const projects = await opts.roster();
    for (const project of projects) {
      if (!project.user_ids.includes(userId)) continue;
      publish(project.user_ids, {
        type: "presence.changed",
        project_id: project.project_id,
        user_id: userId,
        online: isOnline,
      });
    }
  }

  function emitPresence(userId: string, isOnline: boolean): void {
    try {
      opts.onPresence?.(userId, isOnline);
    } catch (err) {
      console.error(err);
    }
  }

  function touch(userId: string): Promise<void> {
    lastSeen.set(userId, now());
    if (online.has(userId)) return Promise.resolve();
    online.add(userId);
    emitPresence(userId, true);
    return broadcast(userId, true);
  }

  function release(userId: string): void {
    const current = ring(userId);
    const pending = current.waiters.splice(0);
    for (const waiter of pending) {
      cancel(waiter.handle);
      waiter.resolve(take(userId, waiter.cursorN));
    }
  }

  async function offline(userId: string): Promise<void> {
    if (!online.has(userId)) return;
    const seen = lastSeen.get(userId);
    online.delete(userId);
    lastSeen.delete(userId);
    try {
      await broadcast(userId, false);
      emitPresence(userId, false);
    } catch (err) {
      online.add(userId);
      if (seen !== undefined) lastSeen.set(userId, seen);
      throw err;
    } finally {
      release(userId);
    }
  }

  async function scan(): Promise<void> {
    const at = now();
    for (const [userId, seen] of [...lastSeen]) {
      if (!online.has(userId)) continue;
      if (ring(userId).waiters.length > 0) continue;
      if (at - seen <= timeoutMs) continue;
      online.delete(userId);
      await broadcast(userId, false);
      emitPresence(userId, false);
    }
  }

  function poll(userId: string, cursor: string | null, waitSeconds: number): Promise<PollResult> {
    const presence = touch(userId);
    const current = ring(userId);
    let result: Promise<PollResult>;
    if (!cursor) result = Promise.resolve({ events: [], cursor: cursorOf(current.next - 1) });
    else {
      const match = /^([^:]+):(\d+)$/.exec(cursor);
      if (!match || match[1] !== bootId) result = Promise.resolve({ resync: true });
      else {
        const cursorN = Number(match[2]);
        const immediate = take(userId, cursorN);
        if ("resync" in immediate || immediate.events.length > 0 || waitSeconds <= 0) result = Promise.resolve(immediate);
        else {
          result = new Promise((resolve) => {
            const waiter: Waiter = { cursorN, resolve, handle: null };
            waiter.handle = schedule(() => {
              current.waiters = current.waiters.filter((item) => item !== waiter);
              resolve(take(userId, cursorN));
            }, waitSeconds * 1000);
            current.waiters.push(waiter);
          });
        }
      }
    }
    return Promise.resolve(presence).then(() => result);
  }

  return {
    bootId,
    publish,
    poll,
    offline,
    scan,
    isOnline(userId: string): boolean {
      return online.has(userId);
    },
    listOnline(): string[] {
      return [...online];
    },
    start(): () => void {
      stopped = false;
      const tick = () => {
        if (stopped) return;
        void scan().catch((err: unknown) => console.error(err)).finally(() => {
          if (!stopped) scanTimer = schedule(tick, SCAN_MS);
        });
      };
      scanTimer = schedule(tick, SCAN_MS);
      return () => {
        stopped = true;
        if (scanTimer != null) cancel(scanTimer);
      };
    },
  };
}

export type EventModule = ReturnType<typeof createEvent>;
