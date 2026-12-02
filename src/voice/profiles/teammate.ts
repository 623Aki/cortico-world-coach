/**
 * `teammate`：一起打的那个人。短、口语、用「咱们」，落点是情绪不是判断。
 *
 * 三条自律：
 *   1. 不添事实——参考行里不出现新的数字、新的分边、新的英雄名；
 *   2. 不指挥——不写「该」「必须」「快去」，也不写「先别」；
 *   3. 只覆盖 `fact` 档。`choice` / `milestone` 是照说档，写了也不会被读到（`speechOf` 先判档）。
 */
import type { VoiceProfileTable } from './types.ts';

export const TEAMMATE: VoiceProfileTable = {
  id: 'teammate',
  rules: {
    'rift.highlight.ours': '{fact}，这波咱们赚了。',
    'rift.highlight.none': '{fact}，这波挺关键。',
    'rift.note.ours': '{fact}，咱们这边不亏。',
    'rift.note.theirs': '{fact}，这笔先记着。',
    'rift.encourage.theirs': '{fact}，还有得打。',
    'aram.highlight.ours': '{fact}，这波接得漂亮。',
    'aram.note.ours': '{fact}，咱们这边不亏。',
    'aram.note.theirs': '{fact}，还有得打。',
    'aram.encourage.theirs': '{fact}，复活回来还有得打。',
  },
};
