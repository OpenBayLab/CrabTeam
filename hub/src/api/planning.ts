import { Errors } from "../shared/errors.js";
import { MilestoneStatusRequestSchema, PatchTodoRequestSchema, PlanBodySchema, PutProgressRequestSchema } from "../shared/schemas/index.js";
import { send, offsetOf, inbound, outbound, readJson } from "./http.js";
import { type RequestContext } from "./context.js";

export async function planningRoutes({ req, res, deps, identity, url }: RequestContext): Promise<boolean> {
  const { pathname } = url;
  const planVersion = /^\/v1\/projects\/([^/]+)\/plan\/v\/(\d+)$/.exec(pathname);
  if (planVersion && req.method === "GET") {
    const projectId = decodeURIComponent(planVersion[1]);
    const plan = await deps.planning.getPlanVersion(identity, projectId, Number(planVersion[2]));
    send(res, 200, outbound(plan, await offsetOf(deps, projectId)));
    return true;
  }
  const planConfirm = /^\/v1\/projects\/([^/]+)\/plan\/drafts\/([^/]+)\/confirm$/.exec(pathname);
  if (planConfirm && req.method === "POST") {
    const projectId = decodeURIComponent(planConfirm[1]);
    const official = await deps.planning.confirmDraft(identity, projectId, decodeURIComponent(planConfirm[2]));
    send(res, 200, outbound(official, await offsetOf(deps, projectId)));
    return true;
  }
  const planDrafts = /^\/v1\/projects\/([^/]+)\/plan\/drafts$/.exec(pathname);
  if (planDrafts && req.method === "POST") {
    const projectId = decodeURIComponent(planDrafts[1]);
    const off = await offsetOf(deps, projectId);
    const parsed = PlanBodySchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, outbound(await deps.planning.submitDraft(identity, projectId, parsed.data), off));
    return true;
  }
  const progressPut = /^\/v1\/projects\/([^/]+)\/progress$/.exec(pathname);
  if (progressPut && req.method === "PUT") {
    const projectId = decodeURIComponent(progressPut[1]);
    const off = await offsetOf(deps, projectId);
    const parsed = PutProgressRequestSchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join(".")} ` : "";
      throw Errors.invalidRequest(issue ? `${where}${issue.message}` : "请求体无效");
    }
    send(res, 200, outbound(await deps.planning.putProgress(identity, projectId, parsed.data), off));
    return true;
  }
  const todoBrief = /^\/v1\/projects\/([^/]+)\/progress\/todos\/([^/]+)\/brief$/.exec(pathname);
  if (todoBrief && req.method === "POST") {
    const projectId = decodeURIComponent(todoBrief[1]);
    const saved = await deps.planning.requestBrief(identity, projectId, decodeURIComponent(todoBrief[2]));
    send(res, 200, { ok: true, ...saved });
    return true;
  }
  const todoPatch = /^\/v1\/projects\/([^/]+)\/progress\/todos\/([^/]+)$/.exec(pathname);
  if (todoPatch && req.method === "PATCH") {
    const projectId = decodeURIComponent(todoPatch[1]);
    const off = await offsetOf(deps, projectId);
    const parsed = PatchTodoRequestSchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, outbound(await deps.planning.patchTodo(
      identity,
      projectId,
      decodeURIComponent(todoPatch[2]),
      parsed.data,
    ), off));
    return true;
  }
  const milestoneStatus = /^\/v1\/projects\/([^/]+)\/milestones\/([^/]+)\/status$/.exec(pathname);
  if (milestoneStatus && req.method === "POST") {
    const parsed = MilestoneStatusRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const projectId = decodeURIComponent(milestoneStatus[1]);
    const stored = await deps.planning.setMilestoneStatus(
      identity,
      projectId,
      decodeURIComponent(milestoneStatus[2]),
      parsed.data.status,
    );
    send(res, 200, outbound(stored, await offsetOf(deps, projectId)));
    return true;
  }
  const planning = /^\/v1\/projects\/([^/]+)\/overview$/.exec(pathname);
  if (planning && req.method === "GET") {
    const projectId = decodeURIComponent(planning[1]);
    send(res, 200, outbound(await deps.planning.get(identity, projectId), await offsetOf(deps, projectId)));
    return true;
  }
  return false;
}
