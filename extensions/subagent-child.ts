/**
 * Minimal extension loaded inside ISOLATED subagent children, via
 * `--no-extensions -e <this file>` (see buildSubagentArgs). It registers only the
 * always-available feedback/submit tools — nothing else — so isolated children
 * stay lean and never inherit the parent's agent tools, orchestration injection,
 * or control panel.
 *
 * Forked children do NOT use this file: they load the full extension through
 * normal discovery (required for prompt-cache parity with the parent), and that
 * extension registers the same two tools via registerFeedbackTools().
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerFeedbackTools } from "./feedback-tools";

export default function (pi: ExtensionAPI) {
  registerFeedbackTools(pi);
}
