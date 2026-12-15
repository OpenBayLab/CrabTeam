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
import { avatarCanRead, canRead, canSpeak, type Actor } from "../team/index.js";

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
  ensureAdmin: (actor: Actor, teamId: string) => Promise<unknown>;
  memberIds: (teamId: string) => Promise<string[]>;
  avatarOf: (teamId: string, userId: string) => Promise<{ enabled: boolean; display_name: string } | null>;
  publish: (userIds: string[], event: { type: "team.changed"; team_id: string }) => void;
}) {
  async function conversation(conversationId: string): Promise<Conversation> {
    const found = await deps.getConversation(conversationId);
    if (!found) throw Errors.notFound();
    return found;
  }

  async function assertRead(actor: Actor, conv: Conversation, as?: string): Promise<void> {
    if (as === "manager") {
      await deps.ensureAdmin(actor, conv.team_id);
      if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
      return;
    }
    if (as === "avatar") {
      if (!(await deps.avatarOf(conv.team_id, actor.user_id))?.enabled) throw Errors.forbidden();
      if (!avatarCanRead(conv, actor.user_id)) throw Errors.forbidden();
      return;
    }
    if (!canRead(actor, conv)) throw Errors.forbidden();
  }

  async function assertWrite(actor: Actor, conv: Conversation, as?: string): Promise<void> {
    if (conv.closed) throw Errors.forbidden();
    if (as === "manager") {
      await deps.ensureAdmin(actor, conv.team_id);
      if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
      return;
    }
    if (as === "avatar") {
      if (!(await deps.avatarOf(conv.team_id, actor.user_id))?.enabled) throw Errors.forbidden();
      if (!conv.participants.some((item) => item.kind === "avatar" && item.member_id === actor.user_id)) {
        throw Errors.forbidden();
      }
      return;
    }
    if (!canSpeak(actor, conv, "member")) throw Errors.forbidden();
  }

  async function assertMember(actor: Actor, teamId: string): Promise<void> {
    const ids = await deps.memberIds(teamId);
    if (!ids.includes(actor.user_id)) throw Errors.forbidden();
  }

  function indexRel(teamId: string, conversationId: string): string {
    return `teams/${teamId}/staging/${conversationId}/files.json`;
  }

  async function readIndex(teamId: string, conversationId: string): Promise<FileRef[]> {
    const rel = indexRel(teamId, conversationId);
    if (!(await store.exists(rel))) return [];
    return (await store.readJson(rel, StagingIndexSchema)).files;
  }

  async function writeIndex(teamId: string, conversationId: string, files: FileRef[]): Promise<void> {
    await store.writeJson(indexRel(teamId, conversationId), { files });
  }

  async function readFormal(teamId: string): Promise<Record<string, FormalSource>> {
    const rel = `teams/${teamId}/formal.json`;
    if (!(await store.exists(rel))) return { ...EMPTY_FORMAL.files };
    return { ...(await store.readJson(rel, FormalFileSchema)).files };
  }

  async function writeFormal(teamId: string, files: Record<string, FormalSource>): Promise<void> {
    await store.writeJson(`teams/${teamId}/formal.json`, FormalFileSchema.parse({ files }));
  }

  async function spool(rel: string, source: AsyncIterable<Buffer> | Iterable<Buffer>): Promise<{ size: number; sha256: string }> {
    const hash = createHash("sha256");
    let size = 0;
    try {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > deps.maxBytes) throw Errors.invalidRequest("文件过大");
        hash.update(chunk);
        await store.appendBinary(rel, chunk);
      }
      if (size === 0) await store.appendBinary(rel, Buffer.alloc(0));
    } catch (err) {
      await store.remove(rel).catch(() => undefined);
      throw err;
    }
    return { size, sha256: hash.digest("hex") };
  }

  async function assertParentDirs(teamId: string, rel: string): Promise<void> {
    const parts = rel.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i];
      if ((await store.kind(`teams/${teamId}/formal/${cur}`)) === "file") {
        throw Errors.invalidRequest("父路径不是目录");
      }
    }
  }

  async function loadRef(actor: Actor, fileId: string, as?: string, expectedTeamId?: string): Promise<{ teamId: string; ref: FileRef }> {
    const found = await locate(fileId);
    if (!found) throw Errors.notFound();
    if ((actor.team_id && found.teamId !== actor.team_id) || (expectedTeamId && found.teamId !== expectedTeamId)) {
      throw Errors.notFound();
    }
    const conv = await conversation(found.ref.conversation_id);
    await assertRead(actor, conv, as);
    if (!found.ref.message_id) {
      const own = as === "manager" ? found.ref.uploader === "manager" : found.ref.uploader === actor.user_id;
      if (!own) throw Errors.forbidden();
    }
    return found;
  }

  async function locate(fileId: string): Promise<{ teamId: string; ref: FileRef } | null> {
    for (const teamId of await store.listDir("teams")) {
      for (const name of await store.listDir(`teams/${teamId}/staging`)) {
        if (name.startsWith(".")) continue;
        const rel = `teams/${teamId}/staging/${name}/files.json`;
        if (!(await store.exists(rel))) continue;
        const found = (await store.readJson(rel, StagingIndexSchema)).files.find((item) => item.file_id === fileId);
        if (found) return { teamId, ref: found };
      }
    }
    return null;
  }

  async function changed(teamId: string): Promise<void> {
    deps.publish(await deps.memberIds(teamId), { type: "team.changed", team_id: teamId });
  }

  return {
    async save(actor: Actor, conversationId: string, name: string, source: AsyncIterable<Buffer> | Iterable<Buffer>, as?: string): Promise<FileRef> {
      const conv = await conversation(conversationId);
      await assertWrite(actor, conv, as);
      const requested = safeName(name);
      const fileId = `f_${randomBytes(6).toString("hex")}`;
      const tmp = `teams/${conv.team_id}/staging/.tmp/${fileId}`;
      const staged = await spool(tmp, source);
      let finalRel = "";
      try {
        return await store.withLock(`stage:${conversationId}`, async () => {
          const files = await readIndex(conv.team_id, conversationId);
          const fileName = uniqueName(requested, new Set(files.map((item) => item.name)));
          const stagingPath = `staging/${conversationId}/${fileId}/${fileName}`;
          finalRel = `teams/${conv.team_id}/${stagingPath}`;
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
            await writeIndex(conv.team_id, conversationId, files);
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
      return (await readIndex(conv.team_id, conversationId)).filter((item) => item.message_id);
    },

    async read(actor: Actor, fileId: string, as?: string, expectedTeamId?: string): Promise<{ ref: FileRef; body: Buffer }> {
      const found = await loadRef(actor, fileId, as, expectedTeamId);
      return { ref: found.ref, body: await store.readBinary(`teams/${found.teamId}/${found.ref.staging_path}`) };
    },

    async info(actor: Actor, fileId: string, as?: string, expectedTeamId?: string): Promise<{ name: string }> {
      const found = await loadRef(actor, fileId, as, expectedTeamId);
      return { name: found.ref.name };
    },

    async claim(actor: Actor, conv: Conversation, fileIds: string[], messageId: string, as?: string): Promise<FileRef[]> {
      if (!fileIds.length) return [];
      const owner = as === "manager" ? "manager" : actor.user_id;
      return store.withLock(`stage:${conv.conversation_id}`, async () => {
        const files = await readIndex(conv.team_id, conv.conversation_id);
        const claimed = fileIds.map((fileId) => {
          const found = files.find((item) => item.file_id === fileId);
          if (!found || found.conversation_id !== conv.conversation_id) throw Errors.invalidRequest("文件不属于该会话");
          if (found.uploader !== owner) throw Errors.forbidden();
          if (found.message_id) throw Errors.invalidRequest("文件已发送");
          return found;
        });
        const next = files.map((item) => fileIds.includes(item.file_id) ? { ...item, message_id: messageId } : item);
        await writeIndex(conv.team_id, conv.conversation_id, next);
        return claimed.map((item) => ({ ...item, message_id: messageId }));
      });
    },

    async unclaim(conv: Conversation, fileIds: string[], messageId: string): Promise<void> {
      await store.withLock(`stage:${conv.conversation_id}`, async () => {
        const files = await readIndex(conv.team_id, conv.conversation_id);
        await writeIndex(conv.team_id, conv.conversation_id, files.map((item) => (
          fileIds.includes(item.file_id) && item.message_id === messageId ? { ...item, message_id: null } : item
        )));
      });
    },

    async listDrive(actor: Actor, teamId: string, rawPath: string): Promise<{ path: string; entries: { name: string; path: string; kind: "file" | "dir"; size: number | null; source: FormalSource | null }[] }> {
      await assertMember(actor, teamId);
      const current = drivePath(rawPath);
      const base = current ? `teams/${teamId}/formal/${current}` : `teams/${teamId}/formal`;
      if (current && (await store.kind(base)) !== "dir") throw Errors.notFound();
      const sources = await readFormal(teamId);
      const entries = [];
      for (const name of (await store.listDir(base)).filter((item) => !item.startsWith("."))) {
        const child = current ? `${current}/${name}` : name;
        const info = await store.stat(`teams/${teamId}/formal/${child}`);
        if (!info || (!info.isFile && !info.isDirectory)) continue;
        const itemKind: "file" | "dir" = info.isDirectory ? "dir" : "file";
        entries.push({
          name,
          path: child,
          kind: itemKind,
          size: itemKind === "file" ? info.size : null,
          source: itemKind === "file" ? sources[child] ?? null : null,
        });
      }
      entries.sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file") || a.name.localeCompare(b.name));
      return { path: current, entries };
    },

    async readDrive(actor: Actor, teamId: string, rawPath: string): Promise<{ name: string; body: Buffer }> {
      await assertMember(actor, teamId);
      const rel = drivePath(rawPath);
      if (!rel || (await store.kind(`teams/${teamId}/formal/${rel}`)) !== "file") throw Errors.notFound();
      return { name: rel.split("/").pop() ?? rel, body: await store.readBinary(`teams/${teamId}/formal/${rel}`) };
    },

    async uploadDrive(actor: Actor, teamId: string, rawPath: string, source: AsyncIterable<Buffer> | Iterable<Buffer>, as?: string, overwrite = false): Promise<{ path: string; size: number; sha256: string }> {
      await deps.ensureAdmin(actor, teamId);
      if (as === "member") throw Errors.forbidden();
      const rel = drivePath(rawPath);
      if (!rel) throw Errors.invalidRequest("路径无效");
      const saved = await store.withLock(`team:${teamId}`, async () => {
        await assertParentDirs(teamId, rel);
        const dest = `teams/${teamId}/formal/${rel}`;
        const current = await store.kind(dest);
        if (current === "dir" || (current && !overwrite)) throw Errors.invalidRequest("路径已存在");
        const tmp = `teams/${teamId}/formal/.tmp/${randomBytes(6).toString("hex")}`;
        const staged = await spool(tmp, source);
        try {
          if (current === "file") await store.remove(dest);
          await store.renameRel(tmp, dest);
        } catch (err) {
          await store.remove(tmp).catch(() => undefined);
          throw err;
        }
        const files = await readFormal(teamId);
        files[rel] = { file_id: null, message_id: null, by: as === "manager" ? "manager" : actor.user_id, uploader: null };
        await writeFormal(teamId, files);
        return { path: rel, size: staged.size, sha256: staged.sha256 };
      });
      await changed(teamId);
      return saved;
    },

    async operateDrive(actor: Actor, teamId: string, input: { op: "mkdir" | "rename" | "move" | "delete"; path: string; to?: string; as?: string }): Promise<{ path: string }> {
      await deps.ensureAdmin(actor, teamId);
      if (input.as === "member") throw Errors.forbidden();
      const from = drivePath(input.path);
      if (!from) throw Errors.invalidRequest("路径无效");
      const dest = input.to === undefined ? "" : drivePath(input.to);
      await store.withLock(`team:${teamId}`, async () => {
        const files = await readFormal(teamId);
        const target = `teams/${teamId}/formal/${from}`;
        const current = await store.kind(target);
        if (input.op === "mkdir") {
          if (current) throw Errors.invalidRequest("路径已存在");
          await assertParentDirs(teamId, from);
          await store.ensureDir(`teams/${teamId}/formal/${from}`);
          return;
        }
        if (!current) throw Errors.notFound();
        if (input.op === "delete") {
          await store.remove(target, true);
          for (const key of Object.keys(files)) {
            if (key === from || key.startsWith(`${from}/`)) delete files[key];
          }
          await writeFormal(teamId, files);
          return;
        }
        if (!dest) throw Errors.invalidRequest("路径无效");
        if (dest === from || dest.startsWith(`${from}/`)) throw Errors.invalidRequest("路径无效");
        if (await store.kind(`teams/${teamId}/formal/${dest}`)) throw Errors.invalidRequest("路径已存在");
        await assertParentDirs(teamId, dest);
        await store.renameRel(target, `teams/${teamId}/formal/${dest}`);
        const next: Record<string, FormalSource> = {};
        for (const [key, value] of Object.entries(files)) {
          if (key === from || key.startsWith(`${from}/`)) next[`${dest}${key.slice(from.length)}`] = value;
          else next[key] = value;
        }
        await writeFormal(teamId, next);
      });
      await changed(teamId);
      return { path: input.op === "delete" ? from : dest || from };
    },

    async copyToFormal(actor: Actor, teamId: string, fileId: string, rawPath: string): Promise<{ path: string }> {
      await deps.ensureAdmin(actor, teamId);
      const rel = drivePath(rawPath);
      if (!rel) throw Errors.invalidRequest("路径无效");
      const found = await locate(fileId);
      if (!found || found.teamId !== teamId) throw Errors.notFound();
      const conv = await conversation(found.ref.conversation_id);
      if (!conv.participants.some((item) => item.kind === "manager")) throw Errors.forbidden();
      if (!found.ref.message_id && found.ref.uploader !== "manager") throw Errors.forbidden();
      await store.withLock(`team:${teamId}`, async () => {
        await assertParentDirs(teamId, rel);
        const dest = `teams/${teamId}/formal/${rel}`;
        if (await store.kind(dest)) throw Errors.invalidRequest("路径已存在");
        const body = await store.readBinary(`teams/${teamId}/${found.ref.staging_path}`);
        const tmp = `teams/${teamId}/formal/.tmp/${randomBytes(6).toString("hex")}`;
        await store.appendBinary(tmp, body);
        try {
          await store.renameRel(tmp, dest);
        } catch (err) {
          await store.remove(tmp).catch(() => undefined);
          throw err;
        }
        const files = await readFormal(teamId);
        files[rel] = { file_id: found.ref.file_id, message_id: found.ref.message_id, by: "manager", uploader: found.ref.uploader };
        await writeFormal(teamId, files);
      });
      await changed(teamId);
      return { path: rel };
    },
  };
}

export type FilesModule = ReturnType<typeof createFiles>;
