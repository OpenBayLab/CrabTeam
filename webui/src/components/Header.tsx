import { convTitle, memberName, peerOnline, rowKey } from "../derive";
import { useI18n } from "../i18n";
import type { Conversation, Project } from "../types";

export function Header({
  project,
  conv,
  railOn,
  onBack,
  onToggle,
  onMembers,
}: {
  project: Project | null;
  conv: Conversation | null;
  railOn: boolean;
  onBack: () => void;
  onToggle: () => void;
  onMembers: () => void;
}) {
  const { t } = useI18n();
  let title = "CrabTeam";
  if (project && conv) {
    const key = rowKey(project, conv);
    title = key.startsWith("p:") ? memberName(project, key.slice(2), t) : convTitle(project, conv, t);
  } else if (project) title = project.name || project.project_id;
  const extra = [conv?.readonly ? t("common.readonly") : "", conv?.closed ? t("common.closed") : ""].filter(Boolean);
  const members = project?.members || [];
  const onlineMembers = members.filter((member) => member.online);
  const offlineMembers = members.filter((member) => !member.online);
  const show = !!(project && conv);
  const online = !!(project && conv && peerOnline(project, conv));
  return (
    <header>
      <button
        className="act ghost ico"
        id="chatBack"
        type="button"
        aria-label={t("board.backToList")}
        data-tip={t("board.backToList")}
        onClick={onBack}
      >
        <i className="ph ph-arrow-left" aria-hidden="true" />
      </button>
      <div className="head">
        <h1 id="title" title={`${project?.name || ""} · ${title}`}>
          <span id="chatProject">{project?.name}</span>
          <span className="title-separator" aria-hidden="true">·</span>
          <span id="chatName">{title}</span>
        </h1>
        <small id="sub" hidden={!show}>
          {conv?.type === "group" ? (
            onlineMembers.length || offlineMembers.length ? (
              <button type="button" className="pres-btn" data-tip={t("header.viewMembers")} onClick={onMembers}>
                {onlineMembers.length ? (
                  <span className="pres">
                    <i className="lamp ok" aria-hidden="true" />
                    {t("header.onlineCount", { count: onlineMembers.length })}
                  </span>
                ) : null}
                {offlineMembers.length ? (
                  <span className="pres pres-off">
                    {t("header.offlineCount", { count: offlineMembers.length })}
                  </span>
                ) : null}
              </button>
            ) : null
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
        data-tip={railOn && conv ? t("common.closeOf", { name: t("rail.label") }) : t("rail.label")}
        aria-expanded={railOn && !!conv}
        aria-controls="rail"
        onClick={onToggle}
      >
        <i className="ph ph-dots-three" aria-hidden="true" />
      </button>
    </header>
  );
}
