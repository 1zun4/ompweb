import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { addWorktree } = await import("./worktree.ts");
const { branchUpdateNote, listBranches, setBranchAutoUpdate, updateBranch } = await import("./git-branches.ts");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "safe.directory=*", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd, file, content, message) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "omp-web-branches-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const repo = join(root, "repo");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  for (const clone of [seed, repo]) {
    git(root, "clone", "-q", origin, clone);
    git(clone, "config", "user.email", "omp-web@example.invalid");
    git(clone, "config", "user.name", "omp-web test");
    git(clone, "config", "core.autocrlf", "false");
  }
  commit(seed, "file.txt", "base\n", "base");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(repo, "pull", "-q", "origin", "main");
  git(seed, "checkout", "-qb", "feature");
  const featureHead = commit(seed, "feature.txt", "feature\n", "feature");
  git(seed, "push", "-q", "origin", "feature");
  return { root, origin, seed, repo, featureHead };
}

const branchOf = (listing, name) => listing.branches.find((branch) => branch.name === name);

test("a branch that exists only on origin gets a worktree on a local tracking branch", async (t) => {
  const f = fixture(t);
  assert.equal(branchOf(await listBranches(f.repo, false), "feature"), undefined);
  const fetched = await listBranches(f.repo, true);
  assert.equal(fetched.fetchError, null);
  assert.deepEqual(branchOf(fetched, "feature"),
    { name: "feature", local: false, remote: true, upstream: null, ahead: 0, behind: 0, gone: false, worktree: null, dirty: null, autoUpdate: false });

  const added = await addWorktree(f.repo, "feature");
  assert.equal(git(added.path, "rev-parse", "HEAD"), f.featureHead);
  assert.notEqual(git(f.repo, "rev-parse", "HEAD"), f.featureHead);
  assert.equal(git(added.path, "rev-parse", "--abbrev-ref", "feature@{upstream}"), "origin/feature");
  const feature = branchOf(await listBranches(f.repo, false), "feature");
  assert.deepEqual({ ...feature, worktree: null },
    { name: "feature", local: true, remote: true, upstream: "origin/feature", ahead: 0, behind: 0, gone: false, worktree: null, dirty: false, autoUpdate: false });
  assert.equal(readFileSync(join(feature.worktree, "feature.txt"), "utf8"), "feature\n");
});

test("a new worktree for a name origin has starts there even before any fetch, a new name starts at HEAD", async (t) => {
  const f = fixture(t);
  const late = commit(f.seed, "late.txt", "late\n", "late");
  git(f.seed, "push", "-q", "origin", "HEAD:refs/heads/late");
  assert.equal(git((await addWorktree(f.repo, "late")).path, "rev-parse", "HEAD"), late);
  assert.equal(git((await addWorktree(f.repo, "brand-new")).path, "rev-parse", "HEAD"), git(f.repo, "rev-parse", "HEAD"));
});

test("listing reports ahead, behind, dirty and a gone upstream", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  commit(path, "local.txt", "local\n", "local");
  commit(f.seed, "remote.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  writeFileSync(join(path, "untracked.txt"), "x");
  const behind = branchOf(await listBranches(f.repo, true), "feature");
  assert.deepEqual([behind.ahead, behind.behind, behind.dirty, behind.gone], [1, 1, true, false]);
  git(f.seed, "push", "-q", "origin", "--delete", "feature");
  const gone = branchOf(await listBranches(f.repo, true), "feature");
  assert.deepEqual([gone.gone, gone.remote, gone.local], [true, false, true]);
});

test("keeping a branch updated is opt-in, per branch, and never touches the project root", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  const head = commit(f.seed, "remote.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  assert.equal(await updateBranch(path), null);
  assert.notEqual(git(path, "rev-parse", "HEAD"), head);

  await assert.rejects(() => setBranchAutoUpdate(f.repo, "missing", true), /^Error: Branch not found/);
  await setBranchAutoUpdate(f.repo, "feature", true);
  assert.equal(branchOf(await listBranches(f.repo, false), "feature").autoUpdate, true);
  await setBranchAutoUpdate(f.repo, "feature", false);
  assert.equal(branchOf(await listBranches(f.repo, false), "feature").autoUpdate, false);
  assert.equal(await updateBranch(path), null);

  commit(f.seed, "main.txt", "main\n", "main moves");
  git(f.seed, "push", "-q", "origin", "HEAD:main");
  await setBranchAutoUpdate(f.repo, "main", true);
  const rootHead = git(f.repo, "rev-parse", "HEAD");
  assert.equal(await updateBranch(f.repo), null);
  assert.equal(git(f.repo, "rev-parse", "HEAD"), rootHead);
});

test("an update fast-forwards when it can and is silent when there is nothing to bring in", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  await setBranchAutoUpdate(f.repo, "feature", true);
  assert.equal(await updateBranch(path), null);
  const head = commit(f.seed, "remote.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  assert.deepEqual(await updateBranch(path), { branch: "feature", upstream: "origin/feature", status: "updated", files: [], detail: "" });
  assert.equal(git(path, "rev-parse", "HEAD"), head);
  assert.equal(await updateBranch(path), null);
});

test("an update merges when the branch has its own commits", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  await setBranchAutoUpdate(f.repo, "feature", true);
  const local = commit(path, "local.txt", "local\n", "local");
  const remote = commit(f.seed, "remote.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  assert.equal((await updateBranch(path)).status, "updated");
  assert.deepEqual(git(path, "rev-parse", "HEAD^1", "HEAD^2").split("\n"), [local, remote]);
  assert.equal(git(path, "status", "--porcelain"), "");
});

test("a conflicting update is aborted and named for the agent", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  await setBranchAutoUpdate(f.repo, "feature", true);
  const local = commit(path, "feature.txt", "local\n", "local");
  commit(f.seed, "feature.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  const update = await updateBranch(path);
  assert.deepEqual(update, { branch: "feature", upstream: "origin/feature", status: "conflict", files: ["feature.txt"], detail: "" });
  assert.equal(git(path, "rev-parse", "HEAD"), local);
  assert.equal(git(path, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(path, "feature.txt"), "utf8"), "local\n");
  assert.equal(existsSync(join(git(path, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")), false);
  const note = branchUpdateNote(update);
  assert.match(note, /merging `origin\/feature` into `feature` conflicted in:\n\n- feature\.txt\n\nThe merge was aborted/);
  assert.match(note, /Merge `origin\/feature` into `feature` yourself; do not rebase or force-push/);
});

test("a dirty tree is left alone, and a failed fetch is reported", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  await setBranchAutoUpdate(f.repo, "feature", true);
  writeFileSync(join(path, "feature.txt"), "uncommitted\n");
  assert.equal(await updateBranch(path), null);
  commit(f.seed, "remote.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  const dirty = await updateBranch(path);
  assert.equal(dirty.status, "dirty");
  assert.match(branchUpdateNote(dirty), /`feature` was not updated from `origin\/feature`.*uncommitted changes/);
  assert.equal(git(path, "rev-parse", "HEAD"), f.featureHead);
  assert.equal(readFileSync(join(path, "feature.txt"), "utf8"), "uncommitted\n");
  assert.equal(existsSync(join(path, "remote.txt")), false);

  rmSync(f.origin, { recursive: true, force: true });
  const failed = await updateBranch(path);
  assert.equal(failed.status, "fetch_failed");
  assert.match(branchUpdateNote(failed), /git fetch failed \(.+\)/);
});

test("turning keep-updated off reports a config that could not be written", async (t) => {
  const f = fixture(t);
  await addWorktree(f.repo, "feature");
  await setBranchAutoUpdate(f.repo, "feature", false);
  await setBranchAutoUpdate(f.repo, "feature", true);
  const lock = join(f.repo, ".git", "config.lock");
  writeFileSync(lock, "");
  await assert.rejects(() => setBranchAutoUpdate(f.repo, "feature", false));
  rmSync(lock);
  assert.equal(branchOf(await listBranches(f.repo, false), "feature").autoUpdate, true);
});

test("overlapping updates of one worktree are one update", async (t) => {
  const f = fixture(t);
  const { path } = await addWorktree(f.repo, "feature");
  await setBranchAutoUpdate(f.repo, "feature", true);
  commit(f.seed, "remote.txt", "remote\n", "remote");
  git(f.seed, "push", "-q", "origin", "feature");
  const first = updateBranch(path);
  assert.equal(updateBranch(path), first);
  assert.equal((await first).status, "updated");
  assert.equal(await updateBranch(path), null);
});

test("a merge that could not be undone is not described as undone", () => {
  const note = branchUpdateNote({ branch: "feature", upstream: "origin/feature", status: "abort_failed", files: ["a.txt"], detail: "index.lock exists" });
  assert.match(note, /conflicted in:\n\n- a\.txt\n\nUndoing it with `git merge --abort` failed too \(index\.lock exists\)/);
  assert.match(note, /half-finished merge/);
  assert.doesNotMatch(note, /as it was|was aborted/);
});
