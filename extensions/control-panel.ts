/**
 * Control panel overlay for managing subagents.
 *
 * Shows ALL discovered subagent types with their descriptions and
 * marks which are currently running with live duration. Only active
 * subagents get Stop/Cancel actions.
 *
 * Uses the pi-tui Component interface with handleInput for keyboard control.
 */

import { Box, Text, Key, matchesKey } from "@earendil-works/pi-tui";
import type { SubagentConfig } from "./config";
import { formatDuration } from "./utils";

// ── Types ─────────────────────────────────────────────────────────────

export interface ActiveSubagent {
  name: string;
  target: string;
  scope: string;
  startTime: number;
  model?: string;
  stopped: boolean;
  abort: () => void;
}

export interface ScoutPanelOptions {
  theme: any;
  done: (result: string) => void;
}

const PANEL_WIDTH = 68;

export function createControlPanel(
  subagentConfigs: SubagentConfig[],
  activeSubagents: Map<string, ActiveSubagent>,
  options: ScoutPanelOptions,
) {
  const { theme, done } = options;
  const hasRunning = activeSubagents.size > 0;

  const renderPanel = () => {
    const panel = new Box(0, 0, (s: string) => theme.bg("customMessageBg", s));

    // ── Header ──
    const title = "Subagents";
    const count = `${subagentConfigs.length} available`;
    const dashes = "─".repeat(Math.max(0, PANEL_WIDTH - title.length - count.length - 12));
    panel.addChild(new Text(
      theme.fg("accent", theme.bold(`┌─── ${title} `)) +
        theme.fg("dim", count) +
        theme.fg("accent", theme.bold(` ${dashes}┐`)),
      1, 0,
    ));
    panel.addChild(new Text("", 0, 0));

    if (subagentConfigs.length === 0) {
      panel.addChild(new Text(theme.fg("muted", "  No subagents configured"), 0, 0));
      panel.addChild(new Text("", 0, 0));
    } else {
      // Find active instances for each config
      for (const config of subagentConfigs) {
        const activeInstances = [...activeSubagents.values()]
          .filter((a) => a.name === config.label);

        if (activeInstances.length > 0) {
          // Running — show each instance
          for (const agent of activeInstances) {
            const target = agent.target.length > 40
              ? agent.target.slice(0, 37) + "..."
              : agent.target;
            const scope = agent.scope.length > 40
              ? agent.scope.slice(0, 37) + "..."
              : agent.scope;
            const duration = formatDuration(Date.now() - agent.startTime);
            const modelStr = agent.model ? theme.fg("dim", ` · ${agent.model}`) : "";

            panel.addChild(new Text(
              `  ${theme.fg("warning", "⟳")} ${theme.fg("accent", theme.bold(`[${config.label}]`))}  ${theme.fg("text", target)}`,
              0, 0,
            ));
            panel.addChild(new Text(
              `      ${theme.fg("dim", scope)}${modelStr}${theme.fg("dim", " · ")}${duration}`,
              0, 0,
            ));
          }
        } else {
          // Idle — show name and prompt snippet
          const desc = (config.promptSnippet || config.description || config.label).length > 52
            ? (config.promptSnippet || config.description || config.label).slice(0, 49) + "..."
            : (config.promptSnippet || config.description || config.label);

          panel.addChild(new Text(
            `  ${theme.fg("dim", "○")} ${theme.fg("accent", theme.bold(`[${config.label}]`))}  ${theme.fg("muted", "idle")}`,
            0, 0,
          ));
          panel.addChild(new Text(
            `      ${theme.fg("dim", desc)}`,
            0, 0,
          ));
        }
      }
      panel.addChild(new Text("", 0, 0));
    }

    // ── Actions ──
    if (hasRunning) {
      const actions = [
        theme.fg("accent", "[S]top") + theme.fg("dim", " pause"),
        theme.fg("accent", "[C]ancel") + theme.fg("dim", " kill"),
        theme.fg("accent", "[A]stop all"),
      ].join("  ");
      panel.addChild(new Text(`  ${actions}`, 0, 0));
    }
    panel.addChild(new Text(`  ${theme.fg("muted", "[Esc]close")}`, 0, 0));
    panel.addChild(new Text("", 0, 0));

    // ── Footer ──
    const footer = "─".repeat(PANEL_WIDTH - 1);
    panel.addChild(new Text(theme.fg("accent", `└${footer}┘`), 0, 0));

    return panel;
  };

  let panel = renderPanel();

  return {
    render(width: number): string[] {
      panel = renderPanel();
      return panel.render(width);
    },
    invalidate(): void {
      panel.invalidate();
    },
    handleInput(data: string): void {
      if (matchesKey(data, Key.escape)) {
        done("closed");
        return;
      }
      if (!hasRunning) return;

      if (matchesKey(data, "s")) {
        for (const [, agent] of activeSubagents) {
          agent.stopped = true;
          agent.abort();
        }
        done("stopped");
      } else if (matchesKey(data, "c")) {
        for (const [, agent] of activeSubagents) {
          agent.abort();
        }
        done("canceled");
      } else if (matchesKey(data, "a")) {
        for (const [, agent] of activeSubagents) {
          agent.stopped = true;
          agent.abort();
        }
        done("stopped-all");
      }
    },
  };
}
