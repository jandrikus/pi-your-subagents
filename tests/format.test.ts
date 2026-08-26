/** Pure formatting and text helpers. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  contextColor,
  formatContextUsage,
  formatDuration,
  formatTokens,
  formatToolPreview,
  formatUsageStats,
} from "../extensions/util/format";
import { clip, extractTextFromContent, firstLines, getFinalOutput, summarizeProse } from "../extensions/util/text";
import { throttle } from "../extensions/util/throttle";

describe("formatTokens", () => {
  it("scales from raw counts to M", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(9999)).toBe("10.0k");
    expect(formatTokens(10_000)).toBe("10k");
    expect(formatTokens(999_999)).toBe("1000k");
    expect(formatTokens(1_500_000)).toBe("1.5M");
  });
});

describe("formatDuration", () => {
  it("scales from ms to minutes", () => {
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(1500)).toBe("1.5s");
    expect(formatDuration(59_900)).toBe("59.9s");
    expect(formatDuration(65_000)).toBe("1m5s");
  });
});

describe("formatContextUsage / contextColor", () => {
  it("falls back to a raw token count without a window", () => {
    expect(formatContextUsage(12_000, undefined)).toBe("12k ctx");
    expect(contextColor(12_000, undefined)).toBe("dim");
  });

  it("reports a percentage of the window and escalates the color", () => {
    expect(formatContextUsage(20_000, 200_000)).toBe("10.0%/200k");
    expect(formatContextUsage(500_000, 1_000_000)).toBe("50.0%/1.0M");
    expect(contextColor(150_000, 200_000)).toBe("warning");
    expect(contextColor(195_000, 200_000)).toBe("error");
  });
});

describe("formatUsageStats", () => {
  const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };

  it("is empty when nothing was used", () => {
    expect(formatUsageStats(base)).toBe("");
  });

  it("includes only the non-zero parts, plus the model", () => {
    const stats = formatUsageStats(
      { ...base, turns: 2, input: 1200, output: 300, cost: 0.0125, contextTokens: 20_000, contextWindow: 200_000 },
      "deepseek/deepseek-v4-flash-vision-exp",
    );
    expect(stats).toBe("2 turns ↑1.2k ↓300 $0.0125 ctx:10.0%/200k deepseek/deepseek-v4-flash-vision-exp");
  });
});

describe("formatToolPreview", () => {
  it("renders known tools compactly and falls back to JSON", () => {
    expect(formatToolPreview("bash", { command: "ls -la" })).toBe("$ ls -la");
    expect(formatToolPreview("read", { path: "./a.ts" })).toBe("read ./a.ts");
    expect(formatToolPreview("ls", {})).toBe("ls .");
    expect(formatToolPreview("submit", { text: "x" })).toBe("submit final result");
    expect(formatToolPreview("mystery", { a: 1 })).toBe('mystery {"a":1}');
  });

  it("clips long arguments", () => {
    expect(formatToolPreview("bash", { command: "x".repeat(200) })).toHaveLength(2 + 80 + 1);
  });
});

describe("text helpers", () => {
  it("extracts text from strings and content blocks", () => {
    expect(extractTextFromContent("hi")).toBe("hi");
    expect(extractTextFromContent([{ type: "text", text: "a" }, { type: "toolCall" }, { type: "text", text: "b" }]))
      .toBe("a\nb");
    expect(extractTextFromContent(undefined)).toBe("");
  });

  it("finds the last non-empty assistant message", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "first" }] },
      { role: "user", content: "ignored" },
      { role: "assistant", content: [{ type: "text", text: "  " }] },
    ];
    expect(getFinalOutput(messages)).toBe("first");
    expect(getFinalOutput([])).toBe("");
  });

  it("summarizes prose while skipping code fences", () => {
    const text = "Intro line\n```\ncode();\n```\nSecond line";
    expect(summarizeProse(text)).toBe("Intro line Second line");
  });

  it("clips and takes leading lines", () => {
    expect(clip("abcdef", 3)).toBe("abc…");
    expect(clip("ab", 3)).toBe("ab");
    expect(firstLines("a\nb\nc", 2)).toBe("a\nb");
  });
});

describe("throttle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs immediately, then coalesces calls within the window", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 100);

    throttled();
    expect(fn).toHaveBeenCalledTimes(1);

    throttled();
    throttled();
    expect(fn).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(2); // trailing call, not dropped
  });

  it("cancels a pending trailing call", () => {
    const fn = vi.fn();
    const throttled = throttle(fn, 100);
    throttled();
    throttled();
    throttled.cancel();
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
