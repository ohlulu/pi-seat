/**
 * The usage view as a floating, scrollable window (REQ-010, DEC-007).
 *
 * pi-tui draws an overlay at whatever height its component returns and does
 * not scroll it: `maxHeight` slices rows off the bottom, border first. So this
 * component bounds itself to the terminal and scrolls its own body. The view's
 * footer (status, legend, an open reset flow) is pinned inside the frame,
 * because the legend and the reset keys must stay visible however far the
 * body is scrolled.
 *
 * Scroll keys are the arrows: ↑/↓ first reveal what the window hides of the
 * selected account, then move the cursor, and past the first or last account
 * they reveal the rows above or below it. A Mac laptop keyboard has no
 * PgUp/PgDn, so those are aliases only, as is the mouse wheel, which only
 * fullscreen mode delivers. Both can scroll the cursor out of sight; then the
 * next arrow, enter or `x` only brings it back, so no key acts on an account
 * the user cannot see.
 *
 * A reset confirmation is irreversible and must name what it spends (REQ-012),
 * so when the terminal is too short to show all of it, `y` is held back and
 * the footer says why.
 *
 * Pi-free like the view itself: it takes the terminal's row count as a
 * function, so a test can drive it at any size.
 */

import { cellClip, stripAnsi, visibleCellWidth } from "../usage/cells.ts";
import { BOLD, CYAN, DIM, RESET, YELLOW } from "../usage/render.ts";
import {
	isConfirmKey,
	isDownKey,
	isEnterKey,
	isPageDownKey,
	isPageUpKey,
	isResetKey,
	isUpKey,
	type UsageView,
	type UsageViewParts,
} from "./usage-view.ts";

/** Wide enough for the richest meter tier plus the cursor gutter, with room to spare. */
export const OVERLAY_WIDTH = 76;
/** Rows kept free above and below the frame, so it reads as floating. */
export const OVERLAY_MARGIN = 1;
/** Below this the frame and padding would leave no room for content. */
const MIN_FRAMED_WIDTH = 8;

export const MORE_ABOVE = (rows: number): string => `▲ ${rows} more · ↑`;
export const MORE_BELOW = (rows: number): string => `▼ ${rows} more · ↓`;
export const RESET_TOO_SHORT_TEXT = "too short to confirm here · enlarge the window, or esc to keep it";

/** The pi-tui overlay options this component is drawn with. */
export const OVERLAY_OPTIONS = { anchor: "center", width: OVERLAY_WIDTH, margin: OVERLAY_MARGIN } as const;

interface Layout {
	parts: UsageViewParts;
	/** Footer rows that fit, last ones first. */
	pinned: string[];
	/** An open reset confirmation does not fit, so `y` is held back. */
	confirmBlocked: boolean;
	indicatorRows: number;
	height: number;
	total: number;
}

/** The offset that shows `start..end`, or its top when it is taller than the window. */
export function revealRange(offset: number, height: number, start: number, end: number): number {
	if (end - start >= height || start < offset) return start;
	if (end > offset + height) return end - height;
	return offset;
}

/**
 * Where an arrow scrolls instead of moving the cursor, or undefined to move it.
 * `start..end` is the cursor's rows, widened to the body's edge when the cursor
 * cannot move further that way.
 */
export function arrowOffset(v: { offset: number; height: number; start: number; end: number }, delta: -1 | 1): number | undefined {
	if (delta > 0) return v.end > v.offset + v.height ? v.offset + 1 : undefined;
	return v.start < v.offset ? v.offset - 1 : undefined;
}

export class UsageOverlay {
	private offset = 0;
	private followed = -1;
	/** Width of the last render: input arrives between renders, often several keys per frame. */
	private width = OVERLAY_WIDTH;

	constructor(
		private readonly view: UsageView,
		private readonly terminalRows: () => number,
	) {}

	/**
	 * Measure the body against the terminal and move the window onto the cursor
	 * if the cursor moved. Run on every input as well as every render, because
	 * Pi renders on a later tick and keys can arrive faster than frames.
	 */
	private layout(width: number): Layout {
		const maxRows = Math.max(1, this.terminalRows() - 2 * OVERLAY_MARGIN);
		const raw = this.view.parts(Math.max(1, width - 4));
		// The view separates its first block from its own title with a blank row;
		// under the frame's titled border that row is just a gap.
		const lead = raw.body[0] === "" ? 1 : 0;
		const parts: UsageViewParts = {
			...raw,
			body: raw.body.slice(lead),
			...(raw.selected !== undefined
				? { selected: { start: Math.max(0, raw.selected.start - lead), end: raw.selected.end - lead } }
				: {}),
		};
		// Footer first: it is never scrolled, so the body gets what is left. An
		// open reset flow owns the keyboard, so it may take the whole window. On a
		// terminal too short for all of it, its last rows win: the legend, or the
		// reset flow's keys; a confirmation that cannot show what it spends gives
		// way to a notice instead.
		const footer = [...(parts.status !== undefined ? [parts.status] : []), ...parts.tail];
		const phase = this.view.resetPhase;
		const minBody = phase === undefined ? 1 : 0;
		const room = Math.max(0, maxRows - 3); // top border, rule, bottom border
		const confirmBlocked = phase === "confirm" && footer.length > room;
		const pinned = confirmBlocked
			? [parts.tail[0] ?? "", this.paint(RESET_TOO_SHORT_TEXT, YELLOW)].slice(Math.max(0, 2 - room))
			: footer.slice(Math.max(0, footer.length - Math.max(0, room - minBody)));
		const budget = Math.max(minBody, room - pinned.length);
		const total = parts.body.length;
		const scrolls = total > budget;
		const indicatorRows = scrolls && budget > 2 ? 2 : 0;
		const height = scrolls ? budget - indicatorRows : total;

		// Follow the cursor when it moved; leave a wheel or PgDn scroll alone. A
		// reload empties the body before the accounts stream back, so a selection
		// that vanished is followed afresh when it returns, at whatever index.
		if (parts.selected === undefined) this.followed = -1;
		else if (this.view.selectedIndex !== this.followed) {
			this.offset = revealRange(this.offset, height, parts.selected.start, parts.selected.end);
			this.followed = this.view.selectedIndex;
		}
		this.offset = Math.max(0, Math.min(this.offset, total - height));
		return { parts, pinned, confirmBlocked, indicatorRows, height, total };
	}

	private paint(text: string, code: string): string {
		return this.view.color ? `${code}${text}${RESET}` : text;
	}

	render(width: number): string[] {
		this.width = width;
		if (width < MIN_FRAMED_WIDTH) {
			return this.view.render(width).slice(0, Math.max(1, this.terminalRows() - 2 * OVERLAY_MARGIN));
		}
		const inner = width - 4;
		const { parts, pinned, indicatorRows, height } = this.layout(width);
		const paint = (text: string, code: string): string => this.paint(text, code);
		const fit = (line: string): string => {
			const clipped = visibleCellWidth(line) > inner ? cellClip(stripAnsi(line), inner) : line;
			return clipped + " ".repeat(Math.max(0, inner - visibleCellWidth(clipped)));
		};

		const body = parts.body;
		const visible = body.slice(this.offset, this.offset + height);
		const below = body.length - this.offset - height;
		const rows =
			indicatorRows === 0
				? visible
				: [
						this.offset > 0 ? paint(MORE_ABOVE(this.offset), DIM) : "",
						...visible,
						below > 0 ? paint(MORE_BELOW(below), DIM) : "",
					];

		const border = (text: string): string => paint(text, CYAN);
		const side = border("│");
		const titleText = stripAnsi(parts.title).trim();
		const title = titleText.length > 0 && visibleCellWidth(titleText) <= width - 6 ? titleText : "";
		const top = title
			? border("┌─") + paint(` ${title} `, BOLD) + border(`${"─".repeat(width - 5 - visibleCellWidth(title))}┐`)
			: border(`┌${"─".repeat(width - 2)}┐`);
		return [
			top,
			...rows.map((line) => `${side} ${fit(line)} ${side}`),
			border(`├${"─".repeat(width - 2)}┤`),
			...pinned.map((line) => `${side} ${fit(line)} ${side}`),
			border(`└${"─".repeat(width - 2)}┘`),
		];
	}

	handleInput(data: string): void {
		const now = this.layout(this.width);
		if (now.confirmBlocked && isConfirmKey(data)) return;
		const up = isUpKey(data);
		const arrow = up || isDownKey(data);
		const selected = now.parts.selected;
		if (
			this.view.navigable &&
			selected !== undefined &&
			(arrow || isEnterKey(data) || isResetKey(data)) &&
			(selected.end <= this.offset || selected.start >= this.offset + now.height)
		) {
			this.offset = revealRange(this.offset, now.height, selected.start, selected.end);
			return;
		}
		if (arrow) {
			const delta = up ? -1 : 1;
			if (!this.view.navigable) {
				this.scrollBy(now, delta);
				return;
			}
			const index = this.view.selectedIndex;
			// At the first or last account the cursor cannot move, so the arrow
			// reveals the rest of the body on that side instead.
			const start = index === 0 ? 0 : (selected?.start ?? 0);
			const end = index === this.view.accountCount - 1 ? now.total : (selected?.end ?? now.total);
			const next = arrowOffset({ offset: this.offset, height: now.height, start, end }, delta);
			if (next !== undefined) {
				this.offset = next;
				return;
			}
		} else if (isPageUpKey(data) || isPageDownKey(data)) {
			this.scrollBy(now, (isPageUpKey(data) ? -1 : 1) * Math.max(1, now.height - 1));
			return;
		}
		this.view.handleInput(data);
		this.layout(this.width);
	}

	/** Fullscreen mode only: regular mode leaves the mouse to the terminal. */
	handleMouse(event: { type: string; wheelDelta?: number }): { handled: true } | undefined {
		if (event.type !== "wheel" || event.wheelDelta === undefined || event.wheelDelta === 0) return undefined;
		this.scrollBy(this.layout(this.width), event.wheelDelta);
		return { handled: true };
	}

	private scrollBy(now: Layout, rows: number): void {
		this.offset = Math.max(0, Math.min(this.offset + rows, now.total - now.height));
	}
}
