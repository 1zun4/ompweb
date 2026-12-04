import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
