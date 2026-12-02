/**
 * 诊断：把 101 的峡谷分路榜按「五路 × 当前版本」各拉一遍，打印 note 与前五。
 *
 * 用途：回答「选人阶段为什么没有胜率」。三种结果各对应一类问题——
 *   · 五路都空 → 上游这一版还没出数据（note 里会写「都没有数据」）；
 *   · 只有某几路空 → lane 拼错了（`MID` / `UTILITY` 都是无效值，必须 MIDDLE / SUPPORT）；
 *   · 全 404 / 超时 → 出网被挡（worlds.coach.onlineTables 或代理）。
 *
 *   npx tsx scripts/probe-rift.ts                 # 用本机客户端版本
 *   npx tsx scripts/probe-rift.ts 16.22           # 指定版本
 *   npx tsx scripts/probe-rift.ts --json          # 打印原始应答（排查字段形状）
 *
 * 只读、只出网到白名单里的 mlol.qt.qq.com，不碰 LCU。
 */
import { RiftRankSource, laneOf, type RiftLane } from '../src/sources/rift-rank.ts';

const LANES: RiftLane[] = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'SUPPORT'];
const arg = process.argv.slice(2).find((item) => !item.startsWith('--')) ?? '';
const patch = arg || '16.23.840.6595';

const source = new RiftRankSource();
console.log(`版本参数：${patch}（前两段会作为 version_id）`);

for (const lane of LANES) {
  const catalog = await source.load(lane, patch);
  const board = catalog.board;
  console.log(`\n──────── ${lane} ────────`);
  console.log(catalog.note);
  if (!board) continue;
  console.log(`  行数 ${board.rows.length}`);
  for (const row of catalog.top(5)) {
    console.log(
      `  ${String(row.rank).padStart(3)}  id ${String(row.championId).padEnd(4)} ${row.tier.padEnd(2)} 胜率 ${(row.win * 100).toFixed(2)}% 选取 ${(row.pick * 100).toFixed(2)}% 禁用 ${(row.ban * 100).toFixed(2)}%${row.hot ? ' 热门' : ''}`,
    );
  }
}

// 位置映射也顺手打出来：国服客户端给的是 assignedPosition，与接口的 lane 不同名。
console.log('\n位置映射：', ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'].map((p) => `${p}→${laneOf(p)}`).join('  '));
