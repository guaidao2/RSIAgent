import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, inspectLedger, acquireWorkspaceLock } from '../src/kernel/ledger.mjs';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { runControlTransaction } from '../src/kernel/control-transaction.mjs';
import { reportUiFailure, resolveUiCandidates } from '../src/cli/tui.mjs';
import {
  uiIncidentDir,
  uiRegistryPath,
  readUiRegistryCache,
  projectUiPlugins,
  discoverUiPlugins,
  resolveActiveUi,
  readUiQuarantineMarkers,
} from '../src/kernel/plugins.mjs';
import { localConfig, makeTempDir, removeTempDir } from './helpers.mjs';
import { eventsOf, ofType, writeUiPluginVersion } from './m1e-helpers.mjs';

const REPO_ROOT = process.cwd();

async function seedStableUi(ws, version, { enable = true } = {}) {
  const v = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version });
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
  l.append(
    {
      type: 'plugin.lifecycle',
      actor: { kind: 'kernel', id: 'plugins' },
      data: {
        plugin: 'tui',
        kind: 'ui',
        version,
        from: 'candidate',
        to: 'stable',
        reason: 'oracle_met',
        layer: 'workspace',
        manifestSha256: v.manifest.integrity.manifestSha256,
        filesSha256: v.manifest.integrity.filesSha256,
        snapshotSha256: v.manifest.integrity.snapshotSha256,
      },
    },
    { fsync: true },
  );
  l.close();
  if (enable) {
    const r = await runControlTransaction({
      workspace: ws,
      command: 'plugin.enable',
      args: { name: 'tui', version, channel: 'cli', source: 'cli', verified: true },
      rsiHome: path.join(ws, '.rsi-home'),
      installRoot: REPO_ROOT,
    });
    assert.equal(r.ok, true, JSON.stringify(r.error));
  }
  return v;
}

function incidentFile(ws, incidentId, payload) {
  fs.mkdirSync(uiIncidentDir(ws), { recursive: true });
  const file = path.join(uiIncidentDir(ws), `${incidentId}.json`);
  fs.writeFileSync(file, JSON.stringify({ schema: 'rsi.incident/1', incidentId, ts: new Date().toISOString(), ...payload }), 'utf8');
  return file;
}

test('supervisor 失败处理：锁空闲走受信控制事务（plugin.failed+quarantine+rollback+registry），锁忙只写 incident 不写账本', async () => {
  const root = makeTempDir('m1e-ui-fail');
  try {
    // 锁空闲：workspace 2.0.0 失败一次即 quarantine 并回退 builtin
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    await seedStableUi(ws, '2.0.0');
    const home = path.join(ws, '.rsi-home');
    const env = { ...process.env, RSI_HOME: home };
    const beforeCount = eventsOf(ws).length;
    await reportUiFailure({
      workspace: ws,
      rsiHome: home,
      installRoot: REPO_ROOT,
      env,
      candidate: { name: 'tui', version: '2.0.0', layer: 'workspace' },
      phase: 'runtime',
      reason: 'exit_nonzero',
      exitCode: 3,
      threshold: 1,
      preview: false,
    });
    const evs = eventsOf(ws);
    assert.ok(evs.length > beforeCount);
    const failed = ofType(evs, 'plugin.failed').find((e) => e.data.version === '2.0.0');
    assert.ok(failed, 'plugin.failed');
    assert.equal(failed.data.phase, 'runtime');
    assert.equal(failed.data.reason, 'exit_nonzero');
    assert.equal(failed.data.exitCode, 3);
    assert.equal(failed.data.quarantined, true);
    assert.equal(failed.data.layer, 'workspace');
    assert.equal(failed.data.source, 'ui_supervisor');
    assert.ok(failed.data.quarantineId);
    assert.ok(ofType(evs, 'plugin.lifecycle').some((e) => e.data.version === '2.0.0' && e.data.to === 'quarantined'));
    assert.ok(ofType(evs, 'plugin.rollback').some((e) => e.data.fromVersion === '2.0.0' && e.data.toVersion === '1.0.0' && e.data.toLayer === 'builtin'));
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'quarantine', '2.0.0.json')));
    const proj = projectUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT, events: eventsOf(ws) });
    assert.equal(proj.ui.active.layer, 'builtin');
    assert.ok(proj.ui.quarantined.some((q) => q.version === '2.0.0'));
    // 锁忙：只写 incident；不产生新事件
    const ws2 = path.join(root, 'ws2');
    fs.mkdirSync(ws2, { recursive: true });
    await seedStableUi(ws2, '2.0.0');
    const home2 = path.join(ws2, '.rsi-home');
    const countBefore = eventsOf(ws2).length;
    const lock = acquireWorkspaceLock(ws2);
    try {
      await reportUiFailure({
        workspace: ws2,
        rsiHome: home2,
        installRoot: REPO_ROOT,
        env: { ...process.env, RSI_HOME: home2 },
        candidate: { name: 'tui', version: '2.0.0', layer: 'workspace' },
        phase: 'runtime',
        reason: 'exit_nonzero',
        exitCode: 7,
        threshold: 1,
        preview: false,
      });
    } finally {
      lock.release();
    }
    assert.equal(eventsOf(ws2).length, countBefore, '锁忙时 supervisor 不写账本');
    const incFiles = fs.readdirSync(uiIncidentDir(ws2)).filter((n) => n.endsWith('.json'));
    assert.equal(incFiles.length, 1, '写 incident 文件');
    const inc = JSON.parse(fs.readFileSync(path.join(uiIncidentDir(ws2), incFiles[0]), 'utf8'));
    assert.equal(inc.schema, 'rsi.incident/1');
    assert.equal(inc.plugin, 'tui');
    assert.equal(inc.version, '2.0.0');
    assert.equal(inc.reason, 'exit_nonzero');
    assert.equal(inc.exitCode, 7);
  } finally {
    removeTempDir(root);
  }
});

test('内核维护边界核销 incident：写 plugin.failed{incidentId} 等事件并移入 processed；incidentId 幂等；二次运行不重复', async () => {
  const root = makeTempDir('m1e-incident');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    await seedStableUi(ws, '2.0.0');
    const home = path.join(ws, '.rsi-home');
    const incId = 'inc-1765693200123456-abcdef01';
    const file = incidentFile(ws, incId, { plugin: 'tui', version: '2.0.0', layer: 'workspace', phase: 'start', reason: 'start_timeout', source: 'ui_supervisor' });
    const config = normalizeConfig({ ...localConfig(ws), rsiHome: home, ui: { quarantineAfterFailures: 1 } });
    const model = createScriptedModel([{ text: 'ok1' }]);
    const res = await runAgent({ workspace: ws, config, model, goal: 'incident 核销' });
    assert.equal(res.status, 'idle');
    const evs = eventsOf(ws);
    const failed = ofType(evs, 'plugin.failed').find((e) => e.data.incidentId === incId);
    assert.ok(failed, 'incident 消费为 plugin.failed{incidentId}');
    assert.equal(failed.data.phase, 'start');
    assert.equal(failed.data.reason, 'start_timeout');
    assert.equal(failed.data.quarantined, true, '阈值 1 触发 quarantine');
    assert.ok(ofType(evs, 'plugin.lifecycle').some((e) => e.data.version === '2.0.0' && e.data.to === 'quarantined' && e.data.incidentId === incId));
    assert.ok(ofType(evs, 'plugin.rollback').some((e) => e.data.incidentId === incId && e.data.toVersion === '1.0.0'));
    const proc = path.join(uiIncidentDir(ws), 'processed', `${incId}.json`);
    assert.ok(fs.existsSync(proc), 'incident 移入 processed');
    assert.ok(!fs.existsSync(file));
    assert.equal(projectUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT, events: eventsOf(ws) }).ui.active.layer, 'builtin');
    // 幂等：把同一 incidentId 文件放回，再跑一轮 → 不重复写 plugin.failed
    fs.mkdirSync(uiIncidentDir(ws), { recursive: true });
    fs.writeFileSync(file, fs.readFileSync(proc, 'utf8'), 'utf8');
    const model2 = createScriptedModel([{ text: 'ok2' }]);
    const res2 = await runAgent({ workspace: ws, config, model: model2, goal: 'incident 幂等' });
    assert.equal(res2.status, 'idle');
    assert.equal(ofType(eventsOf(ws), 'plugin.failed').filter((e) => e.data.incidentId === incId).length, 1, '同 incidentId 不重复落事件');
    assert.ok(fs.existsSync(proc), '重复 incident 归档');
  } finally {
    removeTempDir(root);
  }
});

test('boot registry 同步：首次 run 写 plugin.registry.swapped{boot_rebuild}；缓存有效不重复；删除/损坏 registry.json 后重建且 revision 递增', async () => {
  const root = makeTempDir('m1e-registry-boot');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const home = path.join(ws, '.rsi-home');
    const config = normalizeConfig({ ...localConfig(ws), rsiHome: home });
    const run = async (goal) => {
      const res = await runAgent({ workspace: ws, config, model: createScriptedModel([{ text: 'done' }]), goal });
      assert.equal(res.status, 'idle');
    };
    await run('first');
    let swaps = ofType(eventsOf(ws), 'plugin.registry.swapped');
    assert.equal(swaps.length, 1);
    assert.equal(swaps[0].data.reason, 'boot_rebuild');
    assert.equal(swaps[0].data.registryRevision, 1);
    assert.equal(swaps[0].data.active.layer, 'builtin');
    assert.ok(fs.existsSync(uiRegistryPath(ws)));
    assert.equal(readUiRegistryCache(ws)?.revision, 1);
    // 缓存有效：第二次启动不重复写
    await run('second');
    assert.equal(ofType(eventsOf(ws), 'plugin.registry.swapped').length, 1, '缓存有效时不重复重建');
    // 删除 registry → 下次启动重建并留 boot_rebuild，revision 递增
    fs.rmSync(uiRegistryPath(ws));
    await run('third');
    swaps = ofType(eventsOf(ws), 'plugin.registry.swapped');
    assert.equal(swaps.length, 2);
    assert.equal(swaps[1].data.reason, 'boot_rebuild');
    assert.equal(swaps[1].data.registryRevision, 2);
    assert.equal(swaps[1].data.previousRegistrySha256, null);
    // 损坏 registry → 重建（revision 递增）
    fs.writeFileSync(uiRegistryPath(ws), '{not json', 'utf8');
    await run('fourth');
    swaps = ofType(eventsOf(ws), 'plugin.registry.swapped');
    assert.equal(swaps.length, 3);
    assert.equal(swaps[2].data.registryRevision, 3);
    assert.equal(swaps[2].data.reason, 'boot_rebuild');
    assert.equal(readUiRegistryCache(ws)?.revision, 3);
    assert.equal(inspectLedger({ dir: path.join(ws, '.rsi') }).errors.length, 0);
  } finally {
    removeTempDir(root);
  }
});

test('插件失败/回退/热切换：新版本启用后 active 切换；--plugin 预览钉住旧 stable；禁用新版本回退上一 stable', async () => {
  const root = makeTempDir('m1e-ui-switch');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const home = path.join(ws, '.rsi-home');
    await seedStableUi(ws, '2.0.0');
    await seedStableUi(ws, '3.0.0');
    const evs = eventsOf(ws);
    const resolved = resolveActiveUi({ events: evs, discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: 'tui' }).tui;
    assert.equal(resolved.active.version, '3.0.0', '最后启用的版本为 active');
    assert.equal(resolved.active.layer, 'workspace');
    assert.ok(resolved.previousStable && resolved.previousStable.version === '2.0.0');
    const chain = resolveUiCandidates({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT, events: evs });
    assert.equal(chain.candidates[0].version, '3.0.0');
    assert.ok(chain.candidates.some((c) => c.layer === 'builtin' && c.version === '1.0.0'));
    // --plugin 预览钉住旧 stable（不写账本）
    const before = eventsOf(ws).length;
    const pinned = resolveUiCandidates({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT, events: evs, pluginSpec: 'tui@2.0.0' });
    assert.equal(pinned.candidates[0].version, '2.0.0');
    assert.equal(eventsOf(ws).length, before, '解析候选不写账本');
    // 禁用 3.0.0 → 回退 2.0.0
    const off = await runControlTransaction({ workspace: ws, command: 'plugin.disable', args: { name: 'tui', version: '3.0.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(off.ok, true, JSON.stringify(off.error));
    const after = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: 'tui' }).tui;
    assert.equal(after.active.version, '2.0.0');
    // 新版本再启用，随后 supervisor 失败一次（阈值 2 第二次才 quarantine）：第一次回退 2.0.0，第二次 quarantine+回退
    const on = await runControlTransaction({ workspace: ws, command: 'plugin.enable', args: { name: 'tui', version: '3.0.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(on.ok, true, JSON.stringify(on.error));
    const fail1 = await runControlTransaction({ workspace: ws, command: 'plugin.fail', args: { plugin: 'tui', version: '3.0.0', layer: 'workspace', phase: 'runtime', reason: 'exit_nonzero', exitCode: 2, threshold: 2 }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(fail1.ok, true);
    assert.equal(fail1.result.quarantined, false);
    assert.ok(fail1.result.rollbackTo && fail1.result.rollbackTo.version === '2.0.0');
    let cur = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: 'tui' }).tui;
    assert.equal(cur.active.version, '2.0.0');
    // 再次启用 3.0.0 并失败第二次 → quarantine
    const on2 = await runControlTransaction({ workspace: ws, command: 'plugin.enable', args: { name: 'tui', version: '3.0.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(on2.ok, true, JSON.stringify(on2.error));
    const fail2 = await runControlTransaction({ workspace: ws, command: 'plugin.fail', args: { plugin: 'tui', version: '3.0.0', layer: 'workspace', phase: 'runtime', reason: 'exit_nonzero', exitCode: 2, threshold: 2 }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(fail2.result.quarantined, true);
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'quarantine', '3.0.0.json')));
    cur = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: 'tui' }).tui;
    assert.notEqual(cur.active.version, '3.0.0');
    assert.equal(cur.active.version, '2.0.0');
  } finally {
    removeTempDir(root);
  }
});
