/**
 * 说话层（设计文档 §2.5 / SH4）：源 → 归一（Moment）→ 闸门 → 话术 → 出口。
 *
 * 出口三处，同一份措辞：`coach.moment` 事件、`coach_live` 末尾的回看、页面「这一局」时间轴。
 * 三条线（峡谷 / 乱斗 / 云顶）共用这一层，各自只换预算与话术参数。
 *
 * 这一层不认识 World、不读时钟、不碰 I/O——所以能在测试里逐条断言「第 2 条会被静默挡下」。
 */
export {
  KIND_PRIORITY,
  KIND_WEIGHTS,
  EVENT_KINDS,
  isEventKind,
  momentId,
  sortByPriority,
  type Moment,
  type MomentKind,
  type MomentSide,
  type MomentWeight,
} from './moment.ts';
export { KIND_COOLDOWN_MS, VOICE_BUDGETS, VoiceGate, type GateBudget, type GateReason, type GateVerdict } from './gate.ts';
export { choiceText, enteredText, gamesLabel, lookBackLine, spokenQueue, voiceSummary, type CandidateView } from './speak.ts';
