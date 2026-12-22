import { describe, expect, it } from "vitest";
import { allLlmFlags, parseAgentConfig } from "./index.js";

const baseInput = {
  llm_url: "https://api.openai.com/v1/",
  llm_key: "sk-test",
  llm_model: "gpt-4.1",
  llm_concurrency: "2",
};

describe("init parseAgentConfig", () => {
  it("支持从 AGENT_MAX_STEPS 解析正整数步数", () => {
    const config = parseAgentConfig({ ...baseInput, agent_max_steps: "100" });
    expect(config.max_steps).toBe(100);
    expect(config.llm_reasoning_effort).toBeUndefined();
    expect(parseAgentConfig({ ...baseInput, agent_max_steps: "100", llm_reasoning_effort: " high " }).llm_reasoning_effort).toBe("high");
    expect(config.llm_url).toBe("https://api.openai.com/v1");
    expect(parseAgentConfig({ ...baseInput, agent_max_steps: "160" }).max_steps).toBe(160);
  });

  it("缺少 AGENT_MAX_STEPS 时拒绝解析", () => {
    expect(allLlmFlags(baseInput)).toBe(false);
    expect(allLlmFlags({ ...baseInput, agent_max_steps: "100" })).toBe(true);
    expect(() => parseAgentConfig(baseInput)).toThrow("缺少 llm 参数");
  });

  it("非法 AGENT_MAX_STEPS 抛出明确校验错误", () => {
    expect(() => parseAgentConfig({ ...baseInput, agent_max_steps: "0" })).toThrow("AGENT_MAX_STEPS 必须是正整数");
    expect(() => parseAgentConfig({ ...baseInput, agent_max_steps: "-5" })).toThrow("AGENT_MAX_STEPS 必须是正整数");
    expect(() => parseAgentConfig({ ...baseInput, agent_max_steps: "abc" })).toThrow("AGENT_MAX_STEPS 必须是正整数");
  });
});
