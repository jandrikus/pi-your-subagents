/** Resolving the session a forked subagent forks from. */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { resolveForkSource, serializeSessionBranch } from "../extensions/runtime/fork-source";

describe("serializeSessionBranch", () => {
  it("writes a v3 header followed by the entries as JSONL", () => {
    const text = serializeSessionBranch({
      sessionId: "abc",
      cwd: "/proj",
      timestamp: "2026-01-01T00:00:00.000Z",
      entries: [{ type: "message", id: "e1" }, { type: "message", id: "e2" }],
    });

    const lines = text.trimEnd().split("\n");
    expect(JSON.parse(lines[0])).toEqual({
      type: "session",
      version: 3,
      id: "abc",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/proj",
    });
    expect(lines).toHaveLength(3);
    expect(text.endsWith("\n")).toBe(true);
  });
});

describe("resolveForkSource", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses the parent's session file when it has one", async () => {
    const source = await resolveForkSource({ getSessionFile: () => "/sessions/parent.jsonl" }, dir, "scout");
    expect(source).toEqual(expect.objectContaining({ path: "/sessions/parent.jsonl", ephemeral: false }));
  });

  it("serializes an in-memory branch chronologically for an ephemeral parent", async () => {
    const source = await resolveForkSource(
      {
        getSessionFile: () => undefined,
        getSessionId: () => "sess-1",
        getCwd: () => "/proj",
        getBranch: () => [
          { timestamp: "2026-01-02T00:00:00.000Z", id: "second" },
          { timestamp: "2026-01-01T00:00:00.000Z", id: "first" },
        ],
      },
      dir,
      "scout",
    );

    expect(source?.ephemeral).toBe(true);
    const lines = fs.readFileSync(source!.path, "utf-8").trimEnd().split("\n");
    expect(JSON.parse(lines[0]).id).toBe("sess-1");
    expect(JSON.parse(lines[1]).id).toBe("first");
    expect(JSON.parse(lines[2]).id).toBe("second");

    source!.cleanup();
    expect(fs.existsSync(source!.path)).toBe(false);
  });

  it("returns undefined when there is nothing to fork from", async () => {
    expect(await resolveForkSource(undefined, dir, "scout")).toBeUndefined();
    expect(await resolveForkSource({ getSessionFile: () => undefined }, dir, "scout")).toBeUndefined();
  });
});
