/**
 * How a subagent child is launched.
 *
 * Both modes run `pi --mode rpc`: a persistent process that takes commands on
 * stdin. The task itself is NOT an argv message — it is sent as a `prompt`
 * command once the child is up, so task size is unbounded and no temp file is
 * needed for it. The appended prompt goes through a file (pi resolves an
 * existing path passed to --append-system-prompt); the agent's identity is
 * applied inside the child instead, so pi's tool roster and guidelines survive.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { SubagentConfig } from "../agents/config";
import { normalizeThinkingLevel } from "../agents/config";
import { REPORTING_TOOL_NAMES } from "../agents/prompt";

// ── pi binary resolution ───────────────────────────────────────────────

export interface PiBinary {
  command: string;
  baseArgs: string[];
}

/**
 * Finds the `pi` entry point to spawn. Prefers re-running the exact script this
 * process was started from (same version as the parent); falls back to the `pi`
 * CLI on PATH when we are running under a generic runtime (node/bun, tests).
 */
export function resolvePiBinary(): PiBinary {
  const currentScript = process.argv[1];
  const isBunVirtual = currentScript?.startsWith("/$bunfs/root/");
  const isTestRunner = !!currentScript && (currentScript.includes("vitest") || currentScript.includes("node_modules"));

  if (currentScript && !isBunVirtual && !isTestRunner && fs.existsSync(currentScript)) {
    try {
      const realEntry = fs.realpathSync(currentScript);
      if (/\.(?:mjs|cjs|js)$/i.test(realEntry)) {
        return { command: process.execPath, baseArgs: [realEntry] };
      }
    } catch {
      /* fall through */
    }
  }

  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  return isGenericRuntime ? { command: "pi", baseArgs: [] } : { command: process.execPath, baseArgs: [] };
}

// ── Argument builders ──────────────────────────────────────────────────

export interface IsolatedArgsInput {
  config: SubagentConfig;
  /**
   * Where the child writes its own session. Omit to run it ephemerally.
   *
   * Kept out of the parent's own session directory root on purpose: pi's
   * session discovery reads `*.jsonl` from one directory and does not recurse,
   * so a subfolder keeps subagent transcripts off `/resume` while leaving them
   * exactly where the run that spawned them can be found.
   */
  sessionDir?: string;
  /** File holding the appended prompt (agent append + parent append + contract). */
  appendPromptPath?: string;
  model?: string;
  thinking?: string;
  /** Path to the child extension providing submit/feedback. */
  childExtensionPath?: string;
}

/**
 * Isolated run: a fresh, ephemeral child that knows nothing but its own
 * instructions. Extension discovery is off so it cannot load the parent's own
 * extension (which would re-register agent tools inside the child); explicitly
 * passed `-e` paths still load.
 */
export function buildIsolatedArgs(input: IsolatedArgsInput): string[] {
  const { config } = input;
  const args = ["--mode", "rpc", "--no-skills", "--no-extensions"];
  if (input.sessionDir) args.push("--session-dir", input.sessionDir);
  else args.push("--no-session");

  for (const ext of config.extensions) args.push("-e", ext);
  if (input.childExtensionPath) args.push("-e", input.childExtensionPath);

  // Empty tools = unrestricted. When restricted, submit/feedback must be
  // allowlisted too — pi's --tools filter applies to extension tools as well.
  if (config.tools.length > 0) {
    args.push("--tools", [...config.tools, ...REPORTING_TOOL_NAMES].join(","));
  }

  if (input.appendPromptPath) args.push("--append-system-prompt", input.appendPromptPath);
  if (input.model) args.push("--model", input.model);

  const thinking = normalizeThinkingLevel(input.thinking) || config.thinking;
  if (thinking) args.push("--thinking", thinking);

  return args;
}

export interface ForkArgsInput {
  /** Session file (or serialized branch) to fork from. */
  source: string;
  /**
   * True when the parent had no session file, so `source` is a throwaway
   * serialization. pi rejects `--fork` together with `--no-session`, so the
   * child is pointed at the temporary directory instead of the project's
   * session store — it forks, but leaves nothing behind.
   */
  ephemeral: boolean;
  model?: string;
  thinking?: string;
}

/**
 * Fork run: deliberately minimal. Every flag omitted here is a flag that would
 * change the child's system prompt and cost us the provider's prompt cache —
 * the agent's specialization rides in the leading user message instead, and its
 * toolset is enforced at runtime by the in-process guard (see index.ts).
 * `--thinking` only alters reasoning parameters, not the prompt prefix, so it is safe.
 */
export function buildForkArgs(input: ForkArgsInput): string[] {
  const args = ["--mode", "rpc", "--fork", input.source];
  if (input.ephemeral) args.push("--session-dir", path.dirname(input.source));
  if (input.model) args.push("--model", input.model);
  const thinking = normalizeThinkingLevel(input.thinking);
  if (thinking) args.push("--thinking", thinking);
  return args;
}
