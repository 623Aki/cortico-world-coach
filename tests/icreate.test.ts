import { createCipheriv } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CMD_ALL_PICKS,
  CMD_CANDIDATES,
  CMD_PICK,
  CMD_PLAYERS,
  allPicksOf,
  candidatesOf,
  decryptLine,
  deriveKey,
  filledCandidates,
  localPlayerOf,
  parseEvent,
  parseLogLine,
  pickedIndexOf,
  readFrom,
} from '../src/icreate.ts';

const PUUID = 'c091ef39-359e-5f7a-aba9-c9589ea1ef5e';

/** 按客户端的写法加密一段明文，只用于测试解密这一段。 */
function encrypt(plain: string, key: Buffer): string {
  const cipher = createCipheriv('aes-128-cbc', key, key);
  return Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('hex');
}

/** 把事件包成日志里那一行的明文形状。 */
function gameLog(payload: unknown): string {
  return `game-log-> ${JSON.stringify(payload)}`;
}

describe('日志行与解密', () => {
  it('splits a log line into time, level and ciphertext', () => {
    const line = '[2026-11-26 00:06:47.580] [info]  9e7bdeab3fd64768311c5b7faa76e12a';
    expect(parseLogLine(line)).toEqual({
      at: '2026-11-26 00:06:47.580',
      level: 'info',
      cipher: '9e7bdeab3fd64768311c5b7faa76e12a',
    });
  });

  it('ignores lines that are not in that shape', () => {
    expect(parseLogLine('')).toBeNull();
    expect(parseLogLine('2026-11-26 00:06:47 随便一行')).toBeNull();
  });

  it('derives a 16-byte key from the puuid and round-trips a payload', () => {
    const key = deriveKey(PUUID);
    // 文档写的是「sha256 的十六进制前 16 个字符，按 UTF-8 字节用」，不是 16 字节的哈希值。
    expect(key.length).toBe(16);
    expect(key.toString('utf8')).toMatch(/^[0-9a-f]{16}$/);

    const plain = gameLog({ dwSubCmd: 694, params: { dwAugmentIndex: 1 } });
    expect(decryptLine(encrypt(plain, key), key)).toBe(plain);
  });

  it('returns null instead of throwing when the key is wrong or the block is short', () => {
    const wrong = deriveKey('00000000-0000-0000-0000-000000000000');
    const plain = gameLog({ dwSubCmd: 694, params: { dwAugmentIndex: 1 } });
    expect(decryptLine(encrypt(plain, deriveKey(PUUID)), wrong)).toBeNull();
    expect(decryptLine('9e7b', deriveKey(PUUID))).toBeNull();
  });
});

describe('事件解析', () => {
  const key = deriveKey(PUUID);
  const read = (payload: unknown) => parseEvent(gameLog(payload), '2026-11-26 00:11:21.790');

  it('keeps only the lines carrying a game-log payload', () => {
    expect(parseEvent('[wss]:payload gzip压缩: 8538 -> 1077 字节', 'x')).toBeNull();
    expect(parseEvent('TFT事件693被过滤，符文名称不完整', 'x')).toBeNull();
    expect(read({ dwSubCmd: 693, form: 'game', params: {} })?.cmd).toBe(CMD_CANDIDATES);
  });

  it('reads candidates in slot order and keeps empty slots as empty strings', () => {
    // 真实形状：客户端固定给 5 个卡位，本模式只填前 3 个。
    const event = read({
      dwSubCmd: 693,
      form: 'game',
      params: {
        astAugments: [
          { bIsAbilityAugment: 0, chSpellSlot: 0, szAugmentName: 'ARAM_Flashy' },
          { bIsAbilityAugment: 0, chSpellSlot: 0, szAugmentName: 'ARAM_ThreadtheNeedle' },
          { bIsAbilityAugment: 0, chSpellSlot: 0, szAugmentName: 'PinballSnowball' },
          { bIsAbilityAugment: 0, chSpellSlot: 0, szAugmentName: '' },
          { bIsAbilityAugment: 0, chSpellSlot: 0, szAugmentName: '' },
        ],
      },
    })!;
    expect(candidatesOf(event)).toHaveLength(5);
    expect(filledCandidates(event)).toEqual(['ARAM_Flashy', 'ARAM_ThreadtheNeedle', 'PinballSnowball']);
  });

  it('treats the all-empty candidate push as the end of a round', () => {
    const event = read({
      dwSubCmd: 693,
      params: { astAugments: [{ szAugmentName: '' }, { szAugmentName: '' }, { szAugmentName: '' }] },
    })!;
    expect(filledCandidates(event)).toEqual([]);
  });

  it('reads the picked slot', () => {
    expect(pickedIndexOf(read({ dwSubCmd: 694, params: { dwAugmentIndex: 1 } })!)).toBe(1);
    expect(pickedIndexOf(read({ dwSubCmd: 694, params: {} })!)).toBeNull();
  });

  it('maps every player to their picked augments, skipping the blanks', () => {
    const event = read({
      dwSubCmd: CMD_ALL_PICKS,
      params: {
        astPlayerHextechAugmentSelectionList: [
          { dwHeroNetID: 1073741832, astAugments: [{ szAugmentName: 'Twinfire' }, { szAugmentName: '' }] },
          { dwHeroNetID: 1073741833, astAugments: [{ szAugmentName: '' }] },
          { astAugments: [{ szAugmentName: 'NoNetId' }] },
        ],
      },
    })!;
    const picks = allPicksOf(event);
    expect(picks.get(1073741832)).toEqual(['Twinfire']);
    expect(picks.get(1073741833)).toEqual([]);
    expect(picks.size).toBe(2); // 没有 net id 的那条直接丢掉，不能凭顺序猜人
  });

  it('finds the local player and decodes the percent-encoded fields', () => {
    const event = read({
      dwSubCmd: CMD_PLAYERS,
      params: {
        astPlayerList: [
          { dwIsLocal: 0, dwNetWorkID: 1073742161, szHeroName: '%4e%61%61%66%69%72%69', dwTeamID: 100 },
          {
            dwIsLocal: 1,
            dwNetWorkID: 1073742163,
            szHeroName: '%5a%65%64',
            dwTeamID: 100,
            szSummonerName: '%e6%b0%b4%e6%98%a0',
            szCurrentEloRank: 'EMERALD',
          },
        ],
      },
    })!;
    const local = localPlayerOf(event)!;
    expect(local).toEqual({
      netId: 1073742163,
      heroName: 'Zed',
      teamId: 100,
      summonerName: '水映',
      rank: 'EMERALD',
    });
  });

  it('says it does not know who the local player is rather than guessing', () => {
    const event = read({ dwSubCmd: CMD_PLAYERS, params: { astPlayerList: [{ dwIsLocal: 0 }] } })!;
    expect(localPlayerOf(event)).toBeNull();
  });
});

describe('自末尾增量读取', () => {
  it('returns only what was appended since the last offset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'icreate-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, 'a\nb\n', 'utf8');

    const first = readFrom(path, 0);
    expect(first.lines).toEqual(['a', 'b']);

    writeFileSync(path, 'a\nb\nc\n', 'utf8');
    const second = readFrom(path, first.offset);
    expect(second.lines).toEqual(['c']);
  });

  it('holds back a half-written line until it is complete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'icreate-'));
    const path = join(dir, 'main.log');
    writeFileSync(path, 'a\nb', 'utf8');
    const first = readFrom(path, 0);
    expect(first.lines).toEqual(['a']);

    writeFileSync(path, 'a\nb\n', 'utf8');
    expect(readFrom(path, first.offset).lines).toEqual(['b']);
  });

  it('does nothing when the file is gone', () => {
    expect(readFrom(join(tmpdir(), 'nope-icreate.log'), 0)).toEqual({ lines: [], offset: 0 });
  });
});
