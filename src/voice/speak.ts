/**
 * 话术：事实 → 可直接说出口的成句（设计文档 §2.3 的三种口吻、§5.4 的一行预算）。
 *
 * 为什么话术要和事实分开：现在的 `coach.gameover` 只给台账（编号 + 阶段），模型拿到后要自己
 * 编一句人话，编出来十次十个样。成句与事实分开给，模型想改写有 `facts`，不想改写就直接说，
 * 风格才稳定。
 *
 * 三条硬约束写在这里，也写在 `tests/voice.test.ts` 里：
 *   1. 只陈述已发生的事实 + 最多一句情绪；不出现指挥词（必须 / 快去 / 先别 / 应该 / 建议选 / 可以推）。
 *   2. 乱斗 ≤1 行、≤20 字量级；峡谷 / 云顶 ≤2 行。
 *   3. 看不到的东西主动说看不到（云顶进局那句），不装懂。
 *
 * 2026-11-30 起多了一条分档规则（§13.2 / `SH9`）：这里产出的成句是**事实行**，不是「Coo 唯一
 * 能说的话」。`verbatim` 档照说，`fact` 档可以由当前口吻补一行参考措辞（`momentBody`）。
 */
import { MODE_LINE_NONE_NOTE, type ModeLine } from '../modes.ts';
import { percent, slotLabel } from '../format.ts';
import { speechOf, type Moment } from './moment.ts';

/** 三选一的候选，已经折算成展示口径（位号 0-based，展示在位号里 +1）。 */
export interface CandidateView {
  slot: number;
  /** 中文名优先，资料表没收录时是客户端给的 api 名。 */
  name: string;
  /** 稀有度：棱彩 / 金 / 银；资料表没收录时为空串。 */
  tier: '棱彩' | '金' | '银' | '';
  /** 本英雄口径的胜率（0–1）。矩阵没缓存时为 null。 */
  heroWin: number | null;
  heroGames: number | null;
  lowSample: boolean;
  /** 全局口径的胜率（0–1）。资料表没收录时为 null。 */
  globalWin: number | null;
  /**
   * 锻造器类（`AR10`）。它不是一张「该选哪张」的牌：后期买得到，选它不构成决策。
   * 标记在这里，是为了让 `choiceText` 在排序时把它剔掉——不是靠调用方记得先过滤。
   */
  anvil?: boolean;
}

/** `12000` → `1.2 万局`；`8432` → `8432 局`。样本量写到人一眼能掂量的粒度。 */
export function gamesLabel(games: number | null): string {
  if (games === null || !Number.isFinite(games) || games < 0) return '样本量客户端没给';
  if (games >= 10_000) return `${(games / 10_000).toFixed(1)} 万局`;
  return `${Math.round(games)} 局`;
}

/**
 * 说出口的队列名。客户端的名字是中文就用它——云顶的模式名（「自然之力 恭喜发财」）只存在于
 * 客户端字段里，分桶名说不出来；反过来 `Ranked Solo/Duo` 这种英文名念着别扭，用分桶的中文名。
 */
export function spokenQueue(clientName: string, kind: string): string {
  const name = clientName.trim();
  if (name && /[\u4e00-\u9fff]/.test(name)) return name;
  return kind || name || '队列客户端没给';
}

/**
 * 进局那一句。云顶走 `TF7` 的形态：先承认看不到棋盘，再给一个能继续说话的口子。
 * `none` 档固定说「这个模式我没有数据」——沉默得像坏了，比说不知道更糟。
 */
export function enteredText(line: ModeLine, queue: string): string {
  const where = queue || '队列客户端没给';
  if (line === 'tft') {
    return `进了（${where}）。我看不到你的棋盘，需要时说一句阵容，我帮你对榜。`;
  }
  if (line === 'none') {
    return `进了（${where}）。${MODE_LINE_NONE_NOTE}`;
  }
  return `进了（${where}）。`;
}

/**
 * 三选一那一句：**一行、首 8 字给结论**。
 *
 * 四条规则按顺序退化，任何一条都不阻塞推送：
 *   1. 三张都有本英雄口径 → 给位号 + 本英雄胜率；
 *   2. 矩阵还没缓存 → 退回全局口径，并说明是全局（`M4.7`：不等待 2.4 MB 矩阵）；
 *   3. 合规模式（`hideAugmentWinRates`）→ 只给位号、名字、稀有度，不排序、不给名次、不给胜率；
 *   4. 什么数都没有 → 老实说没有可比的胜率。
 */
export function choiceText(candidates: readonly CandidateView[], opts: { hideWinRates: boolean }): string {
  if (candidates.length === 0) return '三张候选没读到。';

  // `AR10`：锻造器不参与排序。三张全是它时返回空串——调用方据此整条不说，
  // 而不是编一句「这三张都差不多」——后期每次买锻造器都来一句，那是最吵的沉默。
  const usable = candidates.filter((candidate) => candidate.anvil !== true);
  const anvilNote = usable.length < candidates.length ? '（锻造器不参与）' : '';
  if (usable.length === 0) return '';

  if (opts.hideWinRates) {
    const list = usable
      .map((candidate) => `${candidate.slot + 1} ${candidate.name}${candidate.tier ? `（${candidate.tier}）` : ''}`)
      .join('、');
    return `${list}｜合规模式：不排序${anvilNote}。`;
  }

  const heroPool = usable.filter((candidate) => candidate.heroWin !== null);
  if (heroPool.length === usable.length) {
    const best = heroPool.reduce((a, b) => ((b.heroWin ?? 0) > (a.heroWin ?? 0) ? b : a));
    const note = best.lowSample ? '，样本偏少' : '';
    return `${slotLabel(best.slot)}，本英雄 ${percent(best.heroWin)}（${gamesLabel(best.heroGames)}${note}）${anvilNote}。`;
  }

  const globalPool = usable.filter((candidate) => candidate.globalWin !== null);
  if (globalPool.length === usable.length) {
    const best = globalPool.reduce((a, b) => ((b.globalWin ?? 0) > (a.globalWin ?? 0) ? b : a));
    return `${slotLabel(best.slot)}，全局 ${percent(best.globalWin)}（本英雄口径还没缓存）${anvilNote}。`;
  }

  const list = usable.map((candidate) => `${candidate.slot + 1} ${candidate.name}`).join('、');
  return `${list}｜没有可比的胜率，按手感选${anvilNote}。`;
}

/**
 * `coach_live` 末尾的回看：错过推送的人补一眼，也顺便证明「它这一局说过话」。
 *
 * 这里报的是**事实摘要**与条数，不是「Coo 当时说的原话」：正文是保底句（`Moment.text`），
 * 模型完全可以按人格说成另一个样子。继续把保底句当「它说过的话」复述，会让「三处同一份措辞」
 * 这条结构保证变成 bug 来源（设计文档 §13.5）。
 */
export function lookBackLine(moments: readonly Moment[], limit = 3): string {
  if (moments.length === 0) return '';
  const tail = moments.slice(-limit);
  const items = tail.map((moment) => {
    const body = moment.text.replace(/[。；]$/, '');
    // 成句按约定自带时刻；只在它没带时补，免得回看里出现「（02:41）（02:41）」。
    return moment.at && !body.includes(moment.at) ? `${body}（${moment.at}）` : body;
  });
  const scope = tail.length < moments.length ? `这一局说过 ${moments.length} 条，最近 ${tail.length} 条` : `这一局说过 ${moments.length} 条`;
  return `${scope}（事实）：${items.join('；')}。`;
}

/**
 * 一个 Moment 说出口的正文（设计文档 §13.2 的三档）。
 *
 * - `verbatim`：正文就是那句成品句，不加任何说明——三选一的窗口里，多一行都是干扰；
 * - `fact`：第一行事实，第二行「可参考这样说：…」。没有参考行时只剩第一行，**事实不丢**；
 * - `ledger`：台账原样。
 *
 * `hint` 参数让调用方（`speak()`）把当前口吻算出来的措辞传进来，而不必改 `Moment` 本体。
 */
export function momentBody(moment: Moment, hint?: string | null): string {
  if (speechOf(moment) !== 'fact') return moment.text;
  const suggestion = (hint ?? moment.hint ?? '').trim();
  if (!suggestion || suggestion === moment.text) return moment.text;
  return `${moment.text}\n可参考这样说：${suggestion}`;
}

/** 会话层的一句话摘要（设置页与 `coach_health` 共用），说明「这一局说了几条」。 */
export function voiceSummary(line: ModeLine, said: number, cap: number): string {
  const budget = `${said}/${cap}`;
  return `这一局播报 ${budget} 条（${line === 'rift' ? '峡谷' : line === 'aram' ? '乱斗' : line === 'tft' ? '云顶' : '未支持的模式'}口径）`;
}
