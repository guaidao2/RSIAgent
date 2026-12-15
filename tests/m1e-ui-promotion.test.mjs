// 自改进全链路无人工审批：UI 插件 publish（请求自带 ui oracle）→ stable → 真实 run 证据 → promotion.propose → 全局。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeConfig } from '../src/kernel/config.mjs';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { createM1aEngine, submitRequest } from '../src/kernel/requests.mjs';
import { makeTempDir, removeTempDir, localConfig } from './helpers.mjs';
import { writeUiPluginStaging } from './m1e-helpers.mjs';
import { readGlobalLedger } from './m1c-helpers.mjs';
import { emitActionEvents } from './m1a-helpers.mjs';

const REPO_ROOT = process.cwd();

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}
function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

function writeUiOracleSuite(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const script = `// 测试用 UI oracle：只按协议报告通过；不访问网络。
console.log('RSI_ORACLE_RESULT ' + JSON.stringify({ schema: 'rsi.oracle-result/1', passed: 1, total: 1, tasks: [{ id: 'candidate-snapshot', ok: true }], negative: { total: 1, failed: 1 } }));
`;
  fs.writeFileSync(path.join(dir, 'suite.mjs'), script, 'utf8');
}

async function makeEngine(ws, home) {
  const dataDir = path.join(ws, '.rsi');
  const ledger = await openLedger({ dir: dataDir, workspace: ws });
  const emit = (type, data, opts = {}) =>
    ledger.append(
      { type, actor: opts.actor ?? { kind: 'kernel', id: 'main' }, data, sessionId: opts.sessionId ?? 'ses-00000000-00000001', runId: opts.runId ?? 'run-00000000-00000001' },
      { fsync: false },
    );
  const mainConfig = normalizeConfig({ ...localConfig(ws, { rsiHome: home }) });
  const engine = createM1aEngine({
    ws,
    dataDir,
    ledger,
    config: normalizeM1aConfig({}),
    bashPath: 'bash',
    installRoot: REPO_ROOT,
    sessionId: 'ses-00000000-00000001',
    runId: 'run-00000000-00000001',
    emit,
    mainConfig,
  });
  await engine.boot();
  return { engine, emit, close: () => ledger.close() };
}

async function consume(engine) {
  await engine.testHooks.consumeRequests();
}

test('UI 插件自改进无人工步骤：publish+请求自带 oracle→stable→3 runs/2 sessions→晋升全局；不足被拒', async () => {
  const root = makeTempDir('m1e-ui-promote');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const home = path.join(root, 'home');
    writeUiPluginStaging({ workspace: ws, version: '2.0.0' });
    writeUiOracleSuite(path.join(ws, 'oracle-ui'));
    const { engine, emit, close } = await makeEngine(ws, home);
    try {
      const lp = eventsOf(ws).find((e) => e.type === 'ledger.genesis')?.data?.ledgerId?.slice(4) ?? '00000000';
      const actionId = `act-${lp}-91000001`;
      emitActionEvents(emit, { actionId, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000001', verdict: 'violated' });
      submitRequest(ws, {
        kind: 'intent.submit',
        payload: { title: 'UI 插件自改进', trigger: { type: 'expectation_violated', refs: [actionId] } },
        origin: {},
      });
      await consume(engine);
      const intentId = ofType(eventsOf(ws), 'intent.created').at(-1).data.intentId;

      const oracle = { suiteId: 'ui-req', kind: 'ui', argv: ['node', 'suite.mjs'], cwd: 'oracle-ui', files: ['suite.mjs'], timeoutMs: 30000 };
      submitRequest(ws, { kind: 'verification.plan', payload: { intentId, plugin: 'tui', mode: 'oracle', suiteId: 'ui-req', oracle }, origin: {} });
      await consume(engine);
      let plan = ofType(eventsOf(ws), 'verification.plan').at(-1);
      assert.equal(plan.data.oracleSource, 'request', 'UI oracle 可由请求自带');
      submitRequest(ws, { kind: 'plugin.publish', payload: { name: 'tui', version: '2.0.0' }, origin: {} });
      await consume(engine);
      let evs = eventsOf(ws);
      assert.equal(ofType(evs, 'verification.verdict').at(-1).data.verdict, 'met');
      assert.equal(ofType(evs, 'change.adopted').at(-1).data.oracleMet, true);
      const lifecycle = ofType(evs, 'plugin.lifecycle').find((e) => e.data.version === '2.0.0' && e.data.to === 'stable');
      assert.ok(lifecycle, 'plugin stable');
      assert.ok(ofType(evs, 'plugin.enabled').some((e) => e.data.version === '2.0.0' && e.data.layer === 'workspace'));

      // 真实使用不足：晋升请求被评估拒绝（证据条件，不是人工审批）
      submitRequest(ws, { kind: 'promotion.propose', payload: { kind: 'ui', name: 'tui', version: '2.0.0' }, origin: {} });
      await consume(engine);
      evs = eventsOf(ws);
      assert.equal(ofType(evs, 'promotion.adopted').length, 0);
      assert.equal(ofType(evs, 'promotion.rejected').at(-1).data.reason, 'insufficient_real_uses');

      // 无效目标：不存在的工作区 UI 版本被请求入口拒绝
      submitRequest(ws, { kind: 'promotion.propose', payload: { kind: 'ui', name: 'tui', version: '9.9.9' }, origin: {} });
      await consume(engine);
      evs = eventsOf(ws);
      assert.equal(ofType(evs, 'submission.rejected').at(-1).data.reason, 'promotion_target_invalid');

      // 之后的 3 个 run（2 个 session）形成真实使用证据
      const used = [
        ['ses-00000000-0000000a', 'run-a1'],
        ['ses-00000000-0000000a', 'run-a2'],
        ['ses-00000000-0000000b', 'run-b1'],
      ];
      for (const [sessionId, runId] of used) emit('run.started', { goal: '使用 UI 插件' }, { sessionId, runId });
      submitRequest(ws, { kind: 'promotion.propose', payload: { kind: 'ui', name: 'tui', version: '2.0.0' }, origin: {} });
      await consume(engine);
      evs = eventsOf(ws);
      const adopted = ofType(evs, 'promotion.adopted').at(-1);
      assert.ok(adopted, `UI 应成功晋升：${JSON.stringify(ofType(evs, 'promotion.rejected').map((e) => e.data.reason))}`);
      assert.equal(adopted.data.globalRefs.length, 2, 'globalRefs 列出 lifecycle + enabled');
      const gRef = readGlobalLedger({ rsiHome: home, readWaitMs: 0, retry: false });
      const gEvents = gRef.events ?? [];
      const gLife = gEvents.find((e) => e.type === 'plugin.lifecycle' && e.data?.plugin === 'tui' && e.data?.version === '2.0.0');
      const gEn = gEvents.find((e) => e.type === 'plugin.enabled' && e.data?.plugin === 'tui' && e.data?.version === '2.0.0');
      assert.ok(gLife && gEn, '全局 plugin.lifecycle + plugin.enabled');
      assert.equal(gLife.actor.id, 'plugins');
      assert.equal(gEn.actor.id, 'plugins');
      assert.equal(gLife.data.origin.type, 'promotion');
      assert.equal(gEn.data.layer, 'global');
      assert.equal(adopted.data.globalRef.id, gLife.id);
      assert.ok(fs.existsSync(path.join(home, 'plugins', 'ui', 'tui', 'versions', '2.0.0', 'manifest.json')));
    } finally {
      close();
    }
  } finally {
    removeTempDir(root);
  }
});
