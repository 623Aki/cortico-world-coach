# cortico-world-coach

Owner: `src/definition.ts`

给 Coo 接一个**只读的英雄联盟 / 云顶之弈环境**：告诉它现在在玩哪个模式、哪个队列，选人时这一路谁强、
海克斯大乱斗屏幕上这三是哪三个、局内这一局自己打成什么样、赛后这一局该怎么读，以及云顶当前哪几套阵容能吃分。
数据全部来自这台机器上玩家自己开着的客户端与它写下的本地文件，不看画面、不做操作。

**只支持 WeGame（国服）版客户端**：模式数据、中文表与素材都按国服口径取，Riot 官方客户端与其他区服
不在支持范围内。

客户端不在这台机器上、或者读不到时，包照样能挂载，停在待机并说明原因（`coach_health` 给细节）。

## 安装

在 Coopanion 的「World 扩展 → 扩展市场」里搜 `英雄联盟-场边助手` 或包名 `cortico-world-coach`，
点「添加到我的 World」，然后重启一次进程。扩展市场从 npm 装包，源码与更新日志在
[GitHub](https://github.com/623Aki/cortico-world-coach)。

前置条件：Windows、装的是 WeGame（国服）版客户端，并且客户端开着——没有客户端时包里没有任何数据来源，
只会停在待机并说明原因。

## 0.1.0 更新（2026-12-02）

首个可用版本，覆盖面按「人在玩什么」分四条线：`rift`（峡谷）、`aram`（大乱斗 / 海克斯大乱斗）、
`tft`（云顶）、`none`（待机）。

- **12 个工具 / 6 个事件 / 1 份环境提示**：赛前、局内、赛后、回看各有出口，事件只推变化，不重复播报。
- **三种模式的主动开口**：峡谷说一血 / 多杀 / 团灭 / 资源 / 推塔，大乱斗同样但走自己的节奏，
  云顶在进局、确认框、第一次选秀、每个强化窗口各说一条；三档闸门控制密度，一条事实只说一次。
- **赛后一页**：峡谷 / 大乱斗读结算面板给「结果 / 我 / 双方 / 一句」，云顶读 `TFTEoGStats.json`
  给名次、最终棋子与赛前榜对照；面板没读到也照样推，并写明只拿到了胜负与时长。
- **本局流水与账本**：`coach_events` 按时间回看这一局（带归因、标了「已播报」的那条），
  `coach_ledger_read` 读盘上的历史摘要；账本一局自动记一条并判重，工具只读不写。
- **两档轮询 + 退避**：对局档与待机档分开，客户端在跑却读不到时按指数退避，封顶可配。
- **设置页可改的东西就是文件里那些**：档位、三条线覆盖、口吻、轮询三个数、两个数据源开关、
  合规开关与自动接受；被拒的键会被点名，不会静默丢掉。
- **只读口径**：只有「自动接受」一个写请求，且默认关闭；本地只写账本一个文件。
- **默认合规**：新装的实例默认隐藏强化胜率与由胜率算出的名次，自动接受保持关闭。

## 许可与 Riot 署名

cortico-world-coach isn't endorsed by Riot Games and doesn't reflect the views or opinions of
Riot Games or anyone officially involved in producing or managing Riot Games properties.
Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

三件事实：

1. **许可**：`AGPL-3.0-or-later`，严格按此执行（全文见包内 `LICENSE` 与 `LICENSING.md`）。
   随包引用的 `aramhex-data` 表是 **CC BY-NC 4.0**，无论本项目自身许可如何，它都禁止商业使用。
2. **数据只来自玩家本机自己开着的客户端与本地文件**，全部是回环地址上的请求：
   - LCU（端口与令牌现读客户端 `lockfile`，读不到时读客户端进程的启动参数）：
     `/lol-gameflow/v1/session`、`/lol-champ-select/v1/session`、
     `/lol-lobby-team-builder/champ-select/v1/subset-champion-list`、
     `/lol-end-of-game/v1/eog-stats-block`、`/lol-summoner/v1/current-summoner`、
     `/lol-game-queues/v1/queues`、`/lol-game-data/assets/v1/queues.json`、`/lol-chat/v1/me`
   - Live Client Data（`127.0.0.1:2999`，Riot 官方对局数据口）：`/liveclientdata/allgamedata`、
     `/liveclientdata/playerlist`、`/liveclientdata/activeplayer`、`/liveclientdata/eventdata`
   - 本地文件：icreate 日志（海克斯三选一）、`TFTEoGStats.json`（云顶局末）、知识包与话术包
3. **不做的事**：不读内存、不注入、不模拟键鼠、不截图识别、不用 Riot 线上 API、不用 API key、
   不读对手棋盘与商店，不显示强化符文胜率（合规模式下连名次一起隐藏）。

## 工具

| 工具 | 干什么 |
|---|---|
| `coach_state` | 当前阶段、模式、队列（单双排 / 灵活 / 匹配 / 大乱斗 / 海克斯 / 云顶）与游戏版本；对局中另给这一局的编号与时长 |
| `coach_health` | 包自己看到的链路状况：凭据来源、版本、队列表、英雄表、三选一监听、局内数据、轮询档位与当前错误 |
| `coach_augments` | 海克斯大乱斗当前三选一：三个候选（本英雄胜率与样本量、全局胜率与名次）加双方英雄；也给已选的那张，或明说现在没有 |
| `coach_advice` | 赛前建议：大乱斗 / 海克斯给候选与备战席的强弱依据；峡谷按位置给分路榜、禁用与选用名单（已禁已锁的剔掉）、己方缺口与对位克制，BP 结束后给双方阵容分析 |
| `coach_live` | 局内事实：自己的金币 / 等级 / 属性、双方阵容与装备估值、最近的资源事件；敌方金币不暴露，装备价值是估算 |
| `coach_result` | 赛后一页：胜负与时长、自己的 KDA / 补刀 / 经济 / 伤害、伤害占比与伤转、双方的塔 / 龙 / 大龙 / 总击杀，以及这一局最值得记住的一条；面板没给的写「没给」，不补 0 |
| `coach_events` | 回看这一局的流水：局内事件（带归因的击杀、龙、大龙、先锋、塔、兵营、团灭）、阶段变化、客户端断线与恢复；可按类型、重要度与条数筛 |
| `coach_ledger_read` | 读本地账本：盘上有几条摘要、模式分布、英雄池与最近几局；一局自动记一条并判重，工具只读不写，坏行计数并点名 |
| `coach_transient` | 本局内存态：金币 / 等级 / 我方击杀各自多久没变（按对局钟，暂停不计）、上一条资源之后过了多久、是否在等复活与客户端给的复活秒数、本局见过的强化 |
| `coach_knowledge` | 查本地知识包（部署目录的 `coach-knowledge.json`）：英雄克制配对与强化机制摘要，带版本与更新日期；只查本地，查不到就说查不到 |
| `coach_tft_comps` | 云顶赛前阵容榜：平均名次、前四率、吃鸡率、样本量、弈子与费用、羁绊、强化档位（不含胜率） |
| `coach_tft_pool` | 云顶牌库计算器：单卡总张数、自己与手动输入的对手持有后剩余张数；配置了概率表时给一次刷新的命中率 |

## 事件

`coach.phase`（阶段变化推一次）、`coach.augment`（出现新的一组三选一）、`coach.advice`（赛前，最多三条：
大乱斗是候选 + 备战席；峡谷是进 BP + 轮到我 + BP 结束到载入完成的阵容分析）、`coach.gameover`（这一局打完，
带上局号与队列——客户端进入结算就丢掉 `gameData.gameId`）、`coach.result`（赛后一页，与 `coach.gameover`
同一拍推一次）、`coach.moment`（一行可以直接说出口的话）。

`coach.moment` 的正文是一行事实，数字、时刻与分边都在里面；`meta.facts` 带同一份原始事实供追问与改写。
三选一与进局 / 确认框 / 选秀 / 强化窗口是成品句，照说；其余按设置里的口吻可能多一行「可参考这样说」，
那一行可以整行丢掉，事实行不能改。

## 配置（`worlds.coach`）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 关掉时不轮询，工具仍可读账本与知识。总闸只在挂载时读一次，改完要重新挂载 |
| `lockfile` | 空 | 空 = 先试常见安装位置（含 WeGame / 腾讯游戏目录），再读客户端进程启动参数；填则只看这一条 |
| `pollSeconds` | `2` | 对局档：选人、匹配中、局内、结算时两次读 gameflow 之间隔几秒（夹到 1–30） |
| `idlePollSeconds` | `15` | 待机档：大厅里或客户端没开时的间隔（夹到 1–300） |
| `backoffMaxSeconds` | `60` | 退避上限：客户端在跑却连续读不到时，间隔按 2^n 翻倍，封顶这个值（夹到 30–600） |
| `mayhem` | `true` | 读本机 icreate 日志，拿到海克斯三选一 |
| `mayhemLog` | 空 | 日志路径；空 = `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log` |
| `onlineTables` | `true` | 抓取公开的强化、大乱斗、云顶与 CommunityDragon 表；关掉则只读本地 |
| `autoAccept` | `false` | 到点自动接受确认。**全包唯一的写请求**，见 `docs/合规边界.md` |
| `autoAcceptDelaySeconds` | `0` | 接受前等待几秒（夹到 0–10） |
| `hideAugmentWinRates` | `true` | 合规模式：隐藏强化胜率**与**由胜率得出的名次。默认开启；关掉只在本机自用 |
| `tftShopOdds` | 空 | 牌库计算器的商店概率表，如 `{"8":[0.18,0.25,0.32,0.22,0.03]}`；空 = 只报剩余张数 |
| `voiceLevel` | `normal` | 说多少：`off`（只留阶段与结束）、`quiet`（只留三选一与赛果）、`normal`、`chatty`（沉默窗口减半） |
| `voiceRift` / `voiceAram` / `voiceTft` | 空 | 按线覆盖 `voiceLevel`；空 = 跟随总档位 |
| `voiceProfile` | `coach` | 保底口吻：`coach`（不额外加行）、`teammate`、`tablemate`、`custom`。**它不是人格**，人格在 Coo |
| `voicePack` | 空 | `voiceProfile = custom` 时读哪份话术包：部署目录下的文件名，默认 `coach-voice.json`；只接受文件名，坏包回退并说明 |

设置页把这些日常会动的项画成表单，写回走 `ctx.persist()`，改完即生效。`lockfile` / `mayhemLog` /
`tftShopOdds` 留在文件里（安装路径与一整张概率表），页面底部会说明，而不是藏起来。
服务端拒收的值（类型不对、话术包名带路径分隔符）会在保存回执里点名，页面上也看得到。

## 数据与文件

| 位置 | 内容 |
|---|---|
| `<dataDir>/coach-ledger.jsonl` | 一局一行摘要（结果、时长、KDA、补刀、经济、伤害、对局号），**本地唯一会写的文件**；换行判重按真号优先，否则按内容 + 12 小时窗口 |
| `<部署目录>/coach-knowledge.json` | 可选知识包：英雄克制配对与强化机制摘要，带版本与更新日期 |
| `<部署目录>/coach-voice.json` | 可选话术包（`voiceProfile = custom`）；只读、坏包回退并说明原因 |
| `src/ENV_PROMPT.md` | 告诉 Coo 怎么读事件体的环境提示；部署目录同名文件优先，宿主提示词页可查看与覆盖 |
| `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log` | 海克斯大乱斗三选一的唯一来源；只在本机、只在海克斯局内读 |
| `%LOCALAPPDATA%\TFT\Saved\Logs\TFTEoGStats.json` | 云顶局末统计；mtime 早于开局按上一局残留处理 |

本局流水（`coach_events`）与数据陈旧度（`coach_transient`）只在内存里，换局即清空，不落盘。
账本写在包自己的 dataDir，与 Memory 无关；包里不出现 `memory_adapter`，也不碰 Persona 工具。

## 外部数据与来源

只在 `onlineTables` 打开时抓，且只有五个主机，全部是明文 `GET`：

| 来源 | 用来做什么 | 许可 / 限制 |
|---|---|---|
| `game.gtimg.cn` `kiwi_augments.json` | 强化中文名、稀有度、正文、数字 id | 官方素材文件 |
| `mlol.qt.qq.com` `fuwen_aram_rune_rank_v2` | 强化全局胜率 / 名次 / 选取率 | 非官方端点，每日快照 |
| `mlol.qt.qq.com` `lol_101strategy` | **峡谷分路榜**：名次、胜率 / 选取率 / 禁用率、梯队、快照日期；`lane` 必须大写 | 非官方端点，每日快照 |
| `raw.githubusercontent.com/czgreat/aramhex-data` | 英雄大乱斗胜率 / 名次 / 选取率 / 样本量，以及英雄 × 强化矩阵 | **CC BY-NC 4.0**，输出里带署名 |
| `api-hc.metatft.com` + `raw.communitydragon.org` `cdragon/tft/zh_cn.json` | 云顶阵容榜单与弈子 / 羁绊中文名、费用 | 非官方端点 + Riot 静态数据；强化只给档位，不给胜率 |

任何引用这些来源的输出末尾都带一行 `来源：`，写明确切地址与抓取时刻；上游标了 `low_sample` 的照转成
「样本偏少」，不当成强度。`src/sources/allowlist.ts` 在发请求之前就拒掉白名单之外的一切地址；
不发送 PUUID、召唤师名或对局号。

## 只读与降级

- **一个写请求**：`POST /lol-matchmaking/v1/ready-check/accept`，只在 `autoAccept` 打开时发，回环地址、无 body；
  其余全是 `GET`。客户端的其他写接口一概不调，WebSocket 订阅也没接。
- **一个本地写文件**：账本。其余读取的文件都是只读。
- **凭据**：优先读客户端 `lockfile`；国服 WeGame 版常写 0 字节占位文件，此时读客户端进程启动参数里的端口与口令
  （`--app-port` / `--remoting-auth-token`，云顶独立客户端是单横线写法）。只读进程参数，不读内存、窗口与输入；
  口令只进 `Authorization` 头，不进日志、不进事件、不进快照。
- **两种「读不到」分开说**：客户端不在跑、客户端在跑但接口没答（含国服常见的 404），原因写进 `coach_health`，
  不把异常抛到轮询外面；一次坏拍不会让整个包停摆。
- **客户端没给就说没给**：字段缺失时报「客户端没给」，不拿 `0` 或空名冒充事实；模式、阶段、队列认不出时报
  「未识别」，不回显客户端的枚举原值。
- **观战数据口读不出**：局内事实停在上一轮取值，并写明停在哪一刻；选人与强化选择不受影响。
- **结算面板读不出**：赛后一页照推，只保留胜负与时长，并写明面板没读到；结算面板最多试 5 次、每次 2 秒，
  读到就冻住。
- **云顶大厅里不猜对局**：TFT 客户端复用同一个 LCU 端口，但 gameflow 一直是 `None`，所以只在
  `/lol-chat/v1/me` 的 `lol.gameStatus === 'inGame'` 时认定在局内；绝不拿 `queueId` 判——回到大厅后客户端仍留着
  上一局的 `queueId` / `gameMode` / `gameId`，按它判会播报一局早已结束的比赛。
- **不推断人在做什么**：数据陈旧只说「这条数据已 N 秒没更新」，不写成「敌方消失了 / 在埋伏 / 在打野」；
  也不硬编码野怪刷新间隔（随版本变化，包内无法核实）。峡谷任何播报都不倒数刷新时间——客户端没有计时接口，
  以前那套都是推算，已经整体移除。
- **公平面**：只读这名玩家自己的对局数据；不读对手棋盘与商店，云顶牌库的对手持有量由人手动输入。

## 措辞与密度边界

- **事实与措辞分开**：`coach.moment` 的正文是事实行，数字与时刻不可改；「可参考这样说」只是参考，可以整行丢掉。
  三选一与里程碑属于白名单，正文就是成品句，照说。
- **密度是产品数，不是剩下来的**：峡谷一局最多 16 条（两条之间至少 60 秒），大乱斗 22 条（25 秒），
  云顶 10 条（90 秒）。被闸门挡下是正常结果，沉默是设计的一部分。三选一是唯一例外：它跳过冷却与沉默窗口，
  因为卡片只在屏幕上停留 5–6 秒；超过 60 秒的候选不再推送，只留在 `coach_augments` 里可查。
- **同一条只说一次**：闸门按里程碑去重，重连不重播；看不到的东西明说看不到，不猜。
- **第三方名字要清洗**：召唤师名、英雄名、事件原文都是客户端给的外来文本，取值处统一清洗（去隐形与控制字符、
  折空白、按长度截断：名字 24 字、令牌 64 字、报错 120 字），不靠出口再糊一层。
- **给人读的文本不夹内部写法**：时长一律「秒」，布尔说「已启用 / 未启用」，类型说「给的是数字 / 文字」；
  入参枚举值不动，`describe.json` 的入参表保持稳定。

## 验证

包内自检在本包目录下跑：

```powershell
npm run check-api    # 框架版本与契约版本 vs framework-pin.json
npm run typecheck    # tsc -p tsconfig.json --noEmit
npm test             # vitest run
npm run describe     # 按代码重写 describe.json（改过工具 / 事件 / 环境提示才跑）
npm run verify       # 以上四步按顺序跑一遍，合并前的唯一闸门
```

当前基线：`npm run verify` 全绿，35 个测试文件 / 608 条用例，12 个工具 / 6 个事件 / 1 份环境提示。

改过 `src/webui/client.ts` 之后还要 `npm run build`（esbuild → `dist/webui.js`）并重启宿主：页面加载的是
构建产物，`verify` 不重建它，只跑测试会得到「服务端已经发新字段、页面还是旧 bundle」的假绿。

真机上用手写探针核对源码树（只读、不留密钥），例如：

```powershell
npx tsx scripts/probe-credentials.ts   # 端口与口令是从哪一路来的
npx tsx scripts/probe-state.ts         # coach_state / coach_health 在真客户端上的回答
npx tsx scripts/probe-icreate.ts       # 日志能不能解开、事件 id 分布
npx tsx scripts/probe-tft.ts 1100 3    # 云顶榜单 + 静态表 + 牌库，端到端
npx tsx scripts/probe-rift.ts          # 峡谷分路榜，五个位置各一行
```

## 参照与致谢

本项目的取数口径、工具与事件的分工、账本与流水、清洗与降级这几层的写法，参照了
[`cortico-world-lol`](https://www.npmjs.com/package/cortico-world-lol)（作者 binamii）这一份只读的
英雄联盟 World；本包在它的结构基础上扩展出教练线，并按本项目的规则重新划分了模式与播报节奏。

两边不共享代码与许可：`cortico-world-lol` 是 **CC BY-NC 4.0**，本项目是 **AGPL-3.0-or-later**，
随包引用的 `aramhex-data` 仍是 **CC BY-NC 4.0**。

最后，再次说明：**本项目仅支持 WeGame（国服）版客户端**，模式、队列、中文表与合规口径都按国服环境设计；
Riot 官方客户端与其他区服不在支持范围内。
