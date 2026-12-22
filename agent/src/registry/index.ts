import { randomBytes } from "node:crypto";
import path from "node:path";
import { createLock, readJsonFile, writeJsonFile } from "../io.js";

export interface AgentRow {
  agent_id: string;
  project_id: string;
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
    async ensureAgent(projectId: string, ownerId: string, type: AgentRow["type"]): Promise<AgentRow> {
      return withLock(async () => {
        const agents = await load();
        const found = agents.find((item) => item.project_id === projectId && item.owner_id === ownerId);
        if (found) return found;
        const row: AgentRow = {
          agent_id: `ag_${randomBytes(8).toString("hex")}`,
          project_id: projectId,
          owner_id: ownerId,
          type,
          enabled: false,
        };
        agents.push(row);
        await save(agents);
        return row;
      });
    },
    async setEnabled(projectId: string, ownerId: string, type: AgentRow["type"], enabled: boolean): Promise<AgentRow> {
      return withLock(async () => {
        const agents = await load();
        const found = agents.find((item) => item.project_id === projectId && item.owner_id === ownerId);
        if (found) {
          found.enabled = enabled;
          await save(agents);
          return found;
        }
        const row: AgentRow = {
          agent_id: `ag_${randomBytes(8).toString("hex")}`,
          project_id: projectId,
          owner_id: ownerId,
          type,
          enabled,
        };
        agents.push(row);
        await save(agents);
        return row;
      });
    },
    async ensureManager(projectId: string, ownerId: string): Promise<AgentRow> {
      return this.ensureAgent(projectId, ownerId, "manager");
    },
    async remove(projectId: string, ownerId: string): Promise<AgentRow | null> {
      return withLock(async () => {
        const agents = await load();
        const found = agents.find((item) => item.project_id === projectId && item.owner_id === ownerId) ?? null;
        if (!found) return null;
        await save(agents.filter((item) => item.agent_id !== found.agent_id));
        return found;
      });
    },
    async removeByProject(projectId: string): Promise<AgentRow[]> {
      return withLock(async () => {
        const agents = await load();
        const gone = agents.filter((item) => item.project_id === projectId);
        if (!gone.length) return [];
        await save(agents.filter((item) => item.project_id !== projectId));
        return gone;
      });
    },
  };
}

export type Registry = ReturnType<typeof createRegistry>;
