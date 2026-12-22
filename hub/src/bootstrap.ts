import { createTeam, type TeamModule } from "./team/index.js";
import { randomBytes } from "node:crypto";
import { hubId } from "./shared/ids.js";
import type { Server } from "node:http";
import { stringify } from "yaml";
import hubPackage from "../package.json" with { type: "json" };
import { createAgentLink, type AgentLink } from "./agentlink/index.js";
import { spawnAgent } from "./agentproc.js";
import { createApi } from "./api/index.js";
import { createAuth, type Auth } from "./auth/index.js";
import { createEvent, type EventModule } from "./event/index.js";
import { createFiles, type FilesModule } from "./files/index.js";
import { createMessage, type MessageModule } from "./message/index.js";
import { createPlanning, type PlanningModule } from "./planning/index.js";
import { inviteUrl } from "./shared/invite-url.js";
import { listenJsonLine, requestJsonLine } from "../../shared/jsonline.js";
import { AgentConfigSchema, HubConfigSchema, parseName, type AgentConfig, type HubConfig } from "./shared/schemas/index.js";
import { assertPodman, createSandbox, type Sandbox, type SandboxFiles } from "./sandbox/index.js";
import { createStore, type Store } from "./store/index.js";
import { createProject, type Actor, type ProjectModule } from "./project/index.js";

export interface LayoutOptions {
  publicUrl: string;
  mode: "cloud" | "edge";
  port: number;
  host: string;
  name: string;
  access_token_ttl_seconds: number;
  long_poll_wait_seconds: number;
  presence_timeout_seconds: number;
  max_upload_mb: number;
  event_ring_size: number;
  agent?: AgentConfig;
  sandboxImage?: string;
}

export function normalizePublicUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("public_url 无效");
  }
  if (url.username || url.password) throw new Error("public_url 不能带用户信息");
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("public_url 只支持 http 或 https");
  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname}`;
}

export async function writeLayout(store: Store, opts: LayoutOptions): Promise<HubConfig> {
  if (await store.exists("hub.yaml")) throw new Error("数据目录已初始化");
  const config = HubConfigSchema.parse({
    hub_version: hubPackage.version,
    hub_id: hubId(),
    name: parseName(opts.name),
    mode: opts.mode,
    public_url: normalizePublicUrl(opts.publicUrl),
    listen_host: opts.host,
    port: opts.port,
    access_token_ttl_seconds: opts.access_token_ttl_seconds,
    long_poll_wait_seconds: opts.long_poll_wait_seconds,
    presence_timeout_seconds: opts.presence_timeout_seconds,
    max_upload_mb: opts.max_upload_mb,
    event_ring_size: opts.event_ring_size,
    sandbox_image: opts.mode === "cloud" ? opts.sandboxImage : undefined,
  });
  await store.writeText("hub.yaml", stringify(config));
  await store.writeJson("users.json", { users: [] });
  await store.writeJson("tokens.json", { tokens: [] });
  await store.writeJson("codes.json", { codes: [] });
  await store.writeText("invite.key", randomBytes(32).toString("base64url"));
  if (opts.mode === "cloud") {
    if (!opts.agent) throw new Error("云侧模式需要 llm 配置");
    if (!opts.sandboxImage) throw new Error("云侧模式缺少 sandbox_image");
    await store.writeText("agent/config.yaml", stringify(AgentConfigSchema.parse(opts.agent)));
  }
  return config;
}

export async function initHub(opts: LayoutOptions & { dataRoot: string }): Promise<HubConfig> {
  const store = createStore(opts.dataRoot);
  return writeLayout(store, opts);
}

function sandboxFiles(files: FilesModule, project: ProjectModule): SandboxFiles {
  async function actor(projectId: string): Promise<Actor> {
    const row = await project.getProject(projectId);
    if (!row) throw new Error("项目不存在");
    return { user_id: row.owner_id, display_name: "owner", is_admin: true, team_id: row.team_id };
  }
  return {
    async read(projectId, agentPath) {
      const who = await actor(projectId);
      if (agentPath.startsWith("/crabteam-private/")) {
        const rel = agentPath.slice("/crabteam-private/".length);
        const slash = rel.indexOf("/");
        const conversationId = slash > 0 ? rel.slice(0, slash) : "";
        const name = slash > 0 ? rel.slice(slash + 1) : "";
        if (!conversationId.startsWith(`${projectId}.`)) throw new Error("会话不属于该项目");
        const listed = await files.list(who, conversationId, "manager");
        const found = listed.find((item) => item.name === name);
        if (!found) throw new Error("没有这个文件");
        return (await files.read(who, found.file_id, "manager")).body;
      }
      return (await files.readDrive(who, projectId, agentPath.slice("/crabteam-public/".length))).body;
    },
    async write(projectId, agentPath, body) {
      const who = await actor(projectId);
      await files.uploadDrive(who, projectId, agentPath.slice("/crabteam-public/".length), [body], "manager");
    },
  };
}

export function createServices(store: Store, opts?: {
  hubId?: string;
  now?: () => number;
  ringSize?: number;
  presenceTimeoutMs?: number;
  maxUploadBytes?: number;
  mode?: "cloud" | "edge";
  sandboxImage?: string;
}): {
  auth: Auth;
  team: TeamModule;
  project: ProjectModule;
  message: MessageModule;
  planning: PlanningModule;
  event: EventModule;
  files: FilesModule;
  agentlink: AgentLink | null;
  sandbox: Sandbox | null;
} {
  let projectRoster: () => Promise<{ project_id: string; user_ids: string[] }[]> = async () => [];
  const agentlinkRef: { current: AgentLink | null } = { current: null };
  const sandboxRef: { current: Sandbox | null } = { current: null };
  const cloud = opts?.mode === "cloud";
  const event: EventModule = createEvent({
    ringSize: opts?.ringSize ?? 1000,
    now: opts?.now,
    presenceTimeoutMs: opts?.presenceTimeoutMs,
    roster: () => projectRoster(),
    teamOwner: async userId => {
      const person = await auth.user(userId);
      if (!person?.team_id || person.is_admin) return;
      const row = await team.getTeam(person.team_id);
      return { user_id: row.owner_id, team_id: row.team_id };
    },
    onPresence: (userId, online) => {
      if (agentlinkRef.current) void agentlinkRef.current.notifyOnline(userId, online);
      else if (!online) void projectRef.resetRunning?.(userId);
    },
  });
  const projectRef: {
    resetRunning?: (userId: string) => Promise<void>;
  } = {};
  const auth = createAuth(store, {
    now: opts?.now,
    publish: (userIds, item) => event.publish(userIds, item),
    purgeTeams: (userId) => team.purgeOwned(userId),
  });
  const messageRef: { current: MessageModule | null } = { current: null };
  const project = createProject(store, {
    now: opts?.now,
    publish: (userIds, item) => event.publish(userIds, item),
    appendSystem: (conversationId, text) => {
      if (!messageRef.current) throw new Error("message 未装配");
      return messageRef.current.appendSystem(conversationId, text);
    },
    onProjectCreated: (created) => agentlinkRef.current?.notifyManagerSetup(created.project_id, created.owner_id) ?? Promise.resolve(),
    provision: cloud ? async (projectId) => {
      const sandbox = sandboxRef.current;
      if (!sandbox) throw new Error("沙箱未装配");
      await sandbox.create(projectId);
    } : undefined,
    deprovision: cloud ? async (projectId) => {
      const sandbox = sandboxRef.current;
      if (!sandbox) throw new Error("沙箱未装配");
      await sandbox.destroy(projectId);
    } : undefined,
    onMemberAdded: (projectId, ownerId) => agentlinkRef.current?.notifyEnsureAvatar(projectId, ownerId) ?? Promise.resolve(),
    onMemberRemoved: (projectId, ownerId) => agentlinkRef.current?.notifyRemoveAgent(projectId, ownerId) ?? Promise.resolve(),
    onProjectPurged: async (projectId) => {
      await agentlinkRef.current?.notifyRemoveAgent(projectId);
      message.forgetProject(projectId);
      files.forgetProject(projectId);
    },
    onAgentEnabled: (projectId, ownerId, type, enabled) => (
      agentlinkRef.current?.notifyEnabled(projectId, ownerId, type, enabled) ?? Promise.resolve()
    ),
  });
  projectRef.resetRunning = (userId) => project.resetRunningForUser(userId);
  const team: TeamModule = createTeam(store, auth, project, event);
  projectRoster = () => project.roster();
  const planningRef: { current: PlanningModule | null } = { current: null };
  const files = createFiles(store, {
    maxBytes: opts?.maxUploadBytes ?? 500 * 1024 * 1024,
    getConversation: (conversationId) => project.getConversation(conversationId),
    ensureAdmin: (actor, projectId) => project.assertAdmin(actor, projectId),
    memberIds: async (projectId) => (await project.getProject(projectId))?.members.map(m => m.user_id) ?? [],
    avatarOf: (projectId, userId) => project.avatarOf(projectId, userId),
    publish: (userIds, item) => event.publish(userIds, item),
  });
  const message = createMessage(store, {
    now: opts?.now,
    publish: (userIds, item) => event.publish(userIds, item),
    getConversation: (conversationId) => project.getConversation(conversationId),
    listConversations: (projectId) => project.listConversations(projectId),
    ensureAdmin: (actor, projectId) => project.assertAdmin(actor, projectId),
    adminOf: (projectId) => project.adminOf(projectId),
    isOnline: (userId) => event.isOnline(userId),
    avatarOf: (projectId, userId) => project.avatarOf(projectId, userId),
    claimFiles: (actor, conv, fileIds, messageId, as) => files.claim(actor, conv, fileIds, messageId, as),
    unclaimFiles: (conv, fileIds, messageId) => files.unclaim(conv, fileIds, messageId),
    submitFiles: (projectId, userId, fileIds) => planningRef.current?.submitForSender(projectId, userId, fileIds) ?? Promise.resolve(false),
    onAppended: (conv, stored) => {
      void agentlinkRef.current?.notifyAppended(conv, stored);
    },
  });
  messageRef.current = message;
  const planning = createPlanning(store, {
    now: opts?.now,
    visibleTo: project.visibleTo,
    setStatus: (projectId, status) => project.setStatus(projectId, status),
    assertAdmin: (actor, projectId) => project.assertAdmin(actor, projectId),
    getProject: (projectId) => project.getProject(projectId),
    listConversations: (projectId) => project.listConversations(projectId),
    appendSystem: (conversationId, text) => message.appendSystem(conversationId, text),
    appendPlanConfirm: (conversationId, payload) => message.appendPlanConfirm(conversationId, payload),
    publish: (userIds, item) => {
      event.publish(userIds, item);
      if (item.type === "project.changed") void agentlinkRef.current?.notifyProjectChanged(item.project_id);
    },
  });
  planningRef.current = planning;
  if (cloud) {
    if (!opts?.sandboxImage) throw new Error("云侧模式缺少 sandbox_image");
    const sandbox = createSandbox({
      hubId: opts.hubId,
      image: opts.sandboxImage,
      maxBytes: opts.maxUploadBytes,
      files: sandboxFiles(files, project),
    });
    sandboxRef.current = sandbox;
    agentlinkRef.current = createAgentLink(store, { project, event, message, planning, now: opts?.now, sandbox });
  }
  return { auth, team, project, message, planning, event, files, agentlink: agentlinkRef.current, sandbox: sandboxRef.current };
}

export function requestControl(sockPath: string, command: Record<string, unknown>): Promise<Record<string, unknown>> {
  return requestJsonLine(sockPath, command).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "对端未运行") throw new Error("hub 未运行");
    if (message === "返回无效") throw new Error("hub 返回无效");
    throw err;
  });
}

async function hubAudience(services: { auth: Auth }) {
  return services.auth.userIds();
}

async function handleControl(store: Store, services: {
  auth: Auth;
  team: TeamModule;
  project: ProjectModule;
  event: EventModule;
  agentlink: AgentLink | null;
}, command: Record<string, unknown>): Promise<Record<string, unknown>> {
  const config = () => store.readHubConfig();
  if (command.cmd === "admin.list") {
    const admins = await services.auth.listAdmins();
    return { admins: admins.map((item) => item.display_name) };
  }
  if (command.cmd === "admin.add") {
    const { code } = await services.auth.createAdmin(String(command.name ?? ""));
    return { url: inviteUrl((await config()).public_url, "admin", code) };
  }
  if (command.cmd === "admin.rename") {
    await services.auth.renameAdmin(String(command.from ?? ""), String(command.to ?? ""));
    services.event.publish(await hubAudience(services), { type: "hub.changed" });
    return { ok: true };
  }
  if (command.cmd === "admin.url") {
    const code = await services.auth.regenAdminCode(String(command.name ?? ""));
    return { url: inviteUrl((await config()).public_url, "admin", code) };
  }
  if (command.cmd === "admin.remove") {
    const name = parseName(String(command.name ?? ""));
    const found = (await services.auth.listAdmins()).find((item) => item.display_name === name);
    if (!found) throw new Error("没有这个管理员");
    const projects = await services.project.countOwned(found.user_id);
    if (command.yes !== true) throw new Error(`将删除 ${projects} 个 project，请加上 --yes`);
    await services.auth.removeAdmin(name);
    return { ok: true, projects };
  }
  if (command.cmd === "hub.rename") {
    const current = await config();
    const next = HubConfigSchema.parse({ ...current, name: parseName(String(command.name ?? "")) });
    await store.writeHubConfig(next);
    services.event.publish(await hubAudience(services), { type: "hub.changed" });
    return { name: next.name };
  }
  throw new Error("未知命令");
}

function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

export async function startHub(opts: {
  dataRoot: string;
  listenPort?: number;
  now?: () => number;
}): Promise<{ server: Server; port: number; config: HubConfig; auth: Auth; stop: () => Promise<void> }> {
  const store = createStore(opts.dataRoot);
  if (!(await store.exists("hub.yaml"))) {
    throw new Error("数据目录未初始化，请先执行 pnpm cli init 或 crabteam-hub init");
  }
  const config = await store.readHubConfig();
  if (config.mode === "cloud") {
    if (!config.sandbox_image) throw new Error("hub.yaml 缺少 sandbox_image");
    await assertPodman();
  }
  const services = createServices(store, {
    now: opts.now,
    mode: config.mode,
    hubId: config.hub_id,
    sandboxImage: config.sandbox_image,
    ringSize: config.event_ring_size,
    presenceTimeoutMs: config.presence_timeout_seconds * 1000,
    maxUploadBytes: config.max_upload_mb * 1024 * 1024,
  });
  await services.team.restore();
  await services.files.restore();
  await services.message.restore();
  await services.project.restore();
  const stopPresence = services.event.start();
  const server = createApi({ store, ...services });
  let control: Awaited<ReturnType<typeof listenJsonLine>> | undefined;
  let agentServer: Awaited<ReturnType<typeof listenJsonLine>> | undefined;
  let agentProc: { stop: () => void } | undefined;
  const stop = async () => {
    stopPresence();
    services.agentlink?.stop();
    agentProc?.stop();
    control?.close();
    agentServer?.close();
    await Promise.all([
      services.project.stop(),
      store.unlinkSocket("hub.sock"),
      store.unlinkSocket("hub-agent.sock"),
      store.unlinkSocket("agent.sock"),
    ]);
  };
  try {
    if (services.sandbox) await services.sandbox.startAll(await store.listDir("projects"));
    await store.ensureSockDir();
    await store.unlinkSocket("hub.sock");
    control = await listenJsonLine(await store.controlSocketPath(), (command) => handleControl(store, services, command));
    if (services.agentlink) {
      await store.unlinkSocket("hub-agent.sock");
      agentServer = await listenJsonLine(
        await store.hubAgentSocketPath(),
        (command) => services.agentlink!.handleFromAgent(command),
        { keep: (command) => command.cmd === "hello" },
      );
      agentProc = spawnAgent({
        dataRoot: store.root,
        sockDir: await store.sockDir(),
      });
      await services.agentlink.waitReady(15000);
    }
  } catch (err) {
    server.close();
    await stop();
    throw err;
  }
  let stopping: Promise<void> | undefined;
  const shutdown = () => {
    if (!stopping) {
      stopping = stop();
      server.close();
    }
    return stopping;
  };
  server.on("close", () => {
    stopping ??= stop();
  });
  try {
    await listen(server, config.listen_host, opts.listenPort ?? config.port);
  } catch (err) {
    await shutdown();
    throw err;
  }
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : config.port;
  return { server, port, config, auth: services.auth, stop: shutdown };
}
