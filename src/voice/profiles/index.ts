/**
 * 保底口吻的入口（设计文档 §13.4 / `SH11`）：内置三套，外加一套从部署目录读的话术包。
 *
 * 这一层只做纯函数：不读文件、不认识 World。文件 I/O 在 `world.ts`，读出来交给 `parseVoicePack`
 * 验一遍——**坏了要说坏**，不能静默换成默认口吻还报「已保存」。
 */
import { COACH } from './coach.ts';
import { TABLEMATE } from './tablemate.ts';
import { TEAMMATE } from './teammate.ts';
import { ruleFor, renderHint, ruleKey, type RuleTable, type VoiceProfileId, type VoiceProfileTable } from './types.ts';

export { ruleFor, renderHint, ruleKey };
export type { RuleTable, VoiceProfileId, VoiceProfileTable };

/** 四个合法值。拼错按 `coach` 走，不当成 `custom`——手滑不该突然换一套措辞。 */
export const VOICE_PROFILES: readonly VoiceProfileId[] = ['coach', 'teammate', 'tablemate', 'custom'];

export const VOICE_PROFILE_LABELS: Readonly<Record<VoiceProfileId, string>> = {
  coach: '教练（默认）',
  teammate: '一起打的人',
  tablemate: '同桌的解说',
  custom: '自定义话术包',
};

export const VOICE_PROFILE_NOTES: Readonly<Record<VoiceProfileId, string>> = {
  coach: '陈述事实，不加额外的措辞建议。没人动配置时就是这个。',
  teammate: '短、口语，落点在情绪。参考行只换说法，不添事实。',
  tablemate: '抽离、点评式，说的是「意味着什么」。',
  custom: '读部署目录下的话术包 JSON；读不到或格式不对时回退教练口吻，并在设置页说明。',
};

/** 话术包默认文件名。放 `<部署目录>/coach-voice.json`。 */
export const VOICE_PACK_FILE = 'coach-voice.json';

/**
 * 话术包的合法文件名：只认文件名，不接受路径分隔符，也不接受 `.` / `..`。
 *
 * 保存侧（设置页）与读取侧必须用同一条判据：一边拒绝、另一边静默换成默认名的话，
 * 页面会报「已保存」，读回来却是另一个文件名。
 */
export function isPackFileName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const raw = value.trim();
  if (!raw || raw.length > 80 || /[\\/]/.test(raw)) return false;
  return raw !== '.' && raw !== '..';
}

/** 一条参考行的长度上限：它是要被念出来的一句话，不是段落。 */
export const VOICE_RULE_MAX_CHARS = 160;

/** 话术包最多几条：够覆盖三条线，又不至于变成第二个模板系统。 */
export const VOICE_PACK_MAX_RULES = 60;

const PROFILES: Readonly<Record<VoiceProfileId, VoiceProfileTable>> = {
  coach: COACH,
  teammate: TEAMMATE,
  tablemate: TABLEMATE,
  // `custom` 的表由 `parseVoicePack` 从文件里读；没有文件时就是空表（= 不加参考行）。
  custom: { id: 'custom', rules: {} },
};

export function isVoiceProfileId(value: unknown): value is VoiceProfileId {
  return typeof value === 'string' && (VOICE_PROFILES as readonly string[]).includes(value);
}

/** 配置里的值 → 合法口吻。认不出来的一律 `coach`（与 `readVoiceLevel` 同一个口径）。 */
export function readVoiceProfile(value: unknown): VoiceProfileId {
  return isVoiceProfileId(value) ? value : 'coach';
}

/** 内置口吻的规则表。`custom` 返回空表——它必须由调用方把文件内容传进来。 */
export function builtinRules(id: VoiceProfileId): RuleTable {
  return PROFILES[id].rules;
}

/** 键的合法形状：`线.档位.分边`。写错一个键不影响别的键，但要被点名。 */
const KEY_SHAPE = /^(rift|aram|tft|none)\.(highlight|note|encourage|choice|milestone|result)\.(ours|theirs|none)$/;

export interface VoicePackOk {
  ok: true;
  rules: RuleTable;
  /** 包里自报的名字；没写就是空串。 */
  name: string;
  /** 被丢掉的键：格式不对、太长、或不是字符串。空数组表示全都收下了。 */
  dropped: string[];
}

export interface VoicePackBad {
  ok: false;
  /** 说给人听的原因，直接进设置页那一行。 */
  note: string;
}

/**
 * 校验一份话术包。格式：
 * ```json
 * { "name": "我自己的说法", "rules": { "rift.highlight.ours": "{fact}，这波血赚。" } }
 * ```
 * 容忍 `{"rules": {...}}` 与裸 `{"键": "值"}` 两种写法——手写 JSON 的人不一定记得外面那层。
 */
export function parseVoicePack(raw: string): VoicePackOk | VoicePackBad {
  let root: unknown;
  try {
    root = JSON.parse(raw);
  } catch {
    return { ok: false, note: '话术包不是合法 JSON' };
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return { ok: false, note: '话术包最外层要是对象' };
  }
  const holder = root as Record<string, unknown>;
  const name = typeof holder.name === 'string' ? holder.name.trim().slice(0, 40) : '';
  const source = holder.rules !== undefined ? holder.rules : holder;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { ok: false, note: '话术包里的 rules 要是对象' };
  }

  const rules: Record<string, string> = {};
  const dropped: string[] = [];
  let total = 0;
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (key === 'name' || key === 'note') continue;
    total += 1;
    if (!KEY_SHAPE.test(key)) {
      dropped.push(key);
      continue;
    }
    if (typeof value !== 'string' || value.trim() === '' || value.length > VOICE_RULE_MAX_CHARS) {
      dropped.push(key);
      continue;
    }
    if (Object.keys(rules).length >= VOICE_PACK_MAX_RULES) {
      dropped.push(key);
      continue;
    }
    rules[key] = value.trim();
  }
  if (total === 0) return { ok: false, note: '话术包里一条规则都没有' };
  return { ok: true, rules, name, dropped };
}
