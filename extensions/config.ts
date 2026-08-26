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
  /**
   * Replaces pi's generated core prompt (persona + tools list + guidelines) via
   * --system-prompt. Empty = keep pi's core. At least one of this or
   * appendSystemPrompt must be non-empty, or the agent is skipped.
   */
  replaceSystemPrompt: string;
  /** Appended after the core (or after replaceSystemPrompt) via --append-system-prompt. Empty = nothing extra. */
  appendSystemPrompt: string;
  /** Forward the parent agent's own --append-system-prompt into the child. Default true. */
  includeParentAppendSystemPrompt: boolean;
  /**
   * Default for the `fork` arg. When true, the subagent forks the parent's
   * conversation (inherits full context, cache-preserving) instead of running
   * isolated. The parent LLM can override per call. Default: false.
   */
  fork: boolean;
  /**
   * Default for the `background` arg. When true, the subagent runs detached and
   * delivers its result in a later turn. When false (default), the tool call
   * blocks and returns the result inline. The parent LLM can override per call.
   */
  background: boolean;
  /**
   * Default thinking (reasoning) level, passed to the child via `--thinking`.
   * One of: off, minimal, low, medium, high, xhigh, max. Empty (default) =
   * inherit the parent's current level (no `--thinking` flag). The parent LLM
   * can override per call via the reserved `thinking` control arg.
   */
  thinking: string;
}

// ── Thinking Level ───────────────────────────────────────────────────

/** Valid reasoning/thinking levels a subagent child can run at (pi `--thinking`). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * Trims and returns a thinking level if it is one of the known levels, else "".
 * Used both at YAML-parse time (so a bad `thinking` value degrades to "inherit
 * parent" rather than reaching the child's `--thinking` flag) and when emitting
 * the flag, so an invalid per-call value never reaches the child CLI.
 */
export function normalizeThinkingLevel(level: unknown): string {
  if (typeof level !== "string") return "";
  const t = level.trim();
  return (THINKING_LEVELS as readonly string[]).includes(t) ? t : "";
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
    if (!Array.isArray(cfg.parameters)) return null;
    if (!Array.isArray(cfg.promptGuidelines)) return null;
    if (cfg.tools !== undefined && !Array.isArray(cfg.tools)) return null;

    // System prompt: `replaceSystemPrompt` → --system-prompt, `appendSystemPrompt`
    // → --append-system-prompt. `systemPrompt` is the old single field, kept as a
    // back-compat alias for appendSystemPrompt. At least one must be non-empty.
    const replaceSystemPrompt = typeof cfg.replaceSystemPrompt === "string" ? cfg.replaceSystemPrompt : "";
    const appendSystemPrompt =
      typeof cfg.appendSystemPrompt === "string"
        ? cfg.appendSystemPrompt
        : typeof cfg.systemPrompt === "string"
          ? (cfg.systemPrompt as string)
          : "";
    if (!replaceSystemPrompt.trim() && !appendSystemPrompt.trim()) return null;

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
      replaceSystemPrompt,
      appendSystemPrompt,
      includeParentAppendSystemPrompt: cfg.includeParentAppendSystemPrompt !== false,
      fork: cfg.fork === true,
      background: cfg.background === true,
      thinking: normalizeThinkingLevel(cfg.thinking),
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

// ── Always-Available Subagent Tools ───────────────────────────────────
//
// `submit` and `feedback` are provided to every subagent on top of its declared
// `tools`, independent of the allowlist. They are registered WITHOUT a
// promptSnippet/promptGuidelines so pi omits them from the system-prompt tool
// roster — which keeps a forked child's system prompt byte-identical to the
// parent's. The behavior lives parent-side in the subagent runner, which watches
// the child's JSON event stream for these calls. See feedback-tools.ts.

/** Names of the always-available tools, allowlisted into every restricted run. */
export const FEEDBACK_TOOL_NAMES = ["submit", "feedback"] as const;

/**
 * Prose telling the subagent how to use submit/feedback. Injected into the
 * agent's instructions — the isolated child's appended system prompt, or the
 * forked child's leading user message — NEVER into a promptSnippet, so it never
 * enters the cached system-prompt roster.
 */
export const FEEDBACK_USAGE = [
  "## Reporting back",
  "",
  "Two tools are always available to you, regardless of your other tools:",
  "",
  "- `submit(text)` — deliver your FINAL result. Call it exactly once, when you are done, with your complete answer/report as `text`. This is how your result reaches the orchestrator; prefer it over ending in plain prose. After you submit you are finished.",
  "- `feedback(text)` — use ONLY when you hit a wall: missing context, a tool you needed but did not have, an ambiguous or impossible task, or anything the orchestrator should know about how this went. Describe the problem and what would have helped. This is for difficulties, not for your normal result.",
].join("\n");

// ── Pi Arg Builder ────────────────────────────────────────────────────

/** Maximum length for inlining the task string (longer → temp file). */
export const TASK_INLINE_LIMIT = 8000;

/**
 * Builds the `pi` CLI argument array for spawning a subagent child process.
 *
 * @param config            SubagentConfig (tools, extensions, taskTemplate)
 * @param replacePath       Absolute path to the system prompt temp file (--system-prompt)
 * @param appendPath        Absolute path to the appended prompt temp file (--append-system-prompt)
 * @param model             Optional model override
 * @param task              The full assembled task string
 * @param taskPath          If task is long, path to the already-written task file
 * @param childExtensionPath Path to the lean child extension (feedback/submit tools)
 * @param thinking          Optional reasoning/thinking level (--thinking); empty = inherit the parent's
 */
export function buildSubagentArgs(
  config: SubagentConfig,
  replacePath: string | undefined,
  appendPath: string | undefined,
  model: string | undefined,
  task: string,
  taskPath?: string,
  childExtensionPath?: string,
  thinking?: string,
): string[] {
  const args: string[] = [
    "--mode", "json",
    "-p",
    "--no-session",
    "--no-skills",
    // Discovery off — isolated children load ONLY what we pass explicitly below.
    // (Explicit -e still works under --no-extensions.) This keeps the child lean
    // and prevents it from auto-loading the parent's own extension (which would
    // re-register the agent tools and inject orchestration into the child).
    "--no-extensions",
  ];

  // Declared extensions still load via explicit -e even with --no-extensions.
  for (const ext of config.extensions) {
    args.push("-e", ext);
  }

  // Lean child extension that provides the always-available feedback/submit tools.
  if (childExtensionPath) {
    args.push("-e", childExtensionPath);
  }

  // Tools — empty means unrestricted (all built-ins + the child ext's tools).
  // When restricted, the always-available feedback/submit must be allowlisted too,
  // or pi's --tools filter would strip them (it applies to extension tools as well).
  if (config.tools.length > 0) {
    args.push("--tools", [...config.tools, ...FEEDBACK_TOOL_NAMES].join(","));
  }

  // System prompt — replaceSystemPrompt swaps pi's generated core; appendPath
  // (agent append + forwarded parent append + feedback usage) layers on top.
  if (replacePath) args.push("--system-prompt", replacePath);
  if (appendPath) args.push("--append-system-prompt", appendPath);

  // Model
  if (model) {
    args.push("--model", model);
  }

  // Thinking / reasoning level — empty means inherit the parent's (no flag),
  // like the parent would do if it omitted `--thinking`. Validate so a bad
  // per-call value never reaches the child's `--thinking` (which would warn
  // on stderr and degrade the widget state). Falls back to the YAML default.
  const effThinking = normalizeThinkingLevel(thinking) || config.thinking;
  if (effThinking) {
    args.push("--thinking", effThinking);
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

// ── Fork Mode ─────────────────────────────────────────────────────────
//
// In fork mode the child pi process forks the parent's session (--fork) so it
// inherits the full conversation as context. To keep the system-prompt prefix
// byte-identical to the parent's — which is what lets the provider reuse the
// prompt cache — we must NOT pass --append-system-prompt or any tool/skill/
// extension flag that would alter that prefix. Instead:
//   1. The agent's systemPrompt + a tool-restriction notice ride in the leading
//      user message (buildForkUserMessage).
//   2. The restriction is actually ENFORCED at runtime by the in-process
//      tool_call guard the child registers when PI_SUBAGENT_ALLOWED_TOOLS is set
//      (see index.ts). The notice just keeps the model from wasting turns on
//      tools it cannot use.

/**
 * Computes a guideline line stating the agent's default fork/background behavior,
 * derived from the actual config values so it can never drift from them. Appended
 * to the agent's promptGuidelines at registration (see index.ts). Names the tool
 * explicitly, since guideline bullets are injected flat with no tool prefix.
 */
export function buildDefaultsGuideline(config: SubagentConfig): string {
  const bg = config.background
    ? "runs in the background by default (its result is delivered in a later turn — end your turn after spawning it)"
    : "runs in the foreground by default (its result is returned inline in the same turn)";
  const fk = config.fork
    ? "forks the parent conversation by default (it inherits the full context)"
    : "runs isolated by default (it gets only its own instructions and the task you provide)";
  const th = config.thinking
    ? `thinks at level \`${config.thinking}\` by default`
    : "inherits the parent's thinking level by default";
  return `The \`${config.name}\` subagent ${bg}, ${fk}, and ${th}. Override per call with the \`background\`, \`fork\`, and \`thinking\` arguments.`;
}

/** Sentinel-wrapped, parsable block telling the forked agent its real constraints. */
export function buildDeviationsBlock(config: SubagentConfig): string {
  if (!config.tools || config.tools.length === 0) return ""; // unrestricted — nothing to declare
  return [
    `‹pi-subagent role="${config.name}"›`,
    `allowed-tools: ${config.tools.join(", ")}`,
    `‹/pi-subagent›`,
    "You are running as a forked subagent: the entire conversation above is your" +
      " context. Only the tools listed above are available to you — every other" +
      " tool, including spawning further subagents, is disabled and will be" +
      " blocked if you attempt it. Work within this toolset and reply with your" +
      " final result.",
  ].join("\n");
}

/**
 * The agent's own instruction text. In fork mode the replace/append distinction
 * is moot — the child inherits the parent's exact prompt prefix and the agent's
 * instructions ride in the leading user message — so both fields are concatenated.
 */
export function agentPromptText(config: SubagentConfig): string {
  return [config.replaceSystemPrompt, config.appendSystemPrompt]
    .filter((s) => s && s.trim())
    .join("\n\n");
}

/**
 * Builds the leading user message for a forked subagent:
 * the agent's system prompt + the tool deviations notice + the task.
 */
export function buildForkUserMessage(config: SubagentConfig, task: string): string {
  const parts: string[] = [agentPromptText(config).trim()];
  const deviations = buildDeviationsBlock(config);
  if (deviations) parts.push(deviations);
  // submit/feedback are real, always-available tools in the forked child too —
  // described here (in the user message) rather than the system prompt, so the
  // forked prompt prefix stays identical to the parent's (prompt-cache parity).
  parts.push(FEEDBACK_USAGE);
  parts.push("---");
  parts.push(`Task: ${task}`);
  return parts.join("\n\n");
}

/**
 * Builds the `pi` CLI args for a forked subagent. Deliberately minimal — every
 * omitted flag preserves system-prompt parity with the parent (cache reuse).
 *
 * @param source        Session file (or serialized branch) to fork from
 * @param ephemeral     When true (parent had no session file) add --no-session
 * @param model         Model to run with (default: parent's, for cache parity)
 * @param message       The leading user message
 * @param messagePath   If the message is long, path to the already-written file
 * @param thinking      Optional reasoning/thinking level (--thinking); empty = inherit the parent's
 */
export function buildForkSubagentArgs(
  source: string,
  ephemeral: boolean,
  model: string | undefined,
  message: string,
  messagePath?: string,
  thinking?: string,
): string[] {
  const args: string[] = ["--mode", "json", "-p", "--fork", source];

  if (ephemeral) args.push("--no-session");
  if (model) args.push("--model", model);
  // Thinking only alters the request's reasoning parameters, not the prompt
  // prefix, so it keeps the forked child cache-compatible with the parent.
  const effThinking = normalizeThinkingLevel(thinking);
  if (effThinking) args.push("--thinking", effThinking);

  if (message.length > TASK_INLINE_LIMIT && messagePath) {
    args.push(`@${messagePath}`);
  } else {
    args.push(message);
  }

  return args;
}

/**
 * Serializes a session branch (header + entries) to JSONL text in pi's v3
 * format, so an ephemeral (unsaved) parent conversation can still be used as a
 * `--fork` source. Entries are written chronologically (root → leaf).
 */
export function serializeSessionBranch(opts: {
  sessionId: string;
  cwd: string;
  timestamp: string;
  entries: unknown[];
}): string {
  const header = {
    type: "session",
    version: 3,
    id: opts.sessionId,
    timestamp: opts.timestamp,
    cwd: opts.cwd,
  };
  const lines = [JSON.stringify(header), ...opts.entries.map((e) => JSON.stringify(e))];
  return lines.join("\n") + "\n";
}
