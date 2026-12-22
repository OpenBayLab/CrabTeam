import { afterEach, describe, expect, it } from "vitest";
import { createServices } from "../bootstrap.js";
import type { PlanBody, Todo } from "../shared/schemas/index.js";
import { createStore } from "../store/index.js";
import type { Actor } from "../project/index.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

const admin: Actor = { user_id: "usr_admin", display_name: "管理员", is_admin: true, team_id: "tm_one" };

function planBody(patch: Partial<PlanBody> = {}): PlanBody {
  return {
    name: "产品发布",
    description: "发布",
    final_deadline: Date.parse("2026-11-25T18:00:00.000Z"),
    required_deliverables: [{ id: "D1", name: "报告", description: "覆盖竞品并含对比" }],
    optional_deliverables: [],
    milestones: [
      { id: "M1", title: "调研", description: "", deadline: Date.parse("2026-11-05T18:00:00.000Z"), deliverable_ids: ["D1"], depends_on: [] },
      { id: "M2", title: "原型", description: "", deadline: Date.parse("2026-11-10T18:00:00.000Z"), deliverable_ids: [], depends_on: ["M1"] },
      { id: "M3", title: "数据", description: "", deadline: Date.parse("2026-11-12T18:00:00.000Z"), deliverable_ids: [], depends_on: ["M1"] },
    ],
    members: [{ member_id: admin.user_id, role: "评审", takes_tasks: true, notes: "" }],
    change_note: "",
    ...patch,
  };
}

function todo(id: string, milestoneId: string): Todo {
  return {
    id,
    milestone_id: milestoneId,
    assignee: admin.user_id,
    title: id,
    requirements: "完成",
    due_at: Date.parse("2026-11-05T12:00:00.000Z"),
    check_at: Date.parse("2026-11-05T12:00:00.000Z"),
    status: "open",
    files: [],
    history: [],
  };
}

async function setup() {
  const dir = await makeTempDir("plan-");
  dirs.push(dir);
  const services = createServices(createStore(dir), { now: () => 1_700_000_000_000 });
  const created = await services.project.createProject(admin, "发布", 8);
  return { ...services, projectId: created.project_id };
}

describe("planning", () => {
  it("拒绝有环、DDL 违约和未覆盖的必要交付物", async () => {
    const { planning, projectId } = await setup();
    const cycle = planBody();
    cycle.milestones[0].depends_on = ["M2"];
    await expect(planning.submitDraft(admin, projectId, cycle)).rejects.toMatchObject({ message: "milestone 依赖存在环" });

    const late = planBody();
    late.milestones[0].deadline = Date.parse("2026-11-26T18:00:00.000Z");
    await expect(planning.submitDraft(admin, projectId, late)).rejects.toMatchObject({ message: "milestone DDL 晚于最终 DDL" });

    const early = planBody();
    early.milestones[1].deadline = Date.parse("2026-11-01T18:00:00.000Z");
    await expect(planning.submitDraft(admin, projectId, early)).rejects.toMatchObject({ message: "milestone DDL 早于依赖" });

    const uncovered = planBody();
    uncovered.milestones[0].deliverable_ids = [];
    await expect(planning.submitDraft(admin, projectId, uncovered)).rejects.toMatchObject({ message: "必要交付物未覆盖" });
  });

  it("确认生成递增的正式版本，推进表冲突、保留 TODO、原地修改，全部完成后待验收", async () => {
    const { planning, message, project, projectId } = await setup();
    const first = await planning.submitDraft(admin, projectId, planBody());
    const stale = await planning.submitDraft(admin, projectId, planBody({ change_note: "改了说明" }));
    const v1 = await planning.confirmDraft(admin, projectId, first.draft_id);
    expect(v1.version).toBe(1);
    await expect(planning.confirmDraft(admin, projectId, stale.draft_id)).rejects.toMatchObject({ message: "计划书草稿已过期" });
    expect((await project.listFor(admin))[0].project.status).toBe("进行中");
    const v2 = await planning.confirmDraft(admin, projectId, (await planning.submitDraft(admin, projectId, planBody({ change_note: "v2" }))).draft_id);
    expect(v2.version).toBe(2);

    const states = { M1: "active" as const, M2: "pending" as const, M3: "pending" as const };
    await expect(planning.putProgress(admin, projectId, {
      base_version: 0,
      trigger: "new_plan",
      milestone_states: states,
      todos: [],
    })).rejects.toMatchObject({ message: "可启动 milestone 没有 TODO" });
    const progress = await planning.putProgress(admin, projectId, {
      base_version: "0",
      project_id: projectId,
      trigger: "new_plan",
      milestone_states: states,
      todos: [{
        id: "T1",
        milestone_id: "M1",
        assignee: admin.user_id,
        title: "T1",
        due_at: Date.parse("2026-11-05T12:00:00.000Z"),
        status: "open",
        note: "多余字段",
        files: [{ file_id: "f_1", name: "a.txt" }],
      }],
    });
    const kept = progress.todos[0];
    expect(progress.version).toBe(1);
    expect(kept.files).toEqual(["f_1"]);
    expect(kept.requirements).toBe("");
    expect(kept.check_at).toBe(kept.due_at);
    expect(kept.history).toEqual([]);
    expect(progress).not.toHaveProperty("basis_states");
    await expect(planning.putProgress(admin, projectId, {
      base_version: 0,
      trigger: "new_plan",
      milestone_states: states,
      todos: [kept],
    })).rejects.toMatchObject({ code: "version_conflict" });

    const changed = { ...kept, title: "被改掉" };
    await expect(planning.putProgress(admin, projectId, {
      base_version: 1,
      trigger: "milestone_done",
      milestone_states: { M1: "done", M2: "active", M3: "active" },
      todos: [changed, todo("T2", "M2"), todo("T3", "M3")],
    })).rejects.toMatchObject({ message: "已有 TODO 被修改" });

    const next = await planning.putProgress(admin, projectId, {
      base_version: 1,
      trigger: "milestone_done",
      milestone_states: { M1: "done", M2: "active", M3: "active" },
      todos: [kept, todo("T2", "M2"), todo("T3", "M3")],
    });
    expect(next.version).toBe(2);
    expect(next.todos[0]).toEqual(kept);

    const patched = await planning.patchTodo(admin, projectId, "T1", { status: "done", note: "汇报完成" });
    expect(patched.history).toEqual([{
      at: 1_700_000_000_000,
      by: "manager",
      action: "done",
      note: "汇报完成",
    }]);
    const view = await planning.get(admin, projectId);
    expect(view.progress?.version).toBe(2);
    expect(view.manager_dms).toEqual([{
      member_id: admin.user_id,
      conversation_id: (await project.listConversations(projectId)).find((item) => item.type === "manager_dm")?.conversation_id,
    }]);

    await planning.setMilestoneStatus(admin, projectId, "M2", "done");
    await planning.setMilestoneStatus(admin, projectId, "M3", "done");
    const done = await planning.setMilestoneStatus(admin, projectId, "M1", "done");
    expect(done.version).toBe(2);
    expect((await project.listFor(admin))[0].project.status).toBe("待验收");
    const conversations = await project.listConversations(projectId);
    const dm = conversations.find((item) => item.type === "manager_dm");
    const group = conversations.find((item) => item.type === "group");
    const dmMessages = await message.list(admin, dm!.conversation_id, 0, 20);
    const groupMessages = await message.list(admin, group!.conversation_id, 0, 20);
    expect(dmMessages.some((item) => item.kind === "plan_confirm")).toBe(true);
    expect(groupMessages.some((item) => item.text === "计划书 v1 已生效，项目正式启动")).toBe(true);
    expect(dmMessages.some((item) => item.text === "全部 milestone 已完成，请管理员验收")).toBe(true);
  });

  it("任务书版本按实质变更递增，支持标题要求修改、按人回执与手动重生成", async () => {
    const { planning, project, projectId } = await setup();
    await project.addMember(projectId, { user_id: "usr_b", display_name: "成员B" });
    const member: Actor = { user_id: "usr_b", display_name: "成员B", is_admin: false, team_id: "tm_one" };

    const draft = await planning.submitDraft(admin, projectId, planBody({
      members: [
        { member_id: admin.user_id, role: "评审", takes_tasks: true, notes: "" },
        { member_id: member.user_id, role: "执行", takes_tasks: true, notes: "" },
      ],
    }));
    await planning.confirmDraft(admin, projectId, draft.draft_id);

    await planning.putProgress(admin, projectId, {
      base_version: 0,
      trigger: "new_plan",
      milestone_states: { M1: "active", M2: "pending", M3: "pending" },
      todos: [
        { ...todo("T1", "M1"), assignee: member.user_id, title: "初版任务", requirements: "初版要求" },
        { ...todo("T2", "M1"), assignee: admin.user_id, title: "管理员任务", requirements: "审核框架" },
      ],
    });

    const memberPending1 = await planning.pendingBriefs(projectId, member.user_id);
    expect(memberPending1).toMatchObject([{ todo_id: "T1", rev: 1, reason: "assigned", title: "初版任务", requirements: "初版要求" }]);
    const adminPending1 = await planning.pendingBriefs(projectId, admin.user_id);
    expect(adminPending1).toMatchObject([{ todo_id: "T2", rev: 1, reason: "assigned", title: "管理员任务" }]);

    await planning.ackBriefs(projectId, member.user_id, { T1: 1 });
    expect(await planning.pendingBriefs(projectId, member.user_id)).toEqual([]);
    expect(await planning.pendingBriefs(projectId, admin.user_id)).toHaveLength(1);

    await planning.patchTodo(admin, projectId, "T1", { check_at: Date.parse("2026-11-05T15:00:00.000Z") });
    expect(await planning.pendingBriefs(projectId, member.user_id)).toEqual([]);

    const edited = await planning.patchTodo(admin, projectId, "T1", { title: "二版任务", requirements: "增加基准对比" });
    expect(edited.title).toBe("二版任务");
    expect(edited.requirements).toBe("增加基准对比");
    const memberPending2 = await planning.pendingBriefs(projectId, member.user_id);
    expect(memberPending2).toMatchObject([{ todo_id: "T1", rev: 2, reason: "updated", title: "二版任务", requirements: "增加基准对比" }]);
    await planning.ackBriefs(projectId, member.user_id, { T1: 2 });

    await planning.patchTodo(admin, projectId, "T1", { status: "submitted" });
    expect(await planning.pendingBriefs(projectId, member.user_id)).toEqual([]);

    await planning.patchTodo(admin, projectId, "T1", { status: "rejected", note: "缺少消融实验" });
    expect(await planning.pendingBriefs(projectId, member.user_id)).toMatchObject([{ todo_id: "T1", rev: 3, reason: "rejected" }]);
    await planning.ackBriefs(projectId, member.user_id, { T1: 3 });

    await expect(planning.requestBrief(member, projectId, "T1")).rejects.toMatchObject({ message: "avatar 未开启" });
    await project.setAgentEnabled(member, projectId, true);
    const manual = await planning.requestBrief(member, projectId, "T1");
    expect(manual).toEqual({ todo_id: "T1", rev: 4 });
    expect(await planning.pendingBriefs(projectId, member.user_id)).toMatchObject([{ todo_id: "T1", rev: 4, reason: "manual" }]);

    await expect(planning.requestBrief(member, projectId, "T2")).rejects.toMatchObject({ code: "forbidden" });

    await planning.patchTodo(admin, projectId, "T1", { assignee: admin.user_id });
    expect(await planning.pendingBriefs(projectId, member.user_id)).toEqual([]);
    const adminPendingAfterReassign = await planning.pendingBriefs(projectId, admin.user_id);
    expect(adminPendingAfterReassign.find((item) => item.todo_id === "T1")).toMatchObject({ todo_id: "T1", rev: 5, reason: "assigned" });

    await project.setAgentEnabled(admin, projectId, true);
    await planning.patchTodo(admin, projectId, "T1", { status: "done", note: "验收通过" });
    await expect(planning.requestBrief(admin, projectId, "T1")).rejects.toMatchObject({ message: "当前 TODO 状态无需生成任务书" });

    await expect(planning.patchTodo(admin, projectId, "T2", { requirements: "约".repeat(201) })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(planning.patchTodo(admin, projectId, "T2", { requirements: "r".repeat(401) })).rejects.toMatchObject({ code: "invalid_request" });
    const bounded = await planning.patchTodo(admin, projectId, "T2", { requirements: "约".repeat(200) });
    expect(bounded.requirements.length).toBe(200);
    await expect(planning.submitDraft(admin, projectId, planBody({
      required_deliverables: [{ id: "D1", name: "报告", description: "详".repeat(201) }],
    }))).rejects.toMatchObject({ code: "invalid_request" });
    await expect(planning.submitDraft(admin, projectId, planBody({
      optional_deliverables: [{ id: "D2", name: "附录", description: "d".repeat(401) }],
    }))).rejects.toMatchObject({ code: "invalid_request" });
    const okDraft = await planning.submitDraft(admin, projectId, planBody({
      required_deliverables: [{ id: "D1", name: "报告", description: "详".repeat(200) }],
    }));
    expect(okDraft.required_deliverables[0].description.length).toBe(200);
    await planning.setMilestoneStatus(admin, projectId, "M1", "done");
    await expect(planning.putProgress(admin, projectId, {
      base_version: 1,
      trigger: "milestone_done",
      milestone_states: { M1: "done", M2: "active", M3: "pending" },
      todos: [
        ...(await planning.get(admin, projectId)).progress!.todos,
        { ...todo("T3", "M2"), assignee: member.user_id, title: "过长需求", requirements: "约".repeat(201) },
      ],
    })).rejects.toMatchObject({ code: "invalid_request" });
  });
});
