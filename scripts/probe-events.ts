/**
 * 诊断：把本机 icreate 日志整份解开，按事件号统计，并按对局时间段分开看。
 *
 * 用途：回答「云顶（TFT）里到底有没有 693/694 三选一事件」「事件号在云顶是不是另一套」。
 * 只读本机文件与 LCU，不写任何东西、不联网。
 *
 *   npx tsx scripts/probe-events.ts            # 直方图 + 每个事件号的样本
 *   npx tsx scripts/probe-events.ts --all      # 额外打印最近 40 条明文
 */
import { readFileSync } from 'node:fs';
import { decryptLine, deriveKey, defaultLogPath, logStatus, parseEvent, parseLogLine } from '../src/icreate.ts';
import { lcuGet, resolveCredentials } from '../src/lcu.ts';

const LOG_LINE_LIMIT = 200_000;

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const { credentials, tried } = await resolveCredentials('');
for (const line of tried) console.log(`· ${line}`);
if (!credentials) {
  console.error('拿不到客户端凭据。');
  process.exit(1);
}
const me = await lcuGet<{ puuid?: string }>(credentials, '/lol-summoner/v1/current-summoner', 4000);
if (!me?.puuid) {
  console.error('客户端没给 PUUID。');
  process.exit(1);
}

const path = arg('log') ?? defaultLogPath();
const status = logStatus(path);
if (!status.exists) {
  console.error(`日志不在：${path}`);
  process.exit(1);
}
console.log(`日志：${path}（${(status.size / 1048576).toFixed(1)} MB）`);

const key = deriveKey(me.puuid);
const lines = readFileSync(path, 'utf8').split(/\r?\n/);
const window = lines.slice(-LOG_LINE_LIMIT);
console.log(`行数：${lines.length}（取最后 ${window.length} 行）`);

interface Hit {
  at: string;
  cmd: number;
  form: string;
  params: Record<string, unknown>;
}

const hits: Hit[] = [];
let decrypted = 0;
let decryptedOk = 0;
for (const line of window) {
  const parsed = parseLogLine(line);
  if (!parsed) continue;
  decrypted++;
  const text = decryptLine(parsed.cipher, key);
  if (text === null) continue;
  decryptedOk++;
  const event = parseEvent(text, parsed.at);
  if (event) hits.push(event);
}
console.log(`可解析行 ${decrypted}，解密成功 ${decryptedOk}，事件 ${hits.length}`);

const byCmd = new Map<number, Hit[]>();
for (const hit of hits) {
  const list = byCmd.get(hit.cmd) ?? [];
  list.push(hit);
  byCmd.set(hit.cmd, list);
}

console.log('\n=== 事件号直方图 ===');
for (const [cmd, list] of [...byCmd.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const first = list[0].at;
  const last = list[list.length - 1].at;
  console.log(`  ${String(cmd).padStart(4)}  ×${String(list.length).padStart(4)}  ${first} → ${last.slice(11)}`);
}

/** 事件里 693 那种「带 astAugments」的，不管是哪个号，都把形状打出来。 */
const augmentLike = hits.filter((h) => 'astAugments' in h.params || 'astPlayerHextechAugmentSelectionList' in h.params);
console.log(`\n=== 带 astAugments 的事件：${augmentLike.length} 条 ===`);
for (const hit of augmentLike.slice(-8)) {
  const candidates = Array.isArray(hit.params.astAugments)
    ? (hit.params.astAugments as Array<Record<string, unknown>>).map((slot) => slot?.szAugmentName ?? '')
    : [];
  console.log(`  ${hit.at}  cmd=${hit.cmd}  form=${hit.form}  ${JSON.stringify(candidates)}`);
}

/** 每一条各打一个样本的键名，方便看云顶事件是不是换了字段。 */
console.log('\n=== 每个事件号的一条样本 ===');
for (const [cmd, list] of [...byCmd.entries()].sort((a, b) => a[0] - b[0])) {
  const sample = list[list.length - 1];
  const keys = Object.keys(sample.params);
  console.log(`  ${cmd} @ ${sample.at}  form=${sample.form}`);
  console.log(`      keys: ${keys.join(', ')}`);
  const text = JSON.stringify(sample.params);
  if (text.length < 600) console.log(`      ${text}`);
}

if (process.argv.includes('--all')) {
  console.log('\n=== 最近 40 条明文 ===');
  for (const hit of hits.slice(-40)) {
    console.log(`  ${hit.at} [${hit.cmd}] ${JSON.stringify(hit.params).slice(0, 300)}`);
  }
}
