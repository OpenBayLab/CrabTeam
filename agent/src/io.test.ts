import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readJsonFile } from "./io.js";

it("仅文件缺失时使用初始状态，损坏的唤醒队列必须报错", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-state-"));
  try {
    const file = path.join(dir, "wakes.json");
    expect(await readJsonFile(file, [])).toEqual([]);
    await writeFile(file, "{");
    await expect(readJsonFile(file, [])).rejects.toBeInstanceOf(SyntaxError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
