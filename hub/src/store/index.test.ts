import { appendFile, copyFile, mkdir, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";
import { createStore, type StoreIo } from "./index.js";
import { allocateId, hubId } from "../shared/ids.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function tempStore() {
  const dir = await makeTempDir("store-");
  dirs.push(dir);
  return { dir, store: createStore(dir) };
}

describe("store", () => {
  it("短 ID 预留后不会随项目一起删除", async () => {
    const { store } = await tempStore();
    expect(hubId()).toMatch(/^h_[a-z0-9]+[0-9a-f]{16}$/);
    expect(hubId()).not.toBe(hubId());
    const ids = await Promise.all([allocateId(store, "u"), allocateId(store, "t"), allocateId(store, "p"), allocateId(store, "p")]);
    expect(new Set(ids).size).toBe(4);
    ids.forEach((id, i) => expect(id).toMatch(new RegExp(`^${"utpp"[i]}_[a-z0-9]{8}$`)));
    await store.removeProject(ids[2]);
    expect((await store.listDir("ids")).sort()).toEqual(ids.sort());
    await expect(store.removeProject("p_../other")).rejects.toThrow("非法路径");
  });

  it("原子替换写中途失败不留下半截文件", async () => {
    const { dir, store } = await tempStore();
    const original = { users: [{ user_id: "keep" }] };
    await store.writeJson("users.json", original);
    const writes: string[] = [];
    const io: StoreIo = {
      mkdir: (target, opts) => mkdir(target, opts).then(() => undefined),
      readFile: (target, encoding) => readFile(target, encoding),
      writeFile: async (target, data, encoding) => {
        writes.push(target);
        await writeFile(target, data.slice(0, 4), encoding);
        throw new Error("interrupted");
      },
      rename: () => Promise.reject(new Error("renamed")),
      rm: (target, opts) => rm(target, opts).then(() => undefined),
      readBuffer: (target) => readFile(target),
      appendFile: (target, data) => appendFile(target, data).then(() => undefined),
      writeBinary: (target, data) => writeFile(target, data),
      copyFile,
      truncate: (target, len) => truncate(target, len).then(() => undefined),
      readdir: (target) => readdir(target),
      stat: async (target) => {
        const info = await stat(target);
        return { isFile: info.isFile(), isDirectory: info.isDirectory(), size: info.size };
      },
    };
    const broken = createStore(dir, io);
    await expect(broken.writeJson("users.json", { users: [{ user_id: "next" }] })).rejects.toThrow("interrupted");
    expect(JSON.parse(await readFile(path.join(dir, "users.json"), "utf8"))).toEqual(original);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((item) => item.endsWith(".tmp"))).toBe(true);
    const names = await readdir(dir);
    expect(names.filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("同资源并发写按锁串行", async () => {
    const { store } = await tempStore();
    const order: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = store.withLock("users.json", async () => {
      order.push("a-start");
      await gate;
      order.push("a-end");
      await store.writeJson("users.json", { users: [{ user_id: "a" }] });
    });
    const second = store.withLock("users.json", async () => {
      order.push("b");
      await store.writeJson("users.json", { users: [{ user_id: "b" }] });
    });
    expect(order).toEqual(["a-start"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["a-start", "a-end", "b"]);
    expect(JSON.parse(await store.readText("users.json"))).toEqual({ users: [{ user_id: "b" }] });
  });

  it("截掉不完整末行，并按偏移读出 last_seq", async () => {
    const { dir, store } = await tempStore();
    const rel = "projects/pr_ab/messages/pr_ab.cd.jsonl";
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, "{\"seq\":1}\n{\"seq\":2");
    expect(await store.readJsonl(rel, 0, 10)).toEqual([{ seq: 1 }]);
    const repaired = await readFile(full, "utf8");
    expect(repaired).toBe("{\"seq\":1}\n");
    expect(await store.appendJsonl(rel, { seq: 2 })).toBe(2);
    expect(await store.readJsonl(rel, 1, 10)).toEqual([{ seq: 2 }]);
    expect(await store.readJsonl(rel, 0, 10)).toEqual([{ seq: 1 }, { seq: 2 }]);
  });
});
