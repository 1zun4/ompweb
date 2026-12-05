import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { register } from "@oh-my-pi/pi-coding-agent/config/registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { formatSlowModeResetClock } from "@oh-my-pi/pi-coding-agent/session/anthropic-slow-mode";
import { RESET_GRACE_MS } from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { classifyRunError } from "./prompt-results";

export const cfgContinueAfterUsageReset = register({
	id: "retry.continueAfterUsageReset",
	type: "boolean",
	default: true,
});

export const USAGE_RESET_PROMPT = "Your usage limit has reset. Continue the task from where you stopped.";
export const MAX_USAGE_RESET_CONTINUATIONS = 3;
const MAX_RESET_WAIT_MS = 24 * 60 * 60_000;
const RESET_LOOKUP_MS = 10_000;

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

export function watchUsageResets(
	session: AgentSession,
	resetAt: (signal: AbortSignal) => Promise<number | undefined> = signal => session.resolveRateLimitResetAt(signal),
): () => void {
	let generation = 0;
	const scheduler = session.scheduledPrompts;
	const pending = () => scheduler.prompts.filter(prompt => prompt.text === USAGE_RESET_PROMPT);
	const notice = (level: "info" | "warning", message: string) => session.emitNotice(level, message, "usage-reset");

	const schedule = async () => {
		const run = ++generation;
		if (!cfgContinueAfterUsageReset.get(session.settings) || pending().length > 0) return;
		if (usageResetContinuations(session) >= MAX_USAGE_RESET_CONTINUATIONS) {
			notice(
				"warning",
				`Stopped continuing automatically after ${MAX_USAGE_RESET_CONTINUATIONS} usage-limit hits. Send a message to continue.`,
			);
			return;
		}
		const at = await resetAt(AbortSignal.timeout(RESET_LOOKUP_MS)).catch(() => undefined);
		if (run !== generation || pending().length > 0) return;
		const now = Date.now();
		if (at === undefined || at <= now) {
			notice("info", "The usage limit's reset time is unknown, so this session will not continue automatically.");
			return;
		}
		if (at - now > MAX_RESET_WAIT_MS) {
			notice(
				"info",
				`The usage limit resets ${formatSlowModeResetClock(Math.round(at / 1000))}, more than 24 hours away, so this session will not continue automatically.`,
			);
			return;
		}
		const prompt = scheduler.add(USAGE_RESET_PROMPT, at + RESET_GRACE_MS);
		notice("info", `Usage limit reached. Continuing automatically at ${formatSlowModeResetClock(Math.round(prompt.dueAt / 1000))}.`);
	};

	return session.subscribe(event => {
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
			!last.errorMessage?.startsWith("Usage preflight blocked:")
		)
			return;
		void schedule();
	});
}
