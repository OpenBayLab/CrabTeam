import type { ChatMessage } from "../llm/index.js";

export interface ToolCallItem {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export const COMPACT_MARK = "crabteam_compact";

const DEFAULT_MAX_TOOL_CHARS = 48_000;
const PRUNE_MIN_TOOL_CHARS = 500;
const SUMMARY_PER_TOOL_CAP = 1_600;

export function contentOf(message: ChatMessage): string {
  if (!("content" in message) || message.content == null) return "";
  return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
}

export function charsOf(messages: ChatMessage[]): number {
  return messages.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
}

export function toolCallsOf(message: ChatMessage | undefined): ToolCallItem[] {
  if (!message || message.role !== "assistant" || !("tool_calls" in message) || !message.tool_calls) return [];
  return message.tool_calls.flatMap((item) => {
    if (!item || item.type !== "function" || !item.function) return [];
    return [{ id: item.id, type: "function" as const, function: { name: item.function.name, arguments: item.function.arguments } }];
  });
}

export function lastUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

export function unansweredToolCalls(messages: ChatMessage[]): ToolCallItem[] {
  const answered = new Set<string>();
  let idx = messages.length - 1;
  while (idx >= 0 && messages[idx]?.role === "tool") {
    const msg = messages[idx] as { role: "tool"; tool_call_id?: string };
    if (typeof msg.tool_call_id === "string" && msg.tool_call_id) answered.add(msg.tool_call_id);
    idx -= 1;
  }
  if (idx < 0) return [];
  const calls = toolCallsOf(messages[idx]);
  if (!calls.length) return [];
  return calls.filter((call) => !answered.has(call.id));
}

// OpenAI 兼容接口要求 assistant.tool_calls 之后必须紧跟一一对应的 tool 消息，崩溃恢复或截断后若序列失配会导致整个会话永久 400
export function repairTranscript(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const current = messages[i];
    if (!current) {
      i += 1;
      continue;
    }
    if (current.role === "tool") {
      i += 1;
      continue;
    }
    const calls = toolCallsOf(current);
    if (!calls.length) {
      out.push(current);
      i += 1;
      continue;
    }
    out.push(current);
    i += 1;
    const byId = new Map<string, ChatMessage>();
    const expected = new Set(calls.map((call) => call.id));
    while (i < messages.length && messages[i]?.role === "tool") {
      const toolMsg = messages[i] as { role: "tool"; tool_call_id: string; content: string };
      if (expected.has(toolMsg.tool_call_id) && !byId.has(toolMsg.tool_call_id)) {
        byId.set(toolMsg.tool_call_id, toolMsg);
      }
      i += 1;
    }
    for (const call of calls) {
      const hit = byId.get(call.id);
      if (hit) {
        out.push(hit);
      } else {
        out.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ ok: false, error: "工具调用中断，未获得返回结果" }),
        });
      }
    }
  }
  return out;
}

function truncateStringMiddle(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const noticeReserve = 80;
  const usable = Math.max(40, budget - noticeReserve);
  const head = Math.ceil(usable * 0.65);
  const tail = Math.max(10, usable - head);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n...[中间省略 ${omitted} 字符，可按需用 Read(offset, limit) 或 Grep 分段读取]...\n${text.slice(text.length - tail)}`;
}

function shrinkValue(value: unknown, strCap: number, depth = 0): unknown {
  if (typeof value === "string") return truncateStringMiddle(value, strCap);
  if (Array.isArray(value)) {
    const itemCap = Math.max(120, Math.floor(strCap / Math.max(1, Math.min(value.length, 8))));
    if (value.length > 60 && depth > 0) {
      return [
        ...value.slice(0, 45).map((item) => shrinkValue(item, itemCap, depth + 1)),
        `...[其余 ${value.length - 45} 项已省略]`,
      ];
    }
    return value.map((item) => shrinkValue(item, itemCap, depth + 1));
  }
  if (value && typeof value === "object") {
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      next[key] = shrinkValue(item, strCap, depth + 1);
    }
    return next;
  }
  return value;
}

export function boundToolResult(result: Record<string, unknown>, maxChars = DEFAULT_MAX_TOOL_CHARS): string {
  const raw = JSON.stringify(result);
  if (raw.length <= maxChars) return raw;
  const shrunk = JSON.stringify(shrinkValue(result, Math.max(200, Math.floor(maxChars * 0.6))));
  if (shrunk.length <= maxChars) return shrunk;
  // 预览再次编码为 JSON 后，引号、反斜杠和控制字符可能让结果超出预算。
  const preview = (count: number) => {
    const head = Math.ceil(count * 0.65);
    const tail = count - head;
    return JSON.stringify({
      ok: result.ok !== false,
      ...(typeof result.error === "string" ? { error: result.error.slice(0, Math.min(500, head)) } : {}),
      truncated: true,
      omitted_chars: raw.length - count,
      preview_head: raw.slice(0, head),
      preview_tail: raw.slice(raw.length - tail),
    });
  };
  let low = 0;
  let high = maxChars;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (preview(mid).length <= maxChars) low = mid;
    else high = mid - 1;
  }
  return preview(low);
}

export function slimHistoricalWake(content: string): string {
  if (!content.startsWith("{")) return content;
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return content;
    if (!("crabteam_wake" in parsed)) return content;
    if (!("members" in parsed) && !("conversations" in parsed)) return content;
    delete parsed.members;
    delete parsed.conversations;
    return JSON.stringify(parsed);
  } catch {
    return content;
  }
}

function foldToolContent(raw: string): string {
  if (raw.length <= PRUNE_MIN_TOOL_CHARS) return raw;
  let ok = true;
  let preview = raw.slice(0, 160);
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.pruned === true) return raw;
      ok = parsed.ok !== false;
      if (typeof parsed.error === "string") preview = parsed.error.slice(0, 160);
      else if (parsed.result !== undefined) {
        const inner = typeof parsed.result === "string" ? parsed.result : JSON.stringify(parsed.result);
        preview = inner.slice(0, 160);
      }
    }
  } catch {
    preview = raw.slice(0, 160);
  }
  return JSON.stringify({
    ok,
    pruned: true,
    omitted_chars: Math.max(0, raw.length - preview.length),
    preview,
    note: "历史工具输出已折叠以节省上下文，如需完整内容请重新调用对应工具",
  });
}

function pruneHistory(messages: ChatMessage[], threshold: number, force: boolean): ChatMessage[] {
  const lastUser = lastUserIndex(messages);
  const protect = force ? Math.max(600, threshold * 0.15) : Math.max(2_000, threshold * 0.45);
  const currentTurn = force ? protect : Math.max(3_000, threshold * 0.7);
  const next = messages.slice();
  let trailing = true;
  let toolChars = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.role === "tool") {
      const text = contentOf(item);
      toolChars += text.length;
      if (trailing || toolChars <= (i > lastUser ? currentTurn : protect)) continue;
      const content = foldToolContent(text);
      if (content.length < text.length) next[i] = { ...item, content };
    } else {
      trailing = false;
      if (item.role === "user" && i < lastUser && typeof item.content === "string") {
        const content = slimHistoricalWake(item.content);
        if (content.length < item.content.length) next[i] = { ...item, content };
      }
    }
  }
  return next;
}

export interface CompactionPlan {
  early: ChatMessage[];
  recent: ChatMessage[];
}

export function planCompaction(
  messages: ChatMessage[],
  threshold: number,
  opts?: { force?: boolean },
): CompactionPlan | null {
  const force = opts?.force ?? false;
  if (!force && charsOf(messages) <= threshold) return null;
  const pruned = pruneHistory(messages, threshold, force);
  const pruneOnly = pruned.some((item, i) => item !== messages[i]) ? { early: [], recent: pruned } : null;
  if (!force && charsOf(pruned) <= threshold) return pruneOnly;

  const lastUser = lastUserIndex(pruned);
  if (lastUser < 0) return pruneOnly;
  const budget = force ? Math.max(400, threshold * 0.25) : Math.max(1, threshold * 0.45);
  let size = 0;
  let cut = lastUser;
  for (let i = pruned.length - 1; i >= 0; i--) {
    size += JSON.stringify(pruned[i]).length;
    if (pruned[i].role === "user" && i > 0) cut = i;
    if (size >= budget && i <= lastUser) break;
  }

  // 单轮也可能撑满窗口。保留原始唤醒，保证恢复时仍可解析 wake_id 和待确认的消息。
  if (cut === 1 && contentOf(messages[0]).startsWith("摘要：")) cut = lastUser;
  const summaryOnly = cut === 1 && contentOf(messages[0]).startsWith("摘要：");
  if (cut === 0 || summaryOnly || charsOf(pruned.slice(lastUser)) >= threshold) {
    for (let i = pruned.length - 1; i > lastUser + 1; i--) {
      if (toolCallsOf(pruned[i]).length) {
        return { early: messages.slice(0, i), recent: [pruned[lastUser], ...pruned.slice(i)] };
      }
    }
  }
  if (cut === 0 || summaryOnly) return pruneOnly;
  return { early: messages.slice(0, cut), recent: pruned.slice(cut) };
}

function formatMessageForSummary(msg: ChatMessage): string {
  if (msg.role === "user") {
    const text = slimHistoricalWake(contentOf(msg));
    return `[USER] ${truncateStringMiddle(text, SUMMARY_PER_TOOL_CAP * 2)}`;
  }
  if (msg.role === "assistant") {
    const calls = toolCallsOf(msg);
    const text = contentOf(msg);
    const callDesc = calls.map((c) => `${c.function.name}(${truncateStringMiddle(c.function.arguments, 300)})`).join(", ");
    if (text && callDesc) return `[ASSISTANT] ${truncateStringMiddle(text, 1000)} | tool_calls: ${callDesc}`;
    if (callDesc) return `[ASSISTANT tool_calls] ${callDesc}`;
    return `[ASSISTANT] ${truncateStringMiddle(text, 1200)}`;
  }
  if (msg.role === "tool") {
    const toolId = "tool_call_id" in msg && typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
    return `[TOOL ${toolId}] ${truncateStringMiddle(contentOf(msg), SUMMARY_PER_TOOL_CAP)}`;
  }
  return `[${msg.role}] ${truncateStringMiddle(contentOf(msg), 800)}`;
}

export function buildCompactionRequest(early: ChatMessage[], threshold: number): ChatMessage[] {
  const lines = early.map(formatMessageForSummary);
  const inputCap = Math.max(12_000, threshold * 2);
  let body = lines.join("\n");
  if (body.length > inputCap && lines.length > 1) {
    const first = lines[0] ?? "";
    const hasPriorSummary = contentOf(early[0] ?? { role: "user", content: "" }).startsWith("摘要：");
    if (hasPriorSummary) {
      const tailBudget = Math.max(2_000, inputCap - first.length - 120);
      const fullTail = lines.slice(1).join("\n");
      body = `${first}\n...[部分早期中间轮次已省略]...\n${fullTail.slice(Math.max(0, fullTail.length - tailBudget))}`;
    } else {
      body = `...[部分最早轮次已省略]...\n${body.slice(body.length - inputCap)}`;
    }
  }
  const prompt = [
    COMPACT_MARK,
    "把下面的历史对话整合压缩为一份高信息密度的结构化交接摘要，供后续轮次无缝续接。摘要必须严格以“摘要：”开头，涵盖：",
    "1. 项目类型与全局进度：已确认的项目类型及对应加载的 Skill、项目核心目标、计划书与推进表版本、里程碑与关键 TODO 状态；",
    "2. 关键决策与假设洞察：已确认的分工、时间约束、科研假设/实验关键结论或架构/评审决策；",
    "3. 群空间与文件索引：/crabteam-public/ 下已建立的台账册与归档产物路径、/crabteam-private/ 待审文件、/crabteam-agent/ 与沙箱 /workspace 关键状态；",
    "4. 未闭环事项：待回复询问、待催办或待审核 TODO、已登记的定时唤醒及下一步行动。",
    "若首条记录已是旧版“摘要：”，须将其有效信息与新增记录增量合并，不得丢失任何未闭环事项或关键路径。",
  ].join("\n");
  return [
    { role: "system", content: prompt },
    { role: "user", content: body },
  ];
}

export function normalizeCompactionSummary(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) throw new Error("摘要为空");
  return trimmed.startsWith("摘要：") ? trimmed : `摘要：${trimmed}`;
}

export function applyCompactionPlan(plan: CompactionPlan, summaryText?: string | null): ChatMessage[] {
  if (!plan.early.length) return plan.recent;
  return [{ role: "user", content: normalizeCompactionSummary(summaryText) }, ...plan.recent];
}
