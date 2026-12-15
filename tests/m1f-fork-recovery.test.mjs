// M1f：失败恢复（子崩溃/超时、同一 fork 恢复、不重放已执行工具、自动恢复一次、幂等）。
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
  sleep,
  removeTempDir,
} from './m1f-fork-helpers.mjs';

test('M1f 子崩溃恢复：reconcile 标 failed(recoverable) 并自动恢复一次；不重放已执行工具、不新建 genesis/seed/session', async () => {
  const { root, ws, home } = forkWorkspace('m1f-recover');
  let server;
  const held = [];
  try {
    let n = 0;
    let secondSeen = false;
    server = await startServer((rec, res) => {
      n += 1;
      if (n === 1) {
        sendJsonAsSse(
          res,
          openAIToolCall('c1', 'bash', {
            command: "printf 'x\\n' >> side-effect.txt",
            expect: { statement: '写入一次', assertions: [{ type: 'exit_eq', value: 0 }] },
          }),
        );
      } else if (n === 2) {
        secondSeen = true;
        held.push(res); // 挂起：让测试在模型调用中杀掉子进程
      } else {
        sendJsonAsSse(res, finalOpenAI('resumed and done'));
      }
    });
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '崩溃恢复', args: ['--workspace-policy', 'new'] });
    const forkId = created.forkId;
    await waitFor(
      () => {
        const c = childEvents(ws, forkId);
        return c.some((e) => e.type === 'action.executed') && c.some((e) => e.type === 'expectation.evaluated') ? true : null;
      },
      { timeoutMs: 20000, label: 'first action executed' },
    );
    const runtime = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    await waitFor(() => (secondSeen ? true : null), { timeoutMs: 10000, label: 'second model request in flight' });
    assert.ok(runtime && runtime.pid > 0);
    process.kill(runtime.pid, 'SIGKILL');
    await waitFor(
      () => {
        try {
          process.kill(runtime.pid, 0);
          return null;
        } catch {
          return true;
        }
      },
      { timeoutMs: 10000, label: 'child killed' },
    );
    const firstRunId = ofType(childEvents(ws, forkId), 'run.started')[0].runId;
    const sidePath = path.join(childWsOf(ws, forkId), 'side-effect.txt');
    assert.equal(fs.readFileSync(sidePath, 'utf8'), 'x\n');
    // reconcile 标 failed(recoverable) → 自动恢复 → resumed（重负载下 fork.resumed 可能由后续对账幂等补写）
    const r = forkReconcile(ws, env, cfg);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(
      ofType(parentEvents(ws), 'fork.completed').some((e) => e.data.status === 'failed' && e.data.recoverable === true),
      'reconcile 应标 failed(recoverable)',
    );
    // reconcile 自动恢复的默认等待窗口为 6s；并行全量/重负载下子进程可能来不及在窗口内写出 run.started。
    // 先等子账本真正出现恢复 run（此间不反复 reconcile，避免抢锁/抢 CPU），再对账补写 fork.resumed。
    await waitFor(
      () => (ofType(childEvents(ws, forkId), 'run.started').length >= 2 ? true : null),
      { timeoutMs: 90000, label: 'auto resumed run started' },
    );
    await waitFor(
      () => {
        const p = parentEvents(ws);
        if (ofType(p, 'fork.resumed').length === 0) forkReconcile(ws, env, cfg);
        return ofType(p, 'fork.resumed').length >= 1 ? true : null;
      },
      { timeoutMs: 90000, intervalMs: 500, label: 'auto resume recorded in parent' },
    );
    const pEvents = parentEvents(ws);
    assert.ok(ofType(pEvents, 'fork.completed').some((e) => e.data.status === 'failed' && e.data.recoverable === true));
    assert.ok(ofType(pEvents, 'fork.resumed').length >= 1);
    const resumed = ofType(pEvents, 'fork.resumed').at(-1);
    assert.equal(resumed.data.forkId, forkId);
    assert.equal(resumed.data.resumedFromRunId, firstRunId);
    assert.ok(resumed.data.resumedByRunId && resumed.data.resumedByRunId !== firstRunId);
    assert.ok(resumed.data.childLedgerRef.ledger === 'fork');
    assert.ok(resumed.data.resumeId.startsWith('res-'));
    assert.equal(resumed.data.resumeCount, 1);
    assert.equal(resumed.data.budget.mode, 'limited');
    // 等待恢复 run 完成
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const rec = getForkRecord(parentEvents(ws), forkId);
        return rec.state === 'completed' ? rec : null;
      },
      { timeoutMs: 60000, label: 'resumed run completed' },
    );
    // 不重放已执行工具：副作用只发生一次
    assert.equal(fs.readFileSync(sidePath, 'utf8'), 'x\n');
    const cEvents = childEvents(ws, forkId);
    assert.equal(ofType(cEvents, 'action.registered').length, 1);
    assert.equal(ofType(cEvents, 'ledger.genesis').length, 1);
    assert.equal(ofType(cEvents, 'fork.seed').length, 1);
    assert.equal(ofType(cEvents, 'session.started').length, 1);
    const runs = ofType(cEvents, 'run.started');
    assert.equal(runs.length, 2);
    assert.equal(resumed.data.resumedByRunId, runs[1].runId);
    assert.equal(runs[1].data.resumed, true);
    assert.equal(runs[1].data.previousRunId, firstRunId);
    // 恢复后 budget/seed/snapshot 不变
    const manifest = readJson(path.join(forkDirOf(ws, forkId), 'snapshot', 'manifest.json'));
    assert.equal(manifest.snapshotSha, created.snapshotSha);
    assert.equal(manifest.budget.mode, 'limited');
    const forkCreated = ofType(pEvents, 'fork.created')[0];
    assert.equal(forkCreated.data.snapshotSha, manifest.snapshotSha);
    assert.equal(ofType(childEvents(ws, forkId), 'fork.control').filter((e) => e.data.kind === 'archive').length, 0);
  } finally {
    for (const res of held) {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 子超时：父/协调器按 timeoutMs 杀子进程树并写 fork.completed{status:"timeout",recoverable:true}', async () => {
  const { root, ws, home } = forkWorkspace('m1f-timeout');
  let server;
  const held = [];
  try {
    server = await startServer((rec, res) => {
      held.push(res); // 永不响应
    });
    const cfg = writeModelConfig(root, server.port, { top: { fork: { recover: { auto: false } } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '超时', args: ['--workspace-policy', 'new', '--timeout-ms', '1200'] });
    const forkId = created.forkId;
    await waitFor(
      () => {
        const c = inspectLedger({ dir: path.join(childWsOf(ws, forkId), '.rsi') });
        return c.events.some((e) => e.type === 'run.started') ? true : null;
      },
      { timeoutMs: 15000, label: 'child run started' },
    );
    await sleep(1600);
    const r = forkReconcile(ws, env, cfg);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const rec = getForkRecord(parentEvents(ws), forkId);
    assert.equal(rec.state, 'timeout');
    const completed = ofType(parentEvents(ws), 'fork.completed').at(-1);
    assert.equal(completed.data.status, 'timeout');
    assert.equal(completed.data.recoverable, true);
    // 子进程树已清理：runtime pid 不存活
    const runtime = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    if (runtime?.pid) {
      assert.throws(() => process.kill(runtime.pid, 0));
    }
    // recover.auto=false：不自动恢复
    assert.equal(ofType(parentEvents(ws), 'fork.resumed').length, 0);
    // 显式 resume 仍可启动同一 fork（保留 forkId/seed/账本）
    const res = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--reason', 'explicit_after_timeout', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const resumedOk = ofType(parentEvents(ws), 'fork.resumed').length >= 1 || (readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'))?.pid ?? null);
    assert.ok(resumedOk);
    const ar = runCli(['fork', 'archive', forkId, '--workspace', ws, '--config', cfg, '--reason', 'cleanup', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(ar.status, 0, ar.stderr + ar.stdout);
  } finally {
    for (const res of held) {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
    if (server) await server.close();
    removeTempDir(root);
  }
});
