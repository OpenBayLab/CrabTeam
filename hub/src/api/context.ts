import { type TeamModule } from "../team/index.js";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { type AgentLink } from "../agentlink/index.js";
import { type Auth, type Identity } from "../auth/index.js";
import { type EventModule } from "../event/index.js";
import { type FilesModule } from "../files/index.js";
import { type MessageModule } from "../message/index.js";
import { type HubConfig } from "../shared/schemas/index.js";
import { type Store } from "../store/index.js";
import { type PlanningModule } from "../planning/index.js";
import { type ProjectModule } from "../project/index.js";

export interface ApiDeps {
  store: Store;
  auth: Auth;
  team: TeamModule;
  project: ProjectModule;
  message: MessageModule;
  planning: PlanningModule;
  event: EventModule;
  files: FilesModule;
  agentlink: AgentLink | null;
}

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  deps: ApiDeps;
  identity: Identity;
  url: URL;
  config: HubConfig;
}
