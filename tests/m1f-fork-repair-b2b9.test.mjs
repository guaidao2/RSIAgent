// M1f 评审返修：B2 resume 预算上限/持久化/allowUnlimited；B9 预算耗尽 recoverable=false 与显式预算覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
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
  sendJsonAsSse,
  runCli,
  sleep,
  removeTempDir,
} from './m1f-fork-helpers.mjs';

function killChild(ws, forkId) {
  const rt = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
  if (rt?.pid) {
    try {
      process.kill(rt.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

async function waitDead(pid) {
  await waitFor(
    () => {
      try {
        process.kill(pid, 0);
        return null;
      } catch {
        return true;
      }
    },
    { timeoutMs: 10000, label: 'child dead' },
  );
}

test('B2 resume 预算：超 maxBudget 被拒；显式覆盖持久化；第二次恢复不回落；超限/非法参数不启动子', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b2-budget');
  let server;
  try {
    server = await startServer(() => {});
    const cfg = writeModelConfig(root, server.port, { top: { fork: { recover: { auto: false } } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '预算恢复', args: ['--workspace-policy', 'new', '--timeout-ms', '60000'] });
    const forkId = created.forkId;
    await waitFor(
      () => {
        const ce = childEvents(ws, forkId);
        return ce.some((e) => e.type === 'run.started') ? true : null;
      },
      { timeoutMs: 120000, label: 'first run started' },
    );
    const rt1 = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    killChild(ws, forkId);
    await waitDead(rt1.pid);
    let rec = runCli(['fork', 'reconcile', '--all', '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(rec.status, 0, rec.stderr + rec.stdout);
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'failed');
    // 超硬上限：被拒且不产生新 run.started / fork.resumed
    const runsBefore = ofType(childEvents(ws, forkId), 'run.started').length;
    const over = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--budget-turns', '99999', '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(over.status, 1, over.stderr + over.stdout);
    assert.match(over.stderr, /fork_limit|maxBudget|硬上限/);
    assert.equal(ofType(childEvents(ws, forkId), 'run.started').length, runsBefore);
    assert.equal(ofType(parentEvents(ws), 'fork.resumed').length, 0);
    // 合法覆盖
    const r1 = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--budget-turns', '5', '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r1.status, 0, r1.stderr + r1.stdout);
    // resume 自身最多等 12s 让子写出 run.started；重负载下子可能更慢。先等子账本出现新 run，
    // 再对账补写 fork.resumed（避免在子启动期间反复 spawn reconcile 抢锁/抢 CPU）。
    await waitFor(
      () => (ofType(childEvents(ws, forkId), 'run.started').length >= 2 ? true : null),
      { timeoutMs: 120000, label: 'first explicit resume run started' },
    );
    await waitFor(
      () => {
        if (!ofType(parentEvents(ws), 'fork.resumed').length) forkReconcile(ws, env, cfg);
        return ofType(parentEvents(ws), 'fork.resumed').length >= 1 ? true : null;
      },
      { timeoutMs: 60000, intervalMs: 500, label: 'first explicit resume observed' },
    );
    let resumed = ofType(parentEvents(ws), 'fork.resumed').at(-1);
    assert.equal(resumed.data.budget.maxTurns, 5);
    let rs = ofType(childEvents(ws, forkId), 'run.started').at(-1);
    assert.equal(rs.data.budget.maxTurns, 5);
    // 第二次失败后再次恢复（不带预算参数）→ 保持 5，不回落 20
    await waitFor(
      () => (ofType(childEvents(ws, forkId), 'run.started').length >= 2 ? true : null),
      { timeoutMs: 40000, label: 'second run started' },
    );
    const rt2 = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    // 等新 runtime 写入（pid 可能变化）
    await waitFor(
      () => {
        const rt = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
        return rt?.pid && rt.pid !== rt1.pid ? rt : null;
      },
      { timeoutMs: 60000, label: 'new runtime pid' },
    );
    const rt2b = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    killChild(ws, forkId);
    await waitDead(rt2b.pid ?? rt2?.pid);
    rec = runCli(['fork', 'reconcile', '--all', '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(rec.status, 0, rec.stderr + rec.stdout);
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'failed');
    const r2 = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    await waitFor(
      () => (ofType(childEvents(ws, forkId), 'run.started').length >= 3 ? true : null),
      { timeoutMs: 120000, label: 'second explicit resume run started' },
    );
    await waitFor(
      () => {
        if (ofType(parentEvents(ws), 'fork.resumed').length < 2) forkReconcile(ws, env, cfg);
        return ofType(parentEvents(ws), 'fork.resumed').length >= 2 ? true : null;
      },
      { timeoutMs: 60000, intervalMs: 500, label: 'second explicit resume observed' },
    );
    const resumedAll = ofType(parentEvents(ws), 'fork.resumed');
    resumed = resumedAll.at(-1);
    assert.equal(resumedAll.length, 2);
    assert.equal(resumed.data.budget.maxTurns, 5, '第二次恢复不得回落到 fork.created 的 20');
    rs = ofType(childEvents(ws, forkId), 'run.started').at(-1);
    assert.equal(rs.data.budget.maxTurns, 5);
    const ar = runCli(['fork', 'archive', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(ar.status, 0, ar.stderr + ar.stdout);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('B2 allowUnlimited=false：resume --unlimited 被拒（退 2），不启动子', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b2-unlimited');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfgOn = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfgOn, { mission: '关闭无限', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const cfgOff = writeModelConfig(root, server.port, { top: { fork: { allowUnlimited: false } } });
    const r = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfgOff, '--unlimited', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.equal(ofType(childEvents(ws, forkId), 'run.started').length, 0);
    assert.equal(ofType(parentEvents(ws), 'fork.resumed').length, 0);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('B9 预算耗尽：fork.completed{status:"failed",recoverable:false}；无预算覆盖的 resume 被拒，带新覆盖可继续', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b9-budget');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('resumed with budget')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { recover: { auto: false } } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '预算耗尽', args: ['--no-start', '--workspace-policy', 'new', '--budget-turns', '1'] });
    const forkId = created.forkId;
    // 子账本模拟：已用 1 turn 后 run 失败（预算耗尽）
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const cp = ci.ledgerPrefix;
    const sessionId = `ses-${cp}-aaaaaaaa`;
    const runId = `run-${cp}-bbbbbbbb`;
    const l = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, sessionId, runId: null, data: { goal: '预算耗尽', createdBy: 'fork', channel: 'cli' } }, { fsync: true });
      l.append(
        {
          type: 'run.started',
          actor: { kind: 'kernel', id: 'main' },
          sessionId,
          runId,
          data: { goal: '预算耗尽', parentRunId: null, previousRunId: null, resumed: false, workspace: childWs, workspaceId: ci.workspaceId, platform: process.platform, nodeVersion: process.version, bashPath: 'bash', configSha: `sha256:${'1'.repeat(64)}`, promptSetSha: `sha256:${'2'.repeat(64)}`, model: 'test-model', budget: { mode: 'limited', maxTurns: 1, maxActions: 60, wallClockMs: 1800000, maxTokens: null }, activeModes: [] },
        },
        { fsync: true },
      );
      l.append({ type: 'turn.started', actor: { kind: 'kernel', id: 'main' }, sessionId, runId, data: { turn: 1 } }, { fsync: true });
      l.append({ type: 'run.ended', actor: { kind: 'kernel', id: 'main' }, sessionId, runId, data: { status: 'failed', reason: 'interrupted', activeWallMs: 10 } }, { fsync: true });
    } finally {
      l.close();
    }
    const rec = runCli(['fork', 'reconcile', '--all', '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(rec.status, 0, rec.stderr + rec.stdout);
    const completed = ofType(parentEvents(ws), 'fork.completed').at(-1);
    assert.equal(completed.data.status, 'failed');
    assert.equal(completed.data.recoverable, false);
    assert.equal(completed.data.reason, 'budget_exhausted');
    // 无覆盖 resume 被拒
    const no = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(no.status, 1, no.stderr + no.stdout);
    assert.match(no.stderr, /budget|预算/);
    assert.equal(ofType(parentEvents(ws), 'fork.resumed').length, 0);
    // 带新预算覆盖可继续
    const yes = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--budget-turns', '3', '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(yes.status, 0, yes.stderr + yes.stdout);
    const resumed = ofType(parentEvents(ws), 'fork.resumed').at(-1);
    assert.ok(resumed);
    assert.equal(resumed.data.budget.maxTurns, 3);
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const r = getForkRecord(parentEvents(ws), forkId);
        return r.state === 'completed' ? r : null;
      },
      { timeoutMs: 30000, label: 'resumed completed' },
    );
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});
