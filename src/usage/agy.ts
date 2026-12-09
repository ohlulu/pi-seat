/**
 * Antigravity quota through the official `agy` CLI (REQ-016, DEC-018). Pi-free,
 * like fetch.ts and spend.ts.
 *
 * The only data source is `agy usage --json`, run as the user's own signed-in
 * CLI. Seat never reads agy's OAuth tokens and never calls Google's internal
 * endpoints itself: reusing agy's credentials in another tool breaks the
 * Antigravity terms, and that path was removed upstream from OpenUsage for that
 * reason. The command costs no model turn (`num_turns: 0`, all token counts 0).
 *
 * Bucket ids, the minimum version and the two stderr signatures follow
 * OpenUsage's `AntigravityCLI` / `AntigravityUsageMapper` (MIT, see NOTICE).
 */

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { redactTokenText } from "../store/redact.ts";
import { LABEL_W, type Layout } from "./layout.ts";
import { SESSION_PERIOD_MS, WEEK_PERIOD_MS } from "./pace.ts";
import { meterLine, parseResetDate, type RenderOptions } from "./render.ts";

/** The usage section's id. Not a store provider: seat holds no Antigravity credential. */
export const ANTIGRAVITY = "antigravity";

/** `agy usage` first shipped in 1.5.22; older builds reject the subcommand. */
export const AGY_MIN_VERSION = "1.5.22";
/** A cold `agy usage` took 2.25s on agy 1.5.25; OpenUsage allows 30s. */
export const AGY_TIMEOUT_MS = 30_000;
/** Far above a real reply (~2 KB); a guard against a runaway child, not a limit. */
const AGY_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** agy's own messages for the two states the user can act on. */
const SIGNED_OUT_MARKER = "Please sign in to view account usage";
const OUTDATED_MARKER = 'unexpected argument "usage"';

/**
 * The buckets seat renders, in display order. An id not listed here is kept in
 * `--json` but not drawn: its window and meaning are not known.
 */
export const AGY_METERS = [
	{ id: "gemini-5h", window: "5h", label: "Gemini 5h", slim: "G 5h" },
	{ id: "gemini-weekly", window: "weekly", label: "Gemini weekly", slim: "G weekly" },
	{ id: "gemini-argon-wtu-weekly", window: "weekly", label: "Argon weekly", slim: "A weekly" },
	{ id: "3p-5h", window: "5h", label: "Claude 5h", slim: "C 5h" },
	{ id: "3p-weekly", window: "weekly", label: "Claude weekly", slim: "C weekly" },
] as const;

/** One known, enabled bucket, validated. */
export interface AgyMeter {
	id: string;
	label: string;
	slim: string;
	/** Share of the quota used, 0–100. */
	percent: number;
	/** `null` for agy's "never used" epoch. */
	resetsAt: Date | null;
	periodMs: number;
}

export interface AgyUsage {
	/** agy's own `command.data`, verbatim, for `--json`. */
	data: Record<string, unknown>;
	/** The known buckets in display order. */
	meters: AgyMeter[];
}

export type AgyResult =
	| { ok: true; usage: AgyUsage }
	/** `signedOut` is a state the user fixes in agy, not a failed read. */
	| { ok: false; signedOut: boolean; error: string };

/** One `agy usage` run. Never rejects. Aborting `signal` kills the run. */
export type AgyRunner = (signal?: AbortSignal) => Promise<AgyResult>;

/**
 * Finds agy at the moment usage is read, so a Pi session sees an agy installed
 * after it started, and a command that reads no usage never searches for one.
 */
export type AgyLocator = () => AgyRunner | undefined;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const UNEXPECTED_OUTPUT = "unexpected agy usage output";
const unexpected = (): AgyResult => ({ ok: false, signedOut: false, error: UNEXPECTED_OUTPUT });

/** A reset time, or `null` for agy's "never used" epoch. */
function agyResetDate(value: string): Date | null {
	const date = parseResetDate(value);
	return date !== null && date.getTime() > 0 ? date : null;
}

/**
 * Validate `agy usage --json` stdout. The whole reply is rejected on any known
 * bucket that is malformed, as OpenUsage does: a partly drawn block would look
 * like a complete one.
 */
export function parseAgyUsage(stdout: string): AgyResult {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return unexpected();
	}
	const root = asRecord(parsed);
	const command = asRecord(root?.["command"]);
	const data = asRecord(command?.["data"]);
	if (root?.["status"] !== "SUCCESS" || command?.["name"] !== "usage" || data === undefined || !Array.isArray(data["groups"])) {
		return unexpected();
	}
	const found = new Map<string, AgyMeter>();
	for (const group of data["groups"] as unknown[]) {
		const buckets = asRecord(group)?.["buckets"];
		if (!Array.isArray(buckets)) return unexpected();
		for (const raw of buckets as unknown[]) {
			const bucket = asRecord(raw);
			const id = bucket?.["id"];
			if (bucket === undefined || typeof id !== "string") return unexpected();
			const spec = AGY_METERS.find((m) => m.id === id);
			if (spec === undefined || bucket["disabled"] === true) continue;
			const remaining = bucket["remaining_fraction"];
			const reset = bucket["reset_time"];
			if (
				found.has(id) ||
				bucket["window"] !== spec.window ||
				typeof remaining !== "number" ||
				!(remaining >= 0 && remaining <= 1) ||
				(reset !== undefined && (typeof reset !== "string" || parseResetDate(reset) === null))
			) {
				return unexpected();
			}
			found.set(id, {
				id,
				label: spec.label,
				slim: spec.slim,
				percent: (1 - remaining) * 100,
				resetsAt: typeof reset === "string" ? agyResetDate(reset) : null,
				periodMs: spec.window === "5h" ? SESSION_PERIOD_MS : WEEK_PERIOD_MS,
			});
		}
	}
	const meters = AGY_METERS.flatMap((spec) => found.get(spec.id) ?? []);
	if (meters.length === 0) return { ok: false, signedOut: false, error: "agy reported no known quota buckets" };
	return { ok: true, usage: { data, meters } };
}

export interface AgyExit {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
	overflow?: boolean;
}

function formatTimeout(ms: number): string {
	return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

/** Escape sequences first, so no `[31m` residue is left once ESC itself is dropped. */
const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_]?)/g;
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/g;

/** agy's stderr reaches the terminal inside seat's own rows; it must not be able to move the cursor or recolour them. */
function printable(text: string): string {
	return text.replace(ESCAPE_SEQUENCE, "").replace(CONTROL_CHAR, "");
}

/** Turn a finished `agy usage --json` run into a result. */
export function classifyAgyRun(run: AgyExit, timeoutMs: number = AGY_TIMEOUT_MS): AgyResult {
	if (run.timedOut) return { ok: false, signedOut: false, error: `agy usage timed out after ${formatTimeout(timeoutMs)}` };
	if (run.overflow) return unexpected();
	if (run.code === 0) return parseAgyUsage(run.stdout);
	// agy's signed-out exit is 1; the message under any other code is something else failing.
	if (run.code === 1 && run.stderr.includes(SIGNED_OUT_MARKER)) return { ok: false, signedOut: true, error: "run agy to sign in" };
	if (run.stderr.includes(OUTDATED_MARKER)) return { ok: false, signedOut: false, error: `needs agy ${AGY_MIN_VERSION} or later` };
	const first = run.stderr
		.split("\n")
		.map((line) => printable(line).trim())
		.find((line) => line.length > 0);
	const detail = first === undefined ? "" : `: ${redactTokenText(first.replace(/^Error:\s*/, "")).slice(0, 200)}`;
	return { ok: false, signedOut: false, error: `agy usage exited with code ${run.code ?? "?"}${detail}` };
}

export interface AgyRunOptions {
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
	signal?: AbortSignal;
}

const CANCELLED: AgyResult = { ok: false, signedOut: false, error: "agy usage cancelled" };

/**
 * SIGKILL the child's whole process group. A wrapper script that does not
 * `exec` agy leaves agy holding the output pipes, so killing the wrapper alone
 * would end nothing.
 */
function killGroup(pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}

/** Spawn `<executable> usage --json` and classify the outcome. Never rejects. */
export function runAgyUsage(executable: string, options: AgyRunOptions = {}): Promise<AgyResult> {
	const timeoutMs = options.timeoutMs ?? AGY_TIMEOUT_MS;
	const signal = options.signal;
	return new Promise((resolve) => {
		if (signal?.aborted === true) {
			resolve(CANCELLED);
			return;
		}
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(executable, ["usage", "--json"], {
				// stdin closed: agy must never sit waiting for input under a usage view.
				stdio: ["ignore", "pipe", "pipe"],
				// Its own process group, so a timeout can kill everything it started.
				detached: true,
				// A usage read must not start an agy self-update.
				env: { ...(options.env ?? process.env), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
			});
		} catch (error) {
			resolve({ ok: false, signedOut: false, error: `could not run agy: ${error instanceof Error ? error.message : String(error)}` });
			return;
		}
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let size = 0;
		let settled = false;
		const finish = (result: AgyResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
			resolve(result);
		};
		// Timeout, overflow and cancel settle here, not on `close`: `close` waits
		// for every holder of the pipes, which a stuck grandchild may never release.
		const abandon = (result: AgyResult): void => {
			killGroup(child.pid);
			child.stdout?.destroy();
			child.stderr?.destroy();
			finish(result);
		};
		const cut = (exit: Pick<AgyExit, "timedOut" | "overflow">): void =>
			abandon(classifyAgyRun({ code: null, stdout: "", stderr: "", ...exit }, timeoutMs));
		const cancel = (): void => abandon(CANCELLED);
		const timer = setTimeout(() => cut({ timedOut: true }), timeoutMs);
		signal?.addEventListener("abort", cancel, { once: true });
		const collect = (sink: Buffer[]) => (chunk: Buffer) => {
			size += chunk.length;
			if (size > AGY_MAX_OUTPUT_BYTES) cut({ overflow: true });
			else sink.push(chunk);
		};
		child.stdout?.on("data", collect(stdout));
		child.stderr?.on("data", collect(stderr));
		child.on("error", (error: NodeJS.ErrnoException) => {
			finish({
				ok: false,
				signedOut: false,
				error: error.code === "ENOENT" ? `agy not found at ${executable}` : `could not run agy: ${error.message}`,
			});
		});
		child.on("close", (code) => {
			finish(
				classifyAgyRun(
					{ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") },
					timeoutMs,
				),
			);
		});
	});
}

function isExecutableFile(path: string): boolean {
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * The `agy` executable: the first one in an absolute PATH entry, else the
 * install locations OpenUsage probes. Relative PATH entries (`.`, `bin`) are
 * skipped on purpose, so the directory `seat` runs in cannot supply the agy it
 * spawns. The fallbacks matter when Pi was started with a minimal PATH, as a
 * GUI-launched terminal can be.
 */
export function locateAgy(env: Record<string, string | undefined>, home: string = homedir()): string | undefined {
	const dirs = (env["PATH"] ?? "").split(delimiter).filter((dir) => dir.length > 0 && isAbsolute(dir));
	const candidates = [
		...dirs.map((dir) => join(dir, "agy")),
		join(home, ".local", "bin", "agy"),
		"/opt/homebrew/bin/agy",
		"/usr/local/bin/agy",
	];
	return candidates.find(isExecutableFile);
}

const SEAT_AGY_OFF = new Set(["0", "off", "false", "no"]);

/**
 * The runner for this process, or `undefined` when there is no Antigravity
 * section to show. `SEAT_AGY=off` hides it; `SEAT_AGY=<absolute path>` names
 * the executable, which the smoke test uses to stand in a fake agy. A relative
 * path is ignored for the same reason relative PATH entries are.
 */
export function envAgyRunner(env: Record<string, string | undefined>): AgyRunner | undefined {
	const setting = env["SEAT_AGY"]?.trim() ?? "";
	if (SEAT_AGY_OFF.has(setting.toLowerCase())) return undefined;
	const executable = isAbsolute(setting) ? setting : locateAgy(env);
	if (executable === undefined) return undefined;
	return (signal) => runAgyUsage(executable, { env, ...(signal !== undefined ? { signal } : {}) });
}

// --- rendering ----------------------------------------------------------------

export function renderAgyUsage(layout: Layout, usage: AgyUsage, options: RenderOptions): string[] {
	return usage.meters.map((meter) =>
		meterLine(layout, layout.labelW >= LABEL_W ? meter.label : meter.slim, meter.percent, meter.resetsAt, options, meter.periodMs),
	);
}
