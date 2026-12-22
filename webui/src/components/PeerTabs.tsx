import { agentOn, memberName, rowKey, unread } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, Project } from "../types";
import { Liquid } from "./Liquid";

export function PeerTabs({
  project,
  conv,
  onPick,
}: {
  project: Project | null;
  conv: Conversation | null;
  onPick: (which: "person" | "agent", peerId: string) => void;
}) {
  const { locale, t } = useI18n();
  if (!project || !conv || conv.closed) return null;
  const key = rowKey(project, conv);
  if (!key.startsWith("p:")) return null;
  const peerId = key.slice(2);
  const on = agentOn(project, peerId);
  const person = (project.conversations || []).find((item) => item.type === "member_dm" && rowKey(project, item) === key);
  const agent = (project.conversations || []).find((item) => item.type !== "member_dm" && rowKey(project, item) === key);
  const personOn = conv.type === "member_dm";
  const hint = t("peer.avatarOff");
  const name = memberName(project, peerId, t);
  const agentLabel = t("conv.memberAvatar", { name });
  const personN = personOn ? 0 : (person ? unread(person) : 0);
  const agentN = personOn && agent ? unread(agent) : 0;
  return (
    <Liquid id="peerTabs" label={t("peer.navLabel")} instantKey={`${project.projectKey}:${peerId}:${name}:${locale}`}>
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
