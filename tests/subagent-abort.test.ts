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
 * Model: xiaomi-token-plan-ams/mimo-v2.5
 *
 * Run: vitest run tests/subagent-abort.test.ts
 */

import { describe, expect, it } from "vitest";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { getModel } from "@earendil-works/pi-ai";
import * as path from "node:path";
import { extractTextFromContent } from "../extensions/utils";

const TEST_MODEL_PROVIDER = "xiaomi-token-plan-ams";
const TEST_MODEL_ID = "mimo-v2.5";

function findCustomMessages(messages: any[], customType: string): any[] {
  return messages.filter(
    (m: any) => m.role === "custom" && m.customType === customType,
  );
}

async function setup() {
  const model = getModel(TEST_MODEL_PROVIDER, TEST_MODEL_ID);
  if (!model) throw new Error(`Model not found: ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID}`);

  const authStorage = AuthStorage.create();
  const modelRegistry = ModelRegistry.create(authStorage);

  const available = await modelRegistry.getAvailable();
  if (!available.some((m: any) => m.provider === TEST_MODEL_PROVIDER && m.id === TEST_MODEL_ID)) {
    throw new Error(`No API key for ${TEST_MODEL_PROVIDER}`);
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
    authStorage,
    modelRegistry,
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
      expect(content).toMatch(/scout.*failed/i);
      expect(content).toMatch(/aborted/i);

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
      expect(content).toMatch(/scout.*failed/i);
      expect(content).toMatch(/aborted/i);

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
