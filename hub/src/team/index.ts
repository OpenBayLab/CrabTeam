import type { Auth, Identity } from "../auth/index.js";
import type { EventModule } from "../event/index.js";
import type { ProjectModule } from "../project/index.js";
import { Errors } from "../shared/errors.js";
import { allocateId, TEAM_ID } from "../shared/ids.js";
import { TeamFileSchema, parseName, type TeamFile, type ProjectLanguage } from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";

type People = { member_ids: string[]; invite_ids: string[] };
type Member = TeamFile["members"][number];

export function createTeam(store: Store, auth: Auth, project: ProjectModule, event: EventModule) {
  async function getTeam(id: string) {
    if (!TEAM_ID.test(id)) throw Errors.notFound();
    try {
      return await store.readJson(`teams/${id}/team.json`, TeamFileSchema);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw Errors.notFound();
      throw err;
    }
  }

  const ownerTeams = new Map<string, Set<string>>();

  function indexTeam(team: TeamFile) {
    const ids = ownerTeams.get(team.owner_id) ?? new Set();
    ids.add(team.team_id);
    ownerTeams.set(team.owner_id, ids);
  }

  async function owned(ownerId: string) {
    const rows: TeamFile[] = [];
    for (const id of [...ownerTeams.get(ownerId) ?? []].sort()) {
      try {
        rows.push(await getTeam(id));
      } catch (err) {
        if ((err as { code?: string }).code !== "not_found") throw err;
      }
    }
    return rows;
  }

  async function teamName(ownerId: string, raw: string, except?: string) {
    const name = parseName(raw);
    if ((await owned(ownerId)).some(t => t.team_id !== except && t.name === name)) throw Errors.invalidRequest("团队名称已存在");
    return name;
  }

  async function purge(team: TeamFile) {
    await project.purgeTeam(team.team_id);
    await auth.eraseTeam(team.team_id);
    await store.remove(`teams/${team.team_id}`, true);
    const ids = ownerTeams.get(team.owner_id);
    ids?.delete(team.team_id);
    if (!ids?.size) ownerTeams.delete(team.owner_id);
    event.publish([team.owner_id], { type: "team.changed", team_id: team.team_id });
  }

  async function save(team: TeamFile, targets: string[]) {
    await store.writeJson(`teams/${team.team_id}/team.json`, team);
    indexTeam(team);
    event.publish(targets, { type: "team.changed", team_id: team.team_id });
  }

  function owner(team: TeamFile): Identity {
    return { ...member(team, team.owner_id), team_id: team.team_id };
  }

  function member(team: TeamFile, id: string) {
    const found = team.members.find(m => m.user_id === id);
    if (!found) throw Errors.forbidden();
    return found;
  }

  function update<T>(id: string, fn: (team: TeamFile) => Promise<T>) {
    return store.withLock(`team:${id}`, async () => fn(await getTeam(id)));
  }

  function manage<T>(actor: Identity, id: string, fn: (team: TeamFile) => Promise<T>) {
    if (!actor.is_admin || (actor.team_id !== null && actor.team_id !== id)) throw Errors.forbidden();
    return update(id, team => {
      if (actor.user_id !== team.owner_id) throw Errors.forbidden();
      return fn(team);
    });
  }

  async function checkName(team: TeamFile, name: string, except?: string) {
    if (team.members.some(m => m.user_id !== except && m.display_name === name)) throw Errors.invalidRequest("成员名称已存在");
    if (await auth.hasPendingInvite(team.team_id, name)) throw Errors.invalidRequest("该成员待加入");
  }

  async function selection(team: TeamFile, input: People) {
    const ids = new Set((await auth.listInvites(team.team_id)).map(item => item.invite_id));
    if (input.invite_ids.some(id => !ids.has(id))) throw Errors.invalidRequest("邀请状态已变化，请重新选择成员");
    return [...new Set(input.member_ids)].map(id => member(team, id)).filter(m => !m.is_admin);
  }

  async function assign(actor: Identity, projectId: string, members: Member[], invites: string[]) {
    const row = await project.assertAdmin(actor, projectId);
    for (const person of members) {
      if (!row.members.some(m => m.user_id === person.user_id)) await project.addMember(projectId, person);
    }
    if (invites.length) await project.setInvites(actor, projectId, [...new Set([...row.invite_ids, ...invites])]);
  }

  async function resolveInvite(team: TeamFile, id: string, person?: Member) {
    const admin = owner(team);
    for (const { project: row } of await project.listFor(admin)) {
      if (!row.invite_ids.includes(id)) continue;
      if (person) await project.addMember(row.project_id, person);
      await project.setInvites(admin, row.project_id, row.invite_ids.filter(i => i !== id));
    }
  }

  return {
    getTeam,
    async restore() {
      for (const id of await store.listDir("teams")) {
        if (TEAM_ID.test(id)) indexTeam(await getTeam(id));
      }
    },
    async snapshots(actor: Identity, projects: Awaited<ReturnType<ProjectModule["listFor"]>>) {
      const teams = actor.is_admin ? await owned(actor.user_id) : actor.team_id ? [await getTeam(actor.team_id)] : [];
      return Promise.all(teams.map(async team => {
        const self = member(team, actor.user_id);
        const base = { team_id: team.team_id, name: team.name, self_user_id: self.user_id, role: self.is_admin ? "admin" : "member" };
        if (!self.is_admin) return { ...base, members: [self] };
        const avatars = new Set(projects.filter(row => row.project.team_id === team.team_id)
          .flatMap(({ project }) => project.members.filter(m => m.avatar_enabled).map(m => m.user_id)));
        return {
          ...base,
          members: team.members.map(m => ({ ...m, online: event.isOnline(m.user_id), avatar_enabled: avatars.has(m.user_id) })),
          invites: await auth.listInvites(team.team_id),
        };
      }));
    },

    create(actor: Identity, raw: string) {
      if (!actor.is_admin) throw Errors.forbidden();
      return store.withLock(`teams:${actor.user_id}`, async () => {
        const admin = await auth.user(actor.user_id);
        if (!admin?.is_admin) throw Errors.forbidden();
        const name = await teamName(actor.user_id, raw);
        const id = await allocateId(store, "t");
        const self = { user_id: actor.user_id, display_name: admin.display_name, is_admin: true };
        await save({ team_id: id, owner_id: actor.user_id, name, members: [self] }, [actor.user_id]);
        return { team_id: id, name };
      });
    },

    deleteTeam(actor: Identity, id: string) {
      return store.withLock(`teams:${actor.user_id}`, () => manage(actor, id, purge));
    },

    async purgeOwned(ownerId: string) {
      for (const team of await owned(ownerId)) await update(team.team_id, purge);
    },

    rename(actor: Identity, id: string, raw: string) {
      return store.withLock(`teams:${actor.user_id}`, () => manage(actor, id, async team => {
        team.name = await teamName(actor.user_id, raw, id);
        await save(team, team.members.map(m => m.user_id));
        return team.name;
      }));
    },

    invite(actor: Identity, id: string, raw: string) {
      return manage(actor, id, async team => {
        const name = parseName(raw);
        await checkName(team, name);
        const result = await auth.issueInviteCode(id, name);
        event.publish([actor.user_id], { type: "team.changed", team_id: id });
        return result;
      });
    },

    inviteCode(actor: Identity, id: string, inviteId: string) {
      return manage(actor, id, () => auth.inviteCode(id, inviteId));
    },

    revoke(actor: Identity, id: string, inviteId: string) {
      return manage(actor, id, async team => {
        await auth.revokeInvite(id, inviteId);
        await resolveInvite(team, inviteId);
        event.publish([actor.user_id], { type: "team.changed", team_id: id });
      });
    },

    login(actor: Identity, id: string, userId: string) {
      return manage(actor, id, team => {
        const target = member(team, userId);
        if (target.is_admin) throw Errors.forbidden();
        return auth.issueLoginCode(id, userId, target.display_name);
      });
    },

    async join(code: string, joinedTeams: string[] = []) {
      const pending = await auth.peekInvite(code);
      if (pending.kind === "invite" && joinedTeams.includes(pending.team_id)) throw Errors.invalidRequest("已经加入该团队");
      return update(pending.team_id, async team => {
        if (pending.kind === "login") {
          if (!pending.user_id) throw Errors.codeUsed("登录链接已使用");
          const target = member(team, pending.user_id);
          const joined = await auth.redeemLoginCode(code);
          const actor = { ...target, team_id: team.team_id };
          for (const { project: row } of await project.listFor(actor)) {
            await project.setAgentEnabled(actor, row.project_id, false);
          }
          return { ...joined, user: target, relogin: true };
        }
        const { invite_id, ...joined } = await auth.redeemInviteCode(code);
        team.members.push(joined.user);
        await save(team, [team.owner_id]);
        await resolveInvite(team, invite_id, joined.user);
        return joined;
      });
    },

    renameMember(actor: Identity, id: string, userId: string, raw: string) {
      return manage(actor, id, async team => {
        const target = member(team, userId);
        const name = parseName(raw);
        await checkName(team, name, userId);
        target.display_name = name;
        const person = { ...target, team_id: id };
        for (const { project: row } of await project.listFor(person)) {
          await project.renameMember(actor, row.project_id, userId, name);
        }
        await save(team, [actor.user_id, userId]);
        return name;
      });
    },

    remove(actor: Identity, id: string, userId: string) {
      if (!actor.is_admin && (id !== actor.team_id || userId !== actor.user_id)) throw Errors.forbidden();
      return update(id, async team => {
        if (actor.is_admin && actor.user_id !== team.owner_id) throw Errors.forbidden();
        const target = member(team, userId);
        if (target.is_admin) throw Errors.forbidden();
        await auth.revokeMember(userId, id);
        for (const { project: row } of await project.listFor({ ...target, team_id: id })) {
          await project.removeMember(owner(team), row.project_id, userId, actor.user_id === userId);
        }
        team.members = team.members.filter(m => m.user_id !== userId);
        await save(team, [team.owner_id]);
      });
    },

    createProject(actor: Identity, id: string, input: People & { name: string; utc_offset: number; language?: ProjectLanguage }) {
      return manage(actor, id, async team => {
        const selected = await selection(team, input);
        const row = await project.createProject(owner(team), input.name, input.utc_offset, input.language);
        try {
          await assign(actor, row.project_id, selected, input.invite_ids);
          return row.project_id;
        } catch (error) {
          await project.deleteProject(actor, row.project_id);
          throw error;
        }
      });
    },

    async deleteProject(actor: Identity, projectId: string) {
      const row = await project.assertAdmin(actor, projectId);
      return manage(actor, row.team_id, () => project.deleteProject(actor, projectId));
    },

    async add(actor: Identity, projectId: string, input: People) {
      const row = await project.assertAdmin(actor, projectId);
      return manage(actor, row.team_id, async team => {
        await assign(actor, projectId, await selection(team, input), input.invite_ids);
      });
    },

    async unassign(actor: Identity, projectId: string, kind: string, id: string) {
      const target = await project.assertAdmin(actor, projectId);
      return manage(actor, target.team_id, async () => {
        if (kind === "members") return project.removeMember(actor, projectId, id);
        const row = await project.assertAdmin(actor, projectId);
        await project.setInvites(actor, projectId, row.invite_ids.filter(i => i !== id));
      });
    },
  };
}

export type TeamModule = ReturnType<typeof createTeam>;
