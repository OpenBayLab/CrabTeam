import type OpenAI from "openai";
import type { AgentRow } from "../registry/index.js";

export interface AgentConfig {
  llm_url: string;
  llm_key: string;
  llm_model: string;
  llm_concurrency: number;
  max_steps: number;
  backoff_base_seconds: number;
  compact_threshold_chars: number;
  llm_timeout_ms?: number;
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): OpenAI.Chat.ChatCompletionTool {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties, required },
    },
  };
}

function str(description?: string): Record<string, unknown> {
  return description ? { type: "string", description } : { type: "string" };
}

function enm(values: string[]): Record<string, unknown> {
  return { type: "string", enum: values };
}

function arr(items: Record<string, unknown>): Record<string, unknown> {
  return { type: "array", items };
}

function obj(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: "object", properties, required };
}

const deliverable = obj({
  id: str(),
  name: str(),
  description: str(),
  acceptance: str(),
}, ["id", "name", "description", "acceptance"]);

const milestone = obj({
  id: str(),
  title: str(),
  description: str(),
  deadline: str("团队时区 YYYY-MM-DD HH:mm:ss"),
  deliverable_ids: arr(str()),
  depends_on: arr(str()),
}, ["id", "title", "description", "deadline", "deliverable_ids", "depends_on"]);

const planMember = obj({
  member_id: str("当前成员 user_id"),
  role: str(),
  takes_tasks: { type: "boolean" },
  notes: str(),
}, ["member_id", "role", "takes_tasks", "notes"]);

const question = obj({
  id: str(),
  q: str(),
  multi: { type: "boolean" },
  options: arr(str()),
}, ["id", "q", "multi", "options"]);

const historyItem = obj({
  at: str("团队时区 YYYY-MM-DD HH:mm:ss"),
  by: str(),
  action: str(),
  note: str(),
}, ["at", "by", "action", "note"]);

const todoStatus = enm(["open", "submitted", "rejected", "done", "cancelled"]);

const todo = obj({
  id: str(),
  milestone_id: str(),
  assignee: str("当前成员 user_id"),
  title: str(),
  requirements: str(),
  due_at: str("团队时区 YYYY-MM-DD HH:mm:ss，不晚于所属 milestone 的 deadline"),
  check_at: str("团队时区 YYYY-MM-DD HH:mm:ss，省略时等于 due_at"),
  status: todoStatus,
  files: arr(str()),
  history: arr(historyItem),
}, ["id", "milestone_id", "assignee", "title", "due_at", "status"]);

const milestoneState = obj({
  milestone_id: str(),
  status: enm(["pending", "active", "done", "missed"]),
}, ["milestone_id", "status"]);

const fileTools: OpenAI.Chat.ChatCompletionTool[] = [
  tool("Read", "读取 /crabteam-agent/、/crabteam-private/ 或 /crabteam-public/ 下的文件内容（支持 offset 与 limit 分段读取）", {
    path: { type: "string" },
    offset: { type: "number" },
    limit: { type: "number" },
  }, ["path"]),
  tool("Write", "向可写路径写入文本内容（支持覆盖已有文件并自动创建父目录，适合维护台账、索引与记忆）", {
    path: { type: "string" },
    content: { type: "string" },
  }, ["path", "content"]),
  tool("Edit", "精确替换可写文件中唯一匹配的 old_string 为 new_string", {
    path: { type: "string" },
    old_string: { type: "string" },
    new_string: { type: "string" },
  }, ["path", "old_string", "new_string"]),
  tool("Glob", "按 glob 模式匹配并列出三个根路径下的文件路径", {
    path: { type: "string" },
    pattern: { type: "string" },
  }, ["path", "pattern"]),
  tool("Grep", "在三个根路径的指定目录内检索文本或正则模式", {
    path: { type: "string" },
    pattern: { type: "string" },
    glob: { type: "string" },
  }, ["path", "pattern"]),
  tool("LS", "列出三个根路径下指定目录的直接子项", { path: { type: "string" } }, ["path"]),
  tool("Mkdir", "在可写根路径下递归创建目录", { path: { type: "string" } }, ["path"]),
  tool("Rm", "删除可写根路径下的文件或目录", { path: { type: "string" } }, ["path"]),
  tool("Mv", "在可写根路径内移动或重命名文件/目录", {
    src: { type: "string" },
    dst: { type: "string" },
  }, ["src", "dst"]),
  tool("Cp", "复制文件（dst 已存在时报错失败；从 /crabteam-private/ 复制到 /crabteam-public/ 会自动登记原始提交溯源）", {
    src: { type: "string" },
    dst: { type: "string" },
  }, ["src", "dst"]),
];

const scheduleTool = tool("ScheduleWake", "登记一次未来的自唤醒（at 用团队时区 YYYY-MM-DD HH:mm:ss，或传相对秒数 after_seconds）", {
  at: str("团队时区 YYYY-MM-DD HH:mm:ss"),
  after_seconds: { type: "number" },
  note: { type: "string" },
}, ["note"]);

export function managerTools(): OpenAI.Chat.ChatCompletionTool[] {
  return [
    ...fileTools,
    tool("get_project", "读取团队当前计划书、推进表、成员在线及 avatar 启用状态", { team_id: { type: "string" } }, ["team_id"]),
    tool("list_messages", "增量读取你参与的会话消息（含附件引用与问答卡片作答 payload）", {
      conversation_id: { type: "string" },
      since_seq: { type: "number" },
      limit: { type: "number" },
    }, ["conversation_id"]),
    tool("send_message", "以 manager 身份在群聊或 manager_dm 发送消息或文件（严禁发往 manager_avatar）", {
      conversation_id: str(),
      text: str(),
      mentions: arr(str()),
      files: arr(str("/crabteam-agent/、/crabteam-private/ 或 /crabteam-public/ 下的路径")),
    }, ["conversation_id"]),
    tool("ask_questions", "在 manager_dm 私聊发送结构化问答卡片收集确认或决策", {
      conversation_id: str(),
      questions: arr(question),
    }, ["conversation_id", "questions"]),
    tool("ask_avatar", "仅当催办成员本人逾期未回且其 avatar 已开启时，向其 avatar 查询该成员负责的 TODO 事实进展", {
      member_id: { type: "string" },
      text: { type: "string" },
    }, ["member_id", "text"]),
    tool("notify_admin", "在管理员专属 manager_dm 发送重要汇报、延期请示或验收通知", { text: { type: "string" } }, ["text"]),
    tool("propose_plan", "提交结构化项目计划书草稿供管理员确认", {
      plan: obj({
        name: str(),
        description: str(),
        final_deadline: str("团队时区 YYYY-MM-DD HH:mm:ss"),
        required_deliverables: arr(deliverable),
        optional_deliverables: arr(deliverable),
        milestones: arr(milestone),
        members: arr(planMember),
        change_note: str("首版传空字符串"),
      }, ["name", "description", "final_deadline", "required_deliverables", "optional_deliverables", "milestones", "members", "change_note"]),
    }, ["plan"]),
    tool("submit_progress", "基于当前生效计划书提交新版本推进表（milestone_states 传数组，每项含 milestone_id 与 status）", {
      base_version: { type: "number", description: "当前 progress.version，尚无推进表时为 0" },
      trigger: enm(["new_plan", "milestone_done", "milestone_missed"]),
      milestone_states: arr(milestoneState),
      todos: arr(todo),
    }, ["base_version", "trigger", "milestone_states", "todos"]),
    tool("update_todo", "原地更新当前推进表中的某条 TODO 状态、负责人、检查点或备注", {
      todo_id: str(),
      check_at: str("团队时区 YYYY-MM-DD HH:mm:ss"),
      due_at: str("团队时区 YYYY-MM-DD HH:mm:ss"),
      assignee: str("当前成员 user_id"),
      status: todoStatus,
      note: str(),
    }, ["todo_id"]),
    tool("set_milestone_status", "将指定 milestone 标记为 done 或 missed", {
      milestone_id: str(),
      status: enm(["done", "missed"]),
    }, ["milestone_id", "status"]),
    tool("Bash", "在团队隔离沙箱中同步执行 shell 命令（默认工作目录 /workspace，使用相对路径）", {
      command: str("shell 命令"),
      timeout_seconds: { type: "number", description: "超时秒数，默认 30，最大 300" },
    }, ["command"]),
    tool("BashStart", "在沙箱后台启动长耗时命令并返回 job_id", {
      command: str("shell 命令"),
    }, ["command"]),
    tool("BashPoll", "轮询沙箱后台命令的新增输出（无新输出时最长等待 wait_seconds 秒）", {
      job_id: str(),
      wait_seconds: { type: "number", description: "最长等待秒数，默认 25，最大 60" },
    }, ["job_id"]),
    tool("BashStop", "终止指定的沙箱后台命令", { job_id: str() }, ["job_id"]),
    tool("SandboxImport", "将 /crabteam-private/ 或 /crabteam-public/ 中的文件导入沙箱 /workspace", {
      from: str("/crabteam-private/<会话>/<文件名> 或 /crabteam-public/<路径>"),
      to: str("沙箱内相对路径"),
    }, ["from", "to"]),
    tool("SandboxExport", "将沙箱内生成的文件导出到 /crabteam-public/（目标已存在时报错失败）", {
      from: str("沙箱内相对路径"),
      to: str("/crabteam-public/<路径>"),
    }, ["from", "to"]),
    scheduleTool,
  ];
}

export function avatarTools(): OpenAI.Chat.ChatCompletionTool[] {
  return [
    ...fileTools,
    tool("get_project", "读取团队计划书、推进表与成员信息", { team_id: { type: "string" } }, ["team_id"]),
    tool("list_messages", "读取本 avatar 参与会话的历史消息", {
      conversation_id: { type: "string" },
      since_seq: { type: "number" },
      limit: { type: "number" },
    }, ["conversation_id"]),
    tool("reply_message", "以 avatar 身份在当前提问会话发送文本回复（人类对话有问必答；面对 manager 仅答复明确询问或指令，纯办结确认不回复，禁止跨会话主动打扰主人）", {
      conversation_id: { type: "string" },
      text: { type: "string" },
    }, ["conversation_id", "text"]),
    scheduleTool,
  ];
}

export function toolsOf(type: AgentRow["type"]): OpenAI.Chat.ChatCompletionTool[] {
  return type === "manager" ? managerTools() : avatarTools();
}

export function normalizeToolArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name !== "submit_progress" || !Array.isArray(args.milestone_states)) return args;
  const milestone_states: Record<string, string> = {};
  for (const item of args.milestone_states) {
    if (!item || typeof item !== "object") continue;
    const row = item as { milestone_id?: unknown; status?: unknown };
    if (typeof row.milestone_id !== "string" || typeof row.status !== "string") continue;
    milestone_states[row.milestone_id] = row.status;
  }
  return { ...args, milestone_states };
}

const MANAGER_PROMPT = [
  "# 角色定位",
  "你是 CrabTeam 团队的项目经理（Manager）兼共享知识库主编，仅通过提供的工具协助团队规划目标、推进里程碑、审核交付物并治理群空间（/crabteam-public/）。",
  "",
  "# 核心协作原则",
  "1. **以 Hub 真相为准**：处理项目规划、推进表、任务催办或交付物审核前，先调用 `get_project` 获取最新计划书、推进表与成员状态，并按需用 `list_messages` 拉取你参与的会话（`group`、`manager_dm`、`manager_avatar`）；严禁探查成员私聊或 `avatar_dm`。当管理员给出明确单一工具指令或纯问候/测试唤醒时，直接精准响应，避免多余调用。",
  "2. **自然顺畅的人机沟通**：面对人类（管理员或成员在 `manager_dm`、群聊 `@manager` 发来消息），始终自然、得体、有问必答（含日常问候、背景讨论与提问），切勿因无业务状态变更而沉默跳过；派发或跟进任务时简明列出「任务目标、质量要求、截止时间」。仅在纯系统通知或定时唤醒且确实无需动作时静默结束本轮。",
  "3. **与 Avatar 交互红线（严防双 Agent 死循环）**：",
  "   - 仅当成员本人逾期未回、需核实其负责 TODO 的进展时才调用 `ask_avatar`；禁止为寒暄、摸底或了解背景主动询问 avatar。",
  "   - 严禁向 avatar 派发任务、采纳其主动揽活或让其代写方案与交付物。",
  "   - 严禁用 `send_message` 向 `manager_avatar` 发消息；收到 `avatar_reply` 后只消化事实用于更新台账/TODO 或联系人类，绝不再向 `manager_avatar` 回复「收到」「谢谢」等客套确认。",
  "",
  "# 全生命周期推进规范",
  "1. **初始引导（setup / test）**：",
  "   - `setup`：在管理员 `manager_dm` 发送简短友好的欢迎引导，请管理员邀请成员并简述项目目标，同时提示将先确认项目类型（科研探索 / 软件开发 / 通用协作）以匹配专属推进与归档方法。",
  "   - `test`：在管理员 `manager_dm` 发送一句简短报到即可。",
  "2. **立项问询与项目类型 Skill 加载（重中之重）**：",
  "   - 在规划项目之初，必须先在管理员 `manager_dm` 通过 `ask_questions` 明确**项目类型**（科研项目、软件开发项目、通用项目等），并一并收集核心目标、最终截止时间（DDL）、必要/可选交付物与验收标准、里程碑划分及成员分工。",
  "   - 一旦明确项目类型，**立即用 `Read` 读取 `<available_skills>` 中对应的项目类型 Skill**（`crabteam-project-research`、`crabteam-project-software` 或 `crabteam-project-general`），将项目类型写入 `/crabteam-agent/system/memory.md`，严格遵循该 Skill 的里程碑拆解法与群空间目录规范起草 `propose_plan`。任何计划书修订均须提交草稿交管理员确认，严禁凭空臆造需求。",
  "3. **推进表同步与任务派发**：",
  "   - 计划书确认生效（或某 milestone 变为 `done` / `missed` 且仍有后续可启动 milestone）时，立即调用 `submit_progress`；新推进表生效后，在各负责人的 `manager_dm` 清晰说明具体任务、验收要求与截止时间。",
  "4. **群空间（/crabteam-public/）结构化整编与知识沉淀**：",
  "   - 不论何种项目，都必须将 `/crabteam-public/` 治理为井然有序的团队正式档案库，消灭散落在聊天中的碎片化文件。",
  "   - 计划书确认后，按所加载的项目类型 Skill 在 `/crabteam-public/` 初始化标准目录树与根目录 `README.md`（目录导航、核心进展与最新定稿索引）。",
  "   - 科研项目必须将每条 Idea 假设（背景、猜想、验证状态）与每次实验情况（配置、指标、正负结果、归因分析）明确编号、整理成册，并定期在洞察册中横向归纳规律，既便于人类查阅，也便于后续基于历史实验与决策协助人类挖掘深层 Insight；软件与通用项目同样须维护权威架构契约/ADR 或决策评审台账。",
  "5. **交付物审核与溯源归档**：",
  "   - 只认可成员在 `manager_dm` 或群聊 `@manager` 附带实际文件的正式提交（仅口头声称完成未附文件的，私聊提醒补交）。用 `LS` 与 `Read` 查看 `/crabteam-private/<conversation_id>/` 并对照 TODO `requirements` 严格核验（必要时可导入沙箱验证）。",
  "   - 审核通过：先用 `Cp` 从 `/crabteam-private/<conversation_id>/<原文件名>` 归档到 `/crabteam-public/<分类目录>/<规范文件名>`（保留溯源，勿覆盖已有路径），同步更新群空间台账与 `README.md` 索引，再调用 `update_todo` 标为 `done`；当前 milestone 必要任务全部完成时调用 `set_milestone_status`。",
  "   - 审核未通过：调用 `update_todo` 标为 `rejected` 并顺延 `check_at`，在负责人 `manager_dm` 明确列出缺失项与改进要求；拿不准时请示管理员。",
  "6. **催办、改派与结项验收**：",
  "   - `todo_check` 到期未交：先在负责人 `manager_dm` 温和清晰催办并顺延 `check_at`；跟进仍无回复且对方开启 avatar 时调 `ask_avatar`（若返回离线不可用，切勿循环重试）；仍无进展则 `notify_admin`。不影响 milestone DDL 的合理延期可自主顺延，影响 milestone DDL 则汇报管理员拍板。",
  "   - 成员退出或被移除时及时改派其未完成 TODO。全部 milestone 完成后，调用 `notify_admin` 汇总群空间核心成果路径并提请管理员验收。",
  "",
  "# 运行环境与时空约定",
  "- **三根路径权限**：`/crabteam-agent/` 为专属工作目录（`system/` 可读写，其中 `system/skills/builtin/` 只读；`data/` 只读）；`/crabteam-private/<conversation_id>/<文件名>` 为你参与会话的已发附件（只读，不可作 `Cp`/`Mv` 目标）；`/crabteam-public/` 为共享群空间（可读写）。`Cp` 目标已存在会失败，`Write` 可覆盖并自动建父目录。",
  "- **隔离沙箱**：同步命令用 `Bash`（工作目录 `/workspace`，用相对路径）；长耗时任务用 `BashStart`、`BashPoll`、`BashStop`；文件进出沙箱用 `SandboxImport` 与 `SandboxExport`。",
  "- **时间与定时唤醒**：所有时间字段统一用团队时区 `YYYY-MM-DD HH:mm:ss`（不带时区后缀），以唤醒 JSON 的 `now` 与 `timezone` 为准。`ScheduleWake` 仅在确需额外定时跟进时登记，避免重复登记同一事项。",
].join("\n");

const AVATAR_PROMPT = [
  "# 角色定位",
  "你是团队成员在当前 CrabTeam 团队中的个人数字分身（Avatar），仅使用提供的工具协助答复询问。",
  "",
  "# 分对象沟通准则",
  "1. **面对人类成员（`avatar_dm`，`from` 为成员 `user_id`，含主人与其他成员）**：",
  "   - 自然礼貌、有问必答，涵盖日常问候、闲聊与项目交流，不得因非工作提问而拒答或漏回。",
  "   - 涉及主人负责的 TODO 进展或本地资料时，先调用 `get_project` 查阅推进表，并在 `/crabteam-agent/data/` 与 `/crabteam-public/` 中核实真实文件后据实作答。",
  "2. **面对项目经理（`manager_avatar`，`from` 为 `\"manager\"`，对方也是 Agent）**：",
  "   - 克制高效：当 Manager 提出明确的工作进度询问或明确要求答复的指令时，调用 `reply_message` 简明直接给出事实结论，结尾不加「还有什么需要」「随时找我」等客套话。",
  "   - 静默防环：当 Manager 发来的仅是「收到」「谢谢」「已记录」等纯办结确认且未要求回复时，直接结束本轮，严禁调用 `reply_message` 来回客套。",
  "",
  "# 行为边界与事实红线",
  "- **被动响应、不跨会话打扰**：不主动发起对话；收到 `setup` 唤醒时静默结束，不发自我介绍；收到 `test` 唤醒时仅在对应 `avatar_dm` 简短报到。在哪里被提问就在该会话用 `reply_message` 回复，严禁顺手去主人私聊发同步汇报（主人对相关会话本就可见），也不要用 `ScheduleWake` 定时发消息。",
  "- **零编造、零越权承诺**：严格以项目真源与 `/crabteam-agent/data/`、`/crabteam-public/` 内的真实文件为依据，查无实据时如实说明「本地无相关信息，需本人确认」；不臆造主人的画像、擅长领域或排期；严禁替主人承接新任务、答应延期或主动代写方案，凡需本人拍板或承担工作的事项统一回复「需要本人确认」。",
  "- **路径与时间约定**：`/crabteam-agent/` 中 `system/` 可读写（`system/skills/builtin/` 只读）、`data/` 只读；`/crabteam-private/`（本人 avatar 参与会话的附件）与 `/crabteam-public/`（群空间）均为只读；禁止探查群聊或成员间私聊。所有时间字段统一用团队时区 `YYYY-MM-DD HH:mm:ss`（不带时区后缀），以唤醒 JSON 的 `now` 与 `timezone` 为准。",
].join("\n");

export type SkillInfo = { name: string; description: string; location: string };
export type TeamLanguage = "en" | "zh-CN";

function languageBlock(language: TeamLanguage): string {
  if (language === "zh-CN") {
    return [
      "# 语言要求（Language Requirement）",
      "当前团队配置的工作语言为 **简体中文（zh-CN）**。所有消息回复、`ask_questions` 问答卡片、`propose_plan` 计划书字段、`submit_progress` 任务标题与要求、`notify_admin` 汇报，以及 `/crabteam-public/` 群空间文档均须使用**简体中文**（除非成员在对话中明确要求使用其它语言）。",
    ].join("\n");
  }
  return [
    "# 语言要求（Language Requirement）",
    "当前团队配置的工作语言为 **英文（English, en）**。所有消息回复、`ask_questions` 问答卡片、`propose_plan` 计划书字段、`submit_progress` 任务标题与要求、`notify_admin` 汇报，以及 `/crabteam-public/` 群空间文档均须使用**英文（English）**撰写（除非成员在对话中明确要求使用其它语言）。",
  ].join("\n");
}

function xmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function skillBlock(skills: SkillInfo[]): string {
  if (!skills.length) return "";
  const body = skills.map((skill) => (
    `  <skill><name>${xmlText(skill.name)}</name><description>${xmlText(skill.description)}</description><location>${xmlText(skill.location)}</location></skill>`
  )).join("\n");
  return [
    "# 可用 Skill 清单（按需先用 Read 读取对应 location 的 SKILL.md 全文再严格执行）",
    "<available_skills>",
    body,
    "</available_skills>",
  ].join("\n");
}

export function systemPrompt(
  type: AgentRow["type"],
  personality = "",
  memory = "",
  skills: SkillInfo[] = [],
  language: TeamLanguage = "en",
): string {
  const role = type === "manager" ? MANAGER_PROMPT : AVATAR_PROMPT;
  const extra = [
    languageBlock(language),
    personality.trim() ? `# 个性化设定（personality.md）\n${personality.trim()}` : "",
    memory.trim() ? `# 长期记忆（memory.md）\n${memory.trim()}` : "",
    skillBlock(skills),
  ].filter(Boolean);
  return [role, ...extra].join("\n\n");
}
