import { lcuGet, resolveCredentials } from '../src/lcu.ts';
const { credentials } = await resolveCredentials('');
if (!credentials) process.exit(1);
const show = async (p: string) => {
  try {
    const v = await lcuGet<unknown>(credentials, p, 4000);
    const s = JSON.stringify(v) ?? 'null';
    console.log(`${p}\n  ${s.length > 500 ? s.slice(0, 500) + '…' : s}\n`);
  } catch (e: any) {
    console.log(`${p}\n  [${e?.statusCode ? 'HTTP ' + e.statusCode : String(e)}]\n`);
  }
};
for (const p of [
  '/lol-matchmaking/v1/ready-check',
  '/lol-matchmaking/v1/search',
  '/lol-lobby/v2/lobby',
  '/lol-lobby/v2/received-invitations',
  '/lol-chat/v1/me',
  '/lol-chat/v1/friends',
  '/lol-gameflow/v1/availability',
  '/lol-gameflow/v1/extra-game-client-args',
  '/lol-process-control/v1/process',
  '/riotclient/region-locale',
  '/riotclient/get_region_locale',
  '/lol-tft/v1/tft/player-status',
  '/lol-tft/v1/tft/pass',
  '/lol-tft/v1/tft/missions',
]) {
  await show(p);
}
