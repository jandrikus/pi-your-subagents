/**
 * Config functions for pi-your-subagents.
 *
 * Subagents are defined by config.yml files in ~/.pi/subagents/<name>/.
 * Default subagents ship in the extension source subagents/ directory and
 * are synced to the global directory on session start.
 *
 * System prompt composition (per subagent):
 *  1. replace-system-prompt.md  → use as-is (no default appended)
 *  2. Otherwise: prepend + default + append, joined by "\n\n"
 */

import * as crypto from "node:crypto";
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
  /** @deprecated Replaced by promptSnippet — kept for backward compat with old configs. */
  description?: string;
  promptSnippet: string;
  promptGuidelines: string[];
  /** Tools available to the subagent (e.g. read, grep, bash, write). Empty = unrestricted (all built-in tools). */
  tools: string[];
  model: string; // "" = use parent model
  extensions: string[]; // e.g. ["npm:pi-search-tool"]; empty = --no-extensions
  taskTemplate: string; // e.g. "Examine the following target: {target}\n\nScope: {scope}"
  parameters: SubagentParameter[];
  /** System prompt for the subagent. Comes from the YAML's systemPrompt field. */
  systemPrompt?: string;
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

/** Returns the global subagents directory: ~/.pi/subagents/ */
export function getSubagentsDir(home?: string): string {
  return path.join(home ?? os.homedir(), ".pi", "subagents");
}

/** Returns the source directory for this extension. */
export function getSourceDir(__dirnameOverride?: string): string {
  if (__dirnameOverride !== undefined) return __dirnameOverride;
  return typeof __dirname !== "undefined"
    ? __dirname
    : path.dirname(new URL(import.meta.url).pathname);
}

/** Returns the source subagents directory: <sourceDir>/../subagents/ */
export function getSourceSubagentsDir(sourceDir?: string): string {
  return path.join(sourceDir ?? getSourceDir(), "..", "subagents");
}

// ── Config Loading ────────────────────────────────────────────────────

/**
 * Loads all subagent configs from the given subagents directory.
 *
 * Scans for directories containing a config.yml file. Invalid or missing
 * configs are silently skipped.
 */
export function loadSubagentConfigs(subagentsDir: string): SubagentConfig[] {
  const configs: SubagentConfig[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(subagentsDir, { withFileTypes: true });
  } catch {
    return configs; // directory doesn't exist yet
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const configPath = path.join(subagentsDir, entry.name, "config.yml");
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      const parsed = parseYaml(raw);
      if (!parsed || typeof parsed !== "object") continue;
      const cfg = parsed as Record<string, unknown>;

      // Validate required fields
      if (typeof cfg.name !== "string" || typeof cfg.label !== "string") continue;
      if (!Array.isArray(cfg.parameters)) continue;
      if (!Array.isArray(cfg.promptGuidelines)) continue;
      // tools defaults to empty (unrestricted) if omitted
      if (cfg.tools !== undefined && !Array.isArray(cfg.tools)) continue;

      const config: SubagentConfig = {
        name: cfg.name as string,
        label: cfg.label as string,
        description: typeof cfg.description === "string"
          ? (cfg.description as string).replace(/\s+/g, " ").trim()
          : undefined,
        promptSnippet: typeof cfg.promptSnippet === "string" ? cfg.promptSnippet : "",
        promptGuidelines: cfg.promptGuidelines as string[],
        tools: Array.isArray(cfg.tools) ? (cfg.tools as string[]) : [],
        model: typeof cfg.model === "string" ? (cfg.model as string) : "",
        extensions: Array.isArray(cfg.extensions) ? (cfg.extensions as string[]) : [],
        taskTemplate: typeof cfg.taskTemplate === "string" ? cfg.taskTemplate : "",
        parameters: (cfg.parameters as Array<Record<string, unknown>>).map((p) => ({
          name: p.name as string,
          description: p.description as string,
          required: p.required !== false,
        })),
        systemPrompt: typeof cfg.systemPrompt === "string" ? cfg.systemPrompt : undefined,
      };

      configs.push(config);
    } catch {
      // skip invalid configs
    }
  }

  return configs;
}

// ── System Prompt Loading ─────────────────────────────────────────────

/**
 * Reads non-comment content from a file.
 * Returns null if the file doesn't exist or has only comments/whitespace.
 */
export function readNonCommentContent(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, "utf-8").trim();
    const nonCommentLines = content
      .split("\n")
      .filter((line) => !line.startsWith("#") && line.trim());
    return nonCommentLines.length > 0 ? content : null;
  } catch {
    return null;
  }
}

/**
 * Assembles a subagent system prompt from override files and the config's systemPrompt.
 *
 * Resolution order:
 *  1. replace-system-prompt.md → return as-is
 *  2. Otherwise: prepend-content + systemPrompt + append-content
 *
 * @param agentDir     Path to the subagent directory (~/.pi/subagents/<name>/)
 * @param systemPrompt  The system prompt from the agent's config.yml
 */
export function loadSystemPrompt(agentDir: string, systemPrompt: string): string {
  const replaceContent = readNonCommentContent(path.join(agentDir, "replace-system-prompt.md"));
  if (replaceContent) return replaceContent;

  const prependContent = readNonCommentContent(path.join(agentDir, "prepend-system-prompt.md"));
  const appendContent = readNonCommentContent(path.join(agentDir, "append-system-prompt.md"));

  const parts: string[] = [];
  if (prependContent) parts.push(prependContent);
  parts.push(systemPrompt);
  if (appendContent) parts.push(appendContent);

  return parts.join("\n\n");
}

// ── Default Subagent Sync ─────────────────────────────────────────────

/**
 * Computes a SHA-256 hash of file content for change detection.
 */
function fileHash(filePath: string): string | null {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(content).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Syncs default subagents from the source directory to the global directory.
 *
 * - On first run: copies config.yml from source to global.
 * - On subsequent runs: config.yml in global is never overwritten (user owns it).
 *   The system prompt is now part of config.yml — user customization uses
 *   prepend/append/replace .md files in the global directory.
 */
export function syncDefaultSubagents(
  sourceDir: string,
  globalDir: string,
): void {
  try { fs.mkdirSync(globalDir, { recursive: true }); } catch { /* ok */ }

  let sourceEntries: fs.Dirent[];
  try {
    sourceEntries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return; // no source subagents directory
  }

  for (const entry of sourceEntries) {
    if (!entry.isDirectory()) continue;
    const agentName = entry.name;
    const srcAgentDir = path.join(sourceDir, agentName);
    const globalAgentDir = path.join(globalDir, agentName);

    // Check for config.yml (required for a valid subagent)
    const srcConfig = path.join(srcAgentDir, "config.yml");
    if (!fs.existsSync(srcConfig)) continue;

    try { fs.mkdirSync(globalAgentDir, { recursive: true }); } catch { /* ok */ }

    // Copy config.yml only if it doesn't exist in global (first-time install)
    const globalConfig = path.join(globalAgentDir, "config.yml");
    if (!fs.existsSync(globalConfig)) {
      fs.copyFileSync(srcConfig, globalConfig);
    }
  }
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
        task = task.replace(placeholder, value);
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
