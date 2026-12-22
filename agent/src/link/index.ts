import { requestJsonLine } from "../../../shared/jsonline.js";

export function createLink(hubSock: string) {
  return {
    callHub(command: Record<string, unknown>): Promise<Record<string, unknown>> {
      return requestJsonLine(hubSock, command);
    },
  };
}

export type Link = ReturnType<typeof createLink>;
