/** The World's configuration section, and the defaults it starts from. */
import type { WorldSection } from 'cortico/world.ts';
import type { VoiceLevel } from './voice/gate.ts';
import type { VoiceProfileId } from './voice/profiles/types.ts';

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
  /**
   * 对局档：局内 / 选人 / 匹配中两次读 gameflow 之间隔几秒（1–30）。
   *
   * 只在「有活局要看」时用它；大厅里走 `idlePollSeconds`。两档的取舍见 `polling.ts`。
   */
  pollSeconds: number;
  /** 待机档：大厅里没有活局（或客户端没开）时的间隔（1–300 秒）。默认 15。 */
  idlePollSeconds: number;
  /** 退避上限：连续「客户端在跑但读不到」时的最大间隔（30–600 秒）。默认 60。 */
  backoffMaxSeconds: number;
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
   * Hide augment win rates and win-rate ranks. **On by default** (2026-12-02, when this version went
   * to the extension market).
   *
   * Riot's League Game Policy forbids displaying augment win rates in any website, application or
   * overlay. The package ships through a public market, so the safe posture is the default one: a
   * fresh install shows neither the rate nor the rank derived from it. Turning it off is a local,
   * personal-use decision.
   */
  hideAugmentWinRates: boolean;
  /**
   * Shop odds table for the pool calculator, as JSON: `{"8":[0.18,0.25,0.32,0.22,0.03]}`.
   * Empty means "not configured" and the calculator only reports copies left. The client does not
   * expose this table in its static data, so it is never guessed.
   */
  tftShopOdds: string;
  /**
   * 话痨档位（`SH6`）：`off` / `quiet` / `normal` / `chatty`。
   * `off` 只留 `coach.phase` 与 `coach.gameover`（即不发任何 `coach.moment`）。
   */
  voiceLevel: VoiceLevel;
  /** 按线覆盖 `voiceLevel`；空串表示跟随。三条线各一个，页面上分别写。 */
  voiceRift: VoiceLevel | '';
  voiceAram: VoiceLevel | '';
  voiceTft: VoiceLevel | '';
  /**
   * 保底口吻（`SH11`）：`coach` / `teammate` / `tablemate` / `custom`。
   *
   * **它不是人格**。人格在 persona，扩展读不到；这里只回答「没有人格、或人格没规定时，
   * 参考措辞该怎么说」。默认 `coach` = 不加参考行，正文与旧版逐字相同。
   */
  voiceProfile: VoiceProfileId;
  /**
   * `voiceProfile = custom` 时读哪份话术包：相对部署目录的文件名，默认 `coach-voice.json`。
   * 只接受文件名（不允许路径分隔符），避免一份配置把读取引到部署目录之外。
   */
  voicePack: string;
}

export function coachDefaults(): CoachConfigSection {
  return {
    enabled: false,
    lockfile: '',
    pollSeconds: 2,
    idlePollSeconds: 15,
    backoffMaxSeconds: 60,
    mayhem: true,
    mayhemLog: '',
    onlineTables: true,
    autoAccept: false,
    autoAcceptDelaySeconds: 0,
    hideAugmentWinRates: true,
    tftShopOdds: '',
    voiceLevel: 'normal',
    voiceRift: '',
    voiceAram: '',
    voiceTft: '',
    voiceProfile: 'coach',
    voicePack: '',
  };
}

export const POLL_SECONDS_MIN = 1;
export const POLL_SECONDS_MAX = 30;

/** Upper bound for the accept delay, mirroring the config page's slider. */
export const AUTO_ACCEPT_DELAY_MAX = 10;
