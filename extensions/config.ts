/**
 * Config functions for pi-your-subagents.
 *
 * Agents are defined by .yml files in agents/ directories:
 *   - Global: ~/.pi/agents/
 *   - Local:  .pi/agents/ (relative to project root)
 *
 * Local agents take precedence over global ones with the same name.
 * Each .yml file contains the full agent definition (name, label, tools,
 * systemPrompt, parameters, etc.).
 *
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
  /** Tools available to the subagent (e.g. read, grep, bash, write). Empty = unrestricted (all built-in tools). */
  tools: string[];
  model: string; // "" = use parent model
  /** Whether this agent is loaded by the harness. Defaults to true when missing. */
  enabled: boolean;
  extensions: string[]; // e.g. ["npm:pi-search-tool"]; empty = --no-extensions
  taskTemplate: string; // e.g. "Examine the following target: {target}\n\nScope: {scope}"
  parameters: SubagentParameter[];
  /** System prompt for the subagent. Required — agents without one are skipped. */
  systemPrompt: string;
}

// ── Extension Settings ───────────────────────────────────────────────

export interface ExtensionSettings {
  keybinding?: number; // 1-9 for control panel shortcut, default: 1
}

/** Returns the extension config directory: ~/.pi/config/pi-your-subagents/ */
export function getExtensionConfigDir(home?: string): string {
  return path.join(home ?? os.homedir(), ".pi", "config", "pi-your-subagents");
}

/** Loads extension settings from settings.json. Returns defaults if missing. */
export function loadExtensionSettings(configDir?: string): ExtensionSettings {
  const dir = configDir ?? getExtensionConfigDir();
  const settingsPath = path.join(dir, "settings.json");
  try {
    if (fs.existsSync(settingsPath)) {
      const content = fs.readFileSync(settingsPath, "utf-8").trim();
      if (content) return JSON.parse(content);
    }
  } catch { /* ignore */ }
  return {};
}

// ── Directory Paths ───────────────────────────────────────────────────

/** Returns the global agents directory: ~/.pi/agents/ */
export function getGlobalAgentsDir(home?: string): string {
  return path.join(home ?? os.homedir(), ".pi", "agents");
}

/** Returns the local agents directory: .pi/agents/ relative to the given cwd. */
export function getLocalAgentsDir(cwd?: string): string {
  return path.join(cwd ?? process.cwd(), ".pi", "agents");
}

// ── Config Loading ────────────────────────────────────────────────────

/**
 * Parses a single agent YAML file and returns a SubagentConfig, or null
 * if the file is missing, invalid, or incomplete.
 */
function parseAgentYaml(filePath: string): SubagentConfig | null {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = parseYaml(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const cfg = parsed as Record<string, unknown>;

    // Validate required fields
    if (typeof cfg.name !== "string" || typeof cfg.label !== "string") return null;
    if (typeof cfg.systemPrompt !== "string") return null;
    if (!Array.isArray(cfg.parameters)) return null;
    if (!Array.isArray(cfg.promptGuidelines)) return null;
    if (cfg.tools !== undefined && !Array.isArray(cfg.tools)) return null;

    return {
      name: cfg.name as string,
      label: cfg.label as string,
      promptSnippet: typeof cfg.promptSnippet === "string" ? cfg.promptSnippet : "",
      promptGuidelines: cfg.promptGuidelines as string[],
      tools: Array.isArray(cfg.tools) ? (cfg.tools as string[]) : [],
      model: typeof cfg.model === "string" ? (cfg.model as string) : "",
      enabled: cfg.enabled !== false,
      extensions: Array.isArray(cfg.extensions) ? (cfg.extensions as string[]) : [],
      taskTemplate: typeof cfg.taskTemplate === "string" ? cfg.taskTemplate : "",
      parameters: (cfg.parameters as Array<Record<string, unknown>>).map((p) => ({
        name: p.name as string,
        description: p.description as string,
        required: p.required !== false,
      })),
      systemPrompt: cfg.systemPrompt as string,
    };
  } catch {
    return null;
  }
}

/**
 * Loads agent configs from a single agents directory (flat *.yml files).
 * Returns a Map from agent name to config.
 */
function loadAgentConfigsFromDir(dir: string): Map<string, SubagentConfig> {
  const map = new Map<string, SubagentConfig>();

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return map; // directory doesn't exist
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".yml") && !entry.name.endsWith(".yaml")) continue;

    const config = parseAgentYaml(path.join(dir, entry.name));
    if (config) {
      map.set(config.name, config);
    }
  }

  return map;
}

/**
 * Loads all agent configs from global and local directories.
 * Local agents take precedence over global agents with the same name.
 *
 * Returns an array of SubagentConfig, sorted by name.
 */
export function loadAllAgentConfigs(
  globalDir: string,
  localDir: string,
): SubagentConfig[] {
  // Load global agents first
  const merged = loadAgentConfigsFromDir(globalDir);

  // Load local agents — override globals with the same name
  const localMap = loadAgentConfigsFromDir(localDir);
  for (const [name, config] of localMap) {
    merged.set(name, config);
  }

  // Filter out disabled agents after merge (local enabled: false can disable a global agent)
  return [...merged.values()]
    .filter((c) => c.enabled)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Pi Arg Builder ────────────────────────────────────────────────────

/** Maximum length for inlining the task string (longer → temp file). */
export const TASK_INLINE_LIMIT = 8000;

/**
 * Builds the `pi` CLI argument array for spawning a subagent child process.
 *
 * @param config      SubagentConfig (tools, extensions, taskTemplate)
 * @param promptPath  Absolute path to the system prompt temp file
 * @param model       Optional model override
 * @param task        The full assembled task string
 * @param taskPath    If task is long, path to the already-written task file
 */
export function buildSubagentArgs(
  config: SubagentConfig,
  promptPath: string,
  model: string | undefined,
  task: string,
  taskPath?: string,
): string[] {
  const args: string[] = [
    "--mode", "json",
    "-p",
    "--no-session",
    "--no-skills",
  ];

  // Extensions
  if (config.extensions.length === 0) {
    args.push("--no-extensions");
  } else {
    for (const ext of config.extensions) {
      args.push("-e", ext);
    }
  }

  // Tools — empty means unrestricted (all pi built-in tools available)
  if (config.tools.length > 0) {
    args.push("--tools", config.tools.join(","));
  }

  // System prompt
  args.push("--append-system-prompt", promptPath);

  // Model
  if (model) {
    args.push("--model", model);
  }

  // Task
  if (task.length > TASK_INLINE_LIMIT && taskPath) {
    args.push(`@${taskPath}`);
  } else {
    args.push(`Task: ${task}`);
  }

  return args;
}

// ── Task Assembly ─────────────────────────────────────────────────────

/**
 * Assembles the task string from a template and parameter values.
 *
 * The template uses {paramName} placeholders. Only required params and
 * provided optional params are included.
 */
export function assembleTask(config: SubagentConfig, params: Record<string, string>): string {
  let task = config.taskTemplate;
  const extraParts: string[] = [];

  for (const p of config.parameters) {
    const value = params[p.name];
    const placeholder = `{${p.name}}`;

    if (value) {
      if (task.includes(placeholder)) {
        // Replace placeholder in template with actual value
        task = task.split(placeholder).join(value);
      } else {
        // Param not in template — append with label from description
        const label = p.description.split(".")[0];
        extraParts.push(`${label}: ${value}`);
      }
    } else {
      // Remove unused placeholder lines from template
      task = task
        .split("\n")
        .filter((line) => !line.includes(placeholder))
        .join("\n");
    }
  }

  if (extraParts.length > 0) {
    task = task.trim() + "\n\n" + extraParts.join("\n");
  }

  return task.trim();
}
