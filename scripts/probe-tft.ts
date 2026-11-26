/**
 * 实机验证云顶的三个端点与静态资料：`npx tsx scripts/probe-tft.ts [队列号] [天数]`。
 *
 * 只打只读请求，用来确认「字段口径没变」。跑一次就知道上游是不是改了结构。
 */
import { MetatftSource, TFT_QUEUE, ALL_RANKS } from '../src/sources/metatft.ts';
import { TftStaticSource } from '../src/sources/tft-static.ts';
import { tftCompLines } from '../src/tft.ts';
import { SET18_POOL, poolLines, poolResult } from '../src/tft-pool.ts';

const queueId = Number(process.argv[2]) || TFT_QUEUE.ranked;
const days = Number(process.argv[3]) || 3;

const metatft = new MetatftSource();
const catalog = await metatft.load({ queueId, days, ranks: ALL_RANKS });
console.log(`== metatft queue=${queueId} days=${days}`);
console.log(catalog.note);
console.log(`阵容数：${catalog.comps.length}`);

const statics = new TftStaticSource();
const book = await statics.load(catalog.setNumber);
console.log(`== 静态资料：${statics.status}`);

console.log('\n=== coach_tft_comps（前 3） ===');
console.log(
  tftCompLines({
    catalog,
    book,
    queueKind: queueId === TFT_QUEUE.normal ? 'tft-normal' : 'tft-ranked',
    days,
    ranks: ALL_RANKS,
    limit: 3,
  }).join('\n'),
);

if (book) {
  const unit = book.findUnit('卡西奥佩娅') ?? book.all()[0];
  if (unit) {
    const result = poolResult({ unit, owned: 1, opponents: 0, level: 8 }, SET18_POOL, null);
    console.log('\n=== coach_tft_pool ===');
    console.log(poolLines({ book, config: SET18_POOL, unit, result, owned: 1, opponents: 0, level: 8, slots: 5 }).join('\n'));
  }
}
