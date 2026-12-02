/**
 * 展示层的三个小工具：位号、百分比、时钟。
 *
 * 位号单独抽出来，是因为它在三处出现过，而底层索引是 0-based、界面是 1-based（P3 就是混了一次）。
 * 底层保持 0-based 不动，只让展示经过这里，测试据此断言「位0」不会再出现。
 */

/** 0-based 索引 → 给人看的位号。 */
export function slotLabel(index: number): string {
  return `位${index + 1}`;
}

/** 0–1 的比例 → 百分比文本。`null` 表示没数据，不写成 0%。 */
export function percent(value: number | null | undefined, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '没有数据';
  return `${(value * 100).toFixed(digits)}%`;
}

/** 秒 → `12:34`。负数与非法值都算「没给」。 */
export function clock(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '客户端没给';
  const whole = Math.floor(seconds);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 人数过多时截断名单，免得一局十个人把事件正文撑成一段墙。 */
export function joinNames(names: readonly string[], max = 8): string {
  if (names.length === 0) return '';
  const head = names.slice(0, max).join('、');
  return names.length > max ? `${head} 等 ${names.length} 个` : head;
}

/**
 * 数据版本与客户端版本对不上时，先说这件事。
 *
 * 客户端给的是 `16.23.840.6595` 这种四段，数据源给的是 `16.23`；只比前两段。
 * 一致返回 null（不占一行），不一致返回一句提醒——提醒要排在内容前面，不能放脚注。
 */
export function versionNote(clientPatch: string, dataPatch: string): string | null {
  const short = clientPatch.split('.').slice(0, 2).join('.');
  if (!short || !dataPatch) return null;
  if (short === dataPatch) return null;
  return `版本提醒：数据按 ${dataPatch} 统计，客户端是 ${short}，两者不一致，先看差异再采信。`;
}

/** 一条外部数据的出处：地址、取数时间、许可（有的话）。M6.1 要求每条数据都能追到这里。 */
export interface SourceRef {
  url: string;
  /** 取数时间，ISO；空串表示这次没取到（此时不会列出这一条）。 */
  fetchedAt: string;
  license?: string;
}

/** ISO → `YYYY-MM-DD HH:mm:ss`。只是给人看的短格式，时区仍是取数那台机器的本地时间。 */
function stamp(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** 「来源：地址（取数 时间，许可）；…」一行。没有来源时明说，不省略这一行。 */
export function sourceLine(sources: readonly SourceRef[]): string {
  const live = sources.filter((source) => source.fetchedAt);
  if (live.length === 0) return '来源：这一轮没有任何外部数据取到';
  return `来源：${live
    .map((source) => `${source.url}（取数 ${stamp(source.fetchedAt)}${source.license ? `，${source.license}` : ''}）`)
    .join('；')}`;
}

/**
 * 这一条是「锻造器（铁砧）」吗。
 *
 * 大乱斗的锻造器是能直接买的属性道具，越到后期买得越勤；把它当成一张「该选哪张」的牌来排序，
 * 是在替一个根本不存在的决策排序，还会占掉一次播报窗口（`AR10`）。
 *
 * 三个入口都要认，因为来源不同、写法不同：
 *   - 中文名：资料表里叫「属性锻造器」「铁砧」；
 *   - api 名：日志里只给 `ARAM_Anvil...` 这类内部名；
 *   - `ARAM_Stats` / `ARAM_StatsOnStats` / `ARAM_StatsOnStatsOnStats` 三张牌的效果就是
 *     「获得 2 / 3 / 4 个属性锻造器」——选它等于选锻造器，同样不构成决策。
 */
export function isAnvilName(name: string): boolean {
  return /锻造器|铁砧|anvil/i.test(name) || /^ARAM_Stats/i.test(name);
}

/** 效果说明里写着「获得 N 个属性锻造器」的也算：牌名看不出来，说明看得出来。 */
export function isAnvilDesc(desc: string): boolean {
  return /锻造器|铁砧|anvil/i.test(desc);
}

/** 名单里剔掉锻造器。全被剔光时返回空数组，调用方据此整条闭嘴。 */
export function withoutAnvils(names: readonly string[]): string[] {
  return names.filter((name) => !isAnvilName(name));
}
