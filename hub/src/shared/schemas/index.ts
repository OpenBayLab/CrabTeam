import { z } from "zod";
import { Errors } from "../errors.js";

const NAME_BAD = /[\s/\\:@#?&=%<>"'*|]/;

export function parseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw Errors.invalidRequest("名称不能为空");
  if (NAME_BAD.test(name)) throw Errors.invalidRequest("不能含空格、换行、/ 或其它特殊字符");
  return name;
}

const nameSchema = z.string().min(1).refine((value) => !NAME_BAD.test(value), "不能含空格、换行、/ 或其它特殊字符");
const ms = z.number().int();
const msOrNull = ms.nullable();

const httpUrl = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}, "public_url 无效");

export const HubConfigSchema = z.object({
  hub_version: z.string().min(1),
  hub_id: z.string().min(1),
  name: nameSchema,
  mode: z.enum(["cloud", "edge"]),
  public_url: httpUrl,
  listen_host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  access_token_ttl_seconds: z.number().int().positive(),
  long_poll_wait_seconds: z.number().int().positive(),
  presence_timeout_seconds: z.number().int().positive(),
  max_upload_mb: z.number().int().positive(),
  event_ring_size: z.number().int().positive(),
  sock_dir: z.string().optional(),
  sandbox_image: z.string().min(1).optional(),
});

export const AgentConfigSchema = z.object({
  llm_url: z.string().min(1),
  llm_key: z.string().min(1),
  llm_model: z.string().min(1),
  llm_reasoning_effort: z.string().min(1).optional(),
  llm_concurrency: z.number().int().positive(),
  max_steps: z.number().int().positive(),
  backoff_base_seconds: z.number().int().positive().default(30),
  compact_threshold_chars: z.number().int().positive().default(200_000),
});

export const AgentCallResultSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
}).strict();

export const UserSchema = z.object({
  user_id: z.string().min(1),
  display_name: nameSchema,
  is_admin: z.boolean(),
  team_id: z.string().min(1).nullable(),
  created_at: ms,
});

export const UsersFileSchema = z.object({
  users: z.array(UserSchema),
});

export const TokenRecordSchema = z.object({
  sha256: z.string().min(1),
  user_id: z.string().min(1),
  team_id: z.string().min(1).nullable(),
  kind: z.enum(["access", "refresh"]),
  expires_at: msOrNull,
  admin_epoch: z.number().int(),
  revoked_reason: z.enum(["member_removed", "admin_rebind", "relogin", "team_deleted", "admin_deleted"]).nullable(),
});

export const TokensFileSchema = z.object({
  tokens: z.array(TokenRecordSchema),
});

export const CodeRecordSchema = z.object({
  invite_id: z.string().min(1).nullable(),
  sha256: z.string().min(1),
  kind: z.enum(["admin", "invite", "login"]),
  team_id: z.string().min(1).nullable(),
  user_id: z.string().nullable(),
  display_name: nameSchema.nullable(),
  created_at: ms,
  used_at: msOrNull,
});

export const CodesFileSchema = z.object({
  codes: z.array(CodeRecordSchema),
});

export const BindRequestSchema = z.object({
  claimed_hubs: z.array(z.string()).default([]),
  code: z.string().trim().min(1),
}).strict();

export const JoinRequestSchema = z.object({
  code: z.string().trim().min(1),
  joined_teams: z.array(z.object({ hub_id: z.string(), team_id: z.string() })).default([]),
}).strict();

export const RefreshRequestSchema = z.object({
  refresh_token: z.string().min(1),
}).strict();

export const PROJECT_LANGUAGES = ["en", "zh-CN"] as const;
export const ProjectLanguageSchema = z.enum(PROJECT_LANGUAGES);
export type ProjectLanguage = z.infer<typeof ProjectLanguageSchema>;

export const TeamFileSchema = z.object({
  team_id: z.string().min(1),
  name: nameSchema,
  owner_id: z.string().min(1),
  members: z.array(z.object({ user_id: z.string().min(1), display_name: nameSchema, is_admin: z.boolean() })),
});
export type TeamFile = z.infer<typeof TeamFileSchema>;

export const SelectionSchema = z.object({
  member_ids: z.array(z.string().min(1)).default([]),
  invite_ids: z.array(z.string().min(1)).default([]),
}).strict();

export const RenameRequestSchema = z.object({ name: nameSchema }).strict();

export const CreateProjectRequestSchema = SelectionSchema.extend({
  name: z.string(),
  utc_offset: z.number().int().min(-11).max(12),
  language: ProjectLanguageSchema.optional(),
}).strict();

export const InviteRequestSchema = z.object({
  display_name: z.string(),
}).strict();

export const QuestionSchema = z.object({
  id: z.string().min(1),
  q: z.string().min(1),
  multi: z.boolean(),
  options: z.array(z.string().min(1)).min(1),
}).strict();

export const QuestionCardPayloadSchema = z.object({
  questions: z.array(QuestionSchema).min(1),
}).strict().superRefine((value, ctx) => {
  const ids = value.questions.map((item) => item.id);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "问题 id 重复" });
});

export const AnswerItemSchema = z.object({
  question_id: z.string().min(1),
  selected: z.array(z.string()),
  other: z.string().nullable(),
}).strict();

export const AnswerPayloadSchema = z.object({
  card_id: z.string().min(1),
  answers: z.array(AnswerItemSchema).min(1),
}).strict();

export const AnswerCardRequestSchema = z.object({
  answers: z.array(AnswerItemSchema).min(1),
}).strict();

export const SendMessageRequestSchema = z.object({
  text: z.string(),
  mentions: z.array(z.string().min(1)).optional(),
  as: z.enum(["member", "manager", "avatar"]).optional(),
  file_ids: z.array(z.string().min(1)).optional(),
  kind: z.literal("question_card").optional(),
  payload: QuestionCardPayloadSchema.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.kind === "question_card") {
    if (!value.payload) ctx.addIssue({ code: "custom", message: "缺少问题" });
    return;
  }
  if (value.payload) ctx.addIssue({ code: "custom", message: "payload 无效" });
  if (!value.text.trim() && !(value.file_ids?.length)) {
    ctx.addIssue({ code: "custom", message: "缺少内容" });
  }
});

export const ManagerFileSchema = z.object({
  delivered: z.record(z.string().min(1), z.number().int().nonnegative()),
  last_time_wake_at: msOrNull,
});

const BriefAckMapSchema = z.record(z.string().min(1), z.number().int().positive());

export const AckRequestSchema = z.object({
  delivered: z.record(z.string().min(1), z.number().int().nonnegative()),
  last_time_wake_at: msOrNull.optional(),
  briefs: BriefAckMapSchema.optional(),
}).strict();

export const AvatarAckRequestSchema = z.object({
  briefs: BriefAckMapSchema,
}).strict();

export const ParticipantSchema = z.object({
  kind: z.enum(["member", "manager", "avatar"]),
  member_id: z.string().nullable(),
});

export const ConversationSchema = z.object({
  conversation_id: z.string().min(1),
  project_id: z.string().min(1),
  type: z.enum(["group", "manager_dm", "member_dm", "avatar_dm", "manager_avatar"]),
  participants: z.array(ParticipantSchema),
  readonly_viewers: z.array(z.string()),
  closed: z.boolean(),
});

export const ReadsFileSchema = z.object({
  reads: z.record(z.string(), z.record(z.string(), z.number().int().nonnegative())),
});

export const OpenConversationRequestSchema = z.object({
  type: z.enum(["member_dm", "avatar_dm", "manager_avatar"]),
  peer: z.string().min(1),
}).strict();

export const AgentEnabledRequestSchema = z.object({
  enabled: z.boolean(),
}).strict();

export const AgentStatusReportSchema = z.object({
  status: z.enum(["idle", "queued", "running", "error"]),
}).strict();

export const ReadRequestSchema = z.object({
  seq: z.number().int().positive(),
}).strict();

export const ConversationsFileSchema = z.object({
  conversations: z.array(ConversationSchema),
});

export const PROJECT_DISCUSSING = "目标讨论中";
export const PROJECT_ACTIVE = "进行中";
export const PROJECT_ACCEPTING = "待验收";

export const ProjectMemberSchema = z.object({
  user_id: z.string().min(1),
  display_name: nameSchema,
  is_admin: z.boolean(),
  avatar_enabled: z.boolean(),
});

export const FormerMemberSchema = z.object({
  user_id: z.string().min(1),
  display_name: nameSchema,
});

export const ProjectFileSchema = z.object({
  team_id: z.string().min(1),
  invite_ids: z.array(z.string().min(1)),
  project_id: z.string().min(1),
  owner_id: z.string().min(1),
  name: nameSchema,
  utc_offset: z.number().int().min(-11).max(12),
  language: ProjectLanguageSchema.optional(),
  status: z.enum([PROJECT_DISCUSSING, PROJECT_ACTIVE, PROJECT_ACCEPTING]),
  manager_enabled: z.boolean(),
  members: z.array(ProjectMemberSchema),
  former_members: z.array(FormerMemberSchema),
  created_at: ms,
});

export const SenderSchema = z.union([
  z.object({ kind: z.literal("member"), member_id: z.string().min(1) }),
  z.object({ kind: z.literal("manager"), member_id: z.null() }),
  z.object({ kind: z.literal("avatar"), member_id: z.string().min(1) }),
  z.object({ kind: z.literal("system") }),
]);

const DeliverableSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
}).strict();

const MilestoneSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  deadline: ms,
  deliverable_ids: z.array(z.string()),
  depends_on: z.array(z.string()),
}).strict();

const PlanMemberSchema = z.object({
  member_id: z.string().min(1),
  role: z.string(),
  takes_tasks: z.boolean(),
  notes: z.string(),
}).strict();

export const PlanBodySchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  final_deadline: ms,
  required_deliverables: z.array(DeliverableSchema),
  optional_deliverables: z.array(DeliverableSchema),
  milestones: z.array(MilestoneSchema).min(1),
  members: z.array(PlanMemberSchema),
  change_note: z.string(),
}).strict();

export const DraftSchema = PlanBodySchema.extend({
  draft_id: z.string().min(1),
  project_id: z.string().min(1),
  version: z.number().int().positive(),
  status: z.literal("draft"),
  created_at: ms,
}).strict();

export const PlanSchema = PlanBodySchema.extend({
  plan_id: z.string().min(1),
  project_id: z.string().min(1),
  version: z.number().int().positive(),
  status: z.literal("official"),
  confirmed_at: ms,
  confirmed_by: z.string().min(1),
}).strict();

export const PlanConfirmPayloadSchema = z.object({
  draft_id: z.string().min(1),
  version: z.number().int().positive(),
  name: z.string().min(1),
  final_deadline: ms,
  milestone_count: z.number().int().nonnegative(),
  deliverable_count: z.number().int().nonnegative(),
  change_note: z.string(),
}).strict();

const HistorySchema = z.object({
  at: ms,
  by: z.string().min(1),
  action: z.string().min(1),
  note: z.string(),
}).strict();

export const TodoSchema = z.object({
  id: z.string().min(1),
  milestone_id: z.string().min(1),
  assignee: z.string().min(1),
  title: z.string().min(1),
  requirements: z.string(),
  due_at: ms,
  check_at: ms,
  status: z.enum(["open", "submitted", "rejected", "done", "cancelled"]),
  files: z.array(z.string()),
  history: z.array(HistorySchema),
}).strict();

const MilestoneStateSchema = z.enum(["pending", "active", "done", "missed"]);

export const ProgressSchema = z.object({
  table_id: z.string().min(1),
  project_id: z.string().min(1),
  version: z.number().int().positive(),
  plan_version: z.number().int().positive(),
  trigger: z.enum(["new_plan", "milestone_done", "milestone_missed"]),
  milestone_states: z.record(z.string(), MilestoneStateSchema),
  todos: z.array(TodoSchema),
}).strict();

const HistoryInputSchema = z.object({
  at: ms,
  by: z.string().min(1),
  action: z.string().min(1).default("update"),
  note: z.string().default(""),
}).strip();

const FileInputSchema = z.union([
  z.string().min(1),
  z.object({ file_id: z.string().min(1) }).passthrough().transform((item) => item.file_id),
]);

const TodoInputSchema = z.object({
  id: z.string().min(1),
  milestone_id: z.string().min(1),
  assignee: z.string().min(1),
  title: z.string().min(1),
  requirements: z.string().default(""),
  due_at: ms,
  check_at: ms.optional(),
  status: z.enum(["open", "submitted", "rejected", "done", "cancelled"]),
  files: z.array(FileInputSchema).default([]),
  history: z.array(HistoryInputSchema).default([]),
}).strip().transform((todo) => ({
  ...todo,
  check_at: todo.check_at ?? todo.due_at,
}));

export const PutProgressRequestSchema = z.object({
  base_version: z.coerce.number().int().nonnegative(),
  trigger: z.enum(["new_plan", "milestone_done", "milestone_missed"]),
  milestone_states: z.record(z.string(), MilestoneStateSchema),
  todos: z.array(TodoInputSchema),
}).strip();

export const PatchTodoRequestSchema = z.object({
  title: z.string().trim().min(1).optional(),
  requirements: z.string().optional(),
  check_at: ms.optional(),
  due_at: ms.optional(),
  assignee: z.string().min(1).optional(),
  status: TodoSchema.shape.status.optional(),
  note: z.string().optional(),
}).strict();

export const TodoBriefReasonSchema = z.enum(["assigned", "updated", "rejected", "manual"]);

export const TodoBriefStateSchema = z.object({
  rev: z.number().int().positive(),
  assignee: z.string().min(1),
  reason: TodoBriefReasonSchema,
  updated_at: ms,
  delivered: z.record(z.string().min(1), z.number().int().nonnegative()),
}).strict();

export const BriefsFileSchema = z.object({
  todos: z.record(z.string().min(1), TodoBriefStateSchema),
}).strict();

export const MilestoneStatusRequestSchema = z.object({
  status: z.enum(["done", "missed"]),
}).strict();

export const FileRefSchema = z.object({
  file_id: z.string().min(1),
  name: z.string().min(1),
  size: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  staging_path: z.string().min(1),
  conversation_id: z.string().min(1),
  message_id: z.string().nullable(),
  uploader: z.string().min(1),
});

export const StagingIndexSchema = z.object({
  files: z.array(FileRefSchema),
});

export const FormalSourceSchema = z.object({
  file_id: z.string().nullable(),
  message_id: z.string().nullable(),
  by: z.string().min(1),
  uploader: z.string().nullable(),
});

export const FormalFileSchema = z.object({
  files: z.record(z.string(), FormalSourceSchema),
});

export const DriveOpsRequestSchema = z.object({
  op: z.enum(["mkdir", "rename", "move", "delete"]),
  path: z.string().min(1),
  to: z.string().min(1).optional(),
  as: z.enum(["member", "manager"]).optional(),
}).strict();

export const DriveCopyRequestSchema = z.object({
  file_id: z.string().min(1),
  path: z.string().min(1),
  as: z.literal("manager"),
}).strict();

export const MessageSchema = z.object({
  message_id: z.string().min(1),
  conversation_id: z.string().min(1),
  seq: z.number().int().positive(),
  sender: SenderSchema,
  created_at: ms,
  kind: z.enum(["text", "system", "plan_confirm", "question_card", "answer"]),
  text: z.string(),
  mentions: z.array(z.string()),
  wake_manager: z.boolean().optional(),
  payload: z.union([QuestionCardPayloadSchema, AnswerPayloadSchema, PlanConfirmPayloadSchema]).optional(),
  files: z.array(FileRefSchema).optional(),
});

export type HubConfig = z.infer<typeof HubConfigSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type User = z.infer<typeof UserSchema>;
export type UsersFile = z.infer<typeof UsersFileSchema>;
export type TokenRecord = z.infer<typeof TokenRecordSchema>;
export type TokensFile = z.infer<typeof TokensFileSchema>;
export type CodeRecord = z.infer<typeof CodeRecordSchema>;
export type CodesFile = z.infer<typeof CodesFileSchema>;
export type Participant = z.infer<typeof ParticipantSchema>;
export type Conversation = z.infer<typeof ConversationSchema>;
export type ConversationsFile = z.infer<typeof ConversationsFileSchema>;
export type ReadsFile = z.infer<typeof ReadsFileSchema>;
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;
export type ProjectFile = z.infer<typeof ProjectFileSchema>;
export type FileRef = z.infer<typeof FileRefSchema>;
export type FormalSource = z.infer<typeof FormalSourceSchema>;
export type ChatMessage = z.infer<typeof MessageSchema>;
export type ManagerFile = z.infer<typeof ManagerFileSchema>;
export type PlanBody = z.infer<typeof PlanBodySchema>;
export type DraftFile = z.infer<typeof DraftSchema>;
export type PlanFile = z.infer<typeof PlanSchema>;
export type PlanConfirmPayload = z.infer<typeof PlanConfirmPayloadSchema>;
export type QuestionCardPayload = z.infer<typeof QuestionCardPayloadSchema>;
export type AnswerPayload = z.infer<typeof AnswerPayloadSchema>;
export type Todo = z.infer<typeof TodoSchema>;
export type ProgressFile = z.infer<typeof ProgressSchema>;
export type TodoBriefReason = z.infer<typeof TodoBriefReasonSchema>;
export type TodoBriefState = z.infer<typeof TodoBriefStateSchema>;
export type BriefsFile = z.infer<typeof BriefsFileSchema>;
