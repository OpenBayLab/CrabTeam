import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SheetTab } from "./DirectorySheet";
import { hubText, projectActionCount, projectChatUnread } from "../derive";
import { useI18n, type Locale } from "../i18n";
import type { Directory, HubInfo, Message, ProgressView, Project } from "../types";
import { Logo } from "./Logo";

export const GITHUB_REPO_URL = "https://github.com/OpenBayLab/CrabTeam";
export const APP_VERSION = __APP_VERSION__;

const UI_LANGUAGES: { id: Locale; label: string }[] = [
  { id: "en", label: "English" },
  { id: "zh-CN", label: "中文" },
];

const menuItems = [
  ["create", "folder-plus", "teams.tabCreate"],
  ["invite", "users-three", "teams.roster"],
  ["rename-team", "pencil-simple", "teams.rename"],
  ["delete", "trash", "teams.delete"],
] as const;

function TeamMenu({ name, onAction }: {
  name: string;
  onAction: (action: typeof menuItems[number][0]) => void;
}) {
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [initial, setInitial] = useState<number | null>(null);
  const open = initial !== null;
  const label = `${t("teams.menu")} · ${name}`;
  const dismiss = () => {
    setInitial(null);
    trigger.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    const button = trigger.current;
    const menu = popup.current;
    if (!button || !menu || initial === null) return;
    const rect = button.getBoundingClientRect();
    const above = rect.bottom + menu.offsetHeight + 12 > innerHeight && rect.top > innerHeight - rect.bottom;
    const top = above ? rect.top - menu.offsetHeight - 5 : rect.bottom + 5;
    menu.style.top = `${Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8))}px`;
    menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;
    menu.style.transformOrigin = above ? "bottom right" : "top right";
    menu.querySelectorAll("button")[initial]?.focus({ preventScroll: true });
    const close = () => setInitial(null);
    const outside = (ev: PointerEvent) => {
      if (!button.contains(ev.target as Node) && !menu.contains(ev.target as Node)) close();
    };
    const nav = button.closest("nav");
    nav?.addEventListener("scroll", close);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    document.addEventListener("pointerdown", outside);
    return () => {
      nav?.removeEventListener("scroll", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      document.removeEventListener("pointerdown", outside);
    };
  }, [initial]);
  return <>
    <button type="button" ref={trigger} className="nav-action" data-nav="menu" data-tip={open ? undefined : t("teams.menu")}
      aria-label={label} aria-expanded={open} aria-haspopup="menu" aria-controls={open ? "teamMenu" : undefined}
      onClick={() => setInitial(open ? null : 0)}
      onKeyDown={ev => {
        if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
        ev.preventDefault();
        setInitial(ev.key === "ArrowUp" ? menuItems.length - 1 : 0);
      }}>
      <i className="ph ph-dots-three" aria-hidden="true" />
    </button>
    {open && createPortal(<div id="teamMenu" className="team-menu" ref={popup} role="menu" tabIndex={-1} aria-label={label}
      onKeyDown={ev => {
        if (ev.key === "Escape" || ev.key === "Tab") {
          ev.stopPropagation();
          dismiss();
          return;
        }
        const items = [...ev.currentTarget.querySelectorAll("button")];
        const i = items.indexOf(ev.target as HTMLButtonElement);
        const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[ev.key];
        if (next === undefined) return;
        ev.preventDefault();
        items[(next + items.length) % items.length]?.focus();
      }}>
      {menuItems.map(([action, icon, key]) => <button type="button" key={action} role="menuitem" tabIndex={-1}
        data-menu-action={action} onClick={() => { dismiss(); onAction(action); }}>
        <i className={`ph ph-${icon}`} aria-hidden="true" />{t(key)}
      </button>)}
    </div>, document.body)}
  </>;
}

export function Sidebar({
  projects,
  directories,
  onSheet,
  hubs,
  projectId,
  convId,
  sheet,
  teamId,
  onSelectTeam,
  onDeleteTeam,
  collapsed,
  overviewsByProject,
  overviewsLoaded,
  messagesByConv,
  onSelectProject,
  onCollapse,
}: {
  projects: Project[];
  directories: Directory[];
  onSheet: (tab: SheetTab, id?: string) => void;
  hubs: HubInfo[];
  projectId: string;
  convId: string;
  sheet?: SheetTab;
  teamId?: string;
  onSelectTeam: (id: string) => void;
  onDeleteTeam: (team: Directory, count: number) => void;
  collapsed: boolean;
  overviewsByProject: Record<string, ProgressView>;
  overviewsLoaded: Record<string, boolean>;
  messagesByConv: Record<string, Message[]>;
  onSelectProject: (projectId: string) => void;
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

  const highlight = useRef<HTMLSpanElement | null>(null);
  const nav = useRef<HTMLElement>(null);
  const prev = useRef("");
  useLayoutEffect(() => {
    const active = nav.current?.querySelector<HTMLElement>(".tm-item.on");
    const ink = highlight.current ??= document.createElement("span");
    ink.className = "project-highlight";
    ink.setAttribute("aria-hidden", "true");
    if (active && ink.parentElement === active.parentElement) return;
    const from = ink.isConnected ? ink.getBoundingClientRect() : null;
    ink.getAnimations().forEach(a => a.cancel());
    ink.remove();
    active?.parentElement?.prepend(ink);
    const selection = projectId || teamId || "";
    if (selection === prev.current) return;
    prev.current = selection;
    (projectId ? active : active?.closest(".team-group"))?.scrollIntoView({ block: "nearest" });
    if (!active || !from || collapsed || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const to = ink.getBoundingClientRect();
    const dy = from.top + from.height / 2 - to.top - to.height / 2;
    if (!to.height || !to.width || Math.abs(dy) < 1) return;
    const stretch = Math.min(Math.abs(dy) * 0.45, to.height * 0.5);
    ink.animate([
      { transform: `translateY(${dy}px) scale(${from.width / to.width}, ${from.height / to.height})` },
      { transform: `translateY(${dy * 0.55}px) scale(0.975, ${1 + stretch / to.height})`, offset: 0.36 },
      { transform: "none" },
    ], { duration: 480, easing: "cubic-bezier(0.22, 1.18, 0.36, 1)" });
  }, [projectId, teamId, collapsed, directories]);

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
        <nav ref={nav} id="teams" aria-label={t("side.nav")}>
        {directories.map(team => {
          const list = projects.filter(p => p.teamKey === team.teamKey);
          const admin = team.role === "admin";
          const settings = t("settings.account");
          const emptyActive = teamId === team.teamKey && !projectId;
          return <section key={team.teamKey} className="team-group" aria-label={team.name}>
            <div className="team-heading">
              <h2 title={team.name}>{team.name}</h2>
              {admin ? <TeamMenu name={team.name} onAction={action => action === "delete"
                ? onDeleteTeam(team, list.length) : onSheet(action, team.teamKey)} />
                : <button className="nav-action" data-tip={settings} aria-label={`${settings} · ${team.name}`} onClick={() => onSheet("settings", team.teamKey)}><i className="ph ph-user-gear" aria-hidden="true" /></button>}
            </div>
            {!list.length && <div className="tm-row-wrap">
              <button type="button" data-nav="empty" className={`tm-item is-quiet${emptyActive ? " on" : ""}`}
                aria-current={emptyActive ? "page" : undefined} onClick={() => onSelectTeam(team.teamKey)}>{t("teams.noProjects")}</button>
            </div>}
            {list.map((project) => {
              const on = projectId === project.projectKey;
              const proj = overviewsByProject[project.projectKey];
              const loaded = Boolean(overviewsLoaded[project.projectKey]);
              const cnt = projectActionCount(project, hubs, proj, loaded, messagesByConv, t);
              const { live, ro } = projectChatUnread(project, hubs, convId);
              const failed = project.hub_status === "failed";
              const quiet = !cnt && !live && !failed && Boolean(proj?.plan);
              const name = project.name || project.project_id;
              return (
                <div className="tm-row-wrap" key={project.projectKey}>
                  <button
                    type="button"
                    className={`tm-item${on ? " on" : ""}${quiet ? " is-quiet" : ""}`}
                    aria-current={on ? "page" : undefined}
                    aria-label={name}
                    onClick={() => onSelectProject(project.projectKey)}
                  >
                    <i className="ph ph-flag" aria-hidden="true" />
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
          </section>;
        })}
      </nav>
      <div className="dock">
        {hubs.some(hub => hub.my_admin) && <button id="newTeamBtn" type="button" className={`dock-btn${sheet === "new-team" ? " on" : ""}`}
          aria-haspopup="dialog" onClick={() => onSheet("new-team")}>
          <i className="ph ph-plus" aria-hidden="true" /><span>{t("teams.new")}</span>
        </button>}
        <button
          className={`dock-btn${sheet === "join" ? " on" : ""}`}
          id="teamsBtn"
          type="button"
          aria-haspopup="dialog"
          aria-expanded={sheet === "join"}
          aria-controls="sheet"
          onClick={() => onSheet("join")}
        >
          <i className="ph ph-sign-in" aria-hidden="true" />
          <span id="teamsBtnText">{t("teams.join")}</span>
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
