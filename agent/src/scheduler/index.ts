import type { AgentRow } from "../registry/index.js";
import type { Wake } from "../wakes/index.js";

export type AgentStatus = "idle" | "queued" | "running" | "offline" | "error";

export interface RunContext {
  signal: AbortSignal;
  drainFollowUp: () => Wake[];
}

interface Slot {
  agent: AgentRow;
  wakes: Wake[];
}

interface ActiveRun {
  slot: Slot;
  controller: AbortController;
}

interface Hold {
  agent: AgentRow;
  wakes: Wake[];
  until: number;
  retryable: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

const CAP_SECONDS = 600;

function merge(into: Wake[], extra: Wake[]): void {
  const seen = new Set(into.map((item) => item.wake_id));
  for (const wake of extra) {
    if (!seen.has(wake.wake_id)) {
      seen.add(wake.wake_id);
      into.push(wake);
    }
  }
}

function failureOf(err: unknown): { message: string; retryable: boolean; retryAfterMs?: number } {
  const message = err instanceof Error ? err.message : String(err);
  const retryable = !(err && typeof err === "object" && (err as { retryable?: boolean }).retryable === false);
  const raw = err && typeof err === "object" ? (err as { retryAfterMs?: unknown }).retryAfterMs : undefined;
  const retryAfterMs = typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
  return { message, retryable, retryAfterMs };
}

export function createScheduler(opts: {
  concurrency: number;
  backoffBaseSeconds?: number;
  now?: () => number;
  random?: () => number;
  run: (agent: AgentRow, wakes: Wake[], ctx: RunContext) => Promise<void>;
  onStatus?: (agent: AgentRow, status: AgentStatus, error?: string) => void;
}) {
  const managers: Slot[] = [];
  const avatars: Slot[] = [];
  const delayed = new Map<string, Slot>();
  const running = new Map<string, ActiveRun>();
  const cooling = new Map<string, Hold>();
  const fails = new Map<string, number>();
  const online = new Set<string>();
  const lastOwner = { manager: "", avatar: "" };
  const now = opts.now ?? (() => Date.now());
  const random = opts.random ?? Math.random;
  const base = Math.max(1, opts.backoffBaseSeconds ?? 30);
  let pumping = false;

  function queueOf(type: AgentRow["type"]): Slot[] {
    return type === "manager" ? managers : avatars;
  }

  function emit(agent: AgentRow, status: AgentStatus, error?: string): void {
    opts.onStatus?.(agent, status, error);
  }

  function backoffMs(attempt: number, retryAfterMs?: number): number {
    const expSeconds = Math.min(CAP_SECONDS, base * 2 ** Math.min(Math.max(0, attempt - 1), 16));
    const ms = expSeconds * 1000 * (1 + 0.1 * random());
    if (retryAfterMs !== undefined && retryAfterMs > ms) return retryAfterMs;
    return ms;
  }

  function pick(queue: Slot[], last: string): Slot | null {
    const at = now();
    const idxs: number[] = [];
    for (let i = 0; i < queue.length; i += 1) {
      const slot = queue[i];
      if (!slot) continue;
      if (!online.has(slot.agent.owner_id) || !slot.agent.enabled) continue;
      if (!slot.wakes.some((item) => item.due_at <= at)) continue;
      idxs.push(i);
    }
    if (!idxs.length) return null;
    const chosen = idxs.find((i) => queue[i]?.agent.owner_id !== last) ?? idxs[0];
    const slot = queue[chosen];
    if (!slot) return null;
    const due = slot.wakes.filter((item) => item.due_at <= at);
    const rest = slot.wakes.filter((item) => item.due_at > at);
    if (rest.length) slot.wakes = rest;
    else queue.splice(chosen, 1);
    return { agent: slot.agent, wakes: due };
  }

  function arm(row: Hold): void {
    const wait = Math.max(0, row.until - now());
    const timer = setTimeout(() => {
      pump();
    }, wait);
    timer.unref?.();
    row.timer = timer;
  }

  function releaseDue(): void {
    const at = now();
    const ready: Hold[] = [];
    for (const [id, row] of cooling) {
      if (!row.retryable || row.until > at) continue;
      if (row.timer) clearTimeout(row.timer);
      cooling.delete(id);
      ready.push(row);
    }
    for (const row of ready) enqueue(row.agent, row.wakes);
  }

  function hasRunnable(queue: Slot[], excludeOwner?: string): boolean {
    const at = now();
    return queue.some((slot) => (
      online.has(slot.agent.owner_id)
      && slot.agent.enabled
      && (!excludeOwner || slot.agent.owner_id !== excludeOwner)
      && slot.wakes.some((item) => item.due_at <= at)
    ));
  }

  function drainFollowUpFor(id: string, kind: "manager" | "avatar", slot: Slot, controller: AbortController): Wake[] {
    if (controller.signal.aborted) return [];
    if (kind === "avatar" && hasRunnable(managers)) return [];
    if (hasRunnable(queueOf(kind), slot.agent.owner_id)) return [];
    const held = delayed.get(id);
    if (!held) return [];
    const at = now();
    const due = held.wakes.filter((item) => item.due_at <= at);
    if (!due.length) return [];
    const rest = held.wakes.filter((item) => item.due_at > at);
    if (rest.length) held.wakes = rest;
    else delayed.delete(id);
    merge(slot.wakes, due);
    return due;
  }

  async function start(slot: Slot, kind: "manager" | "avatar"): Promise<void> {
    const id = slot.agent.agent_id;
    const controller = new AbortController();
    running.set(id, { slot, controller });
    if (kind === "manager") lastOwner.manager = slot.agent.owner_id;
    else lastOwner.avatar = slot.agent.owner_id;
    emit(slot.agent, "running");
    let failed = false;
    try {
      await opts.run(slot.agent, slot.wakes, {
        signal: controller.signal,
        drainFollowUp: () => drainFollowUpFor(id, kind, slot, controller),
      });
      fails.delete(id);
    } catch (err) {
      if (controller.signal.aborted) {
        fails.delete(id);
        delayed.delete(id);
      } else {
        failed = true;
        const info = failureOf(err);
        const attempt = (fails.get(id) ?? 0) + 1;
        fails.set(id, attempt);
        const wakes = [...slot.wakes];
        const extra = delayed.get(id);
        if (extra) {
          delayed.delete(id);
          merge(wakes, extra.wakes);
        }
        const agent = extra?.agent ?? slot.agent;
        const row: Hold = {
          agent,
          wakes,
          until: Number.POSITIVE_INFINITY,
          retryable: info.retryable,
        };
        cooling.set(id, row);
        if (info.retryable) {
          row.until = now() + backoffMs(attempt, info.retryAfterMs);
          arm(row);
        }
        emit(agent, "error", info.message);
      }
    } finally {
      running.delete(id);
      if (!controller.signal.aborted) {
        const extra = delayed.get(id);
        if (extra) {
          delayed.delete(id);
          if (failed) {
            const row = cooling.get(id);
            if (row) merge(row.wakes, extra.wakes);
            else enqueue(extra.agent, extra.wakes);
          } else {
            enqueue(extra.agent, extra.wakes);
          }
        }
      }
      pump();
      if (!failed && !controller.signal.aborted && !running.has(id) && !queueOf(kind).some((s) => s.agent.agent_id === id)) {
        emit(slot.agent, "idle");
      }
    }
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      releaseDue();
      while (running.size < Math.max(1, opts.concurrency)) {
        const manager = pick(managers, lastOwner.manager);
        const next = manager ?? pick(avatars, lastOwner.avatar);
        if (!next) break;
        void start(next, manager ? "manager" : "avatar");
      }
    } finally {
      pumping = false;
    }
  }

  function withoutRunning(agentId: string, wakes: Wake[]): Wake[] {
    const live = running.get(agentId);
    if (!live) return wakes;
    const ids = new Set(live.slot.wakes.map((item) => item.wake_id));
    return wakes.filter((item) => !ids.has(item.wake_id));
  }

  function enqueue(agent: AgentRow, wakes: Wake[]): void {
    const incoming = withoutRunning(agent.agent_id, wakes);
    if (!incoming.length) return;
    if (running.has(agent.agent_id)) {
      const held = delayed.get(agent.agent_id);
      if (held) merge(held.wakes, incoming);
      else delayed.set(agent.agent_id, { agent, wakes: [...incoming] });
      return;
    }
    const paused = cooling.get(agent.agent_id);
    if (paused) {
      merge(paused.wakes, incoming);
      paused.agent = agent;
      if (!paused.retryable) {
        if (paused.timer) clearTimeout(paused.timer);
        cooling.delete(agent.agent_id);
        enqueue(agent, paused.wakes);
      }
      return;
    }
    const queue = queueOf(agent.type);
    const existing = queue.find((item) => item.agent.agent_id === agent.agent_id);
    if (existing) {
      merge(existing.wakes, incoming);
      return;
    }
    queue.push({ agent, wakes: [...incoming] });
    emit(agent, !agent.enabled || !online.has(agent.owner_id) ? (agent.enabled ? "offline" : "idle") : "queued");
    void pump();
  }

  function patchEnabled(agentId: string, enabled: boolean): AgentRow | null {
    let found: AgentRow | null = null;
    const touch = (slot: Slot) => {
      if (slot.agent.agent_id !== agentId) return;
      slot.agent = { ...slot.agent, enabled };
      found = slot.agent;
    };
    for (const slot of managers) touch(slot);
    for (const slot of avatars) touch(slot);
    for (const slot of delayed.values()) touch(slot);
    for (const active of running.values()) touch(active.slot);
    for (const slot of cooling.values()) touch(slot);
    return found;
  }

  function retain(agentId: string, source: Wake["source"], keep: Set<string>): void {
    const trim = (slot: Slot): boolean => {
      if (slot.agent.agent_id !== agentId) return false;
      slot.wakes = slot.wakes.filter((item) => item.source !== source || keep.has(item.wake_id));
      return slot.wakes.length === 0;
    };
    for (const queue of [managers, avatars]) {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const slot = queue[i];
        if (slot && trim(slot)) queue.splice(i, 1);
      }
    }
    const held = delayed.get(agentId);
    if (held && trim(held)) delayed.delete(agentId);
    const paused = cooling.get(agentId);
    if (paused && trim(paused)) {
      if (paused.timer) clearTimeout(paused.timer);
      cooling.delete(agentId);
    }
  }

  function dropQueued(agentId: string): void {
    const pull = (queue: Slot[]) => {
      const index = queue.findIndex((item) => item.agent.agent_id === agentId);
      if (index >= 0) queue.splice(index, 1);
    };
    pull(managers);
    pull(avatars);
    delayed.delete(agentId);
    const paused = cooling.get(agentId);
    if (paused?.timer) clearTimeout(paused.timer);
    cooling.delete(agentId);
    fails.delete(agentId);
    const active = running.get(agentId);
    if (active) active.controller.abort();
  }

  function refreshOwner(ownerId: string, isOn: boolean): void {
    for (const slot of [...managers, ...avatars]) {
      if (slot.agent.owner_id === ownerId && !running.has(slot.agent.agent_id)) {
        emit(slot.agent, !slot.agent.enabled ? "idle" : (isOn ? "queued" : "offline"));
      }
    }
  }

  function retryNow(agentId: string): void {
    const paused = cooling.get(agentId);
    if (!paused) {
      pump();
      return;
    }
    if (paused.timer) clearTimeout(paused.timer);
    cooling.delete(agentId);
    enqueue(paused.agent, paused.wakes);
  }

  return {
    enqueue,
    retain,
    retryNow,
    tick(): void {
      pump();
    },
    setOnline(ownerId: string, isOn: boolean): void {
      if (isOn) online.add(ownerId);
      else online.delete(ownerId);
      refreshOwner(ownerId, isOn);
      if (isOn) void pump();
    },
    seedOnline(ids: string[]): void {
      for (const id of ids) online.add(id);
    },
    setEnabled(agent: AgentRow, enabled: boolean): void {
      const patched = patchEnabled(agent.agent_id, enabled) ?? { ...agent, enabled };
      if (!enabled) {
        const active = running.get(patched.agent_id);
        if (active) active.controller.abort();
        emit(patched, "idle");
        return;
      }
      const hasPending = queueOf(patched.type).some((slot) => slot.agent.agent_id === patched.agent_id) || delayed.has(patched.agent_id);
      if (!running.has(patched.agent_id) && !cooling.has(patched.agent_id)) {
        emit(patched, !hasPending ? "idle" : (online.has(patched.owner_id) ? "queued" : "offline"));
      }
      void pump();
    },
    dropQueued,
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
