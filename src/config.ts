/** The World's configuration section, and the defaults it starts from. */
import type { WorldSection } from 'cortico/world.ts';

export const COACH_ID = 'coach';

/**
 * Where the client keeps its lockfile, for installations that write a usable one.
 *
 * The mainland China WeGame build normally leaves a 0-byte placeholder here, so these paths mostly
 * serve as a cheap first check; when none of them has content, the port and password are read from
 * the `LeagueClientUx.exe` command line instead (see `lcu.ts`).
 */
export const LOCKFILE_FALLBACKS = [
  'C:\\Riot Games\\League of Legends\\lockfile',
  'D:\\Riot Games\\League of Legends\\lockfile',
  'C:\\Program Files\\Tencent\\League of Legends\\lockfile',
  'D:\\Program Files\\Tencent\\League of Legends\\lockfile',
  'C:\\WeGameApps\\英雄联盟\\lockfile',
  'C:\\Program Files (x86)\\WeGameApps\\英雄联盟\\LeagueClient\\lockfile',
  'D:\\Program Files (x86)\\WeGameApps\\英雄联盟\\LeagueClient\\lockfile',
] as const;

export interface CoachConfigSection extends WorldSection {
  /** Absolute path to the client's lockfile; empty tries the known installation paths and then the process arguments. */
  lockfile: string;
  /** Seconds between two reads of the client's gameflow. */
  pollSeconds: number;
  /** Read this machine's icreate log to see the three ARAM Mayhem choices. Local file only. */
  mayhem: boolean;
  /** Path to that log; empty uses `%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log`. */
  mayhemLog: string;
  /** Fetch the public augment table and win-rate board, so choices can be named and ranked. Two hosts, no identifiers sent. */
  onlineTables: boolean;
  /**
   * Press "accept" on the ready check for the person. Off by default.
   *
   * This is the only write request this World ever makes: one POST to
   * `/lol-matchmaking/v1/ready-check/accept`, loopback only, no body. Everything else stays read-only.
   */
  autoAccept: boolean;
  /** Seconds to wait after the ready check opens before accepting (0–10). */
  autoAcceptDelaySeconds: number;
  /**
   * Hide augment win rates and win-rate ranks.
   *
   * Riot's League Game Policy forbids displaying augment win rates in any website, application or
   * overlay. This package is built for local, personal use; before sharing or publishing a build,
   * turn this on so no win rate (and no ranking derived from one) leaves the machine.
   */
  hideAugmentWinRates: boolean;
  /**
   * Shop odds table for the pool calculator, as JSON: `{"8":[0.18,0.25,0.32,0.22,0.03]}`.
   * Empty means "not configured" and the calculator only reports copies left. The client does not
   * expose this table in its static data, so it is never guessed.
   */
  tftShopOdds: string;
}

export function coachDefaults(): CoachConfigSection {
  return {
    enabled: false,
    lockfile: '',
    pollSeconds: 2,
    mayhem: true,
    mayhemLog: '',
    onlineTables: true,
    autoAccept: false,
    autoAcceptDelaySeconds: 0,
    hideAugmentWinRates: false,
    tftShopOdds: '',
  };
}

export const POLL_SECONDS_MIN = 1;
export const POLL_SECONDS_MAX = 30;

/** Upper bound for the accept delay, mirroring the config page's slider. */
export const AUTO_ACCEPT_DELAY_MAX = 10;
