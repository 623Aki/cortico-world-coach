/**
 * 模式巡检：盯着宿主里真正在跑的那个 coach 实例，把每种模式的表现记成一条可回溯的时间线。
 *
 * 为什么不 tail 日志：World 拿到的 `WorldContext` 没有 log 通道，coach 在宿主里一行 console 都不打，
 * `core.log` 里 grep 不到 `worlds.coach`。宿主对外能读的只有三处：
 *
 *   POST /api/webui/providers/world:coach/panels/status/status   ← statusSnapshot()，页面看到的就是这份
 *   GET  /api/events?source=coach                                ← coach.phase / coach.advice / coach.augment
 *   GET  /api/webui/lamps                                        ← 两盏灯
 *
 * 所以这个脚本跟「宿主里的实例」说话，而不是跟源码说话：看到的是扩展进程里那一份，不是新起的副本。
 * （面板方法只接受 POST，但 status.status / config.read 都是只读的；本脚本不写任何配置、不点接受。）
 *
 * 用法：
 *   npx tsx scripts/watch-modes.ts                    # 3 秒一拍，Ctrl+C 出报告
 *   npx tsx scripts/watch-modes.ts --interval 2       # 改节拍
 *   npx tsx scripts/watch-modes.ts --once             # 只体检当前这一刻，打完就走
 *   npx tsx scripts/watch-modes.ts --expect aram,mayhem,ranked-solo
 *   npx tsx scripts/watch-modes.ts --host http://127.0.0.1:17788
 *
 * 产物：`logs/mode-sweep-<时间>.jsonl`（每条变化与体检）+ 退出时 `logs/mode-sweep-<时间>.md`（汇总）。
 * 节拍只影响实时打印的分辨率；每次状态变化都会落盘，漏看屏幕也不会丢。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LcdClient, type LcdResult } from '../src/lcd.ts';
import { QUEUE_KIND_LABELS } from '../src/modes.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, '..', 'logs');
const DEFAULT_HOST = 'http://127.0.0.1:17788';
const DEFAULT_CORE_LOG = 'E:/Program Files (x86)/Coopanion/data/logs/core.log';

/** 「每个模式玩一遍」的默认清单：报告里用它算还差哪几个。 */
const DEFAULT_EXPECT = ['aram', 'mayhem', 'normal', 'ranked-solo', 'arena', 'tft-ranked', 'tft-normal'];

// ── 输出 ───────────────────────────────────────────────────────────────

const TTY = process.stdout.isTTY === true;
const paint = (code: number, text: string) => (TTY ? `\u001b[${code}m${text}\u001b[0m` : text);
const dim = (t: string) => paint(90, t);
const green = (t: string) => paint(32, t);
const yellow = (t: string) => paint(33, t);
const red = (t: string) => paint(31, t);
const cyan = (t: string) => paint(36, t);
const bold = (t: string) => paint(1, t);

const clock = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  const value = i > 0 ? process.argv[i + 1] : undefined;
  return value && !value.startsWith('--') ? value : null;
}

const flag = (name: string) => process.argv.includes(`--${name}`);

// ── 宿主地址：--host > 环境变量 > core.log 里最后一条启动记录 > 默认 ──────────

function discoverHost(): string {
  const explicit = arg('host') ?? process.env.COOPANION_WEB ?? '';
  if (explicit) return explicit.replace(/\/+$/, '');
  const logPath = arg('core-log') ?? DEFAULT_CORE_LOG;
  if (existsSync(logPath)) {
    try {
      const text = readFileSync(logPath, 'utf8');
      const found = [...text.matchAll(/web面板已启动\s+(https?:\/\/127\.0\.0\.1:\d+)/g)].at(-1);
      if (found) return found[1];
    } catch {
      // 日志读不到就用默认端口，不值得为此中断巡检
    }
  }
  return DEFAULT_HOST;
}

// ── 宿主给的三样东西 ────────────────────────────────────────────────────

/** `statusSnapshot()` 的原文，字段名保持与 src/world.ts 一致。 */
interface Status {
  at: string;
  atLabel: string;
  presence: { client: boolean; game: boolean; error: string | null; line: string };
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
  mayhem: { listening: boolean; note: string; lines: string[] };
  readAt: string | null;
}

interface CoachEvent {
  type: string;
  ts: string;
  text: string;
  meta?: Record<string, unknown>;
  cursor?: number;
}

type Level = 'ok' | 'info' | 'warn' | 'bad';

interface Finding {
  level: Level;
  kind: string;
  text: string;
}

function kindName(kind: string): string {
  return (QUEUE_KIND_LABELS as Record<string, string>)[kind] ?? kind;
}

/** `海克斯大乱斗 · ARAM: Mayhem（2400）` 或 `队列 2400` 里的数字。 */
function queueIdOf(queue: string): number | null {
  const match = /(?:（|\()(\d+)(?:）|\))\s*$/.exec(queue) ?? /^队列\s+(\d+)$/.exec(queue);
  return match ? Number(match[1]) : null;
}

async function readStatus(host: string): Promise<Status> {
  const res = await fetch(`${host}/api/webui/providers/world:coach/panels/status/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 面板 RPC 的参数走 body.args；status 不用参数，传空数组。
    body: JSON.stringify({ args: [] }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`status 面板 HTTP ${res.status}${body ? `：${body.slice(0, 200)}` : ''}`);
  }
  return (await res.json()) as Status;
}

async function latestCursor(host: string): Promise<number> {
  const res = await fetch(`${host}/api/events?limit=1`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) return 0;
  const data = (await res.json()) as { latest?: number };
  return data.latest ?? 0;
}

/**
 * 宿主这一次启动的编号。宿主是正常关机重启（不是崩溃）时，状态面板会连续几百毫秒读不到东西；
 * 有这个标记就能把「重启的瞬态」和「扩展真坏了」分开，不至于让人以为扩展挂了。
 */
async function readBootId(host: string): Promise<string> {
  try {
    const res = await fetch(`${host}/api/run/lifecycle`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return '';
    const data = (await res.json()) as { bootId?: string };
    return data.bootId ?? '';
  } catch {
    return '';
  }
}

async function readEvents(
  host: string,
  from: number,
  limit = 200,
): Promise<{ latest: number; events: CoachEvent[]; hasMore: boolean }> {
  const res = await fetch(`${host}/api/events?source=coach&from=${from}&limit=${limit}`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`events HTTP ${res.status}`);
  return (await res.json()) as { latest: number; events: CoachEvent[]; hasMore: boolean };
}

// ── 体检：把快照拆成「哪一步断了」 ────────────────────────────────────────

function inspect(s: Status): Finding[] {
  const out: Finding[] = [];
  const kind = s.client.queueKind || 'other';

  // 第一层：到底是谁不在。三者互斥，按严重程度排优先级。
  // 宿主刚重启的那一分半里，扩展还在建凭据/拉目录，answering=false 是瞬态，不当故障报。
  const warming = Date.now() < warmingUntil;
  if (s.error) {
    out.push({ level: warming ? 'info' : 'bad', kind, text: s.error });
  } else if (s.presence.client && !s.client.answering) {
    out.push({
      level: warming ? 'info' : 'bad',
      kind,
      text: warming
        ? '客户端进程在，接口还没应答（宿主刚重启，扩展在重新取凭据）'
        : '客户端进程在，但接口不应答：凭据过期或端口变了',
    });
  } else if (!s.presence.client && !s.presence.game) {
    out.push({ level: 'info', kind, text: '客户端没开（空闲形态，不算故障）' });
  }
  if (!s.client.answering) return out;

  // 第二层：应答了，就看它给没给全。
  out.push({ level: 'ok', kind, text: `客户端在应答：${s.client.phaseLabel || '阶段没给'}${s.client.line && s.client.line !== '未识别' ? ` · ${s.client.line}` : ''}` });
  if (!s.client.patch) {
    out.push({ level: 'warn', kind, text: '版本没取到（/lol-patch/v1/game-version 没答）' });
  }
  if (s.client.phase && s.client.phaseLabel === '未识别') {
    out.push({ level: 'warn', kind, text: `阶段「${s.client.phase}」不在表里：客户端加了新阶段，补 modes.ts 的 PHASES` });
  }
  // 有编号却没名字 = 队列表没拉下来；「队列 null」是修之前的形态，留着当回归哨兵。
  if (/^队列\s+\d+$/.test(s.client.queue) || s.client.queue === '队列 null') {
    out.push({ level: 'warn', kind, text: `队列名没取到（${s.client.queue}）：队列表没拉下来，只剩编号` });
  }
  const queueId = queueIdOf(s.client.queue);
  if (kind === 'other' && queueId !== null) {
    out.push({ level: 'warn', kind, text: `队列 ${queueId} 落到了 other：新队列 id 没收录，补 modes.ts 的 QUEUE_KINDS` });
  }

  // 第三层：这个阶段该有什么能力。
  const phase = s.client.phase;
  if (phase === 'ChampSelect') {
    out.push({ level: 'ok', kind, text: '选人阶段：coach_advice 应给出双方与禁用' });
  }
  if (phase === 'ReadyCheck') {
    out.push({ level: 'ok', kind, text: '确认阶段：自动接受只看 worlds.coach.autoAccept' });
  }
  if (phase === 'InProgress' || phase === 'Reconnect') {
    if (kind === 'mayhem') {
      out.push(
        s.mayhem.listening
          ? { level: 'ok', kind, text: `海克斯对局中，三选一在听：${s.mayhem.note}` }
          : { level: 'bad', kind, text: `海克斯对局中，但三选一没在听：${s.mayhem.note}` },
      );
    } else if (kind.startsWith('tft-')) {
      // 云顶的 2999 是单人口径，十人 KDA 那套没有意义；扩展对云顶只走阵容/牌库两个工具。
      out.push({ level: 'ok', kind, text: `${kindName(kind)}对局中：阵容走 coach_tft_comps（云顶不给峡谷口径的局内数据）` });
    } else {
      out.push({ level: 'ok', kind, text: `${kindName(kind)}对局中：局内数据走 coach_live` });
    }
  }
  return out;
}

// ── 覆盖统计与落盘 ──────────────────────────────────────────────────────

interface Coverage {
  label: string;
  /** 这个模式第一次出现的队列号，报告里对得上客户端的 id。 */
  queueId: number | null;
  phases: Set<string>;
  events: Record<string, number>;
  findings: Array<{ at: string; level: Level; text: string }>;
  samples: number;
  bad: number;
  warn: number;
}

const cover = new Map<string, Coverage>();
let samples = 0;
let unreachable = 0;
let intervalMs = 3000;
let host = DEFAULT_HOST;
let startedAt = Date.now();
let stamp = '';
let jsonlPath = '';
let lastSig = '';
let currentKind = 'other';
/** 宿主重启后的观察窗口：这段时间里的「接口不应答」当瞬态，不当故障。 */
let warmingUntil = 0;
let bootId = '';

function coverageOf(kind: string, queueId: number | null = null): Coverage {
  let entry = cover.get(kind);
  if (!entry) {
    entry = {
      label: kindName(kind),
      queueId,
      phases: new Set(),
      events: {},
      findings: [],
      samples: 0,
      bad: 0,
      warn: 0,
    };
    cover.set(kind, entry);
  } else if (entry.queueId === null && queueId !== null) {
    entry.queueId = queueId;
  }
  return entry;
}

function rec(kind: string, payload: Record<string, unknown>): void {
  appendFileSync(jsonlPath, `${JSON.stringify({ at: new Date().toISOString(), kind, ...payload })}\n`, 'utf8');
}

/** 一条体检结论：打屏 + 归档 + 计入统计。 */
function finding(level: Level, text: string, kind = currentKind): void {
  const entry = coverageOf(kind);
  const at = clock();
  entry.findings.push({ at, level, text });
  if (level === 'bad') entry.bad += 1;
  if (level === 'warn') entry.warn += 1;
  currentKind = kind;
  const tag = level === 'bad' ? red('[故障]') : level === 'warn' ? yellow('[提醒]') : level === 'ok' ? green('[正常]') : dim('[信息]');
  console.log(`${at}  ${tag} ${text}`);
  rec('finding', { level, queueKind: kind, text });
}

function reportChange(prev: Status | null, next: Status): void {
  const t = next.atLabel || clock();
  const kind = next.client.queueKind || 'other';
  const name = kindName(kind);
  const qid = queueIdOf(next.client.queue);

  if (!prev) {
    console.log(
      `${t}  ${cyan('起点')} ${next.client.answering ? `${name}${qid !== null ? `（${qid}）` : ''} · ${next.client.phaseLabel}` : dim('客户端未应答')}`,
    );
    rec('start', { status: next });
    printChecklist(kind);
    return;
  }

  // 故障：出现与恢复各报一次，不反复刷屏。
  if (next.error && next.error !== prev.error) {
    console.log(`${t}  ${red('× 错误')} ${next.error}`);
    rec('error', { text: next.error });
  } else if (!next.error && prev.error) {
    console.log(`${t}  ${green('✓ 恢复')} 客户端重新应答`);
    rec('recovered', {});
  }

  if (next.client.phase !== prev.client.phase) {
    const from = prev.client.phaseLabel || '未识别';
    const to = next.client.phaseLabel || '未识别';
    console.log(`${t}  ${cyan('→ 阶段')} ${from} → ${bold(to)}   ${dim(`${name} · ${next.client.line || next.client.queue || '—'}`)}`);
    rec('phase', { from: prev.client.phase, to: next.client.phase, queueKind: kind });
  }

  if (kind !== prev.client.queueKind) {
    console.log(`${t}  ${cyan('→ 模式')} ${bold(name)}（${kind}${qid !== null ? ` / ${qid}` : ''}）`);
    rec('queueKind', { from: prev.client.queueKind, to: kind, queueId: qid });
    printChecklist(kind);
  }

  if (next.client.patch && next.client.patch !== prev.client.patch) {
    console.log(`${t}  ${dim(`版本 ${prev.client.patch || '没取到'} → ${next.client.patch}`)}`);
    rec('patch', { patch: next.client.patch });
  }

  if (!prev.client.answering && next.client.answering) {
    console.log(`${t}  ${green('✓ 客户端已应答')} ${dim(`版本 ${next.client.patch || '没给'} · ${next.presence.line}`)}`);
    rec('clientUp', { line: next.presence.line });
  }
}

function signatureOf(s: Status): string {
  return `${s.client.phase}|${s.client.queueKind}|${s.client.patch}|${s.error ?? ''}|${s.mayhem.listening}`;
}

/**
 * 每个模式「该验证什么」。进入新模式时打一行，人就不用记着每个模式要做什么动作——
 * 面板 RPC 只能读到状态与自动推出的事件，工具（coach_advice / coach_tft_comps）得真的被调一次才有输出。
 */
const CHECKLIST: Record<string, string[]> = {
  aram: ['选人：coach_advice 给我方可选（跨组去重）', '局内：coach_live 给双方最好的名次与名次差'],
  mayhem: ['选人：coach_advice 每局一次', '局内：三选一自动推 coach.augment（位号 +1）', '局内：coach_live 给强度'],
  normal: ['选人：coach_advice 给双方、禁用、按位置配阵'],
  'ranked-solo': ['选人：coach_advice 给双方、禁用、按位置配阵'],
  'ranked-flex': ['选人：coach_advice 同上'],
  arena: ['选人：coach_advice 只给英雄池，不评价强弱'],
  'tft-ranked': ['赛前：coach_tft_comps 按排位 1100 + 客户端段位出榜', 'coach_tft_pool 给张数（没配概率表就只给张数）'],
  'tft-normal': ['赛前：coach_tft_comps 按普通 1090 出榜'],
  'tft-other': ['赛前：coach_tft_comps 走普通榜，并说明队列'],
};

function printChecklist(kind: string): void {
  const items = CHECKLIST[kind];
  if (!items) return;
  for (const item of items) console.log(dim(`            · ${item}`));
}

async function probeLive(lcd: LcdClient): Promise<void> {
  const result: LcdResult = await lcd.read();
  if (!result.ok) {
    finding('warn', `局内数据取不到：${result.reason}`);
    return;
  }
  const facts = result.facts;
  const minutes = facts.gameTime === null ? '时长没给' : `${Math.floor(facts.gameTime / 60)} 分`;
  finding('ok', `局内数据可取：${facts.gameMode || '模式没给'} / ${facts.mapName || '地图没给'}，${minutes}`);
}

/** 事件只打前两行（时间戳 + 第一条内容）：正文可能是十人名单或一整段建议，屏幕上不用全展开。 */
function printEvent(event: CoachEvent): void {
  const kind = (event.meta?.queueKind as string | undefined) ?? currentKind;
  const at = event.ts?.slice(11, 19) || clock();
  const lines = event.text.split('\n').map((line) => line.trim()).filter(Boolean);
  const head = lines.slice(0, 2).join(' ').slice(0, 140);
  const more = lines.length > 2 ? dim(`（共 ${lines.length} 行）`) : '';
  const label =
    event.type === 'coach.phase' ? cyan('阶段事件') : event.type === 'coach.advice' ? cyan('赛前建议') : cyan('三选一');
  console.log(`${at}  ${label} ${head} ${more}`);
  rec('event', { type: event.type, queueKind: kind, text: event.text, meta: event.meta ?? null });
  const entry = coverageOf(kind);
  entry.events[event.type] = (entry.events[event.type] ?? 0) + 1;
}

// ── 汇总 ────────────────────────────────────────────────────────────────

function conclusion(c: Coverage): string {
  if (c.phases.size === 0) return '— 只有事件，没有状态样本';
  if (c.bad > 0) return `× ${c.bad} 处故障${c.warn ? ` / ${c.warn} 处提醒` : ''}`;
  if (c.warn > 0) return `! ${c.warn} 处提醒`;
  return '✓ 正常';
}

function renderReport(): string {
  const expect = (arg('expect') ?? process.env.EXPECT ?? DEFAULT_EXPECT.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  const end = new Date();
  const seconds = Math.round((end.getTime() - startedAt) / 1000);
  const span = seconds < 90 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
  const lines: string[] = [];

  lines.push('# 模式巡检报告');
  lines.push('');
  lines.push(`- 宿主：\`${host}\``);
  lines.push(`- 区间：${new Date(startedAt).toLocaleString('zh-CN', { hour12: false })} → ${end.toLocaleString('zh-CN', { hour12: false })}（${span}）`);
  lines.push(`- 样本：${samples} 拍（${intervalMs / 1000} 秒一拍），宿主失联 ${unreachable} 次`);
  lines.push('');

  lines.push('## 按模式');
  lines.push('');
  if (cover.size === 0) {
    lines.push('一次都没读到客户端的状态。');
  } else {
    lines.push('| 模式 | 队列号 | 走到的阶段 | 事件 | 结论 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const [kind, c] of cover) {
      const phases = [...c.phases].join(' → ') || '—';
      const events = Object.entries(c.events)
        .map(([type, n]) => `${type.replace('coach.', '')}×${n}`)
        .join(' ') || '—';
      lines.push(`| ${c.label}（${kind}） | ${c.queueId ?? '—'} | ${phases} | ${events} | ${conclusion(c)} |`);
    }
  }
  lines.push('');

  const problems = [...cover.entries()].flatMap(([kind, c]) =>
    c.findings.filter((f) => f.level === 'bad' || f.level === 'warn').map((f) => `- ${f.at} [${kindName(kind)}] ${f.level === 'bad' ? '故障' : '提醒'}：${f.text}`),
  );
  lines.push('## 问题明细');
  lines.push('');
  lines.push(problems.length === 0 ? '没有故障或提醒。' : problems.slice(0, 40).join('\n'));
  if (problems.length > 40) lines.push(`- ……另有 ${problems.length - 40} 条，见同名 .jsonl`);
  lines.push('');

  const missing = expect.filter((kind) => (cover.get(kind)?.phases.size ?? 0) === 0);
  lines.push('## 没覆盖到');
  lines.push('');
  lines.push(missing.length === 0 ? '清单里的模式都走过了。' : missing.map((kind) => `- ${kindName(kind)}（${kind}）`).join('\n'));
  lines.push('');

  return lines.join('\n');
}

function finalize(): void {
  const report = renderReport();
  const mdPath = join(OUT_DIR, `mode-sweep-${stamp}.md`);
  writeFileSync(mdPath, report, 'utf8');
  console.log(`\n${report}`);
  console.log(dim(`报告：${mdPath}`));
  console.log(dim(`明细：${jsonlPath}`));
}

// ── 主流程 ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  host = discoverHost();
  intervalMs = Math.max(1000, Math.round(Number(arg('interval') ?? 3) * 1000));
  startedAt = Date.now();
  stamp = new Date(startedAt).toISOString().replace(/[:]/g, '-').slice(0, 19);
  jsonlPath = join(OUT_DIR, `mode-sweep-${stamp}.jsonl`);
  mkdirSync(OUT_DIR, { recursive: true });

  const lcd = new LcdClient();

  if (flag('once')) {
    let status: Status;
    try {
      status = await readStatus(host);
    } catch (err) {
      console.error(red(`读不到宿主：${err instanceof Error ? err.message : String(err)}`));
      console.error(dim(`地址 ${host}。确认 Coopanion 开着，或加 --host 指定端口。`));
      process.exitCode = 1;
      return;
    }
    samples = 1;
    const kind = status.client.queueKind || 'other';
    coverageOf(kind, queueIdOf(status.client.queue)).phases.add(status.client.phaseLabel || '未识别');
    console.log(bold(`模式体检 · ${status.atLabel}`));
    console.log(dim(status.presence.line));
    if (status.client.answering) {
      const line = status.client.line && status.client.line !== '未识别' ? ` · ${status.client.line}` : '';
      console.log(dim(`${status.client.phaseLabel || '阶段没给'}${line} · 版本 ${status.client.patch || '没给'}`));
    }
    for (const f of inspect(status)) finding(f.level, f.text, f.kind);
    if (status.client.phase === 'InProgress') await probeLive(lcd);
    try {
      const recent = await fetch(`${host}/api/events?source=coach&limit=5`, { signal: AbortSignal.timeout(8000) });
      if (recent.ok) {
        const data = (await recent.json()) as { events?: CoachEvent[] };
        const list = data.events ?? [];
        if (list.length > 0) {
          console.log(dim('\n最近 5 条 coach 事件：'));
          for (const event of list) printEvent(event);
        }
      }
    } catch {
      // 事件拿不到不影响体检结论
    }
    finalize();
    return;
  }

  console.log(bold(`模式巡检 → ${host}`));
  console.log(dim(`节拍 ${intervalMs / 1000} 秒 · 明细 ${jsonlPath}`));

  let cursor = await latestCursor(host).catch(() => 0);
  let prev: Status | null = null;
  let lastLcdAt = 0;
  let fails = 0;
  let stopping = false;

  process.on('SIGINT', () => {
    if (stopping) return;
    stopping = true;
    console.log(dim('\n收尾……'));
    finalize();
    process.exit(0);
  });

  while (!stopping) {
    try {
      const boot = await readBootId(host);
      if (boot) {
        if (bootId && boot !== bootId) {
          console.log(`${clock()}  ${yellow('宿主重启')} 新的扩展实例（bootId 变了），接下来 90 秒的瞬态按正常算`);
          rec('hostRestart', { bootId: boot });
          warmingUntil = Date.now() + 90_000;
        }
        bootId = boot;
      }
      const status = await readStatus(host);
      fails = 0;
      samples += 1;
      const kind = status.client.queueKind || 'other';
      const entry = coverageOf(kind, queueIdOf(status.client.queue));
      entry.samples += 1;
      if (status.client.answering && status.client.phase) entry.phases.add(status.client.phaseLabel || '未识别');
      currentKind = kind;

      reportChange(prev, status);

      const sig = signatureOf(status);
      if (sig !== lastSig) {
        lastSig = sig;
        for (const f of inspect(status)) finding(f.level, f.text, f.kind);
      }

      // 局内数据是另一条链路（官方 2999 端口），只在真的在打的时候每 30 秒探一次。
      if (status.client.phase === 'InProgress' && Date.now() - lastLcdAt > 30_000) {
        lastLcdAt = Date.now();
        await probeLive(lcd);
      }

      // 事件追新：从 cursor+1 开始，hasMore 就继续，最多 5 批防死循环。
      for (let batch = 0; batch < 5; batch += 1) {
        const page = await readEvents(host, cursor + 1);
        for (const event of page.events) {
          printEvent(event);
          if (typeof event.cursor === 'number' && event.cursor > cursor) cursor = event.cursor;
        }
        if (!page.hasMore || page.events.length === 0) break;
      }
      prev = status;
    } catch (err) {
      fails += 1;
      const warming = Date.now() < warmingUntil;
      if (!warming) unreachable += 1;
      if (fails === 1 || fails % 20 === 0) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`${clock()}  ${warming ? dim('宿主正在启动') : red('宿主没应答')} ${dim(message)}`);
        if (warming) {
          console.log(dim('  刚重启，等它就位；这期间不算故障。'));
        } else if (fails === 1) {
          console.log(dim('  确认 Coopanion 开着、Worlds 里有「英雄联盟-场边助手」；端口不对就加 --host。'));
        }
      }
    }
    if (!stopping) await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

main().catch((err) => {
  console.error(red('失败：'), err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
