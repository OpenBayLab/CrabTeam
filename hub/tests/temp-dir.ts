import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const base = path.join(path.dirname(fileURLToPath(import.meta.url)), "../.tmp");

export async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}

export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
