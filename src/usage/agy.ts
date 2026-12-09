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

export interface AgyBucket {
	id: string;
	name?: string;
	description?: string;
	window?: string;
	/** Share of the quota still available, 0–1. */
	remaining_fraction?: number;
	/** ISO 8601; the Unix epoch on a bucket that has not been used yet. */
	reset_time?: string;
	disabled?: boolean;
}

export interface AgyGroup {
	name?: string;
	description?: string;
	buckets: AgyBucket[];
}

/** `command.data` of `agy usage --json`, after validation. */
export interface AgyUsage {
	description?: string;
	groups: AgyGroup[];
}

export type AgyResult =
	| { ok: true; usage: AgyUsage }
	/** `signedOut` is a state the user fixes in agy, not a failed read. */
	| { ok: false; signedOut: boolean; error: string };

/** One `agy usage` run. Never rejects. */
export type AgyRunner = () => Promise<AgyResult>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const UNEXPECTED_OUTPUT = "unexpected agy usage output";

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
		return { ok: false, signedOut: false, error: UNEXPECTED_OUTPUT };
	}
	const root = asRecord(parsed);
	const command = asRecord(root?.["command"]);
	const data = asRecord(command?.["data"]);
	if (root?.["status"] !== "SUCCESS" || command?.["name"] !== "usage" || data === undefined || !Array.isArray(data["groups"])) {
		return { ok: false, signedOut: false, error: UNEXPECTED_OUTPUT };
	}
	const seen = new Set<string>();
	for (const group of data["groups"] as unknown[]) {
		const buckets = asRecord(group)?.["buckets"];
		if (!Array.isArray(buckets)) return { ok: false, signedOut: false, error: UNEXPECTED_OUTPUT };
		for (const raw of buckets as unknown[]) {
			const bucket = asRecord(raw);
			const id = bucket?.["id"];
			if (bucket === undefined || typeof id !== "string") return { ok: false, signedOut: false, error: UNEXPECTED_OUTPUT };
			const meter = AGY_METERS.find((m) => m.id === id);
			if (meter === undefined || bucket["disabled"] === true) continue;
			const remaining = bucket["remaining_fraction"];
			const reset = bucket["reset_time"];
			const valid =
				!seen.has(id) &&
				bucket["window"] === meter.window &&
				typeof remaining === "number" &&
				remaining >= 0 &&
				remaining <= 1 &&
				(reset === undefined || (typeof reset === "string" && parseResetDate(reset) !== null));
			if (!valid) return { ok: false, signedOut: false, error: UNEXPECTED_OUTPUT };
			seen.add(id);
		}
	}
	if (seen.size === 0) return { ok: false, signedOut: false, error: "agy reported no known quota buckets" };
	return { ok: true, usage: data as unknown as AgyUsage };
}

export interface AgyExit {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut?: boolean;
	overflow?: boolean;
}

/** Turn a finished `agy usage --json` run into a result. */
export function classifyAgyRun(run: AgyExit, timeoutMs: number = AGY_TIMEOUT_MS): AgyResult {
	if (run.timedOut) {
		const limit = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
		return { ok: false, signedOut: false, error: `agy usage timed out after ${limit}` };
	}
	if (run.overflow) return { ok: false, signedOut: false, error: UNEXPECTED_OUTPUT };
	if (run.code === 0) return parseAgyUsage(run.stdout);
	if (run.stderr.includes(SIGNED_OUT_MARKER)) return { ok: false, signedOut: true, error: "run agy to sign in" };
	if (run.stderr.includes(OUTDATED_MARKER)) return { ok: false, signedOut: false, error: `needs agy ${AGY_MIN_VERSION} or later` };
	const first = run.stderr
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	const detail = first === undefined ? "" : `: ${redactTokenText(first.replace(/^Error:\s*/, "")).slice(0, 200)}`;
	return { ok: false, signedOut: false, error: `agy usage exited with code ${run.code ?? "?"}${detail}` };
}

export interface AgyRunOptions {
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
}

/** Spawn `<executable> usage --json` and classify the outcome. Never rejects. */
export function runAgyUsage(executable: string, options: AgyRunOptions = {}): Promise<AgyResult> {
	const timeoutMs = options.timeoutMs ?? AGY_TIMEOUT_MS;
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: AgyResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		let size = 0;
		let timedOut = false;
		let overflow = false;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(executable, ["usage", "--json"], {
				// stdin closed: agy must never sit waiting for input under a usage view.
				stdio: ["ignore", "pipe", "pipe"],
				// A usage read must not start an agy self-update.
				env: { ...(options.env ?? process.env), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
			});
		} catch (error) {
			resolve({ ok: false, signedOut: false, error: `could not run agy: ${error instanceof Error ? error.message : String(error)}` });
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		const collect = (sink: Buffer[]) => (chunk: Buffer) => {
			size += chunk.length;
			if (size > AGY_MAX_OUTPUT_BYTES) {
				overflow = true;
				child.kill("SIGKILL");
				return;
			}
			sink.push(chunk);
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
					{
						code,
						stdout: Buffer.concat(stdout).toString("utf8"),
						stderr: Buffer.concat(stderr).toString("utf8"),
						timedOut,
						overflow,
					},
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
 * The `agy` executable: the first one on PATH, else the install locations
 * OpenUsage probes. The fallbacks matter when Pi was started with a minimal
 * PATH, as a GUI-launched terminal can be.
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
 * section to show. `SEAT_AGY=off` hides it; `SEAT_AGY=<path>` names the
 * executable, which the smoke test uses to stand in a fake agy.
 */
export function envAgyRunner(env: Record<string, string | undefined>): AgyRunner | undefined {
	const setting = env["SEAT_AGY"]?.trim();
	if (setting !== undefined && SEAT_AGY_OFF.has(setting.toLowerCase())) return undefined;
	const executable = setting !== undefined && setting.length > 0 ? setting : locateAgy(env);
	if (executable === undefined) return undefined;
	return () => runAgyUsage(executable, { env });
}

// --- rendering ----------------------------------------------------------------

/** A reset time, or `null` for agy's "never used" epoch and anything unreadable. */
export function agyResetDate(value: string | undefined): Date | null {
	const date = parseResetDate(value);
	return date !== null && date.getTime() > 0 ? date : null;
}

/** The known buckets in `AGY_METERS` order, skipping disabled ones. */
export function agyBuckets(usage: AgyUsage): { meter: (typeof AGY_METERS)[number]; bucket: AgyBucket }[] {
	const all = usage.groups.flatMap((group) => group.buckets);
	const rows: { meter: (typeof AGY_METERS)[number]; bucket: AgyBucket }[] = [];
	for (const meter of AGY_METERS) {
		const bucket = all.find((b) => b.id === meter.id && b.disabled !== true);
		if (bucket !== undefined) rows.push({ meter, bucket });
	}
	return rows;
}

export function renderAgyUsage(layout: Layout, usage: AgyUsage, options: RenderOptions): string[] {
	return agyBuckets(usage).map(({ meter, bucket }) =>
		meterLine(
			layout,
			layout.labelW >= LABEL_W ? meter.label : meter.slim,
			(1 - (bucket.remaining_fraction ?? 1)) * 100,
			agyResetDate(bucket.reset_time),
			options,
			meter.window === "5h" ? SESSION_PERIOD_MS : WEEK_PERIOD_MS,
		),
	);
}
