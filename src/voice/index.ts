/**
 * 说话层（设计文档 §2.5 / SH4）：源 → 归一（Moment）→ 闸门 → 话术 → 出口。
 *
 * 出口三处，同一份措辞：`coach.moment` 事件、`coach_live` 末尾的回看、页面「这一局」时间轴。
 * 三条线（峡谷 / 乱斗 / 云顶）共用这一层，各自只换预算与话术参数。
 *
 * 这一层不认识 World、不读时钟、不碰 I/O——所以能在测试里逐条断言「第 2 条会被静默挡下」。
 */
export {
  EVENT_KINDS,
  isEventKind,
  KIND_PRIORITY,
  KIND_WEIGHTS,
  LEDGER_KINDS,
  momentId,
  sortByPriority,
  speechOf,
  VERBATIM_KINDS,
  type Moment,
  type MomentKind,
  type MomentSide,
  type MomentWeight,
  type SpeechTier,
} from './moment.ts';
export {
  budgetFor,
  CHATTY_SILENCE_FACTOR,
  KIND_COOLDOWN_MS,
  isVoiceLevel,
  isVoiceLevelOrEmpty,
  levelAllows,
  levelForLine,
  readVoiceLevel,
  readVoiceLevelOrEmpty,
  VOICE_BUDGETS,
  VOICE_LEVEL_LABELS,
  VOICE_LEVEL_SHORT,
  VOICE_LEVELS,
  VoiceGate,
  type GateBudget,
  type GateReason,
  type GateVerdict,
  type VoiceLevel,
  type VoiceLevels,
} from './gate.ts';
export { choiceText, enteredText, gamesLabel, lookBackLine, momentBody, spokenQueue, voiceSummary, type CandidateView } from './speak.ts';
export {
  continuedStreak,
  killLabel,
  matchClock,
  objectSide,
  safeFacts,
  STREAK_WINDOW_SEC,
  streakAt,
  turretTier,
} from './events.ts';
export {
  aceMoment,
  aramLiveMoments,
  benchNote,
  candidateNote,
  expiredCandidate,
  latencyText,
  STREAK_MIN,
  type AramLiveContext,
} from './aram.ts';
export { RIFT_QUIET_SEC, riftLiveMoments, type RiftLiveContext } from './rift.ts';
export { TFT_CHOICE_DEBOUNCE_MS, tftMoments, type TftVoiceInput, type TftVoicePrev } from './tft.ts';
export {
  builtinRules,
  isPackFileName,
  isVoiceProfileId,
  parseVoicePack,
  readVoiceProfile,
  renderHint,
  ruleFor,
  ruleKey,
  VOICE_PACK_FILE,
  VOICE_PACK_MAX_RULES,
  VOICE_PROFILE_LABELS,
  VOICE_PROFILE_NOTES,
  VOICE_PROFILES,
  VOICE_RULE_MAX_CHARS,
  type RuleTable,
  type VoicePackBad,
  type VoicePackOk,
  type VoiceProfileId,
} from './profiles/index.ts';
