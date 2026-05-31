/**
 * P0 unit tests for pi-agentic-scout utility functions.
 *
 * Pure functions — no LLM, no pi CLI, no network.
 * All tests run in milliseconds.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  formatTokens,
  formatDuration,
  formatContextUsage,
  formatUsageStats,
  formatToolPreview,
  extractTextFromContent,
  getFinalOutput,
  readNonCommentContent,
  buildScoutSummary,
  throttle,
} from "../extensions/utils";
import type { ScoutResult } from "../extensions/utils";

// ── Helpers ──────────────────────────────────────────────────────────

function makeScoutResult(overrides: Partial<ScoutResult> = {}): ScoutResult {
  return {
    task: "Examine ./src",
    exitCode: 0,
    messages: [],
    stderr: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      contextTokens: 0,
      turns: 0,
    },
    progress: {
      status: "completed",
      recentTools: [],
      toolCount: 0,
      tokens: 0,
      durationMs: 0,
      lastMessage: "",
    },
    ...overrides,
  };
}

function assistantMsg(text: string) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

// ══════════════════════════════════════════════════════════════════════
// formatTokens
// ══════════════════════════════════════════════════════════════════════

describe("formatTokens", () => {
  it("returns raw number for values under 1000", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(1)).toBe("1");
    expect(formatTokens(500)).toBe("500");
    expect(formatTokens(999)).toBe("999");
  });

  it("returns decimal k for 1000–9999", () => {
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(1500)).toBe("1.5k");
    expect(formatTokens(9999)).toBe("10.0k"); // 9.999 rounds to 10.0
  });

  it("returns integer k for 10000–999999", () => {
    expect(formatTokens(10000)).toBe("10k");
    expect(formatTokens(15000)).toBe("15k");
    expect(formatTokens(500000)).toBe("500k");
    expect(formatTokens(999999)).toBe("1000k"); // 999.999 rounds to 1000
  });

  it("returns decimal M for 1M+", () => {
    expect(formatTokens(1000000)).toBe("1.0M");
    expect(formatTokens(2500000)).toBe("2.5M");
    expect(formatTokens(50000000)).toBe("50.0M");
  });
});

// ══════════════════════════════════════════════════════════════════════
// formatDuration
// ══════════════════════════════════════════════════════════════════════

describe("formatDuration", () => {
  it("returns ms for values under 1000", () => {
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(1)).toBe("1ms");
    expect(formatDuration(500)).toBe("500ms");
    expect(formatDuration(999)).toBe("999ms");
  });

  it("returns decimal seconds for 1s–59.999s", () => {
    expect(formatDuration(1000)).toBe("1.0s");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(30000)).toBe("30.0s");
    expect(formatDuration(59999)).toBe("60.0s"); // 59.999 rounds
  });

  it("returns m+s for 60s+", () => {
    expect(formatDuration(60000)).toBe("1m0s");
    expect(formatDuration(90000)).toBe("1m30s");
    expect(formatDuration(125000)).toBe("2m5s");
    expect(formatDuration(3600000)).toBe("60m0s");
  });
});

// ══════════════════════════════════════════════════════════════════════
// formatContextUsage
// ══════════════════════════════════════════════════════════════════════

describe("formatContextUsage", () => {
  describe("without contextWindow", () => {
    it("shows raw token count when < 1000", () => {
      expect(formatContextUsage(500, undefined)).toBe("500 ctx");
    });

    it("formats k when >= 1000", () => {
      expect(formatContextUsage(2000, undefined)).toBe("2.0k ctx");
    });
  });

  describe("with contextWindow", () => {
    it("shows percentage of k-sized window", () => {
      // 100/64000*100 = 0.156 → "0.2%"
      expect(formatContextUsage(100, 64000)).toBe("0.2%/64k");
    });

    it("shows percentage of M-sized window", () => {
      expect(formatContextUsage(100000, 1000000)).toBe("10.0%/1.0M");
    });

    it("handles zero tokens", () => {
      expect(formatContextUsage(0, 64000)).toBe("0.0%/64k");
    });

    it("handles full context", () => {
      expect(formatContextUsage(64000, 64000)).toBe("100.0%/64k");
    });
  });
});

// ══════════════════════════════════════════════════════════════════════
// formatUsageStats
// ══════════════════════════════════════════════════════════════════════

describe("formatUsageStats", () => {
  it("returns empty string when all fields are zero/falsy", () => {
    expect(formatUsageStats({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })).toBe("");
  });

  it("shows turns only", () => {
    expect(formatUsageStats({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 3 })).toBe("3 turns");
  });

  it("uses singular 'turn' for 1", () => {
    expect(formatUsageStats({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 })).toBe("1 turn");
  });

  it("shows input/output/cache tokens", () => {
    expect(
      formatUsageStats({
        input: 5000,
        output: 2000,
        cacheRead: 100,
        cacheWrite: 50,
        cost: 0,
        turns: 2,
      }),
    ).toBe("2 turns ↑5.0k ↓2.0k R100 W50");
  });

  it("shows cost when present", () => {
    expect(
      formatUsageStats({
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0.0234,
      }),
    ).toBe("↑1.0k ↓500 $0.0234");
  });

  it("shows context usage when contextTokens > 0", () => {
    expect(
      formatUsageStats({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        contextTokens: 5000,
        contextWindow: 64000,
      }),
    ).toBe("ctx:7.8%/64k");
  });

  it("shows model name at end", () => {
    expect(
      formatUsageStats({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, "mimo-v2.5"),
    ).toBe("mimo-v2.5");
  });

  it("combines all fields", () => {
    expect(
      formatUsageStats(
        {
          input: 8000,
          output: 3000,
          cacheRead: 1200,
          cacheWrite: 400,
          cost: 0.005,
          contextTokens: 32000,
          contextWindow: 128000,
          turns: 4,
        },
        "mimo-v2.5",
      ),
    ).toBe("4 turns ↑8.0k ↓3.0k R1.2k W400 $0.0050 ctx:25.0%/128k mimo-v2.5");
  });

  it("skips zero contextTokens even when contextWindow is set", () => {
    expect(
      formatUsageStats({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        contextTokens: 0,
        contextWindow: 64000,
      }),
    ).toBe("");
  });
});

// ══════════════════════════════════════════════════════════════════════
// formatToolPreview
// ══════════════════════════════════════════════════════════════════════

describe("formatToolPreview", () => {
  it("formats bash commands with $ prefix", () => {
    expect(formatToolPreview("bash", { command: "ls -la" })).toBe("$ ls -la");
  });

  it("truncates long bash commands to 80 chars", () => {
    const longCmd = "a".repeat(100);
    const result = formatToolPreview("bash", { command: longCmd });
    expect(result).toBe(`$ ${"a".repeat(80)}`);
  });

  it("formats read tool", () => {
    expect(formatToolPreview("read", { path: "/foo/bar.ts" })).toBe("read /foo/bar.ts");
  });

  it("handles missing path in read", () => {
    expect(formatToolPreview("read", {})).toBe("read ");
  });

  it("formats grep tool", () => {
    expect(formatToolPreview("grep", { pattern: "TODO" })).toBe("grep TODO");
  });

  it("formats find tool", () => {
    expect(formatToolPreview("find", { pattern: "*.ts" })).toBe("find *.ts");
  });

  it("formats ls with path", () => {
    expect(formatToolPreview("ls", { path: "/tmp" })).toBe("ls /tmp");
  });

  it("defaults ls to . when no path", () => {
    expect(formatToolPreview("ls", {})).toBe("ls .");
  });

  it("formats unknown tools as JSON preview", () => {
    expect(formatToolPreview("mystery", { key: "value" })).toBe('mystery {"key":"value"}');
  });

  it("truncates unknown tool args to 60 chars", () => {
    const result = formatToolPreview("foo", { x: "y".repeat(100) });
    expect(result.length).toBeLessThanOrEqual(4 + 60); // "foo " + 60
  });
});

// ══════════════════════════════════════════════════════════════════════
// extractTextFromContent
// ══════════════════════════════════════════════════════════════════════

describe("extractTextFromContent", () => {
  it("returns empty string for falsy values", () => {
    expect(extractTextFromContent(null)).toBe("");
    expect(extractTextFromContent(undefined)).toBe("");
    expect(extractTextFromContent("")).toBe("");
  });

  it("returns raw string as-is", () => {
    expect(extractTextFromContent("hello world")).toBe("hello world");
  });

  it("extracts from text content blocks", () => {
    expect(extractTextFromContent([{ type: "text", text: "hi" }])).toBe("hi");
  });

  it("joins multiple text blocks with newlines", () => {
    expect(
      extractTextFromContent([
        { type: "text", text: "line 1" },
        { type: "text", text: "line 2" },
      ]),
    ).toBe("line 1\nline 2");
  });

  it("skips non-text blocks", () => {
    expect(
      extractTextFromContent([
        { type: "image", url: "x" },
        { type: "text", text: "only this" },
        { type: "tool_use", name: "read" },
      ]),
    ).toBe("only this");
  });

  it("returns empty string for empty array", () => {
    expect(extractTextFromContent([])).toBe("");
  });

  it("returns empty string for unrecognized content shape", () => {
    expect(extractTextFromContent({ foo: "bar" })).toBe("");
  });
});

// ══════════════════════════════════════════════════════════════════════
// getFinalOutput
// ══════════════════════════════════════════════════════════════════════

describe("getFinalOutput", () => {
  it("returns empty string for empty messages", () => {
    expect(getFinalOutput([])).toBe("");
  });

  it("returns empty string when no assistant message", () => {
    expect(getFinalOutput([{ role: "user", content: "hello" }])).toBe("");
  });

  it("returns text from last assistant message", () => {
    expect(getFinalOutput([assistantMsg("the report")])).toBe("the report");
  });

  it("returns last assistant message (not first)", () => {
    expect(
      getFinalOutput([assistantMsg("first"), assistantMsg("second"), assistantMsg("third")]),
    ).toBe("third");
  });

  it("skips assistant messages with empty text", () => {
    expect(
      getFinalOutput([
        { role: "assistant", content: [] },
        { role: "assistant", content: [{ type: "text", text: "" }] },
        assistantMsg("real content"),
      ]),
    ).toBe("real content");
  });

  it("handles assistant with string content", () => {
    expect(getFinalOutput([{ role: "assistant", content: "plain text" }])).toBe("plain text");
  });
});

// ══════════════════════════════════════════════════════════════════════
// readNonCommentContent
// ══════════════════════════════════════════════════════════════════════

describe("readNonCommentContent", () => {
  let tmpDir: string | null = null;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-test-"));
  });

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function write(name: string, content: string) {
    fs.writeFileSync(path.join(tmpDir!, name), content, "utf-8");
  }

  function p(name: string) {
    return path.join(tmpDir!, name);
  }

  it("returns null for non-existent file", () => {
    expect(readNonCommentContent(p("nope.md"))).toBeNull();
  });

  it("returns null for file with only comments", () => {
    write("only-comments.md", "# just a comment\n# another one\n");
    expect(readNonCommentContent(p("only-comments.md"))).toBeNull();
  });

  it("returns null for file with only blank lines", () => {
    write("blanks.md", "\n\n   \n");
    expect(readNonCommentContent(p("blanks.md"))).toBeNull();
  });

  it("returns full content when non-comment lines exist", () => {
    write("mixed.md", "# top comment\nreal instruction\n# another comment\nmore content\n");
    expect(readNonCommentContent(p("mixed.md"))).toBe(
      "# top comment\nreal instruction\n# another comment\nmore content",
    );
  });

  it("returns content for file with no comments", () => {
    write("plain.md", "just instructions\nno comments here\n");
    expect(readNonCommentContent(p("plain.md"))).toBe("just instructions\nno comments here");
  });

  it("returns null when a comment line has whitespace but no content", () => {
    write("edge.md", "#  \n  \n");
    expect(readNonCommentContent(p("edge.md"))).toBeNull();
  });
});

// ══════════════════════════════════════════════════════════════════════
// buildScoutSummary
// ══════════════════════════════════════════════════════════════════════

describe("buildScoutSummary", () => {
  describe("success path", () => {
    it("includes target, scope, and report heading", () => {
      const result = makeScoutResult({
        messages: [assistantMsg("## Scout Report\n\nFound 5 files.")],
        usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
        progress: { status: "completed", recentTools: [], toolCount: 3, tokens: 0, durationMs: 15000, lastMessage: "" },
      });

      const summary = buildScoutSummary(result, "./src", "auth flow");
      expect(summary).toContain("The scout finished examining: ./src");
      expect(summary).toContain("Scope: auth flow");
      expect(summary).toContain("1 turn");
      expect(summary).toContain("Duration: 15.0s");
      expect(summary).toContain("## Scout Report");
      expect(summary).toContain("Found 5 files.");
    });

    it("shows '(no findings)' when no assistant output", () => {
      const result = makeScoutResult({
        messages: [],
      });

      const summary = buildScoutSummary(result, "./empty", "nothing");
      expect(summary).toContain("(no findings)");
      expect(summary).not.toContain("## Scout Report");
    });

    it("omits stats when turns is 0", () => {
      const result = makeScoutResult({
        messages: [assistantMsg("report")],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).not.toContain("turn");
      expect(summary).not.toContain("Stats:");
    });

    it("omits duration when 0", () => {
      const result = makeScoutResult({
        messages: [assistantMsg("report")],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
        progress: { status: "completed", recentTools: [], toolCount: 0, tokens: 0, durationMs: 0, lastMessage: "" },
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).not.toContain("Duration:");
    });
  });

  describe("error path", () => {
    it("includes failure message with target", () => {
      const result = makeScoutResult({
        exitCode: 1,
        stderr: "something broke",
      });

      const summary = buildScoutSummary(result, "./broken", "debug");
      expect(summary).toContain("The scout failed while examining: ./broken");
      expect(summary).toContain("Scope: debug");
      expect(summary).toContain("Error: something broke");
    });

    it("prefers errorMessage over both stderr and progress.error", () => {
      const result = makeScoutResult({
        exitCode: 1,
        errorMessage: "explicit error",
        stderr: "raw stderr",
        progress: {
          status: "failed",
          recentTools: [],
          toolCount: 0,
          tokens: 0,
          durationMs: 0,
          lastMessage: "",
          error: "progress error",
        },
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).toContain("Error: explicit error");
      expect(summary).not.toContain("raw stderr");
      expect(summary).not.toContain("progress error");
    });

    it("prefers progress.error over stderr when no errorMessage", () => {
      const result = makeScoutResult({
        exitCode: 1,
        stderr: "raw stderr",
        progress: {
          status: "failed",
          recentTools: [],
          toolCount: 0,
          tokens: 0,
          durationMs: 0,
          lastMessage: "",
          error: "progress error",
        },
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).toContain("Error: progress error");
      expect(summary).not.toContain("raw stderr");
    });

    it("falls back to progress.error when no errorMessage or stderr", () => {
      const result = makeScoutResult({
        exitCode: 1,
        progress: {
          status: "failed",
          recentTools: [],
          toolCount: 0,
          tokens: 0,
          durationMs: 0,
          lastMessage: "",
          error: "progress error",
        },
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).toContain("Error: progress error");
    });

    it("includes cancelled by user flag", () => {
      const result = makeScoutResult({
        exitCode: 1,
        stderr: "killed",
      });

      const summary = buildScoutSummary(result, "./x", "y", true);
      expect(summary).toContain("Status: Canceled by user");
    });

    it("includes partial results when output exists", () => {
      const result = makeScoutResult({
        exitCode: 1,
        messages: [assistantMsg("partial findings")],
        stderr: "timeout",
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).toContain("Partial results:");
      expect(summary).toContain("partial findings");
    });

    it("omits Partial results when no output", () => {
      const result = makeScoutResult({
        exitCode: 1,
        stderr: "timeout",
      });

      const summary = buildScoutSummary(result, "./x", "y");
      expect(summary).not.toContain("Partial results:");
    });
  });
});

// ══════════════════════════════════════════════════════════════════════
// throttle
// ══════════════════════════════════════════════════════════════════════

describe("throttle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires immediately on first call", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 150);

    throttled();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("suppresses calls within the throttle window", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 150);

    throttled();
    throttled();
    throttled();
    // Only the first call fires immediately
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("fires trailing call after throttle window expires", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 150);

    throttled(); // fires immediately (call 1)
    throttled(); // queued for later

    // Advance past the throttle window
    vi.advanceTimersByTime(151);

    // The queued call should have fired
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("fires immediately if called after window expires", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 150);

    throttled(); // call 1
    vi.advanceTimersByTime(200);
    throttled(); // call 2 — window expired, fires immediately

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("only queues one trailing call (not all)", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 150);

    throttled(); // call 1 — fires immediately
    throttled(); // queued
    throttled(); // ignored (already queued)
    throttled(); // ignored

    vi.advanceTimersByTime(151);

    // Immediate + trailing = 2 total
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("passes arguments to the wrapped function", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 150);

    throttled("a", 1);

    expect(fn).toHaveBeenCalledWith("a", 1);
  });
});
