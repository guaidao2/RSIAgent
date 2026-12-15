// M1a 验收 18/19/20：热切换与 in-flight 固定、加载失败隔离与 stable 保底、quarantine 可见性与重启不复活。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBash } from '../src/kernel/bash.mjs';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { verifyVersionDir, versionDir, readRegistryCache, quarantineMarkerPath, registryPath, registryShaOf } from '../src/kernel/tools.mjs';
import { CLI_PATH, makeTempDir, removeTempDir } from './helpers.mjs';
import {
  eventsOf,
  ofType,
  makeTestEngine,
  makeWs,
  createToolVersion,
  jsonqSource,
  submitRequest,
  invokeToolAction,
  emitActionResult,
  runBashCommand,
} from './m1a-helpers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1a-registry');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function limits() {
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

function makeFakeCommand(name) {
  const dir = fs.mkdtempSync(path.join(root, 'fakecmd-'));
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, `${name}.cmd`), '@echo off\r\nexit /b 0\r\n');
  } else {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
  const oldPath = process.env.PATH;
  return {
    install() {
      process.env.PATH = `${dir}${path.delimiter}${oldPath ?? ''}`;
    },
    restore() {
      process.env.PATH = oldPath;
    },
    remove() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function emitOpenIntentAndTrialPlan(emit, ledger, name, suffix) {
  const lp = ledger.ledgerPrefix;
  const intentId = `int-${lp}-${suffix}`;
  emit('intent.created', {
    intentId,
    requestId: `req-0000000000000001-${suffix}`,
    title: '注册表测试',
    trigger: { type: 'human_hint', refs: [] },
    state: 'open',
    createdAt: new Date().toISOString(),
  }, { actor: { kind: 'agent', id: 'main' } });
  emit('verification.plan', {
    verificationId: `ver-${lp}-${suffix}`,
    changeId: `chg-${lp}-${suffix}`,
    requestId: `req-0000000000000002-${suffix}`,
    intentId,
    target: { kind: 'tool', name },
    variable: `tool:${name}`,
    baseline: null,
    mode: 'trial',
    oracle: null,
    criteria: { minPassRate: 1, noRegression: true, perTaskNoRegression: true, negativeMustFail: true, requireNegatives: true, requireBaseline: false },
    limits: limits(),
    createdAt: new Date().toISOString(),
  });
  return intentId;
}

/** 走真实请求把工具激活成 trial（无 oracle）。 */
async function publishTrial(ws, engine, emit, ledger, { name = 'jsonq', version = '1.0.0', source = jsonqSource(), suffix = 'aaaa0001', promoteStable = false, manifestOverrides = {} } = {}) {
  const intentId = emitOpenIntentAndTrialPlan(emit, ledger, name, suffix);
  createToolVersion(ws, { name, version, intentId, source, manifestOverrides });
  const reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name, version }, origin: {} });
  await engine.testHooks.consumeRequests();
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  if (promoteStable) {
    const vd = verifyVersionDir({ ws, name, version });
    emit('tool.lifecycle', {
      tool: name,
      version,
      from: 'trial',
      to: 'stable',
      reason: 'trial_criteria_met',
      layer: 'workspace',
      manifestSha256: vd.manifestSha256,
      filesSha256: vd.filesSha256,
      trialUses: 3,
    });
    engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  }
  engine.ensureShims();
  return { intentId, reqId };
}

test('热切换与 in-flight 固定：动作 A 的解析快照固定 v1；切换后新动作 B 用 v2；candidate 从不进 entries', async () => {
  const ws = makeWs(root, 'hotswap');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const lp = ledger.ledgerPrefix;
  await publishTrial(ws, engine, emit, ledger, { version: '1.0.0', suffix: 'a0000001', promoteStable: true });
  const rev1 = ofType(eventsOf(ws), 'tool.registry.swapped').at(-1).data.registryRevision;

  // 动作 A 开始：先注册并写解析表
  const actionA = `act-${lp}-aaaaaaaa`;
  emit('action.registered', {
    actionId: actionA,
    turn: 1,
    callIndex: 0,
    callId: 'call-a',
    tool: 'bash',
    args: { command: `jsonq '[1,2,3]'`, expect: { statement: 'x' }, cwd: null, timeoutMs: 30000 },
    cwd: ws,
    timeoutMs: 30000,
    envDigest: 'sha256:' + '1'.repeat(64),
  });
  engine.writeResolve({ actionId: actionA, sessionId: 'ses-test', runId: 'run-test' });
  const resolvePathA = path.join(ws, '.rsi', 'tmp', 'resolve', `${actionA}.json`);
  const resolveA = JSON.parse(fs.readFileSync(resolvePathA, 'utf8'));
  assert.equal(resolveA.tools.jsonq.version, '1.0.0');
  assert.equal(resolveA.tools.jsonq.state, 'stable');
  assert.equal(resolveA.registryRevision, rev1);

  // A 仍在进行中：边界之外把注册表切到 v2（发布/采纳/swap）
  await publishTrial(ws, engine, emit, ledger, { version: '2.0.0', suffix: 'a0000002', promoteStable: false });
  const rev2 = ofType(eventsOf(ws), 'tool.registry.swapped').at(-1).data.registryRevision;
  assert.ok(rev2 > rev1, 'revision 单调递增');
  // A 的解析文件未变
  assert.deepEqual(JSON.parse(fs.readFileSync(resolvePathA, 'utf8')), resolveA);

  // A 的后续工具调用仍走 v1（不重写解析表）
  const runA = runBashCommand(ws, bashPath, actionA, `jsonq '[1,2,3]'`);
  assert.equal(runA.status, 0);
  assert.equal(runA.stdout, '3');
  emitActionResult(emit, { actionId: actionA, stdoutText: runA.stdout, stderrText: runA.stderr, exitCode: 0, verdict: 'met' });
  await engine.testHooks.consumeRequests();
  let inv = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(inv.data.version, '1.0.0', 'in-flight 动作必须固定启动时版本');
  assert.equal(inv.data.registryRevision, rev1);
  assert.equal(inv.data.actionId, actionA);

  // 新动作 B：解析表带新 revision，调用报 v2
  const actionB = `act-${lp}-bbbbbbbb`;
  const rb = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'`, actionId: actionB });
  assert.equal(rb.runResult.status, 0);
  inv = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(inv.data.version, '2.0.0');
  assert.equal(inv.data.stateAtInvoke, 'trial');
  assert.equal(inv.data.registryRevision, rev2);
  assert.equal(inv.data.actionId, actionB);
  const resolveB = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tmp', 'resolve', `${actionB}.json`), 'utf8'));
  assert.equal(resolveB.registryRevision, rev2);
  assert.equal(resolveB.tools.jsonq.version, '2.0.0');

  // candidate 从未出现在任何 revision 的 entries
  for (const s of ofType(eventsOf(ws), 'tool.registry.swapped')) {
    for (const e of Object.values(s.data.entries)) {
      assert.ok(['trial', 'stable'].includes(e.state), `entries 只能含 trial/stable：${e.state}`);
    }
  }
  close();
});

test('加载失败隔离与 stable 保底：依赖/exec 失败 → load.failed + quarantine + rollback(v1) + swap；下一步仍调 v1；重启不复活', async () => {
  const ws = makeWs(root, 'loadfail');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await publishTrial(ws, engine, emit, ledger, { version: '1.0.0', suffix: 'b0000001', promoteStable: true });
  // 用“发布时存在的依赖命令随后消失”制造真正的加载/exec 失败（跨平台）。
  const fake = makeFakeCommand('rsi-fail-dep');
  fake.install();
  try {
    await publishTrial(ws, engine, emit, ledger, {
      version: '2.0.0',
      suffix: 'b0000002',
      source: jsonqSource(),
      promoteStable: false,
      manifestOverrides: { requires: { commands: ['rsi-fail-dep'] } },
    });
  } finally {
    fake.restore();
  }
  fake.remove();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(r.runResult.status, 127);
  const firstInv = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(firstInv.data.version, '2.0.0');
  assert.equal(firstInv.data.outcome, 'spawn_error');

  engine.testHooks.applyLifecycleRules({ atRunEnd: false });
  engine.testHooks.maybeSwapRegistry({ reason: 'load_failed' });
  engine.ensureShims();
  const evs = eventsOf(ws);
  const loadFailed = ofType(evs, 'tool.load.failed');
  assert.equal(loadFailed.length, 1);
  assert.equal(loadFailed[0].data.tool, 'jsonq');
  assert.equal(loadFailed[0].data.version, '2.0.0');
  assert.equal(loadFailed[0].data.phase, 'start');
  assert.equal(loadFailed[0].data.reason, 'spawn_error');
  assert.equal(loadFailed[0].data.quarantined, true);
  assert.ok(loadFailed[0].data.quarantineId);
  assert.equal(typeof loadFailed[0].data.registryRevision, 'number');
  const markerPath = quarantineMarkerPath(ws, 'jsonq', '2.0.0');
  assert.ok(fs.existsSync(markerPath));
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.equal(marker.failedEventId, loadFailed[0].id);
  assert.equal(marker.quarantineId, loadFailed[0].data.quarantineId);
  const rollback = ofType(evs, 'tool.rollback').at(-1);
  assert.equal(rollback.data.fromVersion, '2.0.0');
  assert.equal(rollback.data.toVersion, '1.0.0');
  assert.equal(rollback.data.reason, 'load_failed');
  const swap = ofType(evs, 'tool.registry.swapped').at(-1);
  assert.equal(swap.data.reason, 'load_failed');
  assert.equal(swap.data.entries.jsonq.version, '1.0.0');
  assert.equal(swap.data.entries.jsonq.state, 'stable');
  const cache = readRegistryCache(ws);
  assert.equal(cache.entries.jsonq.version, '1.0.0');
  assert.ok(cache.quarantined.jsonq.some((q) => q.version === '2.0.0'));

  // 内核继续运行：下一个动作普通名调用落到 v1
  const next = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(next.runResult.status, 0);
  assert.equal(next.runResult.stdout, '3');
  const inv2 = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(inv2.data.version, '1.0.0');
  assert.equal(inv2.data.stateAtInvoke, 'stable');
  assert.equal(inv2.data.outcome, 'completed');
  close();

  // 重启：quarantine 不复活、注册表不重写、entries 仍指向 v1
  const swapCountBefore = ofType(eventsOf(ws), 'tool.registry.swapped').length;
  const boot2 = await makeTestEngine(ws, { sessionId: 'ses-boot', runId: 'run-boot', boot: true });
  await boot2.engine.boundary({ atRunEnd: false });
  const evs2 = eventsOf(ws);
  assert.equal(ofType(evs2, 'tool.registry.swapped').length, swapCountBefore, '缓存一致时重启不重写注册表');
  const cache2 = readRegistryCache(ws);
  assert.equal(cache2.entries.jsonq.version, '1.0.0');
  assert.ok(cache2.quarantined.jsonq.some((q) => q.version === '2.0.0'));
  assert.ok(fs.existsSync(markerPath), '标记保留');
  const resolve = (() => {
    boot2.engine.writeResolve({ actionId: `act-${boot2.engine.ledgerPrefix}-cccccccc`, sessionId: 'ses-boot', runId: 'run-boot' });
    return JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tmp', 'resolve', `act-${boot2.engine.ledgerPrefix}-cccccccc.json`), 'utf8'));
  })();
  assert.equal(resolve.tools.jsonq.version, '1.0.0');
  assert.equal(resolve.tools.jsonq.state, 'stable');
  boot2.close();

  // quarantine 可见性：tool show / status / audit
  const show = spawnSync(process.execPath, [CLI_PATH, 'tool', 'show', 'jsonq', '--version', '2.0.0', '--json', '--workspace', ws], { encoding: 'utf8' });
  assert.equal(show.status, 0, show.stderr);
  const showJson = JSON.parse(show.stdout);
  assert.equal(showJson.version.quarantined, true);
  assert.equal(showJson.version.health, 'quarantined');
  assert.equal(showJson.version.quarantineReason, 'spawn_error');
  assert.equal(showJson.version.quarantinePhase, 'start');
  assert.equal(showJson.version.quarantineFailedEventId, loadFailed[0].id);
  assert.equal(showJson.version.quarantineId, loadFailed[0].data.quarantineId);
  const status = spawnSync(process.execPath, [CLI_PATH, 'status', '--json', '--workspace', ws], { encoding: 'utf8' });
  assert.equal(status.status, 0);
  const statusJson = JSON.parse(status.stdout);
  const ver = statusJson.tools.find((t) => t.name === 'jsonq').versions.find((v) => v.version === '2.0.0');
  assert.equal(ver.quarantined, true);
  assert.equal(ver.quarantineReason, 'spawn_error');
  assert.equal(ver.quarantinePhase, 'start');
  assert.equal(ver.quarantineFailedEventId, loadFailed[0].id);
  assert.equal(ver.quarantineId, loadFailed[0].data.quarantineId);
  assert.ok(
    statusJson.registry.quarantined.jsonq.some(
      (q) => q.version === '2.0.0' && q.failedEventId === loadFailed[0].id && q.phase === 'start' && q.quarantineId === loadFailed[0].data.quarantineId,
    ),
  );
  const audit = spawnSync(process.execPath, [CLI_PATH, 'audit', 'jsonq', '--json', '--workspace', ws], { encoding: 'utf8' });
  assert.equal(audit.status, 0);
  const auditJson = JSON.parse(audit.stdout);
  const types = auditJson.events.map((e) => e.type);
  assert.ok(types.includes('tool.load.failed'));
  assert.ok(types.includes('tool.registry.swapped'));
  assert.ok(types.includes('tool.invoked'));
  const lf = auditJson.events.find((e) => e.type === 'tool.load.failed');
  assert.equal(lf.data.quarantineId, loadFailed[0].data.quarantineId);
});

test('坏哈希在 swap 前失败：v2 快照被改 → phase=integrity 的 load.failed/quarantine，仍保留 v1', async () => {
  const ws = makeWs(root, 'buildfail');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await publishTrial(ws, engine, emit, ledger, { version: '1.0.0', suffix: 'c0000001', promoteStable: true });
  // 发布 v2 trial：consumeRequests 已写 adopted/lifecycle，但先不 swap
  const intentId = emitOpenIntentAndTrialPlan(emit, ledger, 'jsonq', 'c0000002');
  createToolVersion(ws, { name: 'jsonq', version: '2.0.0', intentId, source: jsonqSource() });
  const reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '2.0.0' }, origin: {} });
  await engine.testHooks.consumeRequests();
  // 在注册表 swap 之前破坏 v2 的文件哈希
  fs.appendFileSync(path.join(versionDir(ws, 'jsonq', '2.0.0'), 'main.mjs'), '\n// corrupt\n');
  engine.testHooks.healActiveIntegrity();
  engine.testHooks.maybeSwapRegistry({ reason: 'load_failed' });
  const evs = eventsOf(ws);
  const lf = ofType(evs, 'tool.load.failed').filter((e) => e.data.version === '2.0.0').at(-1);
  assert.ok(lf);
  assert.equal(lf.data.phase, 'integrity');
  assert.equal(lf.data.quarantined, true);
  assert.ok(fs.existsSync(quarantineMarkerPath(ws, 'jsonq', '2.0.0')));
  const swap = ofType(evs, 'tool.registry.swapped').at(-1);
  assert.equal(swap.data.entries.jsonq.version, '1.0.0');
  assert.equal(swap.data.entries.jsonq.state, 'stable');
  // 下一次动作仍调 v1
  engine.ensureShims();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(r.runResult.status, 0);
  assert.equal(ofType(eventsOf(ws), 'tool.invoked').at(-1).data.version, '1.0.0');
  assert.ok(reqId);
  close();
});

test('无 previousStable：加载/exec 失败后退休、条目移除、普通名调用 127，内核不退出', async () => {
  const ws = makeWs(root, 'nofallback');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const fake = makeFakeCommand('rsi-fail-dep2');
  fake.install();
  try {
    await publishTrial(ws, engine, emit, ledger, {
      version: '1.0.0',
      suffix: 'd0000001',
      source: jsonqSource(),
      promoteStable: true,
      manifestOverrides: { requires: { commands: ['rsi-fail-dep2'] } },
    });
  } finally {
    fake.restore();
  }
  fake.remove();
  const r = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(r.runResult.status, 127);
  engine.testHooks.applyLifecycleRules({ atRunEnd: false });
  engine.testHooks.maybeSwapRegistry({ reason: 'load_failed' });
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'tool.load.failed').length, 1);
  const retired = ofType(evs, 'tool.lifecycle').filter((e) => e.data.to === 'retired').at(-1);
  assert.equal(retired.data.reason, 'load_failed');
  assert.equal(retired.data.health, undefined);
  const swap = ofType(evs, 'tool.registry.swapped').at(-1);
  assert.ok(!swap.data.entries.jsonq);
  engine.ensureShims();
  const next = await invokeToolAction(engine, emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(next.runResult.status, 127);
  close();
});

test('M1：registry 缓存 revision 领先账本一次 swap 时，boot 从账本重建并写新 swap，tool.invoked 不被 mismatch 拒绝', async () => {
  const ws = makeWs(root, 'cache-ahead');
  const prep = await makeTestEngine(ws, { boot: true });
  await publishTrial(ws, prep.engine, prep.emit, prep.ledger, { version: '1.0.0', suffix: 'e1000001', promoteStable: true });
  const cache0 = readRegistryCache(ws);
  const ledgerRev = ofType(eventsOf(ws), 'tool.registry.swapped').at(-1).data.registryRevision;
  assert.equal(cache0.revision, ledgerRev);
  // 模拟“缓存已写 rev+1、swap 事件尚未写”的崩溃状态（内容与账本相同）
  const ahead = { ...cache0, revision: cache0.revision + 1 };
  ahead.sha256 = registryShaOf(ahead);
  fs.writeFileSync(registryPath(ws), `${JSON.stringify(ahead)}\n`, 'utf8');
  const swapsBefore = ofType(eventsOf(ws), 'tool.registry.swapped').length;
  prep.close();
  const boot = await makeTestEngine(ws, { sessionId: 'ses-boot', runId: 'run-boot', boot: true });
  const evs = eventsOf(ws);
  const swaps = ofType(evs, 'tool.registry.swapped');
  assert.equal(swaps.length, swapsBefore + 1, '领先缓存必须触发 boot_rebuild');
  assert.equal(swaps.at(-1).data.reason, 'boot_rebuild');
  assert.ok(swaps.at(-1).data.registryRevision > ahead.revision, `重建 revision 必须大于缓存 revision: got=${swaps.at(-1).data.registryRevision} ahead=${ahead.revision} n=${swaps.length} reasons=${swaps.map((x) => x.data.reason).join('/')}`);
  assert.equal(boot.engine.registry.revision, swaps.at(-1).data.registryRevision);
  await boot.engine.boundary({ atRunEnd: false });
  const r = await invokeToolAction(boot.engine, boot.emit, ws, bashPath, { command: `jsonq '[1,2,3]'` });
  assert.equal(r.runResult.status, 0, r.runResult.stderr);
  const inv = ofType(eventsOf(ws), 'tool.invoked').at(-1);
  assert.equal(inv.data.version, '1.0.0');
  assert.ok(!ofType(eventsOf(ws), 'submission.rejected').some((e) => e.data.reason === 'registry_revision_mismatch'));
  boot.close();
});
