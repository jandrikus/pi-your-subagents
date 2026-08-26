/**
 * Every piece of prose this extension puts in front of an LLM:
 *   - the orchestration block injected into the PARENT's system prompt,
 *   - the reporting-tools contract handed to every CHILD,
 *   - task assembly, the forked child's leading user message, and the nudge
 *     we send when a child forgets to call `submit`.
 */

import type { SubagentConfig } from "./config";

// ── Parent side ────────────────────────────────────────────────────────

/**
 * Cross-cutting rules on HOW to use subagents. Deliberately agent-agnostic:
 * the live roster comes from each tool's promptSnippet and the per-agent rules
 * from its YAML `promptGuidelines`, so this block never drifts out of sync with
 * what is installed. Constant text → the parent's prompt stays cache-stable.
 */
export const ORCHESTRATION_BLOCK = `## Subagents

You can delegate work to subagents — specialized helpers exposed as the subagent tools listed under "Available tools". Each carries its own guidelines for when and how to use it; follow those.

General rules:
- Delegate focused, well-scoped work (reconnaissance, review, research) to the most specific subagent rather than doing it yourself.
- Give each subagent a complete, self-contained task — it cannot ask you follow-up questions mid-run.
- While a subagent is doing work for you, do not duplicate that work yourself.

When to delegate vs. do it yourself:
- A subagent earns its overhead only when ALL of these hold: the work is genuinely separable, its raw output (file dumps, search results, long traces) would otherwise crowd your own context, and it benefits from a fresh specialized window. If it is not all three, just do the work inline — a subagent runs a full fresh session (~4× the tokens of inline work) and is often slower, not faster. The payoff is context isolation, not speed.
- Match fan-out to the task: one subagent for a focused lookup, two-to-four for a direct comparison, more only for genuinely broad research. Do not spawn a swarm for simple work, and do not delegate something you could answer in a couple of steps yourself.
- Coding work is usually interdependent and parallelizes worse than research — prefer a sequential explore → change → review flow over many parallel coding agents. Read-only reconnaissance (before non-trivial changes) and review (after them) are the strongest fits for delegation.

Every subagent tool accepts three control arguments:
  - \`background\` (default false): when false, the call blocks and the result is returned inline in this turn — use it when you need the answer to continue. When true, the subagent runs detached and its result arrives in a later turn — use it for fire-and-forget work or to run several subagents in parallel. After spawning a background subagent, end your turn; do not poll or wait — you are woken when it finishes.
  - \`fork\` (default false): when true, the subagent inherits this entire conversation as context — use it when the task only makes sense with the full history. When false, it runs isolated with just its own instructions and the task you provide — use it for self-contained work.
  - \`thinking\` (default: the agent's YAML \`thinking\` level, or inherit the parent's): sets the reasoning/thinking level for this subagent's run — \`off\`, \`minimal\`, \`low\`, \`medium\`, \`high\`, \`xhigh\`, or \`max\`. Raise it (\`high\`/\`xhigh\`/\`max\`) for hard analysis, lower it (\`low\`/\`minimal\`/\`off\`) for quick recon or cost savings.`;

/**
 * A guideline line stating this agent's defaults, computed from the config so it
 * can never drift from actual behavior. Appended to the agent's YAML guidelines.
 */
export function buildDefaultsGuideline(config: SubagentConfig): string {
  const background = config.background
    ? "runs in the background by default (its result is delivered in a later turn — end your turn after spawning it)"
    : "runs in the foreground by default (its result is returned inline in the same turn)";
  const fork = config.fork
    ? "forks the parent conversation by default (it inherits the full context)"
    : "runs isolated by default (it gets only its own instructions and the task you provide)";
  const thinking = config.thinking
    ? `thinks at level \`${config.thinking}\` by default`
    : "inherits the parent's thinking level by default";
  return `The \`${config.name}\` subagent ${background}, ${fork}, and ${thinking}. Override per call with the \`background\`, \`fork\`, and \`thinking\` arguments.`;
}

// ── Child side ─────────────────────────────────────────────────────────

/** Tools every subagent has, on top of its allowlist. */
export const REPORTING_TOOL_NAMES = ["submit", "feedback"] as const;

/**
 * The reporting contract. Injected into the child's instructions — the isolated
 * child's appended system prompt, or the forked child's leading user message —
 * never into a promptSnippet, so it never enters the cached system-prompt roster.
 */
export const REPORTING_CONTRACT = [
  "## Reporting back",
  "",
  "Two tools are always available to you, regardless of your other tools:",
  "",
  "- `submit(text)` — deliver your FINAL result. Call it exactly once, when you are done, with your complete answer/report as `text`. This is how your result reaches the orchestrator; prefer it over ending in plain prose. After you submit you are finished.",
  "- `feedback(text)` — use ONLY when you hit a wall: missing context, a tool you needed but did not have, an ambiguous or impossible task, or anything the orchestrator should know about how this went. Describe the problem and what would have helped. This is for difficulties, not for your normal result.",
].join("\n");

/** Sent as a follow-up turn when a child stops without submitting. */
export const SUBMIT_NUDGE =
  "You stopped without delivering a result. Call the `submit` tool now, exactly once, " +
  "with your complete final answer as `text`. Do not do any further work — just submit " +
  "what you have.";

/** Parsable block telling a forked agent the constraints it actually runs under. */
export function buildDeviationsBlock(config: SubagentConfig): string {
  if (config.tools.length === 0) return ""; // unrestricted — nothing to declare
  return [
    `‹pi-subagent role="${config.name}"›`,
    `allowed-tools: ${config.tools.join(", ")}`,
    "‹/pi-subagent›",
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
 * instructions ride in the leading user message — so both fields concatenate.
 */
export function agentPromptText(config: SubagentConfig): string {
  return [config.replaceSystemPrompt, config.appendSystemPrompt]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n\n");
}

/** Leading user message for a forked child: instructions + constraints + task. */
export function buildForkUserMessage(config: SubagentConfig, task: string): string {
  const parts = [agentPromptText(config)];
  const deviations = buildDeviationsBlock(config);
  if (deviations) parts.push(deviations);
  parts.push(REPORTING_CONTRACT, "---", `Task: ${task}`);
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Appended system prompt for an isolated child: the agent's own append, the
 * forwarded parent append (opt-out per agent), then the reporting contract.
 */
export function buildIsolatedAppendPrompt(config: SubagentConfig, parentAppend: string): string {
  const parts: string[] = [];
  if (config.appendSystemPrompt.trim()) parts.push(config.appendSystemPrompt.trim());
  if (config.includeParentAppendSystemPrompt && parentAppend.trim()) parts.push(parentAppend.trim());
  parts.push(REPORTING_CONTRACT);
  return parts.join("\n\n");
}

// ── Task assembly ──────────────────────────────────────────────────────

/**
 * Fills the agent's `taskTemplate` from the tool-call arguments.
 * `{param}` placeholders are substituted; a provided parameter with no
 * placeholder is appended as `Label: value`; lines holding the placeholder of an
 * omitted parameter are dropped.
 */
export function assembleTask(config: SubagentConfig, params: Record<string, unknown>): string {
  let task = config.taskTemplate;
  const extras: string[] = [];

  for (const param of config.parameters) {
    const raw = params[param.name];
    const value = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw);
    const placeholder = `{${param.name}}`;

    if (value) {
      if (task.includes(placeholder)) {
        task = task.split(placeholder).join(value);
      } else {
        extras.push(`${param.description.split(".")[0] || param.name}: ${value}`);
      }
    } else {
      task = task
        .split("\n")
        .filter((line) => !line.includes(placeholder))
        .join("\n");
    }
  }

  if (extras.length > 0) task = `${task.trim()}\n\n${extras.join("\n")}`;
  return task.trim();
}
