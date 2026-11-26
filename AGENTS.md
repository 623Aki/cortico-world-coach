# AGENTS.md — cortico-world-coach

AI agent onboarding guide. Describes the project layout and architecture at a high level, and the rules
every change must follow. Read this before touching code; the longer design rationale lives in the sibling
docs (`../任务清单.md` for the ordered plan, `README.md` for the user-facing account).

---

## What this is

A **Cortico World** — a plugin for the Coopanion agent (Coo). It tells Coo which League of Legends or
Teamfight Tactics mode and queue the person is in right now, which three ARAM Mayhem (海克斯大乱斗)
augments are on their screen, what the draft looks like, what the running match's own numbers are, and
which TFT comps are strong right now. Scope is deliberately narrow: **the mainland China WeGame client
only**. No screen capture, no game-memory reading. Exactly one write request exists
(`ready-check/accept`, behind `autoAccept`, default off).

A World is the unit Coopanion mounts. It exposes tools (called by the model), pushes events (called when
state changes), and renders one page. This World contributes 7 tools and 5 events.

---

## Repository layout

```
cortico-world-coach/
├── src/
│   ├── index.ts            # package entry; re-exports the WorldDefinition and the public symbols
│   ├── definition.ts       # WorldDefinition: id `coach`, label, defaults, create(), describe (7 tools / 5 events)
│   ├── config.ts           # CoachConfigSection + coachDefaults; LOCKFILE_FALLBACKS, poll bounds
│   ├── world.ts            # CoachWorld: the poll loop, the tools' handlers, the page, phase/augment/moment events
│   ├── lcu.ts              # reach the client: credentials, GET, and the one POST (ready-check accept)
│   ├── game.ts             # LoL client / TFT standalone / match process, via tasklist (OS-level, no client needed)
│   ├── modes.ts            # phase / mode / queue normalization; QueueKind buckets; modeLineOf; SessionFacts → lines
│   ├── queues.ts           # read + parse the queue catalogue (two endpoints), fetchQueueCatalog
│   ├── icreate.ts          # decrypt + parse the icreate log (AES-128-CBC), event ids 631/693/694/696, roster
│   ├── mayhem.ts           # the three-choice state machine: candidates → reroll → picked → cleared
│   ├── augment-view.ts     # pure display layer: the three cards + both teams, 1-based slots
│   ├── advice.ts           # pre-game routing by queueKind, advice text, per-game event key
│   ├── recommend.ts        # R2: selectable pool (mine/bench/teammates), Rift structure, in-match strength
│   ├── tft.ts              # TFT comp display: units/costs/traits, augment tiers, rank + queue labels
│   ├── tft-pool.ts         # TFT pool calculator: configured sizes, optional shop odds, visible-only math
│   ├── champselect.ts      # LCU champ-select session + subset-champion-list: picks / bans / positions / ARAM pool
│   ├── gamestate.ts        # phase → in-game / settling / idle, and the one "the match just ended" predicate
│   ├── tftclient.ts        # TFT standalone: whether it is in a match, from presence only (gameflow is empty)
│   ├── tftlog.ts           # TFT UE log → facts; TftLogWatcher keeps an offset so only new bytes are read
│   ├── champions.ts        # LCU champion-summary.json: id → name / alias / roles
│   ├── lcd.ts              # Live Client Data (127.0.0.1:2999): four endpoints, estimate-aware text
│   ├── format.ts           # slotLabel / percent / clock — the one place 0-based becomes 1-based
│   ├── voice/
│   │   ├── index.ts        # the speaking layer's public surface
│   │   ├── moment.ts       # Moment: the one data shape for "there is something worth saying"
│   │   ├── gate.ts         # VoiceGate: per-kind cooldown, dedupe, per-game cap, minimum silence
│   │   └── speak.ts        # templates: one finished sentence per moment, no command words
│   ├── sources/augments.ts # external data: gtimg augment table + 101 win-rate board
│   ├── sources/aramhex.ts  # external data: aramhex hero board + hero × augment matrix (CC BY-NC 4.0)
│   ├── sources/metatft.ts  # external data: metatft comps_stats / comps_data / comp_augment_tiers
│   ├── sources/tft-static.ts # external data: CommunityDragon cdragon/tft (Chinese names, costs)
│   ├── sources/allowlist.ts # the five outbound hosts; every request passes through assertAllowedUrl()
│   └── tools.ts            # coachToolDecls(): the seven tools' declarations (descriptions in English)
├── scripts/                # live-client probes + the contract check (see "Following a framework bump")
├── tests/                  # vitest; one file per module, all with injectable fakes
├── describe.json           # generated from the definition; regenerate with `npm run describe`
├── dist/webui.js           # built client bundle for the World's page
├── framework-pin.json      # framework version + contract this tree was last verified against
├── tsconfig.json           # standalone; `cortico/*` → vendor/cortico/src/*
├── vitest.config.ts        # same alias at run time
├── LICENSE                 # AGPL-3.0 full text (project licence is AGPL-3.0-or-later)
├── LICENSING.md            # project licence, MIT boundary of vendor/cortico, five data-source licences
├── 合规边界.md              # per-capability allow / limit / forbid, with the Riot policy quotes
└── 集成方案.md              # why this stays a host extension, and how framework bumps are detected
```

The `vendor/cortico/` and `node_modules/` entries are **directory junctions** into the Coopanion repo
(the pinned framework and its toolchain). They are what makes `npm run typecheck` work with no install
step. Do not treat them as ordinary folders and do not commit into them.

---

## Timers and side channels

`CoachWorld` runs two timers, started in `start(host)` and torn down in `stop()`:

1. **Gameflow poll** (default every `pollSeconds`, clamped 1–30s). Reads
   `/lol-gameflow/v1/session`, keeps a `SessionSnapshot` (`phase`, `gameMode`, `queueId`, `queueName`,
   `queueKind`, `patch`), and pushes `coach.phase` once per stage change. The queue catalogue and the
   game version are read **once per client launch**, not per tick — they only change when the client
   restarts, and the catalogue is a few hundred KB.
2. **Mayhem tail** (every 400ms, while a Mayhem game is in play). Tails the icreate log and pushes
   `coach.augment` once per new set of three. The cards are on screen only ~5–6s, so this cannot ride on
   the 2s gameflow poll. The tracker is **kept through settling** (so `coach_augments` still answers
   "what did I pick" for the minute after the game) and dropped only back in the lobby, because net ids
   are reassigned every game.

Three more reads ride on the gameflow tick, and each is scoped to the stage that needs it:

- **Game state** (every tick, no extra request in a normal game): `gamestate.ts` maps the phase to
  `in-game` / `settling` / `idle`; leaving `in-game` pushes `coach.gameover` once. While settling it reads
  `/lol-end-of-game/v1/state` once as corroboration (that endpoint is 404 in-game). Do **not** use
  `gameData.gameTime` (absent on the mainland client) or icreate `646` (a periodic snapshot) as end signals.
- **Champion select** (`ChampSelect` only): the champion table once per client, then
  `/lol-champ-select/v1/session` **and** `/lol-lobby-team-builder/champ-select/v1/subset-champion-list`
  each tick. The two ARAM lists stay side by side: `subsetChampionList` is this round's candidates,
  `benchChampions` is the 可用 row you can swap to after picking. Dropping either one makes the report
  disagree with the client's own screen — the bench was silently lost that way before.
  `coach.advice` is pushed per stage: `candidates` when the subset arrives, `bench` when the bench arrives,
  at most once each per match (key `gameId + stage`), plus an `open` push after `ADVICE_WAIT_MS` if neither
  ever shows up. Changing champions does not re-push; leaving the stage clears the set.
- **In-match** (nothing per tick): `coach_live` reads the Live Client Data API only when called, so a
  2-second poll never becomes a 2-second LCD poll.
- **Ready check** (only with `autoAccept` on): one timer at most, one accept per check. The trigger is the
  **endpoint**, not the phase: `/lol-matchmaking/v1/ready-check` answering `state: InProgress` with
  `playerResponse: None`. `phase === 'ReadyCheck'` is only the shortcut that skips that extra GET — the TFT
  standalone client never reports that phase, so keying on it made auto-accept silently dead there. Leaving
  the phase, switching the option off, or the client dropping cancels the timer. A failed accept is reported
  once and never retried in a loop.
- **TFT standalone** (every tick, one GET, only while its process is up and LoL is not in a match):
  `/lol-chat/v1/me` → `lol.gameStatus`, judged by `tftclient.ts`. The client's own gameflow is empty
  (measured: `phase` `None`, session/lobby/matchmaking/`lol-tft` all 404), so presence is the only signal.
  Judge on `gameStatus` alone — back in the lobby the client still carries the previous match's
  `queueId` / `gameMode` / `gameId`. A missing presence is reported as "cannot read the status".
- **TFT log** (primary TFT channel, at most every 2s while its process is up): `TftLogWatcher` in
  `tftlog.ts` keeps an **offset** and hands only the newly appended bytes to the same accumulator, so a
  2 MB session log is not re-read twice a second. First read still establishes a baseline (whole file
  under 8 MB, else the last 2 MB) because one-shot lines like `Setting ActiveQueueId` can sit anywhere;
  a shrinking file (rotation / truncation / client restart) resets the accumulator; a trailing line
  without `\n` is left for the next tick. Do not go back to `readTftFacts()` in the poll loop — it is
  for one-shot probes only.
- **TFT** (nothing per tick): `coach_tft_comps` and `coach_tft_pool` fetch only when called; the 24 MB
  static file is loaded once and cached for 48 hours, and only when the set number is known.

A poll tick **never throws outward**. A closed / restarting / slow client becomes a sentence in
`coach_health`, never a failed World.

---

## Reaching the client (`lcu.ts`)

Everything is `GET` except one path, on `127.0.0.1`, at the port the client names, with
`riot:<password>` basic auth and certificate verification off (it is the client's own cert). Timeout
defaults to 1.5s.

The single write request is `lcuPost` → `POST /lol-matchmaking/v1/ready-check/accept` (no body, 204 with
an empty body). It is only reachable through `CoachDeps.post` and only when `autoAccept` is on. Do not add
a second write path: the policy reasoning is in `合规边界.md`.

Credentials are resolved in a strict fallback order, and **`tried` records every channel's outcome** for
the health report:

1. The configured lockfile path (if set), else the known install paths in `LOCKFILE_FALLBACKS`.
2. A **non-empty** lockfile — a **0-byte lockfile is "no lockfile"**, not a parse failure. The WeGame
   build ships 0-byte placeholders, so this is the normal state there.
3. The client's command line, read via PowerShell `Get-CimInstance Win32_Process.CommandLine`. Two shapes:
   `--app-port` / `--remoting-auth-token` (LoL client and overseas `TFT.exe`), and the mainland TFT
   standalone's `-LeagueClientPort` / `-LeagueClientAuthToken` — same port as the LoL client, because it
   reuses that LCU. This is the only channel that works on the WeGame build.

Only process **arguments** are read — never memory, windows, or input. The password never appears in
logs or reports.

### The 404 rule (do not regress this)

When the client is in the **idle lobby** (no active game), the mainland China client answers
`/lol-gameflow/v1/session` with **HTTP 404**. That is a normal state, not an error. `lcuGet` rejects on
`status >= 400` with an `LcuError` that now carries `statusCode`; `world.ts`'s `tick()` treats
`LcuError.statusCode === 404` on the session path as `phase: 'None'` (idle), and treats every other
status (and timeouts / connection failures) as a real error that clears the snapshot and reports through
`coach_health`. **Do not turn a 404 on the session endpoint back into a hard error.**

---

## Normalization rules (`modes.ts`)

A value that is not in the tables is reported as **未识别**, never echoed. A field the client did not
answer is reported as **客户端没给**, never as `0` or an empty name. These two rules are hard invariants
across every tool and event.

`QueueKind` is the routing bucket (coarser than the queue list — two queues share a kind when the same
data source and advice apply to both). Classification order in `queueKindOf`:

1. The id table (`QUEUE_KINDS`, ids checked against the client catalogue on 2026-11-25) — ids are stable
   across languages/patches, names are not, so nothing matches on names for known queues.
2. For unknown ids: Mayhem's name (it shares the ARAM `type`), then `type` regexes, then mode group, then
   `other`.

The phase table (`PHASES`) and mode table (`MODES`) map client strings to Chinese labels. `readSession`
takes the mode from `gameData.queue.gameMode` / `.type` first — the top-level `gameData.gameMode` is
**absent** on the measured client build, so do not rely on it.

### Mode lines (`modeLineOf`)

`queueKind` answers "which data and which advice apply"; `modeLineOf` answers "where is the person
sitting" — `rift` / `aram` / `tft` / `none` (`modeLineDetail` adds `aram.classic` vs `aram.mayhem`).
It is a **second layer on top**, not a replacement: `tft-other` still exists to tell 1130/1160 apart.

Everything about pacing — sentence length, how often it may speak, how long the silence — is keyed on
the mode line, not on `queueKind`. `arena` / `other` / anything new land on `none`, and `none` still
speaks once: `MODE_LINE_NONE_NOTE` ("这个模式我没有数据…"). Silence in an unsupported mode reads as broken.

---

## The speaking layer (`src/voice/`)

`coach.moment` is the only event for "Coo says something on its own". The other four report **state
changes** (`coach.phase` / `coach.augment` / `coach.advice` / `coach.gameover`); a Moment is "something
happened in the match".

- `moment.ts` — the shape: `id`, `line`, `kind`, `weight`, `side`, `text`, `facts`, `ask?`, `at`.
  `text` is a finished sentence the model should say **as written**; `facts` carries the raw material
  for rewrites and follow-up questions. Never merge the two — that is what made the old gameover line
  read like a ledger.
- `gate.ts` — one `VoiceGate` per game: per-kind cooldown, dedupe by `id`, a per-game cap, and a
  minimum silence between *content* moments (rift 60s / aram 25s / tft 90s). `choice`, `milestone` and
  `result` are event-shaped: no time gate, and `choice` may cut ahead because the ARAM window is 5–6s.
- `speak.ts` — templates. ARAM gets one line with the answer in the first 8 characters; rift and TFT
  get at most two; no command words (必须 / 快去 / 先别 / 应该 / 建议选 / 可以推).

Three outlets, one wording: the event, the tail of `coach_live` ("刚才值得说的：…"), and the page
timeline all read `this.moments`, which only `CoachWorld.speak()` writes.

Rules:

1. **Never push a moment outside `speak()`.** It is where the gate lives; bypassing it produces the
   "same fact said twice" bug the gate exists to prevent.
2. **Do not add a read tool to carry broadcasts.** A broadcast is something it says, not something you
   query; another read tool just makes the model call it every 2 seconds.
3. The gate is rebuilt only when a match **starts from outside** (`previous.kind !== 'in-game'`).
   `Reconnect` still judges as in-game, so a dropped connection keeps the same gate and does not replay
   the opening line. Do not key this on `gameId` alone — the client sometimes does not give one.
4. A rejection from the gate is not a failure. Silence is part of the design; do not log it as an error
   and do not retry the same moment.
5. New templates go through `tests/voice.test.ts` first: forbidden-word assertions and the ≤40-character
   bound are the guard rail, not a review habit.

---

## The icreate log (`icreate.ts`)

The ARAM Mayhem candidate list exists in no official interface. The mainland client's `icreate-sdk`
writes game events to `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log`, one AES-128-CBC line each.

- Key derivation: `sha256('10014' + puuid)` hex, **first 16 characters taken as UTF-8 bytes** = key, IV
  same as key. (`deriveKey`)
- Events that matter: `693` (`astAugments[]`, candidates in card order), `694` (`dwAugmentIndex`, the
  pick), `696` (all players' picks — **parsed but deliberately unused**), `631` (the roster — read for
  the local player's own hero/rank only; it also carries the other nine players' PUUIDs, which must never
  be parsed, stored or sent).
- The log is a **cross-game global stream** — it contains TFT events too, so reads are filtered per game
  and per net id. Net ids are **reassigned every game**, never cached across games.
- `693` re-pushes the whole list on every reroll; identical repeats are dropped in `mayhem.ts`. A round
  ends on an all-empty `693`, not on a timer. An offering older than 60s is reported as expired.

`mayhem.ts` is the state machine over these events (`MayhemTracker`), and `world.ts` starts it while a
Mayhem game is in play and keeps it through settling (`gamestate.ts` decides both).

---

## External data (`sources/`)

The **only** outbound network in this World, gated by `onlineTables` and funnelled through
`sources/allowlist.ts` (`assertAllowedUrl`). Five hosts:

- `game.gtimg.cn` — the augment table (`kiwi_augments.json`), keyed by `name_en` (matches `szAugmentName`).
- `mlol.qt.qq.com` — the 101 win-rate board (`fuwen_aram_rune_rank_v2`), keyed by augment id.
- `raw.githubusercontent.com` — `czgreat/aramhex-data` only: `latest.json`, `heroes.json`,
  `hero_augments.json`. Per-champion board and champion × augment matrix, **CC BY-NC 4.0**, attributed in
  every output.
- `api-hc.metatft.com` — TFT `comps_stats`, `comps_data`, `comp_augment_tiers`. Augment **tiers only**;
  TFT policy forbids showing augment win rates. Requires `Origin` / `Referer` headers.
- `raw.communitydragon.org` — `cdragon/tft/zh_cn.json` only (24 MB; one set kept, cached 48h).

No PUUID, summoner name or match id is ever sent — `tests/allowlist.test.ts` asserts both the host list and
that the URLs carry no identifier. All of this is optional: with it the tools add names and rates, without
it they say which table was not reached. An augment the table has not caught up with (measured:
`Overextender`) is reported as **资料表未收录**, not approximated — new augments always land in the client
before the table.

Every output that quotes one of these ends with `sourceLine(...)` — URL + fetch time (+ licence). That is
M6.1's requirement; do not drop it when adding a new data source.

---

## Global rules (apply to every change)

These are the invariants from `任务清单.md` §"全局规则" — read that section before starting:

1. `GET` only, loopback address only. The only exception is the ready-check accept (`autoAccept`, default
   off). Outbound traffic is limited to the five hosts in `sources/allowlist.ts`.
2. Unknown mode / stage / queue → 未识别, never echo the raw value.
3. Missing field → 客户端没给, never `0` or empty string.
4. Tool descriptions in English, human-facing receipts in Chinese (repository convention).
5. External data always carries its source and fetch time; staleness is stated, never silent.
6. No screenshots, no memory reads; M4.6 OCR is the only exception and it is not being built.
7. Advice is generated by the model from data at hand; the package ships no version-pinned "must-pick" list.
8. No opponent board or pool tracking — Riot's TFT policy names scouting as a disallowed use. A pool
   calculator may count only what the player can see, with opponent counts typed in.
9. Augment win-rate display is a Riot-restricted item — the League Game Policy forbids it in any website,
   application or overlay. Default posture is "mainland China, local, non-commercial"; `hideAugmentWinRates`
   removes the rates and the ranks derived from them. Read `合规边界.md` before publishing.
10. Display slots are 1-based. The log's indices stay 0-based; `format.ts` owns the only conversion.

## Conventions specific to this codebase

- **Chinese comments are normal** in this package — most explanatory comments and the `mayhem` sections
  are written in Chinese. Match the existing style where you add to those areas; the top-of-file module
  doc comments are English.
- **Injectability over globals.** Every side effect — the HTTP GET, credential lookup, process check,
  external fetch, the log read — is injectable through a `deps` object (see `CoachWorld`'s `CoachDeps`,
  `AugmentSource`'s constructor, `readRunningProcesses`'s `run`). Tests replace these instead of hitting
  a client or the network. Keep new I/O behind the same seam.
- **Pure functions for anything assertable offline.** `modes.ts` (normalization), `lcu.ts` (parsing),
  `icreate.ts` (decrypt/parse), `mayhem.ts` (state machine) are all pure and unit-tested. The polling
  orchestration in `world.ts` is tested with a `FakeClient`, not a live one.
- **Failure is a sentence, not a sentinel.** A source that fails reports "拿不到 + 原因"; it never
  returns an empty array or `0` pretending to be data, and never caches an error as if it were a result.
- **A World's settings are drawn by the World, not by the host.** The host's `ConfigGroup` machinery
  (`bot.ts` `configGroups()`) only renders **bot / persona / provider** config; `worlds.<id>` has no form
  of its own and `WorldDefinition` has no field for one. So each page ships its own `config` panel and
  writes through `ctx.persist()`; the server validates every field rather than trusting the page. R1 once
  assumed otherwise and the switches were unreachable until P4.
- **Never hand `ui.fmt.clock()` a `toISOString()` value.** It slices characters 11–19 and deliberately
  avoids `new Date()` so no offset creeps in — its contract is "the server already sent wall-clock time".
  Format in `ctx.timezone` on the server (`clockLabel()`) and send a label; keep the UTC instant in its
  own field for anything that parses it. Getting this wrong reads as a silent 8-hour error.

---

## Reading the code with codegraph

`.codegraph/` holds a symbol graph of `src/`, `tests/` and `scripts/` (77 files, ~1.7k nodes, ~5.2k
edges). It is a **navigation aid, not an authority**: no rule in this file is relaxed because the graph
says so. Everything in `.codegraph/` except its own `.gitignore` ignores itself, so the database is
never committed.

```bash
codegraph status                          # must print "Index is up to date" before trusting a query
codegraph sync                            # after adding / renaming files (incremental, a few seconds)
codegraph index                           # full rebuild when the database is stale or corrupt
codegraph query <name>                    # where a symbol lives, and what kind it is
codegraph node --file src/world.ts        # one file's symbol table + who depends on it
codegraph node <symbol>                   # one symbol's source + caller/callee trail
codegraph explore "<area>"                # relevant symbols' source + call paths in one shot
codegraph callers | callees <symbol>      # direct upstream / downstream
codegraph impact <symbol> -d 2            # what is affected by changing this symbol
codegraph affected src/x.ts -f "tests/**/*.test.ts" -q   # which tests to run
```

If `codegraph` is not on `PATH`, the Windows build lives at `F:\Tools\codegraph-win32-x64\bin\codegraph`.

Rules:

1. **Ask the graph where something lives before opening files by name.** `query` plus
   `node --file` answers "which module owns this" in one call; guessing from the layout has cost an hour.
2. **Run `impact` before touching a shared symbol.** `CoachWorld` is ~140 symbols / 68 KB and is
   imported by `config.ts`, `definition.ts`, `index.ts`, a probe and the tests — its impact set is the
   whole poll loop. Use the result to decide whether a change belongs in `world.ts` at all or in a pure
   module beside it (`gamestate.ts` and `voice/*` were both carved out that way, each with its own tests).
3. **`affected` picks the test subset; `npm run verify` is still the gate.** The graph only follows
   static imports — it cannot see the behavioural contracts asserted in `describe` blocks and knows
   nothing about `describe.json`. Never report a change as verified on `affected` alone.
4. **`cycles` has one known false positive here.** `tsconfig` maps `cortico/*` → `vendor/cortico/src/*`;
   the graph resolves `cortico/world.ts` by suffix to `src/world.ts`, which manufactures
   `config.ts ↔ world.ts` and drags every indirect importer into the same group (it currently reports
   one group of 17 files). Re-deriving the graph from **relative** imports (Tarjan) gives **0 cycles**.
   Do not "fix" a cycle this command reports without reproducing it from `./` imports first.
5. **The index does not cover `vendor/cortico` or `node_modules`** (both junctions). Do not index, read
   or edit them; they belong to the host.
6. **`sync` after adding or renaming a file**, or `query` keeps answering with the old signature — the
   symptom is "No results found" for a function you just wrote.
7. **The graph records structure, not intent.** The 404 rule, the timer budget, the injection seam and
   `合规边界.md` are prose here for a reason: the graph can tell you who calls `lcuGet`, never whether a
   second write path is allowed. When the two disagree, this file wins.

---

## Working on it

This package is developed **outside** the Coopanion monorepo and carries its own config. Both
`vendor/cortico` and `node_modules` are junctions into Coopanion, so there is no install step.

```bash
npm run check-api   # framework version + contract version vs framework-pin.json
npm run typecheck   # tsc -p tsconfig.json --noEmit
npm test            # vitest run (21 files, 327 tests)
npm run describe    # regenerate describe.json from the definition
npm run verify      # all four, in that order
```

`describe.json` must be regenerated after any change to the tools or events; `npm run describe` must run
clean with no warnings.

### Following a framework bump

`vendor/cortico` is a junction, so a framework upgrade on the host side arrives here silently, and the
loader matches `cortico.api` **exactly** (`EXTENSION_API_VERSIONS` in the framework's
`extensions/manifest.ts`) — there is no compatibility window to negotiate. `framework-pin.json` records the
framework version and contract this tree was last verified against. `scripts/contract-check.ts` holds the
comparison as a pure function (nine cases in `tests/contract.test.ts`); `scripts/check-contract.ts` reads
the files, prints, and exits non-zero on any mismatch.

The order is fixed: bump the vendored framework → `npm run verify` → only once it is green, update
`framework-pin.json`. Editing the pin first just turns the check off. `check-api` cannot see one class of
break: the WebUI-side interface names (the framework once renamed `console` to `webUi`), so open the page
once after any framework change.

### Probing a live client

The `scripts/` directory holds one-shot probes, run with `npx tsx` on a machine with the client open:

```bash
npx tsx scripts/probe-credentials.ts   # which channel supplied the port, and what it is (no password)
npx tsx scripts/probe-session.ts       # raw gameflow session + queue rows, for when a field goes missing
npx tsx scripts/probe-state.ts         # coach_state / coach_health as a real client would answer
npx tsx scripts/probe-icreate.ts       # whether the log decrypts, and the event-id histogram
npx tsx scripts/probe-tft.ts 1100 3    # metatft board + static table + pool, end to end
npx tsx scripts/watch-mayhem.ts        # tail the log, print each offering with win rates
npx tsx scripts/watch-modes.ts         # watch the LIVE host instance across every game mode
```

`probe-state.ts` takes extra tool names: `npx tsx scripts/probe-state.ts coach_tft_comps` runs that tool
through the same code path the World uses. `watch-modes.ts` is different — it does not run our code at
all; it reads the running host's `status` panel, `/api/events?source=coach` and the lamps, then writes
`logs/mode-sweep-*.jsonl` / `.md`. Use it to verify the *loaded* instance; use the probes to verify the
*source tree*.

The `probe-*` scripts are diagnostics, not part of the shipped package. Keep them read-only and free of
secrets.

### Reloading the host after a source change

`/api/worlds/restart {"id":"coach"}` rebuilds the World instance, but **it does not re-import the
module**: `extensions.ts` calls `import(pathToFileURL(entry).href)` with no cache-busting query, so the
ESM module cache keeps the first evaluation for the life of the process. A source change therefore
needs a full Coopanion restart — the instance-restart path only re-reads `worlds.coach` config and
runtime state. Symptom of forgetting: a fix is green in `probe-*.ts` (fresh process) but the host still
answers the old way.

---

## Status and next steps

The ordered plan, per-task acceptance criteria, and the live-verification findings (V1–V6) live in
`../任务清单.md`. Done: M1, M2.1–M2.7, M3.1–M3.7, M4 (incl. M4.7), M5.1–M5.4 and M5.6–M5.9, M6.1–M6.4,
M6.6, M6.7, M7.1–M7.6, P1–P3, R1 and R2. Every item is closed except two that are closed **by decision**
rather than by work: M4.6 (OCR fallback — the log route is faster) and M5.5 (TFT board input — the pool
calculator and comp board come first).

M6.5 is settled: this stays a **host extension, not part of the host**, under a strict
`AGPL-3.0-or-later`. `集成方案.md` records the reasoning (option B — moving into the monorepo — was
rejected) and the framework-bump gate described above. The partner board needs no follow-up: 101's
endpoint returns an empty string for every parameter combination we could derive, and aramhex ships no
partner data, so there is no source and therefore no line in the output.

Before starting a task, flip its status in that file; before calling it done, write the acceptance result.
`lol/` and `LeagueAkari/` are **reference projects only** — they are not part of this World's build and must
not be edited here.

### From `2026-11-26设计文档.md`: what has landed

The design doc re-cuts the whole World by **what the person is playing** (`rift` / `aram` / `tft` /
`none`) and adds a speaking layer. The first batch is in:

- `SH1` — `modeLineOf` / `modeLineDetail` / `modeLineLabel` in `modes.ts`, one assertion per bucket.
- `SH4` — `src/voice/` (Moment, gate, templates), the `coach.moment` event, and the `coach_live` tail.
- `TF1` — `TftLogWatcher` in `tftlog.ts`: an offset instead of a 2 MB re-read every two seconds.

Baseline after this batch: `npm run verify` green, **7 tools / 5 events**, 21 test files / 327 tests.

Not started from that document: in-match event sources (`SR3` / `AR5`, gated on `V7` / `V8`),
`coach.result` + `coach_result` (that is what makes 8 tools / 6 events, phase E), TFT phase beats
(`TF3`–`TF6`), the page timeline, and the voice switches (`SH6`: `voice.level`, `voice.<line>`). The
per-line budget numbers those switches will pick from already live in `VOICE_BUDGETS`.
