import { randomBytes } from "node:crypto";
import path from "node:path";
import type { PodmanResult, PodmanRunOpts } from "./podman.js";

const OUT_CAP = 64 * 1024;
const PRIVATE = "/crabteam-private/";
const PUBLIC = "/crabteam-public/";

const BASH_WRAP = [
  "set -m",
  'sec="$1"',
  'bash -c "$2" &',
  "pid=$!",
  'ticks=$((sec * 5))',
  "i=0",
  'while kill -0 "$pid" 2>/dev/null; do',
  '  if [ "$i" -ge "$ticks" ]; then',
  '    kill -KILL -- -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true',
  '    wait "$pid" 2>/dev/null || true',
  "    exit 137",
  "  fi",
  "  i=$((i + 1))",
  "  sleep 0.2",
  "done",
  'wait "$pid"',
  "exit $?",
].join("\n");

const SETUP = [
  'id="$1"',
  'dir=".crab/jobs/$id"',
  'mkdir -p "$dir"',
  'cat > "$dir/cmd"',
  ': > "$dir/out"',
  "printf '0\\n' > \"$dir/cursor\"",
].join("\n");

const START = [
  "set -m",
  'id="$1"',
  'dir=".crab/jobs/$id"',
  'bash "$dir/cmd" > "$dir/out" 2>&1 &',
  'echo $! > "$dir/pid"',
  "wait $!",
  'echo $? > "$dir/exit"',
].join("\n");

const POLL = [
  'id="$1"',
  'wait_s="$2"',
  'dir=".crab/jobs/$id"',
  'if [ ! -d "$dir" ]; then echo "没有这个任务" >&2; exit 2; fi',
  "cursor=$(tr -d '[:space:]' < \"$dir/cursor\" 2>/dev/null || printf 0)",
  'case "$cursor" in ""|*[!0-9]*) cursor=0 ;; esac',
  'end=$((SECONDS + wait_s))',
  "while true; do",
  "  size=$(wc -c < \"$dir/out\" | tr -d '[:space:]')",
  '  case "$size" in ""|*[!0-9]*) size=0 ;; esac',
  '  if [ "$size" -gt "$cursor" ] || [ -f "$dir/exit" ]; then break; fi',
  '  if [ "$SECONDS" -ge "$end" ]; then break; fi',
  "  sleep 0.2",
  "done",
  "size=$(wc -c < \"$dir/out\" | tr -d '[:space:]')",
  'case "$size" in ""|*[!0-9]*) size=0 ;; esac',
  'count=$((size - cursor))',
  'if [ "$count" -lt 0 ]; then count=0; cursor=0; fi',
  'if [ "$count" -gt 65536 ]; then count=65536; fi',
  "next=$((cursor + count))",
  'if [ -f "$dir/exit" ] && [ "$next" -ge "$size" ]; then',
  "  status=done",
  "  code=$(tr -d '[:space:]' < \"$dir/exit\")",
  "else",
  "  status=running",
  "  code=",
  "fi",
  "printf '%s\\n%s\\n%s\\n' \"$status\" \"$code\" \"$count\"",
  'if [ "$count" -gt 0 ]; then dd if="$dir/out" bs=1 skip="$cursor" count="$count" 2>/dev/null; fi',
  "printf '%s\\n' \"$next\" > \"$dir/cursor\"",
].join("\n");

const STOP = [
  'id="$1"',
  'dir=".crab/jobs/$id"',
  'if [ ! -d "$dir" ]; then echo "没有这个任务" >&2; exit 2; fi',
  "i=0",
  'while [ ! -f "$dir/pid" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done',
  'if [ -f "$dir/pid" ]; then',
  "  pid=$(tr -d '[:space:]' < \"$dir/pid\")",
  '  kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true',
  "  sleep 0.2",
  '  kill -KILL -- -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true',
  "fi",
  'if [ ! -f "$dir/exit" ]; then printf "143\\n" > "$dir/exit"; fi',
].join("\n");

const IMPORT_WRITE = [
  "root=$(pwd -P) || exit 4",
  'cur="$root"',
  'dir=$(dirname -- "$1")',
  'if [ "$dir" != "." ]; then',
  '  OLD_IFS="$IFS"',
  '  IFS="/"',
  "  set -f",
  "  for part in $dir; do",
  '    [ -z "$part" ] && continue',
  '    next="$cur/$part"',
  '    if [ -L "$next" ] && [ ! -e "$next" ]; then echo "路径超出沙箱工作目录" >&2; exit 4; fi',
  '    if [ -e "$next" ]; then',
  '      if [ ! -d "$next" ]; then echo "父路径不是目录" >&2; exit 4; fi',
  '      cur=$(cd -P -- "$next" 2>/dev/null && pwd -P) || { echo "路径超出沙箱工作目录" >&2; exit 4; }',
  '      case "$cur/" in "$root/"*) ;; *) echo "路径超出沙箱工作目录" >&2; exit 4 ;; esac',
  "    else",
  '      mkdir -- "$next" || exit 4',
  '      cur="$next"',
  "    fi",
  "  done",
  "  set +f",
  '  IFS="$OLD_IFS"',
  "fi",
  'target="$cur/$(basename -- "$1")"',
  'if [ -d "$target" ]; then echo "目标不能是目录" >&2; exit 4; fi',
  'if [ -L "$target" ]; then',
  '  if [ ! -e "$target" ]; then echo "路径超出沙箱工作目录" >&2; exit 4; fi',
  '  real=$(realpath "$target" 2>/dev/null) || { echo "路径超出沙箱工作目录" >&2; exit 4; }',
  '  case "$real" in "$root"/*) target="$real" ;; *) echo "路径超出沙箱工作目录" >&2; exit 4 ;; esac',
  "fi",
  'cat > "$target"',
].join("\n");

const EXPORT_READ = [
  "root=$(pwd -P) || exit 4",
  'if [ ! -e "$1" ] || [ ! -f "$1" ]; then echo "没有这个文件" >&2; exit 3; fi',
  'real=$(realpath "$1" 2>/dev/null) || { echo "路径超出沙箱工作目录" >&2; exit 4; }',
  'case "$real" in "$root"/*) ;; *) echo "路径超出沙箱工作目录" >&2; exit 4 ;; esac',
  'cat -- "$real"',
].join("\n");

export interface ToolHost {
  maxBytes: number;
  exec(command: string[], opts?: PodmanRunOpts & { detach?: boolean; stdin?: Buffer }): Promise<PodmanResult>;
  readFile(agentPath: string): Promise<Buffer>;
  writeFile(agentPath: string, body: Buffer): Promise<void>;
}

function fail(message: string): never {
  throw new Error(message);
}

function textOf(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) fail(message);
  return value;
}

function bounded(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) fail("时间无效");
  return value;
}

function jobId(raw: unknown): string {
  if (typeof raw !== "string" || !/^j[0-9a-f]{8}$/.test(raw)) fail("job_id 无效");
  return raw;
}

function sandboxRel(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) fail("缺少路径");
  if (raw.includes("\0") || raw.includes("\\") || raw.split("/").includes("..")) fail("路径无效");
  let value = raw.trim();
  if (value.startsWith("/workspace/")) value = value.slice("/workspace/".length);
  else if (value.startsWith("/")) fail("路径超出沙箱工作目录");
  value = path.posix.normalize(value);
  if (!value || value === "." || value === ".." || value.startsWith("../") || value.startsWith("/")) fail("路径无效");
  return value;
}

function agentFile(raw: unknown, allow: Array<"private" | "public">): string {
  if (typeof raw !== "string" || !raw.trim()) fail("缺少路径");
  if (raw.includes("\0") || raw.includes("\\") || raw.split("/").includes("..")) fail("路径无效");
  const norm = path.posix.normalize(raw.trim());
  const root = allow.map((item) => (item === "private" ? PRIVATE : PUBLIC)).find((item) => norm.startsWith(item));
  if (!root) fail("只支持 /crabteam-private/ 与 /crabteam-public/");
  const rel = norm.slice(root.length);
  if (!rel || rel.endsWith("/") || rel.split("/").some((part) => !part || part === ".")) fail("不是文件");
  if (root === PRIVATE && rel.split("/").length !== 2) fail("不是文件");
  return norm;
}

function clip(value: string): string {
  return value.length > OUT_CAP ? value.slice(0, OUT_CAP) : value;
}

function parsePoll(buf: Buffer): { status: string; code: string; data: Buffer } {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < buf.length && lines.length < 3; i += 1) {
    if (buf[i] !== 10) continue;
    lines.push(buf.subarray(start, i).toString("utf8"));
    start = i + 1;
  }
  if (lines.length < 3) fail("任务输出无效");
  const count = Number(lines[2]);
  if (!Number.isInteger(count) || count < 0) fail("任务输出无效");
  return { status: lines[0] ?? "", code: lines[1] ?? "", data: buf.subarray(start, start + count) };
}

async function runBash(host: ToolHost, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const command = textOf(args.command, "缺少 command");
  const sec = bounded(args.timeout_seconds, 30, 1, 300);
  const res = await host.exec(["bash", "-c", BASH_WRAP, "_", String(sec), command], {
    timeoutMs: (sec + 5) * 1000,
    maxOut: OUT_CAP,
    maxErr: OUT_CAP,
    stopOnCap: true,
  });
  return {
    exit_code: res.code,
    stdout: res.stdout.toString("utf8"),
    stderr: clip(res.stderr),
    truncated: res.truncated || res.stderr.length > OUT_CAP,
  };
}

async function runStart(host: ToolHost, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const command = textOf(args.command, "缺少 command");
  const id = `j${randomBytes(4).toString("hex")}`;
  const setup = await host.exec(["bash", "-c", SETUP, "_", id], {
    stdin: Buffer.from(command),
    timeoutMs: 15_000,
    maxOut: 1024,
    maxErr: 4096,
  });
  if (setup.code !== 0) fail(setup.stderr.trim() || "任务启动失败");
  const started = await host.exec(["bash", "-c", START, "_", id], {
    detach: true,
    timeoutMs: 15_000,
    maxOut: 1024,
    maxErr: 4096,
  });
  if (started.code !== 0) fail(started.stderr.trim() || "任务启动失败");
  return { job_id: id };
}

async function runPoll(host: ToolHost, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = jobId(args.job_id);
  const wait = bounded(args.wait_seconds, 25, 0, 60);
  const res = await host.exec(["bash", "-c", POLL, "_", id, String(wait)], {
    timeoutMs: (wait + 5) * 1000,
    maxOut: OUT_CAP + 128,
    maxErr: 4096,
  });
  if (res.code !== 0) fail(res.stderr.trim() || "查询任务失败");
  const parsed = parsePoll(res.stdout);
  const done = parsed.status === "done";
  return {
    output: parsed.data.toString("utf8"),
    running: !done,
    exit_code: done ? Number(parsed.code) : null,
  };
}

async function runStop(host: ToolHost, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = jobId(args.job_id);
  const res = await host.exec(["bash", "-c", STOP, "_", id], {
    timeoutMs: 15_000,
    maxOut: 1024,
    maxErr: 4096,
  });
  if (res.code !== 0) fail(res.stderr.trim() || "结束任务失败");
  return { job_id: id, stopped: true };
}

async function runImport(host: ToolHost, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const from = agentFile(args.from, ["private", "public"]);
  const rel = sandboxRel(args.to);
  const body = await host.readFile(from);
  if (body.length > host.maxBytes) fail("文件过大");
  const res = await host.exec(
    ["bash", "-c", IMPORT_WRITE, "_", rel],
    { stdin: body, timeoutMs: 120_000, maxOut: 1024, maxErr: 4096 },
  );
  if (res.code !== 0) fail(res.stderr.trim() || "写入沙箱失败");
  return { path: rel };
}

async function runExport(host: ToolHost, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const rel = sandboxRel(args.from);
  const to = agentFile(args.to, ["public"]);
  const res = await host.exec(
    ["bash", "-c", EXPORT_READ, "_", rel],
    { timeoutMs: 120_000, maxOut: host.maxBytes + 1, maxErr: 4096 },
  );
  if (res.truncated || res.stdout.length > host.maxBytes) fail("文件过大");
  if (res.code !== 0) fail(res.stderr.trim() || "读取沙箱失败");
  await host.writeFile(to, res.stdout);
  return { path: to };
}

export async function runSandboxTool(host: ToolHost, tool: string, args: Record<string, unknown>): Promise<unknown> {
  if (tool === "Bash") return runBash(host, args);
  if (tool === "BashStart") return runStart(host, args);
  if (tool === "BashPoll") return runPoll(host, args);
  if (tool === "BashStop") return runStop(host, args);
  if (tool === "SandboxImport") return runImport(host, args);
  if (tool === "SandboxExport") return runExport(host, args);
  fail(`未知工具 ${tool}`);
}
