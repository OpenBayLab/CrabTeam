import { convTitle, memberName, peerOnline, rowKey } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, HubInfo, Member, Team } from "../types";
import { Face } from "./Face";

function Cluster({ text, members }: { text: string; members: Member[] }) {
  if (!members.length) return null;
  const shown = members.length > 10 ? members.slice(0, 10) : members;
  const extra = members.length - shown.length;
  return (
    <span className="pres">
      {text}
      <span className="faces">
        {shown.map((member) => <Face key={member.user_id} id={member.user_id} name={member.display_name} size="xs" />)}
        {extra ? <i className="face xs more">+{extra}</i> : null}
      </span>
    </span>
  );
}

export function Header({
  team,
  conv,
  hubs,
  railOn,
  onToggle,
  onMembers,
}: {
  team: Team | null;
  conv: Conversation | null;
  hubs: HubInfo[];
  railOn: boolean;
  onToggle: () => void;
  onMembers: () => void;
}) {
  const { t } = useI18n();
  let title = "CrabTeam";
  if (team && conv) {
    const key = rowKey(team, conv, hubs);
    title = key.startsWith("p:") ? memberName(team, key.slice(2), t) : convTitle(team, conv, t);
  } else if (team) title = team.name || team.team_id;
  const extra = [conv?.readonly ? t("common.readonly") : "", conv?.closed ? t("common.closed") : ""].filter(Boolean);
  const members = team?.members || [];
  const onlineMembers = members.filter((member) => member.online);
  const offlineMembers = members.filter((member) => !member.online);
  const show = !!(team && conv);
  const online = !!(team && conv && peerOnline(team, conv));
  return (
    <header>
      <div className="head">
        <h1 id="title">{title}</h1>
        <small id="sub" hidden={!show}>
          {conv?.type === "group" ? (
            <button type="button" className="pres-btn" title={t("header.viewMembers")} aria-haspopup="dialog" onClick={onMembers}>
              <Cluster text={t("header.onlineCount", { count: onlineMembers.length })} members={onlineMembers} />
              <Cluster text={t("header.offlineCount", { count: offlineMembers.length })} members={offlineMembers} />
            </button>
          ) : (
            <span className="live" role="status"><i className={`lamp${online ? " ok" : ""}`} aria-hidden="true" />{online ? t("common.online") : t("common.offline")}</span>
          )}
          {extra.length ? <span className="sub-txt" role="status">{extra.join(" · ")}</span> : null}
        </small>
      </div>
      <button
        className={`act ghost ico${railOn ? " on" : ""}`}
        id="more"
        type="button"
        hidden={!conv}
        aria-label={t("header.more")}
        aria-expanded={railOn && !!conv}
        aria-controls="rail"
        onClick={onToggle}
      >
        <span className="dots" aria-hidden="true"><i /><i /><i /></span>
      </button>
    </header>
  );
}
