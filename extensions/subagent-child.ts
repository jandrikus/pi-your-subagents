/**
 * Minimal extension loaded inside ISOLATED subagent children, via
 * `--no-extensions -e <this file>` (see runtime/args.ts). It registers only the
 * reporting tools — nothing else — so isolated children stay lean and never
 * inherit the parent's agent tools, orchestration block, or control panel.
 *
 * Forked children do NOT use this file: they load the full extension through
 * normal discovery (required for prompt-cache parity with the parent), and that
 * extension registers the same two tools.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerReportingTools } from "./tools/reporting-tools";

export default function (pi: ExtensionAPI) {
  registerReportingTools(pi);
}
