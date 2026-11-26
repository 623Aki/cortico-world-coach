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
  };
  mayhem: { listening: boolean; note: string; lines: string[] };
  /** TFT 独立版：它的对局不写 LoL 的 gameflow，这一项是页面上唯一的来源。 */
  tft?: {
    kind: 'absent' | 'lobby' | 'ingame';
    label: string;
    why: string;
    queueKind: string | null;
    line: string;
    gameStatus: string;
    queueId: number | null;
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
  acceptLine: string;
}

const bundle: WebUiClientBundle = {
  panels: {
    status: {
      mount(ctx: WebUiPanelContext) {
        const { ui } = ctx;
        const card = ui.sheet({ title: '对局状态', en: 'live' });
        const lines = ui.msgline('正在读取…');
        const offer = ui.msgline('');
        // several lines in one element: keep the newlines the server's paragraphs use
        lines.style.whiteSpace = 'pre-line';
        offer.style.whiteSpace = 'pre-line';
        const bar = ui.rowbar();
        const stamp = ui.msgline('');

        const refresh = async (): Promise<void> => {
          try {
            const s = await ctx.invoke<Status>('status');
            const rows = [
              s.presence.line,
              s.client.answering
                ? `阶段：${s.client.phaseLabel || s.client.phase}　模式：${s.client.mode || '未知'}`
                : '阶段：客户端没有应答',
              s.client.answering && s.client.queue ? `队列：${s.client.queue}` : '',
              s.client.answering ? `对局状态：${s.gameState.label}${s.gameState.kind === 'settling' ? `（${s.gameState.note}）` : ''}` : '',
              // 云顶独立版：TFT 没在跑时这一项是 absent，不必占一行。
              s.tft && s.tft.kind !== 'absent' ? s.tft.line : '',
              s.client.patch ? `版本：${s.client.patch}` : '',
              s.error ? `当前错误：${s.error}` : '',
            ].filter((row) => row.length > 0);
            lines.textContent = rows.join('\n');
            lines.classList.toggle('bad', !s.client.answering);
            offer.textContent = s.mayhem.lines.length > 0
              ? s.mayhem.lines.join('\n')
              : `三选一：${s.mayhem.note}`;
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
        card.body.append(lines, offer, bar);
        ctx.root.appendChild(card.el);

        void refresh();
        ctx.interval(() => void refresh(), 2000);
      },
    },

    config: {
      mount(ctx: WebUiPanelContext) {
        const { ui } = ctx;
        const card = ui.sheet({ title: '设置', en: 'settings' });
        const hint = ui.msgline('正在读取…');
        const state = ui.msgline('');
        hint.style.whiteSpace = 'pre-line';
        state.style.whiteSpace = 'pre-line';

        const accept = ui.checkbox('自动接受对局', {
          title: '开启后，匹配到人时按下面的延迟替你点一次「接受」。这是本插件唯一的写请求。',
          onChange: (checked) => void save({ autoAccept: checked }),
        });
        const delay = ui.input({
          type: 'number',
          value: '0',
          cls: 'mono',
          // `change` 在失焦时触发，也是数字框最自然的保存时机；`onCommit`（回车）留给键盘用户。
          onChange: (value) => void save({ autoAcceptDelaySeconds: Number(value) }),
          onCommit: (value) => void save({ autoAcceptDelaySeconds: Number(value) }),
        });
        const compliance = ui.checkbox('合规模式：不显示强化胜率', {
          title: '打开后强化胜率与由胜率算出的名次一起消失。对外分享或发布前打开。',
          onChange: (checked) => void save({ hideAugmentWinRates: checked }),
        });
        const mayhem = ui.checkbox('读取本机海克斯日志（三选一）', {
          title: '只读本机的 icreate 日志，用来认出屏幕上那三张牌。关掉后三选一与双方英雄都不再出现。',
          onChange: (checked) => void save({ mayhem: checked }),
        });
        const online = ui.checkbox('取用公开数据表', {
          title: '关掉后不发任何外网请求：强化榜、英雄榜、云顶阵容都不出，只说读不到。',
          onChange: (checked) => void save({ onlineTables: checked }),
        });

        const bar = ui.rowbar();
        const saveNote = ui.msgline('');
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
            saveNote.textContent = '已保存';
            ui.toast('已保存', 'ok');
          } catch (err) {
            saveNote.textContent = `保存失败：${String(err)}`;
            saveNote.classList.add('bad');
          }
        }

        function apply(s: ConfigState): void {
          accept.setChecked(s.autoAccept);
          delay.value = String(s.autoAcceptDelaySeconds);
          delay.max = String(s.autoAcceptDelayMax);
          compliance.setChecked(s.hideAugmentWinRates);
          mayhem.setChecked(s.mayhem);
          online.setChecked(s.onlineTables);
          state.textContent = s.acceptLine;
          state.classList.toggle('bad', s.acceptLine.includes('失败'));
        }

        card.body.append(
          hint,
          accept.el,
          ui.field('延迟（秒，0–10）', delay),
          compliance.el,
          mayhem.el,
          online.el,
          bar,
          saveNote,
          state,
        );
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
            hint.textContent =
              '这几项直接写进本机配置的 worlds.coach 段，改完立即生效，不需要重启。\n' +
              '自动接受是唯一会写客户端的操作，默认关闭；其余功能仍然只读。';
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
