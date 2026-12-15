import path from "node:path";
import { formatLocal, offsetLabel, parseLocal, toLocalDeep } from "../../../shared/time.js";
import {
  applyCompactionPlan,
  boundToolResult,
  buildCompactionRequest,
  contentOf,
  lastUserIndex,
  planCompaction,
  projectContextMessages,
  toolCallsOf,
  unansweredToolCalls,
  type ToolCallItem,
} from "../context/index.js";
import { appendJsonl, readJsonl, writeJsonl } from "../io.js";
import type { Link } from "../link/index.js";
import { toLlmError, type ChatMessage, type Llm } from "../llm/index.js";
import type { AgentRow } from "../registry/index.js";
import type { RunContext } from "../scheduler/index.js";
import { normalizeToolArgs, systemPrompt, toolsOf, type AgentConfig, type SkillInfo, type TeamLanguage } from "../tools/index.js";
import type { Wake, Wakes } from "../wakes/index.js";

const MUTATING_FILE_TOOLS = new Set(["Write", "Edit", "Mkdir", "Rm", "Mv", "Cp"]);
const POLLING_TOOLS = new Set(["BashPoll"]);
const DOOM_LOOP_LIMIT = 3;
const MID_LOOP_RETRY_CAP_MS = 5_000;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function lastUserMessage(messages: ChatMessage[]): ChatMessage | undefined {
  const idx = lastUserIndex(messages);
  return idx >= 0 ? messages[idx] : undefined;
}

function lastUserHasWake(messages: ChatMessage[], wakeId: string): boolean {
  const item = lastUserMessage(messages);
  return item ? contentOf(item).includes(wakeId) : false;
}

function seqKeyOf(item: Record<string, unknown>): string {
  const id = typeof item.conversation_id === "string" ? item.conversation_id : "";
  const seq = typeof item.seq === "number" ? item.seq : 0;
  return id && seq > 0 ? `${id}:${seq}` : "";
}

function briefKeyOf(item: Record<string, unknown>): string {
  if (item.type !== "todo_brief") return "";
  const id = typeof item.todo_id === "string" ? item.todo_id : "";
  const rev = typeof item.rev === "number" ? item.rev : 0;
  return id && rev > 0 ? `${id}:${rev}` : "";
}

function seenSeqs(message: ChatMessage | undefined): Set<string> {
  const keys = new Set<string>();
  if (!message) return keys;
  try {
    const parsed = JSON.parse(contentOf(message)) as { crabteam_wake?: Record<string, unknown>[] };
    for (const item of parsed.crabteam_wake ?? []) {
      const key = seqKeyOf(item);
      if (key) keys.add(key);
    }
  } catch {
    return keys;
  }
  return keys;
}

function seenBriefs(message: ChatMessage | undefined): Set<string> {
  const keys = new Set<string>();
  if (!message) return keys;
  try {
    const parsed = JSON.parse(contentOf(message)) as { crabteam_wake?: Record<string, unknown>[] };
    for (const item of parsed.crabteam_wake ?? []) {
      const key = briefKeyOf(item);
      if (key) keys.add(key);
    }
  } catch {
    return keys;
  }
  return keys;
}

function hasUnseen(pending: Record<string, unknown>[], seen: Set<string>): boolean {
  return pending.some((item) => {
    const key = seqKeyOf(item);
    return Boolean(key && !seen.has(key));
  });
}

function hasUnseenBriefs(briefs: Record<string, unknown>[], seen: Set<string>): boolean {
  return briefs.some((item) => {
    const key = briefKeyOf(item);
    return Boolean(key && !seen.has(key));
  });
}

function briefsMapOf(items: Record<string, unknown>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) {
    const id = typeof item.todo_id === "string" ? item.todo_id : "";
    const rev = typeof item.rev === "number" ? item.rev : 0;
    if (!id || rev <= 0) continue;
    out[id] = Math.max(out[id] ?? 0, rev);
  }
  return out;
}

function asList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function deliveredOf(items: Record<string, unknown>[]): Record<string, number> {
  const delivered: Record<string, number> = {};
  for (const item of items) {
    const conversationId = typeof item.conversation_id === "string" ? item.conversation_id : "";
    const seq = typeof item.seq === "number" ? item.seq : 0;
    if (!conversationId || !seq) continue;
    delivered[conversationId] = Math.max(delivered[conversationId] ?? 0, seq);
  }
  return delivered;
}

function extraOf(item: Wake): Record<string, unknown> {
  if (item.source === "time") {
    return {
      type: "time",
      kind: item.ref.kind,
      ...(typeof item.ref.todo_id === "string" ? { todo_id: item.ref.todo_id } : {}),
      ...(typeof item.ref.milestone_id === "string" ? { milestone_id: item.ref.milestone_id } : {}),
      at: typeof item.ref.at === "string" ? item.ref.at : item.due_at,
      wake_id: item.wake_id,
    };
  }
  if (item.source === "schedule") {
    return {
      type: "schedule",
      at: item.due_at,
      note: typeof item.ref.note === "string" ? item.ref.note : "",
      conversation_id: typeof item.ref.conversation_id === "string" ? item.ref.conversation_id : "",
      wake_id: item.wake_id,
    };
  }
  const conversationId = typeof item.ref.conversation_id === "string" && item.ref.conversation_id
    ? { conversation_id: item.ref.conversation_id }
    : {};
  if (item.source === "test") return { type: "test", at: item.due_at, wake_id: item.wake_id, ...conversationId };
  return { type: item.source, at: item.due_at, wake_id: item.wake_id, ...conversationId };
}

function conversationOf(wakes: Wake[], pending: Record<string, unknown>[]): string {
  for (let i = wakes.length - 1; i >= 0; i -= 1) {
    const wake = wakes[i];
    if (!wake) continue;
    if (typeof wake.ref.conversation_id === "string" && wake.ref.conversation_id) return wake.ref.conversation_id;
    const item = wake.ref.item;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const id = (item as Record<string, unknown>).conversation_id;
      if (typeof id === "string" && id) return id;
    }
  }
  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const id = pending[i]?.conversation_id;
    if (typeof id === "string" && id) return id;
  }
  return "";
}

function scheduleDue(args: Record<string, unknown>, nowMs: number, off: number): number | { error: string } {
  if (typeof args.at === "string" && args.at) {
    try {
      return parseLocal(args.at, off);
    } catch (err) {
      return { error: err instanceof Error ? err.message : "时间无效" };
    }
  }
  const after = typeof args.after_seconds === "number" ? args.after_seconds : Number(args.after_seconds);
  if (!Number.isFinite(after) || after < 0) return { error: "时间无效" };
  return nowMs + after * 1000;
}

function touchesSystemDir(toolName: string, args: Record<string, unknown>): boolean {
  if (!MUTATING_FILE_TOOLS.has(toolName)) return false;
  for (const key of ["path", "src", "dst"]) {
    const val = args[key];
    if (typeof val === "string" && val.startsWith("/crabteam-agent/system")) return true;
  }
  return false;
}

function parseToolArguments(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "工具参数必须是 JSON 对象" };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `工具参数 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function createLoop(opts: {
  root: string;
  llm: Llm;
  link: Link;
  config: AgentConfig;
  wakes: Wakes;
  now?: () => number;
  onSchedule?: () => void;
}) {
  const now = opts.now ?? (() => Date.now());

  async function teamMetaOf(teamId: string): Promise<{ offset: number; language: TeamLanguage }> {
    const ctx = await opts.link.callHub({ cmd: "context.team", team_id: teamId });
    return {
      offset: typeof ctx.utc_offset === "number" ? ctx.utc_offset : 0,
      language: ctx.language === "zh-CN" ? "zh-CN" : "en",
    };
  }

  async function callTool(
    agent: AgentRow,
    tool: string,
    args: Record<string, unknown>,
    off: number,
    conversationId: string,
  ): Promise<Record<string, unknown>> {
    if (tool === "ScheduleWake") {
      const due = scheduleDue(args, now(), off);
      if (typeof due !== "number") return { ok: false, error: due.error };
      try {
        await opts.wakes.addSchedule({
          agent_id: agent.agent_id,
          owner_id: agent.owner_id,
          agent_type: agent.type,
          due_at: due,
          note: typeof args.note === "string" ? args.note : "",
          conversation_id: conversationId,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      opts.onSchedule?.();
      return { ok: true, due_at: formatLocal(due, off) };
    }
    const normalized = normalizeToolArgs(tool, args);
    if (typeof normalized.team_id === "string" && normalized.team_id && normalized.team_id !== agent.team_id) {
      return { ok: false, error: "team_id 不匹配" };
    }
    try {
      return await opts.link.callHub({
        cmd: "tool.call",
        caller: agent.type,
        team_id: agent.team_id,
        owner_id: agent.owner_id,
        agent_id: agent.agent_id,
        tool,
        args: { ...normalized, team_id: agent.team_id },
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function textOf(result: Record<string, unknown>): string {
    if (result.ok === false) return "";
    const payload = result.result;
    if (typeof payload === "string") return payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const content = (payload as { content?: unknown }).content;
      if (typeof content === "string") return content;
    }
    return "";
  }

  function filesOf(result: Record<string, unknown>): string[] {
    if (result.ok === false) return [];
    const payload = result.result;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    const files = (payload as { files?: unknown }).files;
    return Array.isArray(files) ? files.filter((item): item is string => typeof item === "string") : [];
  }

  function skillMeta(text: string): { name: string; description: string } | null {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) return null;
    let name = "";
    let description = "";
    for (const line of match[1].split(/\r?\n/)) {
      const row = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!row) continue;
      const value = row[2].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
      if (row[1] === "name") name = value;
      if (row[1] === "description") description = value;
    }
    return name ? { name, description } : null;
  }

  async function skillEntries(agent: AgentRow): Promise<SkillInfo[]> {
    const listed = await callTool(agent, "Glob", { path: "/crabteam-agent/system/skills", pattern: "**/SKILL.md" }, 0, "");
    const roots = ["/crabteam-agent/system/skills/builtin/", "/crabteam-agent/system/skills/user/"];
    const files = filesOf(listed)
      .filter((file) => file.endsWith("/SKILL.md") && roots.some((root) => file.startsWith(root)))
      .sort();
    const entries = await Promise.all(files.map(async (location) => {
      const meta = skillMeta(textOf(await callTool(agent, "Read", { path: location }, 0, "")));
      return meta ? { ...meta, location } : null;
    }));
    return entries.filter((item): item is SkillInfo => item !== null);
  }

  function localWorkdirOf(result: Record<string, unknown>): string {
    if (result.ok === false) return "";
    const payload = result.result;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
    const dir = (payload as { local_workdir?: unknown }).local_workdir;
    return typeof dir === "string" ? dir : "";
  }

  async function loadSystemPrompt(agent: AgentRow, language: TeamLanguage): Promise<string> {
    const [personality, memory, skills] = await Promise.all([
      callTool(agent, "Read", { path: "/crabteam-agent/system/personality.md" }, 0, ""),
      callTool(agent, "Read", { path: "/crabteam-agent/system/memory.md" }, 0, ""),
      skillEntries(agent),
    ]);
    const localWorkdir = localWorkdirOf(personality) || localWorkdirOf(memory);
    return systemPrompt(agent.type, textOf(personality), textOf(memory), skills, language, localWorkdir);
  }

  async function buildUser(
    agent: AgentRow,
    wakes: Wake[],
    excludeSeqs?: Set<string>,
    excludeBriefs?: Set<string>,
  ): Promise<{
    user: ChatMessage;
    pending: Record<string, unknown>[];
    briefs: Record<string, unknown>[];
    offset: number;
    language: TeamLanguage;
    hasItems: boolean;
  }> {
    const ctx = await opts.link.callHub({ cmd: "context.team", team_id: agent.team_id });
    const offset = typeof ctx.utc_offset === "number" ? ctx.utc_offset : 0;
    const language: TeamLanguage = ctx.language === "zh-CN" ? "zh-CN" : "en";
    const clock = { now: formatLocal(now(), offset), timezone: offsetLabel(offset) };
    const primary = wakes[0];
    if (agent.type === "manager") {
      const pendingRaw = await opts.link.callHub({ cmd: "manager.pending", team_id: agent.team_id });
      const allPending = asList(pendingRaw.items);
      const pending = excludeSeqs
        ? allPending.filter((item) => {
          const key = seqKeyOf(item);
          return !key || !excludeSeqs.has(key);
        })
        : allPending;
      const allBriefs = asList(pendingRaw.todo_briefs);
      const briefs = excludeBriefs
        ? allBriefs.filter((item) => {
          const key = briefKeyOf(item);
          return !key || !excludeBriefs.has(key);
        })
        : allBriefs;
      const extras = wakes.filter((item) => item.source !== "message" && item.source !== "todo_brief").map(extraOf);
      const wakeItems = [...pending, ...briefs, ...extras];
      return {
        pending,
        briefs,
        offset,
        language,
        hasItems: wakeItems.length > 0,
        user: {
          role: "user",
          content: JSON.stringify({
            team_id: agent.team_id,
            agent_id: agent.agent_id,
            agent_type: agent.type,
            owner_id: agent.owner_id,
            wake_id: primary?.wake_id,
            language,
            members: ctx.members,
            conversations: ctx.conversations,
            ...clock,
            crabteam_wake: toLocalDeep(wakeItems, offset),
          }),
        },
      };
    }
    const avatarPending = await opts.link.callHub({
      cmd: "avatar.pending",
      team_id: agent.team_id,
      owner_id: agent.owner_id,
    }).catch(() => ({ todo_briefs: [], self_conversation_id: "", manager_dm_id: "" }));
    const allBriefs = asList(avatarPending.todo_briefs);
    const briefs = excludeBriefs
      ? allBriefs.filter((item) => {
        const key = briefKeyOf(item);
        return !key || !excludeBriefs.has(key);
      })
      : allBriefs;
    const selfConvId = typeof avatarPending.self_conversation_id === "string" ? avatarPending.self_conversation_id : "";
    const managerDmId = typeof avatarPending.manager_dm_id === "string" ? avatarPending.manager_dm_id : "";
    const items = wakes.flatMap((item) => {
      const raw = item.ref.item;
      return raw && typeof raw === "object" && !Array.isArray(raw) ? [raw as Record<string, unknown>] : [];
    });
    const extras = wakes.filter((item) => item.source !== "message" && item.source !== "todo_brief").map(extraOf);
    const wakeItems = [...items, ...briefs, ...extras];
    return {
      pending: [],
      briefs,
      offset,
      language,
      hasItems: wakeItems.length > 0,
      user: {
        role: "user",
        content: JSON.stringify({
          team_id: agent.team_id,
          agent_id: agent.agent_id,
          agent_type: agent.type,
          owner_id: agent.owner_id,
          wake_id: primary?.wake_id,
          language,
          self_conversation_id: selfConvId,
          manager_dm_id: managerDmId,
          members: ctx.members,
          conversations: ctx.conversations,
          ...clock,
          crabteam_wake: toLocalDeep(wakeItems, offset),
        }),
      },
    };
  }

  return {
    async run(agent: AgentRow, wakes: Wake[], runCtx?: RunContext): Promise<void> {
      const primary = wakes[0];
      if (!primary || runCtx?.signal.aborted) return;
      const file = path.join(opts.root, "agent", "conversations", `${agent.agent_id}.jsonl`);
      const messages = (await readJsonl(file)) as ChatMessage[];
      const allWakes = [...wakes];
      const deliveredPending: Record<string, unknown>[] = [];
      const deliveredBriefs: Record<string, unknown>[] = [];
      const seenPendingKeys = new Set<string>();
      const seenBriefKeys = new Set<string>();
      const recordPending = (items: Record<string, unknown>[]) => {
        for (const item of items) {
          const key = seqKeyOf(item);
          if (key && seenPendingKeys.has(key)) continue;
          if (key) seenPendingKeys.add(key);
          deliveredPending.push(item);
        }
      };
      const recordBriefs = (items: Record<string, unknown>[]) => {
        for (const item of items) {
          const key = briefKeyOf(item);
          if (key && seenBriefKeys.has(key)) continue;
          if (key) seenBriefKeys.add(key);
          deliveredBriefs.push(item);
        }
      };

      let offset = 0;
      let language: TeamLanguage = "en";
      if (!lastUserHasWake(messages, primary.wake_id)) {
        const built = await buildUser(agent, allWakes);
        recordPending(built.pending);
        recordBriefs(built.briefs);
        offset = built.offset;
        language = built.language;
        await appendJsonl(file, built.user);
        messages.push(built.user);
      } else if (agent.type === "manager") {
        const pendingRaw = await opts.link.callHub({ cmd: "manager.pending", team_id: agent.team_id });
        const currentPending = asList(pendingRaw.items);
        const currentBriefs = asList(pendingRaw.todo_briefs);
        const alreadyInUser = seenSeqs(lastUserMessage(messages));
        const alreadyBriefs = seenBriefs(lastUserMessage(messages));
        for (const key of alreadyInUser) seenPendingKeys.add(key);
        for (const key of alreadyBriefs) seenBriefKeys.add(key);
        recordPending(currentPending.filter((item) => {
          const key = seqKeyOf(item);
          return Boolean(key && alreadyInUser.has(key));
        }));
        recordBriefs(currentBriefs.filter((item) => {
          const key = briefKeyOf(item);
          return Boolean(key && alreadyBriefs.has(key));
        }));
        const tail = messages[messages.length - 1];
        const turnDone = tail?.role === "assistant" && unansweredToolCalls(messages).length === 0 && toolCallsOf(tail).length === 0;
        if (turnDone && (hasUnseen(currentPending, alreadyInUser) || hasUnseenBriefs(currentBriefs, alreadyBriefs))) {
          const built = await buildUser(agent, allWakes);
          recordPending(built.pending);
          recordBriefs(built.briefs);
          offset = built.offset;
          language = built.language;
          await appendJsonl(file, built.user);
          messages.push(built.user);
        } else {
          const meta = await teamMetaOf(agent.team_id);
          offset = meta.offset;
          language = meta.language;
        }
      } else {
        const avatarPending = await opts.link.callHub({
          cmd: "avatar.pending",
          team_id: agent.team_id,
          owner_id: agent.owner_id,
        }).catch(() => ({ todo_briefs: [] }));
        const currentBriefs = asList(avatarPending.todo_briefs);
        const alreadyBriefs = seenBriefs(lastUserMessage(messages));
        for (const key of alreadyBriefs) seenBriefKeys.add(key);
        recordBriefs(currentBriefs.filter((item) => {
          const key = briefKeyOf(item);
          return Boolean(key && alreadyBriefs.has(key));
        }));
        const tail = messages[messages.length - 1];
        const turnDone = tail?.role === "assistant" && unansweredToolCalls(messages).length === 0 && toolCallsOf(tail).length === 0;
        if (turnDone && hasUnseenBriefs(currentBriefs, alreadyBriefs)) {
          const built = await buildUser(agent, allWakes);
          recordBriefs(built.briefs);
          offset = built.offset;
          language = built.language;
          await appendJsonl(file, built.user);
          messages.push(built.user);
        } else {
          const meta = await teamMetaOf(agent.team_id);
          offset = meta.offset;
          language = meta.language;
        }
      }

      let activeConversationId = conversationOf(allWakes, deliveredPending);
      let promptCache: string | null = null;
      const getSystemPrompt = async (): Promise<string> => {
        if (promptCache === null) promptCache = await loadSystemPrompt(agent, language);
        return promptCache;
      };

      let lastToolSig = "";
      let repeatToolCount = 0;

      const runTools = async (calls: ToolCallItem[]): Promise<void> => {
        for (const call of calls) {
          if (runCtx?.signal.aborted) return;
          const parsed = parseToolArguments(call.function.arguments);
          let result: Record<string, unknown>;
          if (!parsed.ok) {
            result = { ok: false, error: parsed.error };
          } else {
            const sig = `${call.function.name}:${JSON.stringify(parsed.args)}`;
            if (!POLLING_TOOLS.has(call.function.name) && sig === lastToolSig) {
              repeatToolCount += 1;
            } else {
              lastToolSig = sig;
              repeatToolCount = 1;
            }
            if (repeatToolCount >= DOOM_LOOP_LIMIT) {
              result = {
                ok: false,
                error: "检测到连续重复调用相同的工具与参数，请检查前置结果、调整参数或结束本轮操作",
              };
            } else {
              result = await callTool(agent, call.function.name, parsed.args, offset, activeConversationId);
              if (touchesSystemDir(call.function.name, parsed.args)) promptCache = null;
            }
          }
          const toolMsg: ChatMessage = {
            role: "tool",
            tool_call_id: call.id,
            content: boundToolResult(result),
          };
          await appendJsonl(file, toolMsg);
          messages.push(toolMsg);
        }
      };

      const tryContinueFollowUp = async (): Promise<boolean> => {
        const nextWakes = runCtx?.drainFollowUp() ?? [];
        if (!nextWakes.length || runCtx?.signal.aborted) return false;
        for (const item of nextWakes) {
          if (!allWakes.some((w) => w.wake_id === item.wake_id)) allWakes.push(item);
        }
        const built = await buildUser(
          agent,
          nextWakes,
          agent.type === "manager" ? seenPendingKeys : undefined,
          seenBriefKeys,
        );
        offset = built.offset;
        if (!built.hasItems) return false;
        recordPending(built.pending);
        recordBriefs(built.briefs);
        const nextConv = conversationOf(nextWakes, built.pending);
        if (nextConv) activeConversationId = nextConv;
        await appendJsonl(file, built.user);
        messages.push(built.user);
        lastToolSig = "";
        repeatToolCount = 0;
        return true;
      };

      let lastCompactLen = -1;
      const maybeCompact = async (force = false): Promise<boolean> => {
        if (!force && messages.length === lastCompactLen) return false;
        const plan = planCompaction(messages, opts.config.compact_threshold_chars, { force });
        if (!plan) return false;
        const firstUser = messages.find((item) => item.role === "user");
        const req = buildCompactionRequest(plan.early, opts.config.compact_threshold_chars);
        const reply = await opts.llm.complete(req, [], { signal: runCtx?.signal });
        const next = applyCompactionPlan(plan, reply.content, firstUser);
        await writeJsonl(file, next);
        messages.splice(0, messages.length, ...next);
        lastCompactLen = messages.length;
        return true;
      };

      const orphanCalls = unansweredToolCalls(messages);
      if (orphanCalls.length) {
        await runTools(orphanCalls);
      }

      const tools = toolsOf(agent.type);
      let finished = false;
      let emergencyAggressive = false;

      for (let step = 0; step < opts.config.max_steps; step += 1) {
        if (runCtx?.signal.aborted) return;
        const last = messages[messages.length - 1];
        if (!last) break;
        if (step === 0 && last.role === "assistant" && toolCallsOf(last).length === 0) {
          finished = true;
          break;
        }

        await maybeCompact(false);

        let reply: Awaited<ReturnType<Llm["complete"]>> | null = null;
        let overflowRetried = false;
        let transientRetried = false;

        while (!reply) {
          if (runCtx?.signal.aborted) return;
          const sys = await getSystemPrompt();
          const projected = projectContextMessages(messages, {
            threshold: opts.config.compact_threshold_chars,
            aggressive: emergencyAggressive,
          });
          try {
            reply = await opts.llm.complete([{ role: "system", content: sys }, ...projected], tools, {
              signal: runCtx?.signal,
            });
          } catch (rawErr) {
            if (runCtx?.signal.aborted) return;
            const err = toLlmError(rawErr);
            if (err.contextOverflow && !overflowRetried) {
              overflowRetried = true;
              emergencyAggressive = true;
              await maybeCompact(true);
              continue;
            }
            if (err.retryable && step > 0 && !transientRetried && (err.retryAfterMs ?? 0) <= MID_LOOP_RETRY_CAP_MS) {
              transientRetried = true;
              await sleepAbortable(Math.max(200, err.retryAfterMs ?? 250), runCtx?.signal);
              continue;
            }
            throw err;
          }
        }

        // 部分 OpenAI 兼容服务端在纯文本回复中会返回空数组 tool_calls: []，回传历史时若保留空数组会触发服务端 400 校验错误
        const validCalls = reply.tool_calls?.filter((item) => item && item.type === "function" && item.function);
        const stored: ChatMessage = {
          role: "assistant",
          content: reply.content ?? null,
          ...(validCalls?.length ? { tool_calls: validCalls } : {}),
        };
        await appendJsonl(file, stored);
        messages.push(stored);

        const calls = toolCallsOf(stored);
        if (!calls.length) {
          if (step + 1 < opts.config.max_steps && await tryContinueFollowUp()) {
            continue;
          }
          finished = true;
          break;
        }

        await runTools(calls);
      }

      if (runCtx?.signal.aborted) return;

      if (!finished) {
        const remaining = unansweredToolCalls(messages);
        if (remaining.length) await runTools(remaining);
        if (runCtx?.signal.aborted) return;
        const note: ChatMessage = { role: "assistant", content: "达到步数上限，本轮结束" };
        await appendJsonl(file, note);
        messages.push(note);
      }

      const ackedBriefs = briefsMapOf(deliveredBriefs);
      if (agent.type === "manager") {
        const delivered = deliveredOf(deliveredPending);
        const stamps = allWakes.flatMap((item) => {
          if (item.source !== "time") return [];
          const at = typeof item.ref.at === "number" ? item.ref.at : item.due_at;
          return [at];
        }).sort((a, b) => a - b);
        const lastTime = stamps[stamps.length - 1];
        await opts.link.callHub({
          cmd: "manager.ack",
          team_id: agent.team_id,
          delivered,
          ...(lastTime ? { last_time_wake_at: lastTime } : {}),
          ...(Object.keys(ackedBriefs).length ? { briefs: ackedBriefs } : {}),
        });
      } else if (Object.keys(ackedBriefs).length) {
        await opts.link.callHub({
          cmd: "avatar.ack",
          team_id: agent.team_id,
          owner_id: agent.owner_id,
          briefs: ackedBriefs,
        });
      }
    },
  };
}

export type Loop = ReturnType<typeof createLoop>;
