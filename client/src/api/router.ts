import type { Progress } from "../state/protocol.js";
import { FILE_TOOLS } from "../workspace/paths.js";
import http from "node:http";
import { runManagerAction, runAvatarAction } from "../agent/actions.js";
import { kickAvatarBriefs, testAvatar, setAvatar } from "../agent/avatar.js";
import { assertEdge, registerCli } from "../agent/command.js";
import { kick, replayWake, setManager, testManager } from "../agent/manager.js";
import { HubFailure } from "../errors.js";
import { hubJson, hubMessages } from "../session/http.js";
import { leaveDirectory, unregisterDirectory } from "../session/remove.js";
import { mustAccount, teamAdmin, mustSession, mustAdmin, mustProject } from "../state/session.js";
import { save } from "../state/storage.js";
import { type Wire, ClientHost, ClientState } from "../state/types.js";
import { pullAdmin } from "../sync/admin.js";
import { UPLOAD_TIMEOUT_MS } from "../util.js";
import { markCardsRead, mergeCards } from "./cards.js";
import { assertConv, readAs, sendAs, openConversation } from "./chat.js";
import { proxyFile, proxyDrive, listDirs, attachLocalBriefs } from "./files.js";
import { decodePart, asObject, stringList, intQuery, readJson, sendJson, emit, serveSse, serveWebui, assertLocalRequest } from "./http.js";
import { joinDirectory, bindHub, createProject, deleteProject } from "./teams.js";
import { viewState, viewAgentProjects } from "./views.js";

async function projectBody(req: http.IncomingMessage) {
  const body = asObject(await readJson(req));
  const id = body.project_id;
  if (typeof id !== "string" || !id) throw HubFailure(400, "invalid_request", "缺少 project_id");
  return { ...body, project_id: id } as Wire & { project_id: string };
}

export async function handle(host: ClientHost, req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  let pathName = url.pathname;
  assertLocalRequest(host, req, pathName);
  if (req.method === "GET" && pathName === "/") return serveWebui(res);
  if (req.method === "GET" && pathName === "/ui/stream") return serveSse(host, req, res);
  if (req.method === "GET" && pathName === "/ui/state") return sendJson(res, 200, aggregate(host));
  if (req.method === "GET" && pathName === "/ui/fs") return sendJson(res, 200, await listDirs(url.searchParams.get("path") || ""));
  if (req.method === "GET" && pathName === "/agent/projects") return sendJson(res, 200, { projects: [...host.hubs.values()].flatMap(h => viewAgentProjects(h).projects) });
  if (req.method === "POST" && pathName === "/ui/join") {
    const body = asObject(await readJson(req));
    return sendJson(res, 200, await joinDirectory(host, String(body.url ?? "")));
  }
  if (req.method === "POST" && pathName === "/ui/bind") {
    const body = asObject(await readJson(req));
    return sendJson(res, 200, await bindHub(host, String(body.url ?? "")));
  }
  const scope = /^\/(ui|agent)\/hubs\/(h_[a-z0-9]+)(\/.*)$/.exec(pathName);
  if (!scope) throw HubFailure(400, "invalid_request", "缺少 hub_id");
  const ctx = host.hubs.get(scope[2]);
  if (!ctx) throw HubFailure(404, "not_found", "未连接该 Hub");
  pathName = `/${scope[1]}${scope[3]}`;
  if (req.method === "GET" && pathName === "/agent/projects") return sendJson(res, 200, viewAgentProjects(ctx));
  if (pathName === "/ui/teams" && req.method === "POST") {
    const { name } = asObject(await readJson(req));
    const admin = ctx.admin;
    if (!admin) throw HubFailure(403, "forbidden", "需要 Hub 管理员权限");
    const created = await hubJson(ctx, admin, { method: "POST", path: "/v1/teams", body: { name } });
    await pullAdmin(ctx, admin, ctx.adminRuntime.run);
    emit(ctx, "state", {});
    return sendJson(res, 200, created);
  }
  const create = /^\/ui\/teams\/([^/]+)\/projects$/.exec(pathName);
  if (create && req.method === "POST") {
    return sendJson(res, 200, await createProject(ctx, decodePart(create[1]), asObject(await readJson(req))));
  }
  const account = /^\/ui\/teams\/([^/]+)\/(leave|unregister)$/.exec(pathName);
  if (account && req.method === "POST") {
    const cred = mustAccount(ctx, decodePart(account[1]));
    return sendJson(res, 200, await (account[2] === "leave" ? leaveDirectory(ctx, cred) : unregisterDirectory(ctx, cred)));
  }
  const directory = /^\/ui\/teams\/([^/]+)(?:\/(?:invites|members)(?:\/[^/]+(?:\/login-link)?)?)?$/.exec(pathName);
  const assignment = /^\/ui\/projects\/([^/]+)\/(?:members|invites)(?:\/[^/]+)?$/.exec(pathName);
  if (directory || assignment) {
    const admin = directory ? teamAdmin(ctx, decodePart(directory[1])) : mustAdmin(ctx, decodePart(assignment![1]));
    const body = ["POST", "PATCH"].includes(req.method || "") ? await readJson(req) : undefined;
    const result = await hubJson(ctx, admin, { method: req.method, path: pathName.replace("/ui/", "/v1/"), body });
    if (req.method !== "GET") {
      await pullAdmin(ctx, admin, ctx.adminRuntime.run);
      emit(ctx, "state", {});
    }
    return sendJson(res, 200, result);
  }
  if (req.method === "POST" && pathName === "/agent/cli") {
    const body = await projectBody(req);
    assertEdge(ctx, body.project_id);
    return sendJson(res, 200, await registerCli(ctx, body.project_id, stringList(body.argv, "argv"), String(body.cwd ?? "")));
  }
  if (req.method === "POST" && pathName === "/agent/reply") {
    const body = await projectBody(req);
    assertEdge(ctx, body.project_id);
    const project = mustProject(ctx, body.project_id);
    return sendJson(res, 200, await runAvatarAction(ctx, project, "reply_message", body));
  }
  if (req.method === "POST" && pathName === "/agent/submit_deliverable") {
    const body = await projectBody(req);
    assertEdge(ctx, body.project_id);
    const project = mustProject(ctx, body.project_id);
    return sendJson(res, 200, await runAvatarAction(ctx, project, "submit_deliverable", body));
  }
  const agentOverview = /^\/agent\/projects\/([^/]+)\/overview$/.exec(pathName);
  if (agentOverview && req.method === "GET") {
    const project = mustProject(ctx, decodePart(agentOverview[1]));
    assertEdge(ctx, project.project_id);
    return sendJson(res, 200, await runAvatarAction(ctx, project, "get_project", { project_id: project.project_id }));
  }
  const agentMessages = /^\/agent\/conversations\/([^/]+)\/messages$/.exec(pathName);
  if (agentMessages && req.method === "GET") {
    const project = mustProject(ctx, url.searchParams.get("project_id") || "");
    assertEdge(ctx, project.project_id);
    const conversationId = decodePart(agentMessages[1]);
    return sendJson(res, 200, await runAvatarAction(ctx, project, "list_messages", {
      project_id: project.project_id,
      conversation_id: conversationId,
      since_seq: intQuery(url, "since_seq", 0),
      limit: intQuery(url, "limit", 50, 200),
    }));
  }
  const agentFile = /^\/agent\/(Read|Write|Edit|Glob|Grep|LS|Mkdir|Mv|Rm|Cp)$/.exec(pathName);
  if (agentFile && req.method === "POST") {
    const body = await projectBody(req);
    assertEdge(ctx, body.project_id);
    const project = mustProject(ctx, body.project_id);
    return sendJson(res, 200, await runAvatarAction(ctx, project, agentFile[1], body));
  }
  const overview = /^\/ui\/projects\/([^/]+)\/overview$/.exec(pathName);
  if (overview && req.method === "GET") {
    const projectId = decodePart(overview[1]);
    const cred = mustSession(ctx, projectId);
    const body = await hubJson<Progress>(ctx, cred, { path: `/v1/projects/${encodeURIComponent(projectId)}/overview` });
    return sendJson(res, 200, await attachLocalBriefs(ctx, cred, projectId, body));
  }
  const uiTodoBrief = /^\/ui\/projects\/([^/]+)\/todos\/([^/]+)\/brief$/.exec(pathName);
  if (uiTodoBrief && req.method === "POST") {
    const projectId = decodePart(uiTodoBrief[1]);
    const todoId = decodePart(uiTodoBrief[2]);
    const cred = mustSession(ctx, projectId);
    const saved = await hubJson(ctx, cred, {
      method: "POST",
      path: `/v1/projects/${encodeURIComponent(projectId)}/progress/todos/${encodeURIComponent(todoId)}/brief`,
    });
    if (cred.mode !== "cloud") {
      if (cred.kind === "admin") kick(ctx, projectId);
      else kickAvatarBriefs(ctx, mustProject(ctx, projectId));
    }
    return sendJson(res, 200, saved);
  }
  const planVersion = /^\/ui\/projects\/([^/]+)\/plan\/v\/([^/]+)$/.exec(pathName);
  if (planVersion && req.method === "GET") {
    const projectId = decodePart(planVersion[1]);
    const cred = mustSession(ctx, projectId);
    const version = Number(decodePart(planVersion[2]));
    if (!Number.isInteger(version) || version < 1) throw HubFailure(400, "invalid_request", "版本无效");
    return sendJson(res, 200, await hubJson(ctx, cred, {
      path: `/v1/projects/${encodeURIComponent(projectId)}/plan/v/${version}`,
    }));
  }
  const driveFile = /^\/ui\/projects\/([^/]+)\/drive\/file$/.exec(pathName);
  if (driveFile && req.method === "GET") {
    const projectId = decodePart(driveFile[1]);
    return proxyDrive(ctx, mustSession(ctx, projectId), projectId, url.searchParams.get("path") || "", res);
  }
  const drive = /^\/ui\/projects\/([^/]+)\/drive$/.exec(pathName);
  if (drive && req.method === "GET") {
    const projectId = decodePart(drive[1]);
    const cred = mustSession(ctx, projectId);
    const current = url.searchParams.get("path") || "";
    return sendJson(res, 200, await hubJson(ctx, cred, {
      path: `/v1/projects/${encodeURIComponent(projectId)}/drive?path=${encodeURIComponent(current)}`,
    }));
  }
  const avatarTest = /^\/ui\/projects\/([^/]+)\/avatar\/test$/.exec(pathName);
  if (avatarTest && req.method === "POST") return sendJson(res, 200, await testAvatar(ctx, mustProject(ctx, decodePart(avatarTest[1]))));
  const avatar = /^\/ui\/projects\/([^/]+)\/avatar$/.exec(pathName);
  if (avatar && req.method === "PUT") {
    const body = asObject(await readJson(req));
    if (typeof body.enabled !== "boolean") throw HubFailure(400, "invalid_request", "enabled 无效");
    return sendJson(res, 200, await setAvatar(ctx, mustProject(ctx, decodePart(avatar[1])), body.enabled, typeof body.dir === "string" ? body.dir : undefined));
  }
  const open = /^\/ui\/projects\/([^/]+)\/conversations$/.exec(pathName);
  if (open && req.method === "POST") {
    const body = asObject(await readJson(req));
    const projectId = decodePart(open[1]);
    return sendJson(res, 200, await openConversation(ctx, mustSession(ctx, projectId), projectId, String(body.type), String(body.peer ?? "")));
  }
  const uiMessages = /^\/ui\/conversations\/([^/]+)\/messages$/.exec(pathName);
  if (uiMessages && req.method === "GET") {
    const projectId = url.searchParams.get("project_id") || "";
    const cred = mustSession(ctx, projectId);
    const conversationId = decodePart(uiMessages[1]);
    assertConv(projectId, conversationId);
    const since = intQuery(url, "since_seq", 0);
    const limit = intQuery(url, "limit", 50, 200);
    if (limit < 1) throw HubFailure(400, "invalid_request", "limit 无效");
    const page = await hubMessages(ctx, cred, conversationId, since, limit, readAs(ctx, cred, conversationId));
    const messages = page.messages || [];
    return sendJson(res, 200, { messages: mergeCards(ctx, projectId, conversationId, messages, messages.length < limit) });
  }
  if (uiMessages && req.method === "POST") {
    const body = await projectBody(req);
    const cred = mustSession(ctx, body.project_id);
    const conversationId = decodePart(uiMessages[1]);
    assertConv(body.project_id, conversationId);
    const text = typeof body.text === "string" ? body.text : "";
    return sendJson(res, 200, await sendAs(ctx, cred, conversationId, text, stringList(body.mentions, "mentions"), stringList(body.file_ids, "file_ids"), ""));
  }
  const cardAnswer = /^\/ui\/conversations\/([^/]+)\/cards\/([^/]+)\/answer$/.exec(pathName);
  if (cardAnswer && req.method === "POST") {
    const body = await projectBody(req);
    const cred = mustSession(ctx, body.project_id);
    const conversationId = decodePart(cardAnswer[1]);
    assertConv(body.project_id, conversationId);
    if (!Array.isArray(body.answers)) throw HubFailure(400, "invalid_request", "答案无效");
    return sendJson(res, 200, await hubJson(ctx, cred, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/cards/${encodeURIComponent(decodePart(cardAnswer[2]))}/answer`,
      body: { answers: body.answers },
    }));
  }
  const read = /^\/ui\/conversations\/([^/]+)\/read$/.exec(pathName);
  if (read && req.method === "POST") {
    const body = await projectBody(req);
    const cred = mustSession(ctx, body.project_id);
    const conversationId = decodePart(read[1]);
    assertConv(body.project_id, conversationId);
    const seq = Number(body.seq);
    if (!Number.isInteger(seq) || seq < 0) throw HubFailure(400, "invalid_request", "seq 无效");
    const dirty = markCardsRead(ctx, body.project_id, conversationId);
    if (dirty) await save(ctx);
    const resBody = seq >= 1
      ? await hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/conversations/${encodeURIComponent(conversationId)}/read`,
        body: { seq },
      })
      : { conversation_id: conversationId, seq: 0 };
    if (dirty) emit(ctx, "state", {});
    return sendJson(res, 200, resBody);
  }
  const upload = /^\/ui\/conversations\/([^/]+)\/files$/.exec(pathName);
  if (upload && req.method === "POST") {
    const projectId = url.searchParams.get("project_id") || "";
    const cred = mustSession(ctx, projectId);
    const conversationId = decodePart(upload[1]);
    assertConv(projectId, conversationId);
    const name = url.searchParams.get("name") || "";
    if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) throw HubFailure(400, "invalid_request", "文件名无效");
    const snap = cred.kind === "admin" ? ctx.adminRuntime.snapshots.get(projectId) : ctx.runtime.get(projectId)?.snapshot;
    if (Number(req.headers["content-length"]) > (snap?.max_upload_mb ?? Infinity) * 1024 * 1024) {
      throw HubFailure(400, "invalid_request", "文件过大");
    }
    const query = new URLSearchParams({ name });
    const id = url.searchParams.get("upload_id");
    if (id) query.set("upload_id", id);
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      const saved = await hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?${query}`,
        stream: req,
        signal: controller.signal,
      });
      return sendJson(res, 200, saved);
    } finally {
      clearTimeout(timer);
    }
  }
  const file = /^\/ui\/files\/([^/]+)$/.exec(pathName);
  if (file && req.method === "GET") {
    const projectId = url.searchParams.get("project_id") || "";
    return proxyFile(ctx, mustSession(ctx, projectId), projectId, decodePart(file[1]), res);
  }
  if (await handleAdmin(ctx, req, res, pathName)) return;
  throw HubFailure(404, "not_found", "未找到");
}

export async function handleAdmin(ctx: ClientState, req: http.IncomingMessage, res: http.ServerResponse, pathName: string) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const projectDrop = /^\/ui\/projects\/([^/]+)$/.exec(pathName);
  if (projectDrop && req.method === "PATCH") {
    const projectId = decodePart(projectDrop[1]);
    const admin = mustAdmin(ctx, projectId);
    const { name } = asObject(await readJson(req));
    const saved = await hubJson<{name:string}>(ctx, admin, { method: "PATCH", path: `/v1/projects/${encodeURIComponent(projectId)}`, body: { name } });
    const rt = ctx.adminRuntime;
    const snap = rt.snapshots.get(projectId);
    if (snap) snap.name = saved.name;
    emit(ctx, "state", {});
    return sendJson(res, 200, saved);
  }
  if (projectDrop && req.method === "DELETE") return sendJson(res, 200, await deleteProject(ctx, decodePart(projectDrop[1])));
  const confirm = /^\/ui\/projects\/([^/]+)\/plan\/drafts\/([^/]+)\/confirm$/.exec(pathName);
  if (confirm && req.method === "POST") {
    const projectId = decodePart(confirm[1]);
    const admin = mustAdmin(ctx, projectId);
    return sendJson(res, 200, await hubJson(ctx, admin, {
      method: "POST",
      path: `/v1/projects/${encodeURIComponent(projectId)}/plan/drafts/${encodeURIComponent(decodePart(confirm[2]))}/confirm`,
    }));
  }
  const managerPut = /^\/ui\/projects\/([^/]+)\/manager$/.exec(pathName);
  if (managerPut && req.method === "PUT") {
    const body = asObject(await readJson(req));
    if (typeof body.enabled !== "boolean") throw HubFailure(400, "invalid_request", "enabled 无效");
    return sendJson(res, 200, await setManager(ctx, decodePart(managerPut[1]), body.enabled, typeof body.dir === "string" ? body.dir : undefined));
  }
  const managerTest = /^\/ui\/projects\/([^/]+)\/manager\/test$/.exec(pathName);
  if (managerTest && req.method === "POST") return sendJson(res, 200, await testManager(ctx, decodePart(managerTest[1])));
  const managerRetry = /^\/ui\/projects\/([^/]+)\/manager\/retry$/.exec(pathName);
  if (managerRetry && req.method === "POST") {
    const body = asObject(await readJson(req));
    if (typeof body.message_id !== "string" || !body.message_id) throw HubFailure(400, "invalid_request", "缺少 message_id");
    return sendJson(res, 200, await replayWake(ctx, decodePart(managerRetry[1]), body.message_id));
  }
  const managerOverview = /^\/agent\/manager\/projects\/([^/]+)\/overview$/.exec(pathName);
  if (managerOverview && req.method === "GET") {
    const projectId = decodePart(managerOverview[1]);
    assertEdge(ctx, projectId);
    const admin = mustAdmin(ctx, projectId);
    return sendJson(res, 200, await hubJson(ctx, admin, { path: `/v1/projects/${encodeURIComponent(projectId)}/overview` }));
  }
  const managerMessages = /^\/agent\/manager\/conversations\/([^/]+)\/messages$/.exec(pathName);
  if (managerMessages && req.method === "GET") {
    const projectId = url.searchParams.get("project_id") || "";
    assertEdge(ctx, projectId);
    const admin = mustAdmin(ctx, projectId);
    const conversationId = decodePart(managerMessages[1]);
    assertConv(projectId, conversationId);
    const since = intQuery(url, "since_seq", 0);
    const limit = intQuery(url, "limit", 50, 200);
    if (limit < 1) throw HubFailure(400, "invalid_request", "limit 无效");
    return sendJson(res, 200, await hubMessages(ctx, admin, conversationId, since, limit, "manager"));
  }
  if (req.method !== "POST" || !pathName.startsWith("/agent/manager/")) return false;
  const body = await projectBody(req);
  assertEdge(ctx, body.project_id);
  const admin = mustAdmin(ctx, body.project_id);
  const shared = pathName.replace("/agent/manager/", "");
  const relayed = [
    ...FILE_TOOLS,
    "send_message",
    "ask_questions",
    "ask_avatar",
    "notify_admin",
    "propose_plan",
    "update_todo",
    "submit_progress",
    "set_milestone_status",
  ];
  if (relayed.includes(shared)) return sendJson(res, 200, await runManagerAction(ctx, admin, shared, body));
  return false;
}

function aggregate(host: ClientHost) {
  const states = Array.from(host.hubs.values(), viewState);
  return {
    hubs: states.flatMap(s => s.hubs),
    teams: states.flatMap(s => s.teams),
    projects: states.flatMap(s => s.projects),
  };
}
