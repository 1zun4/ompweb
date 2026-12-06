import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { filePathApiSegments } from "../file-paths.ts";
import { workspaceHarness } from "./workspace-test-helper.mjs";

test("worktrees are granted only by their owner and dirty removal requires explicit force", async (t) => {
 const f=await workspaceHarness();t.after(()=>f.close());const owner=await f.startHost();const other=await f.startHost();const cwd=owner.project;
 const git=(...args)=>execFileSync("git",["-C",cwd,...args]);git("init","-q");git("config","user.name","Workspace test");git("config","user.email","test@example.invalid");writeFileSync(join(cwd,"file.txt"),"base");git("add",".");git("commit","-qm","fixture");
 await owner.host.sessionOps.validateCwd(cwd);
 const added=await owner.host.workspaceOps.addWorktree(cwd,"feature/remote");assert.equal(added.ok,true);const target=added.value.path;
 const input={segments:filePathApiSegments(target),sessionId:null};assert.equal((await owner.host.workspaceOps.listFiles(input,false)).ok,true);assert.equal((await other.host.workspaceOps.listFiles(input,false)).status,403);
 const listing=await owner.host.workspaceOps.listWorktrees(target);assert.equal(listing.value.projectRoot,cwd);assert.equal(listing.value.currentWorktreePath,target);
 writeFileSync(join(target,"file.txt"),"dirty bytes");const dirty=await owner.host.workspaceOps.removeWorktree(cwd,target,false);assert.equal(dirty.status,409);assert.equal(dirty.code,"worktree_dirty");assert.equal(existsSync(target),true);
 const main=await owner.host.workspaceOps.removeWorktree(cwd,cwd,true);assert.equal(main.ok,false);assert.equal(existsSync(cwd),true);
 const unrelated=await owner.host.workspaceOps.removeWorktree(cwd,other.project,true);assert.equal(unrelated.ok,false);assert.equal(existsSync(other.project),true);
 assert.deepEqual(await owner.host.workspaceOps.removeWorktree(cwd,target,true),{ok:true,value:null});assert.equal(existsSync(target),false);
 rmSync(`${cwd}-worktrees`, { recursive: true, force: true });
 symlinkSync(other.project, `${cwd}-worktrees`, "dir");
 const escape = await owner.host.workspaceOps.addWorktree(cwd,"feature/escape"); assert.equal(escape.ok,false); assert.equal(existsSync(join(other.project,"feature-escape")),false);
});

test("branches, the keep-updated flag and an update travel the host link", async (t) => {
  const f = await workspaceHarness(); t.after(() => f.close()); const owner = await f.startHost(); const cwd = owner.project; const ops = owner.host.workspaceOps;
  const origin = join(owner.home, "origin.git");
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git(owner.home, "init", "-q", "--bare", "-b", "main", origin);
  git(cwd, "init", "-q", "-b", "main"); git(cwd, "config", "user.name", "Workspace test"); git(cwd, "config", "user.email", "test@example.invalid"); git(cwd, "remote", "add", "origin", origin);
  writeFileSync(join(cwd, "file.txt"), "base"); git(cwd, "add", "."); git(cwd, "commit", "-qm", "fixture"); git(cwd, "push", "-q", "origin", "main", "main:feature");
  await owner.host.sessionOps.validateCwd(cwd);
  const listed = await ops.gitBranches(cwd, true); assert.equal(listed.ok, true); assert.equal(listed.value.fetchError, null);
  assert.deepEqual(listed.value.branches.find((branch) => branch.name === "feature"),
    { name: "feature", local: false, remote: true, upstream: null, ahead: 0, behind: 0, gone: false, worktree: null, dirty: null, autoUpdate: false });
  const added = await ops.addWorktree(cwd, "feature"); assert.equal(added.ok, true); const target = added.value.path;
  assert.equal(git(target, "rev-parse", "--abbrev-ref", "feature@{upstream}"), "origin/feature");
  assert.equal((await ops.setBranchAutoUpdate(cwd, "missing", true)).code, "branch_not_found");
  assert.deepEqual(await ops.setBranchAutoUpdate(cwd, "feature", true), { ok: true, value: null });
  const checkedOut = (await ops.gitBranches(cwd, false)).value.branches.find((branch) => branch.name === "feature");
  assert.deepEqual([checkedOut.worktree, checkedOut.dirty, checkedOut.autoUpdate, checkedOut.upstream], [target, false, true, "origin/feature"]);
  writeFileSync(join(cwd, "file.txt"), "next"); git(cwd, "commit", "-qam", "next"); git(cwd, "push", "-q", "origin", "main:feature");
  assert.deepEqual(await ops.updateBranch(target), { ok: true, value: { update: { branch: "feature", upstream: "origin/feature", status: "updated", files: [], detail: "" } } });
  assert.equal(git(target, "rev-parse", "HEAD"), git(cwd, "rev-parse", "main"));
  assert.deepEqual(await ops.updateBranch(target), { ok: true, value: { update: null } });
  assert.equal((await ops.updateBranch(owner.home)).ok, false);
});

test("cleanup removes only clean worktrees whose sessions are all gone", async (t) => {
  const f = await workspaceHarness(); t.after(() => f.close()); const owner = await f.startHost(); const cwd = owner.project; const ops = owner.host.workspaceOps;
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git(cwd, "init", "-q", "-b", "main"); git(cwd, "config", "user.name", "Workspace test"); git(cwd, "config", "user.email", "test@example.invalid");
  writeFileSync(join(cwd, "file.txt"), "base"); git(cwd, "add", "."); git(cwd, "commit", "-qm", "fixture");
  await owner.host.sessionOps.validateCwd(cwd);
  const tree = {};
  for (const name of ["gone", "live", "fresh", "dirty", "selected"]) {
    const added = await ops.addWorktree(cwd, name); assert.equal(added.ok, true); tree[name] = added.value.path;
  }
  const sessions = (path) => join(owner.agentDir, "sessions", `-${relative(owner.home, path).replace(/[\\/:]/g, "-")}`);
  mkdirSync(sessions(tree.live), { recursive: true });
  writeFileSync(join(owner.agentDir, "omp-web", "session-cwds.json"), JSON.stringify(["gone", "live", "dirty", "selected"].map((name) => ({ cwd: tree[name], at: Date.now() }))));
  const id = "11111111-2222-4333-8444-c1ea0c1ea001";
  writeFileSync(join(sessions(tree.live), `2026-01-01T00-00-00-000Z_${id}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: tree.live })}\n${JSON.stringify({ type: "message", id: "aaaaaaaa", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } })}\n`);
  writeFileSync(join(tree.dirty, "file.txt"), "uncommitted");

  assert.equal((await ops.cleanWorktrees(cwd, "nope", null)).status, 400);
  const preview = await ops.cleanWorktrees(cwd, [tree.selected], null);
  assert.deepEqual(preview.value.removed.map((entry) => entry.branch), ["gone"]);
  assert.deepEqual(preview.value.kept.map((entry) => [entry.branch, entry.dirty]), [["dirty", true]]);
  assert.equal(existsSync(tree.gone), true);
  assert.deepEqual((await ops.cleanWorktrees(cwd, [], [tree.live, tree.fresh])).value, { removed: [], kept: [] });
  assert.deepEqual((await ops.cleanWorktrees(cwd, [tree.selected], [])).value, { removed: [], kept: [] });

  const cleaned = await ops.cleanWorktrees(cwd, [tree.selected], [tree.gone, tree.dirty]);
  assert.deepEqual(cleaned.value.removed.map((entry) => entry.branch), ["gone"]);
  assert.deepEqual(cleaned.value.kept.map((entry) => entry.branch), ["dirty"]);
  assert.equal(cleaned.value.kept[0].dirty, true);
  assert.deepEqual(["gone", "live", "fresh", "dirty", "selected"].map((name) => existsSync(tree[name])), [false, true, true, true, true]);
  assert.equal(git(cwd, "rev-parse", "--verify", "refs/heads/gone").length, 40);
});

test("cleanup keeps the worktree of a running session and reports a sessions directory it cannot read", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-cleanup-")));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const { grantWorkspaceRoot } = await import("./workspace-roots.ts");
  const { StagedUploads } = await import("./uploads.ts");
  const { createWorkspaceService } = await import("./workspace-ops.ts");
  const { getSessionDirNameForCwd, getSessionsDir } = await import("../omp/paths.ts");
  const { recordSessionCwd, sessionCwds } = await import("./session-cwds.ts");
  const cwd = join(root, "repo"); mkdirSync(cwd);
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.name", "Workspace test"); git("config", "user.email", "test@example.invalid");
  writeFileSync(join(cwd, "file.txt"), "base"); git("add", "."); git("commit", "-qm", "fixture");
  grantWorkspaceRoot(root);
  let live = () => [];
  const service = createWorkspaceService(new StagedUploads(() => {}), () => {}, (action) => action(() => live()));
  t.after(() => service.stop());
  const running = (await service.ops.addWorktree(cwd, "running")).value.path;
  const unreadable = (await service.ops.addWorktree(cwd, "unreadable")).value.path;
  for (const tree of [running, unreadable]) recordSessionCwd(tree);
  mkdirSync(getSessionsDir(), { recursive: true });
  writeFileSync(join(getSessionsDir(), getSessionDirNameForCwd(unreadable)), "not a directory");

  live = () => [join(running, "src")];
  const guarded = await service.ops.cleanWorktrees(cwd, [], [running, unreadable]);
  assert.deepEqual(guarded.value.removed, []);
  assert.deepEqual(guarded.value.kept.map((entry) => [entry.branch, entry.dirty]), [["unreadable", false]]);
  assert.equal(existsSync(running), true);

  live = () => [];
  const cleaned = await service.ops.cleanWorktrees(cwd, [], [running, unreadable]);
  assert.deepEqual(cleaned.value.removed.map((entry) => entry.branch), ["running"]);
  assert.deepEqual([existsSync(running), existsSync(unreadable)], [false, true]);

  const first = (await service.ops.addWorktree(cwd, "first")).value.path;
  const late = (await service.ops.addWorktree(cwd, "late")).value.path;
  for (const tree of [first, late]) recordSessionCwd(tree);
  assert.deepEqual(sessionCwds().map((entry) => entry.cwd), [unreadable, first, late]);
  let checks = 0;
  live = () => (checks++ === 0 ? [] : [late]);
  const racing = await service.ops.cleanWorktrees(cwd, [], [first, late]);
  assert.deepEqual(racing.value.removed.map((entry) => entry.branch), ["first"]);
  assert.deepEqual([existsSync(first), existsSync(late)], [false, true]);

  const target = (await service.ops.addWorktree(cwd, "target")).value.path;
  recordSessionCwd(target);
  checks = 0;
  live = () => (checks++ === 0 ? [] : [target]);
  const sameTree = await service.ops.cleanWorktrees(cwd, [], [target]);
  assert.deepEqual([sameTree.value, checks, existsSync(target)], [{ removed: [], kept: [] }, 2, true]);

  live = () => [];
  const nested = (await service.ops.addWorktree(cwd, "nested")).value.path;
  mkdirSync(join(nested, "src"));
  recordSessionCwd(nested);
  const subdirectory = join(getSessionsDir(), getSessionDirNameForCwd(join(nested, "src")));
  mkdirSync(subdirectory, { recursive: true });
  writeFileSync(join(subdirectory, "2026-01-01T00-00-00-000Z_unlisted.jsonl"), "not a session header\n");
  assert.deepEqual((await service.ops.cleanWorktrees(cwd, [], [nested])).value, { removed: [], kept: [] });
  assert.equal(existsSync(nested), true);

  const onlySub = (await service.ops.addWorktree(cwd, "only-sub")).value.path;
  mkdirSync(join(onlySub, "src"));
  recordSessionCwd(join(onlySub, "src"));
  mkdirSync(join(getSessionsDir(), getSessionDirNameForCwd(join(onlySub, "src"))), { recursive: true });
  const pair = (await service.ops.addWorktree(cwd, "pair")).value.path;
  const pairTwo = (await service.ops.addWorktree(cwd, "pair-two")).value.path;
  mkdirSync(join(pair, "two"));
  recordSessionCwd(join(pair, "two"));
  const pairTwoSessions = join(getSessionsDir(), getSessionDirNameForCwd(pairTwo));
  mkdirSync(pairTwoSessions, { recursive: true });
  const attributed = await service.ops.cleanWorktrees(cwd, [], [onlySub, pair, pairTwo]);
  assert.deepEqual(attributed.value.removed.map((entry) => entry.branch).sort(), ["only-sub", "pair"]);
  assert.deepEqual([existsSync(onlySub), existsSync(pair), existsSync(pairTwo)], [false, false, true]);
  assert.equal(existsSync(pairTwoSessions), true);

  const again = (await service.ops.addWorktree(cwd, "again")).value.path;
  recordSessionCwd(again, 0);
  assert.deepEqual((await service.ops.cleanWorktrees(cwd, [], [again])).value, { removed: [], kept: [] });

  const budgeted = (await service.ops.addWorktree(cwd, "budgeted")).value.path;
  recordSessionCwd(budgeted);
  const realNow = Date.now;
  let tick = realNow();
  Date.now = () => (tick += 20_000);
  try {
    const expired = await service.ops.cleanWorktrees(cwd, [], null);
    assert.deepEqual(expired.value.removed, []);
    assert.ok(expired.value.kept.some((entry) => entry.branch === "budgeted" && entry.dirty === false && /timed out/i.test(entry.error)));
  } finally {
    Date.now = realNow;
  }
  assert.equal(existsSync(budgeted), true);
});
