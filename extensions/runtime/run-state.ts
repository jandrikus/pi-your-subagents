/**
 * The event reducer: turns a child's RPC event stream into the run state the
 * widget renders and the result carries. Pure and side-effect free, so the whole
 * translation layer is testable by replaying recorded event lines.
 */

import { formatToolPreview } from "../util/format";
import { extractTextFromContent, summarizeProse } from "../util/text";
import type { RunProgress, RunUsage } from "./types";
import type { RpcEvent } from "./rpc-client";

const MAX_TRACKED_TOOLS = 20;
const MAX_TRACKED_TURNS = 20;

export interface RunState {
  progress: RunProgress;
  usage: RunUsage;
  messages: unknown[];
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  /** Result delivered through `submit`. */
  submittedText?: string;
  submitted: boolean;
  feedbacks: string[];
  /** Non-fatal problems worth surfacing (extension errors, declined dialogs). */
  diagnostics: string[];
  /** Tool names called during the turn currently being streamed. */
  pendingToolNames: string[];
}

export function createRunState(): RunState {
  return {
    progress: {
      status: "pending",
      recentTools: [],
      toolCount: 0,
      durationMs: 0,
      lastMessage: "",
      streamingText: "",
      turns: [],
      pendingDialogs: 0,
    },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    messages: [],
    submitted: false,
    feedbacks: [],
    diagnostics: [],
    pendingToolNames: [],
  };
}

interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

/** Applies one RPC event to the state. Unknown events are ignored. */
export function applyEvent(state: RunState, event: RpcEvent): void {
  const { progress } = state;

  switch (event.type) {
    case "agent_start":
      progress.status = "running";
      break;

    case "tool_execution_start": {
      const toolName = String(event.toolName ?? "");
      const args = (event.args ?? {}) as Record<string, unknown>;
      const text = typeof args.text === "string" ? args.text : "";

      // The reporting tools never show up as ordinary child activity: `submit`
      // carries the authoritative result, `feedback` a difficulty to persist.
      if (toolName === "submit") {
        if (text) state.submittedText = text;
        state.submitted = true;
        progress.lastMessage = "Final result submitted.";
        return;
      }
      if (toolName === "feedback") {
        if (text) state.feedbacks.push(text);
        progress.lastMessage = "Subagent reported feedback.";
        return;
      }

      progress.toolCount++;
      progress.recentTools.push({
        toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : undefined,
        tool: toolName,
        args: formatToolPreview(toolName, args),
        status: "running",
      });
      if (progress.recentTools.length > MAX_TRACKED_TOOLS) {
        progress.recentTools.splice(0, progress.recentTools.length - MAX_TRACKED_TOOLS);
      }
      state.pendingToolNames.push(toolName);
      break;
    }

    case "tool_execution_update": {
      const entry = findTool(state, event.toolCallId);
      if (entry && event.args) {
        entry.args = formatToolPreview(String(event.toolName ?? entry.tool), event.args as Record<string, unknown>);
      }
      break;
    }

    case "tool_execution_end": {
      const entry = findTool(state, event.toolCallId);
      if (entry) entry.status = "done";
      break;
    }

    case "message_update": {
      // pi ≥0.84 reports cumulative usage on the event itself; older builds
      // only report it on message_end.
      applyUsageSnapshot(state, event.usage as UsageLike | undefined);
      const delta = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (delta?.type === "text_delta" && delta.delta) progress.streamingText += delta.delta;
      break;
    }

    case "message_end": {
      const message = event.message as
        | { role?: string; usage?: UsageLike; model?: string; stopReason?: string; errorMessage?: string; content?: unknown }
        | undefined;
      if (!message) break;
      state.messages.push(message);
      if (message.role !== "assistant") break;

      state.usage.turns++;
      if (message.usage) {
        state.usage.input += message.usage.input ?? 0;
        state.usage.output += message.usage.output ?? 0;
        state.usage.cacheRead += message.usage.cacheRead ?? 0;
        state.usage.cacheWrite += message.usage.cacheWrite ?? 0;
        state.usage.cost += message.usage.cost?.total ?? 0;
        applyUsageSnapshot(state, message.usage);
      }
      if (!state.model && message.model) state.model = message.model;
      if (message.stopReason) state.stopReason = message.stopReason;
      if (message.errorMessage) {
        state.errorMessage = message.errorMessage;
        progress.error = message.errorMessage;
      }

      const text = extractTextFromContent(message.content);
      if (text.trim()) {
        const prose = summarizeProse(text);
        if (prose) progress.lastMessage = prose;
      }

      const turnText = progress.streamingText || text;
      if (turnText.trim()) {
        progress.turns.push({ text: turnText, tools: [...state.pendingToolNames] });
        if (progress.turns.length > MAX_TRACKED_TURNS) {
          progress.turns.splice(0, progress.turns.length - MAX_TRACKED_TURNS);
        }
      }
      progress.streamingText = "";
      state.pendingToolNames = [];
      break;
    }

    case "auto_retry_start":
      progress.status = "retrying";
      progress.retry = {
        attempt: Number(event.attempt ?? 0),
        maxAttempts: Number(event.maxAttempts ?? 0),
        delayMs: Number(event.delayMs ?? 0),
        errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
      };
      progress.lastMessage = `Transient error — retrying (attempt ${progress.retry.attempt}/${progress.retry.maxAttempts})`;
      break;

    case "auto_retry_end":
      progress.status = "running";
      if (event.success === false) {
        const finalError = typeof event.finalError === "string" ? event.finalError : "retries exhausted";
        state.errorMessage = finalError;
        progress.error = finalError;
      } else {
        progress.retry = undefined;
      }
      break;

    case "compaction_start":
      progress.status = "compacting";
      progress.lastMessage = "Compacting context…";
      break;

    case "compaction_end":
      progress.status = "running";
      if (typeof event.errorMessage === "string" && event.errorMessage) {
        state.diagnostics.push(`compaction failed: ${event.errorMessage}`);
      }
      break;

    case "extension_error":
      state.diagnostics.push(
        `extension error (${String(event.extensionPath ?? "?")} / ${String(event.event ?? "?")}): ${String(event.error ?? "")}`,
      );
      break;

    case "extension_ui_request": {
      if (event.method === "notify" && typeof event.message === "string") {
        progress.lastMessage = event.message;
      }
      break;
    }

    default:
      break;
  }
}

function findTool(state: RunState, toolCallId: unknown) {
  if (typeof toolCallId !== "string") return undefined;
  return state.progress.recentTools.find((t) => t.toolCallId === toolCallId);
}

function applyUsageSnapshot(state: RunState, usage: UsageLike | undefined): void {
  if (!usage) return;
  const total =
    usage.totalTokens ??
    (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (total > 0) state.usage.contextTokens = total;
}

/** Session stats from `get_session_stats`, when the child answered. */
export interface SessionStats {
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  cost?: number;
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null };
}

/**
 * Overwrites the stream-accumulated totals with the child's authoritative
 * numbers. The stream can miss usage a provider only reports at the end, and it
 * never sees the real context-window occupancy.
 */
export function applySessionStats(state: RunState, stats: SessionStats | undefined): void {
  if (!stats) return;
  if (stats.tokens) {
    state.usage.input = stats.tokens.input ?? state.usage.input;
    state.usage.output = stats.tokens.output ?? state.usage.output;
    state.usage.cacheRead = stats.tokens.cacheRead ?? state.usage.cacheRead;
    state.usage.cacheWrite = stats.tokens.cacheWrite ?? state.usage.cacheWrite;
  }
  if (typeof stats.cost === "number") state.usage.cost = stats.cost;
  if (stats.contextUsage) {
    if (typeof stats.contextUsage.tokens === "number") state.usage.contextTokens = stats.contextUsage.tokens;
    if (typeof stats.contextUsage.contextWindow === "number") {
      state.usage.contextWindow = stats.contextUsage.contextWindow;
    }
  }
}
