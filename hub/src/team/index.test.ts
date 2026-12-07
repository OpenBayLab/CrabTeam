import { afterEach, describe, expect, it } from "vitest";
import { createAuth } from "../auth/index.js";
import { createServices, writeLayout } from "../bootstrap.js";
import { ReadsFileSchema } from "../shared/schemas/index.js";
import { createStore } from "../store/index.js";
import { edgeLayout } from "../../tests/boot.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";
import { canRead, canSpeak, createTeam, type Actor } from "./index.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

function actor(partial: Partial<Actor> & Pick<Actor, "user_id">): Actor {
  return {
    display_name: "管理员",
    is_admin: true,
    team_id: null,
    ...partial,
  };
}

describe("team", () => {
  it("群聊与两类 manager 私聊的参与方、只读可见者和发言权", async () => {
    const dir = await makeTempDir("team-");
    dirs.push(dir);
    const store = createStore(dir);
    const systems: { conversationId: string; text: string }[] = [];
    const team = createTeam(store, {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      appendSystem: async (conversationId, text) => {
        systems.push({ conversationId, text });
      },
    });
    const admin = actor({ user_id: "usr_admin" });
    const created = await team.createTeam(admin, "发布", 8);
    const visible = await team.listFor(admin);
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

    await team.addMember(created.team_id, { user_id: "usr_b", display_name: "B" });
    expect(systems).toEqual([{ conversationId: group!.conversation_id, text: "B 已加入 team" }]);
    const member = actor({ user_id: "usr_b", display_name: "B", is_admin: false, team_id: created.team_id });
    const memberView = await team.listFor(member);
    const memberDm = memberView[0].conversations.find((item) => item.type === "manager_dm");
    const adminView = await team.listFor(admin);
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
    const code = await auth.issueInviteCode("tm_once", "B");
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
    const { auth, team, message } = createServices(store, { now: () => 1_700_000_000_000 });
    const adminIssued = await auth.redeemBindCode((await auth.createAdmin("管理员")).code);
    const admin = { ...adminIssued.user, team_id: null as string | null };
    const created = await team.createTeam(admin, "发布", 8);
    const joinedB = await auth.redeemInviteCode(await auth.issueInviteCode(created.team_id, "B"));
    await team.addMember(created.team_id, joinedB.user);
    const joinedC = await auth.redeemInviteCode(await auth.issueInviteCode(created.team_id, "C"));
    await team.addMember(created.team_id, joinedC.user);
    const memberB = { ...joinedB.user, team_id: created.team_id };
    const memberC = { ...joinedC.user, team_id: created.team_id };

    const dm = await team.openConversation(admin, created.team_id, { type: "member_dm", peer: memberB.user_id });
    expect((await team.openConversation(memberB, created.team_id, { type: "member_dm", peer: admin.user_id })).conversation_id).toBe(dm.conversation_id);
    expect(dm.participants).toEqual([
      { kind: "member", member_id: admin.user_id },
      { kind: "member", member_id: memberB.user_id },
    ]);
    expect(dm.readonly_viewers).toEqual([]);
    expect(dm.participants.some((item) => item.kind === "manager")).toBe(false);
    await message.append(memberB, dm.conversation_id, { text: "悄悄话" });
    expect((await message.pending(created.team_id)).map((item) => item.text)).not.toContain("悄悄话");
    const visibleToC = (await team.listFor(memberC))[0].conversations.some((item) => item.conversation_id === dm.conversation_id);
    expect(visibleToC).toBe(false);
    expect((await team.listFor(admin))[0].conversations.some((item) => item.conversation_id === dm.conversation_id)).toBe(true);

    const groupId = (await team.listFor(admin))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";
    await message.append(memberB, groupId, { text: "还在" });
    await expect(team.leave(admin, created.team_id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(team.removeMember(admin, created.team_id, admin.user_id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(team.removeMember(memberB, created.team_id, memberC.user_id)).rejects.toMatchObject({ code: "forbidden" });

    await team.removeMember(admin, created.team_id, memberB.user_id);
    await expect(auth.resolveIdentity(joinedB.access_token)).rejects.toMatchObject({
      code: "token_revoked",
      extra: { reason: "member_removed" },
    });
    const afterRemove = (await team.listFor(admin))[0];
    expect(afterRemove.team.former_members).toEqual([{ user_id: memberB.user_id, display_name: "B" }]);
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

    await team.leave(memberC, created.team_id);
    await expect(auth.resolveIdentity(joinedC.access_token)).rejects.toMatchObject({ code: "token_revoked" });
    const left = (await message.list(admin, groupId, 0, 20)).map((item) => item.text);
    expect(left).toContain("C 已退出 team");
    expect(left).toContain("还在");
    const groupLeft = (await team.listFor(admin))[0].conversations.find((item) => item.type === "group");
    expect(groupLeft?.participants.some((item) => item.member_id === memberC.user_id)).toBe(false);
  });

  it("已读游标只前进，防抖落盘，read.updated 只发给本人", async () => {
    const dir = await makeTempDir("reads-");
    dirs.push(dir);
    const store = createStore(dir);
    const events: { ids: string[]; type: string; seq?: number }[] = [];
    const timers: (() => void)[] = [];
    const team = createTeam(store, {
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
    const created = await team.createTeam(admin, "发布", 8);
    await team.addMember(created.team_id, { user_id: "usr_b", display_name: "B" });
    const member = actor({ user_id: "usr_b", display_name: "B", is_admin: false, team_id: created.team_id });
    const groupId = (await team.listFor(member))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";
    expect(await team.markRead(member, groupId, 2)).toBe(2);
    expect(await team.markRead(member, groupId, 4)).toBe(4);
    expect(await team.markRead(member, groupId, 3)).toBe(4);
    expect(events.filter((item) => item.type === "read.updated")).toEqual([
      { ids: ["usr_b"], type: "read.updated", seq: 2 },
      { ids: ["usr_b"], type: "read.updated", seq: 4 },
    ]);
    expect(await store.exists(`teams/${created.team_id}/reads.json`)).toBe(false);
    timers[0]();
    timers[1]();
    await store.withLock(`reads:${created.team_id}`, async () => undefined);
    const file = await store.readJson(`teams/${created.team_id}/reads.json`, ReadsFileSchema);
    expect(file.reads.usr_b[groupId]).toBe(4);
    expect(await team.readSeq("usr_b", groupId)).toBe(4);
  });

  it("avatar_dm 与 manager_avatar 的参与方和只读可见者，未启用不能以 avatar 发言", async () => {
    const dir = await makeTempDir("avatar-team-");
    dirs.push(dir);
    const store = createStore(dir);
    const { team, message } = createServices(store, { now: () => 1_700_000_000_000 });
    const admin = actor({ user_id: "usr_admin" });
    const created = await team.createTeam(admin, "发布", 8);
    await team.addMember(created.team_id, { user_id: "usr_b", display_name: "B" });
    await team.addMember(created.team_id, { user_id: "usr_c", display_name: "C" });
    const memberB = actor({ user_id: "usr_b", display_name: "B", is_admin: false, team_id: created.team_id });
    const memberC = actor({ user_id: "usr_c", display_name: "C", is_admin: false, team_id: created.team_id });
    const groupId = (await team.listFor(admin))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";

    await expect(team.openConversation(admin, created.team_id, { type: "avatar_dm", peer: memberB.user_id })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(message.append(memberB, groupId, { text: "代答", as: "avatar" })).rejects.toMatchObject({ code: "forbidden" });
    expect(await team.setAgentEnabled(memberB, created.team_id, true)).toEqual({ enabled: true, changed: true });
    expect(await team.setAgentEnabled(memberB, created.team_id, true)).toEqual({ enabled: true, changed: false });
    const notices = (await message.list(admin, groupId, 0, 20)).map((item) => item.text);
    expect(notices.some((item) => item.includes("avatar"))).toBe(false);
    expect((await message.pending(created.team_id)).some((item) => item.text.includes("avatar"))).toBe(false);

    const dm = await team.openConversation(admin, created.team_id, { type: "avatar_dm", peer: memberB.user_id });
    expect(dm.participants).toEqual([
      { kind: "member", member_id: admin.user_id },
      { kind: "avatar", member_id: memberB.user_id },
    ]);
    expect(dm.readonly_viewers).toEqual([memberB.user_id]);
    expect(canRead(memberB, dm)).toBe(true);
    expect(canSpeak(memberB, dm, "member")).toBe(false);
    expect(canSpeak(admin, dm, "member")).toBe(true);
    expect((await team.listFor(memberC))[0].conversations.some((item) => item.conversation_id === dm.conversation_id)).toBe(false);
    await expect(team.openConversation(memberB, created.team_id, { type: "avatar_dm", peer: memberB.user_id })).rejects.toMatchObject({ code: "invalid_request" });

    const asked = await team.openConversation(admin, created.team_id, { type: "manager_avatar", peer: memberB.user_id });
    expect(asked.participants).toEqual([
      { kind: "manager", member_id: null },
      { kind: "avatar", member_id: memberB.user_id },
    ]);
    expect(asked.readonly_viewers).toEqual([admin.user_id, memberB.user_id]);
    expect(canRead(admin, asked)).toBe(true);
    expect(canSpeak(admin, asked, "member")).toBe(false);
    expect(canRead(memberB, asked)).toBe(true);
    expect((await team.listFor(memberC))[0].conversations.some((item) => item.conversation_id === asked.conversation_id)).toBe(false);
    await expect(team.openConversation(memberC, created.team_id, { type: "manager_avatar", peer: memberB.user_id })).rejects.toMatchObject({ code: "forbidden" });
    expect((await team.openConversation(admin, created.team_id, { type: "manager_avatar", peer: memberB.user_id })).conversation_id).toBe(asked.conversation_id);
  });

  it("双方互问 avatar 是两个会话", async () => {
    const dir = await makeTempDir("avatar-pair-");
    dirs.push(dir);
    const { team } = createServices(createStore(dir), { now: () => 1_700_000_000_000 });
    const admin = actor({ user_id: "usr_admin", display_name: "管理员" });
    const created = await team.createTeam(admin, "发布", 8);
    await team.addMember(created.team_id, { user_id: "usr_b", display_name: "张三" });
    await team.addMember(created.team_id, { user_id: "usr_c", display_name: "李四" });
    const member = actor({ user_id: "usr_b", display_name: "张三", is_admin: false, team_id: created.team_id });
    const other = actor({ user_id: "usr_c", display_name: "李四", is_admin: false, team_id: created.team_id });
    await team.setAgentEnabled(member, created.team_id, true);
    await team.setAgentEnabled(other, created.team_id, true);

    const adminAsks = await team.openConversation(admin, created.team_id, { type: "avatar_dm", peer: member.user_id });
    const memberAsks = await team.openConversation(member, created.team_id, { type: "avatar_dm", peer: other.user_id });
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
    expect((await team.openConversation(member, created.team_id, { type: "avatar_dm", peer: other.user_id })).conversation_id).toBe(memberAsks.conversation_id);
    expect(canRead(member, adminAsks)).toBe(true);
    expect(canSpeak(member, adminAsks, "member")).toBe(false);
    expect(canSpeak(member, memberAsks, "member")).toBe(true);
  });

  it("当前成员的显示名不能重复", async () => {
    const dir = await makeTempDir("name-");
    dirs.push(dir);
    const team = createTeam(createStore(dir), {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      appendSystem: async () => undefined,
    });
    const admin = actor({ user_id: "usr_admin" });
    const created = await team.createTeam(admin, "发布", 8);
    await expect(team.ensureMemberName(created.team_id, "管理员")).rejects.toMatchObject({ message: "成员名称已存在" });
    await team.addMember(created.team_id, { user_id: "usr_b", display_name: "B" });
    await expect(team.addMember(created.team_id, { user_id: "usr_c", display_name: "B" })).rejects.toMatchObject({ message: "成员名称已存在" });
    await team.addMember(created.team_id, { user_id: "usr_d", display_name: "D" });
    await expect(team.renameMember(admin, created.team_id, "usr_b", "D")).rejects.toMatchObject({ message: "成员名称已存在" });
    await expect(team.renameMember(actor({ user_id: "usr_b", is_admin: false, team_id: created.team_id }), created.team_id, "usr_d", "E")).rejects.toMatchObject({ code: "forbidden" });
    expect(await team.renameMember(admin, created.team_id, "usr_b", "乙")).toBe("乙");
    expect(await team.renameMember(admin, created.team_id, admin.user_id, "甲")).toBe("甲");
    const named = (await team.listFor(admin))[0].team.members.map((item) => item.display_name);
    expect(named).toEqual(["甲", "乙", "D"]);
  });

  it("同一管理员不能有重名 team，删除后成员 token 作废且目录消失", async () => {
    const dir = await makeTempDir("drop-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const { auth, team } = createServices(store, { now: () => 1_700_000_000_000 });
    const issued = await auth.redeemBindCode((await auth.createAdmin("林舟")).code);
    const admin = { ...issued.user, team_id: null as string | null };
    const created = await team.createTeam(admin, "发布", 8);
    await expect(team.createTeam(admin, "发布", 8)).rejects.toMatchObject({ message: "你名下已有这个 team" });
    const other = await auth.redeemBindCode((await auth.createAdmin("钱越")).code);
    const otherAdmin = { ...other.user, team_id: null as string | null };
    await team.createTeam(otherAdmin, "发布", 8);
    const joined = await auth.redeemInviteCode(await auth.issueInviteCode(created.team_id, "乙"));
    await team.addMember(created.team_id, joined.user);
    await team.deleteTeam(admin, created.team_id);
    await expect(auth.resolveIdentity(joined.access_token)).rejects.toMatchObject({ extra: { reason: "team_deleted" } });
    await expect(auth.resolveIdentity(issued.access_token)).resolves.toMatchObject({ user_id: admin.user_id });
    expect(await store.listDir("teams")).toHaveLength(1);
    await auth.removeAdmin("林舟");
    expect(await store.listDir("teams")).toHaveLength(1);
    await expect(auth.resolveIdentity(issued.access_token)).rejects.toMatchObject({ extra: { reason: "admin_deleted" } });
  });

  it("team 默认英文语言并支持中文，agent 状态变更向全队成员广播且仅向主人暴露错误详情", async () => {
    const dir = await makeTempDir("lang-status-");
    dirs.push(dir);
    const store = createStore(dir);
    await writeLayout(store, edgeLayout);
    const events: Array<{ to: string[]; ev: unknown }> = [];
    const team = createTeam(store, {
      publish: (userIds, ev) => events.push({ to: [...userIds], ev }),
      appendSystem: async () => undefined,
      revokeMember: async () => undefined,
      eraseTeam: async () => undefined,
    });
    const admin = actor({ user_id: "usr_admin" });
    const enTeam = await team.createTeam(admin, "Alpha", 0);
    expect(enTeam.language).toBe("en");
    const zhTeam = await team.createTeam(admin, "中文队", 8, "zh-CN");
    expect(zhTeam.language).toBe("zh-CN");

    await team.addMember(enTeam.team_id, { user_id: "usr_b", display_name: "B" });
    events.length = 0;
    await team.reportAgentStatus({
      team_id: enTeam.team_id,
      agent_type: "manager",
      owner_id: "usr_admin",
      status: "running",
      error: "secret-detail",
      next_wake_at: "2026-05-01 10:00:00",
    });
    expect(team.getManagerStatus(enTeam.team_id)).toBe("running");
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      to: ["usr_admin"],
      ev: {
        type: "agent.changed",
        team_id: enTeam.team_id,
        agent_type: "manager",
        user_id: "usr_admin",
        status: "running",
        error: "secret-detail",
        next_wake_at: "2026-05-01 10:00:00",
      },
    });
    expect(events[1]).toEqual({
      to: ["usr_b"],
      ev: {
        type: "agent.changed",
        team_id: enTeam.team_id,
        agent_type: "manager",
        user_id: "usr_admin",
        status: "running",
      },
    });
  });
});
