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
      'Pre-game advice for the queue the client is in. ARAM / ARAM Mayhem: the champion board (win rate, pick rate, rank, sample size) plus which champions this side can still bring. Summoner\'s Rift: the 101 lane board for the player\'s position (win / pick / ban, tier, counters), name lists for bans and picks that exclude everything already banned or locked, and this side\'s structural gaps; after the draft it reports both line-ups. States the missing source instead of guessing. Pass `champion` (resource alias such as "Zed", or the Chinese name) to ask about one champion. Never returns a command, only data with its source and date.',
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
      'In-match facts from the local Live Client Data API (127.0.0.1:2999): your gold, level and key stats, both teams\' champions with level, KDA, creep score and item value, and the recent objective events (dragons, Baron, Herald, turrets, kills). No spawn countdowns and no jungle timers: the client exposes no timer endpoint and this package never infers one. Item value is an estimate from visible item prices and never the player\'s real gold; enemy gold is not exposed by the client. Says the game is not running rather than answering with zeros.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'coach_tft_comps',
    tags: ['read'],
    description:
      'Pre-game Teamfight Tactics comp board: the strongest comps right now with average placement, top-four rate, win rate and sample size, plus each comp\'s units with cost, its traits, and its augment tiers (tiers only — win rates for augments are never shown). Works in the TFT standalone client too, where the queue is read from TFT\'s own log rather than from the League client\'s gameflow. Read from the public metatft board for the queue the client is in, with the patch, set and data time stated. Static pre-game data only: it does not read the board, the shop or any opponent.',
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
  {
    name: 'coach_events',
    tags: ['read'],
    description:
      'Review this match\'s own timeline: the in-match events the client reported (kills with attribution, dragons, Baron, Herald, turrets, inhibitors, aces), the stage changes, and the moments this World lost or regained the client. Pass `kind` ("event" / "phase" / "link" / "all"), `importance` (minimum 1–3) and `limit` (the most recent N). Facts only — an entry marked 「已播报」 is one that was actually spoken at the time, and the line is not a rewrite of what was said. Answers that nothing has been recorded yet rather than inventing a history.',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: 'Optional filter: "event" (in-match events), "phase" (stage changes), "link" (client lost or regained), or "all". Defaults to all.',
        },
        importance: {
          type: 'number',
          description: 'Optional minimum importance, 1–3: 3 = key moments of the match, 2 = worth a look, 1 = background. Defaults to 1.',
        },
        limit: { type: 'number', description: 'Optional number of most recent entries to return (1–60). Defaults to 20.' },
      },
    },
  },
  {
    name: 'coach_ledger_read',
    tags: ['read'],
    description:
      "Read the local ledger of finished matches: how many summaries are stored, the mode split, the champion pool and the most recent games with result, duration and KDA. The ledger is a JSONL file this World appends to once per match, with a duplicate check (match id when the client gives one, otherwise mode + KDA + duration ±2s within 12 hours). Read-only: no tool writes to it. Anything the client did not provide is said to be missing; damaged lines are counted and named instead of being silently dropped.",
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Optional number of recent games to list (1–50). Defaults to 5.' },
      },
    },
  },
  {
    name: 'coach_transient',
    tags: ['read'],
    description:
      "How old the in-match data is, not what it means: for gold, level and team kills, how long each value has gone unchanged on the match clock; when the last objective happened and how long ago; whether you are waiting to respawn and the client's own respawn timer; and the augments seen this match. Uses the match clock, so a paused game does not accumulate staleness, and falls back to saying the clock is unreadable rather than guessing. Never states a spawn timer of its own and never infers what a player is doing from a field that stopped updating.",
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'coach_knowledge',
    tags: ['read'],
    description:
      "Look up the local knowledge pack (a deploy-directory `coach-knowledge.json`): champion counter pairs and augment mechanic notes, with the pack's patch and update date. Local only — no network, no patch notes, no win rates and no tier conclusions. Says the pack is not deployed when the file is missing, and says a name is not in it rather than guessing. Pass `query` (champion name or alias, augment name, or a keyword) or omit it to see what the pack contains.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional champion name/alias ("劫" / "Zed"), augment name, or keyword.' },
        limit: { type: 'number', description: 'Optional maximum number of entries to return (1–10). Defaults to 5.' },
      },
    },
  },
  {
    name: 'coach_result',
    tags: ['read'],
    description:
      "Post-game page for the match that just ended. Rift / ARAM: the result and duration, your own KDA / creep score / gold / damage, your damage share of the team total and damage per gold, both sides' turrets / dragons / Barons / total kills, and the one highlight worth remembering. TFT: placement (only when the client provides it), duration, final board, augments, and how that board compares with the pre-game comp board. Data comes from the client's end-of-game panel for Rift/ARAM and from TFT's own end-of-game stats file for TFT; anything not provided is said to be missing instead of being filled with zeros or with guessed values. Answers that no match has finished yet when that is the case. Never a command and never a summoner name.",
    parameters: { type: 'object', properties: {} },
  },
];
