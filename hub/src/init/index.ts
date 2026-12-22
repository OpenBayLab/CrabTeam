import { createSandbox, DEFAULT_SANDBOX_IMAGE } from "../sandbox/index.js";
import { AgentConfigSchema, type AgentConfig } from "../shared/schemas/index.js";

export { DEFAULT_SANDBOX_IMAGE };

export const EDGE_ACK = "I acknowledge the risks of this mode";

const EDGE_RISK = [
  "端侧模式会在本机按登记的 CLI 启动第三方 agent。",
  "agent 能以你的身份访问该 hub，并在本机执行命令。",
  "只应在你信任该 agent 与运行环境时使用。",
  `请输入以下语句以确认：`,
  EDGE_ACK,
].join("\n");

export interface CloudLlmInput {
  llm_url?: string;
  llm_key?: string;
  llm_model?: string;
  llm_reasoning_effort?: string;
  llm_concurrency?: string;
  agent_max_steps?: string;
}

export function allLlmFlags(input: CloudLlmInput): boolean {
  return Boolean(input.llm_url && input.llm_key && input.llm_model && input.llm_concurrency && input.agent_max_steps);
}

function parseConcurrency(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error("llm_concurrency 必须是正整数");
  return value;
}

function parseMaxSteps(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error("AGENT_MAX_STEPS 必须是正整数");
  return value;
}

function parseLlmUrl(raw: string): string {
  const value = raw.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("llm_url 无效");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("llm_url 只支持 http 或 https");
  return value;
}

export function parseAgentConfig(input: CloudLlmInput): AgentConfig {
  if (!input.llm_url || !input.llm_key || !input.llm_model || !input.llm_concurrency || !input.agent_max_steps) {
    throw new Error("缺少 llm 参数");
  }
  return AgentConfigSchema.parse({
    llm_url: parseLlmUrl(input.llm_url),
    llm_key: input.llm_key.trim(),
    llm_model: input.llm_model.trim(),
    llm_reasoning_effort: input.llm_reasoning_effort?.trim() || undefined,
    llm_concurrency: parseConcurrency(input.llm_concurrency),
    max_steps: parseMaxSteps(input.agent_max_steps),
  });
}

export async function prepareCloudSandbox(image: string): Promise<void> {
  const sandbox = createSandbox({ image });
  await sandbox.check();
  await sandbox.ensureImage();
}

export async function pingModel(config: AgentConfig): Promise<void> {
  const res = await fetch(`${config.llm_url}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.llm_key}`,
    },
    body: JSON.stringify({
      model: config.llm_model,
      reasoning_effort: config.llm_reasoning_effort,
      messages: [{ role: "user", content: "ping" }],
    }),
  });
  if (!res.ok) throw new Error(`模型校验失败: HTTP ${res.status}`);
  const body = await res.json().catch(() => null) as { choices?: { message?: { content?: string } }[] } | null;
  const text = body?.choices?.[0]?.message?.content ?? "";
  if (typeof text !== "string" || !text.toLowerCase().includes("pong")) {
    throw new Error("模型校验失败: 未返回 pong");
  }
}

function promptOf(stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream) {
  const lines = (async function* () {
    let buf = "";
    for await (const chunk of stdin) {
      buf += String(chunk);
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        yield buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
      }
    }
    if (buf) yield buf.replace(/\r$/, "");
  })();
  return {
    async ask(question: string): Promise<string> {
      stdout.write(question);
      const next = await lines.next();
      if (next.done) throw new Error("输入已结束");
      return next.value;
    },
    close() {
      return undefined;
    },
  };
}

export async function confirmEdge(opts: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}): Promise<void> {
  const stdout = opts.stdout ?? process.stderr;
  stdout.write(`${EDGE_RISK}\n`);
  const prompt = promptOf(opts.stdin ?? process.stdin, stdout);
  try {
    for (;;) {
      const line = (await prompt.ask("> ")).trim();
      if (line === EDGE_ACK) return;
      stdout.write("确认语句不匹配，请重新输入\n");
    }
  } finally {
    prompt.close();
  }
}

export async function collectCloudConfig(opts: {
  flags: CloudLlmInput;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}): Promise<AgentConfig> {
  if (allLlmFlags(opts.flags)) {
    const config = parseAgentConfig(opts.flags);
    await pingModel(config);
    return config;
  }
  const stdout = opts.stdout ?? process.stderr;
  const prompt = promptOf(opts.stdin ?? process.stdin, stdout);
  const current: CloudLlmInput = { ...opts.flags };
  try {
    for (;;) {
      if (!current.llm_url) current.llm_url = (await prompt.ask("LLM URL: ")).trim();
      if (!current.llm_key) current.llm_key = (await prompt.ask("LLM API key: ")).trim();
      if (!current.llm_model) current.llm_model = (await prompt.ask("LLM 模型: ")).trim();
      if (!current.llm_concurrency) current.llm_concurrency = (await prompt.ask("LLM 并发: ")).trim();
      if (!current.agent_max_steps) current.agent_max_steps = (await prompt.ask("Agent 最大步数: ")).trim();
      try {
        const config = parseAgentConfig(current);
        await pingModel(config);
        return config;
      } catch (err) {
        stdout.write(`${err instanceof Error ? err.message : String(err)}\n`);
        current.llm_key = undefined;
      }
    }
  } finally {
    prompt.close();
  }
}
