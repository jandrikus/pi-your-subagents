/**
 * The runner driven against a stand-in `pi --mode rpc` child: handshake, the
 * submit fast-path, the nudge budget, authoritative usage, feedback persistence,
 * cooperative stop, and a child that dies on startup. No real pi, no LLM.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { startSubagentRun } from "../extensions/runtime/runner";
import { getFeedbackBaseDir } from "../extensions/runtime/feedback-store";
import { makeConfig } from "./helpers";

/**
 * A scriptable stand-in for the agent. `PI_FAKE_SCRIPT` names the behaviour:
 *   submit      call `submit` on the first prompt
 *   prose       answer in prose, then submit only after being nudged
 *   stubborn    never submit
 *   feedback    report feedback, then submit
 *   hang        accept the prompt and go silent
 *   eager       finish the run before acknowledging the prompt command
 */
const FAKE_CHILD = `
const script = process.env.PI_FAKE_SCRIPT || "submit";
const argv = process.argv.slice(2);
let buffer = "";
let prompts = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const ok = (cmd, data) => send({ id: cmd.id, type: "response", command: cmd.type, success: true, data });

const assistant = (text) => send({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text }],
    model: "fake-model",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.0001 } },
  },
});

const toolCall = (name, text) => {
  send({ type: "tool_execution_start", toolCallId: "t" + Math.random(), toolName: name, args: { text } });
  send({ type: "tool_execution_end", toolCallId: "t", toolName: name });
};

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let i;
  while ((i = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);

    switch (cmd.type) {
      case "get_state":
        ok(cmd, { model: { id: "fake-model", provider: "test", contextWindow: 64000 }, argv });
        break;
      case "get_session_stats":
        ok(cmd, { tokens: { input: 1234, output: 56 }, cost: 0.25, contextUsage: { tokens: 900, contextWindow: 64000 } });
        break;
      case "set_auto_retry":
        ok(cmd);
        break;
      case "abort":
        ok(cmd);
        break;
      case "prompt": {
        prompts++;
        // "eager": finish the whole run before acknowledging the command, so the
        // parent sees the settle while it is still awaiting the response.
        if (script !== "eager") ok(cmd);
        send({ type: "agent_start" });
        send({ type: "tool_execution_start", toolCallId: "r1", toolName: "read", args: { path: "./a.ts" } });
        send({ type: "tool_execution_end", toolCallId: "r1", toolName: "read" });
        if (script === "hang") break;
        if (script === "feedback") toolCall("feedback", "I needed write access");
        if (script === "submit" || script === "feedback" || script === "eager") {
          toolCall("submit", "FINAL REPORT");
        } else if (script === "prose" && prompts > 1) {
          toolCall("submit", "REPORT AFTER NUDGE");
        } else {
          assistant("just some prose, no submit");
        }
        send({ type: "agent_end", messages: [] });
        send({ type: "agent_settled" });
        if (script === "eager") ok(cmd);
        break;
      }
      default:
        ok(cmd);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
`;

let dir: string;
let fakePi: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-test-"));
  fakePi = path.join(dir, "fake-pi.mjs");
  fs.writeFileSync(fakePi, FAKE_CHILD, "utf-8");
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

type Overrides = Partial<Parameters<typeof startSubagentRun>[0]>;

/** Starts the stand-in child with a given behaviour script. */
function startFake(script: string, overrides: Overrides = {}) {
  process.env.PI_FAKE_SCRIPT = script;
  return startSubagentRun({
    config: makeConfig({ submitNudges: 1, idleTimeoutMs: 10_000 }),
    task: "Examine ./src",
    parentAppend: "",
    cwd: dir,
    piBinary: { command: process.execPath, baseArgs: [fakePi] },
    ...overrides,
  });
}

async function runScript(script: string, overrides: Overrides = {}) {
  const handle = startFake(script, overrides);
  return { handle, result: await handle.result };
}

describe("startSubagentRun", () => {
  it("returns the submitted result, with the child's model and stats", async () => {
    const { result } = await runScript("submit");

    expect(result.exitCode).toBe(0);
    expect(result.submittedText).toBe("FINAL REPORT");
    expect(result.aborted).toBe(false);
    expect(result.nudges).toBe(0);
    expect(result.model).toBe("test/fake-model");
    expect(result.progress.status).toBe("completed");
    expect(result.progress.toolCount).toBe(1); // `submit` is not tool activity
    // Authoritative numbers from get_session_stats, not the stream.
    expect(result.usage).toMatchObject({ input: 1234, output: 56, cost: 0.25, contextTokens: 900, contextWindow: 64_000 });
  }, 30_000);

  it("nudges a child that stops without submitting, and keeps the result", async () => {
    const { result } = await runScript("prose");

    expect(result.nudges).toBe(1);
    expect(result.submittedText).toBe("REPORT AFTER NUDGE");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("gives up after the nudge budget and falls back to the last message", async () => {
    const { result } = await runScript("stubborn");

    expect(result.nudges).toBe(1);
    expect(result.submittedText).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(result.messages.length).toBeGreaterThan(0);
  }, 30_000);

  it("persists feedback and reports where it went", async () => {
    const { result } = await runScript("feedback");

    expect(result.feedbacks).toEqual(["I needed write access"]);
    expect(result.feedbackDir).toBeTruthy();
    expect(result.feedbackDir!.startsWith(getFeedbackBaseDir())).toBe(true);
    expect(fs.readFileSync(path.join(result.feedbackDir!, "feedback.md"), "utf-8")).toContain("write access");
    fs.rmSync(result.feedbackDir!, { recursive: true, force: true });
  }, 30_000);

  it("does not hang when the child settles before the prompt is acknowledged", async () => {
    const { result } = await runScript("eager");

    expect(result.submittedText).toBe("FINAL REPORT");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("stops cooperatively when the caller aborts", async () => {
    const controller = new AbortController();
    const handle = startFake("hang", { signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const result = await handle.result;

    expect(result.aborted).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.progress.status).toBe("failed");
  }, 30_000);

  it("reports a child that cannot start instead of hanging", async () => {
    const handle = startSubagentRun({
      config: makeConfig(),
      task: "Examine ./src",
      parentAppend: "",
      cwd: dir,
      piBinary: { command: process.execPath, baseArgs: [path.join(dir, "does-not-exist.mjs")] },
    });
    const result = await handle.result;

    expect(result.exitCode).not.toBe(0);
    expect(result.errorMessage).toBeTruthy();
  }, 30_000);

  it("feeds the live state to an observer while the run is in flight", async () => {
    let updates = 0;
    let disposed = false;
    const handle = startFake("submit", {
      createObserver: (state) => ({
        update() {
          updates++;
          expect(state.progress).toBeDefined();
        },
        dispose() {
          disposed = true;
        },
      }),
    });
    await handle.result;

    expect(updates).toBeGreaterThan(0);
    expect(disposed).toBe(true);
  }, 30_000);
});
