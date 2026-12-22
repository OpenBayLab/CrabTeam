import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { bootEdgeHub } from "../boot.js";
import { makeTempDir, removeTempDir } from "../temp-dir.js";

const cleanup: { server?: Server; dir?: string }[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(async (item) => {
    if (item.server) await new Promise<void>((resolve) => item.server?.close(() => resolve()));
    if (item.dir) await removeTempDir(item.dir);
  }));
});

function codeOf(bindUrl: string): string {
  const parts = new URL(bindUrl).pathname.split("/").filter(Boolean);
  const index = Math.max(parts.lastIndexOf("invite"), parts.lastIndexOf("admin"));
  return parts[index + 1] ?? "";
}

async function json(port: number, path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const payload = await response.json() as Record<string, unknown>;
  return { status: response.status, payload };
}

function planOf(adminId: string, memberId: string, changeNote: string) {
  return {
    name: "产品发布",
    description: "发布",
    final_deadline: "2026-11-25 18:00:00",
    required_deliverables: [{ id: "D1", name: "报告", description: "覆盖竞品并含对比" }],
    optional_deliverables: [],
    milestones: [
      { id: "M1", title: "调研", description: "", deadline: "2026-11-05 18:00:00", deliverable_ids: ["D1"], depends_on: [] },
      { id: "M2", title: "原型", description: "", deadline: "2026-11-10 18:00:00", deliverable_ids: [], depends_on: ["M1"] },
      { id: "M3", title: "数据", description: "", deadline: "2026-11-12 18:00:00", deliverable_ids: [], depends_on: ["M1"] },
    ],
    members: [
      { member_id: adminId, role: "评审", takes_tasks: true, notes: "" },
      { member_id: memberId, role: "执行", takes_tasks: true, notes: "" },
    ],
    change_note: changeNote,
  };
}

describe("plan progress", () => {
  it("草稿确认后进入进行中，推进表可修改，全部 milestone 完成后待验收", async () => {
    const dir = await makeTempDir("progress-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    const started = await bootEdgeHub(dir);
    held.server = started.server;
    const port = started.port;
    const bound = await json(port, "/v1/bind", { method: "POST", body: { code: (await started.auth.createAdmin("管理员")).code } });
    const adminToken = String(bound.payload.access_token);
    const createdTeam = await json(port, "/v1/teams", { method: "POST", token: adminToken, body: { name: "研发组" } });
    expect(createdTeam.status).toBe(200);
    const teamId = String(createdTeam.payload.team_id);
    const adminId = String((bound.payload.user as { user_id: string }).user_id);
    const created = await json(port, `/v1/teams/${teamId}/projects`, { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
    const projectId = String(created.payload.project_id);
    const conversations = created.payload.conversations as { conversation_id: string; type: string }[];
    const groupId = conversations.find((item) => item.type === "group")?.conversation_id ?? "";
    const adminDm = conversations.find((item) => item.type === "manager_dm")?.conversation_id ?? "";
    const invited = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "B" },
    });
    expect((await json(port, `/v1/projects/${projectId}/members`, {
      method: "POST", token: adminToken, body: { invite_ids: [invited.payload.invite_id] },
    })).status).toBe(200);
    const joined = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(invited.payload.url)) } });
    const memberToken = String(joined.payload.access_token);
    const memberId = String((joined.payload.user as { user_id: string }).user_id);

    const drafted = await json(port, `/v1/projects/${projectId}/plan/drafts`, {
      method: "POST",
      token: adminToken,
      body: planOf(adminId, memberId, ""),
    });
    expect(drafted.status).toBe(200);
    const draftId = String(drafted.payload.draft_id);
    const cards = await json(port, `/v1/conversations/${adminDm}/messages?since_seq=0`, { token: adminToken });
    const card = (cards.payload.messages as { kind: string; payload?: { draft_id: string } }[]).find((item) => item.kind === "plan_confirm");
    expect(card?.payload?.draft_id).toBe(draftId);

    const denied = await json(port, `/v1/projects/${projectId}/plan/drafts/${draftId}/confirm`, { method: "POST", token: memberToken });
    expect(denied.status).toBe(403);
    const confirmed = await json(port, `/v1/projects/${projectId}/plan/drafts/${draftId}/confirm`, { method: "POST", token: adminToken });
    expect(confirmed.status).toBe(200);
    expect(confirmed.payload.version).toBe(1);
    const synced = await json(port, "/v1/sync", { token: adminToken });
    const project = (synced.payload.projects as { status: string }[])[0];
    expect(project.status).toBe("进行中");

    const todo = {
      id: "T1",
      milestone_id: "M1",
      assignee: memberId,
      title: "调研",
      requirements: "完成",
      due_at: "2026-11-05 12:00:00",
      check_at: "2026-11-05 12:00:00",
      status: "open",
      files: [],
      history: [],
    };
    const states = { M1: "active", M2: "pending", M3: "pending" };
    const missing = await json(port, `/v1/projects/${projectId}/progress`, {
      method: "PUT",
      token: adminToken,
      body: { base_version: 0, trigger: "new_plan", milestone_states: states, todos: [] },
    });
    expect(missing.status).toBe(400);
    expect(missing.payload.message).toBe("可启动 milestone 没有 TODO");
    const put = await json(port, `/v1/projects/${projectId}/progress`, {
      method: "PUT",
      token: adminToken,
      body: { base_version: 0, trigger: "new_plan", milestone_states: states, todos: [todo] },
    });
    expect(put.status).toBe(200);
    expect(put.payload).not.toHaveProperty("basis_states");
    const patched = await json(port, `/v1/projects/${projectId}/progress/todos/T1`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "done", note: "做完了" },
    });
    expect(patched.status).toBe(200);
    expect((patched.payload.history as unknown[]).length).toBe(1);

    expect((await json(port, `/v1/projects/${projectId}/milestones/M1/status`, {
      method: "POST",
      token: adminToken,
      body: { status: "done" },
    })).status).toBe(200);

    const redrafted = await json(port, `/v1/projects/${projectId}/plan/drafts`, {
      method: "POST",
      token: adminToken,
      body: planOf(adminId, memberId, "补充范围"),
    });
    const draftId2 = String(redrafted.payload.draft_id);
    const confirmed2 = await json(port, `/v1/projects/${projectId}/plan/drafts/${draftId2}/confirm`, { method: "POST", token: adminToken });
    expect(confirmed2.payload.version).toBe(2);

    await json(port, `/v1/projects/${projectId}/milestones/M2/status`, { method: "POST", token: adminToken, body: { status: "done" } });
    await json(port, `/v1/projects/${projectId}/milestones/M3/status`, { method: "POST", token: adminToken, body: { status: "done" } });
    const view = await json(port, `/v1/projects/${projectId}/overview`, { token: memberToken });
    expect(view.payload.status).toBe("待验收");
    expect((view.payload.plan as { version: number }).version).toBe(2);

    const group = await json(port, `/v1/conversations/${groupId}/messages?since_seq=0`, { token: adminToken });
    const texts = (group.payload.messages as { text: string }[]).map((item) => item.text);
    expect(texts).toContain("计划书 v1 已生效，项目正式启动");
    expect(texts).toContain("推进表已更新至 v1");
  });
});
