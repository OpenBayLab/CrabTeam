import net from "node:net";

const MAX_BUF = 1_048_576;

export function listenJsonLine(
  sockPath: string,
  onCommand: (command: Record<string, unknown>) => Promise<Record<string, unknown>>,
  opts?: { keep?: (command: Record<string, unknown>) => boolean },
): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let buf = "";
    let done = false;
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    const finish = (payload: unknown, keep: boolean) => {
      if (done) return;
      if (!keep) done = true;
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        socket.destroy();
        return;
      }
      if (!keep) socket.end();
    };
    socket.on("data", (chunk: string) => {
      if (done) return;
      buf += chunk;
      if (buf.length > MAX_BUF) {
        finish({ error: "请求无效" }, false);
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const raw = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let command: Record<string, unknown>;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ error: "请求无效" }, false);
          return;
        }
        command = parsed as Record<string, unknown>;
      } catch {
        finish({ error: "请求无效" }, false);
        return;
      }
      const keep = opts?.keep?.(command) === true;
      onCommand(command).then((payload) => finish(payload, keep)).catch((err: unknown) => {
        finish({ error: err instanceof Error ? err.message : String(err) }, false);
      });
    });
  });
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      server.on("error", () => undefined);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(sockPath);
  });
}

export function requestJsonLine(sockPath: string, command: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buf = "";
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };
    socket.setEncoding("utf8");
    socket.on("error", () => fail(new Error("对端未运行")));
    socket.on("close", () => fail(new Error("对端未运行")));
    socket.on("connect", () => socket.write(`${JSON.stringify(command)}\n`));
    socket.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(buf.slice(0, nl)) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          fail(new Error("返回无效"));
          return;
        }
        parsed = value as Record<string, unknown>;
      } catch {
        fail(new Error("返回无效"));
        return;
      }
      if (typeof parsed.error === "string") fail(new Error(parsed.error));
      else {
        settled = true;
        socket.end();
        resolve(parsed);
      }
    });
  });
}

export function connectKeepalive(sockPath: string, hello: Record<string, unknown>): Promise<{ socket: net.Socket; hello: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buf = "";
    let ready = false;
    const fail = (err: Error) => {
      if (ready) return;
      socket.destroy();
      reject(err);
    };
    socket.setEncoding("utf8");
    socket.on("error", (err) => {
      if (!ready) fail(err instanceof Error ? err : new Error("连接失败"));
    });
    socket.on("close", () => {
      if (!ready) fail(new Error("连接已关闭"));
    });
    socket.on("connect", () => socket.write(`${JSON.stringify(hello)}\n`));
    socket.on("data", (chunk: string) => {
      if (ready) return;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const value = JSON.parse(buf.slice(0, nl)) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as { error?: unknown }).error === "string") {
          fail(new Error("握手失败"));
          return;
        }
        ready = true;
        resolve({ socket, hello: value as Record<string, unknown> });
      } catch {
        fail(new Error("握手失败"));
      }
    });
  });
}
