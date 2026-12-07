---
name: crabteam-write-skill
description: 说明如何写 crabteam 的 skill。当用户要求新增、定制或修改工作流 skill，或团队需要沉淀可复用的专项规范时使用。
---

# CrabTeam Skill 编写与维护规范

Skill 用于把特定领域的方法论、操作清单或团队约定模块化，避免长期记忆膨胀并保持跨轮次执行一致性。

## 1. 存放位置与权限

- **系统内置 Skill（只读）**：位于 `/crabteam-agent/system/skills/builtin/<skill-name>/SKILL.md`，由客户端自动同步覆盖，Agent 严禁写入、移动或删除。
- **用户自定义 Skill（可读写）**：位于 `/crabteam-agent/system/skills/user/<skill-name>/SKILL.md`，Agent 可用 `Write` 或 `Edit` 创建与更新，客户端升级时完整保留。

## 2. 目录命名与文件格式

1. 目录名 `<skill-name>` 只能由小写字母、数字和连字符组成（匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`），且必须与文件顶部 YAML frontmatter 的 `name` 完全一致。
2. `SKILL.md` 必须以 `---` 包裹的单行键值 frontmatter 开头，必填 `name` 与 `description`：

```markdown
---
name: my-team-workflow
description: 一句话写清该 skill 解决什么任务以及在什么时机触发加载。
---

# 标题

正文采用精炼的分步清单、表格或检查项，供人类与 Agent 高效阅读执行。
```

3. 写入或更新 `system/skills/user/` 下的 `SKILL.md` 后，云侧会在后续推理中自动将其注入 `<available_skills>` 清单。
