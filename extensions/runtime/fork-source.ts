/**
 * Resolving what a forked subagent forks FROM.
 *
 * Normally the parent has a session file on disk and the child forks it
 * directly. When the parent is ephemeral (`--no-session`, SDK sessions), its
 * in-memory branch is serialized to a temporary v3 session file and the forked
 * child stays ephemeral too.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

export interface SessionManagerLike {
  getSessionFile?: () => string | undefined;
  getBranch?: () => Iterable<{ timestamp?: unknown }>;
  getSessionId?: () => string | undefined;
  getCwd?: () => string | undefined;
}

export interface ForkSource {
  path: string;
  /** True when the source is a temporary serialization, not a real session. */
  ephemeral: boolean;
  /** Removes any temporary file created for this source. */
  cleanup(): void;
}

const NOOP = () => {};

/**
 * Serializes a session branch (header + entries) as pi v3 JSONL, chronologically.
 */
export function serializeSessionBranch(opts: {
  sessionId: string;
  cwd: string;
  timestamp: string;
  entries: unknown[];
}): string {
  const header = {
    type: "session",
    version: 3,
    id: opts.sessionId,
    timestamp: opts.timestamp,
    cwd: opts.cwd,
  };
  return `${[JSON.stringify(header), ...opts.entries.map((e) => JSON.stringify(e))].join("\n")}\n`;
}

/**
 * Returns a fork source for the parent session, or undefined when the branch
 * cannot be materialized — in which case the caller falls back to an isolated run.
 */
export async function resolveForkSource(
  sessionManager: SessionManagerLike | undefined,
  fallbackCwd: string,
  agentName: string,
): Promise<ForkSource | undefined> {
  const file = sessionManager?.getSessionFile?.();
  if (file) return { path: file, ephemeral: false, cleanup: NOOP };
  if (!sessionManager?.getBranch) return undefined;

  try {
    const entries = [...sessionManager.getBranch()].sort((a, b) =>
      String(a.timestamp).localeCompare(String(b.timestamp)),
    );
    const text = serializeSessionBranch({
      sessionId: sessionManager.getSessionId?.() || randomUUID(),
      cwd: sessionManager.getCwd?.() || fallbackCwd,
      timestamp: new Date().toISOString(),
      entries,
    });

    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `pi-fork-src-${agentName}-`));
    const sourcePath = path.join(dir, "parent.jsonl");
    await fs.promises.writeFile(sourcePath, text, { encoding: "utf-8", mode: 0o600 });

    return {
      path: sourcePath,
      ephemeral: true,
      cleanup: () => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      },
    };
  } catch {
    return undefined;
  }
}
