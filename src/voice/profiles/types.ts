/**
 * 保底口吻的数据形状（设计文档 §13.4 / `SH11`）。
 *
 * 「口吻」不是人格：人格在 persona（扩展读不到，也不该假装读得到）。这里只回答
 * 「没有人格、或人格没规定时，这句话该怎么说」。
 *
 * 表按 `(line, kind, side)` 索引，键写作 `rift.highlight.ours`。值是**参考行模板**：
 * `{fact}` 代事实行（去掉句末句号），没有 `{fact}` 时整串当尾巴接在事实后面。
 * 模板里不许出现新的数字、新的分边，也不许出现指挥词——参考行只是换一种说法。
 */
import type { ModeLine } from '../../modes.ts';
import type { MomentKind, MomentSide } from '../moment.ts';

/** 四个口吻。`custom` 从部署目录读一份用户可编辑的话术包。 */
export type VoiceProfileId = 'coach' | 'teammate' | 'tablemate' | 'custom';

/** 平表：`'rift.highlight.ours' → '{fact}，这波咱们赚了。'`。平表是为了能原样存进 JSON。 */
export type RuleTable = Readonly<Record<string, string>>;

/** 一个内置口吻。`rules` 为空表示「不加参考行」，正文就是事实行本身。 */
export interface VoiceProfileTable {
  id: VoiceProfileId;
  rules: RuleTable;
}

/** `(line, kind, side)` → 表键。三处拼法只在这里写一次，避免各调用点各拼一套。 */
export function ruleKey(line: ModeLine, kind: MomentKind, side: MomentSide): string {
  return `${line}.${kind}.${side}`;
}

/** 从表里取一条模板；没有就是 `undefined`（调用方据此不加参考行）。 */
export function ruleFor(
  table: RuleTable,
  line: ModeLine,
  kind: MomentKind,
  side: MomentSide,
): string | undefined {
  return table[ruleKey(line, kind, side)];
}

/**
 * 把模板渲染成一句参考措辞。
 *
 * - 模板里的 `{fact}` 换成事实行（去掉句末句号）；
 * - 没有 `{fact}` 时按尾巴处理：`事实。` + 模板；
 * - 渲染结果与事实行相同就返回 `null`——同一句话写两遍只会让人以为要说两遍。
 */
export function renderHint(fact: string, template: string | undefined): string | null {
  if (!template) return null;
  const core = fact.replace(/[。；]$/, '');
  const text = template.includes('{fact}') ? template.split('{fact}').join(core) : `${core}${template}`;
  return text === fact ? null : text;
}
