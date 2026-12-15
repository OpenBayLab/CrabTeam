import { randomBytes } from "node:crypto";
import { Errors } from "../shared/errors.js";
import { textUnits } from "../shared/text-units.js";
import {
  BriefsFileSchema,
  DraftSchema,
  PatchTodoRequestSchema,
  PlanBodySchema,
  PlanSchema,
  ProgressSchema,
  PutProgressRequestSchema,
  TEAM_ACCEPTING,
  TEAM_ACTIVE,
  TEAM_DISCUSSING,
  type BriefsFile,
  type Conversation,
  type DraftFile,
  type PlanBody,
  type PlanConfirmPayload,
  type PlanFile,
  type ProgressFile,
  type TeamFile,
  type Todo,
  type TodoBriefReason,
} from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";
import type { Actor } from "../team/index.js";

const MAX_REQUIREMENTS_UNITS = 400;
const DELIVERABLE_DESC_LIMIT_MSG = "计划书交付物 description 过长（上限约 200 中文字 / 400 英文字符）；请仅保留管理员已确认的具体要求与验收口径，删去未约定的脑补细则后重试 (Deliverable description exceeds the 200-CJK / 400-char limit; keep only admin-confirmed requirements and acceptance criteria).";
const REQUIREMENTS_LIMIT_MSG = "TODO requirements 过长（上限约 200 中文字 / 400 英文字符）；请严守零脑补原则，删去擅自拆解的执行步骤与未约定的细则，仅保留管理员已确认的硬约束与关联 /crabteam-public/ 文件路径后重试 (TODO requirements exceeds the 200-CJK / 400-char limit; keep only admin-confirmed hard constraints and /crabteam-public/ file paths, removing invented steps or unapproved details).";

export interface ProjectView {
  team_id: string;
  name: string;
  status: string;
  members: TeamFile["members"];
  manager_dms: { member_id: string; conversation_id: string }[];
  plan: PlanFile | null;
  progress: ProgressFile | null;
}

export interface PendingBrief {
  type: "todo_brief";
  todo_id: string;
  rev: number;
  reason: TodoBriefReason;
  milestone_id: string;
  title: string;
  requirements: string;
  status: "open" | "rejected";
  due_at: number;
  at: number;
}

function canonTodo(todo: Todo): string {
  return JSON.stringify({
    id: todo.id,
    milestone_id: todo.milestone_id,
    assignee: todo.assignee,
    title: todo.title,
    requirements: todo.requirements,
    due_at: todo.due_at,
    check_at: todo.check_at,
    status: todo.status,
    files: todo.files,
    history: todo.history.map((item) => ({ at: item.at, by: item.by, action: item.action, note: item.note })),
  });
}

export function assertPlanRules(body: PlanBody, memberIds: Set<string>): void {
  const milestones = body.milestones;
  if (new Set(milestones.map((item) => item.id)).size !== milestones.length) {
    throw Errors.invalidRequest("milestone id 重复");
  }
  const byId = new Map(milestones.map((item) => [item.id, item]));
  const color = new Map<string, number>();
  const visit = (id: string): void => {
    const state = color.get(id) ?? 0;
    if (state === 1) throw Errors.invalidRequest("milestone 依赖存在环");
    if (state === 2) return;
    color.set(id, 1);
    const current = byId.get(id);
    if (!current) throw Errors.invalidRequest("依赖的 milestone 不存在");
    for (const dep of current.depends_on) {
      if (!byId.has(dep)) throw Errors.invalidRequest("依赖的 milestone 不存在");
      visit(dep);
    }
    color.set(id, 2);
  };
  for (const id of byId.keys()) visit(id);

  const finalAt = body.final_deadline;
  for (const item of milestones) {
    const at = item.deadline;
    if (at > finalAt) throw Errors.invalidRequest("milestone DDL 晚于最终 DDL");
    for (const dep of item.depends_on) {
      const parent = byId.get(dep);
      if (parent && at < parent.deadline) {
        throw Errors.invalidRequest("milestone DDL 早于依赖");
      }
    }
  }

  const deliverables = [...body.required_deliverables, ...body.optional_deliverables];
  if (new Set(deliverables.map((item) => item.id)).size !== deliverables.length) {
    throw Errors.invalidRequest("交付物 id 重复");
  }
  for (const item of deliverables) {
    if (textUnits(item.description) > MAX_REQUIREMENTS_UNITS) {
      throw Errors.invalidRequest(DELIVERABLE_DESC_LIMIT_MSG);
    }
  }
  const known = new Set(deliverables.map((item) => item.id));
  const covered = new Set<string>();
  for (const item of milestones) {
    for (const id of item.deliverable_ids) {
      if (!known.has(id)) throw Errors.invalidRequest("milestone 引用了不存在的交付物");
      covered.add(id);
    }
  }
  if (body.required_deliverables.some((item) => !covered.has(item.id))) {
    throw Errors.invalidRequest("必要交付物未覆盖");
  }

  if (new Set(body.members.map((item) => item.member_id)).size !== body.members.length) {
    throw Errors.invalidRequest("计划书成员重复");
  }
  if (body.members.some((item) => !memberIds.has(item.member_id))) {
    throw Errors.invalidRequest("计划书成员不是当前成员");
  }
}

function assertProgress(plan: PlanFile, current: ProgressFile | null, input: {
  milestone_states: ProgressFile["milestone_states"];
  todos: Todo[];
}, memberIds: Set<string>): void {
  const ids = plan.milestones.map((item) => item.id);
  const states = input.milestone_states;
  if (Object.keys(states).length !== ids.length || ids.some((id) => !states[id])) {
    throw Errors.invalidRequest("milestone 状态与计划书不一致");
  }
  if (new Set(input.todos.map((item) => item.id)).size !== input.todos.length) {
    throw Errors.invalidRequest("TODO id 重复");
  }
  const incoming = new Map(input.todos.map((item) => [item.id, item]));
  for (const old of current?.todos ?? []) {
    const found = incoming.get(old.id);
    if (!found || canonTodo(found) !== canonTodo(old)) throw Errors.invalidRequest("已有 TODO 被修改");
  }
  const oldIds = new Set((current?.todos ?? []).map((item) => item.id));
  const milestones = new Map(plan.milestones.map((item) => [item.id, item]));
  for (const todo of input.todos) {
    const milestone = milestones.get(todo.milestone_id);
    if (!milestone) throw Errors.invalidRequest("TODO 的 milestone 不存在");
    if (todo.due_at > milestone.deadline) {
      throw Errors.invalidRequest("TODO 截止时间晚于 milestone DDL");
    }
    if (!oldIds.has(todo.id) && todo.status !== "done" && todo.status !== "cancelled" && !memberIds.has(todo.assignee)) {
      throw Errors.invalidRequest("TODO 负责人不是当前成员");
    }
    if (!oldIds.has(todo.id) && textUnits(todo.requirements) > MAX_REQUIREMENTS_UNITS) {
      throw Errors.invalidRequest(REQUIREMENTS_LIMIT_MSG);
    }
  }
  const occupied = new Set((current?.todos ?? []).map((item) => item.milestone_id));
  for (const milestone of plan.milestones) {
    const state = states[milestone.id];
    if (state === "done" || state === "missed") continue;
    if (!milestone.depends_on.every((id) => states[id] === "done")) continue;
    if (occupied.has(milestone.id)) continue;
    if (!input.todos.some((item) => item.milestone_id === milestone.id)) {
      throw Errors.invalidRequest("可启动 milestone 没有 TODO");
    }
  }
}

function adminConversation(team: TeamFile, conversations: Conversation[]): Conversation | null {
  const admin = team.members.find((item) => item.is_admin);
  if (!admin) return null;
  return conversations.find((item) => item.type === "manager_dm"
    && item.participants.some((part) => part.member_id === admin.user_id)) ?? null;
}

function managerDms(conversations: Conversation[]): ProjectView["manager_dms"] {
  const out: ProjectView["manager_dms"] = [];
  for (const item of conversations) {
    if (item.type !== "manager_dm" || item.closed) continue;
    const memberId = item.participants.find((part) => part.kind === "member")?.member_id;
    if (!memberId) continue;
    out.push({ member_id: memberId, conversation_id: item.conversation_id });
  }
  return out;
}

export function createProject(store: Store, deps: {
  now?: () => number;
  publish: (userIds: string[], event: { type: string; team_id: string }) => void;
  listFor: (actor: Actor) => Promise<{ team: TeamFile; conversations: Conversation[] }[]>;
  setStatus: (teamId: string, status: TeamFile["status"]) => Promise<void>;
  assertAdmin: (actor: Actor, teamId: string) => Promise<TeamFile>;
  getTeam: (teamId: string) => Promise<TeamFile | null>;
  listConversations: (teamId: string) => Promise<Conversation[]>;
  appendSystem: (conversationId: string, text: string) => Promise<unknown>;
  appendPlanConfirm: (conversationId: string, payload: PlanConfirmPayload) => Promise<unknown>;
}) {
  const now = deps.now ?? (() => Date.now());

  async function versionNumbers(rel: string): Promise<number[]> {
    const found: number[] = [];
    for (const name of await store.listDir(rel)) {
      const match = /^v(\d+)\.json$/.exec(name);
      if (match) found.push(Number(match[1]));
    }
    return found;
  }

  async function latestPlan(teamId: string): Promise<PlanFile | null> {
    const versions = await versionNumbers(`teams/${teamId}/plan`);
    if (!versions.length) return null;
    const version = Math.max(...versions);
    return store.readJson(`teams/${teamId}/plan/v${version}.json`, PlanSchema);
  }

  async function latestProgress(teamId: string): Promise<ProgressFile | null> {
    const versions = await versionNumbers(`teams/${teamId}/progress`);
    if (!versions.length) return null;
    const version = Math.max(...versions);
    return store.readJson(`teams/${teamId}/progress/v${version}.json`, ProgressSchema);
  }

  async function readBriefs(teamId: string): Promise<BriefsFile> {
    const rel = `teams/${teamId}/briefs.json`;
    if (!(await store.exists(rel))) return { todos: {} };
    const loaded = await store.readJson(rel, BriefsFileSchema);
    return {
      todos: Object.fromEntries(Object.entries(loaded.todos).map(([id, state]) => [
        id,
        { ...state, delivered: { ...state.delivered } },
      ])),
    };
  }

  async function writeBriefs(teamId: string, briefs: BriefsFile): Promise<void> {
    await store.writeJson(`teams/${teamId}/briefs.json`, BriefsFileSchema.parse(briefs));
  }

  async function readDraft(teamId: string, draftId: string): Promise<DraftFile | null> {
    if (!/^dr_[0-9a-f]+$/.test(draftId)) return null;
    const rel = `teams/${teamId}/plan/drafts/${draftId}.json`;
    if (!(await store.exists(rel))) return null;
    return store.readJson(rel, DraftSchema);
  }

  function memberIds(team: TeamFile): string[] {
    return team.members.map((item) => item.user_id);
  }

  return {
    async progressCounts(teamId: string): Promise<{ done: number; total: number }> {
      const progress = await latestProgress(teamId);
      const todos = (progress?.todos ?? []).filter((item) => item.status !== "cancelled");
      return { done: todos.filter((item) => item.status === "done").length, total: todos.length };
    },

    async view(teamId: string): Promise<ProjectView> {
      const team = await deps.getTeam(teamId);
      if (!team) throw new Error("没有这个 team");
      const conversations = await deps.listConversations(teamId);
      return {
        team_id: team.team_id,
        name: team.name,
        status: team.status,
        members: team.members,
        manager_dms: managerDms(conversations),
        plan: await latestPlan(teamId),
        progress: await latestProgress(teamId),
      };
    },

    async get(actor: Actor, teamId: string): Promise<ProjectView> {
      const row = (await deps.listFor(actor)).find((item) => item.team.team_id === teamId);
      if (!row) throw Errors.notFound();
      return {
        team_id: row.team.team_id,
        name: row.team.name,
        status: row.team.status,
        members: row.team.members,
        manager_dms: managerDms(row.conversations),
        plan: await latestPlan(teamId),
        progress: await latestProgress(teamId),
      };
    },

    async getPlanVersion(actor: Actor, teamId: string, version: number): Promise<PlanFile | DraftFile> {
      const row = (await deps.listFor(actor)).find((item) => item.team.team_id === teamId);
      if (!row) throw Errors.notFound();
      const official = `teams/${teamId}/plan/v${version}.json`;
      if (await store.exists(official)) return store.readJson(official, PlanSchema);
      const drafts: DraftFile[] = [];
      for (const name of await store.listDir(`teams/${teamId}/plan/drafts`)) {
        if (!name.endsWith(".json")) continue;
        const draft = await store.readJson(`teams/${teamId}/plan/drafts/${name}`, DraftSchema);
        if (draft.version === version) drafts.push(draft);
      }
      drafts.sort((a, b) => b.created_at - a.created_at);
      if (!drafts[0]) throw Errors.notFound();
      return drafts[0];
    },

    async submitDraft(actor: Actor, teamId: string, input: unknown): Promise<DraftFile> {
      const team = await deps.assertAdmin(actor, teamId);
      const body = PlanBodySchema.parse(input);
      assertPlanRules(body, new Set(memberIds(team)));
      return store.withLock(`project:${teamId}`, async () => {
        const versions = await versionNumbers(`teams/${teamId}/plan`);
        const draft = DraftSchema.parse({
          ...body,
          draft_id: `dr_${randomBytes(4).toString("hex")}`,
          team_id: teamId,
          version: (versions.length ? Math.max(...versions) : 0) + 1,
          status: "draft",
          created_at: now(),
        });
        await store.writeJson(`teams/${teamId}/plan/drafts/${draft.draft_id}.json`, draft);
        const dm = adminConversation(team, await deps.listConversations(teamId));
        if (!dm) throw Errors.notFound();
        await deps.appendPlanConfirm(dm.conversation_id, {
          draft_id: draft.draft_id,
          version: draft.version,
          name: draft.name,
          final_deadline: draft.final_deadline,
          milestone_count: draft.milestones.length,
          deliverable_count: draft.required_deliverables.length,
          change_note: draft.change_note,
        });
        deps.publish(memberIds(team), { type: "project.changed", team_id: teamId });
        return draft;
      });
    },

    async confirmDraft(actor: Actor, teamId: string, draftId: string): Promise<PlanFile> {
      const team = await deps.assertAdmin(actor, teamId);
      return store.withLock(`project:${teamId}`, async () => {
        const draft = await readDraft(teamId, draftId);
        if (!draft) throw Errors.notFound();
        assertPlanRules(draft, new Set(memberIds(team)));
        const versions = await versionNumbers(`teams/${teamId}/plan`);
        const latest = versions.length ? Math.max(...versions) : 0;
        if (draft.version !== latest + 1) throw Errors.invalidRequest("计划书草稿已过期");
        const official = PlanSchema.parse({
          plan_id: `pl_${randomBytes(4).toString("hex")}`,
          team_id: teamId,
          version: draft.version,
          status: "official",
          name: draft.name,
          description: draft.description,
          final_deadline: draft.final_deadline,
          required_deliverables: draft.required_deliverables,
          optional_deliverables: draft.optional_deliverables,
          milestones: draft.milestones,
          members: draft.members,
          change_note: draft.change_note,
          confirmed_at: now(),
          confirmed_by: actor.user_id,
        });
        await store.writeJson(`teams/${teamId}/plan/v${official.version}.json`, official);
        const statusChanged = team.status !== TEAM_ACTIVE;
        if (statusChanged) await deps.setStatus(teamId, TEAM_ACTIVE);
        const group = (await deps.listConversations(teamId)).find((item) => item.type === "group");
        if (!group) throw Errors.notFound();
        const text = team.status === TEAM_DISCUSSING
          ? `计划书 v${official.version} 已生效，项目正式启动`
          : `计划书 v${official.version} 已生效`;
        await deps.appendSystem(group.conversation_id, text);
        const ids = memberIds(team);
        if (statusChanged) deps.publish(ids, { type: "team.changed", team_id: teamId });
        deps.publish(ids, { type: "project.changed", team_id: teamId });
        return official;
      });
    },

    async putProgress(actor: Actor, teamId: string, input: unknown): Promise<ProgressFile> {
      const team = await deps.assertAdmin(actor, teamId);
      const body = PutProgressRequestSchema.parse(input);
      return store.withLock(`project:${teamId}`, async () => {
        const plan = await latestPlan(teamId);
        if (!plan) throw Errors.invalidRequest("还没有正式计划书");
        const current = await latestProgress(teamId);
        if (body.base_version !== (current?.version ?? 0)) throw Errors.versionConflict();
        assertProgress(plan, current, body, new Set(memberIds(team)));
        const next = ProgressSchema.parse({
          table_id: `pt_${randomBytes(4).toString("hex")}`,
          team_id: teamId,
          version: (current?.version ?? 0) + 1,
          plan_version: plan.version,
          trigger: body.trigger,
          milestone_states: body.milestone_states,
          todos: body.todos,
        });
        await store.writeJson(`teams/${teamId}/progress/v${next.version}.json`, next);
        const oldIds = new Set((current?.todos ?? []).map((item) => item.id));
        const briefs = await readBriefs(teamId);
        let briefsChanged = false;
        const stamp = now();
        for (const todo of next.todos) {
          if (oldIds.has(todo.id)) continue;
          briefs.todos[todo.id] = {
            rev: 1,
            assignee: todo.assignee,
            reason: "assigned",
            updated_at: stamp,
            delivered: {},
          };
          briefsChanged = true;
        }
        if (briefsChanged) await writeBriefs(teamId, briefs);
        const group = (await deps.listConversations(teamId)).find((item) => item.type === "group");
        if (!group) throw Errors.notFound();
        await deps.appendSystem(group.conversation_id, `推进表已更新至 v${next.version}`);
        deps.publish(memberIds(team), { type: "project.changed", team_id: teamId });
        return next;
      });
    },

    async patchTodo(actor: Actor, teamId: string, todoId: string, input: unknown): Promise<Todo> {
      const team = await deps.assertAdmin(actor, teamId);
      const body = PatchTodoRequestSchema.parse(input);
      return store.withLock(`project:${teamId}`, async () => {
        const plan = await latestPlan(teamId);
        const current = await latestProgress(teamId);
        if (!plan || !current) throw Errors.notFound();
        const index = current.todos.findIndex((item) => item.id === todoId);
        if (index < 0) throw Errors.notFound();
        const prev = current.todos[index];
        const nextTodo: Todo = {
          ...prev,
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.requirements !== undefined ? { requirements: body.requirements } : {}),
          ...(body.check_at ? { check_at: body.check_at } : {}),
          ...(body.due_at ? { due_at: body.due_at } : {}),
          ...(body.assignee ? { assignee: body.assignee } : {}),
          ...(body.status ? { status: body.status } : {}),
          history: [...prev.history, {
            at: Math.floor(now() / 1000) * 1000,
            by: "manager",
            action: body.status ?? "update",
            note: body.note ?? "",
          }],
        };
        if (body.requirements !== undefined && textUnits(body.requirements) > MAX_REQUIREMENTS_UNITS) {
          throw Errors.invalidRequest(REQUIREMENTS_LIMIT_MSG);
        }
        const milestone = plan.milestones.find((item) => item.id === nextTodo.milestone_id);
        if (!milestone) throw Errors.invalidRequest("TODO 的 milestone 不存在");
        if (nextTodo.due_at > milestone.deadline) {
          throw Errors.invalidRequest("TODO 截止时间晚于 milestone DDL");
        }
        if (nextTodo.status !== "done" && nextTodo.status !== "cancelled" && !memberIds(team).includes(nextTodo.assignee)) {
          throw Errors.invalidRequest("TODO 负责人不是当前成员");
        }
        const next = ProgressSchema.parse({
          ...current,
          todos: current.todos.map((item, itemIndex) => (itemIndex === index ? nextTodo : item)),
        });
        await store.writeJson(`teams/${teamId}/progress/v${current.version}.json`, next);
        if (nextTodo.status === "open" || nextTodo.status === "rejected") {
          const reassigned = body.assignee !== undefined && body.assignee !== prev.assignee;
          const specChanged = (body.title !== undefined && body.title !== prev.title)
            || (body.requirements !== undefined && body.requirements !== prev.requirements)
            || (body.due_at !== undefined && body.due_at !== prev.due_at);
          const rejected = body.status === "rejected" && (prev.status !== "rejected" || Boolean(body.note?.trim()));
          const reopened = body.status === "open" && prev.status !== "open" && prev.status !== "rejected";
          if (reassigned || specChanged || rejected || reopened) {
            const briefs = await readBriefs(teamId);
            const oldState = briefs.todos[todoId];
            const reason: TodoBriefReason = rejected ? "rejected" : (reassigned || (reopened && oldState?.assignee !== nextTodo.assignee)) ? "assigned" : "updated";
            briefs.todos[todoId] = {
              rev: (oldState?.rev ?? 0) + 1,
              assignee: nextTodo.assignee,
              reason,
              updated_at: now(),
              delivered: oldState ? { ...oldState.delivered } : {},
            };
            await writeBriefs(teamId, briefs);
          }
        }
        deps.publish(memberIds(team), { type: "project.changed", team_id: teamId });
        return nextTodo;
      });
    },

    async setMilestoneStatus(actor: Actor, teamId: string, milestoneId: string, status: "done" | "missed"): Promise<ProgressFile> {
      const team = await deps.assertAdmin(actor, teamId);
      return store.withLock(`project:${teamId}`, async () => {
        const plan = await latestPlan(teamId);
        const current = await latestProgress(teamId);
        if (!plan || !current) throw Errors.notFound();
        if (!plan.milestones.some((item) => item.id === milestoneId)) throw Errors.notFound();
        if (!current.milestone_states[milestoneId]) throw Errors.invalidRequest("milestone 状态与计划书不一致");
        const next = ProgressSchema.parse({
          ...current,
          milestone_states: { ...current.milestone_states, [milestoneId]: status },
        });
        await store.writeJson(`teams/${teamId}/progress/v${current.version}.json`, next);
        const ids = memberIds(team);
        const allDone = plan.milestones.every((item) => next.milestone_states[item.id] === "done");
        if (allDone && team.status !== TEAM_ACCEPTING) {
          await deps.setStatus(teamId, TEAM_ACCEPTING);
          const dm = adminConversation(team, await deps.listConversations(teamId));
          if (!dm) throw Errors.notFound();
          await deps.appendSystem(dm.conversation_id, "全部 milestone 已完成，请管理员验收");
          deps.publish(ids, { type: "team.changed", team_id: teamId });
        }
        deps.publish(ids, { type: "project.changed", team_id: teamId });
        return next;
      });
    },

    async submitForSender(teamId: string, userId: string, fileIds: string[]): Promise<boolean> {
      if (!fileIds.length) return false;
      return store.withLock(`project:${teamId}`, async () => {
        const current = await latestProgress(teamId);
        if (!current) return false;
        const hits = current.todos.filter((item) => item.assignee === userId && (item.status === "open" || item.status === "rejected"));
        if (hits.length !== 1) return false;
        const target = hits[0];
        const next = ProgressSchema.parse({
          ...current,
          todos: current.todos.map((item) => item.id === target.id ? {
            ...item,
            status: "submitted",
            files: [...item.files, ...fileIds.filter((id) => !item.files.includes(id))],
            history: [...item.history, {
              at: Math.floor(now() / 1000) * 1000,
              by: userId,
              action: "submitted",
              note: "",
            }],
          } : item),
        });
        await store.writeJson(`teams/${teamId}/progress/v${current.version}.json`, next);
        const team = await deps.listFor({ user_id: userId, display_name: "", is_admin: false, team_id: teamId });
        const ids = team.find((item) => item.team.team_id === teamId)?.team.members.map((item) => item.user_id) ?? [];
        deps.publish(ids.length ? ids : [userId], { type: "project.changed", team_id: teamId });
        return true;
      });
    },

    async pendingBriefs(teamId: string, userId: string): Promise<PendingBrief[]> {
      if (!userId) return [];
      const [progress, briefs] = await Promise.all([latestProgress(teamId), readBriefs(teamId)]);
      if (!progress) return [];
      const out: PendingBrief[] = [];
      for (const todo of progress.todos) {
        if (todo.assignee !== userId) continue;
        if (todo.status !== "open" && todo.status !== "rejected") continue;
        const state = briefs.todos[todo.id];
        if (!state || (state.delivered[userId] ?? 0) >= state.rev) continue;
        out.push({
          type: "todo_brief",
          todo_id: todo.id,
          rev: state.rev,
          reason: state.reason,
          milestone_id: todo.milestone_id,
          title: todo.title,
          requirements: todo.requirements,
          status: todo.status,
          due_at: todo.due_at,
          at: state.updated_at,
        });
      }
      return out;
    },

    async ackBriefs(teamId: string, userId: string, acked: Record<string, number>): Promise<void> {
      const entries = Object.entries(acked).filter(([, rev]) => Number.isInteger(rev) && rev > 0);
      if (!userId || !entries.length) return;
      await store.withLock(`project:${teamId}`, async () => {
        const briefs = await readBriefs(teamId);
        let changed = false;
        for (const [todoId, rev] of entries) {
          const state = briefs.todos[todoId];
          if (!state) continue;
          const nextDelivered = Math.min(rev, state.rev);
          if (nextDelivered <= (state.delivered[userId] ?? 0)) continue;
          state.delivered[userId] = nextDelivered;
          changed = true;
        }
        if (changed) await writeBriefs(teamId, briefs);
      });
    },

    async requestBrief(actor: Actor, teamId: string, todoId: string): Promise<{ todo_id: string; rev: number }> {
      const row = (await deps.listFor(actor)).find((item) => item.team.team_id === teamId);
      if (!row) throw Errors.notFound();
      return store.withLock(`project:${teamId}`, async () => {
        const team = await deps.getTeam(teamId);
        const current = await latestProgress(teamId);
        if (!team || !current) throw Errors.notFound();
        const todo = current.todos.find((item) => item.id === todoId);
        if (!todo) throw Errors.notFound();
        const isOwner = actor.is_admin && team.owner_id === actor.user_id;
        if (todo.assignee !== actor.user_id && !isOwner) throw Errors.forbidden();
        if (todo.status !== "open" && todo.status !== "rejected") {
          throw Errors.invalidRequest("当前 TODO 状态无需生成任务书");
        }
        if (todo.assignee === team.owner_id) {
          if (!team.manager_enabled) throw Errors.invalidRequest("manager 未开启");
        } else {
          const assignee = team.members.find((item) => item.user_id === todo.assignee);
          if (!assignee?.avatar_enabled) throw Errors.invalidRequest("avatar 未开启");
        }
        const briefs = await readBriefs(teamId);
        const prev = briefs.todos[todoId];
        const rev = (prev?.rev ?? 0) + 1;
        briefs.todos[todoId] = {
          rev,
          assignee: todo.assignee,
          reason: "manual",
          updated_at: now(),
          delivered: prev ? { ...prev.delivered } : {},
        };
        await writeBriefs(teamId, briefs);
        deps.publish(memberIds(team), { type: "project.changed", team_id: teamId });
        return { todo_id: todoId, rev };
      });
    },
  };
}

export type ProjectModule = ReturnType<typeof createProject>;
