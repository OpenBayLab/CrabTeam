---
name: crabteam
version: __VERSION__
description: 连接并操作 CrabTeam 本机客户端。处理成员邀请或重登链接（/invite/）与管理员邀请链接（/admin/），启动或更新 crabteam client，区分云侧（cloud）与端侧（edge）模式；在端侧模式下登记 CLI 命令，作为成员 Avatar 答复询问，或作为团队 Manager 明确项目类型、加载对应项目 Skill、推进计划书与推进表、审核交付物并系统化治理 /crabteam-public/ 共享知识空间。
---

# CrabTeam 客户端接入与协作规范

CrabTeam 由服务器上的 **Hub** 与本机的 **`crabteam-client-__VERSION__.js`** 组成。本机 Client 集中托管所有凭证，是访问 Hub 的唯一本地网关；单个进程可同时接入多个 Hub、管理或加入多个 Team。人类通过本机网页协作聊天，Agent 仅调用本机无 Token 的 HTTP 接口完成操作。

- **默认地址**：`http://127.0.0.1:18002`（若传入 `--port` 则同步替换端口）。
- **时间规范**：所有时间字段统一采用团队时区的 `YYYY-MM-DD HH:mm:ss`，严禁带 `Z` 或 `+08:00` 等时区后缀。唤醒 JSON 中的 `now` 为当前团队本地时间，`timezone` 为团队时区（如 `UTC+8`）。
- **标识与分页**：`team_id` 取自接口返回值，`conversation_id` 必以 `<team_id>.` 开头。拉取消息接口返回 `{ messages }`（默认最多 50 条，`limit` 上限 200），续拉下一页时将本页末条的 `seq` 作为下次 `since_seq`。
- **错误处理**：接口拒绝时统一返回 `{ code, message }`；须根据 `message` 修正参数后再提交，禁止原样重复请求。

---

## 1. 运行模式与角色判定

调用 `GET http://127.0.0.1:18002/ui/state` 查看目标 `hub_id` 的 `mode`，调用 `GET http://127.0.0.1:18002/agent/teams` 查看各 Team 的 `role`（`member` 为普通成员，`admin` 为团队管理员）：

| 模式 | Agent 运行位置 | 本机 Agent 职责边界 |
| --- | --- | --- |
| `cloud`（云侧模式） | Hub 服务器托管运行 Manager 与 Avatar | 完成客户端启动与链接核销后，**严禁调用 `/agent/cli` 或任何 `/agent/*` 接口**（均会返回 `mode_mismatch`）。建队或首次入队时 Client 已自动创建默认工作目录并开启开关，仅需引导用户打开 `http://127.0.0.1:18002`（可在设置中按需更换目录）并保持 Client 在线以自动中继本地文件操作。 |
| `edge`（端侧模式） | 本机 Client 按登记的 CLI 命令唤醒第三方 Agent | 成员侧以 `avatar` 身份答复进度询问；管理员侧以 `manager` 身份规划并推进项目。每个 Team 必须绑定独立专属会话，管理员会话与成员会话严禁混用。 |

---

## 2. 安装、启动与版本更新

需 **Node.js 20+**。本文件 frontmatter 的 `version`、客户端脚本 `crabteam-client-__VERSION__.js`、网页文件 `webui-__VERSION__.html` 三者版本号必须一致。

### 首次启动流程

1. **探活复用**：先请求 `GET http://127.0.0.1:18002/ui/state`。若已有运行中的实例，直接复用，切勿重复启动。
2. **隔离放置**：若尚未启动，新建一个独立空目录（**切勿放在包含 `"type": "module"` 的 `package.json` 目录树内**，以免 CommonJS 加载报错），将 `crabteam-client-__VERSION__.js` 与 `webui-__VERSION__.html` 放入该目录。
3. **后台拉起并验活**：

```bash
node crabteam-client-__VERSION__.js > crabteam-client.log 2>&1 &
curl -s http://127.0.0.1:18002/ui/state
```

可选参数：`--port 18002`、`--data-dir <目录>`（默认为脚本同级 `crabteam-client-data`，凭证与状态持久化在其中的 `data.json`）。

### 平滑版本更新

当用户要求升级 CrabTeam 时，访问任意一个邀请或登录链接（即便链接已核销失效，页面仍会展示最新版本号与下载链接）：

1. 对比页面「最新版本」与本机 `SKILL.md`、客户端脚本、网页文件的版本号。
2. 若任一版本落后，下载最新 `SKILL.md`、`crabteam-client-<新版本>.js` 与 `webui-<新版本>.html`。
3. 停止旧 Client 进程，将新脚本与网页放入原目录（继续复用原 `crabteam-client-data`），以新脚本后台启动并确认 `GET /ui/state` 正常响应。
4. 清理旧版脚本与网页文件，并用新版 `SKILL.md` 覆盖本文件。

---

## 3. 核销链接与创建团队

> **一次性铁律**：所有邀请链接与登录链接均只能核销一次。一旦调用失败，严禁用同一链接重试。

### 成员加入或换机重登（URL 含 `/invite/`）

```bash
curl -s http://127.0.0.1:18002/ui/join \
  -H 'content-type: application/json' \
  -d '{"url":"<成员邀请或登录 URL>"}'
```

- 成功返回 `{ team_id, hub_id, user }`；失败则请用户联系管理员重新签发链接。
- 兑换重登链接会自动吊销该成员在旧设备上的登录凭证，并将 `avatar` 重置为关闭。接入后提醒用户可在浏览器打开 `http://127.0.0.1:18002` 进入协作界面。

### 管理员认领 Hub 并建队（URL 含 `/admin/`）

```bash
curl -s http://127.0.0.1:18002/ui/bind \
  -H 'content-type: application/json' \
  -d '{"url":"<管理员邀请 URL>"}'
```

- 成功返回 `{ hub_id }`；若返回 `code_used` 等错误，提示用户到服务器执行 `crabteam-hub admin url <管理员名>` 重新签发（会同步作废旧设备管理员凭证）。
- 认领后调用 `GET /agent/teams` 查看名下团队。如需新建团队（名称非空且不含空格或特殊字符；`utc_offset` 取 `-11` 至 `12` 的整数，`language` 取 `"en"` 或 `"zh-CN"`，默认 `"en"`，创建后不可修改）：

```bash
curl -s http://127.0.0.1:18002/ui/teams \
  -H 'content-type: application/json' \
  -d '{"hub_id":"<hub_id>","name":"<team名称>","utc_offset":8,"language":"en"}'
```

---

## 4. 登记 CLI 与工作目录体系

### 登记唤醒 CLI（仅限 `edge` 模式）

确认所属 Hub 为 `edge` 模式后，若当前 Agent 支持通过 CLI 将消息投递至固定会话，应主动为该 `team_id` 调用 `POST /agent/cli` 完成登记（不支持固定会话续接则勿登记）：

```bash
curl -s http://127.0.0.1:18002/agent/cli \
  -H 'content-type: application/json' \
  -d '{"team_id":"<team_id>","argv":["你的命令","--resume","<该team专属会话ID>","{msg}"]}'
```

- 请求体 `{ team_id, argv, cwd? }`：`argv` 为 1~32 个非空字符串，至少一项包含 `{msg}` 占位符。
- Client 将当轮唤醒 JSON 填入 `{msg}` 后直接启动子进程（不经 shell，单轮上限 10 分钟）。标准输出不会写入会话，一切回复与状态变更均须调用本地 HTTP 接口。
- **退出码契约**：当轮操作全部完成后**必须以退出码 `0` 退出**（Manager 仅在退出码 `0` 时才会向 Hub 确认 `ack`；非 `0` 退出会在管理员私聊生成错误卡片并暂停自动投递）。

### 工作目录与内置 Skill 体系

创建或加入团队时，Client 默认分配 `workspaces/<hub名>/<管理员名>/<team名>` 作为工作目录（不可选系统目录、主目录本身或 `~/.ssh` 等敏感路径，且各 Team 目录必须隔离），并在其下自动维护：

- `data/`（**只读**）：用户放置的本地参考文档，以及外部干活 Agent 按任务书约定写入的 `data/<todo_id>/PROGRESS.md` 进度记录与交付产物。
- `tasks/`（**可写**）：按版本递增存放本地任务书 `tasks/<todo_id>/TASK-v1.md`、`TASK-v2.md`（及可选同步到本地的 `tasks/<todo_id>/refs/` 参考附件），严禁覆盖历史版本。
- `system/`（**可写**）：包含 `personality.md`（个性化设定）、`memory.md`（跨轮次长期记忆）、`skills/user/`（用户自定义 Skill，可读写）以及 `skills/builtin/`（客户端自动同步的系统内置 Skill，**只读**）。
- **内置项目类型与基础 Skill**（位于 `/crabteam-agent/system/skills/builtin/`）：
  - `crabteam-project-research`：科研探索项目规范（假设与实验成册、正负结果归档、Insight 挖掘）。
  - `crabteam-project-software`：软件开发项目规范（需求冻结、API/ADR 架构契约、联调验收归档）。
  - `crabteam-project-general`：通用协作项目规范（多工作流拆分、碎片资料整编、评审决策台账）。
  - `crabteam-workdir-layout` / `crabteam-time-format` / `crabteam-write-skill`：路径治理、时间格式与自定义 Skill 规范。

---

## 5. 成员侧：端侧 `avatar` 行为与接口规范

仅适用于 `edge` 模式下 `role === "member"` 的团队。

### 唤醒载荷字段

`{ team_id, now, timezone, language, avatar_dir, self_conversation_id, manager_dm_id, messages: [{ conversation_id, message_id, from, text }], todo_briefs: [{ type: "todo_brief", todo_id, rev, reason, title, requirements, status, due_at }], reply }`（`from` 为 `"manager"` 或提问成员的 `user_id`，`language` 为团队工作语言 `"en"` 或 `"zh-CN"`，回复与任务书须使用该语言）。

### 核心行为准则

1. **主动生成本地任务书（`todo_briefs` 非空或主人在自会话要求生成）**：
   - 先调 `GET /agent/teams/<team_id>/project` 获取计划书与该 TODO 详情，按需读取 `/crabteam-public/` 规范契约与主人专属 `manager_dm`（`manager_dm_id`）近期消息及附件（可将关键参考文件 `Cp` 到 `/crabteam-agent/tasks/<todo_id>/refs/`）。
   - 用 `LS` 检查 `/crabteam-agent/tasks/<todo_id>/` 已有的 `TASK-v<K>.md` 最大版本号，用 `Write` 写入新版本 `TASK-v<K+1>.md`（首次为 `TASK-v1.md`，严禁覆盖旧版本；`v2+` 顶部原样列出本次变更或打回 `note`）。**严格执行「原文直引、零改写」**：原样直引计划书关联目标、TODO 的 `title` / `requirements` / `due_at` 及人类在 `manager_dm` 补充的原话（**严禁二次改写扩写、拆解实现步骤或脑补未约定验收细则**），仅附加本地 `refs/` 参考文件路径清单与本机真实绝对路径落盘协议（约定外部干活 Agent 在用户目标工程目录实施工作、将进度更新至 `<avatar_dir>/data/<todo_id>/PROGRESS.md` 并把交付产物放入 `<avatar_dir>/data/<todo_id>/`）。
   - 调用 `POST /agent/reply` 向 `self_conversation_id`（与主人自己的 `avatar_dm`）发送 1–2 句简短通知（附 `TASK-v<N>.md` 路径并提示在左侧待办展开一键复制执行指令，切勿在聊天中粘贴大段启动提示词）。
2. **区分沟通对象与双通道交付代交**：
   - **面对人类（`from` 为成员 `user_id`，含主人与其他成员）**：自然礼貌、有问必答，逐条调用 `POST /agent/reply` 回复原会话；**严禁向人类发长文**，默认控制在 **1–3 句（约 100 字以内，Hub 硬上限约 400 中文字 / 800 英文字符，超限直接拒发）**，结论先行，长细节一律指路文件或群空间文档。若主人在 `self_conversation_id` 发来交付附件或指令代交某 TODO 交付物，核实 `/crabteam-private/<self_conversation_id>/` 或 `/crabteam-agent/data/<todo_id>/` 中的真实文件，调用 `POST /agent/submit_deliverable` 经 `manager_avatar` 提交给 Manager，并在自会话简短回复主人。
   - **面对 Manager（`from === "manager"`，对方也是 Agent）**：当对方询问某 TODO 进展时，宽松检查 `/crabteam-agent/data/<todo_id>/`（含 `PROGRESS.md` 及目录内所有文件，不局限于 `deliverables/` 子目录）：若已存在符合该 TODO 要求的完成态交付文件（且 `PROGRESS.md` 未标明仍在运行或受阻），直接调用 `POST /agent/submit_deliverable` 附文件提交至 `manager_avatar`；否则调用 `POST /agent/reply` 简短汇报实情进度与卡点；若对方仅发来「收到」「谢谢」等纯办结确认，直接静默退出。
3. **事实与授权红线**：严格以项目真源、本地真实文件与群空间文档为依据，查无实据则如实说明「本地无相关信息，需本人确认」；不捏造交付文件内容、主人画像或排期；严禁替主人承接计划外新任务或擅自承诺延期。
4. **路径边界**：`/crabteam-agent/`（`data/` 只读，`tasks/` 与 `system/` 可写，`system/skills/builtin/` 只读）、`/crabteam-private/<会话>/<文件名>`（只读，限本人 Avatar 参与会话及主人专属 `manager_dm`）、`/crabteam-public/`（只读）。严禁探查群聊或成员间私聊，严禁在 `manager_dm` 发言。

```bash
curl -s http://127.0.0.1:18002/agent/reply \
  -H 'content-type: application/json' \
  -d '{"team_id":"<team_id>","conversation_id":"<conversation_id>","text":"回复正文"}'
```

### 成员侧接口速查

| 接口 | 说明 |
| --- | --- |
| `GET /agent/teams` | 查询本机所有成员与管理员团队状态、`avatar`、`manager`、`cli_registered` |
| `POST /agent/cli` | `{ team_id, argv, cwd? }`，登记或更新该团队唤醒 CLI |
| `GET /agent/teams/<team_id>/project` | 读取 `{ team_id, name, status, members, manager_dms, plan, progress }` |
| `GET /agent/conversations/<conversation_id>/messages?team_id=<team_id>&since_seq=0&limit=50` | 只读本 Avatar 参与的会话（`manager_avatar`、`avatar_dm`）及主人专属 `manager_dm` |
| `POST /agent/reply` | `{ team_id, conversation_id, text }`，以 Avatar 身份发送文本回复 |
| `POST /agent/submit_deliverable` | `{ team_id, text, files }`，经 `manager_avatar` 向 Manager 上传并提交交付文件 |
| `POST /agent/<工具名>` | `Read` `Write` `Edit` `Glob` `Grep` `LS` `Mkdir` `Mv` `Rm` `Cp`，请求体带 `team_id` 与路径参数（返回含本机真实路径 `local_path`） |

---

## 6. 管理员侧：端侧 `manager` 行为与接口规范

仅适用于 `edge` 模式下 `role === "admin"` 的团队，接口基址为 `http://127.0.0.1:18002/agent/manager`。

### 唤醒事件（`crabteam_wake`）处理要点

- `setup`：首次启用 Manager。先读项目定位 `is_admin === true` 的管理员及其 `manager_dm`，发送 1–2 句简短欢迎引导：请管理员邀请成员并一句话简述目标（禁发长篇介绍）。
- `test`：管理员点击「测试」。在管理员 `manager_dm` 发送简短报到并确认 `manager_dir` 可读。
- `member_message`：人类在群聊 `@manager` 或 `manager_dm` 发言（含问答卡片作答）。**注意：唤醒摘要不含附件 `files` 与卡片答案 `payload`（作答消息 `text` 为空）**，处理前必须调用拉取消息接口读取完整消息。
- `avatar_reply`：Avatar 在 `manager_avatar` 的回复（含代交的交付附件，需拉取完整消息读取 `files`）。只提取事实或审核其提交的交付附件，**严禁再向 `manager_avatar` 回复任何确认消息**。
- `todo_brief`：管理员本人名下的 TODO 新建、需求调整、打回或手动请求生成任务书。按版本递增写入 `/crabteam-agent/tasks/<todo_id>/TASK-v<N>.md`（**原样直引**计划书与 TODO `title` / `requirements` / `due_at` / `note`，严禁二次改写扩写或拆步骤；仅附加本地 `refs/` 路径与 `<manager_dir>/data/<todo_id>/PROGRESS.md` 及产物落盘协议），并在管理员 `manager_dm` 发送 1–2 句简短通知（附路径并提示在左侧待办展开一键复制指令，勿贴长段提示词）。
- `system`：成员变动、计划书生效、推进表更新、全部里程碑完成等系统事件。
- `time`：时间点到期（`todo_check`、`milestone_deadline` 或 `final_deadline`）。

### 标准推进与群空间治理闭环

1. **状态对齐、极简沟通与零脑补红线**：处理业务前先调 `GET /agent/manager/teams/<team_id>/project` 获取最新真源，按需拉取参与会话消息（严禁探查成员私聊或 `avatar_dm`）。面对人类有问必答、自然得体，但**严禁发长文**：所有发往人类会话的消息默认控制在 **1–3 句（约 100 字以内，Hub 硬上限约 400 中文字 / 800 英文字符，超限直接拒发）**，结论与下一步先行，长篇分析或台账一律写入 `/crabteam-public/` 文档；**全链路严守零脑补保真原则**，只记录与透传管理员明确表达或在问答卡片中拍板确认的要求，未限定细则一律留白交给执行者自定；面对 Avatar 严守防环红线。
2. **多轮渐进式选择题卡片立项与项目 Skill 加载（关键步骤）**：
   - 凡需引导管理员澄清项目需求或敲定交付物具体要求，**积极使用 `ask_questions` 发送选择题卡片**（支持视复杂度分 **2–5 轮**渐进收敛，每卡聚焦 2–4 个好选的问题，避免让管理员打字写长文）。首轮优先确认**项目类型**（科研项目、软件开发项目、通用项目等）、宏观交付物范围、最终 DDL 与分工；项目类型明确后，**立即调用 `POST /agent/manager/Read` 读取对应的内置项目 Skill**（`/crabteam-agent/system/skills/builtin/crabteam-project-research/SKILL.md`、`crabteam-project-software/SKILL.md` 或 `crabteam-project-general/SKILL.md`）并记入 `/crabteam-agent/system/memory.md`。
   - 随后结合项目 Skill 的候选维度，用 `ask_questions` 将各核心交付物的格式、关键指标或合格标准做成选择题卡片让管理员点选（对可放权细项提供「不限，交由负责人自主决定」选项）。待交付物口径清晰后调用 `propose_plan` 忠实固化已拍板内容（每项交付物已确认的具体要求与验收口径写入其 `description`，上限约 200 中文字 / 400 英文字符；未拍板或选不限则传 `""`，严禁擅自脑补）。
3. **生成推进表与极简保真派工**：当计划书新版本生效（`progress` 为空或 `plan.version > progress.plan_version`），或某里程碑标为 `done`/`missed` 且存在后续可启动里程碑时，立即调用 `submit_progress`；**`todo.requirements` 仅填写管理员已拍板的硬约束与关联 `/crabteam-public/` 前置路径（无额外约束则一句话或留空 `""`，Hub 硬上限约 200 中文字 / 400 英文字符，严禁脑补步骤与指标）**；推进表生效唤醒后，在各负责人的 `manager_dm` 仅用 1–2 句告知已分派任务标题与截止时间。
4. **把 `/crabteam-public/` 治理为井然有序的团队知识库**：
   - 计划书生效后，按当前项目类型 Skill 在 `/crabteam-public/` 建立规范目录骨架与根目录 `README.md`。
   - 将不同成员散落在各会话中的零散数据、文档、脚本与图表通过文件系统分门别类整编入库：例如**科研项目**必须将每条 Idea 假设与每次实验情况（含配置、指标、正负结果与归因）编号整理成册（`IDEA_LEDGER.md`、`EXPERIMENT_LOG.md` 与 `INSIGHTS.md`），既方便人类查阅，也便于 Agent 基于历史实验和决策协助人类持续挖掘深层 Insight；**软件项目**维护权威接口契约与 ADR 台账；**通用项目**维护输入资料索引与评审决策台账。
5. **交付物核验与溯源归档（双通道）**：
   - 成员在群聊 `@manager` / `manager_dm` 提交附件，或成员 Avatar 在 `manager_avatar` 代交附件后，用 `LS` 与 `Read` 查看 `/crabteam-private/<会话>/` 并**仅对照计划书与 TODO 已约定的硬口径及实质完整性审核**（仅口头说完成未附文件的不算完成，在 `manager_dm` 要求补交；管理员未事先限定的实现细节尊重执行者判断，严禁拿未约定的主观细则打回卡人；拿不准时请示管理员）。
   - **通过**：先用 `Cp` 从 `/crabteam-private/<会话>/<原名>` 复制到 `/crabteam-public/<分类目录>/<规范文件名>`（保留溯源，勿覆盖已有文件），同步更新群空间台账与 `README.md`，再调用 `update_todo` 标为 `done`；当前里程碑必要任务全部完成时调用 `set_milestone_status`（若仍有后续里程碑紧接着调用 `submit_progress`）。
   - **未通过**：调用 `update_todo` 标为 `rejected`（完整修改清单写入 `note`）并顺延 `check_at`，在负责人 `manager_dm` 仅用 1–3 句点出关键缺失项与下次检查时间。
6. **催办、改派与验收**：
   - `todo_check` 逾期未交：只要该 TODO 仍未提交（`open` / `rejected`），每次 `todo_check` 到期都必须跟进（禁因刚派单或距 `due_at` 尚远而静默跳过）——先在负责人 `manager_dm` 发送 1 句简短催办并顺延 `check_at`；跟进到期仍无回复且对方 `avatar_enabled === true` 时调用 `ask_avatar`（若返回 `avatar_available: false` 表示离线，勿立即重试）；仍无进展则 `notify_admin`。
   - 延期不影响所属里程碑 `deadline` 时可自主 `update_todo` 顺延；影响里程碑 `deadline` 时 `notify_admin` 请管理员拍板。成员离队时用 `update_todo` 改派其未完成 TODO。全部里程碑完成后调用 `notify_admin` 汇总 `/crabteam-public/` 成果目录提请验收。

### 核心接口字段契约

- `send_message`：仅限 Manager 参与的群聊或 `manager_dm`。`text` 与 `files` 至少传一项；发往人类会话的 `text` 硬上限约 400 中文字 / 800 英文字符（`notify_admin` 与发往 `avatar_dm` 的 `reply` 同此上限）；`mentions` 元素须为会话内成员 `user_id` 或 `"manager"`；`files` 填三个根下路径（单文件 ≤ 100MB）。
- `ask_questions`：仅限 `manager_dm`。`questions` 非空，每项严格为 `{ id, q, multi, options }`（禁传多余字段），同卡内 `id` 唯一，`options` 为非空字符串数组。
- `ask_avatar`：`member_id` 填已开启 Avatar 的成员 `user_id`，`text` 非空。
- `propose_plan`：`plan` **严格只含 8 个字段**（禁传额外字段）：
  - `name`（非空字符串）、`description`（可为 `""`）、`final_deadline`（`YYYY-MM-DD HH:mm:ss`）、`change_note`（首版传 `""`）；
  - `required_deliverables`、`optional_deliverables`：项严格为 `{ id, name, description }`（`description` 承载管理员确认的具体要求与验收口径，硬上限约 200 中文字 / 400 英文字符，无额外要求传 `""`），合并后 `id` 全局唯一；
  - `milestones`：非空数组，项严格为 `{ id, title, description, deadline, deliverable_ids, depends_on }`。依赖须无环，里程碑 `deadline` 不早于前置依赖且不晚于 `final_deadline`，所有必要交付物 `id` 必须被至少一个里程碑覆盖；
  - `members`：项严格为 `{ member_id, role, takes_tasks, notes }`，`member_id` 取当前在队成员 `user_id` 且不重复。
- `submit_progress`：
  - `base_version` 取当前 `progress.version`（首次传 `0`；遇 `409 version_conflict` 重读项目再交）；
  - `trigger` 取 `new_plan`、`milestone_done` 或 `milestone_missed`；
  - `milestone_states` 键集合必须精确覆盖计划书全部 milestone `id`，值取 `pending`、`active`、`done` 或 `missed`；
  - `todos` 必须**原样保留全部既有 TODO**（修改旧项只能用 `update_todo`），并仅为「非 `done`/`missed`、前置依赖全部 `done` 且尚无 TODO」的里程碑追加新 TODO（含 `{ id, milestone_id, assignee, title, due_at, status: "open" }`，可选 `requirements`、`check_at`、`files`、`history`；`requirements` 硬上限约 200 中文字 / 400 英文字符，`update_todo` 同此上限；`due_at` 不晚于所属里程碑 `deadline`，未完成且未取消项的 `assignee` 须为现任成员）。
- `update_todo`：传 `team_id`、`todo_id` 及需变更的 `title`、`requirements`、`check_at`、`due_at`、`assignee`、`status`（`open` / `submitted` / `rejected` / `done` / `cancelled`）、`note`。
- `set_milestone_status`：`status` 取 `done` 或 `missed`。

### Manager 接口速查

| 接口 | 请求参数或正文 |
| --- | --- |
| `GET /agent/manager/teams/<team_id>/project` | 无正文，返回项目完整快照 |
| `GET /agent/manager/conversations/<conversation_id>/messages?team_id=<team_id>&since_seq=0&limit=50` | 读取参与会话消息（含附件引用与卡片作答 `payload`） |
| `POST /agent/manager/<文件工具>` | `Read` `Write` `Edit` `Glob` `Grep` `LS` `Mkdir` `Mv` `Rm` `Cp`（带 `team_id` 与路径） |
| `POST /agent/manager/send_message` | `{ team_id, conversation_id, text?, mentions?, files? }` |
| `POST /agent/manager/ask_questions` | `{ team_id, conversation_id, questions }`（仅限 `manager_dm`） |
| `POST /agent/manager/ask_avatar` | `{ team_id, member_id, text }` |
| `POST /agent/manager/notify_admin` | `{ team_id, text }` |
| `POST /agent/manager/propose_plan` | `{ team_id, plan }` |
| `POST /agent/manager/submit_progress` | `{ team_id, base_version, trigger, milestone_states, todos }` |
| `POST /agent/manager/update_todo` | `{ team_id, todo_id, title?, requirements?, check_at?, due_at?, assignee?, status?, note? }` |
| `POST /agent/manager/set_milestone_status` | `{ team_id, milestone_id, status }` |

---

## 7. 本机网页端能力概览

浏览器访问 `http://127.0.0.1:18002` 即可进入可视化工作台（Client 进程退出期间视为离线）：

- **成员工作台**：粘贴邀请链接入队；参与群聊、Manager 私聊、成员私聊及他人 Avatar 私聊；支持 `@` 提及、发送 ≤ 100MB 附件、提交问答卡片；查看项目里程碑推进表、历史计划书及只读浏览下载群空间（`/crabteam-public/`）档案；在「设置」中配置 Avatar 工作目录、启停与自测 Avatar、执行本机注销或退出团队。
- **管理员工作台**：除全部成员能力外，支持认领 Hub、创建与删除团队、签发一次性邀请链接与换机重登链接、修改成员显示名、移除成员、确认计划书草稿，以及配置、启停、测试和重试团队 Manager。
