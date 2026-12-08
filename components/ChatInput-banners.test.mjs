import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
const { cleanup, render, screen } = await import("@testing-library/react/pure.js");
const { default: userEvent } = await import("@testing-library/user-event");

const { ScheduledPromptBanner, formatResetClock } = await import("./ChatInput-banners.tsx");

afterEach(() => cleanup());

test("a usage-reset continuation shows its time and attempt, and its actions target the prompt id", async () => {
  const user = userEvent.setup();
  const dueAt = Date.now() + 3_600_000;
  const calls = [];
  render(React.createElement(ScheduledPromptBanner, {
    prompt: { id: 7, dueAt, usageReset: { attempt: 2, maxAttempts: 3 } },
    onCancel: (id) => calls.push(["cancel", id]),
    onSendNow: (id) => calls.push(["now", id]),
  }));
  const status = screen.getByRole("status");
  assert.match(status.textContent, new RegExp(`continuing automatically at ${formatResetClock(dueAt, Date.now())}`));
  assert.match(status.textContent, /attempt 2 of 3/);
  await user.click(screen.getByRole("button", { name: "Continue now" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  assert.deepEqual(calls, [["now", 7], ["cancel", 7]]);
});

test("a prompt known only from the session list has no actions and hides the first attempt", () => {
  render(React.createElement(ScheduledPromptBanner, {
    prompt: { dueAt: Date.now() + 60_000, usageReset: { attempt: 1, maxAttempts: 1 } },
    onCancel() {},
    onSendNow() {},
  }));
  assert.doesNotMatch(screen.getByRole("status").textContent, /attempt/);
  assert.equal(screen.queryAllByRole("button").length, 0);
});
