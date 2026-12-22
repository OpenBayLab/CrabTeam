import type { LoopOptions } from "./index.js";
import { formatLocal, parseLocal } from "../../../shared/time.js";
import { type AgentRow } from "../registry/index.js";
import { normalizeToolArgs, systemPrompt, type SkillInfo, type ProjectLanguage } from "../tools/index.js";

const MUTATING_FILE_TOOLS = new Set(["Write", "Edit", "Mkdir", "Rm", "Mv", "Cp"]);
function scheduleDue(args: Record<string, unknown>, nowMs: number, off: number): number | { error: string } {
  if (typeof args.at === "string" && args.at) {
    try {
      return parseLocal(args.at, off);
    } catch (err) {
      return { error: err instanceof Error ? err.message : "时间无效" };
    }
  }
  const after = typeof args.after_seconds === "number" ? args.after_seconds : Number(args.after_seconds);
  if (!Number.isFinite(after) || after < 0) return { error: "时间无效" };
  return nowMs + after * 1000;
}

export function touchesSystemDir(toolName: string, args: Record<string, unknown>): boolean {
  if (!MUTATING_FILE_TOOLS.has(toolName)) return false;
  for (const key of ["path", "src", "dst"]) {
    const val = args[key];
    if (typeof val === "string" && val.startsWith("/crabteam-agent/system")) return true;
  }
  return false;
}

export function parseToolArguments(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { ok: true, args: {} };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "工具参数必须是 JSON 对象" };
    }
    return { ok: true, args: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `工具参数 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function toolRunner(opts: Pick<LoopOptions, "link" | "wakes" | "onSchedule">, now: () => number) {
  async function callTool(
    agent: AgentRow,
    tool: string,
    args: Record<string, unknown>,
    off: number,
    conversationId: string,
  ): Promise<Record<string, unknown>> {
    if (tool === "ScheduleWake") {
      const due = scheduleDue(args, now(), off);
      if (typeof due !== "number") return { ok: false, error: due.error };
      try {
        await opts.wakes.addSchedule({
          agent_id: agent.agent_id,
          owner_id: agent.owner_id,
          agent_type: agent.type,
          due_at: due,
          note: typeof args.note === "string" ? args.note : "",
          conversation_id: conversationId,
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      opts.onSchedule?.();
      return { ok: true, due_at: formatLocal(due, off) };
    }
    const normalized = normalizeToolArgs(tool, args);
    if (typeof normalized.project_id === "string" && normalized.project_id && normalized.project_id !== agent.project_id) {
      return { ok: false, error: "project_id 不匹配" };
    }
    try {
      return await opts.link.callHub({
        cmd: "tool.call",
        caller: agent.type,
        project_id: agent.project_id,
        owner_id: agent.owner_id,
        agent_id: agent.agent_id,
        tool,
        args: { ...normalized, project_id: agent.project_id },
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function textOf(result: Record<string, unknown>): string {
    if (result.ok === false) return "";
    const payload = result.result;
    if (typeof payload === "string") return payload;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const content = (payload as { content?: unknown }).content;
      if (typeof content === "string") return content;
    }
    return "";
  }

  function filesOf(result: Record<string, unknown>): string[] {
    if (result.ok === false) return [];
    const payload = result.result;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    const files = (payload as { files?: unknown }).files;
    return Array.isArray(files) ? files.filter((item): item is string => typeof item === "string") : [];
  }

  function skillMeta(text: string): { name: string; description: string } | null {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) return null;
    let name = "";
    let description = "";
    for (const line of match[1].split(/\r?\n/)) {
      const row = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!row) continue;
      const value = row[2].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
      if (row[1] === "name") name = value;
      if (row[1] === "description") description = value;
    }
    return name ? { name, description } : null;
  }

  async function skillEntries(agent: AgentRow): Promise<SkillInfo[]> {
    const listed = await callTool(agent, "Glob", { path: "/crabteam-agent/system/skills", pattern: "**/SKILL.md" }, 0, "");
    const roots = ["/crabteam-agent/system/skills/builtin/", "/crabteam-agent/system/skills/user/"];
    const files = filesOf(listed)
      .filter((file) => file.endsWith("/SKILL.md") && roots.some((root) => file.startsWith(root)))
      .sort();
    const entries = await Promise.all(files.map(async (location) => {
      const meta = skillMeta(textOf(await callTool(agent, "Read", { path: location }, 0, "")));
      return meta ? { ...meta, location } : null;
    }));
    return entries.filter((item): item is SkillInfo => item !== null);
  }

  function localWorkdirOf(result: Record<string, unknown>): string {
    if (result.ok === false) return "";
    const payload = result.result;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
    const dir = (payload as { local_workdir?: unknown }).local_workdir;
    return typeof dir === "string" ? dir : "";
  }

  async function loadSystemPrompt(agent: AgentRow, language: ProjectLanguage): Promise<string> {
    const [personality, memory, skills] = await Promise.all([
      callTool(agent, "Read", { path: "/crabteam-agent/system/personality.md" }, 0, ""),
      callTool(agent, "Read", { path: "/crabteam-agent/system/memory.md" }, 0, ""),
      skillEntries(agent),
    ]);
    const localWorkdir = localWorkdirOf(personality) || localWorkdirOf(memory);
    return systemPrompt(agent.type, textOf(personality), textOf(memory), skills, language, localWorkdir);
  }

  return { callTool, loadSystemPrompt };
}
