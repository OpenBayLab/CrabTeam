import { Errors } from "../shared/errors.js";
import { AckRequestSchema, AvatarAckRequestSchema, AgentCallResultSchema, AgentEnabledRequestSchema, AgentStatusReportSchema } from "../shared/schemas/index.js";
import { memberManagerDm, selfAvatarConversation } from "../project/index.js";
import { send, offsetOf, inbound, outbound, readJson } from "./http.js";
import { type RequestContext } from "./context.js";

export async function agentRoutes({ req, res, deps, identity, url }: RequestContext): Promise<boolean> {
  const { pathname } = url;
  const managerPending = /^\/v1\/projects\/([^/]+)\/manager\/pending$/.exec(pathname);
  if (managerPending && req.method === "GET") {
    const projectId = decodeURIComponent(managerPending[1]);
    await deps.project.assertAdmin(identity, projectId);
    const [messages, delivery, todoBriefs] = await Promise.all([
      deps.message.pending(projectId),
      deps.message.delivery(projectId),
      deps.planning.pendingBriefs(projectId, identity.user_id),
    ]);
    send(res, 200, outbound({ messages, last_time_wake_at: delivery.last_time_wake_at, todo_briefs: todoBriefs }, await offsetOf(deps, projectId)));
    return true;
  }
  const managerAck = /^\/v1\/projects\/([^/]+)\/manager\/ack$/.exec(pathname);
  if (managerAck && req.method === "POST") {
    const projectId = decodeURIComponent(managerAck[1]);
    await deps.project.assertAdmin(identity, projectId);
    const off = await offsetOf(deps, projectId);
    const parsed = AckRequestSchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const saved = await deps.message.ack(projectId, parsed.data);
    if (parsed.data.briefs) await deps.planning.ackBriefs(projectId, identity.user_id, parsed.data.briefs);
    send(res, 200, outbound(saved, off));
    return true;
  }
  const avatarPending = /^\/v1\/projects\/([^/]+)\/avatar\/pending$/.exec(pathname);
  if (avatarPending && req.method === "GET") {
    const projectId = decodeURIComponent(avatarPending[1]);
    await deps.project.assertMember(projectId, identity.user_id);
    const [todoBriefs, conversations, off] = await Promise.all([
      deps.planning.pendingBriefs(projectId, identity.user_id),
      deps.project.listConversations(projectId),
      offsetOf(deps, projectId),
    ]);
    send(res, 200, outbound({
      todo_briefs: todoBriefs,
      self_conversation_id: selfAvatarConversation(conversations, identity.user_id)?.conversation_id ?? "",
      manager_dm_id: memberManagerDm(conversations, identity.user_id)?.conversation_id ?? "",
    }, off));
    return true;
  }
  const avatarAck = /^\/v1\/projects\/([^/]+)\/avatar\/ack$/.exec(pathname);
  if (avatarAck && req.method === "POST") {
    const projectId = decodeURIComponent(avatarAck[1]);
    await deps.project.assertMember(projectId, identity.user_id);
    const parsed = AvatarAckRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    await deps.planning.ackBriefs(projectId, identity.user_id, parsed.data.briefs);
    send(res, 200, { ok: true });
    return true;
  }
  const agentTest = /^\/v1\/projects\/([^/]+)\/agent\/test$/.exec(pathname);
  if (agentTest && req.method === "POST") {
    if (!deps.agentlink) throw Errors.modeMismatch();
    const projectId = decodeURIComponent(agentTest[1]);
    const project = await deps.project.getProject(projectId);
    if (!project) throw Errors.notFound();
    const self = project.members.find((item) => item.user_id === identity.user_id);
    if (!self) throw Errors.forbidden();
    let conversationId = "";
    if (identity.is_admin) {
      if (project.owner_id !== identity.user_id) throw Errors.forbidden();
      if (!project.manager_enabled) throw Errors.invalidRequest("manager 未开启");
      const result = await deps.agentlink.notifyTest(projectId, identity.user_id, "manager");
      if (result.ok === false) throw Errors.invalidRequest(typeof result.error === "string" ? result.error : "登记失败");
    } else {
      if (!self.avatar_enabled) throw Errors.invalidRequest("avatar 未开启");
      const conv = selfAvatarConversation(await deps.project.listConversations(projectId), identity.user_id);
      if (!conv) throw Errors.invalidRequest("还没有和自己 avatar 的会话");
      conversationId = conv.conversation_id;
      const result = await deps.agentlink.notifyTest(projectId, identity.user_id, "avatar", conversationId);
      if (result.ok === false) throw Errors.invalidRequest(typeof result.error === "string" ? result.error : "登记失败");
    }
    send(res, 200, { ok: true, ...(conversationId ? { conversation_id: conversationId } : {}) });
    return true;
  }
  const agentStatus = /^\/v1\/projects\/([^/]+)\/agent\/status$/.exec(pathname);
  if (agentStatus && req.method === "POST") {
    if (deps.agentlink) throw Errors.modeMismatch();
    const parsed = AgentStatusReportSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const projectId = decodeURIComponent(agentStatus[1]);
    const project = await deps.project.getProject(projectId);
    if (!project) throw Errors.notFound();
    const self = project.members.find((item) => item.user_id === identity.user_id);
    if (!self) throw Errors.forbidden();
    if (identity.is_admin && project.owner_id !== identity.user_id) throw Errors.forbidden();
    await deps.project.reportAgentStatus({
      project_id: projectId,
      agent_type: identity.is_admin ? "manager" : "avatar",
      owner_id: identity.user_id,
      status: parsed.data.status,
    });
    send(res, 200, { ok: true });
    return true;
  }
  const agentEnabled = /^\/v1\/projects\/([^/]+)\/agent$/.exec(pathname);
  if (agentEnabled && req.method === "PUT") {
    const parsed = AgentEnabledRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, {
      project_id: decodeURIComponent(agentEnabled[1]),
      ...(await deps.project.setAgentEnabled(identity, decodeURIComponent(agentEnabled[1]), parsed.data.enabled)),
    });
    return true;
  }
  if (pathname === "/v1/agent/calls" && req.method === "GET") {
    if (!deps.agentlink) throw Errors.modeMismatch();
    send(res, 200, { calls: deps.agentlink.claimCalls(identity) });
    return true;
  }
  const callResult = /^\/v1\/agent\/calls\/([^/]+)\/result$/.exec(pathname);
  if (callResult && req.method === "POST") {
    if (!deps.agentlink) throw Errors.modeMismatch();
    const parsed = AgentCallResultSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    deps.agentlink.submitResult(identity, decodeURIComponent(callResult[1]), parsed.data);
    send(res, 200, { ok: true });
    return true;
  }
  return false;
}
