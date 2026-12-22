import { useState, useRef, useEffect } from "react";
import { useI18n } from "../i18n";
import { offsetLabel } from "../../../shared/time";
import { agentText, isAdmin, modeLabel, nameIssue, lamp, hubText, projectPath } from "../derive";
import { ActIcon, Spin } from "../wait";
import { Switch } from "./Switch";
import { Picker } from "./Picker";
import type { Project, HubInfo } from "../types";

function wakeWhen(value?: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value || "");
  if (!match) return value || "";
  return `${Number(match[2])}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
}

type Props = {
  currentProject: Project;
  projects: Project[];
  hubs: HubInfo[];
  picker: boolean;
  setPicker: (open: boolean) => void;
  onAvatar: (projectId: string, enabled: boolean, dir: string) => Promise<void>;
  onManager: (projectId: string, enabled: boolean, dir: string) => Promise<void>;
  onTest: (projectId: string) => Promise<unknown>;
  onDelete: (projectId: string) => void;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onError: (err: unknown) => void;
};

export function BoardSettings({ currentProject, projects, hubs, picker, setPicker, onManager, onAvatar,
  onTest, onDelete, onRenameProject, onError }: Props) {
  const { t } = useI18n();
  const admin = isAdmin(currentProject, hubs);
  const agent = admin ? currentProject.manager : currentProject.avatar;
  const projectName = currentProject.name || currentProject.project_id;
  const hub = hubs.find(item => item.hub_id === currentProject.hub_id);
  const cloud = hub?.mode === "cloud";
  const [dir, setDir] = useState("");
  const [pending, setPending] = useState("");
  const [projectDraft, setProjectDraft] = useState<string | null>(null);
  const lock = useRef(false);
  useEffect(() => { setDir(agent?.dir || ""); }, [agent?.dir]);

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
    if (lock.current) return;
    const prevDir = agent?.dir || "";
    setDir(nextDir);
    track(key, async () => {
      try {
        await (admin ? onManager(currentProject.projectKey, enabled, nextDir) : onAvatar(currentProject.projectKey, enabled, nextDir));
      } catch (err) {
        setDir(prevDir);
        throw err;
      }
    });
  }

  if (picker) {
    return (
      <Picker
        start={dir.trim()}
        onBack={() => setPicker(false)}
        onHere={(path) => {
          setPicker(false);
          saveAgent(false, path);
        }}
        onError={onError}
      />
    );
  }
  const on = Boolean(agent?.enabled);
  const name = admin ? "manager agent" : "avatar";
  const status = on ? agentText(agent?.status, t) : t("settings.notEnabled");
  const cliNote = cloud || currentProject.cli_registered ? "" : t("settings.cliUnregisteredSuffix");
  const hint = admin
    ? (cloud ? t("settings.managerCloudHint") : t("settings.managerEdgeHint"))
    : (cloud ? t("settings.avatarCloudHint") : t("settings.avatarEdgeHint"));
  const retrying = agent?.status === "error";
  const testHint = `${admin ? t("settings.testManagerHint") : t("settings.testAvatarHint")}${retrying ? t("settings.retryOnErrorHint") : ""}`;
  const testAction = retrying ? t("common.retry") : t("settings.test");
  const projectLangLabel = currentProject.language === "zh-CN" ? "简体中文" : "English";
  const hubSt = currentProject.hub_status || hub?.status || "connected";
  const hubSub = [hubText(hubSt, t), hub?.url || ""].filter(Boolean).join(" · ");
  const canEnable = Boolean(dir.trim() && (cloud || currentProject.cli_registered));
  const locked = !on && !canEnable;
  const swTip = locked
    ? (!dir.trim() ? t("settings.pickDirFirstTip") : t("settings.registerCliFirstTip"))
    : (on ? t("settings.disableAgent", { name }) : t("settings.enableAgent", { name }));
  const clearDirLabel = t("settings.clearDirOf", { name });
  const nextName = (projectDraft ?? projectName).trim();
  const duplicate = projects.some(item => item.teamKey === currentProject.teamKey &&
    item.projectKey !== currentProject.projectKey && item.name === nextName);
  const nameError = nameIssue(nextName, t) || (duplicate ? t("err.duplicateProject") : "");
  const saving = pending === "agent" || pending === "clear";
  const busyAny = Boolean(pending);

  return (
    <div className="tab-pad set-view">
      {admin ? (
        <form className="set-sec" onSubmit={ev => {
          ev.preventDefault();
          if (!busyAny && !nameError && nextName !== projectName) {
            track("rename-project", () => onRenameProject(currentProject.projectKey, nextName).then(() => setProjectDraft(null)));
          }
        }}>
          <label className="grp" htmlFor="editProjectName">{t("projects.name")}</label>
          <div className="add-row">
            <input id="editProjectName" autoComplete="off" value={projectDraft ?? projectName} readOnly={pending === "rename-project"}
              aria-invalid={!!nameError} aria-describedby="editProjectErr" onChange={ev => setProjectDraft(ev.target.value)} />
            <button className="act go" type="submit" disabled={busyAny || !!nameError || nextName === projectName}>
              {pending === "rename-project" ? <Spin on /> : null}{t("common.save")}
            </button>
          </div>
          <p className="err" id="editProjectErr" role="alert" hidden={!nameError}>{nameError}</p>
        </form>
      ) : null}
      <section className="set-sec">
        <div className="grp">{t("settings.teamInfo")}</div>
        <div className="meta-grid">
          <div className="meta-card">
            <small>{t("settings.hubAndAdmin")}</small>
            <div className="meta-v">
              <i className={`lamp ${lamp(hubSt)}`} aria-hidden="true" />
              <b>{projectPath(currentProject, hubs)}</b>
              <em>{admin ? t("common.admin") : t("common.member")}</em>
            </div>
            <span className="meta-sub">{hubSub}</span>
          </div>
          <div className="meta-card">
            <small>{t("settings.modeAndLocale")}</small>
            <div className="meta-v">
              <b>{modeLabel(hub, t)}</b>
            </div>
            <span className="meta-sub">{t("settings.teamZoneAndLang", { zone: offsetLabel(currentProject.utc_offset), lang: projectLangLabel })}</span>
          </div>
        </div>
      </section>
      <section className="set-sec">
        <div className="grp">{name}</div>
        <div className="set-list">
          <div className="set-row">
            <div className="set-copy">
              <b>{t("settings.enableAgent", { name })}</b>
              <small id="agentSub" role="status">{hint} · {status}{cliNote}</small>
              {cloud && agent?.next_wake_at ? (
                <span className="set-wake">{t("settings.nextWake", { time: wakeWhen(agent.next_wake_at) })}</span>
              ) : null}
              {agent?.error ? <p className="set-err" role="alert">{agent.error}</p> : null}
            </div>
            <div className="set-ctrl">
              <Switch
                on={on}
                label={t("settings.enableAgent", { name })}
                tip={swTip}
                busy={saving}
                disabled={saving || locked}
                onToggle={() => saveAgent(!on, dir)}
              />
            </div>
          </div>
          <div className="set-row" id="workDirRow">
            <div className="set-copy">
              <b>{t("settings.workDir")}</b>
              <span className={`set-dir${!dir.trim() || on ? " muted" : ""}`}>
                <i className="ph ph-folder" aria-hidden="true" />
                <span>{dir.trim() || t("settings.noDirChosen")}</span>
              </span>
            </div>
            {!on ? (
              <div className="set-ctrl">
                <button className="act ghost" type="button" disabled={busyAny} onClick={() => setPicker(true)}>
                  {t("picker.chooseDir")}
                </button>
                {dir.trim() ? (
                  <button
                    className="act ghost ico clear-dir"
                    type="button"
                    aria-label={clearDirLabel}
                    data-tip={t("settings.clearDir")}
                    disabled={busyAny}
                    aria-busy={pending === "clear" || undefined}
                    onClick={() => saveAgent(false, "", "clear")}
                  >
                    <ActIcon name="x" busy={pending === "clear"} />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="set-row">
            <div className="set-copy">
              <b>{t("settings.testTitle")}</b>
              <small>{testHint}</small>
            </div>
            <div className="set-ctrl">
              <button
                className="act ghost"
                type="button"
                aria-label={t("common.actionOf", { action: testAction, name })}
                disabled={!on || pending === "test"}
                aria-busy={pending === "test" || undefined}
                onClick={() => track("test", () => onTest(currentProject.projectKey))}
              >
                <Spin on={pending === "test"} />
                {testAction}
              </button>
            </div>
          </div>
        </div>
      </section>
      {admin ? (
        <section className="set-sec">
          <div className="grp">{t("settings.dangerZone")}</div>
          <div className="set-list">
            <div className="set-row">
              <div className="set-copy">
                <b>{t("settings.deleteProject")}</b>
                <small>{t("settings.deleteProjectLead")}</small>
              </div>
              <div className="set-ctrl">
                <button
                  className="act ghost bad"
                  type="button"
                  aria-label={t("settings.deleteProject")}
                  onClick={() => onDelete(currentProject.projectKey)}
                >
                  {t("settings.deleteProject")}
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : null}
    </div>
  );
}
