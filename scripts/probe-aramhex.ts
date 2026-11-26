/**
 * 探针：aramhex-data 的三份文件能不能取到、怎么解析。
 *
 * 用法：`npx tsx scripts/probe-aramhex.ts [英雄 id]`
 * 默认只看英雄榜；带 `--matrix` 时连 2.4MB 的英雄 × 强化一起拉一次，确认 gzip 与解析都没问题。
 */
import { AramhexSource } from '../src/sources/aramhex.ts';

const args = process.argv.slice(2);
const heroId = Number(args.find((arg) => /^\d+$/.test(arg)) ?? 238);
const withMatrix = args.includes('--matrix');

const source = new AramhexSource();
const catalog = await source.load();
console.log(`版本与快照：${catalog.note}`);
if (!catalog.dataset) process.exit(1);

const hero = catalog.hero(heroId);
console.log(
  hero
    ? `英雄 ${heroId}：${hero.name}（${hero.title}），第 ${hero.rank} 名，胜率 ${(hero.win * 100).toFixed(1)}%，${hero.games} 局${hero.lowSample ? '（低样本）' : ''}`
    : `英雄 ${heroId}：这份榜单里没有`,
);
console.log(`前 3 名：${catalog.top(3).map((item) => `${item.name}(${item.rank})`).join('、')}`);

if (withMatrix) {
  const started = Date.now();
  source.warm();
  await source.ready(60_000);
  const warmed = await source.load();
  const ids = [1002, 1028, 1030, 1042];
  console.log(`矩阵：${warmed.matrixNote}（${Date.now() - started} ms）`);
  for (const id of ids) {
    const stat = warmed.heroAugment(heroId, id);
    console.log(`  ${id} → ${stat ? `${(stat.win * 100).toFixed(1)}% / ${stat.games} 局${stat.lowSample ? '（低样本）' : ''}` : '没有这一条'}`);
  }
}
