#!/usr/bin/env node
import path from "node:path";
import { initHub, requestControl, startHub } from "./bootstrap.js";
import { need, opt } from "./env.js";
import { DEFAULT_SANDBOX_IMAGE, collectCloudConfig, confirmEdge, prepareCloudSandbox } from "./init/index.js";
import { createStore } from "./store/index.js";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0 || index + 1 >= process.argv.length) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) return undefined;
  return value;
}

function requireFlag(name: string): string {
  const value = flag(name);
  if (!value) throw new Error(`缺少 --${name}`);
  return value;
}

function dataRoot(): string {
  return path.resolve(need("DATA_ROOT"));
}

function positiveInt(key: string): number {
  const value = Number(need(key));
  if (!Number.isInteger(value) || value < 1) throw new Error(`${key} 无效`);
  return value;
}

function port(): number {
  const value = positiveInt("PORT");
  if (value > 65535) throw new Error("PORT 无效");
  return value;
}

function positionals(start: number): string[] {
  const out: string[] = [];
  for (let i = start; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (!arg || arg === "--yes") continue;
    if (arg === "--name") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) continue;
    out.push(arg);
  }
  return out;
}

function usage(): string {
  return [
    "用法:",
    "  crabteam-hub init",
    "  crabteam-hub start",
    "  crabteam-hub rename --name <名称>",
    "  crabteam-hub admin list",
    "  crabteam-hub admin add <名称>",
    "  crabteam-hub admin rename <旧名称> <新名称>",
    "  crabteam-hub admin remove <名称> --yes",
    "  crabteam-hub admin url <名称>",
    "参数来自 .env，模板见 .env.example。",
    "开发时在 hub 下：",
    "  pnpm cli init",
    "  pnpm cli admin list",
    "  pnpm cli admin add <名称>",
  ].join("\n");
}

async function control(command: Record<string, unknown>): Promise<Record<string, unknown>> {
  const store = createStore(dataRoot());
  if (!(await store.exists("hub.yaml"))) throw new Error("数据目录未初始化");
  return requestControl(await store.controlSocketPath(), command);
}

function layoutFromEnv() {
  return {
    dataRoot: dataRoot(),
    publicUrl: need("PUBLIC_URL"),
    port: port(),
    host: need("LISTEN_HOST"),
    name: need("NAME"),
    access_token_ttl_seconds: positiveInt("ACCESS_TOKEN_TTL_SECONDS"),
    long_poll_wait_seconds: positiveInt("LONG_POLL_WAIT_SECONDS"),
    presence_timeout_seconds: positiveInt("PRESENCE_TIMEOUT_SECONDS"),
    max_upload_mb: positiveInt("MAX_UPLOAD_MB"),
    event_ring_size: positiveInt("EVENT_RING_SIZE"),
  };
}

async function runInit(): Promise<void> {
  const mode = need("MODE");
  if (mode !== "cloud" && mode !== "edge") throw new Error("MODE 只支持 cloud 或 edge");
  const layout = layoutFromEnv();
  if (mode === "edge") {
    await confirmEdge({});
    await initHub({ ...layout, mode: "edge" });
    console.log("已初始化");
    return;
  }
  const image = (opt("SANDBOX_IMAGE") ?? DEFAULT_SANDBOX_IMAGE).trim();
  await prepareCloudSandbox(image);
  const agent = await collectCloudConfig({
    flags: {
      llm_url: need("LLM_URL"),
      llm_key: need("LLM_KEY"),
      llm_model: need("LLM_MODEL"),
      llm_reasoning_effort: opt("LLM_REASONING_EFFORT"),
      llm_concurrency: need("LLM_CONCURRENCY"),
      agent_max_steps: need("AGENT_MAX_STEPS"),
    },
  });
  await initHub({ ...layout, mode: "cloud", agent, sandboxImage: image });
  console.log("已初始化");
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "init") {
    await runInit();
    return;
  }
  if (cmd === "start") {
    const started = await startHub({
      dataRoot: dataRoot(),
    });
    console.log(`监听 ${started.config.listen_host}:${started.port}`);
    await new Promise<void>((resolve, reject) => {
      const halt = () => {
        started.stop().then(resolve, reject);
      };
      process.once("SIGTERM", halt);
      process.once("SIGINT", halt);
    });
    process.exit(0);
  }
  if (cmd === "rename") {
    const result = await control({ cmd: "hub.rename", name: requireFlag("name") });
    console.log(`hub 名称: ${String(result.name ?? "")}`);
    return;
  }
  if (cmd === "admin") {
    const sub = process.argv[3];
    const args = positionals(4);
    if (sub === "list") {
      const result = await control({ cmd: "admin.list" });
      const names = Array.isArray(result.admins) ? result.admins.filter((item) => typeof item === "string") : [];
      if (!names.length) console.log("没有管理员");
      else names.forEach((name) => console.log(name));
      return;
    }
    if (sub === "add") {
      const name = args[0];
      if (!name) throw new Error("缺少管理员名称");
      const result = await control({ cmd: "admin.add", name });
      console.log(`邀请 URL: ${String(result.url ?? "")}`);
      return;
    }
    if (sub === "rename") {
      const from = args[0];
      const to = args[1];
      if (!from || !to) throw new Error("缺少管理员名称");
      await control({ cmd: "admin.rename", from, to });
      console.log("已修改");
      return;
    }
    if (sub === "remove") {
      const name = args[0];
      if (!name) throw new Error("缺少管理员名称");
      const result = await control({ cmd: "admin.remove", name, yes: process.argv.includes("--yes") });
      console.log(`已删除，包含 ${String(result.projects ?? 0)} 个项目`);
      return;
    }
    if (sub === "url") {
      const name = args[0];
      if (!name) throw new Error("缺少管理员名称");
      const result = await control({ cmd: "admin.url", name });
      console.log(`邀请 URL: ${String(result.url ?? "")}`);
      return;
    }
  }
  throw new Error(usage());
}

function isCliEntry(): boolean {
  return process.argv.slice(1).some((arg) => {
    const base = path.basename(arg);
    return base === "cli.ts" || base === "cli.js" || base === "cli.mjs";
  });
}

if (isCliEntry()) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
