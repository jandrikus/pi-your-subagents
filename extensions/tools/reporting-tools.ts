/**
 * `submit` and `feedback` — the two tools every subagent has, on top of its
 * declared allowlist.
 *
 *   submit(text)   delivers the FINAL result as a tool call rather than trailing
 *                  prose. The parent reads it off the child's event stream, uses
 *                  it as the authoritative tool result, and stops the child as
 *                  soon as it lands (no extra turn, no extra tokens).
 *   feedback(text) flags a wall — missing context, a tool the agent needed but
 *                  lacked, an impossible task. The parent surfaces it to the
 *                  orchestrator and persists the whole run for inspection.
 *
 * Both register WITHOUT a promptSnippet, so pi keeps them out of the
 * system-prompt tool roster. That is what lets a forked child's system prompt
 * stay byte-identical to the parent's; the parent registers the same hidden pair
 * so the cached tool-definition block matches too. The children are told about
 * them in prose instead (see REPORTING_CONTRACT).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export function registerReportingTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "submit",
    label: "Submit",
    description:
      "Deliver your final result to the orchestrator. Call once when done, with your complete answer/report as `text`.",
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
      "Report a problem, wall, or missing capability to the orchestrator. Use only for difficulties, not for your normal result.",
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
