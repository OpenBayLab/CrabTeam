import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { writeLayout, startHub } from "../../src/bootstrap.js";
import { createStore } from "../../src/store/index.js";
import { edgeLayout } from "../boot.js";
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

describe("member lifecycle", () => {
  it("access token 过期后刷新可继续访问，移除后返回 token_revoked，重新邀请可再次加入", async () => {
    const dir = await makeTempDir("member-life-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    let now = 1_700_000_000_000;
    await writeLayout(createStore(dir), { ...edgeLayout, access_token_ttl_seconds: 60 });
    const started = await startHub({ dataRoot: dir, listenPort: 0, now: () => now });
    held.server = started.server;
    const port = started.port;
    const bound = await json(port, "/v1/bind", { method: "POST", body: { code: (await started.auth.createAdmin("管理员")).code } });
    expect(bound.status).toBe(200);
    const adminRefresh = String(bound.payload.refresh_token);

    now += 60_000;
    const expired = await json(port, "/v1/sync", { token: String(bound.payload.access_token) });
    expect(expired.status).toBe(401);
    expect(expired.payload.code).toBe("token_expired");
    const refreshed = await json(port, "/v1/token/refresh", { method: "POST", body: { refresh_token: adminRefresh } });
    expect(refreshed.status).toBe(200);
    const adminToken = String(refreshed.payload.access_token);
    expect((await json(port, "/v1/sync", { token: adminToken })).status).toBe(200);
    const replay = await json(port, "/v1/token/refresh", { method: "POST", body: { refresh_token: adminRefresh } });
    expect(replay.status).toBe(401);

    const created = await json(port, "/v1/teams", { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
    const teamId = String(created.payload.team_id);
    const groupId = (created.payload.conversations as { conversation_id: string; type: string }[])
      .find((item) => item.type === "group")?.conversation_id ?? "";
    const invited = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "B" },
    });
    const joined = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(invited.payload.url)) } });
    const memberToken = String(joined.payload.access_token);
    const memberId = String((joined.payload.user as { user_id: string }).user_id);
    expect((await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "还在" },
    })).status).toBe(200);

    const removed = await json(port, `/v1/teams/${teamId}/members/${memberId}`, { method: "DELETE", token: adminToken });
    expect(removed.status).toBe(200);
    const denied = await json(port, "/v1/sync", { token: memberToken });
    expect(denied.status).toBe(401);
    expect(denied.payload).toMatchObject({ code: "token_revoked", reason: "member_removed" });
    const history = await json(port, `/v1/conversations/${groupId}/messages?since_seq=0`, { token: adminToken });
    expect((history.payload.messages as { text: string }[]).map((item) => item.text)).toEqual(expect.arrayContaining(["还在", "B 已被移除"]));

    const again = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "B" },
    });
    expect(again.status).toBe(200);
    const pendingInviteId = String(again.payload.invite_id);
    expect(pendingInviteId).toMatch(/^inv_/);
    const syncWithPending = await json(port, "/v1/sync", { token: adminToken });
    expect(((syncWithPending.payload.teams as { invites: { invite_id: string; display_name: string }[] }[])[0]?.invites)).toEqual([
      expect.objectContaining({ invite_id: pendingInviteId, display_name: "B" }),
    ]);
    const dupPending = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "B" },
    });
    expect(dupPending.status).toBe(400);
    const adminId = String((bound.payload.user as { user_id: string }).user_id);
    const clashRename = await json(port, `/v1/teams/${teamId}/members/${adminId}`, {
      method: "PATCH",
      token: adminToken,
      body: { display_name: "B" },
    });
    expect(clashRename.status).toBe(400);
    const dropInvite = await json(port, `/v1/teams/${teamId}/invites/${pendingInviteId}`, {
      method: "DELETE",
      token: adminToken,
    });
    expect(dropInvite.status).toBe(200);
    const staleJoin = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(again.payload.url)) } });
    expect(staleJoin.status).toBe(409);
    expect(staleJoin.payload.code).toBe("code_used");

    const regenerated = await json(port, `/v1/teams/${teamId}/invites`, {
      method: "POST",
      token: adminToken,
      body: { display_name: "B" },
    });
    expect(regenerated.status).toBe(200);
    const rejoined = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(regenerated.payload.url)) } });
    expect(rejoined.status).toBe(200);
    const syncAfterJoin = await json(port, "/v1/sync", { token: adminToken });
    expect(((syncAfterJoin.payload.teams as { invites: unknown[] }[])[0]?.invites)).toEqual([]);
    const back = await json(port, "/v1/sync", { token: String(rejoined.payload.access_token) });
    expect(back.status).toBe(200);
    expect(back.payload.teams).toHaveLength(1);
  });
});
