import { useEffect, useRef, useState } from "react";
import { hubText, teamActionCount, teamChatUnread } from "../derive";
import { useI18n, type Locale } from "../i18n";
import type { HubInfo, Message, ProjectView, Team } from "../types";
import { Logo } from "./Logo";

export const GITHUB_REPO_URL = "https://github.com/OpenBayLab/CrabTeam";
export const APP_VERSION = __APP_VERSION__;

const UI_LANGUAGES: { id: Locale; label: string }[] = [
  { id: "en", label: "English" },
  { id: "zh-CN", label: "中文" },
];

export function Sidebar({
  teams,
  hubs,
  teamId,
  convId,
  teamsOn,
  collapsed,
  projectsByTeam,
  projectsLoaded,
  messagesByConv,
  onSelectTeam,
  onTeams,
  onCollapse,
}: {
  teams: Team[];
  hubs: HubInfo[];
  teamId: string;
  convId: string;
  teamsOn: boolean;
  collapsed: boolean;
  projectsByTeam: Record<string, ProjectView>;
  projectsLoaded: Record<string, boolean>;
  messagesByConv: Record<string, Message[]>;
  onSelectTeam: (teamId: string) => void;
  onTeams: () => void;
  onCollapse: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const [langOpen, setLangOpen] = useState(false);
  const langWrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!langOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (!langWrap.current?.contains(ev.target as Node | null)) setLangOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.stopPropagation();
        setLangOpen(false);
        document.getElementById("uiLangBtn")?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [langOpen]);

  useEffect(() => {
    if (collapsed) setLangOpen(false);
  }, [collapsed]);

  const currentLang = UI_LANGUAGES.find((item) => item.id === locale) ?? UI_LANGUAGES[0];

  return (
    <aside
      className={`side${collapsed ? " is-collapsed" : ""}`}
      id="sidebar"
      aria-label={t("side.label")}
      inert={collapsed}
      aria-hidden={collapsed || undefined}
    >
      <div className="side-inner">
        <div className="ws">
          <a
            className="ws-link"
            id="wsLink"
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("ui.githubLink")}
          >
            <Logo variant="light" size={26} className="ws-logo" />
            <span className="ws-title">
              <span className="ws-brand">CrabTeam</span>
              <small className="ws-ver">{APP_VERSION}</small>
            </span>
          </a>
          <button
            className="act ghost ico side-toggle"
            id="sideCollapseBtn"
            type="button"
            aria-label={t("side.collapseSidebar")}
            data-tip={t("side.collapseSidebar")}
            onClick={onCollapse}
          >
            <i className="ph ph-sidebar-simple" aria-hidden="true" />
          </button>
        </div>
        <nav id="teams" aria-label={t("side.nav")}>
        {teams.map((team) => {
          const on = teamId === team.team_id;
          const proj = projectsByTeam[team.team_id];
          const loaded = Boolean(projectsLoaded[team.team_id]);
          const cnt = teamActionCount(team, hubs, proj, loaded, messagesByConv, t);
          const { live, ro } = teamChatUnread(team, hubs, convId);
          const failed = team.hub_status === "failed";
          const quiet = !cnt && !live && !failed && Boolean(proj?.plan);
          const name = team.name || team.team_id;
          return (
            <div className="tm-row-wrap" key={team.team_id}>
              <button
                type="button"
                className={`tm-item${on ? " on" : ""}${quiet ? " is-quiet" : ""}`}
                aria-current={on ? "page" : undefined}
                aria-label={name}
                onClick={() => onSelectTeam(team.team_id)}
              >
                <span className="tm-main">
                  <span className="tm-nm">{name}</span>
                  {failed ? (
                    <span className="tm-sub" role="status">
                      <i className="ph ph-wifi-slash" aria-hidden="true" />
                      {hubText("failed", t)}
                    </span>
                  ) : null}
                </span>
                <span className="tm-tail">
                  {live ? (
                    <span className="tm-stat" data-tip={t("side.unread")}>
                      <i className="ph ph-chat-circle" aria-hidden="true" />
                      <span>{live}</span>
                    </span>
                  ) : ro ? (
                    <span className="tm-stat is-ro" data-tip={t("side.readonlyUnread")}>
                      <i className="ph ph-chat-circle" aria-hidden="true" />
                      <span>{ro}</span>
                    </span>
                  ) : null}
                  {cnt ? (
                    <span className="tm-stat" data-tip={t("board.tabTodos")}>
                      <i className="ph ph-check-circle" aria-hidden="true" />
                      <span>{cnt}</span>
                    </span>
                  ) : null}
                </span>
              </button>
            </div>
          );
        })}
      </nav>
      <div className="dock">
        <button
          className={`dock-btn${teamsOn ? " on" : ""}`}
          id="teamsBtn"
          type="button"
          aria-haspopup="dialog"
          aria-expanded={teamsOn}
          aria-controls="sheet"
          onClick={onTeams}
        >
          <i className="ph ph-plus" aria-hidden="true" />
          <span id="teamsBtnText">{t("teams.addOrCreate")}</span>
        </button>
        <div ref={langWrap} className={`lang-pick dock-lang${langOpen ? " on" : ""}`} id="langPick">
          <button
            type="button"
            id="uiLangBtn"
            className="dock-btn lang-pick-b"
            aria-label={t("ui.languageGroup")}
            data-tip={t("ui.languageGroup")}
            aria-haspopup="listbox"
            aria-expanded={langOpen}
            aria-controls="uiLangList"
            onClick={() => setLangOpen((prev) => !prev)}
          >
            <i className="ph ph-globe" aria-hidden="true" />
            <span id="uiLangLabel">{currentLang.label}</span>
          </button>
          <div id="uiLangList" className="lang-pick-m" role="listbox" aria-label={t("ui.languageGroup")} hidden={!langOpen}>
            {UI_LANGUAGES.map((opt) => (
              <button
                type="button"
                role="option"
                key={opt.id}
                className={locale === opt.id ? "on" : ""}
                aria-selected={locale === opt.id}
                onClick={() => {
                  setLocale(opt.id);
                  setLangOpen(false);
                }}
              >
                <span>{opt.label}</span>
                {locale === opt.id ? <i className="ph ph-check" aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        </div>
      </div>
      </div>
    </aside>
  );
}
