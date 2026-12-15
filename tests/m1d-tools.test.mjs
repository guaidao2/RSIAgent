// M1d：同名工具按 (name, modeBinding) 生命周期、同层冲突显式 65、无静默选边、无限定名 shim、层优先、模式过滤。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeTempDir,
  removeTempDir,
  makeWs,
  eventsOf,
  ofType,
  lastOf,
  runCli,
  localConfig,
  resolveBash,
  runAgent,
  ledgerModel,
  bashCall,
  setupStableTool,
  globalEvents,
} from './m1c-helpers.mjs';
import { resolveToolCandidates } from '../src/kernel/tool-resolve.mjs';
import { loadGlobalLayer } from '../src/kernel/layers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1d-tools');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, extra = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 30, wallClockMs: 120000 }, ...extra });
}

test('同层同名冲突：两版本分别绑定 coding/security 同时启用 → 调用退出 65、并列候选、无 tool.invoked、不生成限定名 shim；停用后恢复', async () => {
  const ws = makeWs(root, 'conflict-ws');
  const home = path.join(ws, '.rsi-home');
  for (const [name, desc] of [['coding', '编码'], ['security', '安全']]) {
    const r = runCli(['mode', 'register', '--name', name, '--description', desc, '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
    assert.equal(r.status, 0, r.stderr);
  }
  // 两个版本：v1 绑 coding，v2 绑 security
  const s1 = await setupStableTool({ root, ws, bashPath, toolName: 'jsonq', version: '1.0.0', toolModes: ['coding'], uses: 3 });
  assert.ok(s1.stable, 'v1 应 stable');
  const s2 = await setupStableTool({ root, ws, bashPath, toolName: 'jsonq', version: '2.0.0', toolModes: ['security'], uses: 3 });
  assert.ok(s2.stable, 'v2 应 stable');
  const evsSetup = eventsOf(ws);
  const stableEvs = ofType(evsSetup, 'tool.lifecycle').filter((e) => e.data.tool === 'jsonq' && e.data.to === 'stable');
  assert.equal(stableEvs.length, 2);
  assert.deepEqual(stableEvs.map((e) => e.data.modeBinding).sort(), ['coding', 'security']);
  const lifecycleCountBefore = ofType(evsSetup, 'tool.lifecycle').filter((e) => e.data.tool === 'jsonq').length;

  // 同时启用两模式 → 冲突
  const model = ledgerModel(ws, (step) => {
    if (step === 1) return { toolCalls: [bashCall('x1', "jsonq '[1,2,3]'", { statement: '调用冲突工具', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    return { text: '完成' };
  });
  const res = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home, modes: ['coding', 'security'] }), model, goal: '冲突', continue: true });
  assert.equal(res.status, 'idle', res.reason);
  const evs = eventsOf(ws);
  const exec = ofType(evs, 'action.executed').at(-1);
  assert.equal(exec.data.exitCode, 65);
  const stderrText = exec.data.preview?.stderrHead ?? '';
  assert.ok(stderrText.includes('[rsi] TOOL_NAME_CONFLICT name=jsonq'), `stderr=${stderrText}`);
  assert.ok(stderrText.includes('layer=workspace'));
  assert.ok(stderrText.includes('modes=coding'));
  assert.ok(stderrText.includes('modes=security'));
  assert.ok(stderrText.includes('version=1.0.0') && stderrText.includes('version=2.0.0'));
  assert.ok(stderrText.includes('resolve: disable a mode'));
  const invsAfter = ofType(evs, 'tool.invoked').filter((e) => e.data.actionId === exec.data.actionId);
  assert.equal(invsAfter.length, 0, '冲突不记 tool.invoked');
  // 无 mode.* 事件被工具冲突推进；无 tool.lifecycle 变化
  assert.equal(ofType(evs, 'tool.lifecycle').filter((e) => e.data.tool === 'jsonq').length, lifecycleCountBefore);
  // 不生成限定名 shim
  const bin = fs.readdirSync(path.join(ws, '.rsi', 'bin'));
  assert.ok(!bin.some((n) => n.includes('@')), '不应生成限定名 shim');
  assert.ok(bin.includes('jsonq'));

  // CLI tools/mode conflicts 展示
  const t = runCli(['tools', '--json', '--mode', 'coding', '--mode', 'security', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(t.status, 0, t.stderr);
  const tj = JSON.parse(t.stdout);
  const c = tj.conflicts.find((x) => x.name === 'jsonq');
  assert.ok(c, 'rsi tools --json 应列出冲突');
  assert.equal(c.code, 'TOOL_NAME_CONFLICT');
  assert.equal(c.exitCode, 65);
  assert.equal(c.candidates.length, 2);
  assert.equal(tj.tools.some((x) => x.name === 'jsonq'), false);
  // mode conflicts 用配置模式
  const cfgFile = path.join(root, 'conflict-modes.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ modes: ['coding', 'security'] }), 'utf8');
  const mc = runCli(['mode', 'conflicts', '--json', '--config', cfgFile, '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(mc.status, 0, mc.stderr);
  assert.equal(JSON.parse(mc.stdout).conflicts.length, 1);
  // boot digest tools section 有冲突、injected.toolVersions 不含冲突名
  const boot = lastOf(evs, 'boot.digest');
  assert.ok(boot.data.text.includes('同名冲突：jsonq'));
  assert.ok(!boot.data.injected.toolVersions.some((x) => x.name === 'jsonq'));
  // 只启用 security → 解析 v2，可调用（下一动作/下一 run）
  const model2 = ledgerModel(ws, (step) => {
    if (step === 1) return { toolCalls: [bashCall('y1', "jsonq '[1,2,3]'", { statement: '调用 v2', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    return { text: '完成' };
  });
  const res2 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home, modes: ['security'] }), model: model2, goal: '恢复', continue: true });
  assert.equal(res2.status, 'idle', res2.reason);
  const inv2 = ofType(eventsOf(ws), 'tool.invoked').filter((e) => e.data.tool === 'jsonq' && e.data.version === '2.0.0' && e.data.outcome === 'completed');
  assert.ok(inv2.length >= 1, '冲突解除后应正常解析并执行 v2');
});

test('工具解析优先级：工作区同名压过全局（不冲突）；模式绑定压过共性；全局模式绑定不压过工作区共性', async () => {
  const ws = makeWs(root, 'resolve-unit');
  const manifestDir = path.join(ws, '.rsi', 'tools', 'wtool', 'versions', '1.0.0');
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(
    path.join(manifestDir, 'manifest.json'),
    JSON.stringify({ schema: 'rsi.tool/1', name: 'wtool', version: '1.0.0', description: 'w', runtime: 'node', entry: 'main.mjs', args: { usage: 'wtool' }, exitCodes: { 0: 'ok' }, timeoutMs: 5000, requires: {}, createdForIntent: 'int-00000000-00000000' }),
    'utf8',
  );
  const events = [
    { seq: 0, type: 'ledger.genesis', data: { ledgerId: 'led-11111111', workspaceId: 'ws-11111111', kind: 'workspace' } },
    { seq: 1, type: 'tool.lifecycle', data: { tool: 'wtool', version: '1.0.0', from: 'candidate', to: 'stable', layer: 'workspace', modes: [], modeBinding: '' } },
  ];
  const globalLayer = {
    tools: [{ name: 'wtool', version: '2.0.0', state: 'stable', active: true, modes: ['coding'], modeBinding: 'coding', manifestSha256: `sha256:${'a'.repeat(64)}`, filesSha256: `sha256:${'b'.repeat(64)}`, snapshotSha256: `sha256:${'c'.repeat(64)}`, versionDir: '/global/wtool/2.0.0' }],
  };
  // activeModes 为空时：工作区共性存在 → 层优先，选工作区；全局模式绑定不压过工作区共性
  let r = resolveToolCandidates({ workspaceEvents: events, globalLayer, activeModes: [], ws });
  assert.equal(r.tools.wtool.layer, 'workspace');
  assert.equal(r.tools.wtool.version, '1.0.0');
  assert.equal(r.conflicts.length, 0);
  // activeModes=coding：工作区仍按层优先（层优先于模式绑定）
  r = resolveToolCandidates({ workspaceEvents: events, globalLayer, activeModes: ['coding'], ws });
  assert.equal(r.tools.wtool.layer, 'workspace');
  // 无工作区候选时：全局模式绑定匹配 → 选全局
  const r2 = resolveToolCandidates({ workspaceEvents: [events[0]], globalLayer, activeModes: ['coding'], ws });
  assert.equal(r2.tools.wtool.layer, 'global');
  const r3 = resolveToolCandidates({ workspaceEvents: [events[0]], globalLayer, activeModes: [], ws });
  assert.equal(r3.tools.wtool, undefined);
  assert.ok(r3.unavailable.some((u) => u.name === 'wtool' && u.reason === 'not_in_active_modes'));
});
