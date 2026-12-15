// M1f：stable 工具 merge propose → 父 fork_merge intent → plan → 父 oracle 重验 → change.adopted/tool.lifecycle → merge.adopted。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger, sha256Tag } from '../src/kernel/ledger.mjs';
import { createSnapshot } from '../src/kernel/tools.mjs';
import { getForkRecord } from '../src/kernel/fork.mjs';
import { createToolVersion, oracleConfig, writeOracleSuite, jsonqSource } from './m1a-helpers.mjs';
import {
  forkWorkspace,
  writeModelConfig,
  forkEnv,
  forkDirOf,
  parentEvents,
  ofType,
  childWsOf,
  waitFor,
  forkReconcile,
  createForkCli,
  startServer,
  finalOpenAI,
  sendJsonAsSse,
  runCli,
  removeTempDir,
  readJson,
} from './m1f-fork-helpers.mjs';

test('M1f 工具合并：子 stable 工具经父 oracle 重验后 change.adopted(originFork)/tool.lifecycle → merge.adopted', async () => {
  const { root, ws, home } = forkWorkspace('m1f-merge-tool');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const suiteDir = path.join(root, 'suite');
    writeOracleSuite(suiteDir, { tool: 'jsonq', tasks: [{ id: 't1', args: ['[1,2,3]'], expectExit: 0, expectStdout: '3' }], negatives: 1 });
    const oracle = oracleConfig('suite-jsonq', suiteDir);
    const cfg = writeModelConfig(root, server.port, { top: { m1a: { schema: 'rsi.m1a.config/1', eval: { oracles: [oracle] } } } });
    const env = forkEnv(home, server.port);
    const created = createForkCli(ws, env, cfg, { mission: '工具候选', args: ['--workspace-policy', 'new'] });
    const forkId = created.forkId;
    await waitFor(
      () => {
        forkReconcile(ws, env, cfg);
        const rec = getForkRecord(parentEvents(ws), forkId);
        return rec.state === 'completed' ? rec : null;
      },
      { timeoutMs: 30000, label: 'fork completed' },
    );
    // 父 fork.completed 后子进程可能还在写最后的 checkpoint；测试要直写子账本，先等它退出。
    const rt = readJson(path.join(forkDirOf(ws, forkId), 'runtime.json'));
    if (rt && Number.isInteger(rt.pid) && rt.pid > 0) {
      await waitFor(
        () => {
          try {
            process.kill(rt.pid, 0);
            return null;
          } catch {
            return true;
          }
        },
        { timeoutMs: 30000, label: 'child exited' },
      );
    }
    // 在子工作区构造 stable 工具（staging → snapshot → 子账本验证/采纳/lifecycle）
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const cp = ci.ledgerPrefix;
    const name = 'jsonq';
    const version = '1.0.0';
    const intentId = `int-${cp}-aaaaaaaa`;
    const changeId = `chg-${cp}-bbbbbbbb`;
    const verificationId = `ver-${cp}-cccccccc`;
    const evidenceId = `ev-${cp}-dddddddd`;
    createToolVersion(childWs, { name, version, intentId, source: jsonqSource(), description: 'count JSON array elements' });
    const snap = createSnapshot({ ws: childWs, name, version, ledgerPrefix: cp });
    assert.equal(snap.ok, true, JSON.stringify(snap));
    const l = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      const now = new Date().toISOString();
      l.append(
        {
          type: 'verification.plan',
          actor: { kind: 'kernel', id: 'main' },
          data: { verificationId, changeId, requestId: null, intentId, target: { kind: 'tool', name }, variable: `tool:${name}`, baseline: null, mode: 'oracle', oracle: { suiteId: 'suite-jsonq' }, criteria: {}, limits: {}, createdAt: now },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'change.proposed',
          actor: { kind: 'kernel', id: 'main' },
          data: {
            changeId,
            verificationId,
            requestId: null,
            intentId,
            kind: 'tool',
            target: { kind: 'tool', name, version },
            variable: `tool:${name}`,
            stagingPath: `.rsi/staging/tools/${name}/${version}`,
            layer: 'workspace',
            candidate: { manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, snapshotSha256: snap.snapshotSha256, fileCount: snap.fileCount, modes: [], modeBinding: '' },
          },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'verification.run',
          actor: { kind: 'kernel', id: 'main' },
          data: { verificationId, changeId, intentId, requestId: null, aggregate: { valid: true }, candidateResult: { passed: 1, total: 1 } },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'evidence.recorded',
          actor: { kind: 'kernel', id: 'main' },
          data: { evidenceId, actionId: null, kind: 'verification', verificationId, label: 'verification of jsonq', sha256: sha256Tag('oracle-result'), bytes: 13 },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'verification.verdict',
          actor: { kind: 'kernel', id: 'main' },
          data: { verificationId, changeId, verdict: 'met', matched: [], unmatched: [], evidenceIds: [evidenceId], createdAt: now },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'change.adopted',
          actor: { kind: 'kernel', id: 'main' },
          data: { changeId, verificationId, intentId, requestId: null, tool: name, version, stage: 'trial', mode: 'oracle', oracleMet: true, evidenceIds: [evidenceId] },
        },
        { fsync: true },
      );
      l.append(
        { type: 'tool.lifecycle', actor: { kind: 'kernel', id: 'main' }, data: { tool: name, version, from: 'candidate', to: 'trial', reason: 'verification_met', layer: 'workspace', changeId, verificationId, manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, modes: [], modeBinding: '' } },
        { fsync: true },
      );
      l.append(
        { type: 'tool.lifecycle', actor: { kind: 'kernel', id: 'main' }, data: { tool: name, version, from: 'trial', to: 'stable', reason: 'oracle_met', layer: 'workspace', changeId, verificationId, manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, modes: [], modeBinding: '' } },
        { fsync: true },
      );
    } finally {
      l.close();
    }
    const r = runCli(['fork', 'merge', 'propose', forkId, '--target', `tool:${name}@${version}`, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 120000 });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const pEvents = parentEvents(ws);
    const proposed = ofType(pEvents, 'merge.proposed').at(-1);
    assert.equal(proposed.data.target.id, `${name}@${version}`);
    assert.ok(proposed.data.evidenceRefs.some((x) => x.ledger === 'fork'));
    assert.ok(proposed.data.verificationRefs.some((x) => x.ledger === 'fork'));
    const intent = ofType(pEvents, 'intent.created').at(-1);
    assert.equal(intent.data.trigger.type, 'fork_merge');
    assert.deepEqual(intent.data.trigger.refs, [proposed.data.mergeId]);
    const plan = ofType(pEvents, 'verification.plan').at(-1);
    assert.equal(plan.data.oracle.suiteId, 'suite-jsonq');
    assert.equal(plan.data.originFork.forkId, forkId);
    const adopted = ofType(pEvents, 'change.adopted').at(-1);
    assert.equal(adopted.data.tool, name);
    assert.equal(adopted.data.oracleMet, true);
    assert.equal(adopted.data.originFork.forkId, forkId);
    assert.equal(adopted.data.originFork.mergeId, proposed.data.mergeId);
    const lifecycle = ofType(pEvents, 'tool.lifecycle').filter((e) => e.data.tool === name && e.data.version === version);
    assert.ok(lifecycle.length >= 1);
    assert.equal(lifecycle.at(-1).data.originFork.forkId, forkId);
    const verdict = ofType(pEvents, 'verification.verdict').at(-1);
    assert.equal(verdict.data.verdict, 'met');
    const mergAdopted = ofType(pEvents, 'merge.adopted').at(-1);
    assert.equal(mergAdopted.data.forkId, forkId);
    assert.ok(mergAdopted.data.adoptedRefs.some((x) => x.id === adopted.id));
    assert.equal(mergAdopted.data.decidedBy, 'kernel');
    // 父版本目录存在且通过 verify
    const pvd = path.join(ws, '.rsi', 'tools', name, 'versions', version, 'manifest.json');
    assert.ok(fs.existsSync(pvd));
    const verifyCli = runCli(['verify', '--workspace', ws], { ws, env, timeoutMs: 30000 });
    assert.equal(verifyCli.status, 0, verifyCli.stderr);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});
