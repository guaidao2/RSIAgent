// M1a 验收 12/13（claim/experience 部分）：引用校验、unsupported/evidenced/stale 视图、experience 拒绝。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Tag, blobPathFor } from '../src/kernel/ledger.mjs';
import { projectClaims, projectExperiences } from '../src/kernel/claims.mjs';
import { eventsOf, ofType, makeTestEngine, makeWs, submitRequest, emitActionEvents } from './m1a-helpers.mjs';
import { makeTempDir, removeTempDir } from './helpers.mjs';

let root;
before(() => {
  root = makeTempDir('m1a-claims');
});
after(() => removeTempDir(root));

function addEvidence(ws, emit, ledger, content, { actionId = null, label = 'e' } = {}) {
  const buf = Buffer.from(content, 'utf8');
  const sha = sha256Tag(buf);
  const file = blobPathFor(ws, sha);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  const evidenceId = `ev-${ledger.ledgerPrefix}-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;
  emit('evidence.recorded', { evidenceId, actionId, kind: 'file', label, sha256: sha, bytes: buf.length, sourcePath: 'out/report.txt' }, { runId: actionId ? 'run-test' : null });
  return { evidenceId, sha, file };
}

test('claim 引用校验：有效 evidence/action 成功；无效 ID → claim_ref_invalid；空 cites → unsupported；删 blob 视图 stale 不改账', async () => {
  const ws = makeWs(root, 'claim-refs');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const actionId = `act-${ledger.ledgerPrefix}-11111111`;
  emitActionEvents(emit, { actionId, verdict: 'met' });
  const ev = addEvidence(ws, emit, ledger, 'hello evidence', { actionId });
  // 有效引用
  let id = submitRequest(ws, { kind: 'claim.record', payload: { text: '有证据的声明', confidence: 0.8, cites: { evidence: [ev.evidenceId], actions: [actionId] } }, origin: { actionId } });
  await engine.testHooks.consumeRequests();
  let evs = eventsOf(ws);
  let claim = ofType(evs, 'claim.recorded').find((e) => e.data.requestId === id);
  assert.ok(claim);
  assert.equal(claim.actor.kind, 'agent');
  assert.equal(claim.actor.id, 'main');
  assert.deepEqual(claim.data.cites, { actions: [actionId], evidence: [ev.evidenceId] });
  assert.equal(claim.data.confidence, 0.8);
  let view = projectClaims(eventsOf(ws), { ws });
  assert.equal(view.find((c) => c.claimId === claim.data.claimId).state, 'evidenced');

  // 空 cites
  id = submitRequest(ws, { kind: 'claim.record', payload: { text: '没有引用' }, origin: {} });
  await engine.testHooks.consumeRequests();
  claim = ofType(eventsOf(ws), 'claim.recorded').find((e) => e.data.requestId === id);
  assert.ok(claim);
  view = projectClaims(eventsOf(ws), { ws });
  assert.equal(view.find((c) => c.claimId === claim.data.claimId).state, 'unsupported');

  // 无效 evidenceId
  const badEv = `ev-${ledger.ledgerPrefix}-deadbeef`;
  id = submitRequest(ws, { kind: 'claim.record', payload: { text: 'x', cites: { evidence: [badEv] } }, origin: {} });
  await engine.testHooks.consumeRequests();
  let rej = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.requestId === id);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'claim_ref_invalid');
  // 无效 actionId
  id = submitRequest(ws, { kind: 'claim.record', payload: { text: 'x', cites: { actions: [`act-${ledger.ledgerPrefix}-deadbeef`] } }, origin: {} });
  await engine.testHooks.consumeRequests();
  rej = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.requestId === id);
  assert.equal(rej.data.reason, 'claim_ref_invalid');
  assert.equal(ofType(eventsOf(ws), 'claim.recorded').length, 2, '被拒的 claim 不落账');

  // 删除 blob：视图 stale，账本事件不变
  const before = eventsOf(ws).length;
  fs.unlinkSync(ev.file);
  view = projectClaims(eventsOf(ws), { ws });
  assert.equal(view.find((c) => c.claimId === claim.data.claimId).state, 'unsupported');
  const firstClaim = view.find((c) => c.cites.evidence.length > 0);
  assert.equal(firstClaim.state, 'stale');
  assert.equal(eventsOf(ws).length, before, '删除 blob 不改写账本');
  close();
});

test('experience：必须有有效证据；引用不存在的 claim/change/intent/verification 被拒；合法条目为 agent actor', async () => {
  const ws = makeWs(root, 'experience');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const ev = addEvidence(ws, emit, ledger, 'experience evidence');
  let id = submitRequest(ws, {
    kind: 'experience.submit',
    payload: { title: '一个经验', text: '有用的经验正文', kind: 'pitfall', tags: ['tools'], evidenceIds: [ev.evidenceId] },
    origin: {},
  });
  await engine.testHooks.consumeRequests();
  let events = eventsOf(ws);
  const exp = ofType(events, 'experience.recorded').find((e) => e.data.origin?.requestId === id);
  assert.ok(exp);
  assert.equal(exp.actor.kind, 'agent');
  assert.equal(exp.data.kind, 'pitfall');
  assert.equal(exp.data.inject, 'normal');
  assert.equal(exp.data.layer, 'workspace');
  assert.equal(exp.data.scope, 'workspace');
  assert.deepEqual(exp.data.modes, []);
  assert.equal(exp.data.evidenceScope, 'local');
  assert.deepEqual(exp.data.refs, { tool: null, changeId: null, intentId: null, verificationIds: [] });
  let view = projectExperiences(events, { ws });
  assert.equal(view.find((e) => e.experienceId === exp.data.experienceId).valid, true);

  // 缺证据
  id = submitRequest(ws, { kind: 'experience.submit', payload: { title: 'x', text: 'x', kind: 'recipe', evidenceIds: [] }, origin: {} });
  await engine.testHooks.consumeRequests();
  let rej = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.requestId === id);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'experience_ref_invalid');
  // 不存在的 claim/change/intent/verification
  for (const extra of [
    { claimIds: [`clm-${ledger.ledgerPrefix}-deadbeef`] },
    { changeId: `chg-${ledger.ledgerPrefix}-deadbeef` },
    { intentId: `int-${ledger.ledgerPrefix}-deadbeef` },
    { verificationIds: [`ver-${ledger.ledgerPrefix}-deadbeef`] },
    { evidenceIds: [`ev-${ledger.ledgerPrefix}-deadbeef`] },
  ]) {
    const payload = { title: 'x', text: 'x', kind: 'recipe', evidenceIds: [ev.evidenceId], ...extra };
    if (extra.evidenceIds) payload.evidenceIds = extra.evidenceIds;
    id = submitRequest(ws, { kind: 'experience.submit', payload, origin: {} });
    await engine.testHooks.consumeRequests();
    rej = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.requestId === id);
    assert.ok(rej, `应拒绝 ${JSON.stringify(extra)}`);
    assert.equal(rej.data.reason, 'experience_ref_invalid');
  }
  assert.equal(ofType(eventsOf(ws), 'experience.recorded').length, 1);
  // 删除 blob 后经验视图 invalid（不改账）
  fs.unlinkSync(ev.file);
  view = projectExperiences(eventsOf(ws), { ws });
  assert.equal(view.find((e) => e.experienceId === exp.data.experienceId).valid, false);
  close();
});
