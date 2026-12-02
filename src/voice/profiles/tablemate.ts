/**
 * `tablemate`：坐在旁边看的人。抽离、点评式，不站队、不催。
 *
 * 与 `teammate` 的区别只在落点：这一套说的是「场上发生了什么意味着什么」，
 * 那一套说的是「咱们现在怎么样」。两者都不许添事实（见 `teammate.ts` 的三条自律）。
 */
import type { VoiceProfileTable } from './types.ts';

export const TABLEMATE: VoiceProfileTable = {
  id: 'tablemate',
  rules: {
    'rift.highlight.ours': '{fact}，这一波把节奏拿回来了。',
    'rift.highlight.none': '{fact}，这一波分量不轻。',
    'rift.note.ours': '{fact}，这一步走在了前面。',
    'rift.note.theirs': '{fact}，场面开始往对面偏。',
    'rift.encourage.theirs': '{fact}，这种局面还有得打。',
    'aram.highlight.ours': '{fact}，这一波接得很整。',
    'aram.note.theirs': '{fact}，局面开始往对面偏。',
    'aram.encourage.theirs': '{fact}，还有得打。',
  },
};
