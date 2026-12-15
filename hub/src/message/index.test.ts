import { afterEach, describe, expect, it } from "vitest";
import { createServices } from "../bootstrap.js";
import type { Conversation, PlanBody, Todo } from "../shared/schemas/index.js";
import { createStore } from "../store/index.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";
import { selfAvatarConversation, type Actor } from "../team/index.js";
import { createMessage } from "./index.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

const conv: Conversation = {
  conversation_id: "tm_aabbccddeeff.abcd1234",
  team_id: "tm_aabbccddeeff",
  type: "group",
  participants: [
    { kind: "member", member_id: "usr_a" },
    { kind: "manager", member_id: null },
  ],
  readonly_viewers: [],
  closed: false,
};

const actor: Actor = { user_id: "usr_a", display_name: "管理员", is_admin: true, team_id: null };

describe("message", () => {
  it("seq 连续递增，since_seq 只返回之后的消息", async () => {
    const dir = await makeTempDir("msg-");
    dirs.push(dir);
    const message = createMessage(createStore(dir), {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      getConversation: async () => conv,
      listConversations: async () => [conv],
      ensureAdmin: async () => undefined,
    });
    const first = await message.append(actor, conv.conversation_id, { text: "一" });
    const second = await message.append(actor, conv.conversation_id, { text: "二" });
    const third = await message.append(actor, conv.conversation_id, { text: "三" });
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    const rest = await message.list(actor, conv.conversation_id, 1, 10);
    expect(rest.map((item) => item.text)).toEqual(["二", "三"]);
    expect(await message.lastSeq(conv.conversation_id)).toBe(3);
  });

  it("待投递判定逐条命中，manager 发送不算，ack 只前进", async () => {
    const dir = await makeTempDir("pending-");
    dirs.push(dir);
    const dm: Conversation = {
      ...conv,
      conversation_id: "tm_aabbccddeeff.dm000001",
      type: "manager_dm",
    };
    const member: Actor = { user_id: "usr_b", display_name: "B", is_admin: false, team_id: conv.team_id };
    const message = createMessage(createStore(dir), {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      getConversation: async (id) => (id === dm.conversation_id ? dm : conv),
      listConversations: async () => [conv, dm],
      ensureAdmin: async (who) => {
        if (!who.is_admin) throw Object.assign(new Error("无权操作"), { code: "forbidden" });
      },
    });
    await message.append(actor, conv.conversation_id, { text: "普通" });
    const mentioned = await message.append(actor, conv.conversation_id, { text: "@manager 看一下", mentions: ["manager"] });
    const system = await message.appendSystem(conv.conversation_id, "B 已加入 team");
    const direct = await message.append(actor, dm.conversation_id, { text: "私聊" });
    await message.append(actor, conv.conversation_id, { text: "经理回复", as: "manager" });
    await expect(message.append(member, conv.conversation_id, { text: "不行", as: "manager" })).rejects.toMatchObject({ code: "forbidden" });

    expect((await message.pending(conv.team_id)).map((item) => item.text)).toEqual(["私聊", "@manager 看一下", "B 已加入 team"]);
    await message.ack(conv.team_id, {
      delivered: { [conv.conversation_id]: mentioned.seq, [dm.conversation_id]: direct.seq },
      last_time_wake_at: Date.parse("2026-01-01T00:00:00.000Z"),
    });
    expect((await message.pending(conv.team_id)).map((item) => item.text)).toEqual(["B 已加入 team"]);
    await message.ack(conv.team_id, { delivered: { [conv.conversation_id]: system.seq - 1 } });
    expect((await message.pending(conv.team_id)).map((item) => item.text)).toEqual(["B 已加入 team"]);
    await message.ack(conv.team_id, { delivered: { [conv.conversation_id]: system.seq } });
    expect(await message.pending(conv.team_id)).toEqual([]);
  });

  it("manager 离线时每次 @ 都追加提示", async () => {
    const dir = await makeTempDir("offline-");
    dirs.push(dir);
    let online = false;
    const message = createMessage(createStore(dir), {
      now: () => 1_700_000_000_000,
      publish: () => undefined,
      getConversation: async () => conv,
      listConversations: async () => [conv],
      ensureAdmin: async () => undefined,
      adminOf: async () => actor.user_id,
      isOnline: () => online,
    });
    const hint = "manager 当前离线，上线后处理";
    const texts = async () => (await message.list(actor, conv.conversation_id, 0, 20)).map((item) => item.text);
    await message.append(actor, conv.conversation_id, { text: "一", mentions: ["manager"] });
    await message.append(actor, conv.conversation_id, { text: "二", mentions: ["manager"] });
    expect((await texts()).filter((item) => item === hint)).toEqual([hint, hint]);
    const stored = (await message.list(actor, conv.conversation_id, 0, 20)).find((item) => item.text === hint);
    expect(stored?.kind).toBe("system");
    expect(stored?.wake_manager).toBeUndefined();
    expect((await message.pending(conv.team_id)).map((item) => item.text)).toEqual(["一", "二"]);
    online = true;
    await message.append(actor, conv.conversation_id, { text: "三", mentions: ["manager"] });
    expect((await texts()).filter((item) => item === hint)).toEqual([hint, hint]);
    online = false;
    await message.append(actor, conv.conversation_id, { text: "四", mentions: ["manager"] });
    expect((await texts()).filter((item) => item === hint)).toEqual([hint, hint, hint]);
  });

  it("带文件且 @manager 时，恰好一个 open 或 rejected TODO 才改为 submitted", async () => {
    const dir = await makeTempDir("submit-");
    dirs.push(dir);
    const { team, message, project, files } = createServices(createStore(dir), { now: () => 1_700_000_000_000 });
    const owner: Actor = { user_id: "usr_admin", display_name: "管理员", is_admin: true, team_id: null };
    const created = await team.createTeam(owner, "发布", 8);
    const sender: Actor = { user_id: "usr_b", display_name: "B", is_admin: false, team_id: created.team_id };
    await team.addMember(created.team_id, { user_id: sender.user_id, display_name: "B" });
    const body: PlanBody = {
      name: "产品发布",
      description: "发布",
      final_deadline: Date.parse("2026-11-25T18:00:00.000Z"),
      required_deliverables: [{ id: "D1", name: "报告", description: "" }],
      optional_deliverables: [],
      milestones: [
        { id: "M1", title: "调研", description: "", deadline: Date.parse("2026-11-05T18:00:00.000Z"), deliverable_ids: ["D1"], depends_on: [] },
        { id: "M2", title: "原型", description: "", deadline: Date.parse("2026-11-10T18:00:00.000Z"), deliverable_ids: [], depends_on: ["M1"] },
      ],
      members: [
        { member_id: owner.user_id, role: "评审", takes_tasks: true, notes: "" },
        { member_id: sender.user_id, role: "成员", takes_tasks: true, notes: "" },
      ],
      change_note: "",
    };
    const draft = await project.submitDraft(owner, created.team_id, body);
    await project.confirmDraft(owner, created.team_id, draft.draft_id);
    const todo = (id: string, status: Todo["status"] = "open"): Todo => ({
      id,
      milestone_id: "M1",
      assignee: sender.user_id,
      title: id,
      requirements: "完成",
      due_at: Date.parse("2026-11-05T12:00:00.000Z"),
      check_at: Date.parse("2026-11-05T12:00:00.000Z"),
      status,
      files: [],
      history: [],
    });
    const states = { M1: "active" as const, M2: "pending" as const };
    await project.putProgress(owner, created.team_id, {
      base_version: 0,
      trigger: "new_plan",
      milestone_states: states,
      todos: [todo("T1"), todo("T2")],
    });
    const groupId = (await team.listFor(sender))[0].conversations.find((item) => item.type === "group")?.conversation_id ?? "";
    const upload = () => files.save(sender, groupId, "a.md", [Buffer.from("a")]);
    const statusOf = async () => (await project.get(sender, created.team_id)).progress?.todos.map((item) => item.status);
    const first = await upload();
    await message.append(sender, groupId, { text: "文件", file_ids: [first.file_id] });
    expect(await statusOf()).toEqual(["open", "open"]);
    const second = await upload();
    await message.append(sender, groupId, { text: "@manager 文件", mentions: ["manager"], file_ids: [second.file_id] });
    expect(await statusOf()).toEqual(["open", "open"]);
    await project.patchTodo(owner, created.team_id, "T2", { status: "cancelled" });
    const third = await upload();
    await message.append(sender, groupId, { text: "@manager 再交", mentions: ["manager"], file_ids: [third.file_id] });
    const todos = (await project.get(sender, created.team_id)).progress?.todos ?? [];
    expect(todos.find((item) => item.id === "T1")).toMatchObject({ status: "submitted", files: [third.file_id] });
    expect(todos.find((item) => item.id === "T2")?.status).toBe("cancelled");
  });

  it("卡片只能答一次，只读者不能答，答案进入待投递", async () => {
    const dir = await makeTempDir("card-");
    dirs.push(dir);
    const dm: Conversation = {
      ...conv,
      conversation_id: "tm_aabbccddeeff.dm000001",
      type: "manager_dm",
      readonly_viewers: ["usr_ro"],
    };
    const events: { type: string }[] = [];
    const message = createMessage(createStore(dir), {
      now: () => 1_700_000_000_000,
      publish: (_ids, event) => events.push(event),
      getConversation: async (id) => (id === dm.conversation_id ? dm : conv),
      listConversations: async () => [conv, dm],
      ensureAdmin: async () => undefined,
    });
    const payload = {
      questions: [
        { id: "q1", q: "时间", multi: false, options: ["月底", "中旬"] },
        { id: "q2", q: "范围", multi: true, options: ["甲", "乙"] },
      ],
    };
    await expect(message.append(actor, conv.conversation_id, { text: "", as: "manager", kind: "question_card", payload })).rejects.toMatchObject({ code: "forbidden" });
    const card = await message.append(actor, dm.conversation_id, { text: "", as: "manager", kind: "question_card", payload });
    expect(card).toMatchObject({ kind: "question_card", text: "时间" });
    const reader: Actor = { user_id: "usr_ro", display_name: "只读", is_admin: true, team_id: null };
    const answers = [
      { question_id: "q1", selected: ["月底"], other: null },
      { question_id: "q2", selected: ["甲"], other: "补充" },
    ];
    await expect(message.answerCard(reader, dm.conversation_id, card.message_id, answers)).rejects.toMatchObject({ code: "forbidden" });
    await expect(message.answerCard(actor, dm.conversation_id, card.message_id, [
      { question_id: "q1", selected: ["月底", "中旬"], other: null },
      { question_id: "q2", selected: ["甲"], other: null },
    ])).rejects.toMatchObject({ code: "invalid_request" });
    const answer = await message.answerCard(actor, dm.conversation_id, card.message_id, answers);
    expect(answer).toMatchObject({ kind: "answer", text: "时间：月底\n范围：甲、补充" });
    expect((await message.pending(conv.team_id)).map((item) => item.message_id)).toContain(answer.message_id);
    await expect(message.answerCard(actor, dm.conversation_id, card.message_id, answers)).rejects.toMatchObject({ code: "card_answered" });
    expect(events.some((item) => item.type === "card.answered")).toBe(true);
    expect(await message.openCards(dm.conversation_id)).toBe(0);
  });

  it("主人离线时返回 avatar 不可用，avatar_dm 不进待投递，manager_avatar 进", async () => {
    const dir = await makeTempDir("avatar-msg-");
    dirs.push(dir);
    const { team, message, event } = createServices(createStore(dir), { now: () => 1_700_000_000_000 });
    const admin: Actor = { user_id: "usr_admin", display_name: "管理员", is_admin: true, team_id: null };
    const created = await team.createTeam(admin, "发布", 8);
    const owner: Actor = { user_id: "usr_b", display_name: "B", is_admin: false, team_id: created.team_id };
    const asker: Actor = { user_id: "usr_c", display_name: "C", is_admin: false, team_id: created.team_id };
    await team.addMember(created.team_id, { user_id: owner.user_id, display_name: "B" });
    await team.addMember(created.team_id, { user_id: asker.user_id, display_name: "C" });
    await team.setAgentEnabled(owner, created.team_id, true);
    const avatarDm = await team.openConversation(asker, created.team_id, { type: "avatar_dm", peer: owner.user_id });
    const managerAvatar = await team.openConversation(admin, created.team_id, { type: "manager_avatar", peer: owner.user_id });

    const self = selfAvatarConversation(await team.listConversations(created.team_id), owner.user_id);
    expect(self?.readonly_viewers).toEqual([]);
    const hello = await message.append(owner, self!.conversation_id, { text: "自己说" });
    expect(hello.avatar_available).toBe(true);
    expect((await message.list(owner, self!.conversation_id, 0, 20)).map((item) => item.text)).toEqual(["自己说"]);
    const asked = await message.append(admin, managerAvatar.conversation_id, { text: "进度如何", as: "manager" });
    expect(asked.avatar_available).toBe(false);
    const direct = await message.append(asker, avatarDm.conversation_id, { text: "做到哪了" });
    expect(direct.avatar_available).toBe(false);
    const offlineTexts = (await message.list(asker, avatarDm.conversation_id, 0, 20)).map((item) => item.text);
    expect(offlineTexts).toContain("avatar 不可用 · B离线");
    const pendingOffline = (await message.pending(created.team_id)).map((item) => item.text);
    expect(pendingOffline).toContain("avatar 不可用 · B离线");
    expect(pendingOffline).not.toContain("做到哪了");
    expect(pendingOffline).not.toContain("进度如何");
    expect(pendingOffline).not.toContain("自己说");

    await event.poll(owner.user_id, null, 0);
    const online = await message.append(admin, managerAvatar.conversation_id, { text: "再问一次", as: "manager" });
    expect(online.avatar_available).toBe(true);
    const reply = await message.append(owner, managerAvatar.conversation_id, { text: "写到一半", as: "avatar" });
    expect(reply.sender).toEqual({ kind: "avatar", member_id: owner.user_id });
    const pending = (await message.pending(created.team_id)).map((item) => item.text);
    expect(pending).toContain("写到一半");
    expect(pending).not.toContain("做到哪了");
    const seenByOwner = (await message.list(owner, managerAvatar.conversation_id, 0, 20)).map((item) => item.text);
    expect(seenByOwner).toContain("写到一半");

    const okZh = await message.append(admin, created.team_id + "." + (await team.listConversations(created.team_id)).find((c) => c.type === "group")!.conversation_id.split(".")[1], {
      text: "测".repeat(400),
      as: "manager",
    });
    expect(okZh.text.length).toBe(400);
    const groupConv = (await team.listConversations(created.team_id)).find((c) => c.type === "group")!;
    await expect(message.append(admin, groupConv.conversation_id, {
      text: "测".repeat(401),
      as: "manager",
    })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(message.append(admin, groupConv.conversation_id, {
      text: "a".repeat(801),
      as: "manager",
    })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(message.append(owner, avatarDm.conversation_id, {
      text: "测".repeat(401),
      as: "avatar",
    })).rejects.toMatchObject({ code: "invalid_request" });
    const longAgentToAgent = await message.append(owner, managerAvatar.conversation_id, {
      text: "测".repeat(450),
      as: "avatar",
    });
    expect(longAgentToAgent.text.length).toBe(450);
    const longHuman = await message.append(owner, groupConv.conversation_id, {
      text: "测".repeat(500),
    });
    expect(longHuman.text.length).toBe(500);
  });
});
