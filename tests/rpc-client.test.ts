/**
 * PiRpcClient against a fake `pi --mode rpc` child: framing, request/response
 * correlation, dialog declining, and graceful shutdown. No real pi, no LLM.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { PiRpcClient, type RpcEvent } from "../extensions/runtime/rpc-client";

/**
 * A stand-in for the agent: speaks the same JSONL protocol, answers the few
 * commands the runner uses, and exits when stdin closes.
 */
const FAKE_CHILD = `
let buffer = "";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let i;
  while ((i = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, i);
    buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);

    if (cmd.type === "extension_ui_response") {
      send({ type: "dialog_answer", answer: cmd });
      continue;
    }
    if (cmd.type === "get_state") {
      send({ id: cmd.id, type: "response", command: "get_state", success: true,
             data: { model: { id: "fake", provider: "test", contextWindow: 4096 } } });
      continue;
    }
    if (cmd.type === "boom") {
      send({ id: cmd.id, type: "response", command: "boom", success: false, error: "nope" });
      continue;
    }
    if (cmd.type === "ask") {
      send({ type: "extension_ui_request", id: "dlg-1", method: "confirm", title: "ok?" });
      send({ id: cmd.id, type: "response", command: "ask", success: true });
      continue;
    }
    if (cmd.type === "prompt") {
      send({ type: "agent_start" });
      // A record whose payload contains U+2028: a naive line reader splits here.
      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "a\\u2028b" }] } });
      send({ type: "agent_settled" });
      send({ id: cmd.id, type: "response", command: "prompt", success: true });
      continue;
    }
    if (cmd.type === "silent") continue; // never answers — for the timeout test
    send({ id: cmd.id, type: "response", command: cmd.type, success: true });
  }
});

process.stdin.on("end", () => process.exit(0));
`;

let dir: string;
let scriptPath: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-test-"));
  scriptPath = path.join(dir, "fake-pi.mjs");
  fs.writeFileSync(scriptPath, FAKE_CHILD, "utf-8");
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function startClient(events: RpcEvent[] = []): PiRpcClient {
  const client = new PiRpcClient({
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
    env: process.env,
    requestTimeoutMs: 2000,
  });
  client.on((event) => events.push(event));
  client.start();
  return client;
}

describe("PiRpcClient", () => {
  it("correlates a response with its request and returns the data", async () => {
    const client = startClient();
    const state = await client.request<{ model: { id: string; contextWindow: number } }>({ type: "get_state" });
    expect(state.model).toMatchObject({ id: "fake", contextWindow: 4096 });
    expect(await client.shutdown()).toBe(0);
  });

  it("rejects on a failed command and surfaces the error text", async () => {
    const client = startClient();
    await expect(client.request({ type: "boom" })).rejects.toThrow("nope");
    expect(await client.tryRequest({ type: "boom" })).toBeUndefined();
    await client.shutdown();
  });

  it("times out a command the child never answers", async () => {
    const client = startClient();
    await expect(client.request({ type: "silent" }, 150)).rejects.toThrow(/timed out/);
    await client.shutdown();
  });

  it("streams events, splitting on LF only (U+2028 stays inside the payload)", async () => {
    const events: RpcEvent[] = [];
    const client = startClient(events);
    await client.request({ type: "prompt", message: "hi" });
    await client.shutdown();

    expect(events.map((e) => e.type)).toContain("agent_settled");
    const message = events.find((e) => e.type === "message_end") as any;
    expect(message.message.content[0].text).toBe("a b");
  });

  it("declines dialog requests so a child extension cannot wedge the run", async () => {
    const events: RpcEvent[] = [];
    const client = startClient(events);
    await client.request({ type: "ask" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await client.shutdown();

    const answer = events.find((e) => e.type === "dialog_answer") as any;
    expect(answer.answer).toMatchObject({ id: "dlg-1", cancelled: true });
  });

  it("shuts down by closing stdin, and reports the child's exit code", async () => {
    const client = startClient();
    expect(client.running).toBe(true);
    expect(await client.shutdown({ abort: true })).toBe(0);
    expect(client.running).toBe(false);
    // Shutting down twice is harmless.
    expect(await client.shutdown()).toBe(0);
  });

  it("rejects pending requests when the child dies", async () => {
    const client = new PiRpcClient({
      command: process.execPath,
      args: ["-e", "process.exit(3)"],
      cwd: dir,
      env: process.env,
    });
    client.start();
    await expect(client.request({ type: "get_state" }, 5000)).rejects.toThrow(/exited/);
    expect(await client.waitForExit()).toBe(3);
  });
});
