import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Conversation } from "../shared/schemas/index.js";
import { FormalFileSchema } from "../shared/schemas/index.js";
import { createStore } from "../store/index.js";
import { makeTempDir, removeTempDir } from "../../tests/temp-dir.js";
import type { Actor } from "../project/index.js";
import { createFiles } from "./index.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir)));
});

const conv: Conversation = {
  conversation_id: "pr_aabbccddeeff.abcd1234",
  project_id: "pr_aabbccddeeff",
  type: "group",
  participants: [
    { kind: "member", member_id: "usr_a" },
    { kind: "member", member_id: "usr_b" },
    { kind: "manager", member_id: null },
  ],
  readonly_viewers: [],
  closed: false,
};

const admin: Actor = { user_id: "usr_a", display_name: "管理员", is_admin: true, team_id: "tm_one" };
const member: Actor = { user_id: "usr_b", display_name: "B", is_admin: false, team_id: "tm_one" };
const stranger: Actor = { user_id: "usr_c", display_name: "C", is_admin: false, team_id: "tm_one" };

function setup() {
  return makeTempDir("files-").then((dir) => {
    dirs.push(dir);
    const store = createStore(dir);
    const files = createFiles(store, {
      maxBytes: 1024,
      getConversation: async () => conv,
      ensureAdmin: async (actor) => {
        if (actor.user_id !== admin.user_id) throw Object.assign(new Error("无权操作"), { code: "forbidden" });
      },
      memberIds: async () => [admin.user_id, member.user_id],
      avatarOf: async (_projectId, userId) => userId === member.user_id ? { enabled: true, display_name: "B" } : null,
      publish: () => undefined,
    });
    return { store, files };
  });
}

describe("files", () => {
  it("流式写入 sha256 正确，绑定后不能再次绑定", async () => {
    const { store, files } = await setup();
    const body = Buffer.from("hello");
    const saved = await files.save(member, conv.conversation_id, "note.md", [body]);
    expect(saved.sha256).toBe(createHash("sha256").update(body).digest("hex"));
    expect(saved.size).toBe(body.length);
    const stored = await store.readBinary(`projects/${conv.project_id}/${saved.staging_path}`);
    expect(stored.equals(body)).toBe(true);
    const renamed = await files.save(member, conv.conversation_id, "note.md", [Buffer.from("two")]);
    expect(renamed.name).toBe("note (1).md");
    const claimed = await files.claim(member, conv, [saved.file_id], "msg_1");
    expect(claimed[0]?.message_id).toBe("msg_1");
    await expect(files.claim(member, conv, [saved.file_id], "msg_2")).rejects.toMatchObject({ message: "文件已发送" });
    const again = await store.readBinary(`projects/${conv.project_id}/${saved.staging_path}`);
    expect(again.equals(body)).toBe(true);
  });

  it("复制到正式区记录来源，越界路径和无权读取被拒绝", async () => {
    const { store, files } = await setup();
    const saved = await files.save(member, conv.conversation_id, "note.md", [Buffer.from("body")]);
    await files.claim(member, conv, [saved.file_id], "msg_1");
    await expect(files.read(stranger, saved.file_id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await files.info(member, saved.file_id)).toEqual({ name: "note.md" });
    await expect(files.uploadDrive(admin, conv.project_id, "../secret", [Buffer.from("x")])).rejects.toMatchObject({ message: "路径无效" });
    const copied = await files.copyToFormal(admin, conv.project_id, saved.file_id, "交付物/note.md");
    expect(copied.path).toBe("交付物/note.md");
    const formal = await store.readJson(`projects/${conv.project_id}/formal.json`, FormalFileSchema);
    expect(formal.files["交付物/note.md"]).toMatchObject({
      file_id: saved.file_id,
      message_id: "msg_1",
      by: "manager",
      uploader: member.user_id,
    });
    expect((await store.readBinary(`projects/${conv.project_id}/formal/交付物/note.md`)).toString()).toBe("body");
    expect((await store.readBinary(`projects/${conv.project_id}/${saved.staging_path}`)).toString()).toBe("body");
  });

  it("支持含百分号文件名，拒绝空白名、文件充当父目录、跨项目探测及未发送暂存文件越权读取", async () => {
    const { store, files } = await setup();
    const pct = await files.save(member, conv.conversation_id, "accuracy_95%.csv", [Buffer.from("95%")]);
    expect(pct.name).toBe("accuracy_95%.csv");
    await expect(files.save(member, conv.conversation_id, "   ", [Buffer.from("x")])).rejects.toMatchObject({ message: "文件名无效" });
    await expect(files.read(admin, pct.file_id, "manager")).rejects.toMatchObject({ code: "forbidden" });
    await expect(files.copyToFormal(admin, conv.project_id, pct.file_id, "unsent.csv")).rejects.toMatchObject({ code: "forbidden" });
    await files.claim(member, conv, [pct.file_id], "msg_pct");
    await expect(files.read(member, pct.file_id, undefined, "pr_ffffffffffff")).rejects.toMatchObject({ code: "not_found" });

    await files.uploadDrive(admin, conv.project_id, "leaf.txt", [Buffer.from("leaf")], "manager");
    await expect(files.uploadDrive(admin, conv.project_id, "leaf.txt/sub.txt", [Buffer.from("x")], "manager")).rejects.toMatchObject({
      message: "父路径不是目录",
    });
    await expect(files.operateDrive(admin, conv.project_id, { op: "mkdir", path: "leaf.txt/dir" })).rejects.toMatchObject({
      message: "父路径不是目录",
    });
    await expect(files.copyToFormal(admin, conv.project_id, pct.file_id, "leaf.txt/copy.csv")).rejects.toMatchObject({
      message: "父路径不是目录",
    });
    expect(await store.listDir(`projects/${conv.project_id}/formal/.tmp`)).toEqual([]);
  });
});
