import { describe, expect, it } from 'vitest';

import { compareContract, type FrameworkPin } from '../scripts/contract-check.ts';

const VERSIONS = { world: 6, provider: 6, bot: 7 } as const;

const PIN: FrameworkPin = { framework: 'cortico', version: '0.2.17', kind: 'world', api: 6 };

/** 一切正常的基线，各用例只动一个字段。 */
function facts(overrides: { api?: number; kind?: string; frameworkVersion?: string; frameworkName?: string } = {}) {
  return {
    mine: { name: 'cortico-world-coach', cortico: { kind: overrides.kind ?? 'world', api: overrides.api ?? 6 } },
    framework: { name: overrides.frameworkName ?? 'cortico', version: overrides.frameworkVersion ?? '0.2.17' },
  };
}

function verdict(overrides: Parameters<typeof facts>[0] = {}, pin: FrameworkPin = PIN) {
  const { mine, framework } = facts(overrides);
  return compareContract(pin, mine, framework, VERSIONS);
}

describe('框架契约体检', () => {
  it('passes when the pin, the plugin and the vendored framework all agree', () => {
    const { problems, notes } = verdict();
    expect(problems).toEqual([]);
    expect(notes).toEqual(['契约一致：world v6']);
  });

  it('fails when the host has moved the framework to another version', () => {
    const { problems } = verdict({ frameworkVersion: '0.3.0' });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('框架版本已从 0.2.17 变成 0.3.0');
    // 提示要先跑 verify 再改钉子，而不是反过来。
    expect(problems[0]).toContain('不要为了让它变绿而直接改钉子');
  });

  it('fails when the vendored framework is no longer the pinned package', () => {
    const { problems } = verdict({ frameworkName: 'cortico-next' });
    expect(problems.some((p) => p.includes('符号链接指错了'))).toBe(true);
  });

  it('fails when the declared contract is older than the framework requires', () => {
    const { problems } = verdict({ api: 5 });
    expect(problems.some((p) => p.includes('契约太旧') && p.includes('已经是 v6'))).toBe(true);
  });

  it('fails when the declared contract is newer than the vendored framework', () => {
    const { problems } = verdict({ api: 7 });
    expect(problems.some((p) => p.includes('契约太新') && p.includes('只到 v6'))).toBe(true);
  });

  it('fails when cortico.api is missing entirely', () => {
    const { problems } = compareContract(PIN, { cortico: { kind: 'world' } }, facts().framework, VERSIONS);
    expect(problems).toContain('package.json 没有声明 cortico.api，宿主会拒绝加载。');
  });

  it('fails when the kind changed but the pin still says world', () => {
    const { problems } = verdict({ kind: 'bot' });
    expect(problems.some((p) => p.includes('cortico.kind 是「bot」'))).toBe(true);
  });

  it('fails when the framework does not know the kind at all', () => {
    const { problems } = verdict({ kind: 'shard' });
    expect(problems.some((p) => p.includes('框架不认识 kind「shard」'))).toBe(true);
  });

  it('fails when the pin itself was edited instead of the code', () => {
    // 只把钉子里的 api 改成 7：这一条必须红，否则「改钉子让它变绿」就成了后门。
    const { problems } = verdict({}, { ...PIN, api: 7 });
    expect(problems.some((p) => p.includes('framework-pin.json 写的 api 是 7'))).toBe(true);
  });
});
