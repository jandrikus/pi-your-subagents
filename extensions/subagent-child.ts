/**
 * Minimal extension loaded inside ISOLATED subagent children, via
 * `--no-extensions -e <this file>` (see runtime/args.ts). It registers the
 * reporting tools and applies the agent's identity, nothing else, so isolated
 * children stay lean and never inherit the parent's agent tools, orchestration
 * block, or control panel.
 *
 * The identity is applied HERE rather than through `--system-prompt` because
 * that flag makes pi return its custom-prompt branch early, discarding the tool
 * roster and guidelines it would otherwise derive. Rewriting the assembled
 * prompt in `before_agent_start` keeps both.
 *
 * Forked children do NOT use this file: they load the full extension through
 * normal discovery (required for prompt-cache parity with the parent), and that
 * extension registers the same two tools.
 */

import * as fs from "node:fs";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { applyChildSystemPrompt } from "./agents/prompt";
import { registerReportingTools } from "./tools/reporting-tools";

export default function (pi: ExtensionAPI) {
  // Isolated children have a real system prompt of their own, so the reporting
  // contract rides in the tool roster and guidelines rather than in prose.
  registerReportingTools(pi, { visible: true });

  const identity = readIdentity(process.env.PI_SUBAGENT_IDENTITY_FILE);
  const piDocs = process.env.PI_SUBAGENT_PI_DOCS === "1";

  // Nothing to rewrite: the agent keeps pi's own identity and its docs block.
  if (!identity && piDocs) return;

  pi.on("before_agent_start", (event: { systemPrompt: string }) => ({
    systemPrompt: applyChildSystemPrompt(event.systemPrompt, { identity, piDocs }),
  }));
}

/** A missing or unreadable identity file leaves pi's own identity in place. */
function readIdentity(file: string | undefined): string {
  if (!file) return "";
  try {
    return fs.readFileSync(file, "utf-8").trim();
  } catch {
    return "";
  }
}
