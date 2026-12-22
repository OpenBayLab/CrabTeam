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
  return { status: response.status, payload: await response.json() as Record<string, unknown> };
}

async function bytes(port: number, path: string, opts: { method?: string; token?: string; body?: Buffer } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.method ?? "GET",
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    body: opts.body ? new Uint8Array(opts.body) : undefined,
  });
  const body = Buffer.from(await response.arrayBuffer());
  const type = response.headers.get("content-type") ?? "";
  return {
    status: response.status,
    payload: type.includes("json") ? JSON.parse(body.toString()) as Record<string, unknown> : null,
  };
}

describe("full flow", () => {
  it("从绑定到交付归档，全部 milestone 完成后待验收", async () => {
    const dir = await makeTempDir("flow-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    const started = await bootEdgeHub(dir);
    held.server = started.server;
    const port = started.port;

    const bound = await json(port, "/v1/bind", { method: "POST", body: { code: (await started.auth.createAdmin("管理员")).code } });
    expect(bound.status).toBe(200);
    const adminToken = String(bound.payload.access_token);
    const createdTeam = await json(port, "/v1/teams", { method: "POST", token: adminToken, body: { name: "研发组" } });
    expect(createdTeam.status).toBe(200);
    const teamId = String(createdTeam.payload.team_id);
    const adminId = String((bound.payload.user as { user_id: string }).user_id);

    const created = await json(port, `/v1/teams/${teamId}/projects`, { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
    expect(created.status).toBe(200);
    const projectId = String(created.payload.project_id);
    const groupId = (created.payload.conversations as { conversation_id: string; type: string }[])
      .find((item) => item.type === "group")?.conversation_id ?? "";

    const invited = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "B" },
    });
    expect((await json(port, `/v1/projects/${projectId}/members`, {
      method: "POST", token: adminToken, body: { invite_ids: [invited.payload.invite_id] },
    })).status).toBe(200);
    const joined = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(invited.payload.url)) } });
    expect(joined.status).toBe(200);
    const memberToken = String(joined.payload.access_token);
    const memberId = String((joined.payload.user as { user_id: string }).user_id);

    const drafted = await json(port, `/v1/projects/${projectId}/plan/drafts`, {
      method: "POST",
      token: adminToken,
      body: {
        name: "产品发布",
        description: "发布",
        final_deadline: "2026-11-25 18:00:00",
        required_deliverables: [{ id: "D1", name: "报告", description: "覆盖竞品并含对比" }],
        optional_deliverables: [],
        milestones: [
          { id: "M1", title: "调研", description: "", deadline: "2026-11-05 18:00:00", deliverable_ids: ["D1"], depends_on: [] },
        ],
        members: [
          { member_id: adminId, role: "评审", takes_tasks: true, notes: "" },
          { member_id: memberId, role: "执行", takes_tasks: true, notes: "" },
        ],
        change_note: "",
      },
    });
    expect(drafted.status).toBe(200);
    const confirmed = await json(port, `/v1/projects/${projectId}/plan/drafts/${String(drafted.payload.draft_id)}/confirm`, {
      method: "POST",
      token: adminToken,
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.payload.version).toBe(1);

    const put = await json(port, `/v1/projects/${projectId}/progress`, {
      method: "PUT",
      token: adminToken,
      body: {
        base_version: 0,
        trigger: "new_plan",
        milestone_states: { M1: "active" },
        todos: [{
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
        }],
      },
    });
    expect(put.status).toBe(200);

    const payload = Buffer.from("report");
    const uploaded = await bytes(port, `/v1/conversations/${groupId}/files?name=report.md`, {
      method: "POST",
      token: memberToken,
      body: payload,
    });
    expect(uploaded.status).toBe(200);
    const fileId = String(uploaded.payload?.file_id);
    const sent = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "@manager 交付", mentions: ["manager"], file_ids: [fileId] },
    });
    expect(sent.status).toBe(200);
    const submitted = await json(port, `/v1/projects/${projectId}/overview`, { token: adminToken });
    const todo = (submitted.payload.progress as { todos: { id: string; status: string }[] }).todos.find((item) => item.id === "T1");
    expect(todo?.status).toBe("submitted");

    const copied = await json(port, `/v1/projects/${projectId}/drive/copy`, {
      method: "POST",
      token: adminToken,
      body: { file_id: fileId, path: "交付物/report.md", as: "manager" },
    });
    expect(copied.status).toBe(200);

    const done = await json(port, `/v1/projects/${projectId}/progress/todos/T1`, {
      method: "PATCH",
      token: adminToken,
      body: { status: "done", note: "已归档" },
    });
    expect(done.status).toBe(200);
    expect((await json(port, `/v1/projects/${projectId}/milestones/M1/status`, {
      method: "POST",
      token: adminToken,
      body: { status: "done" },
    })).status).toBe(200);

    const view = await json(port, `/v1/projects/${projectId}/overview`, { token: memberToken });
    expect(view.payload.status).toBe("待验收");
  });
});
