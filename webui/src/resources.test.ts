import { afterEach, expect, it, vi } from "vitest";
import { conversationPath, resourceKey } from "./resources";
import { loadMessagesSince } from "./api";

afterEach(() => { vi.unstubAllGlobals(); });

it("即使短 ID 完全相同，也不能混用不同 Hub 的会话", () => {
  const project = resourceKey("h_a", "p_12345678");
  const id = "p_12345678.abcdef12";
  expect(conversationPath(project, resourceKey("h_a", id))).toBe(`/ui/hubs/h_a/conversations/${id}`);
  expect(() => conversationPath(project, resourceKey("h_b", id))).toThrow();
  expect(() => conversationPath(project, resourceKey("h_a", "p_00000000.abcdef12"))).toThrow();
});

it("只补拉新消息，并替换本地负序号卡片", async () => {
  const fetcher = vi.fn(async () => Response.json({ messages: [
    { seq: 2, text: "reply", created_at: "2026-12-01 12:02:00" },
    { seq: -1, text: "updated", created_at: "2026-12-01 12:01:00" },
  ] }));
  vi.stubGlobal("fetch", fetcher);
  const result = await loadMessagesSince("h_a/p_12345678", "h_a/p_12345678.abcdef12", [
    { seq: 1, text: "hello", created_at: "2026-12-01 12:00:00" }, { seq: -1, text: "old" },
  ]);
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining("project_id=p_12345678&since_seq=1"), expect.anything());
  expect(result.map(m => m.text)).toEqual(["hello", "updated", "reply"]);
});
