// 请求自带 oracle（agent 自助）：无需人工 m1a 配置，plan 冻结哈希并记录来源；人工配置同名优先。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  eventsOf,
  ofType,
  makeTestEngine,
  makeWs,
  createToolVersion,
  jsonqSource,
  submitRequest,
  writeOracleSuite,
  oracleConfig,
} from './m1a-helpers.mjs';
import { CLI_PATH } from './helpers.mjs';

let root;
before(() => {
  root = makeWs(path.join(process.cwd(), '.tmp'), `m1a-oracle-req-${process.pid}`);
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function emitIntent(emit, ledger, suffix) {
  const intentId = `int-${ledger.ledgerPrefix}-${suffix}`;
  emit('intent.created', {
    intentId,
    requestId: `req-0000000000000001-${suffix}`,
    title: 'oracle 自助验证',
    trigger: { type: 'human_hint', refs: [] },
    state: 'open',
    createdAt: new Date().toISOString(),
  }, { actor: { kind: 'agent', id: 'main' } });
  return intentId;
}

async function submitPlan(ws, engine, payload) {
  const id = submitRequest(ws, { kind: 'verification.plan', payload, origin: {} });
  await engine.testHooks.consumeRequests();
  const rejected = eventsOf(ws).find((e) => e.type === 'submission.rejected' && e.data.requestId === id);
  const plan = eventsOf(ws).filter((e) => e.type === 'verification.plan').at(-1);
  return { id, rejected, plan: plan?.data?.requestId === id ? plan : null };
}

function runCli(args, ws, env = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ws,
    env: { ...process.env, RSI_M1A_CONFIG: '', ...env },
    encoding: 'utf8',
  });
}

const suiteTasks = [{ id: 'a', args: ['[1,2]'], expectStdout: '2' }];

test('无 m1a 配置：请求自带 oracle 成功登记、记录来源、冻结哈希，verify run/met 走完', async () => {
  const ws = makeWs(root, 'request');
  writeOracleSuite(path.join(ws, 'oracle'), { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  try {
    const intentId = emitIntent(emit, ledger, '91000001');
    const oracle = { suiteId: 'suite-req', kind: 'tool', argv: ['node', 'suite.mjs'], cwd: 'oracle', files: ['suite.mjs'], timeoutMs: 30000 };
    const { rejected, plan } = await submitPlan(ws, engine, { intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-req', oracle });
    assert.equal(rejected, undefined, rejected?.data?.errors?.join('；'));
    assert.ok(plan, 'verification.plan 应写入');
    assert.equal(plan.data.oracleSource, 'request');
    assert.equal(plan.data.oracle.suiteId, 'suite-req');
    assert.match(plan.data.oracle.suiteSha256, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(plan.data.oracle.files.map((f) => f.path), ['suite.mjs']);

    createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
    submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '1.0.0' }, origin: {} });
    await engine.testHooks.consumeRequests();
    const evs = eventsOf(ws);
    const run = ofType(evs, 'verification.run').at(-1);
    assert.ok(run, 'verify.run 应走完（只依赖 plan 冻结的 oracle）');
    assert.equal(run.data.suite?.suiteId ?? run.data.target?.suiteId ?? 'suite-req', 'suite-req');
    assert.equal(ofType(evs, 'verification.verdict').at(-1).data.verdict, 'met');
    assert.equal(ofType(evs, 'change.adopted').at(-1).data.oracleMet, true);
  } finally {
    close();
  }
});

test('人工配置同名 suiteId 优先于请求自带 oracle', async () => {
  const ws = makeWs(root, 'priority');
  writeOracleSuite(path.join(ws, 'oracle'), { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const cfgSuite = makeWs(root, 'priority-cfg-suite');
  writeOracleSuite(cfgSuite, { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const cfgOracle = oracleConfig('suite-prio', cfgSuite);
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { m1aConfig: { eval: { oracles: [cfgOracle] } }, boot: true });
  try {
    const intentId = emitIntent(emit, ledger, '91000002');
    const requestOracle = { suiteId: 'suite-prio', kind: 'tool', argv: ['node', 'suite.mjs'], cwd: 'oracle', files: ['suite.mjs'], timeoutMs: 30000 };
    const { rejected, plan } = await submitPlan(ws, engine, { intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-prio', oracle: requestOracle });
    assert.equal(rejected, undefined, rejected?.data?.errors?.join('；'));
    assert.equal(plan.data.oracleSource, 'config');
    assert.equal(plan.data.oracle.cwd, path.resolve(cfgSuite).replace(/\\/g, '/'));
  } finally {
    close();
  }
});

test('prompt 目标的 oracle 也可由请求自带（无需人工配置）', async () => {
  const ws = makeWs(root, 'prompt');
  writeOracleSuite(path.join(ws, 'oracle'), { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  try {
    const intentId = emitIntent(emit, ledger, '91000005');
    const oracle = { suiteId: 'suite-prompt', kind: 'prompt', argv: ['node', 'suite.mjs'], cwd: 'oracle', files: ['suite.mjs'], timeoutMs: 30000 };
    const { rejected, plan } = await submitPlan(ws, engine, { intentId, prompt: 'style', mode: 'oracle', suiteId: 'suite-prompt', oracle });
    assert.equal(rejected, undefined, rejected?.data?.errors?.join('；'));
    assert.equal(plan.data.target.kind, 'prompt');
    assert.equal(plan.data.oracleSource, 'request');
    assert.equal(plan.data.oracle.suiteId, 'suite-prompt');
  } finally {
    close();
  }
});

test('请求自带 oracle 非法/缺失/kind 或 suiteId 不匹配/越界文件均被拒', async () => {
  const ws = makeWs(root, 'reject');
  writeOracleSuite(path.join(ws, 'oracle'), { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const outside = makeWs(root, 'outside-suite');
  writeOracleSuite(outside, { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  try {
    const intentId = emitIntent(emit, ledger, '91000003');
    const base = { suiteId: 'suite-bad', kind: 'tool', argv: ['node', 'suite.mjs'], cwd: 'oracle', files: ['suite.mjs'], timeoutMs: 30000 };
    const cases = [
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, kind: 'prompt' } }, 'oracle_kind_mismatch'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, suiteId: 'other' } }, 'oracle_suite_mismatch'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, kind: 'weird' } }, 'schema_invalid'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, extra: 1 } }, 'schema_invalid'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, cwd: '../outside-suite' } }, 'oracle_outside_workspace'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, files: ['../../outside-suite/suite.mjs'] } }, 'oracle_outside_workspace'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, files: ['missing.mjs'] } }, 'oracle_unavailable'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'unknown-suite' }, 'suite_unknown'],
      [{ intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-bad', oracle: { ...base, argv: [] } }, 'schema_invalid'],
    ];
    for (const [payload, expected] of cases) {
      const { rejected, plan } = await submitPlan(ws, engine, payload);
      assert.equal(plan, null, `不应写 plan：${expected}`);
      assert.ok(rejected, `应拒绝：${expected}`);
      assert.equal(rejected.data.reason, expected, JSON.stringify(payload));
    }
  } finally {
    close();
  }
});

test('CLI --oracle-config 自助登记；无效文件/缺失套件/kind 不匹配退出 2 且不写请求', async () => {
  const ws = makeWs(root, 'cli');
  writeOracleSuite(path.join(ws, 'oracle'), { tool: 'jsonq', tasks: suiteTasks, negatives: 1 });
  const oracle = { suiteId: 'suite-cli-req', kind: 'tool', argv: ['node', 'suite.mjs'], cwd: 'oracle', files: ['suite.mjs'], timeoutMs: 30000 };
  fs.writeFileSync(
    path.join(ws, 'oracle', 'm1a.json'),
    JSON.stringify({ schema: 'rsi.m1a.config/1', eval: { oracles: [oracle] } }),
    'utf8',
  );
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  try {
    const intentId = emitIntent(emit, ledger, '91000004');
    const ok = runCli(['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'oracle', '--oracle-config', 'oracle/m1a.json'], ws);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout.trim(), /^req-\d{16}-[0-9a-f]{8}$/);
    await engine.testHooks.consumeRequests();
    const plan = ofType(eventsOf(ws), 'verification.plan').at(-1);
    assert.equal(plan.data.oracleSource, 'request');
    assert.equal(plan.data.oracle.suiteId, 'suite-cli-req');
    assert.equal(plan.data.oracle.suiteId, 'suite-cli-req');

    const reqDir = path.join(ws, '.rsi', 'requests');
    const before = fs.readdirSync(reqDir).filter((f) => f.endsWith('.json')).length;
    fs.writeFileSync(path.join(ws, 'bad.json'), '{not json', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'kind.json'),
      JSON.stringify({ oracles: [{ ...oracle, suiteId: 'suite-kind', kind: 'prompt' }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, 'multi.json'),
      JSON.stringify([oracle, { ...oracle, suiteId: 'suite-other' }]),
      'utf8',
    );
    const bad = [
      ['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'oracle', '--oracle-config', 'nope.json'],
      ['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'oracle', '--oracle-config', 'bad.json'],
      ['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'oracle', '--suite', 'suite-kind', '--oracle-config', 'kind.json'],
      ['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'oracle', '--oracle-config', 'multi.json'],
      ['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'oracle', '--suite', 'not-in-file', '--oracle-config', 'oracle/m1a.json'],
      ['verify', 'plan', '--intent', intentId, '--tool', 'jsonq', '--mode', 'trial', '--oracle-config', 'oracle/m1a.json'],
    ];
    for (const args of bad) {
      const r = runCli(args, ws);
      assert.equal(r.status, 2, `${args.join(' ')} 应退出 2：${r.stderr}`);
    }
    assert.equal(fs.readdirSync(reqDir).filter((f) => f.endsWith('.json')).length, before, '被拒的 CLI 参数不应写请求文件');
  } finally {
    close();
  }
});
