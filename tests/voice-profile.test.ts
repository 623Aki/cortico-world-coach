/**
 * 保底口吻（`SH11`）：表怎么取、参考行怎么渲染、话术包怎么验。
 *
 * 这里只测纯函数：文件读取在 `world.ts`，它的失败路径在 `world.test.ts` 里单独验。
 */
import { describe, expect, it } from 'vitest';
import {
  builtinRules,
  isVoiceProfileId,
  parseVoicePack,
  readVoiceProfile,
  renderHint,
  ruleFor,
  ruleKey,
  VOICE_PACK_MAX_RULES,
  VOICE_PROFILES,
  VOICE_PROFILE_LABELS,
  VOICE_RULE_MAX_CHARS,
} from '../src/voice/profiles/index.ts';

describe('口吻枚举', () => {
  it('四个合法值；拼错按 coach 走，不当成 custom', () => {
    expect(VOICE_PROFILES).toEqual(['coach', 'teammate', 'tablemate', 'custom']);
    for (const id of VOICE_PROFILES) expect(isVoiceProfileId(id)).toBe(true);
    expect(isVoiceProfileId('teammate ')).toBe(false);
    expect(readVoiceProfile('tablemt')).toBe('coach');
    expect(readVoiceProfile(undefined)).toBe('coach');
    expect(readVoiceProfile('custom')).toBe('custom');
    // 每个口吻都有给人看的名字：设置页的选项直接取它，不另抄一份。
    for (const id of VOICE_PROFILES) expect(VOICE_PROFILE_LABELS[id].length).toBeGreaterThan(0);
  });
});

describe('规则表', () => {
  it('coach 是空表：没人动配置时正文里不会多出参考行', () => {
    expect(builtinRules('coach')).toEqual({});
  });

  it('键的形状是「线.档位.分边」，两个内置口吻的键都合形', () => {
    expect(ruleKey('rift', 'highlight', 'ours')).toBe('rift.highlight.ours');
    const shape = /^(rift|aram|tft|none)\.(highlight|note|encourage|choice|milestone|result)\.(ours|theirs|none)$/;
    for (const id of ['teammate', 'tablemate'] as const) {
      const rules = builtinRules(id);
      expect(Object.keys(rules).length).toBeGreaterThan(0);
      for (const key of Object.keys(rules)) expect(key).toMatch(shape);
    }
  });

  it('照说档（choice / milestone）不写参考措辞：写了也念不出来', () => {
    for (const id of ['teammate', 'tablemate'] as const) {
      const rules = builtinRules(id);
      expect(rules['rift.choice.none']).toBeUndefined();
      expect(rules['rift.milestone.none']).toBeUndefined();
      expect(rules['tft.choice.none']).toBeUndefined();
    }
  });

  it('查表：没有这一条就是 undefined', () => {
    const rules = builtinRules('teammate');
    expect(ruleFor(rules, 'rift', 'highlight', 'ours')).toBeTruthy();
    expect(ruleFor(rules, 'rift', 'encourage', 'none')).toBeUndefined();
  });
});

describe('renderHint', () => {
  it('{fact} 换成事实（去掉句号），或者当尾巴接在后面', () => {
    expect(renderHint('三杀（12:31）。', '{fact}，这波漂亮。')).toBe('三杀（12:31），这波漂亮。');
    expect(renderHint('三杀（12:31）。', '，这波漂亮。')).toBe('三杀（12:31），这波漂亮。');
  });

  it('同一句话不重复渲染；没有模板就没有参考行', () => {
    expect(renderHint('三杀（12:31）。', undefined)).toBeNull();
    expect(renderHint('三杀（12:31）。', '{fact}。')).toBeNull();
  });

  it('同一事实换口吻出不同句子', () => {
    const fact = '己方推掉二塔（20:00）。';
    const asTeammate = renderHint(fact, ruleFor(builtinRules('teammate'), 'rift', 'note', 'ours'));
    const asTablemate = renderHint(fact, ruleFor(builtinRules('tablemate'), 'rift', 'note', 'ours'));
    expect(asTeammate).toBeTruthy();
    expect(asTablemate).toBeTruthy();
    expect(asTeammate).not.toBe(asTablemate);
    // 两种说法都以事实开头：删掉后半句仍是完整事实。
    expect(asTeammate?.startsWith('己方推掉二塔（20:00）')).toBe(true);
    expect(asTablemate?.startsWith('己方推掉二塔（20:00）')).toBe(true);
  });

  it('参考行里不出现指挥词', () => {
    const banned = ['必须', '快去', '先别', '应该', '建议选', '可以推', '能拿', '该拿'];
    for (const id of ['teammate', 'tablemate'] as const) {
      for (const template of Object.values(builtinRules(id))) {
        const line = renderHint('三杀（12:31）。', template) ?? '';
        for (const word of banned) expect(line).not.toContain(word);
      }
    }
  });
});

describe('话术包（custom）', () => {
  it('两种写法都认：带 rules 外壳，或裸的键值表', () => {
    const wrapped = parseVoicePack('{"name":"我的","rules":{"rift.note.ours":"{fact}，咱们不亏。"}}');
    expect(wrapped.ok).toBe(true);
    if (wrapped.ok) {
      expect(wrapped.name).toBe('我的');
      expect(wrapped.rules['rift.note.ours']).toBe('{fact}，咱们不亏。');
    }
    const bare = parseVoicePack('{"rift.note.ours":"{fact}，咱们不亏。"}');
    expect(bare.ok).toBe(true);
    if (bare.ok) expect(Object.keys(bare.rules)).toEqual(['rift.note.ours']);
  });

  it('坏格式说原因，不静默回退', () => {
    expect(parseVoicePack('不是 JSON')).toEqual({ ok: false, note: '话术包不是合法 JSON' });
    expect(parseVoicePack('[]').ok).toBe(false);
    expect(parseVoicePack('{"rules":[]}').ok).toBe(false);
    expect(parseVoicePack('{}').ok).toBe(false);
    expect(parseVoicePack('{"rules":{}}').ok).toBe(false);
  });

  it('键写错或值太长只丢那一条，其余照收，并点名丢了什么', () => {
    const pack = parseVoicePack(
      JSON.stringify({
        rules: {
          'rift.note.ours': '{fact}，咱们不亏。',
          'rift.note.mine': '键的分边写错了',
          '推塔': '键不是三段式',
          'aram.note.theirs': 'x'.repeat(VOICE_RULE_MAX_CHARS + 1),
          'aram.note.ours': '',
        },
      }),
    );
    expect(pack.ok).toBe(true);
    if (pack.ok) {
      expect(Object.keys(pack.rules)).toEqual(['rift.note.ours']);
      expect(pack.dropped.sort()).toEqual(['aram.note.ours', 'aram.note.theirs', 'rift.note.mine', '推塔'].sort());
    }
  });

  it('条数有上限：超出的部分算被丢掉，不当成没读到', () => {
    const unique: Record<string, string> = {};
    const kinds = ['highlight', 'note', 'encourage', 'choice', 'milestone', 'result'] as const;
    const sides = ['ours', 'theirs', 'none'] as const;
    let n = 0;
    for (const kind of kinds) for (const side of sides) for (const line of ['rift', 'aram', 'tft', 'none'] as const) {
      unique[`${line}.${kind}.${side}`] = `{fact}，第 ${n} 条。`;
      n += 1;
    }
    const pack = parseVoicePack(JSON.stringify({ rules: unique }));
    expect(pack.ok).toBe(true);
    if (pack.ok) {
      expect(Object.keys(pack.rules)).toHaveLength(VOICE_PACK_MAX_RULES);
      expect(pack.dropped.length).toBe(n - VOICE_PACK_MAX_RULES);
    }
  });
});
