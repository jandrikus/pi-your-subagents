/** CLI arguments for isolated and forked children (both RPC mode). */

import { describe, expect, it } from "vitest";

import { buildForkArgs, buildIsolatedArgs } from "../extensions/runtime/args";
import { makeConfig } from "./helpers";

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

describe("buildIsolatedArgs", () => {
  it("runs RPC mode with a lean, ephemeral child", () => {
    const args = buildIsolatedArgs({ config: makeConfig() });
    expect(flagValue(args, "--mode")).toBe("rpc");
    expect(args).toContain("--no-session");
    expect(args).toContain("--no-skills");
    expect(args).toContain("--no-extensions");
    // The task is delivered as an RPC `prompt`, never as an argv message.
    expect(args).not.toContain("-p");
    expect(args.some((a) => a.startsWith("Task:") || a.startsWith("@"))).toBe(false);
  });

  it("allowlists the reporting tools alongside the declared ones", () => {
    const args = buildIsolatedArgs({ config: makeConfig() });
    expect(flagValue(args, "--tools")).toBe("read,grep,submit,feedback");
  });

  it("omits --tools when the agent is unrestricted", () => {
    expect(buildIsolatedArgs({ config: makeConfig({ tools: [] }) })).not.toContain("--tools");
  });

  it("loads declared extensions and the child extension explicitly", () => {
    const args = buildIsolatedArgs({
      config: makeConfig({ extensions: ["npm:pi-search-tool"] }),
      childExtensionPath: "/abs/subagent-child.ts",
    });
    const loaded = args.flatMap((a, i) => (a === "-e" ? [args[i + 1]] : []));
    expect(loaded).toEqual(["npm:pi-search-tool", "/abs/subagent-child.ts"]);
    expect(args).toContain("--no-extensions"); // discovery stays off
  });

  it("passes prompt files and the model", () => {
    const args = buildIsolatedArgs({
      config: makeConfig(),
      replacePromptPath: "/tmp/system.md",
      appendPromptPath: "/tmp/append.md",
      model: "deepseek/deepseek-v4-flash-vision-exp",
    });
    expect(flagValue(args, "--system-prompt")).toBe("/tmp/system.md");
    expect(flagValue(args, "--append-system-prompt")).toBe("/tmp/append.md");
    expect(flagValue(args, "--model")).toBe("deepseek/deepseek-v4-flash-vision-exp");
  });

  it("omits --system-prompt when the agent only appends", () => {
    const args = buildIsolatedArgs({ config: makeConfig(), appendPromptPath: "/tmp/append.md" });
    expect(args).not.toContain("--system-prompt");
  });

  it("prefers the per-call thinking level, falls back to the agent's, else omits it", () => {
    const config = makeConfig({ thinking: "low" });
    expect(flagValue(buildIsolatedArgs({ config, thinking: "high" }), "--thinking")).toBe("high");
    expect(flagValue(buildIsolatedArgs({ config, thinking: "bogus" }), "--thinking")).toBe("low");
    expect(buildIsolatedArgs({ config: makeConfig() })).not.toContain("--thinking");
  });
});

describe("buildForkArgs", () => {
  it("forks the source and passes nothing that would change the prompt prefix", () => {
    const args = buildForkArgs({ source: "/sessions/parent.jsonl", ephemeral: false });
    expect(args).toEqual(["--mode", "rpc", "--fork", "/sessions/parent.jsonl"]);
  });

  it("keeps an ephemeral parent's fork out of the project session store", () => {
    // `--fork` and `--no-session` are mutually exclusive in pi, so the throwaway
    // child is pointed at the temp directory the fork source lives in.
    const args = buildForkArgs({ source: "/tmp/fork-src/parent.jsonl", ephemeral: true });
    expect(args).not.toContain("--no-session");
    expect(flagValue(args, "--session-dir")).toBe("/tmp/fork-src");
  });

  it("passes model and a valid thinking level only", () => {
    const args = buildForkArgs({ source: "/s.jsonl", ephemeral: false, model: "m", thinking: "max" });
    expect(flagValue(args, "--model")).toBe("m");
    expect(flagValue(args, "--thinking")).toBe("max");
    expect(buildForkArgs({ source: "/s.jsonl", ephemeral: false, thinking: "nope" })).not.toContain("--thinking");
  });
});
