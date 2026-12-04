import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";

const cleanup = await import("../app/api/worktrees/cleanup/route.ts");
const branches = await import("../app/api/git/branches/route.ts");

const post = (body) => new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body });
const answer = async (response) => [response.status, (await response.json()).code];

test("worktree routes answer a body they cannot read with 400 or 413, never 500", async () => {
  for (const handler of [cleanup.POST, branches.POST, branches.PATCH]) {
    assert.deepEqual(await answer(await handler(post("{"))), [400, "invalid_json"]);
    assert.deepEqual(await answer(await handler(post(new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d])))), [400, "invalid_json"]);
    assert.deepEqual(await answer(await handler(post(JSON.stringify({ cwd: 1 })))), [400, "invalid_request"]);
    assert.deepEqual(await answer(await handler(post(JSON.stringify({ cwd: "x".repeat(70 * 1024) })))), [413, "request_too_large"]);
  }
  assert.deepEqual(await answer(await cleanup.POST(post(JSON.stringify({ cwd: "/repo", keep: [1] })))), [400, "invalid_request"]);
  assert.deepEqual(await answer(await cleanup.POST(post(JSON.stringify({ cwd: "/repo", keep: [], paths: "/repo" })))), [400, "invalid_request"]);
});

test("a SyntaxError thrown after the body was read stays a server error", async () => {
  const utils = { ...(await import("./api-utils.ts")) };
  const failing = async () => { throw new SyntaxError("not the request body"); };
  const host = { id: "local", workspaceOps: { cleanWorktrees: failing, gitBranches: failing, setBranchAutoUpdate: failing } };
  mock.module("@/lib/api-utils", () => ({ ...utils, resolveWorkspaceHost: async () => ({ host, sessionId: null, sessionFile: null, cwd: null }) }));
  const stubbedCleanup = await import("../app/api/worktrees/cleanup/route.ts?fresh=1");
  const stubbedBranches = await import("../app/api/git/branches/route.ts?fresh=1");
  assert.equal((await stubbedCleanup.POST(post(JSON.stringify({ cwd: "/repo", keep: [] })))).status, 500);
  assert.equal((await stubbedBranches.POST(post(JSON.stringify({ cwd: "/repo" })))).status, 500);
  assert.equal((await stubbedBranches.PATCH(post(JSON.stringify({ cwd: "/repo", branch: "main", autoUpdate: true })))).status, 500);
});
