import { parseLocal as parseTime } from "../../shared/time.js";
export { formatLocal, offsetLabel } from "../../shared/time.js";

export const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
export const WAKE_TIMEOUT_MS = 10 * 60 * 1000;
export const UPLOAD_TIMEOUT_MS = 3600_000;

export function parseLocal(str: string, off: number) {
  try {
    return parseTime(str, off);
  } catch {
    return NaN;
  }
}

export function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
