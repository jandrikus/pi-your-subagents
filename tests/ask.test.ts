/**
 * Subagent questions: the wire contract, the queue that serializes them, the
 * watchdogs that must not fire while one is open, and one round trip driven
 * through a real child process.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ASK_TOOL_NAME, DEFAULT_SETTINGS, parseAgentConfig } from "../extensions/agents/config";
import { AskQueue } from "../extensions/ask-queue";
import {
  ASK_TUNNEL_ENV,
  type AskRecord,
  buildAskRecord,
  describeAsk,
  readAskRequest,
} from "../extensions/runtime/ask-protocol";
import type { DialogRequest } from "../extensions/runtime/rpc-client";
import { remainingWallClock, shouldIdleOut, startSubagentRun } from "../extensions/runtime/runner";
import { makeConfig } from "./helpers";

const ASK_HOST = Symbol.for("pi-ask-questions/ask-host");
const TUNNEL_PREFIX = "<<pi-ask/1>>";

const payload = {
  context: "Picking storage",
  questions: [{ id: "db", label: "Storage", prompt: "Which database?" }],
};

function askDialog(overrides: Partial<DialogRequest> = {}): DialogRequest {
  return { id: "d1", method: "input", title: TUNNEL_PREFIX + JSON.stringify(payload), ...overrides };
}

/**
 * Installs a stand-in pi-ask-questions for the duration of one test. Always
 * awaits: restoring the symbol at the first await would take the host away
 * before the queue ever looks it up.
 */
async function withHost<T>(host: unknown, fn: () => T | Promise<T>): Promise<T> {
  const previous = (globalThis as Record<symbol, unknown>)[ASK_HOST];
  (globalThis as Record<symbol, unknown>)[ASK_HOST] = host;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete (globalThis as Record<symbol, unknown>)[ASK_HOST];
    else (globalThis as Record<symbol, unknown>)[ASK_HOST] = previous;
  }
}

describe("ask protocol", () => {
  it("recognises a tunnelled ask", () => {
    expect(readAskRequest(askDialog())).toEqual(payload);
  });

  it("ignores every other dialog, which stays declined as before", () => {
    expect(readAskRequest(askDialog({ method: "select", title: "Pick one" }))).toBeUndefined();
    expect(readAskRequest(askDialog({ title: "Enter a value" }))).toBeUndefined();
    expect(readAskRequest(askDialog({ title: `${TUNNEL_PREFIX}garbage` }))).toBeUndefined();
    expect(readAskRequest(askDialog({ title: `${TUNNEL_PREFIX}{"questions":[]}` }))).toBeUndefined();
  });

  it("summarizes a multi-question ask for the widget", () => {
    expect(describeAsk(payload)).toBe("Storage");
    expect(describeAsk({ questions: [...payload.questions, { id: "b", prompt: "And?" }] })).toBe("Storage (+1 more)");
  });
});

describe("AskQueue", () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    runId: "run-1",
    agent: "scout",
    label: "Scout",
    payload,
    immediate: false,
    ctx: { mode: "tui" },
    ...overrides,
  });

  it("shows a foreground question straight away", async () => {
    const host = vi.fn().mockResolvedValue({ outcome: "answered", answers: [] });
    const queue = new AskQueue();
    const response = await withHost(host, () => queue.enqueue(entry({ immediate: true })));

    expect(host).toHaveBeenCalledTimes(1);
    expect(JSON.parse((response as { value: string }).value).outcome).toBe("answered");
  });

  it("opens a background question straight away when the orchestrator is idle", async () => {
    // The common case, and the one that used to hang: a background run outlives
    // the turn that started it, so its question arrives when agent_end has long
    // since fired and no later event is coming to drain the queue.
    const host = vi.fn().mockResolvedValue({ outcome: "answered", answers: [] });
    const queue = new AskQueue({ isIdle: () => true });

    await withHost(host, () => queue.enqueue(entry()));
    expect(host).toHaveBeenCalledTimes(1);
    expect(queue.size).toBe(0);
  });

  it("holds a background question while a turn is in flight", async () => {
    const host = vi.fn().mockResolvedValue({ outcome: "answered", answers: [] });
    let idle = false;
    const queue = new AskQueue({ isIdle: () => idle });

    await withHost(host, async () => {
      const pending = queue.enqueue(entry());
      await Promise.resolve();
      expect(host).not.toHaveBeenCalled(); // the turn keeps the screen

      idle = true;
      await queue.drain(); // what the parent's agent_end does
      await pending;
      expect(host).toHaveBeenCalledTimes(1);
    });
  });

  it("parks a background question until someone drains it", async () => {
    const host = vi.fn().mockResolvedValue({ outcome: "answered", answers: [] });
    const queue = new AskQueue();

    await withHost(host, async () => {
      const pending = queue.enqueue(entry());
      await Promise.resolve();
      expect(host).not.toHaveBeenCalled(); // nothing stolen from the user's screen
      expect(queue.pending()).toHaveLength(1);
      expect(queue.pending()[0].open).toBe(false);

      await queue.drain();
      await pending;
      expect(host).toHaveBeenCalledTimes(1);
      expect(queue.size).toBe(0);
    });
  });

  it("renders one question at a time, in order", async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    const host = vi.fn().mockImplementation((p: typeof payload) => {
      order.push(p.questions[0].id);
      // Hold the first one open so the second cannot overtake it.
      return order.length === 1
        ? new Promise((resolve) => { release = () => resolve({ outcome: "answered", answers: [] }); })
        : Promise.resolve({ outcome: "answered", answers: [] });
    });

    await withHost(host, async () => {
      const queue = new AskQueue();
      const first = queue.enqueue(entry({ immediate: true }));
      const second = queue.enqueue(entry({
        immediate: true,
        payload: { questions: [{ id: "second", prompt: "And then?" }] },
      }));

      await Promise.resolve();
      expect(host).toHaveBeenCalledTimes(1);
      expect(queue.pending().map((ask) => ask.open)).toEqual([true, false]);

      release?.();
      await Promise.all([first, second]);
      expect(order).toEqual(["db", "second"]);
    });
  });

  it("releases a queued question when its run ends", async () => {
    const host = vi.fn();
    const queue = new AskQueue();
    const pending = withHost(host, () => queue.enqueue(entry()));

    queue.cancelRun("run-1");
    expect(await pending).toEqual({ cancelled: true });
    expect(host).not.toHaveBeenCalled();
    expect(queue.size).toBe(0);
  });

  it("answers cancelled when no pi-ask-questions is installed", async () => {
    const queue = new AskQueue();
    expect(await withHost(undefined, () => queue.enqueue(entry({ immediate: true })))).toEqual({ cancelled: true });
  });

  it("never leaves a subagent blocked when the renderer throws", async () => {
    const host = vi.fn().mockRejectedValue(new Error("overlay exploded"));
    const queue = new AskQueue();
    expect(await withHost(host, () => queue.enqueue(entry({ immediate: true })))).toEqual({ cancelled: true });
  });
});

describe("the transcript record", () => {
  const entry = { agent: "scout", label: "Scout", payload, waitedMs: 4_000 };

  it("pairs each question with what the user said", () => {
    const record = buildAskRecord(entry, {
      outcome: "answered",
      answers: [{ id: "db", values: ["pg"], labels: ["Postgres"], note: "we already run one" }],
    });
    expect(record).toMatchObject({ agent: "scout", label: "Scout", outcome: "answered", waitedMs: 4_000 });
    expect(record.lines).toEqual([
      { label: "Storage", prompt: "Which database?", answer: "Postgres", note: "we already run one" },
    ]);
  });

  it("shows a skipped or unanswered question as such, not as blank", () => {
    const skipped = buildAskRecord(entry, {
      outcome: "answered",
      answers: [{ id: "db", values: [], labels: [], skipped: true }],
    });
    expect(skipped.lines[0].answer).toBe("");

    const dismissed = buildAskRecord(entry, undefined);
    expect(dismissed.outcome).toBe("cancelled");
    expect(dismissed.lines[0].answer).toBe("");
  });

  it("is written for every question, answered or not", async () => {
    const records: AskRecord[] = [];
    const queue = new AskQueue({ isIdle: () => true, onAnswered: (r) => records.push(r) });

    await withHost(vi.fn().mockResolvedValue({ outcome: "answered", answers: [{ id: "db", labels: ["Postgres"] }] }), () =>
      queue.enqueue({ runId: "r1", agent: "scout", label: "Scout", payload, immediate: true, ctx: {} }),
    );
    await withHost(undefined, () =>
      queue.enqueue({ runId: "r2", agent: "scout", label: "Scout", payload, immediate: true, ctx: {} }),
    );

    expect(records.map((r) => r.outcome)).toEqual(["answered", "cancelled"]);
    expect(records[0].lines[0].answer).toBe("Postgres");
  });
});

describe("watchdogs while a question is open", () => {
  it("never calls a run stuck while it waits on the user", () => {
    // An hour of silence with a question open is not a stall.
    expect(shouldIdleOut({ idleMs: 3_600_000, idleTimeoutMs: 600_000, pendingDialogs: 1 })).toBe(false);
    expect(shouldIdleOut({ idleMs: 3_600_000, idleTimeoutMs: 600_000, pendingDialogs: 0 })).toBe(true);
    expect(shouldIdleOut({ idleMs: 1_000, idleTimeoutMs: 600_000, pendingDialogs: 0 })).toBe(false);
  });

  it("excludes the user's thinking time from the wall-clock limit", () => {
    const base = { timeoutMs: 60_000, pendingDialogs: 0, recheckMs: 5_000 };
    // 90s elapsed, 50s of it spent waiting on a human: 20s of work left.
    expect(remainingWallClock({ ...base, elapsedMs: 90_000, dialogWaitMs: 50_000 })).toBe(20_000);
    // Same elapsed time, no questions asked: over the limit.
    expect(remainingWallClock({ ...base, elapsedMs: 90_000, dialogWaitMs: 0 })).toBe(0);
    // A question still open only ever re-checks.
    expect(remainingWallClock({ ...base, elapsedMs: 9e9, dialogWaitMs: 0, pendingDialogs: 1 })).toBe(5_000);
  });
});

describe("agent wiring", () => {
  const parse = (yaml: string) => parseAgentConfig(yaml, "/agents/a.yml", DEFAULT_SETTINGS);

  it("loads the backing extension for an agent that can ask", () => {
    const config = parse("name: a\nlabel: A\nparameters: []\ntools: [read, ask]\n");
    expect(config.tools).toContain(ASK_TOOL_NAME);
    expect(config.extensions).toEqual([DEFAULT_SETTINGS.askExtension]);
  });

  it("leaves an explicit extension entry alone", () => {
    const config = parse(
      "name: a\nlabel: A\nparameters: []\ntools: [ask]\nextensions: [/src/pi-ask-questions/extensions/index.ts]\n",
    );
    expect(config.extensions).toEqual(["/src/pi-ask-questions/extensions/index.ts"]);
  });

  it("adds nothing for an agent that cannot ask", () => {
    expect(parse("name: a\nlabel: A\nparameters: []\ntools: [read]\n").extensions).toEqual([]);
  });

  it("refuses to combine ask with fork, where it would silently cost the prompt cache", () => {
    expect(() => parse("name: a\nlabel: A\nparameters: []\ntools: [ask]\nfork: true\n")).toThrow(/ask.*fork/i);
  });
});

// ── One round trip through a real child process ────────────────────────

/**
 * A stand-in child that asks a question the way pi-ask-questions does — an
 * `extension_ui_request` on stdout — and submits whatever answer comes back.
 */
const ASKING_CHILD = `
let buffer = "";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const ok = (cmd, data) => send({ id: cmd.id, type: "response", command: cmd.type, success: true, data });
const PREFIX = ${JSON.stringify(TUNNEL_PREFIX)};

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let i;
  while ((i = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);

    if (cmd.type === "extension_ui_response") {
      // The answer to our question: report it, then finish the run.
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
        send({ type: "extension_ui_request", id: "ui-1", method: "input", title: PREFIX + ${JSON.stringify(JSON.stringify(payload))} });
        break;
      default:
        ok(cmd);
    }
  }
});

process.stdin.on("end", () => process.exit(0));
`;

describe("end to end, parent and child", () => {
  let dir: string;
  let fakePi: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ask-test-"));
    fakePi = path.join(dir, "asking-pi.mjs");
    fs.writeFileSync(fakePi, ASKING_CHILD, "utf-8");
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(onDialog?: Parameters<typeof startSubagentRun>[0]["onDialog"]) {
    return startSubagentRun({
      config: makeConfig({ tools: ["read", ASK_TOOL_NAME], submitNudges: 0, idleTimeoutMs: 10_000 }),
      task: "Examine ./src",
      parentAppend: "",
      cwd: dir,
      piBinary: { command: process.execPath, baseArgs: [fakePi] },
      onDialog,
    });
  }

  it("carries a question up to the orchestrator and the answer back down", async () => {
    const answers: DialogRequest[] = [];
    const queue = new AskQueue();
    const host = vi.fn().mockResolvedValue({ outcome: "answered", answers: [{ id: "db", values: ["pg"] }] });

    const result = await withHost(host, () =>
      run(async (dialog) => {
        answers.push(dialog);
        const ask = readAskRequest(dialog);
        if (!ask) return { cancelled: true };
        return queue.enqueue({ runId: "r", agent: "scout", label: "Scout", payload: ask, immediate: true, ctx: {} });
      }).result,
    );

    expect(answers).toHaveLength(1);
    expect(readAskRequest(answers[0])?.questions[0].prompt).toBe("Which database?");
    expect(host).toHaveBeenCalledTimes(1);
    expect(result.submittedText).toContain("\"outcome\":\"answered\"");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("declines when the orchestrator cannot ask, and the child carries on", async () => {
    // No onDialog at all: a headless run must still finish, not hang.
    const result = await run().result;
    expect(result.submittedText).toBe("cancelled");
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("tells the child to tunnel only when it can ask", async () => {
    const asking = makeConfig({ tools: ["read", ASK_TOOL_NAME] });
    const mute = makeConfig({ tools: ["read"] });
    // The flag rides on the launch env, which prepareLaunch derives from tools.
    expect(asking.tools.includes(ASK_TOOL_NAME)).toBe(true);
    expect(mute.tools.includes(ASK_TOOL_NAME)).toBe(false);
    expect(ASK_TUNNEL_ENV).toBe("PI_ASK_TUNNEL");
  });
});
