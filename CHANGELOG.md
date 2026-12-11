# Changelog

## [0.8.0] - 2026-12-11

### Added

- The usage view and `seat` show Antigravity quota when the official Antigravity CLI (`agy` 1.5.22 or later) is installed. A last `ANTIGRAVITY · agy CLI login` section lists one `agy` row for whichever Google account agy is signed into, with `Gemini 5h`, `Gemini weekly`, `Argon weekly` (when the plan reports it), `Claude 5h` and `Claude weekly`, coloured by burn rate like the other meters. A window agy has not used yet shows 0% and no reset time. Seat reads it only by running `agy usage --json`, which uses no model turn, whenever the view opens, `r` is pressed, or `seat` runs. Seat never reads agy's tokens and never calls Google's endpoints itself. The row is read-only: switch Google accounts in agy, and `enter` or `x` on it only says so. A signed-out agy shows `run agy to sign in` and keeps the exit code at 0. An agy too old for `usage`, a run past 30 seconds, or output seat cannot read shows the reason and makes `seat` exit 1. `seat usage --json` adds agy's `command.data` under `antigravity`. With no agy on the machine nothing changes. `SEAT_AGY=off` hides the section, and `SEAT_AGY=/path/to/agy` picks the binary; seat only takes agy from an absolute path, so a relative `SEAT_AGY` or `PATH` entry is ignored. Seat looks for agy only when it reads usage, so an agy installed during a Pi session shows up on the next open or `r`, and `seat status` never searches for it. The view is usable as soon as the other accounts are in, with `reading agy usage…` under the Antigravity header until agy answers. A timed-out agy is reported on time, and everything it started is killed, as it is when you close the view, press `r`, or hit Ctrl-C on `seat` (REQ-016, DEC-018).

### Changed

- The usage view (`/seat`) floats over the chat in a frame instead of taking the editor's place. When it is taller than the terminal it scrolls: `↑`/`↓` first reveal the rest of the highlighted account, then move, and past the first or last account they show what is above or below it; PgUp/PgDn and the mouse wheel (fullscreen mode) scroll without moving the cursor, and when they scroll it out of sight the next arrow, enter or `x` only brings it back. The status line, key legend and reset confirmation stay pinned at the bottom; a terminal too short to show the whole confirmation says so and ignores `y`. Before, the view's bottom rows were cut off with no way to reach them (DEC-007, AC-055).
- `seat` no longer reads `.env` or `bunfig.toml` from the directory it runs in. Bun reads both by default, which let any repo you `cd` into set `SEAT_AGY`, `PI_SEAT` or `PI_CODING_AGENT_DIR` for seat, or run code inside it through a bunfig `preload`. The executable now starts with `#!/usr/bin/env -S bun --no-env-file --config=/dev/null`, which needs macOS or GNU coreutils 8.30 or later (AC-053). A from-source `seat` shim calls bun directly and skips the shebang, so change it to `exec bun --no-env-file --config=/dev/null /path/to/pi-seat/src/cli/main.ts "$@"`.

## [0.7.1] - 2026-11-10

### Fixed

- Anthropic OAuth requests can use Claude Fable 5.2 again. Anthropic gates newer models on the Claude Code version in the `user-agent`, and Pi 1.5.1 still sends `claude-cli/2.1.280`, so every OAuth turn on `claude-fable-5-2` failed with `Claude Code 2.1.280 does not support this model; version 2.1.290 or newer is required`. Seat now sends its own `claude-cli/2.1.322 (external, cli)` on every Anthropic OAuth model request it resolves: seat profiles, Pi's built-in login, `ANTHROPIC_OAUTH_TOKEN`, and subagent children that inherit seat's provider. API-key requests keep Pi's own identity. The usage view and `seat usage` move to the same version. Seat always overrides and does not compare with Pi's version, so once Pi ships a newer one, seat sends its older value until pi-seat is updated (REQ-015, DEC-017).

## [0.7.0] - 2026-11-09

### Added

- API-key profiles can show what the key has spent in the current monthly cycle, in place of the Console billing link. Anthropic has no API for the remaining balance, but its Admin API reports cost per key. `seat since <label> 11/27/2026` (or `2026-11-27`, and `/seat since` inside Pi) sets the monthly reset day. The date only names the day, so a reset date still ahead of you works: on Nov 9, `11/27/2026` counts Oct 27 to Nov 27. Each window starts at 00:00 on a reset day in the machine's time zone, which is recorded so the window never follows another machine, and a shorter month resets on its last day. `seat since <label> --clear` removes it. `seat admin-key <label>` stores the Admin key of the organization the key belongs to, read from stdin with echo off (a masked prompt in `/seat admin-key`), and refuses anything that is not `sk-ant-admin…` or that cannot list the organization's keys. Each profile carries its own Admin key, so API keys in different organizations each read their own spend; `--rm` removes it, `rename` carries it and a `login` overwrite drops it. The row then reads `spent $23.47 since 2026-11-27` over `resets 2026-12-27 · data as of 14:05`; the data time is there because Anthropic's cost data can lag by up to 24 hours. Seat finds the key's id by matching its `partial_key_hint` against the full key on every lookup, then totals the cost since the cycle start. A missing Admin key, a key not found in the organization, or a rejected request is printed on the row and makes `seat` exit 1. So does a reply that ends mid-pagination: seat never shows a partial total. A reply without a data time says `data time unknown`. `since` refuses a system time zone that is not an IANA name (a POSIX `TZ=CST-8`, say), because the store could not be read back with it. Admin keys exist only for Console organizations, not individual accounts, and only an organization admin can create one. A profile with no cycle keeps the billing link and sends nothing. The store stays `version: 1`; pi-seat 0.6.0 or older cannot read a store that holds a cycle or an Admin key, so clear both before downgrading (REQ-014, DEC-016).

### Changed

- Pasting an Admin key into `login --api-key` now says to store it with `admin-key <label>` instead.

## [0.6.0] - 2026-11-08

### Added

- Anthropic profiles can hold a Claude Console API key instead of an OAuth grant, so a session moves between plan usage and Console API billing with the usual `/seat use`, `PI_SEAT` and aliases. Max, Ultra and Team plans now include a monthly API credit for one linked Console organization, and only that organization's API keys spend it; a seat OAuth profile spends the plan's limits instead. `/seat login <label> --api-key` (or `-k`) reads the key through a masked prompt: one `•` per character, with an inverse cursor that scrolls along a long key. `seat login <label> --api-key` reads it from stdin, with echo off on a terminal, so it never reaches argv or shell history. A piped key cannot replace an existing profile, because the overwrite confirmation would read the key as its answer; that case now fails and asks for a terminal or a `seat rm` first. Any `/seat` or `seat` command whose arguments contain something shaped like a key (`sk-ant-…`, or `sk-` followed by 20 or more characters) is refused before it does anything. The message never repeats the key and asks you to revoke it, since it is already in your shell or Pi input history. Before storing, seat refuses a Claude OAuth token (`sk-ant-oat…`, which Pi would send as OAuth) and an Admin key, then sends one tokenless `GET /v1/models` and refuses anything but success. Both of today's Console shapes (`sk-ant-api03-…`, `sk-ant-usr-…`) are accepted. An API-key profile has no refresh and no expiry. Turns, subagent children and the per-turn overlay send it as `x-api-key`, and Pi's auth status reports it as an API key rather than a subscription. The usage view and `seat` list it with a no-plan-meters note and, on its own row so a narrow terminal keeps the whole URL, a link to the Console billing page (Anthropic has no API that returns the balance). The note is not a failure, it lights up when active, and `x` sends nothing. `seat status` marks it `[API key]`, and `--plain` prints `-` for its expiry. `--json` leaves it out of `profiles` but still names it as `active`. Only `anthropic` accepts keys. The store stays `version: 1`, and an OAuth-only `seat.json` is untouched. A store holding an API-key profile cannot be read by pi-seat 0.5.0 or older: remove that profile before downgrading (REQ-013, DEC-015). Do not override the `anthropic` `user-agent` header in `models.json` while using a key. seat cannot strip that header, and with a `claude-cli/…` value Anthropic bills the request as Claude Code, which the credit does not cover. The request then fails with `Your credit balance is too low`.

### Changed

- Errors from seat now mask any `sk-ant-…` string by pattern, on top of the exact-secret redaction they already had.
- The `login` overwrite prompt, the `login` success line and the `rm` confirmation now say "credential" instead of "grant", because a profile may hold a key.

## [0.5.0] - 2026-11-06

### Added

- Banked usage-limit resets can be spent from the `/seat` view. Codex grants reset credits ("Full reset (Weekly + 5 hr)") and Anthropic grants limit resets. Neither provider documents an API for them, so the contracts come from openai/codex's own client and from Claude Code 2.1.280's `/limit-reset` command. Press `x` on an account and the view looks up the reset that account would use next: the Codex credit closest to expiring, or the grant Anthropic names next. It then shows an inline confirmation with the reset's name, deadline, the windows it refills, how many are left, and any reason the server may refuse (Codex only spends a credit that refills something; an Anthropic reset may require being at a limit). `y` spends it and `n`/`esc` keep it. `esc` here closes only the confirmation, not the view. Once the request is sent, keys do nothing until it returns. A used reset refetches the meters. A refusal says this attempt used nothing and why: usually the reset is kept, but it can also be that the reset was already used elsewhere or that none is available. An ambiguous failure (a 5xx, a timeout, an unreadable reply) says the reset was *not confirmed* and asks you to press `r` to check, because it may have gone through. The redeem is never retried automatically. The confirmation is drawn inside the view itself, so it does not open nested UI. Pi's built-in login can spend its resets too, using the `auth.json` access token as-is: seat still never refreshes or writes Pi's grant, and an expired token only produces a hint (REQ-012, DEC-014).
- Claude accounts now show their unused limit resets under the meters, on the same `credits` row Codex already used for reset credits. This applies to `seat usage` as well; spending a reset is only possible in the view.

### Changed

- Claude usage requests now identify as Claude Code (`User-Agent: claude-cli/2.1.280 (external, cli)`, `x-app: cli`) and ask for the limit-reset block (`?cedar_ember=1`). Anthropic decides reset eligibility from the client identity: under seat's old `claude-code/2.1.69` agent every account reported `ineligible_reason: "surface"`. If the pinned version is ever rejected as too old, the view says to update pi-seat.

## [0.4.0] - 2026-10-14

### Fixed

- Foreground subagents now use the seat credential. A pi-subagents child started with `async: false` runs on a fresh `ModelRuntime` that loads no extensions, so seat's per-turn overlay never reached it, and the child's Anthropic or Codex requests fell back to Pi's own `auth.json` login. With a live grant there, the child silently ran on whatever account `auth.json` held. With a dead one it failed with `OAuth refresh failed for anthropic … invalid_grant`, even though the parent session was working. Background (`async: true`) children were unaffected because they load extensions themselves. Seat now registers each seat-managed provider as a native provider wrapping the one Pi already holds, and the child inherits it from the parent. Every request (parent and child alike) asks seat for its credential, using the same pin and default the parent uses. While seat owns a provider, Pi's `auth.json` grant for it is neither refreshed nor written. A dead seat profile or an invalid `PI_SEAT` fails the child with seat's own error, never an `auth.json` refresh error. A provider with no pin and no default still uses Pi's built-in login untouched. Everything in the session process that touches the seat store now takes turns on one queue: concurrent children, and a `/seat` command or the usage view run while a child is refreshing a token. Before, a store read that landed during another refresh froze the event loop for 5 seconds and failed with `Lock file is already being held`. One known gap: if another extension registers a provider config for `anthropic` or `openai-codex`, seat leaves it in place and reports at session start that it does not cover subagent children for that provider; their auth is whatever that config resolves — its own credentials if it defines any, otherwise Pi's built-in login (AC-034, DEC-013).

## [0.3.1] - 2026-10-08

### Fixed

- A model call made before a session's first turn now uses the seat credential. The overlay was applied only on `turn_start`, so an extension that calls a model on its own outside a turn — a slash command typed as the first thing in a new session, such as a prompt rewriter pinned to an Anthropic model — found no overlay and fell back to Pi's built-in `auth.json` login. That is the wrong account, and once that grant has expired it fails with `invalid_grant`. The same call worked as soon as one turn had run, which made it look intermittent. The overlay is now also applied on `session_start`, with the same sequence and sentinel rules. There is no turn to abort there, so a failure is poisoned and reported rather than fatal, and a startup error still applies nothing and leaves the first turn to fail closed. One consequence: an expired credential is now refreshed when the session starts rather than on its first turn (AC-033).

## [0.3.0] - 2026-08-27

### Changed

- Usage bars are now coloured by **burn rate** instead of absolute level: red when the current pace projects past the limit before the window resets, yellow when it projects into the last 10%, green otherwise. A percentage on its own cannot say whether it is a problem — 39% of a weekly window is comfortable on day five and a blow-out on day two — and the old 70/90 thresholds painted exactly that blow-out green. Measured on two real accounts: one at 39% used with 4d20h left of the week now reads red (projected 127%), while another at 76% used with 1d16h left reads yellow (projected 100%). Window lengths come from `limit_window_seconds` for Codex; Anthropic's usage payload carries no duration field, so they are inferred from the limit group (`session` → 5h, `weekly*` → 7d), and an unrecognized limit keeps its absolute colour rather than guessing. The absolute thresholds also remain in force wherever no projection is trustworthy: no usable reset time, less than `max(60s, 1%)` of the window elapsed, or under 5% of the quota spent, where whole-percent resolution makes the projection noise. Colour is the whole change — no marker on the bar, no extra column, no layout change — so `--json` and every `color: false` rendering, golden fixtures included, are byte-for-byte unchanged (REQ-011, DEC-012).

### Added

- A `PI_SEAT`-pinned session now shows a persistent pin badge in Pi's footer status line: `:ula:` for an anthropic pin, `:/work:` for a codex-only pin (the leading slash marks the empty anthropic slot), `:ula/work:` for both — slots in fixed provider order, always the resolved label rather than an alias. A `/` inside a label is escaped, so an anthropic-only `a/b` cannot be read as the two-pin badge for `a` and `b`. An unpinned session shows nothing, and neither does a mode without a status surface. A startup failure shows an error-styled badge instead of nothing, because with every turn aborting an empty footer would read as a normal unpinned session: `PI_SEAT invalid` when the pin spec is bad, `seat store error` when `seat.json` cannot be read. Per-turn auth failures stay out of the badge — they are transient health, not the session's pin identity.

### Fixed

- A dead seat profile no longer aborts turns that never touch it. `syncTurn()` looped over both providers and aborted the turn on any failure, with no reference to the model actually running, so an `invalid_grant` on the anthropic default killed every turn — including turns on `openai-codex`, `cursor/…`, `google/…` or any other provider needing no seat credential. That is exactly the escape hatch the design is supposed to protect: when a subscription dies you switch models and keep working, and instead the provider you switched away from blocked you. The abort is now scoped to `ctx.model?.provider`; everything else is unchanged — both providers still sync every turn, the failing one is still blocked and sentinel-poisoned, and the first turn that selects it still aborts byte-identically. A failure on an idle provider now reports itself as a non-fatal notice. When the active model cannot be identified, the paranoid default holds and any failure aborts (AC-031). The non-fatal path does not trust that judgement blindly: `ctx.model` is live agent state while the request rides a config snapshot taken before `turn_start`, so a turn survives an idle provider's failure only when the sentinel verifiably landed on it — an unlanded sentinel escalates back to an abort (AC-032).
- A usage limit whose reset timestamp cannot be parsed no longer breaks the report. The payloads are cast, not validated, so an unparsable `resets_at` (or a `reset_at` outside `Date` range) became an Invalid Date and was rendered as one: on a wide terminal `fmtReset` handed it to `Intl.DateTimeFormat`, which throws `RangeError` and took down the whole report, and on a narrow one it printed `in NaNm`. Such a timestamp is now dropped at the parse boundary, so it costs its own column and nothing else — the bar and percentage render normally and the meter keeps its absolute colour. This predates pace colouring; it surfaced while testing that a malformed timestamp cannot mis-colour a meter (AC-030).
- A `seat.json` that cannot be read or decoded no longer reports itself as `seat: PI_SEAT is invalid`. The startup path wrapped the store read and the pin parse in one `try`, so a corrupt store blamed the environment variable — including in sessions that never set `PI_SEAT` — and sent the user to fix the wrong thing. The two failures now carry separate notices and separate footer badges.
- `seat --version` reported `3.0.0`. The CLI kept its own hand-written `VERSION` constant, unconnected to `package.json` — it has been wrong since the CLI was first written, when it said `3.0.0` against a manifest reading `1.0.0`, and it shipped that way in 0.1.0, 0.1.1 and 0.2.0. The constant now reads `package.json`, so the two cannot diverge. The existing test asserted `toContain("seat 3")`, which pinned the wrong value and would have failed on any correct one; it now asserts against the manifest.

## [0.2.0] - 2026-08-26

### Added

- The in-session `/seat` view is now interactive: `↑↓` (or `k`/`j`) move a selection between accounts and `enter` makes the highlighted one that provider's default, equivalent to `/seat use <provider>:<label>`. Selecting a built-in row runs `use <provider>:default`, handing the provider back to Pi's own login. Switching does not refetch usage — liveness is derived from the store, so re-reading it is enough to move the dot — and the blocks are not re-sorted under the cursor; the order settles on the next refresh. In a `PI_SEAT`-pinned session the pin is immutable, so the dot cannot move: the view states inline that the default was written and the session keeps its pin. Destructive operations (`rm`, `login`) stay out of the view and remain commands.

### Fixed

- The `/seat` view's keys are matched through pi-tui's `matchesKey` instead of literal escape-sequence comparison. Pi negotiates the Kitty keyboard protocol (flags 1|2|4) at startup, so on Kitty, Ghostty, or WezTerm `esc` arrives as `esc [ 27 u` and `enter` as `esc [ 13 u`: the previous comparison meant `esc` did not close the view on those terminals — a latent bug since the view shipped — and would have made the new `enter` inert there. tmux does not negotiate the protocol, which is why the TUI smoke never saw it; the regression test asserts both encodings.

### Changed

- Usage reports (`seat`, `seat usage`, and the in-session `/seat` view) now group accounts into one section per provider, each opened by a header naming that provider's effective selection (`ANTHROPIC · work (default)`) and a rule. A provider with nothing to meter still gets its header, so its selection state is never missing. The view's two-line top header is gone — that state now sits directly above the accounts it governs. `--json` output is unchanged.
- Within each provider section, the effective selection (pin > default > built-in) is listed first instead of in store order. It is also the first block to paint in the live view.
- Usage reports fetch every account's usage endpoint concurrently instead of one after another. The walk awaited each account in turn, so total latency was the sum of every round trip and grew linearly with the number of stored profiles; measured locally at ~2.2s for 4 accounts (~540ms each) against ~30ms of local work, now ~0.9s. Credential refresh stays strictly serial — it holds the store lock across a network round trip, and `backend.read` acquires that lock synchronously, so overlapping two refreshes deadlocks the process against itself. Account order, JSON shape, and incremental per-account painting are unchanged; the effective selection still paints first (DEC-011).
- Login now reports completion as `seat: login success — stored <provider> profile "<label>"`, in both the extension and the CLI. `notify(…, "info")` renders as one dim line indistinguishable from the flow's progress notices, so the word "success" is what separates them.
- `seat usage --json`: a provider's `active` now reports the label the selection *names* rather than the one that answered. A default or pin pointing at a deleted profile previously reported `null`, which reads as "the built-in login is active" — the runtime actually fails that provider closed.

### Removed

- The legacy migration subsystem: `scripts/migrate-legacy.ts`, `src/store/migrate.ts`, and their tests. It was a one-time upgrade path importing dormant profiles from the retired private Python seat's `claude-profiles.json`; only the operator's machines ever had that file, both have completed migration, so the path is removed rather than deprecated (REQ-008 is marked retired in the spec). For every other user it was always a no-op.

## [0.1.1] - 2026-08-26

### Changed

- Releases are now published by CI via npm trusted publishing (OIDC) on tag push.

### Fixed

- Lock-ownership fencing (DEC-003 "no commit after compromise") relied on inode identity, which filesystems that recycle inode numbers (ext4/tmpfs — i.e. Linux) defeat: a successor's recreated lock directory could reuse the captured inode and the fence silently passed. Ownership is now proven by an open handle on the acquired lock directory plus a path identity comparison against it: the held fd pins the inode, so no recreated lock can reuse it and any replacement fails the comparison on every filesystem (a link-count check additionally detects removal directly on filesystems with that semantic, e.g. ext4). 0.1.0 carries this latent bug on Linux; macOS (APFS never recycles inodes) is unaffected. The store is single-user local, so realistic impact is low.

## [0.1.0] - 2026-08-26

Initial release.

### Added

- Named OAuth profiles for Anthropic and OpenAI Codex in an exclusive store (`~/.pi/agent/seat.json`, 0600, file-locked, atomic writes) — Pi's `auth.json` is never written.
- `/seat` extension commands: `login` (with repeatable `-a` aliases), `use` / bare shorthand (also attaches aliases), `rm`, `rename`, `status`, `whoami`.
- Session pinning via `PI_SEAT` (`work` or `anthropic:work,openai-codex:team`); pinned sessions fail closed on unknown or malformed selectors.
- Fail-closed per-turn runtime overlay: refresh → toAuth → apply → verify, abort-first on any failure; Codex WebSocket invalidation on account switch.
- Cross-process single-flight token refresh.
- `seat` CLI with usage meters (5h/weekly bars, CJK-aware layout, golden-tested against the retired Python seat), `status --plain` TSV contract, `--json`.
- In-session usage view: `/seat`, `/seat status`, `/seat usage` open an interactive dashboard (esc/q to close).
- Login UX: auto-opens the platform browser on auth URL / device code, clickable OSC 8 links, explicit completion notice.
- One-time operator migration script `scripts/migrate-legacy.ts` (dry-run by default) importing dormant profiles from the legacy Python seat store.
