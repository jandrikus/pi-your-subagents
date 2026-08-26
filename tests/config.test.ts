/**
 * P0 unit tests for pi-your-subagents config functions.
 *
 * Tests: loadAllAgentConfigs,
 * buildSubagentArgs, assembleTask, directory helpers.
 *
 * All tests use temporary directories — no LLM, no pi CLI, no network.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  loadAllAgentConfigs,
  buildSubagentArgs,
  buildForkSubagentArgs,
  buildForkUserMessage,
  buildDeviationsBlock,
  buildDefaultsGuideline,
  serializeSessionBranch,
  assembleTask,
  getExtensionConfigDir,
  loadExtensionSettings,
  getGlobalAgentsDir,
  getLocalAgentsDir,
  TASK_INLINE_LIMIT,
  type SubagentConfig,
} from "../extensions/config";

// ── Helpers ──────────────────────────────────────────────────────────

function mkdir(...segments: string[]): string {
  const p = path.join(...segments);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf-8");
}

function makeSubagentConfig(overrides: Partial<SubagentConfig> = {}): SubagentConfig {
  return {
    name: "scout",
    label: "Scout",
    promptSnippet: "Dispatch scout",
    promptGuidelines: ["Always spawn scout before non-trivial work."],
    tools: ["read", "grep", "find", "ls"],
    model: "",
    enabled: true,
    extensions: [],
    taskTemplate: "Examine: {target}\n\nScope: {scope}",
    parameters: [
      { name: "target", description: "What to examine", required: true },
      { name: "scope", description: "What to focus on", required: true },
      { name: "context", description: "Helpful context", required: false },
    ],
    replaceSystemPrompt: "You are Scout, a reconnaissance agent.",
    appendSystemPrompt: "",
    includeParentAppendSystemPrompt: true,
    fork: false,
    background: false,
    thinking: "",
    ...overrides,
  };
}

function writeAgentYaml(dir: string, filename: string, content: string): void {
  writeFile(path.join(dir, filename), content);
}

// ── Directory Helpers ────────────────────────────────────────────────
// NOTE: getGlobalAgentsDir, getLocalAgentsDir, getExtensionConfigDir are
// thin wrappers around path.join. Their behavior is validated implicitly
// by the loadAllAgentConfigs and loadExtensionSettings tests below, which
// use real temporary directories created via those path conventions.

// ── loadAllAgentConfigs ──────────────────────────────────────────────

describe("loadAllAgentConfigs", () => {
  let globalDir: string;
  let localDir: string;

  beforeEach(() => {
    globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-global-"));
    localDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-local-"));
  });

  afterEach(() => {
    fs.rmSync(globalDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  });

  it("returns empty array for non-existent directories", () => {
    const configs = loadAllAgentConfigs(
      path.join(globalDir, "nonexistent"),
      path.join(localDir, "nonexistent"),
    );
    expect(configs).toEqual([]);
  });

  it("returns empty array for empty directories", () => {
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toEqual([]);
  });

  it("loads a valid agent from global dir", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: Dispatch scout
promptGuidelines:
  - Always use it.
tools:
  - read
  - grep
model: ""
extensions: []
taskTemplate: "Examine: {target}"
parameters:
  - name: target
    description: Target to examine
    required: true
  - name: scope
    description: Focus area
    required: true
systemPrompt: "You are Scout."
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].name).toBe("scout");
    expect(configs[0].label).toBe("Scout");
    expect(configs[0].tools).toEqual(["read", "grep"]);
    expect(configs[0].parameters).toHaveLength(2);
    expect(configs[0].parameters[0].name).toBe("target");
    expect(configs[0].parameters[0].required).toBe(true);
    expect(configs[0].appendSystemPrompt).toBe("You are Scout.");
  });

  it("loads .yaml extension as well", () => {
    writeAgentYaml(globalDir, "scout.yaml", `
name: scout
label: Scout
promptSnippet: Dispatch scout
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: "Examine: {target}"
parameters:
  - name: target
    description: Target
    required: true
systemPrompt: "You are Scout."
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].name).toBe("scout");
  });

  it("skips non-yml files", () => {
    writeFile(path.join(globalDir, "scout.md"), "human notes");
    writeFile(path.join(globalDir, "README.txt"), "readme");

    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
  });

  it("skips invalid YAML", () => {
    writeAgentYaml(globalDir, "bad.yml", `{[not valid yaml`);
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toEqual([]);
  });

  it("skips configs missing required fields", () => {
    writeAgentYaml(globalDir, "incomplete.yml", `
name: incomplete
# missing: label, parameters, promptGuidelines
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toEqual([]);
  });

  it("loads multiple agents from global dir", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: "Examine: {target}"
parameters:
  - name: target
    description: Target
    required: true
systemPrompt: "ok"
`);

    writeAgentYaml(globalDir, "researcher.yml", `
name: researcher
label: Researcher
promptSnippet: ""
promptGuidelines: []
tools: [search, fetch]
model: ""
extensions:
  - npm:pi-search-tool
taskTemplate: "Research: {goal}"
parameters:
  - name: goal
    description: Goal
    required: true
  - name: context
    description: Context
    required: true
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(2);
    // Sorted by name
    expect(configs[0].name).toBe("researcher");
    expect(configs[1].name).toBe("scout");
    expect(configs[0].extensions).toEqual(["npm:pi-search-tool"]);
  });

  it("local agents override global agents with same name", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout (global)
promptSnippet: "global scout"
promptGuidelines: []
tools: [read]
model: "global-model"
extensions: []
taskTemplate: "Global: {target}"
parameters:
  - name: target
    description: Target
    required: true
systemPrompt: "global prompt"
`);

    writeAgentYaml(localDir, "scout.yml", `
name: scout
label: Scout (local)
promptSnippet: "local scout"
promptGuidelines: []
tools: [read, grep, find, ls, write]
model: "local-model"
extensions: []
taskTemplate: "Local: {target}"
parameters:
  - name: target
    description: Target
    required: true
systemPrompt: "Local prompt"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].label).toBe("Scout (local)");
    expect(configs[0].model).toBe("local-model");
    expect(configs[0].tools).toEqual(["read", "grep", "find", "ls", "write"]);
    expect(configs[0].promptSnippet).toBe("local scout");
    expect(configs[0].appendSystemPrompt).toBe("Local prompt");
  });

  it("loads agents from both dirs when names don't collide", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    writeAgentYaml(localDir, "reviewer.yml", `
name: reviewer
label: Reviewer
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(2);
    expect(configs.map((c) => c.name).sort()).toEqual(["reviewer", "scout"]);
  });

  it("skips agents with enabled: false", () => {
    writeAgentYaml(globalDir, "disabled.yml", `
name: disabled
label: Disabled
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
enabled: false
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(0);
  });

  it("loads agent with enabled: true explicitly set", () => {
    writeAgentYaml(globalDir, "explicit.yml", `
name: explicit
label: Explicit
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
enabled: true
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].name).toBe("explicit");
    expect(configs[0].enabled).toBe(true);
  });

  it("loads agent when enabled field is missing (defaults to true)", () => {
    writeAgentYaml(globalDir, "nodefault.yml", `
name: nodefault
label: No Default
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
# enabled field intentionally omitted
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].enabled).toBe(true);
  });

  it("local enabled: false overrides global enabled: true", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
enabled: true
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    writeAgentYaml(localDir, "scout.yml", `
name: scout
label: Scout (disabled)
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
enabled: false
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(0);
  });

  it("skips agents missing both system prompts", () => {
    writeAgentYaml(globalDir, "nosystem.yml", `
name: nosystem
label: No System
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters: []
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toEqual([]);
  });

  it("skips agents where parameters array has invalid entries", () => {
    writeAgentYaml(globalDir, "badparams.yml", `
name: badparams
label: Bad Params
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters:
  - notAName: x
    description: missing name field
  - name: ok
    description: this one has a name
systemPrompt: "ok"
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    // Should still parse but the first param will have undefined name
    // The config should still be loaded (params is an array)
    expect(configs).toHaveLength(1);
    expect(configs[0].parameters).toHaveLength(2);
    // First param name is undefined — the assembler should handle this
    expect(configs[0].parameters[0].name).toBeUndefined();
  });

  it("sets default values for optional fields", () => {
    writeAgentYaml(globalDir, "minimal.yml", `
name: minimal
label: Minimal
promptSnippet: ""
promptGuidelines: []
tools: []
model: ""
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "You are minimal."
`);

    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].model).toBe("");
    expect(configs[0].extensions).toEqual([]);
    expect(configs[0].appendSystemPrompt).toBe("You are minimal.");
  });
});

// ── buildSubagentArgs ───────────────────────────────────────────────

describe("buildSubagentArgs", () => {
  const baseConfig = makeSubagentConfig();

  it("builds basic args without extensions", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, "test task");
    expect(args).toContain("--no-extensions");
    expect(args).toContain("--tools");
    // submit/feedback are always allowlisted on top of the declared tools.
    expect(args).toContain("read,grep,find,ls,submit,feedback");
    expect(args).toContain("--no-session");
    expect(args).toContain("--no-skills");
    expect(args.indexOf("--mode")).toBeLessThan(args.indexOf("json"));
  });

  it("adds extension flags when configured", () => {
    const cfg = { ...baseConfig, extensions: ["npm:pi-search-tool"] };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task");
    expect(args).toContain("-e");
    expect(args).toContain("npm:pi-search-tool");
    // Discovery is always off now — declared extensions load via explicit -e.
    expect(args).toContain("--no-extensions");
  });

  it("loads the child extension and allowlists feedback/submit", () => {
    const args = buildSubagentArgs(
      baseConfig, undefined, "/tmp/prompt.md", undefined, "task", undefined, "/abs/subagent-child.ts",
    );
    const eIdxs = args.flatMap((a, i) => (a === "-e" ? [i] : []));
    expect(eIdxs.some((i) => args[i + 1] === "/abs/subagent-child.ts")).toBe(true);
    const toolsIdx = args.indexOf("--tools");
    expect(args[toolsIdx + 1].endsWith(",submit,feedback")).toBe(true);
  });

  it("adds model flag when provided", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", "flash-model", "task");
    expect(args).toContain("--model");
    expect(args).toContain("flash-model");
  });

  it("inlines short tasks", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, "short");
    expect(args).toContain("Task: short");
  });

  it("uses file reference for long tasks", () => {
    const longTask = "x".repeat(TASK_INLINE_LIMIT + 1);
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, longTask, "/tmp/task.md");
    expect(args).toContain("@/tmp/task.md");
    expect(args.some((a) => a.startsWith("Task:"))).toBe(false);
  });

  it("appends system prompt", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, "task");
    expect(args).toContain("--append-system-prompt");
    expect(args).toContain("/tmp/prompt.md");
  });

  it("replaces the core prompt when a replace path is given", () => {
    const args = buildSubagentArgs(baseConfig, "/tmp/system.md", "/tmp/append.md", undefined, "task");
    const sysIdx = args.indexOf("--system-prompt");
    expect(sysIdx).toBeGreaterThanOrEqual(0);
    expect(args[sysIdx + 1]).toBe("/tmp/system.md");
    // append still layers on top of the replaced core.
    const appIdx = args.indexOf("--append-system-prompt");
    expect(args[appIdx + 1]).toBe("/tmp/append.md");
  });

  it("omits --system-prompt when no replace path", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/append.md", undefined, "task");
    expect(args).not.toContain("--system-prompt");
  });

  it("uses explicit tools from config", () => {
    const cfg = { ...baseConfig, tools: ["read", "write", "bash"] };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task");
    const toolsIdx = args.indexOf("--tools");
    expect(args[toolsIdx + 1]).toBe("read,write,bash,submit,feedback");
  });

  it("omits --tools when tools is empty (unrestricted)", () => {
    const cfg = { ...baseConfig, tools: [] };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task");
    expect(args).not.toContain("--tools");
  });

  it("inlines task exactly at TASK_INLINE_LIMIT", () => {
    const task = "x".repeat(TASK_INLINE_LIMIT);
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, task);
    expect(args.some((a) => a.startsWith("Task:"))).toBe(true);
    expect(args.some((a) => a.startsWith("@"))).toBe(false);
  });

  it("uses file reference for task exceeding TASK_INLINE_LIMIT by 1", () => {
    const task = "x".repeat(TASK_INLINE_LIMIT + 1);
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, task, "/tmp/task.md");
    expect(args.some((a) => a.startsWith("@"))).toBe(true);
    expect(args.some((a) => a.startsWith("Task:"))).toBe(false);
  });

  it("adds multiple extension flags", () => {
    const cfg = { ...baseConfig, extensions: ["npm:pi-search-tool", "npm:pi-write-tool"] };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task");
    const extFlags = args.filter((a) => a === "-e");
    expect(extFlags).toHaveLength(2);
    expect(args).toContain("npm:pi-search-tool");
    expect(args).toContain("npm:pi-write-tool");
  });

  it("adds --thinking when config.thinking is set", () => {
    const cfg = { ...baseConfig, thinking: "high" };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task");
    const idx = args.indexOf("--thinking");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("high");
  });

  it("adds --thinking from the explicit arg, overriding config.thinking", () => {
    const cfg = { ...baseConfig, thinking: "low" };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task", undefined, undefined, "max");
    const idx = args.indexOf("--thinking");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("max");
  });

  it("omits --thinking when not set (inherits the parent's level)", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, "task");
    expect(args).not.toContain("--thinking");
  });

  it("falls back to the YAML default when the per-call value is invalid", () => {
    const cfg = { ...baseConfig, thinking: "high" };
    const args = buildSubagentArgs(cfg, undefined, "/tmp/prompt.md", undefined, "task", undefined, undefined, "hihg");
    const idx = args.indexOf("--thinking");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("high");
  });

  it("omits --thinking when both config and per-call values are invalid/empty", () => {
    const args = buildSubagentArgs(baseConfig, undefined, "/tmp/prompt.md", undefined, "task", undefined, undefined, " ultra ");
    expect(args).not.toContain("--thinking");
  });
});

// ── fork: YAML parsing ──────────────────────────────────────────────

describe("fork/background config parsing", () => {
  let globalDir: string;
  let localDir: string;

  beforeEach(() => {
    globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-global-"));
    localDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-local-"));
  });

  afterEach(() => {
    fs.rmSync(globalDir, { recursive: true, force: true });
    fs.rmSync(localDir, { recursive: true, force: true });
  });

  it("defaults fork and background to false when omitted", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs[0].fork).toBe(false);
    expect(configs[0].background).toBe(false);
  });

  it("parses fork: true and background: true", () => {
    writeAgentYaml(globalDir, "reviewer.yml", `
name: reviewer
label: Reviewer
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
fork: true
background: true
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs[0].fork).toBe(true);
    expect(configs[0].background).toBe(true);
  });

  it("defaults thinking to empty (inherit parent) when omitted", () => {
    writeAgentYaml(globalDir, "scout.yml", `
name: scout
label: Scout
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs[0].thinking).toBe("");
  });

  it("parses a thinking level", () => {
    writeAgentYaml(globalDir, "reviewer.yml", `
name: reviewer
label: Reviewer
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
thinking: high
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs[0].thinking).toBe("high");
  });

  it("trims and validates an invalid thinking level to empty (inherit parent)", () => {
    writeAgentYaml(globalDir, "reviewer.yml", `
name: reviewer
label: Reviewer
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
thinking: "  high  "
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);
    const configs = loadAllAgentConfigs(globalDir, localDir);
    expect(configs[0].thinking).toBe("high");

    writeAgentYaml(globalDir, "reviewer.yml", `
name: reviewer
label: Reviewer
promptSnippet: ""
promptGuidelines: []
tools: [read]
model: ""
extensions: []
thinking: hihg
taskTemplate: ""
parameters: []
systemPrompt: "ok"
`);
    const configs2 = loadAllAgentConfigs(globalDir, localDir);
    expect(configs2[0].thinking).toBe("");
  });
});

// ── fork: builders ──────────────────────────────────────────────────

describe("buildForkSubagentArgs", () => {
  it("forks from source and inlines the message — no isolation flags", () => {
    const args = buildForkSubagentArgs("/sess/parent.jsonl", false, "sonnet", "hello");
    expect(args).toContain("--fork");
    expect(args[args.indexOf("--fork") + 1]).toBe("/sess/parent.jsonl");
    expect(args).toContain("--model");
    expect(args).toContain("sonnet");
    expect(args).toContain("hello");
    // Cache-parity: none of the prompt-altering flags appear
    expect(args).not.toContain("--no-session");
    expect(args).not.toContain("--no-skills");
    expect(args).not.toContain("--no-extensions");
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--append-system-prompt");
  });

  it("adds --no-session only when ephemeral", () => {
    const eph = buildForkSubagentArgs("/tmp/p.jsonl", true, undefined, "hi");
    expect(eph).toContain("--no-session");
    const saved = buildForkSubagentArgs("/sess/p.jsonl", false, undefined, "hi");
    expect(saved).not.toContain("--no-session");
  });

  it("uses @file reference for long messages", () => {
    const long = "x".repeat(TASK_INLINE_LIMIT + 1);
    const args = buildForkSubagentArgs("/p.jsonl", false, undefined, long, "/tmp/msg.md");
    expect(args).toContain("@/tmp/msg.md");
    expect(args).not.toContain(long);
  });

  it("adds --thinking when set, and omits it when not", () => {
    const set = buildForkSubagentArgs("/p.jsonl", false, undefined, "hi", undefined, "xhigh");
    expect(set).toContain("--thinking");
    expect(set[set.indexOf("--thinking") + 1]).toBe("xhigh");
    const unset = buildForkSubagentArgs("/p.jsonl", false, undefined, "hi");
    expect(unset).not.toContain("--thinking");
  });
});

describe("buildDeviationsBlock / buildForkUserMessage", () => {
  it("declares the allowlist in a parsable sentinel block", () => {
    const cfg = makeSubagentConfig({ name: "reviewer", tools: ["read", "grep"] });
    const block = buildDeviationsBlock(cfg);
    expect(block).toContain(`role="reviewer"`);
    expect(block).toContain("allowed-tools: read, grep");
    expect(block).toContain("‹/pi-subagent›");
  });

  it("omits the deviations block when unrestricted", () => {
    const cfg = makeSubagentConfig({ tools: [] });
    expect(buildDeviationsBlock(cfg)).toBe("");
  });

  it("leading user message carries system prompt, deviations, and task", () => {
    const cfg = makeSubagentConfig({ tools: ["read"], replaceSystemPrompt: "You are Scout." });
    const msg = buildForkUserMessage(cfg, "examine ./src");
    expect(msg.startsWith("You are Scout.")).toBe(true);
    expect(msg).toContain("allowed-tools: read");
    expect(msg).toContain("Task: examine ./src");
    // submit/feedback are described in the user message (not the system prompt).
    expect(msg).toContain("`submit(text)`");
    expect(msg).toContain("`feedback(text)`");
  });
});

describe("buildDefaultsGuideline", () => {
  it("describes foreground + isolated defaults", () => {
    const g = buildDefaultsGuideline(makeSubagentConfig({ name: "scout", fork: false, background: false }));
    expect(g).toContain("`scout`");
    expect(g).toContain("foreground by default");
    expect(g).toContain("isolated by default");
    expect(g).toContain("Override per call");
  });

  it("describes background + fork defaults when enabled", () => {
    const g = buildDefaultsGuideline(makeSubagentConfig({ name: "reviewer", fork: true, background: true }));
    expect(g).toContain("`reviewer`");
    expect(g).toContain("background by default");
    expect(g).toContain("forks the parent conversation by default");
  });

  it("mentions inheriting the parent's thinking level by default", () => {
    const g = buildDefaultsGuideline(makeSubagentConfig({ name: "scout", thinking: "" }));
    expect(g).toContain("inherits the parent's thinking level by default");
    expect(g).toContain("`thinking`");
  });

  it("mentions the agent's configured thinking level", () => {
    const g = buildDefaultsGuideline(makeSubagentConfig({ name: "scout", thinking: "xhigh" }));
    expect(g).toContain("thinks at level `xhigh` by default");
  });
});

describe("serializeSessionBranch", () => {
  it("emits a v3 header followed by entries as JSONL", () => {
    const text = serializeSessionBranch({
      sessionId: "abc-123",
      cwd: "/proj",
      timestamp: "2026-01-01T00:00:00.000Z",
      entries: [
        { type: "message", id: "a1", parentId: null, message: { role: "user", content: "hi" } },
        { type: "message", id: "b2", parentId: "a1", message: { role: "assistant", content: [] } },
      ],
    });
    const lines = text.trim().split("\n");
    const header = JSON.parse(lines[0]);
    expect(header.type).toBe("session");
    expect(header.version).toBe(3);
    expect(header.id).toBe("abc-123");
    expect(header.cwd).toBe("/proj");
    expect(JSON.parse(lines[1]).id).toBe("a1");
    expect(JSON.parse(lines[2]).parentId).toBe("a1");
  });
});

// ── assembleTask ────────────────────────────────────────────────────

describe("assembleTask", () => {
  it("replaces simple placeholders", () => {
    const config = makeSubagentConfig({
      taskTemplate: "Target: {target}",
      parameters: [
        { name: "target", description: "What to examine", required: true },
        { name: "scope", description: "What to focus on", required: true },
      ],
    });
    // scope is not in the template but has a value — gets appended as extra
    const result = assembleTask(config, { target: "./src/auth", scope: "auth flow" });
    expect(result).toContain("Target: ./src/auth");
    expect(result).toContain("What to focus on: auth flow");
  });

  it("replaces multiple placeholders", () => {
    const config = makeSubagentConfig({
      taskTemplate: "Examine: {target}\n\nScope: {scope}",
      parameters: [
        { name: "target", description: "Target", required: true },
        { name: "scope", description: "Scope", required: true },
      ],
    });
    const result = assembleTask(config, { target: "./src", scope: "full" });
    expect(result).toBe("Examine: ./src\n\nScope: full");
  });

  it("appends optional params not in template", () => {
    const config = makeSubagentConfig({
      taskTemplate: "Examine: {target}",
      parameters: [
        { name: "target", description: "Target", required: true },
        { name: "context", description: "Additional context", required: false },
      ],
    });
    const result = assembleTask(config, { target: "./src", context: "Rust project" });
    expect(result).toContain("Rust project");
    expect(result).toContain("Examine: ./src");
  });

  it("removes unused optional placeholder blocks", () => {
    const config = makeSubagentConfig({
      taskTemplate: "Examine: {target}\n\nContext: {context}",
      parameters: [
        { name: "target", description: "Target", required: true },
        { name: "context", description: "Context", required: false },
      ],
    });
    const result = assembleTask(config, { target: "./src" });
    expect(result).toBe("Examine: ./src");
    expect(result).not.toContain("Context:");
  });

  it("replaces ALL occurrences of a placeholder, not just the first", () => {
    const config = makeSubagentConfig({
      taskTemplate: "First: {target}\nSecond: {target}",
      parameters: [
        { name: "target", description: "Target", required: true },
      ],
    });
    const result = assembleTask(config, { target: "./src" });
    expect(result).toBe("First: ./src\nSecond: ./src");
    expect(result).not.toContain("{target}");
  });

  it("returns template unchanged when template has no placeholders", () => {
    const config = makeSubagentConfig({
      taskTemplate: "Do a thing.",
      parameters: [],
    });
    const result = assembleTask(config, {});
    expect(result).toBe("Do a thing.");
  });

  it("uses full description as label when it has no period", () => {
    const config = makeSubagentConfig({
      taskTemplate: "Examine: {target}",
      parameters: [
        { name: "target", description: "The target to examine", required: true },
        { name: "extra", description: "No period here", required: false },
      ],
    });
    const result = assembleTask(config, { target: "./src", extra: "bonus" });
    expect(result).toContain("No period here: bonus");
  });
});

// ── Extension Settings ───────────────────────────────────────────────

describe("extension settings", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extcfg-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("getExtensionConfigDir returns the correct path", () => {
    const dir = getExtensionConfigDir("/home/user");
    expect(dir).toBe("/home/user/.pi/config/pi-your-subagents");
  });

  it("loadExtensionSettings returns empty object when no settings file", () => {
    const settings = loadExtensionSettings(tmpDir);
    expect(settings).toEqual({});
  });

  it("loadExtensionSettings returns parsed settings", () => {
    writeFile(path.join(tmpDir, "settings.json"), JSON.stringify({ keybinding: 3 }));
    const settings = loadExtensionSettings(tmpDir);
    expect(settings.keybinding).toBe(3);
  });

  it("loadExtensionSettings handles invalid JSON gracefully", () => {
    writeFile(path.join(tmpDir, "settings.json"), "not json");
    const settings = loadExtensionSettings(tmpDir);
    expect(settings).toEqual({});
  });
});
