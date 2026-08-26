/**
 * `submit` and `feedback` — the two tools every subagent has, on top of its
 * declared allowlist.
 *
 *   submit(text)   delivers the FINAL result as a tool call rather than trailing
 *                  prose. The parent reads it off the child's event stream, uses
 *                  it as the authoritative tool result, and stops the child as
 *                  soon as it lands (no extra turn, no extra tokens).
 *   feedback(text) flags a wall: missing context, a tool the agent needed but
 *                  lacked, an impossible task. The parent surfaces it to the
 *                  orchestrator and persists the whole run for inspection.
 *
 * Two registration modes, because the contract has to reach the model through
 * whichever channel the run mode leaves open:
 *
 *   visible: true:  ISOLATED children. The tools carry a promptSnippet and
 *                    their guidelines, so pi renders them into "Available tools"
 *                    and "Guidelines" like any first-class tool. The child's
 *                    append prompt then carries no reporting prose at all.
 *   visible: false: the PARENT and FORKED children. No snippet, so the tools
 *                    stay out of the system-prompt roster: that is what keeps a
 *                    forked child's prompt byte-identical to the parent's, and
 *                    what stops the parent being told to "deliver your final
 *                    result to the orchestrator" when it has no orchestrator.
 *                    Forked children learn the contract from prose in their
 *                    leading user message instead (REPORTING_CONTRACT).
 *
 * Both modes register the same names and schemas, so the cached tool-definition
 * block matches across a fork either way.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  FEEDBACK_RULES,
  FEEDBACK_SNIPPET,
  SUBMIT_RULES,
  SUBMIT_SNIPPET,
} from "../agents/prompt";

export interface ReportingToolOptions {
  /**
   * Put the tools in the system prompt's roster and guidelines. Isolated
   * children only. See the note above.
   */
  visible?: boolean;
}

export function registerReportingTools(pi: ExtensionAPI, options: ReportingToolOptions = {}): void {
  const visible = options.visible === true;

  pi.registerTool({
    name: "submit",
    label: "Submit",
    description:
      "Deliver your FINAL result to the orchestrator. Call exactly once when done; only this text is read.",
    ...(visible ? { promptSnippet: SUBMIT_SNIPPET, promptGuidelines: [...SUBMIT_RULES] } : {}),
    parameters: Type.Object({
      text: Type.String({ description: "Your complete final result/report." }),
    }),
    async execute() {
      return {
        content: [{ type: "text", text: "Final result submitted." }],
        details: {},
      };
    },
  } as never);

  pi.registerTool({
    name: "feedback",
    label: "Feedback",
    description:
      "Report a wall to the orchestrator: missing context, a tool you lacked, an impossible task. Difficulties only, not your result.",
    ...(visible ? { promptSnippet: FEEDBACK_SNIPPET, promptGuidelines: [...FEEDBACK_RULES] } : {}),
    parameters: Type.Object({
      text: Type.String({ description: "Describe the difficulty and what would have helped." }),
    }),
    async execute() {
      return {
        content: [{ type: "text", text: "Feedback recorded and forwarded to the orchestrator." }],
        details: {},
      };
    },
  } as never);
}
