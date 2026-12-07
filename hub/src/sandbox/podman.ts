import { spawn } from "node:child_process";

export interface PodmanResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}

export interface PodmanRunOpts {
  stdin?: Buffer;
  timeoutMs?: number;
  maxOut?: number;
  maxErr?: number;
  stopOnCap?: boolean;
}

export interface Podman {
  run(args: string[], opts?: PodmanRunOpts): Promise<PodmanResult>;
}

const DEFAULT_OUT = 8 * 1024 * 1024;
const DEFAULT_ERR = 16 * 1024;

export function createPodman(bin = "podman"): Podman {
  return {
    run(args, opts) {
      const maxOut = opts?.maxOut ?? DEFAULT_OUT;
      const maxErr = opts?.maxErr ?? DEFAULT_ERR;
      const stopOnCap = opts?.stopOnCap === true;
      return new Promise((resolve) => {
        let settled = false;
        const finish = (result: PodmanResult) => {
          if (settled) return;
          settled = true;
          resolve(result);
        };
        let child;
        try {
          child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
        } catch (err) {
          finish({
            code: 127,
            stdout: Buffer.alloc(0),
            stderr: err instanceof Error ? err.message : String(err),
            truncated: false,
          });
          return;
        }
        const out: Buffer[] = [];
        let outLen = 0;
        let errBuf = Buffer.alloc(0);
        let truncated = false;
        let killed = false;
        const stop = () => {
          if (killed) return;
          killed = true;
          child.kill("SIGKILL");
        };
        child.stdout.on("data", (chunk: Buffer) => {
          if (outLen >= maxOut) {
            truncated = true;
            if (stopOnCap) stop();
            return;
          }
          const room = maxOut - outLen;
          if (chunk.length > room) {
            out.push(chunk.subarray(0, room));
            outLen = maxOut;
            truncated = true;
            if (stopOnCap) stop();
            return;
          }
          out.push(chunk);
          outLen += chunk.length;
        });
        child.stderr.on("data", (chunk: Buffer) => {
          if (stopOnCap) {
            if (errBuf.length >= maxErr) {
              truncated = true;
              stop();
              return;
            }
            const room = maxErr - errBuf.length;
            errBuf = Buffer.concat([errBuf, chunk.length > room ? chunk.subarray(0, room) : chunk]);
            if (chunk.length > room) {
              truncated = true;
              stop();
            }
            return;
          }
          errBuf = Buffer.concat([errBuf, chunk]);
          if (errBuf.length > maxErr) {
            truncated = true;
            errBuf = errBuf.subarray(errBuf.length - maxErr);
          }
        });
        child.stdin.on("error", () => undefined);
        child.stdout.on("error", () => undefined);
        child.stderr.on("error", () => undefined);
        if (opts?.stdin && opts.stdin.length) child.stdin.end(opts.stdin);
        else child.stdin.end();
        const timer = opts?.timeoutMs
          ? setTimeout(() => {
            truncated = true;
            stop();
          }, opts.timeoutMs)
          : null;
        child.on("error", (err) => {
          if (timer) clearTimeout(timer);
          finish({ code: 127, stdout: Buffer.alloc(0), stderr: err.message, truncated: false });
        });
        child.on("close", (code) => {
          if (timer) clearTimeout(timer);
          finish({
            code: code ?? 1,
            stdout: Buffer.concat(out),
            stderr: errBuf.toString("utf8"),
            truncated,
          });
        });
      });
    },
  };
}
