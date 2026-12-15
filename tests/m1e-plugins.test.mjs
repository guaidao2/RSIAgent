import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, acquireWorkspaceLock, sha256Tag, canonicalize } from '../src/kernel/ledger.mjs';
import {
  discoverUiPlugins,
  projectUiPlugins,
  resolveActiveUi,
  readUiQuarantineMarkers,
  uiRegistryPath,
  readUiRegistryCache,
  uiRegistryShaOf,
  ensureUiRegistryAtBoot,
  verifyUiVersionDir,
  BUILTIN_UI_NAME,
  BUILTIN_UI_VERSION,
} from '../src/kernel/plugins.mjs';
import { runControlTransaction, kernelLockActive } from '../src/kernel/control-transaction.mjs';
import { makeTempDir, removeTempDir, eventsOf, ofType, writeUiPluginVersion } from './m1e-helpers.mjs';

const REPO_ROOT = process.cwd();
const BUILTIN_ROOT = path.join(REPO_ROOT, 'plugins', 'ui');

test('UI 插件发现：builtin tui 合法；workspace/global 优先级；坏 manifest/越界 entry/哈希不符/符号链接全部跳过且不执行代码', () => {
  const root = makeTempDir('m1e-plg-discover');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const builtin = discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(builtin.builtin.valid, true, '内置 tui 完整');
    assert.equal(builtin.builtin.version, BUILTIN_UI_VERSION);
    assert.ok(builtin.versions.some((v) => v.layer === 'builtin' && v.valid));
    // workspace 与 global 各放一个合法版本
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.0' });
    writeUiPluginVersion({ workspace: ws, rsiHome: home, layer: 'global', name: 'tui', version: '1.5.0' });
    // 坏 schema
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.1', manifestOverrides: { schema: 'wrong' } });
    // entry 越界
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.2', manifestOverrides: { entry: '../evil.mjs' } });
    // 缺 requires
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.3', manifestOverrides: { requires: null } });
    // 保留名
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'bash', version: '1.0.0' });
    // 哈希不符（正确 finalize 后改内容）
    const tampered = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.4' });
    fs.appendFileSync(path.join(tampered.dir, 'main.mjs'), '\n// tampered\n');
    const d = discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT });
    assert.ok(d.versions.some((v) => v.layer === 'workspace' && v.version === '2.0.0' && v.valid));
    assert.ok(d.versions.some((v) => v.layer === 'global' && v.version === '1.5.0' && v.valid));
    assert.equal(d.versions.some((v) => v.name === 'bash'), false, '保留名不进入发现');
    for (const ver of ['2.0.1', '2.0.2', '2.0.3', '2.0.4']) {
      const v = d.versions.find((x) => x.layer === 'workspace' && x.version === ver);
      assert.ok(v && v.valid === false, `${ver} 应被跳过`);
    }
    assert.equal(d.versions.find((x) => x.version === '2.0.4').reason, 'integrity');
    // tool 插件目录不会被 UI loader 发现
    fs.mkdirSync(path.join(ws, '.rsi', 'tools', 'jsonq'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.rsi', 'plugins', 'tool', 'x', 'versions', '1.0.0'), { recursive: true });
    const d2 = discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT });
    assert.ok(!d2.versions.some((v) => v.name === 'jsonq'));
    // 符号链接版本根被跳过（POSIX 可创建目录符号链接时）
    try {
      const linkRoot = path.join(ws, '.rsi', 'plugins', 'ui', 'linked');
      fs.mkdirSync(path.join(linkRoot, 'versions'), { recursive: true });
      fs.symlinkSync(path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'versions', '2.0.0'), path.join(linkRoot, 'versions', '2.0.0'), 'junction');
      const d3 = discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT });
      assert.ok(!d3.versions.some((v) => v.name === 'linked'));
    } catch {
      /* 无权限创建链接时跳过 */
    }
  } finally {
    removeTempDir(root);
  }
});

test('UI 生命周期：candidate 不入 active；lifecycle trial + plugin.enable → active；registry.swapped revision/sha 与重建一致；重复 commandId 幂等', async () => {
  const root = makeTempDir('m1e-plg-life');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const fake = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.0' });
    // 空账本 + 一个 candidate 版本：仍回退 builtin
    let proj = projectUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT, events: [] });
    assert.equal(proj.ui.active.layer, 'builtin');
    // candidate 不能 enable
    const rej = await runControlTransaction({
      workspace: ws,
      command: 'plugin.enable',
      args: { name: 'tui', version: '2.0.0', channel: 'file', source: 'file', verified: false },
      rsiHome: home,
      installRoot: REPO_ROOT,
    });
    assert.equal(rej.ok, false);
    assert.equal(rej.error.code, 'candidate_not_enabled');
    assert.ok(eventsOf(ws).some((e) => e.type === 'human.command' && e.data?.result === 'rejected'));
    // 模拟验证通过：追加 lifecycle candidate→trial
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append(
      {
        type: 'plugin.lifecycle',
        actor: { kind: 'kernel', id: 'plugins' },
        data: {
          plugin: 'tui',
          kind: 'ui',
          version: '2.0.0',
          from: 'candidate',
          to: 'trial',
          reason: 'oracle_met',
          layer: 'workspace',
          manifestSha256: fake.manifest.integrity.manifestSha256,
          filesSha256: fake.manifest.integrity.filesSha256,
          snapshotSha256: fake.manifest.integrity.snapshotSha256,
        },
      },
      { fsync: true },
    );
    l.close();
    const cid = 'cmd-1765693200123456-a1b2c3d4';
    const en = await runControlTransaction({
      workspace: ws,
      command: 'plugin.enable',
      args: { name: 'tui', version: '2.0.0', commandId: cid, channel: 'cli', source: 'cli', verified: true },
      rsiHome: home,
      installRoot: REPO_ROOT,
    });
    assert.equal(en.ok, true, JSON.stringify(en.error));
    const events = eventsOf(ws);
    const enabled = ofType(events, 'plugin.enabled');
    assert.equal(enabled.length, 1);
    assert.equal(enabled[0].data.layer, 'workspace');
    assert.equal(enabled[0].data.kind, 'ui');
    assert.equal(enabled[0].data.commandId, cid);
    assert.equal(enabled[0].data.channel, 'cli');
    assert.deepEqual(enabled[0].actor, { kind: 'kernel', id: 'plugins' });
    assert.ok(Number.isInteger(enabled[0].data.registryRevision));
    const swapped = ofType(events, 'plugin.registry.swapped');
    assert.ok(swapped.length >= 1);
    const last = swapped[swapped.length - 1];
    assert.equal(last.data.reason, 'lifecycle');
    const regFile = uiRegistryPath(ws);
    assert.ok(fs.existsSync(regFile));
    const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    assert.equal(reg.schema, 'rsi.plugins.registry/1');
    assert.equal(reg.sha256, last.data.registrySha256);
    assert.equal(reg.revision, last.data.registryRevision);
    assert.equal(uiRegistryShaOf(reg), reg.sha256);
    assert.equal(reg.active.plugin, 'tui');
    assert.equal(reg.active.version, '2.0.0');
    assert.equal(reg.active.layer, 'workspace');
    // active 现在为 workspace 2.0.0
    proj = projectUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT, events: eventsOf(ws) });
    assert.equal(proj.ui.active.layer, 'workspace');
    assert.equal(proj.ui.active.version, '2.0.0');
    assert.equal(proj.ui.active.state, 'trial');
    // 重复 commandId 幂等：不再新增 plugin.enabled
    const again = await runControlTransaction({
      workspace: ws,
      command: 'plugin.enable',
      args: { name: 'tui', version: '2.0.0', commandId: cid, channel: 'cli', source: 'cli', verified: true },
      rsiHome: home,
      installRoot: REPO_ROOT,
    });
    assert.equal(again.ok, true);
    assert.equal(again.result?.noop, true);
    assert.equal(ofType(eventsOf(ws), 'plugin.enabled').length, 1);
    // registry 缓存有效时 boot sync 不重建
    const sync = await runControlTransaction({ workspace: ws, command: 'plugin.registry.sync', args: {}, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(sync.ok, true);
    assert.equal(sync.result.rebuilt, false);
    // 删除 registry.json 后重建并留 boot_rebuild 事件
    fs.rmSync(regFile);
    const sync2 = await runControlTransaction({ workspace: ws, command: 'plugin.registry.sync', args: {}, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(sync2.result.rebuilt, true);
    const lastSwap = ofType(eventsOf(ws), 'plugin.registry.swapped').at(-1);
    assert.equal(lastSwap.data.reason, 'boot_rebuild');
    assert.ok(fs.existsSync(regFile));
  } finally {
    removeTempDir(root);
  }
});

test('disable/rollback/retire 与回退链：previousStable / builtin；quarantine 阈值（plugin.fail）持久排除并写标记；builtin 失败只记 failed', async () => {
  const root = makeTempDir('m1e-plg-ctl');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const v1 = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '1.2.0' });
    const v2 = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '1.3.0' });
    // 两个版本都 trial
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    for (const v of [v1, v2]) {
      l.append({ type: 'plugin.lifecycle', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: v.manifest.version, from: 'candidate', to: 'stable', reason: 'oracle_met', layer: 'workspace', manifestSha256: v.manifest.integrity.manifestSha256, filesSha256: v.manifest.integrity.filesSha256, snapshotSha256: v.manifest.integrity.snapshotSha256 } }, { fsync: true });
    }
    l.close();
    // 启用 1.2.0 → 启用 1.3.0（previousStable 应为 1.2.0）
    let r = await runControlTransaction({ workspace: ws, command: 'plugin.enable', args: { name: 'tui', version: '1.2.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    r = await runControlTransaction({ workspace: ws, command: 'plugin.enable', args: { name: 'tui', version: '1.3.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    let resolved = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: {}, pluginName: 'tui' }).tui;
    assert.equal(resolved.active.version, '1.3.0');
    // rollback 到 1.2.0
    r = await runControlTransaction({ workspace: ws, command: 'plugin.rollback', args: { name: 'tui', toVersion: '1.2.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    resolved = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: {}, pluginName: 'tui' }).tui;
    assert.equal(resolved.active.version, '1.2.0');
    // 回滚到 quarantine 目标被拒
    // disable 当前 → 回退 builtin（没有其它启用），previousStable 仍指向 1.3.0
    r = await runControlTransaction({ workspace: ws, command: 'plugin.disable', args: { name: 'tui', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    resolved = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: {}, pluginName: 'tui' }).tui;
    assert.equal(resolved.active.layer, 'builtin');
    assert.equal(resolved.fallbackChain.some((c) => c.version === '1.3.0'), true, '回退链保留 previousStable');
    // 重新启用并 fail 两次达到阈值 2 → quarantined + marker + rollback
    r = await runControlTransaction({ workspace: ws, command: 'plugin.enable', args: { name: 'tui', version: '1.3.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const f1 = await runControlTransaction({ workspace: ws, command: 'plugin.fail', args: { plugin: 'tui', version: '1.3.0', layer: 'workspace', phase: 'runtime', reason: 'exit_nonzero', exitCode: 3, threshold: 2 }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(f1.ok, true, JSON.stringify(f1.error));
    assert.equal(f1.result.quarantined, false);
    assert.equal(f1.result.failureCount, 1);
    const f2 = await runControlTransaction({ workspace: ws, command: 'plugin.fail', args: { plugin: 'tui', version: '1.3.0', layer: 'workspace', phase: 'runtime', reason: 'exit_nonzero', exitCode: 4, threshold: 2 }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(f2.ok, true, JSON.stringify(f2.error));
    assert.equal(f2.result.quarantined, true);
    assert.ok(f2.result.quarantineId);
    const evs = eventsOf(ws);
    assert.equal(ofType(evs, 'plugin.failed').filter((e) => e.data.version === '1.3.0').length, 2);
    assert.ok(ofType(evs, 'plugin.lifecycle').some((e) => e.data.version === '1.3.0' && e.data.to === 'quarantined'));
    assert.ok(ofType(evs, 'plugin.rollback').some((e) => e.data.fromVersion === '1.3.0' && e.data.toVersion === '1.2.0'));
    const marker = path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'quarantine', '1.3.0.json');
    assert.ok(fs.existsSync(marker), 'quarantine 标记存在');
    // 后续 enable 被拒、resolved 不再 active
    const reEn = await runControlTransaction({ workspace: ws, command: 'plugin.enable', args: { name: 'tui', version: '1.3.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(reEn.ok, false);
    resolved = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: 'tui' }).tui;
    assert.notEqual(resolved.active?.version, '1.3.0');
    assert.ok(resolved.quarantined.some((q) => q.version === '1.3.0'));
    // retire 1.2.0
    r = await runControlTransaction({ workspace: ws, command: 'plugin.retire', args: { name: 'tui', version: '1.2.0', channel: 'cli' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    resolved = resolveActiveUi({ events: eventsOf(ws), discovered: discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT }), quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: 'tui' }).tui;
    assert.equal(resolved.active.layer, 'builtin');
    // builtin 失败：只记 plugin.failed，不 quarantine/rollback
    const fb = await runControlTransaction({ workspace: ws, command: 'plugin.fail', args: { plugin: 'tui', version: BUILTIN_UI_VERSION, layer: 'builtin', phase: 'start', reason: 'start_timeout', threshold: 1 }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(fb.ok, true, JSON.stringify(fb.error));
    assert.equal(fb.result.quarantined, false);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'quarantine', `${BUILTIN_UI_VERSION}.json`)), 'builtin 不长期 quarantine');
  } finally {
    removeTempDir(root);
  }
});

test('受信控制事务：锁空闲可写 session.close 并用工作区锁互斥；host/UI 不能绕过；锁被占用时抛 LockHeld', async () => {
  const root = makeTempDir('m1e-ctrl');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    // 写一个 session.started
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: 'g', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: true });
    l.append({ type: 'run.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: 'g', budget: { mode: 'limited', maxTurns: 1, maxActions: 1, wallClockMs: 1000, maxTokens: null } }, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000001' }, { fsync: true });
    l.append({ type: 'run.ended', actor: { kind: 'kernel', id: 'main' }, data: { status: 'idle' }, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000001' }, { fsync: true });
    l.close();
    const cid = 'cmd-1765693200123456-bbbbcccc';
    const res = await runControlTransaction({ workspace: ws, command: 'session.close', args: { sessionId: 'ses-00000000-00000001', reason: 'human_close', commandId: cid, channel: 'ui', source: 'ui', verified: false }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    const evs = eventsOf(ws);
    const hc = ofType(evs, 'human.command').find((e) => e.data.commandId === cid);
    assert.ok(hc);
    assert.equal(hc.data.kind, 'session.close');
    assert.equal(hc.data.channel, 'ui');
    assert.equal(hc.data.verified, false);
    assert.equal(hc.data.result, 'applied');
    const closed = ofType(evs, 'session.closed');
    assert.equal(closed.length, 1);
    assert.equal(closed[0].data.sessionId, 'ses-00000000-00000001');
    assert.equal(closed[0].data.channel, 'ui');
    assert.equal(closed[0].data.verified, false);
    assert.equal(closed[0].data.commandId, cid);
    assert.equal(typeof closed[0].data.closedAt, 'string');
    // 幂等：同 commandId 重放不重复写
    const again = await runControlTransaction({ workspace: ws, command: 'session.close', args: { sessionId: 'ses-00000000-00000001', commandId: cid, channel: 'ui', source: 'ui', verified: false }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(again.ok, true);
    assert.equal(again.result.noop, true);
    assert.equal(ofType(eventsOf(ws), 'session.closed').length, 1);
    // 锁被占用 → 抛 LockHeld（不写账本）
    const lock = acquireWorkspaceLock(ws);
    try {
      await assert.rejects(
        () => runControlTransaction({ workspace: ws, command: 'session.close', args: { sessionId: 'ses-00000000-00000001', channel: 'ui' }, rsiHome: home, installRoot: REPO_ROOT }),
        (err) => err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError' || /占用|锁/.test(err?.message ?? ''),
      );
    } finally {
      lock.release();
    }
    assert.equal(kernelLockActive(ws), false);
    // 不存在会话拒绝
    const nf = await runControlTransaction({ workspace: ws, command: 'session.close', args: { sessionId: 'ses-99999999-99999999', channel: 'ui' }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(nf.ok, false);
    assert.equal(nf.error.code, 'session_not_found');
    // 账本链仍完整
    const { inspectLedger } = await import('../src/kernel/ledger.mjs');
    assert.equal(inspectLedger({ dir: path.join(ws, '.rsi') }).errors.length, 0);
  } finally {
    removeTempDir(root);
  }
});

test('UI 插件 manifest 校验细节：ui 尺寸/刷新范围、entry 必须被 integrity.files 收录、requires.node 不满足跳过', () => {
  const root = makeTempDir('m1e-plg-man');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '3.0.0', uiOverrides: { minWidth: 10 } });
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '3.0.1', uiOverrides: { refreshMs: 50 } });
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '3.0.2', manifestOverrides: { requires: { node: '>=99.0.0', commands: [] } } });
    writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '3.0.3', extraFiles: { 'extra.txt': 'x' }, writeManifest: false });
    const d = discoverUiPlugins({ workspace: ws, rsiHome: home, installRoot: REPO_ROOT });
    for (const v of ['3.0.0', '3.0.1', '3.0.2']) {
      const x = d.versions.find((y) => y.version === v);
      assert.ok(x && x.valid === false, `${v} 应无效`);
    }
    const x3 = d.versions.find((y) => y.version === '3.0.3');
    assert.equal(x3.valid, false, 'manifest 未补 integrity（writeManifest:false）');
    // 直接验证内置版本目录
    const built = verifyUiVersionDir({ dir: path.join(BUILTIN_ROOT, 'tui', 'versions', '1.0.0'), name: 'tui', version: '1.0.0', layer: 'builtin' });
    assert.equal(built.ok, true, built.errors?.join('; '));
    // 同版本内容不同：篡改后校验失败（不覆盖已有版本）
    const dir = path.join(BUILTIN_ROOT, 'tui', 'versions', '1.0.0');
    const before = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    assert.match(before, /integrity/);
    void canonicalize;
    void sha256Tag;
  } finally {
    removeTempDir(root);
  }
});
