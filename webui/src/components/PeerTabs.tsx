import { agentOn, memberName, peerAgent, rowKey, unread } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, HubInfo, Team } from "../types";
import { Liquid } from "./Liquid";

export function PeerTabs({
  team,
  conv,
  hubs,
  onPick,
}: {
  team: Team | null;
  conv: Conversation | null;
  hubs: HubInfo[];
  onPick: (which: "person" | "agent", peerId: string) => void;
}) {
  const { locale, t } = useI18n();
  if (!team || !conv) return null;
  const key = rowKey(team, conv, hubs);
  if (!key.startsWith("p:")) return null;
  const peerId = key.slice(2);
  const kind = peerAgent(team, peerId);
  const on = agentOn(team, peerId);
  const person = (team.conversations || []).find((item) => item.type === "member_dm" && rowKey(team, item, hubs) === key);
  const agent = (team.conversations || []).find((item) => item.type !== "member_dm" && rowKey(team, item, hubs) === key);
  const personOn = conv.type === "member_dm";
  const hint = kind === "manager" ? t("peer.managerOff") : t("peer.avatarOff");
  const name = memberName(team, peerId, t);
  const agentLabel = kind === "manager" ? "manager" : t("conv.memberAvatar", { name });
  const personN = personOn ? 0 : (person ? unread(person) : 0);
  const agentN = personOn && agent ? unread(agent) : 0;
  return (
    <Liquid id="peerTabs" label={t("peer.navLabel")} instantKey={`${team.team_id}:${peerId}:${name}:${locale}`}>
      <button
        type="button"
        className={`peer-person${personOn ? " on" : ""}`}
        aria-current={personOn ? "true" : undefined}
        aria-label={personN ? t("side.convUnread", { title: name, count: personN }) : undefined}
        onClick={() => onPick("person", peerId)}
      >
        <span className="tit-box">
          <i className="ph-fill ph-user peer-ic" aria-hidden="true" />
          <span>{name}</span>
          {personN ? <i className="unread-dot" aria-hidden="true" /> : null}
        </span>
      </button>
      <button
        type="button"
        className={`peer-agent${personOn ? "" : " on"}`}
        disabled={!on}
        data-tip={on ? undefined : hint}
        aria-current={personOn ? undefined : "true"}
        aria-label={agentN ? t("side.convUnread", { title: agentLabel, count: agentN }) : undefined}
        onClick={() => { if (on) onPick("agent", peerId); }}
      >
        <span className="tit-box">
          <i className="ph-fill ph-robot peer-ic ai-ic" aria-hidden="true" />
          <span>{agentLabel}</span>
          {agentN ? <i className="unread-dot" aria-hidden="true" /> : null}
        </span>
      </button>
    </Liquid>
  );
}
