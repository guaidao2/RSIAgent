// M1c 测试辅助：全局层、稳定工具工作区、晋升相关只读查询。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, TMP_ROOT, CLI_PATH, makeTempDir, removeTempDir, localConfig } from './helpers.mjs';
import {
  makeWs,
  eventsOf,
  ofType,
  lastOf,
  runCli,
  cleanCliEnv,
  bashCall,
  scriptedActions,
} from './m1b-helpers.mjs';
import { writeOracleSuite, oracleConfig, ledgerModel, writeStagingTool, jsonqSource } from './m1a-helpers.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { readGlobalLedger } from '../src/kernel/layers.mjs';

export {
  REPO_ROOT,
  TMP_ROOT,
  CLI_PATH,
  makeTempDir,
  removeTempDir,
  localConfig,
  makeWs,
  eventsOf,
  ofType,
  lastOf,
  runCli,
  cleanCliEnv,
  bashCall,
  scriptedActions,
  writeOracleSuite,
  oracleConfig,
  ledgerModel,
  writeStagingTool,
  jsonqSource,
  runAgent,
  createScriptedModel,
  resolveBash,
  readGlobalLedger,
};

export function globalEvents(rsiHome) {
  try {
    const r = readGlobalLedger({ rsiHome, readWaitMs: 0, retry: false });
    return r.events ?? [];
  } catch {
    return [];
  }
}

/**
 * 建一个工作区：用 oracle 采纳 jsonq 并跑 uses 次真实调用（默认 3 次 → stable）。
 * 返回 {bashPath, ws, stable, uses}。
 */
export async function setupStableTool({ root, ws, bashPath, toolName = 'jsonq', version = '1.0.0', toolModes = [], uses = 3, extraM1a = {}, extraConfig = {} }) {
  const suiteDir = makeWs(root, `${path.basename(ws)}-suite-${toolName}`);
  writeOracleSuite(suiteDir, {
    tool: toolName,
    tasks: [{ id: 't1', args: ['[1,2,3]'], expectExit: 0, expectStdout: '3' }],
    negatives: 1,
  });
  const oracle = oracleConfig('suite-tool', suiteDir, { argv: ['node', 'suite.mjs'], fileName: 'suite.mjs' });
  const m1aCfg = { eval: { maxTrialRuns: 10, maxTrialUses: 30, oracles: [oracle], trialStableUses: uses, ...extraM1a } };
  const model = ledgerModel(ws, (step, { events }) => {
    const hint = events.find((e) => e.type === 'human.hint');
    const intent = ofType(events, 'intent.created').find((e) => e.data.title === `发布 ${toolName}@${version}`);
    const plan = ofType(events, 'verification.plan').find((e) => e.data.intentId === intent?.data?.intentId && e.data.target?.kind === 'tool' && e.data.target?.name === toolName);
    const stable = ofType(events, 'tool.lifecycle').find((e) => e.data.tool === toolName && e.data.version === version && e.data.to === 'stable');
    if (!intent) {
      return { toolCalls: [bashCall(`c${step}`, `rsi intent create --title "发布 ${toolName}@${version}" --trigger human_hint --ref ${hint.id}`, { statement: '建意图', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    if (!plan) {
      return { toolCalls: [bashCall(`c${step}`, `rsi verify plan --intent ${intent.data.intentId} --tool ${toolName} --mode oracle --suite suite-tool`, { statement: '计划', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    if (!stable && ofType(events, 'change.adopted').filter((e) => e.data.tool === toolName && e.data.version === version).length === 0) {
      writeStagingTool(ws, { name: toolName, version, intentId: intent.data.intentId, source: jsonqSource(), manifestOverrides: { modes: toolModes } });
      return { toolCalls: [bashCall(`c${step}`, `rsi tool publish ${toolName} ${version}`, { statement: '发布', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    const invoked = ofType(events, 'tool.invoked').filter((e) => e.data.tool === toolName && e.data.version === version && e.data.outcome === 'completed' && e.data.exitCode === 0).length;
    if (!stable && invoked < uses) {
      return { toolCalls: [bashCall(`c${step}`, `${toolName} '[1,2,3]'`, { statement: '调用工具', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^3$' }] })] };
    }
    const stableNow = ofType(events, 'tool.lifecycle').find((e) => e.data.tool === toolName && e.data.version === version && e.data.to === 'stable');
    if (!stableNow) {
      return { toolCalls: [bashCall(`c${step}`, 'true', { statement: '等 stable', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    return { text: '完成' };
  });
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 30, maxActions: 40, wallClockMs: 180000 }, ...(toolModes.length ? { modes: toolModes } : {}), ...extraConfig }),
    model,
    goal: `准备稳定工具 ${toolName}`,
    hints: [{ kind: 'correction', text: '发布并验证工具', persistence: 'session' }],
    m1aConfig: m1aCfg,
  });
  const evs = eventsOf(ws);
  const stable = ofType(evs, 'tool.lifecycle').find((e) => e.data.tool === toolName && e.data.version === version && e.data.to === 'stable');
  const invoked = ofType(evs, 'tool.invoked').filter((e) => e.data.tool === toolName && e.data.outcome === 'completed' && e.data.exitCode === 0).length;
  return { bashPath, ws, stable, uses: invoked, result: res, m1aConfig: m1aCfg };
}

/** 新会话调用一次工具（制造第二个 session 的成功使用）。 */
export async function invokeOnceInNewSession({ ws, bashPath, toolName = 'jsonq', goal = '第二次会话', extraConfig = {} }) {
  const model = ledgerModel(ws, (step, { events }) => {
    if (step === 1) {
      return { toolCalls: [bashCall(`n1`, `${toolName} '[1,2,3]'`, { statement: '调用', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    return { text: '完成' };
  });
  return await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, ...extraConfig }),
    model,
    goal,
  });
}

/** 子进程执行全局追加（测并发锁）：node -e 脚本，每个 worker 追加 K 条 human.hint。 */
export function spawnGlobalAppender({ rsiHome, worker, count = 3 }) {
  const script = `
import { withGlobalWriter } from './src/kernel/global.mjs';
const home = process.argv[1];
const worker = process.argv[2];
const count = Number(process.argv[3]);
for (let i = 0; i < count; i += 1) {
  withGlobalWriter({ rsiHome: home, waitMs: 8000, leaseMs: 5000, mutate: (w) => {
    w.appendGlobal('human.hint', { kind: 'constraint', text: worker + '-' + i, persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-w-' + worker + '-' + i }, { kind: 'human', id: 'cli' });
  } });
}
console.log('done');
`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, rsiHome, String(worker), String(count)], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env },
  });
} 
