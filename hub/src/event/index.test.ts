import { describe, expect, it } from "vitest";
import { createEvent } from "./index.js";

describe("event", () => {
  it("事件环滚出和 boot_id 不符都返回 resync，到期返回空", async () => {
    const timers: (() => void)[] = [];
    const event = createEvent({
      ringSize: 2,
      schedule: (fn) => {
        timers.push(fn);
        return timers.length;
      },
      cancel: () => undefined,
    });
    event.publish(["usr_a"], { type: "message.new", seq: 1 });
    event.publish(["usr_a"], { type: "message.new", seq: 2 });
    event.publish(["usr_a"], { type: "message.new", seq: 3 });
    const head = await event.poll("usr_a", null, 0);
    expect(head).toMatchObject({ events: [] });
    const cursor = "cursor" in head ? head.cursor : "";
    expect(await event.poll("usr_a", `${event.bootId}:0`, 0)).toEqual({ resync: true });
    expect(await event.poll("usr_a", `other:${cursor.split(":")[1]}`, 0)).toEqual({ resync: true });
    const pending = event.poll("usr_a", cursor, 25);
    expect(timers).toHaveLength(1);
    timers[0]();
    await expect(pending).resolves.toEqual({ events: [], cursor });
  });

  it("在线超时判离线并广播，read.updated 只发给本人", async () => {
    let now = 0;
    const timers: { fn: () => void; ms: number }[] = [];
    const event = createEvent({
      ringSize: 20,
      now: () => now,
      presenceTimeoutMs: 60_000,
      schedule: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      cancel: () => undefined,
      roster: async () => [{ project_id: "pr_1", user_ids: ["usr_a", "usr_b"] }],
    });
    const stop = event.start();
    expect(timers[0]?.ms).toBe(10_000);
    const head = await event.poll("usr_b", null, 0);
    await event.poll("usr_a", null, 0);
    now = 60_001;
    const mid = await event.poll("usr_b", "cursor" in head ? head.cursor : "", 0);
    await event.scan();
    expect(event.isOnline("usr_a")).toBe(false);
    expect(event.isOnline("usr_b")).toBe(true);
    const tail = await event.poll("usr_b", "cursor" in mid ? mid.cursor : "", 0);
    expect("events" in tail ? tail.events : []).toEqual([
      expect.objectContaining({ type: "presence.changed", project_id: "pr_1", user_id: "usr_a", online: false }),
    ]);
    const seen = await event.poll("usr_a", null, 0);
    const caught = await event.poll("usr_a", "cursor" in seen ? seen.cursor : "", 0);
    event.publish(["usr_a"], { type: "read.updated", project_id: "pr_1", conversation_id: "c1", seq: 4 });
    const mine = await event.poll("usr_a", "cursor" in caught ? caught.cursor : "", 0);
    const other = await event.poll("usr_b", "cursor" in tail ? tail.cursor : "", 0);
    expect("events" in mine ? mine.events : []).toEqual([
      expect.objectContaining({ type: "read.updated", conversation_id: "c1", seq: 4 }),
    ]);
    expect(("events" in other ? other.events : []).some((item) => item.type === "read.updated")).toBe(false);
    stop();
  });
});