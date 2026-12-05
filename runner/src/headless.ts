/**
 * Headless omp: `ompweb-omp --headless [omp flags]`, spawned by `ompweb host`, which speaks the
 * channel (`channel.ts`) on this process's stdin/stdout. Nothing else may write to stdout.
 *
 * Startup is omp's own `runRootCommand` (settings, auth, models, --resume/--continue, extensions,
 * MCP, plugins, settings watch, subagent revival); its `runSessionHost` hook hands the finished
 * session to `runHeadless` instead of the TUI or print mode.
 *
 * Unsolicited frames:
 *   omp → host  {t:"extension_error", extensionPath, event, error}   an extension handler threw
 *   omp → host  {t:"extension_error", action, error}                 an extension's message send failed
 */
import type { ExtensionRows, ExtensionUIContext, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { timedOutAskDialogResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { SessionHostContext } from "@oh-my-pi/pi-coding-agent/main";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
import { type CustomFactory, HostChannel, isExtensionRows } from "./channel";

// shortcut: custom components render at a fixed width; take the browser's width when a host sends one.
const CUSTOM_COLUMNS = 100;
const CUSTOM_ROWS = 40;
const noopUi = createNoOpUIContext(() => false);

let headless = false;
let writeChannel: (line: string) => void = () => {};
let stdin: Parameters<HostChannel["read"]>[0] | undefined;

/** Whether this process is a headless omp (`--headless`). */
export function isHeadless(): boolean {
	return headless;
}

/**
 * Turn this process into a headless omp before startup runs; returns the argv omp's parser gets.
 * stdout becomes the channel's alone: everything else written there goes to stderr.
 */
export function enterHeadless(argv: string[]): string[] {
	headless = true;
	writeChannel = process.stdout.write.bind(process.stdout);
	// Extensions and libraries may print; on stdout that would corrupt the channel.
	process.stdout.write = process.stderr.write.bind(process.stderr);
	console.log = console.info = console.debug = console.error;
	// Locked now, before extensions load, so none can read the host's frames.
	stdin = Bun.stdin.stream().getReader();
	return argv.filter(arg => arg !== "--headless");
}

/** Show a custom view with the host as its only screen (`ExtensionUIContext.custom`); only row views can be mirrored. */
function showCustom<T>(factory: CustomFactory<T>, signal: AbortSignal | undefined): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let view: ExtensionRows | undefined;
	let closed = false;
	let scheduled = false;
	const ui: ExtensionUiHost = {
		requestRender() {
			if (scheduled) return;
			scheduled = true;
			queueMicrotask(() => {
				scheduled = false;
				view?.render(CUSTOM_COLUMNS);
			});
		},
		size: () => ({ columns: CUSTOM_COLUMNS, rows: CUSTOM_ROWS }),
		suspend: run => run(),
	};
	const finish = (settle: () => void) => {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", onAbort);
		view?.dispose?.();
		settle();
	};
	const onAbort = () => finish(() => reject(signal?.reason ?? new DOMException("Dialog aborted", "AbortError")));
	if (signal?.aborted) {
		onAbort();
		return promise;
	}
	signal?.addEventListener("abort", onAbort, { once: true });
	Promise.try(() => factory(ui, noopUi.theme, KeybindingsManager.inMemory(), result => finish(() => resolve(result))))
		.then(created => {
			if (!isExtensionRows(created)) {
				finish(() => reject(new Error("Headless omp mirrors only row views (render(width)) of a custom UI")));
				return;
			}
			if (closed) {
				created.dispose?.();
				return;
			}
			view = created;
			ui.requestRender();
		})
		.catch(err => finish(() => reject(err)));
	return promise;
}

/** The UI of a headless omp: dialogs go to the host alone, presentation calls become frames. */
function hostUi(channel: HostChannel): ExtensionUIContext {
	const { presenter } = channel;
	return {
		...presenter,
		supportsEditor: true,
		select: (...args) => channel.dialog("select", args, () => undefined),
		confirm: (...args) => channel.dialog("confirm", args, () => false),
		input: (...args) => channel.dialog("input", args, () => undefined),
		editor: (...args) => channel.dialog("editor", args, () => undefined),
		askDialog: (...args) => channel.dialog("askDialog", args, timedOut => (timedOut ? timedOutAskDialogResult(args[0]) : undefined)),
		formDialog: (...args) => channel.dialog("formDialog", args, () => undefined),
		approve: (...args) => channel.dialog("approve", args, () => "deny" as const),
		custom: (factory, options) => channel.custom(factory, mirrored => showCustom(mirrored, options?.signal)),
		// There is no local editor to paste into.
		pasteToEditor: text => presenter.setEditorText(text),
		getEditorText: () => "",
		onTerminalInput: () => () => {},
		rerenderMessage: () => {},
		refreshTranscript: () => {},
		getLinkClicksAvailable: () => false,
		setFooter: () => {},
		setHeader: () => {},
		addAutocompleteProvider: () => {},
		get theme() {
			return noopUi.theme;
		},
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "Theme switching is not supported in headless omp" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}

/** `runRootCommand`'s session host for `--headless`: serve the host on stdio until stdin ends, then exit. */
export async function runHeadless(session: AgentSession, host: SessionHostContext): Promise<void> {
	if (!stdin) throw new Error("runHeadless needs enterHeadless first");
	// Terminal notifications write BEL/OSC to the terminal, which is the channel here.
	process.env.PI_NOTIFICATIONS = "off";
	const channel = HostChannel.stdio(session, host.subagentEventBus, writeChannel);
	const ui = hostUi(channel);
	host.setToolUIContext(ui, true);
	// Read now: `session_start` handlers may wait on a dialog only the host can answer.
	const reading = channel.read(stdin);
	const exit = async (): Promise<never> => {
		await session.dispose().catch(err => logger.error("headless omp: dispose failed", { error: String(err) }));
		process.exit(0);
	};
	await initializeExtensions(session, {
		// What extensions see: a UI-capable remote client, as they did under rpc-ui.
		mode: "rpc",
		uiContext: ui,
		reportSendError: (action, err) => writeFrame({ t: "extension_error", action, error: err.message }),
		reportRuntimeError: err =>
			writeFrame({ t: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error }),
		// shortcut: exits without waiting for a running command's `res`; queue behind it if a host needs that.
		onShutdown: () => void exit(),
	});
	channel.release();
	session.scheduledPrompts.start();
	await reading.catch(err => logger.warn("headless omp: stdin failed", { error: String(err) }));
	await exit();
}

function writeFrame(frame: { t: string } & Record<string, unknown>): void {
	writeChannel(`${JSON.stringify(frame)}\n`);
}
