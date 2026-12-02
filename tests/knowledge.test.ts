/**
 * 知识包：只查本地文件，逐条点名没收下的条目，查不到就说查不到。
 *
 * 这里没有任何「网络」入口——一旦允许联网抓公告，这份资料就会变成一张没人负责的过期表格。
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KnowledgeFile, KNOWLEDGE_FILE, packSourceLine, parseKnowledge, searchKnowledge } from '../src/knowledge.ts';

const PACK = {
  version: 1,
  patch: '26.23',
  updatedAt: '2026-11-30',
  note: '人工摘要',
  champions: [
    { name: '劫', alias: 'Zed', counters: ['被稳定控制链锁住时输出窗口会断'], synergies: ['与护盾类强化叠加时更容易打出第二段'] },
    { name: '亚索', alias: 'Yasuo', counters: [], synergies: [] },
    { alias: 'Noname', counters: ['没有名字的条目要被点名丢掉'] },
  ],
  augments: [{ name: '无尽饥渴', note: '击杀后叠加攻速，上限随层数', source: 'https://example.com/notes' }],
};

describe('knowledge', () => {
  it('没有 name 的条目逐条点名，其余照收', () => {
    const { pack, dropped } = parseKnowledge(PACK);
    expect(pack.champions.map((item) => item.name)).toEqual(['劫', '亚索']);
    expect(dropped).toEqual(['champions[2] 没有 name']);
    expect(pack.augments).toHaveLength(1);
  });

  it('按中文名与别名都能查到英雄', () => {
    const { pack } = parseKnowledge(PACK);
    expect(searchKnowledge(pack, '劫')[0].title).toBe('劫（Zed）');
    expect(searchKnowledge(pack, 'zed')[0].title).toBe('劫（Zed）');
    expect(searchKnowledge(pack, '无尽饥渴')[0].kind).toBe('augment');
  });

  it('正文里提到的关键词也算命中，没中就是空数组', () => {
    const { pack } = parseKnowledge(PACK);
    expect(searchKnowledge(pack, '控制链')).toHaveLength(1);
    expect(searchKnowledge(pack, '亚索')[0].lines[0]).toContain('没有条目正文');
    expect(searchKnowledge(pack, '不存在的英雄')).toEqual([]);
  });

  it('来源行把版本、日期与「不含胜率」写清楚，缺的明说缺', () => {
    const line = packSourceLine(parseKnowledge(PACK).pack);
    expect(line).toContain('版本 26.23');
    expect(line).toContain('更新于 2026-11-30');
    expect(line).toContain('不含胜率与段位结论');
    expect(packSourceLine(parseKnowledge({}).pack)).toContain('版本没写');
  });

  it('文件不存在时说「没部署」，不抛错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-knowledge-'));
    const file = new KnowledgeFile(dir);
    const loaded = file.load();
    expect(loaded.pack).toBeNull();
    expect(loaded.note).toContain('没部署');
    expect(file.fileName).toBe(KNOWLEDGE_FILE);
  });

  it('坏 JSON 说清坏在哪；改文件后立即重读（mtime 缓存）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coach-knowledge-'));
    const target = join(dir, KNOWLEDGE_FILE);
    writeFileSync(target, '{ 这不是 JSON', 'utf8');
    const file = new KnowledgeFile(dir);
    // 坏包不是「一份合法的空包」：必须走到 `pack: null` 那条路，而不是回一份看起来正常的空页。
    expect(file.load().pack).toBeNull();
    expect(file.load().note).toContain('不是合法 JSON');

    writeFileSync(target, JSON.stringify(PACK), 'utf8');
    const reloaded = file.load();
    expect(reloaded.pack?.champions).toHaveLength(2);
    expect(reloaded.note).toContain('1 条没被采用');
  });

  it('只认文件名：配置里塞路径时退回默认名，读取不越出部署目录', () => {
    const file = new KnowledgeFile('C:\\bot', { fileName: '..\\..\\secret.json' });
    expect(file.fileName).toBe(KNOWLEDGE_FILE);
    expect(file.path.startsWith('C:\\bot')).toBe(true);
  });
});
