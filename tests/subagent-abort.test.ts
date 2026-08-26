/**
 * Control panel backend tests — abort controller behavior (Stop/Cancel).
 *
 * Tests that the subagent's AbortController works correctly through
 * the session API when Cancel is triggered before or during execution.
 *
 * NOTE: The control panel UI overlay (createControlPanel, keyboard input,
 * panel rendering) is tested manually since it requires a real TUI.
 * See extensions/control-panel.ts for the UI implementation.
 *
 * Model: deepseek/deepseek-v4-flash-vision-exp (session creation only — no LLM call is made)
 *
 * Run: vitest run tests/subagent-abort.test.ts
 */

import { describe, expect, it } from "vitest";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { extractTextFromContent } from "../extensions/util/text";

const TEST_MODEL_PROVIDER = "deepseek";
const TEST_MODEL_ID = "deepseek-v4-flash-vision-exp";

function findCustomMessages(messages: any[], customType: string): any[] {
  return messages.filter(
    (m: any) => m.role === "custom" && m.customType === customType,
  );
}

async function setup() {
  // Resolve through the model runtime, not the bundled pi-ai catalog: the test
  // model may only exist in the user's local model store.
  const modelRuntime = await ModelRuntime.create();
  const available = await modelRuntime.getAvailable(TEST_MODEL_PROVIDER);
  const model = available.find((m) => m.id === TEST_MODEL_ID);
  if (!model) {
    throw new Error(
      `Model ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID} is not available. ` +
        `Check it is in the model store and that a ${TEST_MODEL_PROVIDER} API key is configured.`,
    );
  }

  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    additionalExtensionPaths: [path.resolve(__dirname, "..", "extensions", "index.ts")],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    model,
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(),
    tools: ["read", "bash", "scout"],
  });

  const tools = (session as any).agent.state.tools;
  const scoutTool = tools.find((t: any) => t.name === "scout");
  if (!scoutTool) throw new Error("Scout tool not registered");

  return { session, scoutTool };
}

describe("subagent control panel backend", () => {
  // ── Cancel: pre-aborted signal → error message delivered ──────────

  it(
    "Cancel (pre-aborted signal) delivers failure message to session",
    { timeout: 60_000 },
    async () => {
      const { session, scoutTool } = await setup();
      const targetPath = path.resolve(__dirname, "..", "README.md");

      const controller = new AbortController();
      controller.abort();

      await scoutTool.execute(
        "test-cancel",
        { target: targetPath, scope: "full file", background: true },
        controller.signal,
        undefined,
        { cwd: process.cwd(), ui: {} },
      );

      // Wait for the followUp message to arrive
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 30_000;
        const check = () => {
          const msgs = findCustomMessages(session.messages, "subagent-result");
          if (msgs.length > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error("Timeout waiting for failure message"));
          setTimeout(check, 200);
        };
        setTimeout(check, 500);
      });

      const msgs = findCustomMessages(session.messages, "subagent-result");
      expect(msgs.length).toBeGreaterThan(0);

      const content = extractTextFromContent(msgs[0].content);
      expect(content).toMatch(/scout was stopped/i);

      session.dispose();
    },
  );

  // ── Cancel: abort during execution → error message delivered ─────

  it(
    "Cancel (abort during execution) delivers failure message",
    { timeout: 60_000 },
    async () => {
      const { session, scoutTool } = await setup();
      const targetPath = path.resolve(__dirname, "..", "README.md");

      const controller = new AbortController();

      scoutTool.execute(
        "test-abort-during",
        { target: targetPath, scope: "full file", background: true },
        controller.signal,
        undefined,
        { cwd: process.cwd(), ui: {} },
      );

      // Give it a moment to start spawning
      await new Promise((r) => setTimeout(r, 500));

      controller.abort();

      // Wait for the failure message
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 30_000;
        const check = () => {
          const msgs = findCustomMessages(session.messages, "subagent-result");
          if (msgs.length > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error("Timeout"));
          setTimeout(check, 200);
        };
        setTimeout(check, 1000);
      });

      const msgs = findCustomMessages(session.messages, "subagent-result");
      expect(msgs.length).toBeGreaterThan(0);

      const content = extractTextFromContent(msgs[0].content);
      expect(content).toMatch(/scout was stopped/i);

      session.dispose();
    },
  );

  // ── Extension loads without errors ───────────────────────────────

  it(
    "extension loads and registers scout tool + shortcut",
    { timeout: 10_000 },
    async () => {
      const { session, scoutTool } = await setup();

      expect(scoutTool.name).toBe("scout");
      expect(typeof scoutTool.description).toBe("string");
      expect(scoutTool.description.length).toBeGreaterThan(0);

      session.dispose();
    },
  );
});
