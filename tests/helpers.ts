/** Shared fixtures for the unit tests. */

import type { SubagentConfig } from "../extensions/agents/config";
import { DEFAULT_SETTINGS } from "../extensions/agents/config";

export function makeConfig(overrides: Partial<SubagentConfig> = {}): SubagentConfig {
  return {
    name: "scout",
    label: "Scout",
    promptSnippet: "Dispatch scout",
    promptGuidelines: ["Always scout first."],
    tools: ["read", "grep"],
    model: "",
    enabled: true,
    extensions: [],
    taskTemplate: "Examine: {target}\n\nScope: {scope}",
    parameters: [
      { name: "target", description: "What to examine", required: true },
      { name: "scope", description: "What to focus on", required: true },
      { name: "context", description: "Helpful context. More words.", required: false },
    ],
    identity: "You are Scout.",
    appendSystemPrompt: "",
    piDocs: false,
    includeParentAppendSystemPrompt: true,
    fork: false,
    background: false,
    thinking: "",
    idleTimeoutMs: DEFAULT_SETTINGS.idleTimeoutMs,
    timeoutMs: 0,
    submitNudges: DEFAULT_SETTINGS.submitNudges,
    askRoute: DEFAULT_SETTINGS.askRoute,
    sourcePath: "/agents/scout.yml",
    ...overrides,
  };
}
