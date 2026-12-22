import { expect, it } from "vitest";
import { createLifetime } from "./lifetime.js";

it("删除等待在途请求、阻止新写入，其他项目仍可操作，删除失败可以重试", async () => {
  const lifetime = createLifetime();
  const order: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const write = lifetime.use("a", async () => { await gate; order.push("save"); });
  const closing = lifetime.close("a", async () => { order.push("purge"); });
  await expect(lifetime.use("a", async () => 1)).rejects.toMatchObject({ code: "not_found" });
  await expect(lifetime.use("b", async () => 2)).resolves.toBe(2);
  expect(order).toEqual([]);
  finish();
  await Promise.all([write, closing]);
  expect(order).toEqual(["save", "purge"]);
  await expect(lifetime.close("b", async () => { throw new Error("failed"); })).rejects.toThrow("failed");
  await lifetime.close("b", async () => { order.push("retry"); });
  expect(order.at(-1)).toBe("retry");
});
