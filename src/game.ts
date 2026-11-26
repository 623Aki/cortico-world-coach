/**
 * Whether the game is running, read from the operating system rather than from the client.
 *
 * The client answers only while it is open, so it cannot say whether a match process is up — and on
 * the mainland WeGame build the client also refuses to start the game for a run launched as
 * administrator. `tasklist` answers both questions in one call, in a few tens of milliseconds.
 *
 * The output is read as bytes: the console code page differs per machine, but the two image names
 * are ASCII, so a byte search is both enough and immune to mojibake.
 */
import { execFile } from 'node:child_process';

/**
 * The launcher's own processes; present whenever a client is open.
 *
 * 三种形态都算「客户端在」：
 *   - 国服 WeGame 版英雄联盟 `LeagueClientUx.exe`；
 *   - 海外独立云顶 `TFT.exe`；
 *   - 国服独立云顶（实测 2026-11）`TFTTencentClient.exe`，以及它的 UE 客户端本体
 *     `TFTTencentClient-Win64-Shipping.exe`（带 TFT 窗口，进程名不是 `TFT.exe`，早前就是这么漏掉的）。
 */
export const CLIENT_PROCESSES = [
  'LeagueClientUx.exe',
  'TFT.exe',
  'TFTTencentClient.exe',
  'TFTTencentClient-Win64-Shipping.exe',
] as const;

/** 英雄联盟客户端本体。和 TFT 分成两组，因为「只开 TFT」是常见状态，不能一律叫「客户端」。 */
export const LOL_CLIENT_PROCESS = 'LeagueClientUx.exe';

/** TFT 独立客户端的进程名，命中一个就算 TFT 在跑。 */
export const TFT_CLIENT_PROCESSES = ['TFT.exe', 'TFTTencentClient.exe', 'TFTTencentClient-Win64-Shipping.exe'] as const;

/**
 * 只有这些进程会带 LCU 端口参数。UE 包体（`-Win64-Shipping.exe`）不带，拿去查只是白跑一次
 * PowerShell，所以凭据解析用这一份，不用上面那份完整的客户端名单。
 */
export const CREDENTIAL_PROCESSES = ['LeagueClientUx.exe', 'TFT.exe', 'TFTTencentClient.exe'] as const;

/** The classic client's image name. Diagnostics and tests still speak of one process. */
export const CLIENT_PROCESS = CLIENT_PROCESSES[0];

/** The match process. Present only while a game is actually running. */
export const GAME_PROCESS = 'League of Legends.exe';

/** How long to wait for `tasklist` before calling the check failed. Kept under the poll interval so a
 *  stuck check cannot hold up two polls in a row. */
const TASKLIST_TIMEOUT_MS = 3000;

export interface RunningProcesses {
  /** 任一客户端在跑（英雄联盟或 TFT 独立版）。保留这个字段，调用方不必关心是哪一种。 */
  client: boolean;
  /** 英雄联盟客户端在跑。 */
  lol: boolean;
  /** TFT 独立客户端在跑；它不通过 LCU 上报对局，只能确认进程存在。 */
  tft: boolean;
  /** A match process is up. */
  game: boolean;
  /** Why the check could not tell, when it could not; both flags are then false. */
  error?: string;
}

export type TasklistRun = (args: readonly string[]) => Promise<Buffer>;

/** One `tasklist` call, its whole table, as bytes. */
export function runTasklist(args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      'tasklist.exe',
      [...args],
      { windowsHide: true, encoding: 'buffer', timeout: TASKLIST_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        // A tasklist that wrote its table and then reported a non-zero status still answered.
        if (err && !stdout) reject(err);
        else resolve(stdout as Buffer);
      },
    );
  });
}

/** Whether either image name appears in the table `tasklist /FO CSV` writes. */
export function readRunningProcesses(run: TasklistRun = runTasklist): Promise<RunningProcesses> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ client: false, lol: false, tft: false, game: false, error: '只有 Windows 上能查进程（国服 WeGame 版）' });
  }
  return run(['/FO', 'CSV', '/NH']).then(
    (out) => {
      const table = out.toString('latin1');
      const has = (name: string): boolean => table.includes(`"${name}"`);
      const lol = has(LOL_CLIENT_PROCESS);
      const tft = TFT_CLIENT_PROCESSES.some(has);
      return { client: lol || tft, lol, tft, game: has(GAME_PROCESS) };
    },
    (err: unknown) => ({
      client: false,
      lol: false,
      tft: false,
      game: false,
      error: `查不到进程：${err instanceof Error ? err.message : String(err)}`,
    }),
  );
}

/** One line for the tools and the panel: what is up, or why that could not be told. */
export function presenceLine(found: RunningProcesses | null): string {
  if (!found) return '进程：还没查';
  if (found.error) return `进程：${found.error}`;
  const clients =
    found.lol && found.tft
      ? '英雄联盟客户端 + TFT 客户端运行中'
      : found.tft
        ? 'TFT 客户端运行中'
        : found.lol
          ? '英雄联盟客户端运行中'
          : '客户端没运行';
  return `进程：${clients}，对局${found.game ? '运行中' : '没运行'}`;
}
