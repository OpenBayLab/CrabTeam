import { randomBytes } from "node:crypto";
import { formatLocal } from "../../../shared/time.js";
import path from "node:path";
import { parse } from "yaml";
import type { EventModule } from "../event/index.js";
import { delivers, wakeItemOf } from "../message/index.js";
import type { MessageModule } from "../message/index.js";
import type { PlanningModule } from "../planning/index.js";
import { Errors } from "../shared/errors.js";
import { requestJsonLine } from "../../../shared/jsonline.js";
import type { ChatMessage, Conversation } from "../shared/schemas/index.js";
import { memberManagerDm, selfAvatarConversation, type Actor } from "../project/index.js";
import { isSandboxTool, type Sandbox } from "../sandbox/index.js";
import type { Store } from "../store/index.js";
import type { ProjectModule } from "../project/index.js";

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
  const pathLower = agentPath.toLowerCase();
  const prefixLower = prefix.toLowerCase();
  if (pathLower === prefixLower) return true;
  if (prefixLower.endsWith("/")) return pathLower.startsWith(prefixLower) || `${pathLower}/` === prefixLower;
  return pathLower.startsWith(`${prefixLower}/`);
}

function hasReadonlyDescendant(paths: Record<string, string>, agentPath: string): boolean {
  const base = agentPath.toLowerCase().replace(/\/+$/, "");
  for (const [prefix, access] of Object.entries(paths)) {
    if (allows(access, "w")) continue;
    const child = prefix.toLowerCase().replace(/\/+$/, "");
    if (child.startsWith(`${base}/`)) return true;
  }
  return false;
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
  if (raw.includes("\0") || hasDotDot(raw) || raw.includes("\\")) return { ok: false, error: "路径含 .." };
  const normalized = path.posix.normalize(raw);
  if (!ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
    return { ok: false, error: "路径超出允许范围" };
  }
  const access = pathAccess(paths, normalized);
  if (!access) return { ok: false, error: "路径未授权" };
  if (!allows(access, need)) return { ok: false, error: need === "w" ? "路径只读" : "路径未授权" };
  if (need === "w" && hasReadonlyDescendant(paths, normalized)) return { ok: false, error: "路径只读" };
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
  const paths = perms.paths[caller] ?? {};
  if (tool === "submit_deliverable" && Array.isArray(args.files)) {
    for (const item of args.files) {
      const checked = checkPath(paths, item, "r");
      if (!checked.ok) return checked;
      const norm = path.posix.normalize(String(item));
      if (norm === "/crabteam-public" || norm.startsWith("/crabteam-public/")) {
        return { ok: false, error: "不能将群空间文件作为个人交付物提交" };
      }
    }
  }
  if (tool === "send_message" && Array.isArray(args.files)) {
    for (const item of args.files) {
      const checked = checkPath(paths, item, "r");
      if (!checked.ok) return checked;
    }
  }
  const rule = perms.tools[tool];
  if (!rule) return { ok: true };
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
  project: ProjectModule;
  event: EventModule;
  message: MessageModule;
  planning: PlanningModule;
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
    if (cmd === "context.project") {
      const projectId = String(command.project_id ?? "");
      const project = await deps.project.getProject(projectId);
      if (!project) throw new Error("项目不存在");
      const conversations = (await deps.project.listConversations(projectId)).map((item) => ({
        conversation_id: item.conversation_id,
        type: item.type,
        participants: item.participants,
      }));
      const members = project.members.map((item) => ({
        user_id: item.user_id,
        display_name: item.display_name,
        avatar_enabled: item.avatar_enabled,
        online: deps.event.isOnline(item.user_id),
      }));
      return {
        project_id: project.project_id,
        name: project.name,
        owner_id: project.owner_id,
        utc_offset: project.utc_offset,
        language: project.language ?? "en",
        conversations,
        members,
      };
    }
    if (cmd === "manager.pending") {
      const projectId = String(command.project_id ?? "");
      const project = await deps.project.getProject(projectId);
      if (!project) throw new Error("项目不存在");
      const [messages, delivery, conversations, todoBriefs] = await Promise.all([
        deps.message.pending(projectId),
        deps.message.delivery(projectId),
        deps.project.listConversations(projectId),
        deps.planning.pendingBriefs(projectId, project.owner_id),
      ]);
      const types = new Map(conversations.map((item) => [item.conversation_id, item.type]));
      const at = now();
      return {
        items: messages.map((item) => wakeItemOf(item, types.get(item.conversation_id) ?? "", at)),
        todo_briefs: todoBriefs,
        last_time_wake_at: delivery.last_time_wake_at,
      };
    }
    if (cmd === "manager.ack") {
      const projectId = String(command.project_id ?? "");
      const project = await deps.project.getProject(projectId);
      if (!project) throw new Error("项目不存在");
      const delivered = asRecord(command.delivered);
      const next: Record<string, number> = {};
      for (const [key, value] of Object.entries(delivered)) {
        if (typeof value === "number" && Number.isInteger(value) && value >= 0) next[key] = value;
      }
      const last = command.last_time_wake_at;
      await deps.message.ack(projectId, {
        delivered: next,
        last_time_wake_at: typeof last === "number" || last === null ? last : undefined,
      });
      const rawBriefs = asRecord(command.briefs);
      const briefs: Record<string, number> = {};
      for (const [key, value] of Object.entries(rawBriefs)) {
        if (typeof value === "number" && Number.isInteger(value) && value > 0) briefs[key] = value;
      }
      if (Object.keys(briefs).length) await deps.planning.ackBriefs(projectId, project.owner_id, briefs);
      return { ok: true };
    }
    if (cmd === "avatar.pending") {
      const projectId = String(command.project_id ?? "");
      const ownerId = String(command.owner_id ?? "");
      const project = await deps.project.getProject(projectId);
      if (!project) throw new Error("项目不存在");
      const member = project.members.find((item) => item.user_id === ownerId && !item.is_admin);
      if (!member) return { todo_briefs: [], self_conversation_id: "", manager_dm_id: "" };
      const [todoBriefs, conversations] = await Promise.all([
        deps.planning.pendingBriefs(projectId, ownerId),
        deps.project.listConversations(projectId),
      ]);
      return {
        todo_briefs: todoBriefs,
        self_conversation_id: selfAvatarConversation(conversations, ownerId)?.conversation_id ?? "",
        manager_dm_id: memberManagerDm(conversations, ownerId)?.conversation_id ?? "",
      };
    }
    if (cmd === "avatar.ack") {
      const projectId = String(command.project_id ?? "");
      const ownerId = String(command.owner_id ?? "");
      const project = await deps.project.getProject(projectId);
      if (!project) throw new Error("项目不存在");
      const rawBriefs = asRecord(command.briefs);
      const briefs: Record<string, number> = {};
      for (const [key, value] of Object.entries(rawBriefs)) {
        if (typeof value === "number" && Number.isInteger(value) && value > 0) briefs[key] = value;
      }
      if (Object.keys(briefs).length) await deps.planning.ackBriefs(projectId, ownerId, briefs);
      return { ok: true };
    }
    if (cmd === "agent.status") {
      const ownerId = String(command.owner_id ?? "");
      if (!ownerId) throw new Error("缺少 owner_id");
      const nextWake = command.next_wake_at;
      const projectId = String(command.project_id ?? "");
      const project = await deps.project.getProject(projectId);
      const agentType = String(command.agent_type ?? "") === "manager" ? "manager" : "avatar";
      if (!project || (agentType === "manager" ? project.owner_id !== ownerId : !project.members.some(m => m.user_id === ownerId && !m.is_admin))) {
        return { ok: false, error: "Agent 身份无效" };
      }
      const p = asRecord(command.progress);
      await deps.project.reportAgentStatus({
        progress: typeof p.started_ms === "number" && typeof p.step === "number" && typeof p.action === "string"
          ? { started_ms: p.started_ms, step: p.step, action: p.action } : undefined,
        project_id: projectId,
        agent_type: agentType,
        owner_id: ownerId,
        status: String(command.status ?? ""),
        error: typeof command.error === "string" ? command.error : undefined,
        next_wake_at: project && typeof nextWake === "number" ? formatLocal(nextWake, project.utc_offset) : null,
      });
      return { ok: true };
    }
    if (cmd === "project.get") {
      const view = await deps.planning.view(String(command.project_id ?? ""));
      return { ...view } as Record<string, unknown>;
    }
    if (cmd === "tool.call") {
      const projectId = String(command.project_id ?? "");
      const project = await deps.project.getProject(projectId);
      if (!project) return { ok: false, error: "项目不存在" };
      const ownerId = String(command.owner_id ?? "");
      const member = project.members.find((item) => item.user_id === ownerId);
      if (!member) return { ok: false, error: "owner 不属于该 project" };
      const tool = String(command.tool ?? "");
      const caller = String(command.caller ?? "");
      if (caller === "manager") {
        if (project.owner_id !== ownerId) return { ok: false, error: "不是该项目管理员" };
        if (!project.manager_enabled) return { ok: false, error: "manager 未启用" };
      } else if (caller === "avatar" && !member.avatar_enabled) {
        return { ok: false, error: "avatar 未启用" };
      }
      const rawArgs = asRecord(command.args);
      if (typeof rawArgs.project_id === "string" && rawArgs.project_id && rawArgs.project_id !== projectId) {
        return { ok: false, error: "project_id 不匹配" };
      }
      if (typeof rawArgs.conversation_id === "string" && rawArgs.conversation_id && !rawArgs.conversation_id.startsWith(`${projectId}.`)) {
        return { ok: false, error: "会话不属于该项目" };
      }
      const args = { ...rawArgs, project_id: projectId };
      const checked = gate(await permissions(), caller, tool, args);
      if (!checked.ok) return checked;
      if (isSandboxTool(tool)) {
        if (!deps.sandbox) return { ok: false, error: "沙箱不可用" };
        const outcome = await deps.sandbox.runTool(projectId, tool, args);
        return outcome.ok ? { ok: true, result: outcome.result } : { ok: false, error: outcome.error ?? "沙箱执行失败" };
      }
      return relay({ caller, owner_id: ownerId, tool, args });
    }
    throw new Error("未知命令");
  }

  async function notifyManagerSetup(projectId: string, ownerId: string): Promise<void> {
    await callAgent({
      cmd: "ensure_agent",
      project_id: projectId,
      owner_id: ownerId,
      type: "manager",
      source: "setup",
      due_at: now(),
    });
  }

  async function notifyEnsureAvatar(projectId: string, ownerId: string): Promise<void> {
    const conv = selfAvatarConversation(await deps.project.listConversations(projectId), ownerId);
    await notify({
      cmd: "ensure_agent",
      project_id: projectId,
      owner_id: ownerId,
      type: "avatar",
      source: "setup",
      due_at: now(),
      ...(conv ? { conversation_id: conv.conversation_id } : {}),
    });
  }

  async function notifyRemoveAgent(projectId: string, ownerId?: string): Promise<void> {
    for (const call of calls.values()) {
      if (call.args.project_id === projectId && (!ownerId || call.owner_id === ownerId)) {
        call.resolve({ ok: false, error: "项目访问已结束" });
      }
    }
    await notify({ cmd: "remove_agent", project_id: projectId, ...(ownerId ? { owner_id: ownerId } : {}) });
  }

  async function notifyOnline(userId: string, online: boolean): Promise<void> {
    await notify({ cmd: "owner_online", owner_id: userId, online });
  }

  async function notifyEnabled(projectId: string, ownerId: string, type: "manager" | "avatar", enabled: boolean): Promise<void> {
    await notify({ cmd: "set_enabled", project_id: projectId, owner_id: ownerId, type, enabled });
  }

  async function notifyProjectChanged(projectId: string): Promise<void> {
    await notify({ cmd: "project_changed", project_id: projectId });
  }

  async function notifyTest(projectId: string, ownerId: string, type: "manager" | "avatar", conversationId = ""): Promise<Record<string, unknown>> {
    return callAgent({
      cmd: "wake_test",
      project_id: projectId,
      owner_id: ownerId,
      agent_type: type,
      ...(conversationId ? { conversation_id: conversationId } : {}),
    });
  }

  async function notifyAppended(conv: Conversation, message: ChatMessage): Promise<void> {
    if (delivers(conv, message)) {
      if (ready) {
        const project = await deps.project.getProject(conv.project_id);
        if (project?.manager_enabled && deps.event.isOnline(project.owner_id) && deps.project.getManagerStatus(conv.project_id) === "idle") {
          await deps.project.reportAgentStatus({
            project_id: conv.project_id,
            agent_type: "manager",
            owner_id: project.owner_id,
            status: "queued",
          });
        }
      }
      await notify({ cmd: "wake_message", project_id: conv.project_id, agent_type: "manager" });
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
      const project = await deps.project.getProject(conv.project_id);
      const member = project?.members.find((item) => item.user_id === ownerId);
      if (member?.avatar_enabled && deps.event.isOnline(ownerId) && deps.project.getAvatarStatus(conv.project_id, ownerId) === "idle") {
        await deps.project.reportAgentStatus({
          project_id: conv.project_id,
          agent_type: "avatar",
          owner_id: ownerId,
          status: "queued",
        });
      }
    }
    await notify({
      cmd: "wake_message",
      project_id: conv.project_id,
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
