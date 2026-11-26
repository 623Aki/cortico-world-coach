/** The `WorldDefinition`: what the assembly reads to decide whether and how to mount this World. */
import { describeTools, type WorldDefinition, type WorldDescribe } from 'cortico/world.ts';
import { COACH_ID, coachDefaults, type CoachConfigSection } from './config.ts';
import { coachToolDecls } from './tools.ts';
import { CoachWorld, ADVICE_EVENT, AUGMENT_EVENT, COACH_LABEL, GAMEOVER_EVENT, MOMENT_EVENT, PHASE_EVENT } from './world.ts';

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
      zh: '赛前建议：大乱斗/海克斯给英雄榜与备战席强弱依据，峡谷只给选人事实与位置缺口并说明没有可信胜率源。',
      en: 'Pre-game advice: champion board and bench strength for ARAM/Mayhem, draft facts only for Summoner\'s Rift, with the missing data source stated.',
    },
    coach_live: {
      zh: '局内事实：自己的金币/等级/属性、双方阵容与装备估值、最近的资源事件；敌方金币不暴露，装备价值是估算。',
      en: 'In-match facts: own gold/level/stats, both teams with item value estimates, recent objective events.',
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
        zh: '选人阶段按队列推赛前建议：系统候选到手推一条（这一轮挑哪几个、里面谁名次最高），「可用」名单到手再推一条（换谁比现在强）。每个阶段每局只推一次。',
        en: 'Pushed during champion select: once when the system candidate list arrives (which of these ranks highest), and once more when the "available" bench arrives (who is stronger than the current pick). Once per stage per match.',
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
      type: MOMENT_EVENT,
      description: {
        zh: '局内主动开口：进对局、海克斯三选一出现时各推一条可直接说出口的成句（默认照说，不必改写）。三档闸门控制密度，一条事实只推一次，重连不重播。',
        en: 'Proactive in-match line: one ready-to-say sentence when a match starts and when a new set of three augments appears. Default is to say it as written; a per-line gate keeps the density down and never repeats a fact or a replayed game.',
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
