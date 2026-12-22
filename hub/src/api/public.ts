import { type IncomingMessage, type ServerResponse } from "node:http";
import { Errors, HubError } from "../shared/errors.js";
import { inviteUrl } from "../shared/invite-url.js";
import { type ApiDeps } from "./context.js";

function sendText(res: ServerResponse, status: number, body: string, type: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extra,
  });
  res.end(body);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function downloadType(name: string): string {
  if (name.endsWith(".html")) return "text/html; charset=utf-8";
  if (name.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (name.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (name.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

function usedInvitePage(admin: boolean, version: string, downloadBase: string): string {
  const detail = admin
    ? "这个管理员邀请链接已经用过，不能再次认领。不要用同一个链接重试，请到服务器执行 crabteam-hub admin url <管理员名> 重新生成。"
    : "这个邀请链接或登录链接已经用过，不能再次加入。不要用同一个链接重试，请让管理员在成员管理里生成新的邀请链接或登录链接。";
  const links = ["SKILL.md", `crabteam-client-${version}.js`, `webui-${version}.html`]
    .map((name) => `${downloadBase}/${name}`)
    .map((href) => `<li><a href="${escapeHtml(href)}">${escapeHtml(href)}</a></li>`)
    .join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>链接已失效</title></head><body><h1>链接已失效</h1><p>${escapeHtml(detail)}</p><p>最新版本：<code>${escapeHtml(version)}</code></p><p>更新 crabteam 时下载：</p><ul>${links}</ul></body></html>`;
}

export async function servePublic(req: IncomingMessage, res: ServerResponse, deps: ApiDeps, pathname: string): Promise<boolean> {
  if (req.method !== "GET") return false;
  const link = /^\/(invite|admin)\/([^/]+)(?:\/[^/]*)?$/.exec(pathname);
  if (link) {
    const isAdmin = link[1] === "admin";
    let code = link[2];
    try {
      code = decodeURIComponent(code);
    } catch {
      throw Errors.notFound();
    }
    const config = await deps.store.readHubConfig();
    const version = await deps.store.clientVersion();
    const downloadBase = `${config.public_url}/download`;
    let title: string;
    let pageUrl: string;
    let joinPath: string;
    let displayName: string;
    let kindNote: string;
    let retryNote: string;
    if (isAdmin) {
      let peeked: { display_name: string; user_id: string };
      try {
        peeked = await deps.auth.peekAdmin(code);
      } catch (err) {
        if (err instanceof HubError && err.code === "code_used") {
          sendText(res, 200, usedInvitePage(true, version, downloadBase), "text/html; charset=utf-8");
          return true;
        }
        throw err;
      }
      title = "认领 crabteam 管理员";
      pageUrl = inviteUrl(config.public_url, "admin", code);
      joinPath = "/ui/bind";
      displayName = peeked.display_name;
      kindNote = "这是管理员邀请链接。使用后会认领该 hub 的管理员身份。";
      retryNote = "这个链接只能使用一次。认领失败后不要用同一个链接重试，请让用户在服务器执行 crabteam-hub admin url <管理员名> 重新生成。";
    } else {
      let peeked: { kind: "invite" | "login"; team_id: string; display_name: string };
      try {
        peeked = await deps.auth.peekInvite(code);
      } catch (err) {
        if (err instanceof HubError && err.code === "code_used") {
          sendText(res, 200, usedInvitePage(false, version, downloadBase), "text/html; charset=utf-8");
          return true;
        }
        throw err;
      }
      const team = await deps.team.getTeam(peeked.team_id);
      const teamNote = `（所属团队：${team.name}）`;
      title = "加入 crabteam";
      pageUrl = inviteUrl(config.public_url, "invite", code);
      joinPath = "/ui/join";
      displayName = peeked.display_name;
      kindNote = peeked.kind === "login"
        ? `这是登录链接${teamNote}。使用后，这名成员在其它设备上的登录会退出，avatar 会关闭。`
        : `这是邀请链接${teamNote}。使用后会创建这名成员在该团队的账号。`;
      retryNote = "这个链接只能使用一次。加入失败后不要用同一个链接重试，请让管理员生成新的邀请链接或登录链接。";
    }
    const hubMode = config.mode === "cloud" ? "cloud（云侧托管运行 Agent）" : "edge（端侧本机运行 Agent）";
    const modeStep = config.mode === "cloud"
      ? "当前 Hub 为 cloud 模式，Manager 与 Avatar 由服务器托管运行，完成加入后无需登记端侧 CLI。创建或加入项目时 Client 会自动创建本地默认工作目录并开启对应 Agent，请提示用户打开 http://127.0.0.1:18002（可在「设置」中按需更换工作目录），保持本机 Client 进程在线即可。"
      : `当前 Hub 为 edge 模式。若你的运行环境支持通过单条 CLI 命令将唤醒载荷投递至固定会话，请按 SKILL.md 主动调用 POST /agent/hubs/${config.hub_id}/cli 为该项目完成命令登记，随后提示用户打开 http://127.0.0.1:18002 确认工作目录并开启开关。`;
    const html = (await deps.store.readAsset("invite.html"))
      .replaceAll("{{TITLE}}", escapeHtml(title))
      .replaceAll("{{HUB_NAME}}", escapeHtml(config.name))
      .replaceAll("{{HUB_MODE}}", escapeHtml(hubMode))
      .replaceAll("{{INVITE_URL}}", escapeHtml(pageUrl))
      .replaceAll("{{JOIN_PATH}}", escapeHtml(joinPath))
      .replaceAll("{{DOWNLOAD_BASE}}", escapeHtml(downloadBase))
      .replaceAll("{{VERSION}}", escapeHtml(version))
      .replaceAll("{{DISPLAY_NAME}}", escapeHtml(displayName))
      .replaceAll("{{KIND_NOTE}}", escapeHtml(kindNote))
      .replaceAll("{{RETRY_NOTE}}", escapeHtml(retryNote))
      .replaceAll("{{MODE_STEP}}", escapeHtml(modeStep));
    sendText(res, 200, html, "text/html; charset=utf-8");
    return true;
  }
  const download = /^\/download\/([^/]+)$/.exec(pathname);
  if (download) {
    let name = download[1];
    try {
      name = decodeURIComponent(name);
    } catch {
      throw Errors.notFound();
    }
    if (name === "." || name === ".." || !/^[A-Za-z0-9._-]+$/.test(name)) throw Errors.notFound();
    let body: string;
    try {
      body = await deps.store.readAsset(`download/${name}`);
    } catch (err) {
      const missing = err instanceof Error && err.message === "非法路径";
      const enoent = Boolean(err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT");
      if (missing || enoent) throw Errors.notFound();
      throw err;
    }
    sendText(res, 200, body, downloadType(name), {
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    return true;
  }
  return false;
}
