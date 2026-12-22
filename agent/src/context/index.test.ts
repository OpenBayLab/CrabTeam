import { describe, expect, it } from "vitest";
import {
  applyCompactionPlan,
  boundToolResult,
  buildCompactionRequest,
  COMPACT_MARK,
  normalizeCompactionSummary,
  planCompaction,
  charsOf,
  repairTranscript,
  slimHistoricalWake,
  unansweredToolCalls,
} from "./index.js";
import type { ChatMessage } from "../llm/index.js";

function assistantWithCalls(ids: string[]): ChatMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: ids.map((id) => ({
      id,
      type: "function" as const,
      function: { name: "Read", arguments: JSON.stringify({ path: `/crabteam-agent/${id}` }) },
    })),
  };
}

describe("context", () => {
  it("检测崩溃后半截未完成的 tool_calls，忽略已回答项", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "hi" },
      assistantWithCalls(["c1", "c2", "c3"]),
      { role: "tool", tool_call_id: "c1", content: JSON.stringify({ ok: true }) },
    ];
    expect(unansweredToolCalls(messages).map((item) => item.id)).toEqual(["c2", "c3"]);
  });

  it("修复历史中孤立的 tool 消息与缺失的 tool 响应", () => {
    const messages: ChatMessage[] = [
      { role: "tool", tool_call_id: "orphan", content: "{}" },
      { role: "user", content: "start" },
      assistantWithCalls(["c1", "c2"]),
      { role: "tool", tool_call_id: "c1", content: JSON.stringify({ ok: true }) },
      { role: "tool", tool_call_id: "c1", content: JSON.stringify({ ok: false }) },
      { role: "user", content: "next" },
    ];
    const repaired = repairTranscript(messages);
    expect(repaired.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
    const missing = JSON.parse(String((repaired[3] as { content: string }).content)) as { ok: boolean; error: string };
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("中断");
  });

  it("超大单次工具输出保持合法 JSON 并保留头尾预览", () => {
    const big = `HEAD_${"x".repeat(60_000)}_TAIL`;
    const bounded = boundToolResult({ ok: true, result: { content: big } }, 4_000);
    expect(bounded.length).toBeLessThanOrEqual(4_000);
    const parsed = JSON.parse(bounded) as { result?: { content?: string }; truncated?: boolean; preview_head?: string };
    const text = parsed.result?.content ?? parsed.preview_head ?? "";
    expect(text).toContain("HEAD_");
  });

  it("未超限时保留全部唤醒，超限时仅剥离历史快照", () => {
    const oldWake = JSON.stringify({
      project_id: "pr_1",
      agent_type: "manager",
      wake_id: "w1",
      members: [{ user_id: "u1", display_name: "甲" }],
      conversations: [{ conversation_id: "pr_1.c1", type: "group" }],
      now: "2026-06-01 10:00:00",
      timezone: "UTC+8",
      crabteam_wake: [{ type: "member_message", text: "旧消息" }],
    });
    const newWake = JSON.stringify({
      project_id: "pr_1",
      agent_type: "manager",
      wake_id: "w2",
      members: [{ user_id: "u1", display_name: "甲" }],
      conversations: [{ conversation_id: "pr_1.c1", type: "group" }],
      now: "2026-06-01 10:05:00",
      timezone: "UTC+8",
      crabteam_wake: [{ type: "member_message", text: "新消息" }],
    });
    expect(slimHistoricalWake(oldWake)).not.toContain("\"members\"");
    const history: ChatMessage[] = [
      { role: "user", content: oldWake },
      { role: "assistant", content: "收到" },
      { role: "user", content: newWake },
    ];
    expect(planCompaction(history, 20_000)).toBeNull();
    const plan = planCompaction(history, charsOf(history) - 1)!;
    expect(plan.early).toEqual([]);
    const projected = applyCompactionPlan(plan);
    expect(String(projected[0]?.content)).not.toContain("\"members\"");
    expect(String(projected[0]?.content)).toContain("旧消息");
    expect(String(projected[2]?.content)).toContain("\"members\"");
  });

  it("第一层剪枝折叠旧轮次大体积工具输出，保留当前尾部批次完整输出", () => {
    const bulky = JSON.stringify({ ok: true, result: { content: "A".repeat(4_000) } });
    const latest = JSON.stringify({ ok: true, result: { content: "B".repeat(4_000) } });
    const plan = planCompaction([
      { role: "user", content: "turn1" },
      assistantWithCalls(["old_call"]),
      { role: "tool", tool_call_id: "old_call", content: bulky },
      { role: "assistant", content: "done1" },
      { role: "user", content: "turn2" },
      assistantWithCalls(["new_call"]),
      { role: "tool", tool_call_id: "new_call", content: latest },
    ], 6_000)!;
    expect(plan.early).toEqual([]);
    const projected = applyCompactionPlan(plan);
    const oldTool = JSON.parse(String(projected[2]?.content)) as { pruned?: boolean };
    const newTool = JSON.parse(String(projected[6]?.content)) as { pruned?: boolean; result?: { content?: string } };
    expect(oldTool.pruned).toBe(true);
    expect(newTool.pruned).toBeUndefined();
    expect(newTool.result?.content?.length).toBe(4_000);
  });

  it("第二层滚动压缩切在合法轮次边界并规范化摘要前缀", () => {
    const turns: ChatMessage[] = [];
    for (let i = 0; i < 6; i += 1) {
      turns.push({ role: "user", content: `消息_${i}_${"甲".repeat(800)}` });
      turns.push({ role: "assistant", content: `回复_${i}` });
    }
    const plan = planCompaction(turns, 5_000);
    expect(plan).not.toBeNull();
    expect(plan!.early.length).toBeGreaterThan(0);
    expect(plan!.recent[0]?.role).toBe("user");
    const req = buildCompactionRequest(plan!.early, 5_000);
    expect(String(req[0]?.content)).toContain(COMPACT_MARK);
    const compacted = applyCompactionPlan(plan!, "阶段目标已确认");
    expect(String(compacted[0]?.content)).toBe("摘要：阶段目标已确认");
    expect(normalizeCompactionSummary("摘要：已有前缀")).toBe("摘要：已有前缀");
  });

  it("单轮多工具溢出时强制紧急压缩保留最近工具调用对", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "大型单轮任务" },
      assistantWithCalls(["c1"]),
      { role: "tool", tool_call_id: "c1", content: JSON.stringify({ ok: true, result: "X".repeat(3_000) }) },
      assistantWithCalls(["c2"]),
      { role: "tool", tool_call_id: "c2", content: JSON.stringify({ ok: true, result: "Y".repeat(500) }) },
    ];
    const plan = planCompaction(messages, 2_000, { force: true });
    expect(plan).not.toBeNull();
    const next = applyCompactionPlan(plan!, "摘要：c1 已完成");
    const repaired = repairTranscript(next);
    expect(repaired[0]?.role).toBe("user");
    expect(String(repaired[0]?.content)).toContain("摘要：c1 已完成");
    expect(repaired.slice(1)).toEqual([messages[0], ...messages.slice(-2)]);
  });
});
