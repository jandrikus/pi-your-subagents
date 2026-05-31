/**
 * P0 unit tests for pi-your-subagents config functions.
 *
 * Tests: loadSubagentConfigs, loadSystemPrompt, syncDefaultSubagents,
 * buildSubagentArgs, assembleTask.
 *
 * All tests use temporary directories — no LLM, no pi CLI, no network.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  loadSubagentConfigs,
  loadSystemPrompt,
  syncDefaultSubagents,
  buildSubagentArgs,
  assembleTask,
  getExtensionConfigDir,
  loadExtensionSettings,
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

function makeScoutConfig(overrides: Partial<SubagentConfig> = {}): SubagentConfig {
  return {
    name: "scout",
    label: "Scout",
    description: "A read-only reconnaissance agent.",
    promptSnippet: "Dispatch scout",
    promptGuidelines: ["Always spawn scout before non-trivial work."],
    tools: ["read", "grep", "find", "ls"],
    model: "",
    extensions: [],
    taskTemplate: "Examine: {target}\n\nScope: {scope}",
    parameters: [
      { name: "target", description: "What to examine", required: true },
      { name: "scope", description: "What to focus on", required: true },
      { name: "context", description: "Helpful context", required: false },
    ],
    ...overrides,
  };
}

// ── loadSubagentConfigs ──────────────────────────────────────────────

describe("loadSubagentConfigs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns empty array for non-existent directory", () => {
    const configs = loadSubagentConfigs(path.join(tmpDir, "nonexistent"));
    expect(configs).toEqual([]);
  });

  it("returns empty array for empty directory", () => {
    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toEqual([]);
  });

  it("loads a valid subagent config", () => {
    writeFile(path.join(tmpDir, "scout", "config.yml"), `
name: scout
label: Scout
description: >
  A reconnaissance agent.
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
`);

    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].name).toBe("scout");
    expect(configs[0].label).toBe("Scout");
    expect(configs[0].tools).toEqual(["read", "grep"]);
    expect(configs[0].parameters).toHaveLength(2);
    expect(configs[0].parameters[0].name).toBe("target");
    expect(configs[0].parameters[0].required).toBe(true);
  });

  it("skips directories without config.yml", () => {
    mkdir(tmpDir, "empty-agent");
    writeFile(path.join(tmpDir, "scout", "config.yml"), `
name: scout
label: Scout
description: A scout.
promptSnippet: ""
promptGuidelines: []
tools: [read]
taskTemplate: "Examine: {target}"
parameters: []
`);

    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].name).toBe("scout");
  });

  it("skips invalid YAML", () => {
    writeFile(path.join(tmpDir, "bad", "config.yml"), `{[not valid yaml`);
    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toEqual([]);
  });

  it("skips configs missing required fields", () => {
    writeFile(path.join(tmpDir, "incomplete", "config.yml"), `
name: incomplete
# missing: label, description, tools, parameters, promptGuidelines
`);

    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toEqual([]);
  });

  it("loads multiple subagents", () => {
    writeFile(path.join(tmpDir, "scout", "config.yml"), `
name: scout
label: Scout
description: Scout agent.
promptSnippet: ""
promptGuidelines: []
tools: [read]
taskTemplate: "Examine: {target}"
parameters:
  - name: target
    description: Target
    required: true
`);

    writeFile(path.join(tmpDir, "researcher", "config.yml"), `
name: researcher
label: Researcher
description: Research agent.
promptSnippet: ""
promptGuidelines: []
tools: [search, fetch]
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
`);

    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toHaveLength(2);
    expect(configs.map((c) => c.name).sort()).toEqual(["researcher", "scout"]);
    expect(configs.find((c) => c.name === "researcher")!.extensions).toEqual(["npm:pi-search-tool"]);
  });

  it("sets default values for optional fields", () => {
    writeFile(path.join(tmpDir, "minimal", "config.yml"), `
name: minimal
label: Minimal
description: Minimal agent.
promptSnippet: ""
promptGuidelines: []
tools: []
taskTemplate: ""
parameters: []
`);

    const configs = loadSubagentConfigs(tmpDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].model).toBe("");
    expect(configs[0].extensions).toEqual([]);
    expect(configs[0].promptSnippet).toBe("");
  });
});

// ── loadSystemPrompt ─────────────────────────────────────────────────

describe("loadSystemPrompt", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sp-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const defaultPrompt = "You are a helpful agent.";

  it("returns default prompt when no override files exist", () => {
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe(defaultPrompt);
  });

  it("prepends content before default", () => {
    writeFile(path.join(tmpDir, "prepend-system-prompt.md"), "Prepend content");
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe("Prepend content\n\n" + defaultPrompt);
  });

  it("appends content after default", () => {
    writeFile(path.join(tmpDir, "append-system-prompt.md"), "Append content");
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe(defaultPrompt + "\n\nAppend content");
  });

  it("combines prepend and append", () => {
    writeFile(path.join(tmpDir, "prepend-system-prompt.md"), "Pre");
    writeFile(path.join(tmpDir, "append-system-prompt.md"), "Post");
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe("Pre\n\n" + defaultPrompt + "\n\nPost");
  });

  it("replace overrides completely", () => {
    writeFile(path.join(tmpDir, "replace-system-prompt.md"), "Replacement prompt");
    writeFile(path.join(tmpDir, "prepend-system-prompt.md"), "Pre");
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe("Replacement prompt");
  });

  it("treats comment-only files as empty", () => {
    writeFile(path.join(tmpDir, "prepend-system-prompt.md"), "# Just a comment\n# Another comment");
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe(defaultPrompt);
  });

  it("treats whitespace-only files as empty", () => {
    writeFile(path.join(tmpDir, "prepend-system-prompt.md"), "\n\n   \n");
    const result = loadSystemPrompt(tmpDir, defaultPrompt);
    expect(result).toBe(defaultPrompt);
  });
});

// ── syncDefaultSubagents ────────────────────────────────────────────

describe("syncDefaultSubagents", () => {
  let sourceDir: string;
  let globalDir: string;

  beforeEach(() => {
    sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-src-"));
    globalDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-global-"));
  });

  afterEach(() => {
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.rmSync(globalDir, { recursive: true, force: true });
  });

  it("creates global subagent directories on first run", () => {
    writeFile(path.join(sourceDir, "scout", "config.yml"), `
name: scout
label: Scout
description: Scout agent.
promptSnippet: ""
promptGuidelines: []
tools: [read]
taskTemplate: ""
parameters: []
`);
    writeFile(path.join(sourceDir, "scout", "default-system-prompt.md"), "Default prompt v1");

    syncDefaultSubagents(sourceDir, globalDir);

    expect(fs.existsSync(path.join(globalDir, "scout", "config.yml"))).toBe(true);
    expect(fs.existsSync(path.join(globalDir, "scout", "default-system-prompt.md"))).toBe(true);
    expect(fs.readFileSync(path.join(globalDir, "scout", "default-system-prompt.md"), "utf-8")).toBe("Default prompt v1");
  });

  it("creates user-customizable placeholder files", () => {
    writeFile(path.join(sourceDir, "scout", "config.yml"), `
name: scout
label: Scout
description: Scout agent.
promptSnippet: ""
promptGuidelines: []
tools: [read]
taskTemplate: ""
parameters: []
`);
    writeFile(path.join(sourceDir, "scout", "default-system-prompt.md"), "prompt");

    syncDefaultSubagents(sourceDir, globalDir);

    expect(fs.existsSync(path.join(globalDir, "scout", "prepend-system-prompt.md"))).toBe(true);
    expect(fs.existsSync(path.join(globalDir, "scout", "append-system-prompt.md"))).toBe(true);
    expect(fs.existsSync(path.join(globalDir, "scout", "replace-system-prompt.md"))).toBe(true);
  });

  it("updates default prompt when changed", () => {
    writeFile(path.join(sourceDir, "scout", "config.yml"), `
name: scout
label: Scout
description: Scout agent.
promptSnippet: ""
promptGuidelines: []
tools: [read]
taskTemplate: ""
parameters: []
`);
    writeFile(path.join(sourceDir, "scout", "default-system-prompt.md"), "Prompt v1");
    syncDefaultSubagents(sourceDir, globalDir);

    // Change source prompt
    writeFile(path.join(sourceDir, "scout", "default-system-prompt.md"), "Prompt v2");
    syncDefaultSubagents(sourceDir, globalDir);

    expect(fs.readFileSync(path.join(globalDir, "scout", "default-system-prompt.md"), "utf-8")).toBe("Prompt v2");
  });

  it("never overwrites user files", () => {
    writeFile(path.join(sourceDir, "scout", "config.yml"), `
name: scout
label: Scout
description: Scout agent.
promptSnippet: ""
promptGuidelines: []
tools: [read]
taskTemplate: ""
parameters: []
`);
    writeFile(path.join(sourceDir, "scout", "default-system-prompt.md"), "prompt");
    syncDefaultSubagents(sourceDir, globalDir);

    // User customizes prepend
    writeFile(path.join(globalDir, "scout", "prepend-system-prompt.md"), "My custom prepend");
    // User customizes config.yml
    writeFile(path.join(globalDir, "scout", "config.yml"), "modified: true");

    syncDefaultSubagents(sourceDir, globalDir);

    expect(fs.readFileSync(path.join(globalDir, "scout", "prepend-system-prompt.md"), "utf-8")).toBe("My custom prepend");
    expect(fs.readFileSync(path.join(globalDir, "scout", "config.yml"), "utf-8")).toBe("modified: true");
  });

  it("skips source directories without config.yml", () => {
    mkdir(sourceDir, "no-config");
    writeFile(path.join(sourceDir, "no-config", "default-system-prompt.md"), "prompt");

    syncDefaultSubagents(sourceDir, globalDir);

    expect(fs.existsSync(path.join(globalDir, "no-config"))).toBe(false);
  });

  it("does nothing when source directory is empty", () => {
    syncDefaultSubagents(sourceDir, globalDir);
    // Should not throw
  });
});

// ── buildSubagentArgs ───────────────────────────────────────────────

describe("buildSubagentArgs", () => {
  const baseConfig = makeScoutConfig();

  it("builds basic args without extensions", () => {
    const args = buildSubagentArgs(baseConfig, "/tmp/prompt.md", undefined, "test task");
    expect(args).toContain("--no-extensions");
    expect(args).toContain("--tools");
    expect(args).toContain("read,grep,find,ls");
    expect(args).toContain("--no-session");
    expect(args).toContain("--no-skills");
    expect(args.indexOf("--mode")).toBeLessThan(args.indexOf("json"));
  });

  it("adds extension flags when configured", () => {
    const cfg = { ...baseConfig, extensions: ["npm:pi-search-tool"] };
    const args = buildSubagentArgs(cfg, "/tmp/prompt.md", undefined, "task");
    expect(args).toContain("-e");
    expect(args).toContain("npm:pi-search-tool");
    expect(args).not.toContain("--no-extensions");
  });

  it("adds model flag when provided", () => {
    const args = buildSubagentArgs(baseConfig, "/tmp/prompt.md", "flash-model", "task");
    expect(args).toContain("--model");
    expect(args).toContain("flash-model");
  });

  it("inlines short tasks", () => {
    const args = buildSubagentArgs(baseConfig, "/tmp/prompt.md", undefined, "short");
    expect(args).toContain("Task: short");
  });

  it("uses file reference for long tasks", () => {
    const longTask = "x".repeat(TASK_INLINE_LIMIT + 1);
    const args = buildSubagentArgs(baseConfig, "/tmp/prompt.md", undefined, longTask, "/tmp/task.md");
    expect(args).toContain("@/tmp/task.md");
    expect(args.some((a) => a.startsWith("Task:"))).toBe(false);
  });

  it("appends system prompt", () => {
    const args = buildSubagentArgs(baseConfig, "/tmp/prompt.md", undefined, "task");
    expect(args).toContain("--append-system-prompt");
    expect(args).toContain("/tmp/prompt.md");
  });

  it("uses explicit tools from config", () => {
    const cfg = { ...baseConfig, tools: ["read", "write", "bash"] };
    const args = buildSubagentArgs(cfg, "/tmp/prompt.md", undefined, "task");
    const toolsIdx = args.indexOf("--tools");
    expect(args[toolsIdx + 1]).toBe("read,write,bash");
  });

  it("omits --tools when tools is empty (unrestricted)", () => {
    const cfg = { ...baseConfig, tools: [] };
    const args = buildSubagentArgs(cfg, "/tmp/prompt.md", undefined, "task");
    expect(args).not.toContain("--tools");
  });
});

// ── assembleTask ────────────────────────────────────────────────────

describe("assembleTask", () => {
  it("replaces simple placeholders", () => {
    const config = makeScoutConfig({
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
    const config = makeScoutConfig({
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
    const config = makeScoutConfig({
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
    const config = makeScoutConfig({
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

  it("loadExtensionSettings defaults keybinding to undefined when missing", () => {
    writeFile(path.join(tmpDir, "settings.json"), JSON.stringify({}));
    const settings = loadExtensionSettings(tmpDir);
    expect(settings.keybinding).toBeUndefined();
  });

  it("loadExtensionSettings handles invalid JSON gracefully", () => {
    writeFile(path.join(tmpDir, "settings.json"), "not json");
    const settings = loadExtensionSettings(tmpDir);
    expect(settings).toEqual({});
  });
});
