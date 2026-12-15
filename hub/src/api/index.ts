import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { formatLocal, fromLocalDeep, toLocalDeep } from "../../../shared/time.js";
import type { AgentLink } from "../agentlink/index.js";
import type { Auth, Identity } from "../auth/index.js";
import type { EventModule } from "../event/index.js";
import type { FilesModule } from "../files/index.js";
import type { MessageModule } from "../message/index.js";
import { Errors, HubError } from "../shared/errors.js";
import { inviteUrl } from "../shared/invite-url.js";
import {
  parseName,
  AckRequestSchema,
  AvatarAckRequestSchema,
  AgentCallResultSchema,
  AnswerCardRequestSchema,
  AgentEnabledRequestSchema,
  AgentStatusReportSchema,
  BindRequestSchema,
  CreateTeamRequestSchema,
  DriveCopyRequestSchema,
  DriveOpsRequestSchema,
  InviteRequestSchema,
  JoinRequestSchema,
  MilestoneStatusRequestSchema,
  OpenConversationRequestSchema,
  PatchTodoRequestSchema,
  PlanBodySchema,
  PutProgressRequestSchema,
  ReadRequestSchema,
  RefreshRequestSchema,
  SendMessageRequestSchema,
} from "../shared/schemas/index.js";
import type { HubConfig } from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";
import type { ProjectModule } from "../project/index.js";
import { canRead, canSpeak, memberManagerDm, selfAvatarConversation, type Actor, type TeamModule } from "../team/index.js";
import type { Conversation } from "../shared/schemas/index.js";

const BODY_LIMIT = 1_000_000;

export interface ApiDeps {
  store: Store;
  auth: Auth;
  team: TeamModule;
  message: MessageModule;
  project: ProjectModule;
  event: EventModule;
  files: FilesModule;
  agentlink: AgentLink | null;
}

function send(res: ServerResponse, status: number, body: unknown, close = false): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    ...(close ? { connection: "close" } : {}),
  });
  res.end(raw);
}

// 请求体未读完就提前返回错误时，若保持 keep-alive 会把残余字节当作下一条 HTTP 请求解析导致连接池中毒，若直接 destroy 则会触发 TCP RST 吞掉 4xx 响应
function drainIncomplete(req: IncomingMessage): boolean {
  if (req.complete) return false;
  req.resume();
  const timer = setTimeout(() => req.destroy(), 2_000);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once("end", clear);
  req.once("close", clear);
  return true;
}

function sendBytes(res: ServerResponse, body: Buffer, name: string): void {
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": body.length,
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  res.end(body);
}

async function* bodyChunks(req: IncomingMessage): AsyncGenerator<Buffer> {
  for await (const chunk of req) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  }
}

function teamIdFromConversation(conversationId: string): string {
  const index = conversationId.lastIndexOf(".");
  if (index <= 0) throw Errors.notFound();
  return conversationId.slice(0, index);
}

async function offsetOf(deps: ApiDeps, teamId: string): Promise<number> {
  const team = await deps.team.getTeam(teamId);
  if (!team) throw Errors.notFound();
  return team.utc_offset;
}

function inbound(body: unknown, off: number): unknown {
  try {
    return fromLocalDeep(body, off);
  } catch (err) {
    throw Errors.invalidRequest(err instanceof Error ? err.message : "时间无效");
  }
}

function outbound(body: unknown, off: number): unknown {
  return toLocalDeep(body, off);
}

function queryAs(url: URL): string | undefined {
  const as = url.searchParams.get("as") ?? undefined;
  if (as && as !== "member" && as !== "manager" && as !== "avatar") throw Errors.invalidRequest("as 无效");
  return as;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const ok = (value: string) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        fail(Errors.invalidRequest("请求体过大"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = await readBody(req);
  try {
    return JSON.parse(text);
  } catch {
    throw Errors.invalidRequest("请求体不是 JSON");
  }
}

function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/.exec(header) : null;
  if (!match?.[1]) throw Errors.unauthorized();
  return match[1];
}

function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw Errors.invalidRequest(`${name} 无效`);
  return value;
}

async function presentConversation(deps: ApiDeps, actor: Actor, conv: Conversation) {
  return {
    conversation_id: conv.conversation_id,
    type: conv.type,
    participants: conv.participants,
    closed: conv.closed,
    readonly: canRead(actor, conv) && !canSpeak(actor, conv, "member"),
    last_seq: await deps.message.lastSeq(conv.conversation_id),
    read_seq: await deps.team.readSeq(actor.user_id, conv.conversation_id),
    open_cards: canSpeak(actor, conv) ? await deps.message.openCards(conv.conversation_id) : 0,
  };
}

async function presentTeam(deps: ApiDeps, config: HubConfig, actor: Identity, teamId: string) {
  const row = (await deps.team.listFor(actor)).find((item) => item.team.team_id === teamId);
  if (!row) throw Errors.notFound();
  const invites = (await deps.auth.listInvites(row.team.team_id)).map((item) => ({
    invite_id: item.invite_id,
    display_name: item.display_name,
    created_at: formatLocal(item.created_at, row.team.utc_offset),
  }));
  return {
    team_id: row.team.team_id,
    hub_id: config.hub_id,
    hub_name: config.name,
    name: row.team.name,
    owner: await deps.auth.displayName(row.team.owner_id),
    status: row.team.status,
    manager_enabled: row.team.manager_enabled,
    manager_status: row.role === "admin" ? deps.team.getManagerStatus(row.team.team_id) : "idle",
    utc_offset: row.team.utc_offset,
    language: row.team.language ?? "en",
    role: row.role,
    members: row.team.members.map((member) => ({
      ...member,
      online: deps.event.isOnline(member.user_id),
      avatar_status: member.user_id === actor.user_id ? deps.team.getAvatarStatus(row.team.team_id, member.user_id) : "idle",
    })),
    invites,
    former_members: row.team.former_members,
    project: { status: row.team.status, progress: await deps.project.progressCounts(row.team.team_id) },
    conversations: await Promise.all(row.conversations.map((conv) => presentConversation(deps, actor, conv))),
  };
}

function sendText(res: ServerResponse, status: number, body: string, type: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extra,
  });
  res.end(body);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function downloadType(name: string): string {
  if (name.endsWith(".html")) return "text/html; charset=utf-8";
  if (name.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (name.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (name.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

function usedInvitePage(admin: boolean, version: string, downloadBase: string): string {
  const detail = admin
    ? "这个管理员邀请链接已经用过，不能再次认领。不要用同一个链接重试，请到服务器执行 crabteam-hub admin url <管理员名> 重新生成。"
    : "这个邀请链接或登录链接已经用过，不能再次加入。不要用同一个链接重试，请让管理员在成员管理里生成新的邀请链接或登录链接。";
  const links = ["SKILL.md", `crabteam-client-${version}.js`, `webui-${version}.html`]
    .map((name) => `${downloadBase}/${name}`)
    .map((href) => `<li><a href="${escapeHtml(href)}">${escapeHtml(href)}</a></li>`)
    .join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>链接已失效</title></head><body><h1>链接已失效</h1><p>${escapeHtml(detail)}</p><p>最新版本：<code>${escapeHtml(version)}</code></p><p>更新 crabteam 时下载：</p><ul>${links}</ul></body></html>`;
}

async function servePublic(req: IncomingMessage, res: ServerResponse, deps: ApiDeps, pathname: string): Promise<boolean> {
  if (req.method !== "GET") return false;
  const link = /^\/(invite|admin)\/([^/]+)(?:\/[^/]*)?$/.exec(pathname);
  if (link) {
    const isAdmin = link[1] === "admin";
    let code = link[2];
    try {
      code = decodeURIComponent(code);
    } catch {
      throw Errors.notFound();
    }
    const config = await deps.store.readHubConfig();
    const version = await deps.store.clientVersion();
    const downloadBase = `${config.public_url}/download`;
    let title: string;
    let pageUrl: string;
    let joinPath: string;
    let displayName: string;
    let kindNote: string;
    let retryNote: string;
    if (isAdmin) {
      let peeked: { display_name: string; user_id: string };
      try {
        peeked = await deps.auth.peekAdmin(code);
      } catch (err) {
        if (err instanceof HubError && err.code === "code_used") {
          sendText(res, 200, usedInvitePage(true, version, downloadBase), "text/html; charset=utf-8");
          return true;
        }
        throw err;
      }
      title = "认领 crabteam 管理员";
      pageUrl = inviteUrl(config.public_url, "admin", code);
      joinPath = "/ui/bind";
      displayName = peeked.display_name;
      kindNote = "这是管理员邀请链接。使用后会认领该 hub 的管理员身份。";
      retryNote = "这个链接只能使用一次。认领失败后不要用同一个链接重试，请让用户在服务器执行 crabteam-hub admin url <管理员名> 重新生成。";
    } else {
      let peeked: { kind: "invite" | "login"; team_id: string; display_name: string };
      try {
        peeked = await deps.auth.peekInvite(code);
      } catch (err) {
        if (err instanceof HubError && err.code === "code_used") {
          sendText(res, 200, usedInvitePage(false, version, downloadBase), "text/html; charset=utf-8");
          return true;
        }
        throw err;
      }
      const team = await deps.team.getTeam(peeked.team_id);
      const teamNote = team ? `（所属 team：${team.name}）` : "";
      title = "加入 crabteam";
      pageUrl = inviteUrl(config.public_url, "invite", code);
      joinPath = "/ui/join";
      displayName = peeked.display_name;
      kindNote = peeked.kind === "login"
        ? `这是登录链接${teamNote}。使用后，这名成员在其它设备上的登录会退出，avatar 会关闭。`
        : `这是邀请链接${teamNote}。使用后会创建这名成员在该 team 的账号。`;
      retryNote = "这个链接只能使用一次。加入失败后不要用同一个链接重试，请让管理员生成新的邀请链接或登录链接。";
    }
    const hubMode = config.mode === "cloud" ? "cloud（云侧托管运行 Agent）" : "edge（端侧本机运行 Agent）";
    const modeStep = config.mode === "cloud"
      ? "当前 Hub 为 cloud 模式，Manager 与 Avatar 由服务器托管运行，严禁调用 /agent/cli 或其它 /agent/* 接口。创建或加入团队时 Client 会自动创建本地默认工作目录并开启对应 Agent，请提示用户打开 http://127.0.0.1:18002（可在「设置」中按需更换工作目录），保持本机 Client 进程在线即可。"
      : "当前 Hub 为 edge 模式。若你的运行环境支持通过单条 CLI 命令将唤醒载荷投递至固定会话，请按 SKILL.md 主动调用 POST /agent/cli 为该团队完成命令登记，随后提示用户打开 http://127.0.0.1:18002 确认工作目录并开启开关。";
    const html = (await deps.store.readAsset("invite.html"))
      .replaceAll("{{TITLE}}", escapeHtml(title))
      .replaceAll("{{HUB_NAME}}", escapeHtml(config.name))
      .replaceAll("{{HUB_MODE}}", escapeHtml(hubMode))
      .replaceAll("{{INVITE_URL}}", escapeHtml(pageUrl))
      .replaceAll("{{JOIN_PATH}}", escapeHtml(joinPath))
      .replaceAll("{{DOWNLOAD_BASE}}", escapeHtml(downloadBase))
      .replaceAll("{{VERSION}}", escapeHtml(version))
      .replaceAll("{{DISPLAY_NAME}}", escapeHtml(displayName))
      .replaceAll("{{KIND_NOTE}}", escapeHtml(kindNote))
      .replaceAll("{{RETRY_NOTE}}", escapeHtml(retryNote))
      .replaceAll("{{MODE_STEP}}", escapeHtml(modeStep));
    sendText(res, 200, html, "text/html; charset=utf-8");
    return true;
  }
  const download = /^\/download\/([^/]+)$/.exec(pathname);
  if (download) {
    let name = download[1];
    try {
      name = decodeURIComponent(name);
    } catch {
      throw Errors.notFound();
    }
    if (name === "." || name === ".." || !/^[A-Za-z0-9._-]+$/.test(name)) throw Errors.notFound();
    let body: string;
    try {
      body = await deps.store.readAsset(`download/${name}`);
    } catch (err) {
      const missing = err instanceof Error && err.message === "非法路径";
      const enoent = Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
      if (missing || enoent) throw Errors.notFound();
      throw err;
    }
    sendText(res, 200, body, downloadType(name), {
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    return true;
  }
  return false;
}

async function route(req: IncomingMessage, res: ServerResponse, deps: ApiDeps): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const { pathname } = url;
  if (await servePublic(req, res, deps, pathname)) return;
  if (pathname === "/v1/bind" && req.method === "POST") {
    const parsed = BindRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, await deps.auth.redeemBindCode(parsed.data.code));
    return;
  }
  if (pathname === "/v1/join" && req.method === "POST") {
    const parsed = JoinRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const peeked = await deps.auth.peekInvite(parsed.data.code);
    const config = await deps.store.readHubConfig();
    const hub = { hub_id: config.hub_id, name: config.name, public_url: config.public_url, mode: config.mode };
    if (peeked.kind === "login") {
      if (!peeked.user_id) throw Errors.codeUsed("登录链接已使用");
      await deps.team.assertMember(peeked.team_id, peeked.user_id);
      const joined = await deps.auth.redeemLoginCode(parsed.data.code);
      await deps.team.setAgentEnabled({
        user_id: joined.user.user_id,
        display_name: joined.user.display_name,
        is_admin: joined.user.is_admin,
        team_id: joined.team_id,
      }, joined.team_id, false);
      send(res, 200, { ...joined, hub, relogin: true });
      return;
    }
    await deps.team.ensureMemberName(peeked.team_id, parseName(peeked.display_name));
    const joined = await deps.auth.redeemInviteCode(parsed.data.code);
    await deps.team.addMember(joined.team_id, joined.user);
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
    const teams = await deps.team.listFor(identity);
    const presented = await Promise.all(teams.map(async (row) => {
      try {
        return await presentTeam(deps, config, identity, row.team.team_id);
      } catch (err) {
        if (err instanceof HubError && err.code === "not_found") return null;
        throw err;
      }
    }));
    send(res, 200, {
      hub: { hub_id: config.hub_id, name: config.name, public_url: config.public_url, mode: config.mode },
      user: { user_id: identity.user_id, display_name: identity.display_name, is_admin: identity.is_admin },
      teams: presented.filter((item): item is NonNullable<typeof item> => item !== null),
    });
    return;
  }
  if (pathname === "/v1/teams" && req.method === "POST") {
    const parsed = CreateTeamRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) {
      const hasZoneErr = parsed.error.issues.some((item) => item.path[0] === "utc_offset");
      const hasLangErr = parsed.error.issues.some((item) => item.path[0] === "language");
      throw Errors.invalidRequest(hasZoneErr ? "时区无效" : hasLangErr ? "语言无效" : "请求体无效");
    }
    const created = await deps.team.createTeam(
      identity,
      parseName(parsed.data.name),
      parsed.data.utc_offset,
      parsed.data.language ?? "en",
    );
    send(res, 200, await presentTeam(deps, config, identity, created.team_id));
    return;
  }
  const teamItem = /^\/v1\/teams\/([^/]+)$/.exec(pathname);
  if (teamItem && req.method === "DELETE") {
    const teamId = decodeURIComponent(teamItem[1]);
    await deps.team.deleteTeam(identity, teamId);
    send(res, 200, { team_id: teamId });
    return;
  }
  const conversationsOpen = /^\/v1\/teams\/([^/]+)\/conversations$/.exec(pathname);
  if (conversationsOpen && req.method === "POST") {
    const parsed = OpenConversationRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conv = await deps.team.openConversation(identity, decodeURIComponent(conversationsOpen[1]), parsed.data);
    send(res, 200, await presentConversation(deps, identity, conv));
    return;
  }
  const leave = /^\/v1\/teams\/([^/]+)\/leave$/.exec(pathname);
  if (leave && req.method === "POST") {
    const teamId = decodeURIComponent(leave[1]);
    await deps.team.leave(identity, teamId);
    send(res, 200, { team_id: teamId });
    return;
  }
  const memberItem = /^\/v1\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
  if (memberItem && req.method === "PATCH") {
    const parsed = InviteRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const teamId = decodeURIComponent(memberItem[1]);
    const displayName = await deps.team.renameMember(identity, teamId, decodeURIComponent(memberItem[2]), parseName(parsed.data.display_name));
    send(res, 200, { display_name: displayName });
    return;
  }
  if (memberItem && req.method === "DELETE") {
    const teamId = decodeURIComponent(memberItem[1]);
    await deps.team.removeMember(identity, teamId, decodeURIComponent(memberItem[2]));
    send(res, 200, { team_id: teamId });
    return;
  }
  const loginLink = /^\/v1\/teams\/([^/]+)\/members\/([^/]+)\/login-link$/.exec(pathname);
  if (loginLink && req.method === "POST") {
    const teamId = decodeURIComponent(loginLink[1]);
    await deps.team.assertAdmin(identity, teamId);
    const member = await deps.team.assertMember(teamId, decodeURIComponent(loginLink[2]));
    const code = await deps.auth.issueLoginCode(teamId, member.user_id, member.display_name);
    send(res, 200, { url: inviteUrl(config.public_url, "invite", code) });
    return;
  }
  const invites = /^\/v1\/teams\/([^/]+)\/invites$/.exec(pathname);
  if (invites && req.method === "POST") {
    const parsed = InviteRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const teamId = decodeURIComponent(invites[1]);
    const issued = await deps.team.createInvite(identity, teamId, parseName(parsed.data.display_name));
    send(res, 200, {
      invite_id: issued.invite_id,
      display_name: issued.display_name,
      created_at: formatLocal(issued.created_at, issued.utc_offset),
      url: inviteUrl(config.public_url, "invite", issued.code),
    });
    return;
  }
  const inviteItem = /^\/v1\/teams\/([^/]+)\/invites\/([^/]+)$/.exec(pathname);
  if (inviteItem && req.method === "DELETE") {
    const teamId = decodeURIComponent(inviteItem[1]);
    await deps.team.removeInvite(identity, teamId, decodeURIComponent(inviteItem[2]));
    send(res, 200, { team_id: teamId });
    return;
  }
  const read = /^\/v1\/conversations\/([^/]+)\/read$/.exec(pathname);
  if (read && req.method === "POST") {
    const parsed = ReadRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conversationId = decodeURIComponent(read[1]);
    const conv = await deps.team.getConversation(conversationId);
    if (!conv) throw Errors.notFound();
    if (!canRead(identity, conv)) throw Errors.forbidden();
    const last = await deps.message.lastSeq(conversationId);
    const seq = Math.min(parsed.data.seq, last);
    const stored = seq < 1 ? 0 : await deps.team.markRead(identity, conversationId, seq);
    send(res, 200, { conversation_id: conversationId, seq: stored });
    return;
  }
  const messages = /^\/v1\/conversations\/([^/]+)\/messages$/.exec(pathname);
  if (messages && req.method === "GET") {
    const limit = intParam(url, "limit", 50);
    if (limit < 1 || limit > 200) throw Errors.invalidRequest("limit 无效");
    const as = url.searchParams.get("as") ?? undefined;
    if (as && as !== "member" && as !== "manager" && as !== "avatar") throw Errors.invalidRequest("as 无效");
    const conversationId = decodeURIComponent(messages[1]);
    const listed = await deps.message.list(identity, conversationId, intParam(url, "since_seq", 0), limit, as);
    send(res, 200, outbound({ messages: listed }, await offsetOf(deps, teamIdFromConversation(conversationId))));
    return;
  }
  if (messages && req.method === "POST") {
    const parsed = SendMessageRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conversationId = decodeURIComponent(messages[1]);
    const stored = await deps.message.append(identity, conversationId, parsed.data);
    send(res, 200, outbound(stored, await offsetOf(deps, teamIdFromConversation(conversationId))));
    return;
  }
  const cardAnswer = /^\/v1\/conversations\/([^/]+)\/cards\/([^/]+)\/answer$/.exec(pathname);
  if (cardAnswer && req.method === "POST") {
    const parsed = AnswerCardRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const conversationId = decodeURIComponent(cardAnswer[1]);
    const stored = await deps.message.answerCard(
      identity,
      conversationId,
      decodeURIComponent(cardAnswer[2]),
      parsed.data.answers,
    );
    send(res, 200, outbound(stored, await offsetOf(deps, teamIdFromConversation(conversationId))));
    return;
  }
  const managerPending = /^\/v1\/teams\/([^/]+)\/manager\/pending$/.exec(pathname);
  if (managerPending && req.method === "GET") {
    const teamId = decodeURIComponent(managerPending[1]);
    await deps.team.assertAdmin(identity, teamId);
    const [messages, delivery, todoBriefs] = await Promise.all([
      deps.message.pending(teamId),
      deps.message.delivery(teamId),
      deps.project.pendingBriefs(teamId, identity.user_id),
    ]);
    send(res, 200, outbound({ messages, last_time_wake_at: delivery.last_time_wake_at, todo_briefs: todoBriefs }, await offsetOf(deps, teamId)));
    return;
  }
  const managerAck = /^\/v1\/teams\/([^/]+)\/manager\/ack$/.exec(pathname);
  if (managerAck && req.method === "POST") {
    const teamId = decodeURIComponent(managerAck[1]);
    await deps.team.assertAdmin(identity, teamId);
    const off = await offsetOf(deps, teamId);
    const parsed = AckRequestSchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const saved = await deps.message.ack(teamId, parsed.data);
    if (parsed.data.briefs) await deps.project.ackBriefs(teamId, identity.user_id, parsed.data.briefs);
    send(res, 200, outbound(saved, off));
    return;
  }
  const avatarPending = /^\/v1\/teams\/([^/]+)\/avatar\/pending$/.exec(pathname);
  if (avatarPending && req.method === "GET") {
    const teamId = decodeURIComponent(avatarPending[1]);
    if (identity.team_id && identity.team_id !== teamId) throw Errors.forbidden();
    await deps.team.assertMember(teamId, identity.user_id);
    const [todoBriefs, conversations, off] = await Promise.all([
      deps.project.pendingBriefs(teamId, identity.user_id),
      deps.team.listConversations(teamId),
      offsetOf(deps, teamId),
    ]);
    send(res, 200, outbound({
      todo_briefs: todoBriefs,
      self_conversation_id: selfAvatarConversation(conversations, identity.user_id)?.conversation_id ?? "",
      manager_dm_id: memberManagerDm(conversations, identity.user_id)?.conversation_id ?? "",
    }, off));
    return;
  }
  const avatarAck = /^\/v1\/teams\/([^/]+)\/avatar\/ack$/.exec(pathname);
  if (avatarAck && req.method === "POST") {
    const teamId = decodeURIComponent(avatarAck[1]);
    if (identity.team_id && identity.team_id !== teamId) throw Errors.forbidden();
    await deps.team.assertMember(teamId, identity.user_id);
    const parsed = AvatarAckRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    await deps.project.ackBriefs(teamId, identity.user_id, parsed.data.briefs);
    send(res, 200, { ok: true });
    return;
  }
  const planVersion = /^\/v1\/teams\/([^/]+)\/plan\/v\/(\d+)$/.exec(pathname);
  if (planVersion && req.method === "GET") {
    const teamId = decodeURIComponent(planVersion[1]);
    const plan = await deps.project.getPlanVersion(identity, teamId, Number(planVersion[2]));
    send(res, 200, outbound(plan, await offsetOf(deps, teamId)));
    return;
  }
  const planConfirm = /^\/v1\/teams\/([^/]+)\/plan\/drafts\/([^/]+)\/confirm$/.exec(pathname);
  if (planConfirm && req.method === "POST") {
    const teamId = decodeURIComponent(planConfirm[1]);
    const official = await deps.project.confirmDraft(identity, teamId, decodeURIComponent(planConfirm[2]));
    send(res, 200, outbound(official, await offsetOf(deps, teamId)));
    return;
  }
  const planDrafts = /^\/v1\/teams\/([^/]+)\/plan\/drafts$/.exec(pathname);
  if (planDrafts && req.method === "POST") {
    const teamId = decodeURIComponent(planDrafts[1]);
    const off = await offsetOf(deps, teamId);
    const parsed = PlanBodySchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, outbound(await deps.project.submitDraft(identity, teamId, parsed.data), off));
    return;
  }
  const progressPut = /^\/v1\/teams\/([^/]+)\/progress$/.exec(pathname);
  if (progressPut && req.method === "PUT") {
    const teamId = decodeURIComponent(progressPut[1]);
    const off = await offsetOf(deps, teamId);
    const parsed = PutProgressRequestSchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `${issue.path.join(".")} ` : "";
      throw Errors.invalidRequest(issue ? `${where}${issue.message}` : "请求体无效");
    }
    send(res, 200, outbound(await deps.project.putProgress(identity, teamId, parsed.data), off));
    return;
  }
  const todoBrief = /^\/v1\/teams\/([^/]+)\/progress\/todos\/([^/]+)\/brief$/.exec(pathname);
  if (todoBrief && req.method === "POST") {
    const teamId = decodeURIComponent(todoBrief[1]);
    const saved = await deps.project.requestBrief(identity, teamId, decodeURIComponent(todoBrief[2]));
    send(res, 200, { ok: true, ...saved });
    return;
  }
  const todoPatch = /^\/v1\/teams\/([^/]+)\/progress\/todos\/([^/]+)$/.exec(pathname);
  if (todoPatch && req.method === "PATCH") {
    const teamId = decodeURIComponent(todoPatch[1]);
    const off = await offsetOf(deps, teamId);
    const parsed = PatchTodoRequestSchema.safeParse(inbound(await readJson(req), off));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, outbound(await deps.project.patchTodo(
      identity,
      teamId,
      decodeURIComponent(todoPatch[2]),
      parsed.data,
    ), off));
    return;
  }
  const milestoneStatus = /^\/v1\/teams\/([^/]+)\/milestones\/([^/]+)\/status$/.exec(pathname);
  if (milestoneStatus && req.method === "POST") {
    const parsed = MilestoneStatusRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const teamId = decodeURIComponent(milestoneStatus[1]);
    const stored = await deps.project.setMilestoneStatus(
      identity,
      teamId,
      decodeURIComponent(milestoneStatus[2]),
      parsed.data.status,
    );
    send(res, 200, outbound(stored, await offsetOf(deps, teamId)));
    return;
  }
  const agentTest = /^\/v1\/teams\/([^/]+)\/agent\/test$/.exec(pathname);
  if (agentTest && req.method === "POST") {
    if (!deps.agentlink) throw Errors.modeMismatch();
    const teamId = decodeURIComponent(agentTest[1]);
    const team = await deps.team.getTeam(teamId);
    if (!team) throw Errors.notFound();
    const self = team.members.find((item) => item.user_id === identity.user_id);
    if (!self) throw Errors.forbidden();
    let conversationId = "";
    if (identity.is_admin) {
      if (team.owner_id !== identity.user_id) throw Errors.forbidden();
      if (!team.manager_enabled) throw Errors.invalidRequest("manager 未开启");
      const result = await deps.agentlink.notifyTest(teamId, identity.user_id, "manager");
      if (result.ok === false) throw Errors.invalidRequest(typeof result.error === "string" ? result.error : "登记失败");
    } else {
      if (!self.avatar_enabled) throw Errors.invalidRequest("avatar 未开启");
      const conv = selfAvatarConversation(await deps.team.listConversations(teamId), identity.user_id);
      if (!conv) throw Errors.invalidRequest("还没有和自己 avatar 的会话");
      conversationId = conv.conversation_id;
      const result = await deps.agentlink.notifyTest(teamId, identity.user_id, "avatar", conversationId);
      if (result.ok === false) throw Errors.invalidRequest(typeof result.error === "string" ? result.error : "登记失败");
    }
    send(res, 200, { ok: true, ...(conversationId ? { conversation_id: conversationId } : {}) });
    return;
  }
  const agentStatus = /^\/v1\/teams\/([^/]+)\/agent\/status$/.exec(pathname);
  if (agentStatus && req.method === "POST") {
    if (deps.agentlink) throw Errors.modeMismatch();
    const parsed = AgentStatusReportSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    const teamId = decodeURIComponent(agentStatus[1]);
    const team = await deps.team.getTeam(teamId);
    if (!team) throw Errors.notFound();
    if (identity.team_id && identity.team_id !== teamId) throw Errors.forbidden();
    const self = team.members.find((item) => item.user_id === identity.user_id);
    if (!self) throw Errors.forbidden();
    if (identity.is_admin && team.owner_id !== identity.user_id) throw Errors.forbidden();
    await deps.team.reportAgentStatus({
      team_id: teamId,
      agent_type: identity.is_admin ? "manager" : "avatar",
      owner_id: identity.user_id,
      status: parsed.data.status,
    });
    send(res, 200, { ok: true });
    return;
  }
  const agentEnabled = /^\/v1\/teams\/([^/]+)\/agent$/.exec(pathname);
  if (agentEnabled && req.method === "PUT") {
    const parsed = AgentEnabledRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, {
      team_id: decodeURIComponent(agentEnabled[1]),
      ...(await deps.team.setAgentEnabled(identity, decodeURIComponent(agentEnabled[1]), parsed.data.enabled)),
    });
    return;
  }
  const project = /^\/v1\/teams\/([^/]+)\/project$/.exec(pathname);
  if (project && req.method === "GET") {
    const teamId = decodeURIComponent(project[1]);
    send(res, 200, outbound(await deps.project.get(identity, teamId), await offsetOf(deps, teamId)));
    return;
  }
  const conversationFiles = /^\/v1\/conversations\/([^/]+)\/files$/.exec(pathname);
  if (conversationFiles && req.method === "POST") {
    const name = url.searchParams.get("name") ?? "";
    if (!name) throw Errors.invalidRequest("缺少文件名");
    send(res, 200, await deps.files.save(identity, decodeURIComponent(conversationFiles[1]), name, bodyChunks(req), queryAs(url)));
    return;
  }
  if (conversationFiles && req.method === "GET") {
    send(res, 200, { files: await deps.files.list(identity, decodeURIComponent(conversationFiles[1]), queryAs(url)) });
    return;
  }
  const staging = /^\/v1\/staging\/([^/]+)$/.exec(pathname);
  if (staging && req.method === "GET") {
    const fileId = decodeURIComponent(staging[1]);
    const as = queryAs(url);
    const expectedTeamId = url.searchParams.get("team_id") || undefined;
    if (url.searchParams.get("meta") === "1") {
      send(res, 200, await deps.files.info(identity, fileId, as, expectedTeamId));
      return;
    }
    const loaded = await deps.files.read(identity, fileId, as, expectedTeamId);
    sendBytes(res, loaded.body, loaded.ref.name);
    return;
  }
  const driveFile = /^\/v1\/teams\/([^/]+)\/drive\/file$/.exec(pathname);
  if (driveFile && req.method === "GET") {
    const loaded = await deps.files.readDrive(identity, decodeURIComponent(driveFile[1]), url.searchParams.get("path") ?? "");
    sendBytes(res, loaded.body, loaded.name);
    return;
  }
  const driveUpload = /^\/v1\/teams\/([^/]+)\/drive\/upload$/.exec(pathname);
  if (driveUpload && req.method === "POST") {
    const target = url.searchParams.get("path") ?? "";
    send(res, 200, await deps.files.uploadDrive(
      identity,
      decodeURIComponent(driveUpload[1]),
      target,
      bodyChunks(req),
      queryAs(url),
      url.searchParams.get("overwrite") === "1",
    ));
    return;
  }
  const driveCopy = /^\/v1\/teams\/([^/]+)\/drive\/copy$/.exec(pathname);
  if (driveCopy && req.method === "POST") {
    const parsed = DriveCopyRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, await deps.files.copyToFormal(identity, decodeURIComponent(driveCopy[1]), parsed.data.file_id, parsed.data.path));
    return;
  }
  const driveOps = /^\/v1\/teams\/([^/]+)\/drive\/ops$/.exec(pathname);
  if (driveOps && req.method === "POST") {
    const parsed = DriveOpsRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, await deps.files.operateDrive(identity, decodeURIComponent(driveOps[1]), parsed.data));
    return;
  }
  const drive = /^\/v1\/teams\/([^/]+)\/drive$/.exec(pathname);
  if (drive && req.method === "GET") {
    send(res, 200, await deps.files.listDrive(identity, decodeURIComponent(drive[1]), url.searchParams.get("path") ?? ""));
    return;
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
  if (pathname === "/v1/agent/calls" && req.method === "GET") {
    if (!deps.agentlink) throw Errors.modeMismatch();
    send(res, 200, { calls: deps.agentlink.claimCalls(identity) });
    return;
  }
  const callResult = /^\/v1\/agent\/calls\/([^/]+)\/result$/.exec(pathname);
  if (callResult && req.method === "POST") {
    if (!deps.agentlink) throw Errors.modeMismatch();
    const parsed = AgentCallResultSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    deps.agentlink.submitResult(identity, decodeURIComponent(callResult[1]), parsed.data);
    send(res, 200, { ok: true });
    return;
  }
  throw Errors.notFound();
}

export function createApi(deps: ApiDeps) {
  return createServer((req, res) => {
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
