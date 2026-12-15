// M4/M5/M6：结构化 Ref、fork.seed 合并、M1c 全局层形状注入；以及 M7 模式解析、M8/global 语义。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { buildBootDigest, bootDigestEventData, resolveActiveModes, projectExperienceState, projectToolView } from '../src/kernel/civilization.mjs';
import { submitRequest } from '../src/kernel/requests.mjs';
import { inspectLedger, sha256Tag, computeEventHash } from '../src/kernel/ledger.mjs';
import { loadGlobalLayer } from '../src/kernel/layers.mjs';
import { StartupError } from '../src/kernel/errors.mjs';
import {
  REPO_ROOT,
  makeTempDir,
  removeTempDir,
  localConfig,
  makeWs,
  eventsOf,
  ofType,
  lastOf,
  runCli,
  bashCall,
  writeGlobalLedger,
} from './m1b-helpers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1b-fork');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 20, wallClockMs: 120000 }, ...overrides });
}
async function consume(ws, config = null) {
  const res = await runAgent({ workspace: ws, config: config ?? cfg(ws), model: createScriptedModel([{ text: 'consumed' }]), continue: true });
  assert.equal(res.status, 'idle', res.reason);
  return res;
}
async function addEvidence(ws, tag) {
  const model = createScriptedModel([
    { toolCalls: [bashCall(`e-${tag}`, `echo ${tag}`, { statement: '输出标记', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_contains', value: tag }] })] },
    { text: 'ok' },
  ]);
  const res = await runAgent({ workspace: ws, config: cfg(ws), model, goal: `造证据 ${tag}` });
  assert.equal(res.status, 'idle');
  const evs = eventsOf(ws);
  const actionId = evs.find((e) => e.type === 'action.registered' && e.data.args?.command === `echo ${tag}`).data.actionId;
  const ev = evs.find((e) => e.type === 'evidence.recorded' && e.data.actionId === actionId && e.data.kind === 'stdout');
  assert.ok(ev);
  return { evidenceId: ev.data.evidenceId, evidenceEvent: ev, actionId, sha256: ev.data.sha256 };
}
function submitExp(ws, payload) {
  return submitRequest(ws, { kind: 'experience.submit', payload, origin: {} });
}

test('M4：本账结构化 Ref（event id+hash）正例；hash 不符/畸形/空证据负例；projection 保留 Ref 并标 external/unverified', async () => {
  const ws = makeWs(root, 'localref');
  const { evidenceEvent } = await addEvidence(ws, 'localref');
  const info = inspectLedger({ dir: path.join(ws, '.rsi') });
  const ref = {
    ledger: 'workspace',
    ledgerId: info.ledgerId,
    workspaceId: info.workspaceId,
    id: evidenceEvent.id,
    seq: evidenceEvent.seq,
    hash: evidenceEvent.hash,
  };
  const req = submitExp(ws, { title: 'Ref 正例', text: '正文 ref', kind: 'recipe', evidenceIds: [ref] });
  await consume(ws);
  let evs = eventsOf(ws);
  const rec = evs.find((e) => e.type === 'experience.recorded' && e.data.title === 'Ref 正例');
  assert.ok(rec, '本账 Ref 应被接受');
  const expId = rec.data.experienceId;
  assert.deepEqual(rec.data.evidenceIds, [ref]);
  const st = projectExperienceState(evs, { ws, ledgerId: info.ledgerId });
  const e = st.experiences.find((x) => x.experienceId === expId);
  assert.equal(e.state, 'active');
  assert.deepEqual(e.evidenceIds, [ref]);
  // CLI show 逐条校验结构 Ref，不输出 object 字符串
  const show = runCli(['experience', 'show', expId, '--workspace', ws, '--json'], { ws });
  assert.equal(show.status, 0, show.stderr);
  const out = JSON.parse(show.stdout);
  assert.equal(out.evidence.length, 1);
  assert.ok(out.evidence[0].Ref);
  assert.equal(out.evidence[0].ok, true);
  assert.equal(out.evidence[0].verified, true);
  assert.equal(out.evidence[0].external, false);
  // hash 不符 → 拒绝
  const badReq = submitExp(ws, { title: 'Ref 负例', text: '正文', kind: 'recipe', evidenceIds: [{ ...ref, hash: `sha256:${'0'.repeat(64)}` }] });
  await consume(ws);
  evs = eventsOf(ws);
  const rej = ofType(evs, 'submission.rejected').find((x) => x.data.requestId === badReq);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'experience_ref_invalid');
  assert.ok(!evs.some((x) => x.type === 'experience.recorded' && x.data.title === 'Ref 负例'));
  // seq 与 id 指向事件不符 → 拒绝（不能只信 id）
  const badSeqReq = submitExp(ws, { title: 'Ref seq 负例', text: '正文', kind: 'recipe', evidenceIds: [{ ...ref, seq: ref.seq + 1 }] });
  await consume(ws);
  evs = eventsOf(ws);
  assert.equal(ofType(evs, 'submission.rejected').find((x) => x.data.requestId === badSeqReq).data.reason, 'experience_ref_invalid');
  assert.ok(!evs.some((x) => x.type === 'experience.recorded' && x.data.title === 'Ref seq 负例'));
  // 跨工作区 Ref 普通提交拒绝
  const { ledgerId: _omitLedgerId, ...refNoLocalId } = ref;
  const crossReq = submitExp(ws, {
    title: '跨账负例',
    text: '正文',
    kind: 'recipe',
    evidenceIds: [{ ...refNoLocalId, sourceLedgerId: 'led-ffffffff' }],
  });
  await consume(ws);
  evs = eventsOf(ws);
  assert.equal(ofType(evs, 'submission.rejected').find((x) => x.data.requestId === crossReq).data.reason, 'experience_ref_invalid');
  // 外部 Ref：结构合法但源账不可读 → 保留 Ref，标 external/unverified，不误判 stale
  const extRef = { ledger: 'global', sourceLedgerId: 'led-11111111', id: 'evt-11111111-00000001', seq: 1, hash: `sha256:${'a'.repeat(64)}` };
  const extEvents = [
    {
      seq: 1,
      id: 'evt-00000000-00000001',
      type: 'experience.recorded',
      data: {
        experienceId: 'exp-bbbbbbbb-00000001',
        title: '外部经验',
        text: '外部正文',
        kind: 'recipe',
        tags: [],
        modes: [],
        evidenceIds: [extRef],
        evidenceScope: 'external',
        refs: {},
      },
    },
  ];
  const extState = projectExperienceState(extEvents, { ws, ledgerId: 'led-00000000' });
  const ext = extState.experiences[0];
  assert.equal(ext.state, 'active');
  assert.equal(ext.evidenceStatus, 'external_unverified');
  assert.equal(ext.unverifiedReason, 'source_ledger_unavailable');
  assert.deepEqual(ext.evidenceIds, [extRef]);
  // 空/畸形外部证据被拒绝为 stale
  const staleState = projectExperienceState(
    [
      { ...extEvents[0], data: { ...extEvents[0].data, experienceId: 'exp-bbbbbbbb-00000002', evidenceIds: [] } },
      { ...extEvents[0], data: { ...extEvents[0].data, experienceId: 'exp-bbbbbbbb-00000003', evidenceIds: [{ ledger: 'global' }] } },
    ],
    { ws, ledgerId: 'led-00000000' },
  );
  for (const badId of ['exp-bbbbbbbb-00000002', 'exp-bbbbbbbb-00000003']) {
    const x = staleState.experiences.find((s) => s.experienceId === badId);
    assert.equal(x.state, 'stale', badId);
  }
});

test('M6/CLI：experience show 遇到损坏的全局层退出 1（不吞 StartupError）', async () => {
  const ws = makeWs(root, 'showglobalbad');
  const { evidenceId } = await addEvidence(ws, 'showbad');
  submitExp(ws, { title: '全局损坏展示', text: '正文', kind: 'recipe', evidenceIds: [evidenceId] });
  await consume(ws);
  const expId = eventsOf(ws).find((e) => e.type === 'experience.recorded' && e.data.title === '全局损坏展示').data.experienceId;
  const home = makeWs(root, 'home-show-bad');
  writeGlobalLedger(home, 3);
  const file = path.join(home, 'ledger', 'events-000001.jsonl');
  const ls = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  ls[1].hash = `sha256:${'0'.repeat(64)}`;
  fs.writeFileSync(file, `${ls.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const r = runCli(['experience', 'show', expId, '--workspace', ws, '--rsi-home', home, '--json'], { ws });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /全局层损坏/);
});

function makeForkSetup(ws, { wrongPromptSha = false } = {}) {
  const changeId = 'chg-bbbbbbbb-00000001';
  const addendumPath = `.rsi/prompts/addenda/${changeId}.md`;
  fs.mkdirSync(path.join(ws, '.rsi', 'prompts', 'addenda'), { recursive: true });
  const addendumText = 'SEED-ADDENDUM-CONTENT\n';
  fs.writeFileSync(path.join(ws, addendumPath), addendumText, 'utf8');
  const addendumSha = sha256Tag(Buffer.from(addendumText, 'utf8'));
  const seedRef = { ledger: 'workspace', sourceLedgerId: 'led-11111111', workspaceId: 'ws-22222222', id: 'evt-11111111-00000001', seq: 1, hash: `sha256:${'a'.repeat(64)}` };
  const recordedRef = { ledger: 'workspace', sourceLedgerId: 'led-11111111', workspaceId: 'ws-22222222', id: 'evt-11111111-00000002', seq: 2, hash: `sha256:${'b'.repeat(64)}` };
  const globalHeadRef = { ledger: 'global', sourceLedgerId: 'led-33333333', id: 'evt-33333333-00000002', seq: 2, hash: `sha256:${'c'.repeat(64)}` };
  const seed = {
    seedSha: `sha256:${'d'.repeat(64)}`,
    bootDigestRef: null,
    tools: [{ name: 'ftool', version: '1.0.0', state: 'stable', modes: ['coding'], manifestSha: `sha256:${'e'.repeat(64)}`, filesSha: `sha256:${'1'.repeat(64)}` }],
    conflicts: [{ name: 'dup', code: 'TOOL_NAME_CONFLICT', candidates: ['a'] }],
    experiences: [
      {
        experienceId: 'exp-bbbbbbbb-00000001',
        title: 'seed 经验',
        text: 'seed 正文',
        kind: 'recipe',
        tags: ['seed'],
        modes: [],
        inject: 'normal',
        evidenceScope: 'external',
        evidenceIds: [seedRef],
        recordedRef,
        origin: { type: 'fork' },
      },
      {
        experienceId: 'exp-bbbbbbbb-00000002',
        title: 'seed 损坏经验',
        text: '坏',
        kind: 'recipe',
        tags: [],
        modes: [],
        inject: 'normal',
        evidenceScope: 'external',
        evidenceIds: [],
        origin: { type: 'fork' },
      },
    ],
    modes: [{ name: 'coding', description: '编码模式' }],
    prompts: [{ changeId, section: 'tools', path: addendumPath, sha256: wrongPromptSha ? `sha256:${'f'.repeat(64)}` : addendumSha, modes: [] }],
    constraints: [{ kind: 'constraint', text: 'seed 约束' }],
    counts: { tools: 1, experiences: 2, modes: 1, prompts: 1, memory: 0, constraints: 1 },
  };
  return {
    fork: {
      mission: '子分支任务',
      seedSha: seed.seedSha,
      seed,
      workspace: { policy: 'copy', fileCount: 1 },
      candidates: [{ candidateId: 'fcand-11111111-00000001', kind: 'tool', path: '.rsi/fork/candidates/fcand-11111111-00000001' }],
      activeModes: ['coding'],
      globalHeadRef,
    },
    refs: { seedRef, recordedRef, globalHeadRef },
    changeId,
  };
}

test('M5：fork.seed 作为基线注入 tools/modes/experiences/prompts/constraints；子事件覆盖（retire/rollback/mode/tool）且顶层 fork 字段齐全', () => {
  const ws = makeWs(root, 'forkseed');
  const { fork, refs, changeId } = makeForkSetup(ws);
  const config = normalizeConfig({});
  const base = {
    ws,
    config,
    basePrompt: 'BASE',
    goal: '子目标',
    sessionId: 'ses-fork',
    runId: null,
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: 0, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
    fork,
  };
  const r = buildBootDigest(base);
  assert.deepEqual(r.activeModes, ['coding']);
  assert.equal(r.fork.mission, '子分支任务');
  assert.equal(r.fork.seedSha, fork.seedSha);
  assert.deepEqual(r.fork.globalHeadRef, refs.globalHeadRef);
  assert.ok(r.fork.conflictNames.includes('dup'));
  assert.ok(r.fork.candidates.length === 1);
  const injected = r.injected;
  assert.ok(injected.toolVersions.some((t) => t.name === 'ftool' && t.layer === 'fork' && t.version === '1.0.0'));
  assert.ok(!injected.toolVersions.some((t) => t.name === 'dup'), '同名冲突候选不进 toolVersions');
  assert.ok(injected.experiences.normal.some((x) => x && x.id === refs.recordedRef.id), 'seed 经验 / recordedRef 应进 injected');
  assert.ok(!injected.experiences.normal.some((x) => typeof x === 'string' && x.includes('seed')), '非对象/未格式化');
  assert.ok(r.text.includes('seed 经验'));
  assert.ok(!r.text.includes('[object Object]'));
  assert.ok(r.text.includes('SEED-ADDENDUM-CONTENT'), 'seed prompt 应成为 active addenda');
  assert.ok(injected.addenda.some((a) => a.changeId === changeId && a.layer === 'workspace'));
  assert.ok(r.constraintsText.includes('seed 约束'));
  assert.ok(r.text.includes('编码模式'), 'seed 模式定义应渲染');
  // boot.digest 事件 data 顶层 fork 字段
  const data = bootDigestEventData(r);
  assert.deepEqual(data.fork, r.fork);
  assert.deepEqual(data.rawModes, ['coding']);
  assert.deepEqual(data.undefinedModes, []); // seed.modes 提供定义

  // 子事件覆盖：retire seed 经验、回滚 seed 补丁、切模式、子工具覆盖 seed 工具
  const events = [
    { seq: 0, id: 'evt-00000000-00000000', type: 'experience.retired', data: { experienceId: 'exp-bbbbbbbb-00000001', reason: 'wrong' } },
    { seq: 1, id: 'evt-00000000-00000001', type: 'prompt.applied', data: { changeId, section: 'tools', action: 'rollback', addendumPath: `.rsi/prompts/addenda/${changeId}.md`, addendumSha256: `sha256:${'e'.repeat(64)}`, bytes: 1, modes: [], state: null, promptSetSha: `sha256:${'0'.repeat(64)}`, activeAddenda: [], evidenceIds: [] } },
    { seq: 2, id: 'evt-00000000-00000002', type: 'mode.switched', data: { modes: ['other'], from: ['coding'] } },
    { seq: 3, id: 'evt-00000000-00000003', type: 'tool.lifecycle', data: { tool: 'ftool', version: '2.0.0', from: 'candidate', to: 'trial', reason: 'child' } },
  ];
  const r2 = buildBootDigest({ ...base, events });
  assert.deepEqual(r2.activeModes, ['other']);
  assert.ok(!r2.injected.toolVersions.some((t) => t.name === 'ftool' && t.layer === 'fork'), '子事件覆盖 seed 工具');
  assert.ok(r2.injected.toolVersions.some((t) => t.name === 'ftool' && t.layer === 'workspace' && t.version === '2.0.0'));
  assert.ok(!r2.injected.experiences.normal.some((x) => x && x.id === refs.recordedRef.id), '子事件 retired 应移除 baseline 经验');
  assert.ok(!r2.text.includes('SEED-ADDENDUM-CONTENT'), 'rollback 应移除 seed 补丁');
  assert.ok(!r2.injected.experiences.normal.some((x) => x === 'exp-bbbbbbbb-00000002'), '畸形 seed 经验不应 active 注入');
  const seedBad = projectExperienceState([], { ws, fork }).experiences.find((x) => x.experienceId === 'exp-bbbbbbbb-00000002');
  assert.equal(seedBad.state, 'stale');
  // seed prompt sha 不符 → 不激活
  const ws2 = makeWs(root, 'forkbadprompt');
  const bad = makeForkSetup(ws2, { wrongPromptSha: true });
  const r3 = buildBootDigest({ ...base, ws: ws2, fork: bad.fork });
  assert.ok(!r3.text.includes('SEED-ADDENDUM-CONTENT'));
});

test('M6：M1c 形状注入（global constraints[].ref、experiences recordedRef、tool modes/layer、同名冲突、addenda layer）', () => {
  const ws = makeWs(root, 'm1cshape');
  const manifestDir = path.join(ws, '.rsi', 'tools', 'wtool', 'versions', '1.0.0');
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(
    path.join(manifestDir, 'manifest.json'),
    JSON.stringify({ name: 'wtool', version: '1.0.0', description: '工作区工具', args: { usage: 'wtool' }, modes: ['coding'] }),
    'utf8',
  );
  const changeId = 'chg-cccccccc-00000001';
  fs.mkdirSync(path.join(ws, '.rsi', 'prompts', 'addenda'), { recursive: true });
  const addText = 'ADDENDUM-LAYER-CHECK\n';
  fs.writeFileSync(path.join(ws, '.rsi', 'prompts', 'addenda', `${changeId}.md`), addText, 'utf8');
  const events = [
    { seq: 0, id: 'evt-00000000-00000000', type: 'tool.lifecycle', data: { tool: 'wtool', version: '1.0.0', from: 'candidate', to: 'trial', reason: 'trial' } },
    { seq: 1, id: 'evt-00000000-00000001', type: 'prompt.applied', data: { changeId, section: 'tools', action: 'apply', state: 'trial', addendumPath: `.rsi/prompts/addenda/${changeId}.md`, addendumSha256: sha256Tag(Buffer.from(addText, 'utf8')), bytes: Buffer.byteLength(addText, 'utf8'), modes: [], promptSetSha: `sha256:${'0'.repeat(64)}`, activeAddenda: [], evidenceIds: [] } },
  ];
  const gRef = { ledger: 'global', sourceLedgerId: 'led-33333333', id: 'evt-33333333-00000001', seq: 1, hash: `sha256:${'a'.repeat(64)}` };
  const expRef = { ledger: 'global', sourceLedgerId: 'led-33333333', id: 'evt-33333333-00000002', seq: 2, hash: `sha256:${'b'.repeat(64)}` };
  const expRecRef = { ledger: 'global', sourceLedgerId: 'led-33333333', id: 'evt-33333333-00000003', seq: 3, hash: `sha256:${'c'.repeat(64)}` };
  const globalLayer = {
    status: 'ok',
    head: { ledgerId: 'led-33333333', seq: 3, hash: `sha256:${'c'.repeat(64)}` },
    headRef: expRecRef,
    experiences: [
      { experienceId: 'exp-cccccccc-00000001', title: '全局经验', text: '全局正文', kind: 'recipe', tags: ['g'], modes: ['coding'], inject: 'normal', state: 'active', origin: { type: 'global' }, evidenceScope: 'external', evidenceIds: [expRef], recordedRef: expRecRef },
    ],
    constraints: [{ eventId: 'evt-33333333-00000001', seq: 1, text: '全局约束文本', kind: 'constraint', persistence: 'global', ref: gRef }],
    tools: [
      { name: 'wtool', version: '0.9.0', state: 'stable', modes: ['coding'], layer: 'global' },
      { name: 'gtool', version: '1.0.0', state: 'stable', modes: ['coding'], layer: 'global' },
    ],
    modes: [{ name: 'coding', description: '编码模式' }],
  };
  const config = normalizeConfig({ modes: ['coding'] });
  const mk = (activeModes, overrideConfig = config) =>
    buildBootDigest({
      ws,
      events,
      config: overrideConfig,
      basePrompt: 'BASE',
      goal: 'm1c shape',
      sessionId: 'ses-x',
      runId: null,
      activeModes,
      globalLayer,
      ledgerHead: { seq: 2, hash: `sha256:${'0'.repeat(64)}` },
      resumed: null,
    });
  const r = mk(['coding']);
  assert.deepEqual(r.injected.globalConstraintRefs, [gRef]);
  assert.ok(r.constraintsText.includes('全局约束文本'));
  assert.ok(!r.text.includes('全局约束文本'), '约束不重复进受配额 boot 段');
  assert.ok(r.system.includes('全局约束文本'));
  // 全局经验 Ref 注入（不是字符串/object 字符串）；文本用 Ref 格式
  assert.ok(r.injected.experiences.normal.some((x) => x && x.id === expRecRef.id));
  assert.ok(r.text.includes('global:led-33333333:evt-33333333-00000003'));
  assert.ok(!r.text.includes('[object Object]'));
  // M1d 层优先级：工作区同名 wtool 压过全局同名（不再算冲突）；gtool 保留并带 layer/modes
  const names = r.injected.toolVersions.map((t) => t.name);
  const wtool = r.injected.toolVersions.find((t) => t.name === 'wtool');
  assert.ok(wtool, '工作区同名工具按层优先解析');
  assert.equal(wtool.layer, 'workspace');
  const gtool = r.injected.toolVersions.find((t) => t.name === 'gtool');
  assert.ok(gtool);
  assert.equal(gtool.layer, 'global');
  assert.deepEqual(gtool.modes, ['coding']);
  // manifest modes 过滤：空 activeModes 时工作区 wtool/gtool 都不注入
  const rNoMode = mk([], normalizeConfig({ modes: [] }));
  assert.ok(!rNoMode.injected.toolVersions.some((t) => t.name === 'wtool'));
  assert.ok(!rNoMode.injected.toolVersions.some((t) => t.name === 'gtool'));
  // addenda layer
  assert.ok(r.injected.addenda.some((a) => a.changeId === changeId && a.layer === 'workspace'));
});

test('M7：resolveActiveModes 返回 {rawModes,activeModes,undefinedModes}；mode.switched 覆盖 config/seed；过滤随 activeModes 变化', () => {
  const config = normalizeConfig({ modes: ['coding', 'unknown-tag'] });
  let m = resolveActiveModes([], config);
  assert.deepEqual(m.rawModes, ['coding', 'unknown-tag']);
  assert.deepEqual(m.activeModes, ['coding', 'unknown-tag']);
  assert.deepEqual(m.undefinedModes, ['coding', 'unknown-tag']);
  m = resolveActiveModes([{ seq: 1, type: 'mode.registered', data: { name: 'coding' } }], config);
  assert.deepEqual(m.undefinedModes, ['unknown-tag']);
  m = resolveActiveModes([{ seq: 1, type: 'mode.switched', data: { modes: ['x', 'y'] } }], config);
  assert.deepEqual(m.rawModes, ['x', 'y']);
  assert.deepEqual(m.activeModes, ['x', 'y']);
  // seed 基线 + 子事件覆盖
  const fork = { activeModes: ['forkmode'], seed: { modes: [{ name: 'forkmode' }] } };
  m = resolveActiveModes([], config, { fork });
  assert.deepEqual(m.activeModes, ['forkmode']);
  assert.deepEqual(m.undefinedModes, []);
  m = resolveActiveModes([{ seq: 1, type: 'mode.switched', data: { modes: ['child'] } }], config, { fork });
  assert.deepEqual(m.activeModes, ['child']);
  assert.deepEqual(m.undefinedModes, ['child']);
  // 工具视图按 manifest modes 过滤（直接用 projectToolView 验证）
  const ws = makeWs(root, 'modetool');
  fs.mkdirSync(path.join(ws, '.rsi', 'tools', 'mtool', 'versions', '1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.rsi', 'tools', 'mtool', 'versions', '1.0.0', 'manifest.json'), JSON.stringify({ modes: ['coding'] }), 'utf8');
  const toolEvents = [{ seq: 0, type: 'tool.lifecycle', data: { tool: 'mtool', version: '1.0.0', from: 'candidate', to: 'trial' } }];
  assert.equal(projectToolView(toolEvents, { ws, activeModes: ['coding'] }).tools.length, 1);
  assert.equal(projectToolView(toolEvents, { ws, activeModes: [] }).tools.length, 0);
});

test('M7：事件里出现 mode.switched 后，按当前模式重算的装配/工具过滤随之变化（下一回合生效的纯函数入口）', () => {
  const ws = makeWs(root, 'moderecompute');
  fs.mkdirSync(path.join(ws, '.rsi', 'tools', 'rtool', 'versions', '1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.rsi', 'tools', 'rtool', 'versions', '1.0.0', 'manifest.json'), JSON.stringify({ modes: ['coding'], description: '编码工具' }), 'utf8');
  const config = normalizeConfig({});
  const events = [{ seq: 0, id: 'evt-00000000-00000000', type: 'tool.lifecycle', data: { tool: 'rtool', version: '1.0.0', from: 'candidate', to: 'trial' } }];
  const base = {
    ws,
    config,
    basePrompt: 'BASE',
    goal: '模式热更新',
    sessionId: 'ses-mode',
    runId: 'run-mode',
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: 1, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
  };
  const r1 = buildBootDigest({ ...base, events, activeModes: resolveActiveModes(events, config).activeModes });
  assert.deepEqual(r1.activeModes, []);
  assert.ok(!r1.injected.toolVersions.some((t) => t.name === 'rtool'));
  const switched = [...events, { seq: 1, id: 'evt-00000000-00000001', type: 'mode.switched', data: { modes: ['coding'] } }];
  const r2 = buildBootDigest({ ...base, events: switched, activeModes: resolveActiveModes(switched, config).activeModes });
  assert.deepEqual(r2.activeModes, ['coding']);
  assert.ok(r2.injected.toolVersions.some((t) => t.name === 'rtool' && t.modes.includes('coding')));
  assert.ok(r2.text.includes('rtool@1.0.0'));
});

test('M7：rsi status 按配置 modes 报告 active/undefined；boot.digest 记录 rawModes/undefinedModes', async () => {
  const ws = makeWs(root, 'statusmodes');
  const r = await runAgent({ workspace: ws, config: cfg(ws, { modes: ['coding', 'unknown-tag'] }), model: createScriptedModel([{ text: '完成' }]), goal: '状态模式' });
  assert.equal(r.status, 'idle');
  const boot = lastOf(eventsOf(ws), 'boot.digest');
  assert.deepEqual(boot.data.rawModes, ['coding', 'unknown-tag']);
  assert.deepEqual(boot.data.undefinedModes, ['coding', 'unknown-tag']);
  const cfgFile = path.join(root, 'status-modes-config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ modes: ['coding', 'unknown-tag'] }), 'utf8');
  const out = runCli(['status', '--workspace', ws, '--config', cfgFile, '--json'], { ws });
  assert.equal(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  assert.deepEqual(j.modes.activeModes, ['coding', 'unknown-tag']);
  assert.deepEqual(j.modes.undefinedModes, ['coding', 'unknown-tag']);
  // --session 未知 → 不是用法错误，但 latestSession 为空（只读）
  const unk = runCli(['status', '--workspace', ws, '--session', 'ses-not-exist', '--json'], { ws });
  assert.equal(unk.status, 0, unk.stderr);
  assert.equal(JSON.parse(unk.stdout).latestSession, null);
});

test('M8：rsi boot --session <不存在> 退出 2 且不写账本', () => {
  const ws = makeWs(root, 'bootsession');
  runCli(['boot', '--workspace', ws, '--session', 'ses-unknown', '--json'], { ws });
  const help = runCli(['run', '--help'], { ws });
  assert.equal(help.status, 0);
  const res = runCli(['boot', '--workspace', ws, '--session', 'ses-unknown'], { ws });
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stderr, /未知会话/);
  assert.ok(!fs.existsSync(path.join(ws, '.rsi')));
  // 已有账本但 session 不存在
  const ws2 = makeWs(root, 'bootsession2');
  const run = runAgent({ workspace: ws2, config: cfg(ws2), model: createScriptedModel([{ text: '完成' }]), goal: '会话' });
  return run.then(() => {
    const r2 = runCli(['boot', '--workspace', ws2, '--session', 'ses-unknown'], { ws: ws2 });
    assert.equal(r2.status, 2, r2.stdout + r2.stderr);
    assert.match(r2.stderr, /未知会话/);
  });
});

test('全局层 M1b 语义：空/0 字节合法空；disabled 不读；pinHead 空/不匹配不兼容；未知事件/版本/schema 不兼容；pin 后忽略', () => {
  const homeEmpty = makeWs(root, 'home-empty');
  assert.equal(loadGlobalLayer({ rsiHome: homeEmpty, config: normalizeConfig({}) }).status, 'empty');
  const home0 = makeWs(root, 'home-zero');
  fs.mkdirSync(path.join(home0, 'ledger'), { recursive: true });
  fs.writeFileSync(path.join(home0, 'ledger', 'events-000001.jsonl'), '', 'utf8');
  assert.equal(loadGlobalLayer({ rsiHome: home0, config: normalizeConfig({}) }).status, 'empty');
  assert.throws(() => loadGlobalLayer({ rsiHome: home0, config: normalizeConfig({}), pinHead: { ledgerId: 'led-1234abcd', seq: 0, hash: `sha256:${'0'.repeat(64)}` } }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
  assert.throws(() => loadGlobalLayer({ rsiHome: homeEmpty, config: normalizeConfig({}), pinHead: { ledgerId: 'led-1234abcd', seq: 0, hash: `sha256:${'0'.repeat(64)}` } }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
  // disabled 不读损坏文件
  const homeBad = makeWs(root, 'home-bad');
  writeGlobalLedger(homeBad, 3);
  fs.appendFileSync(path.join(homeBad, 'ledger', 'events-000001.jsonl'), '{broken}\n{"x":1}\n', 'utf8');
  const cfgDisabled = normalizeConfig({ civilization: { global: { enabled: false } } });
  assert.equal(loadGlobalLayer({ rsiHome: homeBad, config: cfgDisabled }).status, 'disabled');
  assert.throws(() => loadGlobalLayer({ rsiHome: homeBad, config: normalizeConfig({}) }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_CORRUPT');
  // 合法层 + pinHead
  const home = makeWs(root, 'home-ok');
  writeGlobalLedger(home, 4);
  const file = path.join(home, 'ledger', 'events-000001.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const evs = lines.map((l) => JSON.parse(l));
  const pinned = loadGlobalLayer({ rsiHome: home, config: normalizeConfig({}), pinHead: { ledgerId: 'led-1234abcd', seq: 2, hash: evs[2].hash } });
  assert.equal(pinned.status, 'ok');
  assert.equal(pinned.head.seq, 2);
  assert.equal(pinned.head.hash, evs[2].hash);
  assert.deepEqual(pinned.pinnedHead, { ledgerId: 'led-1234abcd', seq: 2, hash: evs[2].hash });
  assert.equal(pinned.headRef.ledger, 'global');
  assert.ok(pinned.genesis && pinned.genesis.schema === 'rsi.global.ledger/1');
  // 不匹配 pin
  assert.throws(() => loadGlobalLayer({ rsiHome: home, config: normalizeConfig({}), pinHead: { ledgerId: 'led-1234abcd', seq: 2, hash: `sha256:${'f'.repeat(64)}` } }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
  assert.throws(() => loadGlobalLayer({ rsiHome: home, config: normalizeConfig({}), pinHead: { ledgerId: 'led-1234abcd', seq: 9, hash: evs[2].hash } }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
  // pin 后损坏无关（pin 只读到 seq=2）
  const brokenAfterPin = [...evs.slice(0, 3), { ...evs[3], hash: `sha256:${'0'.repeat(64)}` }];
  fs.writeFileSync(file, `${brokenAfterPin.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const pinned2 = loadGlobalLayer({ rsiHome: home, config: normalizeConfig({}), pinHead: { ledgerId: 'led-1234abcd', seq: 2, hash: evs[2].hash } });
  assert.equal(pinned2.head.seq, 2);
  // 未知事件类型 / v 版本 / schema
  const homeUnknown = makeWs(root, 'home-unknown');
  writeGlobalLedger(homeUnknown, 2);
  const fUnknown = path.join(homeUnknown, 'ledger', 'events-000001.jsonl');
  const ls = fs.readFileSync(fUnknown, 'utf8').trim().split('\n').map(JSON.parse);
  const old = ls[1];
  const unknown = { ...old, type: 'session.started', data: { n: 1 } };
  delete unknown.hash;
  unknown.hash = computeEventHash(unknown);
  fs.writeFileSync(fUnknown, `${[ls[0], unknown].map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  assert.throws(() => loadGlobalLayer({ rsiHome: homeUnknown, config: normalizeConfig({}) }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
  // schema 不匹配
  const homeSchema = makeWs(root, 'home-schema');
  writeGlobalLedger(homeSchema, 2);
  const fSchema = path.join(homeSchema, 'ledger', 'events-000001.jsonl');
  const ls2 = fs.readFileSync(fSchema, 'utf8').trim().split('\n').map(JSON.parse);
  ls2[0].data.schema = 'rsi.global.ledger/2';
  delete ls2[0].hash;
  ls2[0].hash = computeEventHash(ls2[0]);
  fs.writeFileSync(fSchema, `${ls2.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  assert.throws(() => loadGlobalLayer({ rsiHome: homeSchema, config: normalizeConfig({}) }), (e) => e instanceof StartupError && e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
});
