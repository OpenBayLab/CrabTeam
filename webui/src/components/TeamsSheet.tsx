import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { isUtcOffset, offsetLabel, UTC_OFFSETS } from "../../../shared/time";
import { errorMessage } from "../api";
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

function joinKind(url: string): "admin" | "invite" | "" {
  const value = url.trim();
  if (/\/admin\/[^/?#]+/.test(value)) return "admin";
  if (/\/invite\/[^/?#]+/.test(value)) return "invite";
  return "";
}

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
              const idx = buttons.indexOf(ev.currentTarget);
              if (ev.key === "ArrowDown") {
                ev.preventDefault();
                buttons[Math.min(buttons.length - 1, idx + 1)]?.focus();
              } else if (ev.key === "ArrowUp") {
                ev.preventDefault();
                buttons[Math.max(0, idx - 1)]?.focus();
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
  initialTab?: "join" | "create";
  initialHubId?: string;
  onClose: () => void;
  onBind: (url: string) => Promise<string>;
  onJoin: (url: string) => Promise<void>;
  onCreate: (hubId: string, name: string, utcOffset: number, language: TeamLanguage) => Promise<void>;
  onOpen: (teamId: string) => Promise<void>;
}>(function TeamsSheet({ hubs, teams, initialTab, initialHubId, onClose, onBind, onJoin, onCreate, onOpen }, ref) {
  const { locale, t } = useI18n();
  const admins = hubs.filter((hub) => hub.my_admin);
  const [tab, setTab] = useState<"join" | "create">(() => initialTab || (admins.length ? "create" : "join"));
  const [joinDraft, setJoinDraft] = useState("");
  const [joinErr, setJoinErr] = useState("");
  const [hubId, setHubId] = useState(initialHubId || admins[0]?.hub_id || "");
  const [name, setName] = useState("");
  const [zone, setZone] = useState(() => {
    const rounded = Math.round(-new Date().getTimezoneOffset() / 60);
    return isUtcOffset(rounded) ? rounded : 8;
  });
  const [lang, setLang] = useState<TeamLanguage>("en");
  const [pop, setPop] = useState<"hub" | "zone" | "lang" | "">("");
  const [openId, setOpenId] = useState("");
  const join = useBusy();
  const create = useBusy();
  const opening = useBusy();
  const hub = admins.find((item) => item.hub_id === hubId) || admins[0];
  const issue = nameIssue(name.trim(), t);
  const duplicated = !!hub && !!name.trim() && teams.some((team) => (
    isAdmin(team, hubs) && team.hub_id === hub.hub_id && team.name === name.trim()
  ));
  const err = !name.trim() || !hub ? "" : issue || (duplicated ? t("err.duplicateTeam") : "");
  const mine = teams.filter((team) => isAdmin(team, hubs));
  const title = t("teams.addOrCreate");

  useImperativeHandle(ref, () => ({
    leavePop: () => {
      if (!pop) return false;
      setPop("");
      return true;
    },
  }), [pop]);

  function submitJoin() {
    const url = joinDraft.trim();
    if (!url || join.on) return;
    const kind = joinKind(url);
    if (kind !== "admin" && kind !== "invite") {
      setJoinErr(t("err.unrecognizedUrl"));
      return;
    }
    join.run(async () => {
      try {
        if (kind === "admin") {
          const claimedId = await onBind(url);
          setJoinDraft("");
          setJoinErr("");
          if (claimedId) setHubId(claimedId);
          setTab("create");
          return;
        }
        await onJoin(url);
        setJoinDraft("");
        setJoinErr("");
      } catch (e) {
        setJoinErr(errorMessage(e, locale));
      }
    });
  }

  return (
    <>
      <div className="dlg-h">
        <h2 id="teamsTitle">{title}</h2>
        <button
          className="act ghost ico"
          type="button"
          aria-label={t("common.closeOf", { name: title })}
          data-tip={t("common.close")}
          onClick={onClose}
        >
          <i className="ph ph-x" aria-hidden="true" />
        </button>
      </div>
      <div className="dlg-tabs" role="tablist" aria-label={title}>
        <button
          type="button"
          id="teams-tab-join"
          role="tab"
          aria-selected={tab === "join"}
          aria-controls="teams-panel-join"
          className={`dlg-tab${tab === "join" ? " on" : ""}`}
          onClick={() => {
            setTab("join");
            setPop("");
            setJoinErr("");
          }}
        >
          {t("teams.tabJoin")}
        </button>
        <button
          type="button"
          id="teams-tab-create"
          role="tab"
          aria-selected={tab === "create"}
          aria-controls="teams-panel-create"
          className={`dlg-tab${tab === "create" ? " on" : ""}`}
          onClick={() => {
            setTab("create");
            setPop("");
            setJoinErr("");
          }}
        >
          {t("teams.tabCreate")}
        </button>
      </div>
      <div className="dlg-b">
        <div role="tabpanel" id="teams-panel-join" aria-labelledby="teams-tab-join" hidden={tab !== "join"}>
          <div className="tab-pad">
            <p className="join-lead">{t("teams.joinDesc")}</p>
            <div className="add-row">
              <label className="sr" htmlFor="joinUrlInput">{t("side.inviteUrl")}</label>
              <input
                id="joinUrlInput"
                value={joinDraft}
                placeholder={t("side.pasteUrlPlaceholder")}
                autoComplete="off"
                disabled={join.on}
                onChange={(ev) => {
                  setJoinDraft(ev.target.value);
                  setJoinErr("");
                }}
                onKeyDown={(ev) => {
                  if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                  ev.preventDefault();
                  submitJoin();
                }}
              />
              <button
                className="act go"
                type="button"
                disabled={!joinDraft.trim() || join.on}
                aria-busy={join.on || undefined}
                onClick={submitJoin}
              >
                <Spin on={join.on} />
                {t("teams.joinBtn")}
              </button>
            </div>
            <p className="err" id="joinErr" role="alert" hidden={!joinErr}>{joinErr}</p>
          </div>
        </div>
        <div role="tabpanel" id="teams-panel-create" aria-labelledby="teams-tab-create" hidden={tab !== "create"}>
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
                  <input
                    id="teamName"
                    value={name}
                    placeholder={t("teams.teamName")}
                    autoComplete="off"
                    onChange={(ev) => setName(ev.target.value)}
                    onKeyDown={(ev) => {
                      if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                      ev.preventDefault();
                      ev.currentTarget.closest(".add-row")?.querySelector("button")?.click();
                    }}
                  />
                  <button
                    className="act go"
                    type="button"
                    disabled={create.on || !name.trim() || !!err}
                    aria-busy={create.on || undefined}
                    onClick={() => {
                      if (!name.trim() || err) return;
                      create.run(() => onCreate(hub.hub_id, name.trim(), zone, lang).then(() => setName("")).catch(() => undefined));
                    }}
                  >
                    <ActIcon name="plus" busy={create.on} />
                    {t("teams.create")}
                  </button>
                </div>
                <p className="err" id="createErr" role="alert" hidden={!err}>{err}</p>
                <div className="grp">{t("teams.myTeams")}</div>
                {mine.length ? (
                  <ul className="rows">
                    {mine.map((team) => (
                      <li className="mem" key={team.team_id}>
                        <div className="mem-b"><b>{team.name}</b><em>{teamPath(team, hubs)}</em></div>
                        <div className="mem-a">
                          <button
                            className="act ghost"
                            type="button"
                            aria-label={t("teams.openTeamOf", { name: team.name || "" })}
                            disabled={opening.on}
                            aria-busy={opening.on && openId === team.team_id || undefined}
                            onClick={() => {
                              setOpenId(team.team_id);
                              opening.run(() => onOpen(team.team_id).finally(() => setOpenId("")));
                            }}
                          >
                            <Spin on={opening.on && openId === team.team_id} />
                            {t("common.open")}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : <p className="lead">{t("teams.createdHere")}</p>}
              </>
            ) : (
              <div className="pj-empty">
                <b>{t("teams.noManagedHub")}</b>
                <p>{t("teams.joinDesc")}</p>
                <button className="act line" type="button" style={{ marginTop: 8 }} onClick={() => setTab("join")}>
                  {t("teams.goJoinTab")}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
});
