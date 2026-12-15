// M1f：merge propose（经验/模式）父侧正常采纳、originFork/外部证据 Ref、无证据拒绝并归档。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { modeDefinitionSha } from '../src/kernel/modes.mjs';
import { getForkRecord } from '../src/kernel/fork.mjs';
import {
  forkWorkspace,
  writeModelConfig,
  forkEnv,
  forkDirOf,
  parentEvents,
  ofType,
  childWsOf,
  childEvents,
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

async function makeCompletedFork(ws, env, cfg, mission) {
  const created = createForkCli(ws, env, cfg, { mission, args: ['--workspace-policy', 'new'] });
  await waitFor(
    () => {
      forkReconcile(ws, env, cfg);
      const rec = getForkRecord(parentEvents(ws), created.forkId);
      return rec.state === 'completed' ? rec : null;
    },
    { timeoutMs: 30000, label: 'fork completed' },
  );
  // 父侧 fork.completed 之后子进程可能还在收尾/刷新账本；测试要直接追加子账本，
  // 先等子 pid 真正退出，避免 Windows CI 上出现并发追加破坏哈希链。
  const rt = readJson(path.join(forkDirOf(ws, created.forkId), 'runtime.json'));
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
  return created.forkId;
}

test('M1f 合并经验/模式：父写 experience.recorded/mode.registered 带 originFork 与 fork 外部证据 Ref，再写 merge.adopted', async () => {
  const { root, ws, home } = forkWorkspace('m1f-merge');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const forkId = await makeCompletedFork(ws, env, cfg, '可合并产物');
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const prefix = ci.ledgerPrefix;
    const evId = `ev-${prefix}-aaaa0001`;
    const expId = `exp-${prefix}-bbbb0001`;
    const modeName = 'forkmode';
    const modeDef = { name: modeName, description: 'fork mode', extends: [], tags: ['fork'] };
    const modeId = `mod-${prefix}-cccc0001`;
    const l = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      l.append(
        {
          type: 'evidence.recorded',
          actor: { kind: 'agent', id: 'main' },
          data: { evidenceId: evId, actionId: null, kind: 'note', label: 'fork evidence', sha256: `sha256:${'a'.repeat(64)}`, bytes: 4 },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'experience.recorded',
          actor: { kind: 'agent', id: 'main' },
          data: {
            experienceId: expId,
            title: 'fork 经验',
            text: 'fork 里验证过的做法',
            kind: 'recipe',
            tags: ['fork'],
            evidenceIds: [evId],
            inject: 'normal',
            createdAt: new Date().toISOString(),
          },
        },
        { fsync: true },
      );
      l.append(
        {
          type: 'mode.registered',
          actor: { kind: 'kernel', id: 'main' },
          data: {
            modeId,
            name: modeName,
            description: modeDef.description,
            layer: 'workspace',
            extends: [],
            tags: modeDef.tags,
            definitionSha256: modeDefinitionSha(modeDef),
            evidenceIds: [evId],
            createdAt: new Date().toISOString(),
          },
        },
        { fsync: true },
      );
    } finally {
      l.close();
    }
    const before = parentEvents(ws);
    assert.equal(ofType(before, 'experience.recorded').length, 0);
    // 经验合并
    const r1 = runCli(['fork', 'merge', 'propose', forkId, '--target', `experience:${expId}`, '--workspace', ws, '--config', cfg, '--reason', '经验回流', '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r1.status, 0, r1.stderr + r1.stdout);
    let pEvents = parentEvents(ws);
    const proposed = ofType(pEvents, 'merge.proposed').at(-1);
    assert.equal(proposed.data.forkId, forkId);
    assert.equal(proposed.data.snapshotSha, ofType(pEvents, 'fork.created')[0].data.snapshotSha);
    assert.equal(proposed.data.childLedgerRef.ledger, 'fork');
    assert.ok(proposed.data.evidenceRefs.some((r) => r.ledger === 'fork' && r.forkId === forkId));
    const expRec = ofType(pEvents, 'experience.recorded').at(-1);
    assert.equal(expRec.data.origin.type, 'fork');
    assert.equal(expRec.data.origin.forkId, forkId);
    assert.equal(expRec.data.origin.sourceLedgerId, ci.ledgerId);
    assert.equal(expRec.data.evidenceScope, 'external');
    assert.equal(expRec.data.evidenceIds[0].ledger, 'fork');
    assert.ok(expRec.data.evidenceIds[0].forkId === forkId);
    assert.equal(expRec.data.originFork.forkId, forkId);
    const adopted1 = ofType(pEvents, 'merge.adopted').at(-1);
    assert.equal(adopted1.data.mergeId, proposed.data.mergeId);
    assert.equal(adopted1.data.forkId, forkId);
    assert.ok(adopted1.data.adoptedRefs.some((r) => r.id === expRec.id));
    assert.equal(adopted1.data.decidedBy, 'kernel');
    // 模式合并
    const r2 = runCli(['fork', 'merge', 'propose', forkId, '--target', `mode:${modeName}`, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    pEvents = parentEvents(ws);
    const modeReg = ofType(pEvents, 'mode.registered').at(-1);
    assert.equal(modeReg.data.name, modeName);
    assert.equal(modeReg.data.originFork.forkId, forkId);
    assert.equal(modeReg.data.evidenceIds[0].ledger, 'fork');
    const adopted2 = ofType(pEvents, 'merge.adopted').at(-1);
    assert.equal(adopted2.data.forkId, forkId);
    assert.ok(adopted2.data.adoptedRefs.some((r) => r.id === modeReg.id));
    // 同一模块已注册且定义相同 → 幂等 adopted，不重复 mode.registered
    const regCount = ofType(parentEvents(ws), 'mode.registered').length;
    const r2b = runCli(['fork', 'merge', 'propose', forkId, '--target', `mode:${modeName}`, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r2b.status, 0, r2b.stderr + r2b.stdout);
    assert.equal(ofType(parentEvents(ws), 'mode.registered').length, regCount);
    assert.equal(ofType(parentEvents(ws), 'merge.adopted').at(-1).data.reason, 'already_registered');
    // merge list 只读
    const ml = runCli(['fork', 'merge', 'list', '--fork', forkId, '--workspace', ws, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(ml.status, 0, ml.stderr);
    const mlJson = JSON.parse(ml.stdout);
    assert.ok(mlJson.merges.length >= 2);
    // 审计链：forkId 串起父 fork.*、子证据、merge.*、父 adopted
    const audit = runCli(['audit', forkId, '--workspace', ws, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(audit.status, 0, audit.stderr);
    const auditJson = JSON.parse(audit.stdout);
    const types = auditJson.events.map((e) => e.type);
    assert.ok(types.includes('fork.created'));
    assert.ok(types.includes('fork.completed'));
    assert.ok(types.includes('merge.proposed'));
    assert.ok(types.includes('merge.adopted'));
    assert.ok(types.includes('experience.recorded'));
    assert.ok(types.includes('evidence.recorded'));
    assert.ok(auditJson.events.some((e) => e.ledger === 'fork'));
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 合并拒绝：无有效证据的经验 merge → merge.rejected{evidence_invalid} 并归档 fork，后续不可再 propose', async () => {
  const { root, ws, home } = forkWorkspace('m1f-merge-reject');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const forkId = await makeCompletedFork(ws, env, cfg, '无证据产物');
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const expId = `exp-${ci.ledgerPrefix}-dddd0001`;
    const l = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      l.append(
        {
          type: 'experience.recorded',
          actor: { kind: 'agent', id: 'main' },
          data: { experienceId: expId, title: '无证据经验', text: '空口无凭', kind: 'recipe', tags: [], evidenceIds: [], inject: 'normal', createdAt: new Date().toISOString() },
        },
        { fsync: true },
      );
    } finally {
      l.close();
    }
    const r = runCli(['fork', 'merge', 'propose', forkId, '--target', `experience:${expId}`, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    const pEvents = parentEvents(ws);
    const rej = ofType(pEvents, 'merge.rejected').at(-1);
    assert.equal(rej.data.reason, 'evidence_invalid');
    assert.equal(ofType(pEvents, 'merge.adopted').length, 0);
    assert.equal(ofType(pEvents, 'experience.recorded').length, 0);
    assert.equal(getForkRecord(pEvents, forkId).state, 'archived');
    const r2 = runCli(['fork', 'merge', 'propose', forkId, '--target', `experience:${expId}`, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r2.status, 1);
    assert.match(r2.stderr, /归档/);
    assert.equal(ofType(parentEvents(ws), 'merge.adopted').length, 0);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C7/C5 合并校验：mode.definitionSha256 与定义内容不符 → artifact_hash_mismatch；--ref 无法解析 → evidence_invalid', async () => {
  const { root, ws, home } = forkWorkspace('m1f-merge-validate');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const forkId = await makeCompletedFork(ws, env, cfg, '校验产物');
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const cp = ci.ledgerPrefix;
    const evId = `ev-${cp}-eeee0001`;
    const expId = `exp-${cp}-ffff0001`;
    const modeBad = 'badmode';
    const l = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      l.append({ type: 'evidence.recorded', actor: { kind: 'agent', id: 'main' }, data: { evidenceId: evId, actionId: null, kind: 'note', label: 'e', sha256: `sha256:${'b'.repeat(64)}`, bytes: 1 } }, { fsync: true });
      l.append({ type: 'experience.recorded', actor: { kind: 'agent', id: 'main' }, data: { experienceId: expId, title: 'ref check', text: 'text', kind: 'recipe', tags: [], evidenceIds: [evId], inject: 'normal', createdAt: new Date().toISOString() } }, { fsync: true });
      l.append(
        {
          type: 'mode.registered',
          actor: { kind: 'kernel', id: 'main' },
          data: { modeId: `mod-${cp}-aaaa0001`, name: modeBad, description: 'x', layer: 'workspace', extends: [], tags: [], definitionSha256: `sha256:${'f'.repeat(64)}`, evidenceIds: [evId], createdAt: new Date().toISOString() },
        },
        { fsync: true },
      );
    } finally {
      l.close();
    }
    const r1 = runCli(['fork', 'merge', 'propose', forkId, '--target', `mode:${modeBad}`, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r1.status, 1, r1.stderr + r1.stdout);
    assert.ok(ofType(parentEvents(ws), 'merge.rejected').some((e) => e.data.reason === 'artifact_hash_mismatch'));
    assert.equal(ofType(parentEvents(ws), 'mode.registered').length, 0);
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'archived', '默认 reject 后归档');
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('C5 --ref 解析：无法在子账本解析的 ref 使 merge 直接拒绝且不采纳', async () => {
  const { root, ws, home } = forkWorkspace('m1f-merge-ref');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port, { top: { fork: { merge: { archiveOnReject: false } } } });
    const env = forkEnv(home, server.port);
    const forkId = await makeCompletedFork(ws, env, cfg, 'ref产物');
    const childWs = childWsOf(ws, forkId);
    const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
    const cp = ci.ledgerPrefix;
    const evId = `ev-${cp}-11110001`;
    const expId = `exp-${cp}-22220001`;
    const l = await openLedger({ dir: path.join(childWs, '.rsi'), workspace: childWs, kind: 'fork' });
    try {
      l.append({ type: 'evidence.recorded', actor: { kind: 'agent', id: 'main' }, data: { evidenceId: evId, actionId: null, kind: 'note', label: 'e', sha256: `sha256:${'c'.repeat(64)}`, bytes: 1 } }, { fsync: true });
      l.append({ type: 'experience.recorded', actor: { kind: 'agent', id: 'main' }, data: { experienceId: expId, title: 'ref ok', text: 'text', kind: 'recipe', tags: [], evidenceIds: [evId], inject: 'normal', createdAt: new Date().toISOString() } }, { fsync: true });
    } finally {
      l.close();
    }
    const r = runCli(['fork', 'merge', 'propose', forkId, '--target', `experience:${expId}`, '--ref', 'ev-does-not-exist', '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.ok(ofType(parentEvents(ws), 'merge.rejected').some((e) => e.data.reason === 'evidence_invalid'));
    assert.equal(ofType(parentEvents(ws), 'experience.recorded').length, 0);
    // 传入可解析的 --ref 时正常采纳，并把该 Ref 合入 merge.proposed.evidenceRefs
    const r2 = runCli(['fork', 'merge', 'propose', forkId, '--target', `experience:${expId}`, '--ref', evId, '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 60000 });
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    const prop = ofType(parentEvents(ws), 'merge.proposed').at(-1);
    assert.ok(prop.data.evidenceRefs.some((x) => x.id === evId || (x.ledger === 'fork' && x.forkId === forkId)));
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});
