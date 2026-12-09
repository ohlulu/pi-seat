/**
 * The usage account walk (REQ-006), shared by the CLI and the in-session view
 * (REQ-010). One place decides WHICH accounts exist, which one is live, and
 * what an unavailable account says; the callers decide where the lines go.
 *
 * Pi-free by construction: refresh arrives as a callback, so this module keeps
 * the same "pure usage domain" layering as cells / layout / render.
 */

import { PROVIDER_IDS, type ProviderId, type SeatCredentialType, type SeatStore } from "../store/schema.ts";
import type { RefreshCallback } from "../store/refresh.ts";
import type { SeatStorageBackend } from "../store/storage.ts";
import type { StoreSchedule } from "../store/scheduler.ts";
import { resolveSelection, type Selection } from "../store/selector.ts";
import {
	builtinUsage,
	fetchPreparedUsage,
	prepareProfile,
	type BuiltinUsageResult,
	type ProfilePrepareResult,
	type ProfileUsageResult,
	type UsageFetchOptions,
} from "./fetch.ts";
import { ANTIGRAVITY, renderAgyUsage, type AgyResult, type AgyRunner, type AgyUsage } from "./agy.ts";
import { currentCycle, formatWallClock } from "./cycle.ts";
import { planLayout, type Layout } from "./layout.ts";
import { fetchKeySpend, formatDollars } from "./spend.ts";
import {
	accountLine,
	hintLine,
	prefixLine,
	renderClaudeUsage,
	renderCodexUsage,
	sectionLines,
	type ClaudeUsage,
	type CodexUsage,
	type RenderOptions,
	type Segment,
} from "./render.ts";

/** Display name of a provider's built-in (auth.json) credential. */
export function builtinName(provider: ProviderId): string {
	return provider === "anthropic" ? "Claude" : "Codex";
}

/** Seat's store providers, plus the Antigravity section (REQ-016), which holds no credential. */
export type UsageProvider = ProviderId | typeof ANTIGRAVITY;

/** The Antigravity account row: whichever account agy itself is signed into. */
export const AGY_ACCOUNT_NAME = "agy";

/** `failed` distinguishes "we could not read it" (CLI exit 1) from an
 * expected state like Pi's own token having expired. `unmetered` marks a
 * working credential that simply has no plan meters: an API key (REQ-013).
 * `detail` adds a second plain hint row; `link` adds a hint row that is a
 * hyperlink. */
export type UsageFailure = {
	ok: false;
	hint: string;
	failed: boolean;
	unmetered?: true;
	detail?: string;
	link?: { text: string; href: string };
};

export type UsageAccountResult = { ok: true; usage: ClaudeUsage | CodexUsage } | UsageFailure;
export type AgyAccountResult = { ok: true; usage: AgyUsage } | UsageFailure;

/** Anthropic exposes no balance API (DEC-015); the Console billing page is where it lives. */
export const CONSOLE_BILLING_URL = "https://platform.claude.com/settings/billing";

/** What an API-key profile shows instead of meters (REQ-013). */
export const API_KEY_USAGE_HINT = "API key — no plan meters";
/** Its own row, so the plain URL survives a narrow terminal. */
export const API_KEY_BALANCE_LINK = { text: "balance: platform.claude.com/settings/billing", href: CONSOLE_BILLING_URL } as const;

interface UsageAccountFields {
	/** Profile label, or the built-in display name. */
	name: string;
	/** Store label, absent for the built-in snapshot. */
	label?: string;
	aliases: string[];
	/** Trailing state word on the account header. */
	note: string;
}

/** Discriminated on `provider`, so code that needs a store provider must rule Antigravity out first. */
export type UsageAccount =
	| (UsageAccountFields & {
			provider: ProviderId;
			/** `builtin` is Pi's auth.json login, which seat reads but never owns. */
			kind: "profile" | "builtin";
			result: UsageAccountResult;
	  })
	| (UsageAccountFields & { provider: typeof ANTIGRAVITY; kind: "agy"; result: AgyAccountResult });

export interface UsageCollectDeps {
	backend: SeatStorageBackend;
	/**
	 * Decoded ONCE by the caller and shared with whatever resolved `pins`.
	 * Reading the store again here would let a concurrent rename land between
	 * the two reads, and then the selection and the enumeration describe
	 * different stores: the report says "nothing is active" while quietly
	 * fetching the renamed profile's usage.
	 */
	store: SeatStore;
	authPath: string;
	pins: Partial<Record<ProviderId, string>>;
	/** REQ-005 refresh path for stored profiles, per provider. */
	refreshFor: (provider: ProviderId) => RefreshCallback;
	fetchOptions?: UsageFetchOptions;
	/**
	 * The process's store schedule. The extension shares one with request auth
	 * (DEC-013); the CLI walks alone and runs Phase 1 directly.
	 */
	schedule?: StoreSchedule;
	/** Clock for API-key billing cycles (REQ-014). */
	now?: () => Date;
	/** `agy usage` (REQ-016); absent when agy is not installed or is turned off. */
	agy?: AgyRunner;
	/** Aborted when nobody will read the result any more: kills a running agy. */
	signal?: AbortSignal;
}

/** Codex carries its plan on the header row; Claude has nothing to add. */
function planNote(provider: ProviderId, usage: ClaudeUsage | CodexUsage): string {
	return provider === "anthropic" ? "" : String((usage as CodexUsage).plan_type ?? "");
}

// --- sections ---------------------------------------------------------------

export type UsageSection =
	| {
			provider: ProviderId;
			/** This process's effective selection for the provider (pin > default > built-in). */
			selection: Selection;
	  }
	/** Antigravity has no selection: it is whatever agy is signed into. */
	| { provider: typeof ANTIGRAVITY };

/**
 * The provider sections, in walk order. Pure over the store snapshot, so a
 * view can paint its headers before a single usage request has landed — and so
 * a provider with no accounts at all still says what it is using. Antigravity
 * comes last, and only when there is an agy to run — the same `agy` the walk
 * gets, so the header and the row cannot disagree.
 */
export function usageSections(
	store: SeatStore,
	pins: Partial<Record<ProviderId, string>>,
	agy?: AgyRunner,
): UsageSection[] {
	const sections: UsageSection[] = PROVIDER_IDS.map((provider) => ({
		provider,
		selection: resolveSelection(store, provider, pins[provider]),
	}));
	if (agy !== undefined) sections.push({ provider: ANTIGRAVITY });
	return sections;
}

/** A store provider's effective selection under `sections`. */
export function sectionSelection(sections: readonly UsageSection[], provider: ProviderId): Selection | undefined {
	for (const section of sections) {
		if (section.provider === provider && "selection" in section) return section.selection;
	}
	return undefined;
}

/** One wording for an effective selection, shared by `seat status`, the section
 * header and the view. */
export function selectionSummary(selection: Selection): string {
	return selection.source === "builtin" ? "Pi built-in login" : `${selection.label} (${selection.source})`;
}

export function renderSectionHeader(layout: Layout, section: UsageSection, options: RenderOptions): string[] {
	const summary = "selection" in section ? selectionSummary(section.selection) : "agy CLI login";
	return sectionLines(layout, `${section.provider.toUpperCase()} · ${summary}`, options);
}

/**
 * Is this account the provider's effective selection under `sections`?
 *
 * Derived, never stored on the account: the in-session view mutates the
 * default while its meters are already on screen, and a flag frozen at fetch
 * time would leave the dot on the account the user just switched away from
 * until the whole report was fetched again.
 */
export function isLive(sections: readonly UsageSection[], account: UsageAccount): boolean {
	// The one agy account is by definition the one agy uses.
	if (account.provider === ANTIGRAVITY) return true;
	const selection = sectionSelection(sections, account.provider);
	if (selection === undefined) return false;
	if (account.kind === "builtin") return selection.source === "builtin";
	return selection.source !== "builtin" && selection.label === account.label;
}

/** One account's fetch, resolved without rejecting. See `collectUsage`. */
type SettledAccount = { value: UsageAccount | undefined } | { error: unknown };

/**
 * Attach the rejection handler at LAUNCH, not at drain. The drain awaits in
 * order, so an account that fails early would otherwise leave every
 * still-in-flight account behind it unawaited — an unhandled rejection.
 * `builtinUsage` really can reject: it calls readForeignFileNoFollow outside
 * its own try block, which throws on a non-regular auth.json.
 */
function settleAccount(promise: Promise<UsageAccount | undefined>): Promise<SettledAccount> {
	return promise.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);
}

/** One account in walk order, before anything has been fetched for it. */
type Slot =
	| { kind: "profile"; provider: ProviderId; label: string; aliases: string[]; credential: SeatCredentialType }
	| { kind: "builtin"; provider: ProviderId }
	| { kind: "agy" };

/** Walk order, derived from the store snapshot alone — no I/O, no lock. */
function planSlots(deps: UsageCollectDeps): Slot[] {
	const slots: Slot[] = [];
	for (const provider of PROVIDER_IDS) {
		const section = deps.store.providers[provider];
		const selection = resolveSelection(deps.store, provider, deps.pins[provider]);
		const activeLabel = selection.source === "builtin" ? undefined : selection.label;

		// The effective selection leads its section: it is the account the user
		// opened the report to read, so it is also the first one emitted.
		const labels = Object.keys(section?.profiles ?? {});
		const ordered =
			activeLabel !== undefined && labels.includes(activeLabel)
				? [activeLabel, ...labels.filter((label) => label !== activeLabel)]
				: labels; // a dangling default/pin names no stored profile — nothing to hoist

		const profiles: Slot[] = ordered.map((label) => ({
			kind: "profile",
			provider,
			label,
			credential: section!.profiles[label]!.type,
			aliases: Object.keys(section?.aliases ?? {})
				.filter((alias) => section?.aliases[alias] === label)
				.sort(),
		}));
		const builtin: Slot = { kind: "builtin", provider };

		if (selection.source === "builtin") slots.push(builtin, ...profiles);
		else slots.push(...profiles, builtin);
	}
	if (deps.agy !== undefined) slots.push({ kind: "agy" });
	return slots;
}

/**
 * The agy account. Signed out is the user's to fix in agy, like Pi's own
 * expired token, so it is not a failed read.
 */
function agyAccount(result: AgyResult): UsageAccount {
	const common = { provider: ANTIGRAVITY, kind: "agy", name: AGY_ACCOUNT_NAME, aliases: [] as string[] } as const;
	if (result.ok) return { ...common, note: "", result: { ok: true, usage: result.usage } };
	return {
		...common,
		note: result.signedOut ? "signed out" : "unavailable",
		result: { ok: false, hint: result.error, failed: !result.signedOut },
	};
}

/**
 * An API-key profile: nothing to prepare. Without a billing cycle there is
 * nothing to fetch either (REQ-013); with one, its spend since the cycle
 * started (REQ-014).
 */
async function apiKeyAccount(slot: Slot & { kind: "profile" }, deps: UsageCollectDeps): Promise<UsageAccount> {
	const common = { provider: slot.provider, kind: "profile", name: slot.label, label: slot.label, aliases: slot.aliases, note: "API key" } as const;
	const credential = deps.store.providers[slot.provider]?.profiles[slot.label];
	if (credential?.type !== "api_key" || credential.cycle === undefined) {
		return { ...common, result: { ok: false, hint: API_KEY_USAGE_HINT, failed: false, unmetered: true, link: { ...API_KEY_BALANCE_LINK } } };
	}
	const cycle = credential.cycle;
	const now = (deps.now ?? (() => new Date()))();
	const window = currentCycle(cycle, now);
	if (credential.adminKey === undefined) {
		return { ...common, result: { ok: false, hint: `spend needs an Admin key — run seat admin-key ${slot.label}`, failed: true } };
	}
	const fetchOptions = deps.fetchOptions ?? {};
	const spend = await fetchKeySpend(credential.key, credential.adminKey, window.start, {
		...(fetchOptions.fetchImpl !== undefined ? { fetchImpl: fetchOptions.fetchImpl } : {}),
		...(fetchOptions.adminApiBase !== undefined ? { apiBase: fetchOptions.adminApiBase } : {}),
		...(fetchOptions.timeoutMs !== undefined ? { timeoutMs: fetchOptions.timeoutMs } : {}),
	});
	if (!spend.ok) return { ...common, result: { ok: false, hint: `spend unavailable — ${spend.error}`, failed: true } };
	const asOf =
		spend.dataRefreshedAt === undefined ? " · data time unknown" : ` · data as of ${formatWallClock(spend.dataRefreshedAt, now, cycle.timeZone)}`;
	return {
		...common,
		result: {
			ok: false,
			hint: `spent ${formatDollars(spend.cents)} since ${window.startDate}`,
			failed: false,
			unmetered: true,
			detail: `resets ${window.resetDate}${asOf}`,
		},
	};
}

function profileAccount(slot: Slot & { kind: "profile" }, result: ProfileUsageResult): UsageAccount {
	const common = { provider: slot.provider, kind: "profile", name: slot.label, label: slot.label, aliases: slot.aliases } as const;
	return result.ok
		? { ...common, note: planNote(slot.provider, result.usage), result: { ok: true, usage: result.usage } }
		: { ...common, note: "unavailable", result: { ok: false, hint: result.error, failed: true } };
}

function builtinAccount(provider: ProviderId, builtin: BuiltinUsageResult): UsageAccount | undefined {
	if (builtin === undefined) return undefined;
	const common = { provider, kind: "builtin" as const, name: builtinName(provider), aliases: [] };
	if ("ok" in builtin && builtin.ok) {
		return { ...common, note: planNote(provider, builtin.usage) || "built-in", result: { ok: true, usage: builtin.usage } };
	}
	if ("expired" in builtin) {
		return {
			...common,
			note: "token expired",
			result: { ok: false, hint: "run pi once to refresh it — seat never touches Pi's grant", failed: false },
		};
	}
	const hint = "error" in builtin ? builtin.error : "unavailable";
	return { ...common, note: "unavailable", result: { ok: false, hint, failed: true } };
}

/**
 * Every stored profile plus each provider's built-in snapshot, in render
 * order. `onAccount` fires as each account resolves so a live view can paint
 * incrementally; the returned array is the same sequence. `onStoreAccounts`
 * fires once, when every store provider's account is out and only the
 * Antigravity row (REQ-016) may still be running: agy takes seconds, and a view
 * need not hold its keyboard for it.
 *
 * Two phases, because the two halves of an account's usage have opposite
 * concurrency constraints (DEC-011):
 *
 * 1. SERIAL — credential preparation. `prepareProfile` takes the store lock,
 *    and `backend.read` acquires it with a SYNCHRONOUS Atomics.wait spin while
 *    `withLockAsync` holds it across a refresh round trip. Overlapping these
 *    self-deadlocks in a single process: the second profile's sync acquire
 *    freezes the event loop that the first one needs to finish and release,
 *    and both die on the 5s timeout. Costs nothing when credentials are fresh.
 * 2. CONCURRENT — usage endpoints. These touch no store state and take no
 *    lock, and they are the whole latency: awaiting them inside the walk made
 *    total time the SUM of every round trip (~540ms each, ~2.2s over 4
 *    accounts, against ~30ms of local work), growing linearly with profile
 *    count.
 *
 * Ordering comes from the drain, never from settle order, because AC-011a pins
 * rendering against golden fixtures and DEC-009 needs a stable sequence under
 * the view's cursor.
 */
export async function collectUsage(
	deps: UsageCollectDeps,
	onAccount?: (account: UsageAccount) => void,
	onStoreAccounts?: () => void,
): Promise<UsageAccount[]> {
	const fetchOptions = deps.fetchOptions ?? {};
	const slots = planSlots(deps);
	// agy takes no lock and needs no prepared credential, and it is the slowest
	// source (~2s), so it starts before Phase 1 rather than after it.
	const agy = deps.agy !== undefined ? settleAccount(deps.agy(deps.signal).then(agyAccount)) : undefined;

	// Phase 1, strictly one at a time. See the lock note above. Each profile is
	// its own task, so a request queued behind the walk waits one refresh at most.
	const schedule = deps.schedule ?? (<T>(task: () => T | Promise<T>): Promise<T> => Promise.resolve().then(task));
	const prepared: (ProfilePrepareResult | undefined)[] = [];
	for (const slot of slots) {
		prepared.push(
			slot.kind === "profile" && slot.credential === "oauth"
				? await schedule(() =>
						prepareProfile(deps.backend, slot.provider, slot.label, deps.refreshFor(slot.provider), fetchOptions),
					)
				: undefined,
		);
	}

	// Phase 2, all at once.
	const pending = slots.map((slot, index): Promise<SettledAccount> => {
		if (slot.kind === "agy") return agy!;
		if (slot.kind === "builtin") {
			return settleAccount(builtinUsage(deps.authPath, slot.provider, fetchOptions).then((b) => builtinAccount(slot.provider, b)));
		}
		if (slot.credential === "api_key") return settleAccount(apiKeyAccount(slot, deps));
		const result = prepared[index];
		if (result === undefined || !result.ok) {
			// Preparation already failed; nothing to fetch, but the account still
			// renders its error in place.
			const error = result === undefined ? "credential unavailable" : result.error;
			return settleAccount(Promise.resolve(profileAccount(slot, { ok: false, label: slot.label, error })));
		}
		return settleAccount(
			fetchPreparedUsage(slot.provider, slot.label, result.prepared, fetchOptions).then((r) => profileAccount(slot, r)),
		);
	});

	const accounts: UsageAccount[] = [];
	let storeDone = false;
	for (const [index, entry] of pending.entries()) {
		// agy is the last slot: every store provider's account is already out.
		if (slots[index]!.kind === "agy") {
			storeDone = true;
			onStoreAccounts?.();
		}
		const settled = await entry;
		// Re-thrown where a sequential walk would have surfaced it, so callers
		// still see the first failure in render order.
		if ("error" in settled) throw settled.error;
		if (settled.value === undefined) continue;
		accounts.push(settled.value);
		onAccount?.(settled.value);
	}
	if (!storeDone) onStoreAccounts?.();

	return accounts;
}

/** Header row plus the provider's meter block, or the failure hint. */
export function renderAccountBlock(layout: Layout, account: UsageAccount, options: RenderOptions, live: boolean): string[] {
	// The dot claims a working credential, so a failed account never lights up
	// even when the selection points at it. An API key works without meters.
	const dot = live && (account.result.ok || account.result.unmetered === true);
	const lines = [accountLine(layout, account.name, account.aliases, dot, account.note, options)];
	if (account.provider === ANTIGRAVITY && account.result.ok) {
		lines.push(...renderAgyUsage(layout, account.result.usage, options));
	} else if (account.provider !== ANTIGRAVITY && account.result.ok) {
		lines.push(
			...(account.provider === "anthropic"
				? renderClaudeUsage(layout, account.result.usage as ClaudeUsage, options)
				: renderCodexUsage(layout, account.result.usage as CodexUsage, options)),
		);
	} else if (!account.result.ok) {
		lines.push(hintLine(layout, account.result.hint, options));
		if (account.result.detail !== undefined) lines.push(hintLine(layout, account.result.detail, options));
		const link = account.result.link;
		if (link !== undefined) lines.push(hintLine(layout, link.text, options, link.href));
	}
	return lines;
}

/**
 * A left gutter on every account row, for an interactive view's selection
 * marker. Section headers keep the full width — they are not selectable.
 */
export interface ReportGutter {
	/** Columns reserved. Account rows are laid out at `width - cells`, which is
	 * what makes prefixing them safe. */
	cells: number;
	/** Marker for the account at `index` (walk order); pad it to `cells`. */
	marker: (index: number) => Segment;
}

/**
 * Assembles the report's rows in walk order, opening each provider section the
 * first time it is needed.
 *
 * Stateful because the CLI paints accounts as they land and cannot look ahead
 * to know which account opens a section; the view hands it the whole array and
 * gets the same rows, so the two surfaces cannot drift.
 */
export class UsageReportRows {
	private opened = 0;
	private index = 0;
	private readonly headerLayout: Layout;
	private readonly accountLayout: Layout;
	private readonly gutter: ReportGutter | undefined;

	constructor(
		private readonly sections: readonly UsageSection[],
		width: number,
		private readonly options: RenderOptions,
		gutter?: ReportGutter,
	) {
		// Below the gutter's own width there is no content left to mark, and a
		// marker on a zero-width row is just an overflow. Drop it instead.
		this.gutter = gutter !== undefined && width > gutter.cells + 1 ? gutter : undefined;
		this.headerLayout = planLayout(width);
		this.accountLayout = planLayout(width - (this.gutter?.cells ?? 0));
	}

	/** One account's rows, preceded by the headers of any section it opens. */
	account(account: UsageAccount): string[] {
		const rows = this.openThrough(this.sections.findIndex((s) => s.provider === account.provider));
		// A header already separates its own first account; a blank line after the
		// rule would leave the rule floating above nothing.
		if (rows.length === 0) rows.push("");
		const index = this.index;
		this.index += 1;
		const block = renderAccountBlock(this.accountLayout, account, this.options, isLive(this.sections, account));
		const gutter = this.gutter;
		if (gutter === undefined) rows.push(...block);
		else for (const line of block) rows.push(prefixLine(gutter.marker(index), line, this.options.color));
		return rows;
	}

	/** Headers for the sections no account opened — a provider with nothing to
	 * meter still has to say what it is using. Call once, after the walk. */
	rest(): string[] {
		return this.openThrough(this.sections.length - 1);
	}

	private openThrough(index: number): string[] {
		const rows: string[] = [];
		while (this.opened <= index) {
			const section = this.sections[this.opened]!;
			this.opened += 1;
			rows.push("", ...renderSectionHeader(this.headerLayout, section, this.options));
		}
		return rows;
	}
}
