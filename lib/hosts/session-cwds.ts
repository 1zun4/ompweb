import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPathWithinRoots } from "../file-access";
import { getAgentDir } from "../omp/paths";
import { isRecord } from "../type-guards";

export type SessionCwd = { cwd: string; at: number };

const recordPath = () => join(getAgentDir(), "omp-web", "session-cwds.json");

export function sessionCwds(): SessionCwd[] {
  let value: unknown;
  try { value = JSON.parse(readFileSync(recordPath(), "utf8")); }
  catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  }
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is SessionCwd => isRecord(entry) && typeof entry.cwd === "string" && typeof entry.at === "number");
}

function write(entries: SessionCwd[]): void {
  const path = recordPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(entries), { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function recordSessionCwd(cwd: string, at = Date.now()): void {
  write([...sessionCwds().filter((entry) => entry.cwd !== cwd), { cwd, at }]);
}

export function forgetSessionCwds(root: string): void {
  const entries = sessionCwds();
  const kept = entries.filter((entry) => !isPathWithinRoots(entry.cwd, new Set([root])));
  if (kept.length !== entries.length) write(kept);
}
