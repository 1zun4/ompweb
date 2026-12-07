import type { BranchUpdate, GitBranch, GitBranches } from "./git-types";
import { projectIdentityKey } from "./paths";
import { extractGitError, fetchBranch, git, listWorktrees } from "./worktree";

const AUTO_UPDATE_KEY = "ompwebAutoUpdate";
const MERGE_TIMEOUT_MS = 120_000;
export const BRANCH_UPDATE_TIMEOUT_MS = MERGE_TIMEOUT_MS + 120_000;
const updating = new Map<string, Promise<BranchUpdate | null>>();

async function autoUpdateBranches(cwd: string): Promise<Set<string>> {
  const suffix = `.${AUTO_UPDATE_KEY.toLowerCase()}\ntrue`;
  const out = await git(cwd, ["config", "--null", "--get-regexp", `^branch\\..*\\.${AUTO_UPDATE_KEY.toLowerCase()}$`]).catch(() => "");
  return new Set(out.split("\0").filter((entry) => entry.endsWith(suffix)).map((entry) => entry.slice("branch.".length, -suffix.length)));
}

export async function isDirty(worktree: string, timeoutMs = 5_000): Promise<boolean> {
  return await git(worktree, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"], timeoutMs) !== "";
}

export async function listBranches(cwd: string, fetch: boolean): Promise<GitBranches> {
  let fetchError: string | null = null;
  if (fetch) {
    try { await git(cwd, ["fetch", "--prune", "--no-tags", "origin"], 15_000); }
    catch (error) { fetchError = extractGitError(error).split("\n")[0].slice(0, 300); }
  }
  const [refs, worktrees, autoUpdate] = await Promise.all([
    git(cwd, ["for-each-ref", "--count=5000", "--sort=-committerdate", "--format=%(refname)%00%(upstream:short)%00%(upstream:track,nobracket)", "refs/heads", "refs/remotes/origin"]),
    listWorktrees(cwd),
    autoUpdateBranches(cwd),
  ]);
  const branches = new Map<string, GitBranch>();
  for (const line of refs.split("\n")) {
    const [ref = "", upstream = "", track = ""] = line.split("\0");
    const local = ref.startsWith("refs/heads/");
    const name = ref.slice((local ? "refs/heads/" : "refs/remotes/origin/").length);
    if (!name || (!local && name === "HEAD")) continue;
    const branch = branches.get(name)
      ?? { name, local: false, remote: false, upstream: null, ahead: 0, behind: 0, gone: false, worktree: null, dirty: null, autoUpdate: false };
    if (local) {
      Object.assign(branch, {
        local: true, upstream: upstream || null, gone: track === "gone", autoUpdate: autoUpdate.has(name),
        ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0), behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      });
    } else branch.remote = true;
    branches.set(name, branch);
  }
  const checkedOut = worktrees.flatMap((tree) => {
    const branch = tree.branch === null ? undefined : branches.get(tree.branch);
    if (!branch) return [];
    branch.worktree = tree.path;
    return [{ branch, path: tree.path }];
  });
  const deadline = Date.now() + 8_000;
  let next = 0;
  const worker = async () => {
    for (let entry = checkedOut[next++]; entry && Date.now() < deadline; entry = checkedOut[next++]) {
      entry.branch.dirty = await isDirty(entry.path).catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { branches: [...branches.values()], fetchError };
}

export async function setBranchAutoUpdate(cwd: string, branch: string, enabled: boolean): Promise<void> {
  try { await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]); }
  catch { throw new Error(`Branch not found: ${branch}`); }
  const key = `branch.${branch}.${AUTO_UPDATE_KEY}`;
  if (enabled) await git(cwd, ["config", key, "true"]);
  else await git(cwd, ["config", "--unset-all", key]).catch((error: unknown) => { if (!(error instanceof Error && "code" in error && error.code === 5)) throw error; });
}

export function updateBranch(cwd: string): Promise<BranchUpdate | null> {
  const key = projectIdentityKey(cwd);
  let update = updating.get(key);
  if (!update) {
    update = mergeUpstream(cwd).finally(() => updating.delete(key));
    updating.set(key, update);
  }
  return update;
}

async function mergeUpstream(cwd: string): Promise<BranchUpdate | null> {
  let branch: string;
  try {
    const [gitDir, commonDir, head] = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--abbrev-ref", "HEAD"])).split("\n");
    if (gitDir === commonDir || head === "HEAD" || !(await autoUpdateBranches(cwd)).has(head)) return null;
    branch = head;
  } catch { return null; }
  const upstream = `origin/${branch}`;
  const outcome = (status: BranchUpdate["status"], detail = "", files: string[] = []): BranchUpdate =>
    ({ branch, upstream, status, files, detail: detail.split("\n")[0].replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 300) });
  try { await fetchBranch(cwd, branch); }
  catch (error) {
    const detail = extractGitError(error);
    return detail.includes("couldn't find remote ref") ? null : outcome("fetch_failed", detail);
  }
  if (await git(cwd, ["merge-base", "--is-ancestor", upstream, "HEAD"]).then(() => true, () => false)) return null;
  if (await isDirty(cwd).catch(() => true)) return outcome("dirty");
  try {
    await git(cwd, ["merge", "--ff", "--no-edit", upstream], MERGE_TIMEOUT_MS);
    return outcome("updated");
  } catch (error) {
    const files = (await git(cwd, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "")).split("\n").filter(Boolean).slice(0, 200);
    const abort = await git(cwd, ["merge", "--abort"]).then(() => null, extractGitError);
    if (abort !== null && !abort.includes("There is no merge to abort")) return outcome("abort_failed", abort, files);
    return files.length ? outcome("conflict", "", files) : outcome("merge_failed", extractGitError(error));
  }
}

export function branchUpdateNote(update: BranchUpdate): string {
  const { branch, upstream } = update;
  const yourself = `Merge \`${upstream}\` into \`${branch}\` yourself; do not rebase or force-push.`;
  const conflicts = update.files.length ? ` It conflicted in:\n\n${update.files.map((file) => `- ${file}`).join("\n")}\n\n` : " ";
  switch (update.status) {
    case "updated": return `[ompweb] \`${branch}\` was updated from \`${upstream}\` before this run.`;
    case "conflict": return `[ompweb] Before this run, merging \`${upstream}\` into \`${branch}\` conflicted in:\n\n${update.files.map((file) => `- ${file}`).join("\n")}\n\nThe merge was aborted and the working tree is as it was. ${yourself} Resolve these conflicts as part of it.`;
    case "dirty": return `[ompweb] \`${branch}\` was not updated from \`${upstream}\` before this run: the working tree has uncommitted changes. Commit them first. ${yourself}`;
    case "fetch_failed": return `[ompweb] \`${branch}\` was not updated from \`${upstream}\` before this run: git fetch failed: ${JSON.stringify(update.detail)}. The branch may be behind origin.`;
    case "merge_failed": return `[ompweb] \`${branch}\` was not updated from \`${upstream}\` before this run: git merge failed: ${JSON.stringify(update.detail)}. The working tree is as it was. ${yourself}`;
    case "abort_failed": return `[ompweb] Before this run, merging \`${upstream}\` into \`${branch}\` failed.${conflicts}Undoing it with \`git merge --abort\` failed too: ${JSON.stringify(update.detail)}, so the working tree may hold a half-finished merge. Run \`git status\` first and finish or abort that merge; do not rebase or force-push.`;
  }
}
