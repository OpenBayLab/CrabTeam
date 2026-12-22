import { formatLocal, parseLocal } from "../../shared/time";
import type { TranslateFn } from "./i18n";
import type {
  AnswerItem,
  AgentProgress,
  Conversation,
  HubInfo,
  Member,
  MentionItem,
  Message,
  Participant,
  PlanDoc,
  ProgressView,
  Sender,
  Project,
  Todo,
} from "./types";

export type GuideKind = "submit" | "resubmit" | "review" | "question" | "plan" | "setup" | "error";

export type BoardPendingItem = {
  key: string;
  project: Project;
  conv: Conversation;
  seq: number;
  kind: "question" | "plan" | "setup" | "error";
  title: string;
  cta: string;
  btnIc: string;
  openSettingsTab?: "settings";
};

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

export function msStatusLabel(status: string | undefined, t: TranslateFn): string {
  if (status === "pending") return t("ms.pending");
  if (status === "active") return t("ms.active");
  if (status === "done") return t("ms.done");
  if (status === "missed") return t("ms.missed");
  return status || "";
}

export function memberBy(project: Project, id: string) {
  return (project.members || []).find((item) => item.user_id === id)
    || (project.former_members || []).find((item) => item.user_id === id)
    || null;
}

export function memberName(project: Project, id: string, t?: TranslateFn): string {
  return memberBy(project, id)?.display_name || (t ? t("common.member") : "Member");
}

export function todoOwnerName(project: Project, who: string, t: TranslateFn): string {
  return who === "manager" ? "manager" : memberName(project, who, t);
}

export function isSelfAvatar(project: Project, conv: Conversation): boolean {
  if (conv.type !== "avatar_dm") return false;
  const member = (conv.participants || []).find((part) => part.kind === "member");
  const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
  return !!member && !!avatar && member.member_id === project.self_user_id && avatar.member_id === project.self_user_id;
}

export function isMineAvatar(project: Project, conv: Conversation): boolean {
  return (conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === project.self_user_id);
}

export function otherAvatar(project: Project, conv: Conversation): Participant | null {
  return (conv.participants || []).find((part) => part.kind === "avatar" && part.member_id !== project.self_user_id) || null;
}

const NAME_BAD = /[\s/\\:@#?&=%<>"'*|]/;

export function nameIssue(value: string, t: TranslateFn): string {
  const name = String(value || "");
  if (!name) return t("err.nameEmpty");
  if (NAME_BAD.test(name)) return t("err.nameChars");
  return "";
}

export function isAdmin(project: Project, hubs: HubInfo[]): boolean {
  return project.role === "admin" && hubs.some(hub => hub.hub_id === project.hub_id && hub.my_admin);
}

export function adminMember(project: Project): Member | null {
  return (project.members || []).find((member) => member.is_admin) || null;
}

export function dmPeer(project: Project, conv: Conversation): Participant | null {
  return (conv.participants || []).find((part) => part.kind === "member" && part.member_id !== project.self_user_id) || null;
}

export function agentOn(project: Project, peerId: string): boolean {
  return !!memberBy(project, peerId)?.avatar_enabled;
}

export function rowKey(project: Project, conv: Conversation): string {
  if (conv.type === "group") return `g:${conv.conversationKey}`;
  if (isSelfAvatar(project, conv)) return "self";
  if (conv.readonly || isMineAvatar(project, conv)) return `ro:${conv.conversationKey}`;
  if (conv.type === "manager_dm") return "mgr";
  if (conv.type === "member_dm") {
    const peer = dmPeer(project, conv);
    return `p:${peer?.member_id || conv.conversationKey}`;
  }
  if (conv.type === "avatar_dm") {
    const other = otherAvatar(project, conv);
    return `p:${other?.member_id || conv.conversationKey}`;
  }
  return `c:${conv.conversationKey}`;
}

export function projectPath(project: Project, hubs: HubInfo[]): string {
  const hub = hubs.find((item) => item.hub_id === project.hub_id);
  const hubName = hub?.name || project.hub_name || "";
  return `${hubName} / ${project.team_name}`;
}

export function nsLabel(hub: HubInfo): string {
  return hub.my_admin ? `${hub.name}/${hub.my_admin}` : hub.name;
}

export function convTitle(project: Project, conv: Conversation, t: TranslateFn): string {
  if (conv.type === "group") return t("conv.group");
  if (conv.type === "manager_dm") {
    if (!conv.readonly) return "manager";
    const peer = dmPeer(project, conv);
    return peer ? t("conv.memberWithManager", { name: memberName(project, peer.member_id || "", t) }) : "manager";
  }
  if (conv.type === "manager_avatar") {
    const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
    if (avatar && avatar.member_id === project.self_user_id) return t("conv.managerToMyAvatar");
    return t("conv.managerToMemberAvatar", { name: memberName(project, avatar?.member_id || "", t) });
  }
  if (conv.type === "member_dm") {
    const peer = dmPeer(project, conv);
    return peer ? memberName(project, peer.member_id || "", t) : t("conv.dm");
  }
  if (conv.type === "avatar_dm") {
    if (isSelfAvatar(project, conv)) return t("conv.myAvatar");
    const other = otherAvatar(project, conv);
    const member = (conv.participants || []).find((part) => part.kind === "member");
    if (isMineAvatar(project, conv) && other) return t("conv.avatarToMyAvatar", { name: memberName(project, other.member_id || "", t) });
    if (isMineAvatar(project, conv)) return t("conv.memberToMyAvatar", { name: memberName(project, member?.member_id || "", t) });
    return t("conv.memberAvatar", { name: memberName(project, other?.member_id || "", t) });
  }
  return t("conv.default");
}

export function convRank(project: Project, conv: Conversation, hubs: HubInfo[]): number {
  if (isSelfAvatar(project, conv)) return 0;
  if (conv.type === "manager_dm" && !conv.readonly && isAdmin(project, hubs)) return 0;
  if (conv.type === "group") return 1;
  if (conv.readonly || isMineAvatar(project, conv)) return 3;
  return 2;
}

export type ConvRow = { key: string; convs: Conversation[] };

export function rowIsAi(row: ConvRow): boolean {
  return row.key === "self" || row.key === "mgr";
}

export function rowTitle(project: Project, row: ConvRow, t: TranslateFn): string {
  if (row.key === "self") return t("conv.myAvatar");
  if (row.key === "mgr") return "manager";
  if (row.key.startsWith("p:")) return memberName(project, row.key.slice(2), t);
  const conv = row.convs[0];
  return conv ? convTitle(project, conv, t) : t("conv.default");
}

function stampMs(value: string | undefined, off: number): number {
  if (!value) return 0;
  try {
    return parseLocal(value, off);
  } catch {
    return 0;
  }
}

export function rowLastMsg(
  row: ConvRow,
  messagesByConv: Record<string, Message[]>,
): { msg: Message | null; conv: Conversation | null } {
  let latest: Message | null = null;
  let latestConv: Conversation | null = null;
  for (const conv of row.convs) {
    const list = messagesByConv[conv.conversationKey] || [];
    const last = list[list.length - 1];
    if (last && (!latest || String(last.created_at) > String(latest.created_at))) {
      latest = last;
      latestConv = conv;
    }
  }
  return { msg: latest, conv: latestConv };
}

function rowLastStamp(row: ConvRow, off: number, messagesByConv: Record<string, Message[]>): number {
  let max = 0;
  for (const conv of row.convs) {
    const list = messagesByConv[conv.conversationKey] || [];
    const last = list[list.length - 1];
    const ts = last ? stampMs(last.created_at, off) : 0;
    if (ts > max) max = ts;
  }
  return max;
}

export function projectRows(
  project: Project,
  hubs: HubInfo[],
  messagesByConv: Record<string, Message[]> = {},
): ConvRow[] {
  const groups = new Map<string, ConvRow>();
  for (const conv of project.conversations || []) {
    const key = rowKey(project, conv);
    const row = groups.get(key) || { key, convs: [] };
    row.convs.push(conv);
    groups.set(key, row);
  }
  return [...groups.values()].sort((a, b) => {
    const ra = Math.min(...a.convs.map((conv) => convRank(project, conv, hubs)));
    const rb = Math.min(...b.convs.map((conv) => convRank(project, conv, hubs)));
    if (ra !== rb) return ra - rb;
    return rowLastStamp(b, project.utc_offset, messagesByConv) - rowLastStamp(a, project.utc_offset, messagesByConv);
  });
}

export function rowUnread(row: ConvRow, activeConvId = ""): number {
  return row.convs.reduce((sum, conv) => (
    conv.conversationKey === activeConvId ? sum : sum + unread(conv)
  ), 0);
}

export function projectChatUnread(project: Project, hubs: HubInfo[], activeConvId = ""): { live: number; ro: number } {
  const rows = projectRows(project, hubs);
  const live = rows.filter((row) => !row.key.startsWith("ro:")).reduce((n, row) => n + rowUnread(row, activeConvId), 0);
  const ro = rows.filter((row) => row.key.startsWith("ro:")).reduce((n, row) => n + rowUnread(row, activeConvId), 0);
  return { live, ro };
}

export function pickRowConv(project: Project, row: ConvRow, currentId: string): Conversation | null {
  const hit = row.convs.find((conv) => conv.conversationKey === currentId);
  if (hit) return hit;
  if (!row.key.startsWith("p:")) return row.convs[0] || null;
  const peerId = row.key.slice(2);
  const person = row.convs.find((conv) => conv.type === "member_dm");
  const agent = row.convs.find((conv) => conv.type !== "member_dm");
  if (person) return person;
  if (agent && agentOn(project, peerId)) return agent;
  return row.convs[0] || null;
}

export function unread(conv: Conversation): number {
  return Math.max(0, (conv.last_seq || 0) - (conv.read_seq || 0)) + (conv.local_unread || 0);
}

export function lamp(status?: string): string {
  if (status === "connected") return "ok";
  if (status === "failed") return "fail";
  return "warn";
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

export function fileIcon(name: string) {
  switch (name.split(".").pop()?.toLowerCase()) {
    case "pdf": return "file-pdf";
    case "zip": return "file-zip";
    case "ppt": case "pptx": return "file-ppt";
    case "doc": case "docx": return "file-doc";
    case "mp4": case "mov": case "webm": return "file-video";
    case "png": case "jpg": case "jpeg": case "gif": case "webp": return "file-image";
    case "xls": case "xlsx": case "csv": return "file-xls";
    default: return "file";
  }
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

export function remainText(value: string | undefined, off: number, t: TranslateFn): string {
  if (!value) return "";
  let at: number;
  try {
    at = parseLocal(value, off);
  } catch {
    return "";
  }
  if (!Number.isFinite(at)) return "";
  const diff = at - Date.now();
  const abs = Math.abs(diff);
  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  if (diff > 0) {
    if (abs >= DAY) return t("time.leftDays", { n: Math.floor(abs / DAY) });
    if (abs >= HOUR) return t("time.leftHours", { n: Math.floor(abs / HOUR) });
    return t("time.leftMins", { n: Math.max(1, Math.ceil(abs / 60_000)) });
  }
  if (abs >= DAY) return t("time.overdueDays", { n: Math.floor(abs / DAY) });
  if (abs >= HOUR) return t("time.overdueHours", { n: Math.floor(abs / HOUR) });
  return t("time.overdueMins", { n: Math.max(1, Math.ceil(abs / 60_000)) });
}

export function isLate(todo: Todo, off: number): boolean {
  if (todo.status === "done" || todo.status === "cancelled") return false;
  try {
    return parseLocal(todo.due_at, off) < Date.now();
  } catch {
    return false;
  }
}

function avatarAvailable(project: Project, memberId: string): boolean {
  const member = memberBy(project, memberId);
  return !!(member?.online && member.avatar_enabled);
}

export function peerOnline(project: Project, conv: Conversation): boolean {
  if (isSelfAvatar(project, conv)) return true;
  if (conv.type === "manager_dm" && project.role !== "admin") return !!(project.manager?.enabled && adminMember(project)?.online);
  if (conv.type === "member_dm") {
    const peer = (conv.participants || []).find((part) => part.kind === "member" && part.member_id !== project.self_user_id);
    return !!(peer && memberBy(project, peer.member_id || "")?.online);
  }
  if (conv.type === "avatar_dm" || conv.type === "manager_avatar") {
    const avatar = (conv.participants || []).find((part) => part.kind === "avatar");
    return !!(avatar && avatarAvailable(project, avatar.member_id || ""));
  }
  return project.hub_status === "connected";
}

export type ConvAgentInfo = {
  progress?: AgentProgress;
  tone: "working" | "idle" | "error" | "off";
  icon: string;
  text: string;
};

function activityLabel(action?: string) {
  switch (action) {
    case "model": return "agentBar.model";
    case "Read": case "LS": case "Glob": case "Grep": return "agentBar.read";
    case "Bash": case "BashStart": case "BashPoll": case "SandboxImport": return "agentBar.verify";
    case "Write": case "Edit": case "Cp": case "Mv": case "Mkdir": case "Rm": case "SandboxExport": return "agentBar.files";
    case "get_project": case "list_messages": return "agentBar.lookup";
    case "send_message": case "reply_message": case "ask_questions": return "agentBar.send";
    default: return "agentBar.running";
  }
}

export function convAgentInfo(
  project: Project | null,
  conv: Conversation | null,
  hubs: HubInfo[],
  t: TranslateFn,
): ConvAgentInfo | null {
  if (!project || !conv || conv.closed) return null;
  const admin = isAdmin(project, hubs);
  if (admin) {
    if (conv.type !== "manager_dm" && conv.type !== "group") return null;
  } else if ((conv.type !== "avatar_dm" && conv.type !== "manager_avatar") || !isMineAvatar(project, conv)) {
    return null;
  }
  const name = admin ? "manager" : t("conv.myAvatar");
  const agent = admin ? project.manager : project.avatar;
  if (!agent?.enabled) return { tone: "off", icon: "minus-circle", text: t("agentBar.disabled", { name }) };
  const { status, progress } = agent;
  if (project.hub_status !== "connected" || status === "offline") return { tone: "off", icon: "minus-circle", text: t("agentBar.offline", { name }) };
  if (status === "running") return { tone: "working", icon: "circle-notch spin", text: t(activityLabel(progress?.action), { name }), progress };
  if (status === "queued") return { tone: "working", icon: "circle-notch spin", text: t("agentBar.queued", { name }) };
  if (status === "error") return { tone: "error", icon: "warning-circle", text: t("agentBar.error", { name }) };
  return { tone: "idle", icon: "check-circle", text: t("agentBar.idle", { name }) };
}

export function senderName(project: Project, sender: Sender, t: TranslateFn): string {
  if (sender.kind === "manager") return "manager";
  if (sender.kind === "avatar") {
    if (sender.member_id === project.self_user_id) return t("conv.myAvatar");
    return t("conv.senderAvatar", { name: memberName(project, sender.member_id || "", t) });
  }
  if (sender.kind === "member") return memberName(project, sender.member_id || "", t);
  return "";
}

export function isRightSideMsg(project: Project, conv: Conversation, sender: Sender, hubs: HubInfo[]): boolean {
  const isRo = Boolean(conv.readonly || (isMineAvatar(project, conv) && !isSelfAvatar(project, conv)));
  if (isRo) {
    if (isAdmin(project, hubs)) return sender.kind === "manager";
    return sender.kind === "avatar" && sender.member_id === project.self_user_id;
  }
  return sender.kind === "member" && sender.member_id === project.self_user_id;
}

export function chosenText(item: AnswerItem | undefined, t: TranslateFn): string {
  if (!item) return "";
  const parts = [...(item.selected || [])];
  if (item.other) parts.push(item.other);
  return parts.join(t("common.listSep"));
}

export function clipText(text: string, max: number): string {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

export function msgPreview(msg: Message, self: boolean, t: TranslateFn): string {
  const sep = t("common.listSep");
  if (msg.text) return String(msg.text).replace(/\s+/g, " ").trim();
  if (msg.kind === "question_card") return (msg.payload?.questions || []).map((question) => question.q || "").join(" ");
  if (msg.kind === "answer") {
    const parts = (msg.payload?.answers || []).map((answer) => chosenText(answer, t)).filter(Boolean);
    return parts.join(sep) || t("rail.answerPreview");
  }
  if (msg.kind === "plan_confirm") return msg.payload?.name || t("rail.planPreview");
  if (msg.kind === "agent_setup") return t("feed.setupAgentHeading", { who: self ? "avatar" : "manager" });
  if (msg.kind === "agent_error") return [msg.payload?.reason, msg.payload?.wake].filter(Boolean).join(" ") || t("feed.managerErrorHeading");
  return (msg.files || []).map((file) => file.name).join(sep);
}

export function deliverablesOf(plan: PlanDoc): { id: string; name: string; description: string; need: boolean }[] {
  return [
    ...(plan.required_deliverables || []).map((item, idx) => ({
      id: item.id || `req-${idx}:${item.name}`,
      name: item.name,
      description: (item.description || "").trim(),
      need: true,
    })),
    ...(plan.optional_deliverables || []).map((item, idx) => ({
      id: item.id || `opt-${idx}:${item.name}`,
      name: item.name,
      description: (item.description || "").trim(),
      need: false,
    })),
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
  project: Project | null,
  conv: Conversation | null,
  messages: Message[],
  hubs: HubInfo[],
  plan: PlanDoc | null,
  planLoaded: boolean,
): Message[] {
  if (!project || !conv || conv.readonly || conv.closed) return [];
  const admin = isAdmin(project, hubs);
  const avatar = isSelfAvatar(project, conv);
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
      const agent = avatar ? project.avatar : project.manager;
      return !(agent?.enabled && agent.dir?.trim());
    }
    if (msg.kind === "agent_error") return !msg.payload?.retried;
    return false;
  });
}

export function convPendingList(
  project: Project,
  conv: Conversation,
  messages: Message[],
  hubs: HubInfo[],
  plan: PlanDoc | null,
  planLoaded: boolean,
  t: TranslateFn,
): BoardPendingItem[] {
  if (conv.readonly || conv.closed) return [];
  const items: BoardPendingItem[] = [];
  const admin = isAdmin(project, hubs);
  const planMsgs = messages.filter((m) => m.kind === "plan_confirm" && m.payload);
  const latestPlanSeq = planMsgs.length ? Math.max(...planMsgs.map((m) => m.seq)) : null;
  for (const msg of messages) {
    if (msg.kind === "question_card" && msg.payload?.questions) {
      const answered = messages.some((m) => m.kind === "answer" && m.payload?.card_id === msg.message_id);
      if (!answered) {
        const firstQ = msg.payload.questions[0]?.q || t("feed.managerQuestion");
        items.push({
          key: `pending:${project.projectKey}:${conv.conversationKey}:${msg.seq}`,
          project,
          conv,
          seq: msg.seq,
          kind: "question",
          title: firstQ,
          cta: t("board.goAnswer"),
          btnIc: "ph-chat-circle-text",
        });
      }
    } else if (msg.kind === "plan_confirm" && msg.payload && latestPlanSeq !== null && msg.seq === latestPlanSeq) {
      if (admin && planLoaded && !isPlanDone(Number(msg.payload.version) || 0, plan)) {
        items.push({
          key: `pending:${project.projectKey}:${conv.conversationKey}:${msg.seq}`,
          project,
          conv,
          seq: msg.seq,
          kind: "plan",
          title: t("board.planDraftPending", { version: msg.payload.version || 1 }),
          cta: t("board.goConfirm"),
          btnIc: "ph-file-text",
        });
      }
    } else if (msg.kind === "agent_setup") {
      const who = isSelfAvatar(project, conv) ? "avatar" : "manager";
      const ag = who === "avatar" ? project.avatar : project.manager;
      if (!(ag?.enabled && ag.dir?.trim())) {
        items.push({
          key: `pending:${project.projectKey}:${conv.conversationKey}:${msg.seq}`,
          project,
          conv,
          seq: msg.seq,
          kind: "setup",
          title: t("board.setupPending", { who }),
          cta: t("board.goSetup"),
          btnIc: "ph-power",
          openSettingsTab: "settings",
        });
      }
    } else if (msg.kind === "agent_error" && !msg.payload?.retried) {
      items.push({
        key: `pending:${project.projectKey}:${conv.conversationKey}:${msg.seq}`,
        project,
        conv,
        seq: msg.seq,
        kind: "error",
        title: t("board.errorPending"),
        cta: t("board.goRetry"),
        btnIc: "ph-wrench",
      });
    }
  }
  return items;
}

export function projectPendingItems(
  project: Project,
  messagesByConv: Record<string, Message[]>,
  hubs: HubInfo[],
  plan: PlanDoc | null,
  planLoaded: boolean,
  t: TranslateFn,
): BoardPendingItem[] {
  const out: BoardPendingItem[] = [];
  for (const conv of project.conversations || []) {
    if (conv.readonly || conv.closed) continue;
    const list = messagesByConv[conv.conversationKey] || [];
    out.push(...convPendingList(project, conv, list, hubs, plan, planLoaded, t));
  }
  return out;
}

export function isActionableTodo(project: Project, hubs: HubInfo[], todo: Todo | undefined): boolean {
  if (!todo || todo.status === "done" || todo.status === "cancelled") return false;
  if (todo.assignee === project.self_user_id) return true;
  if (isAdmin(project, hubs) && todo.status === "submitted") return true;
  return false;
}

export function projectActionCount(
  project: Project,
  hubs: HubInfo[],
  overview: ProgressView | undefined,
  planLoaded: boolean,
  messagesByConv: Record<string, Message[]>,
  t: TranslateFn,
): number {
  const todos = (overview?.progress?.todos || []).filter((todo) => isActionableTodo(project, hubs, todo)).length;
  const cards = projectPendingItems(project, messagesByConv, hubs, overview?.plan ?? null, planLoaded, t).length;
  return todos + cards;
}

export function findTodoSubmission(
  project: Project,
  todo: Todo | undefined,
  messagesByConv: Record<string, Message[]>,
): { conv: Conversation; seq: number } | null {
  const wanted = new Set(todo?.files || []);
  if (!wanted.size) return null;
  const convs = [...(project.conversations || [])].sort((a, b) => Number(!!a.readonly) - Number(!!b.readonly));
  for (const conv of convs) {
    const msgs = messagesByConv[conv.conversationKey] || [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i];
      if ((msg.files || []).some((file) => wanted.has(file.file_id) || wanted.has(file.name))) {
        return { conv, seq: msg.seq };
      }
    }
  }
  return null;
}

export function latestDraftVersion(project: Project, messagesByConv: Record<string, Message[]>): number {
  let maxVer = 0;
  for (const conv of project.conversations || []) {
    for (const msg of messagesByConv[conv.conversationKey] || []) {
      if (msg.kind === "plan_confirm" && msg.payload) {
        const v = Number(msg.payload.version) || 0;
        if (v > maxVer) maxVer = v;
      }
    }
  }
  return maxVer;
}

export function mentionKeys(project: Project): string[] {
  const set = new Set<string>(["manager"]);
  for (const item of project.members || []) {
    if (item.display_name) set.add(item.display_name);
  }
  for (const item of project.former_members || []) {
    if (item.display_name) set.add(item.display_name);
  }
  return [...set].sort((a, b) => b.length - a.length);
}

export function matchMentionAt(src: string, at: number, keys: string[]): string | null {
  if (src[at] !== "@") return null;
  const prev = at > 0 ? src[at - 1] : "";
  if (prev && /[A-Za-z0-9_]/.test(prev)) return null;
  for (const name of keys) {
    if (!src.startsWith(name, at + 1)) continue;
    const next = src[at + 1 + name.length];
    if (!next || !/[\p{L}\p{N}_-]/u.test(next)) return name;
  }
  return null;
}

function mentionedNames(text: string, keys: string[]): Set<string> {
  const hit = new Set<string>();
  if (!keys.length || !text.includes("@")) return hit;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let fenceCh = "";
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (fenceCh) {
      if (trimmed.startsWith(fenceCh.repeat(fenceLen)) && new RegExp(`^\\${fenceCh}+[ \\t]*$`).test(trimmed)) {
        fenceCh = "";
        fenceLen = 0;
      }
      continue;
    }
    const open = /^(`{3,}|~{3,})/.exec(trimmed);
    if (open && (open[1][0] === "~" || !trimmed.slice(open[1].length).includes("`"))) {
      fenceCh = open[1][0];
      fenceLen = open[1].length;
      continue;
    }
    let i = 0;
    while (i < line.length) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === "`") {
        let ticks = 1;
        while (line[i + ticks] === "`") ticks += 1;
        let j = i + ticks;
        let closed = -1;
        while (j < line.length) {
          if (line[j] === "`") {
            let run = 1;
            while (line[j + run] === "`") run += 1;
            if (run === ticks) {
              closed = j + run;
              break;
            }
            j += run;
            continue;
          }
          j += 1;
        }
        if (closed > 0) {
          i = closed;
          continue;
        }
        i += ticks;
        continue;
      }
      if (line[i] === "@") {
        const matched = matchMentionAt(line, i, keys);
        if (matched) {
          hit.add(matched);
          i += matched.length + 1;
          continue;
        }
      }
      i += 1;
    }
  }
  return hit;
}

export function mentionsIn(text: string, project: Project, conv: Conversation): string[] {
  const ids: string[] = [];
  const parts = conv.participants || [];
  const matched = mentionedNames(text, mentionKeys(project));
  if (parts.some((part) => part.kind === "manager") && matched.has("manager")) ids.push("manager");
  for (const member of project.members || []) {
    if (!matched.has(member.display_name)) continue;
    if (parts.some((part) => part.kind === "member" && part.member_id === member.user_id)) ids.push(member.user_id);
  }
  return ids;
}

export function mentionItems(project: Project, conv: Conversation, query: string): MentionItem[] {
  const items: MentionItem[] = [];
  if ((conv.participants || []).some((part) => part.kind === "manager") && "manager".includes(query)) {
    items.push({ label: "manager", insert: "manager", id: "manager" });
  }
  for (const member of project.members || []) {
    if (member.user_id === project.self_user_id) continue;
    if (!(conv.participants || []).some((part) => part.kind === "member" && part.member_id === member.user_id)) continue;
    if (!member.display_name.includes(query)) continue;
    items.push({ label: member.display_name, insert: member.display_name, id: member.user_id });
  }
  return items;
}

export function normalizeProject(raw: Project): Project {
  return {
    ...raw,
    language: raw.language === "zh-CN" ? "zh-CN" : "en",
    members: raw.members || [],
    invites: raw.invites || [],
    former_members: raw.former_members || [],
    conversations: raw.conversations || [],
    avatar: raw.role === "member" ? raw.avatar : undefined,
    manager: raw.role === "admin" ? raw.manager : { enabled: raw.manager?.enabled },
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
