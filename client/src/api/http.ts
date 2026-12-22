import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import { HubFailure } from "../errors.js";
import { type Wire, ClientState, ClientHost } from "../state/types.js";

export function decodePart(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw HubFailure(400, "invalid_request", "路径无效");
  }
}

export function asObject(value: unknown): Wire {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw HubFailure(400, "invalid_request", "请求体无效");
  return value as Wire;
}

export function stringList(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
    throw HubFailure(400, "invalid_request", `${name} 无效`);
  }
  return value;
}

export function intQuery(url: URL, name: string, fallback: number, max?: number) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || (max !== undefined && value > max)) {
    throw HubFailure(400, "invalid_request", `${name} 无效`);
  }
  return value;
}

export function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(HubFailure(413, "invalid_request", "请求体过大"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
  });
}

export async function readJson(req: http.IncomingMessage): Promise<Wire> {
  const buf = await readBody(req, 1_000_000);
  if (!buf.length) return {};
  const type = String(req.headers["content-type"] || "");
  if (!/^\s*application\/json(?:\s*;|$)/i.test(type)) {
    throw HubFailure(415, "invalid_request", "请求体需要 application/json");
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw HubFailure(400, "invalid_request", "请求体不是 JSON");
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: Wire, close = false) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    "cache-control": "no-store",
    ...(close ? { connection: "close" } : {}),
  });
  res.end(raw);
  return true;
}

export function drainIncomplete(req: http.IncomingMessage) {
  if (req.complete) return false;
  req.resume();
  const timer = setTimeout(() => req.destroy(), 2000);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once("end", clear);
  req.once("close", clear);
  return true;
}

export function emit(ctx: ClientState, event: string, data: Wire) {
  const payload = `event: ${event}\ndata: ${JSON.stringify({ ...data, hub_id: ctx.hubId })}\n\n`;
  for (const res of ctx.host.streams) {
    try {
      res.write(payload);
    } catch {
      ctx.host.streams.delete(res);
    }
  }
}

export function serveSse(ctx: ClientHost, req: http.IncomingMessage, res: http.ServerResponse) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(": ok\n\n");
  ctx.streams.add(res);
  req.on("close", () => ctx.streams.delete(res));
}

export function webuiFileName() {
  return path.basename(__filename).replace("crabteam-client", "webui").replace(/\.js$/, ".html");
}

export async function serveWebui(res: http.ServerResponse) {
  const name = webuiFileName();
  let html;
  try {
    html = await fs.readFile(path.join(__dirname, name));
  } catch {
    throw HubFailure(500, "internal", `缺少 ${name}`);
  }
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": html.length,
    "cache-control": "no-store",
  });
  res.end(html);
}

export function pipeUpstream(upstream: Response, res: http.ServerResponse) {
  const headers: Record<string,string> = {
    "content-type": upstream.headers.get("content-type") || "application/octet-stream",
    "cache-control": "no-store",
  };
  const disposition = upstream.headers.get("content-disposition");
  if (disposition) headers["content-disposition"] = disposition;
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  res.writeHead(upstream.status, headers);
  if (!upstream.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

export function isLoopbackHost(ctx: ClientHost, raw?: string) {
  if (typeof raw !== "string" || !raw) return false;
  const match = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(raw.trim());
  if (!match) return false;
  return !match[2] || Number(match[2]) === ctx.listenPort;
}

export function assertLocalRequest(ctx: ClientHost, req: http.IncomingMessage, pathName: string) {
  if (!isLoopbackHost(ctx, req.headers.host)) {
    throw HubFailure(403, "forbidden", "非法 Host");
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let parsed;
    try {
      parsed = new URL(String(origin));
    } catch {
      throw HubFailure(403, "forbidden", "非法 Origin");
    }
    if (parsed.protocol !== "http:" || !isLoopbackHost(ctx, parsed.host) || String(parsed.port || "80") !== String(ctx.listenPort)) {
      throw HubFailure(403, "forbidden", "非法 Origin");
    }
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && !(req.method === "GET" && pathName === "/")) {
    if (site !== "same-origin" && site !== "none") {
      throw HubFailure(403, "forbidden", "跨站请求被拒绝");
    }
  }
}
