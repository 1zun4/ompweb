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

function setup(branches) {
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
  };
  const view = render(React.createElement(WorktreesPanel, { ctx, onSelected: () => picked.push(["closed"]) }));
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
