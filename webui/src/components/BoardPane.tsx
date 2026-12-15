import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { offsetLabel } from "../../../shared/time";
import { downloadUrl, fileUrl, requestTodoBrief } from "../api";
import {
  agentText,
  findTodoSubmission,
  fmtDue,
  hubText,
  isActionableTodo,
  isAdmin,
  isLate,
  lamp,
  latestDraftVersion,
  modeLabel,
  nameIssue,
  remainText,
  stampText,
  teamPath,
  teamPendingItems,
  todoOwnerName,
  type BoardPendingItem,
  type GuideKind,
} from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { Conversation, HubInfo, Message, ProjectView, Team, Todo } from "../types";
import { ActIcon, Spin, useDelayed, Wait } from "../wait";
import { CopyButton } from "./CopyButton";
import { DriveTab } from "./DriveTab";
import { Liquid } from "./Liquid";
import { Picker } from "./Picker";
import { ProjectTab } from "./ProjectTab";
import { Switch } from "./Switch";

export type MainTab = "todos" | "members" | "project" | "drive" | "team";

export type BoardHandle = {
  leavePicker: () => boolean;
  leaveRename: () => boolean;
  animateFinish: (entryKey: string) => void;
};

type CompletingEntry = {
  key: string;
  title: string;
  sub: string;
  height: number;
  vanishing: boolean;
};

function wakeWhen(value?: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value || "");
  if (!match) return value || "";
  return `${Number(match[2])}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
}

function memberNameErr(team: Team, raw: string, t: TranslateFn, exceptId = ""): string {
  const next = raw.trim();
  if (!next) return "";
  const issue = nameIssue(next, t);
  if (issue) return issue;
  if ((team.members || []).some((member) => member.user_id !== exceptId && member.display_name.trim() === next)) {
    return t("err.duplicateMember");
  }
  if ((team.invites || []).some((inv) => inv.invite_id !== exceptId && inv.display_name.trim() === next)) {
    return exceptId ? t("err.duplicateMember") : t("err.duplicateInvite");
  }
  return "";
}

function resolveTodoFileName(
  team: Team,
  fileId: string,
  messagesByConv: Record<string, Message[]>,
): string {
  for (const conv of team.conversations || []) {
    for (const msg of messagesByConv[conv.conversation_id] || []) {
      for (const file of msg.files || []) {
        if (file.file_id === fileId && file.name) return file.name;
      }
    }
  }
  return fileId;
}

function TodoFileChip({
  teamId,
  fileId,
  name,
  onError,
}: {
  teamId: string;
  fileId: string;
  name: string;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const spin = useDelayed(busy);
  const action = done ? t("common.downloaded") : t("common.download");
  const icon = done ? "check" : spin ? "circle-notch spin" : "download-simple";
  const label = t("common.actionOf", { action, name });
  return (
    <button
      type="button"
      className={`todo-file-chip${done ? " did" : ""}`}
      aria-label={label}
      data-tip={label}
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={() => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        downloadUrl(fileUrl(teamId, fileId), name).then(() => {
          setBusy(false);
          setDone(true);
          window.setTimeout(() => {
            setDone(false);
            lock.current = false;
          }, 1000);
        }).catch((err: unknown) => {
          setBusy(false);
          lock.current = false;
          onError(err);
        });
      }}
    >
      <i className={`ph ph-${icon}`} aria-hidden="true" />
      <span>{name}</span>
    </button>
  );
}

function TodoStatusIcon({ todo, late }: { todo: Todo; late: boolean }) {
  if (todo.status === "done") {
    return <span className="st-ic done"><i className="ph-fill ph-check-circle" aria-hidden="true" /></span>;
  }
  if (todo.status === "cancelled") {
    return <span className="st-ic"><i className="ph ph-minus-circle" aria-hidden="true" /></span>;
  }
  if (todo.status === "rejected") {
    return <span className="st-ic rejected"><i className="ph ph-arrow-counter-clockwise" aria-hidden="true" /></span>;
  }
  if (late) {
    return <span className="st-ic late"><i className="ph-fill ph-warning-circle" aria-hidden="true" /></span>;
  }
  return <span className="st-ic"><i className="ph ph-circle" aria-hidden="true" /></span>;
}

export const BoardPane = forwardRef<BoardHandle, {
  team: Team | null;
  hubs: HubInfo[];
  tab: MainTab;
  projectVersion: number;
  revision: number;
  project: ProjectView | undefined;
  projectLoaded: boolean;
  messagesByConv: Record<string, Message[]>;
  sideCollapsed: boolean;
  otherTeamsBadge: "" | "live" | "ro";
  layoutTick: number;
  onExpandSide: () => void;
  onOpenJoin: () => void;
  onTab: (tab: MainTab) => void;
  onGuideAction: (kind: GuideKind, job: () => void) => void;
  onOpenConv: (teamId: string, convId: string, seq?: number) => void;
  onEnsureTeamMessages: (team: Team) => Promise<Record<string, Message[]>>;
  onRefreshProject: (teamId: string) => Promise<ProjectView | null>;
  onAvatar: (teamId: string, enabled: boolean, dir: string) => Promise<void>;
  onManager: (teamId: string, enabled: boolean, dir: string) => Promise<void>;
  onTest: (teamId: string) => Promise<unknown>;
  onDm: (teamId: string, peer: string) => Promise<unknown>;
  onLeave: (teamId: string) => void;
  onUnregister: (teamId: string) => void;
  onDelete: (teamId: string) => void;
  onInvite: (teamId: string, name: string) => Promise<{ invite_id: string; url: string }>;
  onRemoveInvite: (teamId: string, inviteId: string, name: string) => void;
  onLogin: (teamId: string, userId: string) => Promise<string>;
  onRename: (teamId: string, userId: string, name: string) => Promise<void>;
  onRemove: (teamId: string, userId: string, name: string) => void;
  onError: (err: unknown) => void;
}>(function BoardPane({
  team,
  hubs,
  tab,
  projectVersion,
  revision,
  project,
  projectLoaded,
  messagesByConv,
  sideCollapsed,
  otherTeamsBadge,
  layoutTick,
  onExpandSide,
  onOpenJoin,
  onTab,
  onGuideAction,
  onOpenConv,
  onEnsureTeamMessages,
  onRefreshProject,
  onAvatar,
  onManager,
  onTest,
  onDm,
  onLeave,
  onUnregister,
  onDelete,
  onInvite,
  onRemoveInvite,
  onLogin,
  onRename,
  onRemove,
  onError,
}, ref) {
  const { locale, t } = useI18n();
  const [boardScope, setBoardScope] = useState<"mine" | "all">("mine");
  const [boardShowDone, setBoardShowDone] = useState(false);
  const [boardOpen, setBoardOpen] = useState<Record<string, boolean>>({});
  const [doneBumped, setDoneBumped] = useState(false);
  const [completing, setCompleting] = useState<CompletingEntry[]>([]);
  const [queuedBriefs, setQueuedBriefs] = useState<Record<string, number>>({});
  const [doneBriefs, setDoneBriefs] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState("");
  const [picker, setPicker] = useState(false);
  const [dir, setDir] = useState("");
  const [pending, setPending] = useState("");
  const [inviteDraft, setInviteDraft] = useState("");
  const [inviteErr, setInviteErr] = useState("");
  const [inviteLink, setInviteLink] = useState<{ inviteId: string; name: string; url: string } | null>(null);
  const [renameId, setRenameId] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [renameErr, setRenameErr] = useState("");
  const [relog, setRelog] = useState<{ userId: string; name: string; url: string } | null>(null);

  const lock = useRef(false);
  const copyTimer = useRef(0);
  const bumpTimer = useRef(0);
  const finishTimers = useRef<number[]>([]);
  const queuedRef = useRef<Record<string, number>>({});
  const doneTimers = useRef<Record<string, number>>({});
  const prevStatusRef = useRef<string | undefined>(undefined);
  const rowMetaRef = useRef<Record<string, { title: string; sub: string }>>({});
  const prevTodoActiveRef = useRef<Record<string, { title: string; sub: string }>>({});
  const todoInitTeamRef = useRef("");
  const tabsRef = useRef<HTMLDivElement>(null);
  const inkRef = useRef<HTMLElement>(null);
  const inkPrevRef = useRef<{ teamId: string; locale: string; tab: MainTab } | null>(null);
  const report = useRef(onError);
  report.current = onError;

  const admin = team ? isAdmin(team, hubs) : false;
  const hub = team ? hubs.find((item) => item.hub_id === team.hub_id) : undefined;
  const cloud = hub?.mode === "cloud";
  const agent = team ? (admin ? team.manager : team.avatar) : undefined;
  const myAgentOn = Boolean(agent?.enabled);

  useEffect(() => () => {
    window.clearTimeout(copyTimer.current);
    window.clearTimeout(bumpTimer.current);
    finishTimers.current.forEach((id) => window.clearTimeout(id));
    Object.values(doneTimers.current).forEach((timer) => window.clearTimeout(timer));
    doneTimers.current = {};
  }, []);

  useEffect(() => {
    setDir(agent?.dir || "");
  }, [team?.team_id, agent?.dir]);

  useEffect(() => {
    setBoardScope("mine");
    setBoardShowDone(false);
    setPicker(false);
    setInviteDraft("");
    setInviteErr("");
    setInviteLink(null);
    setRenameId("");
    setRenameDraft("");
    setRenameErr("");
    setRelog(null);
    setCompleting([]);
    prevTodoActiveRef.current = {};
    todoInitTeamRef.current = "";
    queuedRef.current = {};
    setQueuedBriefs({});
    Object.values(doneTimers.current).forEach((timer) => window.clearTimeout(timer));
    doneTimers.current = {};
    setDoneBriefs({});
    prevStatusRef.current = agent?.status;
  }, [team?.team_id]);

  useEffect(() => {
    setPicker(false);
  }, [tab]);

  useEffect(() => {
    if (!team) return;
    if (inviteDraft) setInviteErr(memberNameErr(team, inviteDraft, t));
    if (renameId) setRenameErr(memberNameErr(team, renameDraft, t, renameId));
    setInviteLink((prev) => (
      prev && prev.inviteId && !(team.invites || []).some((item) => item.invite_id === prev.inviteId) ? null : prev
    ));
  }, [team?.members, team?.invites, locale]);

  function placeBoardTabInk(instant: boolean) {
    const nav = tabsRef.current;
    const ink = inkRef.current;
    const btn = nav?.querySelector<HTMLElement>(".board-tab.on");
    if (!nav || !ink || !btn) return;
    const x = btn.offsetLeft;
    const w = btn.offsetWidth;
    if (instant) {
      ink.getAnimations().forEach((anim) => anim.cancel());
      ink.style.transform = `translateX(${x}px)`;
      ink.style.width = `${w}px`;
      return;
    }
    const cur = getComputedStyle(ink);
    const fromX = cur.transform && cur.transform !== "none" ? new DOMMatrix(cur.transform).m41 || 0 : 0;
    const fromW = parseFloat(cur.width) || w;
    if (Math.abs(fromX - x) < 1 && Math.abs(fromW - w) < 1) return;
    ink.getAnimations().forEach((anim) => anim.cancel());
    const right = x >= fromX;
    const span = right ? x + w - fromX : fromX + fromW - x;
    const hold = right ? fromX : x;
    ink.animate(
      [
        { transform: `translateX(${fromX}px) scaleY(1)`, width: `${fromW}px` },
        { transform: `translateX(${hold}px) scaleY(0.85)`, width: `${span}px`, offset: 0.36 },
        { transform: `translateX(${x}px) scaleY(1)`, width: `${w}px` },
      ],
      { duration: 480, easing: "cubic-bezier(0.22, 1.18, 0.36, 1)", fill: "forwards" },
    );
  }

  useLayoutEffect(() => {
    if (!team) {
      inkPrevRef.current = null;
      return;
    }
    const prev = inkPrevRef.current;
    const animate = Boolean(prev && prev.teamId === team.team_id && prev.locale === locale && prev.tab !== tab);
    placeBoardTabInk(!animate);
    inkPrevRef.current = { teamId: team.team_id, locale, tab };
  }, [team?.team_id, tab, locale, sideCollapsed, layoutTick]);

  useEffect(() => {
    let stop = false;
    document.fonts?.ready?.then(() => {
      if (!stop) placeBoardTabInk(true);
    }).catch(() => undefined);
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    if (!team) return;
    const prevStatus = prevStatusRef.current;
    prevStatusRef.current = agent?.status;
    if (!myAgentOn || agent?.status === "error") {
      if (Object.keys(queuedRef.current).length) {
        queuedRef.current = {};
        setQueuedBriefs({});
      }
      return;
    }
    if (prevStatus === "running" && agent?.status === "idle" && Object.keys(queuedRef.current).length) {
      let stop = false;
      onRefreshProject(team.team_id).then((proj) => {
        if (stop || !proj || !Object.keys(queuedRef.current).length) return;
        const briefs = proj.local_briefs || {};
        const newlyDone: string[] = [];
        for (const [id, prevVer] of Object.entries(queuedRef.current)) {
          if ((briefs[id]?.version || 0) > prevVer) newlyDone.push(id);
        }
        queuedRef.current = {};
        setQueuedBriefs({});
        if (newlyDone.length) {
          setDoneBriefs((prev) => {
            const next = { ...prev };
            for (const id of newlyDone) next[id] = true;
            return next;
          });
          for (const id of newlyDone) {
            if (doneTimers.current[id]) window.clearTimeout(doneTimers.current[id]);
            doneTimers.current[id] = window.setTimeout(() => {
              delete doneTimers.current[id];
              setDoneBriefs((prev) => {
                if (!prev[id]) return prev;
                const next = { ...prev };
                delete next[id];
                return next;
              });
            }, 1400);
          }
        }
      }).catch(() => {
        if (!stop) {
          queuedRef.current = {};
          setQueuedBriefs({});
        }
      });
      return () => { stop = true; };
    }
  }, [team?.team_id, myAgentOn, agent?.status]);

  useEffect(() => {
    const briefs = project?.local_briefs || {};
    const pendingPrev = queuedRef.current;
    if (!Object.keys(pendingPrev).length) return;
    const stillQueued: Record<string, number> = {};
    const newlyDone: string[] = [];
    for (const [id, prevVer] of Object.entries(pendingPrev)) {
      if ((briefs[id]?.version || 0) > prevVer) newlyDone.push(id);
      else stillQueued[id] = prevVer;
    }
    if (!newlyDone.length) return;
    queuedRef.current = stillQueued;
    setQueuedBriefs(stillQueued);
    setDoneBriefs((prev) => {
      const next = { ...prev };
      for (const id of newlyDone) next[id] = true;
      return next;
    });
    for (const id of newlyDone) {
      if (doneTimers.current[id]) window.clearTimeout(doneTimers.current[id]);
      doneTimers.current[id] = window.setTimeout(() => {
        delete doneTimers.current[id];
        setDoneBriefs((prev) => {
          if (!prev[id]) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }, 1400);
    }
  }, [project?.local_briefs]);

  function startCompleting(entryKey: string, fallbackMeta?: { title: string; sub: string }) {
    if (tab !== "todos") return;
    const meta = rowMetaRef.current[entryKey] || fallbackMeta;
    if (!meta) return;
    const selector = `[data-entry-key="${CSS.escape(entryKey)}"]`;
    const node = document.getElementById("boardBody")?.querySelector<HTMLElement>(selector);
    if (!node && !fallbackMeta) return;
    const h = node?.getBoundingClientRect().height || 64;
    setCompleting((prev) => (
      prev.some((item) => item.key === entryKey)
        ? prev
        : prev.concat({ key: entryKey, title: meta.title, sub: meta.sub, height: h, vanishing: false })
    ));
    const t1 = window.setTimeout(() => {
      setCompleting((prev) => prev.map((item) => (item.key === entryKey ? { ...item, vanishing: true } : item)));
    }, 820);
    const t2 = window.setTimeout(() => {
      setCompleting((prev) => prev.filter((item) => item.key !== entryKey));
      setBoardOpen((prev) => {
        if (!prev[entryKey]) return prev;
        const next = { ...prev };
        delete next[entryKey];
        return next;
      });
      setDoneBumped(true);
      window.clearTimeout(bumpTimer.current);
      bumpTimer.current = window.setTimeout(() => setDoneBumped(false), 700);
    }, 1440);
    finishTimers.current.push(t1, t2);
  }

  useEffect(() => {
    if (!team || !projectLoaded) return;
    const todos = project?.progress?.todos || [];
    const curActive: Record<string, { title: string; sub: string }> = {};
    for (const todo of todos) {
      if (todo.status === "done" || todo.status === "cancelled") continue;
      if (boardScope === "all" || isActionableTodo(team, hubs, todo)) {
        const key = `${team.team_id}:${todo.id}`;
        const timeBase = fmtDue(todo.due_at, team.utc_offset, t);
        const remain = remainText(todo.due_at, team.utc_offset, t);
        const sub = timeBase ? (remain ? `${timeBase} · ${remain}` : timeBase) : t("board.now");
        curActive[key] = { title: todo.title, sub };
      }
    }
    if (todoInitTeamRef.current === team.team_id && tab === "todos" && !boardShowDone) {
      for (const todo of todos) {
        if (todo.status !== "done") continue;
        const key = `${team.team_id}:${todo.id}`;
        const wasActive = prevTodoActiveRef.current[key];
        if (wasActive) startCompleting(key, wasActive);
      }
    }
    prevTodoActiveRef.current = curActive;
    todoInitTeamRef.current = team.team_id;
  }, [team?.team_id, projectLoaded, project?.progress?.todos, boardScope, boardShowDone, tab]);

  useImperativeHandle(ref, () => ({
    leavePicker: () => {
      if (!picker) return false;
      setPicker(false);
      return true;
    },
    leaveRename: () => {
      if (!renameId || tab !== "members") return false;
      setRenameId("");
      setRenameDraft("");
      setRenameErr("");
      return true;
    },
    animateFinish: (entryKey: string) => {
      startCompleting(entryKey);
    },
  }), [picker, renameId, tab]);

  const expandBtn = sideCollapsed ? (
    <button
      type="button"
      className="act ghost ico side-toggle side-expand-btn"
      id="sideExpandBtn"
      aria-label={t("side.expandSidebar")}
      data-tip={t("side.expandSidebar")}
      onClick={onExpandSide}
    >
      <i className="ph ph-sidebar-simple" aria-hidden="true" />
      {otherTeamsBadge ? <span className={`u-dot${otherTeamsBadge === "ro" ? " muted" : ""}`} aria-hidden="true" /> : null}
    </button>
  ) : null;

  if (!team) {
    return (
      <section className="board-pane" id="boardPane" aria-label={t("feed.noTeams")}>
        <div className="board-head" id="boardHead">
          {expandBtn}
          <div className="board-head-title">
            <h1>{t("feed.noTeams")}</h1>
          </div>
        </div>
        <div className="board-scroll" id="boardBody">
          <div className="board-in">
            <div className="board-empty">
              <span>{t("teams.joinDesc")}</span>
              <button type="button" className="b-act" onClick={onOpenJoin}>
                <span>{t("teams.pasteUrlBtn")}</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const currentTeam = team;
  const teamName = currentTeam.name || currentTeam.team_id;
  const failed = currentTeam.hub_status === "failed";
  const tabs: [MainTab, string][] = [
    ["todos", t("board.tabTodos")],
    ["members", t("settings.tabMembers")],
    ["project", t("settings.tabProject")],
    ["drive", t("settings.tabDrive")],
    ["team", t("settings.tabSettings")],
  ];

  function track(key: string, job: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    setPending(key);
    Promise.resolve().then(job).catch(onError).finally(() => {
      lock.current = false;
      setPending("");
    });
  }

  function saveAgent(enabled: boolean, nextDir: string, key = "agent") {
    if (lock.current) return;
    const prevDir = agent?.dir || "";
    setDir(nextDir);
    track(key, async () => {
      try {
        await (admin ? onManager(currentTeam.team_id, enabled, nextDir) : onAvatar(currentTeam.team_id, enabled, nextDir));
      } catch (err) {
        setDir(prevDir);
        throw err;
      }
    });
  }

  function copyBriefText(key: string, value: string) {
    if (!navigator.clipboard?.writeText) return;
    navigator.clipboard.writeText(value).then(() => {
      window.clearTimeout(copyTimer.current);
      setCopiedKey(key);
      copyTimer.current = window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? "" : cur));
      }, 1000);
    }).catch(() => undefined);
  }

  function triggerBrief(todoId: string, curVer: number) {
    if (doneTimers.current[todoId]) {
      window.clearTimeout(doneTimers.current[todoId]);
      delete doneTimers.current[todoId];
      setDoneBriefs((prev) => {
        if (!prev[todoId]) return prev;
        const next = { ...prev };
        delete next[todoId];
        return next;
      });
    }
    const nextQueued = { ...queuedRef.current, [todoId]: curVer };
    queuedRef.current = nextQueued;
    setQueuedBriefs(nextQueued);
    requestTodoBrief(currentTeam.team_id, todoId).catch((err: unknown) => {
      if (queuedRef.current[todoId] !== undefined) {
        const rolled = { ...queuedRef.current };
        delete rolled[todoId];
        queuedRef.current = rolled;
        setQueuedBriefs(rolled);
      }
      report.current(err);
    });
  }

  function findManagerDm(): Conversation | null {
    return (currentTeam.conversations || []).find((c) => c.type === "manager_dm" && !c.readonly) || null;
  }

  function findSelfAvatarDm(): Conversation | null {
    return (currentTeam.conversations || []).find((c) => (
      c.type === "avatar_dm"
      && (c.participants || []).some((p) => p.kind === "member" && p.member_id === currentTeam.self_user_id)
      && (c.participants || []).some((p) => p.kind === "avatar" && p.member_id === currentTeam.self_user_id)
    )) || null;
  }

  const plan = project?.plan ?? null;
  const allTodos = project?.progress?.todos || [];
  const localBriefs = project?.local_briefs || {};
  const pendingItems = teamPendingItems(currentTeam, messagesByConv, hubs, plan, projectLoaded, t);
  const completingKeys = new Set(completing.map((item) => item.key));

  const activeTodos: Todo[] = [];
  const doneTodos: Todo[] = [];
  for (const todo of allTodos) {
    if (todo.status === "done" || todo.status === "cancelled") {
      if (boardScope === "all" || todo.assignee === currentTeam.self_user_id) doneTodos.push(todo);
    } else if (boardScope === "all" || isActionableTodo(currentTeam, hubs, todo)) {
      activeTodos.push(todo);
    }
  }

  const nextMeta: Record<string, { title: string; sub: string }> = {};
  for (const it of pendingItems) {
    nextMeta[it.key] = { title: it.title, sub: t("board.now") };
  }
  for (const todo of activeTodos) {
    const key = `${currentTeam.team_id}:${todo.id}`;
    const timeBase = fmtDue(todo.due_at, currentTeam.utc_offset, t);
    const remain = remainText(todo.due_at, currentTeam.utc_offset, t);
    const timeText = timeBase ? (remain ? `${timeBase} · ${remain}` : timeBase) : t("board.now");
    nextMeta[key] = { title: todo.title, sub: timeText };
  }
  rowMetaRef.current = nextMeta;

  function renderPendingRow(it: BoardPendingItem) {
    if (completingKeys.has(it.key)) return null;
    const isErr = it.kind === "error";
    return (
      <div className="todo-entry" key={it.key} data-entry-key={it.key}>
        <div className="todo-row">
          {isErr
            ? <span className="st-ic err"><i className="ph-fill ph-warning-circle" aria-hidden="true" /></span>
            : <span className="st-ic"><i className="ph ph-circle" aria-hidden="true" /></span>}
          <div className="todo-copy">
            <span className="todo-title">{it.title}</span>
            <span className={`todo-sub${isErr ? " late" : ""}`}>
              <span className="todo-time">{t("board.now")}</span>
            </span>
          </div>
          <button
            type="button"
            className="b-act"
            aria-label={t("common.actionOf", { action: it.cta, name: it.title })}
            onClick={() => {
              if (it.openSettingsTab) {
                onGuideAction(it.kind, () => onTab("team"));
                return;
              }
              onGuideAction(it.kind, () => onOpenConv(currentTeam.team_id, it.conv.conversation_id, it.seq));
            }}
          >
            <i className={`ph ${it.btnIc}`} aria-hidden="true" />
            <span>{it.cta}</span>
          </button>
        </div>
      </div>
    );
  }

  function renderTodoRow(todo: Todo) {
    const key = `${currentTeam.team_id}:${todo.id}`;
    if (completingKeys.has(key)) return null;
    const expanded = Boolean(boardOpen[key]);
    const closed = todo.status === "done" || todo.status === "cancelled";
    const late = isLate(todo, currentTeam.utc_offset);
    const mine = todo.assignee === currentTeam.self_user_id;
    const brief = mine ? localBriefs[todo.id] : undefined;
    const canBrief = mine && (todo.status === "open" || todo.status === "rejected");
    const busy = queuedBriefs[todo.id] !== undefined;
    const done = !busy && Boolean(doneBriefs[todo.id]);
    const promptKey = `prompt:${todo.id}`;
    const pathKey = `path:${todo.id}`;
    const promptCopied = copiedKey === promptKey;
    const pathCopied = copiedKey === pathKey;
    const rejected = todo.status === "rejected";
    const timeBase = fmtDue(todo.due_at, currentTeam.utc_offset, t);
    const remain = !closed ? remainText(todo.due_at, currentTeam.utc_offset, t) : "";
    const timeText = timeBase ? (remain ? `${timeBase} · ${remain}` : timeBase) : t("board.now");
    const ownerName = todoOwnerName(currentTeam, todo.assignee, t);
    const subParts: string[] = [];
    if (rejected) subParts.push(t("board.rejectedTag"));
    else if (todo.status === "submitted") subParts.push(t("board.submittedTag"));
    else if (todo.status === "cancelled") subParts.push(t("board.cancelledTag"));
    subParts.push(timeText);
    if (!mine) subParts.push(ownerName);
    const alertSub = late || rejected;
    const colon = locale === "zh-CN" ? "：" : ": ";

    const regenText = busy
      ? t("project.briefQueued")
      : done
        ? t("project.briefDone")
        : (brief ? t("board.regenBriefFull") : t("board.genBriefFull"));

    const extraMeta: string[] = [];
    if (todo.milestone_id) {
      const ms = (plan?.milestones || []).find((x) => x.id === todo.milestone_id);
      extraMeta.push(`${t("board.milestoneLabel")}${colon}${ms ? `${ms.id} ${ms.title}` : todo.milestone_id}`);
    }
    if (!mine) extraMeta.push(`${t("project.colAssignee")}${colon}${ownerName}`);
    if (todo.check_at && todo.check_at !== todo.due_at) {
      extraMeta.push(`${t("project.colCheck")}${colon}${fmtDue(todo.check_at, currentTeam.utc_offset, t)}`);
    }

    let actionNode = null;
    if (!closed) {
      if (mine) {
        const isRej = todo.status === "rejected";
        const btnText = isRej ? t("board.resubmit") : t("board.submit");
        const btnIc = isRej ? "ph-arrow-counter-clockwise" : "ph-upload-simple";
        const gKind: GuideKind = isRej ? "resubmit" : "submit";
        actionNode = (
          <button
            type="button"
            className="b-act"
            aria-label={t("common.actionOf", { action: btnText, name: todo.title })}
            onClick={() => {
              const dm = findManagerDm();
              if (!dm) {
                onError(new Error(t("err.noManagerConv")));
                return;
              }
              onGuideAction(gKind, () => onOpenConv(currentTeam.team_id, dm.conversation_id));
            }}
          >
            <i className={`ph ${btnIc}`} aria-hidden="true" />
            <span>{btnText}</span>
          </button>
        );
      } else if (admin && todo.status === "submitted") {
        const btnText = t("board.review");
        actionNode = (
          <button
            type="button"
            className="b-act"
            aria-label={t("common.actionOf", { action: btnText, name: todo.title })}
            onClick={() => {
              onGuideAction("review", () => {
                void onEnsureTeamMessages(currentTeam).then((freshMap) => {
                  const hit = findTodoSubmission(currentTeam, todo, freshMap);
                  const targetConv = hit?.conv || findManagerDm();
                  if (!targetConv) {
                    onError(new Error(t("err.noManagerConv")));
                    return;
                  }
                  onOpenConv(currentTeam.team_id, targetConv.conversation_id, hit?.seq);
                }).catch(onError);
              });
            }}
          >
            <i className="ph ph-seal-check" aria-hidden="true" />
            <span>{btnText}</span>
          </button>
        );
      }
    }

    return (
      <div
        className={`todo-entry${closed ? " is-done" : ""}${expanded ? " is-open" : ""}`}
        key={key}
        data-entry-key={key}
      >
        <div className="todo-row is-expandable">
          <button
            type="button"
            className="todo-toggle"
            aria-expanded={expanded}
            aria-controls={`todo-${todo.id}`}
            aria-label={expanded ? t("project.collapseTodo", { title: todo.title }) : t("project.expandTodo", { title: todo.title })}
            onClick={() => setBoardOpen((prev) => ({ ...prev, [key]: !prev[key] }))}
          >
            <TodoStatusIcon todo={todo} late={late} />
            <span className="todo-copy">
              <span className="todo-title-line">
                <span className="todo-title">{todo.title}</span>
                <span className="todo-expand-ic" data-tip={t("board.expandTodoTip")}>
                  <i className="ph ph-caret-down" aria-hidden="true" />
                </span>
              </span>
              <span className={`todo-sub${alertSub ? " late" : ""}`}>
                <span className="todo-time">
                  {subParts.join(" · ")}
                  {!mine && todo.assignee === "manager" ? <> <i className="ai" aria-hidden="true">AI</i></> : null}
                </span>
              </span>
            </span>
          </button>
          {actionNode}
        </div>
        {expanded ? (
          <div className="todo-detail" id={`todo-${todo.id}`}>
            {todo.requirements ? <div className="todo-req">{todo.requirements}</div> : null}
            {extraMeta.length ? <div className="todo-extra-meta">{extraMeta.join(" · ")}</div> : null}
            {todo.files?.length ? (
              <div className="todo-files">
                <span>{t("project.submittedFiles")}</span>
                {todo.files.map((fid) => (
                  <TodoFileChip
                    key={fid}
                    teamId={currentTeam.team_id}
                    fileId={fid}
                    name={resolveTodoFileName(currentTeam, fid, messagesByConv)}
                    onError={onError}
                  />
                ))}
              </div>
            ) : null}
            {mine && (brief || canBrief) ? (
              <div className="todo-brief-card">
                <div className="todo-brief-head">
                  <b>{t("board.briefTitle")}</b>
                  {brief ? <span className={`tag need${done ? " brief-pop" : ""}`}>{`TASK-v${brief.version}`}</span> : null}
                  <span>{brief ? t("board.briefReadyHint") : t("board.briefMissingHint")}</span>
                </div>
                {brief ? <div className="todo-path">{brief.local_path}</div> : null}
                <div className="todo-detail-acts">
                  {brief ? (
                    <button
                      type="button"
                      className={`brief-btn primary${promptCopied ? " did" : ""}`}
                      data-tip={t("board.copyPromptTip")}
                      aria-label={t("common.actionOf", { action: promptCopied ? t("common.copied") : t("board.copyPromptForAgent"), name: todo.title })}
                      onClick={() => copyBriefText(promptKey, brief.prompt)}
                    >
                      {promptCopied ? <i className="ph ph-check" aria-hidden="true" /> : null}
                      <span>{promptCopied ? t("common.copied") : t("board.copyPromptForAgent")}</span>
                    </button>
                  ) : null}
                  {brief ? (
                    <button
                      type="button"
                      className={`brief-btn${pathCopied ? " did" : ""}`}
                      data-tip={t("board.copyPathTip")}
                      aria-label={t("common.actionOf", { action: pathCopied ? t("common.copied") : t("board.copyBriefPathFull"), name: todo.title })}
                      onClick={() => copyBriefText(pathKey, brief.local_path)}
                    >
                      {pathCopied ? <i className="ph ph-check" aria-hidden="true" /> : null}
                      <span>{pathCopied ? t("common.copied") : t("board.copyBriefPathFull")}</span>
                    </button>
                  ) : null}
                  {canBrief ? (
                    <button
                      type="button"
                      className={`brief-btn${done ? " did" : ""}`}
                      disabled={!myAgentOn || busy}
                      aria-busy={busy || undefined}
                      data-tip={!myAgentOn ? t("project.enableAgentForBrief") : t("board.regenBriefTip")}
                      aria-label={t("common.actionOf", { action: regenText, name: todo.title })}
                      onClick={() => triggerBrief(todo.id, brief?.version || 0)}
                    >
                      {busy ? <i className="ph ph-arrows-clockwise spin" aria-hidden="true" /> : done ? <i className="ph ph-check" aria-hidden="true" /> : null}
                      <span>{regenText}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {todo.history?.length ? (
              <div className="todo-hist">
                {todo.history.map((h, idx) => (
                  <div key={idx}>
                    <strong>{stampText(h.at)}</strong> {todoOwnerName(currentTeam, h.by, t)}{colon}{h.note || ""}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  function renderTodosTab() {
    if (!projectLoaded) {
      return <div className="board-in"><Wait on /></div>;
    }
    const totalTodos = allTodos.filter((item) => item.status !== "cancelled").length;
    if (!plan && !totalTodos && !pendingItems.length && !completing.length) {
      const bodyText = admin ? t("board.noPlanAdminBody") : t("board.noPlanMemberBody");
      const ctaText = admin ? t("board.talkManager") : t("board.talkAvatar");
      return (
        <div className="board-in">
          <section className="board-sec">
            <div className="board-empty">
              <div className="board-empty-text">
                <b>{t("project.noPlan")}</b>
                <span>{bodyText}</span>
              </div>
              <button
                type="button"
                className="b-act"
                onClick={() => {
                  const target = admin ? findManagerDm() : findSelfAvatarDm();
                  if (!target) {
                    if (admin) onError(new Error(t("err.noManagerConv")));
                    return;
                  }
                  onOpenConv(currentTeam.team_id, target.conversation_id);
                }}
              >
                <span>{ctaText}</span>
              </button>
            </div>
          </section>
        </div>
      );
    }

    const doneCount = doneTodos.length;
    const doneLabel = doneCount ? `${t("board.showCompleted")} (${doneCount})` : t("board.showCompleted");
    const doneTip = boardShowDone ? t("board.hideCompletedTip") : t("board.showCompletedTip");
    const visibleCompleting = completing;
    const hasRows = pendingItems.some((it) => !completingKeys.has(it.key))
      || activeTodos.some((todo) => !completingKeys.has(`${currentTeam.team_id}:${todo.id}`))
      || (boardShowDone && doneTodos.length > 0)
      || visibleCompleting.length > 0;

    return (
      <div className="board-in">
        <section className="board-sec">
          <div className="todo-toolbar">
            <Liquid seg className="todo-seg" label={t("project.todoScope")} instantKey={`todo-seg:${currentTeam.team_id}:${locale}`}>
              <button
                type="button"
                className={boardScope === "mine" ? "on" : ""}
                aria-pressed={boardScope === "mine"}
                onClick={() => setBoardScope("mine")}
              >
                {t("board.filterMine")}
              </button>
              <button
                type="button"
                className={boardScope === "all" ? "on" : ""}
                aria-pressed={boardScope === "all"}
                onClick={() => setBoardScope("all")}
              >
                {t("board.filterAll")}
              </button>
            </Liquid>
            <button
              type="button"
              className={`done-toggle${boardShowDone ? " on" : ""}${doneBumped ? " is-bumped" : ""}`}
              aria-pressed={boardShowDone}
              data-tip={doneTip}
              onClick={() => {
                setBoardShowDone((prev) => {
                  const next = !prev;
                  if (next) setCompleting((items) => items.filter((it) => it.key.startsWith("pending:")));
                  return next;
                });
              }}
            >
              <span className="done-toggle-lbl">{doneLabel}</span>
              <Switch small decorative on={boardShowDone} />
            </button>
          </div>
          <div id="todoListWrap">
            {hasRows ? (
              <div className="todo-rows">
                {visibleCompleting.map((item) => (
                  <div
                    key={`completing:${item.key}`}
                    className={`todo-entry is-completing${item.vanishing ? " is-vanishing" : ""}`}
                    style={{ height: item.vanishing ? 0 : item.height }}
                  >
                    <div className="todo-row">
                      <span className="st-ic"><i className="ph-fill ph-check-circle" aria-hidden="true" /></span>
                      <div className="todo-copy">
                        <span className="todo-title">{item.title}</span>
                        <span className="todo-sub"><span className="todo-time">{item.sub}</span></span>
                      </div>
                      <span className="todo-done-badge">
                        <i className="ph ph-check" aria-hidden="true" />
                        <span>{t("board.completed")}</span>
                      </span>
                    </div>
                  </div>
                ))}
                {pendingItems.map((it) => renderPendingRow(it))}
                {activeTodos.map((todo) => renderTodoRow(todo))}
                {boardShowDone ? doneTodos.map((todo) => renderTodoRow(todo)) : null}
              </div>
            ) : (
              <div className="board-empty">
                <span>{!boardShowDone && doneCount ? t("board.noActive") : t("board.noMatching")}</span>
              </div>
            )}
          </div>
        </section>
      </div>
    );
  }

  function renderMembersTab() {
    return (
      <div className="tab-pad">
        {admin ? (
          <>
            <div className="grp">{t("settings.addMember")}</div>
            <div className="add-row">
              <input
                id="invName"
                aria-label={t("settings.memberDisplayName")}
                value={inviteDraft}
                placeholder={t("settings.memberDisplayName")}
                autoComplete="off"
                onChange={(ev) => {
                  setInviteDraft(ev.target.value);
                  setInviteErr(memberNameErr(currentTeam, ev.target.value, t));
                }}
                onKeyDown={(ev) => {
                  if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                  ev.preventDefault();
                  ev.currentTarget.closest(".add-row")?.querySelector("button")?.click();
                }}
              />
              <button
                className="act go"
                type="button"
                disabled={!inviteDraft.trim() || !!inviteErr || pending === "invite"}
                aria-busy={pending === "invite" || undefined}
                onClick={() => {
                  const value = inviteDraft.trim();
                  const issue = memberNameErr(currentTeam, value, t);
                  if (!value || issue) {
                    setInviteErr(issue);
                    return;
                  }
                  track("invite", () => onInvite(currentTeam.team_id, value).then((saved) => {
                    setInviteErr("");
                    setInviteDraft("");
                    setInviteLink({ inviteId: saved.invite_id, name: value, url: saved.url });
                  }));
                }}
              >
                <Spin on={pending === "invite"} />
                {t("settings.generateInvite")}
              </button>
            </div>
            <p className="err" id="inviteErr" role="alert" hidden={!inviteErr}>{inviteErr}</p>
            {inviteLink ? (
              <div className="invite">
                <div className="invite-url"><code>{inviteLink.url}</code><CopyButton url={inviteLink.url} label={t("settings.inviteLink")} auto /></div>
                <small>{t("settings.inviteOnceNote", { name: inviteLink.name })}</small>
              </div>
            ) : null}
          </>
        ) : null}
        <div className="grp">
          {(currentTeam.invites || []).length
            ? t("settings.membersPendingCount", {
              count: (currentTeam.members || []).length,
              pending: (currentTeam.invites || []).length,
            })
            : t("settings.membersCount", { count: (currentTeam.members || []).length })}
        </div>
        <ul className="rows">
          {(currentTeam.members || []).map((member) => {
            const mine = member.user_id === currentTeam.self_user_id;
            const editing = renameId === member.user_id;
            const tags = [mine ? t("common.me") : "", member.is_admin ? t("common.admin") : "", member.avatar_enabled ? "avatar" : ""].filter(Boolean);
            const renameIssue = memberNameErr(currentTeam, renameDraft, t, member.user_id);
            const blocked = !renameDraft.trim() || !!renameIssue;
            const who = member.display_name;
            const onlineLabel = member.online ? t("common.online") : t("common.offline");
            return (
              <li className="mem-block" key={member.user_id}>
                <div className="mem">
                  <i className={`lamp${member.online ? " ok" : ""}`} data-tip={onlineLabel} aria-hidden="true" />
                  <div className="mem-b">
                    <b>{who}</b>
                    <span className="sr">{onlineLabel}</span>
                    {tags.map((tag) => <em key={tag}>{tag}</em>)}
                  </div>
                  {mine && !admin ? null : (
                    <div className="mem-a">
                      {mine ? null : (
                        <button
                          className="act ghost"
                          type="button"
                          aria-label={t("settings.dmOf", { name: who })}
                          disabled={pending === `dm:${member.user_id}`}
                          aria-busy={pending === `dm:${member.user_id}` || undefined}
                          onClick={() => track(`dm:${member.user_id}`, () => onDm(currentTeam.team_id, member.user_id))}
                        >
                          <Spin on={pending === `dm:${member.user_id}`} />
                          {t("settings.dm")}
                        </button>
                      )}
                      {admin && !mine ? (
                        <button
                          className="act ghost"
                          type="button"
                          aria-label={t("settings.loginLinkOf", { name: who })}
                          disabled={pending === `login:${member.user_id}`}
                          aria-busy={pending === `login:${member.user_id}` || undefined}
                          onClick={() => {
                            track(`login:${member.user_id}`, () => onLogin(currentTeam.team_id, member.user_id).then((url) => setRelog({ userId: member.user_id, name: who, url })));
                          }}
                        >
                          <Spin on={pending === `login:${member.user_id}`} />
                          {t("settings.loginLink")}
                        </button>
                      ) : null}
                      {admin ? (
                        <button
                          className={`act ghost${editing ? " on" : ""}`}
                          type="button"
                          aria-expanded={editing}
                          aria-controls={`rename-${member.user_id}`}
                          aria-label={t("settings.renameOf", { name: who })}
                          onClick={() => {
                            if (editing) {
                              setRenameId("");
                              return;
                            }
                            setRenameId(member.user_id);
                            setRenameDraft(who);
                            setRenameErr("");
                          }}
                        >
                          {t("settings.rename")}
                        </button>
                      ) : null}
                      {admin && !mine && !member.is_admin ? (
                        <button
                          className="act ghost bad"
                          type="button"
                          aria-label={t("settings.removeMemberOf", { name: who })}
                          onClick={() => onRemove(currentTeam.team_id, member.user_id, who)}
                        >
                          {t("common.remove")}
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
                <div className="mem-edit" id={`rename-${member.user_id}`} hidden={!editing}>
                  <div className="add-row">
                    <input
                      id={editing ? "renName" : undefined}
                      aria-label={t("settings.displayNameOf", { name: who })}
                      value={renameDraft}
                      placeholder={t("settings.displayName")}
                      autoComplete="off"
                      onChange={(ev) => {
                        setRenameDraft(ev.target.value);
                        setRenameErr(memberNameErr(currentTeam, ev.target.value, t, member.user_id));
                      }}
                      onKeyDown={(ev) => {
                        if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                        ev.preventDefault();
                        (ev.currentTarget.closest(".add-row")?.querySelector(".act.go") as HTMLButtonElement | null)?.click();
                      }}
                    />
                    <button className="act ghost" type="button" aria-label={t("settings.cancelEditOf", { name: who })} onClick={() => setRenameId("")}>{t("common.cancel")}</button>
                    <button
                      className="act go"
                      type="button"
                      aria-label={t("settings.saveNameOf", { name: who })}
                      disabled={blocked || pending === `rename:${member.user_id}`}
                      aria-busy={pending === `rename:${member.user_id}` || undefined}
                      onClick={() => {
                        const value = renameDraft.trim();
                        if (!value || memberNameErr(currentTeam, value, t, member.user_id)) return;
                        track(`rename:${member.user_id}`, () => onRename(currentTeam.team_id, member.user_id, value).then(() => setRenameId("")));
                      }}
                    >
                      <Spin on={pending === `rename:${member.user_id}`} />
                      {t("common.save")}
                    </button>
                  </div>
                  {mine && member.is_admin ? <p className="lead">{t("settings.adminRenameHint", { path: teamPath(currentTeam, hubs) })}</p> : null}
                  <p className="err" role="alert" hidden={!renameErr}>{renameErr}</p>
                </div>
                {relog && relog.userId === member.user_id ? (
                  <div className="invite">
                    <div className="invite-url"><code>{relog.url}</code><CopyButton url={relog.url} label={t("settings.memberLoginLink", { name: relog.name })} auto /></div>
                    <small>{t("settings.relogNote", { name: relog.name })}</small>
                  </div>
                ) : null}
              </li>
            );
          })}
          {(currentTeam.invites || []).map((inv) => {
            const who = inv.display_name;
            const pendingLabel = t("common.notJoined");
            return (
              <li className="mem-block is-pending" key={inv.invite_id}>
                <div className="mem">
                  <i className="lamp pending" data-tip={pendingLabel} aria-hidden="true" />
                  <div className="mem-b">
                    <b>{who}</b>
                    <em>{pendingLabel}</em>
                  </div>
                  {admin ? (
                    <div className="mem-a">
                      <button
                        className="act ghost bad"
                        type="button"
                        aria-label={t("settings.removeMemberOf", { name: who })}
                        onClick={() => onRemoveInvite(currentTeam.team_id, inv.invite_id, who)}
                      >
                        {t("common.remove")}
                      </button>
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  function renderSettingsTab() {
    if (picker) {
      return (
        <Picker
          start={dir.trim()}
          onBack={() => setPicker(false)}
          onHere={(path) => {
            setPicker(false);
            saveAgent(false, path);
          }}
          onError={onError}
        />
      );
    }
    const on = Boolean(agent?.enabled);
    const name = admin ? "manager agent" : "avatar";
    const status = on ? agentText(agent?.status, t) : t("settings.notEnabled");
    const cliNote = cloud || currentTeam.cli_registered ? "" : t("settings.cliUnregisteredSuffix");
    const hint = admin
      ? (cloud ? t("settings.managerCloudHint") : t("settings.managerEdgeHint"))
      : (cloud ? t("settings.avatarCloudHint") : t("settings.avatarEdgeHint"));
    const retrying = agent?.status === "error";
    const testHint = `${admin ? t("settings.testManagerHint") : t("settings.testAvatarHint")}${retrying ? t("settings.retryOnErrorHint") : ""}`;
    const testAction = retrying ? t("common.retry") : t("settings.test");
    const teamLangLabel = currentTeam.language === "zh-CN" ? "简体中文" : "English";
    const hubSt = currentTeam.hub_status || hub?.status || "connected";
    const hubSub = [hubText(hubSt, t), hub?.url || ""].filter(Boolean).join(" · ");
    const canEnable = Boolean(dir.trim() && (cloud || currentTeam.cli_registered));
    const locked = !on && !canEnable;
    const swTip = locked
      ? (!dir.trim() ? t("settings.pickDirFirstTip") : t("settings.registerCliFirstTip"))
      : (on ? t("settings.disableAgent", { name }) : t("settings.enableAgent", { name }));
    const clearDirLabel = t("settings.clearDirOf", { name });
    const saving = pending === "agent" || pending === "clear";
    const busyAny = Boolean(pending);

    return (
      <div className="tab-pad set-view">
        <section className="set-sec">
          <div className="grp">{t("settings.teamInfo")}</div>
          <div className="meta-grid">
            <div className="meta-card">
              <small>{t("settings.hubAndAdmin")}</small>
              <div className="meta-v">
                <i className={`lamp ${lamp(hubSt)}`} aria-hidden="true" />
                <b>{teamPath(currentTeam, hubs)}</b>
                <em>{admin ? t("common.admin") : t("common.member")}</em>
              </div>
              <span className="meta-sub">{hubSub}</span>
            </div>
            <div className="meta-card">
              <small>{t("settings.modeAndLocale")}</small>
              <div className="meta-v">
                <b>{modeLabel(hub, t)}</b>
              </div>
              <span className="meta-sub">{t("settings.teamZoneAndLang", { zone: offsetLabel(currentTeam.utc_offset), lang: teamLangLabel })}</span>
            </div>
          </div>
        </section>
        <section className="set-sec">
          <div className="grp">{name}</div>
          <div className="set-list">
            <div className="set-row">
              <div className="set-copy">
                <b>{t("settings.enableAgent", { name })}</b>
                <small id="agentSub" role="status">{hint} · {status}{cliNote}</small>
                {cloud && agent?.next_wake_at ? (
                  <span className="set-wake">{t("settings.nextWake", { time: wakeWhen(agent.next_wake_at) })}</span>
                ) : null}
                {agent?.error ? <p className="set-err" role="alert">{agent.error}</p> : null}
              </div>
              <div className="set-ctrl">
                <Switch
                  on={on}
                  label={t("settings.enableAgent", { name })}
                  tip={swTip}
                  busy={saving}
                  disabled={saving || locked}
                  onToggle={() => saveAgent(!on, dir)}
                />
              </div>
            </div>
            <div className="set-row" id="workDirRow">
              <div className="set-copy">
                <b>{t("settings.workDir")}</b>
                <span className={`set-dir${!dir.trim() || on ? " muted" : ""}`}>
                  <i className="ph ph-folder" aria-hidden="true" />
                  <span>{dir.trim() || t("settings.noDirChosen")}</span>
                </span>
              </div>
              {!on ? (
                <div className="set-ctrl">
                  <button className="act ghost" type="button" disabled={busyAny} onClick={() => setPicker(true)}>
                    {t("picker.chooseDir")}
                  </button>
                  {dir.trim() ? (
                    <button
                      className="act ghost ico"
                      type="button"
                      aria-label={clearDirLabel}
                      data-tip={t("settings.clearDir")}
                      disabled={busyAny}
                      aria-busy={pending === "clear" || undefined}
                      onClick={() => saveAgent(false, "", "clear")}
                    >
                      <ActIcon name="x" busy={pending === "clear"} />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className="set-row">
              <div className="set-copy">
                <b>{t("settings.testTitle")}</b>
                <small>{testHint}</small>
              </div>
              <div className="set-ctrl">
                <button
                  className="act ghost"
                  type="button"
                  aria-label={t("common.actionOf", { action: testAction, name })}
                  disabled={!on || pending === "test"}
                  aria-busy={pending === "test" || undefined}
                  onClick={() => track("test", () => onTest(currentTeam.team_id))}
                >
                  <Spin on={pending === "test"} />
                  {testAction}
                </button>
              </div>
            </div>
          </div>
        </section>
        {admin ? (
          <section className="set-sec">
            <div className="grp">{t("settings.dangerZone")}</div>
            <div className="set-list">
              <div className="set-row">
                <div className="set-copy">
                  <b>{t("settings.deleteTeam")}</b>
                  <small>{t("settings.deleteTeamLead")}</small>
                </div>
                <div className="set-ctrl">
                  <button
                    className="act ghost bad"
                    type="button"
                    aria-label={t("settings.deleteTeamOf", { name: teamName })}
                    onClick={() => onDelete(currentTeam.team_id)}
                  >
                    {t("settings.deleteTeam")}
                  </button>
                </div>
              </div>
            </div>
          </section>
        ) : (
          <section className="set-sec">
            <div className="grp">{t("settings.account")}</div>
            <div className="set-list">
              <div className="set-row">
                <div className="set-copy">
                  <b>{t("settings.unregister")}</b>
                  <small>{t("settings.unregisterLead")}</small>
                </div>
                <div className="set-ctrl">
                  <button
                    className="act ghost bad"
                    type="button"
                    aria-label={t("settings.unregisterOf", { name: teamName })}
                    onClick={() => onUnregister(currentTeam.team_id)}
                  >
                    {t("settings.unregister")}
                  </button>
                </div>
              </div>
              <div className="set-row">
                <div className="set-copy">
                  <b>{t("settings.leaveTeam")}</b>
                  <small>{t("settings.leaveTeamLead")}</small>
                </div>
                <div className="set-ctrl">
                  <button
                    className="act ghost bad"
                    type="button"
                    aria-label={t("settings.leaveTeamOf", { name: teamName })}
                    onClick={() => onLeave(currentTeam.team_id)}
                  >
                    {t("settings.leaveTeam")}
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}
      </div>
    );
  }

  return (
    <section className="board-pane" id="boardPane" aria-label={teamName}>
      <div className="board-head" id="boardHead">
        {expandBtn}
        <div className="board-head-title">
          <h1>{teamName}</h1>
          {admin ? <span className="board-role">{t("common.admin")}</span> : null}
          {failed ? (
            <span className="board-reconn" role="status">
              <i className="ph ph-wifi-slash" aria-hidden="true" />
              {hubText("failed", t)}
            </span>
          ) : null}
        </div>
        <div className="board-head-acts">
          <div ref={tabsRef} className="board-tabs" role="tablist" aria-label={t("side.teamSettings", { name: teamName })}>
            {tabs.map(([id, label]) => (
              <button
                type="button"
                key={id}
                id={`tab-${id}`}
                role="tab"
                aria-selected={tab === id}
                aria-controls={`panel-${id}`}
                data-label={label}
                className={`board-tab${tab === id ? " on" : ""}`}
                onClick={() => onTab(id)}
              >
                {label}
              </button>
            ))}
            <i ref={inkRef} className="board-tab-ink" aria-hidden="true" />
          </div>
        </div>
      </div>
      <div className="board-scroll" id="boardBody">
        {tab === "todos" ? (
          <div role="tabpanel" id="panel-todos" aria-labelledby="tab-todos">
            {renderTodosTab()}
          </div>
        ) : (
          <div className="board-panel" role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
            {tab === "members" ? renderMembersTab() : null}
            {tab === "project" ? (
              <ProjectTab
                team={currentTeam}
                hubs={hubs}
                project={project}
                projectLoaded={projectLoaded}
                version={projectVersion}
                draftVersion={latestDraftVersion(currentTeam, messagesByConv)}
                onError={onError}
              />
            ) : null}
            {tab === "drive" ? (
              <DriveTab team={currentTeam} revision={revision} onError={onError} />
            ) : null}
            {tab === "team" ? renderSettingsTab() : null}
          </div>
        )}
      </div>
    </section>
  );
});
