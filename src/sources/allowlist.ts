/**
 * 出网白名单。这个包只碰五个域名，且每个域名的用途都写死在下面。
 *
 * 为什么要有这一层：外部数据的地址散在各个 source 模块里，改一处忘一处就会悄悄发到别的地方。
 * 所有 `request()` 之前都过一遍 `assertAllowedUrl()`，不在名单里的地址直接抛错——宁可这次不给数据，
 * 也不把请求发出去。测试也据此断言「只有这几个域名」。
 *
 * 注意：本机通道（LCU 的 127.0.0.1、Live Client Data 的 127.0.0.1:2999）不走这里，它们是回环地址，
 * 与「出网」是两件事，分别在 `lcu.ts` / `lcd.ts` 里各自约束。
 */

/** 允许出网的域名，以及每个域名的用途。`raw.githubusercontent.com` 另有路径限制。 */
export const ALLOWED_HOSTS = {
  'game.gtimg.cn': '强化资料表（中文名 / 稀有度 / 效果文本）',
  'mlol.qt.qq.com': '101 的强化胜率榜与英雄榜',
  'api-hc.metatft.com': '云顶阵容榜',
  'raw.githubusercontent.com': 'aramhex-data 的英雄榜与英雄 × 强化矩阵（仅限该仓库路径）',
  'raw.communitydragon.org': '云顶静态资料（仅限 cdragon/tft 路径）',
} as const;

export type AllowedHost = keyof typeof ALLOWED_HOSTS;

/** `raw.githubusercontent.com` 上只允许这一个仓库：白名单到这个粒度，换仓库要改代码。 */
export const RAW_REPO_PREFIX = '/czgreat/aramhex-data/';

/** CommunityDragon 只取云顶静态资料，别把整个社区资源站放进白名单。 */
export const CDRAGON_TFT_PREFIX = '/latest/cdragon/tft/';

/** 地址合法就返回 `URL`，否则抛错。`raw.githubusercontent.com` 还要落在指定仓库路径下。 */
export function assertAllowedUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`不是合法地址：${raw}`);
  }
  if (url.protocol !== 'https:') throw new Error(`只发出网 https 请求：${raw}`);
  // 必须用 `Object.hasOwn`：`in` 会走原型链，`constructor` / `__proto__` 都算「在名单里」。
  if (!Object.hasOwn(ALLOWED_HOSTS, url.hostname)) {
    throw new Error(`不在出网白名单里：${url.hostname}`);
  }
  if (url.hostname === 'raw.githubusercontent.com' && !url.pathname.startsWith(RAW_REPO_PREFIX)) {
    throw new Error(`raw.githubusercontent.com 只允许 ${RAW_REPO_PREFIX} 下的路径：${url.pathname}`);
  }
  if (url.hostname === 'raw.communitydragon.org' && !url.pathname.startsWith(CDRAGON_TFT_PREFIX)) {
    throw new Error(`raw.communitydragon.org 只允许 ${CDRAGON_TFT_PREFIX} 下的路径：${url.pathname}`);
  }
  return url;
}

/** 白名单域名的列表，给测试与文档用。 */
export function allowedHosts(): string[] {
  return Object.keys(ALLOWED_HOSTS);
}
