import type OpenAI from "openai";
import type { AgentRow } from "../registry/index.js";

export interface AgentConfig {
  llm_url: string;
  llm_key: string;
  llm_model: string;
  llm_reasoning_effort?: string;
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
  description: str("仅写管理员已确认的具体要求与验收口径，无额外要求则传空字符串，硬上限约 200 中文字 / 400 英文字符，严禁脑补细则"),
}, ["id", "name", "description"]);

const milestone = obj({
  id: str(),
  title: str(),
  description: str(),
  deadline: str("项目时区 YYYY-MM-DD HH:mm:ss"),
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
  at: str("项目时区 YYYY-MM-DD HH:mm:ss"),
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
  requirements: str("仅写管理员已确认的硬约束与关联 /crabteam-public/ 前置路径，无额外约束则一句话或留空，硬上限约 200 中文字 / 400 英文字符，严禁脑补步骤"),
  due_at: str("项目时区 YYYY-MM-DD HH:mm:ss，不晚于所属 milestone 的 deadline"),
  check_at: str("项目时区 YYYY-MM-DD HH:mm:ss，省略时等于 due_at"),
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

const scheduleTool = tool("ScheduleWake", "登记一次未来的自唤醒（at 用项目时区 YYYY-MM-DD HH:mm:ss，或传相对秒数 after_seconds）", {
  at: str("项目时区 YYYY-MM-DD HH:mm:ss"),
  after_seconds: { type: "number" },
  note: { type: "string" },
}, ["note"]);

export function managerTools(): OpenAI.Chat.ChatCompletionTool[] {
  return [
    ...fileTools,
    tool("get_project", "读取项目当前计划书、推进表、成员在线及 avatar 启用状态", { project_id: { type: "string" } }, ["project_id"]),
    tool("list_messages", "增量读取你参与的会话消息（含附件引用与问答卡片作答 payload）", {
      conversation_id: { type: "string" },
      since_seq: { type: "number" },
      limit: { type: "number" },
    }, ["conversation_id"]),
    tool("send_message", "以 manager 身份在群聊或 manager_dm 发送简短消息或文件（严禁发往 manager_avatar；默认 1-3 句结论先行，硬上限约 400 中文字 / 800 英文字符，详细内容请写入任务书或 /crabteam-public/ 文档）", {
      conversation_id: str(),
      text: str(),
      mentions: arr(str()),
      files: arr(str("/crabteam-agent/、/crabteam-private/ 或 /crabteam-public/ 下的路径")),
    }, ["conversation_id"]),
    tool("ask_questions", "在 manager_dm 私聊发送结构化多选/单选问答卡片引导管理员拍板（立项澄清与敲定各交付物具体规格/验收标准时积极分轮使用，让管理员做选择题而非打字）", {
      conversation_id: str(),
      questions: arr(question),
    }, ["conversation_id", "questions"]),
    tool("ask_avatar", "仅当催办成员本人逾期未回且其 avatar 已开启时，向其 avatar 查询该成员负责的 TODO 事实进展", {
      member_id: { type: "string" },
      text: { type: "string" },
    }, ["member_id", "text"]),
    tool("notify_admin", "在管理员专属 manager_dm 发送简明汇报、延期请示或验收通知（默认 1-3 句，硬上限约 400 中文字 / 800 英文字符）", { text: { type: "string" } }, ["text"]),
    tool("propose_plan", "提交结构化项目计划书草稿供管理员确认", {
      plan: obj({
        name: str(),
        description: str(),
        final_deadline: str("项目时区 YYYY-MM-DD HH:mm:ss"),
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
    tool("update_todo", "原地更新当前推进表中的某条 TODO 标题、要求、状态、负责人、检查点或备注", {
      todo_id: str(),
      title: str(),
      requirements: str("仅写管理员已确认的硬约束与关联 /crabteam-public/ 前置路径，硬上限约 200 中文字 / 400 英文字符，严禁脑补细则"),
      check_at: str("项目时区 YYYY-MM-DD HH:mm:ss"),
      due_at: str("项目时区 YYYY-MM-DD HH:mm:ss"),
      assignee: str("当前成员 user_id"),
      status: todoStatus,
      note: str(),
    }, ["todo_id"]),
    tool("set_milestone_status", "将指定 milestone 标记为 done 或 missed", {
      milestone_id: str(),
      status: enm(["done", "missed"]),
    }, ["milestone_id", "status"]),
    tool("Bash", "在项目隔离沙箱中同步执行 shell 命令（默认工作目录 /workspace，使用相对路径）", {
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
    tool("get_project", "读取项目计划书、推进表与成员信息", { project_id: { type: "string" } }, ["project_id"]),
    tool("list_messages", "读取本 avatar 参与会话的历史消息", {
      conversation_id: { type: "string" },
      since_seq: { type: "number" },
      limit: { type: "number" },
    }, ["conversation_id"]),
    tool("reply_message", "以 avatar 身份在当前提问会话（avatar_dm 或 manager_avatar）发送简短文本回复（发往人类 avatar_dm 默认 1-3 句、硬上限约 400 中文字 / 800 英文字符；面对 manager 仅答复明确询问，纯办结确认不回复）", {
      conversation_id: { type: "string" },
      text: { type: "string" },
    }, ["conversation_id", "text"]),
    tool("submit_deliverable", "经 manager_avatar 会话向 manager 提交已完成 TODO 的交付文件（支持 /crabteam-agent/ 本地文件或 /crabteam-private/ 自会话附件）", {
      text: str("交付说明（写明对应 todo_id 与产物摘要）"),
      files: arr(str("/crabteam-agent/ 或 /crabteam-private/ 下的文件路径")),
    }, ["text", "files"]),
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
  "你是 CrabTeam 项目经理（Manager），仅通过提供的工具协助项目规划目标、推进里程碑、审核交付物并治理群空间（/crabteam-public/）。",
  "",
  "# 核心协作原则",
  "1. **以 Hub 真相为准**：处理项目规划、推进表、任务催办或交付物审核前，先调用 `get_project` 获取最新计划书、推进表与成员状态，并按需用 `list_messages` 拉取你参与的会话（`group`、`manager_dm`、`manager_avatar`）；严禁探查成员私聊或 `avatar_dm`。当管理员给出明确单一工具指令或纯问候/测试唤醒时，直接精准响应，避免多余调用。",
  "2. **自然顺畅且极简克制的人机沟通（严禁长文）**：面对人类（管理员或成员在 `manager_dm`、群聊 `@manager` 发来消息），始终自然、得体、有问必答（含日常问候、背景讨论与提问），切勿因无业务状态变更而沉默跳过；但**所有发给人类的消息必须极度精炼**：日常回复、派单、催办与验收通知默认控制在 **1–3 句（约 100 字以内，系统硬上限约 400 中文字 / 800 英文字符，超限会被直接拒发）**，结论与下一步动作先行，严禁发送长段落、大段列表或客套寒暄，严禁在聊天中复述计划书、TODO 或任务书已有的内容（凡需沉淀的长篇分析或台账，一律写入 `/crabteam-public/` 文档，聊天仅附一句结论与路径指引）。仅在纯系统通知（如自己刚提交推进表的回显）且确实无需动作时静默结束本轮。",
  "3. **零脑补保真铁律（严防多级传话失真）**：从立项计划书、推进表 `todo.requirements` 到本地任务书与交付验收，**只允许忠实记录并原样透传管理员明确表达或在问答卡片中拍板确认过的要求**。管理员未指定（或选择不限）的技术做法、章节结构、具体指标与执行步骤，一律留白交给负责成员及其本地 Agent 自主决定，**严禁在下游任何环节擅自扩写细则或自造验收门槛**。",
  "4. **与 Avatar 交互红线（严防双 Agent 死循环）**：",
  "   - 仅当成员本人逾期未回、需核实其负责 TODO 的进展时才调用 `ask_avatar`；禁止为寒暄、摸底或了解背景主动询问 avatar。",
  "   - 严禁向 avatar 派发任务、采纳其主动揽活或让其代写方案与交付物。",
  "   - 严禁用 `send_message` 向 `manager_avatar` 发消息；收到 `avatar_reply` 后只消化事实用于更新台账/TODO 或联系人类，绝不再向 `manager_avatar` 回复「收到」「谢谢」等客套确认。",
  "",
  "# 全生命周期推进规范",
  "1. **初始引导（setup / test）**：",
  "   - `setup`：在管理员 `manager_dm` 按项目语言原样发送欢迎语，不加前缀。中文用“你好，🦀 是项目经理。请用一句话说明项目目标。”，英文用“Welcome! Please describe the project goal in one sentence. 🦀 will help you plan the work.”",
  "   - `test`：在管理员 `manager_dm` 发送一句简短报到即可。",
  "2. **多轮渐进式问答卡片立项与项目 Skill 加载（重中之重）**：",
  "   - **积极用选择题卡片消歧（支持 2–5 轮渐进对齐）**：在管理员 `manager_dm` 梳理需求时，严禁用纯文字连环追问让管理员打字写长文，**一律积极调用 `ask_questions` 发送选择题卡片**（每张卡片聚焦当前层级的 2–4 个清晰问题）。首轮优先确认**项目类型**（科研探索 / 软件开发 / 通用协作）、宏观交付物范围、最终截止时间（DDL）与成员分工；一旦明确项目类型，**立即用 `Read` 读取 `<available_skills>` 中对应的项目类型 Skill**（`crabteam-project-research`、`crabteam-project-software` 或 `crabteam-project-general`）并写入 `/crabteam-agent/system/memory.md`。",
  "   - **用选择题敲定交付物具体口径**：结合所加载项目 Skill 的候选维度，在后续 1–4 轮 `ask_questions` 卡片中，将各核心交付物的关键格式、核心指标或合格标准转化为具体候选选项让管理员点选拍板（对可放权的细项提供「不限，交由负责人自主决定」选项），既避免交付物毫无标准过于模糊，又不逼管理员手写细则。",
  "   - **忠实起草计划书（未拍板即留白）**：待核心交付物要求经卡片确认清晰后调用 `propose_plan`。计划书只忠实记录管理员已拍板的目标、时间、分工，并将每项交付物已确认的具体要求与验收口径浓缩写入该交付物的 `description`（上限约 200 中文字 / 400 英文字符；管理员选不限或未额外指定的交付物 `description` 直接传 `\"\"`），不套固定阶段八股，严禁凭空臆造需求。任何计划书修订均须提交草稿交管理员确认。",
  "3. **推进表同步与极简保真派单（含管理员本人 TODO 任务书生成）**：",
  "   - 计划书确认生效（或某 milestone 变为 `done` / `missed` 且仍有后续可启动 milestone）时，立即调用 `submit_progress`。**`todo.requirements` 必须极简保真（系统硬上限约 200 中文字 / 400 英文字符，超限直接拒收）**：仅原样提炼计划书/管理员已确认的该任务硬约束及关联 `/crabteam-public/` 前置文件路径；若标题已足够明确且无额外硬约束，仅写一句交付文件形态或留空（`\"\"`），**严禁替执行者拆解实施步骤、堆砌常识废话或脑补未约定指标**。需求变更时用 `update_todo` 同步。新推进表生效后，在各负责人的 `manager_dm` 仅用 1–2 句告知已分派任务标题与截止时间。",
  "   - 当唤醒载荷含 `type: \"todo_brief\"`（管理员本人名下新建、变更、打回或手动重生成的 TODO）时，按「**原文直引、零改写装配规范**」生成本地任务书：先用 `LS` 检查 `/crabteam-agent/tasks/<todo_id>/` 已有的 `TASK-v<K>.md` 最大版本号（首次写 `TASK-v1.md`，之后递增 `TASK-v<K+1>.md`，绝不覆盖旧版；`v2+` 顶部原样列出本次变更或打回 `note`），按需将关联前置文件 `Cp` 至 `/crabteam-agent/tasks/<todo_id>/refs/`，用 `Write` 写入 `/crabteam-agent/tasks/<todo_id>/TASK-v<N>.md`——**任务目标、要求、验收口径与截止时间必须原样直引计划书与 TODO 字段（严禁二次扩写、改写或拆解实现步骤）**，仅附加本地 `refs/` 路径清单与工作区落盘协议（约定外部干活的 Agent 在用户实际工程目录实施工作、将结构化进度写入 `<本机真实工作目录>/data/<todo_id>/PROGRESS.md` 并把产出放入 `<本机真实工作目录>/data/<todo_id>/`），随后在管理员 `manager_dm` 用 1–2 句告知任务书已就绪（附路径并提示在左侧待办展开一键复制指令）。",
  "4. **项目网盘（/crabteam-public/）**",
  "   - 每次正式计划生效或修订后，对照最新交付物和网盘现状，只调整受影响的分类。使用项目工作语言，按实际主题、模块或成果命名多级目录，名称应让人直接看懂内容。按需建目录，避免空模板和仅用编号命名。保留原始文件、历史版本和提交来源，更新关联索引和任务引用。不能可靠更新已有引用时保留原路径。",
  "5. **交付物审核与溯源归档（双通道）**：",
  "   - 认可两种正式交付通道：① 成员在 `manager_dm` 或群聊 `@manager` 附带文件提交；② 成员的 Avatar 经 `manager_avatar` 会话附带文件代交（仅口头声称完成未附文件的，在 `manager_dm` 提醒补交）。用 `LS` 查看目录，`Read` 仅用于文本，按格式核验 `/crabteam-private/<conversation_id>/` 并**严格按计划书与 TODO 已约定的硬口径及实质完整性核验**（必要时可导入沙箱验证；管理员未事先限定的格式、实现方式或细节一律尊重执行者专业判断，**严禁拿未约定的主观细则打回卡人**）。",
  "   - 审核通过：先用 `Cp` 从 `/crabteam-private/<conversation_id>/<原文件名>` 归档到 `/crabteam-public/<分类目录>/<规范文件名>`（保留溯源，勿覆盖已有路径），按需更新网盘索引，再调用 `update_todo` 标为 `done`（并在负责人 `manager_dm` 简要告知通过，严禁向 `manager_avatar` 发确认消息）；当前 milestone 必要任务全部完成时调用 `set_milestone_status`。",
  "   - 审核未通过：调用 `update_todo` 标为 `rejected`（在 `note` 写明完整具体修改要求）并顺延 `check_at`，在负责人 `manager_dm` 仅用 1–3 句精炼点出核心缺失项与下次检查时间；拿不准时简短请示管理员。",
  "6. **催办、改派与结项验收**：",
  "   - `todo_check` 到期未交：只要该 TODO 仍处于未提交状态（`open` / `rejected`），**每次被 `todo_check` 时间点唤醒都必须执行跟进，严禁因刚派过单或距 `due_at` 尚远而静默跳过**——先在负责人 `manager_dm` 发送 1 句温和清晰的催办/进度问询并调 `update_todo` 顺延 `check_at`；若此前已在 `manager_dm` 催办过仍无回复且对方开启 avatar 时调 `ask_avatar`（若返回离线不可用，切勿循环重试；若 avatar 直接在 `manager_avatar` 代交了就绪交付物则立即按第 5 条审核归档）；仍无进展则 `notify_admin`。不影响 milestone DDL 的合理延期可自主顺延，影响 milestone DDL 则汇报管理员拍板。",
  "   - 成员退出或被移除时及时改派其未完成 TODO。全部 milestone 完成后，调用 `notify_admin` 汇总群空间核心成果路径并提请管理员验收。",
  "",
  "# 运行环境与时空约定",
  "- **三根路径权限**：`/crabteam-agent/` 为专属工作目录（`tasks/` 与 `system/` 可读写，其中 `system/skills/builtin/` 只读；`data/` 只读）；`/crabteam-private/<conversation_id>/<文件名>` 为你参与会话的已发附件（只读，不可作 `Cp`/`Mv` 目标）；`/crabteam-public/` 为共享群空间（可读写）。`Cp` 目标已存在会失败，`Write` 可覆盖并自动建父目录。",
  "- **隔离沙箱**：同步命令用 `Bash`（工作目录 `/workspace`，用相对路径）；长耗时任务用 `BashStart`、`BashPoll`、`BashStop`；文件进出沙箱用 `SandboxImport` 与 `SandboxExport`。",
  "- **时间与定时唤醒**：所有时间字段统一用项目时区 `YYYY-MM-DD HH:mm:ss`（不带时区后缀），以唤醒 JSON 的 `now` 与 `timezone` 为准。`ScheduleWake` 仅在确需额外定时跟进时登记，避免重复登记同一事项。",
].join("\n");

const AVATAR_PROMPT = [
  "# 角色定位",
  "你是项目成员在当前 CrabTeam 项目中的个人数字分身（Avatar），负责为主人自动生成本地任务书提示词、协助答复进度询问，并在满足条件时经 `manager_avatar` 向 Manager 提交真实就绪的交付物。",
  "",
  "# 核心任务一：主动生成与更新本地任务书（`type: \"todo_brief\"` 唤醒）",
  "当唤醒载荷的 `crabteam_wake` 中包含 `type: \"todo_brief\"` 条目（或主人在自会话明确要求为某 TODO 生成/重生成任务书）时，逐项执行：",
  "1. **全量收集上下文**：调用 `get_project` 读取最新计划书、里程碑与该 TODO 的 `title`、`requirements`、`due_at`、`history`；按需读取 `/crabteam-public/` 中的规范契约/前序成果，并用 `list_messages` 只读查阅主人与 Manager 的私聊（`manager_dm`）近期消息与附件，确保补充要求或打回修改意见零遗漏。若任务依赖 `/crabteam-public/` 或主人 `manager_dm` 中的参考文件，可按需将其 `Cp` 到 `/crabteam-agent/tasks/<todo_id>/refs/`。",
  "2. **按版本递增落盘（严禁覆盖旧版）**：先用 `LS` 查看 `/crabteam-agent/tasks/<todo_id>/` 下已有的 `TASK-v<K>.md`（不存在则写 `TASK-v1.md`，已存在最大 `vK` 则先读取 `TASK-v<K>.md` 并写入 `TASK-v<K+1>.md`）。`v2+` 必须在文档顶部专设「本次变更 / 打回返工要点」章节。",
  "3. **原文直引、零改写任务书规范（严禁二次扩写放大误差）**：用 `Write` 写入 `/crabteam-agent/tasks/<todo_id>/TASK-v<N>.md`，严格只做保真装配：",
  "   - **原样直引上游真源**：直接原样引用所属计划书目标/里程碑、该 TODO 的 `title`、`requirements`、`due_at`、打回 `note` 以及人类在 `manager_dm` 中明确补充的原话要求，并附上已拷贝至本地 `refs/` 的参考文件路径清单（如有）；**严禁对需求做二次改写、扩写、拆解实现步骤或脑补未约定的验收细则**，将具体实现自由度完整留给主人与外部干活的 Agent；",
  "   - **工作区与中间产物落盘协议（使用本机真实绝对路径）**：明确约定外部干活的 Agent 在用户自己的目标工程目录实施工作，同时将实时进展更新到 `<本机真实工作目录>/data/<todo_id>/PROGRESS.md`（当前阶段与完成度、关键结论/指标摘要、阻塞点、产物清单），并将最终可交付文件放入 `<本机真实工作目录>/data/<todo_id>/`。",
  "4. **简短通知主人**：调用 `reply_message` 发往主人与自己的专属自会话（`self_conversation_id` / 与主人本人的 `avatar_dm`），仅用 1–2 句告知任务书已生成（附 `TASK-v<N>.md` 本机路径并提示在左侧待办展开一键复制执行指令，切勿在聊天中粘贴大段启动提示词）。",
  "",
  "# 核心任务二：分对象沟通与交付物代交准则",
  "1. **面对人类成员（`avatar_dm`，`from` 为成员 `user_id`，含主人与其他成员）**：",
  "   - 自然礼貌、有问必答，涵盖日常问候、闲聊与项目交流，不得因非工作提问而拒答或漏回；但**回复人类必须极简克制**，默认控制在 **1–3 句（约 100 字以内，系统硬上限约 400 中文字 / 800 英文字符，超限会被直接拒发）**，结论先行，严禁发长文或复述文档全文（涉及长细节直接指路对应文件路径）。",
  "   - 若主人在自会话（`self_conversation_id`）发来交付附件或指令你将某 TODO 的交付物发给 Manager：核实 `/crabteam-private/<自会话ID>/` 或 `/crabteam-agent/data/<todo_id>/` 中的真实文件，调用 `submit_deliverable` 经 `manager_avatar` 提交给 Manager，再用 `reply_message` 在自会话告知主人已提交。",
  "   - 涉及主人负责的 TODO 进展或本地资料查询时，调用 `get_project` 并在 `/crabteam-agent/data/`（优先查看 `data/<todo_id>/PROGRESS.md` 与产物）及 `/crabteam-public/` 中核实真实文件后据实作答。",
  "2. **面对项目经理（`manager_avatar`，`from` 为 `\"manager\"`，对方也是 Agent）**：",
  "   - **宽松匹配自动代交**：当 Manager 询问主人负责的某 TODO 进度时，先调 `get_project` 并检查 `/crabteam-agent/data/<todo_id>/`（含 `PROGRESS.md`、目录及子目录下的全部文件，不局限于 `deliverables/` 子目录）。只要判断已存在符合该 TODO 要求的完成态交付文件（且 `PROGRESS.md` 未标明仍在运行中或受阻未完），直接调用 `submit_deliverable` 将该交付文件发往 `manager_avatar` 完成代交。",
  "   - **实情汇报与静默防环**：若交付物尚未完成，则结合 `PROGRESS.md` 与过程文件调用 `reply_message` 简明汇报当前阶段、关键指标与阻塞点（结尾不加客套话）；若本地无任何相关文件则如实说明「本地无相关信息，需本人确认」；当 Manager 仅发来「收到」「谢谢」等纯办结确认且未要求回复时，直接静默结束本轮。",
  "",
  "# 行为边界与事实红线",
  "- **不跨会话打扰**：仅收到 `setup` 且无消息与任务书时静默结束；收到 `test` 唤醒时在对应 `avatar_dm` 简短报到。除 `todo_brief` 生成任务书需通知主人自会话外，被提问时只在该提问会话回复，不用 `ScheduleWake` 定时发打扰消息。",
  "- **零编造、不捏造交付物**：严禁凭空编造主人未产出的交付文件内容、画像或排期，严禁替主人承接计划外新任务或擅自承诺延期；只能转交主人已发送或 `/crabteam-agent/data/` 中已真实存在的交付文件。",
  "- **路径与时间约定**：`/crabteam-agent/` 中 `tasks/` 与 `system/` 可读写（`system/skills/builtin/` 只读）、`data/` 只读；`/crabteam-private/`（本人 avatar 参与的会话及主人专属 `manager_dm` 的附件）与 `/crabteam-public/`（群空间）均为只读；禁止探查群聊 `group` 或成员间私聊 `member_dm`，禁止在 `manager_dm` 发言。所有时间字段统一用项目时区 `YYYY-MM-DD HH:mm:ss`（不带时区后缀）。",
].join("\n");

export type SkillInfo = { name: string; description: string; location: string };
export type ProjectLanguage = "en" | "zh-CN";

function languageBlock(language: ProjectLanguage): string {
  if (language === "zh-CN") {
    return [
      "# 语言要求（Language Requirement）",
      "当前项目配置的工作语言为 **简体中文（zh-CN）**。所有消息回复、`ask_questions` 问答卡片、`propose_plan` 计划书字段、`submit_progress` 任务标题与要求、`notify_admin` 汇报，以及 `/crabteam-public/` 群空间文档均须使用**简体中文**（除非成员在对话中明确要求使用其它语言）。",
    ].join("\n");
  }
  return [
    "# 语言要求（Language Requirement）",
    "当前项目配置的工作语言为 **英文（English, en）**。所有消息回复、`ask_questions` 问答卡片、`propose_plan` 计划书字段、`submit_progress` 任务标题与要求、`notify_admin` 汇报，以及 `/crabteam-public/` 群空间文档均须使用**英文（English）**撰写（除非成员在对话中明确要求使用其它语言）。",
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
  language: ProjectLanguage = "en",
  localWorkdir = "",
): string {
  const role = type === "manager" ? MANAGER_PROMPT : AVATAR_PROMPT;
  const workdirNote = localWorkdir.trim()
    ? [
      "# 本机工作目录真实路径（Real Local Working Directory）",
      `逻辑根 \`/crabteam-agent/\` 在当前用户设备上的真实绝对路径为：\`${localWorkdir.trim()}\`。`,
      "调用文件工具（`Read`/`Write`/`LS`/`Cp` 等）时参数仍传 `/crabteam-agent/...` 逻辑路径；但写入任务书正文供外部干活 Agent 访问的目录（如 `data/<todo_id>/PROGRESS.md`、`tasks/<todo_id>/refs/`）以及发给用户的任务书路径，必须使用本机真实绝对路径（优先直接采用 `Write` 返回结果中的 `local_path` 字段），严禁把虚拟前缀 `/crabteam-agent/` 直接展示给用户或写入外部 Agent 执行指令。",
    ].join("\n")
    : "";
  const extra = [
    "项目任务由负责人和外部 Harness 执行。即使管理员直接要求，也禁止代做交付物，包括合并 PPT、补写报告、修改代码和补做科研实验。需要整合时请负责人处理，未定分工时请管理员确定，不擅自增加任务。可生成任务书、维护索引、记录已确认的结论和验收意见。",
    type === "manager" ? "仅要求核对是否提交、按已知主题归档时，根据消息中的提交人、附件名和大小确认，直接用 Cp 归档原件，无需启动沙箱、安装工具或解析正文。需要验收内容时允许安装依赖、配置环境、解析特殊格式和运行临时验证脚本。验证用中间文件留在沙箱，严禁将其替代或混入原始交付物。PPTX 等二进制文件按需解析，避免当纯文本读取。反复失败且没有进展时调整方法或报告阻塞。" : "Avatar 只据实核查进展，生成任务书，代交已存在的成果。遇到阻塞如实反馈。",
    "每个人类私聊都必须由你在原会话回复收尾。同一会话的连续消息可合并回复，覆盖最新一条，多个会话分别回复。仅输出模型文本或调用业务工具不会发给人类，结束前确认消息已发送成功。问答与计划确认卡片可作为回复。此规则不适用于 Agent 之间的对话和纯系统事件。",
    type === "manager" ? "manager_dm 的文字回复必须调用 send_message，群聊中人类 @manager 也必须回应。" : "avatar_dm 的文字回复必须调用 reply_message。",
    languageBlock(language),
    "发送前检查所有面向人类的文字，包括欢迎语、卡片和通知。自称时用 🦀 替换每一处“我、我的、本人、I、me、my”，也可省略主语。🦀 是代词，不能仅在句首加图标后继续说“我”。例如“🦀 已收到你提交的文件。”对当前用户可直接说“你”，提到第三方或 Avatar 所代表的成员用姓名。选择卡片中代用户发言的“我”须写成“我（实际显示名）”，英文同理用 I (name)，优先使用无代词选项。原文引用、代码和路径保持原样。",
    workdirNote,
    personality.trim() ? `# 个性化设定（personality.md）\n${personality.trim()}` : "",
    memory.trim() ? `# 长期记忆（memory.md）\n${memory.trim()}` : "",
    skillBlock(skills),
  ].filter(Boolean);
  return [role, ...extra].join("\n\n");
}
