/**
 * `coach`：默认口吻，也就是今天三条线的原样子。
 *
 * 表刻意是空的：没人动配置时**不加参考行**，正文与改动前逐字相同。
 * 「默认行为不变」这条验收靠的就是这张空表，不是靠调用点判断。
 */
import type { VoiceProfileTable } from './types.ts';

export const COACH: VoiceProfileTable = {
  id: 'coach',
  rules: {},
};
