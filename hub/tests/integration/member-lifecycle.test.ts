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
  it("管理员名下的团队独立授权，同名竞争仅一次成功，删除团队不影响其余身份", async () => {
    const dir = await makeTempDir("multi-team-");
    await writeLayout(createStore(dir), edgeLayout);
    const hub = await startHub({ dataRoot: dir, listenPort: 0 });
    try {
      const bind = async (name: string) => hub.auth.redeemBindCode((await hub.auth.createAdmin(name)).code);
      const admin = await bind("甲");
      const other = await bind("乙");
      const call = (path: string, method = "GET", body?: unknown, token = admin.access_token) =>
        json(hub.port, "/v1/" + path, { method, body, token });
      const create = (name: string) => call("teams", "POST", { name });
      const race = await Promise.all([create("产品"), create("产品")]);
      expect(race.map(r => r.status).sort()).toEqual([200, 400]);
      const a = `teams/${race.find(r => r.status === 200)!.payload.team_id}`;
      const b = `teams/${(await create("设计")).payload.team_id}`;
      expect((await call(b, "PATCH", { name: "产品" })).status).toBe(400);
      expect((await call(a, "DELETE", undefined, other.access_token)).status).toBe(403);
      expect((await call("sync", "GET", undefined, other.access_token)).payload.teams).toEqual([]);
      const invite = async (team: string, name: string) => (await call(team + "/invites", "POST", { display_name: name })).payload;
      const first = await invite(a, "成员");
      const second = await invite(b, "成员");
      const join = (item: Record<string, unknown>) => call("join", "POST", { code: codeOf(String(item.url)) });
      const member = (await join(first)).payload;
      const token = String(member.access_token);
      const uid = (member.user as { user_id: string }).user_id;
      expect((await call("teams", "POST", { name: "越权" }, token)).status).toBe(403);
      expect((await call(a, "DELETE", undefined, token)).status).toBe(403);
      const input = { name: "发布", utc_offset: 0 };
      expect((await call(a + "/projects", "POST", { ...input, invite_ids: [second.invite_id] })).status).toBe(400);
      expect((await call(b + "/projects", "POST", { ...input, member_ids: [uid] })).status).toBe(403);
      expect((await call(a + "/projects", "POST", input)).status).toBe(200);
      expect((await call(a + "/projects", "POST", { ...input, name: "归档" })).status).toBe(200);
      expect((await call(b + "/projects", "POST", input)).status).toBe(200);
      const login = (await call(`${a}/members/${uid}/login-link`, "POST")).payload;
      const stale = await invite(a, "待加入");
      expect((await call(a, "DELETE")).status).toBe(200);
      expect((await call(a, "DELETE")).status).toBe(404);
      expect((await call("sync", "GET", undefined, token)).payload).toMatchObject({ code: "token_revoked", reason: "team_deleted" });
      expect((await call("token/refresh", "POST", { refresh_token: member.refresh_token })).status).toBe(401);
      expect((await join(stale)).status).toBe(409);
      expect((await join(login)).status).toBe(409);
      expect((await join(second)).status).toBe(200);
      expect((await call("sync")).payload).toMatchObject({ teams: [{ name: "设计" }], projects: [{ name: "发布" }] });
      expect((await call(b, "DELETE")).status).toBe(200);
      expect((await call("sync")).payload).toMatchObject({ teams: [], projects: [] });
      expect((await create("产品")).status).toBe(200);
      await create("设计");
      await hub.auth.removeAdmin("甲");
      expect(await createStore(dir).listDir("teams")).toEqual([]);
    } finally {
      await hub.stop();
      await removeTempDir(dir);
    }
  });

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
    const createdTeam = await json(port, "/v1/teams", { method: "POST", token: adminToken, body: { name: "研发组" } });
    expect(createdTeam.status).toBe(200);
    const teamId = String(createdTeam.payload.team_id);
    expect((await json(port, "/v1/sync", { token: adminToken })).status).toBe(200);
    const replay = await json(port, "/v1/token/refresh", { method: "POST", body: { refresh_token: adminRefresh } });
    expect(replay.status).toBe(401);

    const created = await json(port, `/v1/teams/${teamId}/projects`, { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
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
    expect(syncWithPending.payload.teams).toMatchObject([{ invites: [{ invite_id: pendingInviteId, display_name: "B" }] }]);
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
    expect(syncAfterJoin.payload.teams).toMatchObject([{ invites: [] }]);
    const back = await json(port, "/v1/sync", { token: String(rejoined.payload.access_token) });
    expect(back.status).toBe(200);
    expect(back.payload.projects).toHaveLength(0);
    expect(back.payload.teams).toMatchObject([{ team_id: teamId }]);
  });

  it("一次邀请分配多个项目，移出后失去会话、事件及文件权限，重新加入恢复原私聊", async () => {
    const dir = await makeTempDir("project-boundaries-");
    await writeLayout(createStore(dir), edgeLayout);
    const hub = await startHub({ dataRoot: dir, listenPort: 0 });
    try {
      const admin = await hub.auth.redeemBindCode((await hub.auth.createAdmin("Admin")).code);
      const call = (path: string, method = "GET", body?: unknown, token = admin.access_token) =>
        json(hub.port, path, { method, body, token });
      const createdTeam = await call("/v1/teams", "POST", { name: "Admin" });
      const teamId = createdTeam.payload.team_id;
      const team = `/v1/teams/${teamId}`;
      const pending = await call(`${team}/invites`, "POST", { display_name: "成员" });
      const id = pending.payload.invite_id;
      expect((await call(`${team}/invites/${id}`)).payload.url).toBe(pending.payload.url);
      const create = async (name: string, invite_ids: unknown[]) => {
        const result = await call(`${team}/projects`, "POST", { name, utc_offset: 8, invite_ids });
        expect(result.status).toBe(200);
        return `/v1/projects/${result.payload.project_id}`;
      };
      const a = await create("一", [id]);
      const b = await create("二", [id]);
      const c = await create("三", [id]);
      expect((await call(`${c}/invites/${id}`, "DELETE")).status).toBe(200);
      const code = codeOf(String(pending.payload.url));
      const race = await Promise.all([call("/v1/join", "POST", { code }), call("/v1/join", "POST", { code })]);
      expect(race.map(r => r.status).sort()).toEqual([200, 409]);
      const joined = race.find(r => r.status === 200)!.payload;
      const token = String(joined.access_token);
      const uid = (joined.user as { user_id: string }).user_id;
      const asMember = (path: string, method = "GET", body?: unknown) => call(path, method, body, token);
      const sync = async () => (await asMember("/v1/sync")).payload;
      expect((await call(`${team}/invites/${id}`)).status).toBe(404);
      expect((await sync()).projects).toHaveLength(2);
      expect((await sync()).teams).toEqual([{ team_id: teamId, name: "Admin", role: "member", self_user_id: uid, members: [joined.user] }]);
      expect((await asMember(`${team}/projects`, "POST", { name: "四", utc_offset: 0 })).status).toBe(403);
      expect((await asMember(`${c}/overview`)).status).toBe(403);
      const cursor = String((await asMember("/v1/events?wait=0")).payload.cursor);
      const hidden = await call(`${team}/invites`, "POST", { display_name: "未公开" });
      expect((await asMember(`${team}/invites/${hidden.payload.invite_id}`)).status).toBe(403);
      const dm = async (path: string) => String((await call(`${path}/conversations`, "POST", { type: "member_dm", peer: uid })).payload.conversation_id);
      const first = await dm(a);
      const second = await dm(b);
      expect(first).not.toEqual(second);
      const chat = `/v1/conversations/${first}`;
      const uploaded = await fetch(`http://127.0.0.1:${hub.port}${chat}/files?name=one.txt`, {
        method: "POST", body: "private", headers: { authorization: `Bearer ${admin.access_token}` },
      });
      const file = (await uploaded.json() as { file_id: string }).file_id;
      expect((await call(`${chat}/messages`, "POST", { text: "仅限项目一", file_ids: [file] })).status).toBe(200);
      expect((await asMember(`/v1/conversations/${second}/messages`)).payload.messages).toEqual([]);
      expect((await call(`${a}/members/${uid}`, "DELETE")).status).toBe(200);
      expect((await sync()).projects).toHaveLength(1);
      for (const path of [`${chat}/messages`, `${chat}/files`, `/v1/staging/${file}?meta=1`, `${a}/drive`, `${a}/overview`]) {
        expect((await asMember(path)).status, path).toBe(403);
      }
      expect((await asMember(`${chat}/messages`, "POST", { text: "撤权后" })).status).toBe(403);
      const events = (await asMember(`/v1/events?cursor=${cursor}&wait=0`)).payload;
      expect(JSON.stringify(events)).not.toContain(first);
      expect(JSON.stringify(events)).not.toContain(String(hidden.payload.invite_id));
      expect((await call(`${a}/members`, "POST", { member_ids: [uid] })).status).toBe(200);
      expect(await dm(a)).toBe(first);
      expect((await asMember(`${chat}/messages`)).payload.messages).toMatchObject([{ text: "仅限项目一" }]);
      expect((await call(`${team}/members/${uid}`, "DELETE")).status).toBe(200);
      expect((await asMember("/v1/sync")).status).toBe(401);
      for (const path of [a, b]) expect((await call(`${path}/overview`)).payload.members).toHaveLength(1);
    } finally {
      await hub.stop();
    }
  });
});
