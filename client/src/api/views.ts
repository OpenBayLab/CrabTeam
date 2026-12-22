import type { Person, Snapshot } from "../state/protocol.js";
import { managerStatus } from "../agent/manager.js";
import { avatarEnabled, managerSlot } from "../state/session.js";
import { type Wire, type Account, type MemberProject, ClientState } from "../state/types.js";
import { presentConversations } from "./cards.js";

export function viewProject(ctx: ClientState, project: MemberProject, agent: boolean) {
  const rt = ctx.runtime.get(project.project_id)!;
  const snap = rt.snapshot;
  const view: Wire = {
    team_id: project.team_id,
    project_id: project.project_id,
    hub_id: project.hub_id,
    hub_name: project.hub_name,
    name: (snap && snap.name) || "",
    max_upload_mb: snap?.max_upload_mb,
    status: (snap && snap.status) || "",
    role: "member",
    owner: (snap && snap.owner) || "",
    hub_status: ctx.accountRuntime.get(project.team_id)?.hubStatus || "connecting",
    self_user_id: project.user_id,
    display_name: project.display_name,
    utc_offset: Number.isInteger(snap?.utc_offset) ? snap?.utc_offset : 0,
    language: snap && snap.language === "zh-CN" ? "zh-CN" : "en",
    members: ((snap && snap.members) || []).map((member) => ({
      user_id: member.user_id,
      display_name: member.display_name,
      avatar_enabled: Boolean(member.avatar_enabled),
      avatar_status: member.user_id === project.user_id
        ? (rt.avatarStatus || member.avatar_status || "idle")
        : undefined,
      online: Boolean(member.online),
      is_admin: Boolean(member.is_admin),
    })),
    invites: presentInvites(snap?.invites),
    former_members: (snap && snap.former_members) || [],
    conversations: presentConversations((snap && snap.conversations) || [], project),
    avatar: {
      enabled: avatarEnabled(ctx, project),
      dir: project.avatar.dir || "",
      status: rt.avatarStatus || "idle",
      progress: rt.avatarStatus === "running" ? project.mode === "cloud" ? snap?.agent_progress : { started_ms: rt.startedMs } : undefined,
      error: rt.avatarError || "",
      next_wake_at: project.mode === "cloud" ? (rt.nextWakeAt || "") : "",
    },
    manager: {
      enabled: Boolean(snap && snap.manager_enabled),
    },
    cli_registered: Boolean(project.cli && project.cli.argv && project.cli.argv.length),
  };
  if (agent) view.cli = project.cli ? { argv: project.cli.argv, cwd: project.cli.cwd || "" } : null;
  return view;
}

export function presentMembers(list: Person[] = []) {
  return (list || []).map((member) => ({
    user_id: member.user_id,
    display_name: member.display_name,
    avatar_enabled: Boolean(member.avatar_enabled),
    online: Boolean(member.online),
    is_admin: Boolean(member.is_admin),
  }));
}

export function presentInvites(list: Wire[] = []) {
  return (list || []).flatMap((item) => {
    if (!item || !item.invite_id || !item.display_name) return [];
    return [{
      invite_id: String(item.invite_id),
      display_name: String(item.display_name),
      created_at: String(item.created_at || ""),
    }];
  });
}

export function viewAdminProject(ctx: ClientState, admin: Account, snap: Partial<Snapshot> & {project_id:string}) {
  const mgr = ctx.managers[snap.project_id];
  const status = managerStatus(ctx, snap.project_id);
  return {
    project_id: snap.project_id,
    team_id: snap.team_id,
    hub_id: admin.hub_id,
    hub_name: admin.hub_name,
    name: snap.name || "",
    max_upload_mb: snap.max_upload_mb,
    status: snap.status || "",
    role: "admin",
    owner: snap.owner || "",
    hub_status: (ctx.adminRuntime?.hubStatus) || "connecting",
    self_user_id: admin.user_id,
    display_name: admin.display_name,
    utc_offset: Number.isInteger(snap.utc_offset) ? snap.utc_offset : 0,
    language: snap.language === "zh-CN" ? "zh-CN" : "en",
    members: presentMembers(snap.members),
    invites: presentInvites(snap.invites),
    former_members: snap.former_members || [],
    conversations: presentConversations(snap.conversations || [], mgr),
    avatar: { enabled: false, dir: "", status: "idle", error: "" },
    manager: {
      enabled: Boolean(snap.manager_enabled),
      dir: (mgr && mgr.dir) || "",
      status,
      progress: status === "running" ? admin.mode === "cloud" ? snap.agent_progress : { started_ms: managerSlot(ctx, snap.project_id).startedMs } : undefined,
      error: admin.mode === "cloud"
        ? ((ctx.adminRuntime.agentStatus.get(snap.project_id) || {}).error || "")
        : ((mgr && mgr.error) || ""),
      next_wake_at: admin.mode === "cloud"
        ? ((ctx.adminRuntime.agentStatus.get(snap.project_id) || {}).next_wake_at || "")
        : "",
    },
    cli_registered: Boolean(mgr && mgr.cli && mgr.cli.argv && mgr.cli.argv.length),
  };
}

export function viewHubs(ctx: ClientState) {
  const account = ctx.admin ?? ctx.accounts[0];
  if (!account) return [];
  const statuses = ctx.accounts.map(item => ctx.accountRuntime.get(item.team_id)?.hubStatus ?? "connecting");
  const status = ctx.admin ? ctx.adminRuntime.hubStatus
    : statuses.includes("failed") ? "failed" : statuses.includes("connecting") ? "connecting" : "connected";
  return [{
    hub_id: ctx.hubId, name: account.hub_name, url: account.public_url, mode: account.mode, status,
    my_admin: ctx.admin?.display_name ?? "",
  }];
}

export function viewState(ctx: ClientState) {
  const list: Wire[] = [];
  const seen = new Set();
  const admin = ctx.admin;
  if (admin) {
    for (const snap of ctx.adminRuntime.snapshots.values()) {
      list.push(viewAdminProject(ctx, admin, snap));
      seen.add(snap.project_id);
    }
  }
  for (const project of ctx.projects) {
    if (seen.has(project.project_id) || !ctx.runtime.get(project.project_id)?.synced) continue;
    list.push(viewProject(ctx, project, false));
  }
  const teams = [...ctx.directories.values()];
  for (const p of list) p.team_name = ctx.directories.get(String(p.team_id))?.name || "";
  return { hubs: viewHubs(ctx), teams, projects: list };
}

export function viewAgentProjects(ctx: ClientState) {
  const extra = [];
  const covered = new Set();
  for (const mgr of Object.values(ctx.managers)) {
    const admin = ctx.admin;
    if (!admin) continue;
    covered.add(mgr.project_id);
    const rt = ctx.adminRuntime;
    const snap = (rt && rt.snapshots.get(mgr.project_id)) || { project_id: mgr.project_id };
    const view: Wire = viewAdminProject(ctx, admin, snap);
    view.cli = mgr.cli ? { argv: mgr.cli.argv, cwd: mgr.cli.cwd || "" } : null;
    extra.push(view);
  }
  const member = ctx.projects.filter(project => !covered.has(project.project_id) && ctx.runtime.get(project.project_id)?.synced)
    .map(project => viewProject(ctx, project, true));
  return { projects: [...member, ...extra] };
}
