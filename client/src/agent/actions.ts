import type { Conversation, AgentArgs } from "../state/protocol.js";
import { assertConv, sendAs } from "../api/chat.js";
import { asObject } from "../api/http.js";
import { HubFailure, failure } from "../errors.js";
import { runFileTool, readAgentAttachment } from "../files/tools.js";
import { hubJson, hubMessages } from "../session/http.js";
import { mustProject, ensureRuntime } from "../state/session.js";
import { type Wire, type Account, type MemberProject, type Credential, ClientState } from "../state/types.js";
import { UPLOAD_TIMEOUT_MS } from "../util.js";
import { PUBLIC_ROOT, FILE_TOOLS, splitRoot } from "../workspace/paths.js";
import { ownManagerDm } from "./manager.js";

export async function sendManagerMessage(ctx: ClientState, admin: Account, projectId: string, conversationId: string, text: string, mentions: string[], filePaths: string[]) {
  assertConv(projectId, conversationId);
  const fileIds = [];
  for (const filePath of filePaths) {
    if (typeof filePath !== "string" || !filePath) throw HubFailure(400, "invalid_request", "文件路径无效");
    const loaded = await readAgentAttachment(ctx, admin, projectId, filePath);
    const saved = await hubJson<{ file_id:string }>(ctx, admin, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?name=${encodeURIComponent(loaded.name)}&as=manager`,
      buffer: loaded.buf,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
    if (!saved.file_id) throw HubFailure(502, "invalid_response", "上传失败");
    fileIds.push(saved.file_id);
  }
  const body: Wire = { as: "manager", text: text || "", mentions };
  if (fileIds.length) body.file_ids = fileIds;
  if (!String(body.text).trim() && !fileIds.length) throw HubFailure(400, "invalid_request", "缺少内容");
  return hubJson(ctx, admin, {
    method: "POST",
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    body,
  });
}

export async function runManagerAction(ctx: ClientState, admin: Account, tool: string, args: AgentArgs) {
  const projectId = args.project_id;
  if (FILE_TOOLS.has(tool)) {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    return runFileTool(ctx, admin, projectId, tool, args);
  }
  if (tool === "send_message") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少会话");
    return sendManagerMessage(ctx,
      admin,
      projectId,
      args.conversation_id ?? "",
      typeof args.text === "string" ? args.text : "",
      Array.isArray(args.mentions) ? args.mentions : [],
      Array.isArray(args.files) ? args.files : [],
    );
  }
  if (tool === "get_project") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    return hubJson(ctx, admin, { path: `/v1/projects/${encodeURIComponent(projectId)}/overview` });
  }
  if (tool === "list_messages") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少会话");
    assertConv(projectId, args.conversation_id ?? "");
    const since = typeof args.since_seq === "number" && Number.isInteger(args.since_seq) ? args.since_seq : 0;
    const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? args.limit : 50;
    return hubMessages(ctx, admin, args.conversation_id ?? "", since, limit, "manager");
  }
  if (tool === "ask_questions") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少会话");
    assertConv(projectId, args.conversation_id ?? "");
    if (!Array.isArray(args.questions) || !args.questions.length) throw HubFailure(400, "invalid_request", "缺少问题");
    return hubJson(ctx, admin, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(args.conversation_id ?? "")}/messages`,
      body: { as: "manager", kind: "question_card", text: "", payload: { questions: args.questions } },
    });
  }
  if (tool === "ask_avatar") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    if (typeof args.member_id !== "string" || !args.member_id) throw HubFailure(400, "invalid_request", "缺少成员");
    if (typeof args.text !== "string" || !args.text.trim()) throw HubFailure(400, "invalid_request", "缺少内容");
    const conv = await hubJson<Conversation>(ctx, admin, {
      method: "POST",
      path: `/v1/projects/${encodeURIComponent(projectId)}/conversations`,
      body: { type: "manager_avatar", peer: args.member_id },
    });
    return hubJson(ctx, admin, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conv.conversation_id)}/messages`,
      body: { as: "manager", text: args.text.trim(), mentions: [] },
    });
  }
  if (tool === "notify_admin") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    if (typeof args.text !== "string" || !args.text.trim()) throw HubFailure(400, "invalid_request", "缺少内容");
    const dm = ownManagerDm(ctx, admin, projectId);
    if (!dm) throw HubFailure(404, "not_found", "没有管理员私聊");
    return sendManagerMessage(ctx, admin, projectId, dm.conversation_id, args.text.trim(), [], []);
  }
  if (tool === "propose_plan") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    return hubJson(ctx, admin, {
      method: "POST",
      path: `/v1/projects/${encodeURIComponent(projectId)}/plan/drafts`,
      body: asObject(args.plan),
    });
  }
  if (tool === "update_todo") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    if (typeof args.todo_id !== "string" || !args.todo_id) throw HubFailure(400, "invalid_request", "缺少 todo_id");
    const patch: Wire = {};
    for (const key of ["title", "requirements", "check_at", "due_at", "assignee", "status", "note"]) {
      if (args[key] !== undefined) patch[key] = args[key];
    }
    return hubJson(ctx, admin, {
      method: "PATCH",
      path: `/v1/projects/${encodeURIComponent(projectId)}/progress/todos/${encodeURIComponent(args.todo_id)}`,
      body: patch,
    });
  }
  if (tool === "submit_progress") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    return hubJson(ctx, admin, {
      method: "PUT",
      path: `/v1/projects/${encodeURIComponent(projectId)}/progress`,
      body: {
        base_version: args.base_version,
        trigger: args.trigger,
        milestone_states: args.milestone_states,
        todos: args.todos,
      },
    });
  }
  if (tool === "set_milestone_status") {
    if (!projectId) throw HubFailure(400, "invalid_request", "缺少 project_id");
    if (typeof args.milestone_id !== "string" || !args.milestone_id) throw HubFailure(400, "invalid_request", "缺少 milestone_id");
    return hubJson(ctx, admin, {
      method: "POST",
      path: `/v1/projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(args.milestone_id)}/status`,
      body: { status: args.status },
    });
  }
  throw HubFailure(400, "invalid_request", `未知工具 ${tool}`);
}

export async function sendAvatarMessage(ctx: ClientState, project: MemberProject, conversationId: string, text: string, filePaths: string[]) {
  assertConv(project.project_id, conversationId);
  const fileIds = [];
  for (const filePath of filePaths || []) {
    if (typeof filePath !== "string" || !filePath) throw HubFailure(400, "invalid_request", "文件路径无效");
    const loaded = await readAgentAttachment(ctx, project, project.project_id, filePath);
    const saved = await hubJson<{ file_id:string }>(ctx, project, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?name=${encodeURIComponent(loaded.name)}&as=avatar`,
      buffer: loaded.buf,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
    if (!saved.file_id) throw HubFailure(502, "invalid_response", "上传失败");
    fileIds.push(saved.file_id);
  }
  return sendAs(ctx, project, conversationId, typeof text === "string" ? text.trim() : "", [], fileIds, "avatar");
}

export async function runAvatarAction(ctx: ClientState, project: MemberProject, tool: string, args: AgentArgs) {
  if (FILE_TOOLS.has(tool)) return runFileTool(ctx, project, project.project_id, tool, args);
  if (tool === "get_project") {
    return hubJson(ctx, project, { path: `/v1/projects/${encodeURIComponent(project.project_id)}/overview` });
  }
  if (tool === "list_messages") {
    assertConv(project.project_id, args.conversation_id ?? "");
    const since = typeof args.since_seq === "number" && Number.isInteger(args.since_seq) ? args.since_seq : 0;
    const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? args.limit : 50;
    return hubMessages(ctx, project, args.conversation_id ?? "", since, limit, "avatar");
  }
  if (tool === "reply_message") {
    assertConv(project.project_id, args.conversation_id ?? "");
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) throw HubFailure(400, "invalid_request", "缺少回复");
    return sendAs(ctx, project, args.conversation_id ?? "", text, [], [], "avatar");
  }
  if (tool === "submit_deliverable") {
    const files = Array.isArray(args.files) ? args.files : [];
    if (!files.length) throw HubFailure(400, "invalid_request", "缺少交付文件");
    for (const filePath of files) {
      if (typeof filePath !== "string" || !filePath) throw HubFailure(400, "invalid_request", "文件路径无效");
      if (splitRoot(filePath).root === PUBLIC_ROOT) {
        throw HubFailure(400, "path_forbidden", "不能将群空间文件作为个人交付物提交");
      }
    }
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const conv = await hubJson<Conversation>(ctx, project, {
      method: "POST",
      path: `/v1/projects/${encodeURIComponent(project.project_id)}/conversations`,
      body: { type: "manager_avatar", peer: project.user_id },
    });
    const rt = ensureRuntime(ctx, project.project_id);
    if (rt.snapshot) {
      const list = rt.snapshot.conversations || [];
      if (!list.some((item) => item.conversation_id === conv.conversation_id)) {
        rt.snapshot.conversations = list.concat(conv);
        if (rt.seqs[conv.conversation_id] === undefined) rt.seqs[conv.conversation_id] = conv.last_seq || 0;
      }
    }
    return sendAvatarMessage(ctx, project, conv.conversation_id, text, files);
  }
  throw HubFailure(400, "invalid_request", `未知工具 ${tool}`);
}

export async function runAgentTool(ctx: ClientState, cred: Credential, tool: string, args: AgentArgs) {
  if (cred.kind === "admin") return runManagerAction(ctx, cred, tool, args);
  const project = mustProject(ctx, args.project_id);
  if (project.team_id !== cred.team_id) throw HubFailure(403, "forbidden", "项目不属于该团队");
  return runAvatarAction(ctx, project, tool, args);
}

export async function pullAgentCalls(ctx: ClientState, cred: Credential) {
  if (!cred || cred.mode !== "cloud") return;
  const page = await hubJson<{calls: { id:string; tool:string; args: AgentArgs }[] }>(ctx, cred, { path: "/v1/agent/calls" });
  for (const call of page.calls || []) {
    const pathName = `/v1/agent/calls/${encodeURIComponent(call.id)}/result`;
    try {
      const result = await runAgentTool(ctx, cred, call.tool, call.args);
      await hubJson(ctx, cred, { method: "POST", path: pathName, body: { ok: true, result } });
    } catch (error) {
      const err = failure(error);
      await hubJson(ctx, cred, {
        method: "POST",
        path: pathName,
        body: { ok: false, error: err && err.message ? err.message : String(err) },
      }).catch(() => undefined);
    }
  }
}
