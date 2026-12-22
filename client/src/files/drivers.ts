import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { assertConv } from "../api/chat.js";
import { HubFailure, failure } from "../errors.js";
import { hubJson, hubRaw } from "../session/http.js";
import { type Wire, type Credential, type Location, type Driver, ClientState } from "../state/types.js";
import { UPLOAD_TIMEOUT_MS } from "../util.js";
import { AGENT_ROOT, PRIVATE_ROOT, PUBLIC_ROOT, samePath, isInsidePath, resolveInside, mappedPath, joinAgent, localAccess, assertLocal } from "../workspace/paths.js";

export function workdirOf(ctx: ClientState, cred: Credential, projectId: string) {
  if (cred.kind === "admin") {
    const mgr = ctx.managers[projectId];
    return (mgr && mgr.dir) || "";
  }
  return ("avatar" in cred && cred.avatar && cred.avatar.dir) || "";
}

export function assertZone(cred: Credential, loc: Location, need: string) {
  if (loc.root === AGENT_ROOT) {
    assertLocal(loc.rel, need);
    return;
  }
  if (need === "r") return;
  if (loc.root === PRIVATE_ROOT || cred.kind !== "admin") throw HubFailure(400, "invalid_request", "路径只读");
}

export function conversationsOf(ctx: ClientState, cred: Credential, projectId: string) {
  if (cred.kind === "admin") {
    const rt = ctx.adminRuntime;
    const snap = rt && rt.snapshots.get(projectId);
    return (snap && snap.conversations) || [];
  }
  const rt = ctx.runtime.get(projectId);
  return (rt && rt.snapshot && rt.snapshot.conversations) || [];
}

export function agentConversations(ctx: ClientState, cred: Credential, projectId: string) {
  return conversationsOf(ctx, cred, projectId).filter((item) => {
    const parts = item.participants || [];
    if (cred.kind === "admin") return parts.some((part) => part.kind === "manager");
    return parts.some((part) => part.kind === "avatar" && part.member_id === cred.user_id)
      || (item.type === "manager_dm" && parts.some((part) => part.kind === "member" && part.member_id === cred.user_id));
  });
}

export function readOnlyDriver() {
  const reject = async () => {
    throw HubFailure(400, "invalid_request", "路径只读");
  };
  return { write: reject, mkdir: reject, move: reject, remove: reject };
}

export const PROTECTED_LOCAL_ROOTS = new Set([
  "",
  "tasks",
  "data",
  "system",
  "system/skills",
  "system/skills/builtin",
  "system/skills/user",
]);

export function isProtectedLocalRoot(rel: string) {
  return PROTECTED_LOCAL_ROOTS.has(String(rel || "").toLowerCase().replace(/^\/+|\/+$/g, ""));
}

export function localDriver(workdir: string): Driver {
  async function locate(rel: string, need: string) {
    assertLocal(rel, need);
    const local = await mappedPath(workdir, joinAgent(AGENT_ROOT, rel));
    const root = await fs.realpath(workdir);
    const resolvedRel = path.relative(root, local).split(path.sep).join("/");
    assertLocal(resolvedRel, need);
    return { local, resolvedRel };
  }
  async function ensureAbsent(local: string) {
    try {
      await fs.lstat(local);
    } catch (error) {
      const err = failure(error);
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    throw HubFailure(400, "invalid_request", "路径已存在");
  }
  return {
    async stat(rel) {
      const { local } = await locate(rel, "r");
      try {
        const info = await fs.stat(local);
        return { kind: info.isDirectory() ? "dir" : "file" };
      } catch (error) {
        const err = failure(error);
        if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
        throw err;
      }
    },
    async list(rel) {
      const info = await this.stat(rel);
      if (!info) throw HubFailure(404, "not_found", "没有这个路径");
      if (info.kind !== "dir") throw HubFailure(400, "invalid_request", "不是目录");
      const { local } = await locate(rel, "r");
      const root = await fs.realpath(workdir);
      const names = await fs.readdir(local, { withFileTypes: true });
      const entries = [];
      for (const entry of names) {
        let kind = entry.isDirectory() ? "dir" : "file";
        try {
          const child = await resolveInside(workdir, path.join(local, entry.name));
          const childRel = path.relative(root, child).split(path.sep).join("/");
          if (!localAccess(childRel)) continue;
          if (entry.isSymbolicLink()) {
            const targetInfo = await fs.stat(child);
            kind = targetInfo.isDirectory() ? "dir" : "file";
          }
        } catch {
          continue;
        }
        entries.push({ name: entry.name, kind });
      }
      return entries;
    },
    async attachment(rel) {
      const { local } = await locate(rel, "r");
      if (!(await fs.stat(local)).isFile()) throw HubFailure(400, "invalid_request", "不是文件");
      return fsSync.openAsBlob(local);
    },
    async read(rel) {
      const { local } = await locate(rel, "r");
      try {
        return await fs.readFile(local);
      } catch (error) {
        const err = failure(error);
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "没有这个文件");
        if (err && (err.code === "EISDIR" || err.code === "ENOTDIR")) throw HubFailure(400, "invalid_request", "不是文件");
        throw err;
      }
    },
    async write(rel, buf, opts) {
      const { local, resolvedRel } = await locate(rel, "w");
      if (isProtectedLocalRoot(rel) || isProtectedLocalRoot(resolvedRel)) {
        throw HubFailure(400, "invalid_request", "不是文件");
      }
      if (!opts || !opts.overwrite) await ensureAbsent(local);
      try {
        await fs.mkdir(path.dirname(local), { recursive: true });
        await fs.writeFile(local, buf);
      } catch (error) {
        const err = failure(error);
        if (err && (err.code === "EISDIR" || err.code === "ENOTDIR" || err.code === "EEXIST")) {
          throw HubFailure(400, "invalid_request", "路径已存在或不是文件");
        }
        throw err;
      }
    },
    async mkdir(rel) {
      if (!rel) throw HubFailure(400, "invalid_request", "路径无效");
      const { local } = await locate(rel, "w");
      try {
        await fs.mkdir(local);
      } catch (error) {
        const err = failure(error);
        if (err && err.code === "EEXIST") throw HubFailure(400, "invalid_request", "路径已存在");
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "父目录不存在");
        if (err && err.code === "ENOTDIR") throw HubFailure(400, "invalid_request", "父路径不是目录");
        throw err;
      }
    },
    async move(src, dst) {
      if (isProtectedLocalRoot(src) || isProtectedLocalRoot(dst)) {
        throw HubFailure(400, "invalid_request", "不能移动内置分区根目录");
      }
      const from = await locate(src, "w");
      const to = await locate(dst, "w");
      if (isProtectedLocalRoot(from.resolvedRel) || isProtectedLocalRoot(to.resolvedRel)) {
        throw HubFailure(400, "invalid_request", "不能移动内置分区根目录");
      }
      if (samePath(from.local, to.local, process.platform) || isInsidePath(to.local, from.local, process.platform)) {
        throw HubFailure(400, "invalid_request", "路径无效");
      }
      try {
        await fs.lstat(from.local);
      } catch (error) {
        const err = failure(error);
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "没有这个路径");
        if (err && err.code === "ENOTDIR") throw HubFailure(400, "invalid_request", "父路径不是目录");
        throw err;
      }
      await ensureAbsent(to.local);
      try {
        await fs.mkdir(path.dirname(to.local), { recursive: true });
        await fs.rename(from.local, to.local);
      } catch (error) {
        const err = failure(error);
        if (err && (err.code === "ENOTDIR" || err.code === "EISDIR" || err.code === "EINVAL")) {
          throw HubFailure(400, "invalid_request", "路径无效");
        }
        throw err;
      }
    },
    async remove(rel) {
      if (!rel || isProtectedLocalRoot(rel)) throw HubFailure(400, "invalid_request", "不能删除内置分区根目录");
      const { local, resolvedRel } = await locate(rel, "w");
      if (isProtectedLocalRoot(resolvedRel)) throw HubFailure(400, "invalid_request", "不能删除内置分区根目录");
      try {
        await fs.lstat(local);
        await fs.rm(local, { recursive: true });
      } catch (error) {
        const err = failure(error);
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "没有这个路径");
        if (err && err.code === "ENOTDIR") throw HubFailure(400, "invalid_request", "父路径不是目录");
        throw err;
      }
    },
  };
}

export function privateDriver(ctx: ClientState, cred: Credential, projectId: string, as: string): Driver {
  async function filesOf(conversationId: string) {
    assertConv(projectId, conversationId);
    const page = await hubJson<{files: { file_id: string; name: string }[]}>(ctx, cred, {
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?as=${encodeURIComponent(as)}`,
    });
    return page.files || [];
  }
  function split(rel: string) {
    const slash = rel.indexOf("/");
    if (slash < 0) return { cid: rel, name: "" };
    return { cid: rel.slice(0, slash), name: rel.slice(slash + 1) };
  }
  return {
    ...readOnlyDriver(),
    async stat(rel) {
      if (!rel) return { kind: "dir" };
      const { cid, name } = split(rel);
      if (!name) {
        return agentConversations(ctx, cred, projectId).some((item) => item.conversation_id === cid) ? { kind: "dir" } : null;
      }
      if (name.includes("/")) return null;
      const found = (await filesOf(cid)).find((item) => item.name === name);
      return found ? { kind: "file" } : null;
    },
    async list(rel) {
      if (!rel) return agentConversations(ctx, cred, projectId).map((item) => ({ name: item.conversation_id, kind: "dir" }));
      if (rel.includes("/")) throw HubFailure(400, "invalid_request", "不是目录");
      return (await filesOf(rel)).map((item) => ({ name: item.name, kind: "file" }));
    },
    async read(rel) {
      const { cid, name } = split(rel);
      if (!name || name.includes("/")) throw HubFailure(400, "invalid_request", "不是文件");
      const found = (await filesOf(cid)).find((item) => item.name === name);
      if (!found) throw HubFailure(404, "not_found", "没有这个文件");
      const upstream = await hubRaw(ctx, cred, { path: `/v1/staging/${encodeURIComponent(found.file_id)}?as=${encodeURIComponent(as)}` });
      return Buffer.from(await upstream.arrayBuffer());
    },
    async fileId(rel) {
      const { cid, name } = split(rel);
      if (!name || name.includes("/")) throw HubFailure(400, "invalid_request", "不是文件");
      const found = (await filesOf(cid)).find((item) => item.name === name);
      if (!found) throw HubFailure(404, "not_found", "没有这个文件");
      return found.file_id;
    },
  };
}

export function publicDriver(ctx: ClientState, cred: Credential, projectId: string, as: string): Driver {
  const role = as === "manager" ? "manager" : "";
  function withRole(body: Wire) {
    return role ? { ...body, as: role } : body;
  }
  async function listAt(rel: string) {
    const page = await hubJson<{entries: { name:string; kind:string }[]}>(ctx, cred, {
      path: `/v1/projects/${encodeURIComponent(projectId)}/drive?path=${encodeURIComponent(rel)}`,
    });
    return (page.entries || []).map((item) => ({ name: item.name, kind: item.kind === "dir" ? "dir" : "file" }));
  }
  return {
    async stat(rel) {
      if (!rel) return { kind: "dir" };
      const slash = rel.lastIndexOf("/");
      const parent = slash < 0 ? "" : rel.slice(0, slash);
      const name = slash < 0 ? rel : rel.slice(slash + 1);
      const entries = await listAt(parent);
      return entries.find((item) => item.name === name) || null;
    },
    async list(rel) {
      const info = await this.stat(rel);
      if (!info) throw HubFailure(404, "not_found", "没有这个路径");
      if (info.kind !== "dir") throw HubFailure(400, "invalid_request", "不是目录");
      return listAt(rel);
    },
    async read(rel) {
      const upstream = await hubRaw(ctx, cred, {
        path: `/v1/projects/${encodeURIComponent(projectId)}/drive/file?path=${encodeURIComponent(rel)}`,
      });
      return Buffer.from(await upstream.arrayBuffer());
    },
    async write(rel, buf, opts) {
      const overwrite = opts && opts.overwrite ? "&overwrite=1" : "";
      const roleQuery = role ? `&as=${role}` : "";
      return hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/projects/${encodeURIComponent(projectId)}/drive/upload?path=${encodeURIComponent(rel)}${overwrite}${roleQuery}`,
        buffer: buf,
        timeoutMs: UPLOAD_TIMEOUT_MS,
      });
    },
    async mkdir(rel) {
      return hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/projects/${encodeURIComponent(projectId)}/drive/ops`,
        body: withRole({ op: "mkdir", path: rel }),
      });
    },
    async move(src, dst) {
      return hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/projects/${encodeURIComponent(projectId)}/drive/ops`,
        body: withRole({ op: "move", path: src, to: dst }),
      });
    },
    async remove(rel) {
      return hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/projects/${encodeURIComponent(projectId)}/drive/ops`,
        body: withRole({ op: "delete", path: rel }),
      });
    },
    async copyFromStaging(fileId, rel) {
      return hubJson(ctx, cred, {
        method: "POST",
        path: `/v1/projects/${encodeURIComponent(projectId)}/drive/copy`,
        body: { file_id: fileId, path: rel, as: "manager" },
      });
    },
  };
}

export function openFs(ctx: ClientState, cred: Credential, projectId: string): Record<string, Driver> {
  const as = cred.kind === "admin" ? "manager" : "avatar";
  return {
    [AGENT_ROOT]: localDriver(workdirOf(ctx, cred, projectId)),
    [PRIVATE_ROOT]: privateDriver(ctx, cred, projectId, as),
    [PUBLIC_ROOT]: publicDriver(ctx, cred, projectId, as),
  };
}
