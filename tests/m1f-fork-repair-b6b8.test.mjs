// M1f 评审返修：B6 请求/merge 崩溃重放幂等、B7 未消费 control 优先于自动恢复、B8 open merge 收口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger, canonicalize, sha256Tag } from '../src/kernel/ledger.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { submitRequest } from '../src/kernel/requests.mjs';
import {
  getForkRecord,
  writeControlFile,
  listControlFiles,
} from '../src/kernel/fork.mjs';
import { makeTempDir, removeTempDir, localConfig } from './helpers.mjs';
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

test('B6 请求重放幂等：同一 fork.create 请求文件被二次消费只产生一个 fork.created；merge.propose 同理只采纳一次', async () => {
  const root = makeTempDir('m1f-b6-replay');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    const bashPath = (await resolveBash({})).path;
    const config = localConfig(ws, { bash: { path: bashPath } });
    const reqFileFor = (requestId) => path.join(ws, '.rsi', 'requests', `${requestId}.json`);
    const processedFileFor = (requestId) => path.join(ws, '.rsi', 'requests', 'processed', `${requestId}.json`);
    // 1) fork.create 请求
    const reqId = submitRequest(ws, { kind: 'fork.create', payload: { mission: 'replay-fork', start: false, workspacePolicy: 'new' }, origin: { agentId: 'main' } });
    await runAgent({ workspace: ws, config, model: createScriptedModel([{ text: 'p1' }]), goal: 'parent1' });
    assert.equal(ofType(inspectLedger({ dir: path.join(ws, '.rsi') }).events, 'fork.created').length, 1);
    assert.ok(fs.existsSync(processedFileFor(reqId)));
    // 模拟“fork.created 已写、请求文件尚未 move 就崩溃”：把同一请求文件放回队列
    fs.copyFileSync(processedFileFor(reqId), reqFileFor(reqId));
    await runAgent({ workspace: ws, config, model: createScriptedModel([{ text: 'p2' }]), goal: 'parent2' });
    const pEvents1 = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
    assert.equal(ofType(pEvents1, 'fork.created').length, 1, '重放不得再建第二个 fork');
    const forkCreated = ofType(pEvents1, 'fork.created')[0];
    assert.equal(forkCreated.data.requestId, reqId);
    const forkId = forkCreated.data.forkId;
    // 2) 让 fork 成为 completed（merge 前置），并向子账本写入带有效证据的经验
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'fork.completed', actor: { kind: 'kernel', id: 'fork' }, data: { forkId, status: 'completed', recoverable: false, resultSummary: 'x', metrics: { turns: 1, actions: 0, wallClockMs: 1, tokens: 0, verifications: 0, budgetMode: 'limited' }, evidenceRefs: [], claimRefs: [], verificationRefs: [] } }, { fsync: true });
    l.close();
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const cp = ci.ledgerPrefix;
    const expId = `exp-${cp}-aaaaaaaa`;
    const cl = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      cl.append({ type: 'evidence.recorded', actor: { kind: 'agent', id: 'main' }, data: { evidenceId: `ev-${cp}-bbbbbbbb`, actionId: null, kind: 'note', label: 'note', sha256: `sha256:${'a'.repeat(64)}`, bytes: 1 } }, { fsync: true });
      cl.append({ type: 'experience.recorded', actor: { kind: 'agent', id: 'main' }, data: { experienceId: expId, title: 'replay exp', text: 'once only', kind: 'recipe', tags: [], evidenceIds: [`ev-${cp}-bbbbbbbb`], inject: 'normal', createdAt: new Date().toISOString() } }, { fsync: true });
    } finally {
      cl.close();
    }
    const mergeReqId = submitRequest(ws, { kind: 'merge.propose', payload: { forkId, target: `experience:${expId}` }, origin: { agentId: 'main' } });
    await runAgent({ workspace: ws, config, model: createScriptedModel([{ text: 'p3' }]), goal: 'parent3' });
    const pEvents2 = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
    assert.equal(ofType(pEvents2, 'merge.adopted').length, 1);
    assert.equal(ofType(pEvents2, 'experience.recorded').length, 1);
    const mergeProp = ofType(pEvents2, 'merge.proposed').at(-1);
    assert.equal(mergeProp.data.requestId, mergeReqId);
    // 重放同一 merge.propose 请求
    fs.copyFileSync(processedFileFor(mergeReqId), reqFileFor(mergeReqId));
    await runAgent({ workspace: ws, config, model: createScriptedModel([{ text: 'p4' }]), goal: 'parent4' });
    const pEvents3 = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
    assert.equal(ofType(pEvents3, 'merge.adopted').length, 1, '重放不得重复 merge.adopted');
    assert.equal(ofType(pEvents3, 'experience.recorded').length, 1, '重放不得重复 experience.recorded');
    assert.equal(ofType(pEvents3, 'merge.proposed').length, 1, '重放不得重复 merge.proposed');
  } finally {
    removeTempDir(root);
  }
});

test('B7 未消费 control 优先于自动恢复：子死于 cancel/archive 控制之后，reconcile 不自动 spawn；按 archive>stop>pause 收敛', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b7-control');
  let server;
  try {
    server = await startServer(() => {});
    const cfg = writeModelConfig(root, server.port, { top: { fork: { recover: { auto: true, maxAutoResumes: 1 } } } });
    const env = forkEnv(home, server.port);
    const c1 = createForkCli(ws, env, cfg, { mission: '未消费stop', args: ['--workspace-policy', 'new', '--timeout-ms', '60000'] });
    const forkId1 = c1.forkId;
    await waitFor(
      () => (childEvents(ws, forkId1).some((e) => e.type === 'run.started') ? true : null),
      { timeoutMs: 20000, label: 'run1 started' },
    );
    const rt1 = readJson(path.join(forkDirOf(ws, forkId1), 'runtime.json'));
    process.kill(rt1.pid, 'SIGKILL');
    await waitFor(() => {
      try {
        process.kill(rt1.pid, 0);
        return null;
      } catch {
        return true;
      }
    }, { timeoutMs: 10000, label: 'run1 child dead' });
    // 父在子消费前崩溃：留下未消费 stop control
    writeControlFile(forkDirOf(ws, forkId1), { kind: 'stop', reason: 'unconsumed_stop', requestedBy: { kind: 'human', id: 'cli' } });
    const rec1 = forkReconcile(ws, env, cfg);
    assert.equal(rec1.status, 0, rec1.stderr + rec1.stdout);
    const p1 = parentEvents(ws);
    assert.equal(getForkRecord(p1, forkId1).state, 'cancelled');
    assert.ok(ofType(p1, 'fork.cancelled').some((e) => e.data.forkId === forkId1 && e.data.reason === 'unconsumed_stop'));
    assert.equal(ofType(p1, 'fork.resumed').filter((e) => e.data.forkId === forkId1).length, 0, '取消分支不得自动恢复');
    assert.equal(ofType(childEvents(ws, forkId1), 'run.started').length, 1);
    assert.equal(listControlFiles(forkDirOf(ws, forkId1)).length, 0, '已收敛 control 移入 processed');
    // 第二个 fork：同时留下 stop + archive 未消费 → archive 优先
    const c2 = createForkCli(ws, env, cfg, { mission: '未消费archive', args: ['--workspace-policy', 'new', '--timeout-ms', '60000'] });
    const forkId2 = c2.forkId;
    await waitFor(
      () => (childEvents(ws, forkId2).some((e) => e.type === 'run.started') ? true : null),
      { timeoutMs: 20000, label: 'run2 started' },
    );
    const rt2 = readJson(path.join(forkDirOf(ws, forkId2), 'runtime.json'));
    process.kill(rt2.pid, 'SIGKILL');
    await waitFor(() => {
      try {
        process.kill(rt2.pid, 0);
        return null;
      } catch {
        return true;
      }
    }, { timeoutMs: 10000, label: 'run2 child dead' });
    writeControlFile(forkDirOf(ws, forkId2), { kind: 'stop', reason: 'late_stop', requestedBy: { kind: 'human', id: 'cli' } });
    writeControlFile(forkDirOf(ws, forkId2), { kind: 'archive', reason: 'unconsumed_archive', requestedBy: { kind: 'human', id: 'cli' } });
    const rec2 = forkReconcile(ws, env, cfg);
    assert.equal(rec2.status, 0, rec2.stderr + rec2.stdout);
    const p2 = parentEvents(ws);
    assert.equal(getForkRecord(p2, forkId2).state, 'archived');
    assert.ok(ofType(p2, 'fork.archived').some((e) => e.data.forkId === forkId2));
    assert.equal(ofType(p2, 'fork.resumed').filter((e) => e.data.forkId === forkId2).length, 0);
    assert.equal(ofType(childEvents(ws, forkId2), 'run.started').length, 1);
  } finally {
    if (server) await server.close();
    rmRoot(root);
  }
});

test('B8 open merge 收口：merge.proposed 无终态时 reconcile 幂等补 merge.rejected 并归档，不重复', async () => {
  const { root, ws, home } = forkWorkspace('m1f-b8-merge');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { merge: { archiveOnReject: true } } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '悬挂merge', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const mergeId = `mrg-${l.ledgerPrefix}-aaaaaaaa`;
    l.append({ type: 'merge.proposed', actor: { kind: 'kernel', id: 'fork' }, data: { mergeId, forkId, childLedgerRef: null, snapshotSha: created.snapshotSha, target: { kind: 'tool', id: 'x@1' }, artifact: {}, candidateRefs: [], verificationRefs: [], evidenceRefs: [], baselineForkId: null, comparison: null, reason: 'simulated crash', proposedBy: { kind: 'agent', id: 'main' }, status: 'open' } }, { fsync: true });
    l.close();
    const rec = forkReconcile(ws, env, cfg);
    assert.equal(rec.status, 0, rec.stderr + rec.stdout);
    let p = parentEvents(ws);
    const rej = ofType(p, 'merge.rejected').filter((e) => e.data.mergeId === mergeId);
    assert.equal(rej.length, 1);
    assert.equal(rej[0].data.reason, 'merge_incomplete');
    assert.equal(getForkRecord(p, forkId).state, 'archived');
    assert.equal(ofType(p, 'fork.archived').filter((e) => e.data.mergeId === mergeId).length, 1);
    // 再 reconcile 一次不重复
    forkReconcile(ws, env, cfg);
    p = parentEvents(ws);
    assert.equal(ofType(p, 'merge.rejected').filter((e) => e.data.mergeId === mergeId).length, 1);
    assert.equal(ofType(p, 'fork.archived').filter((e) => e.data.mergeId === mergeId).length, 1);
  } finally {
    if (server) await server.close();
    rmRoot(root);
  }
});
