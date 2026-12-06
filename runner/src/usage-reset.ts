import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { register } from "@oh-my-pi/pi-coding-agent/config/registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { formatSlowModeResetClock } from "@oh-my-pi/pi-coding-agent/session/anthropic-slow-mode";
import { RESET_GRACE_MS } from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { cfgRetryUsageReservePct } from "@oh-my-pi/pi-coding-agent/session/settings";
import { logger } from "@oh-my-pi/pi-utils";
import { classifyRunError } from "./prompt-results";

export const cfgContinueAfterUsageReset = register({
	id: "retry.continueAfterUsageReset",
	type: "boolean",
	default: false,
});

export const USAGE_RESET_PROMPT = "Your usage limit has reset. Continue the task from where you stopped.";
export const MAX_USAGE_RESET_CONTINUATIONS = 3;
const MAX_RESET_WAIT_MS = 24 * 60 * 60_000;
const RESET_LOOKUP_MS = 10_000;
const PREFLIGHT_BLOCKED = "Usage preflight blocked:";

type ResetLookup = (signal: AbortSignal, preflight: boolean) => Promise<number | undefined>;

const holders = new WeakMap<AgentSession, (text: string) => Promise<boolean>>();

export function isUsagePreflightBlock(message: string | undefined): boolean {
	return message?.includes(PREFLIGHT_BLOCKED) === true;
}

export function holdUntilReset(session: AgentSession, text: string): Promise<boolean> {
	return holders.get(session)?.(text) ?? Promise.resolve(false);
}

export interface ScheduledPromptInfo {
	id: number;
	text: string;
	dueAt: number;
	usageReset?: { attempt: number; maxAttempts: number };
}

function userText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	if (typeof message.content === "string") return message.content.trim();
	return message.content
		.flatMap(block => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

export function usageResetContinuations(session: AgentSession): number {
	let count = 0;
	const messages = session.messages;
	for (let index = messages.length - 1; index >= 0; index--) {
		const text = userText(messages[index]);
		if (text === undefined) continue;
		if (text !== USAGE_RESET_PROMPT) break;
		count++;
	}
	return count;
}

export function scheduledPromptInfo(session: AgentSession): ScheduledPromptInfo[] {
	const attempt = usageResetContinuations(session) + 1;
	return session.scheduledPrompts.prompts.map(prompt => ({
		id: prompt.id,
		text: prompt.text,
		dueAt: prompt.dueAt,
		...(prompt.text === USAGE_RESET_PROMPT
			? { usageReset: { attempt, maxAttempts: MAX_USAGE_RESET_CONTINUATIONS } }
			: {}),
	}));
}

async function preflightResetAt(session: AgentSession, signal: AbortSignal): Promise<number | undefined> {
	const model = session.model;
	if (!model) return undefined;
	const health = await session.modelRegistry.authStorage.health.model(model.provider, {
		modelId: model.id,
		sessionId: session.sessionId,
		baseUrl: model.baseUrl,
		reserveFraction: cfgRetryUsageReservePct.get(session.settings) / 100,
		signal,
	});
	const now = Date.now();
	const resets = health.accounts.flatMap(account =>
		account.state !== "healthy" && account.resetsAt !== undefined && account.resetsAt > now ? [account.resetsAt] : [],
	);
	return resets.length > 0 ? Math.min(...resets) : undefined;
}

export function watchUsageResets(
	session: AgentSession,
	resetAt: ResetLookup = async (signal, preflight) =>
		(preflight ? await preflightResetAt(session, signal).catch(() => undefined) : undefined) ??
		session.resolveRateLimitResetAt(signal),
): () => void {
	let generation = 0;
	const scheduler = session.scheduledPrompts;
	const pending = () => scheduler.prompts.filter(prompt => prompt.text === USAGE_RESET_PROMPT);
	const notice = (level: "info" | "warning", message: string) => {
		logger.info("usage-reset", { sessionId: session.sessionId, level, message });
		session.emitNotice(level, message, "usage-reset");
	};
	const clock = (at: number) => formatSlowModeResetClock(Math.round(at / 1000));

	const schedule = async (preflight: boolean) => {
		const run = ++generation;
		if (!cfgContinueAfterUsageReset.get(session.settings) || pending().length > 0) return;
		if (usageResetContinuations(session) >= MAX_USAGE_RESET_CONTINUATIONS) {
			notice(
				"warning",
				`Stopped continuing automatically after ${MAX_USAGE_RESET_CONTINUATIONS} usage-limit hits. Send a message to continue.`,
			);
			return;
		}
		const at = await resetAt(AbortSignal.timeout(RESET_LOOKUP_MS), preflight).catch(() => undefined);
		if (run !== generation || pending().length > 0) return;
		const now = Date.now();
		if (at === undefined || at <= now) {
			notice("info", "The usage limit's reset time is unknown, so this session will not continue automatically.");
			return;
		}
		if (at - now > MAX_RESET_WAIT_MS) {
			notice(
				"info",
				`The usage limit resets ${clock(at)}, more than 24 hours away, so this session will not continue automatically.`,
			);
			return;
		}
		const prompt = scheduler.add(USAGE_RESET_PROMPT, at + RESET_GRACE_MS);
		notice("info", `Usage limit reached. Continuing automatically at ${clock(prompt.dueAt)}.`);
	};

	const hold = async (text: string): Promise<boolean> => {
		if (!cfgContinueAfterUsageReset.get(session.settings)) return false;
		const at = await resetAt(AbortSignal.timeout(RESET_LOOKUP_MS), true).catch(() => undefined);
		const now = Date.now();
		if (at === undefined || at <= now || at - now > MAX_RESET_WAIT_MS) return false;
		if (text !== USAGE_RESET_PROMPT) {
			generation++;
			for (const pendingPrompt of pending()) scheduler.cancel(pendingPrompt.id);
		}
		const prompt = scheduler.add(text, at + RESET_GRACE_MS);
		notice(
			"info",
			text === USAGE_RESET_PROMPT
				? `Usage limit reached. Continuing automatically at ${clock(prompt.dueAt)}.`
				: `Usage limit reached. Your message will be sent at ${clock(prompt.dueAt)}.`,
		);
		return true;
	};
	holders.set(session, hold);
	const scheduledTexts = new Map<number, string>();
	const remember = () => {
		for (const prompt of scheduler.prompts) scheduledTexts.set(prompt.id, prompt.text);
	};
	remember();
	const forget = scheduler.subscribe(remember);

	const unsubscribe = session.subscribe(event => {
		if (event.type === "notice" && event.source === "schedule" && isUsagePreflightBlock(event.message)) {
			const text = scheduledTexts.get(Number(/^Scheduled prompt #(\d+) failed:/.exec(event.message)?.[1]));
			if (text !== undefined) {
				void hold(text).then(held => {
					if (!held) notice("warning", event.message);
				});
			}
			return;
		}
		if (event.type === "message_start") {
			const text = userText(event.message);
			if (text === undefined || text === USAGE_RESET_PROMPT) return;
			generation++;
			for (const prompt of pending()) scheduler.cancel(prompt.id);
			return;
		}
		if (event.type !== "agent_end") return;
		const last = event.messages.findLast(message => message.role === "assistant");
		if (last?.role !== "assistant" || last.stopReason !== "error") return;
		if (
			!AIError.is(classifyRunError(last), AIError.Flag.UsageLimit) &&
			!isUsagePreflightBlock(last.errorMessage)
		)
			return;
		void schedule(isUsagePreflightBlock(last.errorMessage));
	});
	return () => {
		unsubscribe();
		forget();
		holders.delete(session);
	};
}
