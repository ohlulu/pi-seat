/**
 * Stale-takeover worker (T033, T040). Spawned by storage.test.ts.
 * Usage: bun takeover-worker.ts <storePath>   (store contents on stdin)
 *
 * Plays the process that took over a stale lock: lock, commit stdin, release.
 */
import { FileSeatStorageBackend } from "../../src/store/storage.ts";

const [storePath] = process.argv.slice(2);
if (!storePath) {
	console.error("usage: bun takeover-worker.ts <storePath>");
	process.exit(2);
}

const contents = await Bun.stdin.text();
new FileSeatStorageBackend(storePath).withLock(() => ({ result: undefined, next: contents }));
process.exit(0);
