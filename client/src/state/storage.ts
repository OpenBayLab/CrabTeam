import fs from "node:fs/promises";
import path from "node:path";
import { failure } from "../errors.js";
import { mustAccount } from "./session.js";
import { type Account, type MemberProject, type Manager, ClientState, ClientHost } from "./types.js";

export function normalizeAccount(raw: Partial<Account>, kind: Account["kind"]): Account {
  const admin = raw || {};
  return {
    kind,
    team_id: admin.team_id ?? "",
    hub_id: String(admin.hub_id || ""),
    public_url: String(admin.public_url || ""),
    hub_name: String(admin.hub_name || ""),
    user_id: String(admin.user_id || ""),
    display_name: String(admin.display_name || ""),
    access_token: String(admin.access_token || ""),
    refresh_token: String(admin.refresh_token || ""),
    mode: admin.mode === "cloud" ? "cloud" : "edge",
  };
}

export function normalizeCards(raw: unknown, nextSeqRaw = -1) {
  const cards = (Array.isArray(raw) ? raw : []).flatMap((card) => {
    if (!card || !card.message_id || !card.conversation_id) return [];
    const seq = Number(card.seq);
    if (!Number.isInteger(seq) || seq >= 0) return [];
    return [{
      message_id: String(card.message_id),
      conversation_id: String(card.conversation_id),
      kind: String(card.kind || ""),
      created_at: String(card.created_at || ""),
      seq,
      read: Boolean(card.read),
      payload: card.payload && typeof card.payload === "object" ? card.payload : {},
    }];
  });
  let nextSeq = Number.isInteger(nextSeqRaw) && nextSeqRaw < 0 ? nextSeqRaw : -1;
  for (const card of cards) {
    if (card.seq < nextSeq) nextSeq = card.seq;
  }
  if (cards.some((card) => card.seq === nextSeq)) nextSeq -= 1;
  return { cards, next_seq: nextSeq };
}

export function normalizeProject(raw: Partial<MemberProject> & { project_id: string }, account: Account): MemberProject {
  const project = raw;
  const cli = project.cli && Array.isArray(project.cli.argv)
    ? { argv: project.cli.argv.map(String), cwd: String(project.cli.cwd || "") }
    : null;
  const local = normalizeCards(project.cards, project.next_seq);
  return {
    account,
    kind: "member",
    get hub_id() { return account.hub_id; },
    get hub_name() { return account.hub_name; },
    get user_id() { return account.user_id; },
    get mode() { return account.mode; },
    get display_name() { return account.display_name; },
    team_id: account.team_id,
    project_id: project.project_id,
    cli,
    initialized: Boolean(project.initialized),
    setup_card: Boolean(project.setup_card),
    next_seq: local.next_seq,
    cards: local.cards,
    avatar: {
      dir: String((project.avatar && project.avatar.dir) || ""),
    },
  };
}

export function normalizeManager(projectId: string, raw: Partial<Manager>): Manager {
  const item = raw || {};
  const cli = item.cli && Array.isArray(item.cli.argv)
    ? { argv: item.cli.argv.map(String), cwd: String(item.cli.cwd || "") }
    : null;
  const local = normalizeCards(item.cards, item.next_seq);
  return {
    hub_id: String(item.hub_id || ""),
    project_id: projectId,
    cli,
    dir: String(item.dir || ""),
    setup_sent: Boolean(item.setup_sent),
    last_time_wake_at: item.last_time_wake_at ? String(item.last_time_wake_at) : null,
    error: String(item.error || ""),
    next_seq: local.next_seq,
    cards: local.cards,
  };
}

type DiskState = {
  admins: Account[];
  accounts: Account[];
  projects: Pick<MemberProject, "hub_id" | "team_id" | "project_id" | "avatar" | "cli" | "cards" | "initialized" | "setup_card" | "next_seq">[];
  managers: Manager[];
};

export async function load(host: ClientHost) {
  let parsed: DiskState;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(host.dataDir, "data.json"), "utf8"));
  } catch (error) {
    if (failure(error).code === "ENOENT") return;
    throw error;
  }
  for (const admin of parsed.admins) host.connect(admin.hub_id).admin = normalizeAccount(admin, "admin");
  for (const user of parsed.accounts) host.connect(user.hub_id).accounts.push(normalizeAccount(user, "member"));
  for (const item of parsed.projects) {
    const ctx = host.connect(item.hub_id);
    ctx.projects.push(normalizeProject(item, mustAccount(ctx, item.team_id)));
  }
  for (const row of parsed.managers) {
    host.connect(row.hub_id).managers[row.project_id] = normalizeManager(row.project_id, row);
  }
}

export function serialize(host: ClientHost): DiskState {
  const hubs = [...host.hubs.values()];
  return {
    admins: hubs.flatMap(h => h.admin ? [h.admin] : []),
    accounts: hubs.flatMap(h => h.accounts),
    projects: hubs.flatMap(h => h.projects.map(p => ({
      hub_id: h.hubId, team_id: p.team_id, project_id: p.project_id, cli: p.cli, avatar: p.avatar,
      initialized: p.initialized, setup_card: p.setup_card, cards: p.cards, next_seq: p.next_seq,
    }))),
    managers: hubs.flatMap(h => Object.values(h.managers)),
  };
}

export function save({ host }: ClientState) {
  const file = path.join(host.dataDir, "data.json");
  const job = host.saving.then(async () => {
    await fs.mkdir(host.dataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(serialize(host), null, 2) + "\n", { mode: 0o600 });
      await fs.rename(tmp, file);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  });
  host.saving = job.catch(() => undefined);
  return job;
}
