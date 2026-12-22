import OpenAI, { APIConnectionError, APIError, APIUserAbortError } from "openai";
import path from "node:path";
import { parse } from "yaml";
import { readText } from "../io.js";
import type { AgentConfig } from "../tools/index.js";

export type ChatMessage = OpenAI.Chat.ChatCompletionMessageParam;

const OVERFLOW_PATTERNS = [
  /context_length_exceeded/i,
  /maximum context length/i,
  /context window/i,
  /prompt is too long/i,
  /too many tokens/i,
  /token limit/i,
  /input length.*exceed/i,
  /request too large/i,
];

export function isContextOverflowMessage(text: string): boolean {
  return OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}

export class LlmError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly contextOverflow: boolean;

  constructor(message: string, retryable: boolean, opts?: { retryAfterMs?: number; contextOverflow?: boolean }) {
    super(message);
    this.name = "LlmError";
    this.retryable = retryable;
    this.retryAfterMs = opts?.retryAfterMs;
    this.contextOverflow = Boolean(opts?.contextOverflow);
  }
}

function headerOf(headers: object | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const value = (headers as Record<string, unknown>)[name];
  return typeof value === "string" && value ? value : undefined;
}

function retryAfterMsOf(status: number, headers: object | undefined): number | undefined {
  if (status !== 429 && status < 500) return undefined;
  const raw = headerOf(headers, "retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return undefined;
  return Math.max(0, at - Date.now());
}

export function toLlmError(err: unknown): LlmError {
  if (err instanceof LlmError) return err;
  if (err instanceof APIUserAbortError) return new LlmError(err.message, false);
  if (err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError") {
    return new LlmError("请求已取消", false);
  }
  if (err instanceof APIConnectionError) return new LlmError(err.message, true);
  if (err instanceof APIError) {
    const status = typeof err.status === "number" ? err.status : undefined;
    const rawDetail = `${err.message} ${typeof err.code === "string" ? err.code : ""} ${JSON.stringify(err.error ?? "")}`;
    const overflow = (status === 400 || status === 413 || status === 422) && isContextOverflowMessage(rawDetail);
    if (overflow) return new LlmError(err.message, false, { contextOverflow: true });
    const retryable = status === undefined || status === 408 || status === 409 || status === 429 || status >= 500;
    const retryAfterMs = status !== undefined && retryable ? retryAfterMsOf(status, err.headers) : undefined;
    return new LlmError(err.message, retryable, { retryAfterMs });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (isContextOverflowMessage(message)) return new LlmError(message, false, { contextOverflow: true });
  return new LlmError(message, true);
}

export function createLlm(config: AgentConfig) {
  const timeout = config.llm_timeout_ms ?? 120_000;
  const client = new OpenAI({
    apiKey: config.llm_key,
    baseURL: config.llm_url,
    maxRetries: 0,
    timeout,
  });
  return {
    async complete(
      messages: ChatMessage[],
      tools: OpenAI.Chat.ChatCompletionTool[],
      opts?: { signal?: AbortSignal },
    ): Promise<OpenAI.Chat.ChatCompletionMessage> {
      try {
        const res = await client.chat.completions.create(
          {
            model: config.llm_model,
            reasoning_effort: config.llm_reasoning_effort as OpenAI.ReasoningEffort | undefined,
            messages,
            tools: tools.length ? tools : undefined,
          },
          opts?.signal ? { signal: opts.signal } : undefined,
        );
        const message = res.choices[0]?.message;
        if (!message) throw new LlmError("模型未返回消息", true);
        return message;
      } catch (err) {
        if (opts?.signal?.aborted) throw new LlmError("请求已取消", false);
        throw toLlmError(err);
      }
    },
  };
}

function positive(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export async function loadAgentConfig(root: string): Promise<AgentConfig> {
  const raw = parse(await readText(path.join(root, "agent", "config.yaml"))) as AgentConfig;
  const maxSteps = Number(raw?.max_steps);
  if (!raw?.llm_url || !raw.llm_key || !raw.llm_model || !Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error("agent/config.yaml 无效");
  }
  return {
    llm_url: String(raw.llm_url).replace(/\/+$/, ""),
    llm_key: String(raw.llm_key),
    llm_model: String(raw.llm_model),
    llm_reasoning_effort: raw.llm_reasoning_effort?.trim() || undefined,
    llm_concurrency: positive(raw.llm_concurrency, 1),
    max_steps: maxSteps,
    backoff_base_seconds: positive(raw.backoff_base_seconds, 30),
    compact_threshold_chars: positive(raw.compact_threshold_chars, 200_000),
    llm_timeout_ms: positive(raw.llm_timeout_ms, 120_000),
  };
}

export type Llm = ReturnType<typeof createLlm>;
