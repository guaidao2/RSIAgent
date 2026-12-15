// M1c：promote/global CLI、只读不写、审计链（含全局）、global veto、repair（尾修复/孤儿/坏版本退休）。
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
  createScriptedModel,
  ledgerModel,
  bashCall,
  setupStableTool,
  invokeOnceInNewSession,
  globalEvents,
} from './m1c-helpers.mjs';
import { loadGlobalLayer } from '../src/kernel/layers.mjs';
import { globalPaths, globalToolVersionDir } from '../src/kernel/global.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1c-cli');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, home, extra = {}) {
  return localConfig(ws, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 30, wallClockMs: 120000 }, ...extra });
}

test('promote status/list、global status、只读不写、status 新字段、audit 串联全局事件', async () => {
  const ws = makeWs(root, 'cli-audit-ws');
  const home = path.join(ws, '.rsi-home');
  await setupStableTool({ root, ws, bashPath, uses: 3 });
  await invokeOnceInNewSession({ ws, bashPath });
  const gEvs = globalEvents(home);
  const g = gEvs.find((e) => e.type === 'tool.lifecycle' && e.data.layer === 'global');
  assert.ok(g, '全局应有晋升后的 tool.lifecycle');
  const promotionId = g.data.origin.promotionId;
  const wsEvs = eventsOf(ws);
  assert.ok(ofType(wsEvs, 'promotion.adopted').some((e) => e.data.promotionId === promotionId));

  // 只读不变性
  const wsLedger = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
  const gLedger = globalPaths(home).ledgerFile;
  const beforeWs = fs.readFileSync(wsLedger);
  const beforeGlobal = fs.readFileSync(gLedger);
  const readCmds = [
    ['promote', 'list', '--json'],
    ['promote', 'status', promotionId, '--json'],
    ['global', 'status', '--json'],
    ['global', 'tools', '--json'],
    ['global', 'experiences', '--json'],
    ['global', 'modes', '--json'],
    ['global', 'constraints', '--json'],
    ['mode', 'list', '--json'],
    ['tools', '--json'],
    ['status', '--json'],
  ];
  const outs = {};
  for (const args of readCmds) {
    const r = runCli([...args, '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    outs[args.join(' ')] = JSON.parse(r.stdout);
  }
  assert.deepEqual(fs.readFileSync(wsLedger), beforeWs, '只读命令不改工作区账本');
  assert.deepEqual(fs.readFileSync(gLedger), beforeGlobal, '只读命令不改全局账本');

  const statusJ = outs[`promote status ${promotionId} --json`];
  for (const k of ['promotionId', 'kind', 'state', 'source', 'target', 'eligibility', 'events', 'globalRef', 'global', 'attempts', 'vetoed', 'rejectedReason', 'failedReason']) {
    assert.ok(k in statusJ, `promote status 缺字段 ${k}`);
  }
  assert.equal(statusJ.state, 'adopted');
  assert.equal(statusJ.kind, 'tool');
  assert.equal(statusJ.global.exists, true);
  assert.equal(statusJ.global.active, true);
  assert.equal(statusJ.events[0].type, 'promotion.proposed');
  const listJ = outs['promote list --json'];
  assert.ok(Array.isArray(listJ) && listJ.some((p) => p.promotionId === promotionId && p.state === 'adopted'));
  const globalStatus = outs['global status --json'];
  assert.equal(globalStatus.status, 'ok');
  assert.equal(globalStatus.tools.length, 1);
  assert.equal(globalStatus.tools[0].name, 'jsonq');
  const st = outs['status --json'];
  assert.ok(st.promotions && st.promotions.counts && Array.isArray(st.promotions.latest) && typeof st.promotions.pendingReconcile === 'number');
  assert.equal(st.global.status, 'ok');
  assert.ok(st.global.head && st.global.head.seq >= 1);
  assert.ok(st.modes && Array.isArray(st.modes.activeModes) && Array.isArray(st.modes.definitions));

  // audit <promotionId> 串起 source → proposed → accepted → adopted → global
  const audit = runCli(['audit', promotionId, '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(audit.status, 0, audit.stderr);
  const aj = JSON.parse(audit.stdout);
  const types = aj.events.map((e) => e.type);
  assert.ok(types.includes('promotion.proposed'));
  assert.ok(types.includes('promotion.accepted'));
  assert.ok(types.includes('promotion.adopted'));
  const gChain = aj.events.filter((e) => e.ledger === 'global');
  assert.ok(gChain.some((e) => e.type === 'tool.lifecycle' && e.eventId === g.id), '审计链包含全局实体事件');
  assert.ok(types.includes('change.adopted') || types.includes('verification.verdict') || types.includes('tool.lifecycle'), '审计包含源事件');
});

test('global veto 工具：全局退休、B 下一 run 不再注入；global repair 尾修复/清孤儿/--retire-tampered', async () => {
  const ws = makeWs(root, 'veto-ws');
  const home = path.join(root, 'veto-home');
  await setupStableTool({ root, ws, bashPath, uses: 3, extraConfig: { rsiHome: home } });
  await invokeOnceInNewSession({ ws, bashPath, extraConfig: { rsiHome: home } });
  const layer0 = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer0.tools.length, 1);
  const wsB = makeWs(root, 'veto-B');
  const modelB = ledgerModel(wsB, (step) => {
    if (step === 1) return { toolCalls: [bashCall('v1', "jsonq '[1,2,3]'", { statement: '用全局工具', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    return { text: '完成' };
  });
  const rB = await runAgent({ workspace: wsB, config: cfg(wsB, home), model: modelB, goal: 'B 用工具' });
  assert.equal(rB.status, 'idle', rB.reason);
  assert.equal(ofType(eventsOf(wsB), 'tool.invoked').some((e) => e.data.tool === 'jsonq' && e.data.layer === 'global'), true);

  // global veto（人类终端，受信控制事务）
  const v = runCli(['global', 'veto', 'tool:jsonq@1.0.0', '--reason', '不再需要', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(v.status, 0, v.stderr);
  const vj = JSON.parse(v.stdout);
  assert.match(vj.commandId, /^cmd-/);
  const layer1 = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer1.tools.length, 0);
  assert.equal(layer1.toolHistory.some((t) => t.name === 'jsonq' && t.state === 'retired'), true);
  assert.ok(fs.existsSync(globalToolVersionDir(home, 'jsonq', '1.0.0')), '版本目录保留');
  // B 下一次 run 不再注入
  await runAgent({ workspace: wsB, config: cfg(wsB, home), model: createScriptedModel([{ text: '完成' }]), goal: 'B 退休后', continue: true });
  const bootB = lastOf(eventsOf(wsB), 'boot.digest');
  assert.ok(!bootB.data.injected.toolVersions.some((t) => t.name === 'jsonq'));
  // 重复 veto 幂等（noop）
  const v2 = runCli(['global', 'veto', 'tool:jsonq@1.0.0', '--reason', 'again', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(v2.status, 0, v2.stderr);
  assert.equal(JSON.parse(v2.stdout).noop, true);

  // 尾残行修复
  const file = globalPaths(home).ledgerFile;
  fs.appendFileSync(file, '{"partial":', 'utf8');
  const rep1 = runCli(['global', 'repair', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(rep1.status, 0, rep1.stderr);
  const repJ = JSON.parse(rep1.stdout);
  assert.equal(repJ.ok, true);
  assert.equal(repJ.repairedTail, true);
  assert.ok(globalEvents(home).some((e) => e.type === 'ledger.repaired'));
  assert.equal(loadGlobalLayer({ rsiHome: home }).status, 'ok');
  // 孤儿版本目录 → 移入 tools/.orphans
  const orphanDir = globalToolVersionDir(home, 'orphan', '9.9.9');
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, 'manifest.json'), '{}', 'utf8');
  const rep2 = runCli(['global', 'repair', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(rep2.status, 0, rep2.stderr);
  // 写者持锁清理可能已把孤儿移入 .orphans（repair 打开账本时）；最终状态必须一致
  assert.equal(fs.existsSync(orphanDir), false);
  assert.ok(fs.existsSync(path.join(home, 'tools', '.orphans')));
  assert.ok(fs.readdirSync(path.join(home, 'tools', '.orphans')).some((n) => n.startsWith('orphan-9.9.9-')));
});

test('全局工具版本被篡改：B 启动拒绝（GLOBAL_STORE_CORRUPT）、不写 session/run/boot；repair --retire-tampered 退休并可恢复', async () => {
  const ws = makeWs(root, 'tamper-ws');
  const home = path.join(root, 'tamper-home');
  await setupStableTool({ root, ws, bashPath, uses: 3, extraConfig: { rsiHome: home } });
  await invokeOnceInNewSession({ ws, bashPath, extraConfig: { rsiHome: home } });
  const vdir = globalToolVersionDir(home, 'jsonq', '1.0.0');
  assert.ok(fs.existsSync(vdir));
  // 篡改入口文件
  const entry = path.join(vdir, 'main.mjs');
  fs.writeFileSync(entry, `${fs.readFileSync(entry, 'utf8')}\n// tampered\n`, 'utf8');
  const wsB = makeWs(root, 'tamper-B');
  await assert.rejects(
    () => runAgent({ workspace: wsB, config: cfg(wsB, home), model: createScriptedModel([{ text: '完成' }]), goal: 'B 启动' }),
    (e) => e.code === 'GLOBAL_STORE_CORRUPT',
  );
  const evsB = fs.existsSync(path.join(wsB, '.rsi', 'ledger')) ? eventsOf(wsB) : [];
  assert.equal(evsB.filter((e) => ['session.started', 'run.started', 'boot.digest'].includes(e.type)).length, 0, '不写 session/run/boot');
  // CLI 启动同样 exit 1
  const run = runCli(['run', '--goal', 'x', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home, RSI_MODEL_KEY: 'k', RSI_MODEL: 'm', RSI_MODEL_BASE_URL: 'http://127.0.0.1:9/v1' } });
  assert.equal(run.status, 1);
  // repair（不带 --retire-tampered）→ 报未修复 exit 1
  const rep1 = runCli(['global', 'repair', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(rep1.status, 1);
  assert.equal(JSON.parse(rep1.stdout).tampered.length, 1);
  // --retire-tampered → 退休、保留文件、B 可启动
  const rep2 = runCli(['global', 'repair', '--retire-tampered', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(rep2.status, 0, rep2.stderr);
  const repJ = JSON.parse(rep2.stdout);
  assert.equal(repJ.retired.length, 1);
  assert.equal(repJ.retired[0].name, 'jsonq');
  const layer = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer.tools.length, 0);
  assert.equal(layer.toolHistory.some((t) => t.name === 'jsonq' && t.state === 'retired'), true);
  assert.ok(fs.existsSync(entry), '坏版本文件保留可查');
  const rb = await runAgent({ workspace: wsB, config: cfg(wsB, home), model: createScriptedModel([{ text: '完成' }]), goal: 'B 修复后' });
  assert.equal(rb.status, 'idle', rb.reason);
});

test('fork 子账本 pinHead：loadGlobalLayer 只投影到 genesis.globalHeadRef；pin 不符拒绝', async () => {
  const home = path.join(root, 'pin-home');
  const { withGlobalWriter } = await import('../src/kernel/global.mjs');
  withGlobalWriter({
    rsiHome: home,
    mutate: (w) => w.appendGlobal('human.hint', { kind: 'constraint', text: 'pin-1', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-pin-1' }, { kind: 'human', id: 'cli' }),
  });
  const head1 = loadGlobalLayer({ rsiHome: home }).head;
  withGlobalWriter({
    rsiHome: home,
    mutate: (w) => w.appendGlobal('human.hint', { kind: 'constraint', text: 'pin-2', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-pin-2' }, { kind: 'human', id: 'cli' }),
  });
  const pin = { ledgerId: head1.ledgerId, seq: head1.seq, hash: head1.hash };
  const pinned = loadGlobalLayer({ rsiHome: home, pinHead: pin });
  assert.equal(pinned.head.seq, head1.seq);
  assert.equal(pinned.constraints.length, 1);
  assert.equal(pinned.constraints[0].text, 'pin-1');
  assert.ok(pinned.headRef && pinned.headRef.ledger === 'global');
  assert.throws(() => loadGlobalLayer({ rsiHome: home, pinHead: { ...pin, seq: 0, hash: head1.hash } }), (e) => e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
});

test('rsi promote propose（终端人类队列）：显式提议经内核边界评估并晋升；auto=false 时也能触发', async () => {
  const ws = makeWs(root, 'propose-ws');
  const home = path.join(root, 'propose-home');
  const extra = { promotion: { auto: false, minRealUses: 3, minSessions: 1 } };
  const setup = await setupStableTool({ root, ws, bashPath, uses: 3, extraConfig: { ...extra, rsiHome: home } });
  assert.ok(setup.stable);
  assert.equal(eventsOf(ws).filter((e) => e.type.startsWith('promotion.')).length, 0, 'auto=false 不自动写 promotion.*');
  const propose = runCli(['promote', 'propose', 'tool:jsonq@1.0.0', '--reason', '显式提议', '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(propose.status, 0, propose.stderr);
  const pj = JSON.parse(propose.stdout);
  assert.match(pj.commandId, /^cmd-/);
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, home, extra),
    model: createScriptedModel([{ text: '完成' }]),
    goal: '显式提议推进',
    continue: true,
  });
  assert.equal(res.status, 'idle', res.reason);
  const evs = eventsOf(ws);
  assert.ok(ofType(evs, 'promotion.proposed').some((e) => e.data.promotionId && e.data.origin?.type === 'human'));
  assert.ok(ofType(evs, 'promotion.accepted').length >= 1);
  assert.ok(ofType(evs, 'promotion.adopted').length >= 1);
  const g = loadGlobalLayer({ rsiHome: home });
  assert.ok(g.tools.some((t) => t.name === 'jsonq'));
});
