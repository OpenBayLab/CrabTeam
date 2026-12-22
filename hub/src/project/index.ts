import { randomBytes } from "node:crypto";
import { isUtcOffset } from "../../../shared/time.js";
import { Errors, HubError } from "../shared/errors.js";
import { allocateId } from "../shared/ids.js";
import {
  ConversationSchema,
  ConversationsFileSchema,
  parseName,
  ReadsFileSchema,
  PROJECT_DISCUSSING,
  ProjectFileSchema,
  type Conversation,
  type ProjectFile,
  type ProjectLanguage,
} from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";

import type { Identity } from "../auth/index.js";
import { createLifetime } from "./lifetime.js";

export type Actor = Identity;

type AgentProgress = { started_ms: number; step: number; action: string };
type AgentState = { status: string; progress?: AgentProgress };

export interface ProjectEvent {
  progress?: AgentProgress;
  type: "project.changed" | "project.removed" | "member.changed" | "read.updated" | "agent.changed";
  project_id: string;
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

function projectIdOf(conversationId: string): string | null {
  const index = conversationId.lastIndexOf(".");
  if (index <= 0) return null;
  const projectId = conversationId.slice(0, index);
  const rest = conversationId.slice(index + 1);
  if (!validSeg(projectId) || !validSeg(rest)) return null;
  return projectId;
}

function newConversationId(projectId: string): string {
  return `${projectId}.${randomBytes(4).toString("hex")}`;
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
  if (conv.participants.some((item) => item.kind === "member" && item.member_id === actor.user_id)) return true;
  return conv.readonly_viewers.includes(actor.user_id);
}

export function canSpeak(actor: Actor, conv: Conversation, as?: string): boolean {
  if (conv.closed) return false;
  if ((as ?? "member") !== "member") return false;
  return conv.participants.some((item) => item.kind === "member" && item.member_id === actor.user_id);
}

export async function assertConversationRead(
  actor: Actor, conv: Conversation, as: string | undefined,
  checkAdmin: (actor: Actor, projectId: string) => Promise<unknown>,
  avatarOf: (projectId: string, userId: string) => Promise<{ enabled: boolean } | null>,
) {
  if (as === "manager") {
    await checkAdmin(actor, conv.project_id);
    if (!conv.participants.some(p => p.kind === "manager")) throw Errors.forbidden();
  } else if (as === "avatar") {
    if (!(await avatarOf(conv.project_id, actor.user_id))?.enabled || !avatarCanRead(conv, actor.user_id)) throw Errors.forbidden();
  } else if (!canRead(actor, conv)) throw Errors.forbidden();
}

const READ_FLUSH_MS = 2_000;

export function createProject(store: Store, deps: {
  now?: () => number;
  publish: (userIds: string[], event: ProjectEvent) => void;
  appendSystem: (conversationId: string, text: string) => Promise<unknown>;
  onProjectCreated?: (project: ProjectFile) => Promise<void>;
  provision?: (projectId: string) => Promise<void>;
  deprovision?: (projectId: string) => Promise<void>;
  onMemberAdded?: (projectId: string, ownerId: string) => Promise<void>;
  onMemberRemoved?: (projectId: string, ownerId: string) => Promise<void>;
  onProjectPurged?: (projectId: string) => Promise<void>;
  onAgentEnabled?: (projectId: string, ownerId: string, type: "manager" | "avatar", enabled: boolean) => Promise<void>;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}) {
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = deps.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const lifetime = createLifetime();
  const reads = new Map<string, Map<string, Map<string, number>>>();
  const dirty = new Set<string>();
  const flushTimers = new Map<string, unknown>();
  const managerStates = new Map<string, AgentState>();
  const avatarStates = new Map<string, AgentState>();

  function inScope(actor: Actor, project: ProjectFile) {
    if (actor.is_admin && actor.team_id === null) return actor.user_id === project.owner_id;
    return actor.team_id === project.team_id && (!actor.is_admin || actor.user_id === project.owner_id);
  }

  async function visibleTo(actor: Actor, projectId: string) {
    const project = await readProject(projectId);
    if (!project || !inScope(actor, project)) return null;
    if (!project.members.some(member => member.user_id === actor.user_id)) return null;
    const conversations = (await readConversations(projectId)).filter(item => canRead(actor, item));
    return { project, conversations, role: actor.is_admin ? "admin" as const : "member" as const };
  }

  function isEnoent(err: unknown): boolean {
    return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
  }

  const catalog = new Map<string, ProjectFile>();
  const byMember = new Map<string, Set<string>>();

  function removeIndex(id: string) {
    const row = catalog.get(id);
    if (!row) return;
    for (const member of row.members) {
      const ids = byMember.get(member.user_id);
      ids?.delete(id);
      if (!ids?.size) byMember.delete(member.user_id);
    }
    catalog.delete(id);
  }

  function indexProject(row: ProjectFile) {
    removeIndex(row.project_id);
    catalog.set(row.project_id, row);
    for (const member of row.members) {
      const ids = byMember.get(member.user_id) ?? new Set();
      ids.add(row.project_id);
      byMember.set(member.user_id, ids);
    }
  }

  async function saveProject(row: ProjectFile) {
    await store.writeJson(`projects/${row.project_id}/project.json`, row);
    indexProject(row);
  }

  async function readProject(projectId: string): Promise<ProjectFile | null> {
    if (!validSeg(projectId)) return null;
    try {
      const cached = catalog.get(projectId);
      if (cached) return cached;
      const row = await store.readJson(`projects/${projectId}/project.json`, ProjectFileSchema);
      indexProject(row);
      return row;
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  async function readConversations(projectId: string): Promise<Conversation[]> {
    if (!validSeg(projectId)) return [];
    try {
      return (await store.readJson(`projects/${projectId}/conversations.json`, ConversationsFileSchema)).conversations;
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
  }

  async function checkProjectName(teamId: string, name: string, exceptId?: string) {
    for (const id of catalog.keys()) {
      if (id === exceptId) continue;
      const existing = await readProject(id);
      if (existing?.team_id === teamId && existing.name === name) throw Errors.invalidRequest("项目名称已存在");
    }
  }

  async function loadReads(projectId: string): Promise<Map<string, Map<string, number>>> {
    const found = reads.get(projectId);
    if (found) return found;
    const map = new Map<string, Map<string, number>>();
    try {
      const file = await store.readJson(`projects/${projectId}/reads.json`, ReadsFileSchema);
      for (const [userId, convs] of Object.entries(file.reads)) {
        map.set(userId, new Map(Object.entries(convs)));
      }
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    reads.set(projectId, map);
    return map;
  }

  async function ensureReads(projectId: string): Promise<Map<string, Map<string, number>>> {
    return store.withLock(`reads:${projectId}`, () => loadReads(projectId));
  }

  async function flushReads(projectId: string): Promise<void> {
    await store.withLock(`reads:${projectId}`, async () => {
      if (!dirty.has(projectId)) return;
      const map = reads.get(projectId) ?? new Map<string, Map<string, number>>();
      const dumped: Record<string, Record<string, number>> = {};
      for (const [userId, convs] of map) dumped[userId] = Object.fromEntries(convs);
      await store.writeJson(`projects/${projectId}/reads.json`, { reads: dumped });
      dirty.delete(projectId);
    });
  }

  function scheduleFlush(projectId: string): void {
    const prev = flushTimers.get(projectId);
    if (prev != null) cancel(prev);
    const handle = schedule(() => {
      flushTimers.delete(projectId);
      void flushReads(projectId);
    }, READ_FLUSH_MS);
    flushTimers.set(projectId, handle);
  }

  async function forgetProject(projectId: string): Promise<void> {
    const handle = flushTimers.get(projectId);
    if (handle != null) cancel(handle);
    flushTimers.delete(projectId);
    managerStates.delete(projectId);
    for (const key of avatarStates.keys()) {
      if (key.startsWith(`${projectId}:`)) avatarStates.delete(key);
    }
    await store.withLock(`reads:${projectId}`, async () => {
      dirty.delete(projectId);
      reads.delete(projectId);
    });
  }

  async function reportAgentStatus(input: {
    project_id: string;
    agent_type: "manager" | "avatar";
    owner_id: string;
    status: string;
    progress?: AgentProgress;
    error?: string;
    next_wake_at?: string | null;
  }): Promise<void> {
    const state = { status: input.status, progress: input.status === "running" ? input.progress : undefined };
    if (input.agent_type === "manager") managerStates.set(input.project_id, state);
    else avatarStates.set(`${input.project_id}:${input.owner_id}`, state);
    deps.publish([input.owner_id], {
      type: "agent.changed",
      project_id: input.project_id,
      agent_type: input.agent_type,
      user_id: input.owner_id,
      ...state,
      error: input.error,
      next_wake_at: input.next_wake_at,
    });
  }

  function sandboxError(err: unknown): never {
    if (err instanceof HubError) throw err;
    throw Errors.sandboxFailed(err instanceof Error ? err.message : String(err));
  }

  function purge(project: ProjectFile) {
    return lifetime.close(project.project_id, () => removeProject(project));
  }

  async function removeProject(project: ProjectFile): Promise<void> {
    if (deps.deprovision) {
      try {
        await deps.deprovision(project.project_id);
      } catch (err) {
        sandboxError(err);
      }
    }
    if (deps.onProjectPurged) await deps.onProjectPurged(project.project_id);
    await forgetProject(project.project_id);
    await store.withLock(`project:${project.project_id}`, async () => {
      await store.removeProject(project.project_id);
      removeIndex(project.project_id);
    });
    deps.publish(project.members.map(member => member.user_id), { type: "project.removed", project_id: project.project_id });
  }

  async function dropMember(projectId: string, userId: string, text: string): Promise<void> {
    const saved = await store.withLock(`project:${projectId}`, async () => {
      const project = await readProject(projectId);
      if (!project) throw Errors.notFound();
      const target = project.members.find((item) => item.user_id === userId);
      if (!target) throw Errors.invalidRequest("不是该项目成员");
      if (target.is_admin) throw Errors.forbidden();
      const conversations = await readConversations(projectId);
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
      const members = project.members.filter((item) => item.user_id !== userId);
      const former = project.former_members.some((item) => item.user_id === userId)
        ? project.former_members
        : [...project.former_members, { user_id: userId, display_name: target.display_name }];
      await saveProject({ ...project, members, former_members: former });
      await store.writeJson(`projects/${projectId}/conversations.json`, { conversations: next });
      return { groupId: group.conversation_id, memberIds: members.map((item) => item.user_id) };
    });
    avatarStates.delete(`${projectId}:${userId}`);
    await deps.appendSystem(saved.groupId, text);
    if (deps.onMemberRemoved) await deps.onMemberRemoved(projectId, userId);
    deps.publish([userId], { type: "project.removed", project_id: projectId });
    deps.publish(saved.memberIds, { type: "member.changed", project_id: projectId });
  }

  return {
    canRead,
    canSpeak,
    reportAgentStatus,

    ownProgress(projectId: string, userId: string, admin: boolean) {
      return (admin ? managerStates.get(projectId) : avatarStates.get(`${projectId}:${userId}`))?.progress;
    },

    getManagerStatus(projectId: string): string {
      return managerStates.get(projectId)?.status ?? "idle";
    },

    getAvatarStatus(projectId: string, userId: string): string {
      return avatarStates.get(`${projectId}:${userId}`)?.status ?? "idle";
    },

    async resetRunningForUser(userId: string): Promise<void> {
      for (const projectId of byMember.get(userId) ?? []) {
        const project = await readProject(projectId);
        if (!project) continue;
        const mgr = managerStates.get(projectId)?.status;
        if (project.owner_id === userId && (mgr === "running" || mgr === "queued")) {
          await reportAgentStatus({ project_id: projectId, agent_type: "manager", owner_id: userId, status: "idle" });
        }
        const av = avatarStates.get(`${projectId}:${userId}`)?.status;
        if (av === "running" || av === "queued") {
          await reportAgentStatus({ project_id: projectId, agent_type: "avatar", owner_id: userId, status: "idle" });
        }
      }
    },

    async listConversations(projectId: string): Promise<Conversation[]> {
      return readConversations(projectId);
    },

    async getConversation(conversationId: string): Promise<Conversation | null> {
      const projectId = projectIdOf(conversationId);
      if (!projectId) return null;
      const found = (await readConversations(projectId)).find((item) => item.conversation_id === conversationId);
      return found ? ConversationSchema.parse(found) : null;
    },

    async createProject(actor: Actor, name: string, utcOffset: number, language: ProjectLanguage = "en"): Promise<ProjectFile> {
      if (!actor.is_admin || !actor.team_id) throw Errors.forbidden();
      if (!isUtcOffset(utcOffset)) throw Errors.invalidRequest("时区无效");
      if (language !== "en" && language !== "zh-CN") throw Errors.invalidRequest("语言无效");
      const trimmed = parseName(name);
      const projectId = await allocateId(store, "p");
      const project: ProjectFile = {
        team_id: actor.team_id,
        invite_ids: [],
        project_id: projectId,
        owner_id: actor.user_id,
        name: trimmed,
        utc_offset: utcOffset,
        language,
        status: PROJECT_DISCUSSING,
        manager_enabled: false,
        members: [{ user_id: actor.user_id, display_name: parseName(actor.display_name), is_admin: true, avatar_enabled: false }],
        former_members: [],
        created_at: now(),
      };
      const conversations: Conversation[] = [
        {
          conversation_id: newConversationId(projectId),
          project_id: projectId,
          type: "group",
          participants: [memberPart(actor.user_id), managerPart()],
          readonly_viewers: [],
          closed: false,
        },
        {
          conversation_id: newConversationId(projectId),
          project_id: projectId,
          type: "manager_dm",
          participants: [memberPart(actor.user_id), managerPart()],
          readonly_viewers: [],
          closed: false,
        },
      ];
      await store.withLock(`owner:${actor.user_id}`, async () => {
        await checkProjectName(project.team_id, trimmed);
        await store.withLock(`project:${projectId}`, async () => {
          await saveProject(project);
          await store.writeJson(`projects/${projectId}/conversations.json`, { conversations });
        });
      });
      if (deps.provision) {
        try {
          await deps.provision(project.project_id);
        } catch (err) {
          await store.removeProject(project.project_id).catch(() => undefined);
          removeIndex(project.project_id);
          sandboxError(err);
        }
      }
      deps.publish([actor.user_id], { type: "project.changed", project_id: projectId });
      if (deps.onProjectCreated) await deps.onProjectCreated(project);
      return project;
    },

    async renameProject(actor: Actor, projectId: string, raw: string): Promise<string> {
      const name = parseName(raw);
      const recipients = await store.withLock(`owner:${actor.user_id}`, () => store.withLock(`project:${projectId}`, async () => {
        const project = await this.assertAdmin(actor, projectId);
        if (project.name === name) return [];
        await checkProjectName(project.team_id, name, projectId);
        await saveProject({ ...project, name });
        return project.members.map(m => m.user_id);
      }));
      if (recipients.length) deps.publish(recipients, { type: "project.changed", project_id: projectId });
      return name;
    },

    async getProject(projectId: string): Promise<ProjectFile | null> {
      return readProject(projectId);
    },

    async addMember(projectId: string, user: { user_id: string; display_name: string }): Promise<void> {
      const saved = await store.withLock(`project:${projectId}`, async () => {
        const project = await readProject(projectId);
        if (!project) throw Errors.notFound();
        const displayName = parseName(user.display_name);
        if (project.members.some((item) => item.user_id === user.user_id)) throw Errors.invalidRequest("已在项目中");
        if (project.members.some((item) => item.display_name === displayName)) throw Errors.invalidRequest("成员名称已存在");
        const admin = project.members.find((item) => item.is_admin);
        const nextProject: ProjectFile = {
          ...project,
          former_members: project.former_members.filter(m => m.user_id !== user.user_id),
          members: [...project.members, { user_id: user.user_id, display_name: displayName, is_admin: false, avatar_enabled: false }],
        };
        const conversations = await readConversations(projectId);
        const group = conversations.find((item) => item.type === "group");
        if (!group) throw Errors.notFound();
        const next = conversations.map((item) => item.conversation_id === group.conversation_id
          ? { ...item, participants: [...item.participants, memberPart(user.user_id)] }
          : item);
        const active = new Set(nextProject.members.map(m => m.user_id));
        for (const conv of next) {
          if (conv.closed && conv.participants.every(p => !p.member_id || active.has(p.member_id))) conv.closed = false;
        }
        if (!memberManagerDm(next, user.user_id)) next.push({
          conversation_id: newConversationId(projectId),
          project_id: projectId,
          type: "manager_dm",
          participants: [memberPart(user.user_id), managerPart()],
          readonly_viewers: admin ? [admin.user_id] : [],
          closed: false,
        });
        if (!selfAvatarConversation(next, user.user_id)) next.push({
          conversation_id: newConversationId(projectId),
          project_id: projectId,
          type: "avatar_dm",
          participants: [memberPart(user.user_id), avatarPart(user.user_id)],
          readonly_viewers: [],
          closed: false,
        });
        await saveProject(nextProject);
        await store.writeJson(`projects/${projectId}/conversations.json`, { conversations: next });
        return { groupId: group.conversation_id, memberIds: nextProject.members.map((item) => item.user_id), displayName };
      });
      await deps.appendSystem(saved.groupId, `${saved.displayName} 已加入项目`);
      deps.publish(saved.memberIds, { type: "member.changed", project_id: projectId });
      if (deps.onMemberAdded) await deps.onMemberAdded(projectId, user.user_id);
    },

    async setStatus(projectId: string, status: ProjectFile["status"]): Promise<void> {
      await store.withLock(`project:${projectId}`, async () => {
        const current = await readProject(projectId);
        if (!current) throw Errors.notFound();
        if (current.status === status) return;
        await saveProject(ProjectFileSchema.parse({ ...current, status }));
      });
    },

    async setInvites(actor: Actor, projectId: string, inviteIds: string[]) {
      await store.withLock(`project:${projectId}`, async () => {
        const row = await this.assertAdmin(actor, projectId);
        await saveProject({ ...row, invite_ids: inviteIds });
      });
      deps.publish([actor.user_id], { type: "member.changed", project_id: projectId });
    },

    async assertAdmin(actor: Actor, projectId: string): Promise<ProjectFile> {
      if (!actor.is_admin) throw Errors.forbidden();
      const project = await readProject(projectId);
      if (!project) throw Errors.notFound();
      if (!inScope(actor, project)) throw Errors.forbidden();
      return project;
    },

    async assertMember(projectId: string, userId: string): Promise<{ user_id: string; display_name: string }> {
      const project = await readProject(projectId);
      if (!project) throw Errors.notFound();
      const member = project.members.find((item) => item.user_id === userId);
      if (!member) throw Errors.invalidRequest("不是该项目成员");
      if (member.is_admin) throw Errors.forbidden();
      return { user_id: member.user_id, display_name: member.display_name };
    },

    async adminOf(projectId: string): Promise<string | null> {
      const project = await readProject(projectId);
      return project?.members.find((item) => item.is_admin)?.user_id ?? null;
    },

    async roster(): Promise<{ project_id: string; user_ids: string[] }[]> {
      const ids = catalog.keys();
      const out: { project_id: string; user_ids: string[] }[] = [];
      for (const projectId of ids) {
        const project = await readProject(projectId);
        if (project) out.push({ project_id: projectId, user_ids: project.members.map((item) => item.user_id) });
      }
      return out;
    },

    async restore(): Promise<void> {
      for (const id of await store.listDir("projects")) {
        if (await readProject(id)) await ensureReads(id);
      }
    },

    async stop(): Promise<void> {
      for (const handle of flushTimers.values()) cancel(handle);
      flushTimers.clear();
      await Promise.all([...dirty].map(flushReads));
    },

    async avatarOf(projectId: string, userId: string): Promise<{ enabled: boolean; display_name: string } | null> {
      const project = await readProject(projectId);
      const member = project?.members.find((item) => item.user_id === userId);
      if (!member) return null;
      return { enabled: member.avatar_enabled, display_name: member.display_name };
    },

    async setAgentEnabled(actor: Actor, projectId: string, enabled: boolean): Promise<{ enabled: boolean; changed: boolean }> {
      const saved = await store.withLock(`project:${projectId}`, async () => {
        const project = await readProject(projectId);
        if (!project) throw Errors.notFound();
        const self = project.members.find((item) => item.user_id === actor.user_id);
        if (!self) throw Errors.forbidden();
        if (!inScope(actor, project)) throw Errors.forbidden();
        if (actor.is_admin) {
          if (project.manager_enabled === enabled) {
            return { kind: "manager" as const, enabled, changed: false, ownerId: project.owner_id, memberIds: [] as string[] };
          }
          await saveProject({ ...project, manager_enabled: enabled });
          return {
            kind: "manager" as const,
            enabled,
            changed: true,
            ownerId: project.owner_id,
            memberIds: project.members.map((item) => item.user_id),
          };
        }
        if (self.avatar_enabled === enabled) {
          return { kind: "avatar" as const, enabled, changed: false, ownerId: actor.user_id, memberIds: [] as string[] };
        }
        const members = project.members.map((item) => (
          item.user_id === actor.user_id ? { ...item, avatar_enabled: enabled } : item
        ));
        await saveProject({ ...project, members });
        return {
          kind: "avatar" as const,
          enabled,
          changed: true,
          ownerId: actor.user_id,
          memberIds: members.map((item) => item.user_id),
        };
      });
      if (!saved.changed) return { enabled: saved.enabled, changed: false };
      deps.publish(saved.memberIds, { type: saved.kind === "avatar" ? "member.changed" : "project.changed", project_id: projectId });
      if (!enabled && !deps.provision) {
        await reportAgentStatus({ project_id: projectId, agent_type: saved.kind, owner_id: saved.ownerId, status: "idle" });
      }
      if (deps.onAgentEnabled) await deps.onAgentEnabled(projectId, saved.ownerId, saved.kind, enabled);
      return { enabled, changed: true };
    },

    async openConversation(actor: Actor, projectId: string, input: { type: "member_dm" | "avatar_dm" | "manager_avatar"; peer: string }): Promise<Conversation> {
      const saved = await store.withLock(`project:${projectId}`, async () => {
        const project = await readProject(projectId);
        if (!project) throw Errors.notFound();
        const self = project.members.find((item) => item.user_id === actor.user_id);
        if (!self) throw Errors.forbidden();
        const peer = project.members.find((item) => item.user_id === input.peer);
        if (!peer) throw Errors.invalidRequest("对方不是该项目成员");
        const conversations = await readConversations(projectId);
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
            conversation_id: newConversationId(projectId),
            project_id: projectId,
            type: "member_dm",
            participants: [memberPart(actor.user_id), memberPart(input.peer)],
            readonly_viewers: [],
            closed: false,
          };
          await store.writeJson(`projects/${projectId}/conversations.json`, { conversations: [...conversations, conv] });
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
            conversation_id: newConversationId(projectId),
            project_id: projectId,
            type: "avatar_dm",
            participants: [memberPart(actor.user_id), avatarPart(input.peer)],
            readonly_viewers: [input.peer],
            closed: false,
          };
          await store.writeJson(`projects/${projectId}/conversations.json`, { conversations: [...conversations, conv] });
          return { conv, notify: [actor.user_id, input.peer] };
        }
        const ownerOpen = !self.is_admin && input.peer === actor.user_id;
        if (!self.is_admin && !ownerOpen) throw Errors.forbidden();
        const found = foundOf("manager_avatar", [input.peer]);
        if (found) return { conv: found, notify: [] as string[] };
        const adminId = project.members.find((item) => item.is_admin)?.user_id;
        const viewers = [...new Set([adminId, input.peer].filter((id): id is string => Boolean(id)))];
        const conv: Conversation = {
          conversation_id: newConversationId(projectId),
          project_id: projectId,
          type: "manager_avatar",
          participants: [managerPart(), avatarPart(input.peer)],
          readonly_viewers: viewers,
          closed: false,
        };
        await store.writeJson(`projects/${projectId}/conversations.json`, { conversations: [...conversations, conv] });
        return { conv, notify: viewers };
      });
      if (saved.notify.length) deps.publish(saved.notify, { type: "project.changed", project_id: projectId });
      return saved.conv;
    },

    async readSeq(userId: string, conversationId: string): Promise<number> {
      const projectId = projectIdOf(conversationId);
      if (!projectId) return 0;
      const map = await ensureReads(projectId);
      return map.get(userId)?.get(conversationId) ?? 0;
    },

    async markRead(actor: Actor, conversationId: string, seq: number): Promise<number> {
      const conv = await this.getConversation(conversationId);
      if (!conv) throw Errors.notFound();
      if (!canRead(actor, conv)) throw Errors.forbidden();
      if (!Number.isInteger(seq) || seq < 1) throw Errors.invalidRequest("seq 无效");
      let changed = false;
      const next = await store.withLock(`reads:${conv.project_id}`, async () => {
        const map = await loadReads(conv.project_id);
        const mine = map.get(actor.user_id) ?? new Map<string, number>();
        map.set(actor.user_id, mine);
        const current = mine.get(conversationId) ?? 0;
        if (seq <= current) return current;
        mine.set(conversationId, seq);
        dirty.add(conv.project_id);
        changed = true;
        return seq;
      });
      if (changed) {
        scheduleFlush(conv.project_id);
        deps.publish([actor.user_id], { type: "read.updated", project_id: conv.project_id, conversation_id: conversationId, seq });
      }
      return next;
    },

    async renameMember(actor: Actor, projectId: string, userId: string, displayName: string): Promise<string> {
      if (!actor.is_admin) throw Errors.forbidden();
      const name = parseName(displayName);
      const memberIds = await store.withLock(`project:${projectId}`, async () => {
        const project = await readProject(projectId);
        if (!project) throw Errors.notFound();
        if (!inScope(actor, project)) throw Errors.forbidden();
        const target = project.members.find((item) => item.user_id === userId);
        if (!target) throw Errors.invalidRequest("不是该项目成员");
        if (target.display_name === name) return null;
        if (project.members.some((item) => item.user_id !== userId && item.display_name === name)) {
          throw Errors.invalidRequest("成员名称已存在");
        }
        const next = ProjectFileSchema.parse({
          ...project,
          members: project.members.map((item) => item.user_id === userId ? { ...item, display_name: name } : item),
        });
        await saveProject(next);
        return next.members.map((item) => item.user_id);
      });
      if (memberIds) deps.publish(memberIds, { type: "member.changed", project_id: projectId });
      return name;
    },

    async removeMember(actor: Actor, projectId: string, userId: string, leftTeam = false): Promise<void> {
      await this.assertAdmin(actor, projectId);
      const project = await readProject(projectId);
      const target = project?.members.find((item) => item.user_id === userId);
      if (!target) throw Errors.invalidRequest("不是该项目成员");
      if (target.is_admin) throw Errors.forbidden();
      await dropMember(projectId, userId, `${target.display_name} ${leftTeam ? "已退出团队" : "已被移除"}`);
    },

    async countOwned(ownerId: string): Promise<number> {
      let count = 0;
      for (const projectId of catalog.keys()) {
        const project = await readProject(projectId);
        if (project?.owner_id === ownerId) count += 1;
      }
      return count;
    },

    async deleteProject(actor: Actor, projectId: string): Promise<void> {
      const project = await readProject(projectId);
      if (!project) throw Errors.notFound();
      if (!actor.is_admin || !inScope(actor, project)) throw Errors.forbidden();
      await purge(project);
    },

    async purgeTeam(teamId: string): Promise<void> {
      const owned: ProjectFile[] = [];
      for (const projectId of catalog.keys()) {
        const project = await readProject(projectId);
        if (project?.team_id === teamId) owned.push(project);
      }
      for (const project of owned) await purge(project);
    },

    visibleTo,

    withAccess<T>(actor: Actor, projectId: string, operation: () => Promise<T>) {
      return lifetime.use(projectId, async () => {
        const row = await readProject(projectId);
        if (!row) throw Errors.notFound();
        if (!inScope(actor, row) || !row.members.some(m => m.user_id === actor.user_id)) throw Errors.forbidden();
        return operation();
      });
    },

    async listFor(actor: Actor) {
      const rows = [];
      for (const id of [...byMember.get(actor.user_id) ?? []].sort()) {
        const row = await visibleTo(actor, id);
        if (row) rows.push(row);
      }
      return rows;
    },
  };
}

export type ProjectModule = ReturnType<typeof createProject>;
