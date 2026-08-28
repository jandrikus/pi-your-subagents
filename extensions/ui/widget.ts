/**
 * The live progress widget shown while a subagent runs.
 *
 * It is a pure view over `RunState`: the runner owns the data and only tells the
 * widget "something changed" through the RunObserver interface, so the runner
 * itself carries no TUI knowledge and stays testable headless.
 */

import { Box, Text } from "@earendil-works/pi-tui";

import type { SubagentConfig } from "../agents/config";
import type { RunState } from "../runtime/run-state";
import type { RunObserver } from "../runtime/types";
import { contextColor, formatContextUsage, formatDuration, formatTokens } from "../util/format";
import { clip } from "../util/text";

const VISIBLE_TOOLS = 5;
const TURN_PREVIEW_CHARS = 500;
const TURN_PREVIEW_LINES = 10;

/** The slice of pi's ExtensionUIContext this widget needs. */
export interface WidgetUi {
  setWidget: (id: string, factory: unknown) => void;
  setStatus: (key: string, text: string | undefined) => void;
  getToolsExpanded: () => boolean;
  theme: { fg: (color: string, text: string) => string };
}

/**
 * Attaches a widget for one run. Returns a RunObserver; `dispose()` always
 * clears the widget and status entry, whatever the outcome of the run.
 */
export function createRunWidget(
  ui: WidgetUi | undefined,
  config: SubagentConfig,
  state: RunState,
  startTime: number,
): RunObserver & { widgetId: string } {
  const widgetId = `subagent-${config.name}-${startTime}-${Math.random().toString(36).slice(2, 8)}`;
  let tui: { requestRender?: () => void } | undefined;
  let disposed = false;

  if (!ui) return { widgetId, update() {}, dispose() {} };

  try {
    ui.setWidget(widgetId, (tuiRef: { requestRender?: () => void }, theme: any) => {
      tui = tuiRef;
      return {
        render: () => renderWidget(config, state, startTime, ui.getToolsExpanded(), theme),
        setExpanded: () => tui?.requestRender?.(),
        invalidate: () => {},
      };
    });
    ui.setStatus(config.name, ui.theme.fg("warning", `⟳ ${config.name}`));
  } catch {
    /* no TUI attached (SDK/headless) — the run still works, it just isn't drawn */
  }

  return {
    widgetId,
    update() {
      tui?.requestRender?.();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        ui.setWidget(widgetId, undefined);
        ui.setStatus(config.name, undefined);
      } catch {
        /* already gone */
      }
    },
  };
}

function renderWidget(
  config: SubagentConfig,
  state: RunState,
  startTime: number,
  expanded: boolean,
  theme: any,
): string[] {
  const { progress, usage } = state;
  const box = new Box(1, 0, (t: string) => theme.bg("customMessageBg", t));
  const duration = formatDuration(Date.now() - startTime);

  // ── Header ──
  const running = progress.status === "running" || progress.status === "retrying" || progress.status === "compacting";
  // A subagent blocked on a question is silent, and silence otherwise reads as
  // "stuck" here. Say what it is actually waiting for, and say it first.
  const asking = progress.pendingDialogs > 0;
  const waiting = running && !asking && progress.toolCount === 0 && !progress.streamingText;
  const icon =
    progress.status === "failed" ? "✗"
      : progress.status === "completed" ? "✓"
      : asking ? "?"
      : progress.status === "retrying" ? "⟲"
      : waiting ? "⏳"
      : "⟳";
  const iconColor =
    progress.status === "failed" ? "error"
      : progress.status === "completed" ? "success"
      : asking ? "accent"
      : progress.status === "retrying" ? "warning"
      : waiting ? "dim"
      : "warning";

  const stateNote =
    asking
      ? ` · asks you a question${progress.pendingDialogs > 1 ? ` (${progress.pendingDialogs})` : ""}`
      : progress.status === "retrying" && progress.retry
      ? ` · retry ${progress.retry.attempt}/${progress.retry.maxAttempts}`
      : progress.status === "compacting" ? " · compacting"
      : waiting ? " · waiting for LLM…"
      : "";
  const modelStr = state.model ? theme.fg("dim", ` (${state.model})`) : "";

  box.addChild(
    new Text(
      `${theme.fg(iconColor, icon)} ${theme.fg("toolTitle", theme.bold(config.name))}${modelStr} — ` +
        theme.fg("dim", `${progress.toolCount} tools · ${duration}${stateNote}`),
      0,
      0,
    ),
  );

  if (expanded) {
    for (const turn of progress.turns) {
      box.addChild(new Text(theme.fg("accent", "─── Turn ───"), 0, 0));
      if (turn.tools.length > 0) {
        box.addChild(new Text(theme.fg("dim", `  Tools: ${turn.tools.join(", ")}`), 0, 0));
      }
      const preview = clip(turn.text, TURN_PREVIEW_CHARS).split("\n");
      for (const line of preview.slice(0, TURN_PREVIEW_LINES)) {
        box.addChild(new Text(`  ${theme.fg("text", line)}`, 0, 0));
      }
      if (preview.length > TURN_PREVIEW_LINES) {
        box.addChild(new Text(theme.fg("muted", "  … (truncated)"), 0, 0));
      }
    }

    if (progress.streamingText) {
      box.addChild(new Text(theme.fg("warning", "─── Streaming ───"), 0, 0));
      const tail = progress.streamingText.slice(-TURN_PREVIEW_CHARS).split("\n").slice(-TURN_PREVIEW_LINES);
      for (const line of tail) box.addChild(new Text(`  ${theme.fg("text", line)}`, 0, 0));
    }

    const tools = progress.recentTools.slice(-VISIBLE_TOOLS);
    if (tools.length > 0) box.addChild(new Text(theme.fg("accent", "─── Tools ───"), 0, 0));
    for (const tool of tools) {
      box.addChild(new Text(`  ${toolLine(tool, theme)}`, 0, 0));
    }
  } else {
    const tools = progress.recentTools.slice(-VISIBLE_TOOLS);
    const hidden = progress.recentTools.length - tools.length;
    if (hidden > 0) box.addChild(new Text(theme.fg("muted", `  … ${hidden} earlier`), 0, 0));
    for (const tool of tools) box.addChild(new Text(toolLine(tool, theme), 0, 0));
    if (progress.lastMessage) {
      box.addChild(new Text(theme.fg("text", clip(progress.lastMessage, 100)), 0, 0));
    }
  }

  // ── Usage ──
  const parts: string[] = [];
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
  if (parts.length) box.addChild(new Text(parts.join(" "), 0, 0));

  if (progress.error) box.addChild(new Text(theme.fg("error", `Error: ${clip(progress.error, 200)}`), 0, 0));

  const lines = box.render(process.stdout.columns || 80);
  lines.push("");
  return lines;
}

function toolLine(tool: { tool: string; args: string; status: string }, theme: any): string {
  const marker = tool.status === "running" ? theme.fg("warning", "▸ ") : "  ";
  return `${marker}${theme.fg("muted", tool.tool)}: ${theme.fg("dim", tool.args)}`;
}
