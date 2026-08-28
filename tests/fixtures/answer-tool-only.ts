/**
 * Fixture: a session with ONLY `answer_subagent` registered, and a stub inbox
 * that records what the model called it with.
 *
 * Used by ask-orchestrator-live.test.ts to check the one thing that cannot be
 * checked statically: that a model can find and correctly call a tool it was
 * told about in a message rather than in its system prompt.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { AskInbox } from "../../extensions/ask-inbox";
import { registerAnswerTool } from "../../extensions/tools/answer-tool";

export const CALLS = Symbol.for("pi-your-subagents/test-answer-calls");

export default function (pi: ExtensionAPI) {
  const calls: Array<{ handle: string; answers?: unknown; escalate?: boolean }> = [];
  (globalThis as Record<symbol, unknown>)[CALLS] = calls;

  const inbox = {
    answer(handle: string, answers: unknown) {
      calls.push({ handle, answers });
      return { ok: true as const };
    },
    escalate(handle: string) {
      calls.push({ handle, escalate: true });
      return { ok: true as const };
    },
  };

  registerAnswerTool(pi, () => inbox as unknown as AskInbox);
}
