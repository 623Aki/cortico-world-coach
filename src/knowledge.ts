/**
 * 本地知识包：英雄克制配对与强化机制摘要（对齐 `cortico-world-lol` 的 `lol_knowledge`）。
 *
 * 为什么是「包」而不是内置内容：本包不自带结论性资料。胜率榜来自公开数据源（`sources/`），
 * 而「谁克谁、强化之间的相互作用」这类判断一旦写死进代码，就会以一张过期表格的形式冒充事实。
 * 所以这里只提供一个**部署时可放**的文件入口，格式固定、来源与日期必须自己写清楚；
 * 没放就明说没放，放坏了就明说坏在哪一行——不静默、不猜。
 *
 * 三条硬口径：
 *   1. **只查本地文件**，不联网、不抓公告；
 *   2. **只回事实，查不到就说查不到**，不做近似匹配的联想；
 *   3. 文案里不出现胜率与段位结论——连「强 / 弱」都不写，写的是机制。
 *
 * 文件名只认名字（不允许路径分隔符），读取不越出部署目录，与 `voicePack` 同一套规矩。
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { cleanName, cleanText, errorText } from './sanitize.ts';

/** 部署目录下的默认文件名。 */
export const KNOWLEDGE_FILE = 'coach-knowledge.json';

export interface KnowledgeChampion {
  /** 客户端口径的中文名（`劫`）。 */
  name: string;
  /** 资源别名（`Zed`）；有就一起参与匹配。 */
  alias: string;
  /** 机制层面的克制描述，一行一条。 */
  counters: string[];
  /** 与强化 / 队友机制的协同，一行一条。 */
  synergies: string[];
}

export interface KnowledgeAugment {
  name: string;
  /** 机制摘要，一行。 */
  note: string;
  /** 官方公告回链；没有就是空串。 */
  source: string;
}

export interface KnowledgePack {
  version: number;
  patch: string;
  updatedAt: string;
  note: string;
  champions: KnowledgeChampion[];
  augments: KnowledgeAugment[];
}

export function emptyPack(): KnowledgePack {
  return { version: 1, patch: '', updatedAt: '', note: '', champions: [], augments: [] };
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strList(value: unknown, max = 6): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => cleanText(item, 160))
    .filter((item) => item.length > 0)
    .slice(0, max);
}

/**
 * 盘上的 JSON → 包。类型不对的条目**逐条点名**（`champions[2] 没有 name`），
 * 收下的照常用——这与设置写回时「逐条点名被拒的键」同一个口径。
 */
export function parseKnowledge(raw: unknown): { pack: KnowledgePack; dropped: string[] } {
  const pack = emptyPack();
  const dropped: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { pack, dropped: ['整份文件不是对象'] };
  }
  const root = raw as Record<string, unknown>;
  pack.version = typeof root.version === 'number' ? root.version : 1;
  pack.patch = cleanName(root.patch);
  pack.updatedAt = cleanName(root.updatedAt);
  pack.note = cleanText(root.note, 200);

  const champions = Array.isArray(root.champions) ? root.champions : [];
  champions.forEach((item, index) => {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const name = cleanName(rec?.name);
    if (!rec || !name) {
      dropped.push(`champions[${index}] 没有 name`);
      return;
    }
    pack.champions.push({
      name,
      alias: cleanName(rec.alias),
      counters: strList(rec.counters),
      synergies: strList(rec.synergies),
    });
  });

  const augments = Array.isArray(root.augments) ? root.augments : [];
  augments.forEach((item, index) => {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const name = cleanName(rec?.name);
    if (!rec || !name) {
      dropped.push(`augments[${index}] 没有 name`);
      return;
    }
    pack.augments.push({
      name,
      note: cleanText(rec.note, 200),
      source: cleanText(rec.source, 200),
    });
  });

  return { pack, dropped };
}

/** 大小写不敏感、去空格的包含匹配。中文没有大小写，英文别名需要这一层。 */
function hit(haystack: string, needle: string): boolean {
  const a = haystack.toLowerCase().replace(/\s+/g, '');
  const b = needle.toLowerCase().replace(/\s+/g, '');
  return b.length > 0 && a.includes(b);
}

export interface KnowledgeHit {
  kind: 'champion' | 'augment';
  title: string;
  lines: string[];
}

/**
 * 按名字或关键词查。先按名字（含别名）精确一些地找，再退到「条目正文里提到」；
 * 两种都不中就是没中，不做拼音 / 首字母的联想。
 */
export function searchKnowledge(pack: KnowledgePack, query: string, limit = 5): KnowledgeHit[] {
  const needle = cleanName(query);
  if (!needle) return [];
  const hits: KnowledgeHit[] = [];

  for (const champion of pack.champions) {
    const named = hit(champion.name, needle) || (champion.alias ? hit(champion.alias, needle) : false);
    const mentioned =
      !named &&
      [...champion.counters, ...champion.synergies].some((line) => hit(line, needle));
    if (!named && !mentioned) continue;
    const lines: string[] = [];
    if (champion.counters.length > 0) lines.push(...champion.counters.map((line) => `克制：${line}`));
    if (champion.synergies.length > 0) lines.push(...champion.synergies.map((line) => `协同：${line}`));
    if (lines.length === 0) lines.push('这个英雄在知识包里没有条目正文。');
    hits.push({ kind: 'champion', title: champion.alias ? `${champion.name}（${champion.alias}）` : champion.name, lines });
  }

  for (const augment of pack.augments) {
    const named = hit(augment.name, needle);
    if (!named && !(augment.note && hit(augment.note, needle))) continue;
    const lines: string[] = [];
    if (augment.note) lines.push(`机制：${augment.note}`);
    if (augment.source) lines.push(`回链：${augment.source}`);
    if (lines.length === 0) lines.push('这个强化在知识包里没有条目正文。');
    hits.push({ kind: 'augment', title: augment.name, lines });
  }

  return hits.slice(0, Math.max(1, limit));
}

/** 回执里那句「这份东西是哪来的、有多旧」。缺日期就明说缺，不拿今天冒充。 */
export function packSourceLine(pack: KnowledgePack): string {
  const parts: string[] = [];
  parts.push(pack.patch ? `版本 ${pack.patch}` : '版本没写');
  parts.push(pack.updatedAt ? `更新于 ${pack.updatedAt}` : '更新日期没写');
  const tail = pack.note ? `；${pack.note}` : '';
  return `知识包：${parts.join('，')}；人工摘要，不含胜率与段位结论${tail}。`;
}

/**
 * 读部署目录里的知识包。mtime + 大小做缓存键：改文件立即生效，不必重开 World。
 *
 * 失败一律**返回说明**而不是抛错：知识包是可选资料，缺了不该让工具变成异常。
 */
export class KnowledgeFile {
  private cache: { key: string; pack: KnowledgePack | null; note: string } | null = null;

  constructor(
    private readonly botDir: string,
    private readonly options: { fileName?: string; read?: (file: string) => string } = {},
  ) {}

  /** 只认文件名：配置或调用方塞进路径分隔符时退回默认名字。 */
  get fileName(): string {
    const raw = (this.options.fileName ?? KNOWLEDGE_FILE).trim();
    if (!raw || /[\\/]/.test(raw) || raw === '.' || raw === '..') return KNOWLEDGE_FILE;
    return raw;
  }

  get path(): string {
    return join(this.botDir, this.fileName);
  }

  /**
   * 读一次。`pack` 为 `null` 表示这一份知识包不可用：没部署、读不出、或不是合法 JSON，
   * 具体是哪一种由 `note` 说清。坏包不能拿 `emptyPack()` 冒充「一份合法的空包」。
   */
  load(): { pack: KnowledgePack | null; note: string } {
    const file = this.path;
    const read = this.options.read ?? ((target: string) => readFileSync(target, 'utf8'));
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(file);
    } catch {
      return { pack: null, note: `没部署（${this.fileName} 不在部署目录里）` };
    }
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this.cache && this.cache.key === key) return { pack: this.cache.pack, note: this.cache.note };

    let text: string;
    try {
      text = read(file);
    } catch (err) {
      const note = `读不出 ${this.fileName}：${errorText(err)}`;
      this.cache = { key, pack: null, note };
      return { pack: null, note };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      const note = `${this.fileName} 不是合法 JSON：${errorText(err)}`;
      this.cache = { key, pack: null, note };
      return { pack: null, note };
    }
    const { pack, dropped } = parseKnowledge(raw);
    const note =
      dropped.length > 0
        ? `${this.fileName} 有 ${dropped.length} 条没被采用：${dropped.slice(0, 3).join('、')}`
        : '';
    this.cache = { key, pack, note };
    return { pack, note };
  }
}
