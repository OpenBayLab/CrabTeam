import type fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { HubFailure, failure } from "../errors.js";
import { type Account, ClientState } from "../state/types.js";
import { isInsidePath, realOrResolve, isClientInternalDir, isForbiddenDir, resolveInside } from "./paths.js";

export function workdirOwners(ctx: ClientState) {
  const rows = [];
  for (const mgr of Object.values(ctx.managers)) {
    if (mgr.dir) rows.push({ key: `${ctx.hubId}:manager:${mgr.project_id}`, dir: mgr.dir });
  }
  for (const project of ctx.projects) {
    if (project.avatar.dir) rows.push({ key: `${ctx.hubId}:avatar:${project.project_id}`, dir: project.avatar.dir });
  }
  return rows;
}

export function defaultWorkdir(hubId: string, userId: string, teamId: string, projectId: string, root: string) {
  if (!/^h_[a-z0-9]+$/.test(hubId) || !/^u_[a-z0-9]{8}$/.test(userId) || !/^t_[a-z0-9]{8}$/.test(teamId) || !/^p_[a-z0-9]{8}$/.test(projectId)) {
    throw HubFailure(400, "invalid_request", "工作目录标识无效");
  }
  return path.join(root, "workspaces", hubId, userId, teamId, projectId);
}

export async function ensureManagerDir(ctx: ClientState, admin: Account, projectId: string) {
  const mgr = ctx.managers[projectId];
  if (!mgr || mgr.dir) return;
  const teamId = ctx.adminRuntime.snapshots.get(projectId)?.team_id;
  if (!teamId) throw HubFailure(404, "not_found", "项目不存在");
  mgr.dir = await prepareWorkdir(ctx, defaultWorkdir(admin.hub_id, admin.user_id, teamId, projectId, ctx.dataDir), `manager:${projectId}`);
}

export async function assertManagedPath(workdir: string, rel: string) {
  const parts = rel.split("/").filter(Boolean);
  const root = await fs.realpath(workdir);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink()) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
    } catch (error) {
      const err = failure(error);
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
  }
  return resolveInside(workdir, path.join(workdir, ...parts));
}

export async function prepareWorkdir(ctx: ClientState, dir: string, key?: string) {
  const resolved = path.resolve(String(dir));
  if (isForbiddenDir(resolved) || isClientInternalDir(resolved, { dataDir: ctx.dataDir })) {
    throw HubFailure(400, "path_forbidden", "不能使用该目录");
  }
  const target = realOrResolve(resolved, process.platform);
  for (const row of [...ctx.host.hubs.values()].flatMap(workdirOwners)) {
    if (row.key === `${ctx.hubId}:${key}`) continue;
    const used = realOrResolve(row.dir, process.platform);
    if (isInsidePath(target, used, process.platform) || isInsidePath(used, target, process.platform)) {
      throw HubFailure(400, "invalid_request", "工作目录已被其他项目使用");
    }
  }
  await fs.mkdir(resolved, { recursive: true });
  const sysDir = await assertManagedPath(resolved, "system");
  const tasksPath = await assertManagedPath(resolved, "tasks");
  const dataPath = await assertManagedPath(resolved, "data");
  await fs.mkdir(sysDir, { recursive: true });
  await fs.mkdir(tasksPath, { recursive: true });
  await fs.mkdir(dataPath, { recursive: true });
  const personality = await assertManagedPath(resolved, "system/personality.md");
  const memory = await assertManagedPath(resolved, "system/memory.md");
  try {
    await fs.access(personality);
  } catch {
    await fs.writeFile(personality, "");
  }
  try {
    await fs.access(memory);
  } catch {
    await fs.writeFile(memory, "");
  }
  await installBuiltinSkills(ctx, resolved);
  return resolved;
}

declare const __BUILTIN_SKILLS__: Record<string, string>;
export const BUILTIN_SKILLS = typeof __BUILTIN_SKILLS__ === "undefined" ? null : __BUILTIN_SKILLS__;
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export async function builtinSkillFiles() {
  if (BUILTIN_SKILLS) return BUILTIN_SKILLS;
  const root = path.join(__dirname, "skills");
  const out: Record<string,string> = {};
  let entries: fsSync.Dirent[] = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    const err = failure(error);
    if (err && err.code === "ENOENT") return out;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !SKILL_NAME.test(entry.name)) continue;
    try {
      out[entry.name] = await fs.readFile(path.join(root, entry.name, "SKILL.md"), "utf8");
    } catch (error) {
      const err = failure(error);
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
  }
  return out;
}

export async function installBuiltinSkills(ctx: ClientState, dir: string) {
  const resolved = path.resolve(String(dir));
  if (isForbiddenDir(resolved) || isClientInternalDir(resolved, { dataDir: ctx.dataDir })) {
    throw HubFailure(400, "path_forbidden", "不能使用该目录");
  }
  await fs.mkdir(resolved, { recursive: true });
  const skills = await builtinSkillFiles();
  const builtin = await assertManagedPath(resolved, "system/skills/builtin");
  const user = await assertManagedPath(resolved, "system/skills/user");
  await fs.rm(builtin, { recursive: true, force: true });
  await fs.mkdir(user, { recursive: true });
  for (const name of Object.keys(skills).sort()) {
    if (!SKILL_NAME.test(name)) continue;
    const folder = path.join(builtin, name);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "SKILL.md"), skills[name]);
  }
}

export async function installKnownSkills(ctx: ClientState) {
  const dirs = [];
  for (const mgr of Object.values(ctx.managers)) {
    if (mgr && mgr.dir) dirs.push(mgr.dir);
  }
  for (const project of ctx.projects) {
    if (project.avatar && project.avatar.dir) dirs.push(project.avatar.dir);
  }
  for (const dir of dirs) {
    try {
      await installBuiltinSkills(ctx, dir);
    } catch (error) {
      const err = failure(error);
      if (err && ["path_forbidden", "ENOENT", "EACCES", "EPERM", "ENOTDIR"].includes(err.code || "")) {
        console.error(`跳过无效工作目录 ${dir}: ${err.message}`);
        continue;
      }
      throw err;
    }
  }
}
