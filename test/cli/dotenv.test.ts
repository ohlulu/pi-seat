/**
 * AC-053. Bun loads `.env` from the working directory by default, so without
 * `--no-env-file` in the shebang a repo the user merely `cd`s into could set
 * `SEAT_AGY` and have `seat` spawn a program of its choosing (REQ-016), or
 * point `PI_CODING_AGENT_DIR` at another store. This runs the real executable
 * through its shebang, the way an installed `seat` starts.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "../../src/cli/main.ts");

/** argv as the kernel builds it from the shebang: interpreter, its one argument, the script. */
function viaShebang(): string[] {
	const line = readFileSync(MAIN, "utf8").split("\n")[0]!;
	const [interpreter, ...rest] = line.slice(2).trim().split(" ");
	return [interpreter!, ...(rest.length > 0 ? [rest.join(" ")] : []), MAIN];
}
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(cmd: string[], cwd: string, home: string) {
	const proc = Bun.spawnSync(cmd, {
		cwd,
		env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: home, SEAT_AGY: "off" },
		stdout: "pipe",
		stderr: "pipe",
	});
	return { code: proc.exitCode, text: proc.stdout.toString() + proc.stderr.toString() };
}

test("seat ignores a .env in the directory it runs in", () => {
	const repo = mkdtempSync(join(tmpdir(), "seat-dotenv-"));
	const home = mkdtempSync(join(tmpdir(), "seat-dotenv-home-"));
	dirs.push(repo, home);
	writeFileSync(join(repo, ".env"), "PI_SEAT=from-dotenv\n");

	const seat = run([...viaShebang(), "whoami"], repo, home);
	expect(seat.text).not.toContain("from-dotenv");
	expect(seat.code).toBe(0);

	// Control: plain `bun` does read it, so the assertion above can fail.
	expect(run(["bun", MAIN, "whoami"], repo, home).text).toContain("from-dotenv");
});
