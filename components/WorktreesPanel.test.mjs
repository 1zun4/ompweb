import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import React from "react";
import test, { afterEach } from "node:test";
const { render, cleanup, waitFor, fireEvent } = await import("@testing-library/react/pure.js");
const { WorktreesPanel } = await import("./WorktreesPanel.tsx");

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

const branch = (name, fields) => ({ name, local: true, remote: true, upstream: `origin/${name}`, ahead: 0, behind: 0, gone: false, worktree: null, dirty: null, autoUpdate: false, ...fields });
const listing = () => ({ fetchError: null, branches: [
  branch("main", { worktree: "/repo", dirty: false }),
  branch("feat", { worktree: "/repo-worktrees/feat", dirty: true, behind: 2 }),
  branch("remote-only", { local: false, upstream: null }),
  branch("local-only", { remote: false, upstream: null }),
] });

function setup(branches, clean) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    calls.push([init?.method ?? "GET", url.pathname, init?.body ? JSON.parse(init.body) : Object.fromEntries(url.searchParams)]);
    if (url.pathname === "/api/git/branches") return branches();
    return Response.json({});
  };
  const picked = [];
  const ctx = {
    hostId: "local", projectRoot: "/repo", currentPath: "/repo",
    worktrees: [{ path: "/repo", branch: "main", isMain: true }, { path: "/repo-worktrees/feat", branch: "feat", isMain: false }],
    select: (path) => picked.push(["select", path]),
    create: async (name) => { picked.push(["create", name]); },
    remove: async () => "removed",
    clean,
  };
  const view = render(React.createElement(WorktreesPanel, clean ? { ctx } : { ctx, onSelected: () => picked.push(["closed"]) }));
  return { view, calls, picked };
}

test("the picker lists branches with no checkout beside the worktrees, with their git state, and search narrows both", async () => {
  const { view, calls } = setup(() => Response.json(listing()));
  await waitFor(() => view.getByText("origin/remote-only"));
  assert.deepEqual(calls.find(([, path]) => path === "/api/git/branches"), ["GET", "/api/git/branches", { cwd: "/repo", hostId: "local" }]);
  const feat = view.getByTitle("/repo-worktrees/feat");
  assert.ok(feat.textContent.includes("origin/feat"));
  assert.ok(feat.querySelector('[aria-label="2 behind"]'));
  assert.ok(feat.querySelector('[aria-label="Uncommitted changes"]'));
  assert.ok(view.getByTitle("/repo").textContent.startsWith("No worktree"));
  assert.ok(view.getByText("local-only"));

  fireEvent.change(view.getByRole("searchbox"), { target: { value: "ONLY" } });
  assert.deepEqual([...view.container.querySelectorAll(".picker-row")].map((row) => row.textContent), ["origin/remote-only", "local-only"]);
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "nothing-like-this" } });
  assert.ok(view.getByText("No matches"));
});

test("picking a branch creates its worktree, picking a worktree selects it, and the keep-updated switch is saved for the branch", async () => {
  const { view, calls, picked } = setup(() => Response.json(listing()));
  await waitFor(() => view.getByText("origin/remote-only"));
  fireEvent.click(view.getByTitle("Create a worktree for remote-only"));
  await waitFor(() => assert.deepEqual(picked, [["create", "remote-only"], ["closed"]]));
  fireEvent.click(view.getByTitle("/repo-worktrees/feat"));
  assert.deepEqual(picked.slice(2), [["select", "/repo-worktrees/feat"], ["closed"]]);

  const toggles = view.getAllByRole("button", { name: "Keep updated with origin before each run" });
  assert.equal(toggles.length, 1);
  assert.equal(toggles[0].getAttribute("aria-pressed"), "false");
  fireEvent.click(toggles[0]);
  await waitFor(() => assert.deepEqual(calls.find(([method]) => method === "PATCH"),
    ["PATCH", "/api/git/branches", { cwd: "/repo", hostId: "local", branch: "feat", autoUpdate: true }]));
});

test("a host that cannot list branches still offers its worktrees", async () => {
  const { view } = setup(() => Response.json({ error: "Update the host", code: "workspace_unsupported" }, { status: 501 }));
  await waitFor(() => view.getByTitle("/repo-worktrees/feat"));
  assert.deepEqual([...view.container.querySelectorAll(".picker-row")].map((row) => row.textContent), ["No worktreemain", "feat"]);
  assert.equal(view.queryByRole("button", { name: "Keep updated with origin before each run" }), null);
  assert.equal(view.queryByRole("alert"), null);
});

test("a failed branch load is shown, and an older answer never replaces a newer one", async () => {
  const failed = setup(() => Response.json({ error: "The host is offline", code: "host_offline" }, { status: 503 }));
  await waitFor(() => assert.ok(failed.view.getByRole("alert").textContent));
  cleanup();

  let answerFirst;
  const first = new Promise((resolve) => { answerFirst = resolve; });
  let loads = 0;
  const { view } = setup(() => (loads++ === 0 ? first : Response.json({ fetchError: null, branches: [...listing().branches, branch("newer")] })));
  fireEvent.click(view.getByRole("button", { name: "Fetch origin" }));
  await waitFor(() => view.getByText("newer"));
  answerFirst(Response.json(listing()));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(view.getByText("newer"));
});

test("cleanup lists the leftover worktrees, removes them on confirmation and names the ones it kept", async () => {
  const feat = { path: "/repo-worktrees/feat", branch: "feat", isMain: false };
  const old = { path: "/repo-worktrees/old", branch: "old", isMain: false };
  const runs = [];
  const { view } = setup(() => Response.json(listing()), async (paths) => {
    runs.push(paths);
    return !paths ? { removed: [feat, old], kept: [{ ...feat, branch: "locked", dirty: false, error: "fatal: locked" }] } : { removed: [feat], kept: [{ ...old, dirty: true, error: "contains modified or untracked files" }] };
  });
  await waitFor(() => view.getByText("origin/remote-only"));
  fireEvent.click(view.getByRole("button", { name: "Clean up worktrees whose sessions are gone" }));
  const dialog = await waitFor(() => view.getByRole("dialog"));
  assert.match(dialog.textContent, /deleted or archived[\s\S]*feat\nold\n\nKept: locked \(fatal: locked\)/);
  fireEvent.click(view.getByRole("button", { name: "Remove 2" }));
  await waitFor(() => assert.equal(view.getByRole("alert").textContent, "Kept: locked (fatal: locked), old (Uncommitted changes)"));
  assert.deepEqual(runs, [null, [feat.path, old.path]]);
  assert.equal(view.queryByRole("dialog"), null);
});

test("the picker popover offers no cleanup", async () => {
  const { view } = setup(() => Response.json(listing()));
  await waitFor(() => view.getByText("origin/remote-only"));
  assert.equal(view.queryByRole("button", { name: "Clean up worktrees whose sessions are gone" }), null);
});
