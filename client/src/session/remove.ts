import { adminRuntime } from "../state/types.js";
import fs from "node:fs/promises";
import path from "node:path";
import { armTimers } from "../agent/manager.js";
import { emit } from "../api/http.js";
import { avatarEnabled, findProject } from "../state/session.js";
import { save } from "../state/storage.js";
import { type Account, ClientState } from "../state/types.js";
import { hubJson, putAgentEnabled } from "./http.js";

export function forget(ctx: ClientState, projectId: string, reason: string) {
  const existing = ctx.dropping.get(projectId);
  if (existing) return existing;
  const job = forgetNow(ctx, projectId, reason).finally(() => {
    ctx.dropping.delete(projectId);
  });
  ctx.dropping.set(projectId, job);
  return job;
}

export async function forgetNow(ctx: ClientState, projectId: string, reason: string) {
  const project = findProject(ctx, projectId);
  if (!project) return;
  const slot = ctx.wakes.get(projectId);
  if (slot) {
    slot.items = [];
    slot.checkBriefs = false;
  }
  ctx.projects = ctx.projects.filter((item) => item.project_id !== projectId);
  ctx.runtime.delete(projectId);
  ctx.wakes.delete(projectId);
  await save(ctx);
  emit(ctx, "state", { reason: reason || "" });
}

export async function forgetAccount(ctx: ClientState, account: Account, reason: string) {
  const rt = ctx.accountRuntime.get(account.team_id);
  if (rt?.run) rt.run.stop = true;
  ctx.accountRuntime.delete(account.team_id);
  ctx.directories.delete(account.team_id);
  ctx.accounts = ctx.accounts.filter(a => a !== account);
  for (const p of ctx.projects.filter(item => item.team_id === account.team_id)) await forget(ctx, p.project_id, reason);
  await save(ctx);
  emit(ctx, "state", { reason });
}

export function forgetAdmin(ctx: ClientState, hubId: string, reason: string) {
  const existing = ctx.droppingAdmin;
  if (existing) return existing;
  const job = forgetAdminNow(ctx, hubId, reason).finally(() => {
    ctx.droppingAdmin = undefined;
  });
  ctx.droppingAdmin = job;
  return job;
}

export async function forgetAdminNow(ctx: ClientState, hubId: string, reason: string) {
  const admin = ctx.admin;
  if (!admin && !Object.values(ctx.managers).some((item) => item.hub_id === hubId)) return;
  const rt = ctx.adminRuntime;
  if (rt && rt.run) rt.run.stop = true;
  for (const projectId of Object.keys(ctx.managers)) {
    if (ctx.managers[projectId].hub_id !== hubId) continue;
    const slot = ctx.managerSlots.get(projectId);
    if (slot) slot.stopped = true;
    ctx.managerSlots.delete(projectId);
    delete ctx.managers[projectId];
  }
  if (admin) for (const id of ctx.ownedTeamIds) ctx.directories.delete(id);
  ctx.admin = null;
  ctx.adminRuntime = adminRuntime();
  await save(ctx);
  if (ctx.dataDir) await fs.rm(path.join(ctx.dataDir, "manager", hubId), { recursive: true, force: true });
  armTimers(ctx);
  emit(ctx, "state", { reason: reason || "" });
}

export async function dropManager(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  if (!mgr) return;
  const slot = ctx.managerSlots.get(projectId);
  if (slot) slot.stopped = true;
  ctx.managerSlots.delete(projectId);
  delete ctx.managers[projectId];
  if (ctx.dataDir) await fs.rm(path.join(ctx.dataDir, "manager", mgr.hub_id, projectId), { recursive: true, force: true });
}

export async function leaveDirectory(ctx: ClientState, account: Account) {
  await hubJson(ctx, account, { method: "POST", path: `/v1/teams/${encodeURIComponent(account.team_id)}/leave` });
  await forgetAccount(ctx, account, "leave");
  return { ok: true };
}

export async function unregisterDirectory(ctx: ClientState, account: Account) {
  await Promise.allSettled(ctx.projects.filter(p => p.team_id === account.team_id && avatarEnabled(ctx, p))
    .map(p => putAgentEnabled(ctx, account, p.project_id, false)));
  await hubJson(ctx, account, { method: "POST", path: "/v1/offline", timeoutMs: 2000 }).catch(() => {});
  await forgetAccount(ctx, account, "unregister");
  return { ok: true };
}
