import type { HubEvent, SyncResponse, Poll, Snapshot, Team } from "../state/protocol.js";
import { pullAgentCalls } from "../agent/actions.js";
import { loadOverview, kick } from "../agent/manager.js";
import { emit } from "../api/http.js";
import { failure } from "../errors.js";
import { hubJson } from "../session/http.js";
import { forgetAdmin, dropManager } from "../session/remove.js";
import { managerEnabled, managerSlot } from "../state/session.js";
import { normalizeManager, save } from "../state/storage.js";
import { type Run, type AdminRuntime, type Account, ClientState } from "../state/types.js";
import { BACKOFF_MS, sleep } from "../util.js";
import { forwardUploadProgress } from "./member.js";

export function patchSnapshot(rt: AdminRuntime, projectId: string, convId: string, seq: number, field: "read_seq" | "last_seq") {
  const snap = rt.snapshots.get(projectId);
  if (!snap) return false;
  const conv = (snap.conversations || []).find((item) => item.conversation_id === convId);
  if (!conv) return false;
  conv[field] = Math.max(conv[field] || 0, seq || 0);
  return true;
}

export function pullAdmin(ctx: ClientState, admin: Account, run: Run) {
  const rt = ctx.adminRuntime;
  const sync = (rt.syncJob || Promise.resolve()).then(() => {
    if (!run.stop && ctx.admin === admin) return syncAdmin(ctx, admin, run);
  });
  rt.syncJob = sync.catch(() => {});
  return sync;
}

export function setAdminTeams(ctx: ClientState, admin: Account, teams: Team[]) {
  const ids = new Set(teams.map(t => t.team_id));
  for (const id of ctx.ownedTeamIds) if (!ids.has(id)) ctx.directories.delete(id);
  for (const team of teams) ctx.directories.set(team.team_id, { ...team, hub_id: admin.hub_id });
}

export async function syncAdmin(ctx: ClientState, admin: Account, run: Run) {
  const rt = ctx.adminRuntime;
  const epoch = ++rt.syncEpoch;
  const body = await hubJson<SyncResponse>(ctx, admin, { path: "/v1/sync" });
  if (run.stop || ctx.admin !== admin || rt.syncEpoch !== epoch) return;
  let dirty = false;
  if (body.hub && body.hub.name && body.hub.name !== admin.hub_name) {
    admin.hub_name = body.hub.name;
    dirty = true;
  }
  if (body.hub && body.hub.public_url && body.hub.public_url !== admin.public_url) {
    admin.public_url = body.hub.public_url;
    dirty = true;
  }
  if (body.hub && body.hub.mode && body.hub.mode !== admin.mode) {
    admin.mode = body.hub.mode === "cloud" ? "cloud" : "edge";
    dirty = true;
  }
  if (body.user && body.user.display_name && body.user.display_name !== admin.display_name) {
    admin.display_name = body.user.display_name;
    dirty = true;
  }
  setAdminTeams(ctx, admin, body.teams);
  const rows = body.projects;
  const next = new Map<string, Snapshot>(rows.map((row) => [row.project_id, row]));
  for (const projectId of Object.keys(ctx.managers)) {
    if (ctx.managers[projectId].hub_id === admin.hub_id && !next.has(projectId)) {
      await dropManager(ctx, projectId);
      rt.agentStatus.delete(projectId);
      dirty = true;
    }
  }
  rt.snapshots = next;
  for (const row of rows) {
    if (admin.mode === "cloud" && row.manager_status) {
      const prev = rt.agentStatus.get(row.project_id) || {};
      rt.agentStatus.set(row.project_id, {
        status: row.manager_status,
        error: row.manager_status === "error" ? (prev.error || "") : "",
        next_wake_at: prev.next_wake_at || "",
      });
    }
    if (!ctx.managers[row.project_id]) {
      ctx.managers[row.project_id] = normalizeManager(row.project_id, { hub_id: admin.hub_id });
      dirty = true;
    }
  }
  if (dirty) await save(ctx);
  const catchup = rt.needCatchup;
  rt.needCatchup = false;
  rt.hubStatus = "connected";
  if (admin.mode === "cloud") {
    await pullAgentCalls(ctx, admin);
    return;
  }
  if (catchup) {
    for (const row of rows) {
      const mgr = ctx.managers[row.project_id];
      if (!mgr || !managerEnabled(ctx, row.project_id)) continue;
      managerSlot(ctx, row.project_id).overview = null;
      kick(ctx, row.project_id);
    }
  }
}

export async function applyAdminEvents(ctx: ClientState, admin: Account, run: Run, events: HubEvent[]) {
  const rt = ctx.adminRuntime;
  const wakeProjects = new Set<string>();
  const changedIds = new Set<string>();
  let refresh = false;
  let agentCall = false;
  for (const ev of events) {
    if (run.stop) return;
    if (ev.type === "agent.call") {
      agentCall = true;
    } else if (ev.type === "agent.changed") {
      if (ev.project_id && (!ev.agent_type || ev.agent_type === "manager")) {
        const snap = rt.snapshots.get(ev.project_id);
        const prev = rt.agentStatus.get(ev.project_id) || {};
        rt.agentStatus.set(ev.project_id, {
          status: ev.status || "idle",
          error: ev.error !== undefined ? (ev.error || "") : (prev.error || ""),
          next_wake_at: ev.next_wake_at !== undefined
            ? (typeof ev.next_wake_at === "string" ? ev.next_wake_at : "")
            : (prev.next_wake_at || ""),
        });
        if (snap) {
          snap.manager_status = ev.status || "idle";
          snap.agent_progress = ev.progress;
        }
      }
    } else if (ev.type === "message.new") {
      const known = patchSnapshot(rt, ev.project_id, ev.conversation_id, ev.seq, "last_seq");
      if (!known) refresh = true;
      const snap = rt.snapshots.get(ev.project_id);
      const conv = snap && (snap.conversations || []).find((item) => item.conversation_id === ev.conversation_id);
      if (!conv || (conv.participants || []).some((part) => part.kind === "manager")) wakeProjects.add(ev.project_id);
      emit(ctx, "message", { project_id: ev.project_id, conversation_id: ev.conversation_id });
    } else if (ev.type === "presence.changed") {
      const snap = ev.project_id ? rt.snapshots.get(ev.project_id) : null;
      if (!snap) refresh = true;
      else {
        snap.members = (snap.members || []).map((member) => (
          member.user_id === ev.user_id ? { ...member, online: Boolean(ev.online) } : member
        ));
      }
    } else if (ev.type === "read.updated") {
      if (!patchSnapshot(rt, ev.project_id, ev.conversation_id, ev.seq, "read_seq")) refresh = true;
    } else if (ev.type === "project.changed") {
      changedIds.add(ev.project_id);
      refresh = true;
    } else {
      refresh = true;
    }
  }
  if (refresh) await pullAdmin(ctx, admin, run);
  else if (admin.mode === "cloud" && agentCall) await pullAgentCalls(ctx, admin);
  if (admin.mode === "cloud") {
    emit(ctx, "state", {});
    return;
  }
  for (const projectId of changedIds) {
    const mgr = ctx.managers[projectId];
    if (!mgr || !managerEnabled(ctx, projectId) || run.stop) continue;
    wakeProjects.add(projectId);
    try {
      await loadOverview(ctx, admin, projectId);
    } catch {
      /* 下次唤醒再读 */
    }
  }
  for (const projectId of wakeProjects) {
    const mgr = ctx.managers[projectId];
    if (mgr && managerEnabled(ctx, projectId)) kick(ctx, projectId);
  }
  emit(ctx, "state", {});
}

export function startAdminLoop(ctx: ClientState, admin: Account) {
  const previous = ctx.adminRuntime;
  if (previous && previous.run) previous.run.stop = true;
  const run = { stop: false };
  const rt = ctx.adminRuntime;
  rt.run = run;
  adminLoop(ctx, admin, run);
}

export async function adminLoop(ctx: ClientState, admin: Account, run: Run) {
  const rt = ctx.adminRuntime;
  while (!run.stop) {
    try {
      if (!rt.synced) {
        const init = await hubJson<Poll>(ctx, admin, { path: "/v1/events?wait=0" });
        if (run.stop || ctx.admin !== admin) return;
        rt.cursor = init.cursor || "";
        await pullAdmin(ctx, admin, run);
        if (run.stop || ctx.admin !== admin) return;
        rt.synced = true;
        rt.hubStatus = "connected";
        rt.attempt = 0;
        emit(ctx, "state", {});
        continue;
      }
      const query = rt.cursor ? `cursor=${encodeURIComponent(rt.cursor)}&wait=25` : "wait=25";
      const res = await hubJson<Poll>(ctx, admin, { path: `/v1/events?${query}`, timeoutMs: 35000 });
      if (run.stop || ctx.admin !== admin) return;
      const was = rt.hubStatus;
      rt.hubStatus = "connected";
      rt.attempt = 0;
      if (res.resync) {
        rt.cursor = "";
        rt.synced = false;
        rt.needCatchup = true;
        continue;
      }
      if (res.cursor) rt.cursor = res.cursor;
      const events = forwardUploadProgress(ctx, res.events || []);
      const revoked = events.find((item) => item.type === "token.revoked");
      if (revoked && (revoked.reason === "admin_rebind" || revoked.reason === "admin_deleted")) {
        await forgetAdmin(ctx, admin.hub_id, revoked.reason);
        return;
      }
      if (events.length) await applyAdminEvents(ctx, admin, run, events);
      else if (was !== "connected") emit(ctx, "state", {});
    } catch (error) {
      const err = failure(error);
      if (run.stop || ctx.admin !== admin) return;
      const attempt = rt.attempt || 0;
      if (attempt === 0) console.error(`${admin.hub_id} 连接失败: ${err.message}`);
      rt.synced = false;
      rt.needCatchup = true;
      rt.hubStatus = "failed";
      rt.attempt = attempt + 1;
      emit(ctx, "state", {});
      await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
    }
  }
}
