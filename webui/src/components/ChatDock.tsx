import { useState, type CSSProperties, type RefObject } from "react";
import {
  agentOn,
  clipText,
  convAgentInfo,
  clock,
  hubText,
  isAdmin,
  isSelfAvatar,
  msgPreview,
  peerAgent,
  pendingCards,
  pickRowConv,
  rowIsAi,
  rowKey,
  rowLastMsg,
  rowTitle,
  rowUnread,
  teamRows,
  type ConvRow,
} from "../derive";
import { useI18n } from "../i18n";
import type { AnswerItem, Conversation, HubInfo, Message, PlanDoc, Team } from "../types";
import { Composer, type ComposerHandle } from "./Composer";
import { Feed } from "./Feed";
import { Header } from "./Header";
import { PeerTabs } from "./PeerTabs";
import { Rail } from "./Rail";

export function ChatDock({
  teams,
  hubs,
  team,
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
  teams: Team[];
  hubs: HubInfo[];
  team: Team | null;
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
  onOpenConv: (teamId: string, convId: string) => void;
  onToggleRail: () => void;
  onCloseRail: () => void;
  onMembers: () => void;
  onSettings: () => void;
  onPlan: (version: number) => void;
  onConfirm: (draftId: string, seq: number) => Promise<unknown>;
  onRetry: (messageId: string) => Promise<unknown>;
  onPeer: (kind: string, peer: string) => void;
  onAnswer: (cardId: string, seq: number, answers: AnswerItem[]) => Promise<void>;
  onSend: (text: string, files: File[]) => Promise<void>;
  onStick: (stick: boolean) => void;
  onJump: (seq: number) => void;
  onError: (err: unknown) => void;
}) {
  const { t } = useI18n();
  const [roOpen, setRoOpen] = useState<Record<string, boolean>>({});

  const inRoom = Boolean(team && conv && (team.conversations || []).some((c) => c.conversation_id === conv.conversation_id));
  const selfAvatar = Boolean(team && conv && isSelfAvatar(team, conv));
  const avatarOff = selfAvatar && !team?.avatar?.enabled;
  const managerOff = Boolean(team && conv && isAdmin(team, hubs) && conv.type === "manager_dm" && !conv.readonly && !team.manager?.enabled);
  const setupOff = avatarOff || managerOff;
  const locked = Boolean(conv && (conv.readonly || conv.closed || setupOff));
  const waiting = pendingCards(team, conv, messages, hubs, plan, planLoaded);
  const showPeerTabs = Boolean(team && conv && rowKey(team, conv, hubs).startsWith("p:"));
  const agentInfo = setupOff ? null : convAgentInfo(team, conv, hubs, t);
  const goSettingsText = t("feed.goSettings");

  const activeConvId = conv?.conversation_id || "";
  const rows = team ? teamRows(team, hubs, messagesByConv) : [];
  const live = rows.filter((row) => !row.key.startsWith("ro:"));
  const ros = rows.filter((row) => row.key.startsWith("ro:"));
  const roShown = Boolean(team && roOpen[team.team_id]);
  const roN = ros.reduce((sum, row) => sum + rowUnread(row, activeConvId), 0);
  const admin = Boolean(team && isAdmin(team, hubs));
  const roTip = admin
    ? t(roShown ? "side.hideManagerRo" : "side.showManagerRo")
    : t(roShown ? "side.hideAvatarRo" : "side.showAvatarRo");

  function renderConvCard(currentTeam: Team, row: ConvRow, ro: boolean) {
    const picked = pickRowConv(currentTeam, row, activeConvId);
    if (!picked) return null;
    const count = rowUnread(row, activeConvId);
    const title = rowTitle(currentTeam, row, t);
    const { msg, conv: srcConv } = rowLastMsg(row, messagesByConv);
    const preview = msg ? clipText(msgPreview(msg, isSelfAvatar(currentTeam, srcConv || picked), t), 44) : t("board.noMessagesYet");
    const at = msg ? clock(msg.created_at) : "";
    const pin = rowIsAi(row) || picked.type === "group";
    const cls = `conv-card${ro ? " is-ro" : ""}${count && !ro ? " is-unread" : ""}${pin ? " is-pin" : ""}`;
    return (
      <button
        key={row.key}
        type="button"
        className={cls}
        aria-label={count ? t("side.convUnread", { title, count }) : title}
        onClick={() => onOpenConv(currentTeam.team_id, picked.conversation_id)}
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
      hidden={!team}
    >
      <div className="chat-list-view" id="chatListView" hidden={inRoom}>
        <div className="chat-list-head" id="chatListHead">
          <h2>{t("board.chatList")}</h2>
          {team && ros.length ? (
            <button
              type="button"
              className="act ghost ico ro-btn"
              aria-pressed={roShown}
              aria-label={roTip}
              data-tip={roTip}
              onClick={() => setRoOpen((prev) => ({ ...prev, [team.team_id]: !roShown }))}
            >
              <i className={`ph ph-${roShown ? "eye" : "eye-slash"}`} aria-hidden="true" />
              {!roShown && roN ? <span className="u-dot muted" aria-hidden="true" /> : null}
            </button>
          ) : null}
        </div>
        <div className="chat-list-body" id="chatListBody">
          {team?.hub_status === "failed" ? (
            <div className="chat-reconn" role="status">
              <i className="ph ph-wifi-slash" aria-hidden="true" />
              <span>{hubText("failed", t)}</span>
            </div>
          ) : null}
          {team ? live.map((row) => renderConvCard(team, row, false)) : null}
          {team && roShown ? ros.map((row) => renderConvCard(team, row, true)) : null}
        </div>
      </div>

      <div className="chat-room-view" id="chatRoomView" hidden={!inRoom}>
        <Header
          team={team}
          conv={conv}
          hubs={hubs}
          railOn={railOn && !!conv}
          onBack={onBackToList}
          onToggle={onToggleRail}
          onMembers={onMembers}
        />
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
                  <span>{agentInfo.text}</span>
                </div>
              ) : null}
              <PeerTabs
                team={team}
                conv={conv}
                hubs={hubs}
                onPick={(which, peerId) => {
                  if (!team) return;
                  if (which === "agent" && !agentOn(team, peerId)) return;
                  onPeer(which === "person" ? "member" : peerAgent(team, peerId), peerId);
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
                aria-label={t("common.actionOf", { action: goSettingsText, name: team?.name || team?.team_id || "" })}
                onClick={onSettings}
              >
                {goSettingsText}
              </button>
            ) : null}
          </p>
          <Composer
            ref={composerRef}
            hidden={!conv || locked}
            team={team}
            conv={conv}
            onError={onError}
            onSend={onSend}
          />
        </div>
        <Rail
          open={railOn && !!conv}
          team={team}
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
