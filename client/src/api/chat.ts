import type { Conversation } from "../state/protocol.js";
import { HubFailure } from "../errors.js";
import { hubJson } from "../session/http.js";
import { avatarEnabled, ensureRuntime, conversationOf } from "../state/session.js";
import { type MemberProject, type Credential, ClientState } from "../state/types.js";
import { emit } from "./http.js";

export function assertConv(projectOrId: string | MemberProject, conversationId: string) {
  const projectId = typeof projectOrId === "string" ? projectOrId : projectOrId.project_id;
  if (!conversationId || !conversationId.startsWith(`${projectId}.`)) {
    throw HubFailure(400, "invalid_request", "会话不属于该项目");
  }
}

export function readAs(ctx: ClientState, project: Credential, conversationId: string) {
  if (!project || !("account" in project) || !avatarEnabled(ctx, project)) return "";
  const conv = conversationOf(ctx.runtime.get(project.project_id), conversationId);
  if (!conv || (conv.type !== "avatar_dm" && conv.type !== "manager_avatar")) return "";
  const mine = (conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === project.user_id);
  return mine ? "avatar" : "";
}

export async function sendAs(ctx: ClientState, project: Credential, conversationId: string, text: string, mentions: string[], fileIds: string[], as?: string) {
  const body: { text:string; mentions:string[]; as?:string; file_ids?: string[] } = { text: text || "", mentions: mentions || [] };
  if (as) body.as = as;
  if (fileIds && fileIds.length) body.file_ids = fileIds;
  if (!String(body.text).trim() && !(body.file_ids && body.file_ids.length)) {
    throw HubFailure(400, "invalid_request", "缺少内容");
  }
  return hubJson(ctx, project, {
    method: "POST",
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    body,
  });
}

export async function openConversation(ctx: ClientState, cred: Credential, projectId: string, type: string, peer: string) {
  if ((type !== "member_dm" && type !== "avatar_dm") || typeof peer !== "string" || !peer) {
    throw HubFailure(400, "invalid_request", "会话参数无效");
  }
  const conv = await hubJson<Conversation>(ctx, cred, {
    method: "POST",
    path: `/v1/projects/${encodeURIComponent(projectId)}/conversations`,
    body: { type, peer },
  });
  if (cred.kind === "admin") {
    const snap = ctx.adminRuntime.snapshots.get(projectId);
    if (snap) {
      const list = snap.conversations || [];
      if (!list.some((item) => item.conversation_id === conv.conversation_id)) snap.conversations = list.concat(conv);
    }
  } else {
    const rt = ensureRuntime(ctx, projectId);
    if (rt.snapshot) {
      const list = rt.snapshot.conversations || [];
      if (!list.some((item) => item.conversation_id === conv.conversation_id)) {
        rt.snapshot.conversations = list.concat(conv);
        if (rt.seqs[conv.conversation_id] === undefined) rt.seqs[conv.conversation_id] = conv.last_seq || 0;
      }
    }
  }
  emit(ctx, "state", {});
  return conv;
}
