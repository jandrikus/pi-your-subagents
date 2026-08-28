/**
 * Control panel overlay (Ctrl+Shift+N).
 *
 * Lists every configured agent, marks the ones running right now with live
 * stats, and lets the user stop a selected run or all of them. It reads the
 * live RunRegistry, so a stop here is the same cooperative stop the runner
 * performs internally — no copies, no drift.
 */

import * as path from "node:path";

import { Box, Key, Text, matchesKey } from "@earendil-works/pi-tui";

import type { ConfigError, SubagentConfig } from "../agents/config";
import type { PendingAsk } from "../ask-queue";
import type { RunRegistry } from "../registry";
import { formatDuration } from "../util/format";
import { clip } from "../util/text";

const PANEL_WIDTH = 68;

export interface ControlPanelOptions {
  theme: any;
  done: (result: string) => void;
  /** Agent files that failed to parse — shown so a typo does not just vanish. */
  errors?: ConfigError[];
  /**
   * Questions subagents are waiting on, so one is never only reachable by luck.
   * Read on every frame: one can arrive while the panel is open.
   */
  getAsks?: () => PendingAsk[];
}

/** Returned by the panel when the user chose to answer a waiting question. */
export const OPEN_ASK = "open-ask";

export function createControlPanel(
  configs: SubagentConfig[],
  registry: RunRegistry,
  { theme, done, errors = [], getAsks = () => [] }: ControlPanelOptions,
) {
  let selected = 0;

  const renderPanel = () => {
    const runs = registry.list();
    const asks = getAsks();
    if (runs.length > 0) selected = Math.min(selected, runs.length - 1);
    else selected = 0;

    const panel = new Box(0, 0, (s: string) => theme.bg("customMessageBg", s));
    const title = "Subagents";
    const count = `${configs.length} available · ${runs.length} running`;
    const dashes = "─".repeat(Math.max(0, PANEL_WIDTH - title.length - count.length - 12));
    panel.addChild(
      new Text(
        theme.fg("accent", theme.bold(`┌─── ${title} `)) +
          theme.fg("dim", count) +
          theme.fg("accent", theme.bold(` ${dashes}┐`)),
        1,
        0,
      ),
    );
    panel.addChild(new Text("", 0, 0));

    if (asks.length > 0) {
      panel.addChild(new Text(`  ${theme.fg("accent", theme.bold("Waiting on you"))}`, 0, 0));
      for (const ask of asks) {
        const waited = formatDuration(Date.now() - ask.askedAt);
        panel.addChild(
          new Text(
            `  ${theme.fg("accent", "?")} ${theme.fg("accent", theme.bold(`[${ask.label}]`))}  ` +
              theme.fg("text", clip(ask.summary, 38)),
            0,
            0,
          ),
        );
        panel.addChild(
          new Text(`      ${theme.fg("dim", `${ask.open ? "on screen" : "waiting"} · ${waited}`)}`, 0, 0),
        );
      }
      panel.addChild(new Text("", 0, 0));
    }

    if (runs.length > 0) {
      panel.addChild(new Text(`  ${theme.fg("accent", theme.bold("Running"))}`, 0, 0));
      runs.forEach((run, index) => {
        const marker = index === selected ? theme.fg("accent", "❯") : " ";
        const status = run.stoppedByUser ? theme.fg("error", "■") : theme.fg("warning", "⟳");
        const duration = formatDuration(Date.now() - run.startTime);
        const mode = run.background ? "bg" : "fg";
        panel.addChild(
          new Text(
            `  ${marker} ${status} ${theme.fg("accent", theme.bold(`[${run.config.label}]`))}  ` +
              theme.fg("text", clip(run.target, 38)),
            0,
            0,
          ),
        );
        const meta = [
          run.scope ? clip(run.scope, 30) : "",
          run.model ?? "",
          `${run.handle.state.progress.toolCount} tools`,
          duration,
          mode,
        ]
          .filter(Boolean)
          .join(" · ");
        panel.addChild(new Text(`      ${theme.fg("dim", meta)}`, 0, 0));
      });
      panel.addChild(new Text("", 0, 0));
    }

    panel.addChild(new Text(`  ${theme.fg("accent", theme.bold("Available"))}`, 0, 0));
    if (configs.length === 0) {
      panel.addChild(new Text(theme.fg("muted", "  No subagents configured"), 0, 0));
    }
    for (const config of configs) {
      const running = runs.filter((r) => r.config.name === config.name).length;
      const state = running > 0 ? theme.fg("warning", `${running} running`) : theme.fg("muted", "idle");
      panel.addChild(
        new Text(
          `  ${theme.fg("dim", "○")} ${theme.fg("accent", theme.bold(`[${config.label}]`))}  ${state}`,
          0,
          0,
        ),
      );
      if (config.promptSnippet) {
        panel.addChild(new Text(`      ${theme.fg("dim", clip(config.promptSnippet, 52))}`, 0, 0));
      }
    }
    if (errors.length > 0) {
      panel.addChild(new Text("", 0, 0));
      panel.addChild(new Text(`  ${theme.fg("error", theme.bold("Failed to load"))}`, 0, 0));
      for (const error of errors) {
        panel.addChild(
          new Text(
            `  ${theme.fg("error", "!")} ${theme.fg("text", path.basename(error.file))} ` +
              theme.fg("dim", clip(error.message, 44)),
            0,
            0,
          ),
        );
      }
    }
    panel.addChild(new Text("", 0, 0));

    const keys: string[] = [];
    if (runs.length > 0) {
      keys.push(
        theme.fg("accent", "[↑/↓]") + theme.fg("dim", " select"),
        theme.fg("accent", "[S]") + theme.fg("dim", " stop"),
        theme.fg("accent", "[A]") + theme.fg("dim", " stop all"),
      );
    }
    if (asks.some((ask) => !ask.open)) {
      keys.push(theme.fg("accent", "[Q]") + theme.fg("dim", " answer question"));
    }
    keys.push(theme.fg("muted", "[Esc] close"));
    const actions = keys.join("  ");
    panel.addChild(new Text(`  ${actions}`, 0, 0));
    panel.addChild(new Text("", 0, 0));
    panel.addChild(new Text(theme.fg("accent", `└${"─".repeat(PANEL_WIDTH - 1)}┘`), 0, 0));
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

      // Answering is offered whether or not anything is still running: a
      // question can outlive nothing but itself.
      if (matchesKey(data, "q") && getAsks().some((ask) => !ask.open)) {
        done(OPEN_ASK);
        return;
      }

      const runs = registry.list();
      if (runs.length === 0) return;

      if (matchesKey(data, Key.up)) {
        selected = (selected - 1 + runs.length) % runs.length;
      } else if (matchesKey(data, Key.down)) {
        selected = (selected + 1) % runs.length;
      } else if (matchesKey(data, "s")) {
        const run = runs[selected];
        if (run) registry.stop(run.id);
        done("stopped");
      } else if (matchesKey(data, "a")) {
        registry.stopAll();
        done("stopped-all");
      }
    },
  };
}
