import { lcuGet, resolveCredentials } from '../src/lcu.ts';
const { credentials } = await resolveCredentials('');
const me = await lcuGet<any>(credentials!, '/lol-chat/v1/me', 4000);
console.log('availability:', me.availability);
console.log('lol keys:', Object.keys(me.lol ?? {}));
console.log(JSON.stringify(me.lol, null, 1));
console.log('\n--- 我自己的好友条目（presence 里的 gameStatus/lobbyStatus） ---');
try {
  const friends = await lcuGet<any[]>(credentials!, '/lol-chat/v1/friends', 4000);
  const self = friends.find((f) => (f.puuid ?? '') === me.puuid || f.id === me.id);
  console.log(self ? JSON.stringify({ name: self.name, gameName: self.gameName, availability: self.availability, lol: self.lol }, null, 1) : '好友列表里没有自己');
} catch (e: any) { console.log('friends 读不到', e?.statusCode ?? String(e)); }
