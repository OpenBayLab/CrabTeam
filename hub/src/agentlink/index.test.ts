import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { gate, parsePermissions } from "./index.js";

const assetYaml = readFileSync(fileURLToPath(new URL("../../assets/caller.permissions.yaml", import.meta.url)), "utf8");

const yaml = `
paths:
  manager:
    /crabteam-agent/system/: rw
    /crabteam-agent/data/: r
    /crabteam-private/: r
    /crabteam-public/: rw
  avatar:
    /crabteam-agent/system/: rw
    /crabteam-agent/data/: r
    /crabteam-private/: r
    /crabteam-public/: r
tools:
  Read: { path: r }
  Write: { path: w }
  Edit: { path: w }
  Glob: { path: r }
  Grep: { path: r }
  LS: { path: r }
  Cp: { src: r, dst: w }
callers:
  manager:
    - get_project
    - list_messages
    - send_message
    - ask_questions
    - ask_avatar
    - notify_admin
    - Read
    - Write
    - Edit
    - Glob
    - Grep
    - LS
  avatar:
    - get_project
    - list_messages
    - reply_message
    - Read
    - Write
    - Grep
`;

describe("agentlink gate", () => {
  const perms = parsePermissions(yaml);

  it("按 yaml 放行本轮业务工具，拒绝矩阵外组合", () => {
    expect(gate(perms, "manager", "send_message")).toEqual({ ok: true });
    expect(gate(perms, "manager", "get_project")).toEqual({ ok: true });
    expect(gate(perms, "manager", "ask_avatar")).toEqual({ ok: true });
    expect(gate(perms, "manager", "reply_message")).toEqual({ ok: false, error: "工具未放行: manager.reply_message" });
    expect(gate(perms, "avatar", "reply_message")).toEqual({ ok: true });
    expect(gate(perms, "avatar", "list_messages")).toEqual({ ok: true });
    expect(gate(perms, "avatar", "send_message")).toEqual({ ok: false, error: "工具未放行: avatar.send_message" });
  });

  it("未知 caller、未知工具拒绝", () => {
    expect(gate(perms, "system", "send_message")).toEqual({ ok: false, error: "未知 caller: system" });
    expect(gate(perms, "manager", "nope")).toEqual({ ok: false, error: "工具未放行: manager.nope" });
  });

  it("规范化与 ..", () => {
    expect(gate(perms, "manager", "Read", { path: "/crabteam-agent/../x" }).ok).toBe(false);
    expect(gate(perms, "manager", "Read", { path: "/crabteam-agent/system/foo/../personality.md" }).ok).toBe(false);
  });

  it("前缀外路径拒绝", () => {
    expect(gate(perms, "manager", "Read", { path: "/etc/passwd" })).toEqual({
      ok: false,
      error: "路径超出允许范围",
    });
    expect(gate(perms, "manager", "Read", { path: "/crabteam-agent" }).ok).toBe(false);
    expect(gate(perms, "manager", "LS", { path: "/tmp" }).ok).toBe(false);
  });

  it("最长前缀", () => {
    expect(gate(perms, "manager", "Read", { path: "/crabteam-agent/system/personality.md" })).toEqual({ ok: true });
    expect(gate(perms, "manager", "Write", { path: "/crabteam-agent/system/memory.md" })).toEqual({ ok: true });
  });

  it("builtin skill 只读，user skill 可写", () => {
    const asset = parsePermissions(assetYaml);
    const builtin = "/crabteam-agent/system/skills/builtin/crabteam-write-skill/SKILL.md";
    const user = "/crabteam-agent/system/skills/user/mine/SKILL.md";
    expect(gate(asset, "manager", "Read", { path: builtin })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Write", { path: builtin })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "avatar", "Write", { path: builtin })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "Rm", { path: "/crabteam-agent/system/skills/builtin/crabteam-write-skill" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "Write", { path: "/crabteam-agent/system/skills/Builtin/crabteam-write-skill/SKILL.md" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "Rm", { path: "/crabteam-agent/system/skills" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "Rm", { path: "/crabteam-agent/system" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "Mv", { src: "/crabteam-agent/system/skills", dst: "/crabteam-agent/system/tmp" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "LS", { path: "/crabteam-agent/system/skills" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Glob", { path: "/crabteam-agent/system/skills", pattern: "**/SKILL.md" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Write", { path: user })).toEqual({ ok: true });
    expect(gate(asset, "avatar", "Write", { path: user })).toEqual({ ok: true });
  });

  it("data/ 只读", () => {
    expect(gate(perms, "manager", "Read", { path: "/crabteam-agent/data/progress.md" })).toEqual({ ok: true });
    expect(gate(perms, "manager", "Write", { path: "/crabteam-agent/data/x.md" })).toEqual({
      ok: false,
      error: "路径只读",
    });
    expect(gate(perms, "avatar", "Write", { path: "/crabteam-agent/data/x.md" }).ok).toBe(false);
  });

  it("放行项目与群空间工具，不放行 ScheduleWake", () => {
    const asset = parsePermissions(assetYaml);
    for (const name of ["propose_plan", "submit_progress", "update_todo", "set_milestone_status"]) {
      expect(gate(asset, "manager", name)).toEqual({ ok: true });
    }
    expect(gate(asset, "manager", "Mkdir", { path: "/crabteam-public/a" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Rm", { path: "/crabteam-public/a" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Mv", { src: "/crabteam-public/a", dst: "/crabteam-public/b" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Cp", { src: "/crabteam-private/c/a.md", dst: "/crabteam-public/a.md" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Write", { path: "/crabteam-private/c/a.md" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "avatar", "Write", { path: "/crabteam-public/a.md" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "avatar", "Read", { path: "/crabteam-public/a.md" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "Bash")).toEqual({ ok: true });
    expect(gate(asset, "avatar", "Bash").ok).toBe(false);
    expect(gate(asset, "manager", "SandboxImport", { from: "/crabteam-public/a.txt" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "SandboxExport", { to: "/crabteam-private/c/a.txt" })).toEqual({ ok: false, error: "路径只读" });
    expect(gate(asset, "manager", "SandboxExport", { to: "/crabteam-public/a.txt" })).toEqual({ ok: true });
    expect(gate(asset, "manager", "ScheduleWake")).toEqual({ ok: false, error: "工具未放行: manager.ScheduleWake" });
    expect(gate(asset, "avatar", "ScheduleWake")).toEqual({ ok: false, error: "工具未放行: avatar.ScheduleWake" });
    expect(gate(asset, "avatar", "propose_plan").ok).toBe(false);
  });

  it("Grep 搜索根校验与数组文件参数越界及群空间代交拦截", () => {
    const asset = parsePermissions(assetYaml);
    expect(gate(perms, "manager", "Grep", { path: "/crabteam-agent/data/", pattern: "hi" })).toEqual({ ok: true });
    expect(gate(perms, "manager", "Grep", { path: "/etc", pattern: "hi" }).ok).toBe(false);
    expect(gate(perms, "manager", "Grep", { pattern: "hi" })).toEqual({ ok: false, error: "缺少路径" });
    expect(gate(asset, "avatar", "submit_deliverable", { files: ["/crabteam-agent/data/T1/out.md"] })).toEqual({ ok: true });
    expect(gate(asset, "avatar", "submit_deliverable", { files: ["/crabteam-public/out.md"] })).toEqual({
      ok: false,
      error: "不能将群空间文件作为个人交付物提交",
    });
    expect(gate(asset, "avatar", "submit_deliverable", { files: ["/etc/passwd"] }).ok).toBe(false);
    expect(gate(asset, "manager", "send_message", { files: ["/crabteam-agent/tasks/a\0b.md"] }).ok).toBe(false);
  });
});
