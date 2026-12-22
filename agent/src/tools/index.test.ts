import { expect, it } from "vitest";
import { systemPrompt } from "./index.js";

it.each(["manager", "avatar"] as const)("%s 只在职责范围内协调工作并回复人类私聊", role => {
  const prompt = systemPrompt(role);
  expect(prompt).toContain("禁止代做交付物");
  expect(prompt).toContain("合并 PPT");
  expect(prompt).toContain("原会话回复收尾");
  expect(prompt).toContain(role === "manager" ? "必须调用 send_message" : "必须调用 reply_message");
  expect(prompt).toContain("自称时用 🦀 替换");
  expect(prompt).toContain("我（实际显示名）");
  if (role === "manager") {
    expect(prompt).toContain("直接用 Cp 归档原件");
    expect(prompt).toContain("解析特殊格式");
    expect(prompt).toContain("每次正式计划生效或修订后");
  }
});
