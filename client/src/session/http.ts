import type { Tokens, HubMessage } from "../state/protocol.js";
import https from "node:https";
import http from "node:http";
import { Readable } from "node:stream";
import { HubFailure } from "../errors.js";
import { mustAccount, findProject, credKey } from "../state/session.js";
import { save } from "../state/storage.js";
import { type Wire, type Account, type Credential, type RequestOptions, ClientState } from "../state/types.js";
import { forgetAccount, forgetAdmin } from "./remove.js";

export function joinUrl(base: string, target: string) {
  return `${String(base).replace(/\/$/, "")}${target}`;
}

export async function readJsonResponse(res: Response): Promise<Wire & { message?: string; reason?: string; code?: string } & Partial<Tokens>> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { code: "invalid_response", message: text.slice(0, 200) };
  }
}

export async function uploadRequest(url: string, opts: RequestOptions, headers: Record<string, string>, signal: AbortSignal) {
  const transport = new URL(url).protocol === "https:" ? https : http;
  headers["content-type"] = "application/octet-stream";
  const size = opts.stream ? opts.stream.headers["content-length"] : Buffer.isBuffer(opts.buffer) ? opts.buffer.length : opts.buffer?.size;
  if (size != null) headers["content-length"] = String(size);
  const reply = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const upstream = transport.request(url, { method: "POST", headers, signal }, resolve);
    upstream.on("error", reject);
    if (Buffer.isBuffer(opts.buffer)) {
      upstream.end(opts.buffer);
      return;
    }
    // Node 22 的 fetch 转发异步迭代器时可能保留整份附件，用 pipe 传递背压。
    const source = opts.stream || Readable.fromWeb(opts.buffer!.stream() as import("node:stream/web").ReadableStream);
    source.once("error", err => upstream.destroy(err));
    upstream.once("close", () => {
      source.unpipe(upstream);
      if (!opts.stream) source.destroy();
    });
    source.pipe(upstream);
  });
  const status = reply.statusCode ?? 502;
  const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(reply);
  return new Response(body as ReadableStream | null, { status });
}

export async function request(session: Credential | null, opts: RequestOptions) {
  const project = session && "account" in session ? session.account : session;
  const headers: Record<string, string> = {};
  if (!opts.anonymous && project && project.access_token) headers.authorization = `Bearer ${project.access_token}`;
  const base = opts.baseUrl || (project && project.public_url);
  if (!base) throw HubFailure(500, "internal", "缺少 hub 地址");
  const url = joinUrl(base, opts.path);
  const signal = opts.signal || AbortSignal.timeout(opts.timeoutMs || 20000);
  if (opts.stream || opts.buffer) return uploadRequest(url, opts, headers, signal);
  let body;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  return fetch(url, { method: opts.method || "GET", headers, body, signal });
}

export function accountOf(cred: Credential) {
  return "account" in cred ? cred.account : cred;
}

export function isLiveCred(ctx: ClientState, cred: Credential, accessToken?: string | undefined) {
  if (!cred) return false;
  const cur = cred.kind === "admin" ? ctx.admin
    : "account" in cred ? findProject(ctx, cred.project_id) : ctx.accounts.find(a => a.team_id === cred.team_id);
  return Boolean(cur && cur === cred && (!accessToken || accountOf(cur).access_token === accessToken));
}

export function dropCred(ctx: ClientState, cred: Credential, reason: string | undefined, accessToken?: string | undefined) {
  if (!isLiveCred(ctx, cred, accessToken)) return Promise.resolve();
  if (cred.kind === "admin") return forgetAdmin(ctx, cred.hub_id, reason || "admin_rebind");
  return forgetAccount(ctx, mustAccount(ctx, cred.team_id), reason || "member_removed");
}

export function refresh(ctx: ClientState, cred: Credential): Promise<void> {
  if ("account" in cred) return refresh(ctx, cred.account);
  const key = credKey(cred);
  const existing = ctx.refreshing.get(key);
  if (existing) return existing;
  const usedToken = cred.access_token;
  const job = (async () => {
    const res = await request(cred, {
      method: "POST",
      path: "/v1/token/refresh",
      body: { refresh_token: cred.refresh_token },
      anonymous: true,
    });
    const parsed = await readJsonResponse(res);
    if (!res.ok || !parsed.access_token || !parsed.refresh_token) {
      if (res.status === 401) await dropCred(ctx, cred, parsed.reason, usedToken);
      throw HubFailure(res.status || 500, parsed.code || "http_error", parsed.message || "刷新失败");
    }
    if (isLiveCred(ctx, cred, usedToken)) {
      cred.access_token = parsed.access_token;
      cred.refresh_token = parsed.refresh_token;
      await save(ctx);
    }
  })();
  ctx.refreshing.set(key, job);
  return job.finally(() => {
    if (ctx.refreshing.get(key) === job) ctx.refreshing.delete(key);
  });
}

export async function renewForRetry(ctx: ClientState, cred: Credential, usedToken: string, code?: string) {
  if (!isLiveCred(ctx, cred)) return false;
  // 刷新会清掉过期的 access token，并发请求可能只收到 unauthorized。
  if (code === "unauthorized") {
    const job = ctx.refreshing.get(credKey(cred));
    if (job) await job;
  } else if (code === "token_expired") {
    if (accountOf(cred).access_token === usedToken) await refresh(ctx, cred);
  } else return false;
  return isLiveCred(ctx, cred) && accountOf(cred).access_token !== usedToken;
}

export async function hubJson<T = Wire>(ctx: ClientState, cred: Credential | null, opts: RequestOptions, retry = true): Promise<T> {
  const usedToken = cred ? accountOf(cred).access_token : "";
  const res = await request(cred, opts);
  const parsed = await readJsonResponse(res);
  if (res.status === 401 && retry && cred && await renewForRetry(ctx, cred, usedToken, parsed.code)) {
    // 入站文件流只能消费一次，刷新凭证后由浏览器从原文件重试。
    if (opts.stream) throw HubFailure(401, "token_expired", "上传凭证已刷新");
    return hubJson<T>(ctx, cred, opts, false);
  }
  if (res.status === 401 && parsed.code === "token_revoked" && cred) {
    await dropCred(ctx, cred, parsed.reason, usedToken);
    throw HubFailure(401, "token_revoked", parsed.message || "token 已吊销");
  }
  if (!res.ok) throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  return parsed as T;
}

export async function exchange<T>(session: Account | null, opts: RequestOptions): Promise<T> {
  const res = await request(session, opts);
  const parsed = await readJsonResponse(res);
  if (!res.ok) throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  return parsed as T;
}

export async function hubRaw(ctx: ClientState, cred: Credential, opts: RequestOptions, retry = true): Promise<Response> {
  const usedToken = cred ? accountOf(cred).access_token : "";
  const res = await request(cred, opts);
  if (res.status === 401 && retry && cred) {
    const parsed = await readJsonResponse(res);
    if (await renewForRetry(ctx, cred, usedToken, parsed.code)) {
      return hubRaw(ctx, cred, opts, false);
    }
    if (parsed.code === "token_revoked") {
      await dropCred(ctx, cred, parsed.reason, usedToken);
      throw HubFailure(401, "token_revoked", parsed.message || "token 已吊销");
    }
    throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  }
  if (!res.ok) {
    const parsed = await readJsonResponse(res);
    throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  }
  return res;
}

export async function listAll(ctx: ClientState, project: Credential, conversationId: string, since: number, as?: string) {
  const all = [];
  let cursor = since;
  for (;;) {
    const page = await hubMessages(ctx, project, conversationId, cursor, 200, as);
    const messages = page.messages || [];
    all.push(...messages);
    const next = messages[messages.length - 1] && messages[messages.length - 1].seq;
    if (messages.length < 200 || !next || next <= cursor) return all;
    cursor = next;
  }
}

export function hubMessages(ctx: ClientState, project: Credential, conversationId: string, since: number, limit: number, as?: string) {
  const query = `since_seq=${since}&limit=${limit}${as ? `&as=${as}` : ""}`;
  return hubJson<{ messages: HubMessage[] }>(ctx, project, {
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/messages?${query}`,
  });
}

export async function putAgentEnabled(ctx: ClientState, cred: Credential, projectId: string, enabled: boolean) {
  return hubJson(ctx, cred, {
    method: "PUT",
    path: `/v1/projects/${encodeURIComponent(projectId)}/agent`,
    body: { enabled: Boolean(enabled) },
  });
}
