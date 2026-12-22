import { spawn } from "node:child_process";
import { emit } from "../api/http.js";
import { HubFailure, failure } from "../errors.js";
import { findProject, mustProject } from "../state/session.js";
import { save } from "../state/storage.js";
import { ClientState } from "../state/types.js";
import { WAKE_TIMEOUT_MS } from "../util.js";

export function runCommand(ctx: ClientState, argv: string[], cwd: string) {
  return new Promise<{ code: number; error: string }>((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: cwd || undefined,
        stdio: ["ignore", "inherit", "inherit"],
      });
    } catch (error) {
      const err = failure(error);
      resolve({ code: 1, error: err.message });
      return;
    }
    ctx.host.children.add(child);
    let finished = false;
    let killTimer: NodeJS.Timeout | null = null;
    const done = (code: number, error: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      ctx.host.children.delete(child);
      resolve({ code, error });
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    }, WAKE_TIMEOUT_MS);
    child.on("error", (err) => done(1, err.message));
    child.on("exit", (code, signal) => {
      if (signal) done(1, "超时或被中断");
      else done(code === 0 ? 0 : (code === null ? 1 : code), code === 0 ? "" : `退出码 ${code}`);
    });
  });
}

export function assertEdge(ctx: ClientState, projectId: string) {
  const mgr = ctx.managers[projectId];
  const admin = mgr ? ctx.admin : null;
  if (admin && admin.mode === "cloud") throw HubFailure(400, "mode_mismatch", "云侧模式不支持该接口");
  const project = findProject(ctx, projectId);
  if (project && project.mode === "cloud") throw HubFailure(400, "mode_mismatch", "云侧模式不支持该接口");
}

export function checkArgv(argv: string[]) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32) {
    throw HubFailure(400, "invalid_request", "argv 必须是 1 到 32 个字符串");
  }
  const out = [];
  let marked = false;
  for (const item of argv) {
    if (typeof item !== "string" || !item || item.includes("\0") || item.length > 8000) {
      throw HubFailure(400, "invalid_request", "argv 含无效项");
    }
    if (item.includes("{msg}")) marked = true;
    out.push(item);
  }
  if (!marked) throw HubFailure(400, "invalid_request", "argv 里要有 {msg} 占位符");
  return out;
}

export async function registerCli(ctx: ClientState, projectId: string, argv: string[], cwd: string) {
  const next = checkArgv(argv);
  let folder = "";
  if (cwd !== undefined && cwd !== null && cwd !== "") {
    if (typeof cwd !== "string" || cwd.includes("\0")) throw HubFailure(400, "invalid_request", "cwd 无效");
    folder = cwd;
  }
  const mgr = ctx.managers[projectId];
  if (mgr && ctx.admin) {
    mgr.cli = { argv: next, cwd: folder };
    await save(ctx);
    emit(ctx, "state", {});
    return { project_id: projectId, role: "admin", argv: next, cwd: folder };
  }
  const project = mustProject(ctx, projectId);
  project.cli = { argv: next, cwd: folder };
  await save(ctx);
  emit(ctx, "state", {});
  return { project_id: project.project_id, role: "member", argv: next, cwd: folder };
}
