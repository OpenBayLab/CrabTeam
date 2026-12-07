import { randomBytes } from "node:crypto";
import { formatLocal } from "../../../shared/time.js";
import path from "node:path";
import { parse } from "yaml";
import type { EventModule } from "../event/index.js";
import { delivers, wakeItemOf } from "../message/index.js";
import type { MessageModule } from "../message/index.js";
import type { ProjectModule } from "../project/index.js";
import { Errors } from "../shared/errors.js";
import { requestJsonLine } from "../shared/jsonline.js";
import type { ChatMessage, Conversation } from "../shared/schemas/index.js";
import { selfAvatarConversation, type Actor } from "../team/index.js";
import { isSandboxTool, type Sandbox } from "../sandbox/index.js";
import type { Store } from "../store/index.js";
import type { TeamModule } from "../team/index.js";

export interface Permissions {
  callers: Record<string, string[]>;
  paths: Record<string, Record<string, string>>;
  tools: Record<string, Record<string, "r" | "w">>;
}

export type GateResult = { ok: true } | { ok: false; error: string };

const ROOTS = ["/crabteam-agent", "/crabteam-private", "/crabteam-public"];

function asStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asAccessMap(value: unknown): Record<string, "r" | "w"> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const args: Record<string, "r" | "w"> = {};
  for (const [key, access] of Object.entries(value as Record<string, unknown>)) {
    if (access === "r" || access === "w") args[key] = access;
  }
  return Object.keys(args).length ? args : null;
}

function asPathMap(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const map: Record<string, string> = {};
  for (const [prefix, access] of Object.entries(value as Record<string, unknown>)) {
    if (typeof access === "string") map[prefix] = access;
  }
  return map;
}

function hasDotDot(raw: string): boolean {
  return raw.split("/").includes("..");
}

function matchesPrefix(agentPath: string, prefix: string): boolean {
  if (agentPath === prefix) return true;
  if (prefix.endsWith("/")) return agentPath.startsWith(prefix) || `${agentPath}/` === prefix;
  return agentPath.startsWith(`${prefix}/`);
}

function pathAccess(paths: Record<string, string>, agentPath: string): string | null {
  let best = "";
  let access: string | null = null;
  for (const [prefix, value] of Object.entries(paths)) {
    if (!matchesPrefix(agentPath, prefix)) continue;
    if (prefix.length >= best.length) {
      best = prefix;
      access = value;
    }
  }
  return access;
}

function allows(have: string, need: "r" | "w"): boolean {
  if (need === "r") return have === "r" || have === "rw" || have === "w";
  return have === "rw" || have === "w";
}

function checkPath(paths: Record<string, string>, raw: unknown, need: "r" | "w"): GateResult {
  if (typeof raw !== "string" || !raw) return { ok: false, error: "缺少路径" };
  if (hasDotDot(raw) || raw.includes("\\")) return { ok: false, error: "路径含 .." };
  const normalized = path.posix.normalize(raw);
  if (!ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
    return { ok: false, error: "路径超出允许范围" };
  }
  const access = pathAccess(paths, normalized);
  if (!access) return { ok: false, error: "路径未授权" };
  if (!allows(access, need)) return { ok: false, error: need === "w" ? "路径只读" : "路径未授权" };
  return { ok: true };
}

interface PendingCall {
  id: string;
  owner_id: string;
  tool: string;
  args: Record<string, unknown>;
  status: "pending" | "claimed";
  resolve: (value: { ok: boolean; result?: unknown; error?: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

const CALL_TIMEOUT_MS = 60_000;

export function parsePermissions(text: string): Permissions {
  const raw = parse(text) as {
    callers?: Record<string, unknown>;
    paths?: Record<string, unknown>;
    tools?: Record<string, unknown>;
  } | null;
  const callers: Record<string, string[]> = {};
  for (const [name, tools] of Object.entries(raw?.callers ?? {})) {
    callers[name] = asStringList(tools);
  }
  const paths: Record<string, Record<string, string>> = {};
  for (const [caller, value] of Object.entries(raw?.paths ?? {})) {
    const parsed = asPathMap(value);
    if (parsed) paths[caller] = parsed;
  }
  const tools: Record<string, Record<string, "r" | "w">> = {};
  for (const [name, rule] of Object.entries(raw?.tools ?? {})) {
    const parsed = asAccessMap(rule);
    if (parsed) tools[name] = parsed;
  }
  return { callers, paths, tools };
}

export function gate(
  perms: Permissions,
  caller: string,
  tool: string,
  args: Record<string, unknown> = {},
): GateResult {
  const allowed = perms.callers[caller];
  if (!allowed) return { ok: false, error: `未知 caller: ${caller}` };
  if (!allowed.includes(tool)) return { ok: false, error: `工具未放行: ${caller}.${tool}` };
  const rule = perms.tools[tool];
  if (!rule) return { ok: true };
  const paths = perms.paths[caller] ?? {};
  for (const [key, need] of Object.entries(rule)) {
    const checked = checkPath(paths, args[key], need);
    if (!checked.ok) return checked;
  }
  return { ok: true };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function createAgentLink(store: Store, deps: {
  team: TeamModule;
  event: EventModule;
  message: MessageModule;
  project: ProjectModule;
  now?: () => number;
  callTimeoutMs?: number;
  callAgent?: (command: Record<string, unknown>) => Promise<Record<string, unknown>>;
  sandbox?: Sandbox;
}) {
  const timeoutMs = deps.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const now = deps.now ?? (() => Date.now());
  const calls = new Map<string, PendingCall>();
  let perms: Permissions | null = null;
  let ready = false;
  let readyWait: { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;

  async function permissions(): Promise<Permissions> {
    if (!perms) perms = parsePermissions(await store.readAsset("caller.permissions.yaml"));
    return perms;
  }

  function callAgent(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (deps.callAgent) return deps.callAgent(command);
    return store.agentSocketPath().then((sock) => requestJsonLine(sock, command));
  }

  async function notify(command: Record<string, unknown>): Promise<void> {
    try {
      await callAgent(command);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
    }
  }

  function markReady(): void {
    ready = true;
    if (readyWait) {
      clearTimeout(readyWait.timer);
      readyWait.resolve();
      readyWait = null;
    }
  }

  function waitReady(ms: number): Promise<void> {
    if (ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        readyWait = null;
        reject(new Error("agent 未就绪"));
      }, ms);
      readyWait = { resolve, reject, timer };
    });
  }

  async function relay(input: {
    caller: string;
    owner_id: string;
    tool: string;
    args: Record<string, unknown>;
  }): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    if (!deps.event.isOnline(input.owner_id)) return { ok: false, error: "owner_offline" };
    const id = `call_${randomBytes(8).toString("hex")}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!calls.delete(id)) return;
        resolve({ ok: false, error: "client_timeout" });
      }, timeoutMs);
      calls.set(id, {
        id,
        owner_id: input.owner_id,
        tool: input.tool,
        args: input.args,
        status: "pending",
        resolve: (value) => {
          clearTimeout(timer);
          calls.delete(id);
          resolve(value);
        },
        timer,
      });
      deps.event.publish([input.owner_id], { type: "agent.call" });
    });
  }

  async function handleFromAgent(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cmd = String(command.cmd ?? "");
    if (cmd === "hello") {
      markReady();
      return { ok: true, online: deps.event.listOnline() };
    }
    if (cmd === "online.snapshot") {
      return { online: deps.event.listOnline() };
    }
    if (cmd === "context.team") {
      const teamId = String(command.team_id ?? "");
      const team = await deps.team.getTeam(teamId);
      if (!team) throw new Error("没有这个 team");
      const conversations = (await deps.team.listConversations(teamId)).map((item) => ({
        conversation_id: item.conversation_id,
        type: item.type,
        participants: item.participants,
      }));
      const members = team.members.map((item) => ({
        user_id: item.user_id,
        display_name: item.display_name,
        avatar_enabled: item.avatar_enabled,
        online: deps.event.isOnline(item.user_id),
      }));
      return {
        team_id: team.team_id,
        name: team.name,
        owner_id: team.owner_id,
        utc_offset: team.utc_offset,
        language: team.language ?? "en",
        conversations,
        members,
      };
    }
    if (cmd === "manager.pending") {
      const teamId = String(command.team_id ?? "");
      const team = await deps.team.getTeam(teamId);
      if (!team) throw new Error("没有这个 team");
      const [messages, delivery, conversations] = await Promise.all([
        deps.message.pending(teamId),
        deps.message.delivery(teamId),
        deps.team.listConversations(teamId),
      ]);
      const types = new Map(conversations.map((item) => [item.conversation_id, item.type]));
      const at = now();
      return {
        items: messages.map((item) => wakeItemOf(item, types.get(item.conversation_id) ?? "", at)),
        last_time_wake_at: delivery.last_time_wake_at,
      };
    }
    if (cmd === "manager.ack") {
      const teamId = String(command.team_id ?? "");
      const team = await deps.team.getTeam(teamId);
      if (!team) throw new Error("没有这个 team");
      const delivered = asRecord(command.delivered);
      const next: Record<string, number> = {};
      for (const [key, value] of Object.entries(delivered)) {
        if (typeof value === "number" && Number.isInteger(value) && value >= 0) next[key] = value;
      }
      const last = command.last_time_wake_at;
      await deps.message.ack(teamId, {
        delivered: next,
        last_time_wake_at: typeof last === "number" || last === null ? last : undefined,
      });
      return { ok: true };
    }
    if (cmd === "agent.status") {
      const ownerId = String(command.owner_id ?? "");
      if (!ownerId) throw new Error("缺少 owner_id");
      const nextWake = command.next_wake_at;
      const teamId = String(command.team_id ?? "");
      const team = await deps.team.getTeam(teamId);
      const agentType = String(command.agent_type ?? "") === "manager" ? "manager" : "avatar";
      await deps.team.reportAgentStatus({
        team_id: teamId,
        agent_type: agentType,
        owner_id: ownerId,
        status: String(command.status ?? ""),
        error: typeof command.error === "string" ? command.error : undefined,
        next_wake_at: team && typeof nextWake === "number" ? formatLocal(nextWake, team.utc_offset) : null,
      });
      return { ok: true };
    }
    if (cmd === "project.get") {
      const view = await deps.project.view(String(command.team_id ?? ""));
      return { ...view } as Record<string, unknown>;
    }
    if (cmd === "tool.call") {
      const teamId = String(command.team_id ?? "");
      const team = await deps.team.getTeam(teamId);
      if (!team) return { ok: false, error: "没有这个 team" };
      const ownerId = String(command.owner_id ?? "");
      if (!team.members.some((item) => item.user_id === ownerId)) return { ok: false, error: "owner 不属于该 team" };
      const tool = String(command.tool ?? "");
      const caller = String(command.caller ?? "");
      const args = asRecord(command.args);
      const checked = gate(await permissions(), caller, tool, args);
      if (!checked.ok) return checked;
      if (isSandboxTool(tool)) {
        if (!deps.sandbox) return { ok: false, error: "沙箱不可用" };
        const outcome = await deps.sandbox.runTool(teamId, tool, args);
        return outcome.ok ? { ok: true, result: outcome.result } : { ok: false, error: outcome.error ?? "沙箱执行失败" };
      }
      return relay({ caller, owner_id: ownerId, tool, args });
    }
    throw new Error("未知命令");
  }

  async function notifyManagerSetup(teamId: string, ownerId: string): Promise<void> {
    await callAgent({
      cmd: "ensure_agent",
      team_id: teamId,
      owner_id: ownerId,
      type: "manager",
      source: "setup",
      due_at: now(),
    });
  }

  async function notifyEnsureAvatar(teamId: string, ownerId: string): Promise<void> {
    const conv = selfAvatarConversation(await deps.team.listConversations(teamId), ownerId);
    await notify({
      cmd: "ensure_agent",
      team_id: teamId,
      owner_id: ownerId,
      type: "avatar",
      source: "setup",
      due_at: now(),
      ...(conv ? { conversation_id: conv.conversation_id } : {}),
    });
  }

  async function notifyRemoveAgent(teamId: string, ownerId?: string): Promise<void> {
    await notify({ cmd: "remove_agent", team_id: teamId, ...(ownerId ? { owner_id: ownerId } : {}) });
  }

  async function notifyOnline(userId: string, online: boolean): Promise<void> {
    await notify({ cmd: "owner_online", owner_id: userId, online });
  }

  async function notifyEnabled(teamId: string, ownerId: string, type: "manager" | "avatar", enabled: boolean): Promise<void> {
    await notify({ cmd: "set_enabled", team_id: teamId, owner_id: ownerId, type, enabled });
  }

  async function notifyProjectChanged(teamId: string): Promise<void> {
    await notify({ cmd: "project_changed", team_id: teamId });
  }

  async function notifyTest(teamId: string, ownerId: string, type: "manager" | "avatar", conversationId = ""): Promise<Record<string, unknown>> {
    return callAgent({
      cmd: "wake_test",
      team_id: teamId,
      owner_id: ownerId,
      agent_type: type,
      ...(conversationId ? { conversation_id: conversationId } : {}),
    });
  }

  async function notifyAppended(conv: Conversation, message: ChatMessage): Promise<void> {
    if (delivers(conv, message)) {
      if (ready) {
        const team = await deps.team.getTeam(conv.team_id);
        if (team?.manager_enabled && deps.event.isOnline(team.owner_id) && deps.team.getManagerStatus(conv.team_id) === "idle") {
          await deps.team.reportAgentStatus({
            team_id: conv.team_id,
            agent_type: "manager",
            owner_id: team.owner_id,
            status: "queued",
          });
        }
      }
      await notify({ cmd: "wake_message", team_id: conv.team_id, agent_type: "manager" });
    }
    const ownerId = conv.type === "avatar_dm" || conv.type === "manager_avatar"
      ? conv.participants.find((item) => item.kind === "avatar")?.member_id ?? null
      : null;
    if (!ownerId) return;
    const sender = message.sender;
    if (sender.kind === "system") return;
    if (sender.kind === "avatar" && sender.member_id === ownerId) return;
    const fromOwner = sender.kind === "member" && sender.member_id === ownerId;
    if (!fromOwner && !deps.event.isOnline(ownerId)) return;
    if (ready) {
      const team = await deps.team.getTeam(conv.team_id);
      const member = team?.members.find((item) => item.user_id === ownerId);
      if (member?.avatar_enabled && deps.event.isOnline(ownerId) && deps.team.getAvatarStatus(conv.team_id, ownerId) === "idle") {
        await deps.team.reportAgentStatus({
          team_id: conv.team_id,
          agent_type: "avatar",
          owner_id: ownerId,
          status: "queued",
        });
      }
    }
    await notify({
      cmd: "wake_message",
      team_id: conv.team_id,
      owner_id: ownerId,
      agent_type: "avatar",
      item: wakeItemOf(message, conv.type, now()),
    });
  }

  function claimCalls(actor: Actor): { id: string; tool: string; args: Record<string, unknown> }[] {
    const out: { id: string; tool: string; args: Record<string, unknown> }[] = [];
    for (const item of calls.values()) {
      if (item.owner_id !== actor.user_id || item.status !== "pending") continue;
      item.status = "claimed";
      out.push({ id: item.id, tool: item.tool, args: item.args });
    }
    return out;
  }

  function submitResult(actor: Actor, callId: string, body: { ok: boolean; result?: unknown; error?: string }): void {
    const item = calls.get(callId);
    if (!item || item.owner_id !== actor.user_id) throw Errors.notFound();
    item.resolve({ ok: body.ok, result: body.result, error: body.error });
  }

  function stop(): void {
    if (readyWait) {
      clearTimeout(readyWait.timer);
      readyWait.reject(new Error("hub 已停止"));
      readyWait = null;
    }
    for (const item of calls.values()) {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: "hub_stopped" });
    }
    calls.clear();
  }

  return {
    handleFromAgent,
    notifyManagerSetup,
    notifyEnsureAvatar,
    notifyRemoveAgent,
    notifyOnline,
    notifyEnabled,
    notifyProjectChanged,
    notifyTest,
    notifyAppended,
    claimCalls,
    submitResult,
    waitReady,
    markReady,
    stop,
    isReady: () => ready,
  };
}

export type AgentLink = ReturnType<typeof createAgentLink>;
