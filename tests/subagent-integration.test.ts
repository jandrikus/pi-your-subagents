/**
 * Integration test: Verifies that when a subagent (scout) finishes,
 * its result is properly injected as a custom_message into the parent
 * session's messages via pi.sendMessage().
 *
 * The test:
 * 1. Creates an SDK parent session with the subagents extension loaded
 * 2. Prompts the LLM to use the scout subagent to examine a target file
 * 3. Waits for the full run (including background subagent + followUp injection) to complete
 * 4. Asserts that a custom_message with customType "subagent-result" appears in the parent messages
 *
 * Model: deepseek/deepseek-v4-flash
 *
 * Run: vitest run tests/subagent-integration.test.ts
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
import * as fs from "node:fs";
import * as path from "node:path";
import { extractTextFromContent } from "../extensions/utils";

const TEST_MODEL_PROVIDER = "deepseek";
const TEST_MODEL_ID = "deepseek-v4-flash";

// ── Helpers ──────────────────────────────────────────────────────────

function findCustomMessages(messages: any[], customType: string): any[] {
  return messages.filter(
    (m: any) => m.role === "custom" && m.customType === customType,
  );
}

// ── Test ─────────────────────────────────────────────────────────────

describe("subagent result injection into parent messages", () => {
  it(
    "injects subagent-result custom_message into parent session after subagent completes",
    { timeout: 300_000 },
    async (ctx) => {
      const extensionPath = path.resolve(__dirname, "..", "extensions", "index.ts");

      // ── Model & Auth ───────────────────────────────────────────
      const model = getModel(TEST_MODEL_PROVIDER, TEST_MODEL_ID);
      if (!model) {
        throw new Error(
          `Test model not found: ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID}. ` +
            `Ensure it is defined in models.json.`,
        );
      }

      const authStorage = AuthStorage.create();
      const modelRegistry = ModelRegistry.create(authStorage);

      const available = await modelRegistry.getAvailable();
      const testModelAvailable = available.some(
        (m: any) => m.provider === TEST_MODEL_PROVIDER && m.id === TEST_MODEL_ID,
      );
      if (!testModelAvailable) {
        throw new Error(
          `No API key configured for ${TEST_MODEL_PROVIDER}. ` +
            `Set the appropriate env var or add a key to auth.json.`,
        );
      }

      // ── Extension ──────────────────────────────────────────────
      const loader = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir: getAgentDir(),
        additionalExtensionPaths: [extensionPath],
      });
      await loader.reload();

      // ── Session (persisted to disk for debugging) ─────────────
      const sessionDir = path.resolve(__dirname, "sessions");
      fs.mkdirSync(sessionDir, { recursive: true });

      const { session } = await createAgentSession({
        model,
        thinkingLevel: "off",
        authStorage,
        modelRegistry,
        resourceLoader: loader,
        sessionManager: SessionManager.create(process.cwd(), sessionDir),
        // Include built-in tools the LLM needs, plus the scout subagent
        tools: ["read", "bash", "scout"],
      });

      // ── Target ─────────────────────────────────────────────────
      const targetPath = path.resolve(__dirname, "..", "README.md");

      // ── Prompt the LLM to use the scout tool ───────────────────
      await session.prompt(
        `Please use the scout tool to examine the following target:
` +
          `target: "${targetPath}"
` +
          `scope: "full file"

` +
          `Important: call the scout tool with the argument background set to true, so it runs in the background. After calling the scout tool,
` +
          `DO NOT respond yet. Wait for the scout report to arrive as a follow-up message.
` +
          `Once you receive the full scout report, respond with ONLY the exact phrase: "SCOUT_RESULT_RECEIVED"`,
      );

      // getAvailable() only confirms a key is configured, not that it is valid.
      // If the provider rejected our credentials, skip rather than hang for the
      // full timeout — this test needs a working live model.
      const authError = [...session.messages]
        .reverse()
        .find(
          (m: any) =>
            m.role === "assistant" &&
            m.stopReason === "error" &&
            /401|invalid api key|unauthor|forbidden|expired|invalid.*token/i.test(
              m.errorMessage || "",
            ),
        );
      if (authError) {
        ctx.skip(
          `Live model ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID} unavailable: ${(authError as any).errorMessage}`,
        );
      }

      // Poll session.messages until the subagent-result custom message appears
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 120_000;
        const check = () => {
          const msgs = findCustomMessages(session.messages, "subagent-result");
          if (msgs.length > 0) return resolve();
          if (Date.now() > deadline) return reject(new Error("Timeout waiting for subagent result"));
          setTimeout(check, 500);
        };
        check();
      });

      // ── Assertions ─────────────────────────────────────────────
      const allMessages = session.messages;

      const subagentMessages = findCustomMessages(allMessages, "subagent-result");
      expect(
        subagentMessages.length,
        "Expected at least one subagent-result custom_message in parent session messages",
      ).toBeGreaterThan(0);

      const subagentContent = extractTextFromContent(subagentMessages[0].content);
      expect(subagentContent.length).toBeGreaterThan(50);

      // The LLM should have received the subagent result and acknowledged it
      const lastAssistant = [...allMessages].reverse().find((m: any) => m.role === "assistant") as any;
      if (lastAssistant) {
        const assistantText = extractTextFromContent(lastAssistant.content);
        expect(typeof assistantText).toBe("string");
        expect(assistantText.length).toBeGreaterThan(0);
      }

      console.log("\nSession saved for inspection:", session.sessionFile);

      session.dispose();
    },
  );
});
