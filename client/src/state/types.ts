import type { ChildProcess } from "node:child_process";
import type http from "node:http";

import type { LocalCard, Snapshot, Team, Wire, WakeItem } from "./protocol.js";
export type { Wire } from "./protocol.js";

export type MemberRuntime = {
  seqs: Record<string, number>;
  synced: boolean;
  snapshot: Snapshot | null;
  avatarStatus: string;
  avatarError: string;
  nextWakeAt: string;
  startedMs?: number;
};

export type Run = { stop: boolean };
export type Connection = { run: Run; hubStatus: string };
export type AdminRuntime = Connection & {
  cursor: string; synced: boolean; attempt: number; snapshots: Map<string, Snapshot>;
  needCatchup: boolean; syncEpoch: number; syncJob?: Promise<void>; agentStatus: Map<string, Wire>;
};
export type Account = {
  kind: "admin" | "member"; team_id: string; hub_id: string; user_id: string;
  hub_name: string; public_url: string; display_name: string; mode: "edge" | "cloud";
  access_token: string; refresh_token: string; relogin?: boolean;
};
export type CardHolder = { project_id: string; cards: LocalCard[]; next_seq: number };
type LocalAgent = CardHolder & { hub_id: string; cli: { argv: string[]; cwd: string } | null };
export type MemberProject = LocalAgent & Pick<Account, "team_id" | "user_id" | "mode" | "hub_name" | "display_name"> & {
  kind: "member"; account: Account; initialized: boolean; setup_card: boolean; avatar: { dir: string };
};
export type Credential = Account | MemberProject;
export type Manager = LocalAgent & { dir: string; setup_sent: boolean; error: string; last_time_wake_at: string | null };
export type ManagerSlot = {
  extra: WakeItem[]; busy: boolean; dirty: boolean; overview: Wire | null; status: string; failedKey: string;
  stopped: boolean; retrying: boolean; startedMs?: number; job?: Promise<void>;
};
export type PathOptions = { platform?: string; home?: string; scriptDir?: string; dataDir?: string; env?: NodeJS.ProcessEnv };
export type RequestOptions = {
  path: string; method?: string; headers?: Record<string, string>; baseUrl?: string; anonymous?: boolean;
  timeoutMs?: number; body?: unknown; signal?: AbortSignal; buffer?: Blob | Buffer; stream?: http.IncomingMessage;
};
export type Location = { root: string; rel: string };
export interface Driver {
  stat(rel: string): Promise<{kind: string} | null>;
  list(rel: string): Promise<{kind: string; name: string}[]>;
  read(rel: string): Promise<Buffer>;
  write(rel: string, buf: Buffer, opts?: {overwrite: boolean}): Promise<unknown>;
  mkdir(rel: string): Promise<unknown>;
  move(src: string, dst: string): Promise<unknown>;
  remove(rel: string): Promise<unknown>;
  attachment?(rel: string): Promise<Blob>;
  fileId?(rel: string): Promise<string>;
  copyFromStaging?(id: string, rel: string): Promise<unknown>;
}

export function adminRuntime(): AdminRuntime {
  return {
    hubStatus: "connecting", cursor: "", synced: false, attempt: 0, run: { stop: false },
    snapshots: new Map(), needCatchup: true, syncEpoch: 0, agentStatus: new Map(),
  };
}

export class ClientState {
  admin: Account | null = null;
  accounts: Account[] = [];
  projects: MemberProject[] = [];
  managers: Record<string, Manager> = {};
  directories = new Map<string, Team & {hub_id: string}>();
  accountRuntime = new Map<string, Connection>();
  adminRuntime: AdminRuntime = adminRuntime();
  runtime = new Map<string, MemberRuntime>();
  wakes = new Map<string, {items: Wire[]; checkBriefs: boolean; busy: boolean}>();
  managerSlots = new Map<string, ManagerSlot>();
  refreshing = new Map<string, Promise<void>>();
  dropping = new Map<string, Promise<void>>();
  droppingAdmin?: Promise<void>;
  armTimer: NodeJS.Timeout | null = null;
  get ownedTeamIds() {
    return [...this.directories].filter(([, team]) => team.role === "admin").map(([id]) => id);
  }
  get credentials() { return this.admin ? [this.admin, ...this.accounts] : this.accounts; }
  constructor(readonly host: ClientHost, readonly hubId: string) {}
  get dataDir() { return this.host.dataDir; }
  get listenPort() { return this.host.listenPort; }
}

export class ClientHost {
  readonly hubs = new Map<string, ClientState>();
  saving = Promise.resolve();
  shuttingDown = false;
  streams = new Set<http.ServerResponse>();
  children = new Set<ChildProcess>();
  constructor(readonly listenPort: number, readonly dataDir: string) {}

  connect(hubId: string) {
    if (!/^h_[a-z0-9]+$/.test(hubId)) throw new Error("Hub ID 无效");
    let hub = this.hubs.get(hubId);
    if (!hub) {
      hub = new ClientState(this, hubId);
      this.hubs.set(hubId, hub);
    }
    return hub;
  }
}
