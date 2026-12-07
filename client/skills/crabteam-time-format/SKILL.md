---
name: crabteam-time-format
description: 说明团队时区与时间字段的读写格式。需要填写截止时间、跟进检查点、定时唤醒或解析唤醒中的 now 时使用。
---

# 团队时间格式规范

1. **统一标准格式**：所有对外接口与工具参数中的时间字段（如 `final_deadline`、`deadline`、`due_at`、`check_at`、`at`）必须严格使用团队时区的本地时间字符串：
   `YYYY-MM-DD HH:mm:ss`（例如 `2026-10-15 18:00:00`）。
2. **严禁附带时区后缀**：不要写成 ISO 8601 的 `T` 分隔符，也不要附带 `Z` 或 `+08:00` 等后缀。
3. **时钟基准**：每轮唤醒 JSON 中的 `now` 即当前团队本地时间，`timezone` 为该团队固定时区（如 `UTC+8`）。计算相对时间（如「2 小时后检查」「顺延 1 天」）均以 `now` 为基准推算，且 TODO 的 `due_at` 不得晚于所属 milestone 的 `deadline`，milestone 的 `deadline` 不得晚于 `final_deadline`。
