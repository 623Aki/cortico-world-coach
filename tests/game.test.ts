import { describe, expect, it } from 'vitest';
import { CLIENT_PROCESS, GAME_PROCESS, presenceLine, readRunningProcesses } from '../src/game.ts';

/** `tasklist /FO CSV /NH` 的表格，字节原样：进程名是 ASCII，其余列不参与判断。 */
const table = (...images: string[]): Buffer =>
  Buffer.from(
    ['"System Idle Process","0","Services","0","8 K"', ...images.map((name, i) => `"${name}","${1000 + i}","Console","1","120,000 K"`)].join('\r\n'),
    'latin1',
  );

describe('readRunningProcesses', () => {
  it('sees the client and the match process in the table', async () => {
    const found = await readRunningProcesses(async () => table(CLIENT_PROCESS, GAME_PROCESS));
    expect(found).toEqual({ client: true, lol: true, tft: false, game: true });
  });

  it('sees the client alone between matches', async () => {
    const found = await readRunningProcesses(async () => table(CLIENT_PROCESS, 'LeagueClient.exe'));
    expect(found).toEqual({ client: true, lol: true, tft: false, game: false });
  });

  it('sees the mainland TFT client, whose image name is not TFT.exe', async () => {
    // 实测国服 2026-11：TFT 独立客户端是 `TFTTencentClient.exe` + `-Win64-Shipping.exe`。
    const found = await readRunningProcesses(async () => table('TFTTencentClient.exe', 'TFTTencentClient-Win64-Shipping.exe'));
    expect(found).toEqual({ client: true, lol: false, tft: true, game: false });
  });

  it('counts both clients when TFT is open beside the LoL client', async () => {
    const found = await readRunningProcesses(async () => table(CLIENT_PROCESS, 'TFTTencentClient.exe'));
    expect(found).toEqual({ client: true, lol: true, tft: true, game: false });
  });

  it('does not take a longer image name for the match process', async () => {
    // The name must match with its quotes; a launcher helper with a similar name is not the game.
    const found = await readRunningProcesses(async () => table('League of Legends Helper.exe'));
    expect(found).toEqual({ client: false, lol: false, tft: false, game: false });
  });

  it('reports a failed check instead of claiming nothing runs', async () => {
    const found = await readRunningProcesses(async () => { throw new Error('tasklist 不在'); });
    expect(found.client).toBe(false);
    expect(found.game).toBe(false);
    expect(found.error).toContain('tasklist 不在');
  });
});

describe('presenceLine', () => {
  it('says what is up', () => {
    expect(presenceLine({ client: true, lol: true, tft: false, game: true })).toBe('进程：英雄联盟客户端运行中，对局运行中');
    expect(presenceLine({ client: true, lol: true, tft: false, game: false })).toBe('进程：英雄联盟客户端运行中，对局没运行');
  });

  it('names TFT instead of calling it “客户端”', () => {
    expect(presenceLine({ client: true, lol: false, tft: true, game: false })).toBe('进程：TFT 客户端运行中，对局没运行');
    expect(presenceLine({ client: true, lol: true, tft: true, game: false })).toBe(
      '进程：英雄联盟客户端 + TFT 客户端运行中，对局没运行',
    );
  });

  it('says why it could not tell', () => {
    expect(presenceLine(null)).toBe('进程：还没查');
    expect(presenceLine({ client: false, lol: false, tft: false, game: false, error: '只有 Windows 上能查进程（国服 WeGame 版）' }))
      .toContain('只有 Windows');
  });
});
