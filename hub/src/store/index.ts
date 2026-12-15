import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import type { z } from "zod";
import { HubConfigSchema, type HubConfig } from "../shared/schemas/index.js";

export interface StoreIo {
  mkdir(path: string, opts: { recursive: boolean }): Promise<void>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
  readBuffer(path: string): Promise<Buffer>;
  writeFile(path: string, data: string, encoding: "utf8"): Promise<void>;
  appendFile(path: string, data: string): Promise<void>;
  appendBinary(path: string, data: Buffer): Promise<void>;
  truncate(path: string, len: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, opts: { force: boolean; recursive?: boolean }): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number }>;
}

const defaultIo: StoreIo = {
  mkdir: (target, opts) => mkdir(target, opts).then(() => undefined),
  readFile: (target, encoding) => readFile(target, encoding),
  readBuffer: (target) => readFile(target),
  writeFile: (target, data, encoding) => writeFile(target, data, encoding).then(() => undefined),
  appendFile: (target, data) => appendFile(target, data).then(() => undefined),
  appendBinary: (target, data) => appendFile(target, data).then(() => undefined),
  truncate: (target, len) => truncate(target, len).then(() => undefined),
  rename: (from, to) => rename(from, to),
  rm: (target, opts) => rm(target, opts).then(() => undefined),
  readdir: (target) => readdir(target),
  stat: async (target) => {
    const info = await stat(target);
    return { isFile: info.isFile(), isDirectory: info.isDirectory(), size: info.size };
  },
};

function jsonlBounds(buf: Buffer): { offsets: number[]; keep: number; fixNewline: boolean } {
  let end = buf.length;
  let fixNewline = false;
  if (end > 0 && buf[end - 1] !== 0x0a) {
    const start = buf.lastIndexOf(0x0a) + 1;
    const tail = buf.subarray(start, end).toString("utf8");
    try {
      JSON.parse(tail);
      fixNewline = true;
    } catch {
      end = start;
    }
  }
  const offsets: number[] = [];
  let i = 0;
  while (i < end) {
    const nl = buf.indexOf(0x0a, i);
    const lineEnd = nl < 0 || nl >= end ? end : nl;
    if (lineEnd > i) offsets.push(i);
    if (nl < 0 || nl >= end) break;
    i = nl + 1;
  }
  return { offsets, keep: end, fixNewline };
}

function absPath(root: string, rel: string): string {
  if (rel.includes("\0")) throw new Error("非法路径");
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error("非法路径");
  return full;
}

function assetRoot(): string {
  const rel = import.meta.url.endsWith(".ts") ? "../../assets/" : "./assets/";
  return path.resolve(fileURLToPath(new URL(rel, import.meta.url)));
}

const CLIENT_FILE = /^crabteam-client-(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)\.js$/;

export function createStore(dataRoot: string, io: StoreIo = defaultIo) {
  const root = path.resolve(dataRoot);
  const tails = new Map<string, Promise<void>>();
  const jsonlIndex = new Map<string, number[]>();
  let hubConfig: HubConfig | null = null;

  function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = tails.get(key);
    let run: Promise<T>;
    try {
      run = prev ? prev.then(fn, fn) : fn();
    } catch (err) {
      run = Promise.reject(err);
    }
    tails.set(key, run.then(() => undefined, () => undefined));
    return run;
  }

  async function readText(rel: string): Promise<string> {
    return io.readFile(absPath(root, rel), "utf8");
  }

  async function writeText(rel: string, text: string): Promise<void> {
    const full = absPath(root, rel);
    await io.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await io.writeFile(tmp, text, "utf8");
      await io.rename(tmp, full);
    } catch (err) {
      await io.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async function exists(rel: string): Promise<boolean> {
    try {
      await readText(rel);
      return true;
    } catch {
      return false;
    }
  }

  async function readJson<T>(rel: string, schema: z.ZodType<T>): Promise<T> {
    return schema.parse(JSON.parse(await readText(rel)));
  }

  async function writeJson(rel: string, value: unknown): Promise<void> {
    await writeText(rel, `${JSON.stringify(value, null, 2)}\n`);
  }

  async function readHubConfig(): Promise<HubConfig> {
    if (!hubConfig) hubConfig = HubConfigSchema.parse(parse(await readText("hub.yaml")));
    return hubConfig;
  }

  async function writeHubConfig(config: HubConfig): Promise<void> {
    const next = HubConfigSchema.parse(config);
    await writeText("hub.yaml", stringify(next));
    hubConfig = next;
  }

  async function removeTeam(teamId: string): Promise<void> {
    if (!/^tm_[0-9a-f]{12}$/.test(teamId)) throw new Error("非法路径");
    const prefix = `teams/${teamId}`;
    for (const key of [...jsonlIndex.keys()]) {
      if (key === prefix || key.startsWith(`${prefix}/`)) jsonlIndex.delete(key);
    }
    await remove(prefix, true);
  }

  async function appendBinary(rel: string, data: Buffer): Promise<void> {
    const full = absPath(root, rel);
    await io.mkdir(path.dirname(full), { recursive: true });
    await io.appendBinary(full, data);
  }

  async function readBinary(rel: string): Promise<Buffer> {
    return io.readBuffer(absPath(root, rel));
  }

  async function remove(rel: string, recursive = false): Promise<void> {
    await io.rm(absPath(root, rel), { force: true, recursive });
  }

  async function renameRel(from: string, to: string): Promise<void> {
    const target = absPath(root, to);
    await io.mkdir(path.dirname(target), { recursive: true });
    await io.rename(absPath(root, from), target);
  }

  async function ensureDir(rel: string): Promise<void> {
    await io.mkdir(absPath(root, rel), { recursive: true });
  }

  async function statRel(rel: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number } | null> {
    try {
      return await io.stat(absPath(root, rel));
    } catch {
      return null;
    }
  }

  async function kind(rel: string): Promise<"file" | "dir" | null> {
    const info = await statRel(rel);
    if (!info) return null;
    if (info.isDirectory) return "dir";
    if (info.isFile) return "file";
    return null;
  }

  async function listDir(rel: string): Promise<string[]> {
    try {
      return await io.readdir(absPath(root, rel));
    } catch {
      return [];
    }
  }

  async function openJsonl(rel: string): Promise<number[]> {
    const cached = jsonlIndex.get(rel);
    if (cached) return cached;
    const full = absPath(root, rel);
    let buf: Buffer;
    try {
      buf = await io.readBuffer(full);
    } catch {
      const empty: number[] = [];
      jsonlIndex.set(rel, empty);
      return empty;
    }
    const parsed = jsonlBounds(buf);
    if (parsed.keep < buf.length) await io.truncate(full, parsed.keep);
    else if (parsed.fixNewline) await io.appendFile(full, "\n");
    jsonlIndex.set(rel, parsed.offsets);
    return parsed.offsets;
  }

  async function appendJsonl(rel: string, value: unknown): Promise<number> {
    const offsets = await openJsonl(rel);
    const full = absPath(root, rel);
    await io.mkdir(path.dirname(full), { recursive: true });
    let size = 0;
    try {
      size = (await io.readBuffer(full)).length;
    } catch {
      size = 0;
    }
    await io.appendFile(full, `${JSON.stringify(value)}\n`);
    offsets.push(size);
    return offsets.length;
  }

  async function readJsonl(rel: string, sinceSeq: number, limit: number): Promise<unknown[]> {
    const offsets = await openJsonl(rel);
    const picked = offsets.slice(sinceSeq, sinceSeq + limit);
    if (!picked.length) return [];
    const buf = await io.readBuffer(absPath(root, rel));
    return picked.map((offset, index) => {
      const next = offsets[sinceSeq + index + 1] ?? buf.length;
      const line = buf.subarray(offset, next).toString("utf8").replace(/\n$/, "");
      return JSON.parse(line);
    });
  }

  async function sockDir(): Promise<string> {
    if (!(await exists("hub.yaml"))) return root;
    const raw = (await readHubConfig()).sock_dir?.trim();
    if (!raw) return root;
    return path.resolve(root, raw);
  }

  async function controlSocketPath(): Promise<string> {
    return path.join(await sockDir(), "hub.sock");
  }

  async function hubAgentSocketPath(): Promise<string> {
    return path.join(await sockDir(), "hub-agent.sock");
  }

  async function agentSocketPath(): Promise<string> {
    return path.join(await sockDir(), "agent.sock");
  }

  async function ensureSockDir(): Promise<void> {
    await io.mkdir(await sockDir(), { recursive: true });
  }

  async function unlinkSocket(name: "hub.sock" | "hub-agent.sock" | "agent.sock"): Promise<void> {
    await io.rm(path.join(await sockDir(), name), { force: true });
  }

  function readAsset(rel: string): Promise<string> {
    const parts = rel.split("/");
    const allowed = rel === "invite.html" || rel === "caller.permissions.yaml" || (parts.length === 2 && parts[0] === "download");
    if (!allowed || parts.some((part) => part === "" || part === "." || part === "..")) {
      return Promise.reject(new Error("非法路径"));
    }
    return io.readFile(absPath(assetRoot(), rel), "utf8");
  }

  async function clientVersion(): Promise<string> {
    let names: string[] = [];
    try {
      names = await io.readdir(path.join(assetRoot(), "download"));
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? (err as { code?: string }).code : "";
      if (code !== "ENOENT") throw err;
    }
    const versions = names.flatMap((name) => {
      const match = CLIENT_FILE.exec(name);
      return match ? [match[1]] : [];
    });
    if (versions.length > 1) throw new Error("下载目录里有多个客户端版本");
    if (versions.length === 1) return versions[0];
    if (!import.meta.url.endsWith(".ts")) throw new Error("缺少客户端版本");
    const pkg = JSON.parse(await io.readFile(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")) as { version?: string };
    if (!pkg.version || !CLIENT_FILE.test(`crabteam-client-${pkg.version}.js`)) throw new Error("缺少客户端版本");
    return pkg.version;
  }

  return {
    root, exists, readText, writeText, readJson, writeJson, readHubConfig, writeHubConfig, removeTeam, withLock,
    listDir, stat: statRel, openJsonl, appendJsonl, readJsonl,
    appendBinary, readBinary, remove, renameRel, ensureDir, kind,
    sockDir, controlSocketPath, hubAgentSocketPath, agentSocketPath, ensureSockDir, unlinkSocket, readAsset, clientVersion,
  };
}

export type Store = ReturnType<typeof createStore>;
