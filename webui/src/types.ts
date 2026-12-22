export type Member = {
  user_id: string;
  display_name: string;
  avatar_enabled?: boolean;
  avatar_status?: string;
  online?: boolean;
  is_admin?: boolean;
};

export type PendingInvite = {
  invite_id: string;
  display_name: string;
  created_at?: string;
};

export type Participant = {
  kind: string;
  member_id?: string | null;
};

export type Conversation = {
  conversationKey: string;
  conversation_id: string;
  type: string;
  participants?: Participant[];
  last_seq?: number;
  read_seq?: number;
  local_unread?: number;
  open_cards?: number;
  readonly?: boolean;
  closed?: boolean;
};

export type AgentProgress = { started_ms: number; step?: number; action?: string };

export type AvatarState = {
  progress?: AgentProgress;
  enabled?: boolean;
  dir?: string;
  status?: string;
  error?: string;
  next_wake_at?: string;
};

export type HubInfo = {
  hub_id: string;
  name: string;
  url: string;
  my_admin: string;
  status: string;
  mode?: string;
};

export type ProjectLanguage = "en" | "zh-CN";

export type Directory = {
  teamKey: string;
  team_id: string;
  name: string;
  hub_id: string;
  role: "admin" | "member";
  self_user_id: string;
  members: Member[];
  invites?: PendingInvite[];
};

export type Project = {
  projectKey: string;
  teamKey: string;
  team_id: string;
  team_name: string;
  max_upload_mb?: number;
  project_id: string;
  hub_id: string;
  hub_name?: string;
  name?: string;
  owner?: string;
  status?: string;
  hub_status?: string;
  role?: string;
  self_user_id: string;
  display_name?: string;
  utc_offset: number;
  language?: ProjectLanguage;
  members?: Member[];
  invites?: PendingInvite[];
  former_members?: Member[];
  conversations?: Conversation[];
  avatar?: AvatarState;
  manager?: AvatarState;
  cli_registered?: boolean;
};

export type FileRef = {
  file_id: string;
  name: string;
  size?: number;
};

export type Question = {
  id: string;
  q?: string;
  multi?: boolean;
  options?: string[];
};

export type AnswerItem = {
  question_id: string;
  selected?: string[];
  other?: string | null;
};

export type MessagePayload = {
  questions?: Question[];
  card_id?: string;
  answers?: AnswerItem[];
  name?: string;
  version?: number;
  final_deadline?: string;
  milestone_count?: number;
  deliverable_count?: number;
  change_note?: string;
  draft_id?: string;
  reason?: string;
  retried?: boolean;
  wake?: string;
};

export type Sender = {
  kind?: string;
  member_id?: string | null;
};

export type Message = {
  message_id?: string;
  seq: number;
  kind?: string;
  sender?: Sender;
  text?: string;
  created_at?: string;
  files?: FileRef[];
  payload?: MessagePayload | null;
};

export type MentionItem = {
  label: string;
  insert: string;
  id: string;
};

export type Deliverable = {
  id?: string;
  name: string;
  description?: string;
};

export type Milestone = {
  id: string;
  title: string;
  deadline: string;
  depends_on?: string[];
};

export type PlanDoc = {
  name?: string;
  description?: string;
  final_deadline?: string;
  version?: number;
  required_deliverables?: Deliverable[];
  optional_deliverables?: Deliverable[];
  milestones?: Milestone[];
  change_note?: string;
  confirmed_at?: string;
  status?: string;
};

export type TodoHistory = {
  at: string;
  by: string;
  action?: string;
  note?: string;
};

export type Todo = {
  id: string;
  milestone_id: string;
  assignee: string;
  title: string;
  requirements?: string;
  due_at: string;
  check_at: string;
  status: string;
  files?: string[];
  history?: TodoHistory[];
};

export type ProgressDoc = {
  version?: number;
  plan_version?: number;
  milestone_states?: Record<string, string>;
  todos?: Todo[];
};

export type LocalBrief = {
  version: number;
  local_path: string;
  prompt: string;
};

export type ProgressView = {
  project_id?: string;
  name?: string;
  status?: string;
  plan: PlanDoc | null;
  progress: ProgressDoc | null;
  local_briefs?: Record<string, LocalBrief>;
};

export type DriveSource = {
  uploader?: string | null;
  by?: string;
};

export type DriveEntry = {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number | null;
  preview?: string[];
  source?: DriveSource | null;
};

export type FsListing = {
  path: string;
  dirs?: string[];
};
