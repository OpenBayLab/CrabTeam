import { useEffect, useRef, useState } from "react";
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
import { Composer, type ComposerHandle } from "./components/Composer";
import { Confirm } from "./components/Confirm";
import { ErrorBar } from "./components/ErrorBar";
import { Feed } from "./components/Feed";
import { Header } from "./components/Header";
import { Mask } from "./components/Mask";
import { PeerTabs } from "./components/PeerTabs";
import { Rail } from "./components/Rail";
import { SettingsSheet, type SheetHandle } from "./components/SettingsSheet";
import { Sidebar } from "./components/Sidebar";
import { TeamsSheet, type TeamsHandle } from "./components/TeamsSheet";
import {
  agentOn,
  convAgentInfo,
  isAdmin,
  isSelfAvatar,
  mentionsIn,
  normalizeTeam,
  peerAgent,
  pendingCards,
  teamPath,
} from "./derive";
import { useI18n, type TranslateFn } from "./i18n";
import type { AnswerItem, Conversation, HubInfo, Message, PlanDoc, Team } from "./types";

type SettingsTab = "members" | "project" | "drive" | "team";
type SheetState =
  | { mode: "settings"; id: string; tab: SettingsTab; version: number; key: number }
  | { mode: "teams"; key: number; hubId?: string };

function reasonText(reason: string | undefined, t: TranslateFn): string {
  if (reason === "admin_rebind" || reason === "admin_deleted") return t("err.adminReset");
  if (reason === "team_deleted") return t("err.teamDeleted");
  return "";
}

export function App() {
  const { locale, t } = useI18n();
  const [teams, setTeams] = useState<Team[]>([]);
  const [hubs, setHubs] = useState<HubInfo[]>([]);
  const [teamId, setTeamId] = useState("");
  const [convId, setConvId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [stick, setStick] = useState(true);
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState<SheetState | null>(null);
  const [confirmText, setConfirmText] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [railOn, setRailOn] = useState(false);
  const [jump, setJump] = useState<{ seq: number; n: number } | null>(null);
  const [revision, setRevision] = useState(0);
  const [plan, setPlan] = useState<PlanDoc | null>(null);
  const [planLoaded, setPlanLoaded] = useState(false);
  const [boot, setBoot] = useState(true);
  const [navWait, setNavWait] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const teamsRef = useRef<Team[]>([]);
  const view = useRef({ teamId: "", convId: "", stick: true });
  const queueRef = useRef(Promise.resolve());
  const pending = useRef<(() => Promise<void> | void) | null>(null);
  const composer = useRef<ComposerHandle>(null);
  const settingsRef = useRef<SheetHandle>(null);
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

  function setStickTo(value: boolean) {
    if (view.current.stick === value) return;
    view.current.stick = value;
    setStick(value);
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

  async function loadMessages() {
    const tid = view.current.teamId;
    const cid = view.current.convId;
    if (!tid || !cid) {
      setMessages([]);
      return;
    }
    const all = await loadAllMessages(tid, cid);
    if (view.current.teamId !== tid || view.current.convId !== cid) return;
    setMessages(all);
    const team = teamsRef.current.find((item) => item.team_id === tid);
    const conv = (team?.conversations || []).find((item) => item.conversation_id === cid);
    const last = [...all].reverse().find((item) => item.seq > 0);
    const needHub = !!(last && last.seq > (conv?.read_seq || 0));
    const needLocal = (conv?.local_unread || 0) > 0;
    if (view.current.stick && (needHub || needLocal)) {
      const seq = needHub && last ? last.seq : 0;
      const saved = await markRead(tid, cid, seq);
      if (view.current.convId === cid) patchRead(tid, cid, saved.seq || seq);
    }
  }

  async function showConv(tid: string, cid: string) {
    const changed = view.current.teamId !== tid || view.current.convId !== cid;
    view.current.teamId = tid;
    view.current.convId = cid;
    view.current.stick = true;
    setStick(true);
    setJump(null);
    setTeamId(tid);
    setConvId(cid);
    composer.current?.hideMentions();
    if (changed) {
      setMessages([]);
      setNavWait(true);
    }
    try {
      await loadMessages();
    } finally {
      if (changed) setNavWait(false);
    }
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
    }
    const team = next.find((item) => item.team_id === tid) || null;
    if (team && cid && !(team.conversations || []).some((conv) => conv.conversation_id === cid)) cid = "";
    if (team && !cid) cid = (team.conversations || []).find((conv) => conv.type === "group")?.conversation_id || "";
    const changed = cid !== view.current.convId || tid !== view.current.teamId;
    view.current.teamId = tid;
    view.current.convId = cid;
    replaceTeams(next);
    setTeamId(tid);
    setConvId(cid);
    setRevision((value) => value + 1);
    if (changed) {
      setMessages([]);
      setNavWait(true);
    }
    try {
      if (cid && (reload || changed)) await loadMessages();
      else if (!cid) setMessages([]);
    } finally {
      if (changed) setNavWait(false);
    }
  }

  refreshRef.current = refreshState;

  useEffect(() => {
    let es: EventSource | null = null;
    let timer = 0;
    let stop = false;
    const listen = () => {
      es = new EventSource("/ui/stream");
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

  const needPlan = messages.some((item) => item.kind === "plan_confirm");

  useEffect(() => {
    if (sheet?.mode === "settings" && !teams.some((team) => team.team_id === sheet.id)) setSheet(null);
  }, [teams, sheet]);

  useEffect(() => {
    if (!teamId || !needPlan) {
      setPlan(null);
      setPlanLoaded(false);
      return;
    }
    let stop = false;
    setPlanLoaded(false);
    getProject(teamId).then((data) => {
      if (!stop) {
        setPlan(data.plan);
        setPlanLoaded(true);
      }
    }).catch(() => undefined);
    return () => { stop = true; };
  }, [teamId, needPlan, revision]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (railOn && !sheet) setRailOn(false);
      if (ev.isComposing) return;
      if (confirmOpen) {
        if (confirmBusy) return;
        pending.current = null;
        setConfirmOpen(false);
        return;
      }
      if (settingsRef.current?.leavePicker()) return;
      if (teamsSheetRef.current?.leavePop()) return;
      if (settingsRef.current?.leaveRename()) return;
      if (sheet) {
        setSheet(null);
        return;
      }
      composer.current?.hideMentions();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirmOpen, confirmBusy, sheet, railOn]);

  function ask(text: string, job: () => Promise<void> | void) {
    pending.current = job;
    setConfirmText(text);
    setConfirmOpen(true);
  }

  function closeConfirm() {
    pending.current = null;
    setConfirmOpen(false);
  }

  function openSettings(id: string, tab: SettingsTab = "members", version = 0) {
    setSheet((current) => (
      current?.mode === "settings" && current.id === id
        ? { ...current, tab, version: version || current.version }
        : { mode: "settings", id, tab, version, key: Date.now() }
    ));
  }

  function managerDm(team: Team | null | undefined) {
    return (team?.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly) || null;
  }

  function jumpTo(seq: number) {
    setStickTo(false);
    setJump({ seq, n: Date.now() });
  }

  async function openPeer(tid: string, kind: string, peer: string) {
    setNavWait(true);
    try {
      const team = teamsRef.current.find((item) => item.team_id === tid);
      if (!team) return;
      if (kind === "manager") {
        const found = (team.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly);
        if (!found) throw new Error(tRef.current("err.noManagerConv"));
        await showConv(team.team_id, found.conversation_id);
        return;
      }
      if ((kind !== "member" && kind !== "avatar") || !peer) return;
      const opened = await openConversation(team.team_id, kind === "member" ? "member_dm" : "avatar_dm", peer);
      adopt(team.team_id, opened);
      await showConv(team.team_id, opened.conversation_id);
    } finally {
      setNavWait(false);
    }
  }

  const team = teams.find((item) => item.team_id === teamId) || null;
  const conv = (team?.conversations || []).find((item) => item.conversation_id === convId) || null;
  const settingsTeam = sheet?.mode === "settings" ? teams.find((item) => item.team_id === sheet.id) || null : null;
  const selfAvatar = !!(team && conv && isSelfAvatar(team, conv));
  const avatarOff = selfAvatar && !team?.avatar?.enabled;
  const managerOff = !!(team && conv && isAdmin(team, hubs) && conv.type === "manager_dm" && !conv.readonly && !team.manager?.enabled);
  const setupOff = avatarOff || managerOff;
  const locked = !!(conv && (conv.readonly || conv.closed || setupOff));
  const sheetTitle = sheet?.mode === "teams" ? "teamsTitle" : sheet?.mode === "settings" ? "settingsTitle" : undefined;
  const waiting = pendingCards(team, conv, messages, hubs, plan, planLoaded);
  const feedWait = navWait || (boot && messages.length === 0);
  const agentInfo = setupOff ? null : convAgentInfo(team, conv, hubs, t);
  const goSettingsText = t("feed.goSettings");

  return (
    <>
      <ErrorBar text={error} onClose={() => setError("")} />
      <div className="app">
        <Sidebar
          teams={teams}
          hubs={hubs}
          convId={convId}
          teamsOn={sheet?.mode === "teams"}
          onSettings={(id) => openSettings(id)}
          onTeams={() => setSheet({ mode: "teams", key: Date.now() })}
          onOpen={(tid, cid) => run(async () => {
            setError("");
            await showConv(tid, cid);
          })}
          onAdd={(kind, url, form) => run(async () => {
            if (kind !== "admin" && kind !== "invite") {
              setError(t("err.unrecognizedUrl"));
              return;
            }
            const reset = () => {
              form.reset();
              form.querySelector("input")?.dispatchEvent(new Event("input", { bubbles: true }));
            };
            if (kind === "admin") {
              const claimed = await bindHub(url);
              setError("");
              await refreshState(true);
              reset();
              setSheet({ mode: "teams", key: Date.now(), hubId: claimed.hub_id });
              return;
            }
            const joined = await joinTeam(url);
            view.current.teamId = joined.team_id;
            view.current.convId = "";
            view.current.stick = true;
            setStick(true);
            setError("");
            await refreshState(true);
            reset();
          })}
        />
        <main className="main" aria-label={t("main.label")}>
          <Header team={team} conv={conv} hubs={hubs} railOn={railOn && !!conv} onToggle={() => setRailOn((value) => !value)} onMembers={() => { if (team) openSettings(team.team_id); }} />
          <Feed
            teams={teams}
            hubs={hubs}
            team={team}
            conv={conv}
            messages={messages}
            stick={stick}
            jump={jump}
            plan={plan}
            planLoaded={planLoaded}
            waiting={feedWait}
            onStick={setStickTo}
            onError={show}
            onPlan={(version) => { if (team) openSettings(team.team_id, "project", version); }}
            onConfirm={(draftId) => {
              if (!team) return Promise.resolve();
              const tid = team.team_id;
              return run(async () => {
                await confirmPlan(tid, draftId);
                setError("");
                await refreshState(true);
              });
            }}
            onAgent={() => { if (team) openSettings(team.team_id, "team"); }}
            onRetry={(messageId) => {
              if (!team) return Promise.resolve();
              const tid = team.team_id;
              const cid = view.current.convId;
              return run(async () => {
                await retryManager(tid, messageId);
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
              run(async () => {
                setError("");
                await openPeer(team.team_id, kind, peer);
              });
            }}
            onAnswer={(cardId: string, answers: AnswerItem[]) => {
              const tid = view.current.teamId;
              const cid = view.current.convId;
              return enqueue(async () => {
                await answerCard(tid, cid, cardId, answers);
                setError("");
                if (view.current.convId === cid) {
                  view.current.stick = true;
                  setStick(true);
                  await loadMessages();
                }
              });
            }}
          />
          <div className="float">
            {agentInfo ? (
              <div id="agentState" className={`agent-bar ${agentInfo.tone}`} data-state={agentInfo.tone} role="status" aria-live="polite">
                <i className={`ph ph-${agentInfo.icon}`} aria-hidden="true" />
                <span>{agentInfo.text}</span>
              </div>
            ) : null}
            <button
              id="pending"
              type="button"
              hidden={!waiting.length}
              aria-label={t("float.locatePending", { count: waiting.length })}
              onClick={() => { if (waiting[0]) jumpTo(waiting[0].seq); }}
            >
              <i className="ph ph-flag" aria-hidden="true" />
              <span>{t("float.pendingCount", { count: waiting.length })}</span>
              <i className="ph ph-gps-fix" aria-hidden="true" />
            </button>
            <p id="frozen" role="status" hidden={!locked}>
              {conv?.closed ? t("float.closed") : setupOff ? t("float.setupFirst", { who: avatarOff ? "avatar" : "manager" }) : t("float.readonly")}
              {setupOff ? <button className="act line" type="button" aria-label={t("common.actionOf", { action: goSettingsText, name: team?.name || team?.team_id || "" })} onClick={() => team && openSettings(team.team_id, "team")}>{goSettingsText}</button> : null}
            </p>
            <PeerTabs
              team={team}
              conv={conv}
              hubs={hubs}
              onPick={(which, peerId) => {
                if (!team) return;
                run(async () => {
                  setError("");
                  if (which === "agent" && !agentOn(team, peerId)) return;
                  await openPeer(team.team_id, which === "person" ? "member" : peerAgent(team, peerId), peerId);
                });
              }}
            />
            <Composer
              ref={composer}
              hidden={!conv || locked}
              team={team}
              conv={conv}
              onError={show}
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
            />
          </div>
          <Rail
            open={railOn && !!conv}
            team={team}
            conv={conv}
            messages={messages}
            onClose={() => setRailOn(false)}
            onJump={jumpTo}
            onError={show}
          />
        </main>
      </div>
      <Mask open={!!sheet} id="overlay" label={t("common.closeDialog")} onBackdrop={() => setSheet(null)}>
        <div
          className={`dlg${sheet && sheet.mode !== "settings" ? " mid" : ""}`}
          id="sheet"
          role="dialog"
          aria-modal="true"
          {...(sheetTitle ? { "aria-labelledby": sheetTitle } : { "aria-label": t("common.dialog") })}
        >
          {sheet?.mode === "teams" ? (
            <TeamsSheet
              key={sheet.key}
              ref={teamsSheetRef}
              hubs={hubs}
              teams={teams}
              initialHubId={sheet.hubId}
              onClose={() => setSheet(null)}
              onCreate={async (hubId, name, utcOffset, language) => {
                try {
                  await enqueue(async () => {
                    const created = await createTeam(hubId, name, utcOffset, language);
                    setError("");
                    await refreshState(true);
                    setSheet(null);
                    const createdTeam = teamsRef.current.find((item) => item.team_id === created.team_id);
                    const dm = managerDm(createdTeam);
                    if (dm) await showConv(created.team_id, dm.conversation_id);
                  });
                } catch (err) {
                  show(err);
                  throw err;
                }
              }}
              onOpen={async (tid) => {
                try {
                  await enqueue(async () => {
                    const next = teamsRef.current.find((item) => item.team_id === tid);
                    const group = (next?.conversations || []).find((item) => item.type === "group");
                    if (next) await showConv(next.team_id, group?.conversation_id || "");
                  });
                  setSheet(null);
                } catch (err) {
                  show(err);
                }
              }}
            />
          ) : null}
          {sheet?.mode === "settings" && settingsTeam ? (
            <SettingsSheet
              key={sheet.key}
              ref={settingsRef}
              team={settingsTeam}
              hubs={hubs}
              version={sheet.version}
              tab={sheet.tab}
              revision={revision}
              onClose={() => setSheet(null)}
              onTab={(tab) => setSheet({ ...sheet, tab })}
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
                  setSheet(null);
                  const dm = managerDm(current);
                  if (dm) await showConv(tid, dm.conversation_id);
                  return;
                }
                const sent = await testAvatar(tid);
                setSheet(null);
                await showConv(tid, sent.conversation_id);
              })}
              onDm={(tid, peer) => enqueue(async () => {
                setError("");
                await openPeer(tid, "member", peer);
                setSheet(null);
              })}
              onInvite={(tid, name) => enqueue(() => inviteMember(tid, name).then((saved) => saved.url))}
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
                setSheet(null);
                setError("");
                await refreshState(true);
              })}
              onUnregister={(tid) => ask(t("ask.unregister"), async () => {
                await unregisterTeam(tid);
                setSheet(null);
                setError("");
                await refreshState(true);
              })}
              onDelete={(tid) => {
                const current = teamsRef.current.find((item) => item.team_id === tid);
                const path = current ? `${teamPath(current, hubs)}/${current.name || current.team_id}` : t("ask.thisTeam");
                ask(t("ask.deleteTeam", { path }), async () => {
                  await deleteTeam(tid);
                  setSheet(null);
                  setError("");
                  await refreshState(true);
                });
              }}
            />
          ) : null}
        </div>
      </Mask>
      <Mask open={confirmOpen} id="confirm" label={t("common.closeConfirm")} onBackdrop={() => { if (!confirmBusy) closeConfirm(); }}>
        <Confirm text={confirmText} busy={confirmBusy} onNo={() => { if (!confirmBusy) closeConfirm(); }} onYes={() => {
          const job = pending.current;
          if (!job || confirmBusy) return;
          pending.current = null;
          setConfirmBusy(true);
          void enqueue(async () => { await job(); }).catch(show).finally(() => {
            setConfirmBusy(false);
            setConfirmOpen(false);
          });
        }} />
      </Mask>
    </>
  );
}
