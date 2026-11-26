/**
 * Tool declarations. Descriptions are English whatever the model language, as the repository requires;
 * receipts go back in Chinese because they are read by the person as well as by Coo.
 */
import type { ToolDef } from 'cortico/core/types.ts';

/** The tools this World gives, without handlers: `CoachWorld.tools()` binds them. */
export const coachToolDecls = (): Array<Omit<ToolDef, 'handler'>> => [
  {
    name: 'coach_state',
    tags: ['read'],
    description:
      'Read what the League client is doing right now: the stage it is in, the game mode, which queue it is in (solo/duo, flex, normal, ARAM, ARAM Mayhem, a Teamfight Tactics queue, Arena), the game version, and, once a match is running, that match\'s id and elapsed time. Reads nothing inside a match and no other player\'s data. Answers that the client is unreachable when it is, instead of guessing.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'coach_health',
    tags: ['read'],
    description:
      'Report whether this World can reach the League client: how the port and password were found (its lockfile, or the client process command line when the lockfile is an empty placeholder), which game version the client reports, whether the queue list was read, when the client last answered, and the last error if one is current. Use it when coach_state says the client is unreachable or names a queue it could not classify.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'coach_augments',
    tags: ['read'],
    description:
      'The three ARAM Mayhem augments currently offered to this player, in card order, with each one\'s Chinese name, rarity, win rate, win-rate rank and pick rate when the public tables are reachable, plus, when a champion is known, how that champion has done with each of the three. Also lists both teams\' champions from the in-game roster, reports the augment already picked, or says no choice is on screen. Answers "no choice now" rather than an old offering.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'coach_advice',
    tags: ['read'],
    description:
      'Pre-game advice for the queue the client is in: for ARAM and ARAM Mayhem it reports the champion board (win rate, pick rate, rank, sample size) and, when the champion select session is readable, which champions this side can still bring; for Summoner\'s Rift it reports only the draft facts (both sides\' picks, bans, unfilled positions) and states that no trustworthy win-rate source exists for that queue. Pass `champion` (resource alias such as "Zed", or the Chinese name) to ask about one champion. Never returns a command, only data with its source and date.',
    parameters: {
      type: 'object',
      properties: {
        champion: {
          type: 'string',
          description: 'Optional champion to ask about: resource alias ("Zed") or the client\'s own name ("劫").',
        },
      },
    },
  },
  {
    name: 'coach_live',
    tags: ['read'],
    description:
      'In-match facts from the local Live Client Data API (127.0.0.1:2999): your gold, level and key stats, both teams\' champions with level, KDA, creep score and item value, and the recent objective events (dragons, Baron, Herald, turrets, kills). Item value is an estimate from visible item prices and never the player\'s real gold; enemy gold is not exposed by the client. Says the game is not running rather than answering with zeros.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'coach_tft_comps',
    tags: ['read'],
    description:
      'Pre-game Teamfight Tactics comp board: the strongest comps right now with average placement, top-four rate, win rate and sample size, plus each comp\'s units with cost, its traits, and its augment tiers (tiers only — win rates for augments are never shown). Read from the public metatft board for the queue the client is in, with the patch, set and data time stated. Static pre-game data only: it does not read the board, the shop or any opponent.',
    parameters: {
      type: 'object',
      properties: {
        rank: {
          type: 'string',
          description:
            'Optional minimum tier to include: IRON, BRONZE, SILVER, GOLD, PLATINUM, EMERALD, DIAMOND, MASTER, GRANDMASTER or CHALLENGER. Defaults to the tier the client reports; when that is unreadable, all tiers.',
        },
        days: { type: 'number', description: 'Optional sample window in days (1–30). Defaults to 3.' },
      },
    },
  },
  {
    name: 'coach_tft_pool',
    tags: ['read'],
    description:
      'Teamfight Tactics champion pool calculator from info the player can see: total copies of one champion for its cost, copies left after your own holdings and an opponent count you type in, and, when a shop-odds table is configured, the chance that one refresh shows at least one copy at a given level. It never reads opponents\' boards or shops; with no odds table it reports copies only instead of inventing percentages.',
    parameters: {
      type: 'object',
      properties: {
        champion: { type: 'string', description: 'Champion name in the client\'s language ("卡西奥佩娅") or its apiName ("DA_18_Cassiopeia").' },
        owned: { type: 'number', description: 'How many copies you hold (board, bench and shop), default 0.' },
        opponents: { type: 'number', description: 'How many copies opponents hold, typed in by the player; default 0. Never read automatically.' },
        level: { type: 'number', description: 'Shop level (1–10) for the hit-chance calculation; omit to skip the chance.' },
      },
      required: ['champion'],
    },
  },
];
