import { PROJECT_ID } from "../shared/ids.js";
import type { Podman, PodmanResult, PodmanRunOpts } from "./podman.js";
import { createPodman } from "./podman.js";
import { runSandboxTool } from "./tools.js";

export const DEFAULT_SANDBOX_IMAGE = "docker.io/library/ubuntu:24.04";

const TOOLS = ["Bash", "BashStart", "BashPoll", "BashStop", "SandboxImport", "SandboxExport"];

export function isSandboxTool(name: string): boolean {
  return TOOLS.includes(name);
}

export interface SandboxFiles {
  read(projectId: string, agentPath: string): Promise<Buffer>;
  write(projectId: string, agentPath: string, body: Buffer): Promise<void>;
}

export interface SandboxToolResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}

function assertImage(image: string): void {
  if (!image || /[\s"'\\]/.test(image)) throw new Error("SANDBOX_IMAGE 无效");
}

function missing(res: PodmanResult): boolean {
  return res.code === 125;
}

export function createSandbox(opts: {
  image: string;
  hubId?: string;
  maxBytes?: number;
  podman?: Podman;
  files?: SandboxFiles;
}) {
  const podman = opts.podman ?? createPodman();
  const maxBytes = opts.maxBytes ?? 500 * 1024 * 1024;
  const files = opts.files ?? null;

  function containerName(projectId: string) {
    if (!opts.hubId || !/^h_[a-z0-9]+$/.test(opts.hubId)) throw new Error("hub_id 无效");
    if (!PROJECT_ID.test(projectId)) throw new Error("project_id 无效");
    return `crabteam-${opts.hubId}-${projectId}`;
  }

  async function check(): Promise<void> {
    const res = await podman.run(["--version"], { timeoutMs: 15_000, maxOut: 2000 });
    if (res.code !== 0) throw new Error("未检测到 podman，请先安装");
  }

  async function ensureImage(): Promise<void> {
    assertImage(opts.image);
    const exists = await podman.run(["image", "exists", opts.image], { timeoutMs: 20_000, maxOut: 1024 });
    if (exists.code === 0) return;
    process.stderr.write(`正在安装镜像 ${opts.image}\n`);
    const pulled = await podman.run(["pull", opts.image], { timeoutMs: 600_000, maxOut: 1_000_000, maxErr: 64_000 });
    if (pulled.code !== 0) {
      const detail = pulled.stderr.trim() || pulled.stdout.toString("utf8").trim() || "podman pull 失败";
      throw new Error(`镜像安装失败: ${detail}`);
    }
  }

  async function exec(projectId: string, command: string[], run: PodmanRunOpts & { detach?: boolean } = {}): Promise<PodmanResult> {
    const args = ["exec"];
    if (run.detach) args.push("-d");
    if (run.stdin) args.push("-i");
    args.push("-w", "/workspace", containerName(projectId), ...command);
    const res = await podman.run(args, run);
    if (missing(res)) throw new Error("沙箱不存在");
    return res;
  }

  return {
    check,
    ensureImage,

    async create(projectId: string): Promise<void> {
      assertImage(opts.image);
      const res = await podman.run(
        ["run", "-d", "--name", containerName(projectId), opts.image, "sh", "-c", "mkdir -p /workspace && exec sleep infinity"],
        { timeoutMs: 120_000, maxOut: 4096, maxErr: 4096 },
      );
      if (res.code !== 0) throw new Error(res.stderr.trim() || "容器创建失败");
    },

    async destroy(projectId: string): Promise<void> {
      const res = await podman.run(["rm", "-f", containerName(projectId)], { timeoutMs: 60_000, maxOut: 4096, maxErr: 4096 });
      if (res.code === 0) return;
      if (/no such container/i.test(res.stderr)) return;
      throw new Error(res.stderr.trim() || "容器删除失败");
    },

    async startAll(projectIds: string[]): Promise<void> {
      for (const projectId of projectIds) {
        if (!PROJECT_ID.test(projectId)) continue;
        const res = await podman.run(["start", containerName(projectId)], { timeoutMs: 60_000, maxOut: 2000, maxErr: 2000 });
        if (res.code !== 0) console.error(`沙箱启动失败 ${projectId}: ${res.stderr.trim() || "podman start 失败"}`);
      }
    },

    async runTool(projectId: string, tool: string, args: Record<string, unknown>): Promise<SandboxToolResult> {
      try {
        containerName(projectId);
        const bridge = files;
        if ((tool === "SandboxImport" || tool === "SandboxExport") && !bridge) throw new Error("沙箱文件通道未装配");
        const result = await runSandboxTool({
          maxBytes,
          exec: (command, run) => exec(projectId, command, run),
          readFile: (agentPath) => {
            if (!bridge) throw new Error("沙箱文件通道未装配");
            return bridge.read(projectId, agentPath);
          },
          writeFile: (agentPath, body) => {
            if (!bridge) throw new Error("沙箱文件通道未装配");
            return bridge.write(projectId, agentPath, body);
          },
        }, tool, args);
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

export async function assertPodman(): Promise<void> {
  await createSandbox({ image: DEFAULT_SANDBOX_IMAGE }).check();
}

export type Sandbox = ReturnType<typeof createSandbox>;
