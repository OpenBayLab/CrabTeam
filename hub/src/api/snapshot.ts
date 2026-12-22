import { type Identity } from "../auth/index.js";
import { type HubConfig, type Conversation } from "../shared/schemas/index.js";
import { canRead, canSpeak, type Actor, type ProjectModule } from "../project/index.js";
import { type ApiDeps } from "./context.js";

export async function presentConversation(deps: ApiDeps, actor: Actor, conv: Conversation) {
  return {
    conversation_id: conv.conversation_id,
    type: conv.type,
    participants: conv.participants,
    closed: conv.closed,
    readonly: canRead(actor, conv) && !canSpeak(actor, conv, "member"),
    last_seq: await deps.message.lastSeq(conv.conversation_id),
    read_seq: await deps.project.readSeq(actor.user_id, conv.conversation_id),
    open_cards: canSpeak(actor, conv) ? await deps.message.openCards(conv.conversation_id) : 0,
  };
}

type ProjectRow = Awaited<ReturnType<ProjectModule["listFor"]>>[number];

export function presentProject(deps: ApiDeps, config: HubConfig, actor: Identity, row: ProjectRow) {
  return deps.project.withAccess(actor, row.project.project_id, () => projectSnapshot(deps, config, actor, row));
}

async function projectSnapshot(deps: ApiDeps, config: HubConfig, actor: Identity, row: ProjectRow) {
  const projectId = row.project.project_id;
  const invites = row.role === "admin"
    ? (await deps.auth.listInvites(row.project.team_id)).filter(item => row.project.invite_ids.includes(item.invite_id))
    : undefined;
  return {
    team_id: row.project.team_id,
    project_id: row.project.project_id,
    hub_id: config.hub_id,
    hub_name: config.name,
    name: row.project.name,
    owner: await deps.auth.displayName(row.project.owner_id),
    status: row.project.status,
    manager_enabled: row.project.manager_enabled,
    max_upload_mb: config.max_upload_mb,
    agent_progress: deps.project.ownProgress(projectId, actor.user_id, row.role === "admin"),
    manager_status: row.role === "admin" ? deps.project.getManagerStatus(projectId) : undefined,
    utc_offset: row.project.utc_offset,
    language: row.project.language ?? "en",
    role: row.role,
    members: row.project.members.map((member) => ({
      ...member,
      online: deps.event.isOnline(member.user_id),
      avatar_status: member.user_id === actor.user_id ? deps.project.getAvatarStatus(projectId, member.user_id) : undefined,
    })),
    invites,
    former_members: row.project.former_members,
    planning: { status: row.project.status, progress: await deps.planning.progressCounts(row.project.project_id) },
    conversations: await Promise.all(row.conversations.map((conv) => presentConversation(deps, actor, conv))),
  };
}
