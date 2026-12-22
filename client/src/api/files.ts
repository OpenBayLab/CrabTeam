import type { Progress } from "../state/protocol.js";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { HubFailure } from "../errors.js";
import { workdirOf } from "../files/drivers.js";
import { hubRaw } from "../session/http.js";
import { languageOf } from "../state/session.js";
import { type Wire, type Credential, ClientState } from "../state/types.js";
import { resolveInside } from "../workspace/paths.js";
import { pipeUpstream } from "./http.js";

export async function proxyFile(ctx: ClientState, project: Credential, projectId: string, fileId: string, res: http.ServerResponse) {
  const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
  pipeUpstream(await hubRaw(ctx, project, { path: `/v1/staging/${encodeURIComponent(fileId)}${query}` }), res);
}

export async function proxyDrive(ctx: ClientState, cred: Credential, projectId: string, drivePath: string, res: http.ServerResponse) {
  if (!drivePath) throw HubFailure(400, "invalid_request", "路径无效");
  pipeUpstream(await hubRaw(ctx, cred, {
    path: `/v1/projects/${encodeURIComponent(projectId)}/drive/file?path=${encodeURIComponent(drivePath)}`,
  }), res);
}

export async function listDirs(raw: string) {
  let current = raw && String(raw).trim() ? path.resolve(String(raw)) : os.homedir();
  if (current.includes("\0")) throw HubFailure(400, "invalid_request", "路径无效");
  for (;;) {
    let info = null;
    try {
      info = await fs.stat(current);
    } catch {
      info = null;
    }
    if (info && info.isDirectory()) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const names = [];
  let entries: string[] = [];
  try {
    entries = await fs.readdir(current);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    if (!name || name.startsWith(".")) continue;
    try {
      const info = await fs.stat(path.join(current, name));
      if (info.isDirectory()) names.push(name);
    } catch {
      /* 跳过无法读取的项 */
    }
  }
  names.sort((a, b) => a.localeCompare(b));
  return { path: current, dirs: names };
}

export async function attachLocalBriefs(ctx: ClientState, cred: Credential, projectId: string, overview: Progress) {
  const workdir = workdirOf(ctx, cred, projectId);
  if (!workdir || !overview || !overview.progress || !Array.isArray(overview.progress.todos)) return overview;
  const selfId = cred && cred.user_id ? cred.user_id : "";
  if (!selfId) return overview;
  const lang = languageOf(ctx, projectId);
  const localBriefs: Wire = {};
  for (const todo of overview.progress.todos) {
    if (!todo || !todo.id || todo.assignee !== selfId) continue;
    if (String(todo.id).includes("/") || String(todo.id).includes("\\") || todo.id === "." || todo.id === "..") continue;
    try {
      const folder = await resolveInside(workdir, path.join(workdir, "tasks", String(todo.id)));
      const names = await fs.readdir(folder);
      let maxVer = 0;
      let pickedPath = "";
      for (const name of names) {
        const match = /^TASK-v(\d+)\.md$/.exec(name);
        if (!match) continue;
        const ver = Number(match[1]);
        if (ver <= maxVer) continue;
        try {
          const candidate = await resolveInside(workdir, path.join(folder, name));
          const st = await fs.stat(candidate);
          if (!st.isFile()) continue;
          maxVer = ver;
          pickedPath = path.join(path.resolve(workdir), "tasks", String(todo.id), name);
        } catch {
          continue;
        }
      }
      if (maxVer > 0 && pickedPath) {
        const prompt = lang === "zh-CN"
          ? `请阅读任务书 ${pickedPath} 并严格按其中的要求与产物目录规范执行任务。`
          : `Please read the task brief at ${pickedPath} and execute the task following its requirements and artifact directory conventions.`;
        localBriefs[todo.id] = { version: maxVer, local_path: pickedPath, prompt };
      }
    } catch {
      continue;
    }
  }
  return { ...overview, local_briefs: localBriefs };
}
