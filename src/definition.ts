/** The `WorldDefinition`: what the assembly reads to decide whether and how to mount this World. */
import { describeTools, type WorldDefinition, type WorldDescribe } from 'cortico/world.ts';
import { COACH_ID, coachDefaults, type CoachConfigSection } from './config.ts';
import { coachToolDecls } from './tools.ts';
import { CoachWorld, ADVICE_EVENT, AUGMENT_EVENT, COACH_LABEL, GAMEOVER_EVENT, MOMENT_EVENT, PHASE_EVENT, RESULT_EVENT } from './world.ts';

const DESCRIBE: WorldDescribe = {
  tools: describeTools(coachToolDecls(), {
    coach_state: {
      zh: '读取客户端当前阶段、模式、队列（含单双排/灵活/匹配/大乱斗/海克斯/云顶）与游戏版本，对局中另给这一局的编号与时长。',
      en: "Reads the client's current stage, mode, queue and game version, plus the match id and elapsed time while a game is on.",
    },
    coach_health: {
      zh: '报告能否连上客户端，以及凭据来源、版本、队列表、英雄表、三选一监听、局内数据与当前错误。',
      en: 'Reports whether the client can be reached, with the credential source, version, queue list, champion table, augment watcher, in-match access and current error.',
    },
    coach_augments: {
      zh: '给出海克斯大乱斗当前三选一的三个候选（本英雄胜率与样本量、全局胜率与名次），附双方英雄名单；也给已选的那一张，或明说现在没有。',
      en: "Reports the three ARAM Mayhem augments on screen now, each one's champion-specific and global record, both teams' champions, the one already picked, or that there is none.",
    },
    coach_advice: {
      zh: '赛前建议：大乱斗/海克斯给英雄榜与备战席强弱依据；峡谷按位置给分路榜、禁用与选用名单（已禁已锁的剔掉）、己方缺口与对位克制，BP 结束后给双方阵容分析。',
      en: 'Pre-game advice: champion board and bench strength for ARAM/Mayhem; for Summoner\'s Rift the lane board with ban/pick lists, structural gaps and lane counters, then both line-ups once the draft ends.',
    },
    coach_live: {
      zh: '局内事实：自己的金币/等级/属性、双方阵容与装备估值、最近的资源事件；敌方金币不暴露，装备价值是估算。',
      en: 'In-match facts: own gold/level/stats, both teams with item value estimates, recent objective events.',
    },
    coach_events: {
      zh: '回看这一局的流水：局内事件（带归因的击杀、龙、大龙、先锋、塔、兵营、团灭）、阶段变化、客户端断线与恢复；可按类型、重要度与条数筛。只给事实，标了「已播报」的是当时说出口的那条。',
      en: "Review this match's timeline: in-match events with attribution, stage changes, and when the client was lost or regained, filtered by kind, importance and count. Facts only; an entry marked as spoken is one that was actually said at the time.",
    },
    coach_ledger_read: {
      zh: '读本地账本：盘上有几条对局摘要、模式分布、英雄池与最近几局（胜负 / 时长 / KDA）；一局自动记一条并判重，工具只读不写，坏行计数并点名。',
      en: 'Reads the local ledger: how many match summaries are stored, the mode split, the champion pool and the most recent games; appended once per match with a duplicate check, read-only, with damaged lines counted.',
    },
    coach_transient: {
      zh: '本局内存态：金币 / 等级 / 我方击杀各自多久没变（按对局钟，暂停不计）、上一条资源之后过了多久、是否在等复活与客户端给的复活秒数、本局见过的强化；只说数据新旧，不推断人在做什么。',
      en: 'In-match data age: how long gold, level and team kills have gone unchanged on the match clock, time since the last objective, respawn state and timer, and the augments seen; only data freshness, never an inference about the player.',
    },
    coach_knowledge: {
      zh: '查本地知识包（部署目录的 coach-knowledge.json）：英雄克制配对与强化机制摘要，带版本与更新日期；只查本地，查不到就说查不到，不含胜率与段位结论。',
      en: "Looks up the local knowledge pack: champion counter pairs and augment mechanic notes with the pack's patch and date; local only, no win rates, and says when a name is not in it.",
    },
    coach_result: {
      zh: '赛后一页：胜负与时长、自己的 KDA/补刀/经济/伤害、伤害占比与伤转、双方的塔/龙/大龙/总击杀，以及这一局最值得记住的一条；面板没给的写「没给」，不补 0。',
      en: "Post-game page: result and duration, own KDA / CS / gold / damage, damage share and damage per gold, both sides' objectives and kills, and the one highlight; anything missing is said to be missing.",
    },
    coach_tft_comps: {
      zh: '云顶赛前阵容榜：平均名次、前四率、吃鸡率、样本量、弈子与费用、羁绊、强化档位（不含胜率）；只读赛前静态榜单。',
      en: 'TFT pre-game comp board: average placement, top-four and win rate, sample size, units with cost, traits and augment tiers (no win rates).',
    },
    coach_tft_pool: {
      zh: '云顶牌库计算器：单卡总张数、自己与手动输入的对手持有后剩余张数，配置了概率表时给一次刷新的命中率；不读对手棋盘。',
      en: 'TFT pool calculator: copies left after your holdings and a typed-in opponent count, plus hit chance when a shop-odds table is configured.',
    },
  }),
  events: [
    {
      type: PHASE_EVENT,
      description: { zh: '客户端的阶段发生变化时推送一次。', en: "Pushed once each time the client's stage changes." },
    },
    {
      type: AUGMENT_EVENT,
      description: {
        zh: '海克斯大乱斗出现新的一组三选一时推送一次，附带三个候选的英雄内与全局战绩，以及双方英雄。',
        en: 'Pushed once per new set of three ARAM Mayhem augments, with champion-specific and global records and both teams.',
      },
    },
    {
      type: ADVICE_EVENT,
      description: {
        zh: '赛前与开局共推三条，按队列不同：大乱斗/海克斯在系统候选到手推一条（这一轮挑哪几个、里面谁名次最高），「可用」名单到手再推一条；峡谷进 BP 推一条（这一路谁强、禁谁），轮到我选时按双方已出的阵容再推一条，BP 结束到载入完成之间推一条双方阵容分析。每条都只推一次。',
        en: 'Three pre-game pushes depending on the queue: ARAM/Mayhem push once when the candidate list arrives and once when the bench arrives; Summoner\'s Rift pushes once when the draft opens (lane board, bans), once on my pick turn using both line-ups so far, and once with the full line-up analysis between the end of the draft and the end of loading. Each one fires at most once.',
      },
    },
    {
      type: GAMEOVER_EVENT,
      description: {
        zh: '这一局打完时推一次：带上这一局的编号、队列，以及客户端是进了结算前、结算还是直接回到大厅。',
        en: 'Pushed once when the match ends, with the match id, the queue, and whether the client moved to settling or straight back to the lobby.',
      },
    },
    {
      type: RESULT_EVENT,
      description: {
        zh: '赛后一页，一局推一次。峡谷 / 大乱斗：胜负与时长、自己的数据、伤害占比与伤转、双方资源与总击杀，以及这一局最值得记住的一条；结算面板没读到时仍推，并写明只有胜负与时长。云顶：名次（客户端给了才给）、时长、最终棋子、强化，以及与赛前阵容榜的对照。',
        en: "Post-game page, once per match. Rift/ARAM: result and duration, own stats, damage share and damage per gold, both sides' objectives and kills, and the one highlight; still pushed when the panel was unreadable, saying only the result and duration are known. TFT: placement (only when the client gives it), duration, final board, augments, and how that board lines up with the pre-game comp board.",
      },
    },
    {
      type: MOMENT_EVENT,
      description: {
        zh: '主动开口：正文是一行事实（带全部数字、时刻与分边），`facts` 里带同一份原始事实供追问。三选一与进局/确认框/选秀/强化窗口是成品句，照说；其余按设置里的口吻可能多一行「可参考这样说」的措辞建议，那一行可以整行丢掉，事实行不能改。峡谷与乱斗在局内说事件（一血 / 多杀 / 团灭 / 资源 / 推塔）；云顶在进局、确认框、第一次选秀、每个强化窗口各说一条，`ask` 里可能带一句问信息的话。三档闸门控制密度，一条事实只推一次，重连不重播；看不到的东西会明说看不到。',
        en: 'Proactive line: the body is one factual line carrying every number, timestamp and side; `meta.facts` holds the same raw facts for rewrites and follow-ups. Three-choice windows and the enter / ready-check / carousel / augment milestones are finished sentences to say as written; the rest may carry one extra line ("可参考这样说：…") with a wording suggestion for the configured voice profile — that line can be dropped entirely, the factual line cannot be changed. Rift/ARAM speak in-match events (first blood, multikills, aces, objectives, turrets); TFT speaks on entering a game, on the ready check, at the first carousel and at each augment window, sometimes with a question in `ask`. A per-line gate keeps the density down, never repeats a fact and never replays a reconnected game; blind spots are stated, not guessed.',
      },
    },
  ],
};

export const COACH: WorldDefinition<CoachConfigSection> = {
  id: COACH_ID,
  label: COACH_LABEL,
  defaults: coachDefaults,
  create: (ctx) => new CoachWorld(ctx),
  describe: DESCRIBE,
};
