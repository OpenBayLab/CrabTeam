import { useEffect, useRef, useState } from "react";
import { errorMessage, inviteMember, loginLink, removeInvite, removeMember, renameMember, unassign } from "../api";
import { nameIssue } from "../derive";
import { useI18n } from "../i18n";
import type { Directory, Project } from "../types";
import { CopyButton } from "./CopyButton";

export type Actions = {
  ask: (text: string, job: () => Promise<void>) => void;
  refresh: () => Promise<void>;
  close: () => void;
  onError: (err: unknown) => void;
};

export function Members({ scope, actions, onDm, onAdd }: {
  scope: Directory | Project;
  actions: Actions;
  onDm?: (id: string, peer: string) => Promise<unknown>;
  onAdd?: () => void;
}) {
  const { t, locale } = useI18n();
  const project = "project_id" in scope ? scope : null;
  const admin = scope.role === "admin";
  const people = scope.members || [];
  const invites = admin ? scope.invites || [] : [];
  const teamId = scope.teamKey;
  const [draft, setDraft] = useState("");
  const [edit, setEdit] = useState("");
  const [next, setNext] = useState("");
  const [link, setLink] = useState<{ id: string; url: string }>();
  const [login, setLogin] = useState<{ id: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState("");
  const timer = useRef(0);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
    clearTimeout(timer.current);
  }, []);

  function issue(value: string, except?: string) {
    const name = value.trim();
    if (!name) return "";
    if (people.some(m => m.display_name === name && m.user_id !== except)) return t("err.duplicateMember");
    if (invites.some(m => m.display_name === name)) return t(except ? "err.duplicateMember" : "err.duplicateInvite");
    return nameIssue(name, t);
  }

  async function submit(job: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      await job();
      await actions.refresh();
    } catch (e) {
      setErr(errorMessage(e, locale));
    } finally {
      setBusy(false);
    }
  }

  async function copy(key: string, url: string, automatic = false) {
    try {
      if (!alive.current) return;
      await navigator.clipboard.writeText(url);
      if (!alive.current) return;
      setErr("");
      setCopied(key);
      clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(""), 1000);
    } catch (e) {
      if (!automatic && alive.current) setErr(errorMessage(e, locale));
    }
  }

  function remove(kind: "members" | "invites", id: string, name: string) {
    const prompt = project ? "projects.remove" : kind === "members" ? "ask.removeMember" : "ask.removeInvite";
    actions.ask(t(prompt, { name }), async () => {
      if (project) await unassign(project.projectKey, kind, id);
      else if (kind === "members") await removeMember(teamId, id);
      else await removeInvite(teamId, id);
      await actions.refresh();
    });
  }

  function linkBox(url: string, name: string, reLogin = false) {
    return <div className="invite">
      <div className="invite-url"><code>{url}</code><CopyButton url={url} label={name} copied={copied} onCopy={key => void copy(key, url)} /></div>
      <small>{t(reLogin ? "settings.relogNote" : "settings.inviteOnceNote", { name })}</small>
    </div>;
  }

  const pending = invites.find(inv => inv.invite_id === link?.id);
  const inviteIssue = issue(draft);
  const renameIssue = issue(next, edit);
  if (!project && !admin) return null;
  return <div className="tab-pad">
    {!project && <>
      <div className="grp">{t("teams.invite")}</div>
      <form className="add-row" onSubmit={ev => {
        ev.preventDefault();
        if (!draft.trim() || inviteIssue) return;
        void submit(async () => {
          const saved = await inviteMember(teamId, draft.trim());
          setDraft("");
          setLink({ id: saved.invite_id, url: saved.url });
          void copy(saved.url, saved.url, true);
        });
      }}>
        <input id="invName" aria-label={t("settings.memberDisplayName")} placeholder={t("settings.memberDisplayName")} autoComplete="off" value={draft} onChange={ev => { setDraft(ev.target.value); setErr(""); }} />
        <button className="act go" disabled={busy || !draft.trim() || !!inviteIssue}>{t("settings.generateInvite")}</button>
      </form>
      {inviteIssue && <p className="err" id="inviteErr">{inviteIssue}</p>}
      {pending && link && linkBox(link.url, pending.display_name)}
    </>}
    {err && <p className="err" role="alert">{err}</p>}
    <div className="grp member-heading">
      <span>{project ? `${t("projects.members")} · ${people.length}${invites.length ? ` · ${t("teams.pending")} ${invites.length}` : ""}`
        : t(invites.length ? "settings.membersPendingCount" : "settings.membersCount", { count: people.length, pending: invites.length })}</span>
      {project && admin && <button className="act line" onClick={onAdd}><i className="ph ph-user-plus" aria-hidden="true" />{t("projects.add")}</button>}
    </div>
    <ul className="rows">
      {people.map(person => {
        const { user_id: id, display_name: name } = person;
        const self = id === scope.self_user_id;
        const editing = edit === id;
        const label = t(person.online ? "common.online" : "common.offline");
        return <li className="mem-block" key={id}>
          <div className="mem">
            <i className={`lamp${person.online ? " ok" : ""}`} data-tip={label} aria-label={label} />
            <div className="mem-b"><b>{name}</b>{self && <em>{t("common.me")}</em>}{person.is_admin && <em>{t("common.admin")}</em>}{person.avatar_enabled && <em>avatar</em>}</div>
            {(!self || !project) && <div className="mem-a">
              {project && !self && <button className="act ghost" aria-label={t("settings.dmOf", { name })} onClick={() => onDm?.(project.projectKey, id).catch(actions.onError)}>{t("settings.dm")}</button>}
              {!project && !self && <button className="act ghost" disabled={busy} aria-label={t("settings.loginLinkOf", { name })} onClick={() => void submit(async () => {
                const { url } = await loginLink(teamId, id);
                setLogin({ id, url });
                void copy(url, url, true);
              })}>{t("settings.loginLink")}</button>}
              {!project && <button className={`act ghost${editing ? " on" : ""}`} aria-label={t("settings.renameOf", { name })} onClick={() => { setEdit(editing ? "" : id); setNext(name); }}>{t("settings.rename")}</button>}
              {admin && !self && !person.is_admin && <button className="act ghost bad" aria-label={t("settings.removeMemberOf", { name })} onClick={() => remove("members", id, name)}>{t("common.remove")}</button>}
            </div>}
          </div>
          {editing && <div className="mem-edit">
            <form className="add-row" onSubmit={ev => {
              ev.preventDefault();
              if (next.trim() && !renameIssue) void submit(async () => { await renameMember(teamId, id, next.trim()); setEdit(""); });
            }}>
              <input id="renName" aria-label={t("settings.displayNameOf", { name })} autoComplete="off" value={next} placeholder={t("settings.displayName")} onChange={ev => setNext(ev.target.value)} onKeyDown={ev => {
                if (ev.key === "Escape") { ev.stopPropagation(); setEdit(""); }
              }} />
              <button className="act ghost" type="button" onClick={() => setEdit("")}>{t("common.cancel")}</button>
              <button className="act go" disabled={busy || !next.trim() || !!renameIssue}>{t("common.save")}</button>
            </form>
            {self && <p className="lead">{t("settings.adminRenameHint")}</p>}
            {renameIssue && <p className="err">{renameIssue}</p>}
          </div>}
          {login?.id === id && linkBox(login.url, name, true)}
        </li>;
      })}
      {invites.map(inv => <li className="mem-block is-pending" key={inv.invite_id}>
        <div className="mem">
          <i className="lamp pending" data-tip={t("common.notJoined")} />
          <div className="mem-b"><b>{inv.display_name}</b><em>{t("common.notJoined")}</em></div>
          <div className="mem-a">
            <button className="act ghost bad" onClick={() => remove("invites", inv.invite_id, inv.display_name)}>{t("common.remove")}</button>
          </div>
        </div>
      </li>)}
    </ul>
  </div>;
}
