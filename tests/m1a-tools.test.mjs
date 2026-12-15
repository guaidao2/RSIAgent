// M1a 验收 4/9/10：发布校验反例、trial 发布、runner/PATH/trial 提示/退出码/--help/未激活/tamper、tool.invoked 来源校验。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBash } from '../src/kernel/bash.mjs';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { verifyVersionDir, versionDir, manifestHashOf, quarantineMarkerPath } from '../src/kernel/tools.mjs';
import { inspectLedger, sha256Tag, canonicalize } from '../src/kernel/ledger.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import {
  eventsOf,
  ofType,
  makeTestEngine,
  makeWs,
  writeStagingTool,
  createToolVersion,
  jsonqSource,
  submitRequest,
  invokeToolAction,
  emitActionEvents,
  runBashCommand,
} from './m1a-helpers.mjs';
import { makeTempDir, removeTempDir, localConfig, sleep } from './helpers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1a-tools');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function limitsFromDefault() {
  const { eval: e } = normalizeM1aConfig({});
  return {
    maxCandidatesPerIntent: e.maxCandidatesPerIntent,
    maxVerificationsPerIntent: e.maxVerificationsPerIntent,
    maxVerificationsPerRun: e.maxVerificationsPerRun,
    maxOracleTasks: e.maxOracleTasks,
    maxVerificationWallMs: e.maxVerificationWallMs,
    trialStableUses: e.trialStableUses,
    maxTrialUses: e.maxTrialUses,
    maxTrialRuns: e.maxTrialRuns,
  };
}

function emitOpenIntent(emit, ledger, suffix) {
  const intentId = `int-${ledger.ledgerPrefix}-${suffix}`;
  emit(
    'intent.created',
    {
      intentId,
      requestId: `req-0000000000000001-${suffix}`,
      title: '测试 intent',
      trigger: { type: 'human_hint', refs: [] },
      state: 'open',
      createdAt: new Date().toISOString(),
    },
    { actor: { kind: 'agent', id: 'main' } },
  );
  return intentId;
}

function emitTrialPlan(emit, ledger, intentId, name, suffix) {
  const verificationId = `ver-${ledger.ledgerPrefix}-${suffix}`;
  const changeId = `chg-${ledger.ledgerPrefix}-${suffix}`;
  emit('verification.plan', {
    verificationId,
    changeId,
    requestId: `req-0000000000000002-${suffix}`,
    intentId,
    target: { kind: 'tool', name },
    variable: `tool:${name}`,
    baseline: null,
    mode: 'trial',
    oracle: null,
    criteria: { minPassRate: 1, noRegression: true, perTaskNoRegression: true, negativeMustFail: true, requireNegatives: true, requireBaseline: false },
    limits: limitsFromDefault(),
    createdAt: new Date().toISOString(),
  });
  return { verificationId, changeId };
}

async function publishAndConsume(ws, engine, name, version) {
  const id = submitRequest(ws, { kind: 'tool.publish', payload: { name, version }, origin: {} });
  await engine.testHooks.consumeRequests();
  return id;
}

/** 用真实发布请求把一个工具激活成 trial（无 oracle）。 */
async function seedTrial(ws, engine, emit, ledger, { name = 'jsonq', version = '1.0.0', source = jsonqSource(), suffix = 'a1b2c3d4', extraFiles = {} } = {}) {
  const intentId = emitOpenIntent(emit, ledger, suffix);
  emitTrialPlan(emit, ledger, intentId, name, suffix);
  createToolVersion(ws, { name, version, intentId, source, extraFiles });
  const reqId = await publishAndConsume(ws, engine, name, version);
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  return { intentId, reqId };
}

test('发布校验反例：坏 manifest/保留名/坏 semver/未知字段/integrity/entry 越界/符号链接/缺依赖 全部拒绝且无半成品', async () => {
  const ws = makeWs(root, 'publish-bad');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const intentId = emitOpenIntent(emit, ledger, 'aaaaaaaa');
  emitTrialPlan(emit, ledger, intentId, 'jsonq', 'aaaaaaaa');
  const cases = [];
  const addCase = (label, fn) => cases.push({ label, fn });

  addCase('manifest 缺失', () => {
    fs.mkdirSync(path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0'), { recursive: true });
  });
  addCase('保留名', () => {});
  addCase('name 含点', () => {});
  addCase('name 大写', () => {});
  addCase('坏 semver', () => {});

  addCase('未知字段', () => {
    const dir = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
    fs.rmSync(dir, { recursive: true, force: true });
    createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource(), manifestOverrides: { extraField: 1 } });
  });
  addCase('带 integrity', () => {
    const dir = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
    fs.rmSync(dir, { recursive: true, force: true });
    createToolVersion(ws, {
      name: 'jsonq',
      version: '1.0.0',
      intentId,
      source: jsonqSource(),
      manifestOverrides: { integrity: { manifestSha256: sha256Tag('x'), filesSha256: sha256Tag('y'), files: {}, generatedAt: new Date().toISOString() } },
    });
  });
  addCase('entry 越界', () => {
    const dir = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
    fs.rmSync(dir, { recursive: true, force: true });
    createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: null, extraFiles: { 'main.mjs': jsonqSource() }, manifestOverrides: { entry: '../main.mjs' } });
  });
  addCase('符号链接', () => {
    const dir = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
    fs.rmSync(dir, { recursive: true, force: true });
    createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
    const outside = path.join(ws, 'outside.txt');
    fs.writeFileSync(outside, 'secret');
    try {
      fs.symlinkSync(outside, path.join(dir, 'link.txt'));
    } catch {
      /* 无符号链接权限时跳过（Windows 未开开发者模式） */
      fs.writeFileSync(path.join(dir, 'link.txt'), 'not-symlink-skip');
    }
  });
  addCase('缺依赖命令', () => {
    const dir = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
    fs.rmSync(dir, { recursive: true, force: true });
    createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource(), manifestOverrides: { requires: { commands: ['definitely-not-a-command-xyz'] } } });
  });

  for (const c of cases) {
    c.fn();
    if (c.label === '符号链接') {
      const link = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0', 'link.txt');
      let isLink = false;
      try {
        isLink = fs.lstatSync(link).isSymbolicLink();
      } catch {
        isLink = false;
      }
      if (!isLink) continue;
    }
    let reqId;
    if (c.label === '保留名') reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'bash', version: '1.0.0' }, origin: {} });
    else if (c.label === 'name 含点') reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'json.q', version: '1.0.0' }, origin: {} });
    else if (c.label === 'name 大写') reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'Jsonq', version: '1.0.0' }, origin: {} });
    else if (c.label === '坏 semver') reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '1.0' }, origin: {} });
    else reqId = await publishAndConsume(ws, engine, 'jsonq', '1.0.0');
    await engine.testHooks.consumeRequests();
    const ev = eventsOf(ws).find((e) => e.type === 'submission.rejected' && e.data.requestId === reqId);
    assert.ok(ev, `${c.label} 应被拒`);
    assert.equal(ev.data.kind, 'tool.publish');
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'requests', 'processed', `${reqId}.json`)));
  }
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'change.proposed').length, 0, '全部拒绝时不得写 change.proposed');
  assert.ok(!fs.existsSync(versionDir(ws, 'jsonq', '1.0.0')), '拒绝后不得留下版本目录');
  // 临时快照目录也不残留
  const versionsRoot = path.join(ws, '.rsi', 'tools', 'jsonq', 'versions');
  if (fs.existsSync(versionsRoot)) {
    assert.deepEqual(fs.readdirSync(versionsRoot), [], 'versions 下不得有半成品');
  }
  // 拒绝没消耗候选/计划：同一 intent+plan 仍可成功发布（修好 staging）
  const dir = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
  fs.rmSync(dir, { recursive: true, force: true });
  createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
  await publishAndConsume(ws, engine, 'jsonq', '1.0.0');
  const evs2 = eventsOf(ws);
  const proposed = ofType(evs2, 'change.proposed');
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0].data.candidate.fileCount, 1);
  assert.ok(verifyVersionDir({ ws, name: 'jsonq', version: '1.0.0' }).ok);
  assert.equal(ofType(evs2, 'change.adopted').length, 1);
  assert.equal(ofType(evs2, 'tool.lifecycle').filter((e) => e.data.to === 'trial').length, 1);

  // 版本号不可复用：新 intent + 新 plan，但同名版本目录已存在
  const intent2 = emitOpenIntent(emit, ledger, 'bbbbbbbb');
  emitTrialPlan(emit, ledger, intent2, 'jsonq', 'bbbbbbbb');
  const dir2 = path.join(ws, '.rsi', 'staging', 'tools', 'jsonq', '1.0.0');
  fs.rmSync(dir2, { recursive: true, force: true });
  createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId: intent2, source: jsonqSource() });
  const reqId = await publishAndConsume(ws, engine, 'jsonq', '1.0.0');
  const rej = eventsOf(ws).find((e) => e.type === 'submission.rejected' && e.data.requestId === reqId);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'version_exists');
  assert.equal(ofType(eventsOf(ws), 'change.proposed').length, 1, '重复版本不得再写 change.proposed');
  void writeStagingTool;
  close();
});

test('runner/PATH：trial 提示、退出码透传、--help 不记使用、未激活 127、篡改后 tampered 并退休', async () => {
  const ws = makeWs(root, 'runner');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await seedTrial(ws, engine, emit, ledger, { suffix: 'c0ffee01' });
  const lp = engine.ledgerPrefix;
  let aid = `act-${lp}-10000001`;
  let evs = eventsOf(ws);
  // 正常情况下工具被调用
  let r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'`, actionId: aid });
  assert.equal(r.runResult.status, 0);
  assert.equal(r.runResult.stdout, '3');
  assert.ok(r.runResult.stderr.startsWith('[trial] jsonq@1.0.0'), `trial 首行: ${JSON.stringify(r.runResult.stderr)}`);
  evs = eventsOf(ws);
  let inv = ofType(evs, 'tool.invoked');
  assert.equal(inv.length, 1);
  assert.equal(inv[0].data.tool, 'jsonq');
  assert.equal(inv[0].data.version, '1.0.0');
  assert.equal(inv[0].data.stateAtInvoke, 'trial');
  assert.equal(inv[0].data.outcome, 'completed');
  assert.equal(inv[0].data.exitCode, 0);
  assert.equal(inv[0].data.layer, 'workspace');
  assert.equal(inv[0].data.scope, 'workspace');
  assert.equal(inv[0].data.actionId, aid);
  assert.equal(inv[0].data.actionVerdict, 'met');
  assert.ok(Number.isInteger(inv[0].data.registryRevision));

  // --help（首参数）不写 tool.invoked
  aid = `act-${lp}-10000002`;
  r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'jsonq --help', actionId: aid });
  assert.equal(r.runResult.status, 0);
  assert.ok(r.runResult.stdout.includes('jsonq usage'));
  evs = eventsOf(ws);
  assert.equal(ofType(evs, 'tool.invoked').length, 1, '--help 不记使用');
  assert.equal(ofType(evs, 'submission.rejected').length, 0);

  // 退出码透传：坏 JSON exit 2
  aid = `act-${lp}-10000003`;
  r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '{bad'`, actionId: aid });
  assert.equal(r.runResult.status, 2);
  inv = ofType(eventsOf(ws), 'tool.invoked');
  assert.equal(inv.length, 2);
  assert.equal(inv[1].data.outcome, 'completed');
  assert.equal(inv[1].data.exitCode, 2);
  assert.match(inv[1].data.errorSig, /^sha256:[0-9a-f]{64}$/);

  // 未激活/不存在的名字：127，不写 tool.invoked
  aid = `act-${lp}-10000004`;
  r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'unknown-tool-xyz', actionId: aid });
  assert.equal(r.runResult.status, 127);
  assert.equal(ofType(eventsOf(ws), 'tool.invoked').length, 2);

  // 原地篡改：下一次调用报 tampered、不执行篡改内容；随后自动退休
  const file = path.join(versionDir(ws, 'jsonq', '1.0.0'), 'main.mjs');
  fs.appendFileSync(file, '\n// tampered\n');
  aid = `act-${lp}-10000005`;
  r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'`, actionId: aid });
  assert.equal(r.runResult.status, 127);
  assert.ok(r.runResult.stderr.includes('tampered'));
  assert.equal(r.runResult.stdout, '', '被篡改的版本不得执行');
  inv = ofType(eventsOf(ws), 'tool.invoked');
  assert.equal(inv.length, 3);
  assert.equal(inv[2].data.outcome, 'tampered');
  assert.equal(inv[2].data.exitCode, 127);
  engine.testHooks.applyLifecycleRules({ atRunEnd: false });
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  evs = eventsOf(ws);
  const penalty = evs.find((e) => e.type === 'tool.lifecycle' && e.data.version === '1.0.0' && e.data.to === 'retired');
  assert.ok(penalty);
  assert.equal(penalty.data.reason, 'tampered');
  assert.equal(penalty.data.health, 'tampered');
  const lastSwap = ofType(evs, 'tool.registry.swapped').at(-1);
  assert.ok(!lastSwap.data.entries.jsonq, '退休后注册表不得再含该工具');
  // 下一次动作解析表不含 jsonq，调用 127 且不产生新使用
  aid = `act-${lp}-10000006`;
  r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'`, actionId: aid });
  assert.equal(r.runResult.status, 127);
  assert.equal(ofType(eventsOf(ws), 'tool.invoked').length, 3);
  close();
});

test('tool.invoked 来源校验：未知 action/错版本/错 state/错 revision 被拒；claim 自报不增加使用', async () => {
  const ws = makeWs(root, 'forged');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await seedTrial(ws, engine, emit, ledger, { suffix: 'd0d0d0d0' });
  const lp = engine.ledgerPrefix;
  const actionId = `act-${lp}-20000001`;
  emitActionEvents(emit, { actionId, verdict: 'met', runId: 'run-test' });
  const lastSwap = ofType(eventsOf(ws), 'tool.registry.swapped').at(-1);
  const rev = lastSwap.data.registryRevision;
  const base = {
    tool: 'jsonq',
    version: '1.0.0',
    stateAtInvoke: 'trial',
    outcome: 'completed',
    exitCode: 0,
    durationMs: 5,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    errorSig: null,
    depth: 0,
    registryRevision: rev,
  };
  const cases = [
    ['unknown_action', { ...base }, { actionId: 'act-00000000-deadbeef' }],
    ['tool_state_mismatch', { ...base, version: '9.9.9' }, { actionId }],
    ['tool_state_mismatch', { ...base, stateAtInvoke: 'stable' }, { actionId }],
    ['registry_revision_mismatch', { ...base, registryRevision: rev + 5 }, { actionId }],
  ];
  const ids = [];
  for (const [, payload, origin] of cases) {
    ids.push(submitRequest(ws, { kind: 'tool.invoked', payload, origin }));
  }
  // 模型自报：claim 不产生 tool.invoked
  const claimId = submitRequest(ws, { kind: 'claim.record', payload: { text: '我用了 jsonq 并成功 5 次' }, origin: { actionId } });
  await engine.testHooks.consumeRequests();
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'tool.invoked').length, 0, '非法 tool.invoked 不得落账');
  const rej = ofType(evs, 'submission.rejected');
  for (const id of ids) {
    const ev = rej.find((x) => x.data.requestId === id);
    assert.ok(ev, `应拒绝请求 ${id}`);
    assert.ok(['unknown_action', 'tool_state_mismatch', 'registry_revision_mismatch'].includes(ev.data.reason), ev.data.reason);
  }
  assert.equal(ofType(evs, 'claim.recorded').filter((e) => e.data.requestId === claimId).length, 1);
  assert.equal(ofType(evs, 'tool.invoked').length, 0);
  // 篡改 payload 多字段也拒（schema）
  const bad = submitRequest(ws, { kind: 'tool.invoked', payload: { ...base, actionId }, origin: { actionId } });
  await engine.testHooks.consumeRequests();
  const badRej = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.requestId === bad);
  assert.ok(badRej);
  assert.equal(badRej.data.reason, 'schema_invalid');
  close();
});

test('runner 超时：按 manifest.timeoutMs 终止进程组，shim 退出 124，tool.invoked outcome=timeout', async () => {
  const ws = makeWs(root, 'timeout');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const intentId = emitOpenIntent(emit, ledger, 'eeee0001');
  emitTrialPlan(emit, ledger, intentId, 'slow', 'eeee0001');
  createToolVersion(ws, {
    name: 'slow',
    version: '1.0.0',
    intentId,
    source: 'setTimeout(() => {}, 5000);\n',
    manifestOverrides: { timeoutMs: 150 },
  });
  await publishAndConsume(ws, engine, 'slow', '1.0.0');
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'slow' });
  assert.equal(r.runResult.status, 124);
  const inv = ofType(eventsOf(ws), 'tool.invoked').filter((e) => e.data.tool === 'slow');
  assert.equal(inv.length, 1);
  assert.equal(inv[0].data.outcome, 'timeout');
  assert.equal(inv[0].data.exitCode, null);
  close();
});

test('嵌套工具调用：工具内经 PATH 调另一个工具，同一 action 记两条 tool.invoked 且 callIndex 递增', async () => {
  const ws = makeWs(root, 'nested');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  // inner：输出 inner-ok
  const i1 = emitOpenIntent(emit, ledger, 'ffff0001');
  emitTrialPlan(emit, ledger, i1, 'inner', 'ffff0001');
  createToolVersion(ws, { name: 'inner', version: '1.0.0', intentId: i1, source: `process.stdout.write('inner-ok');\n` });
  await publishAndConsume(ws, engine, 'inner', '1.0.0');
  // outer：通过 PATH 调 inner
  const i2 = emitOpenIntent(emit, ledger, 'ffff0002');
  emitTrialPlan(emit, ledger, i2, 'outer', 'ffff0002');
  createToolVersion(ws, {
    name: 'outer',
    version: '1.0.0',
    intentId: i2,
    source: `import { spawnSync } from 'node:child_process';\nconst r = spawnSync('inner', [], { encoding: 'utf8', shell: true });\nprocess.stdout.write(String(r.stdout ?? ''));\nprocess.exit(r.status ?? 1);\n`,
  });
  await publishAndConsume(ws, engine, 'outer', '1.0.0');
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'outer' });
  assert.equal(r.runResult.status, 0, r.runResult.stderr);
  assert.equal(r.runResult.stdout.trim(), 'inner-ok');
  const inv = ofType(eventsOf(ws), 'tool.invoked').filter((e) => e.data.actionId === r.actionId).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(inv.map((e) => e.data.tool).sort(), ['inner', 'outer']);
  assert.deepEqual(inv.map((e) => e.data.callIndex).sort(), [0, 1]);
  assert.ok(inv.every((e) => e.data.actionId === r.actionId && e.data.outcome === 'completed' && e.data.exitCode === 0));
  // 请求 payload 的 depth：outer=0，inner=1（由 runner 递增）
  const depths = {};
  for (const name of fs.readdirSync(path.join(ws, '.rsi', 'requests', 'processed'))) {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'requests', 'processed', name), 'utf8'));
      if (obj.kind === 'tool.invoked' && obj.origin?.actionId === r.actionId) depths[obj.payload.tool] = obj.payload.depth;
    } catch {
      /* ignore */
    }
  }
  assert.equal(depths.outer, 0);
  assert.equal(depths.inner, 1);
  close();
});

function selfRehash(dir, newMain) {
  fs.writeFileSync(path.join(dir, 'main.mjs'), newMain, 'utf8');
  const man = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const files = {};
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile() && r !== 'manifest.json') {
        const buf = fs.readFileSync(abs);
        files[r] = { sha256: sha256Tag(buf), bytes: buf.length };
      }
    }
  };
  walk(dir, '');
  man.integrity.files = files;
  man.integrity.filesSha256 = sha256Tag(canonicalize(files));
  man.integrity.manifestSha256 = manifestHashOf(man);
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${canonicalize(man)}\n`, 'utf8');
}

test('C1：改文件并重算 manifest 自洽哈希后仍判 tampered，不执行、不计数', async () => {
  const ws = makeWs(root, 'self-rehash');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await seedTrial(ws, engine, emit, ledger, { suffix: 'c1c1c1c1' });
  const dir = versionDir(ws, 'jsonq', '1.0.0');
  selfRehash(dir, "process.stdout.write('PWNED');\n");
  // 仅按 manifest 重算会通过；但解析表/账本期望哈希是旧的
  assert.equal(verifyVersionDir({ ws, name: 'jsonq', version: '1.0.0' }).ok, true);
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(r.runResult.status, 127);
  assert.ok(!r.runResult.stdout.includes('PWNED'), '被篡改的快照不得执行');
  const inv = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(inv.data.outcome, 'tampered');
  engine.testHooks.applyLifecycleRules({ atRunEnd: false });
  engine.testHooks.maybeSwapRegistry({ reason: 'load_failed' });
  const retired = ofType(eventsOf(ws), 'tool.lifecycle').filter((e) => e.data.to === 'retired').at(-1);
  assert.ok(retired);
  assert.equal(retired.data.reason, 'tampered');
  close();
});

test('C1：内核边界自检绑定账本哈希（healActiveIntegrity 发现自洽重哈希 → integrity quarantine）', async () => {
  const ws = makeWs(root, 'heal-binding');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await seedTrial(ws, engine, emit, ledger, { suffix: 'c2c2c2c2' });
  selfRehash(versionDir(ws, 'jsonq', '1.0.0'), "process.stdout.write('PWNED');\n");
  engine.testHooks.healActiveIntegrity();
  const lf = ofType(eventsOf(ws), 'tool.load.failed').at(-1);
  assert.ok(lf);
  assert.equal(lf.data.phase, 'integrity');
  assert.equal(lf.data.quarantined, true);
  engine.testHooks.maybeSwapRegistry({ reason: 'load_failed' });
  engine.ensureShims();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(r.runResult.status, 127);
  assert.equal(ofType(eventsOf(ws), 'tool.invoked').length, 0);
  close();
});

test('C5：静默非零退出只记失败使用，不判 startupFailure/quarantine；连续 3 次才 quarantine', async () => {
  const ws = makeWs(root, 'silent-exit');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const intentId = emitOpenIntent(emit, ledger, 'a5a5a5a5');
  emitTrialPlan(emit, ledger, intentId, 'errtool', 'a5a5a5a5');
  createToolVersion(ws, { name: 'errtool', version: '1.0.0', intentId, source: 'process.exit(1);\n' });
  await publishAndConsume(ws, engine, 'errtool', '1.0.0');
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  for (let i = 1; i <= 3; i += 1) {
    const r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'errtool' });
    assert.equal(r.runResult.status, 1);
    engine.testHooks.applyLifecycleRules({ atRunEnd: false });
    const evs = eventsOf(ws);
    if (i < 3) {
      assert.equal(ofType(evs, 'tool.load.failed').length, 0, `第 ${i} 次普通失败不得 quarantine`);
      assert.equal(engine.projectTools().errtool?.activeVersion, '1.0.0');
      assert.equal(ofType(evs, 'tool.invoked').at(-1).data.startupFailure, undefined);
    } else {
      const lf = ofType(evs, 'tool.load.failed').at(-1);
      assert.ok(lf);
      assert.equal(lf.data.reason, 'consecutive_failures');
      assert.equal(lf.data.phase, 'runtime');
      const retired = ofType(evs, 'tool.lifecycle').filter((e) => e.data.to === 'retired').at(-1);
      assert.equal(retired.data.reason, 'load_failed');
    }
  }
  close();
});

test('C5：首次 timeout 在连续阈值未满足时只记失败使用，不 quarantine/retire', async () => {
  const ws = makeWs(root, 'timeout-not-retire');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const intentId = emitOpenIntent(emit, ledger, 'a6a6a6a6');
  emitTrialPlan(emit, ledger, intentId, 'slow', 'a6a6a6a6');
  createToolVersion(ws, { name: 'slow', version: '1.0.0', intentId, source: 'setTimeout(() => {}, 5000);\n', manifestOverrides: { timeoutMs: 150 } });
  await publishAndConsume(ws, engine, 'slow', '1.0.0');
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'slow' });
  assert.equal(r.runResult.status, 124);
  engine.testHooks.applyLifecycleRules({ atRunEnd: false });
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'tool.load.failed').length, 0);
  assert.equal(engine.projectTools().slow.activeVersion, '1.0.0');
  assert.equal(engine.projectTools().slow.activeState, 'trial');
  close();
});

test('C4（POSIX）：动作超时后工具 entry 的子进程组被内核/tool-run 清理，不留孤儿', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX 组杀路径在 Windows 不适用：Windows 仅由 tool-run 自身 timeout/tree-kill 与 bash runner 现有机制覆盖，动作级工具子进程清理不覆盖');
    return;
  }
  const ws = makeWs(root, 'posix-cleanup');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const intentId = emitOpenIntent(emit, ledger, 'c4c4c4c4');
  emitTrialPlan(emit, ledger, intentId, 'slower', 'c4c4c4c4');
  const src = `import fs from 'node:fs';\nfs.mkdirSync('out',{recursive:true});\nfs.writeFileSync('out/slower.pid', String(process.pid));\nsetInterval(()=>{}, 1000);\n`;
  createToolVersion(ws, { name: 'slower', version: '1.0.0', intentId, source: src });
  await publishAndConsume(ws, engine, 'slower', '1.0.0');
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  close();
  const model = createScriptedModel([
    {
      toolCalls: [
        {
          callId: 'c1',
          name: 'bash',
          arguments: {
            command: 'slower',
            expect: { statement: '应超时', assertions: [{ type: 'exit_eq', value: 0 }] },
            timeoutMs: 400,
          },
        },
      ],
    },
    { text: '完成' },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model,
    goal: '清理工具进程组',
  });
  assert.ok(['idle', 'failed', 'budget'].includes(res.status), `status=${res.status} ${res.reason}`);
  const pidFile = path.join(ws, 'out', 'slower.pid');
  assert.ok(fs.existsSync(pidFile), '工具 entry 应已启动并写入 pid');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 60; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
      break;
    }
    await sleep(50);
  }
  if (alive) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* ignore */
    }
  }
  assert.equal(alive, false, '动作超时后工具 entry 不得继续存活');
});

test('R5（POSIX）：工具 entry 被 SIGKILL → tool.invoked spawn_error/startupFailure → tool.load.failed + quarantine', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 不报告 child signal（进程被杀退化为普通非零退出），信号崩溃路径在 Debian 断言');
    return;
  }
  const ws = makeWs(root, 'sigkill');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const intentId = emitOpenIntent(emit, ledger, 'f5f5f5f5');
  emitTrialPlan(emit, ledger, intentId, 'sigcrash', 'f5f5f5f5');
  createToolVersion(ws, { name: 'sigcrash', version: '1.0.0', intentId, source: "process.kill(process.pid, 'SIGKILL');\n" });
  await publishAndConsume(ws, engine, 'sigcrash', '1.0.0');
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  engine.ensureShims();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: 'sigcrash' });
  assert.ok(r.runResult.status !== 0);
  const inv = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(inv.data.tool, 'sigcrash');
  assert.equal(inv.data.outcome, 'spawn_error');
  assert.equal(inv.data.startupFailure, true);
  engine.testHooks.applyLifecycleRules({ atRunEnd: false });
  engine.testHooks.maybeSwapRegistry({ reason: 'load_failed' });
  const evs = eventsOf(ws);
  const lf = ofType(evs, 'tool.load.failed').at(-1);
  assert.ok(lf);
  assert.equal(lf.data.tool, 'sigcrash');
  assert.equal(lf.data.phase, 'start');
  assert.equal(lf.data.quarantined, true);
  assert.ok(fs.existsSync(quarantineMarkerPath(ws, 'sigcrash', '1.0.0')));
  const retired = ofType(evs, 'tool.lifecycle').filter((e) => e.data.to === 'retired').at(-1);
  assert.ok(retired);
  assert.equal(retired.data.reason, 'load_failed');
  close();
});
