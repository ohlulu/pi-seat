#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * seat CLI entry (REQ-003, REQ-006, REQ-007).
 *
 * Synopsis (Python-compatible):
 *   seat                                usage (default)
 *   seat usage [--json]
 *   seat status [--plain]               --plain: Anthropic-only 4-col TSV
 *   seat whoami [--plain]               offline: default + pin per provider
 *   seat use <selector> [-a|--alias <alias>]… | seat <selector> [-a …]
 *   seat login <selector> [--api-key|-k] [-a|--alias <alias>]…
 *   seat rm <selector> [--force|--no-input]
 *   seat rename <old-selector> <new-label>
 *   seat since <selector> <date> | seat since <selector> --clear
 *   seat admin-key <selector> [--rm]
 *
 * I/O contract: primary output on stdout only; diagnostics and prompts on
 * stderr only. Exit codes: 0 ok, 1 operation failure, 2 bad invocation,
 * 128 + signal number when `seat usage` is interrupted while agy runs.
 */

import { join } from "node:path";
import { homedir, constants as osConstants } from "node:os";
import { PROVIDER_IDS, type ProviderId, type SeatCredential, type SeatStore } from "../store/schema.ts";
import { FileSeatStorageBackend, decodeStore, type SeatStorageBackend } from "../store/storage.ts";
import { SelectorError, parseSelector, resolvePins, resolveSelection } from "../store/selector.ts";
import {
	CommandError,
	describeUseResult,
	loginProfile,
	removeSelection,
	renameProfile,
	resolveApiKeyProfile,
	runMutation,
	setAdminKey,
	setCycle,
	useSelection,
} from "../extension/commands.ts";
import { adapterFor, createSeatProviderAdapters, toRefreshCallback, type SeatProviderAdapter } from "../extension/oauth.ts";
import {
	apiKeyCredential,
	assertApiKeyProvider,
	assertNoSecretArguments,
	takeApiKeyFlag,
	verifiedAdminKey,
} from "../extension/api-key.ts";
import { parseCycleDate } from "../usage/cycle.ts";
import type { UsageFetchOptions } from "../usage/fetch.ts";
import { ANTIGRAVITY, envAgyRunner, type AgyLocator } from "../usage/agy.ts";
import { UsageReportRows, collectUsage, sectionSelection, selectionSummary, usageSections } from "../usage/report.ts";
import type { RenderOptions } from "../usage/render.ts";
import pkg from "../../package.json" with { type: "json" };

// Single source of truth: the manifest npm publishes and CI matches the tag
// against. A hand-written copy here drifted from day one — it said 3.0.0 while
// package.json said 1.0.0 — and nothing could catch it, because the only test
// asserted the wrong value too.
export const VERSION: string = pkg.version;
const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

export interface CliIo {
	out(line: string): void;
	err(line: string): void;
	/** Interactive yes/no; CLI prompts land on stderr only. */
	confirm(question: string): Promise<boolean>;
	/** Free-text prompt for OAuth interactions (manual code paste). */
	input(question: string): Promise<string | undefined>;
	/** Secret prompt (REQ-013): never echoed, never taken from argv. */
	secret(question: string): Promise<string | undefined>;
	/** stdin is a terminal: a confirmation and a piped key cannot share one stdin. */
	interactive: boolean;
}

export interface CliDeps {
	backend: SeatStorageBackend;
	adapters: SeatProviderAdapter[];
	authPath: string;
	env: Record<string, string | undefined>;
	io: CliIo;
	termWidth: number;
	color: boolean;
	fetchOptions?: UsageFetchOptions;
	now?: () => Date;
	/** Zone recorded by `since` (REQ-014); defaults to the system zone. */
	timeZone?: string;
	/** Admin-key live-check URL override, for tests. */
	adminVerifyUrl?: string;
	/** Finds agy for `seat usage` only (REQ-016); absent hides the Antigravity section. */
	agy?: AgyLocator;
}

export function defaultDeps(): CliDeps {
	const agentDir =
		process.env["PI_CODING_AGENT_DIR"] !== undefined && process.env["PI_CODING_AGENT_DIR"] !== ""
			? process.env["PI_CODING_AGENT_DIR"]
			: join(homedir(), ".pi", "agent");
	return {
		backend: new FileSeatStorageBackend(join(agentDir, "seat.json")),
		adapters: createSeatProviderAdapters(),
		authPath: join(agentDir, "auth.json"),
		env: process.env,
		io: {
			out: (line) => console.log(line),
			err: (line) => console.error(line),
			confirm: async (question) => {
				process.stderr.write(`${question} [y/N] `);
				const answer = await readStdinLine();
				return answer !== undefined && /^y(es)?$/i.test(answer.trim());
			},
			input: async (question) => {
				process.stderr.write(`${question}: `);
				return readStdinLine();
			},
			secret: async (question) => {
				process.stderr.write(`${question}: `);
				return readSecretLine();
			},
			interactive: Boolean(process.stdin.isTTY),
		},
		termWidth: process.stdout.columns || Number(process.env["COLUMNS"]) || 80,
		color: Boolean(process.stdout.isTTY) && process.env["NO_COLOR"] === undefined,
		agy: () => envAgyRunner(process.env),
	};
}

/**
 * agy runs in its own process group so a timeout can kill all of it, which
 * also puts it out of reach of the terminal's Ctrl-C. Forward the signal, then
 * exit with the shell's code for it. Re-raising it instead is not enough: Bun
 * delivers a self-sent signal late, after the cancelled walk has already exited 1.
 */
function forwardInterrupts(abort: AbortController): () => void {
	const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
	const release = (): void => {
		for (const signal of signals) process.off(signal, handler);
	};
	const handler = (signal: NodeJS.Signals): void => {
		abort.abort();
		process.exit(128 + osConstants.signals[signal]);
	};
	for (const signal of signals) process.on(signal, handler);
	return release;
}

async function readStdinLine(): Promise<string | undefined> {
	for await (const line of console) return line;
	return undefined;
}

/**
 * One line from stdin without echo. A piped stdin (`pbpaste | seat login …`)
 * has no echo to suppress and is read as a line; a TTY is put in raw mode for
 * the duration, so the key never reaches the screen or the scrollback.
 */
async function readSecretLine(): Promise<string | undefined> {
	const stdin = process.stdin;
	if (!stdin.isTTY) {
		const line = await readStdinLine();
		process.stderr.write("\n"); // nothing echoed the line's own newline
		return line;
	}
	return new Promise((resolve) => {
		let value = "";
		const finish = (result: string | undefined): void => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stderr.write("\n");
			resolve(result);
		};
		const onData = (chunk: Buffer | string): void => {
			// Arrow keys and friends arrive as escape sequences; none belong in a key.
			const text = String(chunk).replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, "");
			for (const char of text) {
				if (char === "\r" || char === "\n") return finish(value);
				if (char === "\u0003" || char === "\u0004") return finish(undefined); // Ctrl-C, Ctrl-D
				if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
				else if (char >= " ") value += char;
			}
		};
		stdin.setRawMode(true);
		stdin.setEncoding("utf8");
		stdin.on("data", onData);
		stdin.resume();
	});
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
	const [head, ...rest] = argv;
	try {
		assertNoSecretArguments(argv);
		if (head === undefined) return await cmdUsage([], deps);
		switch (head) {
			case "-h":
			case "--help":
			case "help":
				printHelp(deps.io);
				return EXIT_OK;
			case "--version":
				deps.io.out(`seat ${VERSION}`);
				return EXIT_OK;
			case "usage":
				return await cmdUsage(rest, deps);
			case "status":
				return cmdStatus(rest, deps);
			case "whoami":
				return cmdWhoami(rest, deps);
			case "use":
				return cmdUse(rest, "usage: seat use <selector> [-a <alias>]…", deps);
			case "login":
				return await cmdLogin(rest, deps);
			case "rm":
				return await cmdRm(rest, deps);
			case "rename":
				return requireArgs(rest, 2, "usage: seat rename <old-selector> <new-label>", deps) ?? cmdRename(rest[0]!, rest[1]!, deps);
			case "since":
				return cmdSince(rest, deps);
			case "admin-key":
				return await cmdAdminKey(rest, deps);
			default:
				if (head.startsWith("-")) return usageError(`unknown option "${head}"`, deps);
				// bare shorthand ≡ use, aliases included
				return cmdUse([head, ...rest], "usage: seat <selector> [-a <alias>]…", deps);
		}
	} catch (error) {
		if (error instanceof UsageInvocationError) {
			deps.io.err(`seat: ${error.message}`);
			return EXIT_USAGE;
		}
		if (error instanceof CommandError || error instanceof SelectorError) {
			deps.io.err(`seat: ${error.message}`);
			return EXIT_FAIL;
		}
		deps.io.err(`seat: ${error instanceof Error ? error.message : String(error)}`);
		return EXIT_FAIL;
	}
}

class UsageInvocationError extends Error {}

function usageError(message: string, deps: CliDeps): number {
	deps.io.err(`seat: ${message}`);
	return EXIT_USAGE;
}

function requireArgs(rest: string[], count: number, message: string, deps: CliDeps): number | undefined {
	if (rest.length !== count) return usageError(message, deps);
	return undefined;
}

/** One selector plus repeatable `-a|--alias` — shared by `use` and `login`. */
function parseSelectorWithAliases(rest: string[], usage: string): { selector: string; aliases: string[] } {
	let selector: string | undefined;
	const aliases: string[] = [];
	for (let i = 0; i < rest.length; i += 1) {
		const token = rest[i]!;
		if (token === "-a" || token === "--alias") {
			const value = rest[i + 1];
			if (value === undefined) throw new UsageInvocationError(`${token} needs a value`);
			aliases.push(value);
			i += 1;
		} else if (token.startsWith("-")) {
			throw new UsageInvocationError(`unknown flag "${token}"`);
		} else if (selector === undefined) {
			selector = token;
		} else {
			throw new UsageInvocationError(usage);
		}
	}
	if (selector === undefined) throw new UsageInvocationError(usage);
	return { selector, aliases };
}

function printHelp(io: CliIo): void {
	io.out(
		[
			"usage:",
			"  seat                                   usage (shorthand)",
			"  seat <selector> [-a <alias>]…          switch default (shorthand)",
			"  seat use <selector> [-a <alias>]…",
			"  seat login <selector> [--api-key|-k] [-a <alias>]…",
			"  seat rm <selector> [--force|--no-input]",
			"  seat rename <old-selector> <new-label>",
			"  seat since <selector> <MM/DD/YYYY|YYYY-MM-DD>   monthly spend cycle of an API-key profile",
			"  seat since <selector> --clear",
			"  seat admin-key <selector> [--rm]       Admin key that reads the profile's spend",
			"  seat usage [--json]",
			"  seat status [--plain]",
			"  seat whoami [--plain]",
		].join("\n"),
	);
}

function loadStore(deps: CliDeps): SeatStore {
	return deps.backend.read((current) => decodeStore(current));
}

/** PI_SEAT pins for reporting. Read-only commands degrade to no-pin with a
 * diagnostic — the extension is where a bad pin fails the session closed. */
function reportingPins(store: SeatStore, deps: CliDeps): Partial<Record<ProviderId, string>> {
	try {
		return resolvePins(store, deps.env["PI_SEAT"] ?? "");
	} catch (error) {
		deps.io.err(`seat: ignoring invalid PI_SEAT — ${error instanceof Error ? error.message : String(error)}`);
		return {};
	}
}

// --- use / rename / rm / login ----------------------------------------------

function cmdUse(rest: string[], usage: string, deps: CliDeps): number {
	const { selector, aliases } = parseSelectorWithAliases(rest, usage);
	const result = runMutation(deps.backend, (store) => useSelection(store, selector, aliases));
	const pins = reportingPins(loadStore(deps), deps);
	deps.io.err(`seat: ${describeUseResult(result, pins)}`);
	return EXIT_OK;
}

function cmdRename(oldSelector: string, newLabel: string, deps: CliDeps): number {
	const result = runMutation(deps.backend, (store) => renameProfile(store, oldSelector, newLabel));
	deps.io.err(
		`seat: renamed "${result.from}" to "${result.to}"${result.retargetedAliases.length > 0 ? ` (aliases ${result.retargetedAliases.join(", ")} follow)` : ""}`,
	);
	return EXIT_OK;
}

async function cmdRm(rest: string[], deps: CliDeps): Promise<number> {
	const flags = rest.filter((t) => t.startsWith("--"));
	const positional = rest.filter((t) => !t.startsWith("--"));
	for (const flag of flags) {
		if (flag !== "--force" && flag !== "--no-input") throw new UsageInvocationError(`unknown flag "${flag}"`);
	}
	if (positional.length !== 1) throw new UsageInvocationError("usage: seat rm <selector> [--force|--no-input]");
	const selector = positional[0]!;
	const force = flags.includes("--force");
	const noInput = flags.includes("--no-input");

	const pre = runMutation(deps.backend, (store) => removeSelection(store, selector, { confirmedProfileRemoval: force }));
	if (pre.action === "needs-confirm") {
		if (noInput) throw new CommandError(`removing profile "${pre.label}" needs confirmation; pass --force`);
		// T036: each confirmation covers exactly one grant fingerprint. If the
		// grant changes during the prompt, the removal is rejected as stale and
		// the user is asked again about what is actually there now.
		let expectedFingerprint = pre.fingerprint;
		for (let attempt = 0; attempt < 5; attempt += 1) {
			const ok = await deps.io.confirm(`Delete profile "${pre.label}" and its credential?`);
			if (!ok) {
				deps.io.err("seat: rm cancelled");
				return EXIT_FAIL;
			}
			const result = runMutation(deps.backend, (store) =>
				removeSelection(store, selector, { confirmedProfileRemoval: true, expectedFingerprint }),
			);
			if (result.action === "profile-removed") {
				deps.io.err(`seat: removed profile "${result.label}"`);
				return EXIT_OK;
			}
			if (result.action === "stale") {
				deps.io.err(`seat: profile "${result.label}" changed while waiting for confirmation; please re-confirm`);
				expectedFingerprint = result.currentFingerprint;
				continue;
			}
			throw new CommandError("rm raced another mutation; try again");
		}
		throw new CommandError("rm gave up after repeated concurrent changes");
	}
	if (pre.action === "alias-removed") deps.io.err(`seat: removed alias "${pre.alias}" (profile "${pre.target}" kept)`);
	else if (pre.action === "profile-removed") deps.io.err(`seat: removed profile "${pre.label}"`);
	return EXIT_OK;
}

async function cmdLogin(rest: string[], deps: CliDeps): Promise<number> {
	const { apiKey, rest: args } = takeApiKeyFlag(rest);
	const { selector, aliases } = parseSelectorWithAliases(args, "usage: seat login <selector> [--api-key|-k] [-a <alias>]…");
	const parsed = parseSelector(selector);
	if (apiKey) assertApiKeyProvider(parsed.provider);
	const exists = deps.backend.read((current) => {
		const store = decodeStore(current);
		return Object.hasOwn(store.providers[parsed.provider]?.profiles ?? {}, parsed.name);
	});
	let confirmedOverwrite = false;
	if (exists) {
		// A piped key would be read as the answer to this prompt.
		if (apiKey && !deps.io.interactive) {
			throw new CommandError(
				`profile "${parsed.name}" already exists; replacing its key needs a terminal for the confirmation. Run it without a pipe, or \`seat rm ${selector}\` first`,
			);
		}
		const ok = await deps.io.confirm(`Profile "${parsed.name}" already exists. Overwrite its credential?`);
		if (!ok) {
			deps.io.err("seat: login cancelled; existing profile kept");
			return EXIT_FAIL;
		}
		confirmedOverwrite = true;
	}

	const credential = apiKey ? await readApiKey(parsed.name, deps) : await oauthLogin(parsed.provider, deps);
	if (credential === undefined) {
		deps.io.err("seat: login cancelled; nothing stored");
		return EXIT_FAIL;
	}

	const result = runMutation(deps.backend, (store) =>
		loginProfile(store, selector, credential, aliases, { confirmedOverwrite }),
	);
	if (result.action !== "stored") throw new CommandError("login raced another mutation; try again");
	deps.io.err(
		`seat: login success — stored ${result.provider} ${apiKey ? "API-key " : ""}profile "${result.label}"${result.overwrote ? " (overwrote previous credential)" : ""}`,
	);
	return EXIT_OK;
}

/** REQ-013: the key comes from stdin, never argv, and is validated before it is stored. */
async function readApiKey(label: string, deps: CliDeps): Promise<SeatCredential | undefined> {
	const input = await deps.io.secret(`Anthropic Console API key for "${label}" (input hidden)`);
	if (input === undefined) return undefined;
	const fetchImpl = deps.fetchOptions?.fetchImpl;
	return apiKeyCredential(input, {
		...(fetchImpl !== undefined ? { fetchImpl } : {}),
		onVerifying: () => deps.io.err("seat: verifying the key with Anthropic…"),
	});
}

async function oauthLogin(provider: ProviderId, deps: CliDeps): Promise<SeatCredential> {
	const adapter = adapterFor(deps.adapters, provider);
	const controller = new AbortController();
	const credential = await adapter.oauth.login({
		signal: controller.signal,
		prompt: async (prompt) => {
			if (prompt.type === "select") {
				for (const option of prompt.options) deps.io.err(`  ${option.id}: ${option.label}`);
				const answer = await deps.io.input(prompt.message);
				if (answer === undefined) throw new CommandError("login cancelled");
				return answer;
			}
			const answer = await deps.io.input(prompt.message);
			if (answer === undefined) throw new CommandError("login cancelled");
			return answer;
		},
		notify: (event) => {
			if (event.type === "auth_url") deps.io.err(`Open this URL to login:\n${event.url}`);
			else if (event.type === "device_code") deps.io.err(`Open ${event.verificationUri} and enter code: ${event.userCode}`);
			else if (event.type === "info") deps.io.err(event.message);
			else if (event.type === "progress") deps.io.err(event.message);
		},
	});
	return credential as SeatCredential;
}

// --- since / admin-key (REQ-014) ----------------------------------------------

const SINCE_USAGE = "usage: seat since <selector> <MM/DD/YYYY|YYYY-MM-DD> | seat since <selector> --clear";

function cmdSince(rest: string[], deps: CliDeps): number {
	if (rest.length !== 2) throw new UsageInvocationError(SINCE_USAGE);
	const [selector, value] = rest as [string, string];
	if (value === "--clear") {
		const result = runMutation(deps.backend, (store) => setCycle(store, selector, undefined));
		deps.io.err(`seat: cleared the billing cycle of "${result.label}"`);
		return EXIT_OK;
	}
	const anchor = parseCycleDate(value);
	if (anchor === undefined) throw new UsageInvocationError(`"${value}" is not a date; use MM/DD/YYYY or YYYY-MM-DD`);
	const timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	const result = runMutation(deps.backend, (store) => setCycle(store, selector, { anchor, timeZone }));
	deps.io.err(`seat: "${result.label}" spend counts from ${anchor} 00:00 ${timeZone}, resetting monthly on that day`);
	return EXIT_OK;
}

async function cmdAdminKey(rest: string[], deps: CliDeps): Promise<number> {
	const remove = rest.includes("--rm");
	const positional = rest.filter((t) => t !== "--rm");
	if (positional.length !== 1 || positional[0]!.startsWith("-")) {
		throw new UsageInvocationError("usage: seat admin-key <selector> [--rm]");
	}
	const selector = positional[0]!;
	if (remove) {
		const result = runMutation(deps.backend, (store) => setAdminKey(store, selector, undefined));
		deps.io.err(result.changed ? `seat: removed the Admin key of "${result.label}"` : `seat: "${result.label}" has no Admin key`);
		return EXIT_OK;
	}
	// Refuse an OAuth or unknown profile before asking for a secret.
	deps.backend.read((current) => resolveApiKeyProfile(decodeStore(current), selector));
	const input = await deps.io.secret(`Anthropic Admin key for "${selector}" (input hidden)`);
	if (input === undefined) {
		deps.io.err("seat: cancelled; nothing stored");
		return EXIT_FAIL;
	}
	const fetchImpl = deps.fetchOptions?.fetchImpl;
	const adminKey = await verifiedAdminKey(input, {
		...(fetchImpl !== undefined ? { fetchImpl } : {}),
		...(deps.adminVerifyUrl !== undefined ? { url: deps.adminVerifyUrl } : {}),
		onVerifying: () => deps.io.err("seat: verifying the Admin key with Anthropic…"),
	});
	const result = runMutation(deps.backend, (store) => setAdminKey(store, selector, adminKey));
	deps.io.err(`seat: stored the Admin key of "${result.label}"${result.replaced ? " (replaced the previous one)" : ""}`);
	return EXIT_OK;
}

// --- status / whoami ---------------------------------------------------------

function cmdStatus(rest: string[], deps: CliDeps): number {
	const plain = rest.includes("--plain");
	const extra = rest.filter((t) => t !== "--plain");
	if (extra.length > 0) throw new UsageInvocationError("usage: seat status [--plain]");

	const store = loadStore(deps);
	const pins = reportingPins(store, deps);

	if (plain) {
		// Anthropic-only, exactly four tab-separated columns, no header.
		// `active` = this process's effective named selection (pin > default);
		// built-in login means no active row.
		const section = store.providers.anthropic;
		const selection = resolveSelection(store, "anthropic", pins.anthropic);
		const activeLabel = selection.source === "builtin" ? undefined : selection.label;
		for (const label of Object.keys(section?.profiles ?? {})) {
			const akas = Object.keys(section?.aliases ?? {})
				.filter((a) => section?.aliases[a] === label)
				.sort()
				.join(",");
			const credential = section?.profiles[label];
			// An API key never expires (REQ-013).
			const expires = credential?.type === "oauth" ? String(credential.expires) : "-";
			deps.io.out([label, label === activeLabel ? "active" : "-", expires, akas || "-"].join("\t"));
		}
		return EXIT_OK;
	}

	for (const provider of PROVIDER_IDS) {
		const section = store.providers[provider];
		const selection = resolveSelection(store, provider, pins[provider]);
		deps.io.out(`${provider}: ${selectionSummary(selection)}`);
		for (const label of Object.keys(section?.profiles ?? {})) {
			const akas = Object.keys(section?.aliases ?? {})
				.filter((a) => section?.aliases[a] === label)
				.sort();
			const kind = section?.profiles[label]?.type === "api_key" ? " [API key]" : "";
			deps.io.out(`  ${label}${akas.length > 0 ? ` (${akas.join(", ")})` : ""}${kind}`);
		}
	}
	return EXIT_OK;
}

function cmdWhoami(rest: string[], deps: CliDeps): number {
	const plain = rest.includes("--plain");
	const extra = rest.filter((t) => t !== "--plain");
	if (extra.length > 0) throw new UsageInvocationError("usage: seat whoami [--plain]");

	const store = loadStore(deps);
	const pins = reportingPins(store, deps);
	for (const provider of PROVIDER_IDS) {
		const def = store.providers[provider]?.default;
		const pin = pins[provider];
		if (plain) deps.io.out([provider, def ?? "-", pin ?? "-"].join("\t"));
		else deps.io.out(`${provider}: default=${def ?? "(none)"} pin=${pin ?? "(none)"}`);
	}
	return EXIT_OK;
}

// --- usage -------------------------------------------------------------------

async function cmdUsage(rest: string[], deps: CliDeps): Promise<number> {
	const asJson = rest.includes("--json");
	const extra = rest.filter((t) => t !== "--json");
	if (extra.length > 0) throw new UsageInvocationError("usage: seat usage [--json]");

	// One snapshot for the pins, the selection and the enumeration: a rename
	// landing between two reads would otherwise report a different store than
	// the one it fetched usage for.
	const store = loadStore(deps);
	const pins = reportingPins(store, deps);
	const renderOptions: RenderOptions = { color: deps.color && !asJson, now: deps.now ?? (() => new Date()) };
	// Provider sections come from the same snapshot as the walk, so a header can
	// never describe a selection the bars underneath do not belong to.
	// Located here, not in defaultDeps: no other command should search PATH for agy.
	const agy = deps.agy?.();
	const sections = usageSections(store, pins, agy);
	const rows = new UsageReportRows(sections, deps.termWidth, renderOptions);

	// REQ-006: every stored profile, the built-in login credential, and Codex.
	// Both providers walk the same path (T039); the walk itself lives in
	// src/usage/report.ts because the in-session view renders the same accounts.
	// Output is per account, as it lands — one slow account must not hold back
	// the bars of the accounts that already answered.
	let failed = false;
	const abort = new AbortController();
	const release = agy !== undefined ? forwardInterrupts(abort) : () => {};
	const accounts = await collectUsage(
		{
			backend: deps.backend,
			store,
			authPath: deps.authPath,
			pins,
			refreshFor: (provider) => toRefreshCallback(adapterFor(deps.adapters, provider)),
			...(deps.fetchOptions !== undefined ? { fetchOptions: deps.fetchOptions } : {}),
			...(deps.now !== undefined ? { now: deps.now } : {}),
			...(agy !== undefined ? { agy, signal: abort.signal } : {}),
		},
		(account) => {
			if (!account.result.ok && account.result.failed) {
				failed = true;
				if (asJson) {
					const who = account.kind === "builtin" ? `${account.name} built-in` : account.name;
					deps.io.err(`seat: ${who}: unavailable — ${account.result.hint}`);
					return;
				}
			}
			if (!asJson) for (const line of rows.account(account)) deps.io.out(line);
		},
	).finally(() => {
		// A store slot that throws ends the walk before agy's slot is read, and
		// agy's own timeout would die with seat: end it here, whatever happened.
		abort.abort();
		release();
	});
	if (!asJson) for (const line of rows.rest()) deps.io.out(line);

	if (asJson) {
		const json: Record<string, unknown> = {};
		for (const provider of PROVIDER_IDS) {
			const mine = accounts.filter((a) => a.provider === provider);
			const selection = sectionSelection(sections, provider);
			// The label the selection NAMES, not the one that happened to answer: a
			// default pointing at a deleted profile is what the runtime fails closed
			// on, so reporting null there would read as "built-in is active".
			const activeLabel = selection === undefined || selection.source === "builtin" ? null : selection.label;
			const profileJson: Record<string, unknown> = {};
			for (const account of mine) {
				if (account.kind === "profile" && account.result.ok) profileJson[account.name] = account.result.usage;
			}
			const builtin = mine.find((a) => a.kind === "builtin");
			const builtinUsageJson = builtin?.result.ok === true ? builtin.result.usage : undefined;
			// {active, profiles} whenever named profiles are in play; a lone
			// built-in credential keeps the legacy top-level usage shape.
			if (Object.keys(profileJson).length > 0 || activeLabel !== null) {
				json[provider] = { active: activeLabel, profiles: profileJson };
				if (builtinUsageJson !== undefined) json[`${provider}-builtin`] = builtinUsageJson;
			} else if (builtinUsageJson !== undefined) {
				json[provider] = builtinUsageJson;
			}
		}
		// agy's own `command.data`, as the other keys carry their provider's payload.
		const agy = accounts.find((a) => a.provider === ANTIGRAVITY);
		if (agy?.provider === ANTIGRAVITY && agy.result.ok) json[ANTIGRAVITY] = agy.result.usage.data;
		deps.io.out(JSON.stringify(json, null, 2));
	}
	return failed ? EXIT_FAIL : EXIT_OK;
}

if (import.meta.main) {
	const code = await runCli(process.argv.slice(2), defaultDeps());
	process.exit(code);
}
