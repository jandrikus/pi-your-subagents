/** Terminal rendering for subagent tool calls, results, and background reports. */

import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";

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
