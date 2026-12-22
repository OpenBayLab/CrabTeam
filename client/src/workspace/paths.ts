import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { HubFailure, failure } from "../errors.js";
import { type PathOptions, type Location } from "../state/types.js";

export const AGENT_ROOT = "/crabteam-agent";
export const PRIVATE_ROOT = "/crabteam-private";
export const PUBLIC_ROOT = "/crabteam-public";
export const FILE_TOOLS = new Set(["Read", "Write", "Edit", "Glob", "Grep", "LS", "Mkdir", "Mv", "Rm", "Cp"]);

export function caseInsensitive(platform: string) {
  return platform === "win32" || platform === "darwin";
}

export function pathFor(platform: string) {
  return platform === "win32" ? path.win32 : path.posix;
}

export function trimSlash(value: string, sep: string) {
  if (value.length > 1 && (value.endsWith("/") || value.endsWith("\\") || value.endsWith(sep))) {
    return value.replace(/[/\\]+$/, "");
  }
  return value;
}

export function samePath(a: string, b: string, platform: string) {
  const sep = pathFor(platform).sep;
  const left = trimSlash(a, sep);
  const right = trimSlash(b, sep);
  return caseInsensitive(platform) ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function isInsidePath(child: string, parent: string, platform: string) {
  const pm = pathFor(platform);
  const root = trimSlash(parent, pm.sep);
  const full = trimSlash(child, pm.sep);
  if (samePath(full, root, platform)) return true;
  const prefix = root.endsWith(pm.sep) ? root : root + pm.sep;
  if (caseInsensitive(platform)) return full.toLowerCase().startsWith(prefix.toLowerCase());
  return full.startsWith(prefix);
}

export function realOrResolve(p: string, platform: string) {
  const pm = pathFor(platform);
  const resolved = pm.resolve(p);
  if (platform !== process.platform) return resolved;
  let current = resolved;
  const tail = [];
  let hops = 0;
  for (;;) {
    try {
      const real = fsSync.realpathSync(current);
      return tail.length ? pm.join(real, ...tail.reverse()) : real;
    } catch {
      // realpathSync 对悬空软链接同样抛 ENOENT，需先用 lstatSync 识别并展开链接目标以防绕过黑名单与目录重叠校验
      let st = null;
      try {
        st = fsSync.lstatSync(current);
      } catch {
        st = null;
      }
      if (st && st.isSymbolicLink()) {
        if (hops >= 32) throw HubFailure(400, "path_forbidden", "软链接层数过多");
        hops += 1;
        current = pm.resolve(pm.dirname(current), fsSync.readlinkSync(current));
        continue;
      }
      const parent = pm.dirname(current);
      if (parent === current) return resolved;
      tail.push(pm.basename(current));
      current = parent;
    }
  }
}

export function forbiddenDirs(platform: string, home: string, env: NodeJS.ProcessEnv) {
  const pm = pathFor(platform);
  const dirs = [];
  if (platform === "win32") {
    dirs.push(
      env.SYSTEMROOT || "C:\\Windows",
      env.WINDIR || env.SYSTEMROOT || "C:\\Windows",
      env.ProgramFiles || "C:\\Program Files",
      env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      env.ProgramData || "C:\\ProgramData",
      pm.join(env.SYSTEMROOT || "C:\\Windows", "System32"),
    );
  } else if (platform === "darwin") {
    dirs.push("/System", "/bin", "/sbin", "/usr", "/etc", "/var", "/private", "/Library", "/Applications", "/dev");
  } else {
    dirs.push("/bin", "/sbin", "/usr", "/etc", "/var", "/boot", "/dev", "/proc", "/sys", "/lib", "/lib64");
    if (!samePath(home, "/root", platform)) dirs.push("/root");
  }
  dirs.push(
    pm.join(home, ".ssh"),
    pm.join(home, ".gnupg"),
    pm.join(home, ".aws"),
    pm.join(home, ".kube"),
    pm.join(home, ".docker"),
    pm.join(home, ".config"),
    pm.join(home, ".local"),
    pm.join(home, ".claude"),
    pm.join(home, ".codex"),
    pm.join(home, ".cursor"),
    pm.join(home, ".gemini"),
  );
  if (platform === "darwin") dirs.push(pm.join(home, "Library"), pm.join(home, "Library", "Keychains"));
  if (platform === "win32") dirs.push(pm.join(home, "AppData"));
  return dirs;
}

export function isClientInternalDir(raw: string, opts?: PathOptions) {
  const platform = (opts && opts.platform) || process.platform;
  const pm = pathFor(platform);
  const target = realOrResolve(raw, platform);
  const scriptDir = realOrResolve((opts && opts.scriptDir) || __dirname, platform);
  const skillsDir = realOrResolve(pm.join(scriptDir, "skills"), platform);
  if (isInsidePath(scriptDir, target, platform)) return true;
  if (isInsidePath(target, skillsDir, platform) || isInsidePath(skillsDir, target, platform)) return true;
  const rawData = opts && opts.dataDir !== undefined ? opts.dataDir : "";
  if (rawData) {
    const clientData = realOrResolve(rawData, platform);
    const wsRoot = realOrResolve(pm.join(rawData, "workspaces"), platform);
    if (isInsidePath(clientData, target, platform)) return true;
    if (isInsidePath(target, clientData, platform)) {
      if (!isInsidePath(target, wsRoot, platform) || samePath(target, wsRoot, platform)) return true;
    }
  }
  return false;
}

export function isForbiddenDir(raw: string, opts?: PathOptions) {
  const platform = (opts && opts.platform) || process.platform;
  const pm = pathFor(platform);
  const home = realOrResolve((opts && opts.home) || os.homedir(), platform);
  const env = (opts && opts.env) || process.env;
  const resolved = realOrResolve(raw, platform);
  const root = pm.parse(resolved).root;
  if (samePath(resolved, root, platform) || samePath(resolved, home, platform)) return true;
  let cursor = home;
  for (;;) {
    const parent = pm.dirname(cursor);
    if (parent === cursor) break;
    if (samePath(resolved, parent, platform)) return true;
    cursor = parent;
  }
  for (const dir of forbiddenDirs(platform, home, env)) {
    if (isInsidePath(resolved, realOrResolve(dir, platform), platform)) return true;
  }
  return false;
}

export function agentRel(agentPath: string) {
  if (typeof agentPath !== "string" || !agentPath) throw HubFailure(400, "invalid_request", "缺少路径");
  if (agentPath.split("/").includes("..") || agentPath.includes("\\")) throw HubFailure(400, "path_forbidden", "路径无效");
  if (agentPath === AGENT_ROOT || agentPath === `${AGENT_ROOT}/`) return "";
  const prefix = `${AGENT_ROOT}/`;
  if (!agentPath.startsWith(prefix)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  return agentPath.slice(prefix.length);
}

export function toLocal(workdir: string, agentPath: string) {
  const rel = agentRel(agentPath);
  return rel ? path.resolve(workdir, ...rel.split("/")) : path.resolve(workdir);
}

export function toAgent(workdir: string, localPath: string) {
  const root = path.resolve(workdir);
  const full = path.resolve(localPath);
  const rel = path.relative(root, full);
  if (!rel) return `${AGENT_ROOT}/`;
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  return `${AGENT_ROOT}/${rel.split(path.sep).join("/")}`;
}

export async function resolveInside(workdir: string, localPath: string) {
  const root = await fs.realpath(workdir);
  const rawRoot = path.resolve(workdir);
  const full = path.resolve(localPath);
  let rel = path.relative(rawRoot, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  const queue = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = root;
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.shift();
    if (!part || part === ".") continue;
    const next = path.resolve(current, part);
    if (!isInsidePath(next, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
    try {
      const real = await fs.realpath(next);
      if (!isInsidePath(real, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
      current = real;
    } catch (error) {
      const err = failure(error);
      if (err && err.code === "path_forbidden") throw err;
      if (err && err.code === "ELOOP") throw HubFailure(400, "path_forbidden", "路径超出工作目录");
      if (err && err.code === "ENOENT") {
        // realpath 对悬空软链接返回 ENOENT，必须经 lstat 区分不存在路径与悬空软链接，防止越界写入外部路径或只读分区
        let st = null;
        try {
          st = await fs.lstat(next);
        } catch (statErr) {
          if (!statErr || failure(statErr).code !== "ENOENT") throw statErr;
        }
        if (st && st.isSymbolicLink()) {
          if (hops >= 32) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
          hops += 1;
          const jumped = path.resolve(path.dirname(next), await fs.readlink(next));
          if (!isInsidePath(jumped, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
          const jumpedRel = path.relative(root, jumped);
          if (jumpedRel) queue.unshift(...jumpedRel.split(path.sep).filter(Boolean));
          current = root;
          continue;
        }
        if (queue.some((item) => item === "..")) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
        current = path.join(next, ...queue);
        if (!isInsidePath(current, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
        return current;
      }
      throw err;
    }
  }
  if (!isInsidePath(current, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  return current;
}

export function globToRegExp(pattern: string) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (pattern[i + 1] === "/") i += 1;
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if ("+.^${}()|[]\\".includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  out += "$";
  return new RegExp(out);
}

export function globMatch(rel: string, pattern: string) {
  return globToRegExp(pattern).test(rel.split(path.sep).join("/"));
}

export async function mappedPath(workdir: string, agentPath: string) {
  if (!workdir) throw HubFailure(400, "invalid_request", "未设置工作目录");
  return resolveInside(workdir, toLocal(workdir, agentPath));
}

export function splitRoot(agentPath: string): Location {
  if (typeof agentPath !== "string" || !agentPath) throw HubFailure(400, "invalid_request", "缺少路径");
  if (agentPath.includes("\0") || agentPath.split("/").includes("..") || agentPath.includes("\\")) {
    throw HubFailure(400, "path_forbidden", "路径含 ..");
  }
  const normalized = path.posix.normalize(agentPath);
  for (const root of [AGENT_ROOT, PRIVATE_ROOT, PUBLIC_ROOT]) {
    if (normalized === root) return { root, rel: "" };
    if (normalized.startsWith(`${root}/`)) return { root, rel: normalized.slice(root.length + 1) };
  }
  throw HubFailure(400, "path_forbidden", "路径超出允许范围");
}

export function joinAgent(root: string, rel: string) {
  return rel ? `${root}/${rel}` : `${root}/`;
}

export function localAccess(rel: string) {
  const full = (rel ? `${AGENT_ROOT}/${rel}` : AGENT_ROOT).toLowerCase();
  const builtin = `${AGENT_ROOT}/system/skills/builtin`;
  if (full === builtin || full.startsWith(`${builtin}/`)) return "r";
  if (full === `${AGENT_ROOT}/system` || full.startsWith(`${AGENT_ROOT}/system/`)) return "rw";
  if (full === `${AGENT_ROOT}/tasks` || full.startsWith(`${AGENT_ROOT}/tasks/`)) return "rw";
  if (full === `${AGENT_ROOT}/data` || full.startsWith(`${AGENT_ROOT}/data/`)) return "r";
  return "";
}

export function hasReadonlyDescendant(rel: string) {
  const lower = (rel ? `${AGENT_ROOT}/${rel}` : AGENT_ROOT).toLowerCase().replace(/\/+$/, "");
  return `${AGENT_ROOT}/system/skills/builtin`.startsWith(`${lower}/`);
}

export function assertLocal(rel: string, need: string) {
  const have = localAccess(rel);
  if (!have) throw HubFailure(400, "path_forbidden", "路径未授权");
  if (need === "w" && (have !== "rw" || hasReadonlyDescendant(rel))) {
    throw HubFailure(400, "invalid_request", "路径只读");
  }
}
