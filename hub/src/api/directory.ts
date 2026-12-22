import { Errors } from "../shared/errors.js";
import { inviteUrl } from "../shared/invite-url.js";
import { parseName, CreateProjectRequestSchema, RenameRequestSchema, SelectionSchema, InviteRequestSchema, OpenConversationRequestSchema } from "../shared/schemas/index.js";
import { send, readJson } from "./http.js";
import { type RequestContext } from "./context.js";
import { presentConversation, presentProject } from "./snapshot.js";

export async function directoryRoutes({ req, res, deps, config, identity, url }: RequestContext): Promise<boolean> {
  const { pathname } = url;
  if (pathname === "/v1/teams" && req.method === "POST") {
    const parsed = RenameRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("团队名称无效");
    send(res, 200, await deps.team.create(identity, parsed.data.name));
    return true;
  }
  const teamItem = /^\/v1\/teams\/([^/]+)$/.exec(pathname);
  if (teamItem && req.method === "DELETE") {
    const teamId = decodeURIComponent(teamItem[1]);
    await deps.team.deleteTeam(identity, teamId);
    send(res, 200, { team_id: teamId });
    return true;
  }
  if (teamItem && req.method === "PATCH") {
    const parsed = RenameRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("团队名称无效");
    send(res, 200, { name: await deps.team.rename(identity, decodeURIComponent(teamItem[1]), parsed.data.name) });
    return true;
  }
  const create = /^\/v1\/teams\/([^/]+)\/projects$/.exec(pathname);
  if (create && req.method === "POST") {
    const parsed = CreateProjectRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) {
      const hasZoneErr = parsed.error.issues.some((item) => item.path[0] === "utc_offset");
      const hasLangErr = parsed.error.issues.some((item) => item.path[0] === "language");
      throw Errors.invalidRequest(hasZoneErr ? "时区无效" : hasLangErr ? "语言无效" : "请求体无效");
    }
    const projectId = await deps.team.createProject(identity, decodeURIComponent(create[1]), parsed.data);
    const row = await deps.project.visibleTo(identity, projectId);
    if (!row) throw Errors.notFound();
    send(res, 200, await presentProject(deps, config, identity, row));
    return true;
  }
  const assign = /^\/v1\/projects\/([^/]+)\/members$/.exec(pathname);
  if (assign && req.method === "POST") {
    const parsed = SelectionSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("成员列表无效");
    await deps.team.add(identity, decodeURIComponent(assign[1]), parsed.data);
    send(res, 200, {});
    return true;
  }
  const unassign = /^\/v1\/projects\/([^/]+)\/(members|invites)\/([^/]+)$/.exec(pathname);
  if (unassign && req.method === "DELETE") {
    await deps.team.unassign(identity, decodeURIComponent(unassign[1]), unassign[2], decodeURIComponent(unassign[3]));
    send(res, 200, {});
    return true;
  }
  const projectItem = /^\/v1\/projects\/([^/]+)$/.exec(pathname);
  if (projectItem && req.method === "PATCH") {
    const parsed = RenameRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("项目名称无效");
    const name = await deps.project.renameProject(identity, decodeURIComponent(projectItem[1]), parsed.data.name);
    send(res, 200, { name });
    return true;
  }
  if (projectItem && req.method === "DELETE") {
    const projectId = decodeURIComponent(projectItem[1]);
    await deps.team.deleteProject(identity, projectId);
    send(res, 200, { project_id: projectId });
    return true;
  }
  const conversationsOpen = /^\/v1\/projects\/([^/]+)\/conversations$/.exec(pathname);
  if (conversationsOpen && req.method === "POST") {
    const parsed = OpenConversationRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conv = await deps.project.openConversation(identity, decodeURIComponent(conversationsOpen[1]), parsed.data);
    send(res, 200, await presentConversation(deps, identity, conv));
    return true;
  }
  const leave = /^\/v1\/teams\/([^/]+)\/leave$/.exec(pathname);
  if (leave && req.method === "POST") {
    const teamId = decodeURIComponent(leave[1]);
    await deps.team.remove(identity, teamId, identity.user_id);
    send(res, 200, { team_id: teamId });
    return true;
  }
  const memberItem = /^\/v1\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
  if (memberItem && req.method === "PATCH") {
    const parsed = InviteRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const teamId = decodeURIComponent(memberItem[1]);
    const displayName = await deps.team.renameMember(identity, teamId, decodeURIComponent(memberItem[2]), parseName(parsed.data.display_name));
    send(res, 200, { display_name: displayName });
    return true;
  }
  if (memberItem && req.method === "DELETE") {
    const teamId = decodeURIComponent(memberItem[1]);
    await deps.team.remove(identity, teamId, decodeURIComponent(memberItem[2]));
    send(res, 200, { team_id: teamId });
    return true;
  }
  const loginLink = /^\/v1\/teams\/([^/]+)\/members\/([^/]+)\/login-link$/.exec(pathname);
  if (loginLink && req.method === "POST") {
    const teamId = decodeURIComponent(loginLink[1]);
    const code = await deps.team.login(identity, teamId, decodeURIComponent(loginLink[2]));
    send(res, 200, { url: inviteUrl(config.public_url, "invite", code) });
    return true;
  }
  const invites = /^\/v1\/teams\/([^/]+)\/invites$/.exec(pathname);
  if (invites && req.method === "POST") {
    const parsed = InviteRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const teamId = decodeURIComponent(invites[1]);
    const issued = await deps.team.invite(identity, teamId, parseName(parsed.data.display_name));
    send(res, 200, {
      invite_id: issued.invite_id,
      display_name: issued.display_name,
      created_at: issued.created_at,
      url: inviteUrl(config.public_url, "invite", issued.code),
    });
    return true;
  }
  const inviteItem = /^\/v1\/teams\/([^/]+)\/invites\/([^/]+)$/.exec(pathname);
  if (inviteItem && req.method === "GET") {
    const code = await deps.team.inviteCode(identity, decodeURIComponent(inviteItem[1]), decodeURIComponent(inviteItem[2]));
    res.setHeader("cache-control", "no-store");
    send(res, 200, { url: inviteUrl(config.public_url, "invite", code) });
    return true;
  }
  if (inviteItem && req.method === "DELETE") {
    const teamId = decodeURIComponent(inviteItem[1]);
    await deps.team.revoke(identity, teamId, decodeURIComponent(inviteItem[2]));
    send(res, 200, { team_id: teamId });
    return true;
  }
  return false;
}
