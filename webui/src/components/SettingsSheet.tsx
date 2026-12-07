import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { offsetLabel } from "../../../shared/time";
import { agentText, isAdmin, nameIssue, teamPath } from "../derive";
import { useI18n, type TranslateFn } from "../i18n";
import type { HubInfo, Team } from "../types";
import { ActIcon, Spin } from "../wait";
import { CopyButton } from "./CopyButton";
import { DriveTab } from "./DriveTab";
import { Face } from "./Face";
import { Picker } from "./Picker";
import { ProjectTab } from "./ProjectTab";

function wakeWhen(value?: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value || "");
  if (!match) return value || "";
  return `${Number(match[2])}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
}

export type SheetHandle = { leavePicker: () => boolean; leaveRename: () => boolean };

function memberNameErr(team: Team, raw: string, t: TranslateFn, exceptId = ""): string {
  const next = raw.trim();
  if (!next) return "";
  const issue = nameIssue(next, t);
  if (issue) return issue;
  const taken = (team.members || []).some((member) => member.user_id !== exceptId && member.display_name.trim() === next);
  return taken ? t("err.duplicateMember") : "";
}

export const SettingsSheet = forwardRef<SheetHandle, {
  team: Team;
  hubs: HubInfo[];
  version: number;
  tab: "members" | "project" | "drive" | "team";
  revision: number;
  onClose: () => void;
  onTab: (tab: "members" | "project" | "drive" | "team") => void;
  onAvatar: (teamId: string, enabled: boolean, dir: string) => Promise<void>;
  onManager: (teamId: string, enabled: boolean, dir: string) => Promise<void>;
  onTest: (teamId: string) => Promise<unknown>;
  onDm: (teamId: string, peer: string) => Promise<unknown>;
  onLeave: (teamId: string) => void;
  onUnregister: (teamId: string) => void;
  onDelete: (teamId: string) => void;
  onInvite: (teamId: string, name: string) => Promise<string>;
  onLogin: (teamId: string, userId: string) => Promise<string>;
  onRename: (teamId: string, userId: string, name: string) => Promise<void>;
  onRemove: (teamId: string, userId: string, name: string) => void;
  onError: (err: unknown) => void;
}>(function SettingsSheet({
  team, hubs, version, tab, revision, onClose, onTab, onAvatar, onManager, onTest, onDm, onLeave, onUnregister, onDelete, onInvite, onLogin, onRename, onRemove, onError,
}, ref) {
  const { t } = useI18n();
  const admin = isAdmin(team, hubs);
  const cloud = hubs.find((item) => item.hub_id === team.hub_id)?.mode === "cloud";
  const agent = admin ? team.manager : team.avatar;
  const [picker, setPicker] = useState(false);
  const [dir, setDir] = useState(agent?.dir || "");
  const [pending, setPending] = useState("");
  const lock = useRef(false);
  const [inviteDraft, setInviteDraft] = useState("");
  const [inviteErr, setInviteErr] = useState("");
  const [inviteLink, setInviteLink] = useState<{ name: string; url: string } | null>(null);
  const [renameId, setRenameId] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [renameErr, setRenameErr] = useState("");
  const [relog, setRelog] = useState<{ userId: string; name: string; url: string } | null>(null);
  const on = !!agent?.enabled;
  useEffect(() => {
    if (agent?.enabled) setDir(agent.dir || "");
  }, [team]);
  useImperativeHandle(ref, () => ({
    leavePicker: () => {
      if (!picker) return false;
      setPicker(false);
      return true;
    },
    leaveRename: () => {
      if (!renameId) return false;
      setRenameId("");
      setRenameDraft("");
      setRenameErr("");
      return true;
    },
  }), [picker, renameId]);
  const tabs = [
    ["members", t("settings.tabMembers")],
    ["project", t("settings.tabProject")],
    ["drive", t("settings.tabDrive")],
    ["team", t("settings.tabSettings")],
  ] as const;
  const name = admin ? "manager agent" : "avatar";
  const teamName = team.name || team.team_id;
  const status = on ? agentText(agent?.status, t) : t("settings.notEnabled");
  const cliNote = cloud || team.cli_registered ? "" : t("settings.cliUnregisteredSuffix");
  const hint = admin
    ? (cloud ? t("settings.managerCloudHint") : t("settings.managerEdgeHint"))
    : (cloud ? t("settings.avatarCloudHint") : t("settings.avatarEdgeHint"));
  const retrying = agent?.status === "error";
  const testHint = `${admin ? t("settings.testManagerHint") : t("settings.testAvatarHint")}${retrying ? t("settings.retryOnErrorHint") : ""}`;
  const testAction = retrying ? t("common.retry") : t("settings.test");
  const teamLangLabel = team.language === "zh-CN" ? "简体中文" : "English";
  const saving = pending === "agent" || pending === "clear";
  function track(key: string, job: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    setPending(key);
    Promise.resolve().then(job).catch(onError).finally(() => {
      lock.current = false;
      setPending("");
    });
  }
  function saveAgent(enabled: boolean, nextDir: string, key = "agent") {
    const job = admin ? onManager(team.team_id, enabled, nextDir) : onAvatar(team.team_id, enabled, nextDir);
    track(key, () => job);
  }
  return (
    <>
      {picker ? (
        <Picker
          titleId="settingsTitle"
          start={dir.trim()}
          onBack={() => setPicker(false)}
          onClose={onClose}
          onHere={(path) => { setDir(path); setPicker(false); saveAgent(false, path); }}
          onError={onError}
        />
      ) : null}
      <div className="sheet" hidden={picker}>
        <div className="dlg-h">
          <h2 id={picker ? undefined : "settingsTitle"}>{teamName}</h2>
          <button className="act line" type="button" aria-label={t("common.closeOf", { name: teamName })} onClick={onClose}><i className="ph ph-x" aria-hidden="true" />{t("common.close")}</button>
        </div>
        <div className="stabs" role="tablist" aria-label={t("side.teamSettings", { name: teamName })}>
          {tabs.map(([id, label]) => (
            <button
              type="button"
              key={id}
              id={`tab-${id}`}
              role="tab"
              className={tab === id ? "on" : ""}
              aria-selected={tab === id}
              aria-controls={`panel-${id}`}
              onClick={() => onTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="dlg-b">
          <div role="tabpanel" id="panel-members" aria-labelledby="tab-members" hidden={tab !== "members"}>
            <div className="tab-pad">
              {admin ? (
                <>
                  <div className="grp">{t("settings.addMember")}</div>
                  <div className="add-row">
                    <input aria-label={t("settings.memberDisplayName")} value={inviteDraft} placeholder={t("settings.memberDisplayName")} autoComplete="off" onChange={(ev) => {
                      setInviteDraft(ev.target.value);
                      setInviteErr(memberNameErr(team, ev.target.value, t));
                    }} onKeyDown={(ev) => {
                      if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                      ev.preventDefault();
                      ev.currentTarget.closest(".add-row")?.querySelector("button")?.click();
                    }} />
                    <button className="act go" type="button" disabled={!inviteDraft.trim() || !!inviteErr || pending === "invite"} aria-busy={pending === "invite" || undefined} onClick={() => {
                      const value = inviteDraft.trim();
                      const issue = memberNameErr(team, value, t);
                      if (!value || issue) {
                        setInviteErr(issue);
                        return;
                      }
                      track("invite", () => onInvite(team.team_id, value).then((url) => {
                        setInviteErr("");
                        setInviteDraft("");
                        setInviteLink({ name: value, url });
                      }));
                    }}><ActIcon name="link" busy={pending === "invite"} />{t("settings.generateInvite")}</button>
                  </div>
                  <p className="err" role="alert" hidden={!inviteErr}>{inviteErr}</p>
                  {inviteLink ? (
                    <div className="invite">
                      <div className="invite-url"><code>{inviteLink.url}</code><CopyButton url={inviteLink.url} label={t("settings.inviteLink")} auto /></div>
                      <small>{t("settings.inviteOnceNote", { name: inviteLink.name })}</small>
                    </div>
                  ) : null}
                </>
              ) : null}
              <div className="grp">{t("settings.membersCount", { count: (team.members || []).length })}</div>
              <ul className="rows">
                {(team.members || []).map((member) => {
                  const mine = member.user_id === team.self_user_id;
                  const editing = renameId === member.user_id;
                  const tags = [mine ? t("common.me") : "", member.is_admin ? t("common.admin") : "", member.avatar_enabled ? "avatar" : ""].filter(Boolean);
                  const renameIssue = memberNameErr(team, renameDraft, t, member.user_id);
                  const blocked = !renameDraft.trim() || !!renameIssue;
                  const who = member.display_name;
                  return (
                    <li className="mem-block" key={member.user_id}>
                      <div className="mem">
                        <span className="ava">
                          <Face id={member.user_id} name={who} />
                          <i className={`dot${member.online ? " on" : ""}`} aria-hidden="true" />
                        </span>
                        <div className="mem-b">
                          <b>{who}</b>
                          <span className="sr">{member.online ? t("common.online") : t("common.offline")}</span>
                          {tags.map((tag) => <em key={tag}>{tag}</em>)}
                        </div>
                        {mine && !admin ? null : (
                          <div className="mem-a">
                            {mine ? null : <button className="act line" type="button" aria-label={t("settings.dmOf", { name: who })} disabled={pending === `dm:${member.user_id}`} aria-busy={pending === `dm:${member.user_id}` || undefined} onClick={() => track(`dm:${member.user_id}`, () => onDm(team.team_id, member.user_id))}><ActIcon name="chat-teardrop" busy={pending === `dm:${member.user_id}`} />{t("settings.dm")}</button>}
                            {admin && !mine ? <button className="act line" type="button" aria-label={t("settings.loginLinkOf", { name: who })} disabled={pending === `login:${member.user_id}`} aria-busy={pending === `login:${member.user_id}` || undefined} onClick={() => {
                              track(`login:${member.user_id}`, () => onLogin(team.team_id, member.user_id).then((url) => setRelog({ userId: member.user_id, name: who, url })));
                            }}><ActIcon name="key" busy={pending === `login:${member.user_id}`} />{t("settings.loginLink")}</button> : null}
                            {admin ? <button className={`act line${editing ? " on" : ""}`} type="button" aria-expanded={editing} aria-controls={`rename-${member.user_id}`} aria-label={t("settings.renameOf", { name: who })} onClick={() => {
                              if (editing) {
                                setRenameId("");
                                return;
                              }
                              setRenameId(member.user_id);
                              setRenameDraft(who);
                              setRenameErr("");
                            }}><i className="ph ph-pencil-simple" aria-hidden="true" />{t("settings.rename")}</button> : null}
                            {admin && !mine && !member.is_admin ? <button className="act danger" type="button" aria-label={t("settings.removeMemberOf", { name: who })} onClick={() => onRemove(team.team_id, member.user_id, who)}><i className="ph ph-user-minus" aria-hidden="true" />{t("common.remove")}</button> : null}
                          </div>
                        )}
                      </div>
                      <div className="mem-edit" id={`rename-${member.user_id}`} hidden={!editing}>
                        <div className="add-row">
                          <input aria-label={t("settings.displayNameOf", { name: who })} value={renameDraft} placeholder={t("settings.displayName")} autoComplete="off" onChange={(ev) => {
                            setRenameDraft(ev.target.value);
                            setRenameErr(memberNameErr(team, ev.target.value, t, member.user_id));
                          }} onKeyDown={(ev) => {
                            if (ev.key !== "Enter" || ev.nativeEvent.isComposing) return;
                            ev.preventDefault();
                            (ev.currentTarget.closest(".add-row")?.querySelector(".act.go") as HTMLButtonElement | null)?.click();
                          }} />
                          <button className="act line" type="button" aria-label={t("settings.cancelEditOf", { name: who })} onClick={() => setRenameId("")}>{t("common.cancel")}</button>
                          <button className="act go" type="button" aria-label={t("settings.saveNameOf", { name: who })} disabled={blocked || pending === `rename:${member.user_id}`} aria-busy={pending === `rename:${member.user_id}` || undefined} onClick={() => {
                            const value = renameDraft.trim();
                            if (!value || memberNameErr(team, value, t, member.user_id)) return;
                            track(`rename:${member.user_id}`, () => onRename(team.team_id, member.user_id, value).then(() => setRenameId("")));
                          }}><Spin on={pending === `rename:${member.user_id}`} />{t("common.save")}</button>
                        </div>
                        {mine && member.is_admin ? <p className="lead">{t("settings.adminRenameHint", { path: teamPath(team, hubs) })}</p> : null}
                        <p className="err" role="alert" hidden={!renameErr}>{renameErr}</p>
                      </div>
                      {relog && relog.userId === member.user_id ? (
                        <div className="invite">
                          <div className="invite-url"><code>{relog.url}</code><CopyButton url={relog.url} label={t("settings.memberLoginLink", { name: relog.name })} auto /></div>
                          <small>{t("settings.relogNote", { name: relog.name })}</small>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
          <div role="tabpanel" id="panel-project" aria-labelledby="tab-project" hidden={tab !== "project"}>
            <ProjectTab team={team} hubs={hubs} version={version} revision={revision} onError={onError} />
          </div>
          <div role="tabpanel" id="panel-drive" aria-labelledby="tab-drive" hidden={tab !== "drive"}>
            <DriveTab team={team} revision={revision} onError={onError} />
          </div>
          <div role="tabpanel" id="panel-team" aria-labelledby="tab-team" hidden={tab !== "team"}>
            <div className="tab-pad">
              <div className="grp">{name}</div>
              <p className="lead">{t("settings.teamZoneAndLang", { zone: offsetLabel(team.utc_offset), lang: teamLangLabel })}</p>
              <div className="dir-row">
                <div className={`dir-show${!dir.trim() || on ? " muted" : ""}`}>
                  <i className="ph ph-folder" aria-hidden="true" />
                  <span>{dir.trim() || t("settings.noDirChosen")}</span>
                </div>
                {on ? null : <button className="act line" type="button" disabled={saving} onClick={() => setPicker(true)}><i className="ph ph-folder-open" aria-hidden="true" />{t("picker.chooseDir")}</button>}
                {!on && dir.trim() ? <button className="act line ico" type="button" aria-label={t("settings.clearDirOf", { name })} disabled={saving} aria-busy={pending === "clear" || undefined} onClick={() => { setDir(""); saveAgent(false, "", "clear"); }}><ActIcon name="x" busy={pending === "clear"} /></button> : null}
              </div>
              <div className="sw-row">
                <div className="sw-t">
                  <b>{t("settings.enableAgent", { name })}</b>
                  <small role="status">{hint} · {status}{cliNote}</small>
                </div>
                <button
                  type="button"
                  className={`sw${on ? " on" : ""}`}
                  aria-label={t("settings.enableAgent", { name })}
                  aria-pressed={on}
                  aria-busy={saving || undefined}
                  disabled={saving || (!on && !(dir.trim() && (cloud || team.cli_registered)))}
                  onClick={() => saveAgent(!on, dir)}
                >
                  <Spin on={pending === "agent"} />
                </button>
              </div>
              {agent?.error ? <p className="err" role="alert">{agent.error}</p> : null}
              <div className="dir-row">
                <button className="act line" type="button" aria-label={t("common.actionOf", { action: testAction, name })} disabled={!on || pending === "test"} aria-busy={pending === "test" || undefined} onClick={() => track("test", () => onTest(team.team_id))}><ActIcon name="paper-plane-tilt" busy={pending === "test"} />{testAction}</button>
                <span className="qhint">{testHint}</span>
              </div>
              {cloud && agent?.next_wake_at ? <p className="qhint">{t("settings.nextWake", { time: wakeWhen(agent.next_wake_at) })}</p> : null}
              {admin ? (
                <>
                  <div className="grp">{t("settings.deleteTeam")}</div>
                  <div className="danger-block">
                    <p className="lead">{t("settings.deleteTeamLead")}</p>
                    <button className="act danger" type="button" aria-label={t("settings.deleteTeamOf", { name: teamName })} onClick={() => onDelete(team.team_id)}><i className="ph ph-trash" aria-hidden="true" />{t("settings.deleteTeam")}</button>
                  </div>
                </>
              ) : (
                <>
                  <div className="grp">{t("settings.account")}</div>
                  <div className="danger-block">
                    <p className="lead">{t("settings.unregisterLead")}</p>
                    <button className="act danger" type="button" aria-label={t("settings.unregisterOf", { name: teamName })} onClick={() => onUnregister(team.team_id)}><i className="ph ph-sign-out" aria-hidden="true" />{t("settings.unregister")}</button>
                  </div>
                  <div className="danger-block">
                    <p className="lead">{t("settings.leaveTeamLead")}</p>
                    <button className="act danger" type="button" aria-label={t("settings.leaveTeamOf", { name: teamName })} onClick={() => onLeave(team.team_id)}><i className="ph ph-door" aria-hidden="true" />{t("settings.leaveTeam")}</button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
});
