/**
 * AC-054. agy runs in its own process group (DEC-018), so the terminal's
 * Ctrl-C reaches seat but not agy. Seat must forward it and still end the way
 * an interrupted command does. Runs the real CLI against a stand-in agy.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "../../src/cli/main.ts");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function until(check: () => boolean, ms: number): Promise<boolean> {
	for (const end = Date.now() + ms; Date.now() < end; ) {
		if (check()) return true;
		await new Promise((r) => setTimeout(r, 20));
	}
	return check();
}

test("Ctrl-C on `seat usage` ends agy too, and seat exits 130", async () => {
	const dir = mkdtempSync(join(tmpdir(), "seat-interrupt-"));
	dirs.push(dir);
	const pidFile = join(dir, "agy.pid");
	const agy = join(dir, "agy");
	writeFileSync(agy, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
	chmodSync(agy, 0o755);

	const seat = Bun.spawn(["bun", "--no-env-file", MAIN, "usage", "--json"], {
		env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: dir, PI_CODING_AGENT_DIR: dir, SEAT_AGY: agy },
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 10_000)).toBe(true);
	const agyPid = Number(readFileSync(pidFile, "utf8"));
	expect(alive(agyPid)).toBe(true);

	seat.kill("SIGINT");
	expect(await seat.exited).toBe(130);
	expect(await until(() => !alive(agyPid), 2_000)).toBe(true);
	// Cancelled is not a failed agy: nothing claims it was unavailable.
	expect(await new Response(seat.stderr).text()).not.toContain("unavailable");
});
