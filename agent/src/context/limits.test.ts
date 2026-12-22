import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { applyCompactionPlan, boundToolResult, buildCompactionRequest, charsOf, contentOf, planCompaction, repairTranscript } from "./index.js";
import type { ChatMessage } from "../llm/index.js";

const wake = (id: number, type = "message"): ChatMessage => ({
  role: "user",
  content: JSON.stringify({
    wake_id: "w" + id, members: [{ name: "甲", online: !!(id % 2) }], conversations: [{ id }],
    self_conversation_id: "dm", language: "zh-CN", crabteam_wake: [{ type, text: "请核对 🦀 " + id }],
  }),
});

function batch(id: number, outputs: string[]): ChatMessage[] {
  const calls = outputs.map((_, i) => ({
    type: "function" as const, id: "c" + id + "_" + i,
    function: { name: i % 2 === 0 ? "Read" : "Bash", arguments: JSON.stringify({ i }) },
  }));
  return [
    { role: "assistant", content: null, tool_calls: calls },
    ...outputs.map((content, i) => ({ role: "tool" as const, tool_call_id: calls[i].id, content })),
  ];
}

const sizes = [1_000, 5_000, 10_000, 20_000, 50_000, 100_000, 150_000, 180_000, 199_000,
  199_999, 200_000, 200_001, 250_000, 400_000, 500_000, 1_000_000];

it.each(sizes)("按实际消息序列化长度 %i 触发剪枝或摘要", size => {
  const messages: ChatMessage[] = [wake(1), { role: "assistant", content: "" }, wake(2)];
  messages[1].content = "x".repeat(size - charsOf(messages));
  expect(charsOf(messages)).toBe(size);
  const plan = planCompaction(messages, 200_000);
  expect(Boolean(plan)).toBe(size > 200_000);
  if (!plan) return;
  expect(plan.early.length > 0).toBe(size > 200_001);
  const result = applyCompactionPlan(plan, "摘要：已核对");
  expect(result.at(-1)).toBe(messages.at(-1));
  expect(planCompaction(result, 200_000)).toBeNull();
});

it("空历史、单条唤醒和无法切分的超大尾批不丢内容", () => {
  for (const items of [[], [wake(1)], [wake(2), ...batch(2, ["x".repeat(48_000), "y".repeat(48_000)])]]) {
    expect(planCompaction(items, 10)).toBeNull();
    expect(planCompaction(items, 10, { force: true })).toBeNull();
  }
});

it.each([499, 500, 501, 47_999, 48_000, 48_001])("工具结果 %i 字符的截断和集中折叠边界", size => {
  const value = { ok: true, result: "" };
  value.result = "x".repeat(size - JSON.stringify(value).length);
  const output = boundToolResult(value);
  expect(JSON.parse(output).result.length === value.result.length).toBe(size <= 48_000);
  expect(output.length).toBeLessThanOrEqual(48_000);
  const latest = batch(1, ["new".repeat(1_200), "tail"]);
  const oldWake = { role: "user" as const, content: JSON.stringify({ members: ["x".repeat(6_000)], crabteam_wake: [] }) };
  const history = [oldWake, ...batch(0, [output]), wake(1), ...latest];
  expect(planCompaction(history, 200_000)).toBeNull();
  const plan = planCompaction(history, 6_000)!;
  expect(plan.recent.slice(-latest.length)).toEqual(latest);
  const old = plan.recent.find(m => m.role === "tool" && m.tool_call_id === "c0_0");
  expect(old && !!JSON.parse(contentOf(old)).pruned).toBe(size > 500);
});

it("复杂 JSON 预览二次转义后仍符合首次写入上限", () => {
  const text = "🦀 中文 English\n\t\"\\\u0000 const a = {b:42}; ".repeat(5_000);
  const bounded = boundToolResult({ ok: false, error: text, result: { nested: [text, text, text] } });
  expect(bounded.length).toBeLessThanOrEqual(48_000);
  expect(JSON.parse(bounded)).toMatchObject({ ok: false, truncated: true });
});

it("一千组固定种子的上下文序列保留最近唤醒和完整事务", () => {
  for (let seed = 1; seed <= 1_000; seed++) {
    let state = seed;
    const pick = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor(state / 2 ** 32 * n);
    };
    const threshold = [2_000, 6_000, 10_000, 20_000, 200_000][seed % 5];
    let messages: ChatMessage[] = [];
    for (let i = 0; i < 6; i++) {
      const before = JSON.stringify(messages);
      const kinds = ["member_message", "avatar_reply", "todo_brief", "time", "schedule", "test"];
      const current = wake(seed * 10 + i, kinds[pick(kinds.length)]);
      const tools = batch(i, Array.from({ length: 1 + pick(4) }, () => {
        const payload = ["🦀", "中文", "abc", "\n\t", "\\\""][pick(5)].repeat(pick(600));
        return JSON.stringify(pick(4) ? { ok: true, result: [{ payload }] } : { ok: false, error: payload });
      }));
      messages.push(current, ...tools);
      const size = charsOf(messages);
      const plan = planCompaction(messages, threshold);
      if (size <= threshold) assert.equal(plan, null, "seed " + seed);
      if (plan) {
        messages = applyCompactionPlan(plan, "摘要：保留关键任务");
        assert.ok(charsOf(messages) < size, "seed " + seed);
      } else {
        assert.equal(JSON.stringify(messages.slice(0, -tools.length - 1)), before);
      }
      assert.deepEqual(messages.slice(-tools.length - 1), [current, ...tools]);
      assert.deepEqual(repairTranscript(messages), messages);
      messages.push({ role: "assistant", content: "done" });
    }
  }
}, 30_000);

it("旧摘要、任务标识和原始工具证据都进入滚动摘要请求，最近一轮保持可解析", () => {
  const data = JSON.stringify({ ok: true, result: "x".repeat(500) + "task-proof:T-007" + "y".repeat(4_000) });
  const latest = wake(3, "todo_brief");
  const messages: ChatMessage[] = [
    { role: "user", content: "摘要：/tasks/T-007 待审核" }, wake(2), ...batch(1, [data]),
    { role: "assistant", content: "a".repeat(4_000) }, latest,
  ];
  const plan = planCompaction(messages, 3_000)!;
  const request = buildCompactionRequest(plan.early, 3_000);
  expect(contentOf(request[1])).toContain("/tasks/T-007 待审核");
  expect(contentOf(request[1])).toContain("task-proof:T-007");
  const result = applyCompactionPlan(plan, "T-007 待审核");
  expect(result.at(-1)).toEqual(latest);
  expect(planCompaction(result, 3_000)).toBeNull();
});

it("单轮连续工具调用跨越多个摘要周期，历史有界且不反复压缩同一摘要", () => {
  let messages = [wake(1)];
  let summaries = 0;
  for (let i = 0; i < 1_000; i++) {
    const latest = batch(i, ["x".repeat(450)]);
    messages.push(...latest);
    const plan = planCompaction(messages, 6_000);
    if (plan) {
      summaries++;
      assert.ok(plan.early.length > 1);
      messages = applyCompactionPlan(plan, "摘要：T-007 未关闭");
      assert.equal(planCompaction(messages, 6_000), null);
    }
    assert.ok(charsOf(messages) <= 6_000);
    assert.deepEqual(messages.slice(-2), latest);
    assert.equal(messages.filter(m => contentOf(m).startsWith("摘要：")).length, summaries ? 1 : 0);
  }
  expect(summaries).toBeGreaterThan(10);
});
