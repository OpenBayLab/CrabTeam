import { randomBytes } from "node:crypto";
import path from "node:path";
import { createLock, readJsonFile, writeJsonFile } from "../io.js";

export interface Wake {
  wake_id: string;
  agent_id: string;
  owner_id: string;
  agent_type: "manager" | "avatar";
  due_at: number;
  source: "setup" | "message" | "time" | "schedule" | "test" | "todo_brief";
  ref: Record<string, unknown>;
}

export interface TimePoint {
  kind: "todo_check" | "milestone_deadline" | "final_deadline";
  at: number;
  todo_id?: string;
  milestone_id?: string;
}

interface FileShape {
  wakes: Wake[];
}

const SCHEDULE_LIMIT = 10;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function pointSig(point: { kind?: unknown; todo_id?: unknown; milestone_id?: unknown; at?: unknown }): string {
  return `${String(point.kind ?? "")}|${String(point.todo_id ?? "")}|${String(point.milestone_id ?? "")}|${String(point.at ?? "")}`;
}

export function timePointsFromProject(project: Record<string, unknown>, cursor: number | null): TimePoint[] {
  const plan = asRecord(project.plan);
  if (!plan) return [];
  const progress = asRecord(project.progress);
  const states = asRecord(progress?.milestone_states) ?? {};
  const start = typeof cursor === "number" ? cursor : Number.NEGATIVE_INFINITY;
  const points: TimePoint[] = [];
  const todos = Array.isArray(progress?.todos) ? progress.todos : [];
  for (const item of todos) {
    const todo = asRecord(item);
    if (!todo || todo.status === "done" || todo.status === "cancelled") continue;
    if (typeof todo.check_at !== "number") continue;
    points.push({ kind: "todo_check", todo_id: String(todo.id ?? ""), at: todo.check_at });
  }
  const milestones = Array.isArray(plan.milestones) ? plan.milestones : [];
  for (const item of milestones) {
    const milestone = asRecord(item);
    if (!milestone) continue;
    const id = String(milestone.id ?? "");
    if (states[id] === "done" || states[id] === "missed") continue;
    if (typeof milestone.deadline !== "number") continue;
    points.push({ kind: "milestone_deadline", milestone_id: id, at: milestone.deadline });
  }
  if (typeof plan.final_deadline === "number") {
    points.push({ kind: "final_deadline", at: plan.final_deadline });
  }
  return points.filter((item) => item.at > start);
}

export function createWakes(root: string) {
  const file = path.join(root, "agent", "wakes.json");
  const withLock = createLock();

  async function load(): Promise<Wake[]> {
    return (await readJsonFile<FileShape>(file, { wakes: [] })).wakes;
  }

  async function save(wakes: Wake[]): Promise<void> {
    await writeJsonFile(file, { wakes });
  }

  return {
    async list(): Promise<Wake[]> {
      return withLock(load);
    },
    async due(nowMs: number): Promise<Wake[]> {
      return withLock(async () => (await load()).filter((item) => item.due_at <= nowMs));
    },
    async forAgent(agentId: string): Promise<Wake[]> {
      return withLock(async () => (await load()).filter((item) => item.agent_id === agentId));
    },
    async add(input: Omit<Wake, "wake_id"> & { wake_id?: string }): Promise<Wake> {
      return withLock(async () => {
        const wakes = await load();
        if (input.source === "setup") {
          const found = wakes.find((item) => item.agent_id === input.agent_id && item.source === "setup");
          if (found) return found;
        }
        // 运行中的 todo_brief 在本轮结束前仍留在 wakes.json，仅按相同版本签名幂等复用，确保运行期新版本变更生成新 wake_id 进入 follow-up 队列
        if (input.source === "todo_brief" && typeof input.ref.sig === "string" && input.ref.sig) {
          const found = wakes.find((item) => (
            item.agent_id === input.agent_id && item.source === "todo_brief" && item.ref.sig === input.ref.sig
          ));
          if (found) return found;
        }
        const row: Wake = {
          wake_id: input.wake_id ?? `wake_${randomBytes(8).toString("hex")}`,
          agent_id: input.agent_id,
          owner_id: input.owner_id,
          agent_type: input.agent_type,
          due_at: input.due_at,
          source: input.source,
          ref: input.ref,
        };
        wakes.push(row);
        await save(wakes);
        return row;
      });
    },
    async addSchedule(input: {
      agent_id: string;
      owner_id: string;
      agent_type: Wake["agent_type"];
      due_at: number;
      note: string;
      conversation_id: string;
    }): Promise<Wake> {
      return withLock(async () => {
        const wakes = await load();
        const nowMs = Date.now();
        const future = wakes.filter((item) => item.agent_id === input.agent_id && item.source === "schedule" && item.due_at > nowMs);
        if (future.length >= SCHEDULE_LIMIT) throw new Error("schedule 已达上限");
        const row: Wake = {
          wake_id: `wake_${randomBytes(8).toString("hex")}`,
          agent_id: input.agent_id,
          owner_id: input.owner_id,
          agent_type: input.agent_type,
          due_at: input.due_at,
          source: "schedule",
          ref: { note: input.note, conversation_id: input.conversation_id },
        };
        wakes.push(row);
        await save(wakes);
        return row;
      });
    },
    async replaceTime(agent: {
      agent_id: string;
      owner_id: string;
      agent_type: Wake["agent_type"];
    }, points: TimePoint[]): Promise<Wake[]> {
      return withLock(async () => {
        const wakes = await load();
        const kept: Wake[] = [];
        const rest: Wake[] = [];
        for (const item of wakes) {
          if (item.agent_id === agent.agent_id && item.source === "time") kept.push(item);
          else rest.push(item);
        }
        const used = new Set<string>();
        const next: Wake[] = [];
        for (const point of points) {
          const sig = pointSig(point);
          const found = kept.find((item) => !used.has(item.wake_id) && pointSig(item.ref) === sig);
          if (found) {
            used.add(found.wake_id);
            next.push(found);
            continue;
          }
          next.push({
            wake_id: `wake_${randomBytes(8).toString("hex")}`,
            agent_id: agent.agent_id,
            owner_id: agent.owner_id,
            agent_type: agent.agent_type,
            due_at: point.at,
            source: "time",
            ref: {
              kind: point.kind,
              at: point.at,
              ...(point.todo_id ? { todo_id: point.todo_id } : {}),
              ...(point.milestone_id ? { milestone_id: point.milestone_id } : {}),
            },
          });
        }
        await save([...rest, ...next]);
        return next;
      });
    },
    async remove(ids: string[]): Promise<void> {
      if (!ids.length) return;
      await withLock(async () => {
        const drop = new Set(ids);
        await save((await load()).filter((item) => !drop.has(item.wake_id)));
      });
    },
    async removeByAgent(agentId: string): Promise<void> {
      await withLock(async () => {
        await save((await load()).filter((item) => item.agent_id !== agentId));
      });
    },
  };
}

export type Wakes = ReturnType<typeof createWakes>;
