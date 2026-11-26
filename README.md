# cortico-world-coach

A Cortico World that tells Coo which League of Legends or Teamfight Tactics mode the person is in,
which three ARAM Mayhem augments are on their screen right now, what the draft looks like, what the
running match's own numbers are, and which TFT comps are strong right now. Built for the mainland China
client, where the mode data and the Chinese tables live.

## What it does today

One poller reads `/lol-gameflow/v1/session` every few seconds and keeps the stage, the mode, the queue,
the game version, and — once a match is running — that match's id and clock. A second, faster loop tails
the client's own local event log but **only while an ARAM Mayhem game is in progress**, because the
three cards are on screen for just 5–6 seconds before the person picks.

| Tool | Answers |
|---|---|
| `coach_state` | Stage, mode, queue, version, and the current match's id and elapsed time — or that the client cannot be reached |
| `coach_health` | Credential source, version, queue list, champion table, augment watcher, auto-accept state, win-rate compliance mode, TFT tables, in-match access, last answer, current error |
| `coach_augments` | The three augments on screen now — each one's record **with this champion**, its global win rate and rank — plus both teams' champions; or the one already picked; or that there is none |
| `coach_advice` | Pre-game advice for the queue: for ARAM/Mayhem the full selectable pool (mine / bench / teammates) with board evidence; for the Rift the draft, the unfilled positions and the composition gaps, with no win-rate source claimed |
| `coach_live` | In-match facts: own gold/level/stats, both teams with level, KDA, CS and item value, recent objective events, and — in ARAM/Mayhem — both sides' best board rank |
| `coach_tft_comps` | Pre-game TFT comp board: average placement, top-four rate, win rate, sample size, units with cost, traits, augment **tiers** (no win rates) |
| `coach_tft_pool` | TFT pool: copies of one champion left after your holdings and a hand-typed opponent count, plus hit chance when a shop-odds table is configured |

Five events: `coach.phase` once per stage change, `coach.augment` once per new set of three,
`coach.advice` up to twice per game in champion select (once when the candidate list arrives, once when the
可用 bench arrives), `coach.gameover` once when the match ends — carrying the match id and the queue,
because the client drops `gameData.gameId` as soon as settling starts — and `coach.moment`, one
ready-to-say sentence when a match starts and whenever a new set of three augments appears. A `moment`
is meant to be spoken as written; its numbers travel alongside it so they can still be rephrased. It is
also echoed at the end of `coach_live` ("刚才值得说的：…") for anyone who missed the push.

### ARAM Mayhem choices

The candidate list is not in any official interface. In the mainland China client the `icreate-sdk`
component writes game events to `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log`, one AES-128-CBC
line each; the key is derived locally from the person's own PUUID (`sha256('10014' + puuid)`, first 16 hex
characters taken as UTF-8 bytes, same value used as IV). Three event ids matter:

| Event | Carries |
|---|---|
| `693` | `astAugments[]` — the three cards, in card order, `szAugmentName` empty where a slot is not filled |
| `694` | `dwAugmentIndex` — which card was taken |
| `696` | every player's picked augments, keyed by hero net id (parsed, deliberately unused) |
| `631` | the roster: hero, team, whether it is the local player, rank — **the source of "who is on which side"** |

`631` also carries every player's PUUID. It is **not parsed, not stored, not sent**; the roster kept in
memory is four fields per player (hero, team id, local flag, rank) and the summoner name is dropped at the
parse boundary.

A round is considered over when an all-empty `693` arrives, not when a timer expires. The client pushes the
same list twice, so identical repeats are dropped. An offering older than 60 seconds is reported as expired
rather than as "on screen".

Card slots are 0-based in the log and 1-based on screen; the conversion happens once, in `format.ts`
(`slotLabel`), and the tests assert that "位0" never appears.

### Where the numbers come from

| Source | Used for | Licence / limit |
|---|---|---|
| `game.gtimg.cn` `kiwi_augments.json` | augment Chinese name, rarity, text, numeric id | official asset file |
| `mlol.qt.qq.com` `fuwen_aram_rune_rank_v2` | global augment win rate / rank / pick rate | unofficial endpoint, daily snapshot |
| `raw.githubusercontent.com/czgreat/aramhex-data` `latest.json` + `heroes.json` | per-champion ARAM win rate, rank, pick rate, sample size | **CC BY-NC 4.0**, non-commercial, attributed in the output |
| `raw.githubusercontent.com/czgreat/aramhex-data` `hero_augments.json` | champion × augment win rate and sample size (2.4 MB, preloaded in the background at match start) | same |
| `api-hc.metatft.com` `comps_stats` / `comps_data` / `comp_augment_tiers` | TFT comp placement / top-four / win rate, units, traits, augment tiers | unofficial endpoint; augment **tiers** only, never win rates |
| `raw.communitydragon.org` `cdragon/tft/zh_cn.json` | TFT unit and trait Chinese names, costs (24 MB, one set kept) | Riot's own static data |

Every output that quotes one of these ends with a `来源：` line carrying the exact URL and the fetch time;
the aramhex licence is repeated in the output itself. `low_sample` from upstream is carried through as
「样本偏少」 instead of being silently ranked as strength.

The champion-specific figure is preferred for ranking; when it is missing for any of the three cards the
comparison falls back to the global board and **says so**.

### Is the match still on?

`src/gamestate.ts` collapses the client phase into three states, and every tool, event and the page use
that one answer instead of each writing its own `phase === 'InProgress'`:

| Phase | State |
|---|---|
| `GameStart` / `InProgress` / `Reconnect` | in a game |
| `WaitingForStats` / `PreEndOfGame` / `EndOfGame` / `TerminatedInError` | ended, settling |
| `None` / `Lobby` / `Matchmaking` / `ReadyCheck` / `ChampSelect` | not in a game |

Measured on the mainland client (16.23, 2026-11-26): a Mayhem game goes `InProgress → PreEndOfGame →
EndOfGame → None` and does **not** pass `WaitingForStats`; `gameData.queue` is still there while settling
(so the mode stays nameable) and only clears at `None`; `gameData.gameTime` is **absent** in-game, so it
cannot serve as a clock or an end signal; `/lol-end-of-game/v1/state` answers 404 in-game and 200 while
settling, which is why it is a corroborating call rather than the trigger; and `icreate`'s `646` is a
periodic in-game snapshot (every 3–8 s), **not** an end event.

Two consequences worth knowing: the augment watcher keeps its last round through settling, so
`coach_augments` can still answer "what did I pick" for the minute after the game, and only drops the
tracker back in the lobby (net ids are reassigned every game).

### Draft, recommendation and in-match

`coach_advice` reads `/lol-champ-select/v1/session` (both sides' picks, bans, positions) and
`/lol-lobby-team-builder/champ-select/v1/subset-champion-list` (a bare id array). In ARAM and Mayhem the two
lists are **different things and both are kept**: the *candidate list* (`subset`) is what this round lets you
choose, and the *bench* (`benchChampions`) is the row the client labels 可用 — who you can still swap to after
picking. Treating them as either/or drops the bench whenever the subset is non-empty, which is exactly why the
可用 row never reached the output while the client clearly had it.

Advice therefore arrives in stages: one push when the candidate list shows up (which of these ranks highest,
with the sample size), and one more when the bench shows up (who beats the current pick). Each stage is pushed
at most once per match, keyed `gameId + stage`; if neither list ever arrives, an `open` push goes out after
`ADVICE_WAIT_MS`. Changing champions does not re-push, and leaving the stage clears the record.

- **ARAM / Mayhem**: the pool is split into *mine / candidates / bench / teammates'* and de-duplicated
  (candidates win a tie, so the same champion is not reported twice); each of the top three gets its board
  rank, win rate and sample size, and anything the board has not caught up with is named explicitly instead
  of being ranked. Two extra lines answer the two stages: the strongest candidate, and who on the bench beats
  the current pick. The enemy side is reported as unavailable — it genuinely is, before the game starts.
- **Rift**: the draft, the unfilled positions, and a composition read built **only** from the client's role
  tags (tank / fighter / mage / marksman / support). No win-rate number ever appears in that bucket, and no
  champion is named as a must-pick.
- **In match** (`coach_live`): in ARAM/Mayhem it adds both sides' best board rank and the gap between them.
  It does not say who to fight or how — that judgement needs KDA, items and gold, which the model gets
  separately.

`coach_live` reads `https://127.0.0.1:2999/liveclientdata/*`: `allgamedata` (clock, map), `activeplayer`
(gold, level, stats, ability levels), `playerlist` (both teams, level, KDA, CS, items) and `eventdata`
(dragons, Baron, Herald, turrets, kills). Enemy gold is **not** exposed by the client; the number shown for
items is the sum of visible item prices and is labelled as an estimate. Nothing here is a command.

### Teamfight Tactics

`coach_tft_comps` reads the public metatft board for the queue the client is in (1100 ranked, 1090 normal),
using the tier the client reports and falling back to all tiers — saying so — when it cannot. The payloads
are joined locally: `comps_stats` gives the eight placement buckets (average, top-four and win rate are
computed from them, not taken from a second field with a different sample), `comps_data` gives units and
traits, `comp_augment_tiers` gives augment tiers. `cdragon/tft/zh_cn.json` turns the apiNames
(`DA_18_Cassiopeia`) into Chinese names and costs; an id the table does not have is marked 资料表未收录.

`coach_tft_pool` only counts what the player can see: total copies for the champion's cost tier, minus the
player's own holdings and an opponent count typed in by hand. The shop-odds table is **not** in the
client's static data, so it is never invented — with no `tftShopOdds` configured the tool reports copies
only; with one configured it reports the chance that one refresh shows at least one copy.

### Queues

The queue list is read once per client launch — from `/lol-game-queues/v1/queues` when the client serves it
(type and ranked flag), otherwise from `/lol-game-data/assets/v1/queues.json` (name and mode group). It is
re-read only when a different client writes a lockfile, so the poll loop stays at one request.

Queue ids are classified into the buckets advice is routed by. Ids are stable across languages and patches;
names are not, so nothing matches on names for the queues the table knows.

| Bucket | Queues | Advice bucket |
|---|---|---|
| `ranked-solo` | 420 | Rift: facts + composition gaps |
| `ranked-flex` | 440 | Rift: facts + composition gaps |
| `normal` | 400 | Rift: facts + composition gaps |
| `aram` | 450 | champion pool + board |
| `mayhem` | 2400, 2401, 2403, 2405, 2410, 2450 | champion pool + board + augment board |
| `tft-ranked` | 1100 | TFT comp board |
| `tft-normal` | 1090 | TFT comp board |
| `tft-other` | 1110 (tutorial), 1130 (Hyper Roll), 1160 (Double Up) | TFT comp board (queue not distinguished) |
| `arena` | 1700, 1701, 1704, 1710, 1720, 1731, 1732, 1740, 1750 | none |
| `other` | everything else, including 0 (custom) | none |

A queue the table does not know falls back to its type string, then to its mode group, and only then to
`other` — so a queue added by a future patch still lands in a sensible bucket. `npx tsx
scripts/probe-queues.ts <queues.json>` prints how a dump classifies.

## Boundaries

- The client API is reached on `127.0.0.1`, at the port its credentials name. **One** write request exists:
  `POST /lol-matchmaking/v1/ready-check/accept`, only when `autoAccept` is on (default off). Everything
  else is `GET`.
- Credentials come from the client's lockfile when it writes a usable one, and otherwise from the client's
  command line. Three argument shapes are accepted: `--app-port` / `--remoting-auth-token` (LoL client,
  overseas `TFT.exe`), and the TFT standalone client's single-dash `-LeagueClientPort` /
  `-LeagueClientAuthToken`. The mainland China WeGame install ships **0-byte placeholder lockfiles**, so the
  command line is the normal path there. Only the process arguments are read — no memory, no window, no input.
- Three client process names are recognised: `LeagueClientUx.exe`, `TFT.exe`, and the mainland TFT
  standalone pair `TFTTencentClient.exe` / `TFTTencentClient-Win64-Shipping.exe`. The TFT client reuses the
  **same** LCU port as the LoL client (measured: both report 49212), but nothing about its lobby or matches
  shows up in gameflow — measured with TFT open: `phase` stays `None`, and `/lol-gameflow/v1/session`,
  `/lol-lobby/v2/lobby`, `/lol-matchmaking/v1/ready-check` and every `/lol-tft/v1/*` path answer **404**.
- The one channel that does move is the account's presence: `/lol-chat/v1/me` → `lol.gameStatus`. It is read
  only while the TFT process is up and LoL itself is not in a match, and `gameStatus === 'inGame'` is the
  whole test (`src/tftclient.ts`). Never `queueId`: back in the lobby the client keeps the *previous* match's
  `queueId` / `gameMode` / `gameId`, so judging on those would announce a match that already ended. When the
  field is missing the answer is "cannot read the status", not "in the lobby".
- Auto-accept therefore cannot key on `phase === 'ReadyCheck'` either: with TFT that phase never arrives. It
  polls `/lol-matchmaking/v1/ready-check` instead and presses accept when that answers `state: InProgress`
  with `playerResponse: None` — phase is only the cheap shortcut that skips the extra request.
- No screen capture, no reading game memory, nothing about other players beyond the champion they are on.
  TFT opponents' boards and shops are never read; the pool calculator takes their counts by hand.
- Five external hosts, only when `onlineTables` is on and only with plain `GET`: `game.gtimg.cn`,
  `mlol.qt.qq.com`, `api-hc.metatft.com`, `raw.githubusercontent.com` (only `czgreat/aramhex-data` paths)
  and `raw.communitydragon.org` (only `cdragon/tft` paths). `src/sources/allowlist.ts` refuses anything
  else before a request is made. No PUUID, summoner name or match id is sent.
- A mode, stage or queue that is not in the tables is reported as 未识别 rather than echoed.
- A field the client does not answer is reported as 客户端没给, never as `0` or an empty name.
- **Augment win rates are a policy problem, not a taste problem.** Riot's League Game Policy states that
  products cannot display win rates for augments in any website, application or overlay. This build is for
  **mainland China, local, non-commercial** use; setting `hideAugmentWinRates` removes every augment win
  rate and every rank derived from one. Read `合规边界.md` before publishing anything.

## Configuration

The page has two tabs: **对局状态** (live state) and **设置**, where the switches below that matter day to
day are drawn — the same ones this table lists, so the file and the form cannot disagree. Everything lives
under `worlds.coach` in `config.json`; the form writes through `ctx.persist()`, so a change takes effect
immediately and needs no restart.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Mounted by the bot declaration or the deployment config |
| `lockfile` | `""` | Absolute path to the client's lockfile; empty tries the known paths and then the process command line |
| `pollSeconds` | `2` | Interval between two reads of the gameflow |
| `mayhem` | `true` | Read the local icreate log for the three ARAM Mayhem choices |
| `mayhemLog` | `""` | Path to that log; empty uses `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log` |
| `onlineTables` | `true` | Fetch the public augment, aramhex, metatft and CommunityDragon tables |
| `autoAccept` | `false` | Press accept on the ready check. The only write request; see `合规边界.md` |
| `autoAcceptDelaySeconds` | `0` | Delay before accepting, clamped to 0–10 |
| `hideAugmentWinRates` | `false` | Compliance mode: hide augment win rates **and** ranks; set it before sharing a build |
| `tftShopOdds` | `""` | JSON shop-odds table for the pool calculator, e.g. `{"8":[0.18,0.25,0.32,0.22,0.03]}` |

## Still open

- **TFT board input** (M5.5): typing a board for positioning advice was deliberately postponed; the pool
  calculator and the comp board come first.
- **Rift win rates**: there is still no trustworthy public source, so that bucket keeps giving facts and
  structure only. Nothing is borrowed from ARAM.
- **How this ships**: decided — this is a **host extension, not part of the host**. It stays in its own repo
  and the host links to this source tree instead of copying it; the licence stays strictly
  `AGPL-3.0-or-later`. Following a framework bump is gated by `framework-pin.json` + `npm run check-api`
  rather than by anyone remembering. Reasoning and the discarded alternative are in `集成方案.md`.

## Probing a live client

```bash
npx tsx scripts/probe-credentials.ts   # where the port and password came from
npx tsx scripts/probe-state.ts         # coach_state / coach_health as printed against a real client
npx tsx scripts/probe-icreate.ts       # whether the log decrypts, event id distribution
npx tsx scripts/watch-mayhem.ts        # tail the log, print each offering with its win rates
npx tsx scripts/probe-aramhex.ts 238   # aramhex champion board; --matrix also pulls the 2.4 MB matrix
npx tsx scripts/probe-tft.ts 1100 3    # metatft board + static table + pool output, end to end
```

## Working on it

This package is developed outside the Coopanion monorepo, so it carries its own config:

```
cortico-world-coach/
├── tsconfig.json        standalone; `cortico/*` resolves to ./vendor/cortico/src/*
├── vitest.config.ts     same alias at run time
├── framework-pin.json   the framework version + contract this tree was last verified against
├── vendor/cortico/      junction → G:\AI\_Projects\Coopanion\vendor\cortico (the pinned framework)
└── node_modules/        junction → G:\AI\_Projects\Coopanion\node_modules (typescript, vitest, tsx)
```

Both junctions exist so the package type-checks against the same framework version Coopanion ships, with
no install step. Replace them with a real `npm install` once this directory gets its own dependency
lockfile; the only non-registry dependency is the framework itself.

Because `vendor/cortico` is a junction, a framework upgrade on the host side reaches this tree silently. The
host's loader matches `cortico.api` **exactly**, so there is no compatibility window to negotiate —
`framework-pin.json` records what this tree was verified against and `npm run check-api` compares it with
the live framework (`EXTENSION_API_VERSIONS`), failing loudly instead of letting the extension quietly stop
loading.

```bash
npm run check-api   # framework version + contract version vs framework-pin.json
npm run typecheck   # tsc -p tsconfig.json --noEmit
npm test            # vitest run
npm run describe    # regenerate describe.json from the definition
npm run verify      # all four, in that order — the only gate before merging
```

After bumping the framework: run `npm run verify`, and only once it is green update `framework-pin.json`.
Doing it the other way round just switches the check off.

## Licence

`AGPL-3.0-or-later`, strictly — see [`LICENSE`](./LICENSE) and [`LICENSING.md`](./LICENSING.md). The
vendored framework keeps its own MIT licence, and the `aramhex-data` tables are **CC BY-NC 4.0**, which
forbids commercial use regardless of what this project's own licence would otherwise allow.
