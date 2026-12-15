import { randomBytes } from "node:crypto";
import { isUtcOffset } from "../../../shared/time.js";
import { Errors, HubError } from "../shared/errors.js";
import {
  ConversationSchema,
  ConversationsFileSchema,
  parseName,
  ReadsFileSchema,
  TEAM_DISCUSSING,
  TeamFileSchema,
  type Conversation,
  type TeamFile,
  type TeamLanguage,
} from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";

export interface Actor {
  user_id: string;
  display_name: string;
  is_admin: boolean;
  team_id: string | null;
}

export interface TeamEvent {
  type: "team.changed" | "member.changed" | "read.updated" | "agent.changed";
  team_id: string;
  conversation_id?: string;
  seq?: number;
  user_id?: string;
  agent_type?: string;
  status?: string;
  error?: string;
  next_wake_at?: string | null;
}

function validSeg(value: string): boolean {
  return Boolean(value) && value !== "." && value !== ".." && !value.includes("/") && !value.includes("\\") && !value.includes("\0");
}

function teamIdOf(conversationId: string): string | null {
  const index = conversationId.lastIndexOf(".");
  if (index <= 0) return null;
  const teamId = conversationId.slice(0, index);
  const rest = conversationId.slice(index + 1);
  if (!validSeg(teamId) || !validSeg(rest)) return null;
  return teamId;
}

function newTeamId(): string {
  return `tm_${randomBytes(6).toString("hex")}`;
}

function newConversationId(teamId: string): string {
  return `${teamId}.${randomBytes(4).toString("hex")}`;
}

function memberPart(userId: string) {
  return { kind: "member" as const, member_id: userId };
}

function managerPart() {
  return { kind: "manager" as const, member_id: null };
}

function avatarPart(userId: string) {
  return { kind: "avatar" as const, member_id: userId };
}

export function selfAvatarConversation(conversations: Conversation[], userId: string): Conversation | undefined {
  return conversations.find((item) => item.type === "avatar_dm"
    && item.participants.some((part) => part.kind === "member" && part.member_id === userId)
    && item.participants.some((part) => part.kind === "avatar" && part.member_id === userId));
}

export function memberManagerDm(conversations: Conversation[], userId: string): Conversation | undefined {
  return conversations.find((item) => item.type === "manager_dm"
    && item.participants.some((part) => part.kind === "member" && part.member_id === userId));
}

export function avatarCanRead(conv: Conversation, userId: string): boolean {
  if (conv.participants.some((part) => part.kind === "avatar" && part.member_id === userId)) return true;
  return conv.type === "manager_dm"
    && conv.participants.some((part) => part.kind === "member" && part.member_id === userId);
}

function sameMembers(ids: string[], want: string[]): boolean {
  if (ids.length !== want.length) return false;
  const sorted = [...ids].sort();
  const expected = [...want].sort();
  return sorted.every((item, index) => item === expected[index]);
}

export function canRead(actor: Actor, conv: Conversation): boolean {
  if (actor.team_id && actor.team_id !== conv.team_id) return false;
  if (conv.participants.some((item) => item.kind === "member" && item.member_id === actor.user_id)) return true;
  return conv.readonly_viewers.includes(actor.user_id);
}

export function canSpeak(actor: Actor, conv: Conversation, as?: string): boolean {
  if (conv.closed) return false;
  if ((as ?? "member") !== "member") return false;
  return conv.participants.some((item) => item.kind === "member" && item.member_id === actor.user_id);
}

const READ_FLUSH_MS = 2_000;

export function createTeam(store: Store, deps: {
  now?: () => number;
  publish: (userIds: string[], event: TeamEvent) => void;
  appendSystem: (conversationId: string, text: string) => Promise<unknown>;
  revokeMember?: (userId: string, teamId: string) => Promise<void>;
  eraseTeam?: (teamId: string) => Promise<void>;
  issueInvite?: (teamId: string, displayName: string) => Promise<{
    invite_id: string;
    display_name: string;
    created_at: number;
    code: string;
  }>;
  revokeInvite?: (teamId: string, inviteId: string) => Promise<void>;
  hasPendingInvite?: (teamId: string, displayName: string) => Promise<boolean>;
  onTeamCreated?: (team: TeamFile) => Promise<void>;
  provision?: (teamId: string) => Promise<void>;
  deprovision?: (teamId: string) => Promise<void>;
  onMemberAdded?: (teamId: string, ownerId: string) => Promise<void>;
  onMemberRemoved?: (teamId: string, ownerId: string) => Promise<void>;
  onTeamPurged?: (teamId: string) => Promise<void>;
  onAgentEnabled?: (teamId: string, ownerId: string, type: "manager" | "avatar", enabled: boolean) => Promise<void>;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}) {
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = deps.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const reads = new Map<string, Map<string, Map<string, number>>>();
  const dirty = new Set<string>();
  const flushTimers = new Map<string, unknown>();
  const managerStates = new Map<string, string>();
  const avatarStates = new Map<string, string>();

  function isEnoent(err: unknown): boolean {
    return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
  }

  async function readTeam(teamId: string): Promise<TeamFile | null> {
    if (!validSeg(teamId)) return null;
    try {
      return await store.readJson(`teams/${teamId}/team.json`, TeamFileSchema);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  async function readConversations(teamId: string): Promise<Conversation[]> {
    if (!validSeg(teamId)) return [];
    try {
      return (await store.readJson(`teams/${teamId}/conversations.json`, ConversationsFileSchema)).conversations;
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
  }

  async function loadReads(teamId: string): Promise<Map<string, Map<string, number>>> {
    const found = reads.get(teamId);
    if (found) return found;
    const map = new Map<string, Map<string, number>>();
    try {
      const file = await store.readJson(`teams/${teamId}/reads.json`, ReadsFileSchema);
      for (const [userId, convs] of Object.entries(file.reads)) {
        map.set(userId, new Map(Object.entries(convs)));
      }
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    reads.set(teamId, map);
    return map;
  }

  async function ensureReads(teamId: string): Promise<Map<string, Map<string, number>>> {
    return store.withLock(`reads:${teamId}`, () => loadReads(teamId));
  }

  async function flushReads(teamId: string): Promise<void> {
    await store.withLock(`reads:${teamId}`, async () => {
      if (!dirty.has(teamId)) return;
      dirty.delete(teamId);
      const map = reads.get(teamId) ?? new Map<string, Map<string, number>>();
      const dumped: Record<string, Record<string, number>> = {};
      for (const [userId, convs] of map) dumped[userId] = Object.fromEntries(convs);
      await store.writeJson(`teams/${teamId}/reads.json`, { reads: dumped });
    });
  }

  function scheduleFlush(teamId: string): void {
    const prev = flushTimers.get(teamId);
    if (prev != null) cancel(prev);
    const handle = schedule(() => {
      flushTimers.delete(teamId);
      void flushReads(teamId);
    }, READ_FLUSH_MS);
    flushTimers.set(teamId, handle);
  }

  async function forgetTeam(teamId: string): Promise<void> {
    const handle = flushTimers.get(teamId);
    if (handle != null) cancel(handle);
    flushTimers.delete(teamId);
    managerStates.delete(teamId);
    for (const key of avatarStates.keys()) {
      if (key.startsWith(`${teamId}:`)) avatarStates.delete(key);
    }
    await store.withLock(`reads:${teamId}`, async () => {
      dirty.delete(teamId);
      reads.delete(teamId);
    });
  }

  async function reportAgentStatus(input: {
    team_id: string;
    agent_type: "manager" | "avatar";
    owner_id: string;
    status: string;
    error?: string;
    next_wake_at?: string | null;
  }): Promise<void> {
    if (input.agent_type === "manager") managerStates.set(input.team_id, input.status);
    else avatarStates.set(`${input.team_id}:${input.owner_id}`, input.status);
    deps.publish([input.owner_id], {
      type: "agent.changed",
      team_id: input.team_id,
      agent_type: input.agent_type,
      user_id: input.owner_id,
      status: input.status,
      error: input.error,
      next_wake_at: input.next_wake_at,
    });
  }

  function sandboxError(err: unknown): never {
    if (err instanceof HubError) throw err;
    throw Errors.sandboxFailed(err instanceof Error ? err.message : String(err));
  }

  async function purge(team: TeamFile): Promise<void> {
    if (deps.deprovision) {
      try {
        await deps.deprovision(team.team_id);
      } catch (err) {
        sandboxError(err);
      }
    }
    if (!deps.eraseTeam) throw new Error("eraseTeam 未装配");
    if (deps.onTeamPurged) await deps.onTeamPurged(team.team_id);
    await deps.eraseTeam(team.team_id);
    await forgetTeam(team.team_id);
    await store.withLock(`team:${team.team_id}`, async () => {
      await store.removeTeam(team.team_id);
    });
    deps.publish([team.owner_id], { type: "team.changed", team_id: team.team_id });
  }

  async function dropMember(teamId: string, userId: string, text: string): Promise<void> {
    const saved = await store.withLock(`team:${teamId}`, async () => {
      const team = await readTeam(teamId);
      if (!team) throw Errors.notFound();
      const target = team.members.find((item) => item.user_id === userId);
      if (!target) throw Errors.invalidRequest("不是该 team 成员");
      if (target.is_admin) throw Errors.forbidden();
      const conversations = await readConversations(teamId);
      const group = conversations.find((item) => item.type === "group");
      if (!group) throw Errors.notFound();
      const next = conversations.map((item) => {
        const involved = item.participants.some((part) => part.member_id === userId);
        if (item.type === "group") {
          return {
            ...item,
            participants: item.participants.filter((part) => !(part.kind === "member" && part.member_id === userId)),
          };
        }
        return involved ? { ...item, closed: true } : item;
      });
      const members = team.members.filter((item) => item.user_id !== userId);
      const former = team.former_members.some((item) => item.user_id === userId)
        ? team.former_members
        : [...team.former_members, { user_id: userId, display_name: target.display_name }];
      await store.writeJson(`teams/${teamId}/team.json`, { ...team, members, former_members: former });
      await store.writeJson(`teams/${teamId}/conversations.json`, { conversations: next });
      return { groupId: group.conversation_id, memberIds: members.map((item) => item.user_id) };
    });
    avatarStates.delete(`${teamId}:${userId}`);
    await deps.appendSystem(saved.groupId, text);
    if (deps.onMemberRemoved) await deps.onMemberRemoved(teamId, userId);
    if (!deps.revokeMember) throw new Error("revokeMember 未装配");
    await deps.revokeMember(userId, teamId);
    deps.publish([...saved.memberIds, userId], { type: "member.changed", team_id: teamId });
  }

  return {
    canRead,
    canSpeak,
    reportAgentStatus,

    getManagerStatus(teamId: string): string {
      return managerStates.get(teamId) ?? "idle";
    },

    getAvatarStatus(teamId: string, userId: string): string {
      return avatarStates.get(`${teamId}:${userId}`) ?? "idle";
    },

    async resetRunningForUser(userId: string): Promise<void> {
      for (const teamId of await store.listDir("teams")) {
        const team = await readTeam(teamId);
        if (!team) continue;
        const mgr = managerStates.get(teamId);
        if (team.owner_id === userId && (mgr === "running" || mgr === "queued")) {
          await reportAgentStatus({ team_id: teamId, agent_type: "manager", owner_id: userId, status: "idle" });
        }
        const av = avatarStates.get(`${teamId}:${userId}`);
        if (av === "running" || av === "queued") {
          await reportAgentStatus({ team_id: teamId, agent_type: "avatar", owner_id: userId, status: "idle" });
        }
      }
    },

    async listConversations(teamId: string): Promise<Conversation[]> {
      return readConversations(teamId);
    },

    async getConversation(conversationId: string): Promise<Conversation | null> {
      const teamId = teamIdOf(conversationId);
      if (!teamId) return null;
      const found = (await readConversations(teamId)).find((item) => item.conversation_id === conversationId);
      return found ? ConversationSchema.parse(found) : null;
    },

    async createTeam(actor: Actor, name: string, utcOffset: number, language: TeamLanguage = "en"): Promise<TeamFile> {
      if (!actor.is_admin) throw Errors.forbidden();
      if (!isUtcOffset(utcOffset)) throw Errors.invalidRequest("时区无效");
      if (language !== "en" && language !== "zh-CN") throw Errors.invalidRequest("语言无效");
      const trimmed = parseName(name);
      const teamId = newTeamId();
      const team: TeamFile = {
        team_id: teamId,
        owner_id: actor.user_id,
        name: trimmed,
        utc_offset: utcOffset,
        language,
        status: TEAM_DISCUSSING,
        manager_enabled: false,
        members: [{ user_id: actor.user_id, display_name: parseName(actor.display_name), is_admin: true, avatar_enabled: false }],
        former_members: [],
        created_at: now(),
      };
      const conversations: Conversation[] = [
        {
          conversation_id: newConversationId(teamId),
          team_id: teamId,
          type: "group",
          participants: [memberPart(actor.user_id), managerPart()],
          readonly_viewers: [],
          closed: false,
        },
        {
          conversation_id: newConversationId(teamId),
          team_id: teamId,
          type: "manager_dm",
          participants: [memberPart(actor.user_id), managerPart()],
          readonly_viewers: [],
          closed: false,
        },
      ];
      await store.withLock(`owner:${actor.user_id}`, async () => {
        for (const id of await store.listDir("teams")) {
          const existing = await readTeam(id);
          if (existing?.owner_id === actor.user_id && existing.name === trimmed) {
            throw Errors.invalidRequest("你名下已有这个 team");
          }
        }
        await store.withLock(`team:${teamId}`, async () => {
          await store.writeJson(`teams/${teamId}/team.json`, team);
          await store.writeJson(`teams/${teamId}/conversations.json`, { conversations });
        });
      });
      if (deps.provision) {
        try {
          await deps.provision(team.team_id);
        } catch (err) {
          await store.removeTeam(team.team_id).catch(() => undefined);
          if (deps.deprovision) await deps.deprovision(team.team_id).catch(() => undefined);
          sandboxError(err);
        }
      }
      deps.publish([actor.user_id], { type: "team.changed", team_id: teamId });
      if (deps.onTeamCreated) await deps.onTeamCreated(team);
      return team;
    },

    async getTeam(teamId: string): Promise<TeamFile | null> {
      return readTeam(teamId);
    },

    async addMember(teamId: string, user: { user_id: string; display_name: string }): Promise<void> {
      const saved = await store.withLock(`team:${teamId}`, async () => {
        const team = await readTeam(teamId);
        if (!team) throw Errors.notFound();
        const displayName = parseName(user.display_name);
        if (team.members.some((item) => item.user_id === user.user_id)) throw Errors.invalidRequest("已在 team 中");
        if (team.members.some((item) => item.display_name === displayName)) throw Errors.invalidRequest("成员名称已存在");
        const admin = team.members.find((item) => item.is_admin);
        const nextTeam: TeamFile = {
          ...team,
          members: [...team.members, { user_id: user.user_id, display_name: displayName, is_admin: false, avatar_enabled: false }],
        };
        const conversations = await readConversations(teamId);
        const group = conversations.find((item) => item.type === "group");
        if (!group) throw Errors.notFound();
        const next = conversations.map((item) => item.conversation_id === group.conversation_id
          ? { ...item, participants: [...item.participants, memberPart(user.user_id)] }
          : item);
        next.push({
          conversation_id: newConversationId(teamId),
          team_id: teamId,
          type: "manager_dm",
          participants: [memberPart(user.user_id), managerPart()],
          readonly_viewers: admin ? [admin.user_id] : [],
          closed: false,
        });
        next.push({
          conversation_id: newConversationId(teamId),
          team_id: teamId,
          type: "avatar_dm",
          participants: [memberPart(user.user_id), avatarPart(user.user_id)],
          readonly_viewers: [],
          closed: false,
        });
        await store.writeJson(`teams/${teamId}/team.json`, nextTeam);
        await store.writeJson(`teams/${teamId}/conversations.json`, { conversations: next });
        return { groupId: group.conversation_id, memberIds: nextTeam.members.map((item) => item.user_id), displayName };
      });
      await deps.appendSystem(saved.groupId, `${saved.displayName} 已加入 team`);
      deps.publish(saved.memberIds, { type: "member.changed", team_id: teamId });
      if (deps.onMemberAdded) await deps.onMemberAdded(teamId, user.user_id);
    },

    async setStatus(teamId: string, status: TeamFile["status"]): Promise<void> {
      await store.withLock(`team:${teamId}`, async () => {
        const current = await readTeam(teamId);
        if (!current) throw Errors.notFound();
        if (current.status === status) return;
        await store.writeJson(`teams/${teamId}/team.json`, TeamFileSchema.parse({ ...current, status }));
      });
    },

    async ensureMemberName(teamId: string, displayNameRaw: string): Promise<void> {
      const team = await readTeam(teamId);
      if (!team) throw Errors.notFound();
      const displayName = parseName(displayNameRaw);
      if (team.members.some((item) => item.display_name === displayName)) {
        throw Errors.invalidRequest("成员名称已存在");
      }
    },

    async createInvite(actor: Actor, teamId: string, displayName: string): Promise<{
      invite_id: string;
      display_name: string;
      created_at: number;
      utc_offset: number;
      code: string;
    }> {
      if (!actor.is_admin) throw Errors.forbidden();
      const name = parseName(displayName);
      const saved = await store.withLock(`team:${teamId}`, async () => {
        const team = await readTeam(teamId);
        if (!team) throw Errors.notFound();
        if (team.owner_id !== actor.user_id) throw Errors.forbidden();
        if (team.members.some((item) => item.display_name === name)) {
          throw Errors.invalidRequest("成员名称已存在");
        }
        if (!deps.issueInvite) throw new Error("issueInvite 未装配");
        const issued = await deps.issueInvite(teamId, name);
        return {
          ...issued,
          utc_offset: team.utc_offset,
          memberIds: team.members.map((item) => item.user_id),
        };
      });
      deps.publish(saved.memberIds, { type: "member.changed", team_id: teamId });
      return {
        invite_id: saved.invite_id,
        display_name: saved.display_name,
        created_at: saved.created_at,
        utc_offset: saved.utc_offset,
        code: saved.code,
      };
    },

    async removeInvite(actor: Actor, teamId: string, inviteId: string): Promise<void> {
      if (!actor.is_admin) throw Errors.forbidden();
      const memberIds = await store.withLock(`team:${teamId}`, async () => {
        const team = await readTeam(teamId);
        if (!team) throw Errors.notFound();
        if (team.owner_id !== actor.user_id) throw Errors.forbidden();
        if (!deps.revokeInvite) throw new Error("revokeInvite 未装配");
        await deps.revokeInvite(teamId, inviteId);
        return team.members.map((item) => item.user_id);
      });
      deps.publish(memberIds, { type: "member.changed", team_id: teamId });
    },

    async assertAdmin(actor: Actor, teamId: string): Promise<TeamFile> {
      if (!actor.is_admin) throw Errors.forbidden();
      const team = await readTeam(teamId);
      if (!team) throw Errors.notFound();
      if (team.owner_id !== actor.user_id) throw Errors.forbidden();
      return team;
    },

    async assertMember(teamId: string, userId: string): Promise<{ user_id: string; display_name: string }> {
      const team = await readTeam(teamId);
      if (!team) throw Errors.notFound();
      const member = team.members.find((item) => item.user_id === userId);
      if (!member) throw Errors.invalidRequest("不是该 team 成员");
      if (member.is_admin) throw Errors.forbidden();
      return { user_id: member.user_id, display_name: member.display_name };
    },

    async adminOf(teamId: string): Promise<string | null> {
      const team = await readTeam(teamId);
      return team?.members.find((item) => item.is_admin)?.user_id ?? null;
    },

    async roster(): Promise<{ team_id: string; user_ids: string[] }[]> {
      const ids = await store.listDir("teams");
      const out: { team_id: string; user_ids: string[] }[] = [];
      for (const teamId of ids) {
        const team = await readTeam(teamId);
        if (team) out.push({ team_id: teamId, user_ids: team.members.map((item) => item.user_id) });
      }
      return out;
    },

    async restore(): Promise<void> {
      for (const teamId of await store.listDir("teams")) await ensureReads(teamId);
    },

    stop(): void {
      for (const [teamId, handle] of flushTimers) {
        cancel(handle);
        flushTimers.delete(teamId);
        void flushReads(teamId);
      }
    },

    async avatarOf(teamId: string, userId: string): Promise<{ enabled: boolean; display_name: string } | null> {
      const team = await readTeam(teamId);
      const member = team?.members.find((item) => item.user_id === userId);
      if (!member) return null;
      return { enabled: member.avatar_enabled, display_name: member.display_name };
    },

    async setAgentEnabled(actor: Actor, teamId: string, enabled: boolean): Promise<{ enabled: boolean; changed: boolean }> {
      const saved = await store.withLock(`team:${teamId}`, async () => {
        const team = await readTeam(teamId);
        if (!team) throw Errors.notFound();
        if (actor.team_id && actor.team_id !== teamId) throw Errors.forbidden();
        const self = team.members.find((item) => item.user_id === actor.user_id);
        if (!self) throw Errors.forbidden();
        if (actor.is_admin) {
          if (team.owner_id !== actor.user_id) throw Errors.forbidden();
          if (team.manager_enabled === enabled) {
            return { kind: "manager" as const, enabled, changed: false, ownerId: team.owner_id, memberIds: [] as string[] };
          }
          await store.writeJson(`teams/${teamId}/team.json`, { ...team, manager_enabled: enabled });
          return {
            kind: "manager" as const,
            enabled,
            changed: true,
            ownerId: team.owner_id,
            memberIds: team.members.map((item) => item.user_id),
          };
        }
        if (self.avatar_enabled === enabled) {
          return { kind: "avatar" as const, enabled, changed: false, ownerId: actor.user_id, memberIds: [] as string[] };
        }
        const members = team.members.map((item) => (
          item.user_id === actor.user_id ? { ...item, avatar_enabled: enabled } : item
        ));
        await store.writeJson(`teams/${teamId}/team.json`, { ...team, members });
        return {
          kind: "avatar" as const,
          enabled,
          changed: true,
          ownerId: actor.user_id,
          memberIds: members.map((item) => item.user_id),
        };
      });
      if (!saved.changed) return { enabled: saved.enabled, changed: false };
      deps.publish(saved.memberIds, { type: saved.kind === "avatar" ? "member.changed" : "team.changed", team_id: teamId });
      if (!enabled && !deps.provision) {
        await reportAgentStatus({ team_id: teamId, agent_type: saved.kind, owner_id: saved.ownerId, status: "idle" });
      }
      if (deps.onAgentEnabled) await deps.onAgentEnabled(teamId, saved.ownerId, saved.kind, enabled);
      return { enabled, changed: true };
    },

    async openConversation(actor: Actor, teamId: string, input: { type: "member_dm" | "avatar_dm" | "manager_avatar"; peer: string }): Promise<Conversation> {
      const saved = await store.withLock(`team:${teamId}`, async () => {
        const team = await readTeam(teamId);
        if (!team) throw Errors.notFound();
        if (actor.team_id && actor.team_id !== teamId) throw Errors.forbidden();
        const self = team.members.find((item) => item.user_id === actor.user_id);
        if (!self) throw Errors.forbidden();
        const peer = team.members.find((item) => item.user_id === input.peer);
        if (!peer) throw Errors.invalidRequest("对方不是该 team 成员");
        const conversations = await readConversations(teamId);
        const foundOf = (type: Conversation["type"], ids: string[]) => conversations.find((item) => {
          if (item.type !== type) return false;
          const have = item.participants.flatMap((part) => part.member_id ? [part.member_id] : []);
          return sameMembers(have, ids);
        });
        if (input.type === "member_dm") {
          if (input.peer === actor.user_id) throw Errors.invalidRequest("不能和自己私聊");
          const found = foundOf("member_dm", [actor.user_id, input.peer]);
          if (found) return { conv: found, notify: [] as string[] };
          const conv: Conversation = {
            conversation_id: newConversationId(teamId),
            team_id: teamId,
            type: "member_dm",
            participants: [memberPart(actor.user_id), memberPart(input.peer)],
            readonly_viewers: [],
            closed: false,
          };
          await store.writeJson(`teams/${teamId}/conversations.json`, { conversations: [...conversations, conv] });
          return { conv, notify: [actor.user_id, input.peer] };
        }
        if (!peer.avatar_enabled) throw Errors.invalidRequest("avatar 未启用");
        if (input.type === "avatar_dm") {
          if (input.peer === actor.user_id) throw Errors.invalidRequest("不能和自己的 avatar 私聊");
          const found = conversations.find((item) => item.type === "avatar_dm"
            && item.participants.some((part) => part.kind === "member" && part.member_id === actor.user_id)
            && item.participants.some((part) => part.kind === "avatar" && part.member_id === input.peer));
          if (found) return { conv: found, notify: [] as string[] };
          const conv: Conversation = {
            conversation_id: newConversationId(teamId),
            team_id: teamId,
            type: "avatar_dm",
            participants: [memberPart(actor.user_id), avatarPart(input.peer)],
            readonly_viewers: [input.peer],
            closed: false,
          };
          await store.writeJson(`teams/${teamId}/conversations.json`, { conversations: [...conversations, conv] });
          return { conv, notify: [actor.user_id, input.peer] };
        }
        const ownerOpen = !self.is_admin && input.peer === actor.user_id;
        if (!self.is_admin && !ownerOpen) throw Errors.forbidden();
        const found = foundOf("manager_avatar", [input.peer]);
        if (found) return { conv: found, notify: [] as string[] };
        const adminId = team.members.find((item) => item.is_admin)?.user_id;
        const viewers = [...new Set([adminId, input.peer].filter((id): id is string => Boolean(id)))];
        const conv: Conversation = {
          conversation_id: newConversationId(teamId),
          team_id: teamId,
          type: "manager_avatar",
          participants: [managerPart(), avatarPart(input.peer)],
          readonly_viewers: viewers,
          closed: false,
        };
        await store.writeJson(`teams/${teamId}/conversations.json`, { conversations: [...conversations, conv] });
        return { conv, notify: viewers };
      });
      if (saved.notify.length) deps.publish(saved.notify, { type: "team.changed", team_id: teamId });
      return saved.conv;
    },

    async readSeq(userId: string, conversationId: string): Promise<number> {
      const teamId = teamIdOf(conversationId);
      if (!teamId) return 0;
      const map = await ensureReads(teamId);
      return map.get(userId)?.get(conversationId) ?? 0;
    },

    async markRead(actor: Actor, conversationId: string, seq: number): Promise<number> {
      const conv = await this.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      if (!canRead(actor, conv)) throw Errors.forbidden();
      if (!Number.isInteger(seq) || seq < 1) throw Errors.invalidRequest("seq 无效");
      let changed = false;
      const next = await store.withLock(`reads:${conv.team_id}`, async () => {
        const map = await loadReads(conv.team_id);
        const mine = map.get(actor.user_id) ?? new Map<string, number>();
        map.set(actor.user_id, mine);
        const current = mine.get(conversationId) ?? 0;
        if (seq <= current) return current;
        mine.set(conversationId, seq);
        dirty.add(conv.team_id);
        changed = true;
        return seq;
      });
      if (changed) {
        scheduleFlush(conv.team_id);
        deps.publish([actor.user_id], { type: "read.updated", team_id: conv.team_id, conversation_id: conversationId, seq });
      }
      return next;
    },

    async leave(actor: Actor, teamId: string): Promise<void> {
      if (actor.is_admin) throw Errors.forbidden();
      if (actor.team_id && actor.team_id !== teamId) throw Errors.forbidden();
      const team = await readTeam(teamId);
      const self = team?.members.find((item) => item.user_id === actor.user_id);
      if (!self) throw Errors.forbidden();
      await dropMember(teamId, actor.user_id, `${self.display_name} 已退出 team`);
    },

    async renameMember(actor: Actor, teamId: string, userId: string, displayName: string): Promise<string> {
      if (!actor.is_admin) throw Errors.forbidden();
      const name = parseName(displayName);
      const memberIds = await store.withLock(`team:${teamId}`, async () => {
        const team = await readTeam(teamId);
        if (!team) throw Errors.notFound();
        if (team.owner_id !== actor.user_id) throw Errors.forbidden();
        const target = team.members.find((item) => item.user_id === userId);
        if (!target) throw Errors.invalidRequest("不是该 team 成员");
        if (target.display_name === name) return null;
        if (team.members.some((item) => item.user_id !== userId && item.display_name === name)) {
          throw Errors.invalidRequest("成员名称已存在");
        }
        if (deps.hasPendingInvite && await deps.hasPendingInvite(teamId, name)) {
          throw Errors.invalidRequest("成员名称已存在");
        }
        const next = TeamFileSchema.parse({
          ...team,
          members: team.members.map((item) => item.user_id === userId ? { ...item, display_name: name } : item),
        });
        await store.writeJson(`teams/${teamId}/team.json`, next);
        return next.members.map((item) => item.user_id);
      });
      if (memberIds) deps.publish(memberIds, { type: "member.changed", team_id: teamId });
      return name;
    },

    async removeMember(actor: Actor, teamId: string, userId: string): Promise<void> {
      await this.assertAdmin(actor, teamId);
      const team = await readTeam(teamId);
      const target = team?.members.find((item) => item.user_id === userId);
      if (!target) throw Errors.invalidRequest("不是该 team 成员");
      if (target.is_admin) throw Errors.forbidden();
      await dropMember(teamId, userId, `${target.display_name} 已被移除`);
    },

    async countOwned(ownerId: string): Promise<number> {
      let count = 0;
      for (const teamId of await store.listDir("teams")) {
        const team = await readTeam(teamId);
        if (team?.owner_id === ownerId) count += 1;
      }
      return count;
    },

    async deleteTeam(actor: Actor, teamId: string): Promise<void> {
      const team = await readTeam(teamId);
      if (!team) throw Errors.notFound();
      if (!actor.is_admin || team.owner_id !== actor.user_id) throw Errors.forbidden();
      await purge(team);
    },

    async purgeOwned(ownerId: string): Promise<void> {
      const owned: TeamFile[] = [];
      for (const teamId of await store.listDir("teams")) {
        const team = await readTeam(teamId);
        if (team?.owner_id === ownerId) owned.push(team);
      }
      for (const team of owned) await purge(team);
    },

    async listFor(actor: Actor): Promise<{ team: TeamFile; conversations: Conversation[]; role: "admin" | "member" }[]> {
      const ids = actor.is_admin ? await store.listDir("teams") : (actor.team_id ? [actor.team_id] : []);
      const out: { team: TeamFile; conversations: Conversation[]; role: "admin" | "member" }[] = [];
      for (const teamId of ids) {
        const team = await readTeam(teamId);
        if (!team) continue;
        if (actor.is_admin) {
          if (team.owner_id !== actor.user_id) continue;
        } else if (!team.members.some((item) => item.user_id === actor.user_id)) continue;
        const conversations = (await readConversations(teamId)).filter((item) => canRead(actor, item));
        out.push({ team, conversations, role: actor.is_admin ? "admin" : "member" });
      }
      return out;
    },
  };
}

export type TeamModule = ReturnType<typeof createTeam>;
