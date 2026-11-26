/**
 * 只读诊断：TFT 独立版的日志里现在是什么状态。
 *
 * 用法：
 *   npx tsx scripts/probe-tft-log.ts            # 读一次
 *   npx tsx scripts/probe-tft-log.ts --watch    # 每 2 秒读一次，直到 Ctrl+C
 *
 * 它把「原始事实」和「产品会给的结论」分两段打，出了问题好对账：
 * 事实错 → 读日志的规则要改；结论错 → 判定口径要改。
 */
import { readRunningProcesses } from '../src/game.ts';
import { defaultTftLogPath, judgeTftFromLog, readTftFacts, tftQueueKind } from '../src/tftlog.ts';

const watch = process.argv.includes('--watch');

async function snapshot(): Promise<void> {
  const found = await readRunningProcesses();
  const facts = readTftFacts();
  console.log(`路径：${defaultTftLogPath()}`);
  console.log(`进程：TFT ${found.tft}，LoL ${found.lol}，对局进程 ${found.game}`);
  if (!facts) {
    console.log('日志：没读到（文件不存在、被清空或没有权限）\n');
    return;
  }
  console.log(
    `日志：末行 ${facts.at ?? '未给'}，${Math.round(facts.ageMs / 1000)} 秒前写过；` +
      `扫描跨度 ${facts.firstAt ?? '?'} → ${facts.at ?? '?'}`,
  );
  console.log(
    `事实：LobbyState=${facts.lobbyState} 阶段=${facts.phase || '未给'} ` +
      `队列=${facts.queueId ?? '未给'}${facts.queueName ? `（${facts.queueName}）` : ''} ` +
      `确认框=${facts.afkCheck ? '在等' : '否'} 强化候选=${facts.choiceCount ?? '未给'}`,
  );
  console.log(`归类：${tftQueueKind(facts.queueId) ?? '未给'}`);
  console.log('── 产品结论 ──');
  const state = judgeTftFromLog(facts, { clientUp: found.tft, lolInGame: false });
  console.log(`${state.label}（${state.why}）\n`);
}

if (!watch) {
  await snapshot();
} else {
  setInterval(() => {
    console.log(`── ${new Date().toTimeString().slice(0, 8)} ──`);
    void snapshot();
  }, 2000);
}
