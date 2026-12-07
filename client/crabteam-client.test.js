const fs = require("node:fs/promises");
const path = require("node:path");
const { isForbiddenDir, toLocal, toAgent, resolveInside } = require("./crabteam-client.js");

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
});
