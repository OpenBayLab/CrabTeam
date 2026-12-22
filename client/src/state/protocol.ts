export type Wire = Record<string, unknown>;

export type Person = {
  user_id: string;
  display_name: string;
  is_admin: boolean;
  online?: boolean;
  avatar_enabled?: boolean;
  avatar_status?: string;
};

export type Team = {
  team_id: string;
  name: string;
  members: Person[];
  role: "member" | "admin";
};

export type Conversation = {
  conversation_id: string;
  type: string;
  participants: { kind: string; member_id?: string | null }[];
  last_seq: number;
  read_seq: number;
  readonly: boolean;
  closed: boolean;
};

export type Snapshot = {
  project_id: string;
  team_id: string;
  name: string;
  owner: string;
  members: Person[];
  former_members: Person[];
  conversations: Conversation[];
  invites?: Wire[];
  status: string;
  utc_offset: number;
  language: "zh-CN" | "en";
  manager_enabled: boolean;
  manager_status?: string;
  agent_progress?: Wire;
  max_upload_mb?: number;
};

export type ConnectionInfo = {
  hub: { hub_id: string; name: string; public_url: string; mode: "edge" | "cloud" };
  user: Person;
};
export type SyncResponse = ConnectionInfo & { teams: Team[]; projects: Snapshot[] };
export type Tokens = { access_token: string; refresh_token: string };
export type JoinResponse = ConnectionInfo & Tokens & { team_id: string; relogin?: boolean };

export type HubMessage = {
  message_id: string;
  conversation_id: string;
  sender: { kind: string; member_id?: string | null };
  seq: number;
  text: string;
  created_at: string;
  files?: { file_id: string; name: string }[];
};

export type WakeItem = {
  type: string;
  at: string;
  seq?: number;
  message_id?: string;
  conversation_id?: string;
  todo_id?: string;
  rev?: number;
  kind?: string;
  milestone_id?: string;
  conversation?: string;
  from?: string;
  text?: string;
  delayed_seconds?: number;
  files?: HubMessage["files"];
};

export type LocalCard = Pick<HubMessage, "message_id" | "conversation_id" | "seq" | "created_at"> & {
  kind: string;
  read: boolean;
  payload: Wire;
};

export type Progress = Wire & { progress?: { todos: { id: string; assignee: string }[] } };
export type HubEvent = {
  type: string;
  project_id: string;
  conversation_id: string;
  seq: number;
  user_id?: string;
  online?: boolean;
  agent_type?: string;
  status?: string;
  error?: string;
  progress?: Wire;
  next_wake_at?: string | null;
  reason?: string;
  upload_id?: string;
  received?: number;
};
export type Poll = { cursor: string; events: HubEvent[]; resync?: boolean };
export type AgentArgs = Wire & {
  project_id: string;
  conversation_id?: string;
  text?: string;
  files?: string[];
  plan?: Wire;
  path?: string;
  offset?: number;
  limit?: number;
  pattern?: string;
  src?: string;
  dst?: string;
};
