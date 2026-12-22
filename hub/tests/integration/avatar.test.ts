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

describe("avatar", () => {
  it("manager 询问 avatar，主人在线才可回复，离线立即不可用", async () => {
    const dir = await makeTempDir("avatar-http-");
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
    const strangerInvite = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "C" },
    });
    expect((await json(port, `/v1/projects/${projectId}/members`, {
      method: "POST", token: adminToken, body: { invite_ids: [strangerInvite.payload.invite_id] },
    })).status).toBe(200);
    const stranger = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(strangerInvite.payload.url)) } });
    const strangerToken = String(stranger.payload.access_token);
    const ownerId = String((joined.payload.user as { user_id: string }).user_id);

    const enabled = await json(port, `/v1/projects/${projectId}/agent`, {
      method: "PUT",
      token: memberToken,
      body: { enabled: true },
    });
    expect(enabled.payload).toMatchObject({ enabled: true, changed: true });
    const again = await json(port, `/v1/projects/${projectId}/agent`, {
      method: "PUT",
      token: memberToken,
      body: { enabled: true },
    });
    expect(again.payload.changed).toBe(false);

    const opened = await json(port, `/v1/projects/${projectId}/conversations`, {
      method: "POST",
      token: adminToken,
      body: { type: "manager_avatar", peer: ownerId },
    });
    expect(opened.status).toBe(200);
    const conversationId = String(opened.payload.conversation_id);
    expect(opened.payload.readonly).toBe(true);

    const offline = await json(port, `/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      token: adminToken,
      body: { text: "进度如何", as: "manager" },
    });
    expect(offline.status).toBe(200);
    expect(offline.payload.avatar_available).toBe(false);

    const ownerView = await json(port, "/v1/sync", { token: memberToken });
    const ownerProjects = ownerView.payload.projects as { conversations: { conversation_id: string; readonly: boolean }[] }[];
    const ownerConv = ownerProjects[0].conversations.find((item) => item.conversation_id === conversationId);
    expect(ownerConv?.readonly).toBe(true);
    const listed = await json(port, `/v1/conversations/${conversationId}/messages?since_seq=0`, { token: memberToken });
    expect((listed.payload.messages as { text: string }[]).map((item) => item.text)).toContain("avatar 不可用 · B离线");
    const hidden = await json(port, `/v1/conversations/${conversationId}/messages?since_seq=0`, { token: strangerToken });
    expect(hidden.status).toBe(403);

    await json(port, "/v1/events?wait=0", { token: memberToken });
    const online = await json(port, `/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      token: adminToken,
      body: { text: "再问一次", as: "manager" },
    });
    expect(online.payload.avatar_available).toBe(true);
    const reply = await json(port, `/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "写到一半", as: "avatar" },
    });
    expect(reply.status).toBe(200);
    expect(reply.payload.sender).toEqual({ kind: "avatar", member_id: ownerId });

    const adminListed = await json(port, `/v1/conversations/${conversationId}/messages?since_seq=0`, { token: adminToken });
    const texts = (adminListed.payload.messages as { text: string }[]).map((item) => item.text);
    expect(texts).toContain("再问一次");
    expect(texts).toContain("写到一半");
    const pending = await json(port, `/v1/projects/${projectId}/manager/pending`, { token: adminToken });
    expect((pending.payload.messages as { text: string }[]).map((item) => item.text)).toContain("写到一半");
  });
});
