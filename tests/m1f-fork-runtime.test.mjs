// M1f：子进程运行/完成/观察、取消/归档、子守卫与父子隔离。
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
  forkStatus,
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

test('M1f 子运行/完成：独立子账本、fork.started/completed、fork.result 与证据 Ref 回父；父不继承子事件流', async () => {
  const { root, ws, home } = forkWorkspace('m1f-run');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('child finished')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '子任务', args: ['--workspace-policy', 'new', '--budget-turns', '5', '--budget-actions', '10'] });
    const forkId = created.forkId;
    assert.ok(Number.isInteger(created.pid) && created.pid > 0);
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const rec = getForkRecord(parentEvents(ws), forkId);
        return rec.state === 'completed' ? rec : null;
      },
      { timeoutMs: 30000, label: 'fork completed' },
    );
    const pEvents = parentEvents(ws);
    const types = pEvents.map((e) => e.type);
    assert.ok(types.includes('fork.created'));
    assert.ok(types.includes('fork.started'));
    assert.ok(types.includes('fork.completed'));
    const completed = ofType(pEvents, 'fork.completed').at(-1);
    assert.equal(completed.data.status, 'completed');
    assert.equal(completed.data.childRunStatus, 'idle');
    assert.equal(completed.data.childLedgerRef.ledger, 'fork');
    assert.equal(completed.data.childLedgerRef.forkId, forkId);
    assert.equal(completed.data.metrics.turns >= 1, true);
    assert.equal(completed.data.metrics.budgetMode, 'limited');
    assert.equal(typeof completed.data.resultSummary, 'string');
    assert.ok(Buffer.byteLength(completed.data.resultSummary, 'utf8') <= 2048);
    const cEvents = childEvents(ws, forkId);
    const typesC = cEvents.map((e) => e.type);
    assert.equal(ofType(cEvents, 'ledger.genesis').length, 1);
    assert.equal(ofType(cEvents, 'fork.seed').length, 1);
    assert.equal(ofType(cEvents, 'session.started').length, 1);
    const sess = ofType(cEvents, 'session.started')[0];
    assert.equal(sess.data.createdBy, 'fork');
    assert.equal(sess.data.originFork.forkId, forkId);
    assert.ok(sess.data.originFork.snapshotSha);
    assert.ok(ofType(cEvents, 'fork.result').length >= 1);
    assert.ok(ofType(cEvents, 'run.ended').length >= 1);
    assert.ok(typesC.indexOf('fork.result') < typesC.indexOf('run.ended'));
    const resultEv = ofType(cEvents, 'fork.result').at(-1);
    assert.equal(resultEv.data.status, 'idle');
    assert.equal(resultEv.data.usage.budgetMode, 'limited');
    assert.ok(Array.isArray(resultEv.data.artifacts));
    // 父不继承子对话/动作/证据事件
    assert.equal(ofType(pEvents, 'model.response').length, 0);
    assert.equal(ofType(pEvents, 'action.registered').length, 0);
    assert.equal(ofType(pEvents, 'evidence.recorded').length, 0);
    const createdSeq = pEvents.find((e) => e.type === 'fork.created' && e.data?.forkId === forkId).seq;
    const foreign = pEvents.slice(createdSeq + 1).filter((e) => !e.type.startsWith('fork.') && !(e.type === 'human.command' && String(e.data?.kind ?? '').startsWith('fork.')));
    assert.equal(foreign.length, 0);
    const st = forkStatus(ws, forkId, env, cfg);
    assert.equal(st.status, 'completed');
    assert.ok(st.usage.turns >= 1);
    const statusCli = runCli(['status', '--workspace', ws, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(statusCli.status, 0, statusCli.stderr);
    const stJson = JSON.parse(statusCli.stdout);
    assert.equal(stJson.forks.some((f) => f.forkId === forkId), true);
    assert.equal(stJson.forks.find((f) => f.forkId === forkId).status, 'completed');
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 取消/归档：cancel 停当前 run 保留分支；归档终态拒绝 resume', async () => {
  const { root, ws, home } = forkWorkspace('m1f-cancel');
  let server;
  const timers = [];
  try {
    server = await startServer((rec, res) => {
      const t = setTimeout(() => {
        try {
          sendJsonAsSse(res, finalOpenAI('late'));
        } catch {
          /* ignore */
        }
      }, 8000);
      timers.push(t);
    });
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '取消我', args: ['--workspace-policy', 'new', '--timeout-ms', '30000'] });
    const forkId = created.forkId;
    await waitFor(
      () => {
        const child = inspectLedger({ dir: path.join(childWsOf(ws, forkId), '.rsi') });
        return child.events.some((e) => e.type === 'run.started') ? true : null;
      },
      { timeoutMs: 15000, label: 'child run started' },
    );
    const r = runCli(['fork', 'cancel', forkId, '--workspace', ws, '--config', cfg, '--reason', 'test_cancel', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const rec = getForkRecord(parentEvents(ws), forkId);
    assert.equal(rec.state, 'cancelled');
    const cancelled = ofType(parentEvents(ws), 'fork.cancelled').at(-1);
    assert.equal(cancelled.data.forkId, forkId);
    assert.equal(cancelled.data.reason, 'test_cancel');
    assert.ok(fs.existsSync(path.join(childWsOf(ws, forkId), '.rsi', 'ledger', 'events-000001.jsonl')));
    assert.ok(fs.existsSync(path.join(forkDirOf(ws, forkId), 'snapshot', 'manifest.json')));
    const a = runCli(['fork', 'archive', forkId, '--workspace', ws, '--config', cfg, '--reason', 'test_archive', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(a.status, 0, a.stderr);
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'archived');
    assert.ok(fs.existsSync(path.join(childWsOf(ws, forkId), '.rsi', 'fork', 'archived.json')));
    const res = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /归档/);
    assert.equal(ofType(childEvents(ws, forkId), 'ledger.genesis').length, 1);
  } finally {
    for (const t of timers) clearTimeout(t);
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 子守卫：子内写命令 --workspace 指向父工作区退出 2，父账本保持不变', async () => {
  const { root, ws, home } = forkWorkspace('m1f-guard');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '隔离', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const childWs = childWsOf(ws, forkId);
    const childEnv = { ...env, RSI_FORK_ID: forkId, RSI_FORK_ROOT: childWs };
    const parentLedger = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
    const parentBefore = fs.readFileSync(parentLedger);
    const r = runCli(['fork', 'cancel', 'f1', '--workspace', ws, '--json'], { ws: childWs, env: childEnv, timeoutMs: 30000 });
    assert.equal(r.status, 2, `期望用法错误退出 2，实际 ${r.status}: ${r.stderr}`);
    assert.deepEqual(fs.readFileSync(parentLedger), parentBefore);
    const r2 = runCli(['fork', 'cancel', 'f1', '--workspace', childWs, '--json'], { ws: childWs, env: childEnv, timeoutMs: 30000 });
    assert.notEqual(r2.status, 2);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'requests')) || fs.readdirSync(path.join(ws, '.rsi', 'requests')).length === 0);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});
