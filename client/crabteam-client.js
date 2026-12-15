#!/usr/bin/env node
"use strict";

const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
const WAKE_TIMEOUT_MS = 10 * 60 * 1000;
const FILE_LIMIT = 100 * 1024 * 1024;

function formatLocal(ms, off) {
  const date = new Date(ms + off * 3600000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function parseLocal(str, off) {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(str || ""));
  if (!match) return NaN;
  const ms = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]) - off * 3600000;
  return formatLocal(ms, off) === str ? ms : NaN;
}

function offsetLabel(off) {
  if (!off) return "UTC";
  return off > 0 ? `UTC+${off}` : `UTC${off}`;
}

function offsetOf(teamId) {
  for (const admin of admins) {
    const snap = ensureAdminRuntime(admin.hub_id).snapshots.get(teamId);
    if (snap && Number.isInteger(snap.utc_offset)) return snap.utc_offset;
  }
  const rt = runtime.get(teamId);
  const snap = rt && rt.snapshot;
  if (snap && Number.isInteger(snap.utc_offset)) return snap.utc_offset;
  return 0;
}

function languageOf(teamId) {
  for (const admin of admins) {
    const snap = ensureAdminRuntime(admin.hub_id).snapshots.get(teamId);
    if (snap && snap.language === "zh-CN") return "zh-CN";
    if (snap && snap.language === "en") return "en";
  }
  const rt = runtime.get(teamId);
  const snap = rt && rt.snapshot;
  if (snap && snap.language === "zh-CN") return "zh-CN";
  return "en";
}

function languageNote(lang) {
  return lang === "zh-CN"
    ? "团队工作语言为简体中文（zh-CN），所有回复、提问卡片、计划书、推进表与群空间文档须使用简体中文（除非成员明确要求其它语言）。"
    : "团队工作语言为英文（English, en），所有回复、提问卡片、计划书、推进表与群空间文档须使用英文（除非成员明确要求其它语言）。";
}

function managerEnabled(teamId) {
  const mgr = managers[teamId];
  const rt = mgr && adminRuntime.get(mgr.hub_id);
  const snap = rt && rt.snapshots.get(teamId);
  return Boolean(snap && snap.manager_enabled);
}

function avatarEnabled(team) {
  const rt = team && runtime.get(team.team_id);
  const members = (rt && rt.snapshot && rt.snapshot.members) || [];
  const self = members.find((member) => member.user_id === team.user_id);
  return Boolean(self && self.avatar_enabled);
}

function noteManagerEnabled(teamId, enabled) {
  const mgr = managers[teamId];
  const rt = mgr && ensureAdminRuntime(mgr.hub_id);
  if (!rt) return;
  const snap = rt.snapshots.get(teamId);
  if (snap) snap.manager_enabled = Boolean(enabled);
  rt.syncEpoch += 1;
}

function noteAvatarEnabled(team, enabled) {
  const rt = ensureRuntime(team.team_id);
  const members = (rt.snapshot && rt.snapshot.members) || [];
  const self = members.find((member) => member.user_id === team.user_id);
  if (self) self.avatar_enabled = Boolean(enabled);
  rt.syncEpoch += 1;
}

let listenPort = 18002;
let dataDir = "";
let admins = [];
let teams = [];
let managers = {};
let saving = Promise.resolve();
let shuttingDown = false;
let armTimer = null;
const runtime = new Map();
const adminRuntime = new Map();
const wakes = new Map();
const managerSlots = new Map();
const refreshing = new Map();
const dropping = new Map();
const droppingAdmins = new Map();
const streams = new Set();
const children = new Set();

function HubFailure(status, code, message) {
  const err = new Error(message || "请求失败");
  err.status = status || 500;
  err.code = code || "http_error";
  return err;
}

const AGENT_ROOT = "/crabteam-agent";
const PRIVATE_ROOT = "/crabteam-private";
const PUBLIC_ROOT = "/crabteam-public";
const FILE_TOOLS = new Set(["Read", "Write", "Edit", "Glob", "Grep", "LS", "Mkdir", "Mv", "Rm", "Cp"]);

function caseInsensitive(platform) {
  return platform === "win32" || platform === "darwin";
}

function pathFor(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function trimSlash(value, sep) {
  if (value.length > 1 && (value.endsWith("/") || value.endsWith("\\") || value.endsWith(sep))) {
    return value.replace(/[/\\]+$/, "");
  }
  return value;
}

function samePath(a, b, platform) {
  const sep = pathFor(platform).sep;
  const left = trimSlash(a, sep);
  const right = trimSlash(b, sep);
  return caseInsensitive(platform) ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isInsidePath(child, parent, platform) {
  const pm = pathFor(platform);
  const root = trimSlash(parent, pm.sep);
  const full = trimSlash(child, pm.sep);
  if (samePath(full, root, platform)) return true;
  const prefix = root.endsWith(pm.sep) ? root : root + pm.sep;
  if (caseInsensitive(platform)) return full.toLowerCase().startsWith(prefix.toLowerCase());
  return full.startsWith(prefix);
}

function realOrResolve(p, platform) {
  const pm = pathFor(platform);
  const resolved = pm.resolve(p);
  if (platform !== process.platform) return resolved;
  let current = resolved;
  const tail = [];
  let hops = 0;
  for (;;) {
    try {
      const real = fsSync.realpathSync(current);
      return tail.length ? pm.join(real, ...tail.reverse()) : real;
    } catch {
      // realpathSync 对悬空软链接同样抛 ENOENT，需先用 lstatSync 识别并展开链接目标以防绕过黑名单与目录重叠校验
      let st = null;
      try {
        st = fsSync.lstatSync(current);
      } catch {
        st = null;
      }
      if (st && st.isSymbolicLink()) {
        if (hops >= 32) throw HubFailure(400, "path_forbidden", "软链接层数过多");
        hops += 1;
        current = pm.resolve(pm.dirname(current), fsSync.readlinkSync(current));
        continue;
      }
      const parent = pm.dirname(current);
      if (parent === current) return resolved;
      tail.push(pm.basename(current));
      current = parent;
    }
  }
}

function forbiddenDirs(platform, home, env) {
  const pm = pathFor(platform);
  const dirs = [];
  if (platform === "win32") {
    dirs.push(
      env.SYSTEMROOT || "C:\\Windows",
      env.WINDIR || env.SYSTEMROOT || "C:\\Windows",
      env.ProgramFiles || "C:\\Program Files",
      env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      env.ProgramData || "C:\\ProgramData",
      pm.join(env.SYSTEMROOT || "C:\\Windows", "System32"),
    );
  } else if (platform === "darwin") {
    dirs.push("/System", "/bin", "/sbin", "/usr", "/etc", "/var", "/private", "/Library", "/Applications", "/dev");
  } else {
    dirs.push("/bin", "/sbin", "/usr", "/etc", "/var", "/boot", "/dev", "/proc", "/sys", "/lib", "/lib64");
    if (!samePath(home, "/root", platform)) dirs.push("/root");
  }
  dirs.push(
    pm.join(home, ".ssh"),
    pm.join(home, ".gnupg"),
    pm.join(home, ".aws"),
    pm.join(home, ".kube"),
    pm.join(home, ".docker"),
    pm.join(home, ".config"),
    pm.join(home, ".local"),
    pm.join(home, ".claude"),
    pm.join(home, ".codex"),
    pm.join(home, ".cursor"),
    pm.join(home, ".gemini"),
  );
  if (platform === "darwin") dirs.push(pm.join(home, "Library"), pm.join(home, "Library", "Keychains"));
  if (platform === "win32") dirs.push(pm.join(home, "AppData"));
  return dirs;
}

function isClientInternalDir(raw, opts) {
  const platform = (opts && opts.platform) || process.platform;
  const pm = pathFor(platform);
  const target = realOrResolve(raw, platform);
  const scriptDir = realOrResolve((opts && opts.scriptDir) || __dirname, platform);
  const skillsDir = realOrResolve(pm.join(scriptDir, "skills"), platform);
  if (isInsidePath(scriptDir, target, platform)) return true;
  if (isInsidePath(target, skillsDir, platform) || isInsidePath(skillsDir, target, platform)) return true;
  const rawData = opts && opts.dataDir !== undefined ? opts.dataDir : dataDir;
  if (rawData) {
    const clientData = realOrResolve(rawData, platform);
    const wsRoot = realOrResolve(pm.join(rawData, "workspaces"), platform);
    if (isInsidePath(clientData, target, platform)) return true;
    if (isInsidePath(target, clientData, platform)) {
      if (!isInsidePath(target, wsRoot, platform) || samePath(target, wsRoot, platform)) return true;
    }
  }
  return false;
}

function isForbiddenDir(raw, opts) {
  const platform = (opts && opts.platform) || process.platform;
  const pm = pathFor(platform);
  const home = realOrResolve((opts && opts.home) || os.homedir(), platform);
  const env = (opts && opts.env) || process.env;
  const resolved = realOrResolve(raw, platform);
  const root = pm.parse(resolved).root;
  if (samePath(resolved, root, platform) || samePath(resolved, home, platform)) return true;
  let cursor = home;
  for (;;) {
    const parent = pm.dirname(cursor);
    if (parent === cursor) break;
    if (samePath(resolved, parent, platform)) return true;
    cursor = parent;
  }
  for (const dir of forbiddenDirs(platform, home, env)) {
    if (isInsidePath(resolved, realOrResolve(dir, platform), platform)) return true;
  }
  return false;
}

function agentRel(agentPath) {
  if (typeof agentPath !== "string" || !agentPath) throw HubFailure(400, "invalid_request", "缺少路径");
  if (agentPath.split("/").includes("..") || agentPath.includes("\\")) throw HubFailure(400, "path_forbidden", "路径无效");
  if (agentPath === AGENT_ROOT || agentPath === `${AGENT_ROOT}/`) return "";
  const prefix = `${AGENT_ROOT}/`;
  if (!agentPath.startsWith(prefix)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  return agentPath.slice(prefix.length);
}

function toLocal(workdir, agentPath) {
  const rel = agentRel(agentPath);
  return rel ? path.resolve(workdir, ...rel.split("/")) : path.resolve(workdir);
}

function toAgent(workdir, localPath) {
  const root = path.resolve(workdir);
  const full = path.resolve(localPath);
  const rel = path.relative(root, full);
  if (!rel) return `${AGENT_ROOT}/`;
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  return `${AGENT_ROOT}/${rel.split(path.sep).join("/")}`;
}

async function resolveInside(workdir, localPath) {
  const root = await fs.realpath(workdir);
  const rawRoot = path.resolve(workdir);
  const full = path.resolve(localPath);
  let rel = path.relative(rawRoot, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  const queue = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = root;
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.shift();
    if (!part || part === ".") continue;
    const next = path.resolve(current, part);
    if (!isInsidePath(next, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
    try {
      const real = await fs.realpath(next);
      if (!isInsidePath(real, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
      current = real;
    } catch (err) {
      if (err && err.code === "path_forbidden") throw err;
      if (err && err.code === "ELOOP") throw HubFailure(400, "path_forbidden", "路径超出工作目录");
      if (err && err.code === "ENOENT") {
        // realpath 对悬空软链接返回 ENOENT，必须经 lstat 区分不存在路径与悬空软链接，防止越界写入外部路径或只读分区
        let st = null;
        try {
          st = await fs.lstat(next);
        } catch (statErr) {
          if (!statErr || statErr.code !== "ENOENT") throw statErr;
        }
        if (st && st.isSymbolicLink()) {
          if (hops >= 32) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
          hops += 1;
          const jumped = path.resolve(path.dirname(next), await fs.readlink(next));
          if (!isInsidePath(jumped, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
          const jumpedRel = path.relative(root, jumped);
          if (jumpedRel) queue.unshift(...jumpedRel.split(path.sep).filter(Boolean));
          current = root;
          continue;
        }
        if (queue.some((item) => item === "..")) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
        current = path.join(next, ...queue);
        if (!isInsidePath(current, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
        return current;
      }
      throw err;
    }
  }
  if (!isInsidePath(current, root, process.platform)) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
  return current;
}

function globToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (pattern[i + 1] === "/") i += 1;
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if ("+.^${}()|[]\\".includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  out += "$";
  return new RegExp(out);
}

function globMatch(rel, pattern) {
  return globToRegExp(pattern).test(rel.split(path.sep).join("/"));
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function joinUrl(base, target) {
  return `${String(base).replace(/\/$/, "")}${target}`;
}

function parseArgs(argv) {
  let port = 18002;
  let dir = path.resolve(__dirname, "crabteam-client-data");
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--port") {
      port = Number(argv[i + 1]);
      i += 1;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error("--port 无效");
        process.exit(1);
      }
    } else if (item === "--data-dir") {
      const value = argv[i + 1];
      i += 1;
      if (!value) {
        console.error("缺少 --data-dir");
        process.exit(1);
      }
      dir = path.resolve(value);
    } else if (item === "--help" || item === "-h") {
      console.log(`用法: node ${path.basename(__filename)} [--port 18002] [--data-dir <dir>]`);
      process.exit(0);
    } else {
      console.error(`未知参数 ${item}`);
      process.exit(1);
    }
  }
  return { port, dir };
}

function normalizeAdmin(raw) {
  const admin = raw || {};
  return {
    kind: "admin",
    hub_id: String(admin.hub_id || ""),
    public_url: String(admin.public_url || ""),
    hub_name: String(admin.hub_name || ""),
    user_id: String(admin.user_id || ""),
    display_name: String(admin.display_name || ""),
    access_token: String(admin.access_token || ""),
    refresh_token: String(admin.refresh_token || ""),
    mode: admin.mode === "cloud" ? "cloud" : "edge",
  };
}

function normalizeCards(raw, nextSeqRaw) {
  const cards = (Array.isArray(raw) ? raw : []).flatMap((card) => {
    if (!card || !card.message_id || !card.conversation_id) return [];
    const seq = Number(card.seq);
    if (!Number.isInteger(seq) || seq >= 0) return [];
    return [{
      message_id: String(card.message_id),
      conversation_id: String(card.conversation_id),
      kind: String(card.kind || ""),
      created_at: String(card.created_at || ""),
      seq,
      read: Boolean(card.read),
      payload: card.payload && typeof card.payload === "object" ? card.payload : {},
    }];
  });
  let nextSeq = Number.isInteger(nextSeqRaw) && nextSeqRaw < 0 ? nextSeqRaw : -1;
  for (const card of cards) {
    if (card.seq < nextSeq) nextSeq = card.seq;
  }
  if (cards.some((card) => card.seq === nextSeq)) nextSeq -= 1;
  return { cards, next_seq: nextSeq };
}

function normalizeTeam(raw) {
  const team = raw || {};
  const cli = team.cli && Array.isArray(team.cli.argv)
    ? { argv: team.cli.argv.map(String), cwd: String(team.cli.cwd || "") }
    : null;
  const local = normalizeCards(team.cards, team.next_seq);
  return {
    kind: "member",
    hub_id: String(team.hub_id || ""),
    public_url: String(team.public_url || ""),
    hub_name: String(team.hub_name || ""),
    team_id: String(team.team_id || ""),
    user_id: String(team.user_id || ""),
    display_name: String(team.display_name || ""),
    access_token: String(team.access_token || ""),
    refresh_token: String(team.refresh_token || ""),
    cli,
    mode: team.mode === "cloud" ? "cloud" : "edge",
    setup_card: Boolean(team.setup_card),
    next_seq: local.next_seq,
    cards: local.cards,
    avatar: {
      dir: String((team.avatar && team.avatar.dir) || ""),
    },
  };
}

function normalizeManager(teamId, raw) {
  const item = raw || {};
  const cli = item.cli && Array.isArray(item.cli.argv)
    ? { argv: item.cli.argv.map(String), cwd: String(item.cli.cwd || "") }
    : null;
  const local = normalizeCards(item.cards, item.next_seq);
  return {
    hub_id: String(item.hub_id || ""),
    team_id: teamId,
    cli,
    dir: String(item.dir || ""),
    setup_sent: Boolean(item.setup_sent),
    last_time_wake_at: item.last_time_wake_at ? String(item.last_time_wake_at) : null,
    error: String(item.error || ""),
    next_seq: local.next_seq,
    cards: local.cards,
  };
}

function dataFile() {
  return path.join(dataDir, "data.json");
}

async function load() {
  try {
    const parsed = JSON.parse(await fs.readFile(dataFile(), "utf8"));
    admins = (parsed.admins || []).map(normalizeAdmin).filter((item) => item.hub_id && item.access_token && item.public_url);
    teams = (parsed.teams || []).map(normalizeTeam).filter((item) => item.team_id && item.access_token && item.public_url);
    managers = {};
    const rawManagers = parsed.managers && typeof parsed.managers === "object" && !Array.isArray(parsed.managers) ? parsed.managers : {};
    for (const [teamId, raw] of Object.entries(rawManagers)) {
      const mgr = normalizeManager(teamId, raw);
      if (mgr.hub_id && mgr.team_id) managers[teamId] = mgr;
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    admins = [];
    teams = [];
    managers = {};
  }
}

function save() {
  const file = dataFile();
  const job = saving.then(async () => {
    await fs.mkdir(dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ admins, teams, managers }, null, 2)}\n`);
    await fs.rename(tmp, file);
  });
  saving = job.then(() => undefined, () => undefined);
  return job;
}

function findTeam(teamId) {
  return teams.find((item) => item.team_id === teamId) || null;
}

function findAdmin(hubId) {
  return admins.find((item) => item.hub_id === hubId) || null;
}

function sessionFor(teamId) {
  const mgr = managers[teamId];
  if (mgr) {
    const admin = findAdmin(mgr.hub_id);
    if (admin) return admin;
  }
  return findTeam(teamId);
}

function mustSession(teamId) {
  const found = sessionFor(teamId);
  if (!found) throw HubFailure(404, "not_found", "没有这个 team");
  return found;
}

function mustAdminHub(hubId) {
  const admin = findAdmin(hubId);
  if (!admin) throw HubFailure(404, "not_found", "没有这个 hub");
  return admin;
}

function mustManager(teamId) {
  const mgr = managers[teamId];
  if (!mgr || !findAdmin(mgr.hub_id)) throw HubFailure(404, "not_found", "没有这个 team");
  return mgr;
}

function mustAdmin(teamId) {
  return findAdmin(mustManager(teamId).hub_id);
}

function credKey(cred) {
  return cred.kind === "admin" ? `admin:${cred.hub_id}` : `member:${cred.team_id}`;
}

function mustTeam(teamId) {
  const team = findTeam(teamId);
  if (!team) throw HubFailure(404, "not_found", "没有这个 team");
  return team;
}

function ensureRuntime(teamId) {
  let found = runtime.get(teamId);
  if (!found) {
    found = {
      hubStatus: "connecting",
      cursor: "",
      seqs: {},
      synced: false,
      attempt: 0,
      snapshot: null,
      avatarStatus: "idle",
      avatarError: "",
      nextWakeAt: "",
      syncEpoch: 0,
      run: null,
    };
    runtime.set(teamId, found);
  }
  return found;
}

function conversationOf(rt, conversationId) {
  const list = (rt && rt.snapshot && rt.snapshot.conversations) || [];
  return list.find((item) => item.conversation_id === conversationId) || null;
}

async function readJsonResponse(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { code: "invalid_response", message: text.slice(0, 200) };
  }
}

async function request(team, opts) {
  const headers = {};
  if (!opts.anonymous && team && team.access_token) headers.authorization = `Bearer ${team.access_token}`;
  let body;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  } else if (opts.buffer) {
    headers["content-type"] = "application/octet-stream";
    headers["content-length"] = String(opts.buffer.length);
    body = opts.buffer;
  }
  const base = opts.baseUrl || (team && team.public_url);
  if (!base) throw HubFailure(500, "internal", "缺少 hub 地址");
  return fetch(joinUrl(base, opts.path), {
    method: opts.method || "GET",
    headers,
    body,
    signal: AbortSignal.timeout(opts.timeoutMs || 20000),
  });
}

function forget(teamId, reason) {
  const existing = dropping.get(teamId);
  if (existing) return existing;
  const job = forgetNow(teamId, reason).finally(() => {
    dropping.delete(teamId);
  });
  dropping.set(teamId, job);
  return job;
}

async function forgetNow(teamId, reason) {
  const team = findTeam(teamId);
  if (!team) return;
  const rt = runtime.get(teamId);
  if (rt && rt.run) rt.run.stop = true;
  const slot = wakes.get(teamId);
  if (slot) {
    slot.items = [];
    slot.checkBriefs = false;
  }
  teams = teams.filter((item) => item.team_id !== teamId);
  runtime.delete(teamId);
  await save();
  emit("state", { reason: reason || "" });
}

function forgetAdmin(hubId, reason) {
  const existing = droppingAdmins.get(hubId);
  if (existing) return existing;
  const job = forgetAdminNow(hubId, reason).finally(() => {
    droppingAdmins.delete(hubId);
  });
  droppingAdmins.set(hubId, job);
  return job;
}

async function forgetAdminNow(hubId, reason) {
  const admin = findAdmin(hubId);
  if (!admin && !Object.values(managers).some((item) => item.hub_id === hubId)) return;
  const rt = adminRuntime.get(hubId);
  if (rt && rt.run) rt.run.stop = true;
  for (const teamId of Object.keys(managers)) {
    if (managers[teamId].hub_id !== hubId) continue;
    const slot = managerSlots.get(teamId);
    if (slot) slot.stopped = true;
    managerSlots.delete(teamId);
    delete managers[teamId];
  }
  admins = admins.filter((item) => item.hub_id !== hubId);
  adminRuntime.delete(hubId);
  await save();
  if (dataDir) await fs.rm(path.join(dataDir, "manager", hubId), { recursive: true, force: true });
  armTimers();
  emit("state", { reason: reason || "" });
}

async function dropManager(teamId) {
  const mgr = managers[teamId];
  if (!mgr) return;
  const slot = managerSlots.get(teamId);
  if (slot) slot.stopped = true;
  managerSlots.delete(teamId);
  delete managers[teamId];
  if (dataDir) await fs.rm(path.join(dataDir, "manager", mgr.hub_id, teamId), { recursive: true, force: true });
}

function isLiveCred(cred, accessToken) {
  if (!cred) return false;
  const cur = cred.kind === "admin" ? findAdmin(cred.hub_id) : findTeam(cred.team_id);
  return Boolean(cur && cur === cred && (!accessToken || cur.access_token === accessToken));
}

function dropCred(cred, reason, accessToken) {
  if (!isLiveCred(cred, accessToken)) return Promise.resolve();
  if (cred.kind === "admin") return forgetAdmin(cred.hub_id, reason || "admin_rebind");
  return forget(cred.team_id, reason || "member_removed");
}

function refresh(cred) {
  const key = credKey(cred);
  const existing = refreshing.get(key);
  if (existing) return existing;
  const usedToken = cred && cred.access_token;
  const job = (async () => {
    const res = await request(cred, {
      method: "POST",
      path: "/v1/token/refresh",
      body: { refresh_token: cred.refresh_token },
      anonymous: true,
    });
    const parsed = await readJsonResponse(res);
    if (!res.ok || !parsed.access_token || !parsed.refresh_token) {
      if (res.status === 401) await dropCred(cred, parsed.reason, usedToken);
      throw HubFailure(res.status || 500, parsed.code || "http_error", parsed.message || "刷新失败");
    }
    if (isLiveCred(cred, usedToken)) {
      cred.access_token = parsed.access_token;
      cred.refresh_token = parsed.refresh_token;
      await save();
    }
  })();
  refreshing.set(key, job);
  return job.finally(() => {
    if (refreshing.get(key) === job) refreshing.delete(key);
  });
}

async function hubJson(cred, opts, retry = true) {
  const usedToken = cred && cred.access_token;
  const res = await request(cred, opts);
  const parsed = await readJsonResponse(res);
  if (res.status === 401 && parsed.code === "token_expired" && retry && cred) {
    if (cred.access_token === usedToken) await refresh(cred);
    return hubJson(cred, opts, false);
  }
  if (res.status === 401 && parsed.code === "token_revoked" && cred) {
    await dropCred(cred, parsed.reason, usedToken);
    throw HubFailure(401, "token_revoked", parsed.message || "token 已吊销");
  }
  if (!res.ok) throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  return parsed;
}

async function hubRaw(cred, opts, retry = true) {
  const usedToken = cred && cred.access_token;
  const res = await request(cred, opts);
  if (res.status === 401 && retry && cred) {
    const parsed = await readJsonResponse(res);
    if (parsed.code === "token_expired") {
      if (cred.access_token === usedToken) await refresh(cred);
      return hubRaw(cred, opts, false);
    }
    if (parsed.code === "token_revoked") {
      await dropCred(cred, parsed.reason, usedToken);
      throw HubFailure(401, "token_revoked", parsed.message || "token 已吊销");
    }
    throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  }
  if (!res.ok) {
    const parsed = await readJsonResponse(res);
    throw HubFailure(res.status, parsed.code || "http_error", parsed.message || "请求失败");
  }
  return res;
}

async function listAll(team, conversationId, since, as) {
  const all = [];
  let cursor = since;
  for (;;) {
    const page = await hubMessages(team, conversationId, cursor, 200, as);
    const messages = page.messages || [];
    all.push(...messages);
    const next = messages[messages.length - 1] && messages[messages.length - 1].seq;
    if (messages.length < 200 || !next || next <= cursor) return all;
    cursor = next;
  }
}

function hubMessages(team, conversationId, since, limit, as) {
  const query = `since_seq=${since}&limit=${limit}${as ? `&as=${as}` : ""}`;
  return hubJson(team, {
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/messages?${query}`,
  });
}

async function pullSync(team, run) {
  const rt = ensureRuntime(team.team_id);
  const epoch = ++rt.syncEpoch;
  const body = await hubJson(team, { path: "/v1/sync" });
  if (run.stop || !findTeam(team.team_id) || rt.syncEpoch !== epoch) return;
  const row = (body.teams || []).find((item) => item.team_id === team.team_id);
  if (!row) {
    await forget(team.team_id, "member_removed");
    return;
  }
  rt.snapshot = row;
  if (team.mode === "cloud") {
    const self = (row.members || []).find((member) => member.user_id === team.user_id);
    if (self && self.avatar_status) rt.avatarStatus = self.avatar_status;
  }
  let dirty = false;
  if (body.user && body.user.display_name && body.user.display_name !== team.display_name) {
    team.display_name = body.user.display_name;
    dirty = true;
  }
  if (body.hub && body.hub.name && body.hub.name !== team.hub_name) {
    team.hub_name = body.hub.name;
    dirty = true;
  }
  if (body.hub && body.hub.mode && body.hub.mode !== team.mode) {
    team.mode = body.hub.mode === "cloud" ? "cloud" : "edge";
    dirty = true;
  }
  if (team.setup_card) {
    const conv = selfAvatarConv(row.conversations || [], team.user_id);
    if (conv) {
      const exists = (team.cards || []).some((card) => card.kind === "agent_setup" && card.conversation_id === conv.conversation_id);
      if (!exists) addCard(team, conv.conversation_id, "agent_setup", {});
      team.setup_card = false;
      dirty = true;
    }
  }
  if (dirty) await save();
  for (const conv of row.conversations || []) {
    if (rt.seqs[conv.conversation_id] === undefined) {
      rt.seqs[conv.conversation_id] = rt.synced ? 0 : (conv.last_seq || 0);
    }
  }
}

function bumpSeq(rt, conversationId, seq) {
  const conv = conversationOf(rt, conversationId);
  if (conv && seq) conv.last_seq = Math.max(conv.last_seq || 0, seq);
}

function patchPresence(rt, ev) {
  if (!rt.snapshot) return;
  rt.snapshot.members = (rt.snapshot.members || []).map((member) => (
    member.user_id === ev.user_id ? { ...member, online: Boolean(ev.online) } : member
  ));
}

async function applyEvents(team, run, events) {
  const rt = ensureRuntime(team.team_id);
  const pulled = [];
  let refresh = false;
  let agentCall = false;
  for (const ev of events) {
    if (run.stop) return;
    if (ev.type === "agent.call") {
      agentCall = true;
    } else if (ev.type === "agent.changed") {
      if ((!ev.agent_type || ev.agent_type === "avatar") && (!ev.user_id || ev.user_id === team.user_id)) {
        rt.avatarStatus = ev.status || rt.avatarStatus || "idle";
        if (ev.error !== undefined) rt.avatarError = ev.error || "";
        if (ev.next_wake_at !== undefined) rt.nextWakeAt = typeof ev.next_wake_at === "string" ? ev.next_wake_at : "";
        if (rt.snapshot) {
          rt.snapshot.members = (rt.snapshot.members || []).map((member) => (
            member.user_id === team.user_id ? { ...member, avatar_status: rt.avatarStatus } : member
          ));
        }
      }
    } else if (ev.type === "message.new") {
      const prev = rt.seqs[ev.conversation_id] || 0;
      let messages = [];
      try {
        messages = await listAll(team, ev.conversation_id, prev, "");
      } catch (err) {
        if (err.status === 403) continue;
        throw err;
      }
      if (run.stop) return;
      const last = messages.reduce((max, item) => Math.max(max, item.seq || 0), prev);
      const seq = Math.max(last, ev.seq || 0);
      rt.seqs[ev.conversation_id] = seq;
      bumpSeq(rt, ev.conversation_id, seq);
      if (!conversationOf(rt, ev.conversation_id)) refresh = true;
      pulled.push({ conversationId: ev.conversation_id, messages });
      emit("message", { team_id: team.team_id, conversation_id: ev.conversation_id });
    } else if (ev.type === "presence.changed") {
      patchPresence(rt, ev);
    } else if (ev.type === "read.updated") {
      const conv = conversationOf(rt, ev.conversation_id);
      if (conv) conv.read_seq = Math.max(conv.read_seq || 0, ev.seq || 0);
    } else {
      refresh = true;
    }
  }
  if (refresh) await pullSync(team, run);
  if (run.stop || !findTeam(team.team_id)) return;
  if (team.mode === "cloud") {
    if (agentCall) await pullAgentCalls(team);
    emit("state", {});
    return;
  }
  for (const item of pulled) considerAvatar(team, item.conversationId, item.messages);
  if (events.some((ev) => ev.type === "project.changed" || ev.type === "member.changed" || ev.type === "team.changed")) {
    kickAvatarBriefs(team);
  }
  await drainAvatar(team, run);
  emit("state", {});
}

function startLoop(team) {
  const previous = runtime.get(team.team_id);
  if (previous && previous.run) previous.run.stop = true;
  const run = { stop: false };
  const rt = ensureRuntime(team.team_id);
  rt.run = run;
  if (!rt.hubStatus) rt.hubStatus = "connecting";
  syncLoop(team, run);
}

async function syncLoop(team, run) {
  const rt = ensureRuntime(team.team_id);
  while (!run.stop) {
    try {
      if (!rt.synced) {
        const init = await hubJson(team, { path: "/v1/events?wait=0" });
        if (run.stop || !findTeam(team.team_id)) return;
        rt.cursor = init.cursor || "";
        await pullSync(team, run);
        if (run.stop || !findTeam(team.team_id)) return;
        rt.synced = true;
        rt.hubStatus = "connected";
        rt.attempt = 0;
        if (team.mode === "cloud") await pullAgentCalls(team);
        else {
          kickAvatarBriefs(team);
          await drainAvatar(team, run);
        }
        emit("state", {});
        continue;
      }
      const query = rt.cursor ? `cursor=${encodeURIComponent(rt.cursor)}&wait=25` : "wait=25";
      const res = await hubJson(team, { path: `/v1/events?${query}`, timeoutMs: 35000 });
      if (run.stop || !findTeam(team.team_id)) return;
      const was = rt.hubStatus;
      rt.hubStatus = "connected";
      rt.attempt = 0;
      if (res.resync) {
        rt.cursor = "";
        rt.synced = false;
        continue;
      }
      if (res.cursor) rt.cursor = res.cursor;
      const events = res.events || [];
      const revoked = events.find((item) => item.type === "token.revoked");
      if (revoked) {
        await forget(team.team_id, revoked.reason || "member_removed");
        return;
      }
      if (events.length) await applyEvents(team, run, events);
      else if (was !== "connected") emit("state", {});
    } catch (err) {
      if (run.stop || !findTeam(team.team_id)) return;
      const attempt = rt.attempt || 0;
      if (attempt === 0) console.error(`${team.team_id} 连接失败: ${err.message}`);
      rt.synced = false;
      rt.hubStatus = "failed";
      rt.attempt = attempt + 1;
      emit("state", {});
      await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
    }
  }
}

function ensureAdminRuntime(hubId) {
  let found = adminRuntime.get(hubId);
  if (!found) {
    found = {
      hubStatus: "connecting",
      cursor: "",
      synced: false,
      attempt: 0,
      run: null,
      snapshots: new Map(),
      needCatchup: true,
      syncEpoch: 0,
      agentStatus: new Map(),
    };
    adminRuntime.set(hubId, found);
  }
  return found;
}

function patchSnapshot(rt, teamId, convId, seq, field) {
  const snap = rt.snapshots.get(teamId);
  if (!snap) return false;
  const conv = (snap.conversations || []).find((item) => item.conversation_id === convId);
  if (!conv) return false;
  conv[field] = Math.max(conv[field] || 0, seq || 0);
  return true;
}

async function pullAdmin(admin, run) {
  const rt = ensureAdminRuntime(admin.hub_id);
  const epoch = ++rt.syncEpoch;
  const body = await hubJson(admin, { path: "/v1/sync" });
  if (run.stop || !findAdmin(admin.hub_id) || rt.syncEpoch !== epoch) return;
  let dirty = false;
  if (body.hub && body.hub.name && body.hub.name !== admin.hub_name) {
    admin.hub_name = body.hub.name;
    dirty = true;
  }
  if (body.hub && body.hub.public_url && body.hub.public_url !== admin.public_url) {
    admin.public_url = body.hub.public_url;
    dirty = true;
  }
  if (body.hub && body.hub.mode && body.hub.mode !== admin.mode) {
    admin.mode = body.hub.mode === "cloud" ? "cloud" : "edge";
    dirty = true;
  }
  if (body.user && body.user.display_name && body.user.display_name !== admin.display_name) {
    admin.display_name = body.user.display_name;
    dirty = true;
  }
  const rows = body.teams || [];
  const next = new Map(rows.map((row) => [row.team_id, row]));
  for (const teamId of Object.keys(managers)) {
    if (managers[teamId].hub_id === admin.hub_id && !next.has(teamId)) {
      await dropManager(teamId);
      dirty = true;
    }
  }
  rt.snapshots = next;
  for (const row of rows) {
    if (admin.mode === "cloud" && row.manager_status) {
      const prev = rt.agentStatus.get(row.team_id) || {};
      rt.agentStatus.set(row.team_id, {
        status: row.manager_status,
        error: row.manager_status === "error" ? (prev.error || "") : "",
        next_wake_at: prev.next_wake_at || "",
      });
    }
    if (!managers[row.team_id]) {
      managers[row.team_id] = normalizeManager(row.team_id, { hub_id: admin.hub_id });
      dirty = true;
    }
  }
  if (dirty) await save();
  const catchup = rt.needCatchup;
  rt.needCatchup = false;
  rt.hubStatus = "connected";
  if (admin.mode === "cloud") {
    await pullAgentCalls(admin);
    return;
  }
  if (catchup) {
    for (const row of rows) {
      const mgr = managers[row.team_id];
      if (!mgr || !managerEnabled(row.team_id)) continue;
      managerSlot(row.team_id).project = null;
      kick(row.team_id);
    }
  }
}

async function applyAdminEvents(admin, run, events) {
  const rt = ensureAdminRuntime(admin.hub_id);
  const wakeTeams = new Set();
  const projectTeams = new Set();
  let refresh = false;
  let agentCall = false;
  for (const ev of events) {
    if (run.stop) return;
    if (ev.type === "agent.call") {
      agentCall = true;
    } else if (ev.type === "agent.changed") {
      if (ev.team_id && (!ev.agent_type || ev.agent_type === "manager")) {
        const snap = rt.snapshots.get(ev.team_id);
        const prev = rt.agentStatus.get(ev.team_id) || {};
        rt.agentStatus.set(ev.team_id, {
          status: ev.status || "idle",
          error: ev.error !== undefined ? (ev.error || "") : (prev.error || ""),
          next_wake_at: ev.next_wake_at !== undefined
            ? (typeof ev.next_wake_at === "string" ? ev.next_wake_at : "")
            : (prev.next_wake_at || ""),
        });
        if (snap) snap.manager_status = ev.status || "idle";
      }
    } else if (ev.type === "message.new") {
      const known = patchSnapshot(rt, ev.team_id, ev.conversation_id, ev.seq, "last_seq");
      if (!known) refresh = true;
      const snap = rt.snapshots.get(ev.team_id);
      const conv = snap && (snap.conversations || []).find((item) => item.conversation_id === ev.conversation_id);
      if (!conv || (conv.participants || []).some((part) => part.kind === "manager")) wakeTeams.add(ev.team_id);
      emit("message", { team_id: ev.team_id, conversation_id: ev.conversation_id });
    } else if (ev.type === "presence.changed") {
      const snap = ev.team_id ? rt.snapshots.get(ev.team_id) : null;
      if (!snap) refresh = true;
      else {
        snap.members = (snap.members || []).map((member) => (
          member.user_id === ev.user_id ? { ...member, online: Boolean(ev.online) } : member
        ));
      }
    } else if (ev.type === "read.updated") {
      if (!patchSnapshot(rt, ev.team_id, ev.conversation_id, ev.seq, "read_seq")) refresh = true;
    } else if (ev.type === "project.changed") {
      projectTeams.add(ev.team_id);
      refresh = true;
    } else {
      refresh = true;
    }
  }
  if (refresh) await pullAdmin(admin, run);
  else if (admin.mode === "cloud" && agentCall) await pullAgentCalls(admin);
  if (admin.mode === "cloud") {
    emit("state", {});
    return;
  }
  for (const teamId of projectTeams) {
    const mgr = managers[teamId];
    if (!mgr || !managerEnabled(teamId) || run.stop) continue;
    wakeTeams.add(teamId);
    try {
      await loadProject(admin, teamId);
    } catch {
      /* 下次唤醒再读 */
    }
  }
  for (const teamId of wakeTeams) {
    const mgr = managers[teamId];
    if (mgr && managerEnabled(teamId)) kick(teamId);
  }
  emit("state", {});
}

function startAdminLoop(admin) {
  const previous = adminRuntime.get(admin.hub_id);
  if (previous && previous.run) previous.run.stop = true;
  const run = { stop: false };
  const rt = ensureAdminRuntime(admin.hub_id);
  rt.run = run;
  adminLoop(admin, run);
}

async function adminLoop(admin, run) {
  const rt = ensureAdminRuntime(admin.hub_id);
  while (!run.stop) {
    try {
      if (!rt.synced) {
        const init = await hubJson(admin, { path: "/v1/events?wait=0" });
        if (run.stop || !findAdmin(admin.hub_id)) return;
        rt.cursor = init.cursor || "";
        await pullAdmin(admin, run);
        if (run.stop || !findAdmin(admin.hub_id)) return;
        rt.synced = true;
        rt.hubStatus = "connected";
        rt.attempt = 0;
        emit("state", {});
        continue;
      }
      const query = rt.cursor ? `cursor=${encodeURIComponent(rt.cursor)}&wait=25` : "wait=25";
      const res = await hubJson(admin, { path: `/v1/events?${query}`, timeoutMs: 35000 });
      if (run.stop || !findAdmin(admin.hub_id)) return;
      const was = rt.hubStatus;
      rt.hubStatus = "connected";
      rt.attempt = 0;
      if (res.resync) {
        rt.cursor = "";
        rt.synced = false;
        rt.needCatchup = true;
        continue;
      }
      if (res.cursor) rt.cursor = res.cursor;
      const events = res.events || [];
      const revoked = events.find((item) => item.type === "token.revoked");
      if (revoked && (revoked.reason === "admin_rebind" || revoked.reason === "admin_deleted")) {
        await forgetAdmin(admin.hub_id, revoked.reason);
        return;
      }
      if (events.length) await applyAdminEvents(admin, run, events);
      else if (was !== "connected") emit("state", {});
    } catch (err) {
      if (run.stop || !findAdmin(admin.hub_id)) return;
      const attempt = rt.attempt || 0;
      if (attempt === 0) console.error(`${admin.hub_id} 连接失败: ${err.message}`);
      rt.synced = false;
      rt.needCatchup = true;
      rt.hubStatus = "failed";
      rt.attempt = attempt + 1;
      emit("state", {});
      await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]);
    }
  }
}

function considerAvatar(team, conversationId, messages) {
  if (team.mode === "cloud") return;
  if (!avatarEnabled(team) || !team.cli || !team.cli.argv.length) return;
  const rt = runtime.get(team.team_id);
  const conv = conversationOf(rt, conversationId);
  if (!conv || (conv.type !== "avatar_dm" && conv.type !== "manager_avatar")) return;
  const mine = (conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === team.user_id);
  if (mine) enqueueWake(team, messages);
}

async function drainAvatar(team, run) {
  if (!avatarEnabled(team) || !team.cli || !team.cli.argv.length) return;
  const rt = runtime.get(team.team_id);
  if (!rt || !rt.snapshot) return;
  for (const conv of rt.snapshot.conversations || []) {
    if (run.stop) return;
    if (conv.type !== "avatar_dm" && conv.type !== "manager_avatar") continue;
    if (!(conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === team.user_id)) continue;
    const prev = rt.seqs[conv.conversation_id] || 0;
    const last = conv.last_seq || 0;
    if (last <= prev) continue;
    let messages = [];
    try {
      messages = await listAll(team, conv.conversation_id, prev, "");
    } catch (err) {
      if (err.status === 403) continue;
      throw err;
    }
    if (run.stop) return;
    const seq = messages.reduce((max, item) => Math.max(max, item.seq || 0), prev);
    rt.seqs[conv.conversation_id] = Math.max(seq, last);
    considerAvatar(team, conv.conversation_id, messages);
  }
}

function enqueueWake(team, messages) {
  let slot = wakes.get(team.team_id);
  if (!slot) {
    slot = { items: [], checkBriefs: false, busy: false };
    wakes.set(team.team_id, slot);
  }
  const seen = new Set(slot.items.map((item) => item.message_id));
  for (const message of messages || []) {
    const sender = message.sender || {};
    if (!message.message_id || sender.kind === "avatar" || sender.kind === "system" || seen.has(message.message_id)) continue;
    seen.add(message.message_id);
    slot.items.push({
      conversation_id: message.conversation_id,
      message_id: message.message_id,
      from: sender.kind === "manager" ? "manager" : (sender.member_id || ""),
      text: message.text || "",
    });
  }
  if (!slot.busy && slot.items.length) runWake(team.team_id);
}

function kickAvatarBriefs(team) {
  if (!team || team.mode === "cloud") return;
  if (!avatarEnabled(team) || !team.cli || !team.cli.argv.length) return;
  let slot = wakes.get(team.team_id);
  if (!slot) {
    slot = { items: [], checkBriefs: false, busy: false };
    wakes.set(team.team_id, slot);
  }
  slot.checkBriefs = true;
  if (!slot.busy) runWake(team.team_id);
}

function wakeText(team, items, todoBriefs, selfConvId, managerDmId) {
  const off = offsetOf(team.team_id);
  const lang = languageOf(team.team_id);
  const briefs = Array.isArray(todoBriefs) ? todoBriefs : [];
  return JSON.stringify({
    team_id: team.team_id,
    now: formatLocal(Date.now(), off),
    timezone: offsetLabel(off),
    language: lang,
    avatar_dir: team.avatar.dir,
    self_conversation_id: selfConvId || "",
    manager_dm_id: managerDmId || "",
    reply: {
      method: "POST",
      url: `http://127.0.0.1:${listenPort}/agent/reply`,
      body: { team_id: team.team_id, conversation_id: "<conversation_id>", text: "<回复正文>" },
    },
    note: `工作目录根下 tasks/ 与 system/ 可写（system/skills/builtin 只读）、data/ 只读。用 reply 接口回复文本，向 manager 代交交付物用 POST /agent/submit_deliverable。命令输出不会写进会话。涉及本地文件与任务进展时只根据实际内容回答。${languageNote(lang)}`,
    messages: items,
    todo_briefs: briefs,
  });
}

function reportEdgeStatus(cred, teamId, status) {
  if (!isLiveCred(cred) || cred.mode === "cloud") return;
  hubJson(cred, {
    method: "POST",
    path: `/v1/teams/${encodeURIComponent(teamId)}/agent/status`,
    body: { status },
    timeoutMs: 3000,
  }).catch(() => {});
}

function runCommand(argv, cwd) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: cwd || undefined,
        stdio: ["ignore", "inherit", "inherit"],
      });
    } catch (err) {
      resolve({ code: 1, error: err.message });
      return;
    }
    children.add(child);
    let finished = false;
    let killTimer = null;
    const done = (code, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      children.delete(child);
      resolve({ code, error });
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
    }, WAKE_TIMEOUT_MS);
    child.on("error", (err) => done(1, err.message));
    child.on("exit", (code, signal) => {
      if (signal) done(1, "超时或被中断");
      else done(code === 0 ? 0 : (code === null ? 1 : code), code === 0 ? "" : `退出码 ${code}`);
    });
  });
}

async function runWake(teamId) {
  const slot = wakes.get(teamId);
  if (!slot || slot.busy) return;
  slot.busy = true;
  const rt = ensureRuntime(teamId);
  let failed = false;
  try {
    while (slot.items.length || slot.checkBriefs) {
      const team = findTeam(teamId);
      if (!team || !avatarEnabled(team) || !team.cli) {
        slot.items = [];
        slot.checkBriefs = false;
        break;
      }
      let todoBriefs = [];
      let selfConvId = "";
      let managerDmId = "";
      if (slot.checkBriefs) {
        if (rt.hubStatus === "connected") {
          slot.checkBriefs = false;
          const pending = await hubJson(team, { path: `/v1/teams/${encodeURIComponent(teamId)}/avatar/pending` });
          todoBriefs = Array.isArray(pending.todo_briefs) ? pending.todo_briefs : [];
          selfConvId = String(pending.self_conversation_id || "");
          managerDmId = String(pending.manager_dm_id || "");
        }
      }
      const batch = slot.items.splice(0, 20);
      if (!batch.length && !todoBriefs.length) continue;
      const convs = (rt.snapshot && rt.snapshot.conversations) || [];
      if (!selfConvId) {
        const selfC = selfAvatarConv(convs, team.user_id);
        if (selfC) selfConvId = selfC.conversation_id;
      }
      if (!managerDmId) {
        const dmC = convs.find((item) => item.type === "manager_dm" && !item.readonly);
        if (dmC) managerDmId = dmC.conversation_id;
      }
      const payload = wakeText(team, batch, todoBriefs, selfConvId, managerDmId);
      const argv = team.cli.argv.map((item) => item.split("{msg}").join(payload));
      rt.avatarStatus = "running";
      rt.avatarError = "";
      emit("state", {});
      reportEdgeStatus(team, teamId, "running");
      const result = await runCommand(argv, team.cli.cwd);
      rt.avatarStatus = result.code === 0 ? "idle" : "error";
      rt.avatarError = result.code === 0 ? "" : (result.error || `退出码 ${result.code}`);
      emit("state", {});
      reportEdgeStatus(team, teamId, rt.avatarStatus);
      if (result.code !== 0) {
        failed = true;
        break;
      }
      if (todoBriefs.length) {
        const briefs = {};
        for (const item of todoBriefs) {
          if (item && item.todo_id && Number.isInteger(item.rev) && item.rev > 0) {
            briefs[item.todo_id] = Math.max(briefs[item.todo_id] || 0, item.rev);
          }
        }
        if (Object.keys(briefs).length) {
          await hubJson(team, {
            method: "POST",
            path: `/v1/teams/${encodeURIComponent(teamId)}/avatar/ack`,
            body: { briefs },
          });
        }
      }
    }
  } catch (err) {
    failed = true;
    rt.avatarStatus = "error";
    rt.avatarError = err.message || "唤醒失败";
    emit("state", {});
    reportEdgeStatus(findTeam(teamId), teamId, "error");
  } finally {
    slot.busy = false;
    if (!failed && (slot.items.length || slot.checkBriefs)) runWake(teamId);
  }
}

function managerSlot(teamId) {
  let found = managerSlots.get(teamId);
  if (!found) {
    found = { extra: [], busy: false, dirty: false, project: null, status: "idle", failedKey: "", stopped: false, retrying: false };
    managerSlots.set(teamId, found);
  }
  return found;
}

function workdirOwners() {
  const rows = [];
  for (const mgr of Object.values(managers)) {
    if (mgr.dir) rows.push({ key: `manager:${mgr.team_id}`, dir: mgr.dir });
  }
  for (const team of teams) {
    if (team.avatar.dir) rows.push({ key: `avatar:${team.team_id}`, dir: team.avatar.dir });
  }
  return rows;
}

function pathSegment(name) {
  const cleaned = String(name ?? "").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

function workdirTaken(candidate, ownerKey, owners = workdirOwners(), platform = process.platform) {
  const target = realOrResolve(candidate, platform);
  for (const row of owners) {
    if (ownerKey && row.key === ownerKey) continue;
    const used = realOrResolve(row.dir, platform);
    if (isInsidePath(target, used, platform) || isInsidePath(used, target, platform)) return true;
  }
  return false;
}

function defaultWorkdir(hubName, ownerName, teamName, ownerKey = "", opts = {}) {
  const root = opts.dataDir || dataDir;
  const owners = opts.owners || workdirOwners();
  const platform = opts.platform || process.platform;
  const baseSeg = pathSegment(teamName);
  const parent = path.resolve(root, "workspaces", pathSegment(hubName), pathSegment(ownerName));
  const first = path.join(parent, baseSeg);
  if (!workdirTaken(first, ownerKey, owners, platform)) return first;
  for (let n = 2; n < 10000; n += 1) {
    const next = path.join(parent, `${baseSeg}-${n}`);
    if (!workdirTaken(next, ownerKey, owners, platform)) return next;
  }
  throw HubFailure(500, "internal", "默认工作目录分配失败");
}

async function ensureManagerDir(admin, teamId, teamName) {
  const mgr = managers[teamId];
  if (!mgr || mgr.dir || !teamName) return;
  mgr.dir = await prepareWorkdir(defaultWorkdir(admin.hub_name, admin.display_name, teamName, `manager:${teamId}`), `manager:${teamId}`);
}

async function assertManagedPath(workdir, rel) {
  const parts = rel.split("/").filter(Boolean);
  const root = await fs.realpath(workdir);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink()) throw HubFailure(400, "path_forbidden", "路径超出工作目录");
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
  }
  return resolveInside(workdir, path.join(workdir, ...parts));
}

async function prepareWorkdir(dir, key) {
  const resolved = path.resolve(String(dir));
  if (isForbiddenDir(resolved) || isClientInternalDir(resolved)) {
    throw HubFailure(400, "path_forbidden", "不能使用该目录");
  }
  const target = realOrResolve(resolved, process.platform);
  for (const row of workdirOwners()) {
    if (row.key === key) continue;
    const used = realOrResolve(row.dir, process.platform);
    if (isInsidePath(target, used, process.platform) || isInsidePath(used, target, process.platform)) {
      throw HubFailure(400, "invalid_request", "工作目录已被其它 team 使用");
    }
  }
  await fs.mkdir(resolved, { recursive: true });
  const sysDir = await assertManagedPath(resolved, "system");
  const tasksPath = await assertManagedPath(resolved, "tasks");
  const dataPath = await assertManagedPath(resolved, "data");
  await fs.mkdir(sysDir, { recursive: true });
  await fs.mkdir(tasksPath, { recursive: true });
  await fs.mkdir(dataPath, { recursive: true });
  const personality = await assertManagedPath(resolved, "system/personality.md");
  const memory = await assertManagedPath(resolved, "system/memory.md");
  try {
    await fs.access(personality);
  } catch {
    await fs.writeFile(personality, "");
  }
  try {
    await fs.access(memory);
  } catch {
    await fs.writeFile(memory, "");
  }
  await installBuiltinSkills(resolved);
  return resolved;
}

const BUILTIN_SKILLS = /*__BUILTIN_SKILLS__*/ null;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function builtinSkillFiles() {
  if (BUILTIN_SKILLS) return BUILTIN_SKILLS;
  const root = path.join(__dirname, "skills");
  const out = {};
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return out;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !SKILL_NAME.test(entry.name)) continue;
    try {
      out[entry.name] = await fs.readFile(path.join(root, entry.name, "SKILL.md"), "utf8");
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      throw err;
    }
  }
  return out;
}

async function installBuiltinSkills(dir) {
  const resolved = path.resolve(String(dir));
  if (isForbiddenDir(resolved) || isClientInternalDir(resolved)) {
    throw HubFailure(400, "path_forbidden", "不能使用该目录");
  }
  await fs.mkdir(resolved, { recursive: true });
  const skills = await builtinSkillFiles();
  const builtin = await assertManagedPath(resolved, "system/skills/builtin");
  const user = await assertManagedPath(resolved, "system/skills/user");
  await fs.rm(builtin, { recursive: true, force: true });
  await fs.mkdir(user, { recursive: true });
  for (const name of Object.keys(skills).sort()) {
    if (!SKILL_NAME.test(name)) continue;
    const folder = path.join(builtin, name);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "SKILL.md"), skills[name]);
  }
}

async function installKnownSkills() {
  const dirs = [];
  for (const mgr of Object.values(managers)) {
    if (mgr && mgr.dir) dirs.push(mgr.dir);
  }
  for (const team of teams) {
    if (team.avatar && team.avatar.dir) dirs.push(team.avatar.dir);
  }
  for (const dir of dirs) {
    try {
      await installBuiltinSkills(dir);
    } catch (err) {
      if (err && ["path_forbidden", "ENOENT", "EACCES", "EPERM", "ENOTDIR"].includes(err.code)) {
        console.error(`跳过无效工作目录 ${dir}: ${err.message}`);
        continue;
      }
      throw err;
    }
  }
}

async function putAgentEnabled(cred, teamId, enabled) {
  return hubJson(cred, {
    method: "PUT",
    path: `/v1/teams/${encodeURIComponent(teamId)}/agent`,
    body: { enabled: Boolean(enabled) },
  });
}

async function mappedPath(workdir, agentPath) {
  if (!workdir) throw HubFailure(400, "invalid_request", "未设置工作目录");
  return resolveInside(workdir, toLocal(workdir, agentPath));
}

function workdirOf(cred, teamId) {
  if (cred.kind === "admin") {
    const mgr = managers[teamId] || (teamId ? managers[teamId] : null);
    return (mgr && mgr.dir) || "";
  }
  return (cred.avatar && cred.avatar.dir) || "";
}

function splitRoot(agentPath) {
  if (typeof agentPath !== "string" || !agentPath) throw HubFailure(400, "invalid_request", "缺少路径");
  if (agentPath.includes("\0") || agentPath.split("/").includes("..") || agentPath.includes("\\")) {
    throw HubFailure(400, "path_forbidden", "路径含 ..");
  }
  const normalized = path.posix.normalize(agentPath);
  for (const root of [AGENT_ROOT, PRIVATE_ROOT, PUBLIC_ROOT]) {
    if (normalized === root) return { root, rel: "" };
    if (normalized.startsWith(`${root}/`)) return { root, rel: normalized.slice(root.length + 1) };
  }
  throw HubFailure(400, "path_forbidden", "路径超出允许范围");
}

function joinAgent(root, rel) {
  return rel ? `${root}/${rel}` : `${root}/`;
}

function localAccess(rel) {
  const full = (rel ? `${AGENT_ROOT}/${rel}` : AGENT_ROOT).toLowerCase();
  const builtin = `${AGENT_ROOT}/system/skills/builtin`;
  if (full === builtin || full.startsWith(`${builtin}/`)) return "r";
  if (full === `${AGENT_ROOT}/system` || full.startsWith(`${AGENT_ROOT}/system/`)) return "rw";
  if (full === `${AGENT_ROOT}/tasks` || full.startsWith(`${AGENT_ROOT}/tasks/`)) return "rw";
  if (full === `${AGENT_ROOT}/data` || full.startsWith(`${AGENT_ROOT}/data/`)) return "r";
  return "";
}

function hasReadonlyDescendant(rel) {
  const lower = (rel ? `${AGENT_ROOT}/${rel}` : AGENT_ROOT).toLowerCase().replace(/\/+$/, "");
  return `${AGENT_ROOT}/system/skills/builtin`.startsWith(`${lower}/`);
}

function assertLocal(rel, need) {
  const have = localAccess(rel);
  if (!have) throw HubFailure(400, "path_forbidden", "路径未授权");
  if (need === "w" && (have !== "rw" || hasReadonlyDescendant(rel))) {
    throw HubFailure(400, "invalid_request", "路径只读");
  }
}

function assertZone(cred, loc, need) {
  if (loc.root === AGENT_ROOT) {
    assertLocal(loc.rel, need);
    return;
  }
  if (need === "r") return;
  if (loc.root === PRIVATE_ROOT || cred.kind !== "admin") throw HubFailure(400, "invalid_request", "路径只读");
}

function conversationsOf(cred, teamId) {
  if (cred.kind === "admin") {
    const rt = adminRuntime.get(cred.hub_id);
    const snap = rt && rt.snapshots.get(teamId);
    return (snap && snap.conversations) || [];
  }
  const rt = runtime.get(teamId);
  return (rt && rt.snapshot && rt.snapshot.conversations) || [];
}

function agentConversations(cred, teamId) {
  return conversationsOf(cred, teamId).filter((item) => {
    const parts = item.participants || [];
    if (cred.kind === "admin") return parts.some((part) => part.kind === "manager");
    return parts.some((part) => part.kind === "avatar" && part.member_id === cred.user_id)
      || (item.type === "manager_dm" && parts.some((part) => part.kind === "member" && part.member_id === cred.user_id));
  });
}

function readOnlyDriver() {
  const reject = async () => {
    throw HubFailure(400, "invalid_request", "路径只读");
  };
  return { write: reject, mkdir: reject, move: reject, remove: reject };
}

const PROTECTED_LOCAL_ROOTS = new Set([
  "",
  "tasks",
  "data",
  "system",
  "system/skills",
  "system/skills/builtin",
  "system/skills/user",
]);

function isProtectedLocalRoot(rel) {
  return PROTECTED_LOCAL_ROOTS.has(String(rel || "").toLowerCase().replace(/^\/+|\/+$/g, ""));
}

function localDriver(workdir) {
  async function locate(rel, need) {
    assertLocal(rel, need);
    const local = await mappedPath(workdir, joinAgent(AGENT_ROOT, rel));
    const root = await fs.realpath(workdir);
    const resolvedRel = path.relative(root, local).split(path.sep).join("/");
    assertLocal(resolvedRel, need);
    return { local, resolvedRel };
  }
  async function ensureAbsent(local) {
    try {
      await fs.lstat(local);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      throw err;
    }
    throw HubFailure(400, "invalid_request", "路径已存在");
  }
  return {
    async stat(rel) {
      const { local } = await locate(rel, "r");
      try {
        const info = await fs.stat(local);
        return { kind: info.isDirectory() ? "dir" : "file" };
      } catch (err) {
        if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
        throw err;
      }
    },
    async list(rel) {
      const info = await this.stat(rel);
      if (!info) throw HubFailure(404, "not_found", "没有这个路径");
      if (info.kind !== "dir") throw HubFailure(400, "invalid_request", "不是目录");
      const { local } = await locate(rel, "r");
      const root = await fs.realpath(workdir);
      const names = await fs.readdir(local, { withFileTypes: true });
      const entries = [];
      for (const entry of names) {
        let kind = entry.isDirectory() ? "dir" : "file";
        try {
          const child = await resolveInside(workdir, path.join(local, entry.name));
          const childRel = path.relative(root, child).split(path.sep).join("/");
          if (!localAccess(childRel)) continue;
          if (entry.isSymbolicLink()) {
            const targetInfo = await fs.stat(child);
            kind = targetInfo.isDirectory() ? "dir" : "file";
          }
        } catch {
          continue;
        }
        entries.push({ name: entry.name, kind });
      }
      return entries;
    },
    async read(rel) {
      const { local } = await locate(rel, "r");
      try {
        return await fs.readFile(local);
      } catch (err) {
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "没有这个文件");
        if (err && (err.code === "EISDIR" || err.code === "ENOTDIR")) throw HubFailure(400, "invalid_request", "不是文件");
        throw err;
      }
    },
    async write(rel, buf, opts) {
      const { local, resolvedRel } = await locate(rel, "w");
      if (isProtectedLocalRoot(rel) || isProtectedLocalRoot(resolvedRel)) {
        throw HubFailure(400, "invalid_request", "不是文件");
      }
      if (!opts || !opts.overwrite) await ensureAbsent(local);
      try {
        await fs.mkdir(path.dirname(local), { recursive: true });
        await fs.writeFile(local, buf);
      } catch (err) {
        if (err && (err.code === "EISDIR" || err.code === "ENOTDIR" || err.code === "EEXIST")) {
          throw HubFailure(400, "invalid_request", "路径已存在或不是文件");
        }
        throw err;
      }
    },
    async mkdir(rel) {
      if (!rel) throw HubFailure(400, "invalid_request", "路径无效");
      const { local } = await locate(rel, "w");
      try {
        await fs.mkdir(local);
      } catch (err) {
        if (err && err.code === "EEXIST") throw HubFailure(400, "invalid_request", "路径已存在");
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "父目录不存在");
        if (err && err.code === "ENOTDIR") throw HubFailure(400, "invalid_request", "父路径不是目录");
        throw err;
      }
    },
    async move(src, dst) {
      if (isProtectedLocalRoot(src) || isProtectedLocalRoot(dst)) {
        throw HubFailure(400, "invalid_request", "不能移动内置分区根目录");
      }
      const from = await locate(src, "w");
      const to = await locate(dst, "w");
      if (isProtectedLocalRoot(from.resolvedRel) || isProtectedLocalRoot(to.resolvedRel)) {
        throw HubFailure(400, "invalid_request", "不能移动内置分区根目录");
      }
      if (samePath(from.local, to.local, process.platform) || isInsidePath(to.local, from.local, process.platform)) {
        throw HubFailure(400, "invalid_request", "路径无效");
      }
      try {
        await fs.lstat(from.local);
      } catch (err) {
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "没有这个路径");
        if (err && err.code === "ENOTDIR") throw HubFailure(400, "invalid_request", "父路径不是目录");
        throw err;
      }
      await ensureAbsent(to.local);
      try {
        await fs.mkdir(path.dirname(to.local), { recursive: true });
        await fs.rename(from.local, to.local);
      } catch (err) {
        if (err && (err.code === "ENOTDIR" || err.code === "EISDIR" || err.code === "EINVAL")) {
          throw HubFailure(400, "invalid_request", "路径无效");
        }
        throw err;
      }
    },
    async remove(rel) {
      if (!rel || isProtectedLocalRoot(rel)) throw HubFailure(400, "invalid_request", "不能删除内置分区根目录");
      const { local, resolvedRel } = await locate(rel, "w");
      if (isProtectedLocalRoot(resolvedRel)) throw HubFailure(400, "invalid_request", "不能删除内置分区根目录");
      try {
        await fs.lstat(local);
        await fs.rm(local, { recursive: true });
      } catch (err) {
        if (err && err.code === "ENOENT") throw HubFailure(404, "not_found", "没有这个路径");
        if (err && err.code === "ENOTDIR") throw HubFailure(400, "invalid_request", "父路径不是目录");
        throw err;
      }
    },
  };
}

function privateDriver(cred, teamId, as) {
  async function filesOf(conversationId) {
    assertConv(teamId, conversationId);
    const page = await hubJson(cred, {
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?as=${encodeURIComponent(as)}`,
    });
    return page.files || [];
  }
  function split(rel) {
    const slash = rel.indexOf("/");
    if (slash < 0) return { cid: rel, name: "" };
    return { cid: rel.slice(0, slash), name: rel.slice(slash + 1) };
  }
  return {
    ...readOnlyDriver(),
    async stat(rel) {
      if (!rel) return { kind: "dir" };
      const { cid, name } = split(rel);
      if (!name) {
        return agentConversations(cred, teamId).some((item) => item.conversation_id === cid) ? { kind: "dir" } : null;
      }
      if (name.includes("/")) return null;
      const found = (await filesOf(cid)).find((item) => item.name === name);
      return found ? { kind: "file" } : null;
    },
    async list(rel) {
      if (!rel) return agentConversations(cred, teamId).map((item) => ({ name: item.conversation_id, kind: "dir" }));
      if (rel.includes("/")) throw HubFailure(400, "invalid_request", "不是目录");
      return (await filesOf(rel)).map((item) => ({ name: item.name, kind: "file" }));
    },
    async read(rel) {
      const { cid, name } = split(rel);
      if (!name || name.includes("/")) throw HubFailure(400, "invalid_request", "不是文件");
      const found = (await filesOf(cid)).find((item) => item.name === name);
      if (!found) throw HubFailure(404, "not_found", "没有这个文件");
      const upstream = await hubRaw(cred, { path: `/v1/staging/${encodeURIComponent(found.file_id)}?as=${encodeURIComponent(as)}` });
      return Buffer.from(await upstream.arrayBuffer());
    },
    async fileId(rel) {
      const { cid, name } = split(rel);
      if (!name || name.includes("/")) throw HubFailure(400, "invalid_request", "不是文件");
      const found = (await filesOf(cid)).find((item) => item.name === name);
      if (!found) throw HubFailure(404, "not_found", "没有这个文件");
      return found.file_id;
    },
  };
}

function publicDriver(cred, teamId, as) {
  const role = as === "manager" ? "manager" : "";
  function withRole(body) {
    return role ? { ...body, as: role } : body;
  }
  async function listAt(rel) {
    const page = await hubJson(cred, {
      path: `/v1/teams/${encodeURIComponent(teamId)}/drive?path=${encodeURIComponent(rel)}`,
    });
    return (page.entries || []).map((item) => ({ name: item.name, kind: item.kind === "dir" ? "dir" : "file" }));
  }
  return {
    async stat(rel) {
      if (!rel) return { kind: "dir" };
      const slash = rel.lastIndexOf("/");
      const parent = slash < 0 ? "" : rel.slice(0, slash);
      const name = slash < 0 ? rel : rel.slice(slash + 1);
      const entries = await listAt(parent);
      return entries.find((item) => item.name === name) || null;
    },
    async list(rel) {
      const info = await this.stat(rel);
      if (!info) throw HubFailure(404, "not_found", "没有这个路径");
      if (info.kind !== "dir") throw HubFailure(400, "invalid_request", "不是目录");
      return listAt(rel);
    },
    async read(rel) {
      const upstream = await hubRaw(cred, {
        path: `/v1/teams/${encodeURIComponent(teamId)}/drive/file?path=${encodeURIComponent(rel)}`,
      });
      return Buffer.from(await upstream.arrayBuffer());
    },
    async write(rel, buf, opts) {
      const overwrite = opts && opts.overwrite ? "&overwrite=1" : "";
      const roleQuery = role ? `&as=${role}` : "";
      return hubJson(cred, {
        method: "POST",
        path: `/v1/teams/${encodeURIComponent(teamId)}/drive/upload?path=${encodeURIComponent(rel)}${overwrite}${roleQuery}`,
        buffer: buf,
        timeoutMs: 120000,
      });
    },
    async mkdir(rel) {
      return hubJson(cred, {
        method: "POST",
        path: `/v1/teams/${encodeURIComponent(teamId)}/drive/ops`,
        body: withRole({ op: "mkdir", path: rel }),
      });
    },
    async move(src, dst) {
      return hubJson(cred, {
        method: "POST",
        path: `/v1/teams/${encodeURIComponent(teamId)}/drive/ops`,
        body: withRole({ op: "move", path: src, to: dst }),
      });
    },
    async remove(rel) {
      return hubJson(cred, {
        method: "POST",
        path: `/v1/teams/${encodeURIComponent(teamId)}/drive/ops`,
        body: withRole({ op: "delete", path: rel }),
      });
    },
    async copyFromStaging(fileId, rel) {
      return hubJson(cred, {
        method: "POST",
        path: `/v1/teams/${encodeURIComponent(teamId)}/drive/copy`,
        body: { file_id: fileId, path: rel, as: "manager" },
      });
    },
  };
}

function openFs(cred, teamId) {
  const as = cred.kind === "admin" ? "manager" : "avatar";
  return {
    [AGENT_ROOT]: localDriver(workdirOf(cred, teamId)),
    [PRIVATE_ROOT]: privateDriver(cred, teamId, as),
    [PUBLIC_ROOT]: publicDriver(cred, teamId, as),
  };
}

async function walkZone(drv, rel, onFile) {
  const entries = await drv.list(rel);
  for (const entry of entries) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.kind === "dir") await walkZone(drv, child, onFile);
    else await onFile(child);
  }
}

async function transferFile(fsys, src, dst) {
  const from = fsys[src.root];
  const info = await from.stat(src.rel);
  if (!info) throw HubFailure(404, "not_found", "没有这个路径");
  if (info.kind === "dir") throw HubFailure(400, "invalid_request", "不是文件");
  if (src.root === PRIVATE_ROOT && dst.root === PUBLIC_ROOT && from.fileId) {
    await fsys[PUBLIC_ROOT].copyFromStaging(await from.fileId(src.rel), dst.rel);
    return;
  }
  const buf = await from.read(src.rel);
  await fsys[dst.root].write(dst.rel, buf, { overwrite: false });
}

async function runFileTool(cred, teamId, tool, args) {
  const workdir = workdirOf(cred, teamId);
  const resolvedWorkdir = workdir ? path.resolve(workdir) : "";
  const localMeta = (loc, shown) => {
    if (!resolvedWorkdir) return {};
    if (loc.root === AGENT_ROOT) return { local_workdir: resolvedWorkdir, local_path: toLocal(resolvedWorkdir, shown) };
    return { local_workdir: resolvedWorkdir };
  };
  const fsys = openFs(cred, teamId);
  const at = (value) => {
    const loc = splitRoot(value);
    return { loc, drv: fsys[loc.root], shown: joinAgent(loc.root, loc.rel) };
  };
  if (tool === "Read") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "r");
    const text = (await hit.drv.read(hit.loc.rel)).toString("utf8");
    const lines = text.split("\n");
    const offset = Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 1;
    const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : lines.length;
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown, content: lines.slice(offset - 1, offset - 1 + limit).join("\n") };
  }
  if (tool === "Write") {
    if (typeof args.content !== "string") throw HubFailure(400, "invalid_request", "缺少内容");
    const hit = at(args.path);
    assertZone(cred, hit.loc, "w");
    await hit.drv.write(hit.loc.rel, Buffer.from(args.content), { overwrite: true });
    if (hit.loc.root === AGENT_ROOT && hit.loc.rel.toLowerCase().startsWith("tasks/")) emit("state", {});
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown };
  }
  if (tool === "Edit") {
    if (typeof args.old_string !== "string" || typeof args.new_string !== "string") {
      throw HubFailure(400, "invalid_request", "缺少替换内容");
    }
    const hit = at(args.path);
    assertZone(cred, hit.loc, "w");
    const text = (await hit.drv.read(hit.loc.rel)).toString("utf8");
    const parts = text.split(args.old_string);
    if (parts.length !== 2) throw HubFailure(400, "invalid_request", "old_string 必须唯一匹配");
    await hit.drv.write(hit.loc.rel, Buffer.from(parts.join(args.new_string)), { overwrite: true });
    if (hit.loc.root === AGENT_ROOT && hit.loc.rel.toLowerCase().startsWith("tasks/")) emit("state", {});
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown };
  }
  if (tool === "LS") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "r");
    const entries = await hit.drv.list(hit.loc.rel);
    return { ...localMeta(hit.loc, hit.shown), entries: entries.map((entry) => ({ name: entry.name, type: entry.kind === "dir" ? "dir" : "file" })) };
  }
  if (tool === "Mkdir" || tool === "Rm") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "w");
    if (!hit.loc.rel) throw HubFailure(400, "invalid_request", "路径无效");
    if (tool === "Mkdir") await hit.drv.mkdir(hit.loc.rel);
    else await hit.drv.remove(hit.loc.rel);
    if (hit.loc.root === AGENT_ROOT && hit.loc.rel.toLowerCase().startsWith("tasks/")) emit("state", {});
    return { ...localMeta(hit.loc, hit.shown), path: hit.shown };
  }
  if (tool === "Mv" || tool === "Cp") {
    const src = at(args.src);
    const dst = at(args.dst);
    assertZone(cred, src.loc, tool === "Mv" ? "w" : "r");
    assertZone(cred, dst.loc, "w");
    if (!src.loc.rel || !dst.loc.rel) throw HubFailure(400, "invalid_request", "路径无效");
    if (tool === "Mv" && src.loc.root === dst.loc.root) await src.drv.move(src.loc.rel, dst.loc.rel);
    else {
      await transferFile(fsys, src.loc, dst.loc);
      if (tool === "Mv") await src.drv.remove(src.loc.rel);
    }
    if ((src.loc.root === AGENT_ROOT && src.loc.rel.toLowerCase().startsWith("tasks/"))
      || (dst.loc.root === AGENT_ROOT && dst.loc.rel.toLowerCase().startsWith("tasks/"))) {
      emit("state", {});
    }
    return { ...localMeta(dst.loc, dst.shown), path: dst.shown };
  }
  if (tool === "Glob" || tool === "Grep") {
    const hit = at(args.path);
    assertZone(cred, hit.loc, "r");
    if (typeof args.pattern !== "string" || !args.pattern) throw HubFailure(400, "invalid_request", "缺少 pattern");
    if (tool === "Glob") {
      const files = [];
      await walkZone(hit.drv, hit.loc.rel, async (rel) => {
        const shown = joinAgent(hit.loc.root, rel);
        const sub = hit.loc.rel && rel.startsWith(`${hit.loc.rel}/`) ? rel.slice(hit.loc.rel.length + 1) : rel;
        if (globMatch(sub, args.pattern) || globMatch(rel, args.pattern) || globMatch(rel.split("/").pop(), args.pattern)) files.push(shown);
      });
      return { ...localMeta(hit.loc, hit.shown), files };
    }
    let re;
    try {
      re = new RegExp(args.pattern);
    } catch {
      throw HubFailure(400, "invalid_request", "pattern 无效");
    }
    const filter = typeof args.glob === "string" && args.glob ? globToRegExp(args.glob) : null;
    const matches = [];
    await walkZone(hit.drv, hit.loc.rel, async (rel) => {
      const base = rel.split("/").pop();
      if (filter && !filter.test(base)) return;
      let buf;
      try {
        buf = await hit.drv.read(rel);
      } catch {
        return;
      }
      if (!buf || buf.length > 8 * 1024 * 1024 || buf.includes(0)) return;
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (re.test(lines[i])) matches.push({ path: joinAgent(hit.loc.root, rel), line: i + 1, text: lines[i] });
      }
    });
    return { ...localMeta(hit.loc, hit.shown), matches };
  }
  throw HubFailure(400, "invalid_request", `未知工具 ${tool}`);
}

async function readAgentBytes(cred, teamId, agentPath) {
  const loc = splitRoot(agentPath);
  assertZone(cred, loc, "r");
  const buf = await openFs(cred, teamId)[loc.root].read(loc.rel);
  const name = loc.rel.split("/").pop();
  if (!name) throw HubFailure(400, "invalid_request", "不是文件");
  return { name: fileNameOf(name), buf };
}

function managerStatus(teamId) {
  const mgr = managers[teamId];
  const admin = mgr && findAdmin(mgr.hub_id);
  if (admin && admin.mode === "cloud") {
    const st = ensureAdminRuntime(admin.hub_id).agentStatus.get(teamId);
    return (st && st.status) || "idle";
  }
  const slot = managerSlots.get(teamId);
  if (slot && slot.status === "running") return "running";
  if ((slot && slot.status === "error") || (mgr && mgr.error)) return "error";
  return "idle";
}

function timePoints(project) {
  if (!project || !project.plan) return [];
  const states = (project.progress && project.progress.milestone_states) || {};
  const points = [];
  for (const todo of (project.progress && project.progress.todos) || []) {
    if (todo.status === "done" || todo.status === "cancelled") continue;
    if (todo.check_at) points.push({ type: "time", kind: "todo_check", todo_id: todo.id, at: todo.check_at });
  }
  for (const milestone of project.plan.milestones || []) {
    if (states[milestone.id] === "done" || states[milestone.id] === "missed") continue;
    if (milestone.deadline) points.push({ type: "time", kind: "milestone_deadline", milestone_id: milestone.id, at: milestone.deadline });
  }
  if (project.plan.final_deadline) points.push({ type: "time", kind: "final_deadline", at: project.plan.final_deadline });
  return points;
}

function dueTimePoints(project, lastLocal, nowMs, off) {
  const start = lastLocal ? parseLocal(lastLocal, off) : Number.NEGATIVE_INFINITY;
  return timePoints(project).filter((item) => {
    const at = parseLocal(item.at, off);
    return Number.isFinite(at) && at > start && at <= nowMs;
  }).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function nextTimeMs(project, nowMs, off) {
  let best = null;
  for (const item of timePoints(project)) {
    const at = parseLocal(item.at, off);
    if (!Number.isFinite(at) || at <= nowMs) continue;
    if (best === null || at < best) best = at;
  }
  return best;
}

function armTimers() {
  if (armTimer) clearTimeout(armTimer);
  armTimer = null;
  const nowMs = Date.now();
  let best = null;
  let teamId = null;
  for (const id of Object.keys(managers)) {
    if (!managerEnabled(id)) continue;
    const next = nextTimeMs(managerSlot(id).project, nowMs, offsetOf(id));
    if (next === null) continue;
    if (best === null || next < best) {
      best = next;
      teamId = id;
    }
  }
  if (best === null || !teamId) return;
  const wait = Math.min(Math.max(0, best - nowMs), 2147483647);
  armTimer = setTimeout(() => {
    armTimer = null;
    if (managers[teamId] && managerEnabled(teamId) && best <= Date.now()) kick(teamId);
    armTimers();
  }, wait);
  if (armTimer.unref) armTimer.unref();
}

function wakeFromMessage(message, convType, nowMs, off) {
  const sender = message.sender || {};
  const item = {
    type: sender.kind === "system" ? "system" : sender.kind === "avatar" ? "avatar_reply" : "member_message",
    conversation_id: message.conversation_id,
    conversation: convType || "",
    from: sender.kind === "member" || sender.kind === "avatar" ? (sender.member_id || "") : "system",
    message_id: message.message_id,
    seq: message.seq,
    text: message.text || "",
    at: message.created_at || "",
  };
  const atMs = parseLocal(item.at, off);
  if (Array.isArray(message.files) && message.files.length) {
    item.files = message.files.map((file) => ({ file_id: file.file_id, name: file.name }));
  }
  if (Number.isFinite(atMs) && nowMs - atMs > 30000) item.delayed_seconds = Math.floor((nowMs - atMs) / 1000);
  return item;
}

function deliveredOf(items) {
  const delivered = {};
  for (const item of items) {
    if (!item.conversation_id || !item.seq) continue;
    delivered[item.conversation_id] = Math.max(delivered[item.conversation_id] || 0, item.seq || 0);
  }
  return delivered;
}

function ackBodyOf(items, off, currentLast) {
  const latest = items.reduce((max, item) => {
    const at = item.type === "time" ? parseLocal(item.at, off) : NaN;
    if (!Number.isFinite(at)) return max;
    if (!max || at > parseLocal(max, off)) return item.at;
    return max;
  }, "");
  const prevMs = currentLast ? parseLocal(currentLast, off) : Number.NEGATIVE_INFINITY;
  const latestMs = latest ? parseLocal(latest, off) : NaN;
  const body = { delivered: deliveredOf(items) };
  if (Number.isFinite(latestMs) && latestMs > prevMs) body.last_time_wake_at = latest;
  const briefs = {};
  for (const item of items) {
    if (item && item.type === "todo_brief" && item.todo_id && Number.isInteger(item.rev) && item.rev > 0) {
      briefs[item.todo_id] = Math.max(briefs[item.todo_id] || 0, item.rev);
    }
  }
  if (Object.keys(briefs).length) body.briefs = briefs;
  return body;
}

function itemKey(items) {
  return items.map((item) => [item.type, item.message_id || "", item.kind || "", item.todo_id || "", item.rev || "", item.milestone_id || "", item.at || ""].join(":")).sort().join("|");
}

function ownManagerDm(admin, teamId) {
  const rt = adminRuntime.get(admin.hub_id);
  const snap = rt && rt.snapshots.get(teamId);
  return ((snap && snap.conversations) || []).find((item) => item.type === "manager_dm" && !item.readonly) || null;
}

function addCard(mgr, conversationId, kind, payload) {
  const seq = mgr.next_seq;
  mgr.next_seq = seq - 1;
  const card = {
    message_id: `local_${randomBytes(6).toString("hex")}`,
    conversation_id: conversationId,
    kind,
    created_at: formatLocal(Date.now(), offsetOf(mgr.team_id)),
    seq,
    read: false,
    payload,
  };
  mgr.cards.push(card);
  return card;
}

function presentConversations(list, holder) {
  const cards = (holder && holder.cards) || [];
  return (list || []).map((conv) => {
    const localUnread = cards.filter((card) => card.conversation_id === conv.conversation_id && !card.read).length;
    return localUnread ? { ...conv, local_unread: localUnread } : conv;
  });
}

function markCardsRead(teamId, conversationId) {
  let dirty = false;
  for (const holder of [managers[teamId], findTeam(teamId)]) {
    for (const card of (holder && holder.cards) || []) {
      if (card.conversation_id === conversationId && !card.read) {
        card.read = true;
        dirty = true;
      }
    }
  }
  return dirty;
}

function managerWakeText(admin, mgr, teamId, items, off) {
  const lang = languageOf(teamId);
  return JSON.stringify({
    team_id: teamId,
    now: formatLocal(Date.now(), off),
    timezone: offsetLabel(off),
    language: lang,
    manager_dir: mgr.dir,
    api: {
      base: `http://127.0.0.1:${listenPort}/agent/manager`,
      note: `身份固定是 manager。路径分三个根：/crabteam-agent/ 是工作目录（tasks/ 与 system/ 可写，其中 system/skills/builtin 只读，data/ 只读），/crabteam-private/ 是本 agent 参与会话的文件（只读），/crabteam-public/ 是群空间（可读写）。文件工具用 POST，JSON 请求体都带 team_id。时间用团队时区的 YYYY-MM-DD HH:mm:ss。${languageNote(lang)}`,
    },
    crabteam_wake: items,
  });
}

async function loadProject(admin, teamId) {
  const project = await hubJson(admin, { path: `/v1/teams/${encodeURIComponent(teamId)}/project` });
  managerSlot(teamId).project = project;
  armTimers();
  return project;
}

function enqueueExtra(teamId, type) {
  const slot = managerSlot(teamId);
  slot.extra.push({ type, at: formatLocal(Date.now(), offsetOf(teamId)) });
  slot.failedKey = "";
  kick(teamId);
}

async function deliverOnce(teamId) {
  const mgr = managers[teamId];
  const admin = mgr && findAdmin(mgr.hub_id);
  const slot = managerSlot(teamId);
  if (!mgr || !admin || slot.stopped || !managerEnabled(teamId) || !mgr.cli || !mgr.cli.argv.length) {
    if (slot.status === "running") slot.status = "idle";
    return;
  }
  const rt = ensureAdminRuntime(admin.hub_id);
  if (rt.hubStatus !== "connected") {
    slot.status = "paused";
    return;
  }
  if (!slot.project) await loadProject(admin, teamId);
  if (!managers[teamId] || slot.stopped) return;
  const page = await hubJson(admin, { path: `/v1/teams/${encodeURIComponent(teamId)}/manager/pending` });
  if (!managers[teamId] || slot.stopped) return;
  const nowMs = Date.now();
  const off = offsetOf(teamId);
  const snap = ensureAdminRuntime(admin.hub_id).snapshots.get(teamId);
  const convType = (id) => ((snap && snap.conversations) || []).find((item) => item.conversation_id === id)?.type || "";
  const messages = (page.messages || []).map((message) => wakeFromMessage(message, convType(message.conversation_id), nowMs, off));
  const todoBriefs = Array.isArray(page.todo_briefs) ? page.todo_briefs : [];
  const last = Object.prototype.hasOwnProperty.call(page, "last_time_wake_at") ? page.last_time_wake_at : mgr.last_time_wake_at;
  const times = dueTimePoints(slot.project, last, nowMs, off);
  const extras = slot.extra.splice(0, slot.extra.length);
  const items = [...messages, ...todoBriefs, ...times, ...extras].sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  if (!items.length) {
    slot.status = "idle";
    return;
  }
  const key = itemKey(items);
  if (key === slot.failedKey) {
    slot.extra = extras.concat(slot.extra);
    return;
  }
  const text = managerWakeText(admin, mgr, teamId, items, off);
  slot.status = "running";
  mgr.error = "";
  emit("state", {});
  reportEdgeStatus(admin, teamId, "running");
  const result = await runCommand(mgr.cli.argv.map((item) => item.split("{msg}").join(text)), mgr.cli.cwd);
  if (!managers[teamId] || slot.stopped) {
    reportEdgeStatus(admin, teamId, "idle");
    return;
  }
  if (result.code !== 0) {
    const reason = result.error || `退出码 ${result.code}`;
    mgr.error = reason;
    slot.status = "error";
    slot.failedKey = key;
    const conv = ownManagerDm(admin, teamId);
    if (conv) addCard(mgr, conv.conversation_id, "agent_error", { reason, retried: false, wake: text });
    await save();
    emit("state", {});
    reportEdgeStatus(admin, teamId, "error");
    if (conv) emit("message", { team_id: teamId, conversation_id: conv.conversation_id });
    return;
  }
  const ackBody = ackBodyOf(items, off, last || mgr.last_time_wake_at);
  await hubJson(admin, {
    method: "POST",
    path: `/v1/teams/${encodeURIComponent(teamId)}/manager/ack`,
    body: ackBody,
  });
  if (!managers[teamId]) return;
  if (ackBody.last_time_wake_at) mgr.last_time_wake_at = ackBody.last_time_wake_at;
  else if (last && !mgr.last_time_wake_at) mgr.last_time_wake_at = last;
  mgr.error = "";
  slot.status = "idle";
  slot.failedKey = "";
  await save();
  armTimers();
  if (dueTimePoints(slot.project, mgr.last_time_wake_at, Date.now(), off).length) slot.dirty = true;
  emit("state", {});
  reportEdgeStatus(admin, teamId, "idle");
}

function kick(teamId) {
  const mgr = managers[teamId];
  const owner = mgr && findAdmin(mgr.hub_id);
  if (owner && owner.mode === "cloud") return Promise.resolve();
  const slot = managerSlot(teamId);
  if (slot.stopped) return Promise.resolve();
  slot.dirty = true;
  if (slot.busy) return Promise.resolve();
  slot.busy = true;
  const job = (async () => {
    try {
      while (slot.dirty && !slot.stopped) {
        slot.dirty = false;
        try {
          await deliverOnce(teamId);
        } catch (err) {
          if (!managers[teamId] || slot.stopped) return;
          slot.status = "paused";
          emit("state", {});
          reportEdgeStatus(owner, teamId, "idle");
          if (err && err.status !== 401) console.error(`${teamId} 唤醒失败: ${err.message}`);
          break;
        }
      }
    } finally {
      slot.busy = false;
      if (slot.dirty && !slot.stopped) kick(teamId);
    }
  })();
  return job;
}

async function replayWake(teamId, messageId) {
  const mgr = mustManager(teamId);
  const admin = mustAdmin(teamId);
  const card = (mgr.cards || []).find((item) => item.message_id === messageId && item.kind === "agent_error");
  if (!card) throw HubFailure(404, "not_found", "没有这张卡片");
  if (card.payload && card.payload.retried) return { ok: true };
  if (!mgr.cli || !mgr.cli.argv.length) throw HubFailure(400, "cli_required", "先让 agent 注册 CLI");
  const slot = managerSlot(teamId);
  if (slot.busy || slot.retrying) throw HubFailure(409, "invalid_request", "manager 正在运行");
  const text = String((card.payload && card.payload.wake) || "");
  slot.retrying = true;
  slot.busy = true;
  slot.status = "running";
  mgr.error = "";
  emit("state", {});
  reportEdgeStatus(admin, teamId, "running");
  try {
    const result = await runCommand(mgr.cli.argv.map((item) => item.split("{msg}").join(text)), mgr.cli.cwd);
    if (!managers[teamId] || slot.stopped) {
      reportEdgeStatus(admin, teamId, "idle");
      return { ok: false };
    }
    card.payload = { ...(card.payload || {}), retried: true };
    if (result.code !== 0) {
      const reason = result.error || `退出码 ${result.code}`;
      mgr.error = reason;
      slot.status = "error";
      addCard(mgr, card.conversation_id, "agent_error", { reason, retried: false, wake: text });
    } else {
      let items = [];
      try {
        items = JSON.parse(text).crabteam_wake || [];
      } catch {
        items = [];
      }
      const off = offsetOf(teamId);
      const body = ackBodyOf(items, off, mgr.last_time_wake_at);
      await hubJson(admin, {
        method: "POST",
        path: `/v1/teams/${encodeURIComponent(teamId)}/manager/ack`,
        body,
      });
      if (!managers[teamId]) return { ok: true };
      if (body.last_time_wake_at) mgr.last_time_wake_at = body.last_time_wake_at;
      mgr.error = "";
      slot.status = "idle";
      slot.failedKey = "";
    }
    await save();
    emit("state", {});
    reportEdgeStatus(admin, teamId, slot.status === "error" ? "error" : "idle");
    emit("message", { team_id: teamId, conversation_id: card.conversation_id });
    return { ok: result.code === 0 };
  } finally {
    slot.retrying = false;
    slot.busy = false;
    if (!slot.stopped && managers[teamId]) kick(teamId);
  }
}

function viewTeam(team, agent) {
  const rt = runtime.get(team.team_id) || {};
  const snap = rt.snapshot;
  const view = {
    team_id: team.team_id,
    hub_id: team.hub_id,
    hub_name: team.hub_name,
    name: (snap && snap.name) || "",
    status: (snap && snap.status) || "",
    role: "member",
    owner: (snap && snap.owner) || "",
    hub_status: rt.hubStatus || "connecting",
    self_user_id: team.user_id,
    display_name: team.display_name,
    utc_offset: Number.isInteger(snap && snap.utc_offset) ? snap.utc_offset : 0,
    language: snap && snap.language === "zh-CN" ? "zh-CN" : "en",
    members: ((snap && snap.members) || []).map((member) => ({
      user_id: member.user_id,
      display_name: member.display_name,
      avatar_enabled: Boolean(member.avatar_enabled),
      avatar_status: member.user_id === team.user_id
        ? (rt.avatarStatus || member.avatar_status || "idle")
        : "idle",
      online: Boolean(member.online),
      is_admin: Boolean(member.is_admin),
    })),
    invites: presentInvites(snap && snap.invites),
    former_members: (snap && snap.former_members) || [],
    conversations: presentConversations((snap && snap.conversations) || [], team),
    avatar: {
      enabled: avatarEnabled(team),
      dir: team.avatar.dir || "",
      status: rt.avatarStatus || "idle",
      error: rt.avatarError || "",
      next_wake_at: team.mode === "cloud" ? (rt.nextWakeAt || "") : "",
    },
    manager: {
      enabled: Boolean(snap && snap.manager_enabled),
      dir: "",
      status: "idle",
      error: "",
    },
    cli_registered: Boolean(team.cli && team.cli.argv && team.cli.argv.length),
  };
  if (agent) view.cli = team.cli ? { argv: team.cli.argv, cwd: team.cli.cwd || "" } : null;
  return view;
}

function presentMembers(list) {
  return (list || []).map((member) => ({
    user_id: member.user_id,
    display_name: member.display_name,
    avatar_enabled: Boolean(member.avatar_enabled),
    avatar_status: member.avatar_status || "idle",
    online: Boolean(member.online),
    is_admin: Boolean(member.is_admin),
  }));
}

function presentInvites(list) {
  return (list || []).flatMap((item) => {
    if (!item || !item.invite_id || !item.display_name) return [];
    return [{
      invite_id: String(item.invite_id),
      display_name: String(item.display_name),
      created_at: String(item.created_at || ""),
    }];
  });
}

function viewAdminTeam(admin, snap) {
  const mgr = managers[snap.team_id];
  return {
    team_id: snap.team_id,
    hub_id: admin.hub_id,
    hub_name: admin.hub_name,
    name: snap.name || "",
    status: snap.status || "",
    role: "admin",
    owner: snap.owner || "",
    hub_status: (adminRuntime.get(admin.hub_id) && adminRuntime.get(admin.hub_id).hubStatus) || "connecting",
    self_user_id: admin.user_id,
    display_name: admin.display_name,
    utc_offset: Number.isInteger(snap.utc_offset) ? snap.utc_offset : 0,
    language: snap.language === "zh-CN" ? "zh-CN" : "en",
    members: presentMembers(snap.members),
    invites: presentInvites(snap.invites),
    former_members: snap.former_members || [],
    conversations: presentConversations(snap.conversations || [], mgr),
    avatar: { enabled: false, dir: "", status: "idle", error: "" },
    manager: {
      enabled: Boolean(snap.manager_enabled),
      dir: (mgr && mgr.dir) || "",
      status: managerStatus(snap.team_id),
      error: admin.mode === "cloud"
        ? ((ensureAdminRuntime(admin.hub_id).agentStatus.get(snap.team_id) || {}).error || "")
        : ((mgr && mgr.error) || ""),
      next_wake_at: admin.mode === "cloud"
        ? ((ensureAdminRuntime(admin.hub_id).agentStatus.get(snap.team_id) || {}).next_wake_at || "")
        : "",
    },
    cli_registered: Boolean(mgr && mgr.cli && mgr.cli.argv && mgr.cli.argv.length),
  };
}

function viewHubs() {
  const hubs = admins.map((admin) => ({
    hub_id: admin.hub_id,
    name: admin.hub_name,
    url: admin.public_url,
    my_admin: admin.display_name,
    status: (adminRuntime.get(admin.hub_id) && adminRuntime.get(admin.hub_id).hubStatus) || "connecting",
    mode: admin.mode === "cloud" ? "cloud" : "edge",
  }));
  const seen = new Set(hubs.map((hub) => hub.hub_id));
  for (const team of teams) {
    if (seen.has(team.hub_id)) continue;
    const group = teams.filter((item) => item.hub_id === team.hub_id);
    const statuses = group.map((item) => (runtime.get(item.team_id) && runtime.get(item.team_id).hubStatus) || "connecting");
    let status = "connected";
    if (statuses.includes("failed")) status = "failed";
    else if (statuses.includes("connecting")) status = "connecting";
    hubs.push({ hub_id: team.hub_id, name: team.hub_name, url: team.public_url, my_admin: "", status, mode: team.mode === "cloud" ? "cloud" : "edge" });
    seen.add(team.hub_id);
  }
  return hubs;
}

function viewState() {
  const list = [];
  const seen = new Set();
  for (const admin of admins) {
    const rt = adminRuntime.get(admin.hub_id);
    for (const snap of (rt && rt.snapshots && [...rt.snapshots.values()]) || []) {
      list.push(viewAdminTeam(admin, snap));
      seen.add(snap.team_id);
    }
  }
  for (const team of teams) {
    if (seen.has(team.team_id)) continue;
    list.push(viewTeam(team, false));
  }
  return { hubs: viewHubs(), teams: list };
}

function viewAgentTeams() {
  const extra = [];
  const covered = new Set();
  for (const mgr of Object.values(managers)) {
    const admin = findAdmin(mgr.hub_id);
    if (!admin) continue;
    covered.add(mgr.team_id);
    const rt = adminRuntime.get(admin.hub_id);
    const snap = (rt && rt.snapshots.get(mgr.team_id)) || { team_id: mgr.team_id };
    const view = viewAdminTeam(admin, snap);
    view.cli = mgr.cli ? { argv: mgr.cli.argv, cwd: mgr.cli.cwd || "" } : null;
    extra.push(view);
  }
  const member = teams.filter((team) => !covered.has(team.team_id)).map((team) => viewTeam(team, true));
  return { teams: member.concat(extra) };
}

function parseCodeUrl(raw, kind) {
  const label = kind === "admin" ? "管理员邀请 URL" : "邀请 URL";
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  const parts = url.pathname.split("/").filter(Boolean);
  const index = parts.lastIndexOf(kind);
  if (index < 0 || (index !== parts.length - 2 && index !== parts.length - 3)) throw HubFailure(400, "invalid_request", `只能使用${label}`);
  let code = "";
  try {
    code = decodeURIComponent(parts[index + 1]);
  } catch {
    throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  }
  if (!code) throw HubFailure(400, "invalid_request", `无法识别的${label}`);
  const prefix = parts.slice(0, index).join("/");
  return { base: `${url.origin}${prefix ? `/${prefix}` : ""}`, code };
}

function parseInvite(raw) {
  return parseCodeUrl(raw, "invite");
}

async function joinTeam(rawUrl) {
  const parsed = parseInvite(rawUrl);
  const joined = await hubJson(null, {
    baseUrl: parsed.base,
    method: "POST",
    path: "/v1/join",
    body: { code: parsed.code },
    anonymous: true,
  });
  if (!joined.access_token || !joined.refresh_token || !joined.team_id || !joined.user) {
    throw HubFailure(502, "invalid_response", "加入响应无效");
  }
  const hub = joined.hub || {};
  let team = findTeam(joined.team_id);
  if (!team) {
    team = normalizeTeam({});
    teams.push(team);
  }
  team.hub_id = hub.hub_id || team.hub_id;
  team.public_url = hub.public_url || parsed.base;
  team.hub_name = hub.name || team.hub_name;
  team.mode = hub.mode === "cloud" ? "cloud" : "edge";
  team.team_id = joined.team_id;
  team.user_id = joined.user.user_id;
  team.display_name = joined.user.display_name || team.display_name;
  team.access_token = joined.access_token;
  team.refresh_token = joined.refresh_token;
  team.setup_card = !joined.relogin;
  const rt = ensureRuntime(team.team_id);
  if (rt.run) rt.run.stop = true;
  rt.syncEpoch += 1;
  rt.synced = false;
  rt.cursor = "";
  // 一次性邀请码已在 Hub 核销，须先落盘凭证再初始化默认目录与远端开关，避免后续步骤异常导致凭证永久丢失。
  await save();
  try {
    const sync = await hubJson(team, { path: "/v1/sync" });
    if (sync.hub && sync.hub.name) team.hub_name = sync.hub.name;
    const row = (sync.teams || []).find((item) => item.team_id === team.team_id);
    if (row) rt.snapshot = row;
    if (!team.avatar.dir && row && row.name) {
      team.avatar.dir = await prepareWorkdir(
        defaultWorkdir(team.hub_name, row.owner, row.name, `avatar:${team.team_id}`),
        `avatar:${team.team_id}`,
      );
    }
    if (!joined.relogin && team.mode === "cloud" && team.avatar.dir) {
      await putAgentEnabled(team, team.team_id, true);
      noteAvatarEnabled(team, true);
    }
  } finally {
    await save();
    startLoop(team);
    emit("state", {});
  }
  return { team_id: team.team_id, hub_id: team.hub_id, user: joined.user };
}

async function bindHub(rawUrl) {
  const parsed = parseCodeUrl(rawUrl, "admin");
  let issued;
  try {
    issued = await hubJson(null, {
      baseUrl: parsed.base,
      method: "POST",
      path: "/v1/bind",
      body: { code: parsed.code },
      anonymous: true,
    });
  } catch (err) {
    if (err.code === "code_used") {
      throw HubFailure(409, "code_used", "这个管理员邀请 URL 已经用过了，到服务器重新生成。");
    }
    throw err;
  }
  if (!issued.access_token || !issued.refresh_token || !issued.user) {
    throw HubFailure(502, "invalid_response", "绑定响应无效");
  }
  const admin = normalizeAdmin({
    public_url: parsed.base,
    access_token: issued.access_token,
    refresh_token: issued.refresh_token,
    user_id: issued.user.user_id,
    display_name: issued.user.display_name,
  });
  const sync = await hubJson(admin, { path: "/v1/sync" });
  const hub = sync.hub || {};
  admin.hub_id = hub.hub_id || "";
  admin.hub_name = hub.name || "";
  admin.public_url = hub.public_url || parsed.base;
  admin.mode = hub.mode === "cloud" ? "cloud" : "edge";
  if (sync.user && sync.user.display_name) admin.display_name = sync.user.display_name;
  if (!admin.hub_id) throw HubFailure(502, "invalid_response", "绑定响应无效");
  const pendingDrop = droppingAdmins.get(admin.hub_id);
  if (pendingDrop) await pendingDrop;
  if (findAdmin(admin.hub_id)) throw HubFailure(409, "already_claimed", "已经认领该管理员");
  admins.push(admin);
  const rt = ensureAdminRuntime(admin.hub_id);
  rt.snapshots = new Map((sync.teams || []).map((row) => [row.team_id, row]));
  rt.needCatchup = true;
  await save();
  try {
    for (const row of sync.teams || []) {
      if (!managers[row.team_id]) managers[row.team_id] = normalizeManager(row.team_id, { hub_id: admin.hub_id });
      await ensureManagerDir(admin, row.team_id, row.name);
    }
  } finally {
    await save();
    startAdminLoop(admin);
    emit("state", {});
  }
  return { hub_id: admin.hub_id };
}

async function createTeam(hubId, name, utcOffset, language) {
  const admin = mustAdminHub(hubId);
  if (typeof name !== "string" || !name.trim()) throw HubFailure(400, "invalid_request", "缺少名称");
  if (!Number.isInteger(utcOffset) || utcOffset < -11 || utcOffset > 12) throw HubFailure(400, "invalid_request", "时区无效");
  const lang = language === undefined ? "en" : language;
  if (lang !== "en" && lang !== "zh-CN") throw HubFailure(400, "invalid_request", "语言无效");
  const created = await hubJson(admin, {
    method: "POST",
    path: "/v1/teams",
    body: { name: name.trim(), utc_offset: utcOffset, language: lang },
  });
  if (!created.team_id) throw HubFailure(502, "invalid_response", "创建响应无效");
  const rt = ensureAdminRuntime(admin.hub_id);
  // 推进 syncEpoch 作废建队前发出的在途 /v1/sync，防止旧快照在 ensureManagerDir 异步落盘期间误删新建的 managers[teamId]。
  rt.syncEpoch += 1;
  rt.snapshots.set(created.team_id, created);
  if (!managers[created.team_id]) managers[created.team_id] = normalizeManager(created.team_id, { hub_id: admin.hub_id });
  const dm = (created.conversations || []).find((item) => item.type === "manager_dm" && !item.readonly);
  if (dm) addCard(managers[created.team_id], dm.conversation_id, "agent_setup", {});
  await save();
  try {
    await ensureManagerDir(admin, created.team_id, created.name);
    if (!managers[created.team_id]) managers[created.team_id] = normalizeManager(created.team_id, { hub_id: admin.hub_id });
    if (admin.mode === "cloud" && managers[created.team_id].dir) {
      await putAgentEnabled(admin, created.team_id, true);
      noteManagerEnabled(created.team_id, true);
      managers[created.team_id].setup_sent = true;
    }
  } finally {
    await save();
    emit("state", {});
    if (dm) emit("message", { team_id: created.team_id, conversation_id: dm.conversation_id });
  }
  return { team_id: created.team_id };
}

async function setManager(teamId, enabled, dir) {
  const mgr = mustManager(teamId);
  const admin = mustAdmin(teamId);
  if (enabled && admin.mode !== "cloud" && (!mgr.cli || !mgr.cli.argv.length)) {
    throw HubFailure(400, "cli_required", "先让 agent 注册 CLI");
  }
  const prevDir = mgr.dir;
  try {
    if (dir !== undefined) {
      const next = String(dir || "").trim();
      mgr.dir = next ? await prepareWorkdir(next, `manager:${teamId}`) : "";
    }
    if (enabled) {
      if (!mgr.dir) throw HubFailure(400, "invalid_request", "需要工作目录");
      await prepareWorkdir(mgr.dir, `manager:${teamId}`);
      await putAgentEnabled(admin, teamId, true);
      noteManagerEnabled(teamId, true);
      const first = !mgr.setup_sent;
      if (first) mgr.setup_sent = true;
      await save();
      if (admin.mode !== "cloud") {
        try {
          await loadProject(admin, teamId);
        } catch {
          /* 连接恢复后补投 */
        }
        if (first) enqueueExtra(teamId, "setup");
        else kick(teamId);
      }
    } else {
      await putAgentEnabled(admin, teamId, false);
      noteManagerEnabled(teamId, false);
      await save();
      armTimers();
    }
  } catch (err) {
    mgr.dir = prevDir;
    throw err;
  }
  emit("state", {});
  return { enabled: managerEnabled(teamId), dir: mgr.dir };
}

async function testManager(teamId) {
  mustManager(teamId);
  if (!managerEnabled(teamId)) throw HubFailure(400, "invalid_request", "manager 未开启");
  const admin = mustAdmin(teamId);
  if (admin.mode === "cloud") {
    return hubJson(admin, { method: "POST", path: `/v1/teams/${encodeURIComponent(teamId)}/agent/test` });
  }
  enqueueExtra(teamId, "test");
  emit("state", {});
  return { ok: true };
}

async function deleteTeam(teamId) {
  const admin = mustAdmin(teamId);
  await hubJson(admin, { method: "DELETE", path: `/v1/teams/${encodeURIComponent(teamId)}` });
  const rt = adminRuntime.get(admin.hub_id);
  if (rt) {
    rt.syncEpoch += 1;
    rt.snapshots.delete(teamId);
  }
  await dropManager(teamId);
  await save();
  armTimers();
  emit("state", {});
  return { ok: true };
}

function cardsOf(holder, conversationId, sender) {
  return ((holder && holder.cards) || []).filter((card) => card.conversation_id === conversationId).map((card) => ({
    message_id: card.message_id,
    conversation_id: conversationId,
    seq: card.seq,
    sender,
    created_at: card.created_at,
    kind: card.kind,
    text: "",
    mentions: [],
    files: [],
    payload: card.payload,
  }));
}

function mergeCards(teamId, conversationId, messages, lastPage) {
  if (!lastPage) return messages;
  const team = findTeam(teamId);
  const extra = [
    ...cardsOf(managers[teamId], conversationId, { kind: "manager", member_id: null }),
    ...cardsOf(team, conversationId, { kind: "avatar", member_id: team ? team.user_id : null }),
  ];
  if (!extra.length) return messages;
  return messages.concat(extra).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.seq - b.seq);
}

function fileNameOf(value) {
  const name = path.basename(String(value || ""));
  if (!name || name === "." || name === ".." || name.includes("\0")) throw HubFailure(400, "invalid_request", "文件名无效");
  return name;
}

async function sendManagerMessage(admin, teamId, conversationId, text, mentions, filePaths) {
  assertConv(teamId, conversationId);
  const fileIds = [];
  for (const filePath of filePaths) {
    if (typeof filePath !== "string" || !filePath) throw HubFailure(400, "invalid_request", "文件路径无效");
    const loaded = await readAgentBytes(admin, teamId, filePath);
    if (loaded.buf.length > FILE_LIMIT) throw HubFailure(413, "invalid_request", "单个文件不能超过 100MB");
    const saved = await hubJson(admin, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?name=${encodeURIComponent(loaded.name)}&as=manager`,
      buffer: loaded.buf,
      timeoutMs: 120000,
    });
    if (!saved.file_id) throw HubFailure(502, "invalid_response", "上传失败");
    fileIds.push(saved.file_id);
  }
  const body = { as: "manager", text: text || "", mentions };
  if (fileIds.length) body.file_ids = fileIds;
  if (!String(body.text).trim() && !fileIds.length) throw HubFailure(400, "invalid_request", "缺少内容");
  return hubJson(admin, {
    method: "POST",
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    body,
  });
}

function teamIdFromConv(conversationId) {
  if (typeof conversationId !== "string") return "";
  const index = conversationId.indexOf(".");
  return index > 0 ? conversationId.slice(0, index) : "";
}

async function runManagerAction(admin, tool, args) {
  const teamId = typeof args.team_id === "string" && args.team_id ? args.team_id : teamIdFromConv(args.conversation_id);
  if (FILE_TOOLS.has(tool)) {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    return runFileTool(admin, teamId, tool, args);
  }
  if (tool === "send_message") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少会话");
    return sendManagerMessage(
      admin,
      teamId,
      args.conversation_id,
      typeof args.text === "string" ? args.text : "",
      Array.isArray(args.mentions) ? args.mentions : [],
      Array.isArray(args.files) ? args.files : [],
    );
  }
  if (tool === "get_project") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    return hubJson(admin, { path: `/v1/teams/${encodeURIComponent(teamId)}/project` });
  }
  if (tool === "list_messages") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少会话");
    assertConv(teamId, args.conversation_id);
    const since = Number.isInteger(args.since_seq) ? args.since_seq : 0;
    const limit = Number.isInteger(args.limit) ? args.limit : 50;
    return hubMessages(admin, args.conversation_id, since, limit, "manager");
  }
  if (tool === "ask_questions") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少会话");
    assertConv(teamId, args.conversation_id);
    if (!Array.isArray(args.questions) || !args.questions.length) throw HubFailure(400, "invalid_request", "缺少问题");
    return hubJson(admin, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(args.conversation_id)}/messages`,
      body: { as: "manager", kind: "question_card", text: "", payload: { questions: args.questions } },
    });
  }
  if (tool === "ask_avatar") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    if (typeof args.member_id !== "string" || !args.member_id) throw HubFailure(400, "invalid_request", "缺少成员");
    if (typeof args.text !== "string" || !args.text.trim()) throw HubFailure(400, "invalid_request", "缺少内容");
    const conv = await hubJson(admin, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/conversations`,
      body: { type: "manager_avatar", peer: args.member_id },
    });
    return hubJson(admin, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conv.conversation_id)}/messages`,
      body: { as: "manager", text: args.text.trim(), mentions: [] },
    });
  }
  if (tool === "notify_admin") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    if (typeof args.text !== "string" || !args.text.trim()) throw HubFailure(400, "invalid_request", "缺少内容");
    const dm = ownManagerDm(admin, teamId);
    if (!dm) throw HubFailure(404, "not_found", "没有管理员私聊");
    return sendManagerMessage(admin, teamId, dm.conversation_id, args.text.trim(), [], []);
  }
  if (tool === "propose_plan") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    return hubJson(admin, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/plan/drafts`,
      body: asObject(args.plan),
    });
  }
  if (tool === "update_todo") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    if (typeof args.todo_id !== "string" || !args.todo_id) throw HubFailure(400, "invalid_request", "缺少 todo_id");
    const patch = {};
    for (const key of ["title", "requirements", "check_at", "due_at", "assignee", "status", "note"]) {
      if (args[key] !== undefined) patch[key] = args[key];
    }
    return hubJson(admin, {
      method: "PATCH",
      path: `/v1/teams/${encodeURIComponent(teamId)}/progress/todos/${encodeURIComponent(args.todo_id)}`,
      body: patch,
    });
  }
  if (tool === "submit_progress") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    return hubJson(admin, {
      method: "PUT",
      path: `/v1/teams/${encodeURIComponent(teamId)}/progress`,
      body: {
        base_version: args.base_version,
        trigger: args.trigger,
        milestone_states: args.milestone_states,
        todos: args.todos,
      },
    });
  }
  if (tool === "set_milestone_status") {
    if (!teamId) throw HubFailure(400, "invalid_request", "缺少 team_id");
    if (typeof args.milestone_id !== "string" || !args.milestone_id) throw HubFailure(400, "invalid_request", "缺少 milestone_id");
    return hubJson(admin, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/milestones/${encodeURIComponent(args.milestone_id)}/status`,
      body: { status: args.status },
    });
  }
  throw HubFailure(400, "invalid_request", `未知工具 ${tool}`);
}

async function sendAvatarMessage(team, conversationId, text, filePaths) {
  assertConv(team.team_id, conversationId);
  const fileIds = [];
  for (const filePath of filePaths || []) {
    if (typeof filePath !== "string" || !filePath) throw HubFailure(400, "invalid_request", "文件路径无效");
    const loaded = await readAgentBytes(team, team.team_id, filePath);
    if (loaded.buf.length > FILE_LIMIT) throw HubFailure(413, "invalid_request", "单个文件不能超过 100MB");
    const saved = await hubJson(team, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?name=${encodeURIComponent(loaded.name)}&as=avatar`,
      buffer: loaded.buf,
      timeoutMs: 120000,
    });
    if (!saved.file_id) throw HubFailure(502, "invalid_response", "上传失败");
    fileIds.push(saved.file_id);
  }
  return sendAs(team, conversationId, typeof text === "string" ? text.trim() : "", [], fileIds, "avatar");
}

async function runAvatarAction(team, tool, args) {
  if (FILE_TOOLS.has(tool)) return runFileTool(team, team.team_id, tool, args);
  if (tool === "get_project") {
    return hubJson(team, { path: `/v1/teams/${encodeURIComponent(team.team_id)}/project` });
  }
  if (tool === "list_messages") {
    assertConv(team.team_id, args.conversation_id);
    const since = Number.isInteger(args.since_seq) ? args.since_seq : 0;
    const limit = Number.isInteger(args.limit) ? args.limit : 50;
    return hubMessages(team, args.conversation_id, since, limit, "avatar");
  }
  if (tool === "reply_message") {
    assertConv(team.team_id, args.conversation_id);
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) throw HubFailure(400, "invalid_request", "缺少回复");
    return sendAs(team, args.conversation_id, text, [], [], "avatar");
  }
  if (tool === "submit_deliverable") {
    const files = Array.isArray(args.files) ? args.files : [];
    if (!files.length) throw HubFailure(400, "invalid_request", "缺少交付文件");
    for (const filePath of files) {
      if (typeof filePath !== "string" || !filePath) throw HubFailure(400, "invalid_request", "文件路径无效");
      if (splitRoot(filePath).root === PUBLIC_ROOT) {
        throw HubFailure(400, "path_forbidden", "不能将群空间文件作为个人交付物提交");
      }
    }
    const text = typeof args.text === "string" ? args.text.trim() : "";
    const conv = await hubJson(team, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(team.team_id)}/conversations`,
      body: { type: "manager_avatar", peer: team.user_id },
    });
    const rt = ensureRuntime(team.team_id);
    if (rt.snapshot) {
      const list = rt.snapshot.conversations || [];
      if (!list.some((item) => item.conversation_id === conv.conversation_id)) {
        rt.snapshot.conversations = list.concat(conv);
        if (rt.seqs[conv.conversation_id] === undefined) rt.seqs[conv.conversation_id] = conv.last_seq || 0;
      }
    }
    return sendAvatarMessage(team, conv.conversation_id, text, files);
  }
  throw HubFailure(400, "invalid_request", `未知工具 ${tool}`);
}

async function runAgentTool(cred, tool, args) {
  if (cred.kind === "admin") return runManagerAction(cred, tool, args);
  return runAvatarAction(cred, tool, args);
}

async function pullAgentCalls(cred) {
  if (!cred || cred.mode !== "cloud") return;
  const page = await hubJson(cred, { path: "/v1/agent/calls" });
  for (const call of page.calls || []) {
    const pathName = `/v1/agent/calls/${encodeURIComponent(call.id)}/result`;
    try {
      const result = await runAgentTool(cred, call.tool, call.args || {});
      await hubJson(cred, { method: "POST", path: pathName, body: { ok: true, result } });
    } catch (err) {
      await hubJson(cred, {
        method: "POST",
        path: pathName,
        body: { ok: false, error: err && err.message ? err.message : String(err) },
      }).catch(() => undefined);
    }
  }
}

function assertEdge(teamId) {
  const mgr = managers[teamId];
  const admin = mgr ? findAdmin(mgr.hub_id) : null;
  if (admin && admin.mode === "cloud") throw HubFailure(400, "mode_mismatch", "云侧模式不支持该接口");
  const team = findTeam(teamId);
  if (team && team.mode === "cloud") throw HubFailure(400, "mode_mismatch", "云侧模式不支持该接口");
}

function checkArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 32) {
    throw HubFailure(400, "invalid_request", "argv 必须是 1 到 32 个字符串");
  }
  const out = [];
  let marked = false;
  for (const item of argv) {
    if (typeof item !== "string" || !item || item.includes("\0") || item.length > 8000) {
      throw HubFailure(400, "invalid_request", "argv 含无效项");
    }
    if (item.includes("{msg}")) marked = true;
    out.push(item);
  }
  if (!marked) throw HubFailure(400, "invalid_request", "argv 里要有 {msg} 占位符");
  return out;
}

async function registerCli(teamId, argv, cwd) {
  const next = checkArgv(argv);
  let folder = "";
  if (cwd !== undefined && cwd !== null && cwd !== "") {
    if (typeof cwd !== "string" || cwd.includes("\0")) throw HubFailure(400, "invalid_request", "cwd 无效");
    folder = cwd;
  }
  const mgr = managers[teamId];
  if (mgr && findAdmin(mgr.hub_id)) {
    mgr.cli = { argv: next, cwd: folder };
    await save();
    emit("state", {});
    return { team_id: teamId, role: "admin", argv: next, cwd: folder };
  }
  const team = mustTeam(teamId);
  team.cli = { argv: next, cwd: folder };
  await save();
  emit("state", {});
  return { team_id: team.team_id, role: "member", argv: next, cwd: folder };
}

function selfAvatarConv(conversations, userId) {
  return (conversations || []).find((item) => {
    if (item.type !== "avatar_dm") return false;
    const parts = item.participants || [];
    const member = parts.find((part) => part.kind === "member");
    const avatar = parts.find((part) => part.kind === "avatar");
    return !!(member && avatar && member.member_id === userId && avatar.member_id === userId);
  }) || null;
}

async function testAvatar(team) {
  if (!avatarEnabled(team)) throw HubFailure(400, "invalid_request", "avatar 未开启");
  if (team.mode === "cloud") {
    return hubJson(team, { method: "POST", path: `/v1/teams/${encodeURIComponent(team.team_id)}/agent/test` });
  }
  const rt = runtime.get(team.team_id);
  const conv = selfAvatarConv((rt && rt.snapshot && rt.snapshot.conversations) || [], team.user_id);
  if (!conv) throw HubFailure(400, "invalid_request", "还没有和自己 avatar 的会话");
  await sendAs(team, conv.conversation_id, `avatar 报到。已就位，工作目录 ${team.avatar.dir} 可读。`, [], [], "avatar");
  return { conversation_id: conv.conversation_id };
}

async function setAvatar(team, enabled, dir) {
  const rt = ensureRuntime(team.team_id);
  if (enabled && team.mode !== "cloud" && (!team.cli || !team.cli.argv.length)) {
    throw HubFailure(400, "cli_required", "先让 agent 注册 CLI");
  }
  const prevDir = team.avatar.dir;
  try {
    if (dir !== undefined && dir !== null) {
      const next = String(dir).trim();
      team.avatar.dir = next ? await prepareWorkdir(next, `avatar:${team.team_id}`) : "";
    }
    if (enabled) {
      if (!team.avatar.dir) throw HubFailure(400, "invalid_request", "需要工作目录");
      await prepareWorkdir(team.avatar.dir, `avatar:${team.team_id}`);
      await putAgentEnabled(team, team.team_id, true);
      noteAvatarEnabled(team, true);
      rt.avatarStatus = "idle";
      rt.avatarError = "";
      if (team.mode !== "cloud") kickAvatarBriefs(team);
    } else {
      await putAgentEnabled(team, team.team_id, false);
      noteAvatarEnabled(team, false);
      rt.avatarStatus = "idle";
      const slot = wakes.get(team.team_id);
      if (slot) {
        slot.items = [];
        slot.checkBriefs = false;
      }
    }
  } catch (err) {
    team.avatar.dir = prevDir;
    throw err;
  }
  await save();
  emit("state", {});
  return { enabled: avatarEnabled(team), dir: team.avatar.dir };
}

function assertConv(teamOrId, conversationId) {
  const teamId = typeof teamOrId === "string" ? teamOrId : teamOrId.team_id;
  if (!conversationId || !conversationId.startsWith(`${teamId}.`)) {
    throw HubFailure(400, "invalid_request", "会话不属于该 team");
  }
}

function readAs(team, conversationId) {
  if (!team || team.kind === "admin" || !avatarEnabled(team)) return "";
  const conv = conversationOf(runtime.get(team.team_id), conversationId);
  if (!conv || (conv.type !== "avatar_dm" && conv.type !== "manager_avatar")) return "";
  const mine = (conv.participants || []).some((part) => part.kind === "avatar" && part.member_id === team.user_id);
  return mine ? "avatar" : "";
}

async function sendAs(team, conversationId, text, mentions, fileIds, as) {
  const body = { text: text || "", mentions: mentions || [] };
  if (as) body.as = as;
  if (fileIds && fileIds.length) body.file_ids = fileIds;
  if (!String(body.text).trim() && !(body.file_ids && body.file_ids.length)) {
    throw HubFailure(400, "invalid_request", "缺少内容");
  }
  return hubJson(team, {
    method: "POST",
    path: `/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    body,
  });
}

async function openConversation(cred, teamId, type, peer) {
  if ((type !== "member_dm" && type !== "avatar_dm") || typeof peer !== "string" || !peer) {
    throw HubFailure(400, "invalid_request", "会话参数无效");
  }
  const conv = await hubJson(cred, {
    method: "POST",
    path: `/v1/teams/${encodeURIComponent(teamId)}/conversations`,
    body: { type, peer },
  });
  if (cred.kind === "admin") {
    const snap = ensureAdminRuntime(cred.hub_id).snapshots.get(teamId);
    if (snap) {
      const list = snap.conversations || [];
      if (!list.some((item) => item.conversation_id === conv.conversation_id)) snap.conversations = list.concat(conv);
    }
  } else {
    const rt = ensureRuntime(teamId);
    if (rt.snapshot) {
      const list = rt.snapshot.conversations || [];
      if (!list.some((item) => item.conversation_id === conv.conversation_id)) {
        rt.snapshot.conversations = list.concat(conv);
        if (rt.seqs[conv.conversation_id] === undefined) rt.seqs[conv.conversation_id] = conv.last_seq || 0;
      }
    }
  }
  emit("state", {});
  return conv;
}

async function leaveTeam(team) {
  await hubJson(team, { method: "POST", path: `/v1/teams/${encodeURIComponent(team.team_id)}/leave` });
  await forget(team.team_id, "leave");
  return { ok: true };
}

async function unregisterTeam(team) {
  if (avatarEnabled(team)) {
    try {
      await hubJson(team, {
        method: "PUT",
        path: `/v1/teams/${encodeURIComponent(team.team_id)}/agent`,
        body: { enabled: false },
        timeoutMs: 2000,
      });
    } catch {
      /* 注销前关闭 avatar 失败不阻止清理 */
    }
  }
  try {
    await hubJson(team, { method: "POST", path: "/v1/offline", timeoutMs: 2000 });
  } catch {
    /* 下线通知失败不阻止清理 */
  }
  await forget(team.team_id, "unregister");
  return { ok: true };
}

function decodePart(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw HubFailure(400, "invalid_request", "路径无效");
  }
}

function asObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw HubFailure(400, "invalid_request", "请求体无效");
  return value;
}

function stringList(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item)) {
    throw HubFailure(400, "invalid_request", `${name} 无效`);
  }
  return value;
}

function intQuery(url, name, fallback, max) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || (max !== undefined && value > max)) {
    throw HubFailure(400, "invalid_request", `${name} 无效`);
  }
  return value;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(HubFailure(413, "invalid_request", "请求体过大"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 1_000_000);
  if (!buf.length) return {};
  const type = String(req.headers["content-type"] || "");
  if (!/^\s*application\/json(?:\s*;|$)/i.test(type)) {
    throw HubFailure(415, "invalid_request", "请求体需要 application/json");
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw HubFailure(400, "invalid_request", "请求体不是 JSON");
  }
}

function sendJson(res, status, body, close = false) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(raw),
    "cache-control": "no-store",
    ...(close ? { connection: "close" } : {}),
  });
  res.end(raw);
  return true;
}

function drainIncomplete(req) {
  if (req.complete) return false;
  req.resume();
  const timer = setTimeout(() => req.destroy(), 2000);
  timer.unref();
  const clear = () => clearTimeout(timer);
  req.once("end", clear);
  req.once("close", clear);
  return true;
}

function emit(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data || {})}\n\n`;
  for (const res of streams) {
    try {
      res.write(payload);
    } catch {
      streams.delete(res);
    }
  }
}

function serveSse(req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.write(": ok\n\n");
  streams.add(res);
  req.on("close", () => streams.delete(res));
}

function webuiFileName() {
  return path.basename(__filename).replace("crabteam-client", "webui").replace(/\.js$/, ".html");
}

async function serveWebui(res) {
  const name = webuiFileName();
  let html;
  try {
    html = await fs.readFile(path.join(__dirname, name));
  } catch {
    throw HubFailure(500, "internal", `缺少 ${name}`);
  }
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": html.length,
    "cache-control": "no-store",
  });
  res.end(html);
}

function pipeUpstream(upstream, res) {
  const headers = {
    "content-type": upstream.headers.get("content-type") || "application/octet-stream",
    "cache-control": "no-store",
  };
  const disposition = upstream.headers.get("content-disposition");
  if (disposition) headers["content-disposition"] = disposition;
  const length = upstream.headers.get("content-length");
  if (length) headers["content-length"] = length;
  res.writeHead(upstream.status, headers);
  if (!upstream.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

async function proxyFile(team, teamId, fileId, res) {
  const query = teamId ? `?team_id=${encodeURIComponent(teamId)}` : "";
  pipeUpstream(await hubRaw(team, { path: `/v1/staging/${encodeURIComponent(fileId)}${query}` }), res);
}

async function proxyDrive(cred, teamId, drivePath, res) {
  if (!drivePath) throw HubFailure(400, "invalid_request", "路径无效");
  pipeUpstream(await hubRaw(cred, {
    path: `/v1/teams/${encodeURIComponent(teamId)}/drive/file?path=${encodeURIComponent(drivePath)}`,
  }), res);
}

async function listDirs(raw) {
  let current = raw && String(raw).trim() ? path.resolve(String(raw)) : os.homedir();
  if (current.includes("\0")) throw HubFailure(400, "invalid_request", "路径无效");
  for (;;) {
    let info = null;
    try {
      info = await fs.stat(current);
    } catch {
      info = null;
    }
    if (info && info.isDirectory()) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const names = [];
  let entries = [];
  try {
    entries = await fs.readdir(current);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    if (!name || name.startsWith(".")) continue;
    try {
      const info = await fs.stat(path.join(current, name));
      if (info.isDirectory()) names.push(name);
    } catch {
      /* 跳过无法读取的项 */
    }
  }
  names.sort((a, b) => a.localeCompare(b));
  return { path: current, dirs: names };
}

async function attachLocalBriefs(cred, teamId, project) {
  const workdir = workdirOf(cred, teamId);
  if (!workdir || !project || !project.progress || !Array.isArray(project.progress.todos)) return project;
  const selfId = cred && cred.user_id ? cred.user_id : "";
  if (!selfId) return project;
  const lang = languageOf(teamId);
  const localBriefs = {};
  for (const todo of project.progress.todos) {
    if (!todo || !todo.id || todo.assignee !== selfId) continue;
    if (String(todo.id).includes("/") || String(todo.id).includes("\\") || todo.id === "." || todo.id === "..") continue;
    try {
      const folder = await resolveInside(workdir, path.join(workdir, "tasks", String(todo.id)));
      const names = await fs.readdir(folder);
      let maxVer = 0;
      let pickedPath = "";
      for (const name of names) {
        const match = /^TASK-v(\d+)\.md$/.exec(name);
        if (!match) continue;
        const ver = Number(match[1]);
        if (ver <= maxVer) continue;
        try {
          const candidate = await resolveInside(workdir, path.join(folder, name));
          const st = await fs.stat(candidate);
          if (!st.isFile()) continue;
          maxVer = ver;
          pickedPath = path.join(path.resolve(workdir), "tasks", String(todo.id), name);
        } catch {
          continue;
        }
      }
      if (maxVer > 0 && pickedPath) {
        const prompt = lang === "zh-CN"
          ? `请阅读任务书 ${pickedPath} 并严格按其中的要求与产物目录规范执行任务。`
          : `Please read the task brief at ${pickedPath} and execute the task following its requirements and artifact directory conventions.`;
        localBriefs[todo.id] = { version: maxVer, local_path: pickedPath, prompt };
      }
    } catch {
      continue;
    }
  }
  return { ...project, local_briefs: localBriefs };
}

function isLoopbackHost(raw) {
  if (typeof raw !== "string" || !raw) return false;
  const match = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/i.exec(raw.trim());
  if (!match) return false;
  return !match[2] || Number(match[2]) === listenPort;
}

function assertLocalRequest(req, pathName) {
  if (!isLoopbackHost(req.headers.host)) {
    throw HubFailure(403, "forbidden", "非法 Host");
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let parsed;
    try {
      parsed = new URL(String(origin));
    } catch {
      throw HubFailure(403, "forbidden", "非法 Origin");
    }
    if (parsed.protocol !== "http:" || !isLoopbackHost(parsed.host) || String(parsed.port || "80") !== String(listenPort)) {
      throw HubFailure(403, "forbidden", "非法 Origin");
    }
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && !(req.method === "GET" && pathName === "/")) {
    if (site !== "same-origin" && site !== "none") {
      throw HubFailure(403, "forbidden", "跨站请求被拒绝");
    }
  }
}

async function handle(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const pathName = url.pathname;
  assertLocalRequest(req, pathName);
  if (req.method === "GET" && pathName === "/") return serveWebui(res);
  if (req.method === "GET" && pathName === "/ui/stream") return serveSse(req, res);
  if (req.method === "GET" && pathName === "/ui/state") return sendJson(res, 200, viewState());
  if (req.method === "GET" && pathName === "/ui/fs") return sendJson(res, 200, await listDirs(url.searchParams.get("path") || ""));
  if (req.method === "GET" && pathName === "/agent/teams") return sendJson(res, 200, viewAgentTeams());
  if (req.method === "POST" && pathName === "/ui/join") {
    const body = asObject(await readJson(req));
    return sendJson(res, 200, await joinTeam(body.url));
  }
  if (req.method === "POST" && pathName === "/ui/bind") {
    const body = asObject(await readJson(req));
    return sendJson(res, 200, await bindHub(body.url));
  }
  if (req.method === "POST" && pathName === "/ui/teams") {
    const body = asObject(await readJson(req));
    return sendJson(res, 200, await createTeam(body.hub_id, body.name, body.utc_offset, body.language));
  }
  if (req.method === "POST" && pathName === "/agent/cli") {
    const body = asObject(await readJson(req));
    if (typeof body.team_id !== "string" || !body.team_id) throw HubFailure(400, "invalid_request", "缺少 team_id");
    assertEdge(body.team_id);
    return sendJson(res, 200, await registerCli(body.team_id, body.argv, body.cwd));
  }
  if (req.method === "POST" && pathName === "/agent/reply") {
    const body = asObject(await readJson(req));
    assertEdge(body.team_id);
    const team = mustTeam(body.team_id);
    return sendJson(res, 200, await runAvatarAction(team, "reply_message", body));
  }
  if (req.method === "POST" && pathName === "/agent/submit_deliverable") {
    const body = asObject(await readJson(req));
    if (typeof body.team_id !== "string" || !body.team_id) throw HubFailure(400, "invalid_request", "缺少 team_id");
    assertEdge(body.team_id);
    const team = mustTeam(body.team_id);
    return sendJson(res, 200, await runAvatarAction(team, "submit_deliverable", body));
  }
  const agentProject = /^\/agent\/teams\/([^/]+)\/project$/.exec(pathName);
  if (agentProject && req.method === "GET") {
    const team = mustTeam(decodePart(agentProject[1]));
    assertEdge(team.team_id);
    return sendJson(res, 200, await runAvatarAction(team, "get_project", { team_id: team.team_id }));
  }
  const agentMessages = /^\/agent\/conversations\/([^/]+)\/messages$/.exec(pathName);
  if (agentMessages && req.method === "GET") {
    const team = mustTeam(url.searchParams.get("team_id") || "");
    assertEdge(team.team_id);
    const conversationId = decodePart(agentMessages[1]);
    return sendJson(res, 200, await runAvatarAction(team, "list_messages", {
      conversation_id: conversationId,
      since_seq: intQuery(url, "since_seq", 0),
      limit: intQuery(url, "limit", 50, 200),
    }));
  }
  const agentFile = /^\/agent\/(Read|Write|Edit|Glob|Grep|LS|Mkdir|Mv|Rm|Cp)$/.exec(pathName);
  if (agentFile && req.method === "POST") {
    const body = asObject(await readJson(req));
    if (typeof body.team_id !== "string" || !body.team_id) throw HubFailure(400, "invalid_request", "缺少 team_id");
    assertEdge(body.team_id);
    const team = mustTeam(body.team_id);
    return sendJson(res, 200, await runAvatarAction(team, agentFile[1], body));
  }
  const project = /^\/ui\/teams\/([^/]+)\/project$/.exec(pathName);
  if (project && req.method === "GET") {
    const teamId = decodePart(project[1]);
    const cred = mustSession(teamId);
    const body = await hubJson(cred, { path: `/v1/teams/${encodeURIComponent(teamId)}/project` });
    return sendJson(res, 200, await attachLocalBriefs(cred, teamId, body));
  }
  const uiTodoBrief = /^\/ui\/teams\/([^/]+)\/todos\/([^/]+)\/brief$/.exec(pathName);
  if (uiTodoBrief && req.method === "POST") {
    const teamId = decodePart(uiTodoBrief[1]);
    const todoId = decodePart(uiTodoBrief[2]);
    const cred = mustSession(teamId);
    const saved = await hubJson(cred, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/progress/todos/${encodeURIComponent(todoId)}/brief`,
    });
    if (cred.mode !== "cloud") {
      if (cred.kind === "admin") kick(teamId);
      else kickAvatarBriefs(cred);
    }
    return sendJson(res, 200, saved);
  }
  const planVersion = /^\/ui\/teams\/([^/]+)\/plan\/v\/([^/]+)$/.exec(pathName);
  if (planVersion && req.method === "GET") {
    const teamId = decodePart(planVersion[1]);
    const cred = mustSession(teamId);
    const version = Number(decodePart(planVersion[2]));
    if (!Number.isInteger(version) || version < 1) throw HubFailure(400, "invalid_request", "版本无效");
    return sendJson(res, 200, await hubJson(cred, {
      path: `/v1/teams/${encodeURIComponent(teamId)}/plan/v/${version}`,
    }));
  }
  const driveFile = /^\/ui\/teams\/([^/]+)\/drive\/file$/.exec(pathName);
  if (driveFile && req.method === "GET") {
    const teamId = decodePart(driveFile[1]);
    return proxyDrive(mustSession(teamId), teamId, url.searchParams.get("path") || "", res);
  }
  const drive = /^\/ui\/teams\/([^/]+)\/drive$/.exec(pathName);
  if (drive && req.method === "GET") {
    const teamId = decodePart(drive[1]);
    const cred = mustSession(teamId);
    const current = url.searchParams.get("path") || "";
    return sendJson(res, 200, await hubJson(cred, {
      path: `/v1/teams/${encodeURIComponent(teamId)}/drive?path=${encodeURIComponent(current)}`,
    }));
  }
  const leave = /^\/ui\/teams\/([^/]+)\/leave$/.exec(pathName);
  if (leave && req.method === "POST") return sendJson(res, 200, await leaveTeam(mustTeam(decodePart(leave[1]))));
  const unregister = /^\/ui\/teams\/([^/]+)\/unregister$/.exec(pathName);
  if (unregister && req.method === "POST") return sendJson(res, 200, await unregisterTeam(mustTeam(decodePart(unregister[1]))));
  const avatarTest = /^\/ui\/teams\/([^/]+)\/avatar\/test$/.exec(pathName);
  if (avatarTest && req.method === "POST") return sendJson(res, 200, await testAvatar(mustTeam(decodePart(avatarTest[1]))));
  const avatar = /^\/ui\/teams\/([^/]+)\/avatar$/.exec(pathName);
  if (avatar && req.method === "PUT") {
    const body = asObject(await readJson(req));
    if (typeof body.enabled !== "boolean") throw HubFailure(400, "invalid_request", "enabled 无效");
    return sendJson(res, 200, await setAvatar(mustTeam(decodePart(avatar[1])), body.enabled, body.dir));
  }
  const open = /^\/ui\/teams\/([^/]+)\/conversations$/.exec(pathName);
  if (open && req.method === "POST") {
    const body = asObject(await readJson(req));
    const teamId = decodePart(open[1]);
    return sendJson(res, 200, await openConversation(mustSession(teamId), teamId, body.type, body.peer));
  }
  const uiMessages = /^\/ui\/conversations\/([^/]+)\/messages$/.exec(pathName);
  if (uiMessages && req.method === "GET") {
    const teamId = url.searchParams.get("team_id") || "";
    const cred = mustSession(teamId);
    const conversationId = decodePart(uiMessages[1]);
    assertConv(teamId, conversationId);
    const since = intQuery(url, "since_seq", 0);
    const limit = intQuery(url, "limit", 50, 200);
    if (limit < 1) throw HubFailure(400, "invalid_request", "limit 无效");
    const page = await hubMessages(cred, conversationId, since, limit, readAs(cred, conversationId));
    const messages = page.messages || [];
    return sendJson(res, 200, { messages: mergeCards(teamId, conversationId, messages, messages.length < limit) });
  }
  if (uiMessages && req.method === "POST") {
    const body = asObject(await readJson(req));
    const cred = mustSession(body.team_id);
    const conversationId = decodePart(uiMessages[1]);
    assertConv(body.team_id, conversationId);
    const text = typeof body.text === "string" ? body.text : "";
    return sendJson(res, 200, await sendAs(cred, conversationId, text, stringList(body.mentions, "mentions"), stringList(body.file_ids, "file_ids"), ""));
  }
  const cardAnswer = /^\/ui\/conversations\/([^/]+)\/cards\/([^/]+)\/answer$/.exec(pathName);
  if (cardAnswer && req.method === "POST") {
    const body = asObject(await readJson(req));
    const cred = mustSession(body.team_id);
    const conversationId = decodePart(cardAnswer[1]);
    assertConv(body.team_id, conversationId);
    if (!Array.isArray(body.answers)) throw HubFailure(400, "invalid_request", "答案无效");
    return sendJson(res, 200, await hubJson(cred, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/cards/${encodeURIComponent(decodePart(cardAnswer[2]))}/answer`,
      body: { answers: body.answers },
    }));
  }
  const read = /^\/ui\/conversations\/([^/]+)\/read$/.exec(pathName);
  if (read && req.method === "POST") {
    const body = asObject(await readJson(req));
    const cred = mustSession(body.team_id);
    const conversationId = decodePart(read[1]);
    assertConv(body.team_id, conversationId);
    const seq = Number(body.seq);
    if (!Number.isInteger(seq) || seq < 0) throw HubFailure(400, "invalid_request", "seq 无效");
    const dirty = markCardsRead(body.team_id, conversationId);
    if (dirty) await save();
    const resBody = seq >= 1
      ? await hubJson(cred, {
        method: "POST",
        path: `/v1/conversations/${encodeURIComponent(conversationId)}/read`,
        body: { seq },
      })
      : { conversation_id: conversationId, seq: 0 };
    if (dirty) emit("state", {});
    return sendJson(res, 200, resBody);
  }
  const upload = /^\/ui\/conversations\/([^/]+)\/files$/.exec(pathName);
  if (upload && req.method === "POST") {
    const teamId = url.searchParams.get("team_id") || "";
    const cred = mustSession(teamId);
    const conversationId = decodePart(upload[1]);
    assertConv(teamId, conversationId);
    const name = url.searchParams.get("name") || "";
    if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) throw HubFailure(400, "invalid_request", "文件名无效");
    const buf = await readBody(req, FILE_LIMIT);
    return sendJson(res, 200, await hubJson(cred, {
      method: "POST",
      path: `/v1/conversations/${encodeURIComponent(conversationId)}/files?name=${encodeURIComponent(name)}`,
      buffer: buf,
      timeoutMs: 120000,
    }));
  }
  const file = /^\/ui\/files\/([^/]+)$/.exec(pathName);
  if (file && req.method === "GET") {
    const teamId = url.searchParams.get("team_id") || "";
    return proxyFile(mustSession(teamId), teamId, decodePart(file[1]), res);
  }
  if (await handleAdmin(req, res, pathName)) return;
  throw HubFailure(404, "not_found", "未找到");
}

async function handleAdmin(req, res, pathName) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const teamDrop = /^\/ui\/teams\/([^/]+)$/.exec(pathName);
  if (teamDrop && req.method === "DELETE") return sendJson(res, 200, await deleteTeam(decodePart(teamDrop[1])));
  const invites = /^\/ui\/teams\/([^/]+)\/invites$/.exec(pathName);
  if (invites && req.method === "POST") {
    const body = asObject(await readJson(req));
    const teamId = decodePart(invites[1]);
    const admin = mustAdmin(teamId);
    if (typeof body.display_name !== "string" || !body.display_name.trim()) throw HubFailure(400, "invalid_request", "缺少显示名");
    const saved = await hubJson(admin, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/invites`,
      body: { display_name: body.display_name.trim() },
    });
    const snap = ensureAdminRuntime(admin.hub_id).snapshots.get(teamId);
    if (snap && saved && saved.invite_id) {
      const list = snap.invites || [];
      if (!list.some((item) => item.invite_id === saved.invite_id)) {
        snap.invites = list.concat({
          invite_id: saved.invite_id,
          display_name: saved.display_name || body.display_name.trim(),
          created_at: saved.created_at || "",
        });
      }
    }
    emit("state", {});
    return sendJson(res, 200, saved);
  }
  const inviteItem = /^\/ui\/teams\/([^/]+)\/invites\/([^/]+)$/.exec(pathName);
  if (inviteItem && req.method === "DELETE") {
    const teamId = decodePart(inviteItem[1]);
    const inviteId = decodePart(inviteItem[2]);
    const admin = mustAdmin(teamId);
    const out = await hubJson(admin, {
      method: "DELETE",
      path: `/v1/teams/${encodeURIComponent(teamId)}/invites/${encodeURIComponent(inviteId)}`,
    });
    const snap = ensureAdminRuntime(admin.hub_id).snapshots.get(teamId);
    if (snap && Array.isArray(snap.invites)) {
      snap.invites = snap.invites.filter((item) => item.invite_id !== inviteId);
    }
    emit("state", {});
    return sendJson(res, 200, out);
  }
  const loginLink = /^\/ui\/teams\/([^/]+)\/members\/([^/]+)\/login-link$/.exec(pathName);
  if (loginLink && req.method === "POST") {
    const teamId = decodePart(loginLink[1]);
    const admin = mustAdmin(teamId);
    return sendJson(res, 200, await hubJson(admin, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(decodePart(loginLink[2]))}/login-link`,
    }));
  }
  const memberItem = /^\/ui\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathName);
  if (memberItem && (req.method === "PATCH" || req.method === "DELETE")) {
    const teamId = decodePart(memberItem[1]);
    const userId = decodePart(memberItem[2]);
    const admin = mustAdmin(teamId);
    if (req.method === "DELETE") {
      return sendJson(res, 200, await hubJson(admin, {
        method: "DELETE",
        path: `/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
      }));
    }
    const body = asObject(await readJson(req));
    if (typeof body.display_name !== "string" || !body.display_name.trim()) throw HubFailure(400, "invalid_request", "缺少显示名");
    return sendJson(res, 200, await hubJson(admin, {
      method: "PATCH",
      path: `/v1/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
      body: { display_name: body.display_name.trim() },
    }));
  }
  const confirm = /^\/ui\/teams\/([^/]+)\/plan\/drafts\/([^/]+)\/confirm$/.exec(pathName);
  if (confirm && req.method === "POST") {
    const teamId = decodePart(confirm[1]);
    const admin = mustAdmin(teamId);
    return sendJson(res, 200, await hubJson(admin, {
      method: "POST",
      path: `/v1/teams/${encodeURIComponent(teamId)}/plan/drafts/${encodeURIComponent(decodePart(confirm[2]))}/confirm`,
    }));
  }
  const managerPut = /^\/ui\/teams\/([^/]+)\/manager$/.exec(pathName);
  if (managerPut && req.method === "PUT") {
    const body = asObject(await readJson(req));
    if (typeof body.enabled !== "boolean") throw HubFailure(400, "invalid_request", "enabled 无效");
    return sendJson(res, 200, await setManager(decodePart(managerPut[1]), body.enabled, body.dir));
  }
  const managerTest = /^\/ui\/teams\/([^/]+)\/manager\/test$/.exec(pathName);
  if (managerTest && req.method === "POST") return sendJson(res, 200, await testManager(decodePart(managerTest[1])));
  const managerRetry = /^\/ui\/teams\/([^/]+)\/manager\/retry$/.exec(pathName);
  if (managerRetry && req.method === "POST") {
    const body = asObject(await readJson(req));
    if (typeof body.message_id !== "string" || !body.message_id) throw HubFailure(400, "invalid_request", "缺少 message_id");
    return sendJson(res, 200, await replayWake(decodePart(managerRetry[1]), body.message_id));
  }
  const managerProject = /^\/agent\/manager\/teams\/([^/]+)\/project$/.exec(pathName);
  if (managerProject && req.method === "GET") {
    const teamId = decodePart(managerProject[1]);
    assertEdge(teamId);
    const admin = mustAdmin(teamId);
    return sendJson(res, 200, await hubJson(admin, { path: `/v1/teams/${encodeURIComponent(teamId)}/project` }));
  }
  const managerMessages = /^\/agent\/manager\/conversations\/([^/]+)\/messages$/.exec(pathName);
  if (managerMessages && req.method === "GET") {
    const teamId = url.searchParams.get("team_id") || "";
    assertEdge(teamId);
    const admin = mustAdmin(teamId);
    const conversationId = decodePart(managerMessages[1]);
    assertConv(teamId, conversationId);
    const since = intQuery(url, "since_seq", 0);
    const limit = intQuery(url, "limit", 50, 200);
    if (limit < 1) throw HubFailure(400, "invalid_request", "limit 无效");
    return sendJson(res, 200, await hubMessages(admin, conversationId, since, limit, "manager"));
  }
  if (req.method !== "POST" || !pathName.startsWith("/agent/manager/")) return false;
  const body = asObject(await readJson(req));
  if (typeof body.team_id !== "string" || !body.team_id) throw HubFailure(400, "invalid_request", "缺少 team_id");
  assertEdge(body.team_id);
  const admin = mustAdmin(body.team_id);
  const shared = pathName.replace("/agent/manager/", "");
  const relayed = [
    ...FILE_TOOLS,
    "send_message",
    "ask_questions",
    "ask_avatar",
    "notify_admin",
    "propose_plan",
    "update_todo",
    "submit_progress",
    "set_milestone_status",
  ];
  if (relayed.includes(shared)) return sendJson(res, 200, await runManagerAction(admin, shared, body));
  return false;
}

async function shutdown(server) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (armTimer) clearTimeout(armTimer);
  for (const rt of runtime.values()) {
    if (rt.run) rt.run.stop = true;
  }
  for (const rt of adminRuntime.values()) {
    if (rt.run) rt.run.stop = true;
  }
  for (const slot of managerSlots.values()) slot.stopped = true;
  for (const child of children) child.kill("SIGTERM");
  for (const res of streams) res.end();
  await Promise.allSettled([
    ...dropping.values(),
    ...droppingAdmins.values(),
    ...teams.concat(admins).map((cred) => hubJson(cred, {
      method: "POST",
      path: "/v1/offline",
      timeoutMs: 2000,
    })),
  ]);
  await saving;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  listenPort = args.port;
  dataDir = args.dir;
  await load();
  await installKnownSkills();
  for (const team of teams) startLoop(team);
  for (const admin of admins) startAdminLoop(admin);
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const closing = drainIncomplete(req);
      if (res.headersSent) return;
      if (!err.status || err.status >= 500) console.error(err);
      sendJson(res, err.status || 500, { code: err.code || "internal", message: err.message || "内部错误" }, closing);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", resolve);
  });
  console.log(`crabteam client http://127.0.0.1:${listenPort}`);
  console.log(`数据目录 ${dataDir}`);
  const stop = () => {
    shutdown(server);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const beat = setInterval(() => {
    for (const res of streams) {
      try {
        res.write(": ping\n\n");
      } catch {
        streams.delete(res);
      }
    }
  }, 20000);
  beat.unref();
}

module.exports = {
  isForbiddenDir,
  isClientInternalDir,
  defaultWorkdir,
  prepareWorkdir,
  installBuiltinSkills,
  assertLocal,
  toLocal,
  toAgent,
  resolveInside,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
