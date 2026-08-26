/** Task assembly and the prose handed to parents and children. */

import { describe, expect, it } from "vitest";

import {
  REPORTING_CONTRACT,
  agentPromptText,
  assembleTask,
  buildDefaultsGuideline,
  applyChildSystemPrompt,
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

  it("still frames the role when the agent is unrestricted, minus the allowlist", () => {
    const block = buildDeviationsBlock(makeConfig({ tools: [] }));
    expect(block).toContain('‹pi-subagent role="scout"›');
    expect(block).toContain("You are running as a forked subagent.");
    expect(block).not.toContain("allowed-tools:");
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
  it("layers agent append then the forwarded parent append", () => {
    const prompt = buildIsolatedAppendPrompt(makeConfig({ appendSystemPrompt: "Agent rules." }), "Parent rules.");
    expect(prompt.indexOf("Agent rules.")).toBeLessThan(prompt.indexOf("Parent rules."));
  });

  it("leaves the reporting contract out: isolated children get it from the tool roster", () => {
    const prompt = buildIsolatedAppendPrompt(makeConfig({ appendSystemPrompt: "Agent rules." }), "Parent rules.");
    expect(prompt).not.toContain("## Reporting back");
    expect(prompt).not.toContain("`submit`");
  });

  it("is empty when the agent appends nothing and forwards nothing", () => {
    expect(buildIsolatedAppendPrompt(makeConfig({ appendSystemPrompt: "" }), "")).toBe("");
  });

  it("honours includeParentAppendSystemPrompt: false", () => {
    const prompt = buildIsolatedAppendPrompt(
      makeConfig({ appendSystemPrompt: "Agent rules.", includeParentAppendSystemPrompt: false }),
      "Parent rules.",
    );
    expect(prompt).toContain("Agent rules.");
    expect(prompt).not.toContain("Parent rules.");
  });
});

describe("applyChildSystemPrompt", () => {
  const PI = [
    "You are an expert coding assistant operating inside pi, a coding agent harness.",
    "",
    "Available tools:",
    "- read: Read a file",
    "",
    "Guidelines:",
    "- Be concise in your responses",
    "",
    "Pi documentation (read only when the user asks about pi itself):",
    "- Main documentation: /pi/README.md",
    "- Always read pi .md files completely",
    "",
    "<project_context>",
    "",
    "</project_context>",
  ].join("\n") + "\nCurrent working directory: /repo";

  it("replaces only the identity paragraph, keeping roster and guidelines", () => {
    const out = applyChildSystemPrompt(PI, { identity: "You are Scout.", piDocs: true });
    expect(out.startsWith("You are Scout.")).toBe(true);
    expect(out).not.toContain("expert coding assistant");
    expect(out).toContain("Available tools:");
    expect(out).toContain("- read: Read a file");
    expect(out).toContain("Guidelines:");
    expect(out).toContain("Current working directory: /repo");
  });

  it("drops the pi documentation block by default", () => {
    const out = applyChildSystemPrompt(PI, { identity: "You are Scout.", piDocs: false });
    expect(out).not.toContain("Pi documentation");
    expect(out).not.toContain("/pi/README.md");
    expect(out).toContain("Guidelines:");
    expect(out).toContain("<project_context>");
    expect(out).toContain("Current working directory: /repo");
  });

  it("cuts the docs block when it runs straight into the cwd line", () => {
    const tail = PI.slice(0, PI.indexOf("\n\n<project_context>")) + "\nCurrent working directory: /repo";
    const out = applyChildSystemPrompt(tail, { identity: "", piDocs: false });
    expect(out).not.toContain("Pi documentation");
    expect(out.trimEnd().endsWith("Current working directory: /repo")).toBe(true);
  });

  it("keeps pi's identity when the agent sets none", () => {
    const out = applyChildSystemPrompt(PI, { identity: "", piDocs: true });
    expect(out).toBe(PI);
  });

  it("no-ops on the docs cut when pi has no such block", () => {
    const plain = "You are pi.\n\nAvailable tools:\n- read: x";
    expect(applyChildSystemPrompt(plain, { identity: "You are Scout.", piDocs: false }))
      .toBe("You are Scout.\n\nAvailable tools:\n- read: x");
  });
});
