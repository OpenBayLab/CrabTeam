import type { HubMessage, WakeItem } from "../state/protocol.js";
import { timePointsFromProject } from "../../../shared/deadlines.js";
import { formatLocal, parseLocal } from "../util.js";
import type { Wire } from "../state/types.js";

function deadlines(overview: Wire | null, off: number, after: number) {
  return timePointsFromProject(overview ?? {}, after, value =>
    typeof value === "string" ? parseLocal(value, off) : NaN);
}

export function dueTimePoints(overview: Wire | null, lastLocal: string | null, nowMs: number, off: number) {
  const start = lastLocal ? parseLocal(lastLocal, off) : Number.NEGATIVE_INFINITY;
  return deadlines(overview, off, start).filter(p => p.at <= nowMs).sort((a,b) => a.at - b.at)
    .map(p => ({ ...p, type: "time", at: formatLocal(p.at, off) }));
}

export function nextTimeMs(overview: Wire | null, nowMs: number, off: number) {
  return deadlines(overview, off, nowMs).reduce<number | null>((min, p) =>
    min === null || p.at < min ? p.at : min, null);
}

export function wakeFromMessage(message: HubMessage, convType: string, nowMs: number, off: number): WakeItem {
  const sender = message.sender;
  const item: WakeItem = {
    type: sender.kind === "system" ? "system" : sender.kind === "avatar" ? "avatar_reply" : "member_message",
    conversation_id: message.conversation_id,
    conversation: convType || "",
    from: sender.kind === "member" || sender.kind === "avatar" ? (sender.member_id || "") : "system",
    message_id: message.message_id,
    seq: message.seq,
    text: message.text || "",
    at: message.created_at || "",
  };
  const atMs = parseLocal(item.at, off);
  if (Array.isArray(message.files) && message.files.length) {
    item.files = message.files.map((file) => ({ file_id: file.file_id, name: file.name }));
  }
  if (Number.isFinite(atMs) && nowMs - atMs > 30000) item.delayed_seconds = Math.floor((nowMs - atMs) / 1000);
  return item;
}

export function deliveredOf(items: WakeItem[]) {
  const delivered: Record<string,number> = {};
  for (const item of items) {
    if (!item.conversation_id || !item.seq) continue;
    delivered[item.conversation_id] = Math.max(delivered[item.conversation_id] || 0, item.seq || 0);
  }
  return delivered;
}

export function ackBodyOf(items: WakeItem[], off: number, currentLast: string | null) {
  const latest = items.reduce((max, item) => {
    const at = item.type === "time" ? parseLocal(item.at, off) : NaN;
    if (!Number.isFinite(at)) return max;
    if (!max || at > parseLocal(max, off)) return item.at;
    return max;
  }, "");
  const prevMs = currentLast ? parseLocal(currentLast, off) : Number.NEGATIVE_INFINITY;
  const latestMs = latest ? parseLocal(latest, off) : NaN;
  const body: { delivered: Record<string, number>; briefs?: Record<string, number>; last_time_wake_at?: string } = { delivered: deliveredOf(items) };
  if (Number.isFinite(latestMs) && latestMs > prevMs) body.last_time_wake_at = latest;
  const briefs: Record<string,number> = {};
  for (const item of items) {
    if (item && item.type === "todo_brief" && item.todo_id && typeof item.rev === "number" && Number.isInteger(item.rev) && item.rev > 0) {
      briefs[item.todo_id] = Math.max(briefs[item.todo_id] || 0, item.rev);
    }
  }
  if (Object.keys(briefs).length) body.briefs = briefs;
  return body;
}

export function itemKey(items: WakeItem[]) {
  return items.map((item) => [item.type, item.message_id || "", item.kind || "", item.todo_id || "", item.rev || "", item.milestone_id || "", item.at || ""].join(":")).sort().join("|");
}
