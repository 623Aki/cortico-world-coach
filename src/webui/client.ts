/**
 * The World's page: what the coach sees right now, plus the handful of switches worth a form.
 *
 * Everything shown comes from `status` / `read` on the server side — the same facts the tools answer
 * with. The page polls while it is open, so it follows the game without a manual refresh.
 *
 * The host renders config groups for personas and providers, but a World's own section has no form of
 * its own. That is why the settings live here: the page writes through the World's `save` method,
 * which persists into `worlds.coach` so the file and this form cannot disagree.
 */
import type { WebUiClientBundle, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';

interface Status {
  /** UTC instant, kept for anything that parses it. */
  at: string;
  /** `HH:MM:SS` in the World's configured timezone — what the page prints. */
  atLabel: string;
  presence: { client: boolean; lol: boolean; tft: boolean; game: boolean; error: string | null; line: string };
  client: {
    answering: boolean;
    phase: string;
    phaseLabel: string;
    mode: string;
    queue: string;
    queueKind: string;
    patch: string;
    line: string;
  };
  error: string | null;
  /** 这一局还在不在：局内 / 已结束·结算中 / 不在对局。 */
  gameState: {
    kind: 'in-game' | 'settling' | 'idle';
    label: string;
    why: string;
    endOfGame: boolean;
    note: string;
    lastGameId: number | null;
    /** `win` / `loss` / `unknown`：结算面板或局内 GameEnd 读到的那一个。 */
    result: 'win' | 'loss' | 'unknown';
    resultLabel: string;
    resultSource: 'lcd' | 'eog' | 'none' | string;
    resultNote: string;
  };
  mayhem: { listening: boolean; note: string; lines: string[] };
  /**
   * 这一局说过的几句（`SH4` 的第三处出口）。这里是**事实行**，不是 Coo 当时说的原话：
   * 它可能按人格改写，所以页面只当事实清单排出来（§13.5）。
   *
   * 页面已经不直接用这一项了：播报、被闸门挡下的原因、状态切换都在 `log` 里按时间排成一条线，
   * 这一项留给其他读状态的地方（巡检、工具）用。
   */
  moments?: Array<{ id: string; at: string; kind: string; speech?: string; text: string }>;
  /**
   * 运行日志（`SH12`）：最近 100 行，`seq` 单调递增，页面靠它增量追加。
   * `tone` 与 `ui.log` 的配色同一套词。
   */
  log?: Array<{ seq: number; at: string; tone: string; text: string }>;
  logSeq?: number;
  /** TFT 独立版：它的对局不写 LoL 的 gameflow，这一项是页面上唯一的来源。 */
  tft?: {
    kind: 'absent' | 'lobby' | 'ingame';
    label: string;
    why: string;
    queueKind: string | null;
    line: string;
    gameStatus: string;
    queueId: number | null;
    /** 云顶播报这一局说了几条、为什么安静。 */
    voiceNote?: string;
    resultNote?: string;
  };
  readAt: string | null;
}

interface ConfigState {
  autoAccept: boolean;
  autoAcceptDelaySeconds: number;
  autoAcceptDelayMax: number;
  hideAugmentWinRates: boolean;
  mayhem: boolean;
  onlineTables: boolean;
  /** 总档位与三条线的覆盖（空串 = 跟随总档位）。 */
  voiceLevel: string;
  voiceRift: string;
  voiceAram: string;
  voiceTft: string;
  /** 选项由服务端给：文案只写在 `voice/gate.ts` 一处，页面不另抄一份。 */
  voiceLevelOptions: SelectOption[];
  voiceLineOptions: SelectOption[];
  /** 「峡谷 正常｜大乱斗 正常｜云顶 安静」，服务端算好的实际生效档位。 */
  voiceEffective: string;
  /** 保底口吻（`SH11`）与它的选项；说明由服务端给（`custom` 读包失败时写失败原因）。 */
  voiceProfile: string;
  voiceProfileOptions: SelectOption[];
  voiceProfileNote: string;
  /** `custom` 读的那份话术包文件名（部署目录下）。 */
  voicePack: string;
  pollSeconds: number;
  pollSecondsMin: number;
  pollSecondsMax: number;
  /** 待机档与退避上限（两档 + 退避的另两个键）。 */
  idlePollSeconds: number;
  idlePollSecondsMin: number;
  idlePollSecondsMax: number;
  backoffMaxSeconds: number;
  backoffMaxSecondsMin: number;
  backoffMaxSecondsMax: number;
  /** 服务端算好的「现在用的是哪一档、为什么」，页面不自己推。 */
  pollLine: string;
  acceptLine: string;
  /** 上一次保存被服务端丢掉的键；空数组表示全都写进去了。 */
  dropped: string[];
}

interface SelectOption {
  value: string;
  label?: string;
}

/** 被丢掉的键在页面上的说法。没登记的键直接印原名，不猜。 */
const KEY_LABELS: Record<string, string> = {
  autoAccept: '自动接受',
  autoAcceptDelaySeconds: '延迟',
  hideAugmentWinRates: '合规模式',
  mayhem: '海克斯日志',
  onlineTables: '公开数据表',
  voiceLevel: '总档位',
  voiceRift: '峡谷档位',
  voiceAram: '大乱斗档位',
  voiceTft: '云顶档位',
  voiceProfile: '播报口吻',
  voicePack: '话术包',
  pollSeconds: '对局中频率',
  idlePollSeconds: '待机频率',
  backoffMaxSeconds: '退避上限',
};

/**
 * 选项来自服务端，所以 `<select>` 先建空的，读到配置后再填。填完再设值：先设值会被「选项还没到」
 * 抹成第一项。
 */
function fillOptions(select: HTMLSelectElement, options: readonly SelectOption[], value: string): void {
  select.replaceChildren(
    ...options.map((option) => {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label ?? option.value;
      return el;
    }),
  );
  select.value = value;
}

/** 胜负是从哪一条链路读到的。`none` 不会走到这里（没有结果时那一行根本不印）。 */
const RESULT_SOURCE: Record<string, string> = {
  lcd: '局内结束事件',
  eog: '结算面板',
};

const bundle: WebUiClientBundle = {
  panels: {
    status: {
      mount(ctx: WebUiPanelContext) {
        const { ui } = ctx;
        const card = ui.sheet({ title: '对局状态', en: 'live' });
        const lines = ui.msgline('正在读取…');
        const offer = ui.msgline('');
        /**
         * 运行日志（`SH12`）：替代原来那块「这一局说过」。播报、被闸门挡下的原因、对局与云顶状态
         * 切换、云顶局末读了什么、设置写回、读不到客户端的错误，全部按时间顺序排在这一条线上。
         *
         * 页面只管追加：服务端给 `seq`，比它大的才是新的。重进页面拿到最近 100 行做底，
         * 所以刷新之后前面的记录不会消失。贴底时自动滚，上翻看历史时不会被新行拽回去。
         */
        const box = ui.log({ maxHeight: '320px', max: 600, empty: '还没有记录。' });
        const legend = ui.msgline('运行日志：播报、没说的原因、状态切换、云顶局末与错误都记在这里。');
        // several lines in one element: keep the newlines the server's paragraphs use
        lines.style.whiteSpace = 'pre-line';
        offer.style.whiteSpace = 'pre-line';
        legend.style.whiteSpace = 'pre-line';
        let lastSeq = 0;
        const bar = ui.rowbar();
        const stamp = ui.msgline('');

        const refresh = async (): Promise<void> => {
          try {
            const s = await ctx.invoke<Status>('status');
            // 胜负这一行只在两种情况出现：读到了，或者正在结算但还没读到（写明卡在哪）。
            // 局内每 2 秒印一句「还没读到」是噪音，而「上一局赢了」正是这一页最该有的一行。
            const resultRow =
              s.gameState.result !== 'unknown'
                ? `上一局：${s.gameState.resultLabel} · ${RESULT_SOURCE[s.gameState.resultSource] ?? s.gameState.resultSource}`
                : s.gameState.kind === 'settling'
                  ? `上一局：${s.gameState.resultNote}`
                  : '';
            const rows = [
              s.presence.line,
              s.client.answering
                ? `阶段：${s.client.phaseLabel || s.client.phase}　模式：${s.client.mode || '未知'}`
                : '阶段：客户端没有应答',
              s.client.answering && s.client.queue ? `队列：${s.client.queue}` : '',
              s.client.answering ? `对局状态：${s.gameState.label}${s.gameState.kind === 'settling' ? `（${s.gameState.note}）` : ''}` : '',
              resultRow,
              // 云顶独立版：TFT 没在跑时这一项是 absent，不必占一行。
              s.tft && s.tft.kind !== 'absent' ? s.tft.line : '',
              // 云顶的播报与局末：这两行只在 TFT 在时出现，正好解释「它为什么这么安静」。
              s.tft && s.tft.kind !== 'absent' && s.tft.voiceNote ? `云顶播报：${s.tft.voiceNote}` : '',
              s.tft && s.tft.resultNote ? `云顶局末：${s.tft.resultNote}` : '',
              s.client.patch ? `版本：${s.client.patch}` : '',
              s.error ? `当前错误：${s.error}` : '',
            ].filter((row) => row.length > 0);
            lines.textContent = rows.join('\n');
            lines.classList.toggle('bad', !s.client.answering);
            offer.textContent = s.mayhem.lines.length > 0
              ? s.mayhem.lines.join('\n')
              : `三选一：${s.mayhem.note}`;
            // `moments` 仍然在状态里（巡检与工具用），但页面不再单独复述：它的每一行都已经
            // 由服务端以「播报」写进运行日志。
            const feed = s.log ?? [];
            // 服务端重启后序号从 0 重来：不清空就会一直等一个永远不来的更大序号。
            if ((s.logSeq ?? 0) < lastSeq) {
              box.clear();
              lastSeq = 0;
            }
            for (const entry of feed) {
              if (entry.seq <= lastSeq) continue;
              box.append(`${entry.at}  ${entry.text}`, (entry.tone || 'plain') as 'plain' | 'dim' | 'warn' | 'bad');
              lastSeq = entry.seq;
            }
            // The server formats this in `ctx.timezone`; the browser may well be in another one.
            stamp.textContent = `更新于 ${s.atLabel || ui.fmt.clock(s.at)}`;
          } catch (err) {
            lines.textContent = `读取失败：${String(err)}`;
            lines.classList.add('bad');
          }
        };

        bar.append(
          ui.button('刷新', { size: 'sm', onClick: () => void refresh() }),
          ui.h('span', 'grow'),
          stamp,
        );
        card.body.append(lines, offer, legend, box.el, bar);
        ctx.root.appendChild(card.el);

        void refresh();
        ctx.interval(() => void refresh(), 2000);
      },
    },

    config: {
      mount(ctx: WebUiPanelContext) {
        const { ui } = ctx;
        const card = ui.sheet({
          title: '设置',
          en: 'settings',
          desc: '这一页写进本机配置的 worlds.coach 段，改完立即生效，不需要重启。',
        });
        // 顶部只放读取失败：正常时它是空的，说明行已经在卡片头的 `desc` 里。
        const hint = ui.msgline('');
        const saveNote = ui.msgline('');
        const effective = ui.msgline('');
        const state = ui.msgline('');
        for (const line of [hint, effective, state]) line.style.whiteSpace = 'pre-line';

        // ── 播报密度（`SH6`）──────────────────────────────────────────────
        const level = ui.select({ cls: 'mono', onChange: (value) => void save({ voiceLevel: value }) });
        const rift = ui.select({ cls: 'mono', onChange: (value) => void save({ voiceRift: value }) });
        const aram = ui.select({ cls: 'mono', onChange: (value) => void save({ voiceAram: value }) });
        const tft = ui.select({ cls: 'mono', onChange: (value) => void save({ voiceTft: value }) });
        // `.fieldrow` 只把 input / textarea 撑满，select 不会自己长宽——四行下拉宽度不一致很难读。
        for (const select of [level, rift, aram, tft]) select.style.width = '100%';
        const voiceNote = ui.msgline(
          '档位只管「能说哪几类」，每局的条数上限不随档位变；「话多」是把静默窗口减半，不是把上限调高。\n' +
            '改动不追溯正在进行的这一局（闸门按局建，重连也不重建），下一局起按新档位。\n' +
            '推荐：先按「正常」打两局；嫌吵时先把最吵的那条线降一级，整档「关」留到最后一步。',
        );
        voiceNote.style.whiteSpace = 'pre-line';

        // ── 播报口吻（`SH11`）────────────────────────────────────────────
        // 口吻只决定「参考行怎么写」，人格在 Coo 那一侧：这句必须写在页面上，否则这里会变成
        // 第二个风格来源，跟人设打架（§13.4）。
        const profile = ui.select({ cls: 'mono', onChange: (value) => void save({ voiceProfile: value }) });
        profile.style.width = '100%';
        const profileNote = ui.msgline('');
        profileNote.style.whiteSpace = 'pre-line';

        // ── 读取（两档 + 退避）────────────────────────────────────────────
        // 对局中：局内 / 选人 / 匹配中。大厅里没有活局可看，走下面那一档就够。
        const poll = ui.input({
          type: 'number',
          value: '2',
          cls: 'mono',
          onChange: (value) => void save({ pollSeconds: Number(value) }),
        });
        const idle = ui.input({
          type: 'number',
          value: '15',
          cls: 'mono',
          onChange: (value) => void save({ idlePollSeconds: Number(value) }),
        });
        const backoff = ui.input({
          type: 'number',
          value: '60',
          cls: 'mono',
          onChange: (value) => void save({ backoffMaxSeconds: Number(value) }),
        });
        /**
         * 待机与退避放在同一行：它们是同一件事的两头——「慢下来」和「慢到哪为止」，
         * 分成两行反而看不出这层关系。
         */
        const rhythm = ui.h('div');
        rhythm.style.cssText = 'display:flex;gap:8px;align-items:center;min-width:0';
        const caption = (text: string): HTMLSpanElement => {
          const el = ui.h('span', null, text);
          el.style.cssText = 'color:var(--ink-dim);font-size:11px;white-space:nowrap';
          return el;
        };
        for (const box of [idle, backoff]) box.style.cssText = 'flex:1;min-width:0';
        rhythm.append(caption('待机'), idle, caption('退避上限'), backoff);
        /** 现在用的是哪一档由服务端给；页面只印，不自己算「阶段 → 档位」。 */
        const rhythmNote = ui.msgline('');
        rhythmNote.style.whiteSpace = 'pre-line';

        // ── 数据来源、合规、自动接受 ──────────────────────────────────────
        const mayhem = ui.checkbox('读取本机海克斯日志（三选一）', {
          title: '只读本机的 icreate 日志，用来认出屏幕上那三张牌。关掉后三选一与双方英雄都不再出现。',
          onChange: (checked) => void save({ mayhem: checked }),
        });
        const online = ui.checkbox('取用公开数据表', {
          title: '关掉后不发任何外网请求：强化榜、英雄榜、云顶阵容都不出，只说读不到。',
          onChange: (checked) => void save({ onlineTables: checked }),
        });
        const compliance = ui.checkbox('合规模式：不显示强化胜率', {
          title: '默认开启：强化胜率与由胜率算出的名次一起消失。关掉只在本机自用，对外分享前再打开。',
          onChange: (checked) => void save({ hideAugmentWinRates: checked }),
        });
        const accept = ui.checkbox('自动接受对局（峡谷 / 大乱斗）', {
          title: '开启后，匹配到人时按下面的延迟替你点一次「接受」。这是本插件唯一的写请求。云顶的确认框在本地没有接口，只能你自己点。',
          onChange: (checked) => void save({ autoAccept: checked }),
        });
        const delay = ui.input({
          type: 'number',
          value: '0',
          cls: 'mono',
          // 只挂 `change`：回车与失焦都会触发它一次，再挂 `onCommit` 会保存两遍。
          onChange: (value) => void save({ autoAcceptDelaySeconds: Number(value) }),
        });

        const voiceBox = ui.section('播报密度', 'coach.moment 说多少：档位决定能说哪几类，按线覆盖只影响那一条线。');
        const toneBox = ui.section('播报口吻', '同一句事实换一种说法。它只改参考行，不改你是谁。');
        const readBox = ui.section('读取', '多久问一次客户端。局内跟手、大厅省电；读不到时会自己慢下来。');
        const sourceBox = ui.section('数据来源', '关掉的来源直接说读不到，不会退回猜测。');
        const acceptBox = ui.section('自动接受与合规', '自动接受是唯一会写客户端的操作，默认关闭；其余功能仍然只读。');
        const footer = ui.msgline(
          '其余键仍归配置文件：lockfile / mayhemLog（安装路径，探测通常就对）、tftShopOdds（云顶商店概率表）。',
        );

        const bar = ui.rowbar();
        // Saves are serialised, not dropped: flipping two switches quickly must send both patches,
        // and the last answer from the server has to be the one that lands on screen.
        let queue: Promise<void> = Promise.resolve();

        function save(patch: Record<string, unknown>): void {
          queue = queue.then(() => doSave(patch)).catch(() => undefined);
        }

        async function doSave(patch: Record<string, unknown>): Promise<void> {
          saveNote.textContent = '保存中…';
          saveNote.classList.remove('bad');
          try {
            const next = await ctx.invoke<ConfigState>('save', [patch]);
            apply(next);
            // 服务端把被丢掉的键名答回来：静默丢弃会让页面显示旧值却报「已保存」。
            const lost = (next.dropped ?? []).map((key) => KEY_LABELS[key] ?? key);
            saveNote.textContent =
              lost.length > 0 ? `已保存；${lost.join('、')} 没有写进去（值不对或太长）` : '已保存';
            saveNote.classList.toggle('bad', lost.length > 0);
            ui.toast(lost.length > 0 ? `部分未保存：${lost.join('、')}` : '已保存', lost.length > 0 ? 'bad' : 'ok');
          } catch (err) {
            saveNote.textContent = `保存失败：${String(err)}`;
            saveNote.classList.add('bad');
          }
        }

        function apply(s: ConfigState): void {
          fillOptions(level, s.voiceLevelOptions, s.voiceLevel);
          fillOptions(rift, s.voiceLineOptions, s.voiceRift);
          fillOptions(aram, s.voiceLineOptions, s.voiceAram);
          fillOptions(tft, s.voiceLineOptions, s.voiceTft);
          // 三条线合起来算完的实际档位由服务端给：页面不自己推「覆盖 → 生效」这条关系。
          effective.textContent = `现在生效：${s.voiceEffective || '—'}`;
          fillOptions(profile, s.voiceProfileOptions ?? [], s.voiceProfile);
          profileNote.textContent = s.voiceProfileNote ?? '';

          poll.value = String(s.pollSeconds);
          poll.min = String(s.pollSecondsMin);
          poll.max = String(s.pollSecondsMax);
          idle.value = String(s.idlePollSeconds);
          idle.min = String(s.idlePollSecondsMin);
          idle.max = String(s.idlePollSecondsMax);
          backoff.value = String(s.backoffMaxSeconds);
          backoff.min = String(s.backoffMaxSecondsMin);
          backoff.max = String(s.backoffMaxSecondsMax);
          rhythmNote.textContent =
            `现在：${s.pollLine || '—'}\n` +
            '对局中：局内、选人、匹配中都用这一档。待机：大厅里没有活局时用它，默认 15 秒。\n' +
            '退避：客户端在跑却读不到时，等待逐次翻倍，封顶就是这一格；客户端没开不算失败，不会退避。';

          mayhem.setChecked(s.mayhem);
          online.setChecked(s.onlineTables);
          compliance.setChecked(s.hideAugmentWinRates);

          accept.setChecked(s.autoAccept);
          delay.value = String(s.autoAcceptDelaySeconds);
          delay.max = String(s.autoAcceptDelayMax);
          state.textContent = s.acceptLine;
          state.classList.toggle('bad', s.acceptLine.includes('失败'));
        }

        /**
         * 分区标题与它的控件是**兄弟**节点：`.sectionhead` 自带上下边距与一条分隔线，
         * 把控件塞进它里面会丢掉表单的行距（框架的间距规则只看 `.sheetbody` 的直接子节点）。
         */
        const group = (head: HTMLDivElement, ...rows: HTMLElement[]): void => {
          card.body.append(head, ...rows);
        };

        card.body.append(hint);
        group(
          voiceBox,
          ui.field('总档位', level),
          ui.field('峡谷', rift),
          ui.field('大乱斗', aram),
          ui.field('云顶', tft),
          effective,
          voiceNote,
        );
        group(toneBox, ui.field('口吻', profile), profileNote);
        group(readBox, ui.field('对局中（秒，1–30）', poll), ui.field('待机 / 退避上限（秒）', rhythm), rhythmNote);
        group(sourceBox, mayhem.el, online.el);
        group(acceptBox, accept.el, ui.field('延迟（秒，0–10）', delay), compliance.el, state);

        card.body.append(footer, bar);
        ctx.root.appendChild(card.el);

        bar.append(
          ui.button('重新读取', {
            size: 'sm',
            onClick: () => {
              saveNote.textContent = '';
              void load();
            },
          }),
          ui.h('span', 'grow'),
          saveNote,
        );

        async function load(): Promise<void> {
          try {
            const s = await ctx.invoke<ConfigState>('read');
            apply(s);
            hint.textContent = '';
            hint.classList.remove('bad');
          } catch (err) {
            hint.textContent = `读取设置失败：${String(err)}`;
            hint.classList.add('bad');
          }
        }

        void load();
      },
    },
  },
};

export default bundle;
