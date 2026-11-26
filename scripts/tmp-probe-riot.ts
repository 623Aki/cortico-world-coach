import { request } from 'node:https';
/** 直接打 Riot Client 的 52854（basic auth: riot:<token>） */
const PORT = 52854;
const TOKEN = 'GPlv9uAhmQtd0G5M9mcjoQ';
function get(path: string): Promise<string> {
  return new Promise((resolve) => {
    const auth = Buffer.from(`riot:${TOKEN}`).toString('base64');
    const req = request(
      { host: '127.0.0.1', port: PORT, path, method: 'GET', rejectUnauthorized: false, timeout: 3000,
        headers: { Authorization: `Basic ${auth}` } },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve(`HTTP ${res.statusCode} ${body.slice(0, 420)}`));
      },
    );
    req.on('error', (e: Error) => resolve(`ERR ${e.message}`));
    req.on('timeout', () => { req.destroy(); resolve('TIMEOUT'); });
    req.end();
  });
}
for (const p of [
  '/riotclient/region-locale',
  '/riotclient/ux-state',
  '/riotclient/ux-show',
  '/riotclient/launch-ux',
  '/riotclient/products',
  '/riotclient/player-affinity',
  '/riotclient/auth-token',
  '/riotclient/pid',
  '/riotclient/app-port',
  '/riotclient/command-line-args',
  '/riotclient/ready',
  '/riotclient/health',
]) {
  console.log(`${p}\n  ${await get(p)}\n`);
}
