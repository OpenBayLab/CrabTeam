import { applyCompactionPlan, buildCompactionRequest, charsOf, planCompaction } from "../context/index.js";
import { LlmError, type ChatMessage, type Llm } from "../llm/index.js";

export async function compact(messages: ChatMessage[], threshold: number, force: boolean, llm: Llm, signal?: AbortSignal) {
  const plan = planCompaction(messages, threshold, { force });
  if (!plan) return null;
  let summary: string | undefined;
  if (plan.early.length) {
    const req = buildCompactionRequest(plan.early, threshold);
    const reply = await llm.complete(req, [], { signal });
    if (signal?.aborted) return null;
    summary = reply.content?.trim();
    if (!summary || summary === "摘要：") throw new LlmError("摘要为空", false);
  }
  const next = applyCompactionPlan(plan, summary);
  if (charsOf(next) >= charsOf(messages)) return null;
  return next;
}
