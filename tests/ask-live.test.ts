/**
 * Live end-to-end: a real `pi` child, the real pi-ask-questions extension, and a
 * real model deciding to ask.
 *
 * This is the test that proves the two packages actually meet — the child's
 * `ask` tool tunnels through `ctx.ui.input`, the runner hands it to us, and the
 * answer we send back reaches the agent as its tool result. Everything below
 * the model is covered headlessly in ask.test.ts; what only a live run can show
 * is that the child really loads the extension, really has the tool, and really
 * gets the answer.
 *
 * Model: deepseek/deepseek-v4-flash-vision-exp
 *
 * Run: vitest run tests/ask-live.test.ts
 */

import { describe, expect, it } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ASK_TOOL_NAME } from "../extensions/agents/config";
import { readAskRequest } from "../extensions/runtime/ask-protocol";
import type { DialogRequest } from "../extensions/runtime/rpc-client";
import { startSubagentRun } from "../extensions/runtime/runner";
import { makeConfig } from "./helpers";

const TEST_MODEL_PROVIDER = "deepseek";
const TEST_MODEL_ID = "deepseek-v4-flash-vision-exp";

/** The sibling checkout, so the test runs against the code in this repo. */
const ASK_EXTENSION = path.resolve(__dirname, "..", "..", "pi-ask-questions", "extensions", "index.ts");

/** What the "user" answers. Shaped like a real AskResult so the child parses it. */
const ANSWER = {
  answers: [
    { id: "db", values: ["postgres"], labels: ["Postgres"], wasCustom: false, skipped: false },
  ],
  outcome: "answered",
};

describe("subagent asks a live model's question", () => {
  it(
    "puts the child's question in front of us and hands back our answer",
    { timeout: 300_000 },
    async (ctx) => {
      if (!fs.existsSync(ASK_EXTENSION)) {
        ctx.skip(`pi-ask-questions checkout not found at ${ASK_EXTENSION}`);
      }

      // Resolve through the model runtime, not the bundled catalog: the test
      // model may only exist in the user's local model store.
      const runtime = await ModelRuntime.create();
      const available = await runtime.getAvailable(TEST_MODEL_PROVIDER);
      if (!available.some((m) => m.id === TEST_MODEL_ID)) {
        ctx.skip(`Model ${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID} is not available.`);
      }

      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ask-live-"));
      const sessionDir = path.join(cwd, "subagents");
      fs.mkdirSync(sessionDir, { recursive: true });
      const seen: DialogRequest[] = [];

      const handle = startSubagentRun({
        config: makeConfig({
          name: "asker",
          label: "Asker",
          identity: "You are a subagent that checks with the orchestrator before choosing anything.",
          tools: [ASK_TOOL_NAME],
          extensions: [ASK_EXTENSION],
          submitNudges: 1,
          idleTimeoutMs: 120_000,
        }),
        task:
          "Before doing anything else, call the `ask` tool once to ask the orchestrator which database to use. " +
          "Use the question id \"db\", the prompt \"Which database?\", and offer the options postgres and sqlite. " +
          "When the answer comes back, call `submit` with exactly the database that was chosen and nothing else.",
        model: `${TEST_MODEL_PROVIDER}/${TEST_MODEL_ID}`,
        thinking: "off",
        parentAppend: "",
        cwd,
        sessionDir,
        onDialog: async (dialog) => {
          seen.push(dialog);
          const ask = readAskRequest(dialog);
          if (!ask) return { cancelled: true };
          return { value: JSON.stringify({ ...ANSWER, questions: ask.questions, context: ask.context }) };
        },
      });

      const result = await handle.result;
      // Read before the temp dir goes: the run has to leave a real transcript
      // behind, at the path it reported, or it is not traceable.
      const transcript = result.sessionFile;
      const transcriptExists = !!transcript && fs.existsSync(transcript);
      const transcriptLines = transcriptExists ? fs.readFileSync(transcript!, "utf-8").trim().split("\n").length : 0;
      fs.rmSync(cwd, { recursive: true, force: true });

      if (result.errorMessage && /401|invalid api key|unauthor|forbidden/i.test(result.errorMessage)) {
        ctx.skip(`Live model unavailable: ${result.errorMessage}`);
      }

      // The child loaded pi-ask-questions, had the tool, and tunnelled with it.
      expect(seen.length).toBeGreaterThan(0);
      const asked = readAskRequest(seen[0]);
      expect(asked?.questions[0].prompt.toLowerCase()).toContain("database");

      // And our answer came back to it as the tool result.
      expect(result.exitCode).toBe(0);
      expect((result.submittedText ?? "").toLowerCase()).toContain("postgres");

      expect(transcript, "the child reported no transcript").toBeTruthy();
      expect(transcript!.startsWith(sessionDir), `${transcript} is not under ${sessionDir}`).toBe(true);
      expect(transcriptExists, "the reported transcript does not exist").toBe(true);
      expect(transcriptLines).toBeGreaterThan(1);
    },
  );
});
