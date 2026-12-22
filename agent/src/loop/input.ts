import { formatLocal, offsetLabel, toLocalDeep } from "../../../shared/time.js";
import { contentOf } from "../context/index.js";
import { type Link } from "../link/index.js";
import { type ChatMessage } from "../llm/index.js";
import { type AgentRow } from "../registry/index.js";
import { type ProjectLanguage } from "../tools/index.js";
import { type Wake } from "../wakes/index.js";

export function resumedItems(messages: ChatMessage[], wakes: Wake[]) {
  const ids = new Set(wakes.map(wake => wake.wake_id));
  const items: Record<string, unknown>[] = [];
  let resumed = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    try {
      const turn = JSON.parse(contentOf(message)) as { wake_id?: string; crabteam_wake?: unknown };
      if (!turn.wake_id || !ids.has(turn.wake_id)) break;
      resumed = true;
      items.push(...asList(turn.crabteam_wake));
    } catch {
      break;
    }
  }
  return resumed ? items : undefined;
}

export function seqKeyOf(item: Record<string, unknown>): string {
  const id = typeof item.conversation_id === "string" ? item.conversation_id : "";
  const seq = typeof item.seq === "number" ? item.seq : 0;
  return id && seq > 0 ? `${id}:${seq}` : "";
}

export function briefKeyOf(item: Record<string, unknown>): string {
  if (item.type !== "todo_brief") return "";
  const id = typeof item.todo_id === "string" ? item.todo_id : "";
  const rev = typeof item.rev === "number" ? item.rev : 0;
  return id && rev > 0 ? `${id}:${rev}` : "";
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

export function conversationOf(wakes: Wake[], pending: Record<string, unknown>[]): string {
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

export function turnInput(link: Link, now: () => number) {
  async function buildUser(
    agent: AgentRow,
    wakes: Wake[],
    excludeSeqs?: Set<string>,
    excludeBriefs?: Set<string>,
    previous?: Set<string>,
  ): Promise<{
    user: ChatMessage;
    pending: Record<string, unknown>[];
    briefs: Record<string, unknown>[];
    offset: number;
    language: ProjectLanguage;
    hasItems: boolean;
  }> {
    const ctx = await link.callHub({ cmd: "context.project", project_id: agent.project_id });
    const offset = typeof ctx.utc_offset === "number" ? ctx.utc_offset : 0;
    const language: ProjectLanguage = ctx.language === "zh-CN" ? "zh-CN" : "en";
    const clock = { now: formatLocal(now(), offset), timezone: offsetLabel(offset) };
    const primary = wakes[0];
    const extras = wakes.filter(item => item.source !== "message" && item.source !== "todo_brief" && !previous?.has(item.wake_id)).map(extraOf);
    if (agent.type === "manager") {
      const pendingRaw = await link.callHub({ cmd: "manager.pending", project_id: agent.project_id });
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
            project_id: agent.project_id,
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
    const avatarPending = await link.callHub({
      cmd: "avatar.pending",
      project_id: agent.project_id,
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
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
      const row = raw as Record<string, unknown>;
      return excludeSeqs?.has(seqKeyOf(row)) ? [] : [row];
    });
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
          project_id: agent.project_id,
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

  return buildUser;
}

export async function acknowledge(link: Link, agent: AgentRow, allWakes: Wake[],
  deliveredPending: Record<string, unknown>[], deliveredBriefs: Record<string, unknown>[]) {
  const ackedBriefs = briefsMapOf(deliveredBriefs);
  if (agent.type === "manager") {
    const delivered = deliveredOf(deliveredPending);
    const stamps = allWakes.flatMap((item) => {
      if (item.source !== "time") return [];
      const at = typeof item.ref.at === "number" ? item.ref.at : item.due_at;
      return [at];
    }).sort((a, b) => a - b);
    const lastTime = stamps[stamps.length - 1];
    await link.callHub({
      cmd: "manager.ack",
      project_id: agent.project_id,
      delivered,
      ...(lastTime ? { last_time_wake_at: lastTime } : {}),
      ...(Object.keys(ackedBriefs).length ? { briefs: ackedBriefs } : {}),
    });
  } else if (Object.keys(ackedBriefs).length) {
    await link.callHub({
      cmd: "avatar.ack",
      project_id: agent.project_id,
      owner_id: agent.owner_id,
      briefs: ackedBriefs,
    });
  }
}
