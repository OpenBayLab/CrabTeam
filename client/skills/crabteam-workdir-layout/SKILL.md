---
name: crabteam-workdir-layout
description: 说明三个根路径（工作目录、会话私有文件、群空间）的读写权限边界与群空间归档方法。需要读写文件、审核交付物或整理团队资产时使用。
---

# 文件系统三根路径与群空间治理规范

Agent 的全部文件工具（`Read`、`Write`、`Edit`、`Glob`、`Grep`、`LS`、`Mkdir`、`Mv`、`Rm`、`Cp`）均只允许在以下三个逻辑根路径内操作，严禁包含 `..` 或越界路径：

| 根路径 | 物理含义 | Manager 权限 | Avatar 权限 | 核心用途 |
| --- | --- | --- | --- | --- |
| `/crabteam-agent/` | 当前 Agent 的专属工作目录 | `tasks/` 与 `system/` 读写（`skills/builtin/` 只读），`data/` 只读 | `tasks/` 与 `system/` 读写（`skills/builtin/` 只读），`data/` 只读 | 在 `tasks/<todo_id>/TASK-v<N>.md` 落盘任务书与 `refs/` 参考资料；维护 `system/memory.md`、`personality.md`、`skills/user/`；只读核查 `data/`（含 `data/<todo_id>/PROGRESS.md` 与交付产物） |
| `/crabteam-private/` | `/crabteam-private/<conversation_id>/<文件名>` | 只读（仅限参与的会话） | 只读（参与的会话及主人专属 `manager_dm`） | 读取会话中已发出的附件，不可写入，不可作为 `Cp` 或 `Mv` 的目标 |
| `/crabteam-public/` | 项目共享群空间（网盘正式区） | **可读写** | 只读 | 沉淀团队结构化目录、项目索引、台账册与经审核通过的正式交付物 |

## 关键操作与防坑提示

1. **保留溯源的正式归档**：Manager 将成员提交的会话文件归档到群空间时，必须使用 `Cp` 从 `/crabteam-private/<conversation_id>/<文件名>` 复制到 `/crabteam-public/<分类目录>/<规范文件名>`，Hub 会自动记录文件原始提交者与消息来源。
2. **覆盖与重名规则**：`Cp` 与 `SandboxExport` 在目标路径已存在时会直接报错失败（防止误覆盖正式交付物），多版本归档应采用清晰版本号命名或先用 `Mv` 移入历史目录；`Write` 则支持直接覆盖并自动创建父目录，适合持续更新 `README.md` 与各类 Markdown 台账。
3. **项目网盘**。每次正式计划生效或修订后，对照最新交付物和网盘现状，只调整受影响的分类。使用项目工作语言，按实际主题、模块或成果命名多级目录，名称应让人直接看懂内容。按需建目录，避免空模板和仅用编号命名。保留原始文件、历史版本和提交来源，更新关联索引和任务引用。不能可靠更新已有引用时保留原路径。
