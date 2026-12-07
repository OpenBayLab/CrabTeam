import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { isUtcOffset, offsetLabel, UTC_OFFSETS } from "../../../shared/time";
import { isAdmin, modeLabel, nameIssue, nsLabel, teamPath } from "../derive";
import { useI18n } from "../i18n";
import type { HubInfo, Team, TeamLanguage } from "../types";
import { ActIcon, Spin, useBusy } from "../wait";

export type TeamsHandle = { leavePop: () => boolean };

type PickOpt = { id: string; label: string; extra?: string };

const LANGUAGE_OPTIONS: { id: TeamLanguage; label: string }[] = [
  { id: "en", label: "English" },
  { id: "zh-CN", label: "简体中文" },
];

function Pick({
  id, listId, listLabel, name, on, cur, options, setOn, onPick,
}: {
  id?: string;
  listId: string;
  listLabel: string;
  name?: string;
  on: boolean;
  cur: string;
  options: PickOpt[];
  setOn: (on: boolean) => void;
  onPick: (id: string) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const chosen = options.find((opt) => opt.id === cur);
  const at = () => Math.max(0, options.findIndex((opt) => opt.id === cur));
  const close = () => setOn(false);
  const reveal = (focus: boolean) => {
    requestAnimationFrame(() => {
      const node = document.getElementById(`${listId}-${at()}`);
      node?.scrollIntoView({ block: "nearest" });
      if (focus) node?.focus();
    });
  };
  const leave = (ev: { currentTarget: HTMLElement; relatedTarget: EventTarget | null }) => {
    if (ev.currentTarget.closest(".hubpick")?.contains(ev.relatedTarget as Node | null)) return;
    close();
  };
  useLayoutEffect(() => {
    const root = wrap.current;
    const menu = root?.querySelector<HTMLElement>(".hubpick-m");
    if (!on || !root || !menu) return;
    const fit = () => {
      const floor = Math.min(innerHeight, root.closest(".dlg")?.getBoundingClientRect().bottom ?? innerHeight) - 8;
      menu.style.maxHeight = `${Math.max(0, Math.min(180, floor - root.getBoundingClientRect().bottom - 6))}px`;
    };
    fit();
    addEventListener("resize", fit);
    addEventListener("scroll", fit, true);
    return () => {
      removeEventListener("resize", fit);
      removeEventListener("scroll", fit, true);
      menu.style.maxHeight = "";
    };
  }, [on]);
  return (
    <div ref={wrap} className={`hubpick${on ? " on" : ""}`}>
      <button
        type="button"
        id={id}
        className="hubpick-b"
        aria-label={name}
        aria-haspopup="listbox"
        aria-expanded={on}
        aria-controls={listId}
        onClick={() => {
          const next = !on;
          setOn(next);
          if (next) reveal(false);
        }}
        onBlur={(ev) => {
          if (ev.currentTarget.parentElement?.contains(ev.relatedTarget as Node | null)) return;
          close();
        }}
        onKeyDown={(ev) => {
          if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
          ev.preventDefault();
          setOn(true);
          reveal(true);
        }}
      >
        <b>{chosen?.label}</b>{chosen?.extra ? <em>{chosen.extra}</em> : null}<i className="ph ph-caret-down" aria-hidden="true" />
      </button>
      <div id={listId} className="hubpick-m" role="listbox" aria-label={listLabel} hidden={!on}>
        {options.map((opt, index) => (
          <button
            type="button"
            role="option"
            id={`${listId}-${index}`}
            key={opt.id}
            className={opt.id === cur ? "on" : ""}
            aria-selected={opt.id === cur}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => { onPick(opt.id); close(); }}
            onBlur={leave}
            onKeyDown={(ev) => {
              const buttons = [...ev.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role='option']") ?? []];
              const at = buttons.indexOf(ev.currentTarget);
              if (ev.key === "ArrowDown") {
                ev.preventDefault();
                buttons[Math.min(buttons.length - 1, at + 1)]?.focus();
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                buttons[Math.max(0, at - 1)]?.focus();
              } else if (ev.key === "Escape") {
                ev.preventDefault();
                close();
                ev.currentTarget.closest(".hubpick")?.querySelector("button")?.focus();
              }
            }}
          >
            {opt.extra ? `${opt.label} · ${opt.extra}` : opt.label}{opt.id === cur ? <i className="ph ph-check" aria-hidden="true" /> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

export const TeamsSheet = forwardRef<TeamsHandle, {
  hubs: HubInfo[];
  teams: Team[];
  initialHubId?: string;
  onClose: () => void;
  onCreate: (hubId: string, name: string, utcOffset: number, language: TeamLanguage) => Promise<void>;
  onOpen: (teamId: string) => Promise<void>;
}>(function TeamsSheet({ hubs, teams, initialHubId, onClose, onCreate, onOpen }, ref) {
  const { t } = useI18n();
  const admins = hubs.filter((hub) => hub.my_admin);
  const [hubId, setHubId] = useState(initialHubId || admins[0]?.hub_id || "");
  const [name, setName] = useState("");
  const [zone, setZone] = useState(() => {
    const rounded = Math.round(-new Date().getTimezoneOffset() / 60);
    return isUtcOffset(rounded) ? rounded : 8;
  });
  const [lang, setLang] = useState<TeamLanguage>("en");
  const [pop, setPop] = useState<"hub" | "zone" | "lang" | "">("");
  const [openId, setOpenId] = useState("");
  const create = useBusy();
  const opening = useBusy();
  const hub = admins.find((item) => item.hub_id === hubId) || admins[0];
  const issue = nameIssue(name.trim(), t);
  const duplicated = !!hub && !!name.trim() && teams.some((team) => (
    isAdmin(team, hubs) && team.hub_id === hub.hub_id && team.name === name.trim()
  ));
  const err = !name.trim() || !hub ? "" : issue || (duplicated ? t("err.duplicateTeam") : "");
  const mine = teams.filter((team) => isAdmin(team, hubs));
  const title = t("teams.newTeam");
  useImperativeHandle(ref, () => ({
    leavePop: () => {
      if (!pop) return false;
      setPop("");
      return true;
    },
  }), [pop]);
  return (
    <>
      <div className="dlg-h">
        <h2 id="teamsTitle">{title}</h2>
        <button className="act line" type="button" aria-label={t("common.closeOf", { name: title })} onClick={onClose}><i className="ph ph-x" aria-hidden="true" />{t("common.close")}</button>
      </div>
      <div className="dlg-b">
        <div className="tab-pad">
          {admins.length && hub ? (
            <>
              <Pick
                listId="hubList"
                listLabel={t("teams.pickHub")}
                on={pop === "hub"}
                cur={hub.hub_id}
                options={admins.map((item) => ({ id: item.hub_id, label: nsLabel(item), extra: modeLabel(item, t) }))}
                setOn={(next) => setPop(next ? "hub" : "")}
                onPick={setHubId}
              />
              <div className="pick-grid">
                <Pick
                  id="teamZone"
                  listId="zoneList"
                  listLabel={t("teams.timezone")}
                  name={t("teams.timezone")}
                  on={pop === "zone"}
                  cur={String(zone)}
                  options={UTC_OFFSETS.map((off) => ({ id: String(off), label: offsetLabel(off) }))}
                  setOn={(next) => setPop(next ? "zone" : "")}
                  onPick={(id) => setZone(Number(id))}
                />
                <Pick
                  id="teamLang"
                  listId="langList"
                  listLabel={t("teams.language")}
                  name={t("teams.language")}
                  on={pop === "lang"}
                  cur={lang}
                  options={LANGUAGE_OPTIONS}
                  setOn={(next) => setPop(next ? "lang" : "")}
                  onPick={(id) => setLang(id === "zh-CN" ? "zh-CN" : "en")}
                />
              </div>
              <div className="add-row">
                <label className="sr" htmlFor="teamName">{t("teams.teamName")}</label>
                <input id="teamName" value={name} placeholder={t("teams.teamName")} autoComplete="off" onChange={(ev) => setName(ev.target.value)} onKeyDown={(ev) => {
                  if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                  ev.preventDefault();
                  ev.currentTarget.closest(".add-row")?.querySelector("button")?.click();
                }} />
                <button className="act go" type="button" disabled={create.on || !name.trim() || !!err} aria-busy={create.on || undefined} onClick={() => {
                  if (!name.trim() || err) return;
                  create.run(() => onCreate(hub.hub_id, name.trim(), zone, lang).then(() => setName("")).catch(() => undefined));
                }}><ActIcon name="plus" busy={create.on} />{t("teams.create")}</button>
              </div>
              <p className="err" role="alert" hidden={!err}>{err}</p>
              <div className="grp">{t("teams.myTeams")}</div>
              {mine.length ? (
                <ul className="rows">
                  {mine.map((team) => (
                    <li className="mem" key={team.team_id}>
                      <div className="mem-b"><b>{team.name}</b><em>{teamPath(team, hubs)}</em></div>
                      <div className="mem-a"><button className="act line" type="button" aria-label={t("teams.openTeamOf", { name: team.name || "" })} disabled={opening.on} aria-busy={opening.on && openId === team.team_id || undefined} onClick={() => {
                        setOpenId(team.team_id);
                        opening.run(() => onOpen(team.team_id).finally(() => setOpenId("")));
                      }}><Spin on={opening.on && openId === team.team_id} />{t("common.open")}</button></div>
                    </li>
                  ))}
                </ul>
              ) : <p className="lead">{t("teams.createdHere")}</p>}
            </>
          ) : (
            <div className="pj-empty"><i className="ph ph-plus" aria-hidden="true" /><b>{t("teams.noManagedHub")}</b><p>{t("teams.pasteAdminUrlHint")}</p></div>
          )}
        </div>
      </div>
    </>
  );
});
