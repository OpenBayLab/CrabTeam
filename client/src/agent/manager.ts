import type { HubMessage, WakeItem } from "../state/protocol.js";
import { addCard } from "../api/cards.js";
import { emit } from "../api/http.js";
import { HubFailure, failure } from "../errors.js";
import { hubJson, putAgentEnabled } from "../session/http.js";
import { offsetOf, languageOf, languageNote, managerEnabled, noteManagerEnabled, mustManager, mustAdmin, managerSlot } from "../state/session.js";
import { save } from "../state/storage.js";
import { type Account, type Manager, ClientState } from "../state/types.js";
import { formatLocal, offsetLabel } from "../util.js";
import { prepareWorkdir } from "../workspace/skills.js";
import { reportEdgeStatus } from "./avatar.js";
import { runCommand } from "./command.js";
import { dueTimePoints, nextTimeMs, wakeFromMessage, ackBodyOf, itemKey } from "./delivery.js";

export function managerStatus(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  const admin = mgr && ctx.admin;
  if (admin && admin.mode === "cloud") {
    const st = ctx.adminRuntime.agentStatus.get(projectId);
    return (st && st.status) || "idle";
  }
  const slot = ctx.managerSlots.get(projectId);
  if (slot && slot.status === "running") return "running";
  if ((slot && slot.status === "error") || (mgr && mgr.error)) return "error";
  return "idle";
}

export function armTimers(ctx: ClientState) {
  if (ctx.armTimer) clearTimeout(ctx.armTimer);
  ctx.armTimer = null;
  const nowMs = Date.now();
  let best = null;
  let projectId = null;
  for (const id of Object.keys(ctx.managers)) {
    if (!managerEnabled(ctx, id)) continue;
    const next = nextTimeMs(managerSlot(ctx, id).overview, nowMs, offsetOf(ctx, id));
    if (next === null) continue;
    if (best === null || next < best) {
      best = next;
      projectId = id;
    }
  }
  if (best === null || !projectId) return;
  const wait = Math.min(Math.max(0, best - nowMs), 2147483647);
  ctx.armTimer = setTimeout(() => {
    ctx.armTimer = null;
    if (ctx.managers[projectId] && managerEnabled(ctx, projectId) && best <= Date.now()) kick(ctx, projectId);
    armTimers(ctx);
  }, wait);
  if (ctx.armTimer.unref) ctx.armTimer.unref();
}

export function ownManagerDm(ctx: ClientState, admin: Account, projectId: string) {
  const rt = ctx.adminRuntime;
  const snap = rt && rt.snapshots.get(projectId);
  return ((snap && snap.conversations) || []).find((item) => item.type === "manager_dm" && !item.readonly) || null;
}

export function managerWakeText(ctx: ClientState, admin: Account, mgr: Manager, projectId: string, items: WakeItem[], off: number) {
  const lang = languageOf(ctx, projectId);
  return JSON.stringify({
    hub_id: ctx.hubId,
    project_id: projectId,
    now: formatLocal(Date.now(), off),
    timezone: offsetLabel(off),
    language: lang,
    manager_dir: mgr.dir,
    api: {
      base: `http://127.0.0.1:${ctx.listenPort}/agent/hubs/${ctx.hubId}/manager`,
      note: `身份固定是 manager。路径分三个根：/crabteam-agent/ 是工作目录（tasks/ 与 system/ 可写，其中 system/skills/builtin 只读，data/ 只读），/crabteam-private/ 是本 agent 参与会话的文件（只读），/crabteam-public/ 是群空间（可读写）。文件工具用 POST，JSON 请求体都带 project_id。时间用项目时区的 YYYY-MM-DD HH:mm:ss。${languageNote(lang)}`,
    },
    crabteam_wake: items,
  });
}

export async function loadOverview(ctx: ClientState, admin: Account, projectId: string) {
  const overview = await hubJson(ctx, admin, { path: `/v1/projects/${encodeURIComponent(projectId)}/overview` });
  managerSlot(ctx, projectId).overview = overview;
  armTimers(ctx);
  return overview;
}

export function enqueueExtra(ctx: ClientState, projectId: string, type: string) {
  const slot = managerSlot(ctx, projectId);
  slot.extra.push({ type, at: formatLocal(Date.now(), offsetOf(ctx, projectId)) });
  slot.failedKey = "";
  kick(ctx, projectId);
}

export async function deliverOnce(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  const admin = mgr && ctx.admin;
  const slot = managerSlot(ctx, projectId);
  if (!mgr || !admin || slot.stopped || !managerEnabled(ctx, projectId) || !mgr.cli || !mgr.cli.argv.length) {
    if (slot.status === "running") slot.status = "idle";
    return;
  }
  const rt = ctx.adminRuntime;
  if (rt.hubStatus !== "connected") {
    slot.status = "paused";
    return;
  }
  if (!slot.overview) await loadOverview(ctx, admin, projectId);
  if (!ctx.managers[projectId] || slot.stopped) return;
  const page = await hubJson<{ messages: HubMessage[]; todo_briefs: WakeItem[]; last_time_wake_at: string | null }>(ctx, admin, { path: `/v1/projects/${encodeURIComponent(projectId)}/manager/pending` });
  if (!ctx.managers[projectId] || slot.stopped) return;
  const nowMs = Date.now();
  const off = offsetOf(ctx, projectId);
  const snap = ctx.adminRuntime.snapshots.get(projectId);
  const convType = (id: string) => ((snap && snap.conversations) || []).find((item) => item.conversation_id === id)?.type || "";
  const messages = (page.messages || []).map((message) => wakeFromMessage(message, convType(message.conversation_id), nowMs, off));
  const todoBriefs = Array.isArray(page.todo_briefs) ? page.todo_briefs : [];
  const last = Object.prototype.hasOwnProperty.call(page, "last_time_wake_at") ? page.last_time_wake_at : mgr.last_time_wake_at;
  const times = dueTimePoints(slot.overview, last, nowMs, off);
  const extras = slot.extra.splice(0, slot.extra.length);
  const items = [...messages, ...todoBriefs, ...times, ...extras].sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  if (!items.length) {
    slot.status = "idle";
    return;
  }
  const key = itemKey(items);
  if (key === slot.failedKey) {
    slot.extra = extras.concat(slot.extra);
    return;
  }
  const text = managerWakeText(ctx, admin, mgr, projectId, items, off);
  slot.startedMs = Date.now();
  slot.status = "running";
  mgr.error = "";
  emit(ctx, "state", {});
  reportEdgeStatus(ctx, admin, projectId, "running");
  const result = await runCommand(ctx, mgr.cli.argv.map((item) => item.split("{msg}").join(text)), mgr.cli.cwd);
  if (!ctx.managers[projectId] || slot.stopped) {
    reportEdgeStatus(ctx, admin, projectId, "idle");
    return;
  }
  if (result.code !== 0) {
    const reason = result.error || `退出码 ${result.code}`;
    mgr.error = reason;
    slot.status = "error";
    slot.failedKey = key;
    const conv = ownManagerDm(ctx, admin, projectId);
    if (conv) addCard(ctx, mgr, conv.conversation_id, "agent_error", { reason, retried: false, wake: text });
    await save(ctx);
    emit(ctx, "state", {});
    reportEdgeStatus(ctx, admin, projectId, "error");
    if (conv) emit(ctx, "message", { project_id: projectId, conversation_id: conv.conversation_id });
    return;
  }
  const ackBody = ackBodyOf(items, off, last || mgr.last_time_wake_at);
  await hubJson(ctx, admin, {
    method: "POST",
    path: `/v1/projects/${encodeURIComponent(projectId)}/manager/ack`,
    body: ackBody,
  });
  if (!ctx.managers[projectId]) return;
  if (ackBody.last_time_wake_at) mgr.last_time_wake_at = ackBody.last_time_wake_at;
  else if (last && !mgr.last_time_wake_at) mgr.last_time_wake_at = last;
  mgr.error = "";
  slot.status = "idle";
  slot.failedKey = "";
  await save(ctx);
  armTimers(ctx);
  if (dueTimePoints(slot.overview, mgr.last_time_wake_at, Date.now(), off).length) slot.dirty = true;
  emit(ctx, "state", {});
  reportEdgeStatus(ctx, admin, projectId, "idle");
}

export function kick(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  const owner = mgr && ctx.admin;
  if (owner && owner.mode === "cloud") return Promise.resolve();
  const slot = managerSlot(ctx, projectId);
  if (slot.stopped) return Promise.resolve();
  slot.dirty = true;
  if (slot.busy) return Promise.resolve();
  slot.busy = true;
  const job = (async () => {
    try {
      while (slot.dirty && !slot.stopped) {
        slot.dirty = false;
        try {
          await deliverOnce(ctx, projectId);
        } catch (error) {
          const err = failure(error);
          if (!ctx.managers[projectId] || slot.stopped) return;
          slot.status = "paused";
          emit(ctx, "state", {});
          reportEdgeStatus(ctx, owner, projectId, "idle");
          if (err && err.status !== 401) console.error(`${projectId} 唤醒失败: ${err.message}`);
          break;
        }
      }
    } finally {
      slot.busy = false;
      if (slot.dirty && !slot.stopped) kick(ctx, projectId);
    }
  })();
  slot.job = job;
  return job;
}

export async function replayWake(ctx: ClientState, projectId: string, messageId: string) {
  const mgr = mustManager(ctx, projectId);
  const admin = mustAdmin(ctx, projectId);
  const card = (mgr.cards || []).find((item) => item.message_id === messageId && item.kind === "agent_error");
  if (!card) throw HubFailure(404, "not_found", "没有这张卡片");
  if (card.payload && card.payload.retried) return { ok: true };
  if (!mgr.cli || !mgr.cli.argv.length) throw HubFailure(400, "cli_required", "先让 agent 注册 CLI");
  const slot = managerSlot(ctx, projectId);
  // 失败卡片可能先于投递循环收尾到达网页，等本轮退出再重放。
  if (slot.busy && !slot.retrying && slot.status === "error") await slot.job;
  if (slot.stopped || ctx.managers[projectId] !== mgr) throw HubFailure(404, "not_found", "项目不存在");
  if (slot.busy || slot.retrying) throw HubFailure(409, "invalid_request", "manager 正在运行");
  const text = String((card.payload && card.payload.wake) || "");
  slot.retrying = true;
  slot.busy = true;
  slot.startedMs = Date.now();
  slot.status = "running";
  mgr.error = "";
  emit(ctx, "state", {});
  reportEdgeStatus(ctx, admin, projectId, "running");
  try {
    const result = await runCommand(ctx, mgr.cli.argv.map((item) => item.split("{msg}").join(text)), mgr.cli.cwd);
    if (!ctx.managers[projectId] || slot.stopped) {
      reportEdgeStatus(ctx, admin, projectId, "idle");
      return { ok: false };
    }
    card.payload = { ...(card.payload || {}), retried: true };
    if (result.code !== 0) {
      const reason = result.error || `退出码 ${result.code}`;
      mgr.error = reason;
      slot.status = "error";
      addCard(ctx, mgr, card.conversation_id, "agent_error", { reason, retried: false, wake: text });
    } else {
      let items = [];
      try {
        items = JSON.parse(text).crabteam_wake || [];
      } catch {
        items = [];
      }
      const off = offsetOf(ctx, projectId);
      const body = ackBodyOf(items, off, mgr.last_time_wake_at);
      await hubJson(ctx, admin, {
        method: "POST",
        path: `/v1/projects/${encodeURIComponent(projectId)}/manager/ack`,
        body,
      });
      if (!ctx.managers[projectId]) return { ok: true };
      if (body.last_time_wake_at) mgr.last_time_wake_at = body.last_time_wake_at;
      mgr.error = "";
      slot.status = "idle";
      slot.failedKey = "";
    }
    await save(ctx);
    emit(ctx, "state", {});
    reportEdgeStatus(ctx, admin, projectId, slot.status === "error" ? "error" : "idle");
    emit(ctx, "message", { project_id: projectId, conversation_id: card.conversation_id });
    return { ok: result.code === 0 };
  } finally {
    slot.retrying = false;
    slot.busy = false;
    if (!slot.stopped && ctx.managers[projectId]) kick(ctx, projectId);
  }
}

export async function setManager(ctx: ClientState, projectId: string, enabled: boolean, dir?: string) {
  const mgr = mustManager(ctx, projectId);
  const admin = mustAdmin(ctx, projectId);
  if (enabled && admin.mode !== "cloud" && (!mgr.cli || !mgr.cli.argv.length)) {
    throw HubFailure(400, "cli_required", "先让 agent 注册 CLI");
  }
  const prevDir = mgr.dir;
  try {
    if (dir !== undefined) {
      const next = String(dir || "").trim();
      mgr.dir = next ? await prepareWorkdir(ctx, next, `manager:${projectId}`) : "";
    }
    if (enabled) {
      if (!mgr.dir) throw HubFailure(400, "invalid_request", "需要工作目录");
      await prepareWorkdir(ctx, mgr.dir, `manager:${projectId}`);
      await putAgentEnabled(ctx, admin, projectId, true);
      noteManagerEnabled(ctx, projectId, true);
      const first = !mgr.setup_sent;
      if (first) mgr.setup_sent = true;
      await save(ctx);
      if (admin.mode !== "cloud") {
        try {
          await loadOverview(ctx, admin, projectId);
        } catch {
          /* 连接恢复后补投 */
        }
        if (first) enqueueExtra(ctx, projectId, "setup");
        else kick(ctx, projectId);
      }
    } else {
      await putAgentEnabled(ctx, admin, projectId, false);
      noteManagerEnabled(ctx, projectId, false);
      await save(ctx);
      armTimers(ctx);
    }
  } catch (error) {
    const err = failure(error);
    mgr.dir = prevDir;
    throw err;
  }
  emit(ctx, "state", {});
  return { enabled: managerEnabled(ctx, projectId), dir: mgr.dir };
}

export async function testManager(ctx: ClientState, projectId: string) {
  mustManager(ctx, projectId);
  if (!managerEnabled(ctx, projectId)) throw HubFailure(400, "invalid_request", "manager 未开启");
  const admin = mustAdmin(ctx, projectId);
  if (admin.mode === "cloud") {
    return hubJson(ctx, admin, { method: "POST", path: `/v1/projects/${encodeURIComponent(projectId)}/agent/test` });
  }
  enqueueExtra(ctx, projectId, "test");
  emit(ctx, "state", {});
  return { ok: true };
}
