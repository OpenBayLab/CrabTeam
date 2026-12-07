import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function envFile(): string {
  const override = process.env.CRABTEAM_ENV_FILE;
  if (override) return path.resolve(override);
  return path.join(path.dirname(fileURLToPath(import.meta.url)), ".env");
}

function load(): Map<string, string> {
  const file = envFile();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new Error("缺少 .env 文件（参考 .env.example）");
  }
  const map = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value) map.set(key, value);
  }
  return map;
}

let values: Map<string, string> | undefined;

function read(): Map<string, string> {
  if (!values) values = load();
  return values;
}

export function need(key: string): string {
  const value = read().get(key);
  if (!value) throw new Error(`.env 缺少 ${key}`);
  return value;
}

export function opt(key: string): string | undefined {
  return read().get(key);
}
