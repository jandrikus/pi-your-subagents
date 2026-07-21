/**
 * Pure utility functions for pi-your-subagents.
 * Shared across all subagent types.
 */

import * as fs from "node:fs";

// ── Types ─────────────────────────────────────────────────────────────

export interface ScoutUsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  contextWindow?: number;
  turns: number;
}

export interface ScoutProgress {
  status: "pending" | "running" | "completed" | "failed";
  recentTools: Array<{ tool: string; args: string; toolCallId?: string; status: "running" | "done" }>;
  toolCount: number;
  tokens: number;
  contextWindow?: number;
  durationMs: number;
  lastMessage: string;
  error?: string;
}

export interface ScoutResult {
  task: string;
  exitCode: number;
  messages: any[];
  stderr: string;
  usage: ScoutUsageStats;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  progress: ScoutProgress;
}

// ── Throttle ─────────────────────────────────────────────────────────

export function throttle<T extends (...args: any[]) => void>(fn: T, ms: number): T {
  let lastCall = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return ((...args: any[]) => {
    const now = Date.now();
    const remaining = ms - (now - lastCall);
    if (remaining <= 0) {
      lastCall = Date.now();
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      fn(...args);
    } else if (!timer) {
      timer = setTimeout(() => {
        lastCall = Date.now();
        timer = undefined;
        fn(...args);
      }, remaining);
    }
  }) as T;
}

// ── Formatting ────────────────────────────────────────────────────────

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`;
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

export function formatUsageStats(
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens?: number;
    contextWindow?: number;
    turns?: number;
  },
  model?: string,
): string {
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens && usage.contextTokens > 0) {
    const ctxStr = formatContextUsage(usage.contextTokens, usage.contextWindow);
    parts.push(`ctx:${ctxStr}`);
  }
  if (model) parts.push(model);
  return parts.join(" ");
}

export function formatToolPreview(name: string, args: Record<string, any>): string {
  switch (name) {
    case "bash":
      return `$ ${((args.command as string) || "").slice(0, 80)}`;
    case "read":
      return `read ${(args.path as string) || ""}`;
    case "grep":
      return `grep ${(args.pattern as string) || ""}`;
    case "find":
      return `find ${(args.pattern as string) || ""}`;
    case "ls":
      return `ls ${(args.path as string) || "."}`;
    case "search": {
      const q = (args.query as string) || "";
      return `search "${q.slice(0, 60)}${q.length > 60 ? "…" : ""}"`;
    }
    case "fetch": {
      const url = (args.url as string) || "";
      return `fetch ${url.slice(0, 60)}${url.length > 60 ? "…" : ""}`;
    }
    default: {
      const s = JSON.stringify(args);
      return `${name} ${s.slice(0, 60)}`;
    }
  }
}

// ── Message Extraction ────────────────────────────────────────────────

export function extractTextFromContent(content: any): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text)
      .join("\n");
  }
  return "";
}

export function getFinalOutput(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const text = extractTextFromContent(msg.content);
      if (text) return text;
    }
  }
  return "";
}

// ── File Reading ──────────────────────────────────────────────────────

export function readNonCommentContent(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, "utf-8").trim();
    const nonCommentLines = content
      .split("\n")
      .filter((line) => !line.startsWith("#") && line.trim());
    return nonCommentLines.length > 0 ? content : null;
  } catch {
    return null;
  }
}

// ── Summary Building ──────────────────────────────────────────────────

export interface SummaryResult {
  task: string;
  exitCode: number;
  messages: any[];
  stderr: string;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
    contextTokens: number;
    contextWindow?: number;
    turns: number;
  };
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  progress: {
    status: string;
    error?: string;
    durationMs: number;
  };
  /** Final result delivered via the `submit` tool, preferred over trailing prose. */
  submittedText?: string;
  /** Difficulties the agent reported via the `feedback` tool. */
  feedbacks?: string[];
  /** Where this run's feedback was persisted, if any. */
  feedbackDir?: string;
}

export function buildSubagentSummary(
  result: SummaryResult,
  label: string,
  target: string,
  scope: string,
  canceledByUser = false,
): string {
  // Prefer the explicitly submitted result; fall back to the last assistant text.
  const finalOutput = result.submittedText || getFinalOutput(result.messages);
  const isError = result.exitCode !== 0;
  const titleCase = label.charAt(0).toUpperCase() + label.slice(1);

  const parts: string[] = [];

  // Surface any feedback the subagent raised, up front, so the orchestrator acts
  // on it. The full transcript + feedback is persisted at feedbackDir.
  if (result.feedbacks && result.feedbacks.length > 0) {
    parts.push(`⚠ The ${label} reported feedback (a wall or missing capability):`);
    for (const f of result.feedbacks) parts.push(`> ${f.replace(/\n/g, "\n> ")}`);
    if (result.feedbackDir) parts.push(`(saved to ${result.feedbackDir})`);
    parts.push("");
  }

  if (isError) {
    parts.push(`The ${label} failed while examining: ${target}`);
    if (scope) parts.push(`Scope: ${scope}`);
    if (canceledByUser) {
      parts.push(`Status: Canceled by user`);
    }
    const error = result.errorMessage || result.progress.error || result.stderr;
    if (error) parts.push(`Error: ${error}`);
    parts.push("");
    if (finalOutput) {
      parts.push("Partial results:");
      parts.push("");
      parts.push(finalOutput);
    }
  } else {
    parts.push(`The ${label} finished examining: ${target}`);
    if (scope) parts.push(`Scope: ${scope}`);
    if (result.usage.turns > 0) {
      const usageStr = formatUsageStats(result.usage, result.model);
      if (usageStr) parts.push(`Stats: ${usageStr}`);
    }
    if (result.progress.durationMs > 0) {
      parts.push(`Duration: ${formatDuration(result.progress.durationMs)}`);
    }
    parts.push("");
    if (finalOutput) {
      parts.push(`## ${titleCase} Report`);
      parts.push("");
      parts.push(finalOutput);
    } else {
      parts.push("(no findings)");
    }
  }

  return parts.join("\n");
}

/** Deprecated: use buildSubagentSummary instead. */
export function buildScoutSummary(
  result: SummaryResult,
  target: string,
  scope: string,
  canceledByUser = false,
): string {
  return buildSubagentSummary(result, "scout", target, scope, canceledByUser);
}
