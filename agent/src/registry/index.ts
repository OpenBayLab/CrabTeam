import { randomBytes } from "node:crypto";
import path from "node:path";
import { createLock, readJsonFile, writeJsonFile } from "../io.js";

export interface AgentRow {
  agent_id: string;
  team_id: string;
  owner_id: string;
  type: "manager" | "avatar";
  enabled: boolean;
}

interface FileShape {
  agents: AgentRow[];
}

export function createRegistry(root: string) {
  const file = path.join(root, "agent", "agents.json");
  const withLock = createLock();

  async function load(): Promise<AgentRow[]> {
    return (await readJsonFile<FileShape>(file, { agents: [] })).agents.map((item) => ({
      ...item,
      enabled: Boolean(item.enabled),
    }));
  }

  async function save(agents: AgentRow[]): Promise<void> {
    await writeJsonFile(file, { agents });
  }

  return {
    async list(): Promise<AgentRow[]> {
      return withLock(load);
    },
    async get(agentId: string): Promise<AgentRow | null> {
      return withLock(async () => (await load()).find((item) => item.agent_id === agentId) ?? null);
    },
    async ensureAgent(teamId: string, ownerId: string, type: AgentRow["type"]): Promise<AgentRow> {
      return withLock(async () => {
        const agents = await load();
        const found = agents.find((item) => item.team_id === teamId && item.owner_id === ownerId);
        if (found) return found;
        const row: AgentRow = {
          agent_id: `ag_${randomBytes(8).toString("hex")}`,
          team_id: teamId,
          owner_id: ownerId,
          type,
          enabled: false,
        };
        agents.push(row);
        await save(agents);
        return row;
      });
    },
    async setEnabled(teamId: string, ownerId: string, type: AgentRow["type"], enabled: boolean): Promise<AgentRow> {
      return withLock(async () => {
        const agents = await load();
        const found = agents.find((item) => item.team_id === teamId && item.owner_id === ownerId);
        if (found) {
          found.enabled = enabled;
          await save(agents);
          return found;
        }
        const row: AgentRow = {
          agent_id: `ag_${randomBytes(8).toString("hex")}`,
          team_id: teamId,
          owner_id: ownerId,
          type,
          enabled,
        };
        agents.push(row);
        await save(agents);
        return row;
      });
    },
    async ensureManager(teamId: string, ownerId: string): Promise<AgentRow> {
      return this.ensureAgent(teamId, ownerId, "manager");
    },
    async remove(teamId: string, ownerId: string): Promise<AgentRow | null> {
      return withLock(async () => {
        const agents = await load();
        const found = agents.find((item) => item.team_id === teamId && item.owner_id === ownerId) ?? null;
        if (!found) return null;
        await save(agents.filter((item) => item.agent_id !== found.agent_id));
        return found;
      });
    },
    async removeByTeam(teamId: string): Promise<AgentRow[]> {
      return withLock(async () => {
        const agents = await load();
        const gone = agents.filter((item) => item.team_id === teamId);
        if (!gone.length) return [];
        await save(agents.filter((item) => item.team_id !== teamId));
        return gone;
      });
    },
  };
}

export type Registry = ReturnType<typeof createRegistry>;
