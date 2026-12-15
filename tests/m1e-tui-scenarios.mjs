// TUI 快照 golden 用例定义（测试与 golden 生成器共用）。所有 fixture 只写临时目录。
import fs from 'node:fs';
import path from 'node:path';
import {
  FIXED_NOW,
  writeFixedHome,
  seedRestoredSession,
  seedUnknownAndPending,
  seedReadImageAction,
  seedTrialPlugin,
} from './m1e-tui-fixtures.mjs';
import { openLedger } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, runCli, cleanEnv } from './m1e-helpers.mjs';

export const GOLDEN_DIR = path.join(process.cwd(), 'tests', 'goldens', 'tui');

/** 每个用例：name/width/height/args/seed(ws,home)。 */
export const SCENARIOS = [
  {
    name: 'empty-120x40',
    width: 120,
    height: 40,
    args: [],
    seed(ws, home) {
      void ws;
      void home;
    },
  },
  {
    name: 'restored-120x40',
    width: 120,
    height: 40,
    args: [],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'restored-new-120x40',
    width: 120,
    height: 40,
    args: ['--new'],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'dashboard-120x40',
    width: 120,
    height: 40,
    args: ['--tab', 'overview'],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'restored-80x24',
    width: 80,
    height: 24,
    args: [],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'restored-79x23',
    width: 79,
    height: 23,
    args: [],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'unlimited-120x40',
    width: 120,
    height: 40,
    args: [],
    seed(ws, home) {
      writeFixedHome(home, { unlimited: true });
      return seedRestoredSession(ws, { budgetMode: 'unlimited' });
    },
  },
  {
    name: 'read-image-120x40',
    width: 120,
    height: 40,
    args: [],
    seed(ws, home) {
      writeFixedHome(home);
      return seedReadImageAction(ws);
    },
  },
  {
    name: 'unknown-pending-120x40',
    width: 120,
    height: 40,
    args: [],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws).then(() => seedUnknownAndPending(ws));
    },
  },
  {
    name: 'trial-plugin-120x40',
    width: 120,
    height: 40,
    args: ['--plugin', 'tui@1.0.0'],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws).then(() => seedTrialPlugin(ws));
    },
  },
  {
    name: 'settings-readonly-100x30',
    width: 100,
    height: 30,
    args: ['--tab', 'settings'],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'tools-120x40',
    width: 120,
    height: 40,
    args: ['--tab', 'tools'],
    seed(ws, home) {
      writeFixedHome(home);
      return seedRestoredSession(ws);
    },
  },
  {
    name: 'corrupt-ledger-120x40',
    width: 120,
    height: 40,
    args: [],
    async seed(ws, home) {
      void home;
      const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
      l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: 'g', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: true });
      l.close();
      const f = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      lines[1] = lines[1].replace('"goal":"g"', '"goal":"h"');
      fs.writeFileSync(f, lines.join('\n'));
    },
  },
];

/** 构造夹具并返回 {ws, home, env, cleanup}。 */
export async function buildScenario(scenario) {
  const root = makeTempDir(`m1e-tui-${scenario.name}`);
  const ws = path.join(root, 'ws');
  const home = path.join(root, 'home');
  fs.mkdirSync(ws, { recursive: true });
  if (scenario.name !== 'empty-120x40') fs.mkdirSync(home, { recursive: true });
  else fs.mkdirSync(home, { recursive: true });
  await scenario.seed(ws, home);
  const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'snapshot-dummy-key', RSI_WORKSPACE: ws });
  return { root, ws, home, env, cleanup: () => removeTempDir(root) };
}

/** 运行一次快照，返回 {status, stdout, stderr}。 */
export function runScenarioSnapshot(scenario, { ws, env }) {
  return runCli(
    [
      'tui',
      '--workspace',
      ws,
      '--snapshot',
      '--width',
      String(scenario.width),
      '--height',
      String(scenario.height),
      '--color',
      'never',
      '--now',
      FIXED_NOW,
      ...scenario.args,
    ],
    { ws, env, timeoutMs: 60000 },
  );
}
