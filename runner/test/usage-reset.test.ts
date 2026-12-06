import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgRetryUsageAwareFallback, cfgRetryUsageReservePolicy } from "@oh-my-pi/pi-coding-agent/session/settings";
import { promptingCommands } from "../src/commands/prompting";
import { subscribeHostEvents } from "../src/events";
import { cfgContinueAfterUsageReset, type ScheduledPromptInfo, USAGE_RESET_PROMPT, watchUsageResets } from "../src/usage-reset";
import { createTestSession, type Frame, type TestSession } from "./harness";

const USAGE_LIMIT = { stopReason: "error" as const, errorMessage: "429 rate_limit_error: You've hit your usage limit" };
const HOUR = 3_600_000;

function depleteUsage(session: AgentSession): void {
	cfgRetryUsageAwareFallback.set(session.settings, true);
	cfgRetryUsageReservePolicy.set(session.settings, "fail-closed");
	session.modelRegistry.authStorage.health.model = async () => ({ state: "depleted", accounts: [] });
}

let test: TestSession | undefined;
const cleanups: (() => void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	await test?.dispose();
	test = undefined;
});

type Event = { type: string } & Record<string, unknown>;

async function setup(resetAt: number | undefined, responses: object[], enabled = true) {
	process.env.OMPWEB_HOST_SOCKET = path.join(os.tmpdir(), `ompweb-usage-reset-test-${process.pid}.sock`);
	test = await createTestSession({ responses: responses as never });
	const session = test.session;
	if (enabled) cfgContinueAfterUsageReset.set(session.settings, true);
	const events: Event[] = [];
	const waiters = new Set<{ from: number; match: (event: Event) => boolean; resolve: (event: Event) => void }>();
	cleanups.push(
		subscribeHostEvents(session, (frame: Frame) => {
			const event = frame.event as Event;
			events.push(event);
			for (const waiter of waiters) {
				if (!waiter.match(event)) continue;
				waiters.delete(waiter);
				waiter.resolve(event);
			}
		}),
	);
	cleanups.push(watchUsageResets(session, async () => resetAt));
	const next = (match: (event: Event) => boolean, from = events.length): Promise<Event> => {
		const seen = events.slice(from).find(match);
		if (seen) return Promise.resolve(seen);
		const { promise, resolve } = Promise.withResolvers<Event>();
		waiters.add({ from, match, resolve });
		return promise;
	};
	return { session, events, next };
}

const scheduled = (event: Event) => event.prompts as ScheduledPromptInfo[];
const isScheduled = (count: number) => (event: Event) =>
	event.type === "scheduled_prompts_update" && scheduled(event).length === count;
const isNotice = (event: Event) => event.type === "notice" && event.source === "usage-reset";

function userTexts(session: AgentSession): string[] {
	return session.messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return [message.content.map(block => (block.type === "text" ? block.text : "")).join("")];
	});
}

describe("continue after a usage limit resets", () => {
	it("schedules the continuation 30 s after the reset and reports it", async () => {
		const resetAt = Date.now() + HOUR;
		const { session, events, next } = await setup(resetAt, [USAGE_LIMIT]);
		expect(events.filter(event => event.type === "scheduled_prompts_update").map(scheduled)).toEqual([[]]);
		const from = events.length;
		await session.prompt("do the work");
		const update = await next(isScheduled(1), from);

		const [prompt] = session.scheduledPrompts.prompts;
		expect(prompt).toMatchObject({ text: USAGE_RESET_PROMPT, dueAt: resetAt + 30_000 });
		expect(scheduled(update)).toEqual([
			{ id: prompt.id, text: USAGE_RESET_PROMPT, dueAt: resetAt + 30_000, usageReset: { attempt: 1, maxAttempts: 3 } },
		]);
		expect((await next(isNotice, from)).message).toStartWith("Usage limit reached. Continuing automatically at ");
	});

	it("schedules the continuation when omp's usage preflight blocks the turn", async () => {
		const resetAt = Date.now() + HOUR;
		const { session, next } = await setup(resetAt, [
			{
				stopReason: "error",
				errorMessage:
					"Usage preflight blocked: usage depleted for openai-codex/gpt-6.2-astra:medium; reserve policy is fail-closed.",
			},
		]);
		await session.prompt("do the work");
		await next(isScheduled(1));
		expect(session.scheduledPrompts.prompts[0]).toMatchObject({ text: USAGE_RESET_PROMPT, dueAt: resetAt + 30_000 });
	});

	it("holds a message the usage preflight refuses until the reset and reports it as scheduled", async () => {
		const resetAt = Date.now() + HOUR;
		const { session, next } = await setup(resetAt, []);
		depleteUsage(session);
		const frames: Frame[] = [];
		session.scheduledPrompts.add(USAGE_RESET_PROMPT, resetAt + 30_000);
		await promptingCommands.prompt({ session, send: frame => frames.push(frame), id: 7 }, { message: "use the new parser" });
		expect((await next(isNotice)).message).toStartWith("Usage limit reached. Your message will be sent at ");
		expect(session.scheduledPrompts.prompts).toMatchObject([{ text: "use the new parser", dueAt: resetAt + 30_000 }]);
		await Bun.sleep(10);
		expect(frames).toContainEqual(expect.objectContaining({ t: "prompt_result", id: 7, agentInvoked: false, scheduled: true }));
		expect(frames.some(frame => frame.t === "prompt_error")).toBe(false);
		expect(userTexts(session)).toEqual([]);
	});

	it("holds a scheduled prompt again when the usage preflight refuses it as it fires", async () => {
		const resetAt = Date.now() + HOUR;
		const { session, next } = await setup(resetAt, []);
		depleteUsage(session);
		session.scheduledPrompts.add(USAGE_RESET_PROMPT, Date.now() - 1_000);
		session.scheduledPrompts.start();
		await next(event => isScheduled(1)(event) && scheduled(event)[0].dueAt === resetAt + 30_000);
		expect(session.scheduledPrompts.prompts).toMatchObject([{ text: USAGE_RESET_PROMPT, dueAt: resetAt + 30_000 }]);
		expect(userTexts(session)).toEqual([]);
	});

	it("drops the continuation when the user sends a message", async () => {
		const { session, events, next } = await setup(Date.now() + HOUR, [USAGE_LIMIT, { content: ["done"] }]);
		await session.prompt("do the work");
		await next(isScheduled(1));
		const from = events.length;
		await session.prompt("never mind, do this instead");
		await next(isScheduled(0), from);
		expect(session.scheduledPrompts.prompts).toEqual([]);
	});

	it("stops after three automatic continuations in a row", async () => {
		const { session, events, next } = await setup(Date.now() + HOUR, [USAGE_LIMIT, USAGE_LIMIT, USAGE_LIMIT, USAGE_LIMIT]);
		session.scheduledPrompts.start();
		let from = events.length;
		await session.prompt("do the work");
		for (let attempt = 1; attempt <= 3; attempt++) {
			const update = await next(event => isScheduled(1)(event) && scheduled(event)[0].usageReset?.attempt === attempt, from);
			from = events.length;
			expect(await promptingCommands.send_scheduled_prompt_now({ session, send: () => {} }, { id: scheduled(update)[0].id })).toEqual({ sent: true });
		}
		const stopped = await next(event => isNotice(event) && String(event.message).startsWith("Stopped continuing automatically"), from);
		expect(stopped.level).toBe("warning");
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(userTexts(session).filter(text => text === USAGE_RESET_PROMPT)).toHaveLength(3);
	});

	it("does not wait for a reset more than 24 hours away", async () => {
		const { session, next } = await setup(Date.now() + 30 * HOUR, [USAGE_LIMIT]);
		await session.prompt("do the work");
		expect((await next(isNotice)).message).toContain("more than 24 hours away");
		expect(session.scheduledPrompts.prompts).toEqual([]);
	});

	it("does nothing by default or when the error is not a usage limit", async () => {
		const { session, events } = await setup(
			Date.now() + HOUR,
			[USAGE_LIMIT, { stopReason: "error", errorMessage: "500 internal server error" }],
			false,
		);
		await session.prompt("do the work");
		cfgContinueAfterUsageReset.set(session.settings, true);
		await session.prompt("again");
		expect(session.scheduledPrompts.prompts).toEqual([]);
		expect(events.filter(isNotice)).toEqual([]);
	});

	it("cancels a scheduled prompt on request", async () => {
		const { session, events, next } = await setup(Date.now() + HOUR, [USAGE_LIMIT]);
		await session.prompt("do the work");
		const update = await next(isScheduled(1));
		const { id } = scheduled(update)[0];
		const from = events.length;
		expect(await promptingCommands.cancel_scheduled_prompt({ session, send: () => {} }, { id })).toEqual({ cancelled: true });
		expect(await promptingCommands.cancel_scheduled_prompt({ session, send: () => {} }, { id })).toEqual({ cancelled: false });
		await next(isScheduled(0), from);
	});
});
