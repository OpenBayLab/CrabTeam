import { afterEach, describe, expect, it } from "vitest";
import hubPackage from "../../package.json" with { type: "json" };
import { createAuth } from "../auth/index.js";
import { createServices, writeLayout } from "../bootstrap.js";
import { ReadsFileSchema } from "../shared/schemas/index.js";
import { createStore } from "../store/index.js";
import { edgeLayout } from "../../tests/boot.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";
import { canRead, canSpeak, createProject, type Actor } from "./index.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

function actor(partial: Partial<Actor> & Pick<Actor, "user_id">): Actor {
  return {
    display_name: "管理员",
    is_admin: true,
    team_id: "tm_one",
    ...partial,
  };
}

describe("project", () => {
  it("只有管理员可改项目名，按管理员查重，通知全员且不改变初始化版本", async () => {
    const dir = await makeTempDir("rename-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const events: string[][] = [];
    const project = createProject(store, {
      publish: (ids, event) => { if (event.type === "project.changed") events.push(ids); },
      appendSystem: async () => undefined,
    });
    const admin = actor({ user_id: "usr_admin" });
    const { project_id: id } = await project.createProject(admin, "甲", 8);
    await project.createProject(admin, "乙", 8);
    await project.addMember(id, { user_id: "usr_b", display_name: "B" });
    await expect(project.renameProject(actor({ user_id: "usr_b", is_admin: false }), id, "丙")).rejects.toThrow();
    await expect(project.renameProject(admin, id, "乙")).rejects.toThrow();
    await expect(project.renameProject(admin, id, "../乙")).rejects.toThrow();
    await project.renameProject(admin, id, "丙");
    expect(events.at(-1)).toEqual(["usr_admin", "usr_b"]);
    expect((await project.getProject(id))?.name).toBe("丙");
    expect((await store.readHubConfig()).hub_version).toBe(hubPackage.version);
  });

  it("群聊与两类 manager 私聊的参与方、只读可见者和发言权", async () => {
    const dir = await makeTempDir("project-");
    dirs.push(dir);
    const store = createStore(dir);
    const systems: { conversationId: string; text: string }[] = [];
    const project = createProject(store, {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      appendSystem: async (conversationId, text) => {
        systems.push({ conversationId, text });
      },
    });
    const admin = actor({ user_id: "usr_admin" });
    const created = await project.createProject(admin, "发布", 8);
    const visible = await project.listFor(admin);
    const convs = visible[0].conversations;
    const group = convs.find((item) => item.type === "group");
    const ownDm = convs.find((item) => item.type === "manager_dm");
    expect(group?.participants).toEqual([
      { kind: "member", member_id: "usr_admin" },
      { kind: "manager", member_id: null },
    ]);
    expect(group?.readonly_viewers).toEqual([]);
    expect(ownDm?.readonly_viewers).toEqual([]);
    expect(canSpeak(admin, group!, "member")).toBe(true);
    expect(canSpeak(admin, group!, "manager")).toBe(false);

    await project.addMember(created.project_id, { user_id: "usr_b", display_name: "B" });
    expect(systems).toEqual([{ conversationId: group!.conversation_id, text: "B 已加入项目" }]);
    const member = actor({ user_id: "usr_b", display_name: "B", is_admin: false, team_id: "tm_one" });
    const memberView = await project.listFor(member);
    const memberDm = memberView[0].conversations.find((item) => item.type === "manager_dm");
    const adminView = await project.listFor(admin);
    const adminDm = adminView[0].conversations.find((item) => item.conversation_id === memberDm?.conversation_id);
    expect(memberDm?.participants).toEqual([
      { kind: "member", member_id: "usr_b" },
      { kind: "manager", member_id: null },
    ]);
    expect(memberDm?.readonly_viewers).toEqual(["usr_admin"]);
    const self = memberView[0].conversations.find((item) => item.type === "avatar_dm");
    expect(self?.participants).toEqual([
      { kind: "member", member_id: "usr_b" },
      { kind: "avatar", member_id: "usr_b" },
    ]);
    expect(self?.readonly_viewers).toEqual([]);
    expect(canSpeak(member, self!, "member")).toBe(true);
    expect(adminView[0].conversations.some((item) => item.conversation_id === self?.conversation_id)).toBe(false);
    expect(canRead(admin, adminDm!)).toBe(true);
    expect(canSpeak(admin, adminDm!, "member")).toBe(false);
    expect(canSpeak(member, memberDm!, "member")).toBe(true);
    expect(memberView[0].conversations.some((item) => item.conversation_id === ownDm!.conversation_id)).toBe(false);
  });

  it("邀请码只能用一次", async () => {
    const dir = await makeTempDir("invite-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const auth = createAuth(store, { now: () => 1_700_000_000_000 });
    const { code } = await auth.issueInviteCode("tm_once", "B");
    const joined = await auth.redeemInviteCode(code);
    expect(joined.user.display_name).toBe("B");
    expect(joined.user.is_admin).toBe(false);
    expect(joined.team_id).toBe("tm_once");
    await expect(auth.redeemInviteCode(code)).rejects.toMatchObject({ code: "code_used" });
  });

  it("member_dm 只有双方可见，退出和移除会吊销 token 且历史消息仍在", async () => {
    const dir = await makeTempDir("life-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const { auth, team, project, message } = createServices(store, { now: () => 1_700_000_000_000 });
    const adminIssued = await auth.redeemBindCode((await auth.createAdmin("管理员")).code);
    const admin = { ...adminIssued.user, ...(await team.create(await auth.resolveIdentity(adminIssued.access_token), "项目组")) };
    const created = await project.createProject(admin, "发布", 8);
    const joinedB = await team.join((await team.invite(admin, admin.team_id, "B")).code);
    await project.addMember(created.project_id, joinedB.user);
    const joinedC = await team.join((await team.invite(admin, admin.team_id, "C")).code);
    await project.addMember(created.project_id, joinedC.user);
    const memberB = { ...joinedB.user, team_id: admin.team_id };
    const memberC = { ...joinedC.user, team_id: admin.team_id };

    const dm = await project.openConversation(admin, created.project_id, { type: "member_dm", peer: memberB.user_id });
    expect((await project.openConversation(memberB, created.project_id, { type: "member_dm", peer: admin.user_id })).conversation_id).toBe(dm.conversation_id);
    expect(dm.participants).toEqual([
      { kind: "member", member_id: admin.user_id },
      { kind: "member", member_id: memberB.user_id },
    ]);
    expect(dm.readonly_viewers).toEqual([]);
    expect(dm.participants.some((item) => item.kind === "manager")).toBe(false);
    await message.append(memberB, dm.conversation_id, { text: "悄悄话" });
    expect((await message.pending(created.project_id)).map((item) => item.text)).not.toContain("悄悄话");
    const visibleToC = (await project.listFor(memberC))[0].conversations.some((item) => item.conversation_id === dm.conversation_id);
    expect(visibleToC).toBe(false);
    expect((await project.listFor(admin))[0].conversations.some((item) => item.conversation_id === dm.conversation_id)).toBe(true);

    const groupId = (await project.listFor(admin))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";
    await message.append(memberB, groupId, { text: "还在" });
    await expect(team.remove(admin, admin.team_id, admin.user_id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(project.removeMember(admin, created.project_id, admin.user_id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(project.removeMember(memberB, created.project_id, memberC.user_id)).rejects.toMatchObject({ code: "forbidden" });

    await project.removeMember(admin, created.project_id, memberB.user_id);
    await expect(auth.resolveIdentity(joinedB.access_token)).resolves.toMatchObject({ user_id: memberB.user_id });
    await expect(project.listFor(memberB)).resolves.toEqual([]);
    await team.remove(admin, admin.team_id, memberB.user_id);
    await expect(auth.resolveIdentity(joinedB.access_token)).rejects.toMatchObject({
      code: "token_revoked",
      extra: { reason: "member_removed" },
    });
    const afterRemove = (await project.listFor(admin))[0];
    expect(afterRemove.project.former_members).toEqual([{ user_id: memberB.user_id, display_name: "B" }]);
    const groupAfter = afterRemove.conversations.find((item) => item.type === "group");
    expect(groupAfter?.closed).toBe(false);
    expect(groupAfter?.participants.some((item) => item.member_id === memberB.user_id)).toBe(false);
    const closedDm = afterRemove.conversations.find((item) => item.conversation_id === dm.conversation_id);
    expect(closedDm?.closed).toBe(true);
    expect(closedDm?.participants).toEqual([
      { kind: "member", member_id: admin.user_id },
      { kind: "member", member_id: memberB.user_id },
    ]);
    expect(canSpeak(admin, closedDm!, "member")).toBe(false);
    await expect(message.append(admin, dm.conversation_id, { text: "还想说" })).rejects.toMatchObject({ code: "forbidden" });
    const closedMgr = afterRemove.conversations.find((item) => item.type === "manager_dm" && item.participants.some((part) => part.member_id === memberB.user_id));
    expect(closedMgr?.closed).toBe(true);
    expect(closedMgr?.participants).toEqual([
      { kind: "member", member_id: memberB.user_id },
      { kind: "manager", member_id: null },
    ]);
    await expect(message.append(admin, closedMgr!.conversation_id, { text: "回复", as: "manager" })).rejects.toMatchObject({ code: "forbidden" });
    const removed = (await message.list(admin, groupId, 0, 20)).map((item) => item.text);
    expect(removed).toContain("还在");
    expect(removed).toContain("B 已被移除");

    await team.remove(memberC, memberC.team_id, memberC.user_id);
    await expect(auth.resolveIdentity(joinedC.access_token)).rejects.toMatchObject({ code: "token_revoked" });
    const left = (await message.list(admin, groupId, 0, 20)).map((item) => item.text);
    expect(left).toContain("C 已退出团队");
    expect(left).toContain("还在");
    const groupLeft = (await project.listFor(admin))[0].conversations.find((item) => item.type === "group");
    expect(groupLeft?.participants.some((item) => item.member_id === memberC.user_id)).toBe(false);
  });

  it("已读游标只前进，防抖落盘，read.updated 只发给本人", async () => {
    const dir = await makeTempDir("reads-");
    dirs.push(dir);
    const store = createStore(dir);
    const events: { ids: string[]; type: string; seq?: number }[] = [];
    const timers: (() => void)[] = [];
    const project = createProject(store, {
      publish: (ids, ev) => events.push({ ids, type: ev.type, seq: ev.seq }),
      appendSystem: async () => undefined,
      schedule: (fn) => {
        timers.push(fn);
        return timers.length;
      },
      cancel: (handle) => {
        timers[Number(handle) - 1] = () => undefined;
      },
    });
    const admin = actor({ user_id: "usr_admin" });
    const created = await project.createProject(admin, "发布", 8);
    await project.addMember(created.project_id, { user_id: "usr_b", display_name: "B" });
    const member = actor({ user_id: "usr_b", display_name: "B", is_admin: false, team_id: "tm_one" });
    const groupId = (await project.listFor(member))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";
    expect(await project.markRead(member, groupId, 2)).toBe(2);
    expect(await project.markRead(member, groupId, 4)).toBe(4);
    expect(await project.markRead(member, groupId, 3)).toBe(4);
    expect(events.filter((item) => item.type === "read.updated")).toEqual([
      { ids: ["usr_b"], type: "read.updated", seq: 2 },
      { ids: ["usr_b"], type: "read.updated", seq: 4 },
    ]);
    expect(await store.exists(`projects/${created.project_id}/reads.json`)).toBe(false);
    timers[0]();
    timers[1]();
    await store.withLock(`reads:${created.project_id}`, async () => undefined);
    const file = await store.readJson(`projects/${created.project_id}/reads.json`, ReadsFileSchema);
    expect(file.reads.usr_b[groupId]).toBe(4);
    expect(await project.readSeq("usr_b", groupId)).toBe(4);
  });

  it("avatar_dm 与 manager_avatar 的参与方和只读可见者，未启用不能以 avatar 发言", async () => {
    const dir = await makeTempDir("avatar-project-");
    dirs.push(dir);
    const store = createStore(dir);
    const { project, message } = createServices(store, { now: () => 1_700_000_000_000 });
    const admin = actor({ user_id: "usr_admin" });
    const created = await project.createProject(admin, "发布", 8);
    await project.addMember(created.project_id, { user_id: "usr_b", display_name: "B" });
    await project.addMember(created.project_id, { user_id: "usr_c", display_name: "C" });
    const memberB = actor({ user_id: "usr_b", display_name: "B", is_admin: false, team_id: "tm_one" });
    const memberC = actor({ user_id: "usr_c", display_name: "C", is_admin: false, team_id: "tm_one" });
    const groupId = (await project.listFor(admin))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";

    await expect(project.openConversation(admin, created.project_id, { type: "avatar_dm", peer: memberB.user_id })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(message.append(memberB, groupId, { text: "代答", as: "avatar" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await project.setAgentEnabled(memberB, created.project_id, true)).toEqual({ enabled: true, changed: true });
    expect(await project.setAgentEnabled(memberB, created.project_id, true)).toEqual({ enabled: true, changed: false });
    const notices = (await message.list(admin, groupId, 0, 20)).map((item) => item.text);
    expect(notices.some((item) => item.includes("avatar"))).toBe(false);
    expect((await message.pending(created.project_id)).some((item) => item.text.includes("avatar"))).toBe(false);

    const dm = await project.openConversation(admin, created.project_id, { type: "avatar_dm", peer: memberB.user_id });
    expect(dm.participants).toEqual([
      { kind: "member", member_id: admin.user_id },
      { kind: "avatar", member_id: memberB.user_id },
    ]);
    expect(dm.readonly_viewers).toEqual([memberB.user_id]);
    expect(canRead(memberB, dm)).toBe(true);
    expect(canSpeak(memberB, dm, "member")).toBe(false);
    expect(canSpeak(admin, dm, "member")).toBe(true);
    expect((await project.listFor(memberC))[0].conversations.some((item) => item.conversation_id === dm.conversation_id)).toBe(false);
    await expect(project.openConversation(memberB, created.project_id, { type: "avatar_dm", peer: memberB.user_id })).rejects.toMatchObject({ code: "invalid_request" });

    const asked = await project.openConversation(admin, created.project_id, { type: "manager_avatar", peer: memberB.user_id });
    expect(asked.participants).toEqual([
      { kind: "manager", member_id: null },
      { kind: "avatar", member_id: memberB.user_id },
    ]);
    expect(asked.readonly_viewers).toEqual([admin.user_id, memberB.user_id]);
    expect(canRead(admin, asked)).toBe(true);
    expect(canSpeak(admin, asked, "member")).toBe(false);
    expect(canRead(memberB, asked)).toBe(true);
    expect((await project.listFor(memberC))[0].conversations.some((item) => item.conversation_id === asked.conversation_id)).toBe(false);
    await expect(project.openConversation(memberC, created.project_id, { type: "manager_avatar", peer: memberB.user_id })).rejects.toMatchObject({ code: "forbidden" });
    expect((await project.openConversation(admin, created.project_id, { type: "manager_avatar", peer: memberB.user_id })).conversation_id).toBe(asked.conversation_id);
  });

  it("双方互问 avatar 是两个会话", async () => {
    const dir = await makeTempDir("avatar-pair-");
    dirs.push(dir);
    const { project } = createServices(createStore(dir), { now: () => 1_700_000_000_000 });
    const admin = actor({ user_id: "usr_admin", display_name: "管理员" });
    const created = await project.createProject(admin, "发布", 8);
    await project.addMember(created.project_id, { user_id: "usr_b", display_name: "张三" });
    await project.addMember(created.project_id, { user_id: "usr_c", display_name: "李四" });
    const member = actor({ user_id: "usr_b", display_name: "张三", is_admin: false, team_id: "tm_one" });
    const other = actor({ user_id: "usr_c", display_name: "李四", is_admin: false, team_id: "tm_one" });
    await project.setAgentEnabled(member, created.project_id, true);
    await project.setAgentEnabled(other, created.project_id, true);

    const adminAsks = await project.openConversation(admin, created.project_id, { type: "avatar_dm", peer: member.user_id });
    const memberAsks = await project.openConversation(member, created.project_id, { type: "avatar_dm", peer: other.user_id });
    expect(memberAsks.conversation_id).not.toBe(adminAsks.conversation_id);
    expect(adminAsks.participants).toEqual([
      { kind: "member", member_id: admin.user_id },
      { kind: "avatar", member_id: member.user_id },
    ]);
    expect(adminAsks.readonly_viewers).toEqual([member.user_id]);
    expect(memberAsks.participants).toEqual([
      { kind: "member", member_id: member.user_id },
      { kind: "avatar", member_id: other.user_id },
    ]);
    expect(memberAsks.readonly_viewers).toEqual([other.user_id]);
    expect((await project.openConversation(member, created.project_id, { type: "avatar_dm", peer: other.user_id })).conversation_id).toBe(memberAsks.conversation_id);
    expect(canRead(member, adminAsks)).toBe(true);
    expect(canSpeak(member, adminAsks, "member")).toBe(false);
    expect(canSpeak(member, memberAsks, "member")).toBe(true);
  });

  it("当前成员的显示名不能重复", async () => {
    const dir = await makeTempDir("name-");
    dirs.push(dir);
    const project = createProject(createStore(dir), {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      appendSystem: async () => undefined,
    });
    const admin = actor({ user_id: "usr_admin" });
    const created = await project.createProject(admin, "发布", 8);
    await expect(project.addMember(created.project_id, { user_id: "usr_c", display_name: "管理员" })).rejects.toMatchObject({ message: "成员名称已存在" });
    await project.addMember(created.project_id, { user_id: "usr_b", display_name: "B" });
    await expect(project.addMember(created.project_id, { user_id: "usr_c", display_name: "B" })).rejects.toMatchObject({ message: "成员名称已存在" });
    await project.addMember(created.project_id, { user_id: "usr_d", display_name: "D" });
    await expect(project.renameMember(admin, created.project_id, "usr_b", "D")).rejects.toMatchObject({ message: "成员名称已存在" });
    await expect(project.renameMember(actor({ user_id: "usr_b", is_admin: false, team_id: "tm_one" }), created.project_id, "usr_d", "E")).rejects.toMatchObject({ code: "forbidden" });
    expect(await project.renameMember(admin, created.project_id, "usr_b", "乙")).toBe("乙");
    expect(await project.renameMember(admin, created.project_id, admin.user_id, "甲")).toBe("甲");
    const named = (await project.listFor(admin))[0].project.members.map((item) => item.display_name);
    expect(named).toEqual(["甲", "乙", "D"]);
  });

  it("同一管理员不能有重名 项目，删除项目保留团队身份，删除管理员吊销凭证", async () => {
    const dir = await makeTempDir("drop-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const { auth, project, team } = createServices(store, { now: () => 1_700_000_000_000 });
    const issued = await auth.redeemBindCode((await auth.createAdmin("林舟")).code);
    const admin = { ...issued.user, ...(await team.create(await auth.resolveIdentity(issued.access_token), "研发")) };
    const created = await project.createProject(admin, "发布", 8);
    await expect(project.createProject(admin, "发布", 8)).rejects.toMatchObject({ message: "项目名称已存在" });
    const other = await auth.redeemBindCode((await auth.createAdmin("钱越")).code);
    const otherAdmin = { ...other.user, ...(await team.create(await auth.resolveIdentity(other.access_token), "研发")) };
    await project.createProject(otherAdmin, "发布", 8);
    const joined = await auth.redeemInviteCode((await auth.issueInviteCode(admin.team_id, "乙")).code);
    await project.addMember(created.project_id, joined.user);
    await project.deleteProject(admin, created.project_id);
    await expect(auth.resolveIdentity(joined.access_token)).resolves.toMatchObject({ team_id: admin.team_id });
    await expect(auth.resolveIdentity(issued.access_token)).resolves.toMatchObject({ user_id: admin.user_id });
    expect(await store.listDir("projects")).toHaveLength(1);
    await auth.removeAdmin("林舟");
    expect(await store.listDir("projects")).toHaveLength(1);
    await expect(auth.resolveIdentity(issued.access_token)).rejects.toMatchObject({ extra: { reason: "admin_deleted" } });
  });

  it("project 默认英文语言并支持中文，agent 状态变更向全队成员广播且仅向主人暴露错误详情", async () => {
    const dir = await makeTempDir("lang-status-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const events: Array<{ to: string[]; ev: unknown }> = [];
    const project = createProject(store, {
      publish: (userIds, ev) => events.push({ to: [...userIds], ev }),
      appendSystem: async () => undefined,
    });
    const admin = actor({ user_id: "usr_admin" });
    const enProject = await project.createProject(admin, "Alpha", 0);
    expect(enProject.language).toBe("en");
    const zhProject = await project.createProject(admin, "中文队", 8, "zh-CN");
    expect(zhProject.language).toBe("zh-CN");

    await project.addMember(enProject.project_id, { user_id: "usr_b", display_name: "B" });
    events.length = 0;
    await project.reportAgentStatus({
      project_id: enProject.project_id,
      agent_type: "manager",
      owner_id: "usr_admin",
      status: "running",
      error: "secret-detail",
      next_wake_at: "2026-05-01 10:00:00",
    });
    expect(project.getManagerStatus(enProject.project_id)).toBe("running");
    expect(events).toEqual([{
      to: ["usr_admin"],
      ev: {
        type: "agent.changed",
        project_id: enProject.project_id,
        agent_type: "manager",
        user_id: "usr_admin",
        status: "running",
        error: "secret-detail",
        next_wake_at: "2026-05-01 10:00:00",
      },
    }]);
  });
});
