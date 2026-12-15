// M1f：pause/resume、并发/深度上限、unlimited 预算与 0 值用法错误。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inspectLedger } from '../src/kernel/ledger.mjs';
import { getForkRecord } from '../src/kernel/fork.mjs';
import {
  forkWorkspace,
  writeModelConfig,
  forkEnv,
  parentEvents,
  ofType,
  forkDirOf,
  childWsOf,
  childEvents,
  waitFor,
  forkReconcile,
  createForkCli,
  readJson,
  startServer,
  finalOpenAI,
  openAIToolCall,
  sendJsonAsSse,
  runCli,
  removeTempDir,
} from './m1f-fork-helpers.mjs';

test('M1f pause/resume：pause 在动作边界结束 run（fork.status paused），resume 同一 fork 新 run 继续', async () => {
  const { root, ws, home } = forkWorkspace('m1f-pause');
  let server;
  try {
    let n = 0;
    server = await startServer((rec, res) => {
      n += 1;
      if (n === 1) {
        sendJsonAsSse(
          res,
          openAIToolCall('c1', 'bash', {
            command: 'node -e "setTimeout(()=>{},300)"',
            expect: { statement: '短暂动作', assertions: [{ type: 'exit_eq', value: 0 }] },
          }),
        );
      } else {
        sendJsonAsSse(res, finalOpenAI('resumed done'));
      }
    });
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '暂停恢复', args: ['--workspace-policy', 'new'] });
    const forkId = created.forkId;
    await waitFor(
      () => {
        const c = inspectLedger({ dir: path.join(childWsOf(ws, forkId), '.rsi') });
        return c.events.some((e) => e.type === 'run.started') ? true : null;
      },
      { timeoutMs: 15000, label: 'child run started' },
    );
    const pr = runCli(['fork', 'pause', forkId, '--workspace', ws, '--config', cfg, '--reason', 'test_pause', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(pr.status, 0, pr.stderr + pr.stdout);
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const rec = getForkRecord(parentEvents(ws), forkId);
        return rec.state === 'paused' ? rec : null;
      },
      { timeoutMs: 40000, label: 'fork paused' },
    );
    const pausedRunEnd = ofType(childEvents(ws, forkId), 'run.ended').at(-1);
    assert.equal(pausedRunEnd.data.status, 'cancelled');
    assert.equal(pausedRunEnd.data.reason, 'fork.paused');
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'paused');
    // pause 不自动恢复
    forkReconcile(ws, env, cfg);
    assert.equal(ofType(parentEvents(ws), 'fork.resumed').length, 0);
    // 显式 resume
    const rr = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--reason', 'resume_after_pause', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(rr.status, 0, rr.stderr + rr.stdout);
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const rec = getForkRecord(parentEvents(ws), forkId);
        return rec.state === 'completed' ? rec : null;
      },
      { timeoutMs: 120000, label: 'resumed completed' },
    );
    const pEvents = parentEvents(ws);
    const resumed = ofType(pEvents, 'fork.resumed').at(-1);
    assert.equal(resumed.data.forkId, forkId);
    assert.equal(resumed.data.reason, 'resume_after_pause');
    assert.equal(resumed.data.resumeCount, 1);
    const cEvents = childEvents(ws, forkId);
    assert.equal(ofType(cEvents, 'ledger.genesis').length, 1);
    assert.equal(ofType(cEvents, 'fork.seed').length, 1);
    assert.equal(ofType(cEvents, 'session.started').length, 1);
    const runs = ofType(cEvents, 'run.started');
    assert.equal(runs.length, 2);
    assert.equal(runs[1].data.resumed, true);
    assert.equal(runs[1].data.previousRunId, runs[0].runId);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 上限：第 3 个并发子被拒；孙可建到深度 2、再深被拒；0/负数预算用法错误 2', async () => {
  const { root, ws, home } = forkWorkspace('m1f-limits');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const f1 = createForkCli(ws, env, cfg, { mission: 'f1', args: ['--no-start', '--workspace-policy', 'new'] });
    const f2 = createForkCli(ws, env, cfg, { mission: 'f2', args: ['--no-start', '--workspace-policy', 'new'] });
    const r3 = runCli(['fork', 'create', '--workspace', ws, '--mission', 'f3', '--no-start', '--json', '--config', cfg], { ws, env, timeoutMs: 30000 });
    assert.equal(r3.status, 1, r3.stderr + r3.stdout);
    assert.match(r3.stderr, /fork_limit/);
    // 孙：在 f1 的子工作区（它是 fork 自身）创建 → depth 2
    const childWs1 = childWsOf(ws, f1.forkId);
    const g = createForkCli(childWs1, env, cfg, { mission: 'grandchild', args: ['--no-start', '--workspace-policy', 'new'] });
    const gCreated = ofType(parentEvents(childWs1), 'fork.created')[0];
    assert.equal(gCreated.data.depth, 2);
    assert.equal(gCreated.data.parentForkId, f1.forkId);
    assert.equal(gCreated.data.rootForkId, f1.forkId);
    assert.equal(gCreated.data.parent.depth, 1);
    // 孙的孙（深度 3）被拒
    const ggWs = childWsOf(childWs1, g.forkId);
    const gg = runCli(['fork', 'create', '--workspace', ggWs, '--mission', 'too-deep', '--no-start', '--json', '--config', cfg], { ws: ggWs, env, timeoutMs: 30000 });
    assert.equal(gg.status, 1, gg.stderr + gg.stdout);
    assert.match(gg.stderr, /fork|深度|limit/);
    // 预算 0/负数用法错误
    const z = runCli(['fork', 'create', '--workspace', ws, '--mission', 'x', '--budget-turns', '0', '--json', '--config', cfg], { ws, env, timeoutMs: 30000 });
    assert.equal(z.status, 2, `期望用法错误 2，实际 ${z.status}: ${z.stderr}`);
    const neg = runCli(['fork', 'create', '--workspace', ws, '--mission', 'x', '--budget-actions', '-1', '--json', '--config', cfg], { ws, env, timeoutMs: 30000 });
    assert.equal(neg.status, 2);
    // shared-ro 用法错误 2
    const ro = runCli(['fork', 'create', '--workspace', ws, '--mission', 'x', '--workspace-policy', 'shared-ro', '--json', '--config', cfg], { ws, env, timeoutMs: 30000 });
    assert.equal(ro.status, 2);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f unlimited 预算：--unlimited 写入 fork.created、status/list 显示 ∞；allowUnlimited=false 被拒', async () => {
  const { root, ws, home } = forkWorkspace('m1f-unlimited');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '无限预算', args: ['--no-start', '--workspace-policy', 'new', '--unlimited'] });
    const forkId = created.forkId;
    const forkCreated = ofType(parentEvents(ws), 'fork.created')[0];
    assert.equal(forkCreated.data.budget.mode, 'unlimited');
    assert.equal(forkCreated.data.timeoutMs, 86400000);
    const stHuman = runCli(['fork', 'status', forkId, '--workspace', ws, '--config', cfg], { ws, env, timeoutMs: 30000 });
    assert.equal(stHuman.status, 0, stHuman.stderr);
    assert.ok(stHuman.stdout.includes('∞'), stHuman.stdout);
    const listHuman = runCli(['fork', 'list', '--workspace', ws, '--config', cfg], { ws, env, timeoutMs: 30000 });
    assert.ok(listHuman.stdout.includes('∞'), listHuman.stdout);
    const stJson = JSON.parse(runCli(['fork', 'status', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 }).stdout);
    assert.equal(stJson.budget.mode, 'unlimited');
    // allowUnlimited=false
    const root2 = forkWorkspace('m1f-unlimited-off');
    const cfgOff = writeModelConfig(root2.root, server.port, { top: { fork: { allowUnlimited: false } } });
    const env2 = forkEnv(root2.home, server.port);
    const off = runCli(['fork', 'create', '--workspace', root2.ws, '--mission', 'x', '--unlimited', '--no-start', '--config', cfgOff, '--json'], { ws: root2.ws, env: env2, timeoutMs: 30000 });
    assert.equal(off.status, 2, off.stderr + off.stdout);
    removeTempDir(root2.root);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 基线对照：fork compare 只读给出可比指标；mission/budget 不一致时告警', async () => {
  const { root, ws, home } = forkWorkspace('m1f-compare');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { maxActiveChildrenPerParent: 3, maxChildrenPerParent: 5, maxTotalPerTree: 16 } } });
    const env = forkEnv(home, server.port);
    const base = createForkCli(ws, env, cfg, { mission: '同一任务', args: ['--no-start', '--baseline', '--workspace-policy', 'new', '--budget-turns', '7'] });
    const cand = createForkCli(ws, env, cfg, { mission: '同一任务', args: ['--no-start', '--workspace-policy', 'new', '--budget-turns', '7'] });
    const other = createForkCli(ws, env, cfg, { mission: '另一个任务', args: ['--no-start', '--workspace-policy', 'new', '--budget-turns', '9'] });
    const before = fs.statSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl')).size;
    const r = runCli(['fork', 'compare', base.forkId, cand.forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const cmp = JSON.parse(r.stdout);
    assert.equal(cmp.warnings.length, 0);
    assert.equal(cmp.a.status, 'created');
    for (const k of ['turns', 'actions', 'tokens', 'wallClockMs', 'verificationPassed', 'verificationRejected', 'childRunStatus']) {
      assert.ok(k in cmp.a && k in cmp.b, `compare 缺少指标 ${k}`);
    }
    const r2 = runCli(['fork', 'compare', base.forkId, other.forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(r2.status, 0);
    const cmp2 = JSON.parse(r2.stdout);
    assert.ok(cmp2.warnings.some((w) => w.includes('mission')));
    assert.ok(cmp2.warnings.some((w) => w.includes('budget')));
    assert.equal(fs.statSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl')).size, before);
    // compare 不存在的 fork 退出 1
    const bad = runCli(['fork', 'compare', base.forkId, 'frk-00000000-00000000', '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(bad.status, 1);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});
