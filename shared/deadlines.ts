export interface TimePoint {
  kind: "todo_check" | "milestone_deadline" | "final_deadline";
  at: number;
  todo_id?: string;
  milestone_id?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function numericTime(value: unknown) {
  return typeof value === "number" ? value : NaN;
}

export function timePointsFromProject(project: Record<string, unknown>, cursor: number | null, parse: (value: unknown) => number = numericTime): TimePoint[] {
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
    const at = parse(todo.check_at);
    if (!Number.isFinite(at)) continue;
    points.push({ kind: "todo_check", todo_id: String(todo.id ?? ""), at });
  }
  const milestones = Array.isArray(plan.milestones) ? plan.milestones : [];
  for (const item of milestones) {
    const milestone = asRecord(item);
    if (!milestone) continue;
    const id = String(milestone.id ?? "");
    if (states[id] === "done" || states[id] === "missed") continue;
    const at = parse(milestone.deadline);
    if (!Number.isFinite(at)) continue;
    points.push({ kind: "milestone_deadline", milestone_id: id, at });
  }
  const at = parse(plan.final_deadline);
  if (Number.isFinite(at)) {
    points.push({ kind: "final_deadline", at });
  }
  return points.filter((item) => item.at > start);
}
