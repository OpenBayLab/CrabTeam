import { compact } from "./compact.js";
import path from "node:path";
import { boundToolResult, repairTranscript, toolCallsOf, unansweredToolCalls, type ToolCallItem } from "../context/index.js";
import { appendJsonl, readJsonl, writeJsonl } from "../io.js";
import { type Link } from "../link/index.js";
import { LlmError, toLlmError, type ChatMessage, type Llm } from "../llm/index.js";
import { type AgentRow } from "../registry/index.js";
import { type RunContext } from "../scheduler/index.js";
import { toolsOf, type AgentConfig } from "../tools/index.js";
import { type Wake, type Wakes } from "../wakes/index.js";
import { parseToolArguments, touchesSystemDir, toolRunner } from "./tool-runner.js";
import { turnInput, resumedItems, acknowledge, seqKeyOf, briefKeyOf, conversationOf } from "./input.js";

const MID_LOOP_RETRY_CAP_MS = 5_000;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface LoopOptions {
  root: string;
  llm: Llm;
  link: Link;
  config: AgentConfig;
  wakes: Wakes;
  now?: () => number;
  onSchedule?: () => void;
  onProgress?: (agent: AgentRow, step: number, action: string) => void;
}

export function createLoop(opts: LoopOptions) {
  const now = opts.now ?? Date.now;
  const { callTool, loadSystemPrompt } = toolRunner(opts, now);
  const buildUser = turnInput(opts.link, now);
  return {
    async run(agent: AgentRow, wakes: Wake[], runCtx?: RunContext): Promise<void> {
      const primary = wakes[0];
      if (!primary || runCtx?.signal.aborted) return;
      const file = path.join(opts.root, "agent", "conversations", `${agent.agent_id}.jsonl`);
      let messages = (await readJsonl(file)) as ChatMessage[];
      const allWakes = [...wakes];
      const deliveredPending: Record<string, unknown>[] = [];
      const deliveredBriefs: Record<string, unknown>[] = [];
      const seenPendingKeys = new Set<string>();
      const seenBriefKeys = new Set<string>();
      const recordPending = (items: Record<string, unknown>[]) => {
        for (const item of items) {
          const key = seqKeyOf(item);
          if (key && seenPendingKeys.has(key)) continue;
          if (key) seenPendingKeys.add(key);
          deliveredPending.push(item);
        }
      };
      const recordBriefs = (items: Record<string, unknown>[]) => {
        for (const item of items) {
          const key = briefKeyOf(item);
          if (key && seenBriefKeys.has(key)) continue;
          if (key) seenBriefKeys.add(key);
          deliveredBriefs.push(item);
        }
      };

      const previous = resumedItems(messages, wakes);
      if (previous) {
        recordPending(previous.filter(item => seqKeyOf(item)));
        recordBriefs(previous.filter(item => briefKeyOf(item)));
      }
      const built = await buildUser(agent, wakes, seenPendingKeys, seenBriefKeys,
        new Set(previous?.flatMap(item => typeof item.wake_id === "string" ? [item.wake_id] : [])));
      recordPending(built.pending);
      recordBriefs(built.briefs);
      let offset = built.offset;
      const language = built.language;
      let activeConversationId = conversationOf(allWakes, deliveredPending);
      let promptCache: string | null = null;
      const getSystemPrompt = async (): Promise<string> => {
        if (promptCache === null) promptCache = await loadSystemPrompt(agent, language);
        return promptCache;
      };

      let currentStep = 0;

      const runTools = async (calls: ToolCallItem[]): Promise<void> => {
        for (const call of calls) {
          if (runCtx?.signal.aborted) return;
          const parsed = parseToolArguments(call.function.arguments);
          let result: Record<string, unknown>;
          if (!parsed.ok) {
            result = { ok: false, error: parsed.error };
          } else {
            opts.onProgress?.(agent, currentStep, call.function.name);
            result = await callTool(agent, call.function.name, parsed.args, offset, activeConversationId);
            if (touchesSystemDir(call.function.name, parsed.args)) promptCache = null;
          }
          const toolMsg: ChatMessage = {
            role: "tool",
            tool_call_id: call.id,
            content: boundToolResult(result),
          };
          await appendJsonl(file, toolMsg);
          messages.push(toolMsg);
        }
      };

      const tryContinueFollowUp = async (): Promise<boolean> => {
        const nextWakes = runCtx?.drainFollowUp() ?? [];
        if (!nextWakes.length || runCtx?.signal.aborted) return false;
        for (const item of nextWakes) {
          if (!allWakes.some((w) => w.wake_id === item.wake_id)) allWakes.push(item);
        }
        const built = await buildUser(
          agent,
          nextWakes,
          agent.type === "manager" ? seenPendingKeys : undefined,
          seenBriefKeys,
        );
        offset = built.offset;
        if (!built.hasItems) return false;
        recordPending(built.pending);
        recordBriefs(built.briefs);
        const nextConv = conversationOf(nextWakes, built.pending);
        if (nextConv) activeConversationId = nextConv;
        await appendJsonl(file, built.user);
        messages.push(built.user);
        return true;
      };

      const threshold = opts.config.compact_threshold_chars;
      const maybeCompact = async (force = false): Promise<boolean> => {
        const next = await compact(messages, threshold, force, opts.llm, runCtx?.signal);
        if (!next) return false;
        await writeJsonl(file, next);
        messages = next;
        return true;
      };

      const orphanCalls = unansweredToolCalls(messages);
      if (orphanCalls.length) await runTools(orphanCalls);
      if (runCtx?.signal.aborted) return;
      // 先补齐中断的工具结果，再追加退避期间的新输入，避免破坏工具调用顺序。
      if (!previous || built.hasItems) {
        await appendJsonl(file, built.user);
        messages.push(built.user);
      }
      const repaired = repairTranscript(messages);
      if (repaired.length !== messages.length || repaired.some((item, i) => item !== messages[i])) {
        await writeJsonl(file, repaired);
        messages = repaired;
      }

      const tools = toolsOf(agent.type);
      let finished = false;

      for (let step = 0; step < opts.config.max_steps; step += 1) {
        if (runCtx?.signal.aborted) return;
        const last = messages[messages.length - 1];
        if (!last) break;
        if (step === 0 && last.role === "assistant" && toolCallsOf(last).length === 0) {
          finished = true;
          break;
        }

        currentStep = step + 1;
        opts.onProgress?.(agent, currentStep, "model");
        await maybeCompact(false);

        let reply: Awaited<ReturnType<Llm["complete"]>> | null = null;
        let overflowRetried = false;
        let transientRetried = false;

        while (!reply) {
          if (runCtx?.signal.aborted) return;
          const sys = await getSystemPrompt();
          try {
            reply = await opts.llm.complete([{ role: "system", content: sys }, ...messages], tools, {
              signal: runCtx?.signal,
            });
          } catch (rawErr) {
            if (runCtx?.signal.aborted) return;
            const err = toLlmError(rawErr);
            if (err.contextOverflow && !overflowRetried) {
              overflowRetried = true;
              if (!await maybeCompact(true)) throw err;
              continue;
            }
            if (err.retryable && step > 0 && !transientRetried && (err.retryAfterMs ?? 0) <= MID_LOOP_RETRY_CAP_MS) {
              transientRetried = true;
              await sleepAbortable(Math.max(200, err.retryAfterMs ?? 250), runCtx?.signal);
              continue;
            }
            throw err;
          }
        }

        // 部分 OpenAI 兼容服务端在纯文本回复中会返回空数组 tool_calls: []，回传历史时若保留空数组会触发服务端 400 校验错误
        const validCalls = reply.tool_calls?.filter((item) => item && item.type === "function" && item.function);
        if (runCtx?.signal.aborted) return;
        if (validCalls?.length) {
          const ids = new Set(validCalls.map(call => call.id));
          if (ids.size !== validCalls.length || validCalls.some(call => !call.id || !call.function.name)) {
            throw new LlmError("工具调用缺少标识或存在重复 ID", false);
          }
        }
        const stored: ChatMessage = {
          role: "assistant",
          content: reply.content ?? null,
          ...(validCalls?.length ? { tool_calls: validCalls } : {}),
        };
        await appendJsonl(file, stored);
        messages.push(stored);

        const calls = toolCallsOf(stored);
        if (!calls.length) {
          if (step + 1 < opts.config.max_steps && await tryContinueFollowUp()) {
            continue;
          }
          finished = true;
          break;
        }

        await runTools(calls);
      }

      if (runCtx?.signal.aborted) return;

      if (!finished) {
        const remaining = unansweredToolCalls(messages);
        if (remaining.length) await runTools(remaining);
        if (runCtx?.signal.aborted) return;
        const note: ChatMessage = { role: "assistant", content: "达到步数上限，本轮结束" };
        await appendJsonl(file, note);
        messages.push(note);
      }

      await acknowledge(opts.link, agent, allWakes, deliveredPending, deliveredBriefs);
    },
  };
}

export type Loop = ReturnType<typeof createLoop>;
