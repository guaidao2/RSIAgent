// M1c/M1d 统一评审返修测试：B1-B5 与关键 P1（符号链接/多绑定人类命令/扫描上限/尾重读/extends 模式晋升）。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { blobPathFor, sha256Tag, canonicalize, computeEventHash, openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, makeWs, runCli, cleanCliEnv, globalEvents, setupStableTool, invokeOnceInNewSession, localConfig as localCfgHelper } from './m1c-helpers.mjs';
import {
  withGlobalWriter,
  globalPaths,
  readGlobalLedger,
  loadGlobalLayer,
  globalToolVersionDir,
  projectGlobalEvents,
} from '../src/kernel/global.mjs';
import { runGlobalControlTransaction } from '../src/kernel/global-control.mjs';
import { resumePromotion, evaluateCandidate, projectPromotions, globalRetireTarget, globalLayerEnabled } from '../src/kernel/promotion.mjs';
import { modeDefinitionSha, resolveModeState, resolveModeCatalog } from '../src/kernel/modes.mjs';
import { planModeCommand, applyModeCommand, applyModeProposal } from '../src/kernel/mode-control.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { scanFields } from '../src/kernel/promotion.mjs';
import { makeTestEngine } from './m1a-helpers.mjs';
import { submitHumanCommand } from '../src/kernel/requests.mjs';
import { humanProvenance } from '../src/kernel/human-control.mjs';
import { projectTools } from '../src/kernel/tools.mjs';
import { localConfig } from './helpers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1cd-fixes');
  const { resolveBash } = await import('../src/kernel/bash.mjs');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

const ev = (seq, type, data, sessionId = 'ses-1') => ({
  seq,
  id: `evt-x-${String(seq).padStart(8, '0')}`,
  hash: `sha256:${String(seq + 1).padStart(64, 'a')}`,
  type,
  data,
  ts: '2026-01-01T00:00:00.000Z',
  v: 1,
  sessionId,
  runId: 'run-1',
  actor: { kind: 'kernel', id: 'main' },
});

function makeExperienceWs(name, text) {
  const ws = makeWs(root, name);
  return (async () => {
    const ledger = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const lp = ledger.ledgerPrefix;
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const buf = Buffer.from(`content-${name}-${i}`, 'utf8');
      const sha = sha256Tag(buf);
      const file = blobPathFor(ws, sha);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buf);
      const evidenceId = `ev-${lp}-${String(i + 1).padStart(8, '0')}`;
      ids.push(evidenceId);
      ledger.append(
        {
          type: 'evidence.recorded',
          actor: { kind: 'kernel', id: 'main' },
          data: { evidenceId, actionId: `act-${lp}-${String(i + 1).padStart(8, '0')}`, kind: 'stdout', label: 'x', sha256: sha, bytes: buf.length, sourcePath: file },
          sessionId: `ses-${(i % 2) + 1}`,
          runId: `run-${(i % 2) + 1}`,
        },
        { fsync: false },
      );
    }
    ledger.append(
      {
        type: 'experience.recorded',
        actor: { kind: 'agent', id: 'main' },
        data: {
          experienceId: `exp-${lp}-00000001`,
          title: '经验',
          text,
          kind: 'recipe',
          tags: [],
          layer: 'workspace',
          scope: 'workspace',
          modes: [],
          evidenceIds: ids,
          claimIds: [],
          refs: {},
          origin: { type: 'agent' },
          evidenceScope: 'local',
          inject: 'normal',
          supersedes: [],
          contentSha256: sha256Tag(text),
          createdAt: new Date().toISOString(),
        },
        sessionId: 'ses-1',
        runId: 'run-1',
      },
      { fsync: false },
    );
    ledger.close();
    return ws;
  })();
}

test('B1：civilization.global.enabled=false 不读不写——无 promotion.*/全局文件、读为 disabled、控制事务与 CLI 写拒绝', async () => {
  const ws = await makeExperienceWs('disabled-ws', '普通经验');
  const home = path.join(root, 'disabled-home');
  const disableCfg = { civilization: { global: { enabled: false } }, rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } };
  const r = await runAgent({ workspace: ws, config: localConfig(ws, disableCfg), model: createScriptedModel([{ text: '完成' }]), goal: 'disabled' });
  assert.equal(r.status, 'idle', r.reason);
  const evs = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
  assert.equal(evs.filter((e) => e.type.startsWith('promotion.')).length, 0, '禁用时不写 promotion.*');
  assert.equal(fs.existsSync(home), false, '禁用时不创建/写全局层');
  assert.equal(loadGlobalLayer({ rsiHome: home, config: { civilization: { global: { enabled: false } } } }).status, 'disabled');
  assert.equal(globalLayerEnabled({ civilization: { global: { enabled: false } } }), false);
  // 控制事务直接调用也拒绝
  const res = runGlobalControlTransaction({ rsiHome: home, command: 'constrain', args: { text: 'x' }, config: { civilization: { global: { enabled: false } } } });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'global_disabled');
  assert.equal(fs.existsSync(home), false);
  // CLI 写命令拒绝
  const cfgFile = path.join(root, 'disabled-cfg.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ civilization: { global: { enabled: false } } }), 'utf8');
  const home2 = path.join(root, 'disabled-cli-home');
  const cli = runCli(['global', 'constrain', '--text', 'x', '--config', cfgFile, '--rsi-home', home2, '--workspace', ws], { ws });
  assert.equal(cli.status, 1, cli.stderr);
  assert.equal(fs.existsSync(home2), false);
  const cli2 = runCli(['promote', 'propose', 'experience:exp-x', '--config', cfgFile, '--rsi-home', home2, '--workspace', ws], { ws });
  assert.equal(cli2.status, 1);
  // attemptPromotion 入口直接拒绝（不写事件）
  const ledger = await openLedger({ dir: path.join(root, 'disabled-direct', '.rsi'), workspace: path.join(root, 'disabled-direct') });
  const helper = await import('../src/kernel/promotion.mjs');
  const direct = await helper.attemptPromotion({
    ws,
    ledger,
    emit: () => {
      throw new Error('不应写事件');
    },
    config: { civilization: { global: { enabled: false } } },
    events: () => ledger.readAll(),
    sourceTarget: { kind: 'experience', id: 'exp-x' },
  });
  assert.equal(direct.reason, 'global_disabled');
  ledger.close();
});

test('B2：RSI_HOME 内 tools 为 symlink/junction → 写者/读/repair 拒绝 GLOBAL_PATH_UNSAFE，外部目录不被移动', () => {
  const base = path.join(root, 'symlink-base');
  const home = path.join(base, 'home');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(outside, 'victim', 'versions', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'victim', 'versions', 'v1', 'manifest.json'), '{}', 'utf8');
  fs.mkdirSync(home, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(home, 'tools'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    return; // 平台不允许创建链接（非管理员/受限）时跳过
  }
  assert.throws(
    () =>
      withGlobalWriter({
        rsiHome: home,
        mutate: (w) =>
          w.appendGlobal('human.hint', { kind: 'constraint', text: 'x', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-sym' }, { kind: 'human', id: 'cli' }),
      }),
    (e) => e.code === 'GLOBAL_PATH_UNSAFE',
  );
  assert.deepEqual(fs.readdirSync(path.join(outside, 'victim', 'versions')), ['v1'], '外部版本目录未被移动');
  assert.equal(fs.existsSync(path.join(outside, '.orphans')), false);
  assert.throws(() => loadGlobalLayer({ rsiHome: home }), (e) => e.code === 'GLOBAL_PATH_UNSAFE');
  assert.throws(() => runGlobalControlTransaction({ rsiHome: home, command: 'repair', args: {} }), (e) => e.code === 'GLOBAL_PATH_UNSAFE');
  assert.deepEqual(fs.readdirSync(path.join(outside, 'victim', 'versions')), ['v1']);
});

test('B3：fork.seed 模式兼容 nested definition 与展开形状；extends 闭包/退休；seed.activeModes 优先', () => {
  const baseDef = { name: 'base', description: 'base desc', extends: [], tags: ['b'] };
  const codingDef = { name: 'coding', description: '编码模式', extends: ['base'], tags: ['x'] };
  const nestedSeed = {
    modes: [
      { name: 'base', definition: baseDef, definitionSha: modeDefinitionSha(baseDef), definitionSha256: modeDefinitionSha(baseDef), layer: 'workspace' },
      { name: 'coding', definition: codingDef, definitionSha: modeDefinitionSha(codingDef), definitionSha256: modeDefinitionSha(codingDef), layer: 'workspace' },
    ],
    activeModes: ['coding'],
  };
  let st = resolveModeState([], {}, { fork: { seed: nestedSeed } });
  assert.deepEqual(st.undefinedModes, []);
  assert.deepEqual(st.activeModes, ['base', 'coding'], 'nested definition seed 应解析出 extends 闭包');
  assert.equal(st.catalog.byName.get('coding').description, '编码模式');
  // 展开形状（m1f 修复后的目标形状）
  const flatSeed = {
    modes: [
      { name: 'base', modeId: 'mod-p-1', description: 'base desc', extends: [], tags: ['b'], definition: baseDef, definitionSha: modeDefinitionSha(baseDef), definitionSha256: modeDefinitionSha(baseDef), layer: 'workspace' },
      { name: 'coding', modeId: 'mod-p-2', description: '编码模式', extends: ['base'], tags: ['x'], definition: codingDef, definitionSha: modeDefinitionSha(codingDef), definitionSha256: modeDefinitionSha(codingDef), layer: 'workspace' },
    ],
    activeModes: ['coding'],
  };
  st = resolveModeState([], {}, { fork: { seed: flatSeed } });
  assert.deepEqual(st.activeModes, ['base', 'coding']);
  assert.equal(st.catalog.byName.get('coding').modeId, 'mod-p-2');
  // 子 mode.retired 退休 seed 模式：不再回落 seed
  const retiredEvents = [{ seq: 2, type: 'mode.retired', data: { modeId: 'mod-p-2', name: 'coding', layer: 'workspace', reason: 'retired' } }];
  const cat = resolveModeCatalog({ events: retiredEvents, fork: { seed: flatSeed } });
  assert.equal(cat.byName.has('coding'), false, '退休 seed 模式后不回落');
  assert.equal(cat.byName.has('base'), true, '未退休的父模式仍可用');
  // fork.seed.activeModes 优先于 fork.activeModes（manifest）
  const st2 = resolveModeState([], {}, { fork: { activeModes: ['fromManifest'], seed: { activeModes: ['fromSeed'] } } });
  assert.deepEqual(st2.rawModes, ['fromSeed']);
});

test('B4：extends 下 disable/retire/deactivate 从 raw 计算；父模式不因 effective 回写继续生效', () => {
  const reg = (seq, name, ext) =>
    ev(seq, 'mode.registered', {
      modeId: `mod-x-${name}`,
      name,
      description: '',
      layer: 'workspace',
      extends: ext,
      tags: [],
      definitionSha256: modeDefinitionSha({ name, description: '', extends: ext, tags: [] }),
      evidenceIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  const events = [reg(1, 'base', []), reg(2, 'child', ['base']), ev(3, 'mode.switched', { modes: ['child'] })];
  let st = resolveModeState(events, {});
  assert.deepEqual(st.activeModes, ['base', 'child']);
  // human disable child → raw [] → active []
  let plan = planModeCommand({ events, config: {}, kind: 'mode.disable', payload: { modes: ['child'] } });
  assert.deepEqual(plan.plan.modes, []);
  let st2 = resolveModeState([...events, ev(4, 'mode.switched', { modes: plan.plan.modes })], {});
  assert.deepEqual(st2.activeModes, []);
  // agent deactivate child → mode.switched.modes = []（不是 ['base']）
  const emitted = [];
  const res = applyModeProposal({
    eventsNow: () => events,
    emit: (type, data) => emitted.push({ type, data }),
    ws: root,
    ledgerPrefix: '11111111',
    config: {},
    payload: { action: 'deactivate', modes: ['child'] },
    trigger: 'human',
  });
  assert.equal(res.ok, true);
  const sw = emitted.find((e) => e.type === 'mode.switched');
  assert.deepEqual(sw.data.modes, []);
  assert.deepEqual(sw.data.previousModes, ['child']);
  // retire child：退休后 raw 移除 child，父模式不再生效
  const planR = planModeCommand({ events, config: {}, kind: 'mode.retire', payload: { name: 'child' } });
  assert.deepEqual(planR.plan.activeModes, ['child']);
  const emitted2 = [];
  applyModeCommand({ plan: planR.plan, emit: (type, data) => emitted2.push({ type, data }), ws: root, ledgerPrefix: '11111111', config: {}, kind: 'mode.retire', commandId: 'cmd-r', payload: { name: 'child' } });
  const retireSw = emitted2.find((e) => e.type === 'mode.switched');
  assert.deepEqual(retireSw.data.modes, []);
  const allEvs = [...events, ...emitted2.map((e, i) => ev(10 + i, e.type, e.data))];
  const st3 = resolveModeState(allEvs, {});
  assert.deepEqual(st3.activeModes, []);
});

test('B5：accepted 后源失效（evalRes 失败）→ 写 promotion.rejected 终态，不永久卡 accepted', async () => {
  const ws = makeWs(root, 'accepted-stuck');
  const ledger = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
  const lp = ledger.ledgerPrefix;
  const pid = `prm-${lp}-aaaaaaaa`;
  const actor = { kind: 'kernel', id: 'main' };
  ledger.append(
    {
      type: 'promotion.proposed',
      actor,
      data: {
        promotionId: pid,
        kind: 'experience',
        source: { layer: 'workspace', id: `exp-${lp}-00000001`, sha256: sha256Tag('x'), ledgerId: ledger.ledgerId, workspaceId: ledger.workspaceId, ref: null },
        target: { layer: 'global', scope: 'global', modes: [] },
        eligibility: { oracle: false, stable: true, uses: 3, sessions: 2, workspaces: 1, vetoed: false },
        evidenceIds: [],
        origin: { type: 'auto' },
        attemptKey: sha256Tag('k'),
        createdAt: new Date().toISOString(),
      },
      sessionId: null,
      runId: null,
    },
    { fsync: false },
  );
  ledger.append(
    { type: 'promotion.accepted', actor, data: { promotionId: pid, sourceHash: sha256Tag('x'), eligibility: {}, scan: { ok: true, ruleVersion: 'rsi.scan/1', findingsHash: sha256Tag('f') }, decidedBy: 'kernel', target: { layer: 'global', scope: 'global', modes: [] }, createdAt: new Date().toISOString() }, sessionId: null, runId: null },
    { fsync: false },
  );
  const emit = (type, data) => {
    ledger.append({ type, actor, data, sessionId: null, runId: null }, { fsync: false });
  };
  const res = await resumePromotion({
    ws,
    emit,
    config: { rsiHome: path.join(root, 'accepted-home'), promotion: { maxAttempts: 3 } },
    events: () => ledger.readAll(),
    promotionId: pid,
    evalRes: { ok: false, reason: 'no_valid_evidence', eligibility: { uses: 0, sessions: 0 } },
  });
  assert.equal(res.state, 'rejected');
  const evs = ledger.readAll();
  assert.ok(evs.some((e) => e.type === 'promotion.rejected' && e.data.promotionId === pid && e.data.reason === 'no_valid_evidence'));
  const p = projectPromotions(evs).find((x) => x.promotionId === pid);
  assert.equal(p.state, 'rejected');
  assert.equal(evs.filter((e) => e.type === 'promotion.rejected').length, 1);
  ledger.close();
});

test('P1-1：全局模式退休后重新注册同名 → global veto 退休当前 active 定义（不再永久 noop）', () => {
  const home = path.join(root, 'mode-reregister-home');
  const defA = { name: 'x', description: '', extends: [], tags: [] };
  const defB = { name: 'x', description: 'new', extends: [], tags: [] };
  let result;
  withGlobalWriter({
    rsiHome: home,
    mutate: (w) => {
      w.appendGlobal('mode.registered', { modeId: 'mod-11111111-aaaaaaaa', name: 'x', description: '', layer: 'global', extends: [], tags: [], definitionSha256: modeDefinitionSha(defA), origin: { type: 'promotion', promotionId: 'prm-11111111-aaaaaaaa' } }, { kind: 'kernel', id: 'global' });
      w.appendGlobal('mode.retired', { modeId: 'mod-11111111-aaaaaaaa', name: 'x', layer: 'global', reason: 'human-veto', commandId: 'cmd-a', origin: { type: 'human-veto', commandId: 'cmd-a' } }, { kind: 'human', id: 'cli' });
      w.appendGlobal('mode.registered', { modeId: 'mod-11111111-bbbbbbbb', name: 'x', description: 'new', layer: 'global', extends: [], tags: [], definitionSha256: modeDefinitionSha(defB), origin: { type: 'promotion', promotionId: 'prm-11111111-bbbbbbbb' } }, { kind: 'kernel', id: 'global' });
      result = globalRetireTarget({ writer: w, kind: 'mode', target: { name: 'x' }, reason: 'human-veto', commandId: 'cmd-b', workspaceId: null, actor: { kind: 'human', id: 'cli' } });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(Boolean(result.noop), false, '新 active 定义不应被旧 retired 判成 noop');
  const layer = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer.modes.filter((m) => m.state === 'active').length, 0);
  assert.equal(layer.modes.find((m) => m.modeId === 'mod-11111111-bbbbbbbb').state, 'retired');
});

test('P1-2：多绑定下人类 tool retire/rollback/veto 作用于对应绑定（或全部 active）', async () => {
  const ws = makeWs(root, 'multi-human');
  const { engine, emit, close } = await makeTestEngine(ws, { sessionId: 'ses-h', runId: 'run-h', boot: false });
  const life = (version, binding, modes, to = 'stable') =>
    emit('tool.lifecycle', { tool: 't', version, from: to === 'stable' ? 'candidate' : 'trial', to, reason: 'test', layer: 'workspace', modes, modeBinding: binding });
  life('0.9.0', 'coding', ['coding']);
  life('1.0.0', 'coding', ['coding']);
  life('2.0.0', 'security', ['security']);
  life('3.0.0', 'security', ['security']);
  const consume = async (kind, payload) => {
    submitHumanCommand(ws, { kind, payload, ...humanProvenance() });
    await engine.testHooks.consumeHuman();
  };
  // 人类 retire --version 3.0.0（security 绑定）
  await consume('tool.retire', { name: 't', version: '3.0.0' });
  let evs = engine.eventsNow();
  let retired = evs.filter((e) => e.type === 'tool.lifecycle' && e.data.to === 'retired').at(-1);
  assert.equal(retired.data.version, '3.0.0');
  assert.equal(retired.data.modeBinding, 'security');
  // 人类 rollback coding 的 --to 0.9.0（按版本定位绑定）
  await consume('tool.rollback', { name: 't', toVersion: '0.9.0' });
  evs = engine.eventsNow();
  const rb = evs.filter((e) => e.type === 'tool.rollback').at(-1);
  assert.equal(rb.data.fromVersion, '1.0.0');
  assert.equal(rb.data.toVersion, '0.9.0');
  assert.equal(rb.data.modeBinding, 'coding');
  // 人类 veto 工具名：作用于全部 active 绑定（此时仅 coding 0.9.0 仍 active，无 prev → retire；t.activeVersion 为 null 也不能判成“已生效”而空转）
  await consume('veto', { target: { type: 'tool', name: 't' }, reason: 'stop' });
  evs = engine.eventsNow();
  const retiredVersions = evs.filter((e) => e.type === 'tool.lifecycle' && e.data.to === 'retired' && e.data.reason === 'human_veto').map((e) => e.data.version);
  assert.ok(retiredVersions.includes('0.9.0'), 'veto 应 retire coding 绑定 0.9.0');
  const t = projectTools(evs).t;
  assert.equal(Object.values(t.bindings).every((b) => !b.activeVersion), true, 'veto 后无 active 绑定');
  close();
});

test('P1-4/P1-5：字段扫描上限 fail-closed；读方残尾重试会重读文件并看到新补齐的合法行', async () => {
  const lim = scanFields('experience', { text: 'abcdefghij' }, { maxBytes: 3, maxFiles: 10 });
  assert.equal(lim.limitExceeded, true);
  assert.equal(lim.reason, 'maxBytes');
  const clean = scanFields('experience', { text: 'ok' }, { maxBytes: 100, maxFiles: 10 });
  assert.equal(clean.ok, true);

  const home = path.join(root, 'tail-reread-home');
  withGlobalWriter({ rsiHome: home, mutate: (w) => w.appendGlobal('human.hint', { kind: 'constraint', text: 'one', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-t1' }, { kind: 'human', id: 'cli' }) });
  const file = globalPaths(home).ledgerFile;
  const evs = globalEvents(home);
  const prefix = evs[0].data.ledgerId.slice(4);
  const next = {
    v: 1,
    seq: 2,
    id: `evt-${prefix}-00000002`,
    ts: new Date().toISOString(),
    sessionId: null,
    runId: null,
    actor: { kind: 'human', id: 'cli' },
    type: 'human.hint',
    data: { kind: 'constraint', text: 'two', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-t2' },
    prevHash: evs.at(-1).hash,
  };
  next.hash = computeEventHash(next);
  const line = `${canonicalize(next)}\n`;
  const half = line.slice(0, Math.floor(line.length / 2));
  fs.appendFileSync(file, half, 'utf8');
  // 确定性：readGlobalLedger 在读出初始 buf 之后才调用 now()。用 now 钩子在这一刻同步补齐尾部，
  // 不依赖子进程/定时器的调度时序；若读方重试时不重读文件（旧的 buf 快照），将一直等到 deadline
  // 并返回 pendingTail，下面的断言会失败，因此仍然验证“重试会重读文件并看到新补齐的行”。
  let appended = false;
  let nowCalls = 0;
  const deterministicNow = () => {
    const t = Date.now();
    nowCalls += 1;
    if (!appended) {
      appended = true;
      fs.appendFileSync(file, line.slice(half.length), 'utf8');
    }
    return t;
  };
  const t0 = Date.now();
  const r = readGlobalLedger({ rsiHome: home, readWaitMs: 3000, now: deterministicNow });
  const ms = Date.now() - t0;
  assert.equal(appended, true);
  assert.ok(nowCalls >= 2, '应进入过重试循环（至少一次 now() 用于 deadline、一次用于重试判定）');
  assert.equal(r.pendingTail, null);
  assert.equal(r.head.seq, 2);
  assert.equal(r.events.at(-1).data.text, 'two');
  // 重试间隔固定 25ms；对并行负载留足余量，但仍证明不会等满 readWaitMs。
  assert.ok(ms < 1500, `重试应在补齐后尽快返回，而不是等满 readWaitMs（实际 ${ms}ms）`);
});

test('P1-6/P1-8：extends 模式按 effective 闭包统计使用；可解析全局 extends；模式证据校验 blob/动作', () => {
  const baseDef = { name: 'base', description: '', extends: [], tags: [] };
  const codingDef = { name: 'coding', description: '', extends: ['base'], tags: [] };
  const mkEv = (seq, type, data, sessionId = 'ses-1') => ({
    seq,
    id: `evt-x-${String(seq).padStart(8, '0')}`,
    hash: `sha256:${String(seq + 1).padStart(64, 'a')}`,
    type,
    data,
    ts: '2026-01-01T00:00:00.000Z',
    v: 1,
    sessionId,
    runId: 'run-1',
    actor: { kind: 'kernel', id: 'main' },
  });
  let evs = [
    mkEv(0, 'ledger.genesis', { ledgerId: 'led-22222222', kind: 'workspace', workspaceId: 'ws-1' }),
    mkEv(1, 'mode.registered', { modeId: 'mod-x-base', name: 'base', description: '', layer: 'workspace', extends: [], tags: [], definitionSha256: modeDefinitionSha(baseDef), evidenceIds: ['act-x-ev1'] }),
    mkEv(2, 'mode.registered', { modeId: 'mod-x-coding', name: 'coding', description: '', layer: 'workspace', extends: ['base'], tags: [], definitionSha256: modeDefinitionSha(codingDef), evidenceIds: [] }),
    mkEv(3, 'mode.switched', { modes: ['coding'], trigger: 'agent' }),
    mkEv(4, 'action.registered', { actionId: 'act-x-ev1' }),
    mkEv(5, 'action.executed', { actionId: 'act-a1' }, 'ses-1'),
    mkEv(6, 'action.executed', { actionId: 'act-a2' }, 'ses-1'),
    mkEv(7, 'action.executed', { actionId: 'act-a3' }, 'ses-2'),
    mkEv(8, 'expectation.evaluated', { actionId: 'act-a1', verdict: 'met' }),
    mkEv(9, 'expectation.evaluated', { actionId: 'act-a2', verdict: 'met' }),
    mkEv(10, 'expectation.evaluated', { actionId: 'act-a3', verdict: 'met' }),
  ];
  let r = evaluateCandidate({ kind: 'mode', target: { kind: 'mode', name: 'base' }, events: evs, globalLayer: { modes: [] }, config: { promotion: { auto: false, minRealUses: 3, minSessions: 2 } }, ws: null });
  assert.equal(r.ok, true, `base 在 coding 闭包内应计数：${r.reason}`);
  assert.equal(r.eligibility.uses, 3);
  assert.equal(r.eligibility.sessions, 2);
  // 证据无效（blob 不存在）→ no_valid_evidence；不能用伪造事件 id
  const withBadEvidence = evs.map((e) => (e.type === 'mode.registered' && e.data.name === 'base' ? { ...e, data: { ...e.data, evidenceIds: ['ev-00000000-00000001'] } } : e));
  r = evaluateCandidate({ kind: 'mode', target: { kind: 'mode', name: 'base' }, events: withBadEvidence, globalLayer: { modes: [] }, config: { promotion: { auto: false } }, ws: null });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_valid_evidence');
  // extends 指向全局模式可解析
  const defGlobalExt = { name: 'gext', description: 'g', extends: [], tags: [] };
  const wdef = { name: 'wmode', description: '', extends: ['gext'], tags: [] };
  const gevs = [
    mkEv(0, 'ledger.genesis', { ledgerId: 'led-33333333', kind: 'workspace', workspaceId: 'ws-3' }),
    mkEv(1, 'mode.registered', { modeId: 'mod-x-w', name: 'wmode', description: '', layer: 'workspace', extends: ['gext'], tags: [], definitionSha256: modeDefinitionSha(wdef), evidenceIds: ['act-x-e1'] }),
    mkEv(2, 'mode.switched', { modes: ['wmode'], trigger: 'agent' }),
    mkEv(3, 'action.registered', { actionId: 'act-x-e1' }),
  ];
  for (let i = 0; i < 3; i += 1) gevs.push(mkEv(10 + i * 2, 'action.executed', { actionId: `act-w${i}` }, i < 2 ? 'ses-1' : 'ses-2'));
  for (let i = 0; i < 3; i += 1) gevs.push(mkEv(11 + i * 2, 'expectation.evaluated', { actionId: `act-w${i}`, verdict: 'met' }));
  const gLayer = { modes: [{ name: 'gext', modeId: 'mod-g-1', description: 'g', extends: [], tags: [], layer: 'global', state: 'active', definitionSha256: modeDefinitionSha(defGlobalExt) }] };
  r = evaluateCandidate({ kind: 'mode', target: { kind: 'mode', name: 'wmode' }, events: gevs, globalLayer: gLayer, config: { promotion: { auto: false, minRealUses: 3, minSessions: 2 } }, ws: null });
  assert.equal(r.ok, true, `extends 全局模式应可解析：${r.reason}`);
});


test('P1-12：已 adopted 的晋升被工作区 veto 后，下一维护边界自动在全局退休/回滚', async () => {
  const ws = makeWs(root, 'veto-adopted');
  const home = path.join(ws, '.rsi-home');
  await setupStableTool({ root, ws, bashPath, uses: 3 });
  await invokeOnceInNewSession({ ws, bashPath });
  const before = loadGlobalLayer({ rsiHome: home });
  assert.equal(before.tools.length, 1, '应已晋升到全局');
  const v = runCli(['veto', '--tool', 'jsonq', '--reason', '不再使用', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(v.status, 0, v.stderr);
  const r = await runAgent({
    workspace: ws,
    config: localConfig(ws, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: 'veto 后收敛',
    continue: true,
  });
  assert.equal(r.status, 'idle', r.reason);
  const after = loadGlobalLayer({ rsiHome: home });
  assert.equal(after.tools.length, 0, 'adopted 后的工作区 veto 应在维护边界映射到全局退休/回滚');
  const gev = globalEvents(home);
  const retireEv = gev.filter((e) => e.type === 'tool.lifecycle' && e.data.to === 'retired').at(-1);
  assert.ok(retireEv, '全局应有退休事件');
  assert.equal(retireEv.data.origin?.type, 'human-veto');
  assert.ok(retireEv.data.origin?.promotionId, '全局退休事件应带 promotionId 供审计');
});

test('P1-14：rsi audit 可按全局事件 id / 全局 modeId 读取全局审计链', () => {
  const home = path.join(root, 'audit-global-home');
  withGlobalWriter({ rsiHome: home, mutate: (w) => w.appendGlobal('human.hint', { kind: 'constraint', text: '全局审计约束', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-aud' }, { kind: 'human', id: 'cli' }) });
  const gevs = globalEvents(home);
  const target = gevs.find((e) => e.type === 'human.hint');
  const ws = makeWs(root, 'audit-empty-ws');
  const r = runCli(['audit', target.id, '--json', '--workspace', ws, '--rsi-home', home], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.events.some((e) => e.ledger === 'global' && e.eventId === target.id));
  const miss = runCli(['audit', 'evt-00000000-00000099', '--json', '--workspace', ws, '--rsi-home', home], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(miss.status, 1);
});
