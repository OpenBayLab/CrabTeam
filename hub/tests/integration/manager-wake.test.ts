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

describe("manager wake", () => {
  it("成员 @manager 与加入消息进入 pending，ack 后为空，成员不能 as manager", async () => {
    const dir = await makeTempDir("wake-");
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
    const created = await json(port, `/v1/teams/${teamId}/projects`, { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
    const projectId = String(created.payload.project_id);
    const conversations = created.payload.conversations as { conversation_id: string; type: string }[];
    const groupId = conversations.find((item) => item.type === "group")?.conversation_id ?? "";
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

    const sent = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "@manager 在吗", mentions: ["manager"] },
    });
    expect(sent.status).toBe(200);
    const pending = await json(port, `/v1/projects/${projectId}/manager/pending`, { token: adminToken });
    const texts = (pending.payload.messages as { text: string; seq: number; conversation_id: string }[]);
    expect(texts.map((item) => item.text)).toEqual(["B 已加入项目", "@manager 在吗"]);

    const denied = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "冒充", as: "manager" },
    });
    expect(denied.status).toBe(403);

    const seq = Math.max(...texts.map((item) => item.seq));
    const acked = await json(port, `/v1/projects/${projectId}/manager/ack`, {
      method: "POST",
      token: adminToken,
      body: { delivered: { [groupId]: seq }, last_time_wake_at: null },
    });
    expect(acked.status).toBe(200);
    const again = await json(port, `/v1/projects/${projectId}/manager/pending`, { token: adminToken });
    expect(again.payload.messages).toEqual([]);

    const project = await json(port, `/v1/projects/${projectId}/overview`, { token: memberToken });
    expect(project.status).toBe(200);
    expect(project.payload.plan).toBeNull();
    expect(project.payload.progress).toBeNull();
  });
});
