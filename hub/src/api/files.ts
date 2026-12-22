import { Errors } from "../shared/errors.js";
import { DriveCopyRequestSchema, DriveOpsRequestSchema } from "../shared/schemas/index.js";
import { send, sendBytes, bodyChunks, queryAs, readJson } from "./http.js";
import { type RequestContext } from "./context.js";

export async function filesRoutes({ req, res, deps, config, identity, url }: RequestContext): Promise<boolean> {
  const { pathname } = url;
  const conversationFiles = /^\/v1\/conversations\/([^/]+)\/files$/.exec(pathname);
  if (conversationFiles && req.method === "POST") {
    const name = url.searchParams.get("name") ?? "";
    if (!name) throw Errors.invalidRequest("缺少文件名");
    if (Number(req.headers["content-length"]) > config.max_upload_mb * 1024 * 1024) throw Errors.invalidRequest("文件过大");
    const id = url.searchParams.get("upload_id");
    const progress = id && /^[a-zA-Z0-9-]{1,64}$/.test(id) ? (received: number) => {
      deps.event.publish([identity.user_id], { type: "upload.progress", upload_id: id, received });
    } : undefined;
    send(res, 200, await deps.files.save(identity, decodeURIComponent(conversationFiles[1]), name, bodyChunks(req, progress), queryAs(url)));
    return true;
  }
  if (conversationFiles && req.method === "GET") {
    send(res, 200, { files: await deps.files.list(identity, decodeURIComponent(conversationFiles[1]), queryAs(url)) });
    return true;
  }
  const staging = /^\/v1\/staging\/([^/]+)$/.exec(pathname);
  if (staging && req.method === "GET") {
    const fileId = decodeURIComponent(staging[1]);
    const as = queryAs(url);
    const expectedProjectId = url.searchParams.get("project_id") || undefined;
    if (url.searchParams.get("meta") === "1") {
      send(res, 200, await deps.files.info(identity, fileId, as, expectedProjectId));
      return true;
    }
    const loaded = await deps.files.download(identity, fileId, as, expectedProjectId);
    await sendBytes(res, loaded);
    return true;
  }
  const driveFile = /^\/v1\/projects\/([^/]+)\/drive\/file$/.exec(pathname);
  if (driveFile && req.method === "GET") {
    const loaded = await deps.files.downloadDrive(identity, decodeURIComponent(driveFile[1]), url.searchParams.get("path") ?? "");
    await sendBytes(res, loaded);
    return true;
  }
  const driveUpload = /^\/v1\/projects\/([^/]+)\/drive\/upload$/.exec(pathname);
  if (driveUpload && req.method === "POST") {
    const target = url.searchParams.get("path") ?? "";
    send(res, 200, await deps.files.uploadDrive(
      identity,
      decodeURIComponent(driveUpload[1]),
      target,
      bodyChunks(req),
      queryAs(url),
      url.searchParams.get("overwrite") === "1",
    ));
    return true;
  }
  const driveCopy = /^\/v1\/projects\/([^/]+)\/drive\/copy$/.exec(pathname);
  if (driveCopy && req.method === "POST") {
    const parsed = DriveCopyRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, await deps.files.copyToFormal(identity, decodeURIComponent(driveCopy[1]), parsed.data.file_id, parsed.data.path));
    return true;
  }
  const driveOps = /^\/v1\/projects\/([^/]+)\/drive\/ops$/.exec(pathname);
  if (driveOps && req.method === "POST") {
    const parsed = DriveOpsRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) throw Errors.invalidRequest("请求体无效");
    send(res, 200, await deps.files.operateDrive(identity, decodeURIComponent(driveOps[1]), parsed.data));
    return true;
  }
  const drive = /^\/v1\/projects\/([^/]+)\/drive$/.exec(pathname);
  if (drive && req.method === "GET") {
    send(res, 200, await deps.files.listDrive(identity, decodeURIComponent(drive[1]), url.searchParams.get("path") ?? ""));
    return true;
  }
  return false;
}
