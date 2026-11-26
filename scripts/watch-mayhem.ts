/**
 * 海克斯大乱斗实时战报：跟在 icreate 日志后面，三选一一出现就打印候选与国服胜率。
 *
 * 用法：
 *   npx tsx scripts/watch-mayhem.ts                      # 自动找日志；PUUID 从缓存或 LCU 取
 *   npx tsx scripts/watch-mayhem.ts --puuid <puuid>      # 首次或换账号时给一次，之后会缓存
 *   npx tsx scripts/watch-mayhem.ts --once               # 只回放最近一轮，不进监听
 *
 * 走的是本机文件，不出网读对局数据；只有强化资料与胜率榜走外网（gtimg / 101），各带磁盘缓存。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allPicksOf,
  candidatesOf,
  CMD_CANDIDATES,
  CMD_PICK,
  CMD_PLAYERS,
  decryptLine,
  defaultLogPath,
  deriveKey,
  filledCandidates,
  localPlayerOf,
  logStatus,
  parseEvent,
  parseLogLine,
  pickedIndexOf,
  readFrom,
  type IcreateEvent,
} from '../src/icreate.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, '..', '.cache');
const KIWI_CACHE = join(CACHE, 'kiwi_augments.json');
const RANK_CACHE = join(CACHE, 'aram_rune_rank.json');
const PUUID_CACHE = join(CACHE, 'puuid.txt');

const KIWI_URL = 'https://game.gtimg.cn/images/lol/act/img/js/kiwi/kiwi_augments.json';
const RANK_URL = 'https://mlol.qt.qq.com/go/battle_info/odp_proxy/fuwen_aram_rune_rank_v2?augmentid_level=255';

interface KiwiAugment {
  augmentID: number;
  name_en: string;
  name_cn: string;
  level: string;
  desc: string;
  tooltip: string;
}

interface RankRow {
  win: number;
  pick: number;
  winRank: number;
}

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

function ensureCacheDir(): void {
  if (!existsSync(CACHE)) mkdirSync(CACHE, { recursive: true });
}

function fresh(path: string, maxAgeMs: number): boolean {
  if (!existsSync(path)) return false;
  const st = statSync(path);
  return Date.now() - st.mtimeMs < maxAgeMs;
}

async function loadKiwi(): Promise<Map<string, KiwiAugment>> {
  ensureCacheDir();
  if (!fresh(KIWI_CACHE, 6 * 3600_000)) {
    const res = await fetch(KIWI_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`强化资料表 HTTP ${res.status}`);
    writeFileSync(KIWI_CACHE, await res.text(), 'utf8');
  }
  const list = JSON.parse(readFileSync(KIWI_CACHE, 'utf8')) as KiwiAugment[];
  return new Map(list.map((a) => [a.name_en, a]));
}

interface RankBoard {
  date: string;
  rows: Map<number, RankRow>;
}

async function loadRank(): Promise<RankBoard> {
  ensureCacheDir();
  if (!fresh(RANK_CACHE, 30 * 60_000)) {
    const res = await fetch(RANK_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0',
        Referer: 'https://101.qq.com/',
      },
    });
    if (!res.ok) throw new Error(`胜率榜 HTTP ${res.status}`);
    writeFileSync(RANK_CACHE, await res.text(), 'utf8');
  }
  const payload = JSON.parse(readFileSync(RANK_CACHE, 'utf8')) as {
    data: { _fieldValues: Record<string, string> };
  };
  const field = Object.values(payload.data._fieldValues).find((v) => v.includes('augmentlist'));
  if (!field) throw new Error('胜率榜结构变了：找不到 augmentlist');
  const inner = JSON.parse(field) as { dtstatdate: string; augmentlist: string };
  const rows = new Map<number, RankRow>();
  for (const record of inner.augmentlist.split('#')) {
    const f = record.split('_');
    rows.set(Number(f[0]), { pick: Number(f[2]), win: Number(f[5]), winRank: Number(f[6]) });
  }
  return { date: inner.dtstatdate, rows };
}

async function resolvePuuid(): Promise<string> {
  const explicit = arg('puuid');
  if (explicit) {
    ensureCacheDir();
    writeFileSync(PUUID_CACHE, explicit.trim(), 'utf8');
    return explicit.trim();
  }
  if (existsSync(PUUID_CACHE)) return readFileSync(PUUID_CACHE, 'utf8').trim();

  // 退回 LCU。国服 WeGame 安装常常没有可用 lockfile（实测是 0 字节占位），这时只能靠 --puuid。
  const { findLockfile, lcuGet } = await import('../src/lcu.ts');
  const lockfile = await findLockfile('');
  if (!lockfile) {
    throw new Error('拿不到 PUUID：没有缓存的 PUUID，也找不到可用的 lockfile。请用 --puuid 给一次。');
  }
  const me = await lcuGet<{ puuid?: string }>(lockfile, '/lol-summoner/v1/current-summoner');
  if (!me?.puuid) throw new Error('客户端没给 PUUID');
  ensureCacheDir();
  writeFileSync(PUUID_CACHE, me.puuid, 'utf8');
  return me.puuid;
}

async function myChampion(): Promise<string> {
  try {
    const res = await fetch('https://127.0.0.1:2999/liveclientdata/activeplayer', {});
    if (!res.ok) return '';
    const me = (await res.json()) as { summonerName?: string };
    const all = await fetch('https://127.0.0.1:2999/liveclientdata/playerlist');
    if (!all.ok) return '';
    const players = (await all.json()) as { summonerName: string; championName: string }[];
    const hit = players.find((p) => p.summonerName === me.summonerName);
    return hit?.championName ?? '';
  } catch {
    return '';
  }
}

const LEVEL_LABEL: Record<string, string> = {
  kSilver: '银',
  kGold: '金',
  kPrismatic: '棱彩',
};

function render(
  names: string[],
  kiwi: Map<string, KiwiAugment>,
  board: RankBoard,
  champion: string,
): void {
  const at = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`\n${at}  三选一${champion ? `（${champion}）` : ''}   榜单 ${board.date}`);
  const scored = names.map((name, slot) => {
    const meta = kiwi.get(name);
    const row = meta ? board.rows.get(meta.augmentID) : undefined;
    return { slot, name, meta, row };
  });
  const best = scored
    .filter((s) => s.row)
    .reduce<typeof scored[number] | null>((a, b) => (!a || (b.row!.win > a.row!.win) ? b : a), null);

  for (const s of scored) {
    const star = best && s.slot === best.slot ? ' ★' : '  ';
    const level = s.meta ? (LEVEL_LABEL[s.meta.level] ?? s.meta.level.replace('k', '')) : '?';
    const label = s.meta ? `${s.meta.name_cn}` : `${s.name}（资料表未收录）`;
    const rate = s.row
      ? `胜率 ${(s.row.win * 100).toFixed(1)}%  第 ${s.row.winRank} 名  选取 ${(s.row.pick * 100).toFixed(1)}%`
      : '榜单无此条';
    console.log(`${star} 位${s.slot}  ${level.padEnd(3)} ${label.padEnd(12)} ${rate}`);
    if (s.meta?.tooltip) console.log(`        ${s.meta.tooltip.slice(0, 72)}`);
  }
  if (best) {
    const spread = scored.filter((s) => s.row).map((s) => s.row!.win);
    if (spread.length > 1) {
      const gap = (Math.max(...spread) - Math.min(...spread)) * 100;
      console.log(`  → 胜率差 ${gap.toFixed(1)} 个百分点，${gap < 1.5 ? '基本持平，按手感选' : `倾向位${best.slot}`}`);
    }
  }
}

async function main(): Promise<void> {
  const logPath = arg('log') ?? defaultLogPath();
  const status = logStatus(logPath);
  if (!status.exists) {
    console.error(`日志不存在：${logPath}\n国服客户端装好 icreate-sdk 组件、且至少进过一次对局才会有。`);
    process.exitCode = 1;
    return;
  }
  console.log(`日志：${logPath}  （${(status.size / 1048576).toFixed(1)} MB，最后写入 ${status.mtime?.toLocaleTimeString('zh-CN', { hour12: false })}）`);

  const puuid = await resolvePuuid();
  const key = deriveKey(puuid);
  const kiwi = await loadKiwi();
  const board = await loadRank();
  const champion = await myChampion();
  console.log(`强化资料 ${kiwi.size} 条，榜单 ${board.rows.size} 条（${board.date}）${champion ? `，你在玩 ${champion}` : ''}`);

  if (process.argv.includes('--once')) {
    // 只回放最近一轮：从开头读，最后一条非空候选就是当前这轮。
    const { lines } = readFrom(logPath, 0, 8 * 1024 * 1024);
    let last: string[] = [];
    for (const line of lines) {
      const parsed = parseLogLine(line);
      if (!parsed) continue;
      const text = decryptLine(parsed.cipher, key);
      if (!text) continue;
      const event = parseEvent(text, parsed.at);
      if (event?.cmd === CMD_CANDIDATES) {
        const filled = filledCandidates(event);
        if (filled.length > 0) last = filled;
      }
    }
    if (last.length === 0) console.log('没找到任何候选记录。');
    else render(last, kiwi, board, champion);
    return;
  }

  // 监听模式：从文件末尾开始，只看新的。
  let offset = status.size;
  let lastCandidates: string[] = [];
  let localPlayer: { netId: number; heroName: string } | null = null;
  console.log('监听中……（打完这一局前保持运行）');

  for (;;) {
    const chunk = readFrom(logPath, offset);
    offset = chunk.offset;
    for (const line of chunk.lines) {
      const parsed = parseLogLine(line);
      if (!parsed) continue;
      const text = decryptLine(parsed.cipher, key);
      if (!text) continue;
      const event = parseEvent(text, parsed.at) as IcreateEvent | null;
      if (!event) continue;

      if (event.cmd === CMD_PLAYERS) {
        const local = localPlayerOf(event);
        if (local) localPlayer = { netId: local.netId, heroName: local.heroName };
      } else if (event.cmd === CMD_CANDIDATES) {
        const filled = filledCandidates(event);
        if (filled.length === 0) {
          lastCandidates = [];
          continue;
        }
        const key2 = filled.join('|');
        if (key2 === lastCandidates.join('|')) continue; // 客户端会把同一条推两遍
        lastCandidates = filled;
        render(filled, kiwi, board, champion || localPlayer?.heroName || '');
      } else if (event.cmd === CMD_PICK) {
        const index = pickedIndexOf(event);
        const chosen = index !== null ? lastCandidates[index] : null;
        const meta = chosen ? kiwi.get(chosen) : null;
        console.log(`  ${parsed.at.slice(11)}  已选择 位${index}${meta ? ` ${meta.name_cn}` : ''}`);
        lastCandidates = [];
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

main().catch((err) => {
  console.error('失败：', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
