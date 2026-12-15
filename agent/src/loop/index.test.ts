import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeJsonl, readJsonl } from "../io.js";
import { LlmError, type ChatMessage, type Llm } from "../llm/index.js";
import type { AgentRow } from "../registry/index.js";
import { createWakes, type Wake } from "../wakes/index.js";
import { createLoop } from "./index.js";

const tmpRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../.tmp");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(tmpRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tmpRoot, "loop-"));
  dirs.push(dir);
  return dir;
}

const managerAgent: AgentRow = {
  agent_id: "ag_mgr",
  team_id: "tm_1",
  owner_id: "usr_admin",
  type: "manager",
  enabled: true,
};

function makeWake(id: string, source: Wake["source"] = "message"): Wake {
  return {
    wake_id: id,
    agent_id: "ag_mgr",
    owner_id: "usr_admin",
    agent_type: "manager",
    due_at: 1_700_000_000_000,
    source,
    ref: { conversation_id: "tm_1.dm" },
  };
}

describe("loop", () => {
  it("单步定义为完整 ReAct 周期，工具参数 JSON 非法时反馈错误供模型自愈", async () => {
    const root = await makeRoot();
    const wakes = createWakes(root);
    let llmCalls = 0;
    let toolExecs = 0;
    let memoryReads = 0;

    const llm: Llm = {
      async complete(messages) {
        llmCalls += 1;
        if (llmCalls === 1) {
          return {
            role: "assistant",
            content: null,
            refusal: null,
            tool_calls: [{
              id: "call_bad",
              type: "function",
              function: { name: "send_message", arguments: "{broken_json" },
            }],
          };
        }
        if (llmCalls === 2) {
          const lastTool = messages.filter((m) => m.role === "tool").at(-1);
          expect(String(lastTool?.content)).toContain("JSON 解析失败");
          return {
            role: "assistant",
            content: null,
            refusal: null,
            tool_calls: [{
              id: "call_ok",
              type: "function",
              function: { name: "send_message", arguments: JSON.stringify({ conversation_id: "tm_1.dm", text: "已修正" }) },
            }],
          };
        }
        return { role: "assistant", content: "完成", refusal: null };
      },
    };

    const acked: Record<string, unknown>[] = [];
    const loop = createLoop({
      root,
      llm,
      wakes,
      config: {
        llm_url: "http://127.0.0.1",
        llm_key: "k",
        llm_model: "m",
        llm_concurrency: 1,
        max_steps: 3,
        backoff_base_seconds: 1,
        compact_threshold_chars: 50_000,
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.team") return { utc_offset: 8, members: [], conversations: [] };
          if (cmd.cmd === "manager.pending") {
            return { items: [{ conversation_id: "tm_1.dm", seq: 1, text: "你好" }], last_time_wake_at: null };
          }
          if (cmd.cmd === "manager.ack") {
            acked.push(cmd);
            return { ok: true };
          }
          if (cmd.cmd === "tool.call") {
            const args = cmd.args as { path?: string };
            if (cmd.tool === "Read" && args.path === "/crabteam-agent/system/memory.md") memoryReads += 1;
            if (cmd.tool === "send_message") toolExecs += 1;
            return { ok: true, result: {} };
          }
          return { ok: true };
        },
      },
    });

    await loop.run(managerAgent, [makeWake("w1")]);
    expect(llmCalls).toBe(3);
    expect(toolExecs).toBe(1);
    expect(memoryReads).toBe(1);
    expect(acked).toHaveLength(1);
    expect(acked[0]?.delivered).toEqual({ "tm_1.dm": 1 });
  });

  it("当前轮工具事务完成后通过 followUp 无缝续接运行期间排队的新消息并合并 ack", async () => {
    const root = await makeRoot();
    const wakes = createWakes(root);
    let pendingList = [{ conversation_id: "tm_1.dm", seq: 1, text: "第一条指令" }];
    let drainedOnce = false;
    const seenPrompts: string[] = [];
    const acked: Record<string, unknown>[] = [];

    const llm: Llm = {
      async complete(messages) {
        seenPrompts.push(JSON.stringify(messages));
        if (seenPrompts.length === 1) {
          return {
            role: "assistant",
            content: null,
            refusal: null,
            tool_calls: [{
              id: "c1",
              type: "function",
              function: { name: "get_project", arguments: JSON.stringify({ team_id: "tm_1" }) },
            }],
          };
        }
        if (seenPrompts.length === 2) {
          return { role: "assistant", content: "第一条已完成", refusal: null };
        }
        return { role: "assistant", content: "后续消息已无缝处理", refusal: null };
      },
    };

    const loop = createLoop({
      root,
      llm,
      wakes,
      config: {
        llm_url: "http://127.0.0.1",
        llm_key: "k",
        llm_model: "m",
        llm_concurrency: 1,
        max_steps: 6,
        backoff_base_seconds: 1,
        compact_threshold_chars: 50_000,
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.team") return { utc_offset: 0, members: [], conversations: [] };
          if (cmd.cmd === "manager.pending") return { items: pendingList, last_time_wake_at: null };
          if (cmd.cmd === "manager.ack") {
            acked.push(cmd);
            return { ok: true };
          }
          return { ok: true, result: {} };
        },
      },
    });

    const controller = new AbortController();
    await loop.run(managerAgent, [makeWake("w1")], {
      signal: controller.signal,
      drainFollowUp() {
        if (drainedOnce) return [];
        drainedOnce = true;
        pendingList = [
          { conversation_id: "tm_1.dm", seq: 1, text: "第一条指令" },
          { conversation_id: "tm_1.dm", seq: 2, text: "补充后续消息" },
        ];
        return [makeWake("w2")];
      },
    });

    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[1]).not.toContain("补充后续消息");
    expect(seenPrompts[2]).toContain("补充后续消息");
    expect(acked[0]?.delivered).toEqual({ "tm_1.dm": 2 });
  });

  it("遇到上下文超限错误时自动紧急压缩并完成重试，且中途瞬时错误自动微重试", async () => {
    const root = await makeRoot();
    const wakes = createWakes(root);
    const convFile = path.join(root, "agent", "conversations", `${managerAgent.agent_id}.jsonl`);
    await writeJsonl(convFile, [
      { role: "user", content: `早期对话_${"甲".repeat(1_000)}` },
      { role: "assistant", content: "早期回复" },
    ]);

    let stepCalls = 0;
    let compactCalls = 0;
    let step2TransientThrown = false;

    const llm: Llm = {
      async complete(messages) {
        const sys = String(messages[0]?.content ?? "");
        if (sys.includes("crabteam_compact")) {
          compactCalls += 1;
          return { role: "assistant", content: "摘要：早期对话已归档", refusal: null };
        }
        stepCalls += 1;
        if (stepCalls === 1) {
          throw new LlmError("maximum context length exceeded", false, { contextOverflow: true });
        }
        if (stepCalls === 2) {
          return {
            role: "assistant",
            content: null,
            refusal: null,
            tool_calls: [{
              id: "c_proj",
              type: "function",
              function: { name: "get_project", arguments: JSON.stringify({ team_id: "tm_1" }) },
            }],
          };
        }
        if (stepCalls === 3 && !step2TransientThrown) {
          step2TransientThrown = true;
          throw new LlmError("502 Bad Gateway", true);
        }
        return { role: "assistant", content: "恢复成功", refusal: null };
      },
    };

    const loop = createLoop({
      root,
      llm,
      wakes,
      config: {
        llm_url: "http://127.0.0.1",
        llm_key: "k",
        llm_model: "m",
        llm_concurrency: 1,
        max_steps: 6,
        backoff_base_seconds: 1,
        compact_threshold_chars: 100_000,
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.team") return { utc_offset: 0, members: [], conversations: [] };
          if (cmd.cmd === "manager.pending") return { items: [], last_time_wake_at: null };
          return { ok: true, result: {} };
        },
      },
    });

    await loop.run(managerAgent, [makeWake("w_overflow")]);
    expect(compactCalls).toBe(1);
    expect(step2TransientThrown).toBe(true);
    const saved = (await readJsonl(convFile)) as ChatMessage[];
    expect(String(saved[0]?.content)).toContain("摘要：早期对话已归档");
    expect(String(saved.at(-1)?.content)).toBe("恢复成功");
  });

  it("连续相同非轮询工具调用触发死循环保护", async () => {
    const root = await makeRoot();
    const wakes = createWakes(root);
    let hubExecs = 0;
    let step = 0;
    let sawGuard = false;

    const llm: Llm = {
      async complete(messages) {
        step += 1;
        const lastTool = messages.filter((m) => m.role === "tool").at(-1);
        if (lastTool && String(lastTool.content).includes("连续重复调用")) {
          sawGuard = true;
          return { role: "assistant", content: "停止重复", refusal: null };
        }
        return {
          role: "assistant",
          content: null,
          refusal: null,
          tool_calls: [{
            id: `dup_${step}`,
            type: "function",
            function: { name: "LS", arguments: JSON.stringify({ path: "/crabteam-public/" }) },
          }],
        };
      },
    };

    const loop = createLoop({
      root,
      llm,
      wakes,
      config: {
        llm_url: "http://127.0.0.1",
        llm_key: "k",
        llm_model: "m",
        llm_concurrency: 1,
        max_steps: 8,
        backoff_base_seconds: 1,
        compact_threshold_chars: 50_000,
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.team") return { utc_offset: 0, members: [], conversations: [] };
          if (cmd.cmd === "manager.pending") return { items: [], last_time_wake_at: null };
          if (cmd.cmd === "tool.call" && cmd.tool === "LS") hubExecs += 1;
          return { ok: true, result: { entries: [] } };
        },
      },
    });

    await loop.run(managerAgent, [makeWake("w_doom")]);
    expect(sawGuard).toBe(true);
    expect(hubExecs).toBe(2);
  });

  it("按团队配置的 language 将默认英文或中文语言要求注入系统提示词与唤醒载荷", async () => {
    const root = await makeRoot();
    const wakes = createWakes(root);
    const state: { language?: string } = {};
    const seenSys: string[] = [];
    const seenUsers: string[] = [];

    const llm: Llm = {
      async complete(messages) {
        const sys = messages.find((m) => m.role === "system");
        const usr = [...messages].reverse().find((m) => m.role === "user");
        seenSys.push(typeof sys?.content === "string" ? sys.content : "");
        seenUsers.push(typeof usr?.content === "string" ? usr.content : "");
        return { role: "assistant", content: "ok", refusal: null };
      },
    };

    const loop = createLoop({
      root,
      llm,
      wakes,
      config: {
        llm_url: "http://127.0.0.1",
        llm_key: "k",
        llm_model: "m",
        llm_concurrency: 1,
        max_steps: 4,
        backoff_base_seconds: 1,
        compact_threshold_chars: 50_000,
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.team") {
            return {
              utc_offset: 0,
              ...(state.language ? { language: state.language } : {}),
              members: [],
              conversations: [],
            };
          }
          if (cmd.cmd === "manager.pending") {
            return { items: [{ conversation_id: "tm_1.dm", seq: 1, text: "hi" }], last_time_wake_at: null };
          }
          return { ok: true, result: { entries: [] } };
        },
      },
    });

    await loop.run(managerAgent, [makeWake("w_lang_en")]);
    expect(seenSys[0]).toContain("English, en");
    expect(JSON.parse(seenUsers[0]).language).toBe("en");

    state.language = "zh-CN";
    await loop.run({ ...managerAgent, agent_id: "ag_mgr_zh", team_id: "tm_2" }, [makeWake("w_lang_zh")]);
    expect(seenSys[1]).toContain("简体中文（zh-CN）");
    expect(JSON.parse(seenUsers[1]).language).toBe("zh-CN");
  });

  it("拒绝工具参数中伪造的跨团队 team_id", async () => {
    const root = await makeRoot();
    const wakes = createWakes(root);
    let step = 0;
    const forwarded: Record<string, unknown>[] = [];
    let blockedError = "";

    const llm: Llm = {
      async complete(messages) {
        step += 1;
        if (step === 1) {
          return {
            role: "assistant",
            content: null,
            refusal: null,
            tool_calls: [{
              id: "c_cross",
              type: "function",
              function: {
                name: "Read",
                arguments: JSON.stringify({ team_id: "tm_other", path: "/crabteam-agent/data/secret.md" }),
              },
            }],
          };
        }
        const lastTool = messages.filter((m) => m.role === "tool").at(-1);
        blockedError = String(lastTool?.content ?? "");
        return { role: "assistant", content: "结束", refusal: null };
      },
    };

    const loop = createLoop({
      root,
      llm,
      wakes,
      config: {
        llm_url: "http://127.0.0.1",
        llm_key: "k",
        llm_model: "m",
        llm_concurrency: 1,
        max_steps: 4,
        backoff_base_seconds: 1,
        compact_threshold_chars: 50_000,
      },
      link: {
        async callHub(cmd) {
          if (cmd.cmd === "context.team") return { utc_offset: 0, members: [], conversations: [] };
          if (cmd.cmd === "manager.pending") return { items: [], last_time_wake_at: null };
          if (cmd.cmd === "tool.call") {
            const args = cmd.args as { team_id?: string };
            if (args.team_id === "tm_other") forwarded.push(cmd);
          }
          return { ok: true, result: { entries: [] } };
        },
      },
    });

    await loop.run(managerAgent, [makeWake("w_cross")]);
    expect(forwarded).toHaveLength(0);
    expect(blockedError).toContain("team_id 不匹配");
  });
});
