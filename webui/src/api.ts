import { localizeError, type Locale } from "./i18n";
import type { AnswerItem, Conversation, DriveEntry, FsListing, HubInfo, Message, PlanDoc, ProjectView, Team, TeamLanguage } from "./types";

export const FILE_LIMIT = 100 * 1024 * 1024;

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

export function getState(): Promise<{ teams?: Team[]; hubs?: HubInfo[] }> {
  return api("/ui/state");
}

export async function loadAllMessages(teamId: string, conversationId: string): Promise<Message[]> {
  const all: Message[] = [];
  let since = 0;
  for (;;) {
    const page = await api<{ messages?: Message[] }>(
      `/ui/conversations/${encodeURIComponent(conversationId)}/messages?team_id=${encodeURIComponent(teamId)}&since_seq=${since}&limit=200`,
    );
    const list = page.messages || [];
    all.push(...list);
    const positive = list.filter((item) => item.seq > 0);
    const next = positive.reduce((max, item) => Math.max(max, item.seq), since);
    if (positive.length < 200 || next <= since) {
      if (since > 0 && all.some((item) => item.seq <= 0)) {
        all.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.seq - b.seq);
      }
      return all;
    }
    since = next;
  }
}

export function markRead(teamId: string, conversationId: string, seq: number): Promise<{ seq?: number }> {
  return api(`/ui/conversations/${encodeURIComponent(conversationId)}/read`, {
    method: "POST",
    body: JSON.stringify({ team_id: teamId, seq }),
  });
}

export function joinTeam(url: string): Promise<{ team_id: string }> {
  return api("/ui/join", { method: "POST", body: JSON.stringify({ url }) });
}

export function bindHub(url: string): Promise<{ hub_id: string }> {
  return api("/ui/bind", { method: "POST", body: JSON.stringify({ url }) });
}

export function createTeam(hubId: string, name: string, utcOffset: number, language: TeamLanguage = "en"): Promise<{ team_id: string }> {
  return api("/ui/teams", { method: "POST", body: JSON.stringify({ hub_id: hubId, name, utc_offset: utcOffset, language }) });
}

export function inviteMember(teamId: string, displayName: string): Promise<{
  invite_id: string;
  display_name: string;
  created_at?: string;
  url: string;
}> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/invites`, {
    method: "POST",
    body: JSON.stringify({ display_name: displayName }),
  });
}

export function removeInvite(teamId: string, inviteId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" });
}

export function loginLink(teamId: string, userId: string): Promise<{ url: string }> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}/login-link`, { method: "POST" });
}

export function renameMember(teamId: string, userId: string, displayName: string): Promise<{ display_name: string }> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: JSON.stringify({ display_name: displayName }),
  });
}

export function removeMember(teamId: string, userId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
}

export function deleteTeam(teamId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}`, { method: "DELETE" });
}

export function confirmPlan(teamId: string, draftId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/plan/drafts/${encodeURIComponent(draftId)}/confirm`, { method: "POST" });
}

export function setManager(teamId: string, enabled: boolean, dir: string): Promise<{ enabled: boolean; dir: string }> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/manager`, {
    method: "PUT",
    body: JSON.stringify({ enabled, dir }),
  });
}

export function testManager(teamId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/manager/test`, { method: "POST" });
}

export function testAvatar(teamId: string): Promise<{ conversation_id: string }> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/avatar/test`, { method: "POST" });
}

export function retryManager(teamId: string, messageId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/manager/retry`, {
    method: "POST",
    body: JSON.stringify({ message_id: messageId }),
  });
}

export function leaveTeam(teamId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/leave`, { method: "POST" });
}

export function unregisterTeam(teamId: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/unregister`, { method: "POST" });
}

export function setAvatar(teamId: string, enabled: boolean, dir: string): Promise<unknown> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/avatar`, {
    method: "PUT",
    body: JSON.stringify({ enabled, dir }),
  });
}

export function openConversation(teamId: string, type: string, peer: string): Promise<Conversation> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/conversations`, {
    method: "POST",
    body: JSON.stringify({ type, peer }),
  });
}

export function sendMessage(teamId: string, conversationId: string, text: string, mentions: string[], fileIds: string[]): Promise<unknown> {
  return api(`/ui/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ team_id: teamId, text, mentions, file_ids: fileIds }),
  });
}

export async function uploadFile(teamId: string, conversationId: string, file: File): Promise<string> {
  const query = `team_id=${encodeURIComponent(teamId)}&name=${encodeURIComponent(file.name)}`;
  const res = await fetch(`/ui/conversations/${encodeURIComponent(conversationId)}/files?${query}`, {
    method: "POST",
    body: file,
  });
  const data = await res.json().catch(() => ({})) as { message?: string; file_id?: string };
  if (!res.ok) throw new Error(data.message || "上传失败");
  if (!data.file_id) throw new Error("上传失败");
  return data.file_id;
}

export function answerCard(teamId: string, conversationId: string, cardId: string, answers: AnswerItem[]): Promise<unknown> {
  return api(`/ui/conversations/${encodeURIComponent(conversationId)}/cards/${encodeURIComponent(cardId)}/answer`, {
    method: "POST",
    body: JSON.stringify({ team_id: teamId, answers }),
  });
}

export function getProject(teamId: string): Promise<ProjectView> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/project`);
}

export function requestTodoBrief(teamId: string, todoId: string): Promise<{ ok: boolean; todo_id: string; rev: number }> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/todos/${encodeURIComponent(todoId)}/brief`, {
    method: "POST",
  });
}

export function getPlan(teamId: string, version: number): Promise<PlanDoc> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/plan/v/${version}`);
}

export function listDrive(teamId: string, drivePath: string): Promise<{ entries?: DriveEntry[] }> {
  return api(`/ui/teams/${encodeURIComponent(teamId)}/drive?path=${encodeURIComponent(drivePath)}`);
}

export function listFs(dir: string): Promise<FsListing> {
  return api(`/ui/fs?path=${encodeURIComponent(dir)}`);
}

export function fileUrl(teamId: string, fileId: string): string {
  return `/ui/files/${encodeURIComponent(fileId)}?team_id=${encodeURIComponent(teamId)}`;
}

export function driveFileUrl(teamId: string, drivePath: string): string {
  return `/ui/teams/${encodeURIComponent(teamId)}/drive/file?path=${encodeURIComponent(drivePath)}`;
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
