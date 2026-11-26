/**
 * V5 探针：验证国服 icreate-sdk 日志能否解出海克斯三选一事件（693 / 694 / 696）。
 *
 * 用法：
 *   npx tsx scripts/probe-icreate.ts                 # 自动找日志与 PUUID
 *   npx tsx scripts/probe-icreate.ts --puuid <puuid>
 *   npx tsx scripts/probe-icreate.ts --log <path>
 *   npx tsx scripts/probe-icreate.ts --all           # 打印所有能解出来的行（默认只打目标事件）
 *
 * 只在 Windows + 国服（riotclient region-locale = TENCENT）有意义。
 * 除本机文件读取外不发起任何网络请求；PUUID 从 LCU 现读，不落盘。
 */
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 国服 icreate-sdk 的日志位置（%LOCALAPPDATA%\icreate-sdk\lol\iCreateLogs\main.log）。 */
const DEFAULT_LOG = join(
  process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
  'icreate-sdk',
  'lol',
  'iCreateLogs',
  'main.log',
);

/** 文档给出的密钥盐：'10014' 拼 PUUID 后取 sha256 十六进制前 16 字符，按 UTF-8 字节当 key，IV 同 key。 */
const KEY_SALT = '10014';

/** 我们认为有价值的事件号：693 本轮候选、694 选完、696 全体已选。 */
const INTERESTING = new Set(['693', '694', '696']);

/** 一行日志：[2026-11-26 00:08:53.373] [info]  <hex> */
const LINE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\]\s+\[(\w+)\]\s+([0-9a-fA-F]+)\s*$/;

interface Decrypted {
  at: string;
  level: string;
  text: string;
}

function deriveKey(puuid: string): Buffer {
  const digest = createHash('sha256').update(KEY_SALT + puuid, 'utf8').digest('hex');
  return Buffer.from(digest.slice(0, 16), 'utf8');
}

function decryptLine(hex: string, key: Buffer): string | null {
  if (hex.length % 32 !== 0) return null; // 不是完整的 AES 块
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, key);
    decipher.setAutoPadding(true);
    return Buffer.concat([decipher.update(Buffer.from(hex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

async function readPuuidFromLcu(): Promise<string> {
  // 凭据解析在 lcu.ts 重构后是 resolveCredentials；旧的 findLockfile 已经没有了。
  const { lcuGet, resolveCredentials } = await import('../src/lcu.ts');
  const { credentials } = await resolveCredentials('');
  if (!credentials) throw new Error('拿不到客户端凭据：客户端是否开着？');
  const me = await lcuGet<{ puuid?: string }>(credentials, '/lol-summoner/v1/current-summoner', 4000);
  if (!me?.puuid) throw new Error('客户端没给 PUUID');
  return me.puuid;
}

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

async function main(): Promise<void> {
  const logPath = arg('log') ?? DEFAULT_LOG;
  if (!existsSync(logPath)) {
    console.error(`日志不存在：${logPath}`);
    process.exitCode = 1;
    return;
  }

  const puuid = arg('puuid') ?? (await readPuuidFromLcu());
  const key = deriveKey(puuid);
  console.log(`日志：${logPath}`);
  console.log(`PUUID：${puuid.slice(0, 8)}…（全长的 ${puuid.length} 字符）`);
  console.log(`key：sha256('${KEY_SALT}'+puuid) 前 16 字符，当作 UTF-8 字节`);

  const lines = readFileSync(logPath, 'utf8').split(/\r?\n/);
  const decrypted: Decrypted[] = [];
  let matched = 0;
  let failed = 0;

  for (const line of lines) {
    const m = LINE.exec(line);
    if (!m) continue;
    matched++;
    const text = decryptLine(m[3], key);
    if (text === null) {
      failed++;
      continue;
    }
    decrypted.push({ at: m[1], level: m[2], text });
  }

  console.log(`\n可解析行：${matched}，解密成功：${decrypted.length}，失败：${failed}`);
  if (decrypted.length === 0) {
    console.log('\n一行都没解开。可能原因：key 推导不对（PUUID 换了账号？盐不是 10014？），或本机日志不是这个格式。');
    process.exitCode = 2;
    return;
  }

  const sample = decrypted[0];
  console.log(`\n首条明文（${sample.at}）：\n  ${sample.text.slice(0, 300)}`);

  const hits = decrypted.filter((d) => {
    const head = d.text.slice(0, 80);
    return [...INTERESTING].some((code) => head.includes(code) || d.text.includes(`"dwEventId":${code}`));
  });

  console.log(`\n含 693/694/696 的行：${hits.length}`);
  for (const hit of hits.slice(-12)) {
    console.log(`  ${hit.at}  ${hit.text.slice(0, 240)}`);
  }

  if (process.argv.includes('--all')) {
    console.log('\n=== 全部明文（最后 20 条）===');
    for (const d of decrypted.slice(-20)) console.log(`  ${d.at}  ${d.text.slice(0, 240)}`);
  }

  if (hits.length === 0) {
    console.log('\n没有目标事件。看 --all 的明文形状，再决定事件号是否要重新确认。');
  }
}

main().catch((err) => {
  console.error('探针失败：', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
