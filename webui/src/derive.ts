import { formatLocal, parseLocal } from "../../shared/time";
import type { TranslateFn } from "./i18n";
import type { AnswerItem, Conversation, HubInfo, Member, MentionItem, Message, Participant, PlanDoc, Sender, Team, Todo } from "./types";

export function hubText(status: string | undefined, t: TranslateFn): string {
  if (status === "connected") return t("hub.connected");
  if (status === "failed") return t("hub.failed");
  return t("hub.connecting");
}

export function modeLabel(hub: HubInfo | undefined, t: TranslateFn): string {
  return hub?.mode === "cloud" ? t("mode.cloud") : t("mode.edge");
}

export function agentText(status: string | undefined, t: TranslateFn): string {
  if (status === "idle") return t("agent.idle");
  if (status === "queued") return t("agent.queued");
  if (status === "running") return t("agent.running");
  if (status === "offline") return t("agent.offline");
  if (status === "error") return t("agent.error");
  return status || "";
}

export function todoLabel(status: string | undefined, t: TranslateFn): string {
  if (status === "open") return t("todo.open");
  if (status === "submitted") return t("todo.submitted");
  if (status === "rejected") return t("todo.rejected");
  if (status === "done") return t("todo.done");
  if (status === "cancelled") return t("todo.cancelled");
  return status || "";
}

export function msStatusLabel(status: string | undefined, t: TranslateFn): string {
  if (status === "pending") return t("ms.pending");
  if (status === "active") return t("ms.active");
  if (status === "done") return t("ms.done");
  if (status === "missed") return t("ms.missed");
  return status || "";
}

const PALETTE = ["#c9642a", "#3b6fd8", "#c44d86", "#1f8a74", "#6b5fd3", "#c98200", "#2a9f63", "#d64545", "#0e8aa8", "#6f6a62"];

export function colorOf(id: string): string {
  if (!id) return "#3d5a80";
  if (id === "manager") return "#5c5ce0";
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}

export function initial(name: string): string {
  const ch = String(name || "?").trim().slice(0, 1);
  return /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
}

export function memberBy(team: Team, id: string) {
  return (team.members || []).find((item) => item.user_id === id)
    || (team.former_members || []).find((item) => item.user_id === id)
    || null;
}

export function memberName(team: Team, id: string, t?: TranslateFn): string {
  return memberBy(team, id)?.display_name || (t ? t("common.member") : "Member");
}

export function isSelfAvatar(team: Team, conv: Conversation): boolean {
  if (conv.type !== "avatar_dm") return false;
  const member = (conv.participants || []).find((part) => part.kind === "member");
  const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
  return !!member && !!avatar && member.member_id === team.self_user_id && avatar.member_id === team.self_user_id;
}

export function isMineAvatar(team: Team, conv: Conversation): boolean {
  return (conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === team.self_user_id);
}

export function otherAvatar(team: Team, conv: Conversation): Participant | null {
  return (conv.participants || []).find((part) => part.kind === "avatar" && part.member_id !== team.self_user_id) || null;
}

const NAME_BAD = /[\s/\\:@#?&=%<>"'*|]/;

export function nameIssue(value: string, t: TranslateFn): string {
  const name = String(value || "");
  if (!name) return t("err.nameEmpty");
  if (NAME_BAD.test(name)) return t("err.nameChars");
  return "";
}

export function isAdmin(team: Team, hubs: HubInfo[]): boolean {
  const mine = hubs.find((hub) => hub.hub_id === team.hub_id)?.my_admin || "";
  return !!mine && team.owner === mine;
}

export function adminMember(team: Team): Member | null {
  return (team.members || []).find((member) => member.is_admin) || null;
}

export function dmPeer(team: Team, conv: Conversation): Participant | null {
  return (conv.participants || []).find((part) => part.kind === "member" && part.member_id !== team.self_user_id) || null;
}

export function peerAgent(team: Team, peerId: string): "manager" | "avatar" {
  const admin = adminMember(team);
  return admin && admin.user_id === peerId ? "manager" : "avatar";
}

export function agentOn(team: Team, peerId: string): boolean {
  if (peerAgent(team, peerId) === "manager") return !!team.manager?.enabled;
  return !!memberBy(team, peerId)?.avatar_enabled;
}

export function rowKey(team: Team, conv: Conversation, hubs: HubInfo[]): string {
  if (conv.type === "group") return `g:${conv.conversation_id}`;
  if (isSelfAvatar(team, conv)) return "self";
  if (conv.readonly || isMineAvatar(team, conv)) return `ro:${conv.conversation_id}`;
  if (conv.type === "manager_dm") {
    if (isAdmin(team, hubs)) return "mgr";
    const admin = adminMember(team);
    return admin?.user_id ? `p:${admin.user_id}` : "mgr";
  }
  if (conv.type === "member_dm") {
    const peer = dmPeer(team, conv);
    return `p:${peer?.member_id || conv.conversation_id}`;
  }
  if (conv.type === "avatar_dm") {
    const other = otherAvatar(team, conv);
    return `p:${other?.member_id || conv.conversation_id}`;
  }
  return `c:${conv.conversation_id}`;
}

export function teamPath(team: Team, hubs: HubInfo[]): string {
  const hub = hubs.find((item) => item.hub_id === team.hub_id);
  const hubName = hub?.name || team.hub_name || "";
  if (hubName && team.owner) return `${hubName}/${team.owner}`;
  return team.owner || hubName;
}

export function nsLabel(hub: HubInfo): string {
  return hub.my_admin ? `${hub.name}/${hub.my_admin}` : hub.name;
}

export function convTitle(team: Team, conv: Conversation, t: TranslateFn): string {
  if (conv.type === "group") return t("conv.group");
  if (conv.type === "manager_dm") {
    if (!conv.readonly) return "manager";
    const peer = dmPeer(team, conv);
    return peer ? t("conv.memberWithManager", { name: memberName(team, peer.member_id || "", t) }) : "manager";
  }
  if (conv.type === "manager_avatar") {
    const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
    if (avatar && avatar.member_id === team.self_user_id) return t("conv.managerToMyAvatar");
    return t("conv.managerToMemberAvatar", { name: memberName(team, avatar?.member_id || "", t) });
  }
  if (conv.type === "member_dm") {
    const peer = dmPeer(team, conv);
    return peer ? memberName(team, peer.member_id || "", t) : t("conv.dm");
  }
  if (conv.type === "avatar_dm") {
    if (isSelfAvatar(team, conv)) return t("conv.myAvatar");
    const other = otherAvatar(team, conv);
    const member = (conv.participants || []).find((part) => part.kind === "member");
    if (isMineAvatar(team, conv) && other) return t("conv.avatarToMyAvatar", { name: memberName(team, other.member_id || "", t) });
    if (isMineAvatar(team, conv)) return t("conv.memberToMyAvatar", { name: memberName(team, member?.member_id || "", t) });
    return t("conv.memberAvatar", { name: memberName(team, other?.member_id || "", t) });
  }
  return t("conv.default");
}

export type ConvFace = { id: string; name: string; ai: boolean };

export function convFace(team: Team, conv: Conversation, t: TranslateFn): ConvFace | null {
  if (conv.type === "group") return null;
  if (isSelfAvatar(team, conv)) return { id: `avatar:${team.self_user_id}`, name: t("conv.myAvatar"), ai: true };
  let id = "manager";
  let name = "manager";
  if (conv.type === "member_dm") {
    const peer = (conv.participants || []).find((part) => part.kind === "member" && part.member_id !== team.self_user_id);
    id = peer?.member_id || "";
    name = memberName(team, id, t);
  } else if (conv.type === "avatar_dm") {
    const other = otherAvatar(team, conv);
    const member = (conv.participants || []).find((part) => part.kind === "member");
    if (other) {
      id = other.member_id || "";
      name = memberName(team, id, t);
    } else if (isMineAvatar(team, conv)) {
      id = member?.member_id || "";
      name = memberName(team, id, t);
    }
  }
  return { id, name, ai: id === "manager" };
}

export function convRank(team: Team, conv: Conversation, hubs: HubInfo[]): number {
  if (conv.type === "group") return 0;
  if (isSelfAvatar(team, conv)) return 1;
  if (conv.type === "manager_dm" && !conv.readonly && isAdmin(team, hubs)) return 1;
  if (conv.readonly || isMineAvatar(team, conv)) return 5;
  if (conv.type === "manager_dm" && !conv.readonly) return 2;
  if (conv.type === "member_dm") {
    const peer = dmPeer(team, conv);
    const admin = adminMember(team);
    if (admin && peer && peer.member_id === admin.user_id) return 2;
    return 3;
  }
  return 3;
}

export type ConvRow = { key: string; convs: Conversation[] };

export function rowTitle(team: Team, row: ConvRow, t: TranslateFn): string {
  if (row.key === "self") return t("conv.myAvatar");
  if (row.key === "mgr") return "manager";
  if (row.key.startsWith("p:")) return memberName(team, row.key.slice(2), t);
  const conv = row.convs[0];
  return conv ? convTitle(team, conv, t) : t("conv.default");
}

export function teamRows(team: Team, hubs: HubInfo[]): ConvRow[] {
  const groups = new Map<string, ConvRow>();
  for (const conv of team.conversations || []) {
    const key = rowKey(team, conv, hubs);
    const row = groups.get(key) || { key, convs: [] };
    row.convs.push(conv);
    groups.set(key, row);
  }
  return [...groups.values()].sort((a, b) => {
    const ra = Math.min(...a.convs.map((conv) => convRank(team, conv, hubs)));
    const rb = Math.min(...b.convs.map((conv) => convRank(team, conv, hubs)));
    return ra - rb;
  });
}

export function rowUnread(row: ConvRow): number {
  return row.convs.reduce((sum, conv) => sum + unread(conv), 0);
}

export function pickRowConv(team: Team, row: ConvRow, currentId: string): Conversation | null {
  const hit = row.convs.find((conv) => conv.conversation_id === currentId);
  if (hit) return hit;
  if (!row.key.startsWith("p:")) return row.convs[0] || null;
  const peerId = row.key.slice(2);
  const person = row.convs.find((conv) => conv.type === "member_dm");
  const agent = row.convs.find((conv) => conv.type !== "member_dm");
  if (person) return person;
  if (agent && agentOn(team, peerId)) return agent;
  return row.convs[0] || null;
}

export function unread(conv: Conversation): number {
  return Math.max(0, (conv.last_seq || 0) - (conv.read_seq || 0)) + (conv.local_unread || 0);
}

export function lamp(status?: string): string {
  if (status === "connected") return "ok";
  if (status === "failed") return "fail";
  return "";
}

const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

function localParts(value?: string): RegExpExecArray | null {
  return LOCAL_TIME.exec(value || "");
}

export function clock(value?: string): string {
  const match = localParts(value);
  return match ? `${match[4]}:${match[5]}` : "";
}

export function dayLabel(value: string | undefined, t: TranslateFn): string {
  const match = localParts(value);
  return match ? t("time.day", { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }) : "";
}

export function sizeText(n?: number): string {
  const size = Number(n) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function shortDay(value?: string): string {
  const match = localParts(value);
  return match ? `${Number(match[2])}/${Number(match[3])}` : String(value || "");
}

export function fmtDue(value: string | undefined, off: number, t: TranslateFn): string {
  const match = localParts(value);
  if (!match || !value) return "";
  const hm = `${match[4]}:${match[5]}`;
  if (value.slice(0, 10) === formatLocal(Date.now(), off).slice(0, 10)) return t("time.todayAt", { hm });
  return `${Number(match[2])}/${Number(match[3])} ${hm}`;
}

export function stampText(value?: string): string {
  const match = localParts(value);
  return match ? `${Number(match[2])}/${Number(match[3])} ${match[4]}:${match[5]}` : "";
}

export function daysLeft(value: string | undefined, off: number, t: TranslateFn): string {
  if (!value) return "";
  try {
    return t("time.daysCount", { days: Math.ceil((parseLocal(value, off) - Date.now()) / 86400000) });
  } catch {
    return "";
  }
}

export function isLate(todo: Todo, off: number): boolean {
  if (todo.status === "done" || todo.status === "cancelled") return false;
  try {
    return parseLocal(todo.due_at, off) < Date.now();
  } catch {
    return false;
  }
}

function avatarAvailable(team: Team, memberId: string): boolean {
  const member = memberBy(team, memberId);
  return !!(member?.online && member.avatar_enabled);
}

export function peerOnline(team: Team, conv: Conversation): boolean {
  if (isSelfAvatar(team, conv)) return true;
  if (conv.type === "member_dm") {
    const peer = (conv.participants || []).find((part) => part.kind === "member" && part.member_id !== team.self_user_id);
    return !!(peer && memberBy(team, peer.member_id || "")?.online);
  }
  if (conv.type === "avatar_dm" || conv.type === "manager_avatar") {
    const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
    return !!(avatar && avatarAvailable(team, avatar.member_id || ""));
  }
  return team.hub_status === "connected";
}

export type ConvAgentInfo = {
  tone: "working" | "idle" | "error" | "off";
  icon: string;
  text: string;
};

function buildAgentInfo(
  name: string,
  enabled: boolean,
  online: boolean,
  status: string,
  t: TranslateFn,
): ConvAgentInfo {
  if (!enabled) return { tone: "off", icon: "minus-circle", text: t("agentBar.disabled", { name }) };
  if (status === "running") return { tone: "working", icon: "circle-notch spin", text: t("agentBar.running", { name }) };
  if (status === "queued") return { tone: "working", icon: "circle-notch spin", text: t("agentBar.queued", { name }) };
  if (status === "error") return { tone: "error", icon: "warning-circle", text: t("agentBar.error", { name }) };
  if (!online || status === "offline") return { tone: "off", icon: "minus-circle", text: t("agentBar.offline", { name }) };
  return { tone: "idle", icon: "check-circle", text: t("agentBar.idle", { name }) };
}

export function convAgentInfo(
  team: Team | null,
  conv: Conversation | null,
  hubs: HubInfo[],
  t: TranslateFn,
): ConvAgentInfo | null {
  if (!team || !conv || conv.closed || conv.type === "member_dm") return null;
  if (conv.type === "manager_dm" || conv.type === "group") {
    const enabled = Boolean(team.manager?.enabled);
    const adminOn = isAdmin(team, hubs) ? team.hub_status === "connected" : Boolean(adminMember(team)?.online);
    return buildAgentInfo("manager", enabled, adminOn, team.manager?.status || "idle", t);
  }
  if (conv.type === "avatar_dm" || conv.type === "manager_avatar") {
    const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
    if (!avatar?.member_id) return null;
    const ownerId = avatar.member_id;
    const mine = ownerId === team.self_user_id;
    const owner = memberBy(team, ownerId);
    const name = mine ? t("conv.myAvatar") : t("conv.memberAvatar", { name: memberName(team, ownerId, t) });
    const enabled = mine ? Boolean(team.avatar?.enabled) : Boolean(owner?.avatar_enabled);
    const online = mine ? team.hub_status === "connected" : Boolean(owner?.online);
    const status = mine ? (team.avatar?.status || "idle") : (owner?.avatar_status || "idle");
    return buildAgentInfo(name, enabled, online, status, t);
  }
  return null;
}

export function senderName(team: Team, sender: Sender, t: TranslateFn): string {
  if (sender.kind === "manager") return "manager";
  if (sender.kind === "avatar") {
    if (sender.member_id === team.self_user_id) return t("conv.myAvatar");
    return t("conv.senderAvatar", { name: memberName(team, sender.member_id || "", t) });
  }
  if (sender.kind === "member") return memberName(team, sender.member_id || "", t);
  return "";
}

export function canEnableAvatar(cli: boolean, dir: string): boolean {
  return !!(cli && dir.trim());
}

export function chosenText(item: AnswerItem | undefined, t: TranslateFn): string {
  if (!item) return "";
  const parts = [...(item.selected || [])];
  if (item.other) parts.push(item.other);
  return parts.join(t("common.listSep"));
}

export function deliverablesOf(plan: PlanDoc): { name: string; need: boolean }[] {
  return [
    ...(plan.required_deliverables || []).map((item) => ({ name: item.name, need: true })),
    ...(plan.optional_deliverables || []).map((item) => ({ name: item.name, need: false })),
  ];
}

export function isPlanDone(version: number, plan: PlanDoc | null): boolean {
  return !!(plan?.version && version && version <= plan.version);
}

export function planDoneText(version: number, plan: PlanDoc | null, t: TranslateFn): string {
  if (!isPlanDone(version, plan)) return "";
  if (version === plan?.version && plan.confirmed_at) {
    return t("feed.planConfirmedAt", { time: stampText(plan.confirmed_at) });
  }
  return t("feed.planConfirmed");
}

export function pendingCards(
  team: Team | null,
  conv: Conversation | null,
  messages: Message[],
  hubs: HubInfo[],
  plan: PlanDoc | null,
  planLoaded: boolean,
): Message[] {
  if (!team || !conv || conv.readonly || conv.closed) return [];
  const admin = isAdmin(team, hubs);
  const avatar = isSelfAvatar(team, conv);
  return messages.filter((msg) => {
    if (msg.kind === "question_card" && msg.payload?.questions) {
      return !messages.some((item) => item.kind === "answer" && item.payload?.card_id === msg.message_id);
    }
    if (msg.kind === "plan_confirm" && msg.payload) {
      if (!admin || !planLoaded) return false;
      return !isPlanDone(Number(msg.payload.version) || 0, plan)
        && !messages.some((item) => item.kind === "plan_confirm" && item.payload && item.seq > msg.seq);
    }
    if (msg.kind === "agent_setup") {
      const agent = avatar ? team.avatar : team.manager;
      return !(agent?.enabled && agent.dir?.trim());
    }
    if (msg.kind === "agent_error") return !msg.payload?.retried;
    return false;
  });
}

export type Segment = { at: boolean; text: string };

export function richSegments(text: string, team: Team): Segment[] {
  const names = (team.members || []).map((item) => item.display_name)
    .concat((team.former_members || []).map((item) => item.display_name))
    .filter(Boolean);
  names.sort((a, b) => b.length - a.length);
  const keys = names.includes("manager") ? names : names.concat("manager");
  const out: Segment[] = [];
  let plain = "";
  const flush = () => {
    if (!plain) return;
    out.push({ at: false, text: plain });
    plain = "";
  };
  for (let i = 0; i < text.length;) {
    const hit = text[i] === "@" ? keys.find((name) => text.startsWith(name, i + 1)) : undefined;
    if (hit) {
      flush();
      out.push({ at: true, text: `@${hit}` });
      i += hit.length + 1;
      continue;
    }
    plain += text[i];
    i += 1;
  }
  flush();
  return out;
}

function hasMention(text: string, name: string): boolean {
  const needle = `@${name}`;
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(needle, from);
    if (at < 0) return false;
    const next = text[at + needle.length];
    if (!next || /\s/.test(next)) return true;
    from = at + needle.length;
  }
  return false;
}

export function mentionsIn(text: string, team: Team, conv: Conversation): string[] {
  const ids: string[] = [];
  const parts = conv.participants || [];
  if (parts.some((part) => part.kind === "manager") && hasMention(text, "manager")) ids.push("manager");
  for (const member of team.members || []) {
    if (!hasMention(text, member.display_name)) continue;
    if (parts.some((part) => part.kind === "member" && part.member_id === member.user_id)) ids.push(member.user_id);
  }
  return ids;
}

export function mentionItems(team: Team, conv: Conversation, query: string): MentionItem[] {
  const items: MentionItem[] = [];
  if ((conv.participants || []).some((part) => part.kind === "manager") && "manager".includes(query)) {
    items.push({ label: "manager", insert: "manager", id: "manager" });
  }
  for (const member of team.members || []) {
    if (member.user_id === team.self_user_id) continue;
    if (!(conv.participants || []).some((part) => part.kind === "member" && part.member_id === member.user_id)) continue;
    if (!member.display_name.includes(query)) continue;
    items.push({ label: member.display_name, insert: member.display_name, id: member.user_id });
  }
  return items;
}

export function normalizeTeam(raw: Team): Team {
  return {
    ...raw,
    language: raw.language === "zh-CN" ? "zh-CN" : "en",
    members: raw.members || [],
    former_members: raw.former_members || [],
    conversations: raw.conversations || [],
    avatar: {
      enabled: Boolean(raw.avatar?.enabled),
      dir: raw.avatar?.dir || "",
      status: raw.avatar?.status || "idle",
      error: raw.avatar?.error || "",
      next_wake_at: raw.avatar?.next_wake_at || "",
    },
    manager: {
      enabled: Boolean(raw.manager?.enabled),
      dir: raw.manager?.dir || "",
      status: raw.manager?.status || "idle",
      error: raw.manager?.error || "",
      next_wake_at: raw.manager?.next_wake_at || "",
    },
  };
}

export function childPath(parent: string, name: string): string {
  return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

export function pathCrumbs(p: string): { path: string; name: string }[] {
  const parts = !p || p === "/" ? [] : p.split("/").filter(Boolean);
  let cur = "";
  const items = [{ path: "/", name: "/" }];
  for (const name of parts) {
    cur += `/${name}`;
    items.push({ path: cur, name });
  }
  return items;
}
