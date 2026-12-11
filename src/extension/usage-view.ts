/**
 * In-session usage view (REQ-010, DEC-007).
 *
 * A `ctx.ui.custom()` component that shows the same meters as `seat usage`
 * plus the session's default/pin state. Rendering is not reimplemented here:
 * every row is produced by src/usage (report → render → cells), so the view and
 * the CLI cannot drift.
 *
 * Rules this file is bound by (pi.md extension gotchas, tui.md):
 *
 * - `render(width)` MUST NOT return a row wider than `width`. Every row goes
 *   through `emitLine`, which clips; `render` then MEASURES what it is about to
 *   return and falls back to a plain clip if anything is still over. Overflow
 *   does not throw here — Pi's renderer throws a tick later, from its own loop,
 *   where nothing can catch it.
 * - The chrome strings (title, legend) are constants, and a constant is still
 *   unbounded text: `width` is the user's terminal. They are clipped like
 *   everything else, which is allowed because their row budget is fixed at one
 *   row each. The render probe sweeps widths 2–200 to prove it.
 * - The spinner is a periodic re-render, so the interval is owned by `dispose`.
 * - Nothing here opens nested UI while the view is up. The reset confirmation
 *   (REQ-012) is a state of this component, drawn in its own rows — not a
 *   second `ctx.ui.custom()`, whose promise never resolves without
 *   `{ overlay: true }`.
 *
 * The component is Pi-free: it takes callbacks for redraw and close, so a test
 * can drive `render`/`handleInput` with no terminal.
 */

import { Key, matchesKey } from "@earendil-works/pi-tui";
import type { SeatOAuthCredential, SeatStore } from "../store/schema.ts";
import type { StoreSchedule } from "../store/scheduler.ts";
import { decodeStore } from "../store/storage.ts";
import { redactTokenText } from "../store/redact.ts";
import { cellClip, stripAnsi, visibleCellWidth } from "../usage/cells.ts";
import { ANTIGRAVITY, type AgyLocator, type AgyRunner } from "../usage/agy.ts";
import {
	UsageReportRows,
	collectUsage,
	usageSections,
	type UsageAccount,
	type UsageCollectDeps,
	type UsageSection,
} from "../usage/report.ts";
import {
	BOLD,
	CYAN,
	DIM,
	YELLOW,
	SPINNER_FRAMES,
	SPINNER_INTERVAL_MS,
	emitLine,
	type RenderOptions,
	type Segment,
} from "../usage/render.ts";
import { findResetOffer, redeemReset, resetCredential, type ResetOffer, type ResetRequestOptions } from "../usage/resets.ts";
import { DEFAULT_KEYWORD, describeUseResult, runMutation, useSelection } from "./commands.ts";

/**
 * How often a loaded view re-measures its "resets in …" countdowns. They are
 * minute-grained, so this only has to be well under a minute; the spinner's
 * 80ms would be burning frames to redraw an unchanged screen.
 */
export const IDLE_TICK_MS = 20_000;

export const VIEW_TITLE = "seat usage";
export const VIEW_LEGEND = "↑↓ select · enter switch · x reset · r refresh · esc/q close";
export const LOADING_TEXT = "loading usage…";
/** Under the Antigravity header while the rest of the view is already usable. */
export const AGY_LOADING_TEXT = "reading agy usage…";
export const RESET_CHECKING_TEXT = "checking resets…";
export const RESET_REDEEMING_TEXT = "using reset…";
export const RESET_CONFIRM_TITLE = "Use this reset? It cannot be undone.";
export const RESET_CONFIRM_LEGEND = "y use reset · n/esc keep it";
/** The agy row is read-only (REQ-016): seat neither stores nor switches that login. */
export const AGY_NO_SWITCH_TEXT = "Antigravity follows agy's own login — switch accounts in agy";
export const AGY_NO_RESETS_TEXT = "Antigravity has no banked resets";

/**
 * The reset flow for one account (REQ-012). `confirm` holds the credential the
 * offer was found with, so the redeem rides the same grant the user saw.
 */
type ResetFlow =
	| { phase: "checking"; account: UsageAccount }
	| { phase: "confirm"; account: UsageAccount; offer: ResetOffer; credential: SeatOAuthCredential; secrets: string[] }
	| { phase: "redeeming"; account: UsageAccount; offer: ResetOffer };

/**
 * Columns reserved on the left of every account row for the selection marker.
 * Taken from EVERY account, not just the selected one — a gutter that only the
 * selected block pays for makes the meters jump sideways under the cursor.
 */
export const GUTTER_CELLS = 2;
export const MARK_SELECTED = "▌ ";
export const MARK_PLAIN = "  ";

export interface UsageViewDeps extends Omit<UsageCollectDeps, "store" | "agy" | "signal"> {
	/** Called on every load, so the view picks up an agy installed after Pi started. */
	agy?: AgyLocator;
	/** The extension's store schedule: the view runs while requests resolve auth (DEC-013). */
	schedule: StoreSchedule;
	color?: boolean;
	now?: () => Date;
	timeZone?: string;
	/** Idempotency key for a redeem; random per attempt in production. */
	resetRequestId?: () => string;
	/** Injectable so tests can drive the spinner without real time. */
	setInterval?: (fn: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
}

export interface UsageViewParts {
	title: string;
	body: string[];
	status?: string;
	/** The legend, or the reset flow while it is open. */
	tail: string[];
	selected?: { start: number; end: number };
}

export interface UsageViewHooks {
	/** Ask the host to re-render (tui.requestRender). */
	onChange(): void;
	/** Close the view (done()). */
	onClose(): void;
}

/** Stable identity of an account across a reload, so `r` does not throw the
 * cursor back to the top. */
function accountKey(account: UsageAccount): string {
	return `${account.provider}\u0000${account.kind}\u0000${account.label ?? ""}`;
}

/**
 * Where the cursor lands after a reload: on the same account when it is still
 * there, otherwise clamped into the new list so it always points at something.
 */
function restoreCursor(accounts: readonly UsageAccount[], previous: UsageAccount | undefined, current: number): number {
	if (accounts.length === 0) return 0;
	if (previous !== undefined) {
		const key = accountKey(previous);
		const found = accounts.findIndex((account) => accountKey(account) === key);
		if (found >= 0) return found;
	}
	return Math.min(Math.max(0, current), accounts.length - 1);
}

export class UsageView {
	private accounts: UsageAccount[] = [];
	private sections: UsageSection[] = [];
	private store: SeatStore | undefined;
	private loading = true;
	private selected = 0;
	/** Feedback for the last switch, including AC-016's pin notice. Sticky: it
	 * survives navigation so it can still be read after the cursor moves. */
	private status: string | undefined;
	private error: string | undefined;
	private reset: ResetFlow | undefined;
	/** Bumped when a flow starts or is cancelled, so a late lookup cannot reopen it. */
	private resetGeneration = 0;
	private frame = 0;
	private timer: unknown;
	private disposed = false;
	private generation = 0;
	/** This load's agy, shared by the section headers and the walk so they cannot disagree. */
	private agy: AgyRunner | undefined;
	/** The agy row is still out after the store providers' accounts are in. */
	private agyPending = false;
	/** `r` was pressed on the agy row and the cursor has not been moved since. */
	private returnToAgy = false;
	/** Aborted by the next load or by closing: kills an agy nobody will read. */
	private abort: AbortController | undefined;
	private cachedWidth: number | undefined;
	private cachedLines: string[] | undefined;

	constructor(
		private readonly deps: UsageViewDeps,
		private readonly hooks: UsageViewHooks,
	) {}

	/** Begin the first fetch and start the spinner. */
	start(): void {
		void this.load();
	}

	/**
	 * One timer at a time: the spinner while fetching, a slow countdown tick
	 * once the meters are up. Leaving the 80ms interval running after the fetch
	 * wakes the process 12 times a second to decide it has nothing to do.
	 */
	private retime(): void {
		const set = this.deps.setInterval ?? ((fn, ms) => setInterval(fn, ms));
		this.clearTimer();
		if (this.disposed) return;
		this.timer = this.busy
			? set(() => {
					if (this.disposed || !this.busy) return;
					this.frame += 1;
					this.changed();
				}, SPINNER_INTERVAL_MS)
			: set(() => {
					// Nothing fetched: only the clock moved, and the countdowns are
					// computed at render time from it.
					if (this.disposed || this.busy) return;
					this.changed();
				}, IDLE_TICK_MS);
	}

	private get busy(): boolean {
		return this.loading || this.agyPending;
	}

	private clearTimer(): void {
		const clear = this.deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
		if (this.timer !== undefined) clear(this.timer);
		this.timer = undefined;
	}

	/** Re-fetch. Credential refresh happens inside collectUsage, on the REQ-005
	 * locked single-flight path — the view never touches a token itself. */
	private async load(status?: string): Promise<void> {
		const generation = (this.generation += 1);
		const previous = this.accounts[this.selected];
		this.abort?.abort();
		const abort = (this.abort = new AbortController());
		this.agy = this.deps.agy?.();
		this.agyPending = this.agy !== undefined;
		this.returnToAgy = previous?.provider === ANTIGRAVITY;
		this.loading = true;
		this.error = undefined;
		this.accounts = [];
		this.sections = [];
		this.status = status;
		this.retime();
		try {
			// Read once, so the section headers and the bars describe the same store.
			this.store = await this.deps.schedule(() => this.deps.backend.read((current) => decodeStore(current)));
			if (this.disposed || generation !== this.generation) return;
			// Sections are pure over that snapshot, so the headers are on screen from
			// the first frame instead of arriving with the slowest account.
			this.sections = this.sectionsFor(this.store);
			const { agy: _locator, ...deps } = this.deps;
			const accounts = await collectUsage(
				{ ...deps, store: this.store, signal: abort.signal, ...(this.agy !== undefined ? { agy: this.agy } : {}) },
				(account) => {
					// A reload started (or the view closed) while this fetch was in
					// flight: its accounts belong to a screen nobody is looking at.
					if (this.disposed || generation !== this.generation) return;
					this.accounts = [...this.accounts, account];
					if (account.provider === ANTIGRAVITY) this.agyArrived();
					this.changed();
				},
				() => {
					if (this.disposed || generation !== this.generation) return;
					this.ready(previous);
				},
			);
			if (this.disposed || generation !== this.generation) return;
			this.accounts = accounts;
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			// The walk gave up before agy's slot: nobody will read agy's answer.
			abort.abort();
			this.error = error instanceof Error ? error.message : String(error);
		}
		// Placed after the catch, not on the success path: a walk that throws
		// part-way (a foreign auth.json that is not a regular file is one real
		// case) leaves the streamed accounts in place, and a cursor left pointing
		// past them shows no marker and makes enter a silent no-op.
		this.agyPending = false;
		if (this.loading) this.ready(previous);
		else {
			this.retime();
			this.changed();
		}
	}

	/** The store providers' accounts are in: the keyboard is live, though agy may still be running. */
	private ready(previous: UsageAccount | undefined): void {
		this.selected = restoreCursor(this.accounts, previous, this.selected);
		this.loading = false;
		this.retime();
		this.changed();
	}

	/** `r` on the agy row put the cursor on the last store row; give it back unless the user moved it. */
	private agyArrived(): void {
		this.agyPending = false;
		if (this.returnToAgy) this.selected = this.accounts.length - 1;
		this.returnToAgy = false;
		this.retime();
	}

	handleInput(data: string): void {
		// An open reset flow owns the keyboard, close keys included: esc on a
		// confirmation means "keep my reset", not "close the whole view".
		if (this.reset !== undefined) {
			this.handleResetInput(data);
			return;
		}
		if (isCloseKey(data)) {
			this.hooks.onClose();
			return;
		}
		if (this.loading) return; // nothing stable to move over or switch to yet
		if (data === "r") void this.load();
		else if (isResetKey(data)) void this.startReset();
		else if (isUpKey(data)) this.move(-1);
		else if (isDownKey(data)) this.move(1);
		else if (isEnterKey(data)) void this.applySelection();
	}

	private handleResetInput(data: string): void {
		const flow = this.reset;
		if (flow === undefined || flow.phase === "redeeming") return; // a sent redeem cannot be called back
		if (flow.phase === "confirm" && isConfirmKey(data)) {
			void this.redeem(flow);
			return;
		}
		if (isCloseKey(data) || matchesKey(data, "n")) {
			this.resetGeneration += 1;
			this.reset = undefined;
			this.changed();
		}
	}

	/**
	 * `x`: look up the reset the highlighted account would use, then ask.
	 *
	 * The lookup is fresh rather than read off the meters: the count on screen
	 * may be minutes old, and the confirmation has to name the exact credit or
	 * grant the redeem will send.
	 */
	private async startReset(): Promise<void> {
		const account = this.accounts[this.selected];
		if (account === undefined) return;
		if (account.provider === ANTIGRAVITY) {
			this.status = `${account.name}: ${AGY_NO_RESETS_TEXT}`;
			this.changed();
			return;
		}
		const generation = (this.resetGeneration += 1);
		this.reset = { phase: "checking", account };
		this.status = undefined;
		this.changed();
		let secrets: string[] = [];
		let next: ResetFlow | undefined;
		let status: string | undefined;
		try {
			const access = await resetCredential(this.deps, account);
			if (!access.ok) {
				status = `${account.name}: ${access.message}`;
			} else {
				secrets = access.secrets;
				const lookup = await findResetOffer(account.provider, access.credential, this.deps.fetchOptions ?? {});
				if (lookup.kind === "none") status = `${account.name}: ${lookup.message}`;
				else next = { phase: "confirm", account, offer: lookup.offer, credential: access.credential, secrets };
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			status = `${account.name}: could not check resets: ${redactTokenText(message, secrets)}`;
		}
		if (this.disposed || generation !== this.resetGeneration) return;
		this.reset = next;
		this.status = status;
		this.changed();
	}

	/** `y` on the confirmation. A used reset changes the limits, so the meters are refetched. */
	private async redeem(flow: Extract<ResetFlow, { phase: "confirm" }>): Promise<void> {
		this.reset = { phase: "redeeming", account: flow.account, offer: flow.offer };
		this.changed();
		const options: ResetRequestOptions = {
			...this.deps.fetchOptions,
			...(this.deps.resetRequestId !== undefined ? { requestId: this.deps.resetRequestId } : {}),
		};
		const outcome = await redeemReset(flow.credential, flow.offer, flow.secrets, options);
		if (this.disposed) return;
		this.reset = undefined;
		const status = `${flow.account.name}: ${outcome.message}`;
		if (outcome.used) {
			void this.load(status);
			return;
		}
		this.status = status;
		this.changed();
	}

	/** Clamped, not wrapping — matching Pi's own SelectList. */
	private move(delta: number): void {
		if (this.accounts.length === 0) return;
		const next = Math.min(this.accounts.length - 1, Math.max(0, this.selected + delta));
		if (next === this.selected) return;
		this.selected = next;
		this.returnToAgy = false;
		this.changed();
	}

	/**
	 * Enter: make the highlighted account this provider's default. The built-in
	 * row maps to `use <provider>:default`, which clears the default and hands
	 * the provider back to Pi's own login.
	 *
	 * Usage is deliberately NOT refetched. Liveness is derived from the store
	 * (`isLive`), so re-reading the store is enough to move the dot; refetching
	 * would spend a full round of network requests to redraw one glyph.
	 */
	private async applySelection(): Promise<void> {
		const account = this.accounts[this.selected];
		if (account === undefined) return;
		if (account.provider === ANTIGRAVITY) {
			this.status = `${account.name}: ${AGY_NO_SWITCH_TEXT}`;
			this.changed();
			return;
		}
		const name = account.kind === "builtin" ? DEFAULT_KEYWORD : account.label;
		if (name === undefined) return;
		try {
			const { result, store } = await this.deps.schedule(() => ({
				result: runMutation(this.deps.backend, (current) => useSelection(current, `${account.provider}:${name}`)),
				store: this.deps.backend.read((current) => decodeStore(current)),
			}));
			if (this.disposed) return;
			this.store = store;
			this.sections = this.sectionsFor(this.store);
			this.status = describeUseResult(result, this.deps.pins);
		} catch (error) {
			if (this.disposed) return;
			this.status = `seat: ${error instanceof Error ? error.message : String(error)}`;
		}
		// The walk order is left alone on purpose: re-sorting would slide the block
		// out from under the cursor the instant it was chosen. It settles on the
		// next refresh or reopen.
		this.changed();
	}

	render(width: number): string[] {
		if (this.cachedLines !== undefined && this.cachedWidth === width) return this.cachedLines;
		const budget = Math.max(0, width);
		// Backstop, not the guard: rows are already clipped on the way out, so a
		// row measuring over budget here means a bug upstream. Reported as a
		// plain clip rather than a crashed session.
		const lines = this.buildRows(width).map((line) =>
			visibleCellWidth(line) > budget ? cellClip(stripAnsi(line), budget) : line,
		);
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	/**
	 * Raw row construction. Exposed for the render probe: probing only the
	 * guarded output would let the backstop hide the overflow the probe exists
	 * to find.
	 */
	buildRows(width: number): string[] {
		const { title, body, status, tail } = this.parts(width);
		return [title, ...body, ...(status !== undefined ? ["", status] : []), "", ...tail];
	}

	/**
	 * The rows split by role, for a host that scrolls `body` and pins the rest
	 * (the overlay, usage-overlay.ts). `selected` is the half-open row range of
	 * the highlighted account in `body`, its section header included, so a
	 * scroll that reveals it also shows which provider it belongs to.
	 */
	parts(width: number): UsageViewParts {
		const options = this.renderOptions();
		const row = (segments: readonly Segment[]): string => emitLine(segments, Math.max(0, width - 1), options.color);

		const body: string[] = [];
		if (this.loading) {
			const spinner = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? "";
			body.push("", row([[`${spinner} ${LOADING_TEXT}`, DIM]]));
		}
		if (this.error !== undefined) {
			body.push("", row([[`seat: ${this.error}`, DIM]]));
		}
		// REQ-010's default/pin state lives in each provider's section header now,
		// directly above the accounts that selection governs.
		const rows = new UsageReportRows(this.sections, width, options, {
			cells: GUTTER_CELLS,
			marker: (index) => (index === this.selected ? [MARK_SELECTED, CYAN] : [MARK_PLAIN, undefined]),
		});
		let selected: { start: number; end: number } | undefined;
		for (const [index, account] of this.accounts.entries()) {
			const start = body.length;
			body.push(...rows.account(account));
			if (index === this.selected) selected = { start, end: body.length };
		}
		body.push(...rows.rest());
		// Only once the top spinner is gone; before that it already says "loading".
		if (this.agyPending && !this.loading) {
			const spinner = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length] ?? "";
			body.push(row([[`${" ".repeat(GUTTER_CELLS)}${spinner} ${AGY_LOADING_TEXT}`, DIM]]));
		}

		return {
			title: row([[VIEW_TITLE, BOLD]]),
			body,
			// Undimmed on purpose: in a pinned session this line is the only signal
			// that Enter did anything, because the live dot cannot move.
			...(this.status !== undefined ? { status: row([[this.status, undefined]]) } : {}),
			// The reset flow takes the legend's place: it owns the keyboard, so its
			// keys are the ones to show, and they must never scroll out of sight.
			tail: this.reset !== undefined ? this.resetRows(this.reset, row, options) : [row([[VIEW_LEGEND, DIM]])],
			...(selected !== undefined ? { selected } : {}),
		};
	}

	/** Arrows move the cursor (rather than doing nothing) only in this state. */
	get navigable(): boolean {
		return !this.loading && this.reset === undefined;
	}

	/** The open reset flow's phase; the overlay holds back `y` when it cannot show the whole confirmation. */
	get resetPhase(): ResetFlow["phase"] | undefined {
		return this.reset?.phase;
	}

	get selectedIndex(): number {
		return this.selected;
	}

	get accountCount(): number {
		return this.accounts.length;
	}

	get color(): boolean {
		return this.deps.color ?? true;
	}

	private resetRows(flow: ResetFlow, row: (segments: readonly Segment[]) => string, options: RenderOptions): string[] {
		const title = row([[`reset · ${flow.account.name} (${flow.account.provider})`, BOLD]]);
		if (flow.phase === "checking") return [title, row([[`  ${RESET_CHECKING_TEXT}`, DIM]])];
		const { offer } = flow;
		// One fact per row: every row is clipped to one line, so a deadline or the
		// keys sharing a row with long text would vanish on a narrow terminal.
		const lines = [title, row([[`  ${offer.title}`, undefined]])];
		const facts = [
			...(offer.expiresAt !== null ? [`use by ${formatExpiry(offer.expiresAt, options)}`] : []),
			...(offer.refills.length > 0 ? [`refills ${offer.refills.join(", ")}`] : []),
			`${offer.remaining} left`,
		];
		for (const fact of facts) lines.push(row([[`  ${fact}`, DIM]]));
		if (offer.caveat !== undefined) lines.push(row([[`  ${offer.caveat}`, YELLOW]]));
		if (flow.phase === "redeeming") lines.push(row([[`  ${RESET_REDEEMING_TEXT}`, DIM]]));
		else lines.push(row([[`  ${RESET_CONFIRM_TITLE}`, BOLD]]), row([[`  ${RESET_CONFIRM_LEGEND}`, DIM]]));
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.abort?.abort();
		this.clearTimer();
	}

	private changed(): void {
		if (this.disposed) return;
		this.invalidate();
		this.hooks.onChange();
	}

	private sectionsFor(store: SeatStore): UsageSection[] {
		return usageSections(store, this.deps.pins, this.agy);
	}

	private renderOptions(): RenderOptions {
		return {
			color: this.deps.color ?? true,
			now: this.deps.now ?? (() => new Date()),
			...(this.deps.timeZone !== undefined ? { timeZone: this.deps.timeZone } : {}),
		};
	}
}

/*
 * Key recognition goes through pi-tui's matchesKey, never through literal
 * comparison against escape sequences.
 *
 * Pi negotiates the Kitty keyboard protocol at startup with flags 1|2|4
 * (see pi-tui's Terminal.queryAndEnableKittyProtocol). On a terminal that
 * accepts it — Kitty, Ghostty, WezTerm — esc arrives as `esc [ 27 u` and enter
 * as `esc [ 13 u`, not as `\x1b` and `\r`. tmux does not negotiate it, so the
 * TUI smoke passes either way and cannot catch this class of bug on its own.
 * matchesKey covers legacy, application-cursor, modifyOtherKeys and CSI-u in
 * one place; it also knows that under Kitty a bare `\n` is shift+enter, not
 * enter.
 */

/** esc or q closes (AC-018). */
export function isCloseKey(data: string): boolean {
	return matchesKey(data, Key.escape) || matchesKey(data, "q") || matchesKey(data, "shift+q");
}

export function isUpKey(data: string): boolean {
	return matchesKey(data, Key.up) || matchesKey(data, "k");
}

export function isDownKey(data: string): boolean {
	return matchesKey(data, Key.down) || matchesKey(data, "j");
}

/** Aliases only: a Mac laptop keyboard has no PgUp/PgDn (usage-overlay.ts). */
export function isPageUpKey(data: string): boolean {
	return matchesKey(data, Key.pageUp);
}

export function isPageDownKey(data: string): boolean {
	return matchesKey(data, Key.pageDown);
}

export function isEnterKey(data: string): boolean {
	return matchesKey(data, Key.enter);
}

/** `y` on a reset confirmation spends the reset. */
export function isConfirmKey(data: string): boolean {
	return matchesKey(data, "y");
}

/** `x` opens the reset flow; `r` is taken by refresh. */
export function isResetKey(data: string): boolean {
	return matchesKey(data, "x");
}

/**
 * "Nov 30 17:36" in the view's zone — a reset's deadline, not a countdown.
 * Assembled from parts because ICU's own pattern varies ("Nov 30 at 17:36").
 */
function formatExpiry(date: Date, options: RenderOptions): string {
	const parts = new Intl.DateTimeFormat("en-US", {
		...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(date);
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	return `${get("month")} ${get("day")} ${get("hour")}:${get("minute")}`;
}
