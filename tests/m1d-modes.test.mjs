// M1d：模式注册/切换/veto/约束不绑模式/模式晋升到全局 + 全局模式跨工作区。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, sha256Tag } from '../src/kernel/ledger.mjs';
import { modeDefinitionSha } from '../src/kernel/modes.mjs';
import { attemptPromotion } from '../src/kernel/promotion.mjs';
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
  bashCall,
  ledgerModel,
  readGlobalLedger,
} from './m1c-helpers.mjs';
import { loadGlobalLayer } from '../src/kernel/layers.mjs';
import { resolveModeState, vetoedModeNames } from '../src/kernel/modes.mjs';
import { buildBootDigest } from '../src/kernel/civilization.mjs';
import { normalizeConfig } from '../src/kernel/loop.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1d-modes');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, extra = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, ...extra });
}

test('人类 mode.register + mode.set：注册落账、切换下一回合生效、boot 展示定义；agent mode.propose 带证据自主激活（无审批）', async () => {
  const ws = makeWs(root, 'mode-human');
  const home = path.join(ws, '.rsi-home');
  // 终端注册两个模式（人类队列）
  for (const [name, desc] of [['coding', '编码模式'], ['security', '安全模式']]) {
    const r = runCli(['mode', 'register', '--name', name, '--description', desc, '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(JSON.parse(r.stdout).commandId, /^cmd-/);
  }
  // 动作内注册需要证据（走 mode.propose 请求）→ 此处不带证据的终端已入队；run 消费并写 mode.registered
  const r1 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '注册模式' });
  assert.equal(r1.status, 'idle', r1.reason);
  let evs = eventsOf(ws);
  const regs = ofType(evs, 'mode.registered');
  assert.equal(regs.filter((e) => e.data.name === 'coding').length, 1);
  assert.equal(regs.filter((e) => e.data.name === 'security').length, 1);
  for (const e of regs) {
    assert.equal(e.actor.kind, 'kernel');
    assert.equal(e.actor.id, 'main');
    assert.equal(e.data.layer, 'workspace');
    assert.match(e.data.modeId, /^mod-[0-9a-f]{8}-[0-9a-f]{8}$/);
    assert.match(e.data.definitionSha256, /^sha256:/);
    assert.match(e.data.commandId, /^cmd-/);
  }
  // 没有 mode.approved
  assert.equal(ofType(evs, 'mode.approved').length, 0);

  // mode set（人类队列）→ 下一回合（下一 run 的 boot 前已消费）生效：先看 run 中 mode.switched
  const set = runCli(['mode', 'set', '--modes', 'coding', '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(set.status, 0, set.stderr);
  const mcmd = JSON.parse(set.stdout).commandId;
  const r2 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '切模式', continue: true });
  assert.equal(r2.status, 'idle', r2.reason);
  evs = eventsOf(ws);
  const sw = ofType(evs, 'mode.switched').find((e) => e.data.commandId === mcmd);
  assert.ok(sw, '应有 mode.switched');
  assert.equal(sw.data.trigger, 'human');
  assert.deepEqual(sw.data.modes, ['coding']);
  assert.equal(ofType(evs, 'human.command').some((e) => e.data.commandId === mcmd && e.data.kind === 'mode.set'), true);
  // 下一 run 的 boot.digest 记录 activeModes 与定义
  const r3 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '确认模式', continue: true });
  assert.equal(r3.status, 'idle', r3.reason);
  const boot = lastOf(eventsOf(ws), 'boot.digest');
  assert.deepEqual(boot.data.activeModes, ['coding']);
  assert.deepEqual(boot.data.undefinedModes, []);
  assert.ok(boot.data.text.includes('coding layer=workspace'));

  // 终端 mode disable（人类）
  const dis = runCli(['mode', 'disable', 'coding', '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(dis.status, 0, dis.stderr);
  const r4 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '关模式', continue: true });
  assert.equal(r4.status, 'idle', r4.reason);
  const sw2 = ofType(eventsOf(ws), 'mode.switched').at(-1);
  assert.deepEqual(sw2.data.modes, []);
  assert.equal(sw2.data.trigger, 'human');

  // agent 带证据 activate：动作内 rsi mode propose → 请求 → 自主生效（trigger agent, proposalId）
  const ws2 = makeWs(root, 'mode-agent');
  const home2 = path.join(ws2, '.rsi-home');
  runCli(['mode', 'register', '--name', 'coding', '--description', '编码模式', '--workspace', ws2, '--json'], { ws: ws2, extraEnv: { RSI_HOME: home2 } });
  const model = ledgerModel(ws2, (step, { events }) => {
    if (step === 1) {
      const hint = events.find((e) => e.type === 'human.hint');
      return { toolCalls: [bashCall('p1', `rsi mode propose --action activate --modes coding --evidence ${hint.id}`, { statement: '提交提案', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    if (step === 2) {
      // 无效提案：无证据
      return { toolCalls: [bashCall('p2', 'rsi mode propose --action activate --modes coding', { statement: '无证据提案', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    return { text: '完成' };
  });
  const res = await runAgent({
    workspace: ws2,
    config: cfg(ws2, { rsiHome: home2 }),
    model,
    goal: 'agent 模式提案',
    hints: [{ kind: 'correction', text: '启用编码模式', persistence: 'session' }],
  });
  assert.equal(res.status, 'idle', res.reason);
  const evs2 = eventsOf(ws2);
  const prop = ofType(evs2, 'mode.proposed').find((e) => e.data.action === 'activate');
  assert.ok(prop, '应有 mode.proposed');
  assert.equal(prop.actor.kind, 'agent');
  assert.equal(prop.actor.id, 'main');
  const eff = ofType(evs2, 'mode.switched').find((e) => e.data.proposalId === prop.data.proposalId);
  assert.ok(eff, '应有引用 proposalId 的 mode.switched');
  assert.equal(eff.data.trigger, 'agent');
  assert.deepEqual(eff.data.modes, ['coding']);
  assert.equal(ofType(evs2, 'mode.approved').length, 0);
  // 无证据的 agent 提案 → submission.rejected，不写 mode.proposed
  assert.ok(ofType(evs2, 'submission.rejected').some((e) => e.data.kind === 'mode.propose' && e.data.reason === 'mode_evidence_invalid'));
  assert.equal(ofType(evs2, 'mode.proposed').filter((e) => e.data.evidenceIds.length === 0).length, 0);
  const st = resolveModeState(evs2, cfg(ws2, { rsiHome: home2 }), { globalLayer: loadGlobalLayer({ rsiHome: home2 }) });
  assert.ok(st.catalog.byName.get('coding'));
});

test('人类 veto 模式：撤下并阻止 agent 再激活；人类显式 enable 解除；约束不绑模式（切换前后 constraints sha 不变）', async () => {
  const ws = makeWs(root, 'mode-veto');
  const home = path.join(ws, '.rsi-home');
  for (const name of ['coding', 'security']) {
    runCli(['mode', 'register', '--name', name, '--description', `${name} 模式`, '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  }
  runCli(['mode', 'set', '--modes', 'coding', '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  const r1 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '启用模式' });
  assert.equal(r1.status, 'idle', r1.reason);
  // 全局约束（应在所有模式下全量、不变）
  const c = runCli(['global', 'constrain', '--text', '永远不要删除数据', '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(c.status, 0, c.stderr);
  // 再跑一个 run：模式命令已在上一个 run 消费，boot 看到 activeModes 与全局约束
  const r1b = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '再看模式', continue: true });
  assert.equal(r1b.status, 'idle', r1b.reason);
  assert.deepEqual(lastOf(eventsOf(ws), 'boot.digest').data.activeModes, ['coding']);
  const boot1 = lastOf(eventsOf(ws), 'boot.digest');
  const constraintsSha1 = boot1.data.sections.find((s) => s.name === 'constraints').sha256;
  assert.ok(boot1.data.text && boot1.data.systemSha256);
  // 人类 veto coding
  const veto = runCli(['veto', '--mode', 'coding', '--reason', '不要自动编码', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(veto.status, 0, veto.stderr);
  const r2 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: 'veto 后', continue: true });
  assert.equal(r2.status, 'idle', r2.reason);
  let evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'human.veto' && e.data.target.type === 'mode' && e.data.target.name === 'coding'));
  const swV = [...evs].reverse().find((e) => e.type === 'mode.switched' && e.data.reason === 'mode_vetoed');
  assert.ok(swV, '应写 mode.switched reason=mode_vetoed');
  assert.deepEqual(swV.data.modes, []);
  assert.ok(vetoedModeNames(evs).has('coding'));
  // agent 激活被 veto 的模式（带证据）→ 拒绝 mode_vetoed
  const model = ledgerModel(ws, (step, { events }) => {
    if (step === 1) {
      const hint = events.find((e) => e.type === 'human.hint');
      return { toolCalls: [bashCall('v1', `rsi mode propose --action activate --modes coding --evidence ${hint.id}`, { statement: '尝试激活', assertions: [{ type: 'exit_eq', value: 0 }] })] };
    }
    return { text: '完成' };
  });
  await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model, goal: 'veto 阻止', continue: true, hints: [{ kind: 'correction', text: '激活', persistence: 'session' }] });
  evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'submission.rejected' && e.data.kind === 'mode.propose' && e.data.reason === 'mode_vetoed'));
  // 人类显式 enable 解除 veto（clearsVeto）
  const en = runCli(['mode', 'enable', 'coding', '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(en.status, 0, en.stderr);
  const r3 = await runAgent({ workspace: ws, config: cfg(ws, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: '解除 veto', continue: true });
  assert.equal(r3.status, 'idle', r3.reason);
  evs = eventsOf(ws);
  const swEn = [...evs].reverse().find((e) => e.type === 'mode.switched' && e.data.commandId === JSON.parse(en.stdout).commandId);
  assert.ok(swEn);
  assert.deepEqual(swEn.data.clearsVeto, ['coding']);
  assert.ok(swEn.data.modes.includes('coding'));
  assert.equal(vetoedModeNames(evs).has('coding'), false);
  // 约束不随模式变化：veto/enable 前后 constraints section 文本与 sha 不变
  const boot2 = lastOf(eventsOf(ws), 'boot.digest');
  const constraintsSha2 = boot2.data.sections.find((s) => s.name === 'constraints').sha256;
  assert.equal(constraintsSha2, constraintsSha1, '模式切换不改 constraints section');
  assert.ok(boot1.data.injected.globalConstraintRefs.length === 1);
  const bd = buildBootDigest({
    ws,
    events: eventsOf(ws),
    config: normalizeConfig(localConfig(ws, { rsiHome: home })),
    basePrompt: fs.readFileSync(path.join(process.cwd(), 'prompts', 'base.md'), 'utf8'),
    goal: 'x',
    sessionId: 'ses-x',
    runId: null,
    activeModes: boot2.data.activeModes,
    globalLayer: loadGlobalLayer({ rsiHome: home }),
  });
  assert.ok(bd.constraintsText.includes('永远不要删除数据'));
  assert.ok(bd.system.includes('永远不要删除数据'));
  assert.equal(bd.sections.find((s) => s.name === 'constraints').sha256, constraintsSha2, '模式切换不改 system constraints');
  // 带 modes 的约束 CLI 请求被拒绝（用法错误 2）
  const bad = runCli(['global', 'constrain', '--text', 'x', '--modes', 'coding', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(bad.status, 2);
});

test('模式晋升到全局：工作区模式达阈值 → 全局 mode.registered；B 可列出/启用全局模式', async () => {
  const wsA = makeWs(root, 'mode-global-A');
  const home = path.join(root, 'mode-global-home');
  const dataDir = path.join(wsA, '.rsi');
  const ledger = await openLedger({ dir: dataDir, workspace: wsA });
  const lp = ledger.ledgerPrefix;
  const actIds = [1, 2, 3].map((i) => `act-${lp}-0000000${i}`);
  const def = { name: 'coding', description: '编码模式', extends: [], tags: [] };
  ledger.append(
    {
      type: 'mode.registered',
      actor: { kind: 'kernel', id: 'main' },
      data: { modeId: `mod-${lp}-00000001`, name: 'coding', description: '编码模式', layer: 'workspace', extends: [], tags: [], definitionSha256: modeDefinitionSha(def), evidenceIds: [actIds[0]], createdAt: new Date().toISOString() },
      sessionId: 'ses-a',
      runId: 'run-a',
    },
    { fsync: false },
  );
  ledger.append({ type: 'mode.switched', actor: { kind: 'kernel', id: 'main' }, data: { modes: ['coding'], trigger: 'startup', reason: 'startup', createdAt: new Date().toISOString() }, sessionId: 'ses-a', runId: null }, { fsync: false });
  for (let i = 0; i < 3; i += 1) {
    const sid = i < 2 ? 'ses-a' : 'ses-b';
    ledger.append(
      {
        type: 'action.registered',
        actor: { kind: 'kernel', id: 'main' },
        data: { actionId: actIds[i], turn: i + 1, callIndex: i, callId: `c${i}`, tool: 'bash', args: { command: 'true', expect: { statement: 'x' }, cwd: null, timeoutMs: 30000 }, cwd: wsA, timeoutMs: 30000, envDigest: sha256Tag('e') },
        sessionId: sid,
        runId: 'run-a',
      },
      { fsync: false },
    );
    ledger.append(
      {
        type: 'action.executed',
        actor: { kind: 'kernel', id: 'main' },
        data: { actionId: actIds[i], tool: 'bash', outcome: 'completed', exitCode: 0, signal: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 1, argv: null, cwd: wsA, stdout: { sha256: sha256Tag(''), bytes: 0 }, stderr: { sha256: sha256Tag(''), bytes: 0 }, evidenceIds: [], preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 }, kill: null },
        sessionId: sid,
        runId: 'run-a',
      },
      { fsync: false },
    );
    ledger.append({ type: 'expectation.evaluated', actor: { kind: 'kernel', id: 'main' }, data: { actionId: actIds[i], verdict: 'met', matched: [], unmatched: [], evaluator: 'rsi-eval/0.1' }, sessionId: sid, runId: 'run-a' }, { fsync: false });
  }
  ledger.close();
  const res = await runAgent({ workspace: wsA, config: cfg(wsA, { rsiHome: home, modes: ['coding'] }), model: createScriptedModel([{ text: '完成' }]), goal: '模式晋升' });
  assert.equal(res.status, 'idle', res.reason);
  const evsA = eventsOf(wsA);
  const rej = ofType(evsA, 'promotion.rejected').filter((e) => e.data.reason && e.data.reason.includes('evidence') || e.data.reason === 'extends_unresolved');
  assert.equal(rej.length, 0, `不应有模式资格拒绝：${ofType(evsA, 'promotion.rejected').map((e) => e.data.reason).join(',')}`);
  const promoted = ofType(evsA, 'promotion.adopted').find((e) => e.data.globalRef && e.data.globalRef.ledgerId);
  assert.ok(promoted, '应有 mode 晋升 adopted');
  const gEvs = readGlobalLedger({ rsiHome: home }).events;
  const gMode = gEvs.find((e) => e.type === 'mode.registered' && e.data.layer === 'global');
  assert.ok(gMode, '全局应有 mode.registered');
  assert.equal(gMode.data.name, 'coding');
  assert.equal(gMode.data.origin.type, 'promotion');
  assert.equal(gMode.data.origin.sourceRef.ledger, 'workspace');
  assert.match(gMode.data.definitionSha256, /^sha256:/);
  // B 无 A 定义：mode list 显示全局定义，启用后 boot 注入
  const wsB = makeWs(root, 'mode-global-B');
  const list = runCli(['mode', 'list', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(list.status, 0, list.stderr);
  const lj = JSON.parse(list.stdout);
  assert.ok(lj.modes.some((m) => m.name === 'coding' && m.layer === 'global'));
  const set = runCli(['mode', 'set', '--modes', 'coding', '--workspace', wsB, '--json'], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(set.status, 0, set.stderr);
  const resB = await runAgent({ workspace: wsB, config: cfg(wsB, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: 'B 用全局模式', continue: false });
  assert.equal(resB.status, 'idle', resB.reason);
  // 第一 run 的 boot 在模式命令消费前；第二个 run 的 boot 看到全局模式生效
  await runAgent({ workspace: wsB, config: cfg(wsB, { rsiHome: home }), model: createScriptedModel([{ text: '完成' }]), goal: 'B 再确认', continue: true });
  const bootB = lastOf(eventsOf(wsB), 'boot.digest');
  assert.deepEqual(bootB.data.activeModes, ['coding']);
  assert.deepEqual(bootB.data.undefinedModes, []);
  assert.ok(bootB.data.text.includes('coding layer=global'));
});

test('fork 子账本门：attemptPromotion 直接拒绝（promotion_forbidden_in_fork）', async () => {
  const forkEvents = [{ type: 'ledger.genesis', seq: 0, data: { kind: 'fork', ledgerId: 'led-12345678', forkId: 'frk-12345678-00000001' } }];
  const res = await attemptPromotion({
    ws: root,
    ledger: {},
    emit: () => {
      throw new Error('fork 不应写任何事件');
    },
    config: { rsiHome: path.join(root, 'fork-home') },
    events: () => forkEvents,
    sourceTarget: { kind: 'tool', name: 'jsonq', version: '1.0.0' },
    origin: { type: 'auto' },
    trigger: 'auto',
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'promotion_forbidden_in_fork');
});

test('模式切换下一回合：system.assembled reason=mode、消息尾部 [mode-change] 通知、modes section 记录最近切换', async () => {
  const ws = makeWs(root, 'mode-notify');
  const home = path.join(ws, '.rsi-home');
  runCli(['mode', 'register', '--name', 'coding', '--description', '编码模式', '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  const cfgBase = cfg(ws, { rsiHome: home });
  let r = await runAgent({ workspace: ws, config: cfgBase, model: createScriptedModel([{ text: '完成' }]), goal: '先注册' });
  assert.equal(r.status, 'idle', r.reason);
  const set = runCli(['mode', 'set', '--modes', 'coding', '--workspace', ws, '--json'], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(set.status, 0, set.stderr);
  let captured = null;
  const model = {
    name: 'capture',
    async complete(req) {
      captured = req;
      return { text: '完成', toolCalls: [], finishReason: 'stop', usage: { input: 0, output: 0 } };
    },
  };
  r = await runAgent({ workspace: ws, config: cfgBase, model, goal: '切模式通知', continue: true });
  assert.equal(r.status, 'idle', r.reason);
  assert.ok(captured, '模型应被调用');
  const lastMsg = captured.messages[captured.messages.length - 1];
  assert.ok(String(lastMsg.content).startsWith('[mode-change]'), `tail=${JSON.stringify(lastMsg).slice(0, 160)}`);
  assert.ok(String(lastMsg.content).includes('modes=coding'));
  const evs = eventsOf(ws);
  const asm = ofType(evs, 'system.assembled').find((e) => e.data.reason === 'mode');
  assert.ok(asm, `应有 system.assembled reason=mode；实际=${ofType(evs, 'system.assembled').map((e) => e.data.reason).join(',')}`);
  assert.deepEqual(asm.data.activeModes, ['coding']);
  // modes section 末尾列出本 run 最近 mode.switched 摘要
  assert.ok(String(captured.system).includes('本 run 最近模式切换'));
});

test('模式目录纯函数：extends 闭包、环/未知排除、工作区覆盖全局、工作区退休回落全局', () => {
  const cfg0 = normalizeConfig({ modes: [] });
  const base = { type: 'mode.registered', data: { modeId: 'mod-11111111-00000001', name: 'base', description: 'base', layer: 'workspace', extends: [], tags: [] } };
  const coding = { type: 'mode.registered', data: { modeId: 'mod-11111111-00000002', name: 'coding', description: 'coding', layer: 'workspace', extends: ['base'], tags: [] } };
  const switched = { type: 'mode.switched', data: { modes: ['coding'] } };
  let st = resolveModeState([base, coding, switched], cfg0, { globalLayer: null });
  assert.deepEqual(st.activeModes, ['base', 'coding']);
  assert.deepEqual(st.undefinedModes, []);
  const pkg = st.packages.find((p) => p.name === 'coding');
  assert.deepEqual(pkg.closure, ['base', 'coding']);
  assert.equal(pkg.layer, 'workspace');
  // 环
  const cyc = [
    { type: 'mode.registered', data: { modeId: 'mod-11111111-0000000a', name: 'aa', description: '', layer: 'workspace', extends: ['bb'], tags: [] } },
    { type: 'mode.registered', data: { modeId: 'mod-11111111-0000000b', name: 'bb', description: '', layer: 'workspace', extends: ['aa'], tags: [] } },
    { type: 'mode.switched', data: { modes: ['aa'] } },
  ];
  st = resolveModeState(cyc, cfg0, { globalLayer: null });
  assert.deepEqual(st.activeModes, [], '环模式不生效');
  assert.ok(st.invalidModes.includes('aa'));
  assert.ok(st.catalog.invalid.some((i) => i.name === 'aa' && i.reason === 'extends_cycle'));
  // 未知 extends
  const bad = [
    { type: 'mode.registered', data: { modeId: 'mod-11111111-0000000c', name: 'cc', description: '', layer: 'workspace', extends: ['nope'], tags: [] } },
    { type: 'mode.switched', data: { modes: ['cc'] } },
  ];
  st = resolveModeState(bad, cfg0, { globalLayer: null });
  assert.ok(st.catalog.invalid.some((i) => i.name === 'cc' && i.reason === 'extends_unresolved'));
  assert.deepEqual(st.activeModes, []);
  // 工作区覆盖全局；退休后回落全局
  const gLayer = {
    modes: [{ name: 'coding', modeId: 'mod-22222222-00000001', description: 'global coding', extends: [], tags: [], layer: 'global', state: 'active', definitionSha256: modeDefinitionSha({ name: 'coding', description: 'global coding', extends: [], tags: [] }) }],
  };
  st = resolveModeState([base, coding, switched], cfg0, { globalLayer: gLayer });
  assert.equal(st.catalog.byName.get('coding').layer, 'workspace');
  assert.equal(st.catalog.byName.get('coding').description, 'coding');
  const retired = { type: 'mode.retired', data: { modeId: 'mod-11111111-00000002', name: 'coding', layer: 'workspace', reason: 'human' } };
  st = resolveModeState([base, coding, switched, retired], cfg0, { globalLayer: gLayer });
  assert.equal(st.catalog.byName.get('coding').layer, 'global');
  assert.equal(st.catalog.byName.get('coding').description, 'global coding');
});
