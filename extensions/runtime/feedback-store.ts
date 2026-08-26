/**
 * Persists runs in which a subagent reported feedback, so the user can see how
 * their agents actually behave and what they were missing.
 *
 *   ~/.pi/agents/feedback/<timestamp>-<agent>-<id>/
 *     feedback.md    the feedback text plus a run header
 *     session.jsonl  the reconstructed child transcript
 *     meta.json      run metadata (role, model, cwd, usage, exit code)
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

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

/** Writes one run's feedback record. Returns the folder, or undefined on failure. */
export function writeFeedbackRecords(input: FeedbackRecordInput, baseDir?: string): string | undefined {
  if (input.feedbacks.length === 0) return undefined;
  try {
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const dir = path.join(baseDir ?? getFeedbackBaseDir(), `${stamp}-${input.role}-${randomUUID().slice(0, 6)}`);
    fs.mkdirSync(dir, { recursive: true });

    const report = [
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

    writeSecret(path.join(dir, "feedback.md"), `${report}\n`);

    const transcript = [
      JSON.stringify({
        type: "feedback-meta",
        role: input.role,
        model: input.model,
        cwd: input.cwd,
        timestamp: now.toISOString(),
      }),
      ...input.messages.map((m) => JSON.stringify(m)),
    ].join("\n");
    writeSecret(path.join(dir, "session.jsonl"), `${transcript}\n`);

    writeSecret(
      path.join(dir, "meta.json"),
      `${JSON.stringify(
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
      )}\n`,
    );

    return dir;
  } catch {
    return undefined;
  }
}

function writeSecret(file: string, content: string): void {
  fs.writeFileSync(file, content, { encoding: "utf-8", mode: 0o600 });
}
