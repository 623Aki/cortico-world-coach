import { lcuGet, resolveCredentials } from '../src/lcu.ts';
import { request } from 'node:http';

const { credentials } = await resolveCredentials('');
if (!credentials) process.exit(1);

const me = await lcuGet<any>(credentials, '/lol-chat/v1/me', 4000);
console.log('=== /lol-chat/v1/me .lol ===');
console.log(JSON.stringify(me.lol ?? {}, null, 1));
console.log('availability:', me.availability, 'statusMessage:', me.statusMessage);

for (const p of ['/lol-gameflow/v1/session', '/lol-gameflow/v1/gameflow-phase', '/lol-champ-select/v1/session', '/lol-end-of-game/v1/state']) {
  try {
    const v = await lcuGet<unknown>(credentials, p, 3000);
    console.log(`${p} -> ${(JSON.stringify(v) ?? 'null').slice(0, 200)}`);
  } catch (e: any) {
    console.log(`${p} -> HTTP ${e?.statusCode ?? String(e)}`);
  }
}

// 局内 2999：LoL 的 live client data
await new Promise<void>((resolve) => {
  const req = request({ host: '127.0.0.1', port: 2999, path: '/liveclientdata/allgamedata', method: 'GET', timeout: 2500 }, (res) => {
    let b = '';
    res.on('data', (c) => { b += c; });
    res.on('end', () => { console.log(`\n2999 -> HTTP ${res.statusCode} ${b.slice(0, 200)}`); resolve(); });
  });
  req.on('error', (e: Error) => { console.log(`\n2999 -> ${e.message}`); resolve(); });
  req.on('timeout', () => { req.destroy(); console.log('\n2999 -> TIMEOUT'); resolve(); });
  req.end();
});
