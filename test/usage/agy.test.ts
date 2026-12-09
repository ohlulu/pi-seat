/**
 * Antigravity quota through `agy usage --json` (REQ-016, AC-051/052).
 *
 * The fixture is a real agy 1.5.25 reply (2026-12-09) with fixed reset times.
 * Spawn tests run a fake agy script from a temp dir, so no test needs agy
 * installed or signed in.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AGY_MIN_VERSION,
	classifyAgyRun,
	envAgyRunner,
	locateAgy,
	parseAgyUsage,
	renderAgyUsage,
	runAgyUsage,
	type AgyUsage,
} from "../../src/usage/agy.ts";
import { planLayout } from "../../src/usage/layout.ts";
import { RED, type RenderOptions } from "../../src/usage/render.ts";
import { stripAnsi, visibleCellWidth } from "../../src/usage/cells.ts";

const FIXTURE = readFileSync(join(import.meta.dir, "../fixtures/agy-usage.json"), "utf8");
const NOW = new Date("2026-12-09T15:00:00Z");
const OPTIONS: RenderOptions = { color: false, now: () => NOW, timeZone: "UTC" };

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "seat-agy-"));
	dirs.push(dir);
	return dir;
}

/** A fake `agy` that ignores its arguments and runs `body`. */
function fakeAgy(body: string, dir: string = tempDir()): string {
	const path = join(dir, "agy");
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
}

function fixtureWith(mutate: (data: { groups: { buckets: Record<string, unknown>[] }[] }) => void): string {
	const reply = JSON.parse(FIXTURE);
	mutate(reply.command.data);
	return JSON.stringify(reply);
}

function usageOf(stdout: string): AgyUsage {
	const result = parseAgyUsage(stdout);
	if (!result.ok) throw new Error(result.error);
	return result.usage;
}

describe("parseAgyUsage", () => {
	test("reads command.data, not the text table; meters come out validated and in display order", () => {
		const usage = usageOf(FIXTURE);
		expect(usage.data).toEqual(JSON.parse(FIXTURE).command.data);
		expect(usage.meters.map((m) => [m.id, Math.round(m.percent), m.resetsAt?.toISOString() ?? null])).toEqual([
			["gemini-5h", 1, "2026-12-09T19:02:02.000Z"],
			["gemini-weekly", 34, "2026-12-15T09:30:35.000Z"],
			// The Unix epoch is agy's "never used", not a date.
			["3p-5h", 0, null],
			["3p-weekly", 0, null],
		]);
	});

	test("an unknown bucket id is kept for --json and does not fail the reply", () => {
		const stdout = fixtureWith((data) => data.groups[0]!.buckets.push({ id: "gemini-future", window: "daily", remaining_fraction: 7 }));
		const usage = usageOf(stdout);
		expect(JSON.stringify(usage.data)).toContain("gemini-future");
		expect(usage.meters.map((m) => m.id)).not.toContain("gemini-future");
	});

	test.each([
		["not JSON", "agy: oops"],
		["status is not SUCCESS", FIXTURE.replace('"status":"SUCCESS"', '"status":"ERROR"')],
		["another command", FIXTURE.replace('"name":"usage"', '"name":"chat"')],
		["a known bucket on the wrong window", fixtureWith((d) => (d.groups[0]!.buckets[1]!["window"] = "weekly"))],
		["remaining over 1", fixtureWith((d) => (d.groups[0]!.buckets[1]!["remaining_fraction"] = 1.5))],
		["remaining missing", fixtureWith((d) => delete d.groups[0]!.buckets[1]!["remaining_fraction"])],
		["an unreadable reset time", fixtureWith((d) => (d.groups[0]!.buckets[1]!["reset_time"] = "soon"))],
		["a duplicated bucket", fixtureWith((d) => d.groups[1]!.buckets.push({ ...d.groups[0]!.buckets[1]! }))],
		["a group without buckets", fixtureWith((d) => delete (d.groups[1] as Record<string, unknown>)["buckets"])],
	])("rejects %s", (_name, stdout) => {
		expect(parseAgyUsage(stdout)).toEqual({ ok: false, signedOut: false, error: "unexpected agy usage output" });
	});

	test("no known bucket at all is a failure, not an empty block", () => {
		const stdout = fixtureWith((d) => {
			for (const group of d.groups) group.buckets = [{ id: "gemini-future", window: "daily", remaining_fraction: 0.5 }];
		});
		expect(parseAgyUsage(stdout)).toEqual({ ok: false, signedOut: false, error: "agy reported no known quota buckets" });
	});
});

describe("renderAgyUsage", () => {
	test("known buckets in display order; the unused epoch window has no reset", () => {
		const lines = renderAgyUsage(planLayout(80), usageOf(FIXTURE), OPTIONS);
		expect(lines).toEqual([
			"  Gemini 5h      ░░░░░░░░░░░░░░░░░░░░    1%  in 4h02m · 19:02",
			"  Gemini weekly  ███████░░░░░░░░░░░░░   34%  in 5d18h · Tue 09:30",
			"  Claude 5h      ░░░░░░░░░░░░░░░░░░░░    0%",
			"  Claude weekly  ░░░░░░░░░░░░░░░░░░░░    0%",
		]);
	});

	test("Argon weekly sits between Gemini and Claude when reported; a disabled bucket is skipped", () => {
		const stdout = fixtureWith((d) => {
			d.groups[0]!.buckets.push({ id: "gemini-argon-wtu-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-15T09:30:35Z" });
			d.groups[1]!.buckets[1]!["disabled"] = true;
		});
		const labels = renderAgyUsage(planLayout(80), usageOf(stdout), OPTIONS).map((line) => line.trim().split(/\s{2,}/)[0]);
		expect(labels).toEqual(["Gemini 5h", "Gemini weekly", "Argon weekly", "Claude weekly"]);
	});

	test("slim label column keeps the labels apart", () => {
		const labels = renderAgyUsage(planLayout(40), usageOf(FIXTURE), OPTIONS).map((line) => line.trim().split(/\s{2,}/)[0]);
		expect(labels).toEqual(["G 5h", "G weekly", "C 5h", "C weekly"]);
	});

	test("pace colouring knows the window: 40% of a weekly quota one day in is red (REQ-011)", () => {
		const stdout = fixtureWith((d) => {
			d.groups[0]!.buckets[0]!["remaining_fraction"] = 0.6;
			d.groups[0]!.buckets[0]!["reset_time"] = "2026-12-15T15:00:00Z";
		});
		const weekly = renderAgyUsage(planLayout(80), usageOf(stdout), { ...OPTIONS, color: true })[1]!;
		expect(weekly).toContain(`${RED}████████`);
	});

	test("no row overflows at any width 2–200 (AC-011a)", () => {
		const usage = usageOf(FIXTURE);
		for (let width = 2; width <= 200; width += 1) {
			for (const line of renderAgyUsage(planLayout(width), usage, { ...OPTIONS, color: true })) {
				expect(visibleCellWidth(line)).toBeLessThanOrEqual(width - 1);
				expect(stripAnsi(line)).not.toContain("NaN");
			}
		}
	});
});

describe("classifyAgyRun", () => {
	test("signed out is its own state, worded as the fix", () => {
		const stderr = "\nError: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n";
		expect(classifyAgyRun({ code: 1, stdout: "", stderr })).toEqual({ ok: false, signedOut: true, error: "run agy to sign in" });
	});

	test("the sign-in message under any exit but 1 is a failure, not signed out", () => {
		const stderr = "Error: Please sign in to view account usage.\n";
		expect(classifyAgyRun({ code: 2, stdout: "", stderr })).toMatchObject({ ok: false, signedOut: false });
	});

	test("agy's stderr cannot carry terminal control sequences into seat's rows", () => {
		const stderr = "\x1b[2J\x1b]8;;https://evil\x07Error: \x1b[31mboom\x1b[0m\x07\r\b done\n";
		const result = classifyAgyRun({ code: 3, stdout: "", stderr });
		expect(result).toEqual({ ok: false, signedOut: false, error: "agy usage exited with code 3: boom done" });
	});

	test("an agy without the usage subcommand names the minimum version", () => {
		const stderr = 'error: unexpected argument "usage" found\n';
		expect(classifyAgyRun({ code: 2, stdout: "", stderr })).toEqual({
			ok: false,
			signedOut: false,
			error: `needs agy ${AGY_MIN_VERSION} or later`,
		});
	});

	test("any other exit quotes the first stderr line, redacted", () => {
		const stderr = "\nError: upstream said Bearer abc.def.ghi\nmore\n";
		expect(classifyAgyRun({ code: 3, stdout: "", stderr })).toEqual({
			ok: false,
			signedOut: false,
			error: "agy usage exited with code 3: upstream said Bearer <redacted>",
		});
	});
});

describe("runAgyUsage", () => {
	test("runs `usage --json` with stdin closed and auto-update off", async () => {
		const dir = tempDir();
		const fixturePath = join(dir, "reply.json");
		writeFileSync(fixturePath, FIXTURE);
		const agy = fakeAgy(
			`echo "$@|$AGY_CLI_DISABLE_AUTO_UPDATE" > "${dir}/seen"; cat >/dev/null; cat "${fixturePath}"`,
			dir,
		);
		const result = await runAgyUsage(agy, { env: { PATH: "/usr/bin:/bin" } });
		expect(result.ok).toBe(true);
		expect(readFileSync(join(dir, "seen"), "utf8").trim()).toBe("usage --json|true");
	});

	test("signed out", async () => {
		const agy = fakeAgy('echo "Error: Please sign in to view account usage." >&2; exit 1');
		expect(await runAgyUsage(agy)).toEqual({ ok: false, signedOut: true, error: "run agy to sign in" });
	});

	test("runaway output is cut off at 4 MB instead of being buffered", async () => {
		const agy = fakeAgy("head -c 5000000 /dev/zero; exec sleep 30");
		const started = Date.now();
		expect(await runAgyUsage(agy)).toEqual({ ok: false, signedOut: false, error: "unexpected agy usage output" });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("a hung agy is killed at the timeout", async () => {
		const agy = fakeAgy("exec sleep 30");
		const started = Date.now();
		expect(await runAgyUsage(agy, { timeoutMs: 200 })).toEqual({ ok: false, signedOut: false, error: "agy usage timed out after 200ms" });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("a wrapper that does not exec agy still times out on time, and its child dies with it", async () => {
		const dir = tempDir();
		const pidFile = join(dir, "pid");
		// The grandchild inherits stdout, so the pipe stays open after the wrapper dies.
		const agy = fakeAgy(`sleep 30 & echo $! > "${pidFile}"; wait`, dir);
		const started = Date.now();
		// Long enough for a fresh script to start and write its pid; far short of the 30s sleep.
		expect(await runAgyUsage(agy, { timeoutMs: 2_000 })).toEqual({ ok: false, signedOut: false, error: "agy usage timed out after 2s" });
		expect(Date.now() - started).toBeLessThan(4_000);
		const pid = Number(readFileSync(pidFile, "utf8"));
		await new Promise((r) => setTimeout(r, 100));
		expect(() => process.kill(pid, 0)).toThrow();
	});

	test("aborting kills a running agy at once; an aborted signal spawns nothing", async () => {
		const dir = tempDir();
		const marker = join(dir, "ran");
		const agy = fakeAgy(`touch "${marker}"; exec sleep 30`, dir);
		const abort = new AbortController();
		const started = Date.now();
		const run = runAgyUsage(agy, { signal: abort.signal });
		for (let i = 0; i < 200 && !existsSync(marker); i += 1) await new Promise((r) => setTimeout(r, 10));
		abort.abort();
		expect(await run).toEqual({ ok: false, signedOut: false, error: "agy usage cancelled" });
		expect(Date.now() - started).toBeLessThan(3_000);

		rmSync(marker);
		expect(await runAgyUsage(agy, { signal: abort.signal })).toEqual({ ok: false, signedOut: false, error: "agy usage cancelled" });
		await new Promise((r) => setTimeout(r, 100));
		expect(existsSync(marker)).toBe(false);
	});

	test("a missing executable resolves, never rejects", async () => {
		const missing = join(tempDir(), "agy");
		expect(await runAgyUsage(missing)).toEqual({ ok: false, signedOut: false, error: `agy not found at ${missing}` });
	});
});

describe("locating agy", () => {
	test("PATH first, skipping non-executable files", () => {
		const plain = tempDir();
		writeFileSync(join(plain, "agy"), "not executable");
		const dir = tempDir();
		const agy = fakeAgy("exit 0", dir);
		expect(locateAgy({ PATH: [plain, dir].join(":") }, tempDir())).toBe(agy);
	});

	test("falls back to ~/.local/bin when PATH has none", () => {
		const home = tempDir();
		const bin = join(home, ".local", "bin");
		mkdirSync(bin, { recursive: true });
		const agy = fakeAgy("exit 0", bin);
		const found = locateAgy({ PATH: tempDir() }, home);
		// A machine-wide agy in /opt/homebrew or /usr/local would come later in
		// the list, so the home fallback wins.
		expect(found).toBe(agy);
	});

	test("SEAT_AGY turns the section off, or names the executable", async () => {
		expect(envAgyRunner({ SEAT_AGY: "off" })).toBeUndefined();
		expect(envAgyRunner({ SEAT_AGY: "0" })).toBeUndefined();
		const agy = fakeAgy('echo "Error: Please sign in to view account usage." >&2; exit 1');
		const runner = envAgyRunner({ SEAT_AGY: agy, PATH: "/usr/bin:/bin" });
		expect(runner).toBeDefined();
		expect((await runner!()).ok).toBe(false);
	});

	test("a relative SEAT_AGY is ignored, like a relative PATH entry", () => {
		const runner = envAgyRunner({ SEAT_AGY: "./evil.sh", PATH: tempDir() });
		// Falls through to discovery; with nothing on PATH only a machine-wide agy could answer.
		if (runner !== undefined) expect(locateAgy({ PATH: tempDir() })).toBeDefined();
	});
});
