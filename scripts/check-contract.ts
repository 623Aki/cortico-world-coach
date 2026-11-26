/**
 * 框架契约体检的 CLI：`npm run check-api`。
 *
 * 为什么需要它：本插件按 M6.5 的决定**不进 Coopanion 仓库**，靠 `vendor/cortico` 这个符号链接
 * 指向宿主的一份 checkout。也就是说宿主升级框架时，这边不会有任何自动通知——只能靠主动比对。
 * 这个脚本就是那个通知：把「上次验证过的框架版本 + 契约版本」钉在 `framework-pin.json` 里，
 * 每次跑都把当前 checkout 与钉住的值对一遍，不一致就红，并说清楚下一步做什么。
 *
 * 比对逻辑在 `contract-check.ts`（纯函数，有单测）；这里只做读文件、打印、给退出码。
 * 只读，不发网络请求，不改任何文件。不一致时退出码为 1，可直接当 CI 闸门。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { EXTENSION_API_VERSIONS } from '../vendor/cortico/src/extensions/manifest.ts';
import { compareContract, type FrameworkPin, type PackageFacts } from './contract-check.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(root + file, 'utf8')) as T;
}

const pin = readJson<FrameworkPin>('framework-pin.json');
const mine = readJson<PackageFacts>('package.json');
const framework = readJson<PackageFacts>('vendor/cortico/package.json');

const { problems, notes } = compareContract(pin, mine, framework, EXTENSION_API_VERSIONS);

if (problems.length === 0) {
  console.log(`框架体检通过：${pin.framework}@${framework.version}，${notes.join('，')}。`);
  process.exit(0);
}

console.error('框架体检未通过：');
for (const problem of problems) console.error(`  · ${problem}`);
console.error('\n改完再跑 `npm run verify`（check-api + typecheck + test + describe）。');
process.exit(1);
