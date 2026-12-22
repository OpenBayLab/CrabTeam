import path from "node:path";
import http from "node:http";
import { sendJson, drainIncomplete } from "./api/http.js";
import { handle } from "./api/router.js";
import { hubJson } from "./session/http.js";
import { load } from "./state/storage.js";
import { ClientHost, ClientState } from "./state/types.js";
import { startAdminLoop } from "./sync/admin.js";
import { startLoop } from "./sync/member.js";
import { UPLOAD_TIMEOUT_MS } from "./util.js";
import { installKnownSkills } from "./workspace/skills.js";

export function parseArgs(argv: string[]) {
  let port = 18002;
  let dir = path.resolve(__dirname, "crabteam-client-data");
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--port") {
      port = Number(argv[i + 1]);
      i += 1;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        console.error("--port 无效");
        process.exit(1);
      }
    } else if (item === "--data-dir") {
      const value = argv[i + 1];
      i += 1;
      if (!value) {
        console.error("缺少 --data-dir");
        process.exit(1);
      }
      dir = path.resolve(value);
    } else if (item === "--help" || item === "-h") {
      console.log(`用法: node ${path.basename(__filename)} [--port 18002] [--data-dir <dir>]`);
      process.exit(0);
    } else {
      console.error(`未知参数 ${item}`);
      process.exit(1);
    }
  }
  return { port, dir };
}

async function stopHub(ctx: ClientState) {
  if (ctx.armTimer) clearTimeout(ctx.armTimer);
  for (const rt of ctx.accountRuntime.values()) {
    if (rt.run) rt.run.stop = true;
  }
  ctx.adminRuntime.run.stop = true;
  for (const slot of ctx.managerSlots.values()) slot.stopped = true;
  await Promise.allSettled([
    ...ctx.dropping.values(),
    ctx.droppingAdmin,
    ...ctx.credentials.map((cred) => hubJson(ctx, cred, {
      method: "POST",
      path: "/v1/offline",
      timeoutMs: 2000,
    })),
  ]);
}

async function shutdown(ctx: ClientHost, server: http.Server) {
  if (ctx.shuttingDown) return;
  ctx.shuttingDown = true;
  for (const child of ctx.children) child.kill("SIGTERM");
  for (const res of ctx.streams) res.end();
  await Promise.all([...ctx.hubs.values()].map(stopHub));
  await ctx.saving;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

export async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ctx = new ClientHost(args.port, args.dir);
  await load(ctx);
  for (const hub of ctx.hubs.values()) {
    await installKnownSkills(hub);
    for (const account of hub.accounts) startLoop(hub, account);
    if (hub.admin) startAdminLoop(hub, hub.admin);
  }
  const server = http.createServer({ requestTimeout: UPLOAD_TIMEOUT_MS }, (req, res) => {
    handle(ctx, req, res).catch((err) => {
      const closing = drainIncomplete(req);
      if (res.headersSent) return;
      if (!err.status || err.status >= 500) console.error(err);
      sendJson(res, err.status || 500, { code: err.code || "internal", message: err.message || "内部错误" }, closing);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(ctx.listenPort, "127.0.0.1", resolve);
  });
  console.log(`crabteam client http://127.0.0.1:${ctx.listenPort}`);
  console.log(`数据目录 ${ctx.dataDir}`);
  const stop = () => {
    shutdown(ctx, server);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const beat = setInterval(() => {
    for (const res of ctx.streams) {
      try {
        res.write(": ping\n\n");
      } catch {
        ctx.streams.delete(res);
      }
    }
  }, 20000);
  beat.unref();
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
