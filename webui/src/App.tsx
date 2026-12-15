import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  answerCard,
  bindHub,
  confirmPlan,
  createTeam,
  deleteTeam,
  errorMessage,
  FILE_LIMIT,
  getProject,
  getState,
  inviteMember,
  joinTeam,
  leaveTeam,
  loadAllMessages,
  loginLink,
  markRead,
  openConversation,
  removeInvite,
  removeMember,
  renameMember,
  retryManager,
  sendMessage,
  setAvatar,
  setManager,
  testAvatar,
  testManager,
  unregisterTeam,
  uploadFile,
} from "./api";
import { BoardPane, type BoardHandle, type MainTab } from "./components/BoardPane";
import { ChatDock } from "./components/ChatDock";
import type { ComposerHandle } from "./components/Composer";
import { Confirm } from "./components/Confirm";
import { ErrorBar } from "./components/ErrorBar";
import { GuideModal } from "./components/GuideModal";
import { Mask } from "./components/Mask";
import { Sidebar } from "./components/Sidebar";
import { TeamsSheet, type TeamsHandle } from "./components/TeamsSheet";
import { Tooltip } from "./components/Tooltip";
import {
  isAdmin,
  isSelfAvatar,
  mentionsIn,
  normalizeTeam,
  teamActionCount,
  teamChatUnread,
  teamPath,
  unread,
  type GuideKind,
} from "./derive";
import { useI18n, type TranslateFn } from "./i18n";
import type { AnswerItem, Conversation, HubInfo, Message, ProjectView, Team } from "./types";

const GUIDE_STORAGE_KEY = "crabteam_guide_muted";
const SIDE_COLLAPSED_STORAGE_KEY = "crabteam_side_collapsed";
const CHAT_WIDTH_STORAGE_KEY = "crabteam_chat_width";
const CHAT_DEFAULT_W = 396;
const CHAT_MIN_W = 320;
const CHAT_MAX_W = 780;
const BOARD_MIN_W = 420;

function loadSideCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDE_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function loadChatWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(CHAT_WIDTH_STORAGE_KEY));
    return Number.isFinite(raw) && raw >= CHAT_MIN_W ? Math.round(raw) : CHAT_DEFAULT_W;
  } catch {
    return CHAT_DEFAULT_W;
  }
}

function clampChatBounds(target: number, collapsed: boolean): { width: number; min: number; max: number } {
  const sideW = collapsed ? 0 : window.innerWidth <= 1024 ? 216 : 248;
  const max = Math.max(CHAT_MIN_W, Math.min(CHAT_MAX_W, Math.floor(window.innerWidth - sideW - BOARD_MIN_W)));
  return {
    width: Math.max(CHAT_MIN_W, Math.min(max, Math.round(target))),
    min: CHAT_MIN_W,
    max,
  };
}

function loadMutedGuides(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(GUIDE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function saveMutedGuides(muted: Record<string, boolean>) {
  try {
    window.localStorage.setItem(GUIDE_STORAGE_KEY, JSON.stringify(muted));
  } catch {
    void 0;
  }
}

function reasonText(reason: string | undefined, t: TranslateFn): string {
  if (reason === "admin_rebind" || reason === "admin_deleted") return t("err.adminReset");
  if (reason === "team_deleted") return t("err.teamDeleted");
  return "";
}

function convCacheSig(conv: Conversation): string {
  return `${conv.last_seq || 0}:${conv.local_unread || 0}:${conv.open_cards || 0}`;
}

export function App() {
  const { locale, t } = useI18n();
  const [teams, setTeams] = useState<Team[]>([]);
  const [hubs, setHubs] = useState<HubInfo[]>([]);
  const [teamId, setTeamId] = useState("");
  const [convId, setConvId] = useState("");
  const [mainTab, setMainTab] = useState<MainTab>("todos");
  const [projectVersion, setProjectVersion] = useState(0);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesByConv, setMessagesByConv] = useState<Record<string, Message[]>>({});
  const [projectsByTeam, setProjectsByTeam] = useState<Record<string, ProjectView>>({});
  const [projectsLoaded, setProjectsLoaded] = useState<Record<string, boolean>>({});
  const [stick, setStick] = useState(true);
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState<{ key: number; tab?: "join" | "create"; hubId?: string } | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [guide, setGuide] = useState<{ kind: GuideKind; job: () => void } | null>(null);
  const [railOn, setRailOn] = useState(false);
  const [jump, setJump] = useState<{ seq: number; n: number } | null>(null);
  const [revision, setRevision] = useState(0);
  const [boot, setBoot] = useState(true);
  const [navWait, setNavWait] = useState(false);
  const [sideCollapsed, setSideCollapsed] = useState<boolean>(loadSideCollapsed);
  const chatPreferredRef = useRef<number>(loadChatWidth());
  const [chatLayout, setChatLayout] = useState(() => clampChatBounds(chatPreferredRef.current, sideCollapsed));
  const [chatSnapping, setChatSnapping] = useState(false);
  const [chatDragging, setChatDragging] = useState(false);
  const [layoutTick, setLayoutTick] = useState(0);

  const teamsRef = useRef<Team[]>([]);
  const sideCollapsedRef = useRef(sideCollapsed);
  sideCollapsedRef.current = sideCollapsed;
  const chatSnapTimerRef = useRef(0);
  const sideTickTimerRef = useRef(0);
  const dragRef = useRef<{ id: number; startX: number; startW: number } | null>(null);
  const messagesByConvRef = useRef<Record<string, Message[]>>({});
  const convSigRef = useRef<Record<string, string>>({});
  const mutedGuidesRef = useRef<Record<string, boolean>>(loadMutedGuides());
  const view = useRef({ teamId: "", convId: "", stick: true });
  const loadedSeqRef = useRef(0);
  const queueRef = useRef(Promise.resolve());
  const pending = useRef<(() => Promise<void> | void) | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const boardRef = useRef<BoardHandle>(null);
  const teamsSheetRef = useRef<TeamsHandle>(null);
  const refreshRef = useRef<(reload: boolean) => Promise<void>>(async () => {});
  const tRef = useRef(t);
  const localeRef = useRef(locale);
  tRef.current = t;
  localeRef.current = locale;

  function show(err: unknown) {
    setError(errorMessage(err, localeRef.current));
  }

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = queueRef.current.then(job, job);
    queueRef.current = run.then(() => undefined, () => undefined);
    return run;
  }

  function run(job: () => Promise<void>) {
    return enqueue(job).catch(show);
  }

  function storeConvMessages(cid: string, list: Message[], sig?: string) {
    messagesByConvRef.current = { ...messagesByConvRef.current, [cid]: list };
    if (sig !== undefined) convSigRef.current[cid] = sig;
    setMessagesByConv(messagesByConvRef.current);
  }

  async function refreshProjectForTeam(tid: string): Promise<ProjectView | null> {
    if (!tid) return null;
    const proj = await getProject(tid);
    setProjectsByTeam((prev) => ({ ...prev, [tid]: proj }));
    setProjectsLoaded((prev) => (prev[tid] ? prev : { ...prev, [tid]: true }));
    return proj;
  }

  async function syncBackgroundData(list: Team[], activeTeamId: string) {
    await Promise.allSettled(list.map(async (tm) => {
      const proj = await getProject(tm.team_id);
      setProjectsByTeam((prev) => ({ ...prev, [tm.team_id]: proj }));
      setProjectsLoaded((prev) => (prev[tm.team_id] ? prev : { ...prev, [tm.team_id]: true }));
    }));

    const tasks: Promise<void>[] = [];
    for (const tm of list) {
      const isSelected = tm.team_id === activeTeamId;
      for (const c of tm.conversations || []) {
        const canHoldCards = !c.readonly && !c.closed && (c.type === "group" || c.type === "manager_dm" || isSelfAvatar(tm, c));
        const hasHistory = (c.last_seq || 0) > 0 || (c.local_unread || 0) > 0 || c.type === "manager_dm" || isSelfAvatar(tm, c);
        if (!canHoldCards && !(isSelected && hasHistory)) continue;
        const sig = convCacheSig(c);
        if (convSigRef.current[c.conversation_id] === sig && messagesByConvRef.current[c.conversation_id]) continue;
        tasks.push(
          loadAllMessages(tm.team_id, c.conversation_id).then((msgs) => {
            storeConvMessages(c.conversation_id, msgs, sig);
          }).catch(() => undefined),
        );
      }
    }
    if (tasks.length) await Promise.allSettled(tasks);
  }

  async function ensureTeamMessages(tm: Team): Promise<Record<string, Message[]>> {
    const tasks: Promise<void>[] = [];
    for (const c of tm.conversations || []) {
      if ((c.last_seq || 0) <= 0 && (c.local_unread || 0) <= 0 && c.type !== "manager_dm" && !isSelfAvatar(tm, c)) continue;
      const sig = convCacheSig(c);
      if (convSigRef.current[c.conversation_id] === sig && messagesByConvRef.current[c.conversation_id]) continue;
      tasks.push(
        loadAllMessages(tm.team_id, c.conversation_id).then((msgs) => {
          storeConvMessages(c.conversation_id, msgs, sig);
        }).catch(() => undefined),
      );
    }
    if (tasks.length) await Promise.allSettled(tasks);
    return messagesByConvRef.current;
  }

  function setStickTo(value: boolean) {
    if (view.current.stick === value) return;
    view.current.stick = value;
    setStick(value);
    if (value) {
      const tid = view.current.teamId;
      const cid = view.current.convId;
      const current = (teamsRef.current.find((item) => item.team_id === tid)?.conversations || [])
        .find((item) => item.conversation_id === cid);
      if (tid && cid && current && unread(current) > 0) {
        void enqueue(async () => {
          if (!view.current.stick || view.current.teamId !== tid || view.current.convId !== cid) return;
          await loadMessages();
        }).catch(show);
      }
    }
  }

  function replaceTeams(next: Team[]) {
    teamsRef.current = next;
    setTeams(next);
  }

  function patchRead(tid: string, cid: string, seq: number) {
    replaceTeams(teamsRef.current.map((team) => team.team_id !== tid ? team : {
      ...team,
      conversations: (team.conversations || []).map((conv) => (
        conv.conversation_id === cid ? { ...conv, read_seq: Math.max(conv.read_seq || 0, seq), local_unread: 0 } : conv
      )),
    }));
  }

  function adopt(tid: string, conv: Conversation) {
    replaceTeams(teamsRef.current.map((team) => {
      if (team.team_id !== tid) return team;
      if ((team.conversations || []).some((item) => item.conversation_id === conv.conversation_id)) return team;
      return { ...team, conversations: (team.conversations || []).concat(conv) };
    }));
  }

  async function loadMessages(clearWait?: () => void, beforeCommit?: () => void) {
    const tid = view.current.teamId;
    const cid = view.current.convId;
    if (!tid || !cid) {
      loadedSeqRef.current = 0;
      setMessages([]);
      clearWait?.();
      return;
    }
    const all = await loadAllMessages(tid, cid);
    const tm = teamsRef.current.find((item) => item.team_id === tid);
    const cv = (tm?.conversations || []).find((item) => item.conversation_id === cid);
    beforeCommit?.();
    storeConvMessages(cid, all, cv ? convCacheSig(cv) : undefined);
    if (view.current.teamId !== tid || view.current.convId !== cid) return;
    const last = [...all].reverse().find((item) => item.seq > 0);
    loadedSeqRef.current = last ? last.seq : 0;
    setMessages(all);
    clearWait?.();
    const needHub = !!(last && last.seq > (cv?.read_seq || 0));
    const needLocal = (cv?.local_unread || 0) > 0;
    if (view.current.stick && (needHub || needLocal)) {
      const seq = needHub && last ? last.seq : 0;
      const saved = await markRead(tid, cid, seq);
      patchRead(tid, cid, saved.seq || seq);
    }
  }

  function jumpTo(seq: number) {
    setStickTo(false);
    setJump({ seq, n: Date.now() });
  }

  async function showConv(tid: string, cid: string, jumpSeq?: number) {
    const changed = view.current.teamId !== tid || view.current.convId !== cid;
    view.current.teamId = tid;
    view.current.convId = cid;
    view.current.stick = true;
    setStick(true);
    setJump(null);
    setTeamId(tid);
    setConvId(cid);
    if (changed) setRailOn(false);
    composer.current?.hideMentions();
    if (changed) {
      loadedSeqRef.current = 0;
      setMessages([]);
      setNavWait(true);
    }
    try {
      await loadMessages(changed ? () => setNavWait(false) : undefined);
    } finally {
      if (changed) setNavWait(false);
    }
    if (jumpSeq !== undefined) jumpTo(jumpSeq);
  }

  function selectTeam(tid: string) {
    const target = tid || teamsRef.current[0]?.team_id || "";
    const teamChanged = view.current.teamId !== target;
    view.current.teamId = target;
    view.current.convId = "";
    view.current.stick = true;
    loadedSeqRef.current = 0;
    setTeamId(target);
    setConvId("");
    setMessages([]);
    setStick(true);
    setJump(null);
    setRailOn(false);
    setMainTab("todos");
    if (teamChanged) setProjectVersion(0);
    composer.current?.hideMentions();
    setError("");
    void syncBackgroundData(teamsRef.current, target);
  }

  function backToChatList() {
    view.current.convId = "";
    loadedSeqRef.current = 0;
    setConvId("");
    setMessages([]);
    setJump(null);
    setRailOn(false);
    composer.current?.hideMentions();
  }

  async function refreshState(reload: boolean) {
    const data = await getState();
    const next = (data.teams || []).map(normalizeTeam);
    setHubs(data.hubs || []);
    let tid = view.current.teamId;
    let cid = view.current.convId;
    if (!next.some((team) => team.team_id === tid)) {
      tid = next[0]?.team_id || "";
      cid = "";
      setMainTab("todos");
      setProjectVersion(0);
    }
    const currentTeam = next.find((item) => item.team_id === tid) || null;
    if (currentTeam && cid && !(currentTeam.conversations || []).some((conv) => conv.conversation_id === cid)) {
      cid = "";
    }
    const changed = cid !== view.current.convId || tid !== view.current.teamId;
    view.current.teamId = tid;
    view.current.convId = cid;
    if (changed) {
      loadedSeqRef.current = 0;
      view.current.stick = true;
      setStick(true);
      setJump(null);
      setRailOn(false);
    }
    replaceTeams(next);
    setTeamId(tid);
    setConvId(cid);
    setRevision((value) => value + 1);
    void syncBackgroundData(next, tid);
    if (changed) {
      loadedSeqRef.current = 0;
      setMessages([]);
      if (cid) setNavWait(true);
    }
    try {
      const active = (currentTeam?.conversations || []).find((conv) => conv.conversation_id === cid);
      const needSyncActive = Boolean(
        active && ((active.local_unread || 0) > 0 || (active.last_seq || 0) > loadedSeqRef.current),
      );
      if (cid && (reload || changed || needSyncActive)) {
        await loadMessages(changed ? () => setNavWait(false) : undefined);
      } else if (!cid) {
        loadedSeqRef.current = 0;
        setMessages([]);
      }
    } finally {
      if (changed && cid) setNavWait(false);
    }
  }

  refreshRef.current = refreshState;

  useEffect(() => {
    let es: EventSource | null = null;
    let timer = 0;
    let stop = false;
    let connectedOnce = false;
    const listen = () => {
      es = new EventSource("/ui/stream");
      es.onopen = () => {
        if (connectedOnce) void enqueue(() => refreshRef.current(true)).catch(show);
        connectedOnce = true;
      };
      es.addEventListener("state", (ev) => {
        let data: { reason?: string } = {};
        try { data = JSON.parse((ev as MessageEvent).data) as { reason?: string }; } catch { data = {}; }
        const note = reasonText(data.reason, tRef.current);
        void enqueue(async () => {
          await refreshRef.current(false);
          if (note) setError(note);
        }).catch(show);
      });
      es.addEventListener("message", (ev) => {
        let data: { conversation_id?: string } = {};
        try { data = JSON.parse((ev as MessageEvent).data) as { conversation_id?: string }; } catch { data = {}; }
        if (data.conversation_id) delete convSigRef.current[data.conversation_id];
        void enqueue(() => refreshRef.current(data.conversation_id === view.current.convId)).catch(show);
      });
      es.onerror = () => {
        es?.close();
        if (!stop) timer = window.setTimeout(listen, 2000);
      };
    };
    void enqueue(async () => {
      try { await refreshRef.current(true); } finally { if (!stop) listen(); }
    }).catch(show).finally(() => { if (!stop) setBoot(false); });
    return () => {
      stop = true;
      window.clearTimeout(timer);
      es?.close();
    };
  }, []);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.isComposing) return;
      if (confirmOpen) {
        if (confirmBusy) return;
        pending.current = null;
        setConfirmOpen(false);
        return;
      }
      if (guide) {
        setGuide(null);
        return;
      }
      if (boardRef.current?.leavePicker()) return;
      if (teamsSheetRef.current?.leavePop()) return;
      if (boardRef.current?.leaveRename()) return;
      if (sheet) {
        setSheet(null);
        return;
      }
      if (composer.current?.hideMentions()) return;
      if (railOn) {
        setRailOn(false);
        return;
      }
      if (view.current.convId) {
        backToChatList();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirmOpen, confirmBusy, guide, sheet, railOn]);

  function ask(text: string, job: () => Promise<void> | void) {
    pending.current = job;
    setConfirmText(text);
    setConfirmOpen(true);
  }

  function closeConfirm() {
    pending.current = null;
    setConfirmOpen(false);
  }

  function runWithGuide(kind: GuideKind, job: () => void) {
    if (!kind || mutedGuidesRef.current[kind]) {
      job();
      return;
    }
    setGuide({ kind, job });
  }

  function openBoardTab(id: string, tab: MainTab = "members", version = 0) {
    if (id && id !== view.current.teamId) {
      selectTeam(id);
    }
    setMainTab(tab);
    if (version) setProjectVersion(version);
    if (sheet) setSheet(null);
  }

  function managerDm(tm: Team | null | undefined) {
    return (tm?.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly) || null;
  }

  async function openPeer(tid: string, kind: string, peer: string) {
    setNavWait(true);
    try {
      const tm = teamsRef.current.find((item) => item.team_id === tid);
      if (!tm) return;
      if (kind === "manager") {
        const found = (tm.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly);
        if (!found) throw new Error(tRef.current("err.noManagerConv"));
        await showConv(tm.team_id, found.conversation_id);
        return;
      }
      if ((kind !== "member" && kind !== "avatar") || !peer) return;
      const opened = await openConversation(tm.team_id, kind === "member" ? "member_dm" : "avatar_dm", peer);
      adopt(tm.team_id, opened);
      await showConv(tm.team_id, opened.conversation_id);
    } finally {
      setNavWait(false);
    }
  }

  function applyChatWidth(target: number, opts?: { save?: boolean; snap?: boolean }) {
    const { save = false, snap = false } = opts || {};
    const next = clampChatBounds(target, sideCollapsedRef.current);
    if (snap) {
      window.clearTimeout(chatSnapTimerRef.current);
      setChatSnapping(true);
      chatSnapTimerRef.current = window.setTimeout(() => {
        setChatSnapping(false);
        setLayoutTick((v) => v + 1);
      }, 240);
    }
    setChatLayout(next);
    if (save) {
      chatPreferredRef.current = next.width;
      try {
        window.localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(next.width));
      } catch {
        void 0;
      }
    }
    return next.width;
  }

  function toggleSideCollapsed(next: boolean) {
    if (sideCollapsedRef.current === next) return;
    sideCollapsedRef.current = next;
    setSideCollapsed(next);
    try {
      window.localStorage.setItem(SIDE_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
    } catch {
      void 0;
    }
    applyChatWidth(chatPreferredRef.current, { snap: true });
    window.clearTimeout(sideTickTimerRef.current);
    sideTickTimerRef.current = window.setTimeout(() => setLayoutTick((v) => v + 1), 260);
  }

  useEffect(() => {
    const finishDrag = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      setChatDragging(false);
      document.body.classList.remove("is-resizing");
      setLayoutTick((v) => v + 1);
    };
    const onMove = (ev: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || ev.pointerId !== drag.id) return;
      if (
        (ev.buttons & 1) === 0
        || ev.clientX < 0
        || ev.clientX > window.innerWidth
        || ev.clientY < 0
        || ev.clientY > window.innerHeight
      ) {
        finishDrag();
        return;
      }
      applyChatWidth(drag.startW + (drag.startX - ev.clientX), { save: true });
    };
    const onEnd = (ev: PointerEvent) => {
      if (dragRef.current && ev.pointerId === dragRef.current.id) finishDrag();
    };
    const onResize = () => {
      setChatLayout(clampChatBounds(chatPreferredRef.current, sideCollapsedRef.current));
      setLayoutTick((v) => v + 1);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    document.documentElement.addEventListener("mouseleave", finishDrag);
    document.documentElement.addEventListener("pointerleave", finishDrag);
    window.addEventListener("blur", finishDrag);
    window.addEventListener("resize", onResize);
    return () => {
      window.clearTimeout(chatSnapTimerRef.current);
      window.clearTimeout(sideTickTimerRef.current);
      document.body.classList.remove("is-resizing");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      document.documentElement.removeEventListener("mouseleave", finishDrag);
      document.documentElement.removeEventListener("pointerleave", finishDrag);
      window.removeEventListener("blur", finishDrag);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const team = teams.find((item) => item.team_id === teamId) || null;
  const conv = (team?.conversations || []).find((item) => item.conversation_id === convId) || null;
  const currentProject = team ? projectsByTeam[team.team_id] : undefined;
  const currentPlanLoaded = Boolean(team && projectsLoaded[team.team_id]);
  const feedWait = navWait || (boot && Boolean(convId) && messages.length === 0);
  let otherTeamsBadge: "" | "live" | "ro" = "";
  if (sideCollapsed) {
    for (const tm of teams) {
      if (tm.team_id === teamId) continue;
      const proj = projectsByTeam[tm.team_id];
      const loaded = Boolean(projectsLoaded[tm.team_id]);
      if (teamActionCount(tm, hubs, proj, loaded, messagesByConv, t) > 0) {
        otherTeamsBadge = "live";
        break;
      }
      const { live, ro } = teamChatUnread(tm, hubs, convId);
      if (live > 0) {
        otherTeamsBadge = "live";
        break;
      }
      if (ro > 0) otherTeamsBadge = "ro";
    }
  }
  const chatDockStyle = { "--chat-w": `${chatLayout.width}px` } as CSSProperties;

  return (
    <>
      <ErrorBar text={error} onClose={() => setError("")} />
      <Tooltip />
      <div className="app" inert={Boolean(sheet) || confirmOpen || Boolean(guide)}>
        <Sidebar
          teams={teams}
          hubs={hubs}
          teamId={teamId}
          convId={convId}
          teamsOn={Boolean(sheet)}
          collapsed={sideCollapsed}
          projectsByTeam={projectsByTeam}
          projectsLoaded={projectsLoaded}
          messagesByConv={messagesByConv}
          onSelectTeam={selectTeam}
          onTeams={() => setSheet({ key: Date.now() })}
          onCollapse={() => toggleSideCollapsed(true)}
        />
        <BoardPane
          ref={boardRef}
          team={team}
          hubs={hubs}
          tab={mainTab}
          projectVersion={projectVersion}
          revision={revision}
          project={currentProject}
          projectLoaded={currentPlanLoaded}
          messagesByConv={messagesByConv}
          sideCollapsed={sideCollapsed}
          otherTeamsBadge={otherTeamsBadge}
          layoutTick={layoutTick}
          onExpandSide={() => toggleSideCollapsed(false)}
          onOpenJoin={() => setSheet({ key: Date.now(), tab: "join" })}
          onTab={(nextTab) => {
            setMainTab(nextTab);
            if (nextTab !== "project") setProjectVersion(0);
          }}
          onGuideAction={runWithGuide}
          onOpenConv={(tid, cid, seq) => {
            void run(async () => {
              setError("");
              await showConv(tid, cid, seq);
            });
          }}
          onEnsureTeamMessages={ensureTeamMessages}
          onRefreshProject={refreshProjectForTeam}
          onError={show}
          onAvatar={(tid, enabled, dir) => enqueue(async () => {
            await setAvatar(tid, enabled, dir);
            setError("");
            await refreshState(false);
          })}
          onManager={(tid, enabled, dir) => enqueue(async () => {
            await setManager(tid, enabled, dir);
            setError("");
            await refreshState(false);
          })}
          onTest={(tid) => run(async () => {
            const current = teamsRef.current.find((item) => item.team_id === tid);
            if (!current) return;
            if (isAdmin(current, hubs)) {
              await testManager(tid);
              const dm = managerDm(current);
              if (dm) await showConv(tid, dm.conversation_id);
              return;
            }
            const sent = await testAvatar(tid);
            await showConv(tid, sent.conversation_id);
          })}
          onDm={(tid, peer) => enqueue(async () => {
            setError("");
            await openPeer(tid, "member", peer);
          })}
          onInvite={(tid, name) => enqueue(async () => {
            const saved = await inviteMember(tid, name);
            setError("");
            await refreshState(false);
            return saved;
          })}
          onRemoveInvite={(tid, inviteId, name) => ask(t("ask.removeInvite", { name }), async () => {
            await removeInvite(tid, inviteId);
            setError("");
            await refreshState(false);
          })}
          onLogin={(tid, userId) => enqueue(() => loginLink(tid, userId).then((saved) => saved.url))}
          onRename={(tid, userId, name) => enqueue(async () => {
            await renameMember(tid, userId, name);
            setError("");
            await refreshState(false);
          })}
          onRemove={(tid, userId, name) => ask(t("ask.removeMember", { name }), async () => {
            await removeMember(tid, userId);
            setError("");
            await refreshState(false);
          })}
          onLeave={(tid) => ask(t("ask.leaveTeam"), async () => {
            await leaveTeam(tid);
            setError("");
            await refreshState(true);
          })}
          onUnregister={(tid) => ask(t("ask.unregister"), async () => {
            await unregisterTeam(tid);
            setError("");
            await refreshState(true);
          })}
          onDelete={(tid) => {
            const current = teamsRef.current.find((item) => item.team_id === tid);
            const path = current ? `${teamPath(current, hubs)}/${current.name || current.team_id}` : t("ask.thisTeam");
            ask(t("ask.deleteTeam", { path }), async () => {
              await deleteTeam(tid);
              setError("");
              await refreshState(true);
            });
          }}
        />
        <div
          className={`pane-resizer${chatDragging ? " is-dragging" : ""}`}
          id="chatResize"
          role="slider"
          aria-orientation="horizontal"
          aria-label={t("chat.resizeLabel")}
          aria-valuemin={chatLayout.min}
          aria-valuemax={chatLayout.max}
          aria-valuenow={chatLayout.width}
          data-tip={t("chat.resizeTip")}
          data-tip-cursor=""
          tabIndex={0}
          hidden={!team}
          onPointerDown={(ev) => {
            if (ev.button !== 0 || !team) return;
            ev.preventDefault();
            // 不启用 setPointerCapture，确保光标按住移出网页视口时能立即触发离开边界并自动结束拖拽。
            const pane = document.getElementById("mainPane");
            dragRef.current = {
              id: ev.pointerId,
              startX: ev.clientX,
              startW: pane ? pane.getBoundingClientRect().width : chatLayout.width,
            };
            setChatDragging(true);
            document.body.classList.add("is-resizing");
          }}
          onDoubleClick={() => {
            if (!team) return;
            applyChatWidth(CHAT_DEFAULT_W, { save: true, snap: true });
          }}
          onKeyDown={(ev) => {
            if (!team) return;
            if (ev.key === "ArrowLeft") {
              ev.preventDefault();
              applyChatWidth(chatLayout.width + 24, { save: true });
            } else if (ev.key === "ArrowRight") {
              ev.preventDefault();
              applyChatWidth(chatLayout.width - 24, { save: true });
            } else if (ev.key === "Home" || ev.key === "Enter") {
              ev.preventDefault();
              applyChatWidth(CHAT_DEFAULT_W, { save: true, snap: true });
            }
          }}
        >
          <span className="pane-resizer-grip" aria-hidden="true" />
        </div>
        <ChatDock
          teams={teams}
          hubs={hubs}
          team={team}
          conv={conv}
          messages={messages}
          messagesByConv={messagesByConv}
          stick={stick}
          jump={jump}
          plan={currentProject?.plan ?? null}
          planLoaded={currentPlanLoaded}
          feedWait={feedWait}
          railOn={railOn}
          composerRef={composer}
          style={chatDockStyle}
          snapping={chatSnapping}
          onBackToList={backToChatList}
          onOpenConv={(tid, cid) => {
            void run(async () => {
              setError("");
              await showConv(tid, cid);
            });
          }}
          onToggleRail={() => setRailOn((prev) => !prev)}
          onCloseRail={() => setRailOn(false)}
          onMembers={() => { if (team) openBoardTab(team.team_id, "members"); }}
          onSettings={() => { if (team) openBoardTab(team.team_id, "team"); }}
          onPlan={(version) => { if (team) openBoardTab(team.team_id, "project", version); }}
          onConfirm={(draftId, seq) => {
            if (!team) return Promise.resolve();
            const tid = team.team_id;
            const cid = view.current.convId;
            return run(async () => {
              await confirmPlan(tid, draftId);
              if (cid && seq) boardRef.current?.animateFinish(`pending:${tid}:${cid}:${seq}`);
              setError("");
              await refreshState(true);
            });
          }}
          onRetry={(messageId) => {
            if (!team) return Promise.resolve();
            const tid = team.team_id;
            const cid = view.current.convId;
            return run(async () => {
              await retryManager(tid, messageId);
              delete convSigRef.current[cid];
              setError("");
              if (view.current.convId === cid) {
                view.current.stick = true;
                setStick(true);
                await loadMessages();
              }
            });
          }}
          onPeer={(kind, peer) => {
            if (!team) return;
            void run(async () => {
              setError("");
              await openPeer(team.team_id, kind, peer);
            });
          }}
          onAnswer={(cardId: string, seq: number, answers: AnswerItem[]) => {
            const tid = view.current.teamId;
            const cid = view.current.convId;
            return enqueue(async () => {
              await answerCard(tid, cid, cardId, answers);
              delete convSigRef.current[cid];
              setError("");
              const triggerAnim = () => {
                if (cid && seq) boardRef.current?.animateFinish(`pending:${tid}:${cid}:${seq}`);
              };
              if (view.current.convId === cid) {
                view.current.stick = true;
                setStick(true);
                await loadMessages(undefined, triggerAnim);
              } else {
                triggerAnim();
              }
            });
          }}
          onSend={(text, files) => {
            const tid = view.current.teamId;
            const cid = view.current.convId;
            return enqueue(async () => {
              const currentTeam = teamsRef.current.find((item) => item.team_id === tid);
              const currentConv = (currentTeam?.conversations || []).find((item) => item.conversation_id === cid);
              if (!currentTeam || !currentConv) throw new Error(tRef.current("feed.pickConv"));
              for (const file of files) {
                if (file.size > FILE_LIMIT) throw new Error(tRef.current("err.fileTooLarge"));
              }
              if (!text.trim() && !files.length) throw new Error(tRef.current("err.missingContent"));
              const fileIds: string[] = [];
              for (const file of files) fileIds.push(await uploadFile(tid, cid, file));
              await sendMessage(tid, cid, text, mentionsIn(text, currentTeam, currentConv), fileIds);
              delete convSigRef.current[cid];
              setError("");
              if (view.current.convId === cid) {
                view.current.stick = true;
                setStick(true);
                try {
                  await loadMessages();
                } catch (err) {
                  show(err);
                }
              }
            });
          }}
          onStick={setStickTo}
          onJump={jumpTo}
          onError={show}
        />
      </div>
      <Mask open={!!sheet} id="overlay" label={t("common.closeDialog")} onBackdrop={() => setSheet(null)}>
        <div
          className="dlg mid"
          id="sheet"
          inert={confirmOpen || Boolean(guide)}
          role="dialog"
          aria-modal="true"
          aria-labelledby={sheet ? "teamsTitle" : undefined}
          aria-label={sheet ? undefined : t("common.dialog")}
        >
          {sheet ? (
            <TeamsSheet
              key={sheet.key}
              ref={teamsSheetRef}
              hubs={hubs}
              teams={teams}
              initialTab={sheet.tab}
              initialHubId={sheet.hubId}
              onClose={() => setSheet(null)}
              onBind={(url) => enqueue(async () => {
                const claimed = await bindHub(url);
                setError("");
                await refreshState(true);
                return claimed.hub_id;
              })}
              onJoin={(url) => enqueue(async () => {
                const joined = await joinTeam(url);
                view.current.teamId = joined.team_id;
                view.current.convId = "";
                view.current.stick = true;
                setStick(true);
                setMainTab("todos");
                setProjectVersion(0);
                setError("");
                await refreshState(true);
                setSheet(null);
              })}
              onCreate={async (hubId, name, utcOffset, language) => {
                try {
                  await enqueue(async () => {
                    const created = await createTeam(hubId, name, utcOffset, language);
                    setError("");
                    setMainTab("todos");
                    setProjectVersion(0);
                    await refreshState(true);
                    setSheet(null);
                    const createdTeam = teamsRef.current.find((item) => item.team_id === created.team_id);
                    const dm = managerDm(createdTeam);
                    if (dm) await showConv(created.team_id, dm.conversation_id);
                    else selectTeam(created.team_id);
                  });
                } catch (err) {
                  show(err);
                  throw err;
                }
              }}
              onOpen={async (tid) => {
                setSheet(null);
                selectTeam(tid);
              }}
            />
          ) : null}
        </div>
      </Mask>
      <Mask open={confirmOpen} id="confirm" label={t("common.closeConfirm")} onBackdrop={() => { if (!confirmBusy) closeConfirm(); }}>
        <Confirm
          text={confirmText}
          busy={confirmBusy}
          onNo={() => { if (!confirmBusy) closeConfirm(); }}
          onYes={() => {
            const job = pending.current;
            if (!job || confirmBusy) return;
            pending.current = null;
            setConfirmBusy(true);
            void enqueue(async () => { await job(); }).catch(show).finally(() => {
              setConfirmBusy(false);
              setConfirmOpen(false);
            });
          }}
        />
      </Mask>
      <Mask open={Boolean(guide)} id="guide" label={t("common.closeGuide")} onBackdrop={() => setGuide(null)}>
        <GuideModal
          kind={guide?.kind || null}
          onOk={(mute) => {
            const active = guide;
            if (active && mute) {
              mutedGuidesRef.current = { ...mutedGuidesRef.current, [active.kind]: true };
              saveMutedGuides(mutedGuidesRef.current);
            }
            setGuide(null);
            active?.job();
          }}
        />
      </Mask>
    </>
  );
}
