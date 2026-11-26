/**
 * 查一次「凭据从哪来」：先 lockfile，再进程命令行，逐条说明结果。
 *
 *   npx tsx scripts/probe-credentials.ts
 *   npx tsx scripts/probe-credentials.ts --image coachprobe.exe   # 自测：指向一个假进程
 *
 * 只打印端口与来源，不打印口令。
 */
import { resolveCredentials, type ClientCredentials } from '../src/lcu.ts';

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

const imageName = arg('image') ?? undefined;
const result = await resolveCredentials('', imageName ? { imageName } : {});

console.log(`查找目标：${imageName ?? 'LeagueClientUx.exe'}`);
for (const [i, step] of result.tried.entries()) console.log(`  ${i + 1}. ${step}`);

const creds: ClientCredentials | null = result.credentials;
if (!creds) {
  console.log('\n结论：没有可用凭据。客户端没开，或它以管理员权限运行（普通权限读不到它的命令行）。');
  process.exitCode = 1;
} else {
  const where = creds.source === 'lockfile' ? `lockfile ${creds.file}` : '进程命令行';
  console.log(`\n结论：可用凭据来自${where}，端口 ${creds.port}，pid ${creds.pid}，协议 ${creds.protocol}`);
}
