/**
 * Reaching the client: which channel supplies the port and password, and what happens when neither does.
 *
 * The WeGame install measured on 2026-11-26 had a 0-byte lockfile, so "an empty file" is a normal case
 * with its own meaning, not a parse failure to log.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CLIENT_PROCESS_SCRIPT,
  clientProcessScript,
  credentialsFromCommandLine,
  credentialsFromLockfiles,
  parseClientCommandLine,
  parseLockfile,
  resolveCredentials,
} from '../src/lcu.ts';

/** What `LeagueClientUx.exe` actually looked like on the measured machine (path shortened). */
const REAL_COMMAND_LINE =
  'e:/program files (x86)/wegameapps/英雄联盟/LeagueClient/LeagueClientUx.exe ' +
  '--riotclient-auth-token=SVZ7qhMxgr_kD-lLWB7_Dg --riotclient-app-port=51014 ' +
  '--riotclient-tencent --region=TENCENT --locale=zh_CN ' +
  '--remoting-auth-token=zPfdPtlCSJHKg1CIdmzrxg --app-port=61165 ' +
  '--install-directory=e:\\program files (x86)\\wegameapps\\英雄联盟\\LeagueClient';

describe('lockfile', () => {
  it('parses the five fields', () => {
    expect(parseLockfile('LeagueClient:123:456:secret:https', 'C:\\x\\lockfile')).toEqual({
      pid: 123,
      port: 456,
      password: 'secret',
      protocol: 'https',
      source: 'lockfile',
      file: 'C:\\x\\lockfile',
    });
  });

  it('treats an empty lockfile as no lockfile at all', () => {
    expect(parseLockfile('', 'C:\\x\\lockfile')).toBeNull();
    expect(parseLockfile('   \n', 'C:\\x\\lockfile')).toBeNull();
  });

  it('rejects a line without a usable pid, port or password', () => {
    expect(parseLockfile('LeagueClient::456:secret:https', 'f')).toBeNull();
    expect(parseLockfile('LeagueClient:1:0:secret:https', 'f')).toBeNull();
    expect(parseLockfile('LeagueClient:1:456::https', 'f')).toBeNull();
  });

  it('skips 0-byte placeholders and takes the one with content', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-lock-'));
    const empty = join(dir, 'lockfile');
    writeFileSync(empty, '', 'utf8');

    expect(await credentialsFromLockfiles(empty)).toBeNull();

    writeFileSync(empty, 'LeagueClient:4242:61165:tok:https', 'utf8');
    const parsed = await credentialsFromLockfiles(empty);
    expect(parsed?.port).toBe(61165);
    expect(parsed?.pid).toBe(4242);
  });

  it('returns null for a path that does not exist', async () => {
    expect(await credentialsFromLockfiles(join(tmpdir(), 'no-such-lockfile-here'))).toBeNull();
  });
});

describe('command line', () => {
  it('takes the LCU port and token, not the riotclient ones', () => {
    expect(parseClientCommandLine(35168, REAL_COMMAND_LINE)).toEqual({
      pid: 35168,
      port: 61165,
      password: 'zPfdPtlCSJHKg1CIdmzrxg',
    });
  });

  it('accepts the space-separated form too', () => {
    expect(parseClientCommandLine(7, 'LeagueClientUx.exe --app-port 5000 --remoting-auth-token abc')).toEqual({
      pid: 7,
      port: 5000,
      password: 'abc',
    });
  });

  it('accepts the TFT client’s single-dash arguments', () => {
    // 实测国服 2026-11 的 `TFTTencentClient.exe`：参数名不同、单横线，端口与 LoL 客户端相同。
    const line =
      '"e:/program files (x86)/wegameapps/英雄联盟/TFT/TFTTencentClient.exe" "-WorldId==1793" "-culture=zh_CN" ' +
      '"-riotgamesapi-patchline-id=NJ100" "-LeagueClientPort=49212" "-LeagueClientAuthToken=HIgH46hfpuhcBimb1edDWg"';
    expect(parseClientCommandLine(17740, line)).toEqual({
      pid: 17740,
      port: 49212,
      password: 'HIgH46hfpuhcBimb1edDWg',
    });
  });

  it('returns null when either half is missing', () => {
    expect(parseClientCommandLine(1, '--app-port=61165')).toBeNull();
    expect(parseClientCommandLine(1, '--remoting-auth-token=abc')).toBeNull();
    expect(parseClientCommandLine(1, '')).toBeNull();
  });

  it('reads the pid and command line out of the process listing', async () => {
    const run = vi.fn(async () =>
      [
        '35168|' + REAL_COMMAND_LINE,
        '99999|something else entirely',
      ].join('\r\n'),
    );
    const creds = await credentialsFromCommandLine({ run });
    expect(run).toHaveBeenCalledWith(CLIENT_PROCESS_SCRIPT);
    expect(creds).toMatchObject({ pid: 35168, port: 61165, source: 'command-line', protocol: 'https', file: '' });
  });

  it('returns null when the listing is empty or has no client line', async () => {
    expect(await credentialsFromCommandLine({ run: async () => '' })).toBeNull();
    expect(await credentialsFromCommandLine({ run: async () => '99999|no args here\r\n' })).toBeNull();
  });

  it('queries the client image by name, and refuses a name that is not a plain file name', () => {
    expect(clientProcessScript()).toContain("Name='LeagueClientUx.exe'");
    expect(clientProcessScript('coachprobe.exe')).toContain("Name='coachprobe.exe'");
    expect(() => clientProcessScript("x'; Remove-Item C:\\ -Recurse; '")).toThrow();
  });
});

describe('resolveCredentials', () => {
  it('prefers a lockfile that has content and never runs the command-line lookup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-lock-'));
    const file = join(dir, 'lockfile');
    writeFileSync(file, 'LeagueClient:1:61165:tok:https', 'utf8');
    const run = vi.fn(async () => '');

    const result = await resolveCredentials(file, { run });
    expect(result.credentials?.source).toBe('lockfile');
    expect(run).not.toHaveBeenCalled();
    expect(result.tried[0]).toContain('lockfile 可用');
  });

  it('falls through to the command line when the lockfile is an empty placeholder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-lock-'));
    const file = join(dir, 'lockfile');
    writeFileSync(file, '', 'utf8');

    const result = await resolveCredentials(file, { run: async () => `35168|${REAL_COMMAND_LINE}` });
    expect(result.credentials?.source).toBe('command-line');
    expect(result.tried).toEqual(['lockfile 没读到（缺失或 0 字节占位）', '进程命令行可用（LeagueClientUx.exe）']);
  });

  it('falls through to the TFT client image when the classic one is not running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-lock-'));
    const file = join(dir, 'lockfile');
    writeFileSync(file, '', 'utf8');

    // 只开云顶独立客户端：LeagueClientUx.exe 查不到，TFT.exe 有参数。名单里的名字要按顺序试。
    const asked: string[] = [];
    const result = await resolveCredentials(file, {
      run: async (script) => {
        asked.push(script);
        return script.includes("Name='TFT.exe'") ? `777|${REAL_COMMAND_LINE}` : '';
      },
    });
    expect(result.credentials?.port).toBe(61165);
    expect(result.tried.at(-1)).toContain('TFT.exe');
    expect(asked.some((script) => script.includes("Name='LeagueClientUx.exe'"))).toBe(true);
  });

  it('reports both channels as tried when neither works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-lock-'));
    const file = join(dir, 'lockfile');
    writeFileSync(file, '', 'utf8');

    const result = await resolveCredentials(file, { run: async () => '' });
    expect(result.credentials).toBeNull();
    expect(result.tried).toHaveLength(2);
  });
});
