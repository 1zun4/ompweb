import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionWakes } from "./session-wakes.ts";

const OTHER = "22222222-2222-4222-8222-222222222222";
const sleep = ms => new Promise(done => setTimeout(done, ms));
async function until(check, timeoutMs = 2_000) {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}

function fixture(t, options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-wakes-"))), sessionsRoot = join(dir, "sessions"), path = join(dir, "omp-web", "session-wakes.json");
  mkdirSync(sessionsRoot); mkdirSync(dirname(path));
  const entry = { sessionId: "11111111-1111-4111-8111-111111111111", launch: { cwd: dir, recordedCwd: null, sessionFile: join(sessionsRoot, "one.jsonl"), advisor: false } };
  writeFileSync(entry.launch.sessionFile, JSON.stringify({ type: "session", id: entry.sessionId }) + "\n");
  const woken = [], wokenAt = [], logs = [];
  let changes = 0;
  const deps = { wake: async wake => { woken.push(wake.sessionId); wokenAt.push(Date.now()); if (typeof options.fail === "function" ? options.fail() : options.fail) throw new Error("spawn failed"); }, changed: () => { changes++; }, log: message => logs.push(message) };
  const make = () => { const wakes = new SessionWakes(deps, { path, sessionsRoot, retryMs: options.retryMs, maxAttempts: options.maxAttempts, maxWakes: options.maxWakes }); t.after(() => wakes.stop()); return wakes; };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path, sessionsRoot, entry, woken, wokenAt, logs, changes: () => changes, make };
}

test("an entry persists 0600 and a new table reloads it; a live empty list removes it", t => {
  const f = fixture(t), wakes = f.make(), due = Date.now() + 3_600_000;
  wakes.update(f.entry, { dueAt: due, usageReset: true });
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), [{ ...f.entry, dueAt: due, usageReset: true }]);
  if (process.platform !== "win32") assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.equal(f.changes(), 1);
  wakes.update(f.entry, { dueAt: due, usageReset: true });
  assert.equal(f.changes(), 1, "an unchanged report refreshes nothing");
  wakes.stop();
  const reloaded = f.make(); reloaded.load();
  assert.deepEqual(reloaded.scheduled(f.entry.sessionId), { dueAt: due, usageReset: true });
  reloaded.update(f.entry, null);
  assert.equal(reloaded.scheduled(f.entry.sessionId), undefined);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), []);
});

test("a due entry is woken once, then again only after the retry delay", async t => {
  const f = fixture(t, { fail: true, retryMs: 40 }), wakes = f.make();
  wakes.update(f.entry, { dueAt: Date.now() - 1, usageReset: true });
  await until(() => f.logs.length >= 1);
  assert.deepEqual(f.woken, [f.entry.sessionId]);
  assert.match(f.logs.join("|"), /could not wake session .*spawn failed/);
  await until(() => f.woken.length >= 2);
  assert.ok(f.wokenAt[1] - f.wokenAt[0] >= 35, `a failed wake retries without spinning (${f.wokenAt[1] - f.wokenAt[0]}ms)`);
  assert.equal(wakes.scheduled(f.entry.sessionId)?.usageReset, true, "a failed wake keeps the entry");
});

test("a failing wake gives up after the attempt cap, removes the entry and stops retrying", async t => {
  const f = fixture(t, { fail: true, retryMs: 20, maxAttempts: 3 }), wakes = f.make();
  wakes.update(f.entry, { dueAt: Date.now() - 1, usageReset: true });
  await until(() => wakes.scheduled(f.entry.sessionId) === undefined);
  assert.equal(f.woken.length, 3);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), []);
  assert.equal(f.changes(), 2);
  assert.match(f.logs.at(-1) ?? "", /gave up waking session .* after 3 attempts: .*spawn failed/);
  await sleep(60);
  assert.equal(f.woken.length, 3);
});

test("a successful wake resets prior failures and does not trip the cap", async t => {
  let calls = 0;
  const f = fixture(t, { fail: () => { const n = calls++; return n === 0 || n === 1 || n === 3 || n === 4; }, retryMs: 15, maxAttempts: 3 }), wakes = f.make();
  wakes.update(f.entry, { dueAt: Date.now() - 1, usageReset: true });
  await until(() => f.woken.length >= 6);
  assert.equal(wakes.scheduled(f.entry.sessionId)?.usageReset, true);
});

test("wakes that succeed but leave the prompt pending give up after the total cap", async t => {
  const f = fixture(t, { retryMs: 10, maxWakes: 4 }), wakes = f.make();
  wakes.update(f.entry, { dueAt: Date.now() - 1, usageReset: true });
  await until(() => wakes.scheduled(f.entry.sessionId) === undefined);
  assert.equal(f.woken.length, 4);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), []);
  assert.match(f.logs.at(-1) ?? "", /gave up waking session .* after 4 wakes/);
});

test("an entry not yet due is not woken", async t => {
  const f = fixture(t), wakes = f.make();
  wakes.update(f.entry, { dueAt: Date.now() + 3_600_000, usageReset: false });
  await sleep(20);
  assert.deepEqual(f.woken, []);
});

test("a deleted session file is dropped on load and when due", async t => {
  const f = fixture(t), gone = { ...f.entry, sessionId: OTHER, launch: { ...f.entry.launch, sessionFile: join(f.sessionsRoot, "gone.jsonl") } };
  const later = Date.now() + 3_600_000;
  writeFileSync(f.path, JSON.stringify([{ ...gone, dueAt: later, usageReset: true }, { ...f.entry, dueAt: later, usageReset: false }]));
  const wakes = f.make(); wakes.load();
  assert.equal(wakes.scheduled(OTHER), undefined);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")).map(entry => entry.sessionId), [f.entry.sessionId]);
  wakes.update(f.entry, { dueAt: Date.now() - 1, usageReset: false });
  rmSync(f.entry.launch.sessionFile);
  await until(() => wakes.scheduled(f.entry.sessionId) === undefined);
  assert.deepEqual(f.woken, []);
  assert.equal(wakes.scheduled(f.entry.sessionId), undefined);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), []);
});

test("a malformed or outside-root table is kept and never overwritten", t => {
  const f = fixture(t), evil = join(f.dir, "evil.jsonl");
  writeFileSync(evil, JSON.stringify({ type: "session", id: f.entry.sessionId }) + "\n");
  for (const raw of ["{bad", JSON.stringify([{ ...f.entry, launch: { ...f.entry.launch, sessionFile: evil }, dueAt: 1, usageReset: true }])]) {
    writeFileSync(f.path, raw);
    const wakes = f.make(); wakes.load();
    wakes.update(f.entry, { dueAt: Date.now() + 3_600_000, usageReset: true });
    assert.equal(readFileSync(f.path, "utf8"), raw);
    wakes.stop();
  }
  assert.equal(f.logs.filter(line => line.startsWith("kept ")).length, 2);
});
