import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Errors, HubError } from "../shared/errors.js";
import { BindRequestSchema, JoinRequestSchema, RefreshRequestSchema } from "../shared/schemas/index.js";
import { send, drainIncomplete, projectIdFromConversation, readJson, bearer, intParam } from "./http.js";
import { type ApiDeps, type RequestContext } from "./context.js";
import { presentProject } from "./snapshot.js";
import { servePublic } from "./public.js";
import { directoryRoutes } from "./directory.js";
import { chatRoutes } from "./chat.js";
import { agentRoutes } from "./agent.js";
import { planningRoutes } from "./planning.js";
import { filesRoutes } from "./files.js";

async function route(req: IncomingMessage, res: ServerResponse, deps: ApiDeps): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const { pathname } = url;
  if (await servePublic(req, res, deps, pathname)) return;
  if (pathname === "/v1/bind" && req.method === "POST") {
    const parsed = BindRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    if (parsed.data.claimed_hubs.includes((await deps.store.readHubConfig()).hub_id)) {
      await deps.auth.peekAdmin(parsed.data.code);
      throw new HubError("already_claimed", "已经认领该管理员", 409);
    }
    send(res, 200, await deps.auth.redeemBindCode(parsed.data.code));
    return;
  }
  if (pathname === "/v1/join" && req.method === "POST") {
    const parsed = JoinRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const config = await deps.store.readHubConfig();
    const joinedTeams = parsed.data.joined_teams.filter(t => t.hub_id === config.hub_id).map(t => t.team_id);
    const joined = await deps.team.join(parsed.data.code, joinedTeams);
    const hub = { hub_id: config.hub_id, name: config.name, public_url: config.public_url, mode: config.mode };
    send(res, 200, { ...joined, hub });
    return;
  }
  if (pathname === "/v1/token/refresh" && req.method === "POST") {
    const parsed = RefreshRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, await deps.auth.refresh(parsed.data.refresh_token));
    return;
  }

  const identity = await deps.auth.resolveIdentity(bearer(req));
  const config = await deps.store.readHubConfig();
  if (pathname === "/v1/sync" && req.method === "GET") {
    const projects = await deps.project.listFor(identity);
    const presented = await Promise.all(projects.map(async (row) => {
      try {
        return await presentProject(deps, config, identity, row);
      } catch (err) {
        if (err instanceof HubError && (err.code === "not_found" || err.code === "forbidden")) return null;
        throw err;
      }
    }));
    send(res, 200, {
      hub: { hub_id: config.hub_id, name: config.name, public_url: config.public_url, mode: config.mode },
      user: { user_id: identity.user_id, display_name: identity.display_name, is_admin: identity.is_admin },
      teams: await deps.team.snapshots(identity, projects),
      projects: presented.filter((item): item is NonNullable<typeof item> => item !== null),
    });
    return;
  }
  const ctx = { req, res, deps, identity, url, config };
  if (await directoryRoutes(ctx)) return;
  const scoped = /^\/v1\/(projects|conversations)\/([^/]+)/.exec(pathname);
  if (scoped) {
    const id = decodeURIComponent(scoped[2]);
    const projectId = scoped[1] === "projects" ? id : projectIdFromConversation(id);
    return deps.project.withAccess(identity, projectId, () => resourceRoutes(ctx));
  }
  if (pathname === "/v1/events" && req.method === "GET") {
    const wait = Math.min(intParam(url, "wait", config.long_poll_wait_seconds), config.long_poll_wait_seconds);
    send(res, 200, await deps.event.poll(identity.user_id, url.searchParams.get("cursor"), wait));
    return;
  }
  if (pathname === "/v1/offline" && req.method === "POST") {
    await deps.event.offline(identity.user_id);
    send(res, 200, {});
    return;
  }
  return resourceRoutes(ctx);
}

async function resourceRoutes(ctx: RequestContext) {
  if (await chatRoutes(ctx) || await agentRoutes(ctx) || await planningRoutes(ctx) || await filesRoutes(ctx)) return;
  throw Errors.notFound();
}

export function createApi(deps: ApiDeps) {
  return createServer({ requestTimeout: 3600_000 }, (req, res) => {
    req.setTimeout(120_000, () => req.destroy());
    route(req, res, deps).catch((err: unknown) => {
      const closing = drainIncomplete(req);
      if (err instanceof HubError) {
        if (!res.headersSent) send(res, err.status, { code: err.code, message: err.message, ...err.extra }, closing);
        return;
      }
      console.error(err);
      if (!res.headersSent) send(res, 500, { code: "internal", message: "内部错误" }, closing);
    });
  });
}
