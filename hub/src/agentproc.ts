import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveAgentEntry(): { command: string; args: string[] } {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundled = path.join(here, "agent.mjs");
  if (existsSync(bundled)) return { command: process.execPath, args: [bundled] };
  const src = path.resolve(here, "../../agent/src/main.ts");
  return { command: process.execPath, args: ["--import", "tsx", src] };
}

export function spawnAgent(opts: { dataRoot: string; sockDir?: string }): { stop: () => void } {
  let child: ChildProcess | null = null;
  let stopped = false;
  let delay: ReturnType<typeof setTimeout> | null = null;

  function launch(): void {
    if (stopped) return;
    const entry = resolveAgentEntry();
    const sockDir = opts.sockDir ?? opts.dataRoot;
    child = spawn(entry.command, [
      ...entry.args,
      "--data-root",
      opts.dataRoot,
      "--sock-dir",
      sockDir,
    ], {
      stdio: ["ignore", "inherit", "inherit"],
      env: process.env,
    });
    child.on("exit", () => {
      child = null;
      if (stopped) return;
      console.error("agent 退出，正在重拉");
      delay = setTimeout(launch, 1000);
    });
  }

  launch();
  return {
    stop() {
      stopped = true;
      if (delay) clearTimeout(delay);
      delay = null;
      if (!child) return;
      const proc = child;
      child = null;
      proc.kill("SIGTERM");
      const killer = setTimeout(() => {
        if (proc.exitCode == null && proc.signalCode == null) proc.kill("SIGKILL");
      }, 1000);
      proc.once("exit", () => clearTimeout(killer));
    },
  };
}
