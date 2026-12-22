import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { requestTodoBrief } from "../api";
import { findTodoSubmission, fmtDue, hubText, isActionableTodo, isAdmin, isLate, latestDraftVersion, remainText, stampText, projectPendingItems, todoOwnerName, type BoardPendingItem, type GuideKind } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, HubInfo, Message, ProgressView, Project, Todo } from "../types";
import { Wait } from "../wait";
import { Members, type Actions } from "./Members";
import type { Directory } from "../types";
import { DriveTab } from "./DriveTab";
import { Liquid } from "./Liquid";
import { ProjectTab } from "./ProjectTab";
import { Switch } from "./Switch";
import { BoardSettings } from "./BoardSettings";
import { resolveTodoFileName, TodoFileChip, TodoStatusIcon } from "./TodoRowParts";

export type MainTab = "todos" | "members" | "progress" | "drive" | "settings";

export type BoardHandle = {
  leavePicker: () => boolean;
  animateFinish: (entryKey: string) => void;
};

type CompletingEntry = {
  key: string;
  title: string;
  sub: string;
  height: number;
  vanishing: boolean;
};

export const BoardPane = forwardRef<BoardHandle, {
  project: Project | null;
  projects: Project[];
  hubs: HubInfo[];
  tab: MainTab;
  projectVersion: number;
  revision: number;
  overview: ProgressView | undefined;
  overviewLoaded: boolean;
  messagesByConv: Record<string, Message[]>;
  sideCollapsed: boolean;
  otherProjectsBadge: "" | "live" | "ro";
  layoutTick: number;
  onExpandSide: () => void;
  onOpenJoin: () => void;
  onTab: (tab: MainTab) => void;
  onGuideAction: (kind: GuideKind, job: () => void) => void;
  onOpenConv: (projectId: string, convId: string, seq?: number) => void;
  onEnsureProjectMessages: (project: Project) => Promise<Record<string, Message[]>>;
  onRefreshProject: (projectId: string) => Promise<ProgressView | null>;
  onAvatar: (projectId: string, enabled: boolean, dir: string) => Promise<void>;
  onManager: (projectId: string, enabled: boolean, dir: string) => Promise<void>;
  onTest: (projectId: string) => Promise<unknown>;
  onDm: (projectId: string, peer: string) => Promise<unknown>;
  onDelete: (projectId: string) => void;
  directory?: Directory;
  actions: Actions;
  onSheet: (tab: "create" | "invite" | "add" | "new-team") => void;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onError: (err: unknown) => void;
}>(function BoardPane({
  project,
  projects,
  hubs,
  tab,
  projectVersion,
  revision,
  overview,
  overviewLoaded,
  messagesByConv,
  sideCollapsed,
  otherProjectsBadge,
  layoutTick,
  onExpandSide,
  onOpenJoin,
  onTab,
  onGuideAction,
  onOpenConv,
  onEnsureProjectMessages,
  onRefreshProject,
  onAvatar,
  onManager,
  onTest,
  onDm,
  onDelete,
  directory,
  actions,
  onSheet,
  onRenameProject,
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

  const copyTimer = useRef(0);
  const bumpTimer = useRef(0);
  const finishTimers = useRef<number[]>([]);
  const queuedRef = useRef<Record<string, number>>({});
  const doneTimers = useRef<Record<string, number>>({});
  const prevStatusRef = useRef<string | undefined>(undefined);
  const rowMetaRef = useRef<Record<string, { title: string; sub: string }>>({});
  const prevTodoActiveRef = useRef<Record<string, { title: string; sub: string }>>({});
  const todoInitProjectRef = useRef("");
  const tabsRef = useRef<HTMLDivElement>(null);
  const inkRef = useRef<HTMLElement>(null);
  const inkPrevRef = useRef<{ projectId: string; locale: string; tab: MainTab } | null>(null);
  const report = useRef(onError);
  report.current = onError;

  const admin = project ? isAdmin(project, hubs) : false;
  const agent = project ? (admin ? project.manager : project.avatar) : undefined;
  const myAgentOn = Boolean(agent?.enabled);

  useEffect(() => () => {
    window.clearTimeout(copyTimer.current);
    window.clearTimeout(bumpTimer.current);
    finishTimers.current.forEach((id) => window.clearTimeout(id));
    Object.values(doneTimers.current).forEach((timer) => window.clearTimeout(timer));
    doneTimers.current = {};
  }, []);


  useEffect(() => {
    setBoardScope("mine");
    setBoardShowDone(false);
    setPicker(false);
    setCompleting([]);
    prevTodoActiveRef.current = {};
    todoInitProjectRef.current = "";
    queuedRef.current = {};
    setQueuedBriefs({});
    Object.values(doneTimers.current).forEach((timer) => window.clearTimeout(timer));
    doneTimers.current = {};
    setDoneBriefs({});
    prevStatusRef.current = agent?.status;
  }, [project?.projectKey]);

  useEffect(() => {
    setPicker(false);
  }, [tab]);

  function placeBoardTabInk(instant: boolean) {
    const nav = tabsRef.current;
    const ink = inkRef.current;
    const btn = nav?.querySelector<HTMLElement>(".board-tab.on");
    if (!nav || !ink || !btn) return;
    const x = btn.offsetLeft;
    const w = btn.offsetWidth;
    if (instant || matchMedia("(prefers-reduced-motion: reduce)").matches) {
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
    if (!project) {
      inkPrevRef.current = null;
      return;
    }
    const prev = inkPrevRef.current;
    const animate = Boolean(prev && prev.projectId === project.projectKey && prev.locale === locale && prev.tab !== tab);
    placeBoardTabInk(!animate);
    inkPrevRef.current = { projectId: project.projectKey, locale, tab };
  }, [project?.projectKey, tab, locale, sideCollapsed, layoutTick]);

  useEffect(() => {
    let stop = false;
    document.fonts?.ready?.then(() => {
      if (!stop) placeBoardTabInk(true);
    }).catch(() => undefined);
    return () => { stop = true; };
  }, []);

  useEffect(() => {
    if (!project) return;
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
      onRefreshProject(project.projectKey).then((proj) => {
        if (stop || !proj || !Object.keys(queuedRef.current).length) return;
        const versions = proj.local_briefs ?? {};
        const pending = Object.entries(queuedRef.current);
        const advanced = pending.filter(([id, version]) => (versions[id]?.version ?? 0) > version);
        if (advanced.length !== pending.length) {
          queuedRef.current = Object.fromEntries(advanced);
          setQueuedBriefs(queuedRef.current);
        }
      }).catch(() => {
        if (!stop) {
          queuedRef.current = {};
          setQueuedBriefs({});
        }
      });
      return () => { stop = true; };
    }
  }, [project?.projectKey, myAgentOn, agent?.status]);

  useEffect(() => {
    const briefs = overview?.local_briefs || {};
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
  }, [overview?.local_briefs]);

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
    if (!project || !overviewLoaded) return;
    const todos = overview?.progress?.todos || [];
    const curActive: Record<string, { title: string; sub: string }> = {};
    for (const todo of todos) {
      if (todo.status === "done" || todo.status === "cancelled") continue;
      if (boardScope === "all" || isActionableTodo(project, hubs, todo)) {
        const key = `${project.projectKey}:${todo.id}`;
        const timeBase = fmtDue(todo.due_at, project.utc_offset, t);
        const remain = remainText(todo.due_at, project.utc_offset, t);
        const sub = timeBase ? (remain ? `${timeBase} · ${remain}` : timeBase) : t("board.now");
        curActive[key] = { title: todo.title, sub };
      }
    }
    if (todoInitProjectRef.current === project.projectKey && tab === "todos" && !boardShowDone) {
      for (const todo of todos) {
        if (todo.status !== "done") continue;
        const key = `${project.projectKey}:${todo.id}`;
        const wasActive = prevTodoActiveRef.current[key];
        if (wasActive) startCompleting(key, wasActive);
      }
    }
    prevTodoActiveRef.current = curActive;
    todoInitProjectRef.current = project.projectKey;
  }, [project?.projectKey, overviewLoaded, overview?.progress?.todos, boardScope, boardShowDone, tab]);

  useImperativeHandle(ref, () => ({
    leavePicker: () => {
      if (!picker) return false;
      setPicker(false);
      return true;
    },
    animateFinish: (entryKey: string) => {
      startCompleting(entryKey);
    },
  }), [picker, tab]);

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
      {otherProjectsBadge ? <span className={`u-dot${otherProjectsBadge === "ro" ? " muted" : ""}`} aria-hidden="true" /> : null}
    </button>
  ) : null;

  if (!project) {
    if (directory) {
      const owner = directory.role === "admin";
      return <section className="board-pane" id="boardPane" aria-label={directory.name}>
        <div className="board-head" id="boardHead">{expandBtn}<div className="board-head-title"><h1>{directory.name}</h1></div></div>
        <div className="board-scroll" id="boardBody">
          <div className="empty-project">
            <i className="ph ph-folders" aria-hidden="true" />
            <b>{t("teams.noProjects")}</b>
            <span>{t(owner ? "teams.adminStart" : "teams.memberStart")}</span>
            {owner && <div><button className="act line" onClick={() => onSheet("invite")}>{t("teams.invite")}</button>
              <button className="act go" onClick={() => onSheet("create")}>{t("teams.tabCreate")}</button></div>}
          </div>
        </div>
      </section>;
    }
    return (
      <section className="board-pane" id="boardPane" aria-label={t("feed.noTeams")}>
        <div className="board-head" id="boardHead">
          {expandBtn}
          <div className="board-head-title">
            <h1>{t("feed.noTeams")}</h1>
          </div>
        </div>
        <div className="board-scroll" id="boardBody">
          {hubs.some(h => h.my_admin) ? <div className="empty-project">
            <i className="ph ph-users-three" aria-hidden="true" />
            <b>{t("teams.first")}</b>
            <span>{t("teams.start")}</span>
            <button type="button" className="act go" onClick={() => onSheet("new-team")}>
              <i className="ph ph-plus" aria-hidden="true" />{t("teams.new")}
            </button>
          </div> : <div className="board-in">
            <div className="board-empty">
              <span>{t("teams.joinDesc")}</span>
              <button type="button" className="b-act" onClick={onOpenJoin}>
                <span>{t("teams.pasteUrlBtn")}</span>
              </button>
            </div>
          </div>}
        </div>
      </section>
    );
  }

  const currentProject = project;
  const projectName = currentProject.name || currentProject.project_id;
  const failed = currentProject.hub_status === "failed";
  const tabs: [MainTab, string][] = [
    ["todos", t("board.tabTodos")],
    ["members", t("settings.tabMembers")],
    ["progress", t("settings.tabProject")],
    ["drive", t("settings.tabDrive")],
    ["settings", t("settings.tabSettings")],
  ];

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
    requestTodoBrief(currentProject.projectKey, todoId).catch((err: unknown) => {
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
    return (currentProject.conversations || []).find((c) => c.type === "manager_dm" && !c.readonly) || null;
  }

  function findSelfAvatarDm(): Conversation | null {
    return (currentProject.conversations || []).find((c) => (
      c.type === "avatar_dm"
      && (c.participants || []).some((p) => p.kind === "member" && p.member_id === currentProject.self_user_id)
      && (c.participants || []).some((p) => p.kind === "avatar" && p.member_id === currentProject.self_user_id)
    )) || null;
  }

  const plan = overview?.plan ?? null;
  const allTodos = overview?.progress?.todos || [];
  const localBriefs = overview?.local_briefs || {};
  const pendingItems = projectPendingItems(currentProject, messagesByConv, hubs, plan, overviewLoaded, t);
  const completingKeys = new Set(completing.map((item) => item.key));

  const activeTodos: Todo[] = [];
  const doneTodos: Todo[] = [];
  for (const todo of allTodos) {
    if (todo.status === "done" || todo.status === "cancelled") {
      if (boardScope === "all" || todo.assignee === currentProject.self_user_id) doneTodos.push(todo);
    } else if (boardScope === "all" || isActionableTodo(currentProject, hubs, todo)) {
      activeTodos.push(todo);
    }
  }

  const nextMeta: Record<string, { title: string; sub: string }> = {};
  for (const it of pendingItems) {
    nextMeta[it.key] = { title: it.title, sub: t("board.now") };
  }
  for (const todo of activeTodos) {
    const key = `${currentProject.projectKey}:${todo.id}`;
    const timeBase = fmtDue(todo.due_at, currentProject.utc_offset, t);
    const remain = remainText(todo.due_at, currentProject.utc_offset, t);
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
                onGuideAction(it.kind, () => onTab("settings"));
                return;
              }
              onGuideAction(it.kind, () => onOpenConv(currentProject.projectKey, it.conv.conversationKey, it.seq));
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
    const key = `${currentProject.projectKey}:${todo.id}`;
    if (completingKeys.has(key)) return null;
    const expanded = Boolean(boardOpen[key]);
    const closed = todo.status === "done" || todo.status === "cancelled";
    const late = isLate(todo, currentProject.utc_offset);
    const mine = todo.assignee === currentProject.self_user_id;
    const brief = mine ? localBriefs[todo.id] : undefined;
    const canBrief = mine && (todo.status === "open" || todo.status === "rejected");
    const busy = queuedBriefs[todo.id] !== undefined;
    const done = !busy && Boolean(doneBriefs[todo.id]);
    const promptKey = `prompt:${todo.id}`;
    const pathKey = `path:${todo.id}`;
    const promptCopied = copiedKey === promptKey;
    const pathCopied = copiedKey === pathKey;
    const rejected = todo.status === "rejected";
    const timeBase = fmtDue(todo.due_at, currentProject.utc_offset, t);
    const remain = !closed ? remainText(todo.due_at, currentProject.utc_offset, t) : "";
    const timeText = timeBase ? (remain ? `${timeBase} · ${remain}` : timeBase) : t("board.now");
    const ownerName = todoOwnerName(currentProject, todo.assignee, t);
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
      extraMeta.push(`${t("project.colCheck")}${colon}${fmtDue(todo.check_at, currentProject.utc_offset, t)}`);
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
              onGuideAction(gKind, () => onOpenConv(currentProject.projectKey, dm.conversationKey));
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
                void onEnsureProjectMessages(currentProject).then((freshMap) => {
                  const hit = findTodoSubmission(currentProject, todo, freshMap);
                  const targetConv = hit?.conv || findManagerDm();
                  if (!targetConv) {
                    onError(new Error(t("err.noManagerConv")));
                    return;
                  }
                  onOpenConv(currentProject.projectKey, targetConv.conversationKey, hit?.seq);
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
                    projectId={currentProject.projectKey}
                    fileId={fid}
                    name={resolveTodoFileName(currentProject, fid, messagesByConv)}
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
                    <strong>{stampText(h.at)}</strong> {todoOwnerName(currentProject, h.by, t)}{colon}{h.note || ""}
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
    if (!overviewLoaded) {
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
                  onOpenConv(currentProject.projectKey, target.conversationKey);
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
      || activeTodos.some((todo) => !completingKeys.has(`${currentProject.projectKey}:${todo.id}`))
      || (boardShowDone && doneTodos.length > 0)
      || visibleCompleting.length > 0;

    return (
      <div className="board-in">
        <section className="board-sec">
          <div className="todo-toolbar">
            <Liquid seg className="todo-seg" label={t("project.todoScope")} instantKey={`todo-seg:${currentProject.projectKey}:${locale}`}>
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

  return (
    <section className="board-pane" id="boardPane" aria-label={projectName}>
      <div className="board-head" id="boardHead">
        {expandBtn}
        <div className="board-head-title">
          <h1>{projectName}</h1>
          {failed ? (
            <span className="board-reconn" role="status">
              <i className="ph ph-wifi-slash" aria-hidden="true" />
              {hubText("failed", t)}
            </span>
          ) : null}
        </div>
        <div className="board-head-acts">
          <div ref={tabsRef} className="board-tabs" role="tablist" aria-label={t("side.teamSettings", { name: projectName })}>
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
            {tab === "members" ? <Members key={currentProject.projectKey} scope={currentProject} actions={actions} onAdd={() => onSheet("add")} onDm={onDm} /> : null}
            {tab === "progress" ? (
              <ProjectTab
                project={currentProject}
                hubs={hubs}
                overview={overview}
                overviewLoaded={overviewLoaded}
                version={projectVersion}
                draftVersion={latestDraftVersion(currentProject, messagesByConv)}
                onError={onError}
              />
            ) : null}
            {tab === "drive" ? (
              <DriveTab project={currentProject} revision={revision} onError={onError} />
            ) : null}
            {tab === "settings" ? <BoardSettings key={currentProject.projectKey} currentProject={currentProject} projects={projects} hubs={hubs}
              picker={picker} setPicker={setPicker} onManager={onManager} onAvatar={onAvatar} onError={onError}
              onTest={onTest} onDelete={onDelete} onRenameProject={onRenameProject} /> : null}
          </div>
        )}
      </div>
    </section>
  );
});
