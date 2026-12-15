#!/usr/bin/env node
import path from "node:path";
import { rm } from "node:fs/promises";
import { connectKeepalive, createLink, listenJsonLine } from "./link/index.js";
import { createLlm, loadAgentConfig } from "./llm/index.js";
import { createLoop } from "./loop/index.js";
import { createRegistry, type AgentRow } from "./registry/index.js";
import { createScheduler } from "./scheduler/index.js";
import { createWakes, timePointsFromProject, type Wake } from "./wakes/index.js";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) return undefined;
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asType(value: unknown): AgentRow["type"] {
  return value === "avatar" ? "avatar" : "manager";
}

function sortWakes(items: Wake[]): Wake[] {
  return [...items].sort((a, b) => a.due_at - b.due_at || a.wake_id.localeCompare(b.wake_id));
}

async function connectHub(sockPath: string) {
  let last: Error = new Error("hub 未运行");
  for (let i = 0; i < 50; i += 1) {
    try {
      return await connectKeepalive(sockPath, { cmd: "hello" });
    } catch (err) {
      last = err instanceof Error ? err : new Error(String(err));
      await sleep(100);
    }
  }
  throw last;
}

async function main(): Promise<void> {
  const dataRoot = path.resolve(flag("data-root") ?? process.env.CRABTEAM_DATA_ROOT ?? "");
  if (!dataRoot) throw new Error("缺少 --data-root");
  const sockDir = path.resolve(flag("sock-dir") ?? dataRoot);
  const hubSock = path.join(sockDir, "hub-agent.sock");
  const agentSock = path.join(sockDir, "agent.sock");
  const config = await loadAgentConfig(dataRoot);
  const link = createLink(hubSock);
  const registry = createRegistry(dataRoot);
  const wakes = createWakes(dataRoot);
  const lastStatus = new Map<string, { status: string; error?: string }>();
  let booted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let arming = false;
  let pendingArm = false;

  async function sendStatus(agent: AgentRow, status: string, error: string | undefined, all: Wake[]): Promise<void> {
    let next: number | null = null;
    for (const item of all) {
      if (item.agent_id !== agent.agent_id) continue;
      if (next === null || item.due_at < next) next = item.due_at;
    }
    await link.callHub({
      cmd: "agent.status",
      team_id: agent.team_id,
      owner_id: agent.owner_id,
      agent_type: agent.type,
      status,
      error,
      next_wake_at: next,
    }).catch(() => undefined);
  }

  async function refreshNext(all: Wake[]): Promise<void> {
    for (const agent of await registry.list()) {
      const snap = lastStatus.get(agent.agent_id) ?? { status: "idle" };
      await sendStatus(agent, snap.status, snap.error, all);
    }
  }

  const loop = createLoop({
    root: dataRoot,
    llm: createLlm(config),
    link,
    config,
    wakes,
    onSchedule: () => { void arm(); },
  });
  const scheduler = createScheduler({
    concurrency: config.llm_concurrency,
    backoffBaseSeconds: config.backoff_base_seconds,
    async run(agent, items, runCtx) {
      await loop.run(agent, sortWakes(items), runCtx);
      await wakes.remove(items.map((item) => item.wake_id));
      void recomputeBriefsForAgent(agent).then(() => arm()).catch(() => { void arm(); });
    },
    onStatus(agent, status, error) {
      lastStatus.set(agent.agent_id, { status, error });
      void wakes.list().then((all) => sendStatus(agent, status, error, all));
    },
  });
  setInterval(() => {
    scheduler.tick();
  }, 250);

  async function enqueueDue(nowMs: number): Promise<void> {
    const due = await wakes.due(nowMs);
    const grouped = new Map<string, Wake[]>();
    for (const item of due) {
      const list = grouped.get(item.agent_id) ?? [];
      list.push(item);
      grouped.set(item.agent_id, list);
    }
    for (const [agentId, items] of grouped) {
      const agent = await registry.get(agentId);
      if (agent) scheduler.enqueue(agent, items);
    }
  }

  function briefSigOf(raw: unknown): string {
    if (!Array.isArray(raw)) return "";
    const parts: string[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as { todo_id?: unknown; rev?: unknown };
      if (typeof row.todo_id === "string" && row.todo_id && typeof row.rev === "number" && row.rev > 0) {
        parts.push(`${row.todo_id}:${row.rev}`);
      }
    }
    return parts.sort().join(",");
  }

  async function recomputeBriefsForAgent(agent: AgentRow): Promise<void> {
    if (!agent.enabled) return;
    if (agent.type === "manager") {
      const pending = await link.callHub({ cmd: "manager.pending", team_id: agent.team_id });
      const sig = briefSigOf(pending.todo_briefs);
      if (!sig) return;
      const wake = await wakes.add({
        agent_id: agent.agent_id,
        owner_id: agent.owner_id,
        agent_type: "manager",
        due_at: Date.now(),
        source: "todo_brief",
        ref: { sig },
      });
      scheduler.enqueue(agent, [wake]);
      return;
    }
    const pending = await link.callHub({
      cmd: "avatar.pending",
      team_id: agent.team_id,
      owner_id: agent.owner_id,
    });
    const sig = briefSigOf(pending.todo_briefs);
    if (!sig) return;
    const convId = typeof pending.self_conversation_id === "string" ? pending.self_conversation_id : "";
    const wake = await wakes.add({
      agent_id: agent.agent_id,
      owner_id: agent.owner_id,
      agent_type: "avatar",
      due_at: Date.now(),
      source: "todo_brief",
      ref: { sig, ...(convId ? { conversation_id: convId } : {}) },
    });
    scheduler.enqueue(agent, [wake]);
  }

  async function recomputeBriefs(teamId: string, onlyOwnerId?: string): Promise<void> {
    for (const agent of await registry.list()) {
      if (agent.team_id !== teamId || !agent.enabled) continue;
      if (onlyOwnerId && agent.owner_id !== onlyOwnerId) continue;
      try {
        await recomputeBriefsForAgent(agent);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
      }
    }
  }

  async function recompute(teamId: string): Promise<void> {
    const manager = (await registry.list()).find((item) => item.team_id === teamId && item.type === "manager");
    if (manager) {
      const project = await link.callHub({ cmd: "project.get", team_id: teamId });
      const pending = await link.callHub({ cmd: "manager.pending", team_id: teamId });
      const rawCursor = pending.last_time_wake_at;
      const cursor = typeof rawCursor === "number" ? rawCursor : null;
      const current = await wakes.replaceTime({
        agent_id: manager.agent_id,
        owner_id: manager.owner_id,
        agent_type: manager.type,
      }, timePointsFromProject(project, cursor));
      scheduler.retain(manager.agent_id, "time", new Set(current.map((item) => item.wake_id)));
      const nowMs = Date.now();
      const due = current.filter((item) => item.due_at <= nowMs);
      if (due.length) scheduler.enqueue(manager, due);
    }
    await recomputeBriefs(teamId);
  }

  async function arm(): Promise<void> {
    if (!booted) return;
    if (arming) {
      pendingArm = true;
      return;
    }
    arming = true;
    try {
      do {
        pendingArm = false;
        if (timer) clearTimeout(timer);
        timer = null;
        const nowMs = Date.now();
        await enqueueDue(nowMs);
        const all = await wakes.list();
        let best: number | null = null;
        for (const item of all) {
          if (item.due_at <= nowMs) continue;
          if (best === null || item.due_at < best) best = item.due_at;
        }
        await refreshNext(all);
        if (best !== null) {
          const wait = Math.min(Math.max(20, best - Date.now() + 30), 2_147_483_647);
          timer = setTimeout(() => { void arm(); }, wait);
          timer.unref?.();
        }
      } while (pendingArm);
    } finally {
      arming = false;
    }
  }

  async function findAgent(teamId: string, ownerId: string, type: AgentRow["type"]): Promise<AgentRow | null> {
    const agents = await registry.list();
    return type === "manager"
      ? agents.find((item) => item.team_id === teamId && item.type === "manager") ?? null
      : agents.find((item) => item.team_id === teamId && item.owner_id === ownerId && item.type === "avatar") ?? null;
  }

  await rm(agentSock, { force: true }).catch(() => undefined);
  await listenJsonLine(agentSock, async (command) => {
    if (command.cmd === "ensure_agent") {
      const teamId = String(command.team_id ?? "");
      const ownerId = String(command.owner_id ?? "");
      const type = asType(command.type);
      const agent = await registry.ensureAgent(teamId, ownerId, type);
      if (command.source === "setup") {
        const conversationId = typeof command.conversation_id === "string" ? command.conversation_id : "";
        const wake = await wakes.add({
          agent_id: agent.agent_id,
          owner_id: ownerId,
          agent_type: type,
          due_at: typeof command.due_at === "number" ? command.due_at : Date.now(),
          source: "setup",
          ref: conversationId ? { conversation_id: conversationId } : {},
        });
        scheduler.enqueue(agent, [wake]);
        void arm();
      }
      return { ok: true, agent_id: agent.agent_id };
    }
    if (command.cmd === "remove_agent") {
      const teamId = String(command.team_id ?? "");
      const ownerId = typeof command.owner_id === "string" ? command.owner_id : "";
      const gone = ownerId
        ? [await registry.remove(teamId, ownerId)].flatMap((item) => item ? [item] : [])
        : await registry.removeByTeam(teamId);
      for (const agent of gone) {
        scheduler.dropQueued(agent.agent_id);
        await wakes.removeByAgent(agent.agent_id);
        lastStatus.delete(agent.agent_id);
      }
      void arm();
      return { ok: true };
    }
    if (command.cmd === "wake_message") {
      const type = asType(command.agent_type);
      const teamId = String(command.team_id ?? "");
      const ownerId = String(command.owner_id ?? "");
      const agent = await findAgent(teamId, ownerId, type);
      if (!agent) return { ok: true };
      const item = command.item && typeof command.item === "object" && !Array.isArray(command.item)
        ? command.item as Record<string, unknown>
        : undefined;
      const wake = await wakes.add({
        agent_id: agent.agent_id,
        owner_id: agent.owner_id,
        agent_type: agent.type,
        due_at: Date.now(),
        source: "message",
        ref: item ? { item } : {},
      });
      scheduler.enqueue(agent, [wake]);
      void arm();
      return { ok: true };
    }
    if (command.cmd === "wake_test") {
      const type = asType(command.agent_type);
      const teamId = String(command.team_id ?? "");
      const ownerId = String(command.owner_id ?? "");
      const agent = await findAgent(teamId, ownerId, type);
      if (!agent) return { ok: false, error: "没有这个 agent" };
      const conversationId = typeof command.conversation_id === "string" ? command.conversation_id : "";
      const wake = await wakes.add({
        agent_id: agent.agent_id,
        owner_id: agent.owner_id,
        agent_type: agent.type,
        due_at: Date.now(),
        source: "test",
        ref: conversationId ? { conversation_id: conversationId } : {},
      });
      scheduler.enqueue(agent, [wake]);
      scheduler.retryNow(agent.agent_id);
      void arm();
      return { ok: true };
    }
    if (command.cmd === "project_changed") {
      try {
        await recompute(String(command.team_id ?? ""));
        await arm();
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
      }
      return { ok: true };
    }
    if (command.cmd === "owner_online") {
      const ownerId = String(command.owner_id ?? "");
      const isOnline = command.online !== false;
      scheduler.setOnline(ownerId, isOnline);
      if (isOnline) {
        for (const agent of await registry.list()) {
          if (agent.owner_id === ownerId && agent.enabled) {
            await recomputeBriefsForAgent(agent).catch(() => undefined);
          }
        }
        void arm();
      }
      return { ok: true };
    }
    if (command.cmd === "set_enabled") {
      const type = asType(command.type);
      const enabled = command.enabled !== false;
      const teamId = String(command.team_id ?? "");
      const ownerId = String(command.owner_id ?? "");
      const agent = await registry.setEnabled(
        teamId,
        ownerId,
        type,
        enabled,
      );
      if (!enabled && type === "avatar") {
        await wakes.removeByAgent(agent.agent_id);
        scheduler.dropQueued(agent.agent_id);
      }
      scheduler.setEnabled(agent, enabled);
      if (enabled) await recomputeBriefsForAgent(agent).catch(() => undefined);
      void arm();
      return { ok: true, agent_id: agent.agent_id };
    }
    throw new Error("未知命令");
  });

  const { socket, hello } = await connectHub(hubSock);
  socket.on("close", () => process.exit(0));
  socket.on("error", () => process.exit(1));
  const online = Array.isArray(hello.online) ? hello.online.filter((item): item is string => typeof item === "string") : [];
  scheduler.seedOnline(online);

  await enqueueDue(Date.now());
  for (const agent of await registry.list()) {
    if (agent.type === "avatar") {
      if (agent.enabled) await recomputeBriefsForAgent(agent).catch(() => undefined);
      continue;
    }
    try {
      const pending = await link.callHub({ cmd: "manager.pending", team_id: agent.team_id });
      const items = Array.isArray(pending.items) ? pending.items : [];
      if (items.length) {
        const wake = await wakes.add({
          agent_id: agent.agent_id,
          owner_id: agent.owner_id,
          agent_type: "manager",
          due_at: Date.now(),
          source: "message",
          ref: {},
        });
        scheduler.enqueue(agent, [wake]);
      }
    } catch {
      /* 对账失败下一轮启动再试 */
    }
    try {
      await recompute(agent.team_id);
    } catch {
      /* 项目读取失败下一轮启动再试 */
    }
  }
  booted = true;
  await arm();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
