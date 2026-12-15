import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAuth } from "./index.js";
import { writeLayout } from "../bootstrap.js";
import { createStore } from "../store/index.js";
import { edgeLayout } from "../../tests/boot.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function setup() {
  const dir = await makeTempDir("auth-");
  dirs.push(dir);
  const store = createStore(dir);
  await writeLayout(store, edgeLayout);
  let now = 1_700_000_000_000;
  const hook: { purge: (userId: string) => Promise<void> } = { purge: async () => undefined };
  const auth = createAuth(store, { now: () => now, purgeTeams: (userId) => hook.purge(userId) });
  return {
    dir,
    auth,
    hook,
    setNow(value: number) {
      now = value;
    },
  };
}

describe("auth", () => {
  it("管理员邀请码只能核销一次，每个管理员独立，H0 不出现明文 token", async () => {
    const { dir, auth } = await setup();
    const firstCode = (await auth.createAdmin("林舟")).code;
    const first = await auth.redeemBindCode(firstCode);
    await expect(auth.redeemBindCode(firstCode)).rejects.toMatchObject({ code: "code_used" });
    const second = await auth.redeemBindCode((await auth.createAdmin("钱越")).code);
    expect(second.user.user_id).not.toBe(first.user.user_id);
    expect(first.user.display_name).toBe("林舟");
    await expect(auth.createAdmin("林舟")).rejects.toMatchObject({ message: "已有同名管理员" });
    await expect(auth.createAdmin("林 舟")).rejects.toMatchObject({ message: "不能含空格、换行、/ 或其它特殊字符" });

    const tokensRaw = await readFile(path.join(dir, "tokens.json"), "utf8");
    const codesRaw = await readFile(path.join(dir, "codes.json"), "utf8");
    const usersRaw = await readFile(path.join(dir, "users.json"), "utf8");
    const dumped = tokensRaw + codesRaw + usersRaw;
    expect(dumped).not.toContain(first.access_token);
    expect(dumped).not.toContain(first.refresh_token);
    expect(dumped).not.toContain(second.access_token);
    expect(dumped).not.toContain(second.refresh_token);
    expect(dumped).not.toContain(firstCode);
    const tokens = JSON.parse(tokensRaw) as { tokens: { sha256: string; admin_epoch: number; kind: string; expires_at: number | null }[] };
    expect(tokens.tokens).toHaveLength(4);
    for (const item of tokens.tokens) {
      expect(item.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(item.admin_epoch).toBe(0);
      if (item.kind === "refresh") expect(item.expires_at).toBeNull();
      if (item.kind === "access") expect(typeof item.expires_at).toBe("number");
    }
    expect(tokensRaw).toContain(createHash("sha256").update(first.access_token).digest("hex"));
  });

  it("校验 access token，过期由注入时钟判定，refresh token 不能当 access 用", async () => {
    const { auth, setNow } = await setup();
    const issued = await auth.redeemBindCode((await auth.createAdmin("管理员")).code);
    await expect(auth.resolveIdentity(issued.access_token)).resolves.toMatchObject({
      user_id: issued.user.user_id,
      is_admin: true,
      team_id: null,
    });
    await expect(auth.resolveIdentity(issued.refresh_token)).rejects.toMatchObject({ code: "unauthorized" });
    await expect(auth.resolveIdentity("not-a-token")).rejects.toMatchObject({ code: "unauthorized" });
    setNow(1_700_000_000_000 + 3600 * 1000);
    await expect(auth.resolveIdentity(issued.access_token)).rejects.toMatchObject({ code: "token_expired" });
    setNow(1_700_000_000_000 + 3600 * 1000 - 1);
    await expect(auth.resolveIdentity(issued.access_token)).resolves.toMatchObject({ user_id: issued.user.user_id });
  });

  it("重新生成邀请 URL 只作废该管理员，改名不改成员，删除管理员吊销其 token", async () => {
    const { auth, hook } = await setup();
    const oldCode = (await auth.createAdmin("林舟")).code;
    const admin = await auth.redeemBindCode(oldCode);
    const other = await auth.redeemBindCode((await auth.createAdmin("钱越")).code);
    const member = await auth.redeemInviteCode((await auth.issueInviteCode("tm_member", "成员")).code);
    const fresh = await auth.regenAdminCode("林舟");
    await expect(auth.redeemBindCode(oldCode)).rejects.toMatchObject({ code: "code_used" });
    await expect(auth.resolveIdentity(admin.access_token)).rejects.toMatchObject({
      code: "token_revoked",
      extra: { reason: "admin_rebind" },
    });
    await expect(auth.refresh(admin.refresh_token)).rejects.toMatchObject({
      code: "token_revoked",
      extra: { reason: "admin_rebind" },
    });
    await expect(auth.resolveIdentity(other.access_token)).resolves.toMatchObject({ user_id: other.user.user_id });
    await expect(auth.resolveIdentity(member.access_token)).resolves.toMatchObject({
      user_id: member.user.user_id,
      team_id: "tm_member",
    });
    const rebound = await auth.redeemBindCode(fresh);
    expect(rebound.user.user_id).toBe(admin.user.user_id);
    await auth.renameAdmin("林舟", "林舟二");
    await expect(auth.resolveIdentity(rebound.access_token)).resolves.toMatchObject({
      is_admin: true,
      display_name: "林舟二",
    });
    const purged: string[] = [];
    hook.purge = async (userId) => {
      purged.push(userId);
    };
    await expect(auth.removeAdmin("没有")).rejects.toMatchObject({ message: "没有这个管理员" });
    await auth.removeAdmin("林舟二");
    expect(purged).toEqual([admin.user.user_id]);
    await expect(auth.resolveIdentity(rebound.access_token)).rejects.toMatchObject({
      code: "token_revoked",
      extra: { reason: "admin_deleted" },
    });
    await expect(auth.resolveIdentity(other.access_token)).resolves.toMatchObject({ user_id: other.user.user_id });
    await expect(auth.listAdmins()).resolves.toEqual([{ user_id: other.user.user_id, display_name: "钱越" }]);
  });

  it("未加入邀请支持查询、同名排他与移除作废后重新生成", async () => {
    const { auth } = await setup();
    const first = await auth.issueInviteCode("tm_inv", "赵敏");
    expect(first.invite_id).toMatch(/^inv_/);
    await expect(auth.listInvites("tm_inv")).resolves.toEqual([
      { invite_id: first.invite_id, display_name: "赵敏", created_at: 1_700_000_000_000 },
    ]);
    await expect(auth.hasPendingInvite("tm_inv", "赵敏")).resolves.toBe(true);
    await expect(auth.issueInviteCode("tm_inv", "赵敏")).rejects.toMatchObject({ code: "invalid_request" });
    await auth.revokeInvite("tm_inv", first.invite_id);
    await expect(auth.listInvites("tm_inv")).resolves.toEqual([]);
    await expect(auth.hasPendingInvite("tm_inv", "赵敏")).resolves.toBe(false);
    await expect(auth.peekInvite(first.code)).rejects.toMatchObject({ code: "code_used" });
    await expect(auth.redeemInviteCode(first.code)).rejects.toMatchObject({ code: "code_used" });
    await expect(auth.revokeInvite("tm_inv", first.invite_id)).rejects.toMatchObject({ code: "not_found" });

    const regen = await auth.issueInviteCode("tm_inv", "赵敏");
    expect(regen.invite_id).not.toBe(first.invite_id);
    const redeemed = await auth.redeemInviteCode(regen.code);
    expect(redeemed.user.display_name).toBe("赵敏");
    await expect(auth.listInvites("tm_inv")).resolves.toEqual([]);
  });
});
