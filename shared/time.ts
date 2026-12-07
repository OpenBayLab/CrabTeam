export const UTC_OFFSET_MIN = -11;
export const UTC_OFFSET_MAX = 12;
export const UTC_OFFSETS = Array.from(
  { length: UTC_OFFSET_MAX - UTC_OFFSET_MIN + 1 },
  (_, index) => UTC_OFFSET_MIN + index,
);

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

export const TIME_KEYS = new Set([
  "created_at",
  "confirmed_at",
  "deadline",
  "final_deadline",
  "due_at",
  "check_at",
  "at",
  "last_time_wake_at",
  "next_wake_at",
]);

export function isUtcOffset(value: number): boolean {
  return Number.isInteger(value) && value >= UTC_OFFSET_MIN && value <= UTC_OFFSET_MAX;
}

export function offsetLabel(off: number): string {
  if (off === 0) return "UTC";
  return off > 0 ? `UTC+${off}` : `UTC${off}`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatLocal(ms: number, off: number): string {
  const date = new Date(ms + off * 3_600_000);
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function parseLocal(value: string, off: number, label = "时间"): number {
  const match = LOCAL_RE.exec(value);
  if (!match) throw new Error(`${label}格式必须是 YYYY-MM-DD HH:mm:ss`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`${label}无效`);
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second) - off * 3_600_000;
  if (formatLocal(ms, off) !== value) throw new Error(`${label}无效`);
  return ms;
}

export function toLocalDeep(value: unknown, off: number): unknown {
  if (Array.isArray(value)) return value.map((item) => toLocalDeep(item, off));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (TIME_KEYS.has(key) && typeof item === "number") out[key] = formatLocal(item, off);
    else if (TIME_KEYS.has(key)) out[key] = item;
    else out[key] = toLocalDeep(item, off);
  }
  return out;
}

export function fromLocalDeep(value: unknown, off: number): unknown {
  if (Array.isArray(value)) return value.map((item) => fromLocalDeep(item, off));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (TIME_KEYS.has(key) && item !== null && item !== undefined) {
      if (typeof item !== "string") throw new Error(`${key}格式必须是 YYYY-MM-DD HH:mm:ss`);
      out[key] = parseLocal(item, off, key);
    } else if (TIME_KEYS.has(key)) out[key] = item;
    else out[key] = fromLocalDeep(item, off);
  }
  return out;
}
