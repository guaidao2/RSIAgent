// M1a 验收 1/2：文件请求队列基础、幂等、隔离，以及半链崩溃恢复与孤儿快照清理。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger, sha256Tag, canonicalize } from '../src/kernel/ledger.mjs';
import { createSnapshot } from '../src/kernel/tools.mjs';
import { makeRequestId } from '../src/kernel/requests.mjs';
import {
  eventsOf,
  ofType,
  makeTestEngine,
  makeWs,
  writeStagingTool,
  jsonqSource,
  submitRequest,
} from './m1a-helpers.mjs';
import { makeTempDir, removeTempDir } from './helpers.mjs';

let root;

before(() => {
  root = makeTempDir('m1a-queue');
});
after(() => removeTempDir(root));

const reqDir = (ws) => path.join(ws, '.rsi', 'requests');
const procDir = (ws) => path.join(reqDir(ws), 'processed');
const quarDir = (ws) => path.join(reqDir(ws), 'quarantine');

test('队列基础：有效请求只处理一次；同 requestId 重放不再产生事件；处理后进 processed；.tmp- 不消费', async () => {
  const ws = makeWs(root, 'basic');
  const { engine, close, ledger } = await makeTestEngine(ws, { boot: true });
  const tmpName = '.tmp-req-0000000000000001-deadbeef.json';
  fs.writeFileSync(path.join(reqDir(ws), tmpName), '{"not":"json"');
  const id = submitRequest(ws, { kind: 'claim.record', payload: { text: '空引用的声明' }, origin: {} });
  await engine.testHooks.consumeRequests();
  let evs = eventsOf(ws);
  const claims = ofType(evs, 'claim.recorded');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].data.requestId, id);
  assert.equal(claims[0].actor.kind, 'agent');
  assert.ok(fs.existsSync(path.join(procDir(ws), `${id}.json`)));
  assert.ok(!fs.existsSync(path.join(reqDir(ws), `${id}.json`)));
  assert.ok(fs.existsSync(path.join(reqDir(ws), tmpName)), '.tmp 点文件不应被消费或删除');
  assert.equal(ofType(evs, 'submission.rejected').length, 0);

  // 重放：把同一个已处理文件放回队列
  fs.copyFileSync(path.join(procDir(ws), `${id}.json`), path.join(reqDir(ws), `${id}.json`));
  await engine.testHooks.consumeRequests();
  evs = eventsOf(ws);
  assert.equal(ofType(evs, 'claim.recorded').length, 1, '同 requestId 不得产生第二个结果');
  assert.equal(ofType(evs, 'submission.rejected').length, 0);
  assert.ok(!fs.existsSync(path.join(reqDir(ws), `${id}.json`)));
  // requestId 在终态事件中唯一
  const ids = ofType(evs, 'claim.recorded').map((e) => e.data.requestId);
  assert.equal(new Set(ids).size, ids.length);
  close();
  ledger.close?.();
});

test('非法 JSON/非普通文件/文件名不符：quarantine + submission.rejected{kind:invalid,fileSha256}，同哈希不重复记', async () => {
  const ws = makeWs(root, 'invalid');
  const { engine, close } = await makeTestEngine(ws, { boot: true });
  const garbage = '{not json';
  fs.writeFileSync(path.join(reqDir(ws), 'garbage.json'), garbage);
  fs.writeFileSync(path.join(reqDir(ws), 'req-0000000000000010-badc0ffe.json'), garbage);
  // 符号链接（文件名为合法 requestId）指向 garbage
  try {
    fs.symlinkSync(path.join(reqDir(ws), 'garbage.json'), path.join(reqDir(ws), 'req-0000000000000011-abcdef01.json'));
  } catch {
    /* Windows 无权限时跳过符号链接用例 */
  }
  await engine.testHooks.consumeRequests();
  const evs = eventsOf(ws);
  const rej = ofType(evs, 'submission.rejected');
  const hash = sha256Tag(Buffer.from(garbage));
  assert.equal(rej.filter((e) => e.data.fileSha256 === hash).length, 1, '同文件哈希只记一次');
  for (const e of rej) {
    assert.equal(e.data.kind, 'invalid');
    assert.equal(e.data.requestId, null);
  }
  assert.ok(fs.existsSync(path.join(quarDir(ws), 'garbage.json')));
  assert.ok(fs.existsSync(path.join(quarDir(ws), 'req-0000000000000010-badc0ffe.json')));
  assert.equal(ofType(evs, 'claim.recorded').length, 0);
  close();
});

test('authority/unsupported kind、未知顶层字段、未知 action 分别被拒且不产生权威事件', async () => {
  const ws = makeWs(root, 'badkinds');
  const { engine, close, emit } = await makeTestEngine(ws, { boot: true });
  const cases = [
    ['human.veto', 'authority_denied'],
    ['tool.lifecycle', 'authority_denied'],
    ['change.adopted', 'authority_denied'],
    ['promotion.promote', 'authority_denied'],
    ['mode.switch', 'authority_denied'],
    ['some.unknown', 'unsupported_kind'],
  ];
  const ids = [];
  for (const [kind] of cases) {
    ids.push({ id: submitRequest(ws, { kind, payload: {}, origin: {} }), kind });
  }
  // 未知顶层字段
  const extraId = makeRequestId();
  const extra = {
    schema: 'rsi.request/1',
    requestId: extraId,
    kind: 'claim.record',
    createdAt: new Date().toISOString(),
    origin: {},
    payload: { text: 'x' },
    extra: true,
  };
  fs.writeFileSync(path.join(reqDir(ws), `${extraId}.json`), `${JSON.stringify(extra)}\n`);
  // 未知 action
  const unknownActionId = submitRequest(ws, {
    kind: 'claim.record',
    payload: { text: 'x' },
    origin: { actionId: 'act-00000000-deadbeef' },
  });
  await engine.testHooks.consumeRequests();
  const evs = eventsOf(ws);
  const rej = ofType(evs, 'submission.rejected');
  for (const { id, kind } of ids) {
    const ev = rej.find((e) => e.data.requestId === id);
    assert.ok(ev, `应拒绝 ${kind}`);
    assert.ok(['authority_denied', 'unsupported_kind'].includes(ev.data.reason), `reason=${ev.data.reason}`);
    assert.equal(ev.data.kind, kind);
    assert.ok(fs.existsSync(path.join(procDir(ws), `${id}.json`)));
  }
  const extraRej = rej.find((e) => e.data.requestId === extraId);
  assert.ok(extraRej);
  assert.equal(extraRej.data.reason, 'schema_invalid');
  const ua = rej.find((e) => e.data.requestId === unknownActionId);
  assert.ok(ua);
  assert.equal(ua.data.reason, 'unknown_action');
  // 权威事件一个也没写出来
  for (const t of ['human.veto', 'tool.lifecycle', 'change.adopted', 'promotion.promote']) {
    assert.equal(ofType(evs, t).length, 0, `不应出现 ${t}`);
  }
  assert.equal(ofType(evs, 'claim.recorded').length, 0);
  void emit;
  close();
});

test('队列崩溃恢复(a)：终态事件已写但文件仍在队列 → 只移动文件不重记', async () => {
  const ws = makeWs(root, 'recover-a');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const id = submitRequest(ws, { kind: 'claim.record', payload: { text: '已被处理' }, origin: {} });
  emit(
    'claim.recorded',
    {
      claimId: `clm-${ledger.ledgerPrefix}-11111111`,
      requestId: id,
      text: '已被处理',
      cites: { actions: [], evidence: [] },
      createdAt: new Date().toISOString(),
    },
    { actor: { kind: 'agent', id: 'main' } },
  );
  await engine.testHooks.consumeRequests();
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'claim.recorded').length, 1, '重放不得写入第二个 claim.recorded');
  assert.ok(fs.existsSync(path.join(procDir(ws), `${id}.json`)));
  assert.ok(!fs.existsSync(path.join(reqDir(ws), `${id}.json`)));
  // 再跑一次边界仍幂等
  await engine.testHooks.consumeRequests();
  assert.equal(ofType(eventsOf(ws), 'claim.recorded').length, 1);
  close();
});

test('队列崩溃恢复(b)：文件仍在但只有 change.proposed 半链 → boot 补完 trial 采纳链且恰好一次', async () => {
  const ws = makeWs(root, 'recover-b');
  // 先建一个合法 trial 计划与半链
  const prep = await makeTestEngine(ws, { boot: true });
  const lp = prep.ledger.ledgerPrefix;
  const intentId = `int-${lp}-11111111`;
  const verId = `ver-${lp}-22222222`;
  const chgId = `chg-${lp}-33333333`;
  prep.emit('intent.created', {
    intentId,
    requestId: 'req-0000000000000001-aaaaaaaa',
    title: '半链恢复',
    trigger: { type: 'human_hint', refs: [] },
    state: 'open',
    createdAt: new Date().toISOString(),
  }, { actor: { kind: 'agent', id: 'main' } });
  prep.emit('verification.plan', {
    verificationId: verId,
    changeId: chgId,
    requestId: 'req-0000000000000002-bbbbbbbb',
    intentId,
    target: { kind: 'tool', name: 'jsonq' },
    variable: 'tool:jsonq',
    baseline: null,
    mode: 'trial',
    oracle: null,
    criteria: { minPassRate: 1, noRegression: true, perTaskNoRegression: true, negativeMustFail: true, requireNegatives: true, requireBaseline: false },
    limits: { maxCandidatesPerIntent: 2, maxVerificationsPerIntent: 3, maxVerificationsPerRun: 10, maxOracleTasks: 50, maxVerificationWallMs: 600000, trialStableUses: 3, maxTrialUses: 30, maxTrialRuns: 3 },
    createdAt: new Date().toISOString(),
  });
  writeStagingTool(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
  const snap = createSnapshot({ ws, name: 'jsonq', version: '1.0.0', ledgerPrefix: lp });
  assert.equal(snap.ok, true);
  const reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '1.0.0' }, origin: {} });
  prep.emit('change.proposed', {
    changeId: chgId,
    verificationId: verId,
    requestId: reqId,
    intentId,
    kind: 'tool',
    target: { kind: 'tool', name: 'jsonq', version: '1.0.0' },
    variable: 'tool:jsonq',
    stagingPath: '.rsi/staging/tools/jsonq/1.0.0',
    layer: 'workspace',
    candidate: { manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, snapshotSha256: snap.snapshotSha256, fileCount: snap.fileCount },
  });
  prep.close();
  // 模拟崩溃后重启
  const boot1 = await makeTestEngine(ws, { sessionId: 'ses-boot', runId: 'run-boot', boot: true });
  await boot1.engine.boundary({ atRunEnd: false });
  let evs = eventsOf(ws);
  assert.equal(ofType(evs, 'change.adopted').length, 1);
  assert.equal(ofType(evs, 'change.adopted')[0].data.stage, 'trial');
  assert.equal(ofType(evs, 'tool.lifecycle').filter((e) => e.data.to === 'trial').length, 1);
  assert.equal(ofType(evs, 'intent.state').filter((e) => e.data.to === 'satisfied').length, 1);
  assert.equal(ofType(evs, 'tool.registry.swapped').length, 1);
  assert.ok(fs.existsSync(path.join(procDir(ws), `${reqId}.json`)), '补完终态后请求文件进 processed');
  assert.equal(ofType(evs, 'change.proposed').length, 1, '不得重复写 change.proposed');
  boot1.close();
  // 再次重启：完全幂等，不再补事件
  const boot2 = await makeTestEngine(ws, { sessionId: 'ses-boot2', runId: 'run-boot2', boot: true });
  await boot2.engine.boundary({ atRunEnd: false });
  evs = eventsOf(ws);
  assert.equal(ofType(evs, 'change.adopted').length, 1);
  assert.equal(ofType(evs, 'tool.lifecycle').filter((e) => e.data.to === 'trial').length, 1);
  assert.equal(ofType(evs, 'tool.registry.swapped').length, 1);
  boot2.close();
});

test('启动清理：无账本引用的快照进 .orphans，临时快照目录删除，注册表不激活孤儿', async () => {
  const ws = makeWs(root, 'orphans');
  const orphanDir = path.join(ws, '.rsi', 'tools', 'ghost', 'versions', '9.9.9');
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, 'junk.txt'), 'x');
  const tmpDir = path.join(ws, '.rsi', 'tools', 'jsonq', 'versions', '.tmp-1.0.0-1-abcd');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'x'), 'y');
  const { engine, close, ledger } = await makeTestEngine(ws, { boot: true });
  assert.ok(!fs.existsSync(orphanDir), '孤儿快照不应留在 versions');
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'tools', '.orphans', 'ghost', '9.9.9', 'junk.txt')));
  assert.ok(!fs.existsSync(tmpDir), '临时快照目录应被清理');
  await engine.boundary({ atRunEnd: false });
  const evs = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
  assert.equal(ofType(evs, 'tool.registry.swapped').length, 0, '无工具活动不写注册表事件');
  close();
  ledger.close?.();
});
