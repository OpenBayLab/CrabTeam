import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createWakes, timePointsFromProject } from "./index.js";

const at = (value: string) => Date.parse(value);
const tmpRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../.tmp");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  await mkdir(tmpRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tmpRoot, "wakes-"));
  dirs.push(dir);
  return dir;
}

describe("wakes", () => {
  it("原子写：并发追加都保留", async () => {
    const dir = await tempDir();
    const wakes = createWakes(dir);
    await Promise.all([
      wakes.add({
        agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager",
        due_at: at("2026-01-01T00:00:00.000Z"), source: "message", ref: { n: 1 },
      }),
      wakes.add({
        agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager",
        due_at: at("2026-01-01T00:00:01.000Z"), source: "message", ref: { n: 2 },
      }),
    ]);
    expect((await wakes.list()).map((item) => item.ref.n).sort()).toEqual([1, 2]);
  });

  it("重启后恢复", async () => {
    const dir = await tempDir();
    const first = createWakes(dir);
    const saved = await first.add({
      agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager",
      due_at: at("2026-01-01T00:00:00.000Z"), source: "setup", ref: {},
    });
    const second = createWakes(dir);
    const listed = await second.list();
    expect(listed).toEqual([saved]);
  });

  it("未到点记录不出表", async () => {
    const dir = await tempDir();
    const wakes = createWakes(dir);
    await wakes.add({
      agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager",
      due_at: at("2026-01-01T00:00:10.000Z"), source: "schedule", ref: {},
    });
    await wakes.add({
      agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager",
      due_at: at("2026-01-01T00:00:00.000Z"), source: "message", ref: {},
    });
    const due = await wakes.due(at("2026-01-01T00:00:05.000Z"));
    expect(due.map((item) => item.source)).toEqual(["message"]);
    expect((await wakes.list())).toHaveLength(2);
  });

  it("时间点重算替换旧记录，已完成项不登记", async () => {
    const dir = await tempDir();
    const wakes = createWakes(dir);
    const agent = { agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager" as const };
    await wakes.add({
      agent_id: "ag_1", owner_id: "usr_a", agent_type: "manager",
      due_at: at("2026-01-01T00:00:00.000Z"), source: "message", ref: { n: 1 },
    });
    const first = await wakes.replaceTime(agent, [
      { kind: "todo_check", todo_id: "t1", at: at("2026-02-01T00:00:00.000Z") },
      { kind: "milestone_deadline", milestone_id: "M1", at: at("2026-03-01T00:00:00.000Z") },
    ]);
    const second = await wakes.replaceTime(agent, [
      { kind: "milestone_deadline", milestone_id: "M1", at: at("2026-03-01T00:00:00.000Z") },
    ]);
    expect(second.map((item) => item.wake_id)).toEqual([first[1]?.wake_id]);
    const listed = await wakes.list();
    expect(listed.map((item) => item.source)).toEqual(["message", "time"]);
    const project = {
      plan: {
        final_deadline: at("2026-04-01T00:00:00.000Z"),
        milestones: [
          { id: "M1", deadline: at("2026-03-01T00:00:00.000Z") },
          { id: "M2", deadline: at("2026-03-15T00:00:00.000Z") },
        ],
      },
      progress: {
        milestone_states: { M1: "done", M2: "active" },
        todos: [
          { id: "t1", status: "done", check_at: at("2026-02-01T00:00:00.000Z") },
          { id: "t2", status: "open", check_at: at("2026-02-02T00:00:00.000Z") },
          { id: "t3", status: "cancelled", check_at: at("2026-02-03T00:00:00.000Z") },
        ],
      },
    };
    expect(timePointsFromProject(project, at("2026-02-02T00:00:00.000Z")).map((item) => item.kind)).toEqual([
      "milestone_deadline",
      "final_deadline",
    ]);
    expect(timePointsFromProject(project, null).map((item) => item.todo_id).filter(Boolean)).toEqual(["t2"]);
  });

  it("ScheduleWake 超过上限拒绝", async () => {
    const dir = await tempDir();
    const wakes = createWakes(dir);
    const input = {
      agent_id: "ag_1",
      owner_id: "usr_a",
      agent_type: "manager" as const,
      note: "稍后",
      conversation_id: "tm.1",
    };
    for (let i = 0; i < 10; i += 1) {
      await wakes.addSchedule({ ...input, due_at: at(`2027-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`) });
    }
    await expect(wakes.addSchedule({ ...input, due_at: at("2027-02-01T00:00:00.000Z") })).rejects.toThrow("schedule 已达上限");
    expect(await wakes.list()).toHaveLength(10);
  });

  it("未来记录重启后保留", async () => {
    const dir = await tempDir();
    const saved = await createWakes(dir).addSchedule({
      agent_id: "ag_1",
      owner_id: "usr_a",
      agent_type: "avatar",
      due_at: at("2026-08-01T00:00:00.000Z"),
      note: "晚点答复",
      conversation_id: "tm.av",
    });
    const listed = await createWakes(dir).list();
    expect(listed).toEqual([saved]);
    expect(listed[0]?.source).toBe("schedule");
  });

  it("todo_brief 唤醒按 sig 去重，不同版本正常入队", async () => {
    const dir = await tempDir();
    const wakes = createWakes(dir);
    const first = await wakes.add({
      agent_id: "ag_1",
      owner_id: "usr_b",
      agent_type: "avatar",
      due_at: at("2026-01-01T00:00:00.000Z"),
      source: "todo_brief",
      ref: { sig: "T1:1" },
    });
    const dup = await wakes.add({
      agent_id: "ag_1",
      owner_id: "usr_b",
      agent_type: "avatar",
      due_at: at("2026-01-01T00:00:05.000Z"),
      source: "todo_brief",
      ref: { sig: "T1:1" },
    });
    expect(dup.wake_id).toBe(first.wake_id);
    await wakes.add({
      agent_id: "ag_1",
      owner_id: "usr_b",
      agent_type: "avatar",
      due_at: at("2026-01-01T00:00:10.000Z"),
      source: "todo_brief",
      ref: { sig: "T1:2" },
    });
    expect(await wakes.list()).toHaveLength(2);
  });
});
