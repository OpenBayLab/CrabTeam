import { resourceKey, resource, conversationPath } from "./resources";
import { localizeError, type Locale } from "./i18n";
import type { AnswerItem, Directory, Conversation, DriveEntry, FsListing, HubInfo, Message, PlanDoc, ProgressView, Project, ProjectLanguage } from "./types";

const uploads = new Map<string, (bytes: number) => void>();

export function reportUpload(id: string, bytes: number) {
  uploads.get(id)?.(bytes);
}

export function errorMessage(err: unknown, locale: Locale = "en"): string {
  const raw = err instanceof Error ? err.message : "请求失败";
  return localizeError(raw, locale);
}

export async function api<T>(url: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  if (opts.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({})) as { message?: string };
  if (!res.ok) throw new Error(data.message || "请求失败");
  return data as T;
}

export async function getState(): Promise<{ projects: Project[]; teams: Directory[]; hubs: HubInfo[] }> {
  type RawConversation = Omit<Conversation, "conversationKey">;
  type RawProject = Omit<Project, "projectKey" | "teamKey" | "conversations"> & { conversations: RawConversation[] };
  const state = await api<{ hubs: HubInfo[]; projects: RawProject[]; teams: Omit<Directory, "teamKey">[] }>("/ui/state");
  return {
    hubs: state.hubs,
    teams: state.teams.map(t => ({ ...t, teamKey: resourceKey(t.hub_id, t.team_id) })),
    projects: state.projects.map(p => ({
      ...p,
      teamKey: resourceKey(p.hub_id, p.team_id),
      projectKey: resourceKey(p.hub_id, p.project_id),
      conversations: p.conversations.map(c => ({ ...c, conversationKey: resourceKey(p.hub_id, c.conversation_id) })),
    })),
  };
}

export async function loadMessagesSince(projectId: string, conversationId: string, history: Message[]): Promise<Message[]> {
  const all = history.filter(m => m.seq > 0);
  let since = all.reduce((max, item) => Math.max(max, item.seq), 0);
  for (;;) {
    const page = await api<{ messages?: Message[] }>(
      `${conversationPath(projectId, conversationId)}/messages?project_id=${encodeURIComponent(resource(projectId).id)}&since_seq=${since}&limit=200`,
    );
    const list = page.messages || [];
    all.push(...list);
    const positive = list.filter((item) => item.seq > 0);
    const next = positive.reduce((max, item) => Math.max(max, item.seq), since);
    if (positive.length < 200 || next <= since) {
      if (all.some((item) => item.seq <= 0)) {
        all.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.seq - b.seq);
      }
      return all;
    }
    since = next;
  }
}

export function markRead(projectId: string, conversationId: string, seq: number): Promise<{ seq?: number }> {
  return api(`${conversationPath(projectId, conversationId)}/read`, {
    method: "POST",
    body: JSON.stringify({ project_id: resource(projectId).id, seq }),
  });
}

export async function joinTeam(url: string): Promise<{ teamKey: string }> {
  const row = await api<{ team_id: string; hub_id: string }>("/ui/join", { method: "POST", body: JSON.stringify({ url }) });
  return { teamKey: resourceKey(row.hub_id, row.team_id) };
}

export function bindHub(url: string): Promise<{ hub_id: string }> {
  return api("/ui/bind", { method: "POST", body: JSON.stringify({ url }) });
}

export async function createTeam(hubId: string, name: string): Promise<{ teamKey: string }> {
  const row = await api<{ team_id: string }>(`/ui/hubs/${hubId}/teams`, { method: "POST", body: JSON.stringify({ name }) });
  return { teamKey: resourceKey(hubId, row.team_id) };
}

export function deleteTeam(teamId: string): Promise<void> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}`, { method: "DELETE" });
}

export type Selection = { member_ids: string[]; invite_ids: string[] };

export async function createProject(teamId: string, input: Selection & { name: string; utc_offset: number; language: ProjectLanguage }): Promise<{ projectKey: string }> {
  const row = await api<{ project_id: string }>(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/projects`, { method: "POST", body: JSON.stringify(input) });
  return { projectKey: resourceKey(resource(teamId).hubId, row.project_id) };
}

export function addPeople(id: string, input: Selection) {
  return api(`${resource(id).base}/projects/${encodeURIComponent(resource(id).id)}/members`, { method: "POST", body: JSON.stringify(input) });
}

export function unassign(id: string, kind: "members" | "invites", person: string) {
  return api(`${resource(id).base}/projects/${encodeURIComponent(resource(id).id)}/${kind}/${encodeURIComponent(person)}`, { method: "DELETE" });
}

export function inviteMember(teamId: string, displayName: string): Promise<{
  invite_id: string;
  display_name: string;
  created_at?: string;
  url: string;
}> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/invites`, {
    method: "POST",
    body: JSON.stringify({ display_name: displayName }),
  });
}

export function removeInvite(teamId: string, inviteId: string): Promise<unknown> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" });
}

export function loginLink(teamId: string, userId: string): Promise<{ url: string }> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/members/${encodeURIComponent(userId)}/login-link`, { method: "POST" });
}

export function renameTeam(teamId: string, name: string): Promise<{ name: string }> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}`, { method: "PATCH", body: JSON.stringify({ name }) });
}

export function renameMember(teamId: string, userId: string, displayName: string): Promise<{ display_name: string }> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/members/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: JSON.stringify({ display_name: displayName }),
  });
}

export function removeMember(teamId: string, userId: string): Promise<unknown> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
}

export function renameProject(projectId: string, name: string): Promise<{ name: string }> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}`, { method: "PATCH", body: JSON.stringify({ name }) });
}

export function deleteProject(projectId: string): Promise<unknown> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}`, { method: "DELETE" });
}

export function confirmPlan(projectId: string, draftId: string): Promise<unknown> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/plan/drafts/${encodeURIComponent(draftId)}/confirm`, { method: "POST" });
}

export function setManager(projectId: string, enabled: boolean, dir: string): Promise<{ enabled: boolean; dir: string }> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/manager`, {
    method: "PUT",
    body: JSON.stringify({ enabled, dir }),
  });
}

export function testManager(projectId: string): Promise<unknown> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/manager/test`, { method: "POST" });
}

export async function testAvatar(projectId: string): Promise<{ conversationKey: string }> {
  const row = await api<{ conversation_id: string }>(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/avatar/test`, { method: "POST" });
  return { conversationKey: resourceKey(resource(projectId).hubId, row.conversation_id) };
}

export function retryManager(projectId: string, messageId: string): Promise<unknown> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/manager/retry`, {
    method: "POST",
    body: JSON.stringify({ message_id: messageId }),
  });
}

export function leaveTeam(teamId: string): Promise<unknown> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/leave`, { method: "POST" });
}

export function unregisterTeam(teamId: string): Promise<unknown> {
  return api(`${resource(teamId).base}/teams/${encodeURIComponent(resource(teamId).id)}/unregister`, { method: "POST" });
}

export function setAvatar(projectId: string, enabled: boolean, dir: string): Promise<unknown> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/avatar`, {
    method: "PUT",
    body: JSON.stringify({ enabled, dir }),
  });
}

export async function openConversation(projectId: string, type: string, peer: string): Promise<Conversation> {
  const row = await api<Omit<Conversation, "conversationKey">>(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/conversations`, {
    method: "POST",
    body: JSON.stringify({ type, peer }),
  });
  return { ...row, conversationKey: resourceKey(resource(projectId).hubId, row.conversation_id) };
}

export function sendMessage(projectId: string, conversationId: string, text: string, mentions: string[], fileIds: string[]): Promise<unknown> {
  return api(`${conversationPath(projectId, conversationId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ project_id: resource(projectId).id, text, mentions, file_ids: fileIds }),
  });
}

export async function uploadFile(projectId: string, conversationId: string, file: File, signal: AbortSignal, progress: (bytes: number) => void): Promise<string> {
  const id = crypto.randomUUID();
  const query = new URLSearchParams({ project_id: resource(projectId).id, name: file.name, upload_id: id });
  const key = resourceKey(resource(projectId).hubId, id);
  uploads.set(key, progress);
  try {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${conversationPath(projectId, conversationId)}/files?${query}`, {
        method: "POST", body: file, signal,
      });
      const data = await res.json().catch(() => ({})) as { code?: string; message?: string; file_id?: string };
      if (!attempt && res.status === 401 && data.code === "token_expired") continue;
      if (!res.ok || !data.file_id) throw new Error(data.message || "上传失败");
      return data.file_id;
    }
  } finally {
    uploads.delete(key);
  }
}

export function answerCard(projectId: string, conversationId: string, cardId: string, answers: AnswerItem[]): Promise<unknown> {
  return api(`${conversationPath(projectId, conversationId)}/cards/${encodeURIComponent(cardId)}/answer`, {
    method: "POST",
    body: JSON.stringify({ project_id: resource(projectId).id, answers }),
  });
}

export function getOverview(projectId: string): Promise<ProgressView> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/overview`);
}

export function requestTodoBrief(projectId: string, todoId: string): Promise<{ ok: boolean; todo_id: string; rev: number }> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/todos/${encodeURIComponent(todoId)}/brief`, {
    method: "POST",
  });
}

export function getPlan(projectId: string, version: number): Promise<PlanDoc> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/plan/v/${version}`);
}

export function listDrive(projectId: string, drivePath: string): Promise<{ entries?: DriveEntry[] }> {
  return api(`${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/drive?path=${encodeURIComponent(drivePath)}`);
}

export function listFs(dir: string): Promise<FsListing> {
  return api(`/ui/fs?path=${encodeURIComponent(dir)}`);
}

export function fileUrl(projectId: string, fileId: string): string {
  return `${resource(projectId).base}/files/${encodeURIComponent(fileId)}?project_id=${encodeURIComponent(resource(projectId).id)}`;
}

export function driveFileUrl(projectId: string, drivePath: string): string {
  return `${resource(projectId).base}/projects/${encodeURIComponent(resource(projectId).id)}/drive/file?path=${encodeURIComponent(drivePath)}`;
}

export async function downloadUrl(url: string, name: string): Promise<void> {
  const res = await fetch(url);
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { message?: string };
    throw new Error(data.message || "下载失败");
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}
