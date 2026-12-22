import type { HubEvent, SyncResponse, Poll, Snapshot } from "../state/protocol.js";
import { pullAgentCalls } from "../agent/actions.js";
import { considerAvatar, drainAvatar, kickAvatarBriefs, selfAvatarConv } from "../agent/avatar.js";
import { addCard } from "../api/cards.js";
import { emit } from "../api/http.js";
import { HubFailure, failure } from "../errors.js";
import { hubJson, listAll, putAgentEnabled } from "../session/http.js";
import { forget, forgetAccount } from "../session/remove.js";
import { noteAvatarEnabled, mustAccount, findProject, ensureRuntime, conversationOf } from "../state/session.js";
import { normalizeProject, save } from "../state/storage.js";
import { type Run, type Connection, type Account, type MemberProject, ClientState, type MemberRuntime } from "../state/types.js";
import { BACKOFF_MS, sleep } from "../util.js";
import { defaultWorkdir, prepareWorkdir } from "../workspace/skills.js";

export async function pullSync(ctx: ClientState, account: Account, run: Run) {
  const body = await hubJson<SyncResponse>(ctx, account, { path: "/v1/sync" });
  if (run.stop || !ctx.accounts.includes(account)) return;
  const team = body.teams.find((item) => item.team_id === account.team_id);
  const self = team?.members.find((m) => m.user_id === account.user_id);
  if (!team || !self) throw HubFailure(502, "invalid_response", "成员快照无效");
  ctx.directories.set(account.team_id, { ...team, hub_id: account.hub_id });
  const meta = { hub_name: body.hub.name, mode: body.hub.mode, display_name: self.display_name, public_url: body.hub.public_url };
  let dirty = (Object.keys(meta) as (keyof typeof meta)[]).some(key => meta[key] !== account[key]);
  Object.assign(account, meta);
  const rows = new Map<string, Snapshot>(body.projects.map((row) => [row.project_id, row]));
  for (const p of ctx.projects.filter(item => item.team_id === account.team_id)) {
    if (!rows.has(p.project_id)) await forget(ctx, p.project_id, "project_removed");
  }
  for (const [id, row] of rows) {
    if (run.stop) return;
    let project = findProject(ctx, id);
    if (!project) {
      project = normalizeProject({ project_id: id, setup_card: !account.relogin }, account);
      ctx.projects.push(project);
      dirty = true;
    }
    const rt = ensureRuntime(ctx, id);
    rt.snapshot = row;
    if (account.mode === "cloud") rt.avatarStatus = row.members.find((m) => m.user_id === account.user_id)?.avatar_status || "idle";
    if (!project.avatar.dir && !project.initialized) {
      project.avatar.dir = await prepareWorkdir(ctx, defaultWorkdir(account.hub_id, account.user_id, account.team_id, id, ctx.dataDir), `avatar:${id}`);
      project.initialized = true;
      dirty = true;
    }
    if (project.setup_card) {
      const conv = selfAvatarConv(row.conversations, account.user_id);
      if (conv) {
        if (account.mode === "cloud" && project.avatar.dir) {
          await putAgentEnabled(ctx, account, id, true);
          noteAvatarEnabled(ctx, project, true);
        }
        addCard(ctx, project, conv.conversation_id, "agent_setup", {});
        project.setup_card = false;
        dirty = true;
      }
    }
    for (const conv of row.conversations) {
      rt.seqs[conv.conversation_id] ??= rt.synced ? 0 : (conv.last_seq || 0);
    }
  }
  delete account.relogin;
  const pending = [...rows.keys()].map(id => ctx.runtime.get(id)).filter((rt): rt is MemberRuntime => !!rt && !rt.synced);
  if (dirty || pending.length) await save(ctx);
  for (const rt of pending) rt.synced = true;
}

export function bumpSeq(rt: MemberRuntime, conversationId: string, seq: number) {
  const conv = conversationOf(rt, conversationId);
  if (conv && seq) conv.last_seq = Math.max(conv.last_seq || 0, seq);
}

export function patchPresence(rt: MemberRuntime, ev: HubEvent) {
  if (!rt.snapshot) return;
  rt.snapshot.members = (rt.snapshot.members || []).map((member) => (
    member.user_id === ev.user_id ? { ...member, online: Boolean(ev.online) } : member
  ));
}

export function forwardUploadProgress(ctx: ClientState, events: HubEvent[]) {
  return events.filter(ev => {
    if (ev.type !== "upload.progress") return true;
    emit(ctx, "upload", { id: ev.upload_id, received: ev.received });
    return false;
  });
}

export async function applyEvents(ctx: ClientState, project: MemberProject, run: Run, events: HubEvent[]) {
  const rt = ensureRuntime(ctx, project.project_id);
  const pulled = [];
  let refresh = false;
  let agentCall = false;
  for (const ev of events) {
    if (run.stop) return;
    if (ev.type === "agent.call") {
      agentCall = true;
    } else if (ev.type === "agent.changed") {
      if ((!ev.agent_type || ev.agent_type === "avatar") && (!ev.user_id || ev.user_id === project.user_id)) {
        rt.avatarStatus = ev.status || rt.avatarStatus || "idle";
        if (ev.error !== undefined) rt.avatarError = ev.error || "";
        if (ev.next_wake_at !== undefined) rt.nextWakeAt = typeof ev.next_wake_at === "string" ? ev.next_wake_at : "";
        if (rt.snapshot) {
          rt.snapshot.agent_progress = ev.progress;
          rt.snapshot.members = (rt.snapshot.members || []).map((member) => (
            member.user_id === project.user_id ? { ...member, avatar_status: rt.avatarStatus } : member
          ));
        }
      }
    } else if (ev.type === "message.new") {
      const prev = rt.seqs[ev.conversation_id] || 0;
      let messages = [];
      try {
        messages = await listAll(ctx, project, ev.conversation_id, prev, "");
      } catch (error) {
        const err = failure(error);
        if (err.status === 403) continue;
        throw err;
      }
      if (run.stop) return;
      const last = messages.reduce((max, item) => Math.max(max, item.seq || 0), prev);
      const seq = Math.max(last, ev.seq || 0);
      rt.seqs[ev.conversation_id] = seq;
      bumpSeq(rt, ev.conversation_id, seq);
      if (!conversationOf(rt, ev.conversation_id)) refresh = true;
      pulled.push({ conversationId: ev.conversation_id, messages });
      emit(ctx, "message", { project_id: project.project_id, conversation_id: ev.conversation_id });
    } else if (ev.type === "presence.changed") {
      patchPresence(rt, ev);
    } else if (ev.type === "read.updated") {
      const conv = conversationOf(rt, ev.conversation_id);
      if (conv) conv.read_seq = Math.max(conv.read_seq || 0, ev.seq || 0);
    } else {
      refresh = true;
    }
  }
  if (refresh) await pullSync(ctx, mustAccount(ctx, project.team_id), run);
  if (run.stop || !findProject(ctx, project.project_id)) return;
  if (project.mode === "cloud") {
    if (agentCall) await pullAgentCalls(ctx, project);
    emit(ctx, "state", {});
    return;
  }
  for (const item of pulled) considerAvatar(ctx, project, item.conversationId, item.messages);
  if (events.some((ev) => ev.type === "project.changed" || ev.type === "member.changed")) {
    kickAvatarBriefs(ctx, project);
  }
  await drainAvatar(ctx, project, run);
  emit(ctx, "state", {});
}

export function startLoop(ctx: ClientState, account: Account) {
  const previous = ctx.accountRuntime.get(account.team_id);
  if (previous) previous.run.stop = true;
  const run = { stop: false };
  const rt = { run, hubStatus: "connecting" };
  ctx.accountRuntime.set(account.team_id, rt);
  syncLoop(ctx, account, rt);
}

export async function syncLoop(ctx: ClientState, account: Account, rt: Connection) {
  const { run } = rt;
  const mine = () => ctx.projects.filter(p => p.team_id === account.team_id);
  let cursor = "";
  let attempt = 0;
  while (!run.stop) {
    try {
      if (!cursor) {
        const init = await hubJson<Poll>(ctx, account, { path: "/v1/events?wait=0" });
        if (run.stop) return;
        cursor = init.cursor;
        await pullSync(ctx, account, run);
        if (run.stop) return;
        rt.hubStatus = "connected";
        if (account.mode === "cloud") await pullAgentCalls(ctx, account);
        else for (const p of mine()) {
          kickAvatarBriefs(ctx, p);
          await drainAvatar(ctx, p, run);
        }
        emit(ctx, "state", {});
      }
      const res = await hubJson<Poll>(ctx, account, { path: `/v1/events?cursor=${encodeURIComponent(cursor)}&wait=25`, timeoutMs: 35000 });
      if (run.stop) return;
      attempt = 0;
      if (res.resync) {
        cursor = "";
        continue;
      }
      cursor = res.cursor;
      const events = forwardUploadProgress(ctx, res.events || []);
      const revoked = events.find(ev => ev.type === "token.revoked");
      if (revoked) return forgetAccount(ctx, account, revoked.reason ?? "member_removed");
      if (!events.length) continue;
      const refresh = events.some(ev => ["team.changed", "hub.changed", "project.changed", "member.changed", "project.removed"].includes(ev.type));
      if (refresh) await pullSync(ctx, account, run);
      if (run.stop) return;
      for (const p of mine()) {
        const scoped = events.filter(ev => ev.project_id === p.project_id && !["member.changed", "project.changed"].includes(ev.type));
        if (scoped.length) await applyEvents(ctx, p, run, scoped);
        if (refresh && account.mode === "edge") {
          kickAvatarBriefs(ctx, p);
          await drainAvatar(ctx, p, run);
        }
      }
      if (events.some(ev => ev.type === "agent.call")) await pullAgentCalls(ctx, account);
      emit(ctx, "state", {});
    } catch (error) {
      const err = failure(error);
      if (run.stop) return;
      if (!attempt) console.error(`${account.team_id} 连接失败: ${err.message}`);
      rt.hubStatus = "failed";
      cursor = "";
      emit(ctx, "state", {});
      await sleep(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
    }
  }
}
