export type GitFileStatusKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflict";

/** Why `.gitattributes` moves a changed file out of the main review list. */
export type GitCollapseReason = "generated" | "vendored" | "documentation" | "no-diff";

export interface GitFileStatus {
  filePath: string;
  status: GitFileStatusKind;
  code: "M" | "A" | "D" | "R" | "U" | "C";
  indexStatus: string;
  worktreeStatus: string;
  collapseReason?: GitCollapseReason;
}

export interface GitStatusResponse {
  isGitRepository: boolean;
  repositoryRoot: string | null;
  files: GitFileStatus[];
}

export interface GitFileDiffResponse {
  supported: boolean;
  status?: GitFileStatusKind;
  patch?: string;
}

export interface GitBranch {
  name: string;
  local: boolean;
  remote: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
  worktree: string | null;
  dirty: boolean | null;
  autoUpdate: boolean;
}

export interface GitBranches {
  branches: GitBranch[];
  fetchError: string | null;
}

export interface BranchUpdate {
  branch: string;
  upstream: string;
  status: "updated" | "conflict" | "dirty" | "fetch_failed" | "merge_failed" | "abort_failed";
  files: string[];
  detail: string;
}
