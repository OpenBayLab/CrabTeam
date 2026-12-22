import { afterEach, describe, expect, it } from "vitest";
import { createScheduler } from "./index.js";
import type { AgentRow } from "../registry/index.js";
import type { Wake } from "../wakes/index.js";

function agent(id: string, owner: string, type: AgentRow["type"] = "manager"): AgentRow {
  return { agent_id: id, project_id: "pr_1", owner_id: owner, type, enabled: true };
}

function wake(id: string, agentId: string, owner: string, extra: Partial<Wake> = {}): Wake {
  return {
    wake_id: id,
    agent_id: agentId,
    owner_id: owner,
    agent_type: extra.agent_type ?? "manager",
    due_at: extra.due_at ?? Date.parse("2026-01-01T00:00:00.000Z"),
    source: extra.source ?? "message",
    ref: extra.ref ?? {},
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(fn: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error("waitUntil 超时");
}

describe("scheduler", () => {
  const holds: (() => void)[] = [];
  afterEach(() => {
    for (const release of holds.splice(0)) release();
  });

  it("manager 队列非空时不取 avatar", async () => {
    const order: string[] = [];
    const scheduler = createScheduler({
      concurrency: 1,
      async run(row) {
        order.push(row.agent_id);
      },
    });
    scheduler.enqueue(agent("av_1", "usr_b", "avatar"), [wake("w_av", "av_1", "usr_b", { agent_type: "avatar" })]);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w_mg", "mg_1", "usr_a")]);
    scheduler.setOnline("usr_a", true);
    scheduler.setOnline("usr_b", true);
    await waitUntil(() => order.length === 2);
    expect(order).toEqual(["mg_1", "av_1"]);
  });

  it("manager 新入队后下一个空位回到 manager", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      holds.push(resolve);
    });
    const scheduler = createScheduler({
      concurrency: 1,
      async run(row) {
        order.push(row.agent_id);
        if (row.agent_id === "av_1") await gate;
      },
    });
    scheduler.seedOnline(["usr_a", "usr_b"]);
    scheduler.enqueue(agent("av_1", "usr_b", "avatar"), [wake("w_av", "av_1", "usr_b", { agent_type: "avatar" })]);
    await waitUntil(() => order[0] === "av_1");
    scheduler.enqueue(agent("av_2", "usr_b", "avatar"), [wake("w_av2", "av_2", "usr_b", { agent_type: "avatar" })]);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w_mg", "mg_1", "usr_a")]);
    release();
    await waitUntil(() => order.length === 3);
    expect(order).toEqual(["av_1", "mg_1", "av_2"]);
  });

  it("同队列按 owner 轮转，同一 owner 的多个 agent 不能连续占满", async () => {
    const order: string[] = [];
    const scheduler = createScheduler({
      concurrency: 1,
      async run(row) {
        order.push(row.agent_id);
      },
    });
    scheduler.enqueue(agent("a1", "usr_a"), [wake("w1", "a1", "usr_a")]);
    scheduler.enqueue(agent("a2", "usr_a"), [wake("w2", "a2", "usr_a")]);
    scheduler.enqueue(agent("b1", "usr_b"), [wake("w3", "b1", "usr_b")]);
    scheduler.setOnline("usr_a", true);
    scheduler.setOnline("usr_b", true);
    await waitUntil(() => order.length === 3);
    expect(order[0]).toBe("a1");
    expect(order[1]).toBe("b1");
    expect(order[2]).toBe("a2");
  });

  it("并发上限", async () => {
    let inflight = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      holds.push(resolve);
    });
    const scheduler = createScheduler({
      concurrency: 2,
      async run() {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await gate;
        inflight -= 1;
      },
    });
    scheduler.enqueue(agent("g1", "u1"), [wake("w1", "g1", "u1")]);
    scheduler.enqueue(agent("g2", "u2"), [wake("w2", "g2", "u2")]);
    scheduler.enqueue(agent("g3", "u3"), [wake("w3", "g3", "u3")]);
    scheduler.setOnline("u1", true);
    scheduler.setOnline("u2", true);
    scheduler.setOnline("u3", true);
    await waitUntil(() => peak === 2);
    expect(peak).toBe(2);
    release();
    await waitUntil(() => inflight === 0);
  });

  it("同 agent 多条记录合并为一次", async () => {
    const runs: string[][] = [];
    const scheduler = createScheduler({
      concurrency: 1,
      async run(_row, items) {
        runs.push(items.map((item) => item.wake_id));
      },
    });
    const row = agent("mg_1", "usr_a");
    scheduler.enqueue(row, [wake("w1", "mg_1", "usr_a")]);
    scheduler.enqueue(row, [wake("w2", "mg_1", "usr_a")]);
    scheduler.setOnline("usr_a", true);
    await waitUntil(() => runs.length === 1);
    expect(runs).toEqual([["w1", "w2"]]);
  });

  it("运行中新记录本轮结束后再入队", async () => {
    const runs: string[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      holds.push(resolve);
    });
    const statuses: string[] = [];
    const scheduler = createScheduler({
      concurrency: 1,
      async run(row, items) {
        runs.push(items.map((item) => item.wake_id));
        if (row.agent_id === "mg_1" && runs.length === 1) await gate;
      },
      onStatus(_row, status) {
        statuses.push(status);
      },
    });
    scheduler.seedOnline(["usr_a"]);
    const row = agent("mg_1", "usr_a");
    scheduler.enqueue(row, [wake("w1", "mg_1", "usr_a")]);
    await waitUntil(() => runs.length === 1);
    scheduler.enqueue(row, [wake("w2", "mg_1", "usr_a")]);
    expect(runs).toEqual([["w1"]]);
    release();
    await waitUntil(() => runs.length === 2);
    await waitUntil(() => statuses[statuses.length - 1] === "idle");
    expect(runs).toEqual([["w1"], ["w2"]]);
    expect(statuses.indexOf("idle")).toBe(statuses.length - 1);
  });

  it("失败不删记录", async () => {
    const records = [wake("w1", "mg_1", "usr_a")];
    const statuses: string[] = [];
    const scheduler = createScheduler({
      concurrency: 1,
      async run() {
        throw new Error("boom");
      },
      onStatus(_row, status) {
        statuses.push(status);
      },
    });
    scheduler.seedOnline(["usr_a"]);
    scheduler.enqueue(agent("mg_1", "usr_a"), records);
    await waitUntil(() => statuses.includes("error"));
    expect(records.map((item) => item.wake_id)).toEqual(["w1"]);
    expect(statuses).toContain("error");
    expect(statuses.filter((item) => item === "idle")).toEqual([]);
  });

  it("主人离线不出队、上线后出队", async () => {
    const order: string[] = [];
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const scheduler = createScheduler({
      concurrency: 1,
      now: () => clock,
      async run(row) {
        order.push(row.agent_id);
      },
    });
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w1", "mg_1", "usr_a")]);
    clock += 1000;
    scheduler.tick();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(order).toEqual([]);
    scheduler.setOnline("usr_a", true);
    await waitUntil(() => order[0] === "mg_1");
    expect(order).toEqual(["mg_1"]);
  });

  it("失败退避序列与封顶", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const starts: number[] = [];
    let errors = 0;
    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 30,
      now: () => clock,
      random: () => 0,
      async run() {
        starts.push(clock);
        throw new Error("fail");
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w1", "mg_1", "usr_a")]);
    const expected = [30, 60, 120, 240, 480, 600, 600];
    await waitUntil(() => errors === 1);
    for (const seconds of expected) {
      const failedAt = clock;
      const before = starts.length;
      clock = failedAt + seconds * 1000 - 1;
      scheduler.tick();
      await sleep(20);
      expect(starts.length).toBe(before);
      clock = failedAt + seconds * 1000;
      scheduler.tick();
      await waitUntil(() => starts.length === before + 1);
      await waitUntil(() => errors === starts.length);
    }
    expect(starts).toHaveLength(expected.length + 1);
  });

  it("退避期间新记录合并到下一次", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const seen: string[][] = [];
    let errors = 0;
    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 30,
      now: () => clock,
      random: () => 0,
      async run(_row, items) {
        seen.push(items.map((item) => item.wake_id));
        if (seen.length === 1) throw new Error("fail");
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    const row = agent("mg_1", "usr_a");
    scheduler.enqueue(row, [wake("w1", "mg_1", "usr_a")]);
    await waitUntil(() => errors === 1);
    scheduler.enqueue(row, [wake("w2", "mg_1", "usr_a")]);
    clock += 29_000;
    scheduler.tick();
    await sleep(20);
    expect(seen).toEqual([["w1"]]);
    clock += 1_000;
    scheduler.tick();
    await waitUntil(() => seen.length === 2);
    expect(seen[1]).toEqual(["w1", "w2"]);
  });

  it("不可重试错误不自动重试，新记录会立即再跑", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    let runs = 0;
    let errors = 0;
    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 30,
      now: () => clock,
      random: () => 0,
      async run() {
        runs += 1;
        throw Object.assign(new Error("bad"), { retryable: false });
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w1", "mg_1", "usr_a")]);
    await waitUntil(() => errors === 1);
    clock += 600_000;
    scheduler.tick();
    await sleep(30);
    expect(runs).toBe(1);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w2", "mg_1", "usr_a")]);
    await waitUntil(() => runs === 2);
  });

  it("retryNow 立即出队", async () => {
    const clock = Date.parse("2026-01-01T00:00:00.000Z");
    let runs = 0;
    let errors = 0;
    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 30,
      now: () => clock,
      random: () => 0,
      async run() {
        runs += 1;
        if (runs === 1) throw new Error("tmp");
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w1", "mg_1", "usr_a")]);
    await waitUntil(() => errors === 1);
    scheduler.retryNow("mg_1");
    await waitUntil(() => runs === 2);
  });

  it("成功后失败计数清零", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    let runs = 0;
    let errors = 0;
    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 30,
      now: () => clock,
      random: () => 0,
      async run() {
        runs += 1;
        if (runs === 1 || runs === 3) throw new Error("fail");
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    const row = agent("mg_1", "usr_a");
    scheduler.enqueue(row, [wake("w1", "mg_1", "usr_a")]);
    await waitUntil(() => errors === 1);
    clock += 30_000;
    scheduler.tick();
    await waitUntil(() => runs === 2);
    scheduler.enqueue(row, [wake("w2", "mg_1", "usr_a")]);
    await waitUntil(() => errors === 2);
    const failedAt = clock;
    clock = failedAt + 30_000 - 1;
    scheduler.tick();
    await sleep(20);
    expect(runs).toBe(3);
    clock = failedAt + 30_000;
    scheduler.tick();
    await waitUntil(() => runs === 4);
  });

  it("Retry-After 大于指数间隔时采用更大的等待", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    let runs = 0;
    let errors = 0;
    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 30,
      now: () => clock,
      random: () => 0,
      async run() {
        runs += 1;
        if (runs === 1) throw Object.assign(new Error("429"), { retryable: true, retryAfterMs: 90_000 });
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    scheduler.enqueue(agent("mg_1", "usr_a"), [wake("w1", "mg_1", "usr_a")]);
    await waitUntil(() => errors === 1);
    clock += 30_000;
    scheduler.tick();
    await sleep(20);
    expect(runs).toBe(1);
    clock += 60_000;
    scheduler.tick();
    await waitUntil(() => runs === 2);
  });

  it("运行中通过 drainFollowUp 认领已到期唤醒并避让未来唤醒，有更高优先级任务时主动让位，失败时一并退避重试", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const runs: string[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      holds.push(resolve);
    });
    let errors = 0;

    const scheduler = createScheduler({
      concurrency: 1,
      backoffBaseSeconds: 10,
      now: () => clock,
      random: () => 0,
      async run(_row, items, ctx) {
        if (runs.length === 0) {
          await gate;
          const claimed = ctx.drainFollowUp();
          expect(claimed.map((w) => w.wake_id)).toEqual(["w_msg"]);
          runs.push(items.map((w) => w.wake_id));
          throw new Error("mid-run fail");
        }
        runs.push(items.map((w) => w.wake_id));
      },
      onStatus(_row, status) {
        if (status === "error") errors += 1;
      },
    });
    scheduler.seedOnline(["usr_a"]);
    const row = agent("mg_1", "usr_a");
    scheduler.enqueue(row, [wake("w1", "mg_1", "usr_a")]);
    await sleep(10);
    scheduler.enqueue(row, [
      wake("w_msg", "mg_1", "usr_a", { source: "message" }),
      wake("w_future", "mg_1", "usr_a", { source: "time", due_at: clock + 5_000 }),
    ]);
    release();
    await waitUntil(() => errors === 1);
    expect(runs[0]).toEqual(["w1", "w_msg"]);
    clock += 10_000;
    scheduler.tick();
    await waitUntil(() => runs.length === 2);
    expect(runs[1]).toEqual(["w1", "w_msg", "w_future"]);
  });

  it("dropQueued 会中断正在运行的 agent 且不再进入错误退避", async () => {
    let aborted = false;
    const statuses: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
      holds.push(resolve);
    });
    const scheduler = createScheduler({
      concurrency: 1,
      async run(_row, _items, ctx) {
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          release();
        });
        await gate;
        throw new Error("aborted");
      },
      onStatus(_row, status) {
        statuses.push(status);
      },
    });
    scheduler.seedOnline(["usr_a"]);
    scheduler.enqueue(agent("av_1", "usr_a", "avatar"), [wake("w1", "av_1", "usr_a", { agent_type: "avatar" })]);
    await waitUntil(() => statuses.includes("running"));
    scheduler.dropQueued("av_1");
    await waitUntil(() => aborted);
    await sleep(20);
    expect(statuses).not.toContain("error");
  });

  it("setEnabled 启用无待处理唤醒的 agent 时保持 idle", async () => {
    const statuses: string[] = [];
    const scheduler = createScheduler({
      concurrency: 1,
      async run() {},
      onStatus(_row, status) {
        statuses.push(status);
      },
    });
    scheduler.seedOnline(["usr_a"]);
    const row = agent("av_1", "usr_a", "avatar");
    scheduler.setEnabled(row, true);
    expect(statuses).toEqual(["idle"]);
    statuses.length = 0;
    scheduler.enqueue({ ...row, enabled: false }, [wake("w1", "av_1", "usr_a", { agent_type: "avatar", due_at: Number.MAX_SAFE_INTEGER })]);
    statuses.length = 0;
    scheduler.setEnabled(row, true);
    expect(statuses).toEqual(["queued"]);
  });
});
