import { expect, it, vi } from "vitest";
import { createOverviewQueue } from "./overviewQueue";
import type { ProgressView } from "./types";

const first: ProgressView = { progress: null, plan: null, name: "v1" };
const second = { ...first, name: "v2" };

it("连续刷新同一项目只排一次补拉，任务书状态按响应顺序更新", async () => {
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const publish = vi.fn();
  const queue = createOverviewQueue(read, publish);
  const requests = Array.from({ length: 10 }, () => queue.refresh("a"));
  expect(read).toHaveBeenCalledTimes(1);
  expect(await Promise.all(requests)).toEqual(Array(10).fill(second));
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls).toEqual([["a", first], ["a", second]]);
});

it("已移除项目的在途响应不能覆盖重新接入的状态", async () => {
  const publish = vi.fn();
  const queue = createOverviewQueue(vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second), publish);
  const old = queue.refresh("a");
  queue.retain(new Set());
  const fresh = queue.refresh("a");
  expect(await old).toBeNull();
  expect(await fresh).toBe(second);
  expect(publish.mock.calls).toEqual([["a", second]]);
});
