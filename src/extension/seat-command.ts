/**
 * /seat command adapter (T032; REQ-003, REQ-007): parses `/seat …` argument
 * strings and routes to the T020 mutation handlers. Bare `/seat <selector>` is
 * shorthand for `use`. The destructive-confirm policy surfaces through
 * ctx.ui.confirm; AC-016's "default updated, session keeps its pin" notice is
 * emitted here because only the extension knows the session's pins.
 */

import type { AuthPrompt, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isValidLabel, type ProviderId, type SeatCredential } from "../store/schema.ts";
import type { StoreSchedule } from "../store/scheduler.ts";
import type { SeatStorageBackend } from "../store/storage.ts";
import { decodeStore } from "../store/storage.ts";
import { parseSelector, resolveSelection } from "../store/selector.ts";
import type { UsageFetchOptions } from "../usage/fetch.ts";
import { selectionSummary } from "../usage/report.ts";
import { adapterFor, toRefreshCallback, type SeatProviderAdapter } from "./oauth.ts";
import { apiKeyCredential, assertApiKeyProvider, assertNoSecretArguments, takeApiKeyFlag, verifiedAdminKey } from "./api-key.ts";
import { SecretInput } from "./secret-input.ts";
import { openBrowser, type BrowserOpener } from "./open-browser.ts";
import { UsageView } from "./usage-view.ts";
import { OVERLAY_OPTIONS, UsageOverlay } from "./usage-overlay.ts";
import {
	CommandError,
	DEFAULT_KEYWORD,
	describeUseResult,
	loginProfile,
	removeSelection,
	renameProfile,
	resolveApiKeyProfile,
	runMutation,
	setAdminKey,
	setCycle,
	useSelection,
} from "./commands.ts";
import type { AgyLocator } from "../usage/agy.ts";
import { parseCycleDate } from "../usage/cycle.ts";

export interface SeatCommandDeps {
	backend: SeatStorageBackend;
	/**
	 * The extension's store schedule, shared with request auth (DEC-013): Pi runs
	 * commands mid-stream, while a subagent child may be refreshing. Every store
	 * access below is one task; interactive waits stay outside tasks.
	 */
	schedule: StoreSchedule;
	adapters: SeatProviderAdapter[];
	pins: Partial<Record<ProviderId, string>>;
	/** auth.json, for the built-in credential's usage snapshot (REQ-010). */
	authPath: string;
	fetchOptions?: UsageFetchOptions;
	/** Injectable for AC-021 tests; defaults to the platform launcher. */
	openBrowser?: BrowserOpener;
	/** Zone recorded by `since` (REQ-014); defaults to the system zone. */
	timeZone?: string;
	/** Finds agy for the Antigravity section (REQ-016); absent hides it. */
	agy?: AgyLocator;
}

const SUBCOMMANDS = new Set(["use", "login", "rm", "rename", "since", "admin-key", "status", "whoami", "usage", "help"]);

export const SEAT_COMMAND_DESCRIPTION = "Manage seat account profiles (use/login/rm/rename/status)";

export async function runSeatCommand(args: string, ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter((t) => t.length > 0);
	try {
		assertNoSecretArguments(tokens);
		// REQ-010: bare /seat, /seat status and /seat usage open the view in a TUI;
		// everywhere else they stay text. /seat whoami is offline by contract and
		// never opens anything.
		if (tokens.length === 0 || tokens[0] === "status" || tokens[0] === "usage") {
			await showUsage(ctx, deps);
			return;
		}
		if (tokens[0] === "whoami") {
			ctx.ui.notify(await statusText(deps), "info");
			return;
		}
		const [head, ...rest] = tokens as [string, ...string[]];
		switch (head) {
			case "help":
				ctx.ui.notify(
					"usage: /seat [use] <selector> [-a <alias>]… | login <selector> [--api-key|-k] [-a <alias>]… | rm <selector> | rename <old> <new> | since <selector> <date>|--clear | admin-key <selector> [--rm] | status",
					"info",
				);
				return;
			case "use":
				await handleUse(rest, ctx, deps);
				return;
			case "login":
				await handleLogin(rest, ctx, deps);
				return;
			case "rm":
				await handleRm(rest, ctx, deps);
				return;
			case "rename":
				await handleRename(rest, ctx, deps);
				return;
			case "since":
				await handleSince(rest, ctx, deps);
				return;
			case "admin-key":
				await handleAdminKey(rest, ctx, deps);
				return;
			default:
				if (SUBCOMMANDS.has(head)) throw new CommandError(`unhandled subcommand "${head}"`);
				// Bare shorthand: /seat <selector> ≡ /seat use <selector>
				await handleUse(tokens, ctx, deps);
				return;
		}
	} catch (error) {
		ctx.ui.notify(`seat: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}

/**
 * AC-018 / AC-019. `ctx.mode !== "tui"` is the guard, not `ctx.hasUI`: RPC mode
 * reports hasUI true and its ui.custom() resolves undefined immediately, which
 * would look like the user closed a view that never opened.
 */
async function showUsage(ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(await statusText(deps), "info");
		return;
	}
	let view: UsageView | undefined;
	try {
		await ctx.ui.custom<void>((tui, _theme, _keybindings, done) => {
			view = new UsageView(
				{
					backend: deps.backend,
					schedule: deps.schedule,
					authPath: deps.authPath,
					pins: deps.pins,
					refreshFor: (provider) => toRefreshCallback(adapterFor(deps.adapters, provider)),
					...(deps.fetchOptions !== undefined ? { fetchOptions: deps.fetchOptions } : {}),
					...(deps.agy !== undefined ? { agy: deps.agy } : {}),
				},
				{ onChange: () => tui.requestRender(), onClose: () => done(undefined) },
			);
			view.start();
			const overlay = new UsageOverlay(view, () => tui.terminal.rows);
			return {
				render: (width: number) => overlay.render(width),
				handleInput: (data: string) => {
					overlay.handleInput(data);
					tui.requestRender();
				},
				// Pi 1.x routes fullscreen mouse events here; the 0.84 types this repo
				// builds against predate the API, so the event is typed structurally.
				handleMouse: (event: { type: string; wheelDelta?: number }) => overlay.handleMouse(event),
				invalidate: () => view!.invalidate(),
				dispose: () => view!.dispose(),
			};
			// Floating over the transcript rather than in the editor's place, where a
			// view taller than the terminal lost its bottom rows (DEC-007).
		}, { overlay: true, overlayOptions: OVERLAY_OPTIONS });
	} finally {
		// Pi disposes the component on close, but only once the factory has
		// returned; dispose is idempotent, so claim the spinner either way.
		view?.dispose();
	}
}

async function handleUse(rest: string[], ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	const USAGE = "usage: /seat use <selector> [-a <alias>]…";
	const { selector, aliases } = parseSelectorWithAliases(rest, USAGE);
	const result = await deps.schedule(() => runMutation(deps.backend, (store) => useSelection(store, selector, aliases)));
	ctx.ui.notify(`seat: ${describeUseResult(result, deps.pins)}`, "info");
}

async function handleLogin(rest: string[], ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	const { apiKey, rest: args } = takeApiKeyFlag(rest);
	const { selector, aliases } = parseSelectorWithAliases(args, "usage: /seat login <selector> [--api-key|-k] [-a <alias>]…");
	// Validate grammar and charset, then run the overwrite check, all BEFORE the
	// OAuth flow or the key prompt — neither is wasted on a login the user then
	// declines to store (AC-013). The check is a pure read; the final locked
	// store re-detects any race.
	const parsed = parseSelector(selector);
	if (parsed.name === DEFAULT_KEYWORD) throw new CommandError(`"${DEFAULT_KEYWORD}" is a reserved name`);
	for (const alias of aliases) {
		if (!isValidLabel(alias)) throw new CommandError(`invalid alias "${alias}" (":" and "," are not allowed)`);
	}
	if (apiKey) {
		assertApiKeyProvider(parsed.provider);
		// The key is read through a masked component; RPC and print modes have none.
		if (ctx.mode !== "tui") {
			throw new CommandError("--api-key needs the interactive TUI; from a terminal, run `seat login <label> --api-key`");
		}
	}
	const exists = await deps.schedule(() =>
		deps.backend.read((current) => {
			const store = decodeStore(current);
			return Object.hasOwn(store.providers[parsed.provider]?.profiles ?? {}, parsed.name);
		}),
	);
	let confirmedOverwrite = false;
	if (exists) {
		const ok = await ctx.ui.confirm("seat login", `Profile "${parsed.name}" already exists. Overwrite its credential?`);
		if (!ok) {
			ctx.ui.notify("seat: login cancelled; existing profile kept", "info");
			return;
		}
		confirmedOverwrite = true;
	}

	let credential: SeatCredential;
	if (apiKey) {
		const minted = await readApiKey(ctx, parsed.name, deps);
		if (minted === undefined) {
			ctx.ui.notify("seat: login cancelled; nothing stored", "info");
			return;
		}
		credential = minted;
	} else {
		const adapter = adapterFor(deps.adapters, parsed.provider);
		const controller = new AbortController();
		credential = (await adapter.oauth.login(
			buildInteraction(ctx, controller.signal, deps.openBrowser ?? openBrowser),
		)) as SeatCredential;
	}

	const result = await deps.schedule(() =>
		runMutation(deps.backend, (store) => loginProfile(store, selector, credential, aliases, { confirmedOverwrite })),
	);
	if (result.action !== "stored") throw new CommandError("login raced another mutation; try again");
	// "success" is spelled out because notify("info") renders as one dim line: the
	// word is the only thing distinguishing a completed login from progress noise.
	ctx.ui.notify(
		`seat: login success — stored ${result.provider} ${apiKey ? "API-key " : ""}profile "${result.label}"${aliases.length > 0 ? ` (aliases: ${aliases.join(", ")})` : ""}${result.overwrote ? " (overwrote previous credential)" : ""}`,
		"info",
	);
}

/**
 * REQ-013: read a Console API key through the masked input, then validate it
 * (shape + one live request). Undefined when the user cancels.
 */
async function readApiKey(
	ctx: ExtensionCommandContext,
	label: string,
	deps: SeatCommandDeps,
): Promise<SeatCredential | undefined> {
	const input = await readSecret(ctx, `Anthropic Console API key for "${label}"`);
	if (input === undefined) return undefined;
	const fetchImpl = deps.fetchOptions?.fetchImpl;
	return apiKeyCredential(input, {
		...(fetchImpl !== undefined ? { fetchImpl } : {}),
		onVerifying: () => ctx.ui.notify("seat: verifying the key with Anthropic…", "info"),
	});
}

/** One secret through the masked input (REQ-013); undefined when the user cancels. */
function readSecret(ctx: ExtensionCommandContext, prompt: string): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, _theme, _keybindings, done) => {
		const view = new SecretInput(prompt, {
			onSubmit: (value) => done(value),
			onCancel: () => done(undefined),
		});
		return {
			render: (width: number) => view.render(width),
			handleInput: (data: string) => {
				view.handleInput(data);
				tui.requestRender();
			},
			invalidate: () => view.invalidate(),
		};
	});
}

// --- since / admin-key (REQ-014) ----------------------------------------------

async function handleSince(rest: string[], ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	if (rest.length !== 2) throw new CommandError("usage: /seat since <selector> <MM/DD/YYYY|YYYY-MM-DD> | /seat since <selector> --clear");
	const [selector, value] = rest as [string, string];
	if (value === "--clear") {
		const result = await deps.schedule(() => runMutation(deps.backend, (store) => setCycle(store, selector, undefined)));
		ctx.ui.notify(`seat: cleared the billing cycle of "${result.label}"`, "info");
		return;
	}
	const anchor = parseCycleDate(value);
	if (anchor === undefined) throw new CommandError(`"${value}" is not a date; use MM/DD/YYYY or YYYY-MM-DD`);
	const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const result = await deps.schedule(() => runMutation(deps.backend, (store) => setCycle(store, selector, { anchor, timeZone })));
	ctx.ui.notify(`seat: "${result.label}" spend counts from ${anchor} 00:00 ${timeZone}, resetting monthly on that day`, "info");
}

async function handleAdminKey(rest: string[], ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	const remove = rest.includes("--rm");
	const positional = rest.filter((t) => t !== "--rm");
	if (positional.length !== 1 || positional[0]!.startsWith("-")) throw new CommandError("usage: /seat admin-key <selector> [--rm]");
	const selector = positional[0]!;
	if (remove) {
		const result = await deps.schedule(() => runMutation(deps.backend, (store) => setAdminKey(store, selector, undefined)));
		ctx.ui.notify(result.changed ? `seat: removed the Admin key of "${result.label}"` : `seat: "${result.label}" has no Admin key`, "info");
		return;
	}
	// Refuse an OAuth or unknown profile before asking for a secret.
	await deps.schedule(() => deps.backend.read((current) => resolveApiKeyProfile(decodeStore(current), selector)));
	if (ctx.mode !== "tui") {
		throw new CommandError("admin-key needs the interactive TUI; from a terminal, run `seat admin-key <label>`");
	}
	const input = await readSecret(ctx, `Anthropic Admin key for "${selector}"`);
	if (input === undefined) {
		ctx.ui.notify("seat: cancelled; nothing stored", "info");
		return;
	}
	const fetchImpl = deps.fetchOptions?.fetchImpl;
	const adminKey = await verifiedAdminKey(input, {
		...(fetchImpl !== undefined ? { fetchImpl } : {}),
		onVerifying: () => ctx.ui.notify("seat: verifying the Admin key with Anthropic…", "info"),
	});
	const result = await deps.schedule(() => runMutation(deps.backend, (store) => setAdminKey(store, selector, adminKey)));
	ctx.ui.notify(`seat: stored the Admin key of "${result.label}"${result.replaced ? " (replaced the previous one)" : ""}`, "info");
}

async function handleRm(rest: string[], ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	const selector = rest.filter((t) => t !== "--force" && t !== "--no-input")[0];
	const force = rest.includes("--force") || rest.includes("--no-input");
	if (selector === undefined) throw new CommandError("usage: /seat rm <selector> [--force]");

	const pre = await deps.schedule(() =>
		runMutation(deps.backend, (store) => removeSelection(store, selector, { confirmedProfileRemoval: force })),
	);
	if (pre.action === "needs-confirm") {
		// T036: a confirmation covers exactly one grant fingerprint; a stale
		// result means the grant changed mid-prompt and the user re-confirms.
		let expectedFingerprint = pre.fingerprint;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const ok = await ctx.ui.confirm("seat rm", `Delete profile "${pre.label}" and its credential? This cannot be undone.`);
			if (!ok) {
				ctx.ui.notify("seat: rm cancelled", "info");
				return;
			}
			const result = await deps.schedule(() =>
				runMutation(deps.backend, (store) =>
					removeSelection(store, selector, { confirmedProfileRemoval: true, expectedFingerprint }),
				),
			);
			if (result.action === "profile-removed") {
				notifyRemoved(ctx, result.label, result.droppedAliases);
				return;
			}
			if (result.action === "stale") {
				ctx.ui.notify(`seat: profile "${result.label}" changed while waiting for confirmation; please re-confirm`, "warning");
				expectedFingerprint = result.currentFingerprint;
				continue;
			}
			throw new CommandError("rm raced another mutation; try again");
		}
		throw new CommandError("rm gave up after repeated concurrent changes");
	}
	if (pre.action === "alias-removed") {
		ctx.ui.notify(`seat: removed alias "${pre.alias}" (profile "${pre.target}" kept)`, "info");
	} else if (pre.action === "profile-removed") {
		notifyRemoved(ctx, pre.label, pre.droppedAliases);
	}
}

function notifyRemoved(ctx: ExtensionCommandContext, label: string, droppedAliases: string[]): void {
	ctx.ui.notify(
		`seat: removed profile "${label}"${droppedAliases.length > 0 ? ` and aliases ${droppedAliases.join(", ")}` : ""}`,
		"info",
	);
}

async function handleRename(rest: string[], ctx: ExtensionCommandContext, deps: SeatCommandDeps): Promise<void> {
	const [oldSelector, newLabel, ...extra] = rest;
	if (oldSelector === undefined || newLabel === undefined || extra.length > 0) {
		throw new CommandError("usage: /seat rename <old-selector> <new-label>");
	}
	const result = await deps.schedule(() => runMutation(deps.backend, (store) => renameProfile(store, oldSelector, newLabel)));
	ctx.ui.notify(
		`seat: renamed "${result.from}" to "${result.to}"${result.retargetedAliases.length > 0 ? ` (aliases ${result.retargetedAliases.join(", ")} follow)` : ""}`,
		"info",
	);
}

/** One selector plus repeatable `-a|--alias` — shared by `use` and `login`. */
function parseSelectorWithAliases(rest: string[], usage: string): { selector: string; aliases: string[] } {
	let selector: string | undefined;
	const aliases: string[] = [];
	for (let i = 0; i < rest.length; i += 1) {
		const token = rest[i]!;
		if (token === "-a" || token === "--alias") {
			const value = rest[i + 1];
			if (value === undefined) throw new CommandError(`${token} needs a value`);
			aliases.push(value);
			i += 1;
		} else if (selector === undefined) {
			selector = token;
		} else {
			throw new CommandError(usage);
		}
	}
	if (selector === undefined) throw new CommandError(usage);
	return { selector, aliases };
}

/** OSC 8 hyperlink: terminals render it clickable, plain ones show the URL. */
function clickable(url: string): string {
	return `\x1b]8;;${url}\x07${url}\x1b]8;;\x07`;
}

function buildInteraction(
	ctx: ExtensionCommandContext,
	signal: AbortSignal,
	open: BrowserOpener,
): ProviderAuthInteraction {
	return {
		signal,
		prompt: async (prompt: AuthPrompt): Promise<string> => {
			if (prompt.type === "select") {
				const selected = await ctx.ui.select(prompt.message, prompt.options.map((o) => o.label));
				const id = prompt.options.find((o) => o.label === selected)?.id;
				if (id === undefined) throw new CommandError("login cancelled");
				return id;
			}
			const value = await ctx.ui.input(prompt.message, prompt.placeholder ?? "");
			if (value === undefined) throw new CommandError("login cancelled");
			return value;
		},
		notify: (event) => {
			switch (event.type) {
				case "auth_url":
					// AC-021: launch first (best-effort), then always show the link.
					try {
						open(event.url);
					} catch {}
					ctx.ui.notify(
						[`Opening browser to login (or click):`, clickable(event.url), event.instructions]
							.filter(Boolean)
							.join("\n"),
						"info",
					);
					break;
				case "device_code":
					try {
						open(event.verificationUri);
					} catch {}
					ctx.ui.notify(
						`Opening browser (or click): ${clickable(event.verificationUri)}\nEnter code: ${event.userCode}`,
						"info",
					);
					break;
				case "info":
					ctx.ui.notify([event.message, ...(event.links ?? []).map((l) => l.url)].join("\n"), "info");
					break;
				case "progress":
					ctx.ui.notify(event.message, "info");
					break;
			}
		},
	};
}

async function statusText(deps: SeatCommandDeps): Promise<string> {
	const store = await deps.schedule(() => deps.backend.read((current) => decodeStore(current)));
	const lines: string[] = [];
	for (const adapter of deps.adapters) {
		const pin = deps.pins[adapter.id];
		const selection = resolveSelection(store, adapter.id, pin);
		lines.push(`${adapter.id}: ${selectionSummary(selection)}`);
	}
	return `seat status\n${lines.join("\n")}`;
}
