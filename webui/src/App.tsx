import { useLayout, CHAT_DEFAULT_W } from "./useLayout";
import { useConfirmation } from "./useConfirmation";
import { useProjectData } from "./useProjectData";
import { resourceKey } from "./resources";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  answerCard,
  confirmPlan,
  deleteProject,
  deleteTeam,
  errorMessage,
  getState,
  markRead,
  openConversation,
  renameProject,
  retryManager,
  sendMessage,
  setAvatar,
  setManager,
  testAvatar,
  testManager,
  reportUpload,
} from "./api";
import { BoardPane, type BoardHandle, type MainTab } from "./components/BoardPane";
import { ChatDock } from "./components/ChatDock";
import type { ComposerHandle } from "./components/Composer";
import { Confirm } from "./components/Confirm";
import { ErrorBar } from "./components/ErrorBar";
import { GuideModal } from "./components/GuideModal";
import { Mask } from "./components/Mask";
import { Sidebar } from "./components/Sidebar";
import type { Directory } from "./types";
import { DirectorySheet, type SheetTab, type DirectoryHandle } from "./components/DirectorySheet";
import { Tooltip } from "./components/Tooltip";
import {
  isAdmin,
  mentionsIn,
  normalizeProject,
  projectActionCount,
  projectChatUnread,
  projectPath,
  unread,
  type GuideKind,
} from "./derive";
import { useI18n, type TranslateFn } from "./i18n";
import type { AnswerItem, Conversation, HubInfo, Message, Project } from "./types";

const GUIDE_STORAGE_KEY = "crabteam_guide_muted";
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

export function App() {
  const { locale, notify, t } = useI18n();
  const [directories, setDirectories] = useState<Directory[]>([]);
  const selectedDirectory = useRef("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [hubs, setHubs] = useState<HubInfo[]>([]);
  const [projectId, setProjectId] = useState("");
  const [convId, setConvId] = useState("");
  const [mainTab, setMainTab] = useState<MainTab>("todos");
  const [projectVersion, setProjectVersion] = useState(0);
  const [messages, setMessages] = useState<Message[]>([]);
  const { messagesByConv, overviewsByProject, overviewsLoaded, refreshOverview, loadConversation,
    syncBackgroundData, ensureProjectMessages, invalidate } = useProjectData();
  const [stick, setStick] = useState(true);
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState<{ key: number; tab: SheetTab; teamKey?: string } | null>(null);
  const { confirmText, deleteTarget, confirmOpen, confirmBusy, ask, closeConfirm, accept } = useConfirmation();
  const [guide, setGuide] = useState<{ kind: GuideKind; job: () => void } | null>(null);
  const [railOn, setRailOn] = useState(false);
  const [jump, setJump] = useState<{ seq: number; n: number } | null>(null);
  const [revision, setRevision] = useState(0);
  const [boot, setBoot] = useState(true);
  const [navWait, setNavWait] = useState(false);
  const { sideCollapsed, chatLayout, chatSnapping, chatDragging, setChatDragging, layoutTick,
    toggleSideCollapsed, applyChatWidth, dragRef } = useLayout();
  const projectsRef = useRef<Project[]>([]);
  const mutedGuidesRef = useRef<Record<string, boolean>>(loadMutedGuides());
  const view = useRef({ projectId: "", convId: "", stick: true });
  const loadedSeqRef = useRef(0);
  const queueRef = useRef(Promise.resolve());
  const composer = useRef<ComposerHandle>(null);
  const boardRef = useRef<BoardHandle>(null);
  const directorySheetRef = useRef<DirectoryHandle>(null);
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

  function setStickTo(value: boolean) {
    if (view.current.stick === value) return;
    view.current.stick = value;
    setStick(value);
    if (value) {
      const tid = view.current.projectId;
      const cid = view.current.convId;
      const current = (projectsRef.current.find((item) => item.projectKey === tid)?.conversations || [])
        .find((item) => item.conversationKey === cid);
      if (tid && cid && current && unread(current) > 0) {
        void enqueue(async () => {
          if (!view.current.stick || view.current.projectId !== tid || view.current.convId !== cid) return;
          await loadMessages();
        }).catch(show);
      }
    }
  }

  function replaceProjects(next: Project[]) {
    projectsRef.current = next;
    setProjects(next);
  }

  function patchRead(tid: string, cid: string, seq: number) {
    replaceProjects(projectsRef.current.map((project) => project.projectKey !== tid ? project : {
      ...project,
      conversations: (project.conversations || []).map((conv) => (
        conv.conversationKey === cid ? { ...conv, read_seq: Math.max(conv.read_seq || 0, seq), local_unread: 0 } : conv
      )),
    }));
  }

  function adopt(tid: string, conv: Conversation) {
    replaceProjects(projectsRef.current.map((project) => {
      if (project.projectKey !== tid) return project;
      if ((project.conversations || []).some((item) => item.conversationKey === conv.conversationKey)) return project;
      return { ...project, conversations: (project.conversations || []).concat(conv) };
    }));
  }

  async function loadMessages(clearWait?: () => void, beforeCommit?: () => void) {
    const tid = view.current.projectId;
    const cid = view.current.convId;
    if (!tid || !cid) {
      loadedSeqRef.current = 0;
      setMessages([]);
      clearWait?.();
      return;
    }
    const tm = projectsRef.current.find((item) => item.projectKey === tid);
    const cv = (tm?.conversations || []).find((item) => item.conversationKey === cid);
    const all = await loadConversation(tid, cid, cv);
    beforeCommit?.();
    if (view.current.projectId !== tid || view.current.convId !== cid) return;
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
    const changed = view.current.projectId !== tid || view.current.convId !== cid;
    view.current.projectId = tid;
    view.current.convId = cid;
    view.current.stick = true;
    setStick(true);
    setJump(null);
    setProjectId(tid);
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

  function selectProject(target: string) {
    const projectChanged = view.current.projectId !== target;
    view.current.projectId = target;
    view.current.convId = "";
    view.current.stick = true;
    loadedSeqRef.current = 0;
    setProjectId(target);
    setConvId("");
    setMessages([]);
    setStick(true);
    setJump(null);
    setRailOn(false);
    setMainTab("todos");
    if (projectChanged) setProjectVersion(0);
    composer.current?.hideMentions();
    setError("");
    void syncBackgroundData(projectsRef.current, target);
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
    setDirectories(data.teams);
    const next = data.projects.map(normalizeProject);
    setHubs(data.hubs || []);
    let tid = view.current.projectId;
    let cid = view.current.convId;
    if (!next.some((project) => project.projectKey === tid)) {
      const previous = projectsRef.current.find(row => row.projectKey === tid);
      const keep = previous?.teamKey || selectedDirectory.current;
      const active = data.teams.find(d => d.teamKey === keep) || data.teams[0];
      selectedDirectory.current = active?.teamKey || "";
      tid = next.find(row => row.teamKey === active?.teamKey)?.projectKey || "";
      cid = "";
      setMainTab("todos");
      setProjectVersion(0);
    }
    const currentProject = next.find((item) => item.projectKey === tid) || null;
    if (currentProject && cid && !(currentProject.conversations || []).some((conv) => conv.conversationKey === cid)) {
      cid = "";
    }
    const changed = cid !== view.current.convId || tid !== view.current.projectId;
    view.current.projectId = tid;
    view.current.convId = cid;
    if (changed) {
      loadedSeqRef.current = 0;
      view.current.stick = true;
      setStick(true);
      setJump(null);
      setRailOn(false);
    }
    replaceProjects(next);
    setProjectId(tid);
    setConvId(cid);
    setRevision((value) => value + 1);
    void syncBackgroundData(next, tid);
    if (changed) {
      loadedSeqRef.current = 0;
      setMessages([]);
      if (cid) setNavWait(true);
    }
    try {
      const active = (currentProject?.conversations || []).find((conv) => conv.conversationKey === cid);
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
      es.addEventListener("upload", ev => {
        const { hub_id, id, received } = JSON.parse((ev as MessageEvent).data);
        reportUpload(resourceKey(hub_id, id), received);
      });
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
        let data: { hub_id?: string; conversation_id?: string } = {};
        try { data = JSON.parse((ev as MessageEvent).data) as { conversation_id?: string }; } catch { data = {}; }
        if (!data.hub_id || !data.conversation_id) return;
        const key = resourceKey(data.hub_id, data.conversation_id);
        invalidate(key);
        void enqueue(() => refreshRef.current(key === view.current.convId)).catch(show);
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
        closeConfirm();
        return;
      }
      if (guide) {
        setGuide(null);
        return;
      }
      if (boardRef.current?.leavePicker()) return;
      if (directorySheetRef.current?.leavePop()) return;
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

  function runWithGuide(kind: GuideKind, job: () => void) {
    if (!kind || mutedGuidesRef.current[kind]) {
      job();
      return;
    }
    setGuide({ kind, job });
  }

  function openBoardTab(id: string, tab: MainTab = "members", version = 0) {
    if (id && id !== view.current.projectId) {
      selectProject(id);
    }
    setMainTab(tab);
    if (version) setProjectVersion(version);
    if (sheet) setSheet(null);
  }

  function managerDm(tm: Project | null | undefined) {
    return (tm?.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly) || null;
  }

  async function openPeer(tid: string, kind: string, peer: string) {
    setNavWait(true);
    try {
      const tm = projectsRef.current.find((item) => item.projectKey === tid);
      if (!tm) return;
      if (kind === "manager") {
        const found = (tm.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly);
        if (!found) throw new Error(tRef.current("err.noManagerConv"));
        await showConv(tm.projectKey, found.conversationKey);
        return;
      }
      if ((kind !== "member" && kind !== "avatar") || !peer) return;
      const opened = await openConversation(tm.projectKey, kind === "member" ? "member_dm" : "avatar_dm", peer);
      adopt(tm.projectKey, opened);
      await showConv(tm.projectKey, opened.conversationKey);
    } finally {
      setNavWait(false);
    }
  }

  const project = projects.find((item) => item.projectKey === projectId) || null;
  const directory = directories.find(d => d.teamKey === (project?.teamKey || selectedDirectory.current)) || directories[0];
  const openSheet = (tab: SheetTab, teamKey = directory?.teamKey) => setSheet({ key: Date.now(), tab, teamKey });
  const actions = { ask, refresh: () => refreshState(false), onError: show, close: () => setSheet(null) };
  const conv = (project?.conversations || []).find((item) => item.conversationKey === convId) || null;
  const currentOverview = project ? overviewsByProject[project.projectKey] : undefined;
  const currentPlanLoaded = Boolean(project && overviewsLoaded[project.projectKey]);
  const feedWait = navWait || (boot && Boolean(convId) && messages.length === 0);
  let otherProjectsBadge: "" | "live" | "ro" = "";
  if (sideCollapsed) {
    for (const tm of projects) {
      if (tm.projectKey === projectId) continue;
      const proj = overviewsByProject[tm.projectKey];
      const loaded = Boolean(overviewsLoaded[tm.projectKey]);
      if (projectActionCount(tm, hubs, proj, loaded, messagesByConv, t) > 0) {
        otherProjectsBadge = "live";
        break;
      }
      const { live, ro } = projectChatUnread(tm, hubs, convId);
      if (live > 0) {
        otherProjectsBadge = "live";
        break;
      }
      if (ro > 0) otherProjectsBadge = "ro";
    }
  }
  const chatDockStyle = { "--chat-w": `${chatLayout.width}px` } as CSSProperties;

  return (
    <>
      <ErrorBar text={error} onClose={() => setError("")} />
      <Tooltip />
      <div className="app" inert={Boolean(sheet) || confirmOpen || Boolean(guide)}>
        <Sidebar
          projects={projects}
          hubs={hubs}
          projectId={projectId}
          convId={convId}
          sheet={sheet?.tab}
          teamId={directory?.teamKey}
          collapsed={sideCollapsed}
          overviewsByProject={overviewsByProject}
          overviewsLoaded={overviewsLoaded}
          messagesByConv={messagesByConv}
          onSelectProject={selectProject}
          directories={directories}
          onSelectTeam={id => {
            selectedDirectory.current = id;
            selectProject("");
          }}
          onDeleteTeam={(team, count) => {
            const admins = hubs.filter(h => h.my_admin);
            const hub = admins.find(h => h.hub_id === team.hub_id);
            const name = admins.length > 1 && hub ? `${hub.name} · ${new URL(hub.url).host} / ${team.name}` : team.name;
            ask(t("teams.deleteImpact"), async () => {
              await deleteTeam(team.teamKey);
              await refreshState(false);
              notify("teams.deleted");
            }, { name, count });
          }}
          onSheet={openSheet}
          onCollapse={() => toggleSideCollapsed(true)}
        />
        <BoardPane
          ref={boardRef}
          projects={projects}
          project={project}
          hubs={hubs}
          tab={mainTab}
          projectVersion={projectVersion}
          revision={revision}
          overview={currentOverview}
          overviewLoaded={currentPlanLoaded}
          messagesByConv={messagesByConv}
          sideCollapsed={sideCollapsed}
          otherProjectsBadge={otherProjectsBadge}
          layoutTick={layoutTick}
          onExpandSide={() => toggleSideCollapsed(false)}
          directory={directory}
          actions={actions}
          onSheet={openSheet}
          onOpenJoin={() => openSheet("join")}
          onTab={(nextTab) => {
            setMainTab(nextTab);
            if (nextTab !== "progress") setProjectVersion(0);
          }}
          onGuideAction={runWithGuide}
          onOpenConv={(tid, cid, seq) => {
            void run(async () => {
              setError("");
              await showConv(tid, cid, seq);
            });
          }}
          onEnsureProjectMessages={ensureProjectMessages}
          onRefreshProject={refreshOverview}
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
            const current = projectsRef.current.find((item) => item.projectKey === tid);
            if (!current) return;
            if (isAdmin(current, hubs)) {
              await testManager(tid);
              const dm = managerDm(current);
              if (dm) await showConv(tid, dm.conversationKey);
              return;
            }
            const sent = await testAvatar(tid);
            await showConv(tid, sent.conversationKey);
          })}
          onDm={(tid, peer) => enqueue(async () => {
            setError("");
            await openPeer(tid, "member", peer);
          })}
          onRenameProject={(tid, name) => enqueue(async () => {
            await renameProject(tid, name);
            notify("projects.saved");
            setError("");
            await refreshState(false);
          })}
          onDelete={(tid) => {
            const current = projectsRef.current.find((item) => item.projectKey === tid);
            const path = current ? `${projectPath(current, hubs)}/${current.name || current.project_id}` : t("projects.name");
            ask(t("ask.deleteProject", { path }), async () => {
              await deleteProject(tid);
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
          hidden={!project}
          onPointerDown={(ev) => {
            if (ev.button !== 0 || !project) return;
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
            if (!project) return;
            applyChatWidth(CHAT_DEFAULT_W, { save: true, snap: true });
          }}
          onKeyDown={(ev) => {
            if (!project) return;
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
          projects={projects}
          hubs={hubs}
          project={project}
          conv={conv}
          messages={messages}
          messagesByConv={messagesByConv}
          stick={stick}
          jump={jump}
          plan={currentOverview?.plan ?? null}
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
          onMembers={() => { if (project) openBoardTab(project.projectKey, "members"); }}
          onSettings={() => { if (project) openBoardTab(project.projectKey, "settings"); }}
          onPlan={(version) => { if (project) openBoardTab(project.projectKey, "progress", version); }}
          onConfirm={(draftId, seq) => {
            if (!project) return Promise.resolve();
            const tid = project.projectKey;
            const cid = view.current.convId;
            return run(async () => {
              await confirmPlan(tid, draftId);
              if (cid && seq) boardRef.current?.animateFinish(`pending:${tid}:${cid}:${seq}`);
              setError("");
              await refreshState(true);
            });
          }}
          onRetry={(messageId) => {
            if (!project) return Promise.resolve();
            const tid = project.projectKey;
            const cid = view.current.convId;
            return run(async () => {
              await retryManager(tid, messageId);
              invalidate(cid);
              setError("");
              if (view.current.convId === cid) {
                view.current.stick = true;
                setStick(true);
                await loadMessages();
              }
            });
          }}
          onPeer={(kind, peer) => {
            if (!project) return;
            void run(async () => {
              setError("");
              await openPeer(project.projectKey, kind, peer);
            });
          }}
          onAnswer={(cardId: string, seq: number, answers: AnswerItem[]) => {
            const tid = view.current.projectId;
            const cid = view.current.convId;
            return enqueue(async () => {
              await answerCard(tid, cid, cardId, answers);
              invalidate(cid);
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
          onSend={async (tid, cid, text, fileIds) => {
            const currentProject = projectsRef.current.find((item) => item.projectKey === tid);
            const currentConv = currentProject?.conversations?.find((item) => item.conversationKey === cid);
            if (!currentProject || !currentConv) throw new Error(tRef.current("feed.pickConv"));
            if (!text.trim() && !fileIds.length) throw new Error(tRef.current("err.missingContent"));
            await sendMessage(tid, cid, text, mentionsIn(text, currentProject, currentConv), fileIds);
            return enqueue(async () => {
              invalidate(cid);
              if (view.current.projectId === tid && view.current.convId === cid) {
                setError("");
                view.current.stick = true;
                setStick(true);
                try {
                  await loadMessages();
                } catch (err) {
                  if (view.current.convId === cid) show(err);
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
          className={`dlg mid${sheet?.tab === "settings" || sheet?.tab === "invite" ? " directory" : ""}`}
          id="sheet"
          inert={confirmOpen || Boolean(guide)}
          role="dialog"
          aria-modal="true"
          aria-labelledby={sheet ? "directoryTitle" : undefined}
          aria-label={sheet ? undefined : t("common.dialog")}
        >
          {sheet ? (
            <DirectorySheet
              key={sheet.key}
              ref={directorySheetRef}
              hubs={hubs}
              directories={directories}
              projects={projects}
              tab={sheet.tab}
              directory={directories.find(d => d.teamKey === sheet.teamKey)}
              active={project}
              actions={actions}
              onClose={() => setSheet(null)}
              onInvite={() => openSheet("invite", sheet.teamKey)}
              onJoined={async id => {
                setSheet(null);
                selectedDirectory.current = id;
                view.current.projectId = "";
                view.current.convId = "";
                setMainTab("todos");
                await refreshState(true).catch(show);
              }}
              onCreated={async id => {
                setSheet(null);
                await refreshState(true).catch(show);
                const dm = managerDm(projectsRef.current.find(row => row.projectKey === id));
                if (dm) await showConv(id, dm.conversationKey);
                else selectProject(id);
              }}
            />
          ) : null}
        </div>
      </Mask>
      <Mask open={confirmOpen} id="confirm" label={t("common.closeConfirm")} onBackdrop={() => { if (!confirmBusy) closeConfirm(); }}>
        <Confirm
          text={confirmText}
          target={deleteTarget}
          busy={confirmBusy}
          onNo={() => { if (!confirmBusy) closeConfirm(); }}
          onYes={() => accept(run)}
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
