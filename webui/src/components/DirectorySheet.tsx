import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { offsetLabel, UTC_OFFSETS } from "../../../shared/time";
import { addPeople, bindHub, createProject, createTeam, errorMessage, joinTeam, leaveTeam, renameTeam, unregisterTeam } from "../api";
import { nameIssue } from "../derive";
import { useI18n } from "../i18n";
import type { HubInfo, Project, ProjectLanguage, Directory } from "../types";
import { Members, type Actions } from "./Members";
import { Choice } from "./Choice";

export type DirectoryHandle = { leavePop: () => boolean };

type PickOpt = { id: string; label: string; extra?: string };

const LANGUAGE_OPTIONS: { id: ProjectLanguage; label: string }[] = [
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

export type SheetTab = "new-team" | "rename-team" | "join" | "settings" | "invite" | "create" | "add";

export const DirectorySheet = forwardRef<DirectoryHandle, {
  tab: SheetTab;
  directories: Directory[];
  directory?: Directory;
  onInvite: () => void;
  active: Project | null;
  projects: Project[];
  hubs: HubInfo[];
  actions: Actions;
  onClose: () => void;
  onJoined: (id: string) => Promise<void>;
  onCreated: (id: string) => Promise<void>;
}>(function DirectorySheet({ tab: mode, directory: team, directories, active, projects, hubs, actions, onClose, onJoined, onCreated, onInvite }, ref) {
  const { t, locale, notify } = useI18n();
  const admins = hubs.filter(h => h.my_admin);
  const [hubId, setHubId] = useState(() => admins.find(h => h.hub_id === team?.hub_id)?.hub_id || admins[0]?.hub_id || "");
  const [pop, setPop] = useState("");
  const [name, setName] = useState(mode === "rename-team" ? team?.name || "" : "");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const [zone, setZone] = useState(Math.max(-11, Math.min(12, Math.round(-new Date().getTimezoneOffset() / 60))));
  const [lang, setLang] = useState<ProjectLanguage>(locale);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({
    leavePop() {
      if (!pop) return false;
      setPop("");
      return true;
    },
  }), [pop]);
  const hub = hubs.find(h => h.hub_id === team?.hub_id);
  const creating = mode === "create";
  const admin = team?.role === "admin";
  const newTeam = mode === "new-team";
  const renaming = mode === "rename-team";
  const title = {
    "new-team": t("teams.new"),
    "rename-team": t("teams.rename"),
    invite: `${t("teams.roster")} · ${team?.name}`,
    settings: `${t("settings.account")} · ${team?.name}`,
    create: t("teams.tabCreate"),
    add: t("projects.add"),
    join: t("teams.join"),
  }[mode];
  const value = name.trim();
  // SSE 可能先于创建请求的响应送达，提交中的名称不能与刚创建的记录比较。
  const conflict = !busy && creating && projects.some(p => p.teamKey === team?.teamKey && p.name === value);
  const duplicateTeam = !busy && (newTeam || renaming) && directories.some(d => d.role === "admin" && d.hub_id === hubId
    && (!renaming || d.teamKey !== team?.teamKey) && d.name === value);
  const issue = mode === "join" || !value ? "" : nameIssue(value, t)
    || (conflict ? t("err.duplicateProject") : duplicateTeam ? t("err.duplicateTeam") : "");
  const canSaveTeam = !!value && !issue && !busy && (newTeam ? !!hubId : admin && value !== team?.name);
  const people = [
    ...(team?.members || []).filter(m => !m.is_admin && (creating || !active?.members?.some(a => a.user_id === m.user_id)))
      .map(m => ({ id: m.user_id, name: m.display_name, online: m.online, pending: false })),
    ...(team?.invites || []).filter(m => creating || !active?.invites?.some(a => a.invite_id === m.invite_id))
      .map(m => ({ id: m.invite_id, name: m.display_name, online: false, pending: true })),
  ];
  const emptyTeam = !team?.members.some(m => !m.is_admin) && !team?.invites?.length;
  const allAdded = !creating && !people.length && !emptyTeam;
  const chosen = people.filter(m => selected.has(m.id));
  const matches = people.filter(m => m.name.toLowerCase().includes(query.trim().toLowerCase()));

  async function submit() {
    if (busy || issue || ((newTeam || renaming) && !canSaveTeam)) return;
    setBusy(true);
    setErr("");
    try {
      if (mode === "join") {
        const kind = joinKind(value);
        if (!kind) return setErr(t("err.unrecognizedUrl"));
        if (kind === "admin") {
          const { hub_id } = await bindHub(value);
          await actions.refresh();
          onClose();
          notify("teams.adminBound", { hub: new URL(value).host || hub_id });
        } else {
          const row = await joinTeam(value);
          await onJoined(row.teamKey);
        }
        return;
      }
      if (newTeam) {
        const saved = await createTeam(hubId, value);
        await onJoined(saved.teamKey);
        notify("teams.created");
        return;
      }
      if (!team || !admin) return;
      const input = {
        member_ids: chosen.filter(m => !m.pending).map(m => m.id),
        invite_ids: chosen.filter(m => m.pending).map(m => m.id),
      };
      if (creating) {
        const saved = await createProject(team.teamKey, { name: value, utc_offset: zone, language: lang, ...input });
        return await onCreated(saved.projectKey);
      }
      if (mode === "add" && active && active.teamKey === team.teamKey && chosen.length) {
        await addPeople(active.projectKey, input);
        onClose();
      } else if (renaming) {
        await renameTeam(team.teamKey, value);
        onClose();
        notify("settings.nameSaved");
      }
      await actions.refresh();
    } catch (e) {
      setErr(errorMessage(e, locale));
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string, placeholder?: string) => <input id={id} value={name} readOnly={busy} placeholder={placeholder} aria-label={id === "joinUrlInput" ? t("side.inviteUrl") : undefined} autoComplete="off"
    onChange={ev => { setName(ev.target.value); setErr(""); }} onKeyDown={ev => {
      if (ev.key === "Enter" && !ev.nativeEvent.isComposing && value) void submit();
    }} />;
  const error = (issue || err) && <p className="err" role="alert">{issue || err}</p>;
  const accountAction = (leave: boolean) => <div className="set-row">
    <div className="set-copy"><b>{t(leave ? "settings.leaveTeam" : "settings.unregister")}</b>
      <small>{t(leave ? "settings.leaveTeamLead" : "settings.unregisterLead")}</small></div>
    <div className="set-ctrl">
      <button className="act ghost bad" onClick={() => actions.ask(t(leave ? "ask.leaveTeam" : "ask.unregister"), async () => {
        if (!team) return;
        await (leave ? leaveTeam : unregisterTeam)(team.teamKey);
        onClose();
        await actions.refresh();
      })}>{t(leave ? "settings.leaveTeam" : "settings.unregister")}</button>
    </div>
  </div>;

  return <>
    <div className="dlg-h">
      <h2 id="directoryTitle">{title}</h2>
      <button className="act ghost ico" aria-label={t("common.close")} data-tip={t("common.close")} onClick={onClose}><i className="ph ph-x" aria-hidden="true" /></button>
    </div>
    {mode === "join" && <div className="dlg-b"><div className="tab-pad">
      <p className="join-lead">{t("teams.joinDesc")}</p>
      <div className="add-row">{field("joinUrlInput", t("side.pasteUrlPlaceholder"))}
        <button className="act go" disabled={!value || busy} onClick={() => void submit()}>{t("teams.joinBtn")}</button>
      </div>{error}
    </div></div>}
    {mode === "invite" && team && admin && <div className="dlg-b"><Members scope={team} actions={actions} /></div>}
    {mode === "settings" && team && !admin && <div className="dlg-b"><div className="tab-pad set-view">
      <div className="team-meta"><i className={`lamp ${hub?.status === "connected" ? "ok" : ""}`} />
        <span>{hub?.name} · {hub?.url}</span><small>{t("common.member")}</small></div>
      <section className="set-sec"><div className="set-list">{accountAction(false)}{accountAction(true)}</div></section>
    </div></div>}
    {(newTeam || renaming) && <>
      <div className="dlg-b"><div className="tab-pad team-form">
        {newTeam && admins.length > 1 && <>
          <div className="grp">{t("teams.hub")}</div>
          <Pick name={t("teams.hub")} listLabel={t("teams.hub")} listId="pick-hub" on={pop === "hub"} cur={hubId}
            options={admins.map(h => ({ id: h.hub_id, label: `${h.name} · ${new URL(h.url).host}` }))}
            setOn={on => setPop(on ? "hub" : "")} onPick={id => { setHubId(id); setErr(""); }} />
        </>}
        <label className="grp" htmlFor="teamName">{t("teams.teamName")}</label>
        <div className="add-row">{field("teamName")}</div>
        {error}
      </div></div>
      <div className="form-footer">
        <button className="act ghost" onClick={onClose}>{t("common.cancel")}</button>
        <button className="act go" disabled={!canSaveTeam} onClick={() => void submit()}>{t(newTeam ? "teams.create" : "common.save")}</button>
      </div>
    </>}
    {(creating || mode === "add") && team && admin && <>
      <div className="dlg-b"><div className="tab-pad project-form">
        <div className="form-context"><i className="ph ph-users-three" aria-hidden="true" />{creating ? team.name : `${team.name} / ${active?.name}`}</div>
        {creating && <>
          <label className="grp" htmlFor="projectName">{t("projects.name")}</label>
          <div className="add-row">{field("projectName")}</div>
        </>}
        {error}
        {creating && <div className="pick-grid">
          <Pick name={t("teams.timezone")} listLabel={t("teams.timezone")} listId="pick-zone" on={pop === "zone"} cur={String(zone)}
            options={UTC_OFFSETS.map(n => ({ id: String(n), label: offsetLabel(n) }))} setOn={on => setPop(on ? "zone" : "")} onPick={id => setZone(Number(id))} />
          <Pick name={t("teams.language")} listLabel={t("teams.language")} listId="pick-lang" on={pop === "lang"} cur={lang}
            options={LANGUAGE_OPTIONS} setOn={on => setPop(on ? "lang" : "")} onPick={id => setLang(id === "zh-CN" ? id : "en")} />
        </div>}
        {!creating && !people.length && <p className="pick-empty">{t(emptyTeam ? "projects.emptyTeam" : "projects.none")}</p>}
        {!!people.length && <>
          <div className="grp member-heading"><span>{t("projects.pick")}</span><span id="pickCount">{t("projects.selected", { n: chosen.length })}</span></div>
          <div className="people-search">
            <input ref={search} type="text" role="searchbox" className="people-query" id="pickQuery" aria-label={t("teams.search")} placeholder={t("teams.search")}
              value={query} autoComplete="off" onChange={ev => setQuery(ev.target.value)} />
            <button className="clear-query" aria-label={t("rail.clearSearch")} data-tip={t("rail.clearSearch")} hidden={!query}
              onClick={() => { setQuery(""); search.current?.focus(); }}><i className="ph ph-x" aria-hidden="true" /></button>
          </div>
          <div id="pickRows">{matches.length ? matches.map(m => <label className="person-option" key={m.id}>
            <Choice checked={selected.has(m.id)} onChange={() => {
              const updated = new Set(selected);
              if (updated.has(m.id)) updated.delete(m.id);
              else updated.add(m.id);
              setSelected(updated);
            }} />
            <span>{m.name}</span><small><i className={`lamp ${m.pending ? "pending" : m.online ? "ok" : ""}`} />
              {t(m.pending ? "teams.pending" : m.online ? "common.online" : "common.offline")}</small>
          </label>) : <p className="nav-hint">{t("teams.noMatches")}</p>}</div>
          {people.some(m => m.pending) && <small className="pick-help">{t("projects.auto")}</small>}
        </>}
      </div></div>
      <div className="form-footer">
        <button className="act ghost" onClick={onClose}>{t(allAdded ? "common.close" : "common.cancel")}</button>
        {!creating && emptyTeam ? <button className="act go" onClick={onInvite}>{t("teams.invite")}</button>
          : allAdded ? null
          : <button className="act go" disabled={busy || (creating ? !value || !!issue : !chosen.length || !active)}
          onClick={() => void submit()}>{t(creating ? "teams.tabCreate" : "projects.addBtn")}</button>}
      </div>
    </>}
  </>;
});
