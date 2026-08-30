/**
 * Agent discovery, YAML parsing, and extension settings.
 * Temporary directories only — no LLM, no pi CLI, no network.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DEFAULT_SETTINGS,
  getExtensionConfigDir,
  getGlobalAgentsDir,
  getLocalAgentsDir,
  loadAgentCatalog,
  loadExtensionSettings,
  normalizeThinkingLevel,
  parseAgentConfig,
} from "../extensions/agents/config";

const MINIMAL = `
name: scout
label: Scout
promptSnippet: Recon
promptGuidelines:
  - Use it early.
tools: [read, grep]
taskTemplate: "Examine: {target}"
parameters:
  - name: target
    description: What to examine
    required: true
identity: You are Scout.
`;

function writeAgent(dir: string, file: string, content: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), content, "utf-8");
}

describe("path helpers", () => {
  it("build the documented locations", () => {
    expect(getGlobalAgentsDir("/home/x")).toBe("/home/x/.pi/agents");
    expect(getLocalAgentsDir("/proj")).toBe("/proj/.pi/agents");
    expect(getExtensionConfigDir("/home/x")).toBe("/home/x/.pi/config/pi-your-subagents");
  });
});

describe("parseAgentConfig", () => {
  const parse = (yaml: string) => parseAgentConfig(yaml, "/agents/a.yml", DEFAULT_SETTINGS);

  it("fills defaults for optional fields", () => {
    const config = parse(MINIMAL);
    expect(config).toMatchObject({
      name: "scout",
      label: "Scout",
      tools: ["read", "grep"],
      model: "",
      enabled: true,
      extensions: [],
      appendSystemPrompt: "",
      includeParentAppendSystemPrompt: true,
      fork: false,
      background: false,
      thinking: "",
      sourcePath: "/agents/a.yml",
    });
    expect(config.submitNudges).toBe(DEFAULT_SETTINGS.submitNudges);
    expect(config.idleTimeoutMs).toBe(DEFAULT_SETTINGS.idleTimeoutMs);
    expect(config.timeoutMs).toBe(0);
  });

  it("rejects both removed prompt fields by name", () => {
    expect(() => parse(`name: a\nlabel: A\nparameters: []\nsystemPrompt: legacy text`)).toThrow(
      /`systemPrompt` is no longer supported/,
    );
    expect(() => parse(`name: a\nlabel: A\nparameters: []\nreplaceSystemPrompt: x`)).toThrow(
      /`replaceSystemPrompt` is no longer supported/,
    );
  });

  it("parses fork/background/thinking and per-agent limits", () => {
    const config = parse(`${MINIMAL}
fork: true
background: true
thinking: high
submitNudges: 3
timeoutMs: 120000
idleTimeoutMs: 45000
`);
    expect(config.fork).toBe(true);
    expect(config.background).toBe(true);
    expect(config.thinking).toBe("high");
    expect(config.submitNudges).toBe(3);
    expect(config.timeoutMs).toBe(120_000);
    expect(config.idleTimeoutMs).toBe(45_000);
  });

  it("degrades an unknown thinking level to inherit-the-parent", () => {
    expect(parse(`${MINIMAL}\nthinking: "  ludicrous "`).thinking).toBe("");
    expect(normalizeThinkingLevel(" medium ")).toBe("medium");
    expect(normalizeThinkingLevel(42)).toBe("");
  });

  it("rejects a document with no system prompt at all", () => {
    // No prompt fields at all is legal now: the agent simply runs as plain pi.
    expect(parse(`name: a\nlabel: A\nparameters: []`).identity).toBe("");
    expect(() => parse(`name: a\nlabel: A\nparameters: []\nreplaceSystemPrompt: x`)).toThrow(
      /`replaceSystemPrompt` is no longer supported/,
    );
  });

  it("rejects missing or malformed required fields, naming the field", () => {
    expect(() => parse(`label: A\nparameters: []\nappendSystemPrompt: x`)).toThrow(/`name`/);
    expect(() => parse(`name: a\nparameters: []\nappendSystemPrompt: x`)).toThrow(/`label`/);
    expect(() => parse(`name: a\nlabel: A\nappendSystemPrompt: x`)).toThrow(/`parameters`/);
    expect(() => parse(`name: "bad name!"\nlabel: A\nparameters: []\nappendSystemPrompt: x`)).toThrow(/identifier/);
    expect(() => parse(`name: a\nlabel: A\nappendSystemPrompt: x\nparameters: [{description: d}]`)).toThrow(
      /parameters\[0\].name/,
    );
    expect(() => parse(`name: a\nlabel: A\nparameters: []\nappendSystemPrompt: x\ntools: read`)).toThrow(
      /`tools` must be a list/,
    );
  });
});

describe("loadAgentCatalog", () => {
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

  it("returns nothing for missing or empty directories", () => {
    expect(loadAgentCatalog(path.join(globalDir, "nope"), path.join(localDir, "nope")).configs).toEqual([]);
    expect(loadAgentCatalog(globalDir, localDir).configs).toEqual([]);
  });

  it("loads .yml and .yaml, sorted by name, ignoring other files", () => {
    writeAgent(globalDir, "scout.yml", MINIMAL);
    writeAgent(globalDir, "advisor.yaml", MINIMAL.replace("name: scout", "name: advisor"));
    writeAgent(globalDir, "notes.md", "# not an agent");

    const { configs, errors } = loadAgentCatalog(globalDir, localDir);
    expect(configs.map((c) => c.name)).toEqual(["advisor", "scout"]);
    expect(errors).toEqual([]);
  });

  it("follows a symlinked agent file, and ignores a broken link", () => {
    const store = fs.mkdtempSync(path.join(os.tmpdir(), "agent-store-"));
    writeAgent(store, "scout.yml", MINIMAL);
    fs.mkdirSync(globalDir, { recursive: true });
    fs.symlinkSync(path.join(store, "scout.yml"), path.join(globalDir, "scout.yml"));
    fs.symlinkSync(path.join(store, "gone.yml"), path.join(globalDir, "gone.yml"));

    const { configs, errors } = loadAgentCatalog(globalDir, localDir);
    expect(configs.map((c) => c.name)).toEqual(["scout"]);
    expect(errors).toEqual([]);
  });

  it("reports a broken file instead of silently dropping it", () => {
    writeAgent(globalDir, "scout.yml", MINIMAL);
    writeAgent(globalDir, "broken.yml", "name: [unclosed");

    const { configs, errors } = loadAgentCatalog(globalDir, localDir);
    expect(configs.map((c) => c.name)).toEqual(["scout"]);
    expect(errors).toHaveLength(1);
    expect(errors[0].file).toContain("broken.yml");
    expect(errors[0].message).toBeTruthy();
  });

  it("lets a local agent override a global one of the same name", () => {
    writeAgent(globalDir, "scout.yml", MINIMAL);
    writeAgent(localDir, "scout.yml", `${MINIMAL}\nmodel: local/model`);

    const { configs } = loadAgentCatalog(globalDir, localDir);
    expect(configs).toHaveLength(1);
    expect(configs[0].model).toBe("local/model");
  });

  it("merges agents from both directories when names differ", () => {
    writeAgent(globalDir, "scout.yml", MINIMAL);
    writeAgent(localDir, "auditor.yml", MINIMAL.replace("name: scout", "name: auditor"));

    expect(loadAgentCatalog(globalDir, localDir).configs.map((c) => c.name)).toEqual(["auditor", "scout"]);
  });

  it("drops disabled agents, including a global one disabled locally", () => {
    writeAgent(globalDir, "scout.yml", MINIMAL);
    writeAgent(globalDir, "auditor.yml", `${MINIMAL.replace("name: scout", "name: auditor")}\nenabled: false`);
    writeAgent(localDir, "scout.yml", `${MINIMAL}\nenabled: false`);

    expect(loadAgentCatalog(globalDir, localDir).configs).toEqual([]);
  });

  it("applies the extension-level defaults to agents that set none", () => {
    writeAgent(globalDir, "scout.yml", MINIMAL);
    const { configs } = loadAgentCatalog(globalDir, localDir, { submitNudges: 2, idleTimeoutMs: 30_000 });
    expect(configs[0].submitNudges).toBe(2);
    expect(configs[0].idleTimeoutMs).toBe(30_000);
  });
});

describe("loadExtensionSettings", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-settings-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns defaults when the file is missing, empty, or invalid", () => {
    expect(loadExtensionSettings(dir)).toEqual(DEFAULT_SETTINGS);
    fs.writeFileSync(path.join(dir, "settings.json"), "   ", "utf-8");
    expect(loadExtensionSettings(dir)).toEqual(DEFAULT_SETTINGS);
    fs.writeFileSync(path.join(dir, "settings.json"), "{not json", "utf-8");
    expect(loadExtensionSettings(dir)).toEqual(DEFAULT_SETTINGS);
  });

  it("merges partial settings over the defaults and clamps them", () => {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ keybinding: 4, idleTimeoutMs: 5 }), "utf-8");
    const settings = loadExtensionSettings(dir);
    expect(settings.keybinding).toBe(4);
    expect(settings.submitNudges).toBe(DEFAULT_SETTINGS.submitNudges);
    expect(settings.idleTimeoutMs).toBe(10_000); // floor
  });
});
