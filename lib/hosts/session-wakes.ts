import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAgentDir, getSessionsDir } from "../omp/paths";
import { isRecord } from "../type-guards";
import { validLaunchEntry, type HostResumeEntry } from "./host-resume";

export type ScheduledPrompt = { dueAt: number; usageReset: boolean };
export type SessionWake = HostResumeEntry & ScheduledPrompt;
type SessionWakesDeps = { wake(entry: SessionWake): Promise<void>; changed(): void; log(message: string): void };

const MAX_DELAY_MS = 2 ** 31 - 1;
const MAX_WAKE_ATTEMPTS = 10;
const MAX_WAKES = 30;

export class SessionWakes {
  private readonly path: string;
  private readonly root: string;
  private entries = new Map<string, SessionWake>();
  private readonly retries = new Map<string, { at: number; count: number; total: number }>();
  private readonly inFlight = new Set<string>();
  private timer?: NodeJS.Timeout;
  private invalid = false;
  private stopped = false;
  private readonly retryMs: number;
  private readonly maxAttempts: number;
  private readonly maxWakes: number;

  constructor(private readonly deps: SessionWakesDeps, options: { path?: string; sessionsRoot?: string; retryMs?: number; maxAttempts?: number; maxWakes?: number } = {}) {
    this.path = options.path ?? join(getAgentDir(), "omp-web", "session-wakes.json");
    this.root = options.sessionsRoot ?? getSessionsDir();
    this.retryMs = options.retryMs ?? 60_000;
    this.maxAttempts = options.maxAttempts ?? MAX_WAKE_ATTEMPTS;
    this.maxWakes = options.maxWakes ?? MAX_WAKES;
  }

  load(): void {
    let raw: unknown;
    try {
      if (lstatSync(this.path).isSymbolicLink()) throw new Error("must not be a symlink");
      raw = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.arm();
      this.invalid = true; this.deps.log(`kept unreadable ${this.path}: ${String(error)}`);
      return this.arm();
    }
    try {
      if (!Array.isArray(raw)) throw new Error("not a list");
      const loaded = new Map<string, SessionWake>();
      for (const item of raw) {
        if (!isRecord(item) || typeof item.dueAt !== "number" || !Number.isFinite(item.dueAt) || typeof item.usageReset !== "boolean") throw new Error("invalid entry");
        const entry = validLaunchEntry(item, this.root);
        if (!entry) continue;
        if (loaded.has(entry.sessionId)) throw new Error("duplicate session");
        loaded.set(entry.sessionId, { ...entry, dueAt: item.dueAt, usageReset: item.usageReset });
      }
      for (const [id, entry] of this.entries) loaded.set(id, entry);
      const dropped = loaded.size !== raw.length;
      this.entries = loaded;
      if (dropped) this.flush();
      if (loaded.size > 0) this.deps.changed();
    } catch (error) {
      this.invalid = true; this.deps.log(`kept invalid ${this.path}: ${String(error)}`);
    }
    this.arm();
  }

  scheduled(sessionId: string): ScheduledPrompt | undefined {
    const entry = this.entries.get(sessionId);
    return entry && { dueAt: entry.dueAt, usageReset: entry.usageReset };
  }

  update(entry: HostResumeEntry, next: ScheduledPrompt | null): void {
    const old = this.entries.get(entry.sessionId);
    if (this.stopped) return;
    if (next === null) {
      if (!old) return;
      this.entries.delete(entry.sessionId);
    } else {
      if (old && old.dueAt === next.dueAt && old.usageReset === next.usageReset && JSON.stringify(old.launch) === JSON.stringify(entry.launch)) return;
      this.entries.set(entry.sessionId, { ...entry, ...next });
    }
    this.retries.delete(entry.sessionId);
    this.flush();
    if (old?.dueAt !== next?.dueAt || old?.usageReset !== next?.usageReset) this.deps.changed();
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer); this.timer = undefined;
  }

  private flush(): void {
    if (this.invalid) return;
    const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify([...this.entries.values()]), { mode: 0o600, flag: "wx" });
      chmodSync(temp, 0o600);
      renameSync(temp, this.path);
    } catch (error) {
      this.deps.log(`could not save ${this.path}: ${String(error)}`);
    } finally { rmSync(temp, { force: true }); }
  }

  private wakeAt(entry: SessionWake): number { return Math.max(entry.dueAt, this.retries.get(entry.sessionId)?.at ?? 0); }

  private arm(): void {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.stopped) return;
    let at = Infinity;
    for (const entry of this.entries.values()) {
      if (this.inFlight.has(entry.sessionId)) continue;
      at = Math.min(at, this.wakeAt(entry));
    }
    if (!Number.isFinite(at)) return;
    this.timer = setTimeout(() => this.tick(), Math.min(Math.max(0, at - Date.now()), MAX_DELAY_MS));
    this.timer.unref?.();
  }

  private tick(): void {
    this.timer = undefined;
    const now = Date.now();
    let removed = false;
    for (const entry of [...this.entries.values()]) {
      if (this.inFlight.has(entry.sessionId) || this.wakeAt(entry) > now) continue;
      if (!existsSync(entry.launch.sessionFile)) { this.entries.delete(entry.sessionId); this.retries.delete(entry.sessionId); removed = true; continue; }
      this.inFlight.add(entry.sessionId);
      void this.attemptWake(entry);
    }
    if (removed) { this.flush(); this.deps.changed(); }
    this.arm();
  }

  private async attemptWake(entry: SessionWake): Promise<void> {
    try {
      await this.deps.wake(entry);
      this.inFlight.delete(entry.sessionId);
      if (this.stopped) return;
      if (this.entries.get(entry.sessionId) === entry) {
        const total = (this.retries.get(entry.sessionId)?.total ?? 0) + 1;
        if (total >= this.maxWakes) this.giveUp(entry, `gave up waking session ${entry.sessionId} after ${total} wakes left it pending`);
        else this.retries.set(entry.sessionId, { at: Date.now() + this.retryMs, count: 0, total });
      }
    } catch (error) {
      this.inFlight.delete(entry.sessionId);
      if (this.stopped) return;
      if (this.entries.get(entry.sessionId) === entry) {
        const retry = this.retries.get(entry.sessionId);
        const count = (retry?.count ?? 0) + 1, total = (retry?.total ?? 0) + 1;
        if (count >= this.maxAttempts || total >= this.maxWakes) {
          this.giveUp(entry, `gave up waking session ${entry.sessionId} after ${count} attempts: ${String(error)}`);
        } else {
          this.retries.set(entry.sessionId, { at: Date.now() + this.retryMs, count, total });
          this.deps.log(`could not wake session ${entry.sessionId}: ${String(error)}`);
        }
      }
    }
    this.arm();
  }

  private giveUp(entry: SessionWake, message: string): void {
    this.entries.delete(entry.sessionId);
    this.retries.delete(entry.sessionId);
    this.flush();
    this.deps.changed();
    this.deps.log(message);
  }
}
