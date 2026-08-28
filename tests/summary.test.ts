/** The report a finished run hands back to the orchestrator. */

import { describe, expect, it } from "vitest";

import { buildRunSummary, capOutput, finalOutput } from "../extensions/runtime/summary";
import type { SubagentResult } from "../extensions/runtime/types";

function makeResult(overrides: Partial<SubagentResult> = {}): SubagentResult {
  return {
    task: "Examine ./src",
    exitCode: 0,
    messages: [],
    stderr: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    progress: {
      status: "completed",
      recentTools: [],
      pendingDialogs: 0,
      toolCount: 0,
      durationMs: 0,
      lastMessage: "",
      streamingText: "",
      turns: [],
    },
    feedbacks: [],
    nudges: 0,
    aborted: false,
    ...overrides,
  };
}

const ctx = { label: "scout", target: "./src", scope: "auth" };

describe("finalOutput", () => {
  it("prefers the submitted text over trailing prose", () => {
    const result = makeResult({
      submittedText: "submitted report",
      messages: [{ role: "assistant", content: [{ type: "text", text: "chatter" }] }],
    });
    expect(finalOutput(result)).toBe("submitted report");
  });

  it("falls back to the last assistant message", () => {
    const result = makeResult({ messages: [{ role: "assistant", content: [{ type: "text", text: "chatter" }] }] });
    expect(finalOutput(result)).toBe("chatter");
  });
});

describe("buildRunSummary", () => {
  it("reports success with the target, stats, and the report body", () => {
    const result = makeResult({
      submittedText: "## Findings\n- one",
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 2 },
      progress: { ...makeResult().progress, durationMs: 1500 },
    });
    const summary = buildRunSummary(result, ctx);
    expect(summary).toContain("The scout finished working on: ./src");
    expect(summary).toContain("Scope: auth");
    expect(summary).toContain("Stats: 2 turns ↑1.0k ↓100");
    expect(summary).toContain("Duration: 1.5s");
    expect(summary).toContain("## Scout Report");
    expect(summary).toContain("- one");
  });

  it("flags a result that never went through submit", () => {
    const result = makeResult({ messages: [{ role: "assistant", content: [{ type: "text", text: "prose" }] }] });
    expect(buildRunSummary(result, ctx)).toContain("never called `submit`");
  });

  it("calls empty output a non-result, not a clean bill of health", () => {
    const summary = buildRunSummary(makeResult(), ctx);
    expect(summary).toContain("produced no output");
    expect(summary).toContain("NOT a finding");
    expect(summary).not.toContain("no findings");
  });

  it("leads with feedback and points at the saved run", () => {
    const result = makeResult({
      submittedText: "partial",
      feedbacks: ["I needed write access"],
      feedbackDir: "/home/u/.pi/agents/feedback/run-1",
    });
    const summary = buildRunSummary(result, ctx);
    expect(summary.startsWith("⚠ The scout reported feedback")).toBe(true);
    expect(summary).toContain("> I needed write access");
    expect(summary).toContain("/home/u/.pi/agents/feedback/run-1");
  });

  it("distinguishes a failure from a user stop, and keeps partial output", () => {
    const failed = buildRunSummary(
      makeResult({ exitCode: 1, errorMessage: "provider exploded", submittedText: "half a report" }),
      ctx,
    );
    expect(failed).toContain("failed while working on: ./src");
    expect(failed).toContain("Error: provider exploded");
    expect(failed).toContain("Partial results:");
    expect(failed).toContain("half a report");

    const stopped = buildRunSummary(makeResult({ exitCode: 1, aborted: true }), ctx);
    expect(stopped).toContain("was stopped before it finished");
    expect(stopped).toContain("(no output was produced)");
  });
});

describe("capOutput", () => {
  it("passes short output through untouched", () => {
    expect(capOutput("small")).toBe("small");
  });

  it("truncates output that would flood the parent's context", () => {
    const huge = "line\n".repeat(200_000);
    const capped = capOutput(huge);
    expect(capped.length).toBeLessThan(huge.length);
  });

  it("tells the orchestrator that it cut, so a partial report is not read as complete", () => {
    const capped = capOutput("line\n".repeat(200_000));
    expect(capped).toContain("[Truncated.");
    expect(capped).toContain("Do not treat this as the complete report");
  });

  it("keeps a prefix when one oversized line would otherwise truncate to nothing", () => {
    const oneLine = "x".repeat(500_000);
    const capped = capOutput(oneLine);
    expect(capped.startsWith("xxxx")).toBe(true);
    expect(capped).toContain("[Truncated.");
  });
});
