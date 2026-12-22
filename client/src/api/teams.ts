import type { Tokens, Person, SyncResponse, JoinResponse, Snapshot } from "../state/protocol.js";
import { armTimers } from "../agent/manager.js";
import { HubFailure, failure } from "../errors.js";
import { exchange, hubJson, putAgentEnabled } from "../session/http.js";
import { forgetAccount, dropManager } from "../session/remove.js";
import { noteManagerEnabled, teamAdmin, mustAdmin } from "../state/session.js";
import { normalizeAccount, normalizeManager, save } from "../state/storage.js";
import { type Wire, ClientHost, ClientState } from "../state/types.js";
import { setAdminTeams, startAdminLoop } from "../sync/admin.js";
import { pullSync, startLoop } from "../sync/member.js";
import { ensureManagerDir } from "../workspace/skills.js";
import { addCard } from "./cards.js";
import { emit } from "./http.js";

export function parseCodeUrl(raw: string, kind: string) {
  const label = kind === "admin" ? "管理员邀请 URL" : "邀请 URL";
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  const parts = url.pathname.split("/").filter(Boolean);
  const index = parts.lastIndexOf(kind);
  if (index < 0 || (index !== parts.length - 2 && index !== parts.length - 3)) throw HubFailure(400, "invalid_request", `只能使用${label}`);
  let code = "";
  try {
    code = decodeURIComponent(parts[index + 1]);
  } catch {
    throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  }
  if (!code) throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  const prefix = parts.slice(0, index).join("/");
  return { base: `${url.origin}${prefix ? `/${prefix}` : ""}`, code };
}

export function parseInvite(raw: string) {
  return parseCodeUrl(raw, "invite");
}

export async function joinDirectory(host: ClientHost, rawUrl: string) {
  const parsed = parseInvite(rawUrl);
  const joined = await exchange<JoinResponse>(null, {
    baseUrl: parsed.base,
    method: "POST",
    path: "/v1/join",
    body: { code: parsed.code, joined_teams: [
      ...[...host.hubs.values()].flatMap(h => h.ownedTeamIds.map(team_id => ({ hub_id: h.hubId, team_id }))),
      ...[...host.hubs.values()].flatMap(h => h.accounts).map(a => ({ hub_id: a.hub_id, team_id: a.team_id })),
    ] },
    anonymous: true,
  });
  if (!joined.access_token || !joined.refresh_token || !joined.team_id || !joined.user) {
    throw HubFailure(502, "invalid_response", "加入响应无效");
  }
  const ctx = host.connect(joined.hub.hub_id);
  const existing = ctx.accounts.find(a => a.team_id === joined.team_id);
  if (existing) await forgetAccount(ctx, existing, "identity_changed");
  const account = normalizeAccount({
    ...joined, ...joined.user, public_url: joined.hub.public_url, mode: joined.hub.mode,
    hub_id: joined.hub.hub_id, hub_name: joined.hub.name,
  }, "member");
  account.relogin = !!joined.relogin;
  ctx.accounts.push(account);
  await save(ctx);
  try {
    await pullSync(ctx, account, { stop: false });
  } finally {
    startLoop(ctx, account);
    emit(ctx, "state", {});
  }
  return { team_id: account.team_id, hub_id: account.hub_id, user: joined.user };
}

export async function bindHub(host: ClientHost, rawUrl: string) {
  const parsed = parseCodeUrl(rawUrl, "admin");
  let issued;
  try {
    issued = await exchange<Tokens & { user: Person }>(null, {
      baseUrl: parsed.base,
      method: "POST",
      path: "/v1/bind",
      body: { code: parsed.code, claimed_hubs: [...host.hubs.values()].filter(h => h.admin).map(h => h.hubId) },
      anonymous: true,
    });
  } catch (error) {
    const err = failure(error);
    if (err.code === "code_used") {
      throw HubFailure(409, "code_used", "这个管理员邀请 URL 已经用过了，到服务器重新生成。");
    }
    throw err;
  }
  if (!issued.access_token || !issued.refresh_token || !issued.user) {
    throw HubFailure(502, "invalid_response", "绑定响应无效");
  }
  const admin = normalizeAccount({
    public_url: parsed.base,
    access_token: issued.access_token,
    refresh_token: issued.refresh_token,
    user_id: issued.user.user_id,
    display_name: issued.user.display_name,
  }, "admin");
  const sync = await exchange<SyncResponse>(admin, { path: "/v1/sync" });
  const hub = sync.hub;
  admin.hub_id = hub.hub_id || "";
  admin.hub_name = hub.name || "";
  admin.public_url = hub.public_url || parsed.base;
  admin.mode = hub.mode === "cloud" ? "cloud" : "edge";
  if (sync.user && sync.user.display_name) admin.display_name = sync.user.display_name;
  if (!admin.hub_id) throw HubFailure(502, "invalid_response", "绑定响应无效");
  const ctx = host.connect(admin.hub_id);
  const pendingDrop = ctx.droppingAdmin;
  if (pendingDrop) await pendingDrop;
  if (ctx.admin) throw HubFailure(409, "already_claimed", "已经认领该管理员");
  ctx.admin = admin;
  setAdminTeams(ctx, admin, sync.teams);
  const rt = ctx.adminRuntime;
  rt.snapshots = new Map((sync.projects || []).map((row) => [row.project_id, row]));
  rt.needCatchup = true;
  await save(ctx);
  try {
    for (const row of sync.projects || []) {
      if (!ctx.managers[row.project_id]) ctx.managers[row.project_id] = normalizeManager(row.project_id, { hub_id: admin.hub_id });
      await ensureManagerDir(ctx, admin, row.project_id);
    }
  } finally {
    await save(ctx);
    startAdminLoop(ctx, admin);
    emit(ctx, "state", {});
  }
  return { hub_id: admin.hub_id };
}

export async function createProject(ctx: ClientState, teamId: string, { name, utc_offset: utcOffset, language, member_ids, invite_ids }: Wire) {
  const admin = teamAdmin(ctx, teamId);
  if (typeof name !== "string" || !name.trim()) throw HubFailure(400, "invalid_request", "缺少名称");
  if (typeof utcOffset !== "number" || !Number.isInteger(utcOffset) || utcOffset < -11 || utcOffset > 12) throw HubFailure(400, "invalid_request", "时区无效");
  const lang = language === undefined ? "en" : language;
  if (lang !== "en" && lang !== "zh-CN") throw HubFailure(400, "invalid_request", "语言无效");
  const created = await hubJson<Snapshot>(ctx, admin, {
    method: "POST",
    path: `/v1/teams/${encodeURIComponent(teamId)}/projects`,
    body: { name: name.trim(), utc_offset: utcOffset, language: lang, member_ids, invite_ids },
  });
  if (!created.project_id) throw HubFailure(502, "invalid_response", "创建响应无效");
  const rt = ctx.adminRuntime;
  // 推进 syncEpoch 作废创建项目前发出的在途 /v1/sync，防止旧快照在 ensureManagerDir 异步落盘期间误删新建的 ctx.managers[projectId]。
  rt.syncEpoch += 1;
  rt.snapshots.set(created.project_id, created);
  if (!ctx.managers[created.project_id]) ctx.managers[created.project_id] = normalizeManager(created.project_id, { hub_id: admin.hub_id });
  const dm = (created.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly);
  if (dm) addCard(ctx, ctx.managers[created.project_id], dm.conversation_id, "agent_setup", {});
  await save(ctx);
  try {
    await ensureManagerDir(ctx, admin, created.project_id);
    if (!ctx.managers[created.project_id]) ctx.managers[created.project_id] = normalizeManager(created.project_id, { hub_id: admin.hub_id });
    if (admin.mode === "cloud" && ctx.managers[created.project_id].dir) {
      await putAgentEnabled(ctx, admin, created.project_id, true);
      noteManagerEnabled(ctx, created.project_id, true);
      ctx.managers[created.project_id].setup_sent = true;
    }
  } finally {
    await save(ctx);
    emit(ctx, "state", {});
    if (dm) emit(ctx, "message", { project_id: created.project_id, conversation_id: dm.conversation_id });
  }
  return { project_id: created.project_id };
}

export async function deleteProject(ctx: ClientState, projectId: string) {
  const admin = mustAdmin(ctx, projectId);
  await hubJson(ctx, admin, { method: "DELETE", path: `/v1/projects/${encodeURIComponent(projectId)}` });
  const rt = ctx.adminRuntime;
  if (rt) {
    rt.syncEpoch += 1;
    rt.snapshots.delete(projectId);
  }
  await dropManager(ctx, projectId);
  await save(ctx);
  armTimers(ctx);
  emit(ctx, "state", {});
  return { ok: true };
}
