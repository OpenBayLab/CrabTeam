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
    body,
    payload: type.includes("json") ? JSON.parse(body.toString()) as Record<string, unknown> : null,
  };
}

describe("files drive", () => {
  it("上传文件后另一成员能下载，成员不能写网盘，manager 能复制到正式区", async () => {
    const dir = await makeTempDir("files-drive-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    const started = await bootEdgeHub(dir, { now: () => 1_700_000_000_000, max_upload_mb: 1 });
    held.server = started.server;
    const port = started.port;
    const bound = await json(port, "/v1/bind", { method: "POST", body: { code: (await started.auth.createAdmin("管理员")).code } });
    const adminToken = String(bound.payload.access_token);
    const createdTeam = await json(port, "/v1/teams", { method: "POST", token: adminToken, body: { name: "研发组" } });
    expect(createdTeam.status).toBe(200);
    const teamId = String(createdTeam.payload.team_id);
    const created = await json(port, `/v1/teams/${teamId}/projects`, { method: "POST", token: adminToken, body: { name: "发布", utc_offset: 8 } });
    const projectId = String(created.payload.project_id);
    const groupId = (created.payload.conversations as { conversation_id: string; type: string }[])
      .find((item) => item.type === "group")?.conversation_id ?? "";

    async function join(name: string) {
      const invited = await json(port, `/v1/teams/${teamId}/invites`, {
        method: "POST",
        token: adminToken,
        body: { display_name: name },
      });
      expect((await json(port, `/v1/projects/${projectId}/members`, {
        method: "POST", token: adminToken, body: { invite_ids: [invited.payload.invite_id] },
      })).status).toBe(200);
      const joined = await json(port, "/v1/join", { method: "POST", body: { code: codeOf(String(invited.payload.url)) } });
      return String(joined.payload.access_token);
    }
    const memberToken = await join("B");
    const otherToken = await join("C");

    expect(created.payload.max_upload_mb).toBe(1);
    const oversized = await bytes(port, `/v1/conversations/${groupId}/files?name=oversized`, {
      method: "POST", token: adminToken, body: Buffer.alloc(1024 * 1024 + 1),
    });
    expect(oversized.status).toBe(400);
    expect((await json(port, `/v1/projects/${projectId}`, { method: "PATCH", token: memberToken, body: { name: "越权" } })).status).toBe(403);
    const payload = Buffer.from("hello-file");
    const uploaded = await bytes(port, `/v1/conversations/${groupId}/files?name=note.md`, {
      method: "POST",
      token: memberToken,
      body: payload,
    });
    expect(uploaded.status).toBe(200);
    const fileId = String(uploaded.payload?.file_id);
    const sent = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "文件", file_ids: [fileId] },
    });
    expect(sent.status).toBe(200);
    expect((sent.payload.files as { file_id: string }[])[0]?.file_id).toBe(fileId);

    const downloaded = await bytes(port, `/v1/staging/${fileId}`, { token: otherToken });
    expect(downloaded.status).toBe(200);
    expect(downloaded.body.equals(payload)).toBe(true);
    const meta = await json(port, `/v1/staging/${fileId}?meta=1`, { token: otherToken });
    expect(meta.payload.name).toBe("note.md");

    const denied = await bytes(port, `/v1/projects/${projectId}/drive/upload?path=a.txt`, {
      method: "POST",
      token: memberToken,
      body: Buffer.from("no"),
    });
    expect(denied.status).toBe(403);
    const written = await bytes(port, `/v1/projects/${projectId}/drive/upload?path=a.txt`, {
      method: "POST",
      token: adminToken,
      body: Buffer.from("yes"),
    });
    expect(written.status).toBe(200);
    const made = await json(port, `/v1/projects/${projectId}/drive/ops`, {
      method: "POST",
      token: adminToken,
      body: { op: "mkdir", path: "交付物" },
    });
    expect(made.status).toBe(200);

    const copied = await json(port, `/v1/projects/${projectId}/drive/copy`, {
      method: "POST",
      token: adminToken,
      body: { file_id: fileId, path: "交付物/note.md", as: "manager" },
    });
    expect(copied.status).toBe(200);
    const listed = await json(port, `/v1/projects/${projectId}/drive?path=${encodeURIComponent("交付物")}`, { token: otherToken });
    expect(listed.status).toBe(200);
    const entry = (listed.payload.entries as { name: string; source: { by: string } | null }[]).find((item) => item.name === "note.md");
    expect(entry?.source?.by).toBe("manager");
    const formal = await bytes(port, `/v1/projects/${projectId}/drive/file?path=${encodeURIComponent("交付物/note.md")}`, { token: otherToken });
    expect(formal.body.equals(payload)).toBe(true);

    const tooBig = await fetch(`http://127.0.0.1:${port}/v1/conversations/${groupId}/files?name=big.bin`, {
      method: "POST",
      headers: { authorization: `Bearer ${memberToken}` },
      body: new Uint8Array(Buffer.alloc(1_200_000, 1)),
    });
    expect(tooBig.status).toBe(400);
    expect(tooBig.headers.get("connection")).toBe("close");
    await tooBig.text();
    const afterBig = await json(port, `/v1/conversations/${groupId}/messages`, {
      method: "POST",
      token: memberToken,
      body: { text: "超限拒收后连接池仍可正常发送 POST" },
    });
    expect(afterBig.status).toBe(200);
  });
});
