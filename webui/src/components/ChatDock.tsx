import { useEffect, useState, type CSSProperties, type RefObject } from "react";
import {
  agentOn,
  clipText,
  convAgentInfo,
  clock,
  hubText,
  isAdmin,
  isSelfAvatar,
  msgPreview,
  pendingCards,
  pickRowConv,
  rowIsAi,
  rowKey,
  rowLastMsg,
  rowTitle,
  rowUnread,
  projectRows,
  type ConvRow,
} from "../derive";
import { useI18n } from "../i18n";
import type { AnswerItem, Conversation, HubInfo, Message, PlanDoc, Project } from "../types";
import { Composer, type ComposerHandle } from "./Composer";
import { Feed } from "./Feed";
import { Header } from "./Header";
import { PeerTabs } from "./PeerTabs";
import { Rail } from "./Rail";

function Elapsed({ start }: { start: number }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const s = Math.max(0, Math.floor((now - start) / 1000));
  const pad = (v: number) => String(v).padStart(2, "0");
  return <span className="run-time" data-tip={t("agentBar.elapsed")}>
    <i className="ph ph-clock" aria-hidden="true" />
    <span role="timer" aria-label={t("agentBar.elapsed")}>{s >= 3600 ? Math.floor(s / 3600) + ":" : ""}{pad(Math.floor(s / 60) % 60)}:{pad(s % 60)}</span>
  </span>;
}

export function ChatDock({
  projects,
  hubs,
  project,
  conv,
  messages,
  messagesByConv,
  stick,
  jump,
  plan,
  planLoaded,
  feedWait,
  railOn,
  composerRef,
  style,
  snapping,
  onBackToList,
  onOpenConv,
  onToggleRail,
  onCloseRail,
  onMembers,
  onSettings,
  onPlan,
  onConfirm,
  onRetry,
  onPeer,
  onAnswer,
  onSend,
  onStick,
  onJump,
  onError,
}: {
  projects: Project[];
  hubs: HubInfo[];
  project: Project | null;
  conv: Conversation | null;
  messages: Message[];
  messagesByConv: Record<string, Message[]>;
  stick: boolean;
  jump: { seq: number; n: number } | null;
  plan: PlanDoc | null;
  planLoaded: boolean;
  feedWait: boolean;
  railOn: boolean;
  composerRef: RefObject<ComposerHandle | null>;
  style?: CSSProperties;
  snapping?: boolean;
  onBackToList: () => void;
  onOpenConv: (projectId: string, convId: string) => void;
  onToggleRail: () => void;
  onCloseRail: () => void;
  onMembers: () => void;
  onSettings: () => void;
  onPlan: (version: number) => void;
  onConfirm: (draftId: string, seq: number) => Promise<unknown>;
  onRetry: (messageId: string) => Promise<unknown>;
  onPeer: (kind: string, peer: string) => void;
  onAnswer: (cardId: string, seq: number, answers: AnswerItem[]) => Promise<void>;
  onSend: (tid: string, cid: string, text: string, fileIds: string[]) => Promise<void>;
  onStick: (stick: boolean) => void;
  onJump: (seq: number) => void;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [roOpen, setRoOpen] = useState<Record<string, boolean>>({});

  const inRoom = Boolean(project && conv && (project.conversations || []).some((c) => c.conversationKey === conv.conversationKey));
  const selfAvatar = Boolean(project && conv && isSelfAvatar(project, conv));
  const avatarOff = selfAvatar && !project?.avatar?.enabled;
  const managerOff = Boolean(project && conv && isAdmin(project, hubs) && conv.type === "manager_dm" && !conv.readonly && !project.manager?.enabled);
  const setupOff = avatarOff || managerOff;
  const locked = Boolean(conv && (conv.readonly || conv.closed || setupOff));
  const waiting = pendingCards(project, conv, messages, hubs, plan, planLoaded);
  const showPeerTabs = Boolean(project && conv && !conv.closed && rowKey(project, conv).startsWith("p:"));
  const agentInfo = setupOff ? null : convAgentInfo(project, conv, hubs, t);
  const goSettingsText = t("feed.goSettings");

  const activeConvId = conv?.conversationKey || "";
  const rows = project ? projectRows(project, hubs, messagesByConv) : [];
  const live = rows.filter((row) => !row.key.startsWith("ro:"));
  const ros = rows.filter((row) => row.key.startsWith("ro:"));
  const roShown = Boolean(project && roOpen[project.projectKey]);
  const roN = ros.reduce((sum, row) => sum + rowUnread(row, activeConvId), 0);
  const admin = Boolean(project && isAdmin(project, hubs));
  const roTip = admin
    ? t(roShown ? "side.hideManagerRo" : "side.showManagerRo")
    : t(roShown ? "side.hideAvatarRo" : "side.showAvatarRo");

  function renderConvCard(currentProject: Project, row: ConvRow, ro: boolean) {
    const picked = pickRowConv(currentProject, row, activeConvId);
    if (!picked) return null;
    const count = rowUnread(row, activeConvId);
    const title = rowTitle(currentProject, row, t);
    const { msg, conv: srcConv } = rowLastMsg(row, messagesByConv);
    const preview = msg ? clipText(msgPreview(msg, isSelfAvatar(currentProject, srcConv || picked), t), 44) : t("board.noMessagesYet");
    const at = msg ? clock(msg.created_at) : "";
    const pin = rowIsAi(row) || picked.type === "group";
    const cls = `conv-card${ro ? " is-ro" : ""}${count && !ro ? " is-unread" : ""}${pin ? " is-pin" : ""}`;
    return (
      <button
        key={row.key}
        type="button"
        className={cls}
        aria-label={count ? t("side.convUnread", { title, count }) : title}
        onClick={() => onOpenConv(currentProject.projectKey, picked.conversationKey)}
      >
        <span className="conv-card-top">
          <span className="conv-card-nm">{title}</span>
          {rowIsAi(row) ? <i className="ai" aria-hidden="true">AI</i> : null}
          {ro ? <i className="ph ph-eye ro-eye" aria-hidden="true" /> : null}
          {count ? <span className={`u-dot${ro ? " muted" : ""}`} aria-hidden="true" /> : null}
          <span className="conv-card-time">{at}</span>
        </span>
        <span className="conv-card-prev">{preview}</span>
      </button>
    );
  }

  return (
    <main
      className={`main chat-dock${snapping ? " is-snapping" : ""}`}
      id="mainPane"
      aria-label={t("main.label")}
      style={style}
      hidden={!project}
    >
      <div className="chat-list-view" id="chatListView" hidden={inRoom}>
        <div className="chat-list-head" id="chatListHead">
          <h2>{t("board.chatList")}</h2>
          {project && ros.length ? (
            <button
              type="button"
              className="act ghost ico ro-btn"
              aria-pressed={roShown}
              aria-label={roTip}
              data-tip={roTip}
              onClick={() => setRoOpen((prev) => ({ ...prev, [project.projectKey]: !roShown }))}
            >
              <i className={`ph ph-${roShown ? "eye" : "eye-slash"}`} aria-hidden="true" />
              {!roShown && roN ? <span className="u-dot muted" aria-hidden="true" /> : null}
            </button>
          ) : null}
        </div>
        <div className="chat-list-body" id="chatListBody">
          {project?.hub_status === "failed" ? (
            <div className="chat-reconn" role="status">
              <i className="ph ph-wifi-slash" aria-hidden="true" />
              <span>{hubText("failed", t)}</span>
            </div>
          ) : null}
          {project ? live.map((row) => renderConvCard(project, row, false)) : null}
          {project && roShown ? ros.map((row) => renderConvCard(project, row, true)) : null}
        </div>
      </div>

      <div className="chat-room-view" id="chatRoomView" hidden={!inRoom}>
        <Header
          project={project}
          conv={conv}
          railOn={railOn && !!conv}
          onBack={onBackToList}
          onToggle={onToggleRail}
          onMembers={onMembers}
        />
        <Feed
          projects={projects}
          hubs={hubs}
          project={project}
          conv={conv}
          messages={messages}
          stick={stick}
          jump={jump}
          plan={plan}
          planLoaded={planLoaded}
          waiting={feedWait}
          onStick={onStick}
          onError={onError}
          onPlan={onPlan}
          onConfirm={(draftId) => {
            const card = messages.find((m) => m.kind === "plan_confirm" && m.payload?.draft_id === draftId);
            return onConfirm(draftId, card?.seq || 0);
          }}
          onAgent={onSettings}
          onRetry={onRetry}
          onPeer={onPeer}
          onAnswer={(cardId, answers) => {
            const card = messages.find((m) => m.kind === "question_card" && m.message_id === cardId);
            return onAnswer(cardId, card?.seq || 0, answers);
          }}
        />
        <div className="float">
          <button
            id="pending"
            type="button"
            hidden={!waiting.length}
            aria-label={t("float.locatePending", { count: waiting.length })}
            onClick={() => { if (waiting[0]) onJump(waiting[0].seq); }}
          >
            <i className="ph ph-flag" aria-hidden="true" />
            <span>{t("float.pendingCount", { count: waiting.length })}</span>
            <i className="ph ph-gps-fix" aria-hidden="true" />
          </button>
          {showPeerTabs || agentInfo ? (
            <div className="float-bar">
              {agentInfo ? (
                <div id="agentState" className={`agent-bar ${agentInfo.tone}`} data-state={agentInfo.tone} role="status" aria-live="polite">
                  <i className={`ph ph-${agentInfo.icon}`} aria-hidden="true" />
                  <span className="agent-action">{agentInfo.text}</span>
                  {agentInfo.progress ? (
                    <span className="run-metrics" aria-live="off">
                      {agentInfo.progress.step ? <span className="run-step">{t("agentBar.step", { n: agentInfo.progress.step })}</span> : null}
                      <Elapsed key={agentInfo.progress.started_ms} start={agentInfo.progress.started_ms} />
                    </span>
                  ) : null}
                </div>
              ) : null}
              <PeerTabs
                project={project}
                conv={conv}
                onPick={(which, peerId) => {
                  if (!project) return;
                  if (which === "agent" && !agentOn(project, peerId)) return;
                  onPeer(which === "person" ? "member" : "avatar", peerId);
                }}
              />
            </div>
          ) : null}
          <p id="frozen" role="status" hidden={!locked}>
            {conv?.closed ? t("float.closed") : setupOff ? t("float.setupFirst", { who: avatarOff ? "avatar" : "manager" }) : t("float.readonly")}
            {setupOff ? (
              <button
                className="act line"
                type="button"
                aria-label={t("common.actionOf", { action: goSettingsText, name: project?.name || project?.project_id || "" })}
                onClick={onSettings}
              >
                {goSettingsText}
              </button>
            ) : null}
          </p>
          <Composer
            ref={composerRef}
            hidden={!conv || locked}
            project={project}
            conv={conv}
            onError={onError}
            onSend={onSend}
          />
        </div>
        <Rail
          open={railOn && !!conv}
          project={project}
          conv={conv}
          messages={messages}
          onClose={onCloseRail}
          onJump={onJump}
          onError={onError}
        />
      </div>
    </main>
  );
}
