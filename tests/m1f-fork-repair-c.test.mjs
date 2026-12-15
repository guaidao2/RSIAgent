// M1f 评审返修 C 系列：树总数配额、审计非默认 root/篡改、heartbeat 失联、子守卫 env、supervisor、merge veto 归档、TUI merge 投影。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { getForkRecord } from '../src/kernel/fork.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { submitHumanCommand } from '../src/kernel/requests.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { localConfig, makeTempDir, removeTempDir } from './helpers.mjs';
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
  removeTempDir as rmRoot,
} from './m1f-fork-helpers.mjs';

test('C2 树总配额：maxTotalPerTree 含根节点；达到后孙再 fork 被拒', async () => {
  const { root, ws, home } = forkWorkspace('m1f-c2-tree');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port, {
      top: { fork: { maxTotalPerTree: 4, maxDepth: 6, maxChildrenPerParent: 6, maxActiveChildrenPerParent: 6, recover: { auto: false } } },
    });
    const env = forkEnv(home, server.port);
    const f1 = createForkCli(ws, env, cfg, { mission: 'n1', args: ['--no-start', '--workspace-policy', 'new'] });
    const c1 = childWsOf(ws, f1.forkId);
    const f2 = createForkCli(c1, env, cfg, { mission: 'n2', args: ['--no-start', '--workspace-policy', 'new'] });
    const c2 = childWsOf(c1, f2.forkId);
    const f3 = createForkCli(c2, env, cfg, { mission: 'n3', args: ['--no-start', '--workspace-policy', 'new'] });
    const c3 = childWsOf(c2, f3.forkId);
    const f4 = runCli(['fork', 'create', '--workspace', c3, '--mission', 'n4', '--no-start', '--workspace-policy', 'new', '--config', cfg, '--json'], { ws: c3, env, timeoutMs: 30000 });
    assert.equal(f4.status, 1, f4.stderr + f4.stdout);
    assert.match(f4.stderr, /fork_limit|配额|allotment/);
    assert.equal(ofType(parentEvents(ws), 'fork.created').length, 1);
    assert.equal(ofType(parentEvents(c1), 'fork.created').length, 1);
    assert.equal(ofType(parentEvents(c2), 'fork.created').length, 1);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C11 supervisor：--supervisor parent|both|human 映射为 parent_agent|both|human', async () => {
  const { root, ws, home } = forkWorkspace('m1f-c11-supervisor');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { maxActiveChildrenPerParent: 10, maxChildrenPerParent: 10, maxTotalPerTree: 100 } } });
    const env = forkEnv(home, server.port);
    const p = createForkCli(ws, env, cfg, { mission: 'sp', args: ['--no-start', '--workspace-policy', 'new', '--supervisor', 'parent'] });
    const b = createForkCli(ws, env, cfg, { mission: 'sb', args: ['--no-start', '--workspace-policy', 'new', '--supervisor', 'both'] });
    const h = createForkCli(ws, env, cfg, { mission: 'sh', args: ['--no-start', '--workspace-policy', 'new', '--supervisor', 'human'] });
    const evs = ofType(parentEvents(ws), 'fork.created');
    const sup = (id) => evs.find((e) => e.data.forkId === id).data.supervisor.type;
    assert.equal(sup(p.forkId), 'parent_agent');
    assert.equal(sup(b.forkId), 'both');
    assert.equal(sup(h.forkId), 'human');
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C10 子守卫：子 env 带 RSI_FORK_ID/RSI_FORK_ROOT，无 --workspace 但 RSI_WORKSPACE 指向父 → 退出 2，不写父账本', async () => {
  const { root, ws, home } = forkWorkspace('m1f-c10-guard');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: 'guard', args: ['--no-start', '--workspace-policy', 'new'] });
    const childWs = childWsOf(ws, created.forkId);
    const childEnv = { ...env, RSI_FORK_ID: created.forkId, RSI_FORK_ROOT: childWs, RSI_WORKSPACE: ws };
    const g = runCli(['fork', 'create', '--config', cfg, '--mission', 'sneaky', '--no-start', '--workspace-policy', 'new', '--json'], { ws: childWs, env: childEnv, timeoutMs: 30000 });
    assert.equal(g.status, 2, g.stderr + g.stdout);
    assert.match(g.stderr, /子分支只能在子工作区内操作/);
    assert.deepEqual(
      ofType(parentEvents(ws), 'fork.created').map((e) => e.data.mission),
      ['guard'],
    );
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C4 审计：非默认 fork.root 可找到子账本；seed/workspace 快照被篡改时审计失败', async () => {
  const { root, ws, home } = forkWorkspace('m1f-c4-audit');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { root: 'custom-forks' } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: 'audit', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const forkDir = path.join(ws, 'custom-forks', forkId);
    assert.ok(fs.existsSync(path.join(forkDir, 'workspace', '.rsi', 'ledger', 'events-000001.jsonl')));
    const ok = runCli(['audit', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    const aj = JSON.parse(ok.stdout);
    assert.ok(aj.events.some((e) => e.type === 'fork.created'));
    assert.ok(aj.events.some((e) => e.ledger === 'fork' && e.type === 'fork.seed'));
    // 篡改 seed.json → 审计失败
    const seedPath = path.join(forkDir, 'workspace', '.rsi', 'fork', 'seed.json');
    const seed = readJson(seedPath);
    seed.mission = 'tampered';
    fs.writeFileSync(seedPath, `${JSON.stringify(seed)}\n`);
    const bad = runCli(['audit', forkId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(bad.status, 1, bad.stderr + bad.stdout);
    assert.match(bad.stderr, /seed|快照|校验失败/);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C9 heartbeat 失联：pid 已死且 status.updatedAt 超 heartbeatTimeoutMs → timeout；pid 存活时不杀', async () => {
  const { root, ws, home } = forkWorkspace('m1f-c9-heartbeat');
  let server;
  try {
    server = await startServer(() => {});
    const cfg = writeModelConfig(root, server.port, { top: { fork: { recover: { auto: false }, heartbeatTimeoutMs: 1000 } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '心跳', args: ['--workspace-policy', 'new', '--timeout-ms', '60000'] });
    const forkId = created.forkId;
    await waitFor(
      () => (childEvents(ws, forkId).some((e) => e.type === 'run.started') ? true : null),
      { timeoutMs: 20000, label: 'run started' },
    );
    const rt = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    process.kill(rt.pid, 'SIGKILL');
    await waitFor(() => {
      try {
        process.kill(rt.pid, 0);
        return null;
      } catch {
        return true;
      }
    }, { timeoutMs: 10000, label: 'child dead' });
    const statusFile = path.join(childWsOf(ws, forkId), '.rsi', 'fork', 'status.json');
    const st = readJson(statusFile) ?? {};
    st.updatedAt = '2000-01-01T00:00:00.000Z';
    fs.writeFileSync(statusFile, `${JSON.stringify(st)}\n`);
    const rec = forkReconcile(ws, env, cfg);
    assert.equal(rec.status, 0, rec.stderr + rec.stdout);
    const f = getForkRecord(parentEvents(ws), forkId);
    assert.equal(f.state, 'timeout');
    const completed = ofType(parentEvents(ws), 'fork.completed').at(-1);
    assert.equal(completed.data.status, 'timeout');
    assert.equal(completed.data.reason, 'fork_timeout');
    assert.equal(completed.data.recoverable, true);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C8 人类 veto 指向 merge：写 merge.rejected{decidedBy:"human"} 并按默认策略归档 fork', async () => {
  const root = makeTempDir('m1f-c8-veto');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  let server = null;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfgPath = writeModelConfig(root, server.port);
    const cfg = readJson(cfgPath);
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    const env = forkEnv(path.join(root, 'home'), server.port);
    fs.mkdirSync(path.join(root, 'home'), { recursive: true });
    const created = createForkCli(ws, env, cfgPath, { mission: 'veto merge', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const mergeId = `mrg-${l.ledgerPrefix}-bbbbbbbb`;
    l.append({ type: 'merge.proposed', actor: { kind: 'kernel', id: 'fork' }, data: { mergeId, forkId, childLedgerRef: null, snapshotSha: created.snapshotSha, target: { kind: 'experience', id: 'exp-x' }, artifact: {}, candidateRefs: [], verificationRefs: [], evidenceRefs: [], baselineForkId: null, comparison: null, reason: 'veto test', proposedBy: { kind: 'agent', id: 'main' }, status: 'open' } }, { fsync: true });
    l.close();
    const commandId = submitHumanCommand(ws, { kind: 'veto', payload: { target: { type: 'merge', id: mergeId }, reason: 'human_veto_merge' }, origin: 'ui', channel: 'ui', source: 'ui', confirmed: true });
    const bashPath = (await resolveBash({})).path;
    const runConfig = localConfig(ws, { bash: { path: bashPath } });
    const res = await runAgent({ workspace: ws, config: runConfig, model: createScriptedModel([{ text: 'done' }]), goal: 'veto merge' });
    assert.equal(res.status, 'idle', `status=${res.status} reason=${res.reason}`);
    const p = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
    const rej = ofType(p, 'merge.rejected').find((e) => e.data.mergeId === mergeId);
    assert.ok(rej, '应写 merge.rejected');
    assert.equal(rej.data.decidedBy, 'human');
    assert.equal(rej.data.reason, 'human_veto_merge');
    assert.equal(rej.data.commandId, commandId);
    assert.equal(getForkRecord(p, forkId).state, 'archived');
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C3 TUI 投影：merge.proposed/adopted/rejected 进入 merges 列表（open/adopted/rejected）', async () => {
  const { deriveFromEvents } = await import('../plugins/ui/tui/versions/1.0.0/views.mjs');
  const events = [
    { seq: 1, type: 'merge.proposed', data: { mergeId: 'mrg-1', forkId: 'frk-1', target: { kind: 'tool', id: 'jsonq@1.0.0' } } },
    { seq: 2, type: 'merge.adopted', data: { mergeId: 'mrg-2', forkId: 'frk-1', adoptedRefs: [{ id: 'x' }] } },
    { seq: 3, type: 'merge.proposed', data: { mergeId: 'mrg-2', forkId: 'frk-1', target: { kind: 'experience', id: 'exp-1' } } },
    { seq: 4, type: 'merge.rejected', data: { mergeId: 'mrg-3', forkId: 'frk-1', reason: 'evidence_invalid' } },
    { seq: 5, type: 'merge.proposed', data: { mergeId: 'mrg-3', forkId: 'frk-1', target: { kind: 'mode', id: 'm1' } } },
  ];
  const r = deriveFromEvents(events);
  assert.ok(Array.isArray(r.merges));
  const m1 = r.merges.find((m) => m.mergeId === 'mrg-1');
  assert.equal(m1.status, 'open');
  assert.equal(m1.target.id, 'jsonq@1.0.0');
  const m2 = r.merges.find((m) => m.mergeId === 'mrg-2');
  assert.equal(m2.status, 'adopted');
  const m3 = r.merges.find((m) => m.mergeId === 'mrg-3');
  assert.equal(m3.status, 'rejected');
  assert.equal(m3.reason, 'evidence_invalid');
});
