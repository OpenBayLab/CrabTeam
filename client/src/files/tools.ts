import type { AgentArgs } from "../state/protocol.js";
import path from "node:path";
import { emit } from "../api/http.js";
import { HubFailure } from "../errors.js";
import { type Credential, type Location, type Driver, ClientState } from "../state/types.js";
import { AGENT_ROOT, PRIVATE_ROOT, PUBLIC_ROOT, toLocal, globToRegExp, globMatch, splitRoot, joinAgent } from "../workspace/paths.js";
import { workdirOf, assertZone, openFs } from "./drivers.js";

export async function walkZone(drv: Driver, rel: string, onFile: (rel: string) => Promise<void>) {
  const entries = await drv.list(rel);
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.kind === "dir") await walkZone(drv, child, onFile);
    else await onFile(child);
  }
}

export async function transferFile(fsys: Record<string, Driver>, src: Location, dst: Location) {
  const from = fsys[src.root];
  const info = await from.stat(src.rel);
  if (!info) throw HubFailure(404, "not_found", "没有这个路径");
  if (info.kind === "dir") throw HubFailure(400, "invalid_request", "不是文件");
  if (src.root === PRIVATE_ROOT && dst.root === PUBLIC_ROOT && from.fileId) {
    await fsys[PUBLIC_ROOT].copyFromStaging!(await from.fileId(src.rel), dst.rel);
    return;
  }
  const buf = await from.read(src.rel);
  await fsys[dst.root].write(dst.rel, buf, { overwrite: false });
}

export async function runFileTool(ctx: ClientState, cred: Credential, projectId: string, tool: string, args: AgentArgs) {
  const workdir = workdirOf(ctx, cred, projectId);
  const resolvedWorkdir = workdir ? path.resolve(workdir) : "";
  const localMeta = (loc: Location, shown: string) => {
    if (!resolvedWorkdir) return {};
    if (loc.root === AGENT_ROOT) return { local_workdir: resolvedWorkdir, local_path: toLocal(resolvedWorkdir, shown) };
    return { local_workdir: resolvedWorkdir };
  };
  const fsys = openFs(ctx, cred, projectId);
  const at = (value = "") => {
    const loc = splitRoot(value);
    return { loc, drv: fsys[loc.root], shown: joinAgent(loc.root, loc.rel) };
  };
  if (tool === "Read") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "r");
    const text = (await hit.drv.read(hit.loc.rel)).toString("utf8");
    const lines = text.split("\n");
    const offset = typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 1;
    const limit = typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : lines.length;
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown, content: lines.slice(offset - 1, offset - 1 + limit).join("\n") };
  }
  if (tool === "Write") {
    if (typeof args.content !== "string") throw HubFailure(400, "invalid_request", "缺少内容");
    const hit = at(args.path);
    assertZone(cred, hit.loc, "w");
    await hit.drv.write(hit.loc.rel, Buffer.from(args.content), { overwrite: true });
    if (hit.loc.root === AGENT_ROOT && hit.loc.rel.toLowerCase().startsWith("tasks/")) emit(ctx, "state", {});
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown };
  }
  if (tool === "Edit") {
    if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
      throw HubFailure(400, "invalid_request", "缺少替换内容");
    }
    const hit = at(args.path);
    assertZone(cred, hit.loc, "w");
    const text = (await hit.drv.read(hit.loc.rel)).toString("utf8");
    const parts = text.split(args.old_string);
    if (parts.length !== 2) throw HubFailure(400, "invalid_request", "old_string 必须唯一匹配");
    await hit.drv.write(hit.loc.rel, Buffer.from(parts.join(args.new_string)), { overwrite: true });
    if (hit.loc.root === AGENT_ROOT && hit.loc.rel.toLowerCase().startsWith("tasks/")) emit(ctx, "state", {});
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown };
  }
  if (tool === "LS") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "r");
    const entries = await hit.drv.list(hit.loc.rel);
    return { ...localMeta(hit.loc, hit.shown), entries: entries.map((entry) => ({ name: entry.name, type: entry.kind === "dir" ? "dir" : "file" })) };
  }
  if (tool === "Mkdir" || tool === "Rm") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "w");
    if (!hit.loc.rel) throw HubFailure(400, "invalid_request", "路径无效");
    if (tool === "Mkdir") await hit.drv.mkdir(hit.loc.rel);
    else await hit.drv.remove(hit.loc.rel);
    if (hit.loc.root === AGENT_ROOT && hit.loc.rel.toLowerCase().startsWith("tasks/")) emit(ctx, "state", {});
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown };
  }
  if (tool === "Mv" || tool === "Cp") {
    const src = at(args.src);
    const dst = at(args.dst);
    assertZone(cred, src.loc, tool === "Mv" ? "w" : "r");
    assertZone(cred, dst.loc, "w");
    if (!src.loc.rel || !dst.loc.rel) throw HubFailure(400, "invalid_request", "路径无效");
    if (tool === "Mv" && src.loc.root === dst.loc.root) await src.drv.move(src.loc.rel, dst.loc.rel);
    else {
      await transferFile(fsys, src.loc, dst.loc);
      if (tool === "Mv") await src.drv.remove(src.loc.rel);
    }
    if ((src.loc.root === AGENT_ROOT && src.loc.rel.toLowerCase().startsWith("tasks/"))
      || (dst.loc.root === AGENT_ROOT && dst.loc.rel.toLowerCase().startsWith("tasks/"))) {
      emit(ctx, "state", {});
    }
    return { ...localMeta(dst.loc, dst.shown), path: dst.shown };
  }
  if (tool === "Glob" || tool === "Grep") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "r");
    if (typeof args.pattern !== "string" || !args.pattern) throw HubFailure(400, "invalid_request", "缺少 pattern");
    if (tool === "Glob") {
      const pattern = args.pattern;
      const files: string[] = [];
      await walkZone(hit.drv, hit.loc.rel, async (rel) => {
        const shown = joinAgent(hit.loc.root, rel);
        const sub = hit.loc.rel && rel.startsWith(`${hit.loc.rel}/`) ? rel.slice(hit.loc.rel.length + 1) : rel;
        if (globMatch(sub, pattern) || globMatch(rel, pattern) || globMatch(rel.split("/").pop()!, pattern)) files.push(shown);
      });
      return { ...localMeta(hit.loc, hit.shown), files };
    }
    let re;
    try {
      re = new RegExp(args.pattern);
    } catch {
      throw HubFailure(400, "invalid_request", "pattern 无效");
    }
    const filter = typeof args.glob === "string" && args.glob ? globToRegExp(args.glob) : null;
    const matches: {path: string; line: number; text: string}[] = [];
    await walkZone(hit.drv, hit.loc.rel, async (rel) => {
      const base = rel.split("/").pop()!;
      if (filter && !filter.test(base)) return;
      let buf;
      try {
        buf = await hit.drv.read(rel);
      } catch {
        return;
      }
      if (!buf || buf.length > 8 * 1024 * 1024 || buf.includes(0)) return;
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (re.test(lines[i])) matches.push({ path: joinAgent(hit.loc.root, rel), line: i + 1, text: lines[i] });
      }
    });
    return { ...localMeta(hit.loc, hit.shown), matches };
  }
  throw HubFailure(400, "invalid_request", `未知工具 ${tool}`);
}

export async function readAgentAttachment(ctx: ClientState, cred: Credential, projectId: string, agentPath: string) {
  const loc = splitRoot(agentPath);
  assertZone(cred, loc, "r");
  const driver = openFs(ctx, cred, projectId)[loc.root];
  const buf = loc.root === AGENT_ROOT ? await driver.attachment!(loc.rel) : await driver.read(loc.rel);
  const name = loc.rel.split("/").pop()!;
  if (!name) throw HubFailure(400, "invalid_request", "不是文件");
  return { name: fileNameOf(name), buf };
}

export function fileNameOf(value: string) {
  const name = path.basename(String(value || ""));
  if (!name || name === "." || name === ".." || name.includes("\0")) throw HubFailure(400, "invalid_request", "文件名无效");
  return name;
}
