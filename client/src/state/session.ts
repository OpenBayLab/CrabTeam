import { HubFailure } from "../errors.js";
import { type MemberProject, type Credential, type ManagerSlot, ClientState, type MemberRuntime } from "./types.js";

function snapshot(ctx: ClientState, projectId: string) {
  return ctx.adminRuntime.snapshots.get(projectId) ?? ctx.runtime.get(projectId)?.snapshot;
}

export function offsetOf(ctx: ClientState, projectId: string): number {
  const offset = snapshot(ctx, projectId)?.utc_offset;
  return offset ?? 0;
}

export function languageOf(ctx: ClientState, projectId: string) {
  return snapshot(ctx, projectId)?.language === "zh-CN" ? "zh-CN" : "en";
}

export function languageNote(lang: string) {
  return lang === "zh-CN"
    ? "项目工作语言为简体中文（zh-CN），所有回复、提问卡片、计划书、推进表与群空间文档须使用简体中文（除非成员明确要求其它语言）。"
    : "项目工作语言为英文（English, en），所有回复、提问卡片、计划书、推进表与群空间文档须使用英文（除非成员明确要求其它语言）。";
}

export function managerEnabled(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  const rt = mgr && ctx.adminRuntime;
  const snap = rt && rt.snapshots.get(projectId);
  return Boolean(snap && snap.manager_enabled);
}

export function avatarEnabled(ctx: ClientState, project: MemberProject) {
  const rt = project && ctx.runtime.get(project.project_id);
  const members = (rt && rt.snapshot && rt.snapshot.members) || [];
  const self = members.find((member) => member.user_id === project.user_id);
  return Boolean(self && self.avatar_enabled);
}

export function noteManagerEnabled(ctx: ClientState, projectId: string, enabled: boolean) {
  const mgr = ctx.managers[projectId];
  const rt = mgr && ctx.adminRuntime;
  if (!rt) return;
  const snap = rt.snapshots.get(projectId);
  if (snap) snap.manager_enabled = Boolean(enabled);
  rt.syncEpoch += 1;
}

export function noteAvatarEnabled(ctx: ClientState, project: MemberProject, enabled: boolean) {
  const rt = ensureRuntime(ctx, project.project_id);
  const members = (rt.snapshot && rt.snapshot.members) || [];
  const self = members.find((member) => member.user_id === project.user_id);
  if (self) self.avatar_enabled = Boolean(enabled);
}

export function mustAccount(ctx: ClientState, teamId: string) {
  const found = ctx.accounts.find(item => item.team_id === teamId);
  if (!found) throw HubFailure(404, "not_found", "未加入该团队");
  return found;
}

export function teamAdmin(ctx: ClientState, teamId: string) {
  const found = ctx.admin;
  if (!found || ctx.directories.get(teamId)?.role !== "admin") throw HubFailure(403, "forbidden", "需要团队管理员权限");
  return found;
}

export function findProject(ctx: ClientState, projectId: string) {
  return ctx.projects.find((item) => item.project_id === projectId) || null;
}

export function sessionFor(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  if (mgr) {
    const admin = ctx.admin;
    if (admin) return admin;
  }
  return findProject(ctx, projectId);
}

export function mustSession(ctx: ClientState, projectId: string) {
  const found = sessionFor(ctx, projectId);
  if (!found) throw HubFailure(404, "not_found", "项目不存在");
  return found;
}

export function mustManager(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  if (!mgr || !ctx.admin) throw HubFailure(404, "not_found", "项目不存在");
  return mgr;
}

export function mustAdmin(ctx: ClientState, projectId: string) {
  mustManager(ctx, projectId);
  return ctx.admin!;
}

export function credKey(cred: Credential) {
  return cred.kind === "admin" ? `admin:${cred.hub_id}` : `member:${cred.team_id}:${cred.user_id}`;
}

export function mustProject(ctx: ClientState, projectId: string) {
  const project = findProject(ctx, projectId);
  if (!project) throw HubFailure(404, "not_found", "项目不存在");
  return project;
}

export function ensureRuntime(ctx: ClientState, projectId: string) {
  let found = ctx.runtime.get(projectId);
  if (!found) {
    found = {
      seqs: {},
      synced: false,
      snapshot: null,
      avatarStatus: "idle",
      avatarError: "",
      nextWakeAt: "",
    };
    ctx.runtime.set(projectId, found);
  }
  return found;
}

export function conversationOf(rt: MemberRuntime | undefined, conversationId: string) {
  const list = (rt && rt.snapshot && rt.snapshot.conversations) || [];
  return list.find((item) => item.conversation_id === conversationId) || null;
}

export function managerSlot(ctx: ClientState, projectId: string): ManagerSlot {
  let found = ctx.managerSlots.get(projectId);
  if (!found) {
    found = { extra: [], busy: false, dirty: false, overview: null, status: "idle", failedKey: "", stopped: false, retrying: false };
    ctx.managerSlots.set(projectId, found);
  }
  return found;
}
