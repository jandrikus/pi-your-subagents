/**
 * The deadlock that orchestrator routing would otherwise create, and the way
 * out of it.
 *
 * A foreground subagent blocks its tool call until it finishes. The
 * orchestrator cannot start a turn while one of its own tool calls is open, so
 * a question routed to it would wait for a turn that waits for the question.
 * The first question therefore detaches the run: the tool returns, the
 * orchestrator gets its turn back, and the report arrives later like a
 * background run's.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ASK_TOOL_NAME } from "../extensions/agents/config";
import { buildIsolatedArgs } from "../extensions/runtime/args";
import { AskInbox } from "../extensions/ask-inbox";
import { AskQueue } from "../extensions/ask-queue";
import { RunRegistry } from "../extensions/registry";
import { registerAgentTool } from "../extensions/tools/agent-tool";
import { BACKGROUND_MESSAGE_TYPE } from "../extensions/ui/renderers";
import { makeConfig } from "./helpers";

const TUNNEL_PREFIX = "<<pi-ask/1>>";
const QUESTION = { questions: [{ id: "db", prompt: "Which database?", type: "text" }] };

/** A child that asks one question, reports the answer through `submit`, and exits. */
const ASKING_CHILD = `
let buffer = "";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const ok = (cmd, data) => send({ id: cmd.id, type: "response", command: cmd.type, success: true, data });

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let i;
  while ((i = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);

    if (cmd.type === "extension_ui_response") {
      send({ type: "tool_execution_start", toolCallId: "s1", toolName: "submit", args: { text: cmd.value ?? "cancelled" } });
      send({ type: "tool_execution_end", toolCallId: "s1", toolName: "submit" });
      send({ type: "agent_end", messages: [] });
      send({ type: "agent_settled" });
      continue;
    }

    switch (cmd.type) {
      case "get_state":
        ok(cmd, { model: { id: "fake-model", provider: "test", contextWindow: 64000 } });
        break;
      case "prompt":
        ok(cmd);
        send({ type: "agent_start" });
        send({ type: "extension_ui_request", id: "ui-1", method: "input", title: ${JSON.stringify(TUNNEL_PREFIX)} + ${JSON.stringify(JSON.stringify(QUESTION))} });
        break;
      default:
        ok(cmd);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
`;

describe("a foreground subagent that asks the orchestrator", () => {
  let dir: string;
  let fakePi: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ask-fg-"));
    fakePi = path.join(dir, "asking-pi.mjs");
    fs.writeFileSync(fakePi, ASKING_CHILD, "utf-8");
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(askRoute: "orchestrator" | "user") {
    const notified: Array<{ handle: string }> = [];
    const delivered: Array<{ customType?: string; content?: string }> = [];
    const askQueue = new AskQueue({ isIdle: () => true });
    // The orchestrator is mid-turn for the whole of a foreground tool call —
    // that is the situation being tested.
    const askInbox = new AskInbox({
      notify: (pending) => notified.push(pending),
      escalateTo: (entry) => askQueue.enqueue(entry),
      turnInFlight: () => true,
    });

    let tool: any;
    const pi = {
      registerTool: (definition: unknown) => { tool = definition; },
      sendMessage: (message: { customType?: string; content?: string }) => { delivered.push(message); },
    };

    registerAgentTool(pi as never, makeConfig({ tools: ["read", ASK_TOOL_NAME], askRoute, submitNudges: 0 }), {
      registry: new RunRegistry(),
      askQueue,
      askInbox,
      getParentAppend: () => "",
      piBinary: { command: process.execPath, baseArgs: [fakePi] },
    });

    const run = () =>
      tool.execute("call-1", { target: "./src", scope: "all" }, undefined, undefined, { cwd: dir, ui: undefined });

    return { run, notified, delivered, askInbox, tool };
  }

  it("hands the turn back instead of deadlocking, then reports later", async () => {
    const { run, notified, delivered, askInbox } = setup("orchestrator");

    // The tool call returns even though the subagent has NOT finished: this is
    // the whole point. Before, it would sit here until the run ended.
    const result = await run();
    expect(result.details.status).toBe("started");

    // The question itself is IN the tool result. Telling the orchestrator to
    // answer while the question follows separately has it acting on something
    // it cannot see yet, and a model asked to answer a question it has not been
    // given escalates it blind.
    expect(result.content[0].text).toContain("[db] Which database?");
    expect(result.content[0].text).toContain('answer_subagent({ ask: "scout#1"');
    expect(notified, "no separate message: it would arrive after the orchestrator acted").toHaveLength(0);

    expect(askInbox.size).toBe(1);
    expect(delivered).toHaveLength(0); // nothing reported yet — it is still blocked

    // Now the orchestrator answers, in the turn it was handed the question in.
    expect(askInbox.answer("scout#1", [{ id: "db", value: "postgres" }])).toEqual({ ok: true });

    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 20_000;
      const check = () => {
        if (delivered.length > 0 || Date.now() > deadline) return resolve();
        setTimeout(check, 50);
      };
      check();
    });

    expect(delivered).toHaveLength(1);
    expect(delivered[0].customType).toBe(BACKGROUND_MESSAGE_TYPE);
    expect(delivered[0].content).toContain("postgres");
  }, 30_000);

  it("still blocks and returns inline when the agent asks the user directly", async () => {
    // No detach: the user's overlay does not need a turn, so the tool call can
    // keep waiting and hand back the report as it always did.
    const { run, delivered, askInbox } = setup("user");
    const result = await run();

    expect(askInbox.size).toBe(0);
    expect(result.details.status).not.toBe("started");
    expect(delivered).toHaveLength(0); // reported inline, not as a later message
  }, 30_000);

  it("keeps the subagent's transcript beside the orchestrator's, out of /resume", () => {
    // pi's session discovery reads *.jsonl from one directory without
    // recursing, so a `subagents/` subfolder is both findable and invisible to
    // /resume. Without a session dir the child stays ephemeral, as before.
    const config = makeConfig({ tools: ["read"] });
    const persisted = buildIsolatedArgs({ config, sessionDir: "/sessions/subagents" });
    expect(persisted).toContain("--session-dir");
    expect(persisted[persisted.indexOf("--session-dir") + 1]).toBe("/sessions/subagents");
    expect(persisted).not.toContain("--no-session");

    expect(buildIsolatedArgs({ config })).toContain("--no-session");
  });

  it("does not offer `fork` to an agent that can ask", () => {
    const { tool } = setup("orchestrator");
    expect(Object.keys(tool.parameters.properties)).not.toContain("fork");
    expect(Object.keys(tool.parameters.properties)).toContain("background");
  });
});
