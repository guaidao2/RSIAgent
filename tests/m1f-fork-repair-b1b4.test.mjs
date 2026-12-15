// M1f 评审返修：B1 --candidate、B3 无首 run 恢复、B4 归档重启、B5 PID 复用安全。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openLedger, inspectLedger, sha256Tag } from '../src/kernel/ledger.mjs';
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

test('B1 --candidate：staging 路径与 changeId 候选都复制成功；manifest/seed 不含父侧 abs；父 staging 后续修改不影响子', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b1-candidate');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    // 两个候选 staging 目录
    const stg1 = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.3.0');
    const stg2 = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.4.0');
    fs.mkdirSync(stg1, { recursive: true });
    fs.mkdirSync(stg2, { recursive: true });
    fs.writeFileSync(path.join(stg1, 'manifest.json'), JSON.stringify({ name: 'jsonq', version: '1.3.0', kind: 'tool', entry: 'run.mjs' }));
    fs.writeFileSync(path.join(stg1, 'run.mjs'), "console.log('1.3.0');\n");
    fs.writeFileSync(path.join(stg2, 'manifest.json'), JSON.stringify({ name: 'jsonq', version: '1.4.0', kind: 'tool', entry: 'run.mjs' }));
    fs.writeFileSync(path.join(stg2, 'run.mjs'), "console.log('1.4.0');\n");
    // changeId 候选：父账本 change.proposed + change.adopted 指向 stg2
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const pp = l.ledgerPrefix;
    const changeId = `chg-${pp}-aaaaaaaa`;
    const intentId = `int-${pp}-bbbbbbbb`;
    l.append({ type: 'intent.created', actor: { kind: 'agent', id: 'main' }, data: { intentId, requestId: null, title: 'cand', trigger: { type: 'human_hint', refs: [] }, state: 'open', createdAt: new Date().toISOString() } }, { fsync: true });
    l.append(
      {
        type: 'change.proposed',
        actor: { kind: 'kernel', id: 'main' },
        data: { changeId, verificationId: `ver-${pp}-cccccccc`, requestId: null, intentId, kind: 'tool', target: { kind: 'tool', name: 'jsonq', version: '1.4.0' }, stagingPath: '.rsi/staging/tools/jsonq/1.4.0', layer: 'workspace', candidate: {} },
      },
      { fsync: true },
    );
    l.append({ type: 'change.adopted', actor: { kind: 'kernel', id: 'main' }, data: { changeId, verificationId: `ver-${pp}-cccccccc`, intentId, requestId: null, tool: 'jsonq', version: '1.4.0', stage: 'trial', mode: 'trial', oracleMet: false, evidenceIds: [] } }, { fsync: true });
    l.close();
    const created = createForkCli(ws, env, cfg, { mission: '候选', args: ['--no-start', '--workspace-policy', 'new', '--candidate', '.rsi/staging/tools/jsonq/1.3.0', '--candidate', changeId] });
    const forkId = created.forkId;
    const forkCreated = ofType(parentEvents(ws), 'fork.created').at(-1);
    assert.equal(forkCreated.data.candidates.length, 2);
    for (const cand of forkCreated.data.candidates) {
      for (const f of cand.files) assert.equal('abs' in f, false, 'manifest 候选文件不得含父侧 abs');
      assert.ok(cand.path.startsWith('.rsi/fork/candidates/fcand-'));
    }
    const seedFile = readJson(path.join(childWsOf(ws, forkId), '.rsi', 'fork', 'seed.json'));
    assert.equal(seedFile.candidates.length, 2);
    for (const cand of seedFile.candidates) assert.equal('files' in cand, false);
    // 每个候选目录文件齐全且哈希匹配 manifest
    const childWs = childWsOf(ws, forkId);
    for (const cand of forkCreated.data.candidates) {
      const dir = path.join(childWs, ...cand.path.split('/'));
      for (const f of cand.files) {
        const abs = path.join(dir, ...f.path.split('/'));
        assert.equal(fs.existsSync(abs), true, `候选文件缺失：${f.path}`);
        assert.equal(sha256Tag(fs.readFileSync(abs)), f.sha256);
      }
    }
    // 父 staging 后续变化不影响子候选副本
    fs.writeFileSync(path.join(stg1, 'run.mjs'), "console.log('parent-changed');\n");
    fs.writeFileSync(path.join(stg2, 'run.mjs'), "console.log('parent-changed-2');\n");
    for (const cand of forkCreated.data.candidates) {
      const dir = path.join(childWs, ...cand.path.split('/'));
      for (const f of cand.files) {
        if (f.path !== 'run.mjs') continue;
        const abs = path.join(dir, ...f.path.split('/'));
        assert.equal(sha256Tag(fs.readFileSync(abs)), f.sha256, '子候选副本应保持创建时哈希');
      }
    }
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('B3 无首 run 的失败 fork：spawn/boot 失败后 resume 以首次启动重走（非 --continue）；不新建 genesis/seed/session', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b3-spawnfail');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('fresh done')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { recover: { auto: false } } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: 'spawn失败恢复', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    assert.equal(ofType(parentEvents(ws), 'fork.created').at(-1).data.start, false, '--no-start 应记录 start:false');
    // 模拟父崩溃前已写 fork.failed{phase:spawn}
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'fork.failed', actor: { kind: 'kernel', id: 'fork' }, data: { forkId, phase: 'spawn', recoverable: true, reason: 'simulated_spawn_failure' } }, { fsync: true });
    l.close();
    const r = runCli(['fork', 'resume', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    await waitFor(
      () => {
        const ce = childEvents(ws, forkId);
        return ce.some((e) => e.type === 'run.started') ? true : null;
      },
      { timeoutMs: 20000, label: 'fresh run started' },
    );
    const ce = childEvents(ws, forkId);
    assert.equal(ofType(ce, 'run.started').length, 1);
    assert.equal(ofType(ce, 'session.started').length, 1);
    assert.equal(ofType(ce, 'ledger.genesis').length, 1);
    assert.equal(ofType(ce, 'fork.seed').length, 1);
    const resumed = ofType(parentEvents(ws), 'fork.resumed').at(-1);
    assert.ok(resumed && resumed.data.freshStart === true);
    assert.equal(resumed.data.resumedFromRunId, null);
    // 后续 reconcile 补 fork.started 并完成
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const rec = getForkRecord(parentEvents(ws), forkId);
        return rec.state === 'completed' ? rec : null;
      },
      { timeoutMs: 30000, label: 'fresh run completed' },
    );
    assert.equal(ofType(parentEvents(ws), 'fork.started').length >= 1, true);
    assert.equal(ofType(childEvents(ws, forkId), 'fork.seed').length, 1);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('B4 归档终态：归档后 rsi run --workspace child 与 --fork-child 都拒绝启动，不新增 session/run', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b4-archive');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '归档拒绝', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const childWs = childWsOf(ws, forkId);
    const a = runCli(['fork', 'archive', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(a.status, 0, a.stderr + a.stdout);
    const before = childEvents(ws, forkId).length;
    const r1 = runCli(['run', '--workspace', childWs, '--config', cfg, '--goal', 'should-refuse'], { ws: childWs, env, timeoutMs: 60000 });
    assert.equal(r1.status, 1, r1.stderr + r1.stdout);
    assert.match(r1.stderr, /归档|FORK_START_REFUSED|拒绝启动/);
    const r2 = runCli(['run', '--workspace', childWs, '--config', cfg, '--fork-child', forkId, '--goal', 'should-refuse'], { ws: childWs, env, timeoutMs: 60000 });
    assert.equal(r2.status, 1, r2.stderr + r2.stdout);
    const afterEvents = childEvents(ws, forkId);
    assert.equal(ofType(afterEvents, 'session.started').length, 0);
    assert.equal(ofType(afterEvents, 'run.started').length, 0);
    void before;
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('B5 PID 复用安全：runtime.json 伪造指向健康进程的 pid/startId，cancel 不杀无关进程', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b5-pid');
  let server;
  let dummy = null;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    dummy.unref();
    await sleep(300);
    const dummyAlive = () => {
      try {
        process.kill(dummy.pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(dummyAlive(), true);
    const created = createForkCli(ws, env, cfg, { mission: 'pid复用', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const runtimeFile = path.join(forkDirOf(ws, forkId), 'runtime.json');
    fs.writeFileSync(runtimeFile, `${JSON.stringify({ forkId, pid: dummy.pid, startId: 'bogus:not-this-process', startedAt: new Date().toISOString() })}\n`);
    const r = runCli(['fork', 'cancel', forkId, '--workspace', ws, '--config', cfg, '--reason', 'pid_reuse', '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    await sleep(200);
    assert.equal(dummyAlive(), true, '身份不符的进程不得被 cancel 误杀');
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'cancelled');
  } finally {
    if (dummy) {
      try {
        process.kill(dummy.pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('B5 身份验证：runtime startId 与当前进程一致时才允许杀；不匹配时 killProcessTree 返回 skipped', async () => {
  const { processStartId, verifyForkProcess } = await import('../src/kernel/process-identity.mjs');
  const { killProcessTree } = await import('../src/kernel/fork.mjs');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  try {
    await waitFor(
      () => {
        const id = processStartId(child.pid);
        return id ? id : null;
      },
      { timeoutMs: 10000, label: 'process identity' },
    );
    const startId = processStartId(child.pid);
    const bad = verifyForkProcess({ pid: child.pid, startId: 'bogus:not-this-process' });
    assert.equal(bad.alive, true);
    assert.equal(bad.verified, false);
    const skipped = await killProcessTree(child.pid, { graceMs: 200, startId: 'bogus:not-this-process' });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.killed, false);
    let stillAlive = true;
    try {
      process.kill(child.pid, 0);
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, true);
    const good = verifyForkProcess({ pid: child.pid, startId });
    assert.equal(good.verified, true);
  } finally {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
});
