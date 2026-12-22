import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { COMPACT_MARK, contentOf, repairTranscript } from "../context/index.js";
import * as io from "../io.js";
import { LlmError, type ChatMessage, type Llm } from "../llm/index.js";
import type { AgentRow } from "../registry/index.js";
import { createWakes, type Wake } from "../wakes/index.js";
import { createLoop } from "./index.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const tool = (id: string, name = "Read", args = "{}") =>
  ({ id, type: "function" as const, function: { name, arguments: args } });

function answer(content: string | null, ...calls: ReturnType<typeof tool>[]) {
  return { role: "assistant" as const, content, refusal: null, tool_calls: calls };
}

type Response = Awaited<ReturnType<Llm["complete"]>>;

async function fixture(type: AgentRow["type"] = "manager", threshold = 200_000, sharedRoot?: string, project = "pr_1") {
  const tmp = fileURLToPath(new URL("../../.tmp/", import.meta.url));
  await mkdir(tmp, { recursive: true });
  const root = sharedRoot ?? await mkdtemp(path.join(tmp, "prefix-"));
  if (!sharedRoot) dirs.push(root);
  const agent = { agent_id: project + "_ag_" + type, owner_id: "usr_" + type, type, project_id: project, enabled: true };
  const file = path.join(root, "agent", "conversations", agent.agent_id + ".jsonl");
  const requests: ChatMessage[][] = [];
  const summaries: ChatMessage[][] = [];
  const executed: string[] = [];
  const replies: (Response | Error)[] = [];
  const controller = new AbortController();
  const state = {
    maxSteps: 20,
    members: ["A", "B"],
    summary: () => answer("摘要：保留 T-007 和 /tasks/T-007"),
    follow: [] as Wake[],
  };
  const wake = (wake_id: string): Wake => ({
    wake_id, agent_id: agent.agent_id, agent_type: type, owner_id: agent.owner_id,
    due_at: 1_700_000_000_000, source: "message",
    ref: { item: { text: wake_id, conversation_id: "pr_1." + wake_id, seq: 1 } },
  });
  const sequences = new Map<string, number>();
  function run(id: string, ...extra: string[]) {
    const pending = [id, ...extra];
    const loop = createLoop({
      root, wakes: createWakes(root),
      config: {
        llm_model: "mock", llm_url: "http://127.0.0.1", llm_key: "test",
        llm_concurrency: 1, compact_threshold_chars: threshold, max_steps: state.maxSteps, backoff_base_seconds: 1,
      },
      llm: {
        async complete(messages) {
          if (contentOf(messages[0]).includes(COMPACT_MARK)) {
            summaries.push(messages);
            return state.summary();
          }
          requests.push(messages);
          const next = replies.shift();
          if (next instanceof Error) throw next;
          return next ?? answer("ok");
        },
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.project") return {
            members: state.members.map((name, i) => ({ name, online: i === 0 })),
            conversations: state.members.map(name => ({ conversation_id: "dm_" + name })),
          };
          if (cmd.cmd === "manager.pending") {
            const items = pending.map(text => {
              if (!sequences.has(text)) sequences.set(text, sequences.size + 1);
              return { conversation_id: "dm", seq: sequences.get(text), text };
            });
            return { items };
          }
          if (cmd.cmd === "avatar.pending") return { self_conversation_id: "self", manager_dm_id: "mgr" };
          if (cmd.cmd === "tool.call") {
            const args = cmd.args as { path?: string };
            if (args.path?.startsWith("/crabteam-agent/system")) return { ok: true, result: {} };
            executed.push(String(cmd.tool));
            if (cmd.tool === "unknown") throw new Error("unknown tool");
            return { ok: true, result: cmd.tool === "Read" ? "读".repeat(70_000) : "" };
          }
          return { ok: true };
        },
      },
    });
    return loop.run(agent, pending.map(wake), {
      signal: controller.signal,
      drainFollowUp() {
        const follow = state.follow.splice(0);
        pending.push(...follow.map(w => w.wake_id));
        return follow;
      },
    });
  }
  return { root, run, state, file, requests, summaries, executed, replies, wake, controller };
}

function expectPrefix(previous: ChatMessage[], next: ChatMessage[]) {
  expect(JSON.stringify(next.slice(0, previous.length))).toBe(JSON.stringify(previous));
  expect(repairTranscript(next)).toEqual(next);
}

it.each(["manager", "avatar"] as const)("%s 连续失败期间追加消息时保留原始工具结果，每条新消息只进上下文一次", async role => {
  const f = await fixture(role);
  const failure = new LlmError("限流", true, { retryAfterMs: 6000 });
  f.replies.push(answer(null, tool("saved", "Write")), failure, failure, answer("完成"));
  await expect(f.run("w1")).rejects.toThrow("限流");
  await expect(f.run("w1", "w2")).rejects.toThrow("限流");
  await f.run("w1", "w2", "w3");
  expect(f.executed).toEqual(["Write"]);
  expectPrefix(f.requests[1], f.requests[2]);
  expectPrefix(f.requests[2], f.requests[3]);
  const turns = f.requests[3].filter(m => m.role === "user").map(m => JSON.parse(contentOf(m)).crabteam_wake);
  expect(turns.map(batch => batch.map((m: { text: string }) => m.text))).toEqual([["w1"], ["w2"], ["w3"]]);
});

it.each(["manager", "avatar"] as const)("%s 多工具、追加入队、快照更新及重启后严格复用前缀", async role => {
  const f = await fixture(role);
  f.replies.push(
    answer("正在核验", tool("a"), tool("b", "unknown"), tool("c", "Write", "{bad"), tool("d", "Bash", "[]")),
    answer(null, tool("e", "get_project"), tool("f", "Read", JSON.stringify({ path: "a".repeat(15_000) }))),
    answer(""), answer("done"),
  );
  f.state.follow.push(f.wake("second"), f.wake("third"));
  await f.run("first");
  expect(f.executed).toEqual(["Read", "unknown", "get_project", "Read"]);
  expect(f.requests).toHaveLength(4);
  expect(JSON.stringify(f.requests[1])).toContain("unknown tool");
  expect(JSON.stringify(f.requests[1])).toContain("JSON 解析失败");
  f.state.members = ["C", "A-renamed"];
  await f.run("fourth");
  const latest = JSON.parse(contentOf(f.requests.at(-1)!.at(-1)!));
  expect(latest.members).toEqual([{ name: "C", online: true }, { name: "A-renamed", online: false }]);
  expect(latest.conversations[0].conversation_id).toBe("dm_C");
  expect(f.summaries).toHaveLength(0);
  for (let i = 1; i < f.requests.length; i++) expectPrefix(f.requests[i - 1], f.requests[i]);
  expect(JSON.stringify(await io.readJsonl(f.file))).not.toContain('"tool_calls":[]');
});

it.each(["manager", "avatar"] as const)("%s 剪枝只落盘一次，后续步骤和重启不重新展开", async role => {
  const f = await fixture(role, 42_000);
  f.replies.push(answer(null, tool("a")), answer("done"), answer(null, tool("b")), answer("done"));
  await f.run("one");
  await f.run("two");
  const after = f.requests.at(-1)!;
  expect(after.filter(m => m.role === "tool").map(m => JSON.parse(contentOf(m)).pruned)).toEqual([true, undefined]);
  expect((await io.readJsonl(f.file)).slice(0, -1)).toEqual(after.slice(1));
  await f.run("three");
  expectPrefix(after, f.requests.at(-1)!);
  expect(f.summaries).toHaveLength(0);
});

it("共享数据目录下并发运行的两个项目及各自的 Manager 与 Avatar 独立维护前缀", async () => {
  const first = await fixture();
  const all = [first, await fixture("avatar", 200_000, first.root),
    await fixture("manager", 200_000, first.root, "pr_2"), await fixture("avatar", 200_000, first.root, "pr_2")];
  await Promise.all(all.map(async (f, i) => {
    f.state.members = ["only-agent-" + i];
    f.replies.push(answer(null, tool("same-id", "get_project")));
    await f.run("first");
    await f.run("next");
  }));
  for (const [i, f] of all.entries()) {
    expect(f.requests).toHaveLength(3);
    expectPrefix(f.requests[0], f.requests[1]);
    expectPrefix(f.requests[1], f.requests[2]);
    const saved = JSON.stringify(await io.readJsonl(f.file));
    for (const j of all.keys()) expect(saved.includes("only-agent-" + j)).toBe(i === j);
  }
});

it("高频读取跨过旧折叠预算时不回写，真正过阈值才精简并持续复用", async () => {
  const f = await fixture("manager", 150_000);
  for (let i = 0; i < 6; i++) f.replies.push(answer(null, tool("rd-" + i)));
  await f.run("heavy");
  expect(f.requests).toHaveLength(7);
  expect(f.summaries).toHaveLength(0);
  for (let i = 1; i <= 5; ++i) expectPrefix(f.requests[i - 1], f.requests[i]);
  const final = f.requests[6];
  expect(final.filter(m => m.role === "tool").map(m => !!JSON.parse(contentOf(m)).pruned))
    .toEqual([true, true, true, false, false, false]);
  expect((await io.readJsonl(f.file)).slice(0, -1)).toEqual(final.slice(1));
  await f.run("next");
  expectPrefix(final, f.requests.at(-1)!);
});

it("中途退出后仅补齐未完成的工具，达到步数上限后仍保留前缀", async () => {
  const f = await fixture();
  await io.writeJsonl(f.file, [
    { role: "user", content: JSON.stringify({ wake_id: "w1" }) },
    answer(null, tool("done", "Write"), tool("missing", "Cp")),
    { role: "tool", tool_call_id: "done", content: "{}" },
  ]);
  f.state.maxSteps = 1;
  f.replies.push(answer(null, tool("next", "BashPoll")));
  await f.run("w1");
  expect(f.executed).toEqual(["Cp", "BashPoll"]);
  await f.run("w2");
  expectPrefix(f.requests[0], f.requests[1]);
  expect(contentOf(f.requests[1].at(-2)!)).toContain("达到步数上限");
});

it("同一批次的重复调用 ID 在执行工具前被拒绝", async () => {
  const f = await fixture();
  f.replies.push(answer(null, tool("dup", "Write"), tool("dup", "Write")));
  await expect(f.run("w1")).rejects.toThrow("重复 ID");
  expect(f.executed).toEqual([]);
  expect(await io.readJsonl(f.file)).toHaveLength(1);
});

it.each(["429", "500", "timeout"])("瞬时错误 %s 重试请求一致且不重做工具", async status => {
  const f = await fixture();
  f.replies.push(answer(null, tool("id", "Cp")), new LlmError(status, true), answer(null));
  await f.run("w1");
  expect(f.requests).toHaveLength(3);
  expect(f.requests[2]).toEqual(f.requests[1]);
  expect(f.executed).toEqual(["Cp"]);
});

const previous = [
  { role: "user", content: "T-007 /tasks/T-007 " + "x".repeat(5_000) },
  { role: "assistant", content: "ok" },
];

it.each(["empty", "failed", "cancelled", "write"])("摘要处理失败 %s 不覆盖原会话", async failure => {
  const f = await fixture("manager", 2_000);
  await io.writeJsonl(f.file, previous);
  f.state.summary = () => {
    if (failure === "failed") throw new Error("summary failure");
    if (failure === "cancelled") f.controller.abort();
    return answer(failure === "empty" ? "  " : "摘要：已更新");
  };
  if (failure === "write") vi.spyOn(io, "writeJsonl").mockRejectedValueOnce(new Error("disk full"));
  if (failure === "cancelled") await f.run("w");
  else await expect(f.run("w")).rejects.toThrow(/摘要为空|summary failure|disk full/);
  const saved = await io.readJsonl(f.file);
  expect(saved.slice(0, 2)).toEqual(previous);
  expect(saved).toHaveLength(3);
  expect(f.requests).toHaveLength(0);
  expect(f.summaries).toHaveLength(1);
});

it("损坏的会话不作为空历史继续写入", async () => {
  const f = await fixture();
  await io.writeJsonl(f.file, previous);
  await writeFile(f.file, "{bad", { flag: "a" });
  const original = await readFile(f.file);
  await expect(f.run("w")).rejects.toThrow();
  expect(await readFile(f.file)).toEqual(original);
});

it("紧急压缩失败时不会无限重试或反复压缩同一摘要", async () => {
  const f = await fixture();
  await io.writeJsonl(f.file, previous);
  const overflow = new LlmError("context_length_exceeded", false, { contextOverflow: true });
  f.replies.push(overflow, overflow);
  await expect(f.run("w")).rejects.toThrow("context_length_exceeded");
  expect(f.requests).toHaveLength(2);
  expect(f.summaries).toHaveLength(1);
  expect(contentOf(f.requests[1][1])).toContain("/tasks/T-007");
  expect(f.requests[1].at(-1)).toEqual(f.requests[0].at(-1));
  const saved = await io.readJsonl(f.file);
  f.replies.push(overflow);
  await expect(f.run("w")).rejects.toThrow("context_length_exceeded");
  expect(await io.readJsonl(f.file)).toEqual(saved);
  expect(f.requests[2]).toEqual(f.requests[1]);
  expect(f.summaries).toHaveLength(1);
});
