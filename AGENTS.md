# AGENTS.md — cortico-world-coach

AI agent onboarding guide. **本文件只存项目规则**：怎么在这个仓库里工作（codegraph、
构建与验证、框架升级、实机探测、任务状态维护）。**程序规则（程序逻辑：取数、判定、输出、
行为不变量）在 [`docs/程序规则.md`](docs/程序规则.md)**，动代码前两边都要读。

项目背景：这是 Coopanion 的一个 **Cortico World** 扩展，面向国服 WeGame 客户端，把 LoL / TFT
的当前模式与队列、海克斯大乱斗三选一、阵容与局内数据告诉 Coo。范围与行为边界见程序规则文档。

---

## 程序规则文档（`docs/程序规则.md`）

程序规则承载 World 的实际行为与不可回退的约束：定时器与旁路读取、LCU 取数（含 404 规则）、
模式归一化、播报层、ARAM 线、icreate 日志、外部数据源与来源行、全局规则、代码惯例。
本文件不复制这些内容。

- **何时读**：任何涉及行为、取数、判定、输出文案、合规口径或架构改动的活儿，先读那份文档。
- **何时改**：程序逻辑或行为不变量变了（新增/改一个定时器、端点、状态机、话术来源、输出口径、
  白名单等），同步改那份文档的对应小节；只改代码不改规则视为未完成。
- **改完在这里记一行**：日期 + 改了哪条 + 对应任务，让下一次改动知道规则有更新。
- **冲突口径**：工作方式以本文件为准，程序行为以 `docs/程序规则.md` 为准；per-mode 工作与设计
  文档冲突时按 `docs/2026-11-26设计文档.md` §8.5 的约定处理。

| 日期 | 程序规则更新 |
|---|---|
| 2026-11-26 | 初始拆分：原本文件的程序逻辑章节（What this is / Repository layout / Timers / LCU / Normalization / Speaking / ARAM / icreate / External data / Global rules / Conventions）整体迁入 `docs/程序规则.md` |
| 2026-11-27 | 局内通道从「乱斗专属」改为峡谷 + 乱斗共用（`syncLiveVoice`，名单按线取：乱斗每拍、峡谷一局一次）；新增峡谷线一节（`SR3`/`SR4`、0–10 分钟白名单、大龙出生 milestone、`InhibKilled` 入解析）；说话层补 `events.ts` 共用读法与 `voice.level` 档位（`SH6`）；新增野区计时一节（`SR5`、`objectiveRules` 默认空、版本只比前两段、巢虫 / 河蟹明说不给、可选 `objectiveCallout`） |
| 2026-11-27 | 锻造器（铁砧）不参与推荐（`AR10`，三处入口 + 排序分母 + 三张全锻造器时整条不说）；`voice.level` 两个入口都做校验（拼错按 `normal`，不当成 `off`） |
| 2026-11-27 | 设置页补全个性化项（`voiceLevel` + 三条线覆盖 + `objectiveRules` / `objectiveCallout` + `pollSeconds`）：档位文案与选项由服务端随快照下发、`voiceEffective` 服务端算、`save` 回 `dropped` 点名被拒的键、`pollSeconds` 保存即重排定时器；顺带修 `speakAramAdvice` 赛前闸门不读档位（`off` 曾只关掉局内） |
| 2026-11-27 | 峡谷赛前从「没有可信胜率源」改为 101 分路榜（`SR2`，`sources/rift-rank.ts`，`lane` 必须大写、版本退档要写进 note），BP 给榜前五 + 我这一格的名次 + 两组「还没被禁」名单，不做自动禁选；新增 `SR8` 反作弊面一节（进程枚举降频 5s→20s、局内不加探针/覆盖层、掉线诊断顺序） |
| 2026-11-28 | 赛后一页落地（`SH7` / `SR6`）：`coach.result` 一局推一次（与 `coach.gameover` 同一拍）、`coach_result` 回看；四段「结果 / 我 / 双方 / 一句」，伤害占比与伤转沿用 `eogDamage.ts` 口径（缺分母为 `null` 并写原因）；结算面板最多试 5 次、每次 2 秒，读到就冻住；顺带把赛前分路榜的编号从 `SR6` 校正为 `SR2`（§4.6/§12 的 `SR6` 一直是赛后明细） |
| 2026-11-28 | 云顶线开口（`TF3`–`TF5` / `TF8`）：`src/voice/tft.ts` 从日志事实产 Moment（确认框 / 进局 + 问「走哪套」/ 首次选秀 + 问「几人口」/ 强化窗口，20 秒窗口去抖、`ChoiceCount=0` 不推、`quiet` 档不问），云顶闸门与会话同生命周期（会话建、进局重建、离开丢）；局末一页（`TF6` / `TF9`，`src/tfteog.ts`）读 `TFTEoGStats.json` 出「结果 / 我 / 对照 / 一句」，mtime 早于开局按上一局残留处理、名次缺就写「客户端没给」、对照只用已缓存的赛前榜；`coach_tft_comps` 在独立版改用日志队列（原先恒说「不是云顶队列」）、`coach_live` 用 `tftState` 判云顶；页面的时间轴改为运行日志，`moments` 仍随快照下发供巡检用 |
| 2026-11-30 | 撤回野区计时（`SR5` 删除、`SR4` 仅留击杀后那句）：`objective-timer.ts` 与 `objectiveRules` / `objectiveCallout` 全部移除，大龙出生 milestone 一并去掉；峡谷赛前改成三段（进 BP / 轮到我 / BP 结束到载入完成的双方阵容分析，后者用离开选人时缓存的会话），轮到我那一手换成「对位克制 + 己方标签缺口」，并修掉峡谷事件里误插「可用名单还没发」那句 |
| 2026-11-30 | 话术人格化落地（设计文档 §13，`SH9`–`SH11`）：`Moment` 加 `speech` / `hint` 三档（`verbatim` 白名单 = 三选一 + 里程碑，`result` 是台账，其余 `fact` 可带一行「可参考这样说」）；新增 `src/voice/profiles/`（coach / teammate / tablemate / custom，`custom` 读部署目录话术包，坏了回退并写进设置页）；新增 `promptDocs`（`role: 'envPrompt'`）+ `src/ENV_PROMPT.md` 与 `envPromptVars()`（只有 `botName` / 口吻 / 三条线档位，无实时状态、无人格文本）；`coach_live` 回看与页面时间轴改成「事实 + 条数」，不再复述原句 |
| 2026-11-30 | 实机云顶一局（恭喜发财 6080）复盘修的四处：①局末统计按**实测结构**重写（`statsBlock` 包裹、名次叫 `ffaStanding`、棋子叫 `championName`、八行没有本地标记→按 PUUID 认自己，`world.selfId()` 取 `/lol-summoner/v1/current-summoner`），旧解析在真实文件上恒返回 null（测试样例是想象的形状，所以一直绿的）；②`LobbyState` 补 `EndOfGameInterstitial` / `EndOfGameSummary`（之前落到 `unknown`，状态页把结算页印成「大厅」），`Exiting` 与当前状态相同时先清成未知；③棋子名在静态资料没加载时用客户端英雄表兜底（`unitAlias()` + `champions.byAlias`），不再整页 `DA_18_xxx（资料表未收录）`；④确认框那句带上模式名（实机被回「框？我哪个程序的框」）|
| 2026-11-30 | 落地对照结论（`SH13`–`SH17`）：新增 `coach_events` / `coach_ledger_read` / `coach_transient` / `coach_knowledge` 四个只读工具与 `history` / `ledger` / `transient` / `knowledge` / `sanitize` 五个模块。流水换局清空、有界 200 条，上下线**只进流水不投递**；账本自动入账（与赛后一页同一份数据）+ 判重（真号优先，否则模式 + KDA + 时长 ±2s + 12 小时窗口），工具只读、坏行与缺号分别点名；陈旧度按**对局钟**算（暂停不计），只说数据新旧、不硬编码刷新间隔；知识包只读部署目录文件、逐条点名没收下的条目；清洗统一走 `sanitize.ts`（名字 24 / 令牌 64 / 报错 120）；自己阵亡入播报（`ChampionKill` 的受害者是自己，不加请求），但**不报复活秒数**（秒数只在 `coach_transient`）。工具 8→12，`npm run verify` 全绿（34 文件 / 584 用例）|
| 2026-11-30 | 轮询两档 + 退避（`SR9`，`polling.ts`）：`setInterval` 换成 `setTimeout` 链，每拍间隔由 `planPoll` 算——**对局档** `pollSeconds`（`None` / `Lobby` / 空阶段以外一律算对局档，认不出的新阶段宁可多问）、**待机档** `idlePollSeconds`（大厅 + 没凭据）、**退避** 基础 × 2^连错、封顶 `backoffMaxSeconds`。连错只在「凭据在手、问了没答」时累加：没客户端与国服大厅 404 都不算（否则刚打开客户端要多等一分钟）；退避期间档位沿用 `lastPhase`，局内掉线不掉回待机档；一次读通立即归零。`pollOnce` 兜住 tick 抛出的异常，一次坏拍不停摆。`coach_health` 加「轮询：」一行，设置页把「对局中 / 待机 / 退避上限」放成一行；三个键保存即重排（35 文件 / 602 用例）|
| 2026-12-02 | 第二轮审查修复（`docs/代码审查报告-2026-12-01.md` §10）：白名单改 `Object.hasOwn`（原型键不再算「在名单里」）、`tftlog` 两处读用 `readSync` 返回值与 `subarray`；`coach_result` 按 `resultLine`（`rift`/`aram`/`tft`）分派，云顶局末不再被上一局峡谷页盖住；`AugmentSource` 失败后 60 秒冷却、同来源只留一条错误、并发 `load()` 合并；`stop()` 拆成 `resetSession()` / `resetClient()` 两组；话术包保存与读取共用 `isPackFileName()`（`.`/`..` 也拒）；知识包坏 JSON / 读不出返回 `pack: null`；流水阶段键改单调 `phaseSeq`；内存态基线允许 `null`；`tfteog` 的 `err.message` 走 `errorText()`；设置页数字框只挂 `change`。程序规则同步了 `SH13` / `SH15` / `SH16` / `TF6`、External data 与设置页各节（35 文件 / 608 用例）|
| 2026-12-02 | 对外分发口径（进扩展市场）：`hideAugmentWinRates` 默认改为 `true`——新装即合规模式（强化胜率与名次都不显示），关掉才是本机自用；`coach_health` 那一行与设置页说明同步改口，M6.6 那组用例仍显式关掉来验「显示」分支。`package.json` 补齐市场字段（`repository` / `homepage` / `bugs` / `os: win32` / `cortico.icon` / `tags` / `locales` / `publishConfig`），`files` 去掉两份不在根目录的文档；新增 `assets/icon.svg`、`CHANGELOG.md`、`.github/workflows/publish.yml`（tag → npm）与 `RELEASE.md`；README 补「安装」一节并注明仅支持 WeGame 版；作者改为 623Aki（35 文件 / 608 用例） |

---

## Reading the code with codegraph

`.codegraph/` holds a symbol graph of `src/`, `tests/` and `scripts/` (77 files, ~1.7k nodes, ~5.2k
edges). It is a **navigation aid, not an authority**: no rule in this file is relaxed because the graph
says so. Everything in `.codegraph/` except its own `.gitignore` ignores itself, so the database is
never committed.

```bash
codegraph status                          # must print "Index is up to date" before trusting a query
codegraph sync                            # after ANY source edit: add / rename / delete / modify (incremental, seconds)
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
6. **`sync` after ANY code change** — adding, renaming, deleting a file, or editing a symbol/signature
   inside one. The graph is a snapshot: without `sync`, `query` keeps answering with the old signature,
   `impact` misses new callers, and `affected` picks the wrong tests. The symptom is "No results found"
   for a function you just wrote. Run `status` first if unsure — it prints "Index is up to date" only
   when the snapshot matches the working tree; then `sync` (incremental) or `index` (full rebuild, only
   when the database is stale/corrupt). Always `sync` before using the graph to reason about a change
   you just made.
7. **The graph records structure, not intent.** The 404 rule, the timer budget, the injection seam and
   `合规边界.md` are prose in `docs/程序规则.md` for a reason: the graph can tell you who calls `lcuGet`,
   never whether a second write path is allowed. When the two disagree, the program rules win.

---

## Working on it

This package is developed **outside** the Coopanion monorepo and carries its own config. Both
`vendor/cortico` and `node_modules` are junctions into Coopanion, so there is no install step.

```bash
npm run check-api   # framework version + contract version vs framework-pin.json
npm run typecheck   # tsc -p tsconfig.json --noEmit
npm test            # vitest run (28 files, 503 tests)
npm run describe    # regenerate describe.json from the definition
npm run verify      # all four, in that order
```

`describe.json` must be regenerated after any change to the tools or events; `npm run describe` must run
clean with no warnings.

**`dist/` is a build artifact, and `npm run verify` does not rebuild it.** The page loads
`cortico.webUiClient` → `dist/webui.js`, so a change to `src/webui/client.ts` is invisible until
`npm run build` (esbuild → `dist/webui.js` + map) is run and the extension is restarted. The failure mode is
confusing rather than loud: the browser keeps the old bundle while the server has already dropped the old
snapshot fields, so the page renders section titles that read `undefined`. Edit the client → `npm run build`
→ restart → then look at the page. `verify` stays green either way, which is exactly why this belongs in the
list rather than in the "if you remember" category.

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
`../任务清单.md` — note that it still uses the **legacy `M*` / `R*` ids**: the per-mode re-cut (`SH*` /
`SR*` / `AR*` / `TF*`) and its acceptance table are in `docs/2026-11-26设计文档.md`, and §8.5 there maps old
id → new owner. When the two disagree, the design doc wins for per-mode work. Done: M1, M2.1–M2.7, M3.1–M3.7, M4 (incl. M4.7), M5.1–M5.4 and M5.6–M5.9, M6.1–M6.4,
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
- **`AR1`–`AR5`, `AR8`, `AR9`** (phase D, the ARAM line) — `src/voice/aram.ts`: the candidate / bench
  one-liners, the `choice` line's 60s expiry and latency accounting, the `eventdata` tick that turns
  multikill / ace / turret into one short line, the Mayhem-only `choice` rule in the gate, and the
  `coach_health` sentences for both failure states. Details in `docs/程序规则.md`.
- **`AR10`** (anvils are not a decision) — `isAnvilName` / `isAnvilDesc` in `format.ts`, used by
  `augment-view.ts` (the detail lists them as `不参与排序`) and `choiceText()` (they are dropped before
  ranking; all three anvils returns an empty string and the offering is not spoken). The ranking's
  denominator is the number of *rankable* cards, not three.
- **`SH6`** (the voice switches) — `voice.level` plus `voice.rift` / `voice.aram` / `voice.tft` in
  `config.ts`, read through `levelForLine`; `off` / `quiet` / `normal` / `chatty`, where `chatty`
  halves the silence window instead of raising the per-game cap. Both doors validate
  (`isVoiceLevel` for the page patch, `readVoiceLevel` for the hand-edited file): a typo is `normal`,
  never `off`.
- **`SR3`** (phase C, the Rift line) — `src/voice/rift.ts` + `src/voice/events.ts`: first blood
  / multikill / ace / dragon / herald / baron / turret / barracks, the 0–10-minute quiet window,
  and the shared `eventdata` readers ARAM now uses too. `syncAramLive` became
  `syncLiveVoice` (one channel, roster read on a per-line schedule), `InhibKilled` was added to the
  parser, and the opening line waits for `InProgress` instead of speaking on `GameStart`.
- **`SR5` retired 2026-11-30**, together with `SR4`'s baron-spawn milestone: `src/objective-timer.ts`,
  `objectiveRules` / `objectiveCallout` and the settings block are gone. The client has no timer endpoint,
  so every countdown was an inference; the product no longer wants one. Nothing in a Rift match may count
  down to a spawn — a spawn is mentioned only when someone kills it, from the kill event.
- **`SH7` / `SR6`** (phase E, the post-game page) — `src/result.ts`: `parseResultSummary` +
  `resultLines` turn the frozen `eog-stats-block` panel into four sections (结果 / 我 / 双方 / 一句).
  Damage share and damage per gold follow `cortico-world-lol/src/eogDamage.ts`: a missing / non-finite /
  negative field or a zero denominator is `null` with a reason, and a partial team sum is never used.
  `world.ts` reads the panel at most 5 times, 2s apart, freezes the first usable one, and pushes
  `coach.result` once on the same tick as `coach.gameover`; `coach_result` answers with the same string
  afterwards. No panel → the page still goes out with result and duration, saying the panel was not read.

Baseline after this batch: `npm run verify` green, **8 tools / 6 events**, 28 test files / 503 tests.

**2026-11-30 落地对照批（`SH13`–`SH17`）**: four read-only tools (`coach_events` / `coach_ledger_read` /
`coach_transient` / `coach_knowledge`) and five modules (`history` / `ledger` / `transient` / `knowledge` /
`sanitize`), ported against `cortico-world-lol@0.1.2`. Rules live in `docs/程序规则.md` under
「本局流水、账本、内存态与知识包（`SH13`–`SH16`）」. What did **not** land on purpose: writing a profile
from a tool (`lol_ledger_write`), and putting a match summary into the system prompt
(`lol.match.summary` — `ENV_PROMPT` deliberately carries no live state). The polling tiers landed in the
next batch (`SR9`).

**2026-11-30 轮询两档 + 退避（`SR9`）**: the `setInterval` is gone — the loop is a `setTimeout` chain and
each tick's delay is decided by `src/polling.ts` (`planPoll`): active tier `pollSeconds` for every phase
except `None` / `Lobby` / empty, idle tier `idlePollSeconds` for those plus "no credentials", backoff
base × 2^streak capped at `backoffMaxSeconds`. Only ticks that **had credentials and still failed** count
toward the streak; "no client" and the mainland 404 do not. The tier survives a failed tick by falling
back to `lastPhase` (a mid-game drop must not land in the 15s idle tier). `pollOnce` catches anything a
tick throws so one bad tick cannot silence the World. Plan (`tier` / `errors` / `why`) shows up in
`coach_health` as `轮询：…` and on the settings page as one row (`对局中` / `待机` / `退避上限`).
Current baseline: `npm run verify` green, **12 tools / 6 events**, 35 test files / 602 tests.

Not started from that document: the Rift failure-state wording (`SR7`), the ARAM post-game page (`AR7`),
TFT phase beats (`TF3`–`TF6`), and the page timeline. `SR5` (jungle timers) is not "off" any more — it is
**removed**; do not reintroduce a spawn countdown without a product decision. The per-line budget numbers
those switches pick from live in `VOICE_BUDGETS`.
