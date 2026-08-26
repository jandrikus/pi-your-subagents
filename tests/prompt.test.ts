/** Task assembly and the prose handed to parents and children. */

import { describe, expect, it } from "vitest";

import {
  REPORTING_CONTRACT,
  agentPromptText,
  assembleTask,
  buildDefaultsGuideline,
  buildDeviationsBlock,
  buildForkUserMessage,
  buildIsolatedAppendPrompt,
} from "../extensions/agents/prompt";
import { makeConfig } from "./helpers";

describe("assembleTask", () => {
  it("substitutes every occurrence of a placeholder", () => {
    const config = makeConfig({ taskTemplate: "{target} then {target}", parameters: [
      { name: "target", description: "t", required: true },
    ] });
    expect(assembleTask(config, { target: "./src" })).toBe("./src then ./src");
  });

  it("appends provided parameters that the template does not mention", () => {
    const task = assembleTask(makeConfig(), { target: "./src", scope: "auth", context: "next.js app" });
    expect(task).toContain("Examine: ./src");
    expect(task).toContain("Scope: auth");
    expect(task).toContain("Helpful context: next.js app");
  });

  it("drops lines holding the placeholder of an omitted parameter", () => {
    const task = assembleTask(makeConfig(), { target: "./src" });
    expect(task).toBe("Examine: ./src");
  });

  it("returns a template without placeholders unchanged", () => {
    const config = makeConfig({ taskTemplate: "Do the thing.", parameters: [] });
    expect(assembleTask(config, {})).toBe("Do the thing.");
  });
});

describe("buildDefaultsGuideline", () => {
  it("describes foreground + isolated + inherited thinking", () => {
    const line = buildDefaultsGuideline(makeConfig());
    expect(line).toContain("`scout`");
    expect(line).toContain("foreground by default");
    expect(line).toContain("isolated by default");
    expect(line).toContain("inherits the parent's thinking level");
  });

  it("describes background + fork + a fixed thinking level", () => {
    const line = buildDefaultsGuideline(makeConfig({ background: true, fork: true, thinking: "high" }));
    expect(line).toContain("background by default");
    expect(line).toContain("forks the parent conversation");
    expect(line).toContain("`high`");
  });
});

describe("fork prompts", () => {
  it("declares the allowlist in a parsable sentinel block", () => {
    const block = buildDeviationsBlock(makeConfig());
    expect(block).toContain('‹pi-subagent role="scout"›');
    expect(block).toContain("allowed-tools: read, grep");
    expect(block).toContain("‹/pi-subagent›");
  });

  it("omits the block when the agent is unrestricted", () => {
    expect(buildDeviationsBlock(makeConfig({ tools: [] }))).toBe("");
  });

  it("carries instructions, constraints, the reporting contract, and the task", () => {
    const message = buildForkUserMessage(makeConfig(), "Examine ./src");
    expect(message).toContain("You are Scout.");
    expect(message).toContain("allowed-tools: read, grep");
    expect(message).toContain("`submit(text)`");
    expect(message.trimEnd().endsWith("Task: Examine ./src")).toBe(true);
  });

  it("concatenates both prompt fields, since replace/append is moot in a fork", () => {
    const config = makeConfig({ appendSystemPrompt: "Extra rules." });
    expect(agentPromptText(config)).toBe("You are Scout.\n\nExtra rules.");
  });
});

describe("buildIsolatedAppendPrompt", () => {
  it("layers agent append, forwarded parent append, then the contract", () => {
    const prompt = buildIsolatedAppendPrompt(makeConfig({ appendSystemPrompt: "Agent rules." }), "Parent rules.");
    expect(prompt.indexOf("Agent rules.")).toBeLessThan(prompt.indexOf("Parent rules."));
    expect(prompt.indexOf("Parent rules.")).toBeLessThan(prompt.indexOf(REPORTING_CONTRACT));
  });

  it("honours includeParentAppendSystemPrompt: false", () => {
    const prompt = buildIsolatedAppendPrompt(
      makeConfig({ includeParentAppendSystemPrompt: false }),
      "Parent rules.",
    );
    expect(prompt).not.toContain("Parent rules.");
    expect(prompt).toContain("## Reporting back");
  });
});
