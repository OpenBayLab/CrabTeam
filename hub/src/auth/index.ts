import { createHash, createHmac, randomBytes } from "node:crypto";
import { Errors, type RevokeReason } from "../shared/errors.js";
import { allocateId } from "../shared/ids.js";
import {
  CodesFileSchema,
  parseName,
  TokensFileSchema,
  UsersFileSchema,
  type CodesFile,
  type TokensFile,
  type User,
  type UsersFile,
} from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";

const ADMIN_EPOCH = 0;

export interface IssuedTokens {
  access_token: string;
  refresh_token: string;
  user: { user_id: string; display_name: string; is_admin: boolean };
}

export interface Identity {
  user_id: string;
  display_name: string;
  is_admin: boolean;
  team_id: string | null;
}

export interface PendingInvite {
  invite_id: string;
  display_name: string;
  created_at: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function secret(): string {
  return randomBytes(32).toString("base64url");
}

function newId(prefix: string): string {
  return `${prefix}${randomBytes(9).toString("base64url")}`;
}

function publicUser(user: User): IssuedTokens["user"] {
  return { user_id: user.user_id, display_name: user.display_name, is_admin: user.is_admin };
}

export interface TokenEvent {
  type: "token.revoked";
  team_id: string;
  reason: RevokeReason;
}

export function createAuth(store: Store, opts?: {
  now?: () => number;
  publish?: (userIds: string[], event: TokenEvent) => void;
  purgeTeams?: (userId: string) => Promise<void>;
}) {
  const now = opts?.now ?? (() => Date.now());
  let usersCache: UsersFile | null = null;
  let tokensCache: TokensFile | null = null;
  let tokenIndex = new Map<string, TokensFile["tokens"][number]>();

  function indexTokens(tokens: TokensFile) {
    tokensCache = tokens;
    tokenIndex = new Map(tokens.tokens.map(token => [token.sha256, token]));
  }
  let codesCache: CodesFile | null = null;

  async function loadUsers(): Promise<UsersFile> {
    if (!usersCache) usersCache = await store.readJson("users.json", UsersFileSchema);
    return usersCache;
  }

  async function loadTokens(): Promise<TokensFile> {
    if (!tokensCache) indexTokens(await store.readJson("tokens.json", TokensFileSchema));
    return tokensCache!;
  }

  async function loadCodes(): Promise<CodesFile> {
    if (!codesCache) codesCache = await store.readJson("codes.json", CodesFileSchema);
    return codesCache;
  }

  async function saveUsers(next: UsersFile): Promise<void> {
    UsersFileSchema.parse(next);
    await store.writeJson("users.json", next);
    usersCache = next;
  }

  async function saveTokens(next: TokensFile): Promise<void> {
    TokensFileSchema.parse(next);
    await store.writeJson("tokens.json", next);
    indexTokens(next);
  }

  async function saveCodes(next: CodesFile): Promise<void> {
    CodesFileSchema.parse(next);
    await store.writeJson("codes.json", next);
    codesCache = next;
  }

  async function inviteCode(id: string): Promise<string> {
    const key = await store.readText("invite.key");
    return "ct_" + createHmac("sha256", key).update(id).digest("base64url");
  }

  async function issuePair(user: User, teamId: string | null, tokens: TokensFile): Promise<{
    access: string;
    refresh: string;
    next: TokensFile;
  }> {
    const cfg = await store.readHubConfig();
    const access = secret();
    const refresh = secret();
    const base = {
      user_id: user.user_id,
      team_id: teamId,
      admin_epoch: ADMIN_EPOCH,
      revoked_reason: null,
    };
    return {
      access,
      refresh,
      next: {
        tokens: [...tokens.tokens, {
          ...base,
          sha256: sha256(access),
          kind: "access",
          expires_at: now() + cfg.access_token_ttl_seconds * 1000,
        }, {
          ...base,
          sha256: sha256(refresh),
          kind: "refresh",
          expires_at: null,
        }],
      },
    };
  }

  return {
    async user(id: string) {
      return (await loadUsers()).users.find(u => u.user_id === id);
    },

    async userIds() {
      return (await loadUsers()).users.map(u => u.user_id);
    },

    async listAdmins(): Promise<{ user_id: string; display_name: string }[]> {
      return store.withLock("auth", async () => {
        const users = await loadUsers();
        return users.users.filter((user) => user.is_admin).map((user) => ({
          user_id: user.user_id,
          display_name: user.display_name,
        }));
      });
    },

    async displayName(userId: string): Promise<string> {
      return store.withLock("auth", async () => {
        const users = await loadUsers();
        return users.users.find((user) => user.user_id === userId)?.display_name ?? "";
      });
    },

    async createAdmin(name: string): Promise<{ code: string; user: IssuedTokens["user"] }> {
      const parsed = parseName(name);
      const code = secret();
      const user = await store.withLock("auth", async () => {
        const users = await loadUsers();
        if (users.users.some((item) => item.is_admin && item.display_name === parsed)) {
          throw Errors.invalidRequest("已有同名管理员");
        }
        const created: User = {
          user_id: await allocateId(store, "u"),
          display_name: parsed,
          is_admin: true,
          team_id: null,
          created_at: now(),
        };
        const codes = await loadCodes();
        await saveUsers({ users: [...users.users, created] });
        await saveCodes({
          codes: [...codes.codes, {
            invite_id: null,
            sha256: sha256(code),
            kind: "admin",
            team_id: created.team_id,
            user_id: created.user_id,
            display_name: parsed,
            created_at: created.created_at,
            used_at: null,
          }],
        });
        return created;
      });
      return { code, user: publicUser(user) };
    },

    async renameAdmin(from: string, to: string): Promise<void> {
      const currentName = parseName(from);
      const nextName = parseName(to);
      await store.withLock("auth", async () => {
        const users = await loadUsers();
        const admin = users.users.find((user) => user.is_admin && user.display_name === currentName);
        if (!admin) throw Errors.invalidRequest("没有这个管理员");
        if (currentName === nextName) return;
        if (users.users.some((user) => user.is_admin && user.display_name === nextName)) {
          throw Errors.invalidRequest("已有同名管理员");
        }
        await saveUsers({
          users: users.users.map((user) => user.user_id === admin.user_id ? { ...user, display_name: nextName } : user),
        });
      });
    },

    async regenAdminCode(name: string): Promise<string> {
      const parsed = parseName(name);
      const code = secret();
      const userId = await store.withLock("auth", async () => {
        const users = await loadUsers();
        const admin = users.users.find((user) => user.is_admin && user.display_name === parsed);
        if (!admin) throw Errors.invalidRequest("没有这个管理员");
        const stamp = now();
        const tokens = await loadTokens();
        await saveTokens({
          tokens: tokens.tokens.map((item) => {
            if (item.user_id !== admin.user_id || item.revoked_reason) return item;
            return { ...item, revoked_reason: "admin_rebind" as const };
          }),
        });
        const codes = await loadCodes();
        await saveCodes({
          codes: [...codes.codes.map((item) => (
            item.kind === "admin" && item.user_id === admin.user_id && item.used_at === null
              ? { ...item, used_at: stamp }
              : item
          )), {
            invite_id: null,
            sha256: sha256(code),
            kind: "admin" as const,
            team_id: admin.team_id,
            user_id: admin.user_id,
            display_name: admin.display_name,
            created_at: stamp,
            used_at: null,
          }],
        });
        return admin.user_id;
      });
      opts?.publish?.([userId], { type: "token.revoked", team_id: "", reason: "admin_rebind" });
      return code;
    },

    async removeAdmin(name: string): Promise<void> {
      const parsed = parseName(name);
      const admin = await store.withLock("auth", async () => {
        const users = await loadUsers();
        const found = users.users.find((user) => user.is_admin && user.display_name === parsed);
        if (!found) throw Errors.invalidRequest("没有这个管理员");
        return found;
      });
      if (!opts?.purgeTeams) throw new Error("team 未装配");
      const purge = opts.purgeTeams;
      await store.withLock(`teams:${admin.user_id}`, async () => {
        await purge(admin.user_id);
        await store.withLock("auth", async () => {
          const tokens = await loadTokens();
          await saveTokens({
            tokens: tokens.tokens.map((item) => {
              if (item.user_id !== admin.user_id || item.revoked_reason) return item;
              return { ...item, revoked_reason: "admin_deleted" as const };
            }),
          });
          const users = await loadUsers();
          await saveUsers({ users: users.users.filter((user) => user.user_id !== admin.user_id) });
          const codes = await loadCodes();
          await saveCodes({
            codes: codes.codes.filter((item) => !(item.kind === "admin" && item.user_id === admin.user_id)),
          });
        });
      });
      opts.publish?.([admin.user_id], { type: "token.revoked", team_id: "", reason: "admin_deleted" });
    },

    async eraseTeam(teamId: string): Promise<void> {
      const userIds = await store.withLock("auth", async () => {
        const tokens = await loadTokens();
        const hit = new Set<string>();
        const next = tokens.tokens.map((item) => {
          if (item.team_id !== teamId || item.revoked_reason) return item;
          hit.add(item.user_id);
          return { ...item, revoked_reason: "team_deleted" as const };
        });
        await saveTokens({ tokens: next });
        const users = await loadUsers();
        await saveUsers({ users: users.users.filter((user) => user.team_id !== teamId) });
        const codes = await loadCodes();
        await saveCodes({ codes: codes.codes.filter((item) => item.team_id !== teamId) });
        return [...hit];
      });
      if (userIds.length) opts?.publish?.(userIds, { type: "token.revoked", team_id: teamId, reason: "team_deleted" });
    },

    async redeemBindCode(code: string): Promise<IssuedTokens> {
      return store.withLock("auth", async () => {
        const codes = await loadCodes();
        const hash = sha256(code);
        const index = codes.codes.findIndex((item) => item.sha256 === hash && item.kind === "admin");
        const record = index >= 0 ? codes.codes[index] : undefined;
        if (!record || record.used_at || !record.user_id) throw Errors.codeUsed("管理员邀请 URL 已使用");
        const users = await loadUsers();
        const user = users.users.find((item) => item.user_id === record.user_id && item.is_admin);
        if (!user) throw Errors.codeUsed("管理员邀请 URL 已使用");
        const tokens = await loadTokens();
        const issued = await issuePair(user, user.team_id, tokens);
        await saveTokens(issued.next);
        await saveCodes({
          codes: codes.codes.map((item, i) => i === index ? { ...item, used_at: now() } : item),
        });
        return { access_token: issued.access, refresh_token: issued.refresh, user: publicUser(user) };
      });
    },

    async issueInviteCode(teamId: string, displayName: string): Promise<PendingInvite & { code: string }> {
      const inviteId = newId("inv_");
      const code = await inviteCode(inviteId);
      const name = parseName(displayName);
      const stamp = await store.withLock("auth", async () => {
        const current = await loadCodes();
        if (current.codes.some((item) => (
          item.kind === "invite" && item.team_id === teamId && item.used_at === null && item.display_name === name
        ))) {
          throw Errors.invalidRequest("该成员处于未加入状态，请先在列表中移除后再重新生成");
        }
        const createdAt = now();
        const next: CodesFile = {
          codes: [...current.codes, {
            invite_id: inviteId,
            sha256: sha256(code),
            kind: "invite",
            team_id: teamId,
            user_id: null,
            display_name: name,
            created_at: createdAt,
            used_at: null,
          }],
        };
        await saveCodes(next);
        return createdAt;
      });
      return { invite_id: inviteId, display_name: name, created_at: stamp, code };
    },

    async listInvites(teamId: string): Promise<PendingInvite[]> {
      return store.withLock("auth", async () => {
        const current = await loadCodes();
        return current.codes.flatMap((item) => (
          item.kind === "invite" && item.team_id === teamId && item.used_at === null && item.invite_id && item.display_name
            ? [{ invite_id: item.invite_id, display_name: item.display_name, created_at: item.created_at }]
            : []
        ));
      });
    },

    async inviteCode(teamId: string, id: string): Promise<string> {
      if (!(await this.listInvites(teamId)).some(item => item.invite_id === id)) throw Errors.notFound();
      return inviteCode(id);
    },

    async hasPendingInvite(teamId: string, displayName: string): Promise<boolean> {
      const name = parseName(displayName);
      return store.withLock("auth", async () => {
        const current = await loadCodes();
        return current.codes.some((item) => (
          item.kind === "invite" && item.team_id === teamId && item.used_at === null && item.display_name === name
        ));
      });
    },

    async revokeInvite(teamId: string, inviteId: string): Promise<void> {
      await store.withLock("auth", async () => {
        const current = await loadCodes();
        const index = current.codes.findIndex((item) => (
          item.kind === "invite" && item.team_id === teamId && item.invite_id === inviteId && item.used_at === null
        ));
        if (index < 0) throw Errors.notFound();
        const stamp = now();
        await saveCodes({
          codes: current.codes.map((item, i) => (i === index ? { ...item, used_at: stamp } : item)),
        });
      });
    },

    async issueLoginCode(teamId: string, userId: string, displayName: string): Promise<string> {
      const code = secret();
      const name = displayName.trim();
      if (!name || !userId) throw Errors.invalidRequest("缺少成员");
      await store.withLock("auth", async () => {
        const current = await loadCodes();
        const stamp = now();
        const codes = current.codes.map((item) => {
          if (item.kind === "login" && item.user_id === userId && item.team_id === teamId && item.used_at === null) {
            return { ...item, used_at: stamp };
          }
          return item;
        });
        await saveCodes({
          codes: [...codes, {
            invite_id: null,
            sha256: sha256(code),
            kind: "login",
            team_id: teamId,
            user_id: userId,
            display_name: name,
            created_at: stamp,
            used_at: null,
          }],
        });
      });
      return code;
    },

    async peekAdmin(code: string): Promise<{ display_name: string; user_id: string }> {
      const codes = await loadCodes();
      const record = codes.codes.find((item) => item.sha256 === sha256(code) && item.kind === "admin");
      if (!record || record.used_at || !record.user_id) {
        throw Errors.codeUsed("管理员邀请 URL 已使用");
      }
      const users = await loadUsers();
      const user = users.users.find((item) => item.user_id === record.user_id && item.is_admin);
      if (!user) throw Errors.codeUsed("管理员邀请 URL 已使用");
      return { display_name: user.display_name, user_id: user.user_id };
    },

    async peekInvite(code: string): Promise<{ kind: "invite" | "login"; team_id: string; display_name: string; user_id: string | null }> {
      const codes = await loadCodes();
      const record = codes.codes.find((item) => item.sha256 === sha256(code) && (item.kind === "invite" || item.kind === "login"));
      if (!record || record.used_at || !record.team_id || !record.display_name || (record.kind === "login" && !record.user_id)) {
        throw Errors.codeUsed(record?.kind === "login" ? "登录链接已使用" : "邀请码已使用");
      }
      return {
        kind: record.kind === "login" ? "login" : "invite",
        team_id: record.team_id,
        display_name: record.display_name,
        user_id: record.user_id,
      };
    },

    async redeemInviteCode(code: string): Promise<IssuedTokens & { team_id: string; invite_id: string }> {
      return store.withLock("auth", async () => {
        const codes = await loadCodes();
        const hash = sha256(code);
        const index = codes.codes.findIndex((item) => item.sha256 === hash && item.kind === "invite");
        const record = index >= 0 ? codes.codes[index] : undefined;
        if (!record || record.used_at || !record.team_id || !record.display_name || !record.invite_id) {
          throw Errors.codeUsed("邀请码已使用");
        }
        const user: User = {
          user_id: await allocateId(store, "u"),
          display_name: record.display_name,
          is_admin: false,
          team_id: record.team_id,
          created_at: now(),
        };
        const users = await loadUsers();
        const tokens = await loadTokens();
        const issued = await issuePair(user, record.team_id, tokens);
        const { access, refresh } = issued;
        await saveUsers({ users: [...users.users, user] });
        await saveTokens(issued.next);
        await saveCodes({
          codes: codes.codes.map((item, i) => i === index ? { ...item, used_at: now() } : item),
        });
        return { access_token: access, refresh_token: refresh, user: publicUser(user), team_id: record.team_id, invite_id: record.invite_id };
      });
    },

    async redeemLoginCode(code: string): Promise<IssuedTokens & { team_id: string }> {
      const result = await store.withLock("auth", async () => {
        const codes = await loadCodes();
        const hash = sha256(code);
        const index = codes.codes.findIndex((item) => item.sha256 === hash && item.kind === "login");
        const record = index >= 0 ? codes.codes[index] : undefined;
        if (!record || record.used_at || !record.team_id || !record.user_id) {
          throw Errors.codeUsed("登录链接已使用");
        }
        const userId = record.user_id;
        const teamId = record.team_id;
        const users = await loadUsers();
        const user = users.users.find((item) => item.user_id === userId);
        if (!user || user.is_admin || user.team_id !== teamId) throw Errors.codeUsed("登录链接已使用");
        const tokens = await loadTokens();
        const revoked: TokensFile = {
          tokens: tokens.tokens.map((item) => {
            if (item.user_id !== userId || item.team_id !== teamId || item.revoked_reason) return item;
            return { ...item, revoked_reason: "relogin" as const };
          }),
        };
        const issued = await issuePair(user, teamId, revoked);
        await saveTokens(issued.next);
        await saveCodes({
          codes: codes.codes.map((item, i) => i === index ? { ...item, used_at: now() } : item),
        });
        return {
          access_token: issued.access,
          refresh_token: issued.refresh,
          user: publicUser(user),
          team_id: teamId,
        };
      });
      opts?.publish?.([result.user.user_id], { type: "token.revoked", team_id: result.team_id, reason: "relogin" });
      return result;
    },

    async resolveIdentity(token: string): Promise<Identity> {
      return store.withLock("auth", async () => {
        await loadTokens();
        const record = tokenIndex.get(sha256(token));
        if (!record || record.kind !== "access") throw Errors.unauthorized();
        if (record.revoked_reason) throw Errors.tokenRevoked(record.revoked_reason);
        if (!record.expires_at || record.expires_at <= now()) throw Errors.tokenExpired();
        const users = await loadUsers();
        const user = users.users.find((item) => item.user_id === record.user_id);
        if (!user) throw Errors.unauthorized();
        return {
          user_id: user.user_id,
          display_name: user.display_name,
          is_admin: user.is_admin,
          team_id: record.team_id,
        };
      });
    },

    async refresh(refreshToken: string): Promise<IssuedTokens> {
      return store.withLock("auth", async () => {
        const tokens = await loadTokens();
        const record = tokenIndex.get(sha256(refreshToken));
        if (!record || record.kind !== "refresh") throw Errors.unauthorized();
        if (record.revoked_reason) throw Errors.tokenRevoked(record.revoked_reason);
        const users = await loadUsers();
        const user = users.users.find((item) => item.user_id === record.user_id);
        if (!user) throw Errors.unauthorized();
        const kept = tokens.tokens.filter((item) => {
          if (item.sha256 === record.sha256) return false;
          if (item.user_id !== record.user_id || item.team_id !== record.team_id || item.kind !== "access") return true;
          return !item.expires_at || item.expires_at > now();
        });
        const issued = await issuePair(user, record.team_id, { tokens: kept });
        await saveTokens(issued.next);
        return { access_token: issued.access, refresh_token: issued.refresh, user: publicUser(user) };
      });
    },

    async revokeMember(userId: string, teamId: string): Promise<void> {
      await store.withLock("auth", async () => {
        const tokens = await loadTokens();
        let changed = false;
        const next = tokens.tokens.map((item) => {
          if (item.user_id !== userId || item.team_id !== teamId || item.revoked_reason) return item;
          changed = true;
          return { ...item, revoked_reason: "member_removed" as const };
        });
        if (changed) await saveTokens({ tokens: next });
        const codes = await loadCodes();
        await saveCodes({ codes: codes.codes.filter(item => item.user_id !== userId || item.team_id !== teamId) });
        const users = await loadUsers();
        await saveUsers({ users: users.users.filter(item => item.user_id !== userId || item.team_id !== teamId) });
      });
      opts?.publish?.([userId], { type: "token.revoked", team_id: teamId, reason: "member_removed" });
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;
