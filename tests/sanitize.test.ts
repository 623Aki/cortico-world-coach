/**
 * 外来文本清洗：只动字符，不改语义；长度是硬上限。
 *
 * 这些用例的意义主要在「隐形字符」那几条：漏一段就等于开一条「看着一样、实际不是同一个串」的
 * 通道，而账本判重与知识包查找都靠名字比对。
 */
import { describe, expect, it } from 'vitest';
import { cleanName, cleanText, cleanToken, errorText, ERROR_MAX, NAME_MAX, TOKEN_MAX } from '../src/sanitize.ts';

describe('sanitize', () => {
  it('删掉零宽、软连字符、双向控制与 BOM', () => {
    const dirty = '\u200B劫\u00AD\u202E\uFEFF';
    expect(cleanName(dirty)).toBe('劫');
  });

  it('把换行、制表与控制字符折成空格，并折叠多余空白', () => {
    expect(cleanText('第一行\n第二行\t第三行\u0007')).toBe('第一行 第二行 第三行');
  });

  it('名字截 24 字，令牌截 64 字', () => {
    expect(cleanName('英'.repeat(40))).toHaveLength(NAME_MAX);
    expect(cleanToken('9'.repeat(80))).toHaveLength(TOKEN_MAX);
    // 纯数字的真号逐字不变：清洗不能把同一局拆成两局。
    expect(cleanToken('7451234567')).toBe('7451234567');
  });

  it('报错文本只折行与截断，语义逐字保留', () => {
    const text = errorText(new Error('Unexpected token\nin JSON at position 1'));
    expect(text).toBe('Unexpected token in JSON at position 1');
    expect(errorText(new Error('x'.repeat(300)))).toHaveLength(ERROR_MAX);
    expect(errorText(new Error('不是合法 JSON'))).toBe('不是合法 JSON');
  });

  it('非字符串一律空串，不把 undefined 写成 "undefined"', () => {
    expect(cleanText(undefined)).toBe('');
    expect(cleanName(null)).toBe('');
    expect(cleanToken(42)).toBe('');
  });
});
