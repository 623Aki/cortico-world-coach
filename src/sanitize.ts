/**
 * 外来文本的清洗（对齐 `cortico-world-lol` 的 `src/sanitize.ts` 口径）。
 *
 * 为什么需要这一层：本包现在开始**落盘**（账本）与**按名字查资料**（知识包），两处都吃客户端给的
 * 自由文本——英雄名、模式名、召唤师名（只在内存比对，不进盘）、以及 `err.message`。`err.message`
 * 是唯一还能带着真换行出门的一类：V8 会把出错位置附近的文件内容原样截进报错文本，而报错文本会
 * 进回执与页面。
 *
 * 三条口径，别在别处另写一套：
 *   1. **清洗在取值处做**，不在出口糊一层。出口再洗会把回执里合法的换行排版一起折掉。
 *   2. **只动字符，不改写语义**。「不是合法 JSON」这类话必须逐字还在，否则排查故障时读到的是空话。
 *   3. **长度是硬上限**：名字 24 字、令牌 64 字、报错 120 字、进模型的一行 600 字。
 *
 * 隐形字符表覆盖：软连字符、零宽与双向控制、双向隔离、BOM、C0/C1 控制字符。漏一段就等于开一条
 * 「看着一样、实际不是同一个串」的通道——账本判重与知识查找都靠名字比对，这条必须齐。
 */

/** 名字类字段的上限（英雄名、模式名、队列名）。 */
export const NAME_MAX = 24;
/** 令牌类字段的上限（对局号、版本号、事件 ID 一类）。 */
export const TOKEN_MAX = 64;
/** 报错文本的上限：够看清是什么坏了，又不至于把半份文件贴进回执。 */
export const ERROR_MAX = 120;
/** 进模型上下文的一行上限。 */
export const LINE_MAX = 600;

/** 软连字符、零宽、双向控制、双向隔离、BOM。 */
const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
/** C0 与 C1 控制字符（含 `\t` `\n` `\r`；折叠空白之前先把它们变成空格）。 */
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;

/**
 * 一段自由文本 → 单行、去隐形字符、折叠空白、按上限截断。
 *
 * 单行是刻意的：名字与令牌进的是「一行一个」的回执与 JSONL，允许换行就等于允许伪造第二条记录。
 */
export function cleanText(value: unknown, max: number = LINE_MAX): string {
  if (typeof value !== 'string') return '';
  const flat = value.replace(INVISIBLE, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max) : flat;
}

/** 名字（英雄 / 模式 / 队列）。 */
export function cleanName(value: unknown): string {
  return cleanText(value, NAME_MAX);
}

/** 令牌（对局号 / 版本 / 事件 ID）。纯数字的真号逐字不变，所以清洗不会把同一局拆成两局。 */
export function cleanToken(value: unknown): string {
  return cleanText(value, TOKEN_MAX);
}

/**
 * `err.message` → 一行可读的原因。
 *
 * 只折行、删隐形与控制字符、截 120 字，不改语义：排查时读到的必须是原话。
 */
export function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '');
  return cleanText(raw, ERROR_MAX);
}
