/**
 * feedback / submit — two tools always available to every subagent, independent
 * of its allowed-tools list.
 *
 *   submit(text)   — deliver the FINAL result as a tool call instead of trailing
 *                    prose. The parent captures it from the JSON event stream
 *                    (tool_execution_start.args), uses it as the authoritative
 *                    tool result, then kills the child (deliverable in hand).
 *   feedback(text) — flag a wall/problem/missing capability. The parent surfaces
 *                    it to the orchestrator AND persists the whole run (transcript
 *                    + feedback + metadata) under ~/.pi/agents/feedback/ so the
 *                    user can see how subagents behave and what they actually need.
 *
 * Both are registered WITHOUT a promptSnippet/promptGuidelines, so pi omits them
 * from the system prompt's tool roster (custom tools with no promptSnippet are
 * omitted). That keeps a forked child's system prompt byte-identical to the
 * parent's. The parent registers the same hidden pair so the cached tool-
 * definitions block matches too (Anthropic's cache_control marker sits on the
 * last tool definition) — preserving the prompt cache. The real behavior lives
 * parent-side in the subagent runner, which observes these calls in the stream;
 * the child-side execute just returns an acknowledgement.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Registers the always-available submit/feedback tools on the given API. */
export function registerFeedbackTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "submit",
    label: "Submit",
    description:
      "Deliver your final result to the orchestrator. Call once when done, with your complete answer/report as `text`.",
    // No promptSnippet / promptGuidelines on purpose — see file header.
    parameters: Type.Object({
      text: Type.String({ description: "Your complete final result/report." }),
    }),
    async execute() {
      return { content: [{ type: "text", text: "Final result submitted." }] };
    },
  } as any);

  pi.registerTool({
    name: "feedback",
    label: "Feedback",
    description:
      "Report a problem, wall, or missing capability to the orchestrator. Use only for difficulties, not for your normal result.",
    parameters: Type.Object({
      text: Type.String({ description: "Describe the difficulty and what would have helped." }),
    }),
    async execute() {
      return {
        content: [
          { type: "text", text: "Feedback recorded and forwarded to the orchestrator." },
        ],
      };
    },
  } as any);
}

// ── Feedback Persistence (parent-side) ────────────────────────────────

export interface FeedbackRecordInput {
  role: string;
  model?: string;
  task: string;
  cwd: string;
  exitCode: number;
  usage: unknown;
  messages: unknown[];
  feedbacks: string[];
  durationMs: number;
}

/** Base directory for persisted feedback runs: ~/.pi/agents/feedback/ */
export function getFeedbackBaseDir(home?: string): string {
  return path.join(home ?? os.homedir(), ".pi", "agents", "feedback");
}

/**
 * Persists a subagent run that emitted feedback: the feedback text, the
 * reconstructed transcript, and run metadata, in a per-run folder. Returns the
 * folder path, or undefined if there was nothing to write or the write failed.
 */
export function writeFeedbackRecords(input: FeedbackRecordInput): string | undefined {
  if (input.feedbacks.length === 0) return undefined;
  try {
    const now = new Date();
    const ts = now.toISOString().replace(/[:.]/g, "-");
    const shortId = Math.random().toString(36).slice(2, 8);
    const dir = path.join(getFeedbackBaseDir(), `${ts}-${input.role}-${shortId}`);
    fs.mkdirSync(dir, { recursive: true });

    const fb = [
      "# Subagent feedback",
      "",
      `- Agent: ${input.role}`,
      `- Model: ${input.model || "(unknown)"}`,
      `- When: ${now.toISOString()}`,
      `- Exit code: ${input.exitCode}`,
      `- Duration: ${input.durationMs}ms`,
      "",
      "## Task",
      "",
      input.task,
      "",
      "## Feedback",
      "",
      ...input.feedbacks.map((f, i) => `### ${i + 1}\n\n${f}\n`),
    ].join("\n");
    fs.writeFileSync(path.join(dir, "feedback.md"), fb + "\n", { encoding: "utf-8", mode: 0o600 });

    const lines = [
      JSON.stringify({
        type: "feedback-meta",
        role: input.role,
        model: input.model,
        cwd: input.cwd,
        timestamp: now.toISOString(),
      }),
      ...input.messages.map((m) => JSON.stringify(m)),
    ];
    fs.writeFileSync(path.join(dir, "session.jsonl"), lines.join("\n") + "\n", {
      encoding: "utf-8",
      mode: 0o600,
    });

    fs.writeFileSync(
      path.join(dir, "meta.json"),
      JSON.stringify(
        {
          role: input.role,
          model: input.model,
          cwd: input.cwd,
          exitCode: input.exitCode,
          durationMs: input.durationMs,
          usage: input.usage,
          feedbackCount: input.feedbacks.length,
          timestamp: now.toISOString(),
        },
        null,
        2,
      ) + "\n",
      { encoding: "utf-8", mode: 0o600 },
    );

    return dir;
  } catch {
    return undefined;
  }
}
