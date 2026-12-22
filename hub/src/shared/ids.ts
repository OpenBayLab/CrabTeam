import { randomBytes, randomInt } from "node:crypto";
import type { Store } from "../store/index.js";

export const TEAM_ID = /^t_[a-z0-9]{8}$/;
export const PROJECT_ID = /^p_[a-z0-9]{8}$/;

export function hubId() {
  return `h_${Date.now().toString(36)}${randomBytes(8).toString("hex")}`;
}

// 删除资源后本地工作目录仍存在，已分配的短 ID 不能重用。
export function allocateId(store: Store, prefix: "u" | "t" | "p") {
  return store.withLock("ids", async () => {
    for (;;) {
      const id = `${prefix}_${randomInt(36 ** 8).toString(36).padStart(8, "0")}`;
      if (await store.exists(`ids/${id}`)) continue;
      await store.writeText(`ids/${id}`, "");
      return id;
    }
  });
}
