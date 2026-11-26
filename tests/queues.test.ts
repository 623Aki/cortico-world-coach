/**
 * Queue classification: the id table, the two fallbacks behind it, and the one-line rendering.
 *
 * Fixtures are shaped like the client's two endpoints, with the queue ids the client itself uses. The
 * point of these tests is the degradation path: an id the table does not know must still land in a
 * sensible bucket, and a queue nobody can classify must say so.
 */
import { describe, expect, it } from 'vitest';
import { parseGameVersion, queueKindOf, queueLine, kindLabel } from '../src/modes.ts';
import { parseQueues } from '../src/queues.ts';

/** The shape `/lol-game-data/assets/v1/queues.json` serves: a list, no `type`, no `isRanked`. */
const ASSET_SAMPLE = [
  { id: 400, name: 'Normal', shortName: 'Normal', gameSelectModeGroup: 'kSummonersRift' },
  { id: 420, name: 'Ranked Solo/Duo', shortName: 'Ranked Solo/Duo', gameSelectModeGroup: 'kSummonersRift' },
  { id: 440, name: 'Ranked Flex', shortName: 'Ranked Flex', gameSelectModeGroup: 'kSummonersRift' },
  { id: 450, name: 'ARAM', shortName: 'ARAM', gameSelectModeGroup: 'kARAM' },
  { id: 1090, name: 'Teamfight Tactics (Normal)', gameSelectModeGroup: 'kTeamfightTactics' },
  { id: 1100, name: 'Teamfight Tactics (Ranked)', gameSelectModeGroup: 'kTeamfightTactics' },
  { id: 2400, name: 'ARAM: Mayhem', gameSelectModeGroup: 'kARAM' },
];

/** The shape `/lol-game-queues/v1/queues` serves: same entries, plus `type`, `isRanked`, `gameMode`. */
const RICH_SAMPLE = ASSET_SAMPLE.map((entry) => ({
  ...entry,
  type: { 400: 'NORMAL', 420: 'RANKED_SOLO_5x5', 440: 'RANKED_FLEX_SR', 450: 'ARAM_UNRANKED_5x5', 1090: 'TFT', 1100: 'RANKED_TFT', 2400: 'KIWI' }[
    entry.id as 400
  ],
  isRanked: entry.id === 420 || entry.id === 440 || entry.id === 1100,
  gameMode: entry.id === 2400 ? 'KIWI' : 'CLASSIC',
}));

describe('parseQueues', () => {
  it('reads the list shape', () => {
    const catalog = parseQueues(ASSET_SAMPLE, 'assets');
    expect(catalog.size).toBe(7);
    expect(catalog.get(2400)).toEqual({
      id: 2400,
      name: 'ARAM: Mayhem',
      group: 'kARAM',
      type: '',
      isRanked: null,
      gameMode: '',
    });
  });

  it('reads an object keyed by queue id, which some builds serve instead', () => {
    const catalog = parseQueues({ 420: { name: 'Ranked Solo/Duo' }, 450: { name: 'ARAM' } }, 'assets');
    expect(catalog.get(420)?.name).toBe('Ranked Solo/Duo');
    expect(catalog.get(450)?.name).toBe('ARAM');
  });

  it('keeps the richer fields when they are there', () => {
    const catalog = parseQueues(RICH_SAMPLE, 'game-queues');
    expect(catalog.get(1100)?.type).toBe('RANKED_TFT');
    expect(catalog.get(1100)?.isRanked).toBe(true);
    expect(catalog.get(420)?.type).toBe('RANKED_SOLO_5x5');
  });

  it('gives an empty catalogue rather than throwing on a shape it does not know', () => {
    expect(parseQueues(null, 'assets').size).toBe(0);
    expect(parseQueues('nonsense', 'assets').size).toBe(0);
    expect(parseQueues([{ name: 'no id' }], 'assets').size).toBe(0);
  });

  it('answers nothing for a queue the client did not list', () => {
    expect(parseQueues(ASSET_SAMPLE, 'assets').get(9999)).toBeNull();
    expect(parseQueues(ASSET_SAMPLE, 'assets').get(null)).toBeNull();
  });
});

describe('queueKindOf', () => {
  const assets = parseQueues(ASSET_SAMPLE, 'assets');

  it('classifies the queues the client names today', () => {
    const cases: Array<[number, string]> = [
      [420, 'ranked-solo'],
      [440, 'ranked-flex'],
      [400, 'normal'],
      [450, 'aram'],
      [2400, 'mayhem'],
      [1090, 'tft-normal'],
      [1100, 'tft-ranked'],
    ];
    for (const [id, kind] of cases) expect(queueKindOf(id, assets.get(id))).toBe(kind);
  });

  it('treats every Mayhem variant as Mayhem', () => {
    for (const id of [2401, 2403, 2405, 2410, 2450]) expect(queueKindOf(id, null)).toBe('mayhem');
  });

  it('splits TFT queues that are neither normal nor ranked into their own bucket', () => {
    for (const id of [1110, 1130, 1160]) expect(queueKindOf(id, null)).toBe('tft-other');
  });

  it('falls back to the queue type for an id the table does not know yet', () => {
    const catalog = parseQueues(
      [
        { id: 9001, name: 'Ranked TFT Remix', type: 'RANKED_TFT', gameSelectModeGroup: 'kTeamfightTactics' },
        { id: 9002, name: 'Solo Remix', type: 'RANKED_SOLO_5x5', gameSelectModeGroup: 'kSummonersRift' },
      ],
      'game-queues',
    );
    expect(queueKindOf(9001, catalog.get(9001))).toBe('tft-ranked');
    expect(queueKindOf(9002, catalog.get(9002))).toBe('ranked-solo');
  });

  it('falls back to the mode group when the type is missing too', () => {
    const catalog = parseQueues(
      [
        { id: 9101, name: 'ARAM: Mayhem Night', gameSelectModeGroup: 'kARAM' },
        { id: 9102, name: 'ARAM', gameSelectModeGroup: 'kARAM' },
        { id: 9103, name: 'TFT Something', gameSelectModeGroup: 'kTeamfightTactics' },
      ],
      'assets',
    );
    expect(queueKindOf(9101, catalog.get(9101))).toBe('mayhem');
    expect(queueKindOf(9102, catalog.get(9102))).toBe('aram');
    expect(queueKindOf(9103, catalog.get(9103))).toBe('tft-other');
  });

  it('says "other" when there is nothing to go on', () => {
    expect(queueKindOf(null, null)).toBe('other');
    expect(queueKindOf(31337, null)).toBe('other');
    expect(queueKindOf(31337, parseQueues([{ id: 31337, name: 'Unknown' }], 'assets').get(31337))).toBe('other');
  });

  it('treats queue 0, which the client uses for custom lobbies, as "other"', () => {
    expect(queueKindOf(0, null)).toBe('other');
  });

  it('calls a Mayhem queue Mayhem even when its type is the plain ARAM one', () => {
    const catalog = parseQueues(
      [{ id: 9201, name: 'ARAM: Mayhem', type: 'ARAM_UNRANKED_5x5', gameSelectModeGroup: 'kARAM' }],
      'game-queues',
    );
    expect(queueKindOf(9201, catalog.get(9201))).toBe('mayhem');
  });
});

describe('queueLine', () => {
  const assets = parseQueues(ASSET_SAMPLE, 'assets');

  it('names the bucket once when the client name says the same thing', () => {
    expect(queueLine(420, '单双排', 'ranked-solo', assets.get(420))).toBe('单双排');
  });

  it('adds the client name when it narrows the bucket', () => {
    expect(queueLine(420, 'Ranked Solo/Duo', 'ranked-solo', assets.get(420))).toBe('单双排 · Ranked Solo/Duo');
  });

  it('uses the catalogue name when the gameflow did not carry one', () => {
    expect(queueLine(2400, null, 'mayhem', assets.get(2400))).toBe('海克斯大乱斗 · ARAM: Mayhem');
  });

  it('shows just the name for a queue with no bucket of its own', () => {
    expect(queueLine(480, 'Swiftplay', 'other', null)).toBe('Swiftplay');
    expect(queueLine(null, null, 'other', null)).toBe('未识别');
  });

  it('still reports a number when the client names nothing', () => {
    expect(queueLine(450, null, 'aram', null)).toBe('极地大乱斗 · 队列 450');
  });
});

describe('parseGameVersion', () => {
  it('reads the bare string the patch endpoint answers', () => {
    expect(parseGameVersion('14.23.1')).toBe('14.23.1');
    expect(parseGameVersion(' 14.23.1 ')).toBe('14.23.1');
  });

  it('reads a wrapped object too', () => {
    expect(parseGameVersion({ version: '14.23.1' })).toBe('14.23.1');
  });

  it('gives an empty string when the client said nothing usable', () => {
    expect(parseGameVersion(null)).toBe('');
    expect(parseGameVersion(42)).toBe('');
    expect(parseGameVersion({})).toBe('');
  });
});

describe('kind labels', () => {
  it('names every kind, including the ones nobody plays on purpose', () => {
    expect(kindLabel('mayhem')).toBe('海克斯大乱斗');
    expect(kindLabel('tft-other')).toBe('云顶其他');
    expect(kindLabel('other')).toBe('其他');
  });
});
