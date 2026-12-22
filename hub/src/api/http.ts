import { pipeline } from "node:stream/promises";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { fromLocalDeep, toLocalDeep } from "../../../shared/time.js";
import { Errors } from "../shared/errors.js";
import { type ApiDeps } from "./context.js";

const BODY_LIMIT = 1_000_000;

export function send(res: ServerResponse, status: number, body: unknown, close = false): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    ...(close ? { connection: "close" } : {}),
  });
  res.end(raw);
}

// 请求体未读完就提前返回错误时，若保持 keep-alive 会把残余字节当作下一条 HTTP 请求解析导致连接池中毒，若直接 destroy 则会触发 TCP RST 吞掉 4xx 响应
export function drainIncomplete(req: IncomingMessage): boolean {
  if (req.complete) return false;
  req.resume();
  const timer = setTimeout(() => req.destroy(), 2_000);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once("end", clear);
  req.once("close", clear);
  return true;
}

export async function sendBytes(res: ServerResponse, { stream, size, name }: { stream: NodeJS.ReadableStream; size: number; name: string }) {
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": size,
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  await pipeline(stream, res);
}

export async function* bodyChunks(req: IncomingMessage, progress?: (received: number) => void): AsyncGenerator<Buffer> {
  let received = 0;
  let last = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += chunk.length;
    if (progress && Date.now() - last >= 250) {
      last = Date.now();
      progress(received);
    }
  }
  progress?.(received);
}

export function projectIdFromConversation(conversationId: string): string {
  const index = conversationId.lastIndexOf(".");
  if (index <= 0) throw Errors.notFound();
  return conversationId.slice(0, index);
}

export async function offsetOf(deps: ApiDeps, projectId: string): Promise<number> {
  const project = await deps.project.getProject(projectId);
  if (!project) throw Errors.notFound();
  return project.utc_offset;
}

export function inbound(body: unknown, off: number): unknown {
  try {
    return fromLocalDeep(body, off);
  } catch (err) {
    throw Errors.invalidRequest(err instanceof Error ? err.message : "时间无效");
  }
}

export function outbound(body: unknown, off: number): unknown {
  return toLocalDeep(body, off);
}

export function queryAs(url: URL): string | undefined {
  const as = url.searchParams.get("as") ?? undefined;
  if (as && as !== "member" && as !== "manager" && as !== "avatar") throw Errors.invalidRequest("as 无效");
  return as;
}

export function readBody(req: IncomingMessage): Promise<string> {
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

export async function readJson(req: IncomingMessage): Promise<unknown> {
  const text = await readBody(req);
  try {
    return JSON.parse(text);
  } catch {
    throw Errors.invalidRequest("请求体不是 JSON");
  }
}

export function bearer(req: IncomingMessage): string {
  const header = req.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/.exec(header) : null;
  if (!match?.[1]) throw Errors.unauthorized();
  return match[1];
}

export function intParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw Errors.invalidRequest(`${name} 无效`);
  return value;
}
