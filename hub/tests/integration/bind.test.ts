import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { requestControl } from "../../src/bootstrap.js";
import { createStore } from "../../src/store/index.js";
import { bootEdgeHub } from "../boot.js";
import { makeTempDir, removeTempDir } from "../temp-dir.js";

const cleanup: { server?: Server; dir?: string }[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(async (item) => {
    if (item.server) await new Promise<void>((resolve) => item.server?.close(() => resolve()));
    if (item.dir) await removeTempDir(item.dir);
  }));
});

async function postBind(port: number, code: string) {
  return fetch(`http://127.0.0.1:${port}/v1/bind`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
}

describe("bind", () => {
  it("认领管理员成功，重复认领返回 code_used，无 token 访问 sync 返回 401", async () => {
    const dir = await makeTempDir("bind-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    const started = await bootEdgeHub(dir);
    held.server = started.server;
    const code = (await started.auth.createAdmin("管理员")).code;
    const adminPage = await fetch(`http://127.0.0.1:${started.port}/admin/${code}`);
    expect(adminPage.status).toBe(200);
    const adminHtml = await adminPage.text();
    expect(adminHtml).toContain("管理员");
    expect(adminHtml).toContain("/ui/bind");
    expect(adminHtml).toContain("~/.crabteam-client/");
    expect(adminHtml).toContain("crabteam-default-hub");
    const bound = await postBind(started.port, code);
    expect(bound.status).toBe(200);
    const usedAdminPage = await fetch(`http://127.0.0.1:${started.port}/admin/${code}`);
    expect(usedAdminPage.status).toBe(200);
    expect(await usedAdminPage.text()).toContain("链接已失效");
    const body = await bound.json() as {
      access_token: string;
      refresh_token: string;
      user: { user_id: string; display_name: string; is_admin: boolean };
    };
    expect(body).not.toHaveProperty("team_id");
    const sync = await fetch(`http://127.0.0.1:${started.port}/v1/sync`, {
      headers: { authorization: `Bearer ${body.access_token}` },
    });
    expect(sync.status).toBe(200);
    await expect(sync.json()).resolves.toEqual({
      hub: { hub_id: started.config.hub_id, name: "crabteam-default-hub", public_url: "http://127.0.0.1:18101", mode: "edge" },
      user: { user_id: body.user.user_id, display_name: "管理员", is_admin: true },
      teams: [],
      projects: [],
    });
    const again = await postBind(started.port, code);
    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toMatchObject({ code: "code_used" });
    const denied = await fetch(`http://127.0.0.1:${started.port}/v1/sync`);
    expect(denied.status).toBe(401);
    await expect(denied.json()).resolves.toMatchObject({ code: "unauthorized" });
    const tokensRaw = await readFile(path.join(dir, "tokens.json"), "utf8");
    expect(tokensRaw).not.toContain(body.access_token);
    expect(tokensRaw).not.toContain(body.refresh_token);
  });

  it("两个管理员互不影响，start 不会自动签发邀请 URL", async () => {
    const dir = await makeTempDir("admins-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    const started = await bootEdgeHub(dir);
    held.server = started.server;
    const first = await started.auth.createAdmin("林舟");
    const second = await started.auth.createAdmin("钱越");
    const bound = await postBind(started.port, first.code);
    expect(bound.status).toBe(200);
    const other = await postBind(started.port, second.code);
    expect(other.status).toBe(200);
    const stale = await postBind(started.port, first.code);
    expect(stale.status).toBe(409);
  });

  it("admin url 经 hub.sock 只作废指定管理员，未运行时报错", async () => {
    const dir = await makeTempDir("sock-");
    const held: { server?: Server; dir: string } = { dir };
    cleanup.push(held);
    const sock = await createStore(dir).controlSocketPath();
    await expect(requestControl(sock, { cmd: "admin.list" })).rejects.toThrow("hub 未运行");
    const started = await bootEdgeHub(dir);
    held.server = started.server;
    const linCode = (await started.auth.createAdmin("林舟")).code;
    const qianCode = (await started.auth.createAdmin("钱越")).code;
    const lin = await postBind(started.port, linCode);
    const qian = await postBind(started.port, qianCode);
    expect(lin.status).toBe(200);
    expect(qian.status).toBe(200);
    const linBody = await lin.json() as { access_token: string; user: { user_id: string } };
    const qianBody = await qian.json() as { access_token: string };
    const fresh = await requestControl(sock, { cmd: "admin.url", name: "林舟" });
    expect(String(fresh.url).startsWith("http://127.0.0.1:18101/admin/")).toBe(true);
    expect(String(fresh.url).endsWith(linCode)).toBe(false);
    const revoked = await fetch(`http://127.0.0.1:${started.port}/v1/sync`, {
      headers: { authorization: `Bearer ${linBody.access_token}` },
    });
    expect(revoked.status).toBe(401);
    await expect(revoked.json()).resolves.toMatchObject({ code: "token_revoked", reason: "admin_rebind" });
    const qianSync = await fetch(`http://127.0.0.1:${started.port}/v1/sync`, {
      headers: { authorization: `Bearer ${qianBody.access_token}` },
    });
    expect(qianSync.status).toBe(200);
    const freshParts = String(fresh.url).split("/").filter(Boolean);
    const again = await postBind(started.port, freshParts[freshParts.lastIndexOf("admin") + 1] ?? "");
    expect(again.status).toBe(200);
    const next = await again.json() as { access_token: string; user: { user_id: string; display_name: string } };
    expect(next.user.user_id).toBe(linBody.user.user_id);
    expect(next.user.display_name).toBe("林舟");
    const beforeRename = await fetch(`http://127.0.0.1:${started.port}/v1/events?wait=0`, {
      headers: { authorization: `Bearer ${next.access_token}` },
    });
    expect(beforeRename.status).toBe(200);
    const beforeBody = await beforeRename.json() as { cursor: string };
    const renamed = await requestControl(sock, { cmd: "hub.rename", name: "星环" });
    expect(renamed.name).toBe("星环");
    const afterRename = await fetch(`http://127.0.0.1:${started.port}/v1/events?cursor=${encodeURIComponent(beforeBody.cursor)}&wait=0`, {
      headers: { authorization: `Bearer ${next.access_token}` },
    });
    expect(afterRename.status).toBe(200);
    const afterBody = await afterRename.json() as { events: { type: string }[] };
    expect(afterBody.events.some((item) => item.type === "hub.changed")).toBe(true);
    const sync = await fetch(`http://127.0.0.1:${started.port}/v1/sync`, {
      headers: { authorization: `Bearer ${next.access_token}` },
    });
    await expect(sync.json()).resolves.toMatchObject({ hub: { name: "星环" } });
    await expect(requestControl(sock, { cmd: "admin.remove", name: "钱越" })).rejects.toThrow("--yes");
    await requestControl(sock, { cmd: "admin.remove", name: "钱越", yes: true });
    const left = await requestControl(sock, { cmd: "admin.list" });
    expect(left.admins).toEqual(["林舟"]);
    const qianAfter = await fetch(`http://127.0.0.1:${started.port}/v1/sync`, {
      headers: { authorization: `Bearer ${qianBody.access_token}` },
    });
    expect(qianAfter.status).toBe(401);
    await expect(qianAfter.json()).resolves.toMatchObject({ reason: "admin_deleted" });
  });
});
