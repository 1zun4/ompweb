import assert from "node:assert/strict";
import test from "node:test";

const cleanup = await import("../app/api/worktrees/cleanup/route.ts");
const branches = await import("../app/api/git/branches/route.ts");

const post = (body) => new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body });
const answer = async (response) => [response.status, (await response.json()).code];

test("worktree routes answer a body they cannot read with 400 or 413, never 500", async () => {
  for (const handler of [cleanup.POST, branches.POST, branches.PATCH]) {
    assert.deepEqual(await answer(await handler(post("{"))), [400, "invalid_json"]);
    assert.deepEqual(await answer(await handler(post(JSON.stringify({ cwd: 1 })))), [400, "invalid_request"]);
    assert.deepEqual(await answer(await handler(post(JSON.stringify({ cwd: "x".repeat(70 * 1024) })))), [413, "request_too_large"]);
  }
  assert.deepEqual(await answer(await cleanup.POST(post(JSON.stringify({ cwd: "/repo", keep: [1] })))), [400, "invalid_request"]);
  assert.deepEqual(await answer(await cleanup.POST(post(JSON.stringify({ cwd: "/repo", keep: [], paths: "/repo" })))), [400, "invalid_request"]);
});
