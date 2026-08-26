/** Pure display formatters shared by the widget, renderers, and summaries. */

import type { RunUsage } from "../runtime/types";

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.floor((ms % 60_000) / 1000)}s`;
}

export function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/** Theme color key for a context-window fill ratio. */
export function contextColor(tokens: number, contextWindow: number | undefined): string {
  const pct = contextWindow ? (tokens / contextWindow) * 100 : 0;
  return pct > 90 ? "error" : pct > 70 ? "warning" : "dim";
}

/** One-line usage summary: `3 turns ↑12k ↓1.2k R8k W1k $0.0123 ctx:6.0%/200k model`. */
export function formatUsageStats(usage: RunUsage, model?: string): string {
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens > 0) {
    parts.push(`ctx:${formatContextUsage(usage.contextTokens, usage.contextWindow)}`);
  }
  if (model) parts.push(model);
  return parts.join(" ");
}

/** Compact, human-readable preview of a child tool call for the live widget. */
export function formatToolPreview(name: string, args: Record<string, unknown>): string {
  const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : String(v));
  const clip = (v: string, n: number): string => (v.length > n ? `${v.slice(0, n)}…` : v);

  switch (name) {
    case "bash":
      return `$ ${clip(str(args.command), 80)}`;
    case "read":
      return `read ${str(args.path)}`;
    case "write":
      return `write ${str(args.path)}`;
    case "edit":
      return `edit ${str(args.path)}`;
    case "grep":
      return `grep ${clip(str(args.pattern), 60)}`;
    case "find":
      return `find ${clip(str(args.pattern), 60)}`;
    case "ls":
      return `ls ${str(args.path) || "."}`;
    case "search":
      return `search "${clip(str(args.query), 60)}"`;
    case "fetch":
      return `fetch ${clip(str(args.url), 60)}`;
    case "submit":
      return "submit final result";
    case "feedback":
      return `feedback ${clip(str(args.text), 60)}`;
    default:
      return `${name} ${clip(JSON.stringify(args ?? {}), 60)}`;
  }
}
