/**
 * `answer_subagent` — how the orchestrator replies to a blocked subagent.
 *
 * Registered WITHOUT a promptSnippet, like the reporting tools and for the same
 * reason: a snippet would put it in the system-prompt roster, and a forked
 * child's prompt must stay byte-identical to the parent's. The model learns the
 * call from the question message itself (`buildQuestionMessage`), which is also
 * the only turn where knowing about it is any use.
 *
 * Registered on both sides of a fork so the cached tool-definition block
 * matches. In a child there is no inbox, so every call reports that nothing is
 * waiting — which is true.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { AskInbox, OrchestratorAnswer } from "../ask-inbox";

export const ANSWER_TOOL_NAME = "answer_subagent";

export function registerAnswerTool(pi: ExtensionAPI, getInbox: () => AskInbox | undefined): void {
  pi.registerTool({
    name: ANSWER_TOOL_NAME,
    label: "Answer Subagent",
    description:
      "Answer a question a subagent is blocked on, or escalate it to the user. " +
      "Use the reference from the question message as `ask`.",
    parameters: Type.Object({
      ask: Type.String({
        description: 'Reference of the waiting question, e.g. "scout#1", from the question message.',
      }),
      answers: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.String({ description: "The question id you are answering." }),
            value: Type.Optional(
              Type.String({
                description:
                  "The chosen option's value, your free-text answer, or true/false for a yes/no question.",
              }),
            ),
            values: Type.Optional(
              Type.Array(Type.String(), { description: "Several option values, for a multi-select question." }),
            ),
          }),
          { description: "One entry per question. Omit an optional question to skip it." },
        ),
      ),
      escalate: Type.Optional(
        Type.Boolean({
          description:
            "Put the question in front of the user instead, unchanged. Only when the decision is genuinely theirs.",
        }),
      ),
    }),

    async execute(_toolCallId: string, params: Record<string, unknown>) {
      const inbox = getInbox();
      const handle = String(params.ask ?? "").trim();
      const escalate = params.escalate === true;
      const answers = (params.answers as OrchestratorAnswer[] | undefined) ?? [];

      if (!inbox) {
        const text = "No subagent questions are waiting here.";
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      if (!handle) {
        const text = 'Name the waiting question with `ask`, e.g. { ask: "scout#1", ... }.';
        return { content: [{ type: "text", text }], details: { error: text } };
      }

      // Answers plus escalate is a contradiction, and guessing which one was
      // meant is how a user ends up answering a question already answered.
      if (escalate && answers.length > 0) {
        const text =
          "Pass either `answers` or `escalate: true`, not both. Escalating hands the user the question as the subagent wrote it.";
        return { content: [{ type: "text", text }], details: { error: text } };
      }
      if (!escalate && answers.length === 0) {
        const text = "Pass `answers`, or `escalate: true` if the decision is the user's.";
        return { content: [{ type: "text", text }], details: { error: text } };
      }

      const outcome = escalate ? inbox.escalate(handle) : inbox.answer(handle, answers);
      if ("error" in outcome) {
        return { content: [{ type: "text", text: outcome.error }], details: { error: outcome.error, handle } };
      }

      const text = escalate
        ? `Escalated ${handle} to the user. They are being asked directly; the subagent continues once they answer, and its report reaches you as usual.`
        : `Answered ${handle}. The subagent has resumed.`;
      return {
        content: [{ type: "text", text }],
        details: { handle, action: escalate ? "escalated" : "answered" },
      };
    },

    renderCall(args: Record<string, unknown>, theme: any) {
      const handle = String(args.ask ?? "");
      const verb = args.escalate === true ? " — escalating to the user" : " — answering";
      return new Text(theme.fg("toolTitle", theme.bold(handle)) + theme.fg("dim", verb), 0, 0);
    },

    renderResult(result: { content?: Array<{ text?: string }>; details?: any }, _options: unknown, theme: any) {
      const details = result.details ?? {};
      if (details.error) return new Text(theme.fg("error", `✗ ${details.error}`), 0, 0);
      const icon = details.action === "escalated" ? theme.fg("accent", "↑") : theme.fg("success", "✓");
      return new Text(`${icon} ${theme.fg("dim", result.content?.[0]?.text ?? "")}`, 0, 0);
    },
  } as never);
}
