/**
 * 连一次真实客户端，把 `coach_state` 与 `coach_health` 的原话打出来。
 *
 * 用途：验收 M1——工具在真实客户端上到底说什么。走的完全是 World 自己的代码路径（同一个 tick、
 * 同一个取凭据顺序、同一个文案函数），所以这里打出来的就是 `coach_state` 会给 Coo 的内容。
 *
 *   npx tsx scripts/probe-state.ts
 */
import type { WorldHost } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';
import { coachDefaults, type CoachConfigSection } from '../src/config.ts';
import { CoachWorld } from '../src/world.ts';

const ctx = {
  id: 'coach',
  cfg: { ...coachDefaults(), enabled: true, pollSeconds: 2 } as CoachConfigSection,
  timezone: 'Asia/Shanghai',
} as unknown as WorldContext<CoachConfigSection>;

const world = new CoachWorld(ctx);
const host = { pushEvent: async () => ({ cursor: 0 }) } as unknown as WorldHost;

function tools() {
  return new Map(world.tools().map((decl) => [decl.name, decl]));
}

async function say(name: string): Promise<void> {
  const decl = tools().get(name);
  if (!decl) throw new Error(`没有 ${name} 这个工具`);
  console.log(`\n=== ${name} ===`);
  console.log(await decl.handler({}, {} as never));
}

await world.start(host);
await say('coach_state');
await say('coach_health');
// 额外的工具名跟在后面：`npx tsx scripts/probe-state.ts coach_tft_comps`。用来验收某一条链路。
for (const name of process.argv.slice(2)) {
  if (name.startsWith('-')) continue;
  await say(name);
}
await world.stop();
