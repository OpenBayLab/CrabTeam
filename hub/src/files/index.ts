import { createHash, randomBytes } from "node:crypto";
import { Errors } from "../shared/errors.js";
import {
  FileRefSchema,
  FormalFileSchema,
  StagingIndexSchema,
  type Conversation,
  type FileRef,
  type FormalSource,
} from "../shared/schemas/index.js";
import type { Store } from "../store/index.js";
import { assertConversationRead, canSpeak, type Actor } from "../project/index.js";

const EMPTY_FORMAL = { files: {} as Record<string, FormalSource> };

function safeName(name: string): string {
  const value = name.trim();
  if (!value || value.includes("/") || value.includes("\\") || value.includes("\0") || value === "." || value === "..") {
    throw Errors.invalidRequest("文件名无效");
  }
  return value;
}

function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let n = 1;
  let next = `${stem} (${n})${ext}`;
  while (taken.has(next)) {
    n += 1;
    next = `${stem} (${n})${ext}`;
  }
  return next;
}

function drivePath(input: string): string {
  if (input.includes("\0")) throw Errors.invalidRequest("路径无效");
  const value = input.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  if (!value) return "";
  if (value.split("/").some((part) => !part || part === "." || part === "..")) throw Errors.invalidRequest("路径无效");
  return value;
}

export function createFiles(store: Store, deps: {
  maxBytes: number;
  getConversation: (conversationId: string) => Promise<Conversation | null>;
  ensureAdmin: (actor: Actor, projectId: string) => Promise<unknown>;
  memberIds: (projectId: string) => Promise<string[]>;
  avatarOf: (projectId: string, userId: string) => Promise<{ enabled: boolean; display_name: string } | null>;
  publish: (userIds: string[], event: { type: "project.changed"; project_id: string }) => void;
}) {
  async function conversation(conversationId: string): Promise<Conversation> {
    const found = await deps.getConversation(conversationId);
    if (!found) throw Errors.notFound();
    return found;
  }

  async function assertRead(actor: Actor, conv: Conversation, as?: string): Promise<void> {
    return assertConversationRead(actor, conv, as, deps.ensureAdmin, deps.avatarOf);
  }

  async function assertWrite(actor: Actor, conv: Conversation, as?: string): Promise<void> {
    if (conv.closed) throw Errors.forbidden();
    if (as === "manager") {
      await deps.ensureAdmin(actor, conv.project_id);
      if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
      return;
    }
    if (as === "avatar") {
      if (!(await deps.avatarOf(conv.project_id, actor.user_id))?.enabled) throw Errors.forbidden();
      if (!conv.participants.some((item) => item.kind === "avatar" && item.member_id === actor.user_id)) {
        throw Errors.forbidden();
      }
      return;
    }
    if (!canSpeak(actor, conv, "member")) throw Errors.forbidden();
  }

  async function assertMember(actor: Actor, projectId: string): Promise<void> {
    const ids = await deps.memberIds(projectId);
    if (!ids.includes(actor.user_id)) throw Errors.forbidden();
  }

  function indexRel(projectId: string, conversationId: string): string {
    return `projects/${projectId}/staging/${conversationId}/files.json`;
  }

  async function readIndex(projectId: string, conversationId: string): Promise<FileRef[]> {
    const rel = indexRel(projectId, conversationId);
    if (!(await store.exists(rel))) return [];
    return (await store.readJson(rel, StagingIndexSchema)).files;
  }

  async function writeIndex(projectId: string, conversationId: string, files: FileRef[]): Promise<void> {
    await store.writeJson(indexRel(projectId, conversationId), { files });
    for (const ref of files) attachments.set(ref.file_id, { projectId, ref });
  }

  async function readFormal(projectId: string): Promise<Record<string, FormalSource>> {
    const rel = `projects/${projectId}/formal.json`;
    if (!(await store.exists(rel))) return { ...EMPTY_FORMAL.files };
    return { ...(await store.readJson(rel, FormalFileSchema)).files };
  }

  async function writeFormal(projectId: string, files: Record<string, FormalSource>): Promise<void> {
    await store.writeJson(`projects/${projectId}/formal.json`, FormalFileSchema.parse({ files }));
  }

  async function spool(rel: string, source: AsyncIterable<Buffer> | Iterable<Buffer>): Promise<{ size: number; sha256: string }> {
    const hash = createHash("sha256");
    let size = 0;
    async function* checked() {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > deps.maxBytes) throw Errors.invalidRequest("文件过大");
        hash.update(chunk);
        yield chunk;
      }
    }
    try {
      await store.writeBinary(rel, checked());
    } catch (err) {
      await store.remove(rel).catch(() => undefined);
      throw err;
    }
    return { size, sha256: hash.digest("hex") };
  }

  async function assertParentDirs(projectId: string, rel: string): Promise<void> {
    const parts = rel.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      if ((await store.kind(`projects/${projectId}/formal/${cur}`)) === "file") {
        throw Errors.invalidRequest("父路径不是目录");
      }
    }
  }

  async function loadRef(actor: Actor, fileId: string, as?: string, expectedProjectId?: string): Promise<{ projectId: string; ref: FileRef }> {
    const found = attachments.get(fileId);
    if (!found) throw Errors.notFound();
    if (expectedProjectId && found.projectId !== expectedProjectId) {
      throw Errors.notFound();
    }
    await assertMember(actor, found.projectId);
    const conv = await conversation(found.ref.conversation_id);
    await assertRead(actor, conv, as);
    if (!found.ref.message_id) {
      const own = as === "manager" ? found.ref.uploader === "manager" : found.ref.uploader === actor.user_id;
      if (!own) throw Errors.forbidden();
    }
    return found;
  }

  const attachments = new Map<string, { projectId: string; ref: FileRef }>();

  async function restore() {
    for (const projectId of await store.listDir("projects")) {
      for (const name of await store.listDir(`projects/${projectId}/staging`)) {
        if (name.startsWith(".")) continue;
        for (const ref of await readIndex(projectId, name)) attachments.set(ref.file_id, { projectId, ref });
      }
    }
  }

  async function driveFile(actor: Actor, projectId: string, rawPath: string) {
    await assertMember(actor, projectId);
    const rel = drivePath(rawPath);
    const path = `projects/${projectId}/formal/${rel}`;
    if (!rel || (await store.kind(path)) !== "file") throw Errors.notFound();
    return { path, name: rel.split("/").pop() ?? rel };
  }

  async function changed(projectId: string): Promise<void> {
    deps.publish(await deps.memberIds(projectId), { type: "project.changed", project_id: projectId });
  }

  return {
    restore,
    forgetProject(projectId: string) {
      for (const [id, item] of attachments) if (item.projectId === projectId) attachments.delete(id);
    },
    async download(actor: Actor, fileId: string, as?: string, expectedProjectId?: string) {
      const { ref, projectId } = await loadRef(actor, fileId, as, expectedProjectId);
      return { name: ref.name, ...await store.streamBinary(`projects/${projectId}/${ref.staging_path}`) };
    },
    async downloadDrive(actor: Actor, projectId: string, rawPath: string) {
      const { name, path } = await driveFile(actor, projectId, rawPath);
      return { name, ...await store.streamBinary(path) };
    },

    async save(actor: Actor, conversationId: string, name: string, source: AsyncIterable<Buffer> | Iterable<Buffer>, as?: string): Promise<FileRef> {
      const conv = await conversation(conversationId);
      await assertWrite(actor, conv, as);
      const requested = safeName(name);
      const fileId = `f_${randomBytes(6).toString("hex")}`;
      const tmp = `projects/${conv.project_id}/staging/.tmp/${fileId}`;
      const staged = await spool(tmp, source);
      let finalRel = "";
      try {
        return await store.withLock(`stage:${conversationId}`, async () => {
          const files = await readIndex(conv.project_id, conversationId);
          const fileName = uniqueName(requested, new Set(files.map((item) => item.name)));
          const stagingPath = `staging/${conversationId}/${fileId}/${fileName}`;
          finalRel = `projects/${conv.project_id}/${stagingPath}`;
          const ref = FileRefSchema.parse({
            file_id: fileId,
            name: fileName,
            size: staged.size,
            sha256: staged.sha256,
            staging_path: stagingPath,
            conversation_id: conversationId,
            message_id: null,
            uploader: as === "manager" ? "manager" : actor.user_id,
          });
          await store.renameRel(tmp, finalRel);
          try {
            files.push(ref);
            await writeIndex(conv.project_id, conversationId, files);
          } catch (err) {
            await store.remove(finalRel).catch(() => undefined);
            throw err;
          }
          return ref;
        });
      } catch (err) {
        await store.remove(tmp).catch(() => undefined);
        throw err;
      }
    },

    async list(actor: Actor, conversationId: string, as?: string): Promise<FileRef[]> {
      const conv = await conversation(conversationId);
      await assertRead(actor, conv, as);
      return (await readIndex(conv.project_id, conversationId)).filter((item) => item.message_id);
    },

    async read(actor: Actor, fileId: string, as?: string, expectedProjectId?: string): Promise<{ ref: FileRef; body: Buffer }> {
      const found = await loadRef(actor, fileId, as, expectedProjectId);
      return { ref: found.ref, body: await store.readBinary(`projects/${found.projectId}/${found.ref.staging_path}`) };
    },

    async info(actor: Actor, fileId: string, as?: string, expectedProjectId?: string): Promise<{ name: string }> {
      const found = await loadRef(actor, fileId, as, expectedProjectId);
      return { name: found.ref.name };
    },

    async claim(actor: Actor, conv: Conversation, fileIds: string[], messageId: string, as?: string): Promise<FileRef[]> {
      if (!fileIds.length) return [];
      const owner = as === "manager" ? "manager" : actor.user_id;
      return store.withLock(`stage:${conv.conversation_id}`, async () => {
        const files = await readIndex(conv.project_id, conv.conversation_id);
        const claimed = fileIds.map((fileId) => {
          const found = files.find((item) => item.file_id === fileId);
          if (!found || found.conversation_id !== conv.conversation_id) throw Errors.invalidRequest("文件不属于该会话");
          if (found.uploader !== owner) throw Errors.forbidden();
          if (found.message_id) throw Errors.invalidRequest("文件已发送");
          return found;
        });
        const next = files.map((item) => fileIds.includes(item.file_id) ? { ...item, message_id: messageId } : item);
        await writeIndex(conv.project_id, conv.conversation_id, next);
        return claimed.map((item) => ({ ...item, message_id: messageId }));
      });
    },

    async unclaim(conv: Conversation, fileIds: string[], messageId: string): Promise<void> {
      await store.withLock(`stage:${conv.conversation_id}`, async () => {
        const files = await readIndex(conv.project_id, conv.conversation_id);
        await writeIndex(conv.project_id, conv.conversation_id, files.map((item) => (
          fileIds.includes(item.file_id) && item.message_id === messageId ? { ...item, message_id: null } : item
        )));
      });
    },

    async listDrive(actor: Actor, projectId: string, rawPath: string): Promise<{ path: string; entries: { name: string; path: string; kind: "file" | "dir"; preview?: string[]; size: number | null; source: FormalSource | null }[] }> {
      await assertMember(actor, projectId);
      const current = drivePath(rawPath);
      const base = current ? `projects/${projectId}/formal/${current}` : `projects/${projectId}/formal`;
      if (current && (await store.kind(base)) !== "dir") throw Errors.notFound();
      const sources = await readFormal(projectId);
      const entries = [];
      for (const name of (await store.listDir(base)).filter((item) => !item.startsWith("."))) {
        const child = current ? `${current}/${name}` : name;
        const info = await store.stat(`projects/${projectId}/formal/${child}`);
        if (!info || (!info.isFile && !info.isDirectory)) continue;
        const itemKind: "file" | "dir" = info.isDirectory ? "dir" : "file";
        entries.push({
          name,
          path: child,
          kind: itemKind,
          preview: info.isDirectory
            ? (await store.listDir(`projects/${projectId}/formal/${child}`)).filter(entry => !entry.startsWith(".")).slice(0, 3)
            : undefined,
          size: itemKind === "file" ? info.size : null,
          source: itemKind === "file" ? sources[child] ?? null : null,
        });
      }
      entries.sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file") || a.name.localeCompare(b.name));
      return { path: current, entries };
    },

    async readDrive(actor: Actor, projectId: string, rawPath: string): Promise<{ name: string; body: Buffer }> {
      const { name, path } = await driveFile(actor, projectId, rawPath);
      return { name, body: await store.readBinary(path) };
    },

    async uploadDrive(actor: Actor, projectId: string, rawPath: string, source: AsyncIterable<Buffer> | Iterable<Buffer>, as?: string, overwrite = false): Promise<{ path: string; size: number; sha256: string }> {
      await deps.ensureAdmin(actor, projectId);
      if (as === "member") throw Errors.forbidden();
      const rel = drivePath(rawPath);
      if (!rel) throw Errors.invalidRequest("路径无效");
      const saved = await store.withLock(`project:${projectId}`, async () => {
        await assertParentDirs(projectId, rel);
        const dest = `projects/${projectId}/formal/${rel}`;
        const current = await store.kind(dest);
        if (current === "dir" || (current && !overwrite)) throw Errors.invalidRequest("路径已存在");
        const tmp = `projects/${projectId}/formal/.tmp/${randomBytes(6).toString("hex")}`;
        const staged = await spool(tmp, source);
        try {
          if (current === "file") await store.remove(dest);
          await store.renameRel(tmp, dest);
        } catch (err) {
          await store.remove(tmp).catch(() => undefined);
          throw err;
        }
        const files = await readFormal(projectId);
        files[rel] = { file_id: null, message_id: null, by: as === "manager" ? "manager" : actor.user_id, uploader: null };
        await writeFormal(projectId, files);
        return { path: rel, size: staged.size, sha256: staged.sha256 };
      });
      await changed(projectId);
      return saved;
    },

    async operateDrive(actor: Actor, projectId: string, input: { op: "mkdir" | "rename" | "move" | "delete"; path: string; to?: string; as?: string }): Promise<{ path: string }> {
      await deps.ensureAdmin(actor, projectId);
      if (input.as === "member") throw Errors.forbidden();
      const from = drivePath(input.path);
      if (!from) throw Errors.invalidRequest("路径无效");
      const dest = input.to === undefined ? "" : drivePath(input.to);
      await store.withLock(`project:${projectId}`, async () => {
        const files = await readFormal(projectId);
        const target = `projects/${projectId}/formal/${from}`;
        const current = await store.kind(target);
        if (input.op === "mkdir") {
          if (current) throw Errors.invalidRequest("路径已存在");
          await assertParentDirs(projectId, from);
          await store.ensureDir(`projects/${projectId}/formal/${from}`);
          return;
        }
        if (!current) throw Errors.notFound();
        if (input.op === "delete") {
          await store.remove(target, true);
          for (const key of Object.keys(files)) {
            if (key === from || key.startsWith(`${from}/`)) delete files[key];
          }
          await writeFormal(projectId, files);
          return;
        }
        if (!dest) throw Errors.invalidRequest("路径无效");
        if (dest === from || dest.startsWith(`${from}/`)) throw Errors.invalidRequest("路径无效");
        if (await store.kind(`projects/${projectId}/formal/${dest}`)) throw Errors.invalidRequest("路径已存在");
        await assertParentDirs(projectId, dest);
        await store.renameRel(target, `projects/${projectId}/formal/${dest}`);
        const next: Record<string, FormalSource> = {};
        for (const [key, value] of Object.entries(files)) {
          if (key === from || key.startsWith(`${from}/`)) next[`${dest}${key.slice(from.length)}`] = value;
          else next[key] = value;
        }
        await writeFormal(projectId, next);
      });
      await changed(projectId);
      return { path: input.op === "delete" ? from : dest || from };
    },

    async copyToFormal(actor: Actor, projectId: string, fileId: string, rawPath: string): Promise<{ path: string }> {
      await deps.ensureAdmin(actor, projectId);
      const rel = drivePath(rawPath);
      if (!rel) throw Errors.invalidRequest("路径无效");
      const found = attachments.get(fileId);
      if (!found || found.projectId !== projectId) throw Errors.notFound();
      await assertMember(actor, found.projectId);
    const conv = await conversation(found.ref.conversation_id);
      if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
      if (!found.ref.message_id && found.ref.uploader !== "manager") throw Errors.forbidden();
      await store.withLock(`project:${projectId}`, async () => {
        await assertParentDirs(projectId, rel);
        const dest = `projects/${projectId}/formal/${rel}`;
        if (await store.kind(dest)) throw Errors.invalidRequest("路径已存在");
        const tmp = `projects/${projectId}/formal/.tmp/${randomBytes(6).toString("hex")}`;
        try {
          await store.copyBinary(`projects/${projectId}/${found.ref.staging_path}`, tmp);
          await store.renameRel(tmp, dest);
        } catch (err) {
          await store.remove(tmp).catch(() => undefined);
          throw err;
        }
        const files = await readFormal(projectId);
        files[rel] = { file_id: found.ref.file_id, message_id: found.ref.message_id, by: "manager", uploader: found.ref.uploader };
        await writeFormal(projectId, files);
      });
      await changed(projectId);
      return { path: rel };
    },
  };
}

export type FilesModule = ReturnType<typeof createFiles>;
