/**
 * The text a finished run hands back to the orchestrating LLM. This is the only
 * thing most parents ever see of a subagent, so it leads with what matters:
 * feedback first (the agent hit a wall), then the result, then the stats.
 */

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";

import { formatDuration, formatUsageStats } from "../util/format";
import { getFinalOutput } from "../util/text";
import type { SubagentResult } from "./types";

export interface SummaryContext {
  label: string;
  /** Short description of what the agent was pointed at, for the first line. */
  target: string;
  scope?: string;
}

/** The agent's deliverable: its `submit` text, else its last assistant message. */
export function finalOutput(result: Pick<SubagentResult, "submittedText" | "messages">): string {
  return result.submittedText?.trim() || getFinalOutput(result.messages);
}

/** Caps a deliverable so one subagent cannot flood the parent's context. */
export function capOutput(text: string): string {
  if (text.length <= DEFAULT_MAX_BYTES) return text;
  const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  return truncation.truncated ? truncation.content : text;
}

export function buildRunSummary(result: SubagentResult, ctx: SummaryContext): string {
  const output = capOutput(finalOutput(result));
  const failed = result.exitCode !== 0;
  const title = ctx.label.charAt(0).toUpperCase() + ctx.label.slice(1);
  const parts: string[] = [];

  // Feedback goes first: it tells the orchestrator the run was constrained.
  if (result.feedbacks.length > 0) {
    parts.push(`⚠ The ${ctx.label} reported feedback (a wall or missing capability):`);
    for (const feedback of result.feedbacks) parts.push(`> ${feedback.replace(/\n/g, "\n> ")}`);
    if (result.feedbackDir) parts.push(`(saved to ${result.feedbackDir})`);
    parts.push("");
  }

  if (failed) {
    parts.push(
      result.aborted
        ? `The ${ctx.label} was stopped before it finished: ${ctx.target}`
        : `The ${ctx.label} failed while working on: ${ctx.target}`,
    );
    if (ctx.scope) parts.push(`Scope: ${ctx.scope}`);
    const error = result.errorMessage || result.progress.error || result.stderr;
    if (error) parts.push(`Error: ${error}`);
    parts.push("");
    if (output) {
      parts.push("Partial results:", "", output);
    } else {
      parts.push("(no output was produced)");
    }
    return parts.join("\n");
  }

  parts.push(`The ${ctx.label} finished working on: ${ctx.target}`);
  if (ctx.scope) parts.push(`Scope: ${ctx.scope}`);
  const stats = formatUsageStats(result.usage, result.model);
  if (stats) parts.push(`Stats: ${stats}`);
  if (result.progress.durationMs > 0) parts.push(`Duration: ${formatDuration(result.progress.durationMs)}`);
  if (!result.submittedText && output) {
    // Worth flagging: an agent that never called `submit` may have stopped mid-thought.
    parts.push("Note: the subagent never called `submit`; the text below is its last message.");
  }
  parts.push("");
  parts.push(output ? `## ${title} Report\n\n${output}` : "(no findings)");
  return parts.join("\n");
}
