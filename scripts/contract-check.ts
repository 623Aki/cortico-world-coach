/**
 * 契约比对的纯逻辑，和 I/O 分开：这样 `tests/contract.test.ts` 能直接测，而不用起子进程。
 * CLI 在 `check-contract.ts`，只负责读文件、调这里、打印、给退出码。
 */

/** `framework-pin.json`：上次验证过的框架状态。 */
export interface FrameworkPin {
  framework: string;
  version: string;
  kind: string;
  api: number;
}

/** 只取比对要用的那几个字段，`package.json` 与框架 `package.json` 共用。 */
export interface PackageFacts {
  name?: string;
  version?: string;
  cortico?: { kind?: string; api?: number };
}

export interface ContractVerdict {
  problems: string[];
  notes: string[];
}

/**
 * 四组比对，缺一不可：
 *   1. 框架包名与版本 vs 钉子 —— 宿主换了 checkout 就会变。
 *   2. 插件声明的 `cortico.api` vs 框架对同 kind 的要求 —— 框架是精确匹配，没有兼容区间。
 *   3. 插件 `cortico.kind` vs 钉子 —— 防「改了类型没改 api」。
 *   4. 钉子里的 api vs 框架现值 —— 防有人为了变绿直接改钉子。
 */
export function compareContract(
  pin: FrameworkPin,
  mine: PackageFacts,
  framework: PackageFacts,
  apiVersions: Readonly<Record<string, number>>,
): ContractVerdict {
  const problems: string[] = [];
  const notes: string[] = [];

  if (framework.name !== pin.framework) {
    problems.push(
      `vendor/cortico 现在指向的是「${framework.name ?? '（无名）'}」，钉子写的是「${pin.framework}」。` +
        '符号链接指错了，或者宿主把框架改名了。',
    );
  }
  if (framework.version !== pin.version) {
    problems.push(
      `框架版本已从 ${pin.version} 变成 ${framework.version ?? '（未声明）'}。` +
        '宿主升级框架时，扩展契约可能一起改了；先跑 `npm run verify`，`describe` 与测试都过之后，' +
        '再把 framework-pin.json 的 version 改成新值——不要为了让它变绿而直接改钉子。',
    );
  }

  const kind = mine.cortico?.kind ?? '';
  const declared = mine.cortico?.api;
  const expected = apiVersions[kind];

  if (kind !== pin.kind) {
    problems.push(`package.json 的 cortico.kind 是「${kind || '（没写）'}」，钉子写的是「${pin.kind}」。`);
  }
  if (typeof declared !== 'number') {
    problems.push('package.json 没有声明 cortico.api，宿主会拒绝加载。');
  } else if (expected === undefined) {
    problems.push(`框架不认识 kind「${kind}」，它只认 ${Object.keys(apiVersions).join(' / ')}。`);
  } else if (declared !== expected) {
    problems.push(
      declared < expected
        ? `契约太旧：插件声明 api ${declared}，框架的 ${kind} 契约已经是 v${expected}。查 src/world.ts 的签名变化。`
        : `契约太新：插件声明 api ${declared}，框架只到 v${expected}。vendor/cortico 是不是没更新？`,
    );
  } else {
    notes.push(`契约一致：${kind} v${declared}`);
  }

  if (pin.api !== expected) {
    problems.push(
      `framework-pin.json 写的 api 是 ${pin.api}，框架现在要求 ${expected ?? '（未知）'}。` +
        '钉子是「上次验证过的状态」的记录，改它之前必须先跑 verify。',
    );
  }

  return { problems, notes };
}
