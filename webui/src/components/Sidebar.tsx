import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  convFace,
  hubText,
  isAdmin,
  lamp,
  memberName,
  modeLabel,
  pickRowConv,
  rowTitle,
  rowUnread,
  teamPath,
  teamRows,
  type ConvRow,
} from "../derive";
import { useI18n, type Locale, type TranslateFn } from "../i18n";
import type { HubInfo, Team } from "../types";
import { ActIcon, useBusy } from "../wait";
import { Face } from "./Face";
import { Logo } from "./Logo";

export const GITHUB_REPO_URL = "https://github.com/OpenBayLab/CrabTeam";

const UI_LANGUAGES: { id: Locale; label: string }[] = [
  { id: "en", label: "English" },
  { id: "zh-CN", label: "中文" },
];

function joinKind(url: string): "admin" | "invite" | "" {
  const value = url.trim();
  if (/\/admin\/[^/?#]+/.test(value)) return "admin";
  if (/\/invite\/[^/?#]+/.test(value)) return "invite";
  return "";
}

function Caret({ on }: { on: boolean }) {
  return <i className={`ph ph-caret-${on ? "down" : "right"}`} aria-hidden="true" />;
}

function Badge({ n, muted, t }: { n: number; muted?: boolean; t: TranslateFn }) {
  if (!n) return null;
  return <i className={`badge${muted ? " muted" : ""}`} title={muted ? t("side.readonlyUnread") : t("side.unread")} aria-hidden="true">{n}</i>;
}

function RowFace({ team, row, t }: { team: Team; row: ConvRow; t: TranslateFn }) {
  if (row.key.startsWith("g:")) {
    const members = team.members || [];
    if (!members.length) return null;
    const shown = members.length > 3 ? members.slice(0, 3) : members;
    const extra = members.length - shown.length;
    return (
      <span className="faces">
        {shown.map((member) => <Face key={member.user_id} id={member.user_id} name={member.display_name} size="xs" />)}
        {extra ? <i className="face xs more">+{extra}</i> : null}
      </span>
    );
  }
  if (row.key === "self") return <Face id={team.self_user_id} name={t("conv.myAvatar")} size="sm" ai />;
  if (row.key === "mgr") return <Face id="manager" name="manager" size="sm" ai />;
  if (row.key.startsWith("p:")) {
    const id = row.key.slice(2);
    return <Face id={id} name={memberName(team, id, t)} size="sm" />;
  }
  const face = row.convs[0] ? convFace(team, row.convs[0], t) : null;
  return face ? <Face id={face.id} name={face.name} size="sm" ai={face.ai} /> : null;
}

export function Sidebar({
  teams,
  hubs,
  convId,
  teamsOn,
  onOpen,
  onSettings,
  onTeams,
  onAdd,
}: {
  teams: Team[];
  hubs: HubInfo[];
  convId: string;
  teamsOn: boolean;
  onOpen: (teamId: string, convId: string) => void;
  onSettings: (teamId: string) => void;
  onTeams: () => void;
  onAdd: (kind: "admin" | "invite" | "", url: string, form: HTMLFormElement) => Promise<unknown>;
}) {
  const { locale, setLocale, t } = useI18n();
  const [ready, setReady] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState<Record<string, boolean>>({});
  const [roOpen, setRoOpen] = useState<Record<string, boolean>>({});
  const langWrap = useRef<HTMLDivElement>(null);
  const add = useBusy();
  const single = teams.length <= 1;

  useEffect(() => {
    if (!langOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (!langWrap.current?.contains(ev.target as Node | null)) setLangOpen(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setLangOpen(false);
        document.getElementById("uiLangBtn")?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [langOpen]);

  const currentLang = UI_LANGUAGES.find((item) => item.id === locale) ?? UI_LANGUAGES[0];

  return (
    <aside className="side" aria-label={t("side.label")}>
      <div className="ws">
        <a
          className="ws-link"
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t("ui.githubLink")}
        >
          <Logo variant="dark" size={26} className="ws-logo" />
          <span className="ws-brand">CrabTeam</span>
          <span className="ws-star" aria-hidden="true">
            <i className="ph-fill ph-star" aria-hidden="true" />
          </span>
        </a>
        <div ref={langWrap} className={`lang-pick${langOpen ? " on" : ""}`}>
          <button
            type="button"
            id="uiLangBtn"
            className="lang-pick-b"
            aria-label={t("ui.languageGroup")}
            title={t("ui.languageGroup")}
            aria-haspopup="listbox"
            aria-expanded={langOpen}
            aria-controls="uiLangList"
            onClick={() => setLangOpen((prev) => !prev)}
          >
            <i className="ph ph-globe" aria-hidden="true" />
            <span>{currentLang.label}</span>
            <i className="ph ph-caret-down caret" aria-hidden="true" />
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
      <nav id="teams" aria-label={t("side.nav")}>
        {teams.map((team) => {
          const rows = teamRows(team, hubs);
          const live = rows.filter((row) => !row.key.startsWith("ro:"));
          const ros = rows.filter((row) => row.key.startsWith("ro:"));
          const liveN = live.reduce((sum, row) => sum + rowUnread(row), 0);
          const roN = ros.reduce((sum, row) => sum + rowUnread(row), 0);
          const open = teamOpen[team.team_id] ?? single;
          const roShown = !!roOpen[team.team_id];
          const admin = isAdmin(team, hubs);
          const failed = team.hub_status === "failed" ? ` · ${hubText("failed", t)}` : "";
          const teamName = team.name || team.team_id;
          const convBtn = (row: ConvRow, ro: boolean): ReactNode => {
            const picked = pickRowConv(team, row, convId);
            if (!picked) return null;
            const count = rowUnread(row);
            const on = row.convs.some((item) => item.conversation_id === convId);
            const title = rowTitle(team, row, t);
            return (
              <li key={row.key}>
                <button
                  type="button"
                  className={`conv${on ? " on" : ""}${count && !ro ? " unread" : ""}`}
                  aria-current={on ? "page" : undefined}
                  aria-label={count ? t("side.convUnread", { title, count }) : title}
                  onClick={() => onOpen(team.team_id, picked.conversation_id)}
                >
                  <RowFace team={team} row={row} t={t} />
                  <span className="nm">{title}</span>
                  <Badge n={count} muted={ro} t={t} />
                </button>
              </li>
            );
          };
          return (
            <section className={`team${open ? "" : " folded"}`} key={team.team_id} aria-labelledby={`team-${team.team_id}`}>
              <div className="sec">
                <button
                  className="fold"
                  type="button"
                  aria-expanded={open}
                  aria-label={open ? t("side.collapseTeam", { name: teamName }) : t("side.expandTeam", { name: teamName })}
                  onClick={() => setTeamOpen((prev) => ({ ...prev, [team.team_id]: !open }))}
                >
                  <Caret on={open} />
                  <b id={`team-${team.team_id}`}>{teamName}</b>
                </button>
                <em>{modeLabel(hubs.find((item) => item.hub_id === team.hub_id), t)}</em>
                {open ? null : <Badge n={liveN} t={t} />}
                {open ? null : <Badge n={roN} muted t={t} />}
                <button className="act ico" type="button" aria-label={t("side.teamSettings", { name: teamName })} onClick={() => onSettings(team.team_id)}><i className="ph ph-sliders-horizontal" aria-hidden="true" /></button>
              </div>
              <div className={`hub ${admin ? "admin" : "member"}`} role="status"><i className={`lamp ${lamp(team.hub_status)}`} aria-hidden="true" />{teamPath(team, hubs)}{failed}</div>
              {open ? (
                <ul className="convs">
                  {live.map((row) => convBtn(row, false))}
                  {ros.length ? (
                    <li>
                      <button
                        className="label"
                        type="button"
                        aria-expanded={roShown}
                        onClick={() => setRoOpen((prev) => ({ ...prev, [team.team_id]: !roShown }))}
                      >
                        <Caret on={roShown} />
                        {t("common.readonly")}
                        {roShown ? null : <Badge n={roN} muted t={t} />}
                      </button>
                    </li>
                  ) : null}
                  {roShown ? ros.map((row) => convBtn(row, true)) : null}
                </ul>
              ) : null}
            </section>
          );
        })}
      </nav>
      <div className="dock">
        <i className="dock-line" aria-hidden="true" />
        {hubs.some((hub) => hub.my_admin) ? (
          <button
            className={`dock-row${teamsOn ? " on" : ""}`}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={teamsOn}
            aria-controls="sheet"
            onClick={onTeams}
          >
            <i className="ph ph-plus" aria-hidden="true" /><span className="nm">{t("teams.newTeam")}</span>
          </button>
        ) : null}
        <form id="joinForm" className={ready ? "ready" : ""} onSubmit={(ev: FormEvent<HTMLFormElement>) => {
          ev.preventDefault();
          const form = ev.currentTarget;
          const url = String(new FormData(form).get("url") || "").trim();
          if (!url) return;
          add.run(() => onAdd(joinKind(url), url, form));
        }}>
          <input name="url" aria-label={t("side.inviteUrl")} placeholder={t("side.pasteUrlPlaceholder")} autoComplete="off" disabled={add.on} onChange={(ev) => setReady(!!ev.target.value.trim())} />
          <button className="act" type="submit" disabled={!ready || add.on} aria-busy={add.on || undefined}><ActIcon name="plus" busy={add.on} />{t("side.add")}</button>
        </form>
      </div>
    </aside>
  );
}
