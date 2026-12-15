import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { createM1aEngine, submitRequest } from '../src/kernel/requests.mjs';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { normalizeConfig } from '../src/kernel/config.mjs';
import { projectUiPlugins, uiRegistryPath, verifyUiVersionDir } from '../src/kernel/plugins.mjs';
import { localConfig } from './helpers.mjs';
import { makeTempDir, removeTempDir, writeUiPluginStaging } from './m1e-helpers.mjs';

const REPO_ROOT = process.cwd();

function writeUiOracleSuite(dir, { fileName = 'suite.mjs', expect = 'FAKE-UI-SNAPSHOT' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const script = `// 测试用 UI oracle 套件：以固定尺寸/时间运行候选 entry --snapshot，比较输出；不访问网络。
import { execFileSync } from 'node:child_process';
const entry = process.env.RSI_UI_CANDIDATE_ENTRY;
const name = process.env.RSI_UI_NAME;
const version = process.env.RSI_UI_VERSION;
let ok = false;
let out = '';
try {
  out = execFileSync(process.execPath, [entry, '--snapshot', '--width', '80', '--height', '24', '--color', 'never', '--now', '2026-01-02T03:04:05.000Z'], { encoding: 'utf8', timeout: 10000 });
  ok = out === ${JSON.stringify(expect + '\n')} && !/\\u001b/.test(out) && name === 'tui' && typeof version === 'string';
} catch (err) {
  ok = false;
}
console.log('RSI_ORACLE_RESULT ' + JSON.stringify({ schema: 'rsi.oracle-result/1', passed: ok ? 1 : 0, total: 1, tasks: [{ id: 'candidate-snapshot', ok }], negative: { total: 1, failed: 1 } }));
`;
  fs.writeFileSync(path.join(dir, fileName), script, 'utf8');
  return {
    suiteId: 'ui-suite',
    kind: 'ui',
    argv: [process.execPath, fileName],
    cwd: dir,
    files: [fileName],
    timeoutMs: 30000,
  };
}

async function makeEngine(ws, { oracles = [] } = {}) {
  const dataDir = path.join(ws, '.rsi');
  const ledger = await openLedger({ dir: dataDir, workspace: ws });
  const emit = (type, data, opts = {}) =>
    ledger.append({ type, actor: opts.actor ?? { kind: 'kernel', id: 'main' }, data, sessionId: opts.sessionId ?? null, runId: opts.runId ?? null }, { fsync: false });
  const mainConfig = normalizeConfig({ ...localConfig(ws) });
  const engine = createM1aEngine({
    ws,
    dataDir,
    ledger,
    config: normalizeM1aConfig({ eval: { oracles } }),
    bashPath: 'bash',
    installRoot: REPO_ROOT,
    sessionId: 'ses-00000000-00000001',
    runId: 'run-00000000-00000001',
    emit,
    mainConfig,
  });
  await engine.boot();
  return { engine, ledger, emit, close: () => ledger.close() };
}

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

async function prepareIntent(ws, engine, emit, text = 'UI 插件实现') {
  const hint = emit('human.hint', { kind: 'constraint', text, persistence: 'session', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' } });
  submitRequest(ws, { kind: 'intent.submit', payload: { title: text, trigger: { type: 'human_hint', refs: [hint.id] } }, origin: {} });
  await engine.boundary({ atRunEnd: false });
  const intent = eventsOf(ws).find((e) => e.type === 'intent.created');
  assert.ok(intent, 'intent.created');
  return intent.data.intentId;
}

async function planAndPublish(ws, engine, { intentId, mode, suiteId = null, version = '2.0.0' }) {
  submitRequest(ws, { kind: 'verification.plan', payload: { intentId, plugin: 'tui', mode, ...(suiteId ? { suiteId } : {}) }, origin: {} });
  await engine.boundary({ atRunEnd: false });
  submitRequest(ws, { kind: 'plugin.publish', payload: { name: 'tui', version }, origin: {} });
  await engine.boundary({ atRunEnd: false });
}

test('UI oracle 采纳链：plugin.publish 快照 → oracle met → change.adopted(oracle) → lifecycle(candidate→stable) → enabled(workspace) → registry swap', async () => {
  const root = makeTempDir('m1e-ui-adopt');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    writeUiPluginStaging({ workspace: ws, version: '2.0.0' });
    const oracle = writeUiOracleSuite(path.join(ws, 'oracle-ui'));
    const { engine, emit, close } = await makeEngine(ws, { oracles: [oracle] });
    try {
      const intentId = await prepareIntent(ws, engine, emit);
      await planAndPublish(ws, engine, { intentId, mode: 'oracle', suiteId: 'ui-suite' });
    } finally {
      close();
    }
    const evs = eventsOf(ws);
    const plan = ofType(evs, 'verification.plan')[0];
    assert.equal(plan.data.target.kind, 'ui');
    assert.equal(plan.data.target.name, 'tui');
    assert.equal(plan.data.variable, 'plugin:ui:tui');
    assert.equal(plan.data.oracle.kind, undefined, 'oracle 封存不含 kind 字段（由套件注册决定）');
    assert.equal(plan.data.oracle.suiteId, 'ui-suite');
    const proposed = ofType(evs, 'change.proposed')[0];
    assert.equal(proposed.data.kind, 'ui');
    assert.deepEqual(proposed.data.target, { kind: 'ui', name: 'tui', version: '2.0.0' });
    assert.equal(proposed.data.variable, 'plugin:ui:tui');
    assert.equal(proposed.data.stagingPath, '.rsi/staging/plugins/ui/tui/2.0.0');
    assert.match(proposed.data.candidate.manifestSha256, /^sha256:[0-9a-f]{64}$/);
    assert.match(proposed.data.candidate.filesSha256, /^sha256:[0-9a-f]{64}$/);
    assert.match(proposed.data.candidate.snapshotSha256, /^sha256:[0-9a-f]{64}$/);
    // 版本目录落盘且 integrity 自洽
    const versionDir = path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'versions', '2.0.0');
    assert.ok(fs.existsSync(path.join(versionDir, 'manifest.json')));
    const vcheck = verifyUiVersionDir({ dir: versionDir, name: 'tui', version: '2.0.0', layer: 'workspace' });
    assert.equal(vcheck.ok, true, vcheck.errors?.join('; '));
    assert.equal(vcheck.integrity.manifestSha256, proposed.data.candidate.manifestSha256);
    assert.equal(vcheck.integrity.filesSha256, proposed.data.candidate.filesSha256);
    assert.equal(vcheck.integrity.snapshotSha256, proposed.data.candidate.snapshotSha256);
    // verification run/verdict + 采纳
    const run = ofType(evs, 'verification.run')[0];
    assert.ok(run, 'verification.run');
    assert.equal(run.data.target?.kind, 'ui');
    assert.equal(run.data.candidateResult.passed, 1);
    const verdict = ofType(evs, 'verification.verdict')[0];
    assert.equal(verdict.data.verdict, 'met');
    const adopted = ofType(evs, 'change.adopted')[0];
    assert.equal(adopted.data.mode, 'oracle');
    assert.equal(adopted.data.oracleMet, true);
    assert.equal(adopted.data.stage, 'stable');
    assert.equal(adopted.data.kind, 'ui');
    const lifecycle = ofType(evs, 'plugin.lifecycle').find((e) => e.data.version === '2.0.0');
    assert.ok(lifecycle);
    assert.equal(lifecycle.data.from, 'candidate');
    assert.equal(lifecycle.data.to, 'stable');
    assert.equal(lifecycle.data.reason, 'oracle_met');
    assert.equal(lifecycle.data.layer, 'workspace');
    assert.equal(lifecycle.data.changeId, adopted.data.changeId);
    assert.equal(lifecycle.data.verificationId, verdict.data.verificationId);
    assert.equal(lifecycle.data.manifestSha256, proposed.data.candidate.manifestSha256);
    const enabled = ofType(evs, 'plugin.enabled').find((e) => e.data.version === '2.0.0');
    assert.ok(enabled);
    assert.equal(enabled.data.layer, 'workspace');
    assert.equal(enabled.data.reason, 'oracle_met');
    assert.deepEqual(enabled.data.previous, { plugin: 'tui', version: '1.0.0', layer: 'builtin' });
    assert.ok(enabled.data.refs.includes(adopted.data.changeId));
    const swapped = ofType(evs, 'plugin.registry.swapped').at(-1);
    assert.ok(swapped);
    assert.equal(swapped.data.reason, 'lifecycle');
    assert.equal(swapped.data.active.version, '2.0.0');
    assert.equal(swapped.data.active.layer, 'workspace');
    assert.equal(swapped.data.active.state, 'stable');
    const reg = JSON.parse(fs.readFileSync(uiRegistryPath(ws), 'utf8'));
    assert.equal(reg.revision, swapped.data.registryRevision);
    assert.equal(reg.sha256, swapped.data.registrySha256);
    // intent 满足；active 为 workspace stable
    assert.ok(ofType(evs, 'intent.state').some((e) => e.data.to === 'satisfied'));
    const proj = projectUiPlugins({ workspace: ws, rsiHome: mainHome(ws), installRoot: REPO_ROOT, events: evs });
    assert.equal(proj.ui.active.layer, 'workspace');
    assert.equal(proj.ui.active.version, '2.0.0');
    assert.equal(proj.ui.active.state, 'stable');
    assert.ok(proj.ui.fallbackChain.some((c) => c.layer === 'builtin' && c.version === '1.0.0'), '回退链含 builtin 基线');
    // 同一版本再次发布被拒（不覆盖）
    const { engine: engine2, emit: emit2, close: close2 } = await makeEngine(ws, { oracles: [oracle] });
    try {
      const hint2 = emit2('human.hint', { kind: 'constraint', text: 'again', persistence: 'session', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' } });
      submitRequest(ws, { kind: 'intent.submit', payload: { title: 'again', trigger: { type: 'human_hint', refs: [hint2.id] } }, origin: {} });
      await engine2.boundary({ atRunEnd: false });
      const intent2 = eventsOf(ws).filter((e) => e.type === 'intent.created').at(-1).data.intentId;
      submitRequest(ws, { kind: 'verification.plan', payload: { intentId: intent2, plugin: 'tui', mode: 'trial' }, origin: {} });
      await engine2.boundary({ atRunEnd: false });
      submitRequest(ws, { kind: 'plugin.publish', payload: { name: 'tui', version: '2.0.0' }, origin: {} });
      await engine2.boundary({ atRunEnd: false });
    } finally {
      close2();
    }
    const rejected = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.kind === 'plugin.publish');
    assert.ok(rejected, '同版本重复发布被拒');
    assert.equal(rejected.data.reason, 'version_exists');
  } finally {
    removeTempDir(root);
  }
});

test('无 oracle 的 UI 候选只 trial（永不自动 stable）；trial 后 register/adopt 链、registry/active 投影一致', async () => {
  const root = makeTempDir('m1e-ui-trial');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    writeUiPluginStaging({ workspace: ws, version: '2.0.0' });
    const { engine, emit, close } = await makeEngine(ws);
    try {
      const intentId = await prepareIntent(ws, engine, emit, 'UI trial');
      await planAndPublish(ws, engine, { intentId, mode: 'trial' });
    } finally {
      close();
    }
    const evs = eventsOf(ws);
    const plan = ofType(evs, 'verification.plan')[0];
    assert.equal(plan.data.mode, 'trial');
    assert.equal(plan.data.target.kind, 'ui');
    const adopted = ofType(evs, 'change.adopted')[0];
    assert.equal(adopted.data.mode, 'trial');
    assert.equal(adopted.data.oracleMet, false);
    assert.equal(adopted.data.stage, 'trial');
    assert.equal(ofType(evs, 'verification.run').length, 0, 'trial 不跑 oracle');
    const lifecycle = ofType(evs, 'plugin.lifecycle').find((e) => e.data.version === '2.0.0');
    assert.equal(lifecycle.data.to, 'trial');
    assert.equal(lifecycle.data.reason, 'trial_only');
    assert.ok(ofType(evs, 'plugin.enabled').some((e) => e.data.version === '2.0.0' && e.data.layer === 'workspace'));
    assert.equal(ofType(evs, 'plugin.lifecycle').some((e) => e.data.to === 'stable'), false, '无 oracle 永不自动 stable');
    assert.ok(ofType(evs, 'plugin.registry.swapped').some((e) => e.data.active?.version === '2.0.0' && e.data.active?.state === 'trial'));
    const proj = projectUiPlugins({ workspace: ws, rsiHome: mainHome(ws), installRoot: REPO_ROOT, events: evs });
    assert.equal(proj.ui.active.version, '2.0.0');
    assert.equal(proj.ui.active.state, 'trial');
    // 重复 publish 到未消费的新 plan（同版本）仍被拒 version_exists
    const { engine: engine2, emit: emit2, close: close2 } = await makeEngine(ws);
    try {
      const hint2 = emit2('human.hint', { kind: 'constraint', text: 'dup', persistence: 'session', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' } });
      submitRequest(ws, { kind: 'intent.submit', payload: { title: 'dup', trigger: { type: 'human_hint', refs: [hint2.id] } }, origin: {} });
      await engine2.boundary({ atRunEnd: false });
      const intent2 = eventsOf(ws).filter((e) => e.type === 'intent.created').at(-1).data.intentId;
      submitRequest(ws, { kind: 'verification.plan', payload: { intentId: intent2, plugin: 'tui', mode: 'trial' }, origin: {} });
      await engine2.boundary({ atRunEnd: false });
      submitRequest(ws, { kind: 'plugin.publish', payload: { name: 'tui', version: '2.0.0' }, origin: {} });
      await engine2.boundary({ atRunEnd: false });
    } finally {
      close2();
    }
    assert.ok(ofType(eventsOf(ws), 'submission.rejected').some((e) => e.data.reason === 'version_exists'));
    assert.equal(ofType(eventsOf(ws), 'plugin.lifecycle').some((e) => e.data.to === 'stable'), false);
  } finally {
    removeTempDir(root);
  }
});

test('UI oracle violated：change.rejected、无 lifecycle/enabled、active 保持 builtin；registry 不改', async () => {
  const root = makeTempDir('m1e-ui-violated');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    // 候选输出与套件期望不符
    writeUiPluginStaging({ workspace: ws, version: '2.0.0', source: "process.stdout.write('WRONG-SNAPSHOT\\n');\nprocess.exit(0);\n" });
    const oracle = writeUiOracleSuite(path.join(ws, 'oracle-ui'));
    const { engine, emit, close } = await makeEngine(ws, { oracles: [oracle] });
    try {
      const intentId = await prepareIntent(ws, engine, emit, 'UI violated');
      await planAndPublish(ws, engine, { intentId, mode: 'oracle', suiteId: 'ui-suite' });
    } finally {
      close();
    }
    const evs = eventsOf(ws);
    const run = ofType(evs, 'verification.run')[0];
    assert.ok(run);
    assert.equal(run.data.candidateResult.passed, 0);
    const verdict = ofType(evs, 'verification.verdict')[0];
    assert.equal(verdict.data.verdict, 'violated');
    const rejected = ofType(evs, 'change.rejected')[0];
    assert.ok(rejected);
    assert.equal(rejected.data.kind, 'ui');
    assert.equal(rejected.data.reason, 'verification_violated');
    assert.equal(ofType(evs, 'change.adopted').length, 0, 'violated 不采纳');
    assert.equal(ofType(evs, 'plugin.lifecycle').some((e) => e.data.version === '2.0.0'), false, '候选不进入 active');
    assert.equal(ofType(evs, 'plugin.enabled').length, 0);
    const proj = projectUiPlugins({ workspace: ws, rsiHome: mainHome(ws), installRoot: REPO_ROOT, events: evs });
    assert.equal(proj.ui.active.layer, 'builtin');
    assert.equal(proj.ui.active.version, '1.0.0');
    // 快照目录保留可审计
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'versions', '2.0.0', 'manifest.json')));
  } finally {
    removeTempDir(root);
  }
});

function mainHome(ws) {
  return path.join(ws, '.rsi-home');
}

test('CLI：rsi plugin publish 写 plugin.publish 请求；rsi verify plan --plugin 写 verification.plan{target ui}；互斥/缺参给用法错误', async () => {
  const { runCli } = await import('./m1e-helpers.mjs');
  const root = makeTempDir('m1e-ui-cli');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const env = { ...process.env, RSI_HOME: path.join(root, 'home') };
    const pub = runCli(['plugin', 'publish', 'tui', '2.0.0', '--workspace', ws, '--json'], { ws, env });
    assert.equal(pub.status, 0, `stdout=${pub.stdout}\nstderr=${pub.stderr}`);
    const pubOut = JSON.parse(pub.stdout.trim().split('\n').pop());
    assert.equal(pubOut.kind, 'plugin.publish');
    assert.match(pubOut.requestId, /^req-/);
    const pubFile = path.join(ws, '.rsi', 'requests', `${pubOut.requestId}.json`);
    const pubReq = JSON.parse(fs.readFileSync(pubFile, 'utf8'));
    assert.equal(pubReq.kind, 'plugin.publish');
    assert.deepEqual(pubReq.payload, { name: 'tui', version: '2.0.0' });
    const intentId = 'int-00000000-00000001';
    const plan = runCli(['verify', 'plan', '--intent', intentId, '--plugin', 'tui', '--mode', 'oracle', '--suite', 'ui-suite', '--workspace', ws], { ws, env });
    assert.equal(plan.status, 0, `stdout=${plan.stdout}\nstderr=${plan.stderr}`);
    const planRequestId = plan.stdout.trim().split('\n').pop();
    assert.match(planRequestId, /^req-/);
    const planReq = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'requests', `${planRequestId}.json`), 'utf8'));
    assert.equal(planReq.kind, 'verification.plan');
    assert.deepEqual(planReq.payload, { intentId, plugin: 'tui', mode: 'oracle', suiteId: 'ui-suite' });
    // 两个目标同时给：用法错误
    const both = runCli(['verify', 'plan', '--intent', intentId, '--plugin', 'tui', '--tool', 'jsonq', '--mode', 'trial', '--workspace', ws], { ws, env });
    assert.equal(both.status, 2);
    assert.match(both.stderr, /只能指定/);
    // 缺参数
    const missing = runCli(['plugin', 'publish', 'tui', '--workspace', ws], { ws, env });
    assert.equal(missing.status, 2);
    // 不合法插件名
    const badName = runCli(['verify', 'plan', '--intent', intentId, '--plugin', 'Bad_Name', '--mode', 'trial', '--workspace', ws], { ws, env });
    assert.equal(badName.status, 2);
  } finally {
    removeTempDir(root);
  }
});
