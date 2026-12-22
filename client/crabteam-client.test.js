const fs = require("node:fs/promises");
const path = require("node:path");
import { isForbiddenDir, isClientInternalDir, assertLocal, toLocal, toAgent, resolveInside } from "./src/workspace/paths";
import { prepareWorkdir, installBuiltinSkills, defaultWorkdir } from "./src/workspace/skills";
import { serialize, load, save, normalizeManager } from "./src/state/storage";
import { credKey, teamAdmin } from "./src/state/session";
import { ClientHost } from "./src/state/types";
const ctx = new ClientHost(18002, "").connect("h_a");

const tmpDirs = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeTmp() {
  const dir = await fs.mkdtemp(path.join(__dirname, ".tmp-"));
  tmpDirs.push(dir);
  return dir;
}

describe("isForbiddenDir", () => {
  it("linux 取样含祖先、大小写、尾斜杠", () => {
    const home = "/home/alice";
    const opts = { platform: "linux", home, env: {} };
    expect(isForbiddenDir("/", opts)).toBe(true);
    expect(isForbiddenDir("/home", opts)).toBe(true);
    expect(isForbiddenDir(home, opts)).toBe(true);
    expect(isForbiddenDir("/etc", opts)).toBe(true);
    expect(isForbiddenDir("/etc/", opts)).toBe(true);
    expect(isForbiddenDir("/usr/bin", opts)).toBe(true);
    expect(isForbiddenDir("/root/work", opts)).toBe(true);
    expect(isForbiddenDir("/home/alice/.ssh", opts)).toBe(true);
    expect(isForbiddenDir("/home/alice/.aws", opts)).toBe(true);
    expect(isForbiddenDir("/home/alice/.config/gh", opts)).toBe(true);
    expect(isForbiddenDir("/home/alice/.claude", opts)).toBe(true);
    expect(isForbiddenDir("/home/alice/work", opts)).toBe(false);

    const rootOpts = { platform: "linux", home: "/root", env: {} };
    expect(isForbiddenDir("/", rootOpts)).toBe(true);
    expect(isForbiddenDir("/root", rootOpts)).toBe(true);
    expect(isForbiddenDir("/root/.ssh", rootOpts)).toBe(true);
    expect(isForbiddenDir("/etc", rootOpts)).toBe(true);
    expect(isForbiddenDir("/root/projects/crabteam", rootOpts)).toBe(false);
  });

  it("darwin 取样含祖先、大小写、尾斜杠", () => {
    const home = "/Users/alice";
    const opts = { platform: "darwin", home, env: {} };
    expect(isForbiddenDir("/", opts)).toBe(true);
    expect(isForbiddenDir("/Users", opts)).toBe(true);
    expect(isForbiddenDir(home, opts)).toBe(true);
    expect(isForbiddenDir("/System", opts)).toBe(true);
    expect(isForbiddenDir("/SYSTEM", opts)).toBe(true);
    expect(isForbiddenDir("/Library/", opts)).toBe(true);
    expect(isForbiddenDir("/Users/alice/Library", opts)).toBe(true);
    expect(isForbiddenDir("/Users/alice/code", opts)).toBe(false);
  });

  it("win32 取样含祖先、大小写、尾斜杠", () => {
    const home = "C:\\Users\\alice";
    const opts = {
      platform: "win32",
      home,
      env: { SYSTEMROOT: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
    };
    expect(isForbiddenDir("C:\\", opts)).toBe(true);
    expect(isForbiddenDir("C:\\Users", opts)).toBe(true);
    expect(isForbiddenDir(home, opts)).toBe(true);
    expect(isForbiddenDir("C:\\Windows", opts)).toBe(true);
    expect(isForbiddenDir("C:\\WINDOWS\\", opts)).toBe(true);
    expect(isForbiddenDir("C:\\Windows\\System32", opts)).toBe(true);
    expect(isForbiddenDir("C:\\Users\\alice\\AppData", opts)).toBe(true);
    expect(isForbiddenDir("C:\\Users\\alice\\proj", opts)).toBe(false);
  });
});

describe("path mapping", () => {
  it("前缀双向映射", () => {
    const workdir = "/tmp/wd";
    expect(toLocal(workdir, "/crabteam-agent/system/memory.md")).toBe(path.resolve(workdir, "system", "memory.md"));
    expect(toAgent(workdir, path.join(workdir, "data", "a.md"))).toBe("/crabteam-agent/data/a.md");
    expect(toAgent(workdir, workdir)).toBe("/crabteam-agent/");
  });

  it("软链接逃逸被拒", async () => {
    const workdir = await makeTmp();
    const outside = await makeTmp();
    await fs.writeFile(path.join(outside, "secret.md"), "no");
    await fs.mkdir(path.join(workdir, "data"));
    await fs.symlink(path.join(outside, "secret.md"), path.join(workdir, "data", "link.md"));
    await expect(resolveInside(workdir, path.join(workdir, "data", "link.md"))).rejects.toMatchObject({
      code: "path_forbidden",
    });
    expect(toLocal(workdir, "/crabteam-agent/data/ok.md")).toBe(path.join(workdir, "data", "ok.md"));
  });

  it("不存在子路径经父级或悬空软链接指向黑名单时仍被拦截", async () => {
    const fakeHome = await makeTmp();
    const sshDir = path.join(fakeHome, ".ssh");
    await fs.mkdir(sshDir);
    const linkParent = await makeTmp();
    const link = path.join(linkParent, "jump");
    await fs.symlink(sshDir, link);
    expect(isForbiddenDir(path.join(link, "not-created-yet"), { home: fakeHome })).toBe(true);
    const dangling = path.join(linkParent, "dangling-ssh");
    await fs.symlink(path.join(sshDir, "uncreated-target"), dangling);
    expect(isForbiddenDir(path.join(dangling, "sub"), { home: fakeHome })).toBe(true);
  });

  it("resolveInside 拦截悬空软链接越界与分区穿越，并兼容符号链接工作目录", async () => {
    const realParent = await makeTmp();
    const realWorkdir = path.join(realParent, "real-wd");
    await prepareWorkdir(ctx, realWorkdir);
    const linkParent = await makeTmp();
    const symlinkWorkdir = path.join(linkParent, "sym-wd");
    await fs.symlink(realWorkdir, symlinkWorkdir);

    const resolvedFromRealChild = await resolveInside(
      symlinkWorkdir,
      path.join(await fs.realpath(realWorkdir), "tasks", "T1", "TASK-v1.md"),
    );
    expect(resolvedFromRealChild.endsWith(path.join("tasks", "T1", "TASK-v1.md"))).toBe(true);

    const outside = await makeTmp();
    await fs.symlink(path.join(outside, "dangling-pwn.md"), path.join(realWorkdir, "tasks", "escape.md"));
    await expect(resolveInside(symlinkWorkdir, path.join(symlinkWorkdir, "tasks", "escape.md"))).rejects.toMatchObject({
      code: "path_forbidden",
    });

    await fs.symlink(path.join("..", "data", "T1", "forged.md"), path.join(realWorkdir, "tasks", "into-data.md"));
    const crossZoneTarget = await resolveInside(symlinkWorkdir, path.join(symlinkWorkdir, "tasks", "into-data.md"));
    const root = await fs.realpath(symlinkWorkdir);
    const resolvedRel = path.relative(root, crossZoneTarget).split(path.sep).join("/");
    expect(resolvedRel).toBe("data/T1/forged.md");
    expect(() => assertLocal(resolvedRel, "w")).toThrow("路径只读");
  });

  it("保护客户端自身目录与数据目录，仅放行 workspaces 下子目录", () => {
    const opts = {
      platform: "linux",
      scriptDir: "/opt/crabteam/app",
      dataDir: "/opt/crabteam/app/crabteam-client-data",
    };
    expect(isClientInternalDir("/opt/crabteam", opts)).toBe(true);
    expect(isClientInternalDir("/opt/crabteam/app", opts)).toBe(true);
    expect(isClientInternalDir("/opt/crabteam/app/skills", opts)).toBe(true);
    expect(isClientInternalDir("/opt/crabteam/app/crabteam-client-data", opts)).toBe(true);
    expect(isClientInternalDir("/opt/crabteam/app/crabteam-client-data/workspaces", opts)).toBe(true);
    expect(isClientInternalDir("/opt/crabteam/app/crabteam-client-data/manager/h1", opts)).toBe(true);
    expect(isClientInternalDir("/opt/crabteam/app/crabteam-client-data/workspaces/h/a/t", opts)).toBe(false);
    expect(isClientInternalDir("/opt/crabteam/work/t1", opts)).toBe(false);
  });

  it("prepareWorkdir 与 installBuiltinSkills 拒绝内部软链接越界删写", async () => {
    const workdir = await makeTmp();
    const outside = await makeTmp();
    const sentinel = path.join(outside, "builtin", "keep.txt");
    await fs.mkdir(path.dirname(sentinel), { recursive: true });
    await fs.writeFile(sentinel, "keep");
    await fs.mkdir(path.join(workdir, "system"), { recursive: true });
    await fs.symlink(outside, path.join(workdir, "system", "skills"));
    await expect(installBuiltinSkills(ctx, workdir)).rejects.toMatchObject({ code: "path_forbidden" });
    await expect(prepareWorkdir(ctx, workdir, "manager:tm_test")).rejects.toMatchObject({ code: "path_forbidden" });
    expect(await fs.readFile(sentinel, "utf8")).toBe("keep");
  });

  it("assertLocal 拦截大小写变换与只读子目录祖先写操作，并放行 tasks 读写与拦截 data 写操作", async () => {
    expect(() => assertLocal("system/skills/Builtin/crabteam-write-skill/SKILL.md", "w")).toThrow("路径只读");
    expect(() => assertLocal("system/skills", "w")).toThrow("路径只读");
    expect(() => assertLocal("system", "w")).toThrow("路径只读");
    expect(() => assertLocal("system/skills", "r")).not.toThrow();
    expect(() => assertLocal("system/skills/user/mine/SKILL.md", "w")).not.toThrow();
    expect(() => assertLocal("tasks", "w")).not.toThrow();
    expect(() => assertLocal("tasks/t1/TASK-v1.md", "w")).not.toThrow();
    expect(() => assertLocal("data", "r")).not.toThrow();
    expect(() => assertLocal("data/t1/PROGRESS.md", "r")).not.toThrow();
    expect(() => assertLocal("data", "w")).toThrow("路径只读");
    expect(() => assertLocal("data/t1/PROGRESS.md", "w")).toThrow("路径只读");

    const workdir = await makeTmp();
    await prepareWorkdir(ctx, workdir);
    await expect(fs.stat(path.join(workdir, "system"))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(workdir, "tasks"))).resolves.toBeTruthy();
    await expect(fs.stat(path.join(workdir, "data"))).resolves.toBeTruthy();
  });

  it("同号项目的状态与加入顺序无关，重启后仍按 Hub 隔离", async () => {
    const root = await makeTmp();
    const host = new ClientHost(18002, root);
    const id = "p_xyz12345";
    for (const hub_id of ["h_b", "h_a"]) {
      const h = host.connect(hub_id);
      h.managers[id] = normalizeManager(id, { hub_id, dir: path.join(root, hub_id) });
      h.directories.set("t_1234abcz", { name: hub_id });
    }
    expect(host.connect("h_b").directories.get("t_1234abcz").name).toBe("h_b");
    await save(host.connect("h_a"));
    expect(serialize(host)).not.toHaveProperty("id_hubs");
    const next = new ClientHost(18002, root);
    next.connect("h_a");
    await load(next);
    for (const hub of ["h_a", "h_b"]) expect(next.connect(hub).managers[id].dir).toBe(path.join(root, hub));
    delete next.connect("h_b").managers[id];
    expect(next.connect("h_a").managers[id].project_id).toBe(id);
  });

  it("默认工作目录按 Hub、登录用户与团队 ID 隔离", async () => {
    const root = await makeTmp();
    const first = defaultWorkdir("h_1", "u_aaaaaaaa", "t_abcdefg1", "p_z1234561", root);
    expect(first).toBe(path.join(root, "workspaces", "h_1", "u_aaaaaaaa", "t_abcdefg1", "p_z1234561"));
    expect(defaultWorkdir("h_1", "u_aaaaaaaa", "t_abcdefg1", "p_z1234561", root)).toBe(first);
    expect(defaultWorkdir("h_2", "u_aaaaaaaa", "t_abcdefg1", "p_z1234561", root)).not.toBe(first);
    expect(defaultWorkdir("h_1", "u_aaaaaaab", "t_abcdefg1", "p_z1234561", root)).not.toBe(first);
    expect(defaultWorkdir("h_1", "u_aaaaaaaa", "t_abcdefg2", "p_z1234561", root)).not.toBe(first);
    expect(defaultWorkdir("h_1", "u_aaaaaaaa", "t_abcdefg1", "p_z1234562", root)).not.toBe(first);
    expect(() => defaultWorkdir("h_1", "u_aaaaaaaa", "t_../x", "p_z1234561", root)).toThrow();
  });
});

it("管理员只由当前 Hub 的快照授权，刷新任务按团队用户隔离", () => {
  const host = new ClientHost(18002, "");
  const hub = host.connect("h_first");
  hub.admin = { kind: "admin", hub_id: "h_first", user_id: "u_owner" };
  hub.directories.set("t_a", { role: "admin" });
  hub.directories.set("t_b", { role: "member" });
  expect(teamAdmin(hub, "t_a")).toBe(hub.admin);
  expect(() => teamAdmin(hub, "t_b")).toThrow();
  expect(() => teamAdmin(host.connect("h_second"), "t_a")).toThrow();
  expect(serialize(host).admins[0]).not.toHaveProperty("team_ids");
  const key = user_id => credKey({ kind: "member", team_id: "t_b", user_id });
  expect(key("u_first")).not.toBe(key("u_second"));
});
