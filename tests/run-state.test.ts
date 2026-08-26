/**
 * The RPC event reducer — replayed against recorded-shaped event streams, so
 * the whole translation layer is verified without spawning a child.
 */

import { describe, expect, it } from "vitest";

import { applyEvent, applySessionStats, createRunState } from "../extensions/runtime/run-state";
import type { RpcEvent } from "../extensions/runtime/rpc-client";

function replay(events: RpcEvent[]) {
  const state = createRunState();
  for (const event of events) applyEvent(state, event);
  return state;
}

const assistantMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    model: "deepseek-v4-flash-vision-exp",
    usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, totalTokens: 126, cost: { total: 0.001 } },
    ...extra,
  },
});

describe("tool activity", () => {
  it("tracks calls, updates their preview, and marks them done", () => {
    const state = replay([
      { type: "agent_start" },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: "./a.ts" } },
      { type: "tool_execution_update", toolCallId: "c1", toolName: "read", args: { path: "./b.ts" } },
      { type: "tool_execution_end", toolCallId: "c1", toolName: "read" },
    ]);

    expect(state.progress.status).toBe("running");
    expect(state.progress.toolCount).toBe(1);
    expect(state.progress.recentTools[0]).toMatchObject({ tool: "read", args: "read ./b.ts", status: "done" });
  });

  it("keeps only the most recent tool calls", () => {
    const events: RpcEvent[] = [];
    for (let i = 0; i < 30; i++) {
      events.push({ type: "tool_execution_start", toolCallId: `c${i}`, toolName: "ls", args: {} });
    }
    const state = replay(events);
    expect(state.progress.toolCount).toBe(30);
    expect(state.progress.recentTools).toHaveLength(20);
  });
});

describe("reporting tools", () => {
  it("captures a submitted result without counting it as tool activity", () => {
    const state = replay([
      { type: "tool_execution_start", toolCallId: "c1", toolName: "submit", args: { text: "the report" } },
    ]);
    expect(state.submitted).toBe(true);
    expect(state.submittedText).toBe("the report");
    expect(state.progress.toolCount).toBe(0);
  });

  it("collects every feedback the agent raised", () => {
    const state = replay([
      { type: "tool_execution_start", toolName: "feedback", args: { text: "no write access" } },
      { type: "tool_execution_start", toolName: "feedback", args: { text: "task was ambiguous" } },
    ]);
    expect(state.feedbacks).toEqual(["no write access", "task was ambiguous"]);
    expect(state.submitted).toBe(false);
  });
});

describe("messages and usage", () => {
  it("accumulates usage per assistant turn and records the model", () => {
    const state = replay([assistantMessage("first"), assistantMessage("second")]);
    expect(state.usage.turns).toBe(2);
    expect(state.usage.input).toBe(200);
    expect(state.usage.output).toBe(40);
    expect(state.usage.cost).toBeCloseTo(0.002);
    expect(state.usage.contextTokens).toBe(126);
    expect(state.model).toBe("deepseek-v4-flash-vision-exp");
    expect(state.messages).toHaveLength(2);
  });

  it("takes live context tokens from message_update usage (pi ≥0.84)", () => {
    const state = replay([
      { type: "message_update", usage: { totalTokens: 4242 }, assistantMessageEvent: { type: "text_delta", delta: "hi" } },
    ]);
    expect(state.usage.contextTokens).toBe(4242);
    expect(state.progress.streamingText).toBe("hi");
  });

  it("turns streamed text into a completed turn and clears the stream", () => {
    const state = replay([
      { type: "tool_execution_start", toolCallId: "c1", toolName: "grep", args: { pattern: "x" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Looking " } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "around" } },
      assistantMessage("Looking around"),
    ]);
    expect(state.progress.turns).toEqual([{ text: "Looking around", tools: ["grep"] }]);
    expect(state.progress.streamingText).toBe("");
    expect(state.progress.lastMessage).toBe("Looking around");
  });

  it("surfaces an assistant error message", () => {
    const state = replay([assistantMessage("", { stopReason: "error", errorMessage: "429 rate limited" })]);
    expect(state.stopReason).toBe("error");
    expect(state.errorMessage).toBe("429 rate limited");
    expect(state.progress.error).toBe("429 rate limited");
  });
});

describe("retry, compaction, and diagnostics", () => {
  it("follows pi's own auto-retry through to success", () => {
    const state = replay([
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "overloaded" },
    ]);
    expect(state.progress.status).toBe("retrying");
    expect(state.progress.retry).toMatchObject({ attempt: 1, maxAttempts: 3 });

    applyEvent(state, { type: "auto_retry_end", success: true, attempt: 2 });
    expect(state.progress.status).toBe("running");
    expect(state.progress.retry).toBeUndefined();
  });

  it("records a final retry failure as the run error", () => {
    const state = replay([
      { type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 0 },
      { type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" },
    ]);
    expect(state.errorMessage).toBe("529 overloaded");
  });

  it("tracks compaction and collects extension errors", () => {
    const state = replay([
      { type: "compaction_start", reason: "threshold" },
      { type: "compaction_end", reason: "threshold", aborted: false },
      { type: "extension_error", extensionPath: "/x.ts", event: "tool_call", error: "boom" },
    ]);
    expect(state.progress.status).toBe("running");
    expect(state.diagnostics[0]).toContain("boom");
  });

  it("shows a child extension's notification as the status line", () => {
    const state = replay([
      { type: "extension_ui_request", id: "1", method: "notify", message: "indexing…" },
    ]);
    expect(state.progress.lastMessage).toBe("indexing…");
  });
});

describe("applySessionStats", () => {
  it("overwrites stream totals with the child's authoritative numbers", () => {
    const state = replay([assistantMessage("done")]);
    applySessionStats(state, {
      tokens: { input: 999, output: 111, cacheRead: 7, cacheWrite: 3 },
      cost: 0.5,
      contextUsage: { tokens: 5000, contextWindow: 128_000, percent: 4 },
    });
    expect(state.usage).toMatchObject({ input: 999, output: 111, cost: 0.5, contextTokens: 5000, contextWindow: 128_000 });
  });

  it("leaves the state alone when the child did not answer", () => {
    const state = replay([assistantMessage("done")]);
    applySessionStats(state, undefined);
    expect(state.usage.input).toBe(100);
  });
});
