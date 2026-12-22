import type { Conversation, HubMessage, WakeItem } from "../state/protocol.js";
import { sendAs } from "../api/chat.js";
import { emit } from "../api/http.js";
import { HubFailure, failure } from "../errors.js";
import { isLiveCred, hubJson, listAll, putAgentEnabled } from "../session/http.js";
import { offsetOf, languageOf, languageNote, avatarEnabled, noteAvatarEnabled, findProject, ensureRuntime, conversationOf } from "../state/session.js";
import { save } from "../state/storage.js";
import { type Wire, type Run, type MemberProject, type Credential, ClientState } from "../state/types.js";
import { formatLocal, offsetLabel } from "../util.js";
import { prepareWorkdir } from "../workspace/skills.js";
import { runCommand } from "./command.js";

export function considerAvatar(ctx: ClientState, project: MemberProject, conversationId: string, messages: HubMessage[]) {
  if (project.mode === "cloud") return;
  if (!avatarEnabled(ctx, project) || !project.cli || !project.cli.argv.length) return;
  const rt = ctx.runtime.get(project.project_id);
  const conv = conversationOf(rt, conversationId);
  if (!conv || (conv.type !== "avatar_dm" && conv.type !== "manager_avatar")) return;
  const mine = (conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === project.user_id);
  if (mine) enqueueWake(ctx, project, messages);
}

export async function drainAvatar(ctx: ClientState, project: MemberProject, run: Run) {
  if (!avatarEnabled(ctx, project) || !project.cli || !project.cli.argv.length) return;
  const rt = ctx.runtime.get(project.project_id);
  if (!rt || !rt.snapshot) return;
  for (const conv of rt.snapshot.conversations || []) {
    if (run.stop) return;
    if (conv.type !== "avatar_dm" && conv.type !== "manager_avatar") continue;
    if (!(conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === project.user_id)) continue;
    const prev = rt.seqs[conv.conversation_id] || 0;
    const last = conv.last_seq || 0;
    if (last <= prev) continue;
    let messages = [];
    try {
      messages = await listAll(ctx, project, conv.conversation_id, prev, "");
    } catch (error) {
      const err = failure(error);
      if (err.status === 403) continue;
      throw err;
    }
    if (run.stop) return;
    const seq = messages.reduce((max, item) => Math.max(max, item.seq || 0), prev);
    rt.seqs[conv.conversation_id] = Math.max(seq, last);
    considerAvatar(ctx, project, conv.conversation_id, messages);
  }
}

export function enqueueWake(ctx: ClientState, project: MemberProject, messages: HubMessage[]) {
  let slot = ctx.wakes.get(project.project_id);
  if (!slot) {
    slot = { items: [], checkBriefs: false, busy: false };
    ctx.wakes.set(project.project_id, slot);
  }
  const seen = new Set(slot.items.map((item) => item.message_id));
  for (const message of messages || []) {
    const sender = message.sender;
    if (!message.message_id || sender.kind === "avatar" || sender.kind === "system" || seen.has(message.message_id)) continue;
    seen.add(message.message_id);
    slot.items.push({
      conversation_id: message.conversation_id,
      message_id: message.message_id,
      from: sender.kind === "manager" ? "manager" : (sender.member_id || ""),
      text: message.text || "",
    });
  }
  if (!slot.busy && slot.items.length) runWake(ctx, project.project_id);
}

export function kickAvatarBriefs(ctx: ClientState, project: MemberProject) {
  if (!project || project.mode === "cloud") return;
  if (!avatarEnabled(ctx, project) || !project.cli || !project.cli.argv.length) return;
  let slot = ctx.wakes.get(project.project_id);
  if (!slot) {
    slot = { items: [], checkBriefs: false, busy: false };
    ctx.wakes.set(project.project_id, slot);
  }
  slot.checkBriefs = true;
  if (!slot.busy) runWake(ctx, project.project_id);
}

export function wakeText(ctx: ClientState, project: MemberProject, items: Wire[], todoBriefs: Wire[], selfConvId: string, managerDmId: string) {
  const off = offsetOf(ctx, project.project_id);
  const lang = languageOf(ctx, project.project_id);
  const briefs = Array.isArray(todoBriefs) ? todoBriefs : [];
  return JSON.stringify({
    hub_id: ctx.hubId,
    project_id: project.project_id,
    now: formatLocal(Date.now(), off),
    timezone: offsetLabel(off),
    language: lang,
    avatar_dir: project.avatar.dir,
    self_conversation_id: selfConvId || "",
    manager_dm_id: managerDmId || "",
    reply: {
      method: "POST",
      url: `http://127.0.0.1:${ctx.listenPort}/agent/hubs/${ctx.hubId}/reply`,
      body: { project_id: project.project_id, conversation_id: "<conversation_id>", text: "<回复正文>" },
    },
    note: `工作目录根下 tasks/ 与 system/ 可写（system/skills/builtin 只读）、data/ 只读。用 reply 接口回复文本，向 manager 代交交付物用 POST /agent/hubs/${ctx.hubId}/submit_deliverable。命令输出不会写进会话。涉及本地文件与任务进展时只根据实际内容回答。${languageNote(lang)}`,
    messages: items,
    todo_briefs: briefs,
  });
}

export function reportEdgeStatus(ctx: ClientState, cred: Credential | null, projectId: string, status: string) {
  if (!cred || !isLiveCred(ctx, cred) || cred.mode === "cloud") return;
  hubJson(ctx, cred, {
    method: "POST",
    path: `/v1/projects/${encodeURIComponent(projectId)}/agent/status`,
    body: { status },
    timeoutMs: 3000,
  }).catch(() => {});
}

export async function runWake(ctx: ClientState, projectId: string) {
  const slot = ctx.wakes.get(projectId);
  if (!slot || slot.busy) return;
  slot.busy = true;
  const rt = ensureRuntime(ctx, projectId);
  let failed = false;
  try {
    while (slot.items.length || slot.checkBriefs) {
      const project = findProject(ctx, projectId);
      if (!project || !avatarEnabled(ctx, project) || !project.cli) {
        slot.items = [];
        slot.checkBriefs = false;
        break;
      }
      let todoBriefs: WakeItem[] = [];
      let selfConvId = "";
      let managerDmId = "";
      if (slot.checkBriefs) {
        slot.checkBriefs = false;
        if (ctx.accountRuntime.get(project.team_id)?.hubStatus === "connected") {
          const pending = await hubJson<{ todo_briefs: WakeItem[]; self_conversation_id: string; manager_dm_id: string }>(ctx, project, { path: `/v1/projects/${encodeURIComponent(projectId)}/avatar/pending` });
          todoBriefs = Array.isArray(pending.todo_briefs) ? pending.todo_briefs : [];
          selfConvId = String(pending.self_conversation_id || "");
          managerDmId = String(pending.manager_dm_id || "");
        }
      }
      const batch = slot.items.splice(0, 20);
      if (!batch.length && !todoBriefs.length) continue;
      const convs = (rt.snapshot && rt.snapshot.conversations) || [];
      if (!selfConvId) {
        const selfC = selfAvatarConv(convs, project.user_id);
        if (selfC) selfConvId = selfC.conversation_id;
      }
      if (!managerDmId) {
        const dmC = convs.find((item) => item.type === "manager_dm" && !item.readonly);
        if (dmC) managerDmId = dmC.conversation_id;
      }
      const payload = wakeText(ctx, project, batch, todoBriefs, selfConvId, managerDmId);
      const argv = project.cli.argv.map((item) => item.split("{msg}").join(payload));
      rt.startedMs = Date.now();
      rt.avatarStatus = "running";
      rt.avatarError = "";
      emit(ctx, "state", {});
      reportEdgeStatus(ctx, project, projectId, "running");
      const result = await runCommand(ctx, argv, project.cli.cwd);
      rt.avatarStatus = result.code === 0 ? "idle" : "error";
      rt.avatarError = result.code === 0 ? "" : (result.error || `退出码 ${result.code}`);
      emit(ctx, "state", {});
      reportEdgeStatus(ctx, project, projectId, rt.avatarStatus);
      if (result.code !== 0) {
        failed = true;
        break;
      }
      if (todoBriefs.length) {
        const briefs: Record<string,number> = {};
        for (const item of todoBriefs) {
          if (item && item.todo_id && typeof item.rev === "number" && Number.isInteger(item.rev) && item.rev > 0) {
            briefs[item.todo_id] = Math.max(briefs[item.todo_id] || 0, item.rev);
          }
        }
        if (Object.keys(briefs).length) {
          await hubJson(ctx, project, {
            method: "POST",
            path: `/v1/projects/${encodeURIComponent(projectId)}/avatar/ack`,
            body: { briefs },
          });
        }
      }
    }
  } catch (error) {
    const err = failure(error);
    failed = true;
    rt.avatarStatus = "error";
    rt.avatarError = err.message || "唤醒失败";
    emit(ctx, "state", {});
    reportEdgeStatus(ctx, findProject(ctx, projectId), projectId, "error");
  } finally {
    slot.busy = false;
    if (!failed && (slot.items.length || slot.checkBriefs)) runWake(ctx, projectId);
  }
}

export function selfAvatarConv(conversations: Conversation[], userId: string) {
  return (conversations || []).find((item) => {
    if (item.type !== "avatar_dm") return false;
    const parts = item.participants || [];
    const member = parts.find((part) => part.kind === "member");
    const avatar = parts.find((part) => part.kind === "avatar");
    return !!(member && avatar && member.member_id === userId && avatar.member_id === userId);
  }) || null;
}

export async function testAvatar(ctx: ClientState, project: MemberProject) {
  if (!avatarEnabled(ctx, project)) throw HubFailure(400, "invalid_request", "avatar 未开启");
  if (project.mode === "cloud") {
    return hubJson(ctx, project, { method: "POST", path: `/v1/projects/${encodeURIComponent(project.project_id)}/agent/test` });
  }
  const rt = ctx.runtime.get(project.project_id);
  const conv = selfAvatarConv((rt && rt.snapshot && rt.snapshot.conversations) || [], project.user_id);
  if (!conv) throw HubFailure(400, "invalid_request", "还没有和自己 avatar 的会话");
  await sendAs(ctx, project, conv.conversation_id, `avatar 报到。已就位，工作目录 ${project.avatar.dir} 可读。`, [], [], "avatar");
  return { conversation_id: conv.conversation_id };
}

export async function setAvatar(ctx: ClientState, project: MemberProject, enabled: boolean, dir?: string) {
  const rt = ensureRuntime(ctx, project.project_id);
  if (enabled && project.mode !== "cloud" && (!project.cli || !project.cli.argv.length)) {
    throw HubFailure(400, "cli_required", "先让 agent 注册 CLI");
  }
  const prevDir = project.avatar.dir;
  try {
    if (dir !== undefined && dir !== null) {
      const next = String(dir).trim();
      project.avatar.dir = next ? await prepareWorkdir(ctx, next, `avatar:${project.project_id}`) : "";
    }
    if (enabled) {
      if (!project.avatar.dir) throw HubFailure(400, "invalid_request", "需要工作目录");
      await prepareWorkdir(ctx, project.avatar.dir, `avatar:${project.project_id}`);
      await putAgentEnabled(ctx, project, project.project_id, true);
      noteAvatarEnabled(ctx, project, true);
      rt.avatarStatus = "idle";
      rt.avatarError = "";
      if (project.mode !== "cloud") kickAvatarBriefs(ctx, project);
    } else {
      await putAgentEnabled(ctx, project, project.project_id, false);
      noteAvatarEnabled(ctx, project, false);
      rt.avatarStatus = "idle";
      const slot = ctx.wakes.get(project.project_id);
      if (slot) {
        slot.items = [];
        slot.checkBriefs = false;
      }
    }
  } catch (error) {
    const err = failure(error);
    project.avatar.dir = prevDir;
    throw err;
  }
  await save(ctx);
  emit(ctx, "state", {});
  return { enabled: avatarEnabled(ctx, project), dir: project.avatar.dir };
}
