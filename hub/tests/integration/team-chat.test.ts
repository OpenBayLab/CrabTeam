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

describe("project chat", () => {
  it("绑定后建 project、邀请、加入，成员的消息经长轮询到达管理员", async () => {
    const dir = await makeTempDir("chat-");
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

    const created = await json(port, `/v1/teams/${teamId}/projects`, { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
    expect(created.status).toBe(200);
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
    expect(invited.status).toBe(200);
    const inviteCode = codeOf(String(invited.payload.url));
    const inviteHtml = await (await fetch(`http://127.0.0.1:${port}/invite/${inviteCode}`)).text();
    expect(inviteHtml).toContain("所属团队：研发组");
    expect(inviteHtml).not.toContain("发布");
    expect(inviteHtml).toContain("邀请链接");
    expect(inviteHtml).toContain("/ui/join");
    const joined = await json(port, "/v1/join", { method: "POST", body: { code: inviteCode } });
    expect(joined.status).toBe(200);
    const memberToken = String(joined.payload.access_token);

    const cursor = await json(port, "/v1/events?wait=0", { token: adminToken });
    expect(cursor.status).toBe(200);
    const sent = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "你好", mentions: ["manager"] },
    });
    expect(sent.status).toBe(200);
    const again = await json(port, `/v1/events?cursor=${encodeURIComponent(String(cursor.payload.cursor))}&wait=0`, { token: adminToken });
    expect(again.status).toBe(200);
    const events = again.payload.events as { type: string }[];
    expect(events.some((item) => item.type === "message.new")).toBe(true);

    const listed = await json(port, `/v1/conversations/${groupId}/messages?since_seq=0`, { token: adminToken });
    expect(listed.status).toBe(200);
    const messages = listed.payload.messages as { text: string; kind: string }[];
    expect(messages.map((item) => item.text)).toEqual(["B 已加入项目", "你好"]);

    const spoken = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: adminToken,
      body: { text: "以 manager", as: "manager" },
    });
    expect(spoken.status).toBe(200);
    expect((spoken.payload.sender as { kind: string }).kind).toBe("manager");
  });
});
