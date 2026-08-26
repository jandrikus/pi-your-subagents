/**
 * Agent definitions and extension settings.
 *
 * An agent is one `.yml` file in an agents directory:
 *   - Global: ~/.pi/agents/
 *   - Local:  .pi/agents/   (per project — overrides a global agent of the same name)
 *
 * Parsing is strict but never throws: a malformed file is reported as a
 * `ConfigError` and skipped, so one bad agent can't take the extension down.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

// ── Types ──────────────────────────────────────────────────────────────

export interface SubagentParameter {
  name: string;
  description: string;
  required: boolean;
}

export interface SubagentConfig {
  name: string;
  label: string;
  promptSnippet: string;
  promptGuidelines: string[];
  /** Tools the subagent may call. Empty = unrestricted (all built-ins). */
  tools: string[];
  /** "" = run on the parent's current model. */
  model: string;
  /** Agents with `enabled: false` are discovered but not registered. */
  enabled: boolean;
  /** Extra extensions to load in the child, e.g. ["npm:pi-search-tool"]. */
  extensions: string[];
  /** Template with {param} placeholders, filled from the tool call arguments. */
  taskTemplate: string;
  parameters: SubagentParameter[];
  /**
   * Replaces ONLY pi's opening identity paragraph, leaving the tool roster,
   * guidelines and context it derives intact. Empty = keep pi's own identity.
   */
  identity: string;
  /** Layered on top of the core (`--append-system-prompt`). */
  appendSystemPrompt: string;
  /** Keep pi's ~305-token documentation block. Off by default: most agents never touch pi itself. */
  piDocs: boolean;
  /** Forward the parent agent's own append into the child. Default true. */
  includeParentAppendSystemPrompt: boolean;
  /** Default for the `fork` control argument. */
  fork: boolean;
  /** Default for the `background` control argument. */
  background: boolean;
  /** Default `--thinking` level; "" = inherit the parent's. */
  thinking: string;
  /** Abort the run after this much silence from the child. */
  idleTimeoutMs: number;
  /** Hard wall-clock ceiling for the run; 0 = none. */
  timeoutMs: number;
  /** How often the child may be asked to call `submit` before giving up. */
  submitNudges: number;
  /** Absolute path of the file this agent was loaded from. */
  sourcePath: string;
}

export interface ConfigError {
  file: string;
  message: string;
}

export interface AgentCatalog {
  configs: SubagentConfig[];
  errors: ConfigError[];
}

// ── Defaults ───────────────────────────────────────────────────────────

export const DEFAULT_IDLE_TIMEOUT_MS = 600_000; // 10 min of silence = stuck
export const DEFAULT_SUBMIT_NUDGES = 1;

// ── Thinking level ─────────────────────────────────────────────────────

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Returns the level if it is a known one, else "" (= inherit the parent's). */
export function normalizeThinkingLevel(level: unknown): string {
  if (typeof level !== "string") return "";
  const trimmed = level.trim();
  return (THINKING_LEVELS as readonly string[]).includes(trimmed) ? trimmed : "";
}

// ── Extension settings ─────────────────────────────────────────────────

export interface ExtensionSettings {
  /** Number key for the control panel shortcut (Ctrl+Shift+N). */
  keybinding: number;
  /** Default nudge budget for agents that don't set one. */
  submitNudges: number;
  /** Default idle timeout for agents that don't set one. */
  idleTimeoutMs: number;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  keybinding: 1,
  submitNudges: DEFAULT_SUBMIT_NUDGES,
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
};

/** Extension config directory: ~/.pi/config/pi-your-subagents/ */
export function getExtensionConfigDir(home?: string): string {
  return path.join(home ?? os.homedir(), ".pi", "config", "pi-your-subagents");
}

/** Loads settings.json, falling back to defaults field by field. */
export function loadExtensionSettings(configDir?: string): ExtensionSettings {
  const settingsPath = path.join(configDir ?? getExtensionConfigDir(), "settings.json");
  try {
    const content = fs.readFileSync(settingsPath, "utf-8").trim();
    if (!content) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(content) as Partial<ExtensionSettings>;
    return {
      keybinding: numberOr(parsed.keybinding, DEFAULT_SETTINGS.keybinding),
      submitNudges: Math.max(0, numberOr(parsed.submitNudges, DEFAULT_SETTINGS.submitNudges)),
      idleTimeoutMs: Math.max(10_000, numberOr(parsed.idleTimeoutMs, DEFAULT_SETTINGS.idleTimeoutMs)),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

// ── Directories ────────────────────────────────────────────────────────

/** Global agents directory: ~/.pi/agents/ */
export function getGlobalAgentsDir(home?: string): string {
  return path.join(home ?? os.homedir(), ".pi", "agents");
}

/** Project-local agents directory: <cwd>/.pi/agents/ */
export function getLocalAgentsDir(cwd?: string): string {
  return path.join(cwd ?? process.cwd(), ".pi", "agents");
}

// ── Parsing ────────────────────────────────────────────────────────────

class ParseFailure extends Error {}

function fail(message: string): never {
  throw new ParseFailure(message);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`\`${field}\` must be a list`);
  return value.map((v, i) => {
    if (typeof v !== "string") fail(`\`${field}[${i}]\` must be a string`);
    return v;
  });
}

/**
 * Parses one agent YAML document. Returns the config, or throws ParseFailure
 * with a message naming the offending field.
 */
export function parseAgentConfig(
  raw: string,
  sourcePath: string,
  defaults: Pick<ExtensionSettings, "submitNudges" | "idleTimeoutMs">,
): SubagentConfig {
  const parsed: unknown = parseYaml(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("not a YAML mapping");
  const cfg = parsed as Record<string, unknown>;

  if (typeof cfg.name !== "string" || !cfg.name.trim()) fail("`name` is required");
  if (typeof cfg.label !== "string" || !cfg.label.trim()) fail("`label` is required");
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(cfg.name)) {
    fail("`name` must be a tool-safe identifier (letters, digits, - and _)");
  }

  // Removed in favour of `identity`, which keeps pi's tool roster and guidelines
  // instead of discarding the whole generated prompt. Loud rather than ignored:
  // silently dropping it would strip an agent of its instructions.
  if (cfg.replaceSystemPrompt !== undefined) {
    fail("`replaceSystemPrompt` is no longer supported — rename it to `identity`, which replaces pi's identity paragraph while keeping its tool roster and guidelines");
  }

  if (cfg.systemPrompt !== undefined) {
    fail("`systemPrompt` is no longer supported — use `appendSystemPrompt`, or `identity` to replace pi's identity paragraph");
  }

  const identity = typeof cfg.identity === "string" ? cfg.identity : "";
  const appendSystemPrompt = typeof cfg.appendSystemPrompt === "string" ? cfg.appendSystemPrompt : "";

  if (!Array.isArray(cfg.parameters)) fail("`parameters` must be a list");
  const parameters: SubagentParameter[] = cfg.parameters.map((entry, i) => {
    if (!entry || typeof entry !== "object") fail(`\`parameters[${i}]\` must be a mapping`);
    const p = entry as Record<string, unknown>;
    if (typeof p.name !== "string" || !p.name.trim()) fail(`\`parameters[${i}].name\` is required`);
    return {
      name: p.name,
      description: typeof p.description === "string" ? p.description : "",
      required: p.required !== false,
    };
  });

  return {
    name: cfg.name,
    label: cfg.label,
    promptSnippet: typeof cfg.promptSnippet === "string" ? cfg.promptSnippet : "",
    promptGuidelines: stringList(cfg.promptGuidelines, "promptGuidelines"),
    tools: stringList(cfg.tools, "tools"),
    model: typeof cfg.model === "string" ? cfg.model : "",
    enabled: cfg.enabled !== false,
    extensions: stringList(cfg.extensions, "extensions"),
    taskTemplate: typeof cfg.taskTemplate === "string" ? cfg.taskTemplate : "",
    parameters,
    identity,
    appendSystemPrompt,
    piDocs: cfg.piDocs === true,
    includeParentAppendSystemPrompt: cfg.includeParentAppendSystemPrompt !== false,
    fork: cfg.fork === true,
    background: cfg.background === true,
    thinking: normalizeThinkingLevel(cfg.thinking),
    idleTimeoutMs: Math.max(10_000, numberOr(cfg.idleTimeoutMs, defaults.idleTimeoutMs)),
    timeoutMs: Math.max(0, numberOr(cfg.timeoutMs, 0)),
    submitNudges: Math.max(0, numberOr(cfg.submitNudges, defaults.submitNudges)),
    sourcePath,
  };
}

// ── Discovery ──────────────────────────────────────────────────────────

function loadDir(
  dir: string,
  defaults: Pick<ExtensionSettings, "submitNudges" | "idleTimeoutMs">,
  errors: ConfigError[],
): Map<string, SubagentConfig> {
  const map = new Map<string, SubagentConfig>();

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return map; // directory absent — not an error
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".yml") && !entry.name.endsWith(".yaml")) continue;
    const file = path.join(dir, entry.name);
    try {
      const config = parseAgentConfig(fs.readFileSync(file, "utf-8"), file, defaults);
      map.set(config.name, config);
    } catch (err) {
      errors.push({ file, message: err instanceof Error ? err.message : String(err) });
    }
  }

  return map;
}

/**
 * Loads every agent from the global and local directories. A local agent wins
 * over a global one of the same name (including `enabled: false`, which is how
 * a project disables a global agent). Disabled agents are dropped after the merge.
 */
export function loadAgentCatalog(
  globalDir: string,
  localDir: string,
  defaults: Pick<ExtensionSettings, "submitNudges" | "idleTimeoutMs"> = DEFAULT_SETTINGS,
): AgentCatalog {
  const errors: ConfigError[] = [];
  const merged = loadDir(globalDir, defaults, errors);
  for (const [name, config] of loadDir(localDir, defaults, errors)) merged.set(name, config);

  const configs = [...merged.values()]
    .filter((c) => c.enabled)
    .sort((a, b) => a.name.localeCompare(b.name));

  return { configs, errors };
}
