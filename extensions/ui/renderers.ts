/** Terminal rendering for subagent tool calls, results, and background reports. */

import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

import type { AskRecord } from "../runtime/ask-protocol";
import { finalOutput } from "../runtime/summary";
import type { SubagentResult } from "../runtime/types";
import {
  contextColor,
  formatContextUsage,
  formatDuration,
  formatTokens,
  formatUsageStats,
} from "../util/format";
import { clip, firstLines } from "../util/text";

/** Details attached to a tool result / background message so renderers can be rich. */
export interface SubagentDetails {
  agent: string;
  label: string;
  task: string;
  target: string;
  scope: string;
  status: "started" | "completed" | "failed" | "stopped";
  result?: SubagentResult;
}

export const BACKGROUND_MESSAGE_TYPE = "subagent-result";

/**
 * Session entry type for a question a subagent put to the user.
 *
 * An entry, not a message: it is a record of what was decided, durable and
 * scrollable, but it never enters the LLM's context. The subagent already
 * carries the answer into its own report, so putting it in the prompt as well
 * would pay tokens to say the same thing twice.
 */
export const ASK_ENTRY_TYPE = "subagent-ask";

/** Custom message carrying a subagent's question to the orchestrator. */
export const QUESTION_MESSAGE_TYPE = "subagent-question";

/**
 * The question as the orchestrator receives it.
 *
 * Collapsed it is a single line: the model reads the full text, but the user
 * mostly needs to know that a subagent is waiting and on what. The instructions
 * to the model make up most of the body and are worth hiding by default.
 */
export function renderQuestionMessage(
  content: string,
  details: { handle?: string; label?: string } | undefined,
  expanded: boolean,
  theme: any,
) {
  const box = new Box(1, 0, (t: string) => theme.bg("customMessageBg", t));
  const label = details?.label ?? "A subagent";
  const handle = details?.handle ? theme.fg("dim", ` (${details.handle})`) : "";
  box.addChild(
    new Text(
      `${theme.fg("accent", "?")} ${theme.fg("toolTitle", theme.bold(label))}${handle} ` +
        theme.fg("dim", "— asks the orchestrator"),
      0,
      0,
    ),
  );

  // The questions, without the call-syntax instructions meant for the model.
  const asked = content
    .split("\n")
    .filter((line) => line.startsWith("- ["))
    .map((line) => line.slice(2));
  if (!expanded) {
    for (const line of asked) box.addChild(new Text(`  ${theme.fg("text", clip(line, 72))}`, 0, 0));
    if (asked.length === 0) box.addChild(new Text(`  ${theme.fg("dim", "(expand for the question)")}`, 0, 0));
    return box;
  }

  for (const line of content.split("\n")) box.addChild(new Text(`  ${theme.fg("dim", line)}`, 0, 0));
  return box;
}

/**
 * A subagent's question and the answer it was given.
 *
 * Collapsed it is one line per question; expanded it also shows the question
 * text, so the record still makes sense to someone reading the session later
 * who never saw the overlay.
 */
export function renderAskRecord(record: AskRecord, expanded: boolean, theme: any) {
  const box = new Box(1, 0, (t: string) => theme.bg("customMessageBg", t));
  const count = record.lines.length;
  const who = record.answeredBy === "orchestrator" ? "answered by the orchestrator" : "answered";
  const outcome =
    record.outcome === "answered"
      ? theme.fg("dim", `${who} in ${formatDuration(record.waitedMs)}`)
      : record.outcome === "cancelled"
        ? theme.fg("warning", "dismissed")
        : theme.fg("dim", "nobody available");

  box.addChild(
    new Text(
      `${theme.fg("accent", "?")} ${theme.fg("toolTitle", theme.bold(record.label))} ` +
        theme.fg("dim", `asked ${count} question${count === 1 ? "" : "s"} — `) +
        outcome,
      0,
      0,
    ),
  );
  if (record.context) box.addChild(new Text(`  ${theme.fg("dim", clip(record.context, 72))}`, 0, 0));

  for (const line of record.lines) {
    if (expanded) box.addChild(new Text(`  ${theme.fg("dim", clip(line.prompt, 72))}`, 0, 0));
    const mark = line.answer ? theme.fg("success", "✓") : theme.fg("dim", "—");
    const answer = line.answer ? theme.fg("text", line.answer) : theme.fg("dim", "no answer");
    box.addChild(new Text(`  ${mark} ${theme.fg("accent", line.label)}: ${answer}`, 0, 0));
    if (line.note) box.addChild(new Text(`      ${theme.fg("dim", `↳ ${line.note}`)}`, 0, 0));
  }
  return box;
}

/** One-line call header: `Scout ./src/auth [full file]`. */
export function renderCall(label: string, args: Record<string, unknown>, theme: any) {
  const target = pickString(args, ["target", "goal", "query", "topic"]) || "…";
  const scope = pickString(args, ["scope", "focus", "context"]);

  let text = theme.fg("toolTitle", theme.bold(`${label} `)) + theme.fg("accent", clip(target, 40));
  if (scope) text += theme.fg("muted", ` [${clip(scope, 40)}]`);
  return new Text(text, 0, 0);
}

/** Full tool-result view (collapsed and expanded). */
export function renderResult(
  details: SubagentDetails | undefined,
  fallbackText: string,
  expanded: boolean,
  theme: any,
) {
  if (!details) return new Text(fallbackText || "(no output)", 0, 0);

  if (details.status === "started") {
    const container = new Container();
    container.addChild(
      new Text(
        theme.fg("warning", "⟳ ") +
          theme.fg("toolTitle", theme.bold(details.label)) +
          theme.fg("accent", " — running in background"),
        0,
        0,
      ),
    );
    if (details.target) {
      container.addChild(new Text(theme.fg("dim", "  Target: ") + theme.fg("text", details.target), 0, 0));
    }
    if (details.scope) {
      container.addChild(new Text(theme.fg("dim", "  Scope:  ") + theme.fg("text", details.scope), 0, 0));
    }
    container.addChild(new Spacer(1));
    container.addChild(
      new Text(theme.fg("warning", `Results will arrive when the ${details.label} finishes.`), 0, 0),
    );
    return container;
  }

  const result = details.result;
  if (!result) return new Text(fallbackText || "(no output)", 0, 0);

  const failed = result.exitCode !== 0;
  const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
  const output = finalOutput(result);
  const header =
    `${icon} ${theme.fg("toolTitle", theme.bold(details.label))}` +
    theme.fg("dim", result.model ? ` (${result.model})` : "") +
    ` — ${theme.fg("dim", `${result.progress.toolCount} tools · ${formatDuration(result.progress.durationMs)}`)}`;

  if (!expanded) {
    const container = new Container();
    container.addChild(new Text(header, 0, 0));
    if (output) container.addChild(new Text(theme.fg("text", firstLines(output, 5)), 0, 0));
    return container;
  }

  const container = new Container();
  container.addChild(
    new Text(header + (failed && result.stopReason ? ` ${theme.fg("error", `[${result.stopReason}]`)}` : ""), 0, 0),
  );

  if (failed && (result.errorMessage || result.progress.error)) {
    container.addChild(new Text(theme.fg("error", `Error: ${result.errorMessage || result.progress.error}`), 0, 0));
  }

  if (result.feedbacks.length > 0) {
    container.addChild(new Spacer(1));
    for (const feedback of result.feedbacks) {
      container.addChild(new Text(theme.fg("warning", `⚠ ${clip(feedback, 300)}`), 0, 0));
    }
  }

  const tools = result.progress.recentTools.slice(-10);
  if (tools.length > 0) {
    container.addChild(new Spacer(1));
    for (const tool of tools) {
      container.addChild(
        new Text(`  ${theme.fg("muted", tool.tool)}: ${theme.fg("dim", tool.args)}`, 0, 0),
      );
    }
  }

  container.addChild(new Spacer(1));
  if (output) container.addChild(new Markdown(output.trim(), 0, 0, getMarkdownTheme()));
  else container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));

  const usageLine = renderUsageLine(result, theme);
  if (usageLine) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(usageLine, 0, 0));
  }
  // Where the subagent's own transcript is. Shown here rather than in the
  // summary the orchestrator reads: it is for the person auditing the run, and
  // a path in the prompt is tokens the model has no use for.
  if (result.sessionFile) {
    container.addChild(new Text(theme.fg("dim", `Transcript: ${result.sessionFile}`), 0, 0));
  }
  return container;
}

/** Renderer for the follow-up message a background subagent posts when it finishes. */
export function renderBackgroundMessage(
  content: string,
  details: SubagentDetails | undefined,
  expanded: boolean,
  theme: any,
) {
  const failed = details?.result ? details.result.exitCode !== 0 : details?.status === "failed";
  const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
  const label = details?.label ?? "subagent";
  let text = `${icon} ${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("accent", failed ? "failed" : "completed")}`;

  if (details?.result) {
    const usage = formatUsageStats(details.result.usage, details.result.model);
    if (usage) text += `\n${theme.fg("dim", usage)}`;
  }

  const box = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
  box.addChild(new Text(text, 0, 0));
  if (expanded && content) {
    box.addChild(new Spacer(1));
    box.addChild(new Markdown(content, 0, 0, getMarkdownTheme()));
    if (details?.result?.sessionFile) {
      box.addChild(new Text(theme.fg("dim", `Transcript: ${details.result.sessionFile}`), 0, 0));
    }
  } else {
    box.addChild(new Text(theme.fg("text", firstLines(content || "(no content)", 5)), 0, 0));
  }
  return box;
}

function renderUsageLine(result: SubagentResult, theme: any): string {
  const parts: string[] = [];
  const { usage } = result;
  if (usage.turns) parts.push(theme.fg("dim", `${usage.turns} turn${usage.turns === 1 ? "" : "s"}`));
  if (usage.input) parts.push(theme.fg("dim", `↑${formatTokens(usage.input)}`));
  if (usage.output) parts.push(theme.fg("dim", `↓${formatTokens(usage.output)}`));
  if (usage.cacheRead) parts.push(theme.fg("dim", `R${formatTokens(usage.cacheRead)}`));
  if (usage.cacheWrite) parts.push(theme.fg("dim", `W${formatTokens(usage.cacheWrite)}`));
  if (usage.cost) parts.push(theme.fg("dim", `$${usage.cost.toFixed(4)}`));
  if (usage.contextTokens > 0) {
    parts.push(
      theme.fg(
        contextColor(usage.contextTokens, usage.contextWindow),
        formatContextUsage(usage.contextTokens, usage.contextWindow),
      ),
    );
  }
  return parts.join(" ");
}

export function pickString(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}
