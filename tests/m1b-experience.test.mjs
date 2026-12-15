// M1b 经验：证据校验、stale/retire/supersede/conflict、自动条目、去重与上限、CLI。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { buildBootDigest, projectExperienceState } from '../src/kernel/civilization.mjs';
import { submitRequest } from '../src/kernel/requests.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, localConfig, makeWs, eventsOf, ofType, lastOf, runCli, bashCall, writeGlobalLedger } from './m1b-helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('m1b-exp');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 20, wallClockMs: 120000 }, ...overrides });
}

function captureModel(responses) {
  const base = createScriptedModel(responses);
  const calls = [];
  return {
    calls,
    model: {
      name: 'capture',
      async complete(req, opts) {
        calls.push(req);
        return base.complete(req, opts);
      },
    },
  };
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
  return { evidenceId: ev.data.evidenceId, actionId, sha256: ev.data.sha256 };
}

async function consume(ws, config = null) {
  const res = await runAgent({ workspace: ws, config: config ?? cfg(ws), model: createScriptedModel([{ text: 'consumed' }]), continue: true });
  assert.equal(res.status, 'idle');
  return res;
}

function submitExp(ws, payload) {
  return submitRequest(ws, { kind: 'experience.submit', payload, origin: {} });
}

test('有效证据 → recorded/active；缺证据/假证据/记忆事件作证据 → experience_ref_invalid 且无 recorded', async () => {
  const ws = makeWs(root, 'evidence');
  const { evidenceId } = await addEvidence(ws, 'evgood');
  const req1 = submitExp(ws, { title: '有效经验', text: '正文内容', kind: 'recipe', tags: ['t1'], evidenceIds: [evidenceId] });
  await consume(ws);
  let evs = eventsOf(ws);
  const rec = ofType(evs, 'experience.recorded').find((e) => e.data.origin?.requestId === req1);
  assert.ok(rec);
  assert.equal(rec.data.layer, 'workspace');
  assert.equal(rec.data.evidenceScope, 'local');
  assert.equal(rec.data.inject, 'normal');
  assert.match(rec.data.contentSha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(projectExperienceState(evs, { ws }).experiences.find((e) => e.experienceId === rec.data.experienceId).state, 'active');

  const before = ofType(evs, 'experience.recorded').length;
  // 缺证据
  const reqMissing = submitExp(ws, { title: '缺证据', text: 'x', kind: 'recipe', evidenceIds: [] });
  // 假证据
  const reqFake = submitExp(ws, { title: '假证据', text: 'x', kind: 'recipe', evidenceIds: ['ev-aaaaaaaa-deadbeef'] });
  // memory.updated 事件 id 充当证据（形状不符）
  const memEv = lastOf(eventsOf(ws), 'run.started');
  const reqShape = submitExp(ws, { title: '形状错', text: 'x', kind: 'recipe', evidenceIds: [memEv.id] });
  await consume(ws);
  evs = eventsOf(ws);
  for (const req of [reqMissing, reqFake, reqShape]) {
    const rej = ofType(evs, 'submission.rejected').find((e) => e.data.requestId === req);
    assert.ok(rej, `应拒绝 ${req}`);
    assert.equal(rej.data.reason, 'experience_ref_invalid');
  }
  assert.equal(ofType(evs, 'experience.recorded').length, before);

  // 删除 blob → stale 且不注入但可 recall；experience show 仍可查
  const expId = rec.data.experienceId;
  const blob = new URL(`file:///${path.join(ws, '.rsi', 'blobs').replace(/\\/g, '/')}`); // 仅占位，下面用路径直接删
  void blob;
  const { evidenceIds } = rec.data;
  const evRec = evs.find((e) => e.type === 'evidence.recorded' && e.data.evidenceId === evidenceIds[0]);
  const hex = evRec.data.sha256.replace(/^sha256:/, '');
  fs.unlinkSync(path.join(ws, '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`));
  const after = projectExperienceState(eventsOf(ws), { ws }).experiences.find((e) => e.experienceId === expId);
  assert.equal(after.state, 'stale');
  const list = runCli(['experience', 'list', '--workspace', ws, '--state', 'stale', '--json'], { ws });
  assert.equal(list.status, 0, list.stderr);
  assert.ok(JSON.parse(list.stdout).experiences.some((e) => e.experienceId === expId));
  const show = runCli(['experience', 'show', expId, '--workspace', ws, '--json'], { ws });
  assert.equal(show.status, 0, show.stderr);
  const shown = JSON.parse(show.stdout);
  assert.equal(shown.state, 'stale');
  assert.equal(shown.evidence[0].valid, false);
  const recall = runCli(['recall', '有效经验', '--workspace', ws, '--json'], { ws });
  assert.equal(recall.status, 0, recall.stderr);
  assert.ok(JSON.parse(recall.stdout).hits.some((h) => h.kind === 'experience' && h.id === expId));

  // 全局 external 条目：源工作区证据不可用仍 active（M1c 兼容）
  const globalLayer = {
    status: 'ok',
    head: { ledgerId: 'led-aaaaaaaa', seq: 1, hash: `sha256:${'a'.repeat(64)}` },
    experiences: [
      {
        experienceId: 'exp-aaaaaaaa-11111111',
        title: '全局经验',
        text: '外部',
        kind: 'recipe',
        tags: [],
        modes: [],
        evidenceIds: [{ ledger: 'global', sourceLedgerId: 'led-aaaaaaaa', id: 'ev-aaaaaaaa-11111111', hash: `sha256:${'b'.repeat(64)}` }],
        evidenceScope: 'external',
        origin: { type: 'promotion' },
        inject: 'normal',
        createdAt: '2026-01-01T00:00:00.000Z',
        state: 'active',
      },
    ],
    constraints: [],
    tools: [],
    modes: [],
  };
  const g = projectExperienceState([], { ws, globalLayer }).experiences.find((e) => e.layer === 'global');
  assert.equal(g.state, 'active');
  assert.equal(g.evidenceScope, 'external');
});

test('取代/退休/冲突：先 recorded 后 retired{reason:superseded}；退休幂等；同题冲突双列', async () => {
  const ws = makeWs(root, 'supersede');
  const { evidenceId } = await addEvidence(ws, 'evsup');
  const a = submitExp(ws, { title: '同一标题', text: '内容 A', kind: 'recipe', evidenceIds: [evidenceId] });
  const b = submitExp(ws, { title: '同一标题', text: '内容 B', kind: 'recipe', evidenceIds: [evidenceId] });
  await consume(ws);
  let evs = eventsOf(ws);
  const expA = ofType(evs, 'experience.recorded').find((e) => e.data.origin?.requestId === a).data.experienceId;
  const expB = ofType(evs, 'experience.recorded').find((e) => e.data.origin?.requestId === b).data.experienceId;
  let state = projectExperienceState(evs, { ws });
  assert.ok(state.experiences.find((e) => e.experienceId === expA).conflict);
  assert.ok(state.experiences.find((e) => e.experienceId === expB).conflict);
  // 冲突双列注入 boot
  const bootRes = buildBootDigest({
    ws,
    events: evs,
    config: normalizeConfig(cfg(ws)),
    basePrompt: fs.readFileSync(path.join(process.cwd(), 'prompts', 'base.md'), 'utf8'),
    goal: '冲突',
    sessionId: null,
    runId: null,
    activeModes: [],
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: 1, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
  });
  assert.ok(bootRes.injected.experiences.normal.includes(expA));
  assert.ok(bootRes.injected.experiences.normal.includes(expB));
  assert.ok(bootRes.text.includes(`${expA}`) && bootRes.text.includes(`${expB}`));
  assert.ok(bootRes.text.includes('[conflict]'));

  // 新记录 supersedes [A]：先 recorded 再 experience.retired{reason:"superseded"}，不写 experience.superseded
  const c = submitRequest(ws, { kind: 'experience.submit', payload: { title: '新标题', text: '内容 C', kind: 'recipe', evidenceIds: [evidenceId], supersedes: [expA] }, origin: {} });
  await consume(ws);
  evs = eventsOf(ws);
  const expC = ofType(evs, 'experience.recorded').find((e) => e.data.origin?.requestId === c).data.experienceId;
  const iRec = evs.findIndex((e) => e.type === 'experience.recorded' && e.data.experienceId === expC);
  const iRet = evs.findIndex((e) => e.type === 'experience.retired' && e.data.experienceId === expA && e.data.supersededBy === expC);
  assert.ok(iRec >= 0 && iRet > iRec, '先 recorded 后 retired');
  assert.equal(evs[iRet].data.reason, 'superseded');
  assert.equal(ofType(evs, 'experience.superseded').length, 0, '只写 experience.retired');
  state = projectExperienceState(evs, { ws });
  assert.equal(state.experiences.find((e) => e.experienceId === expA).state, 'superseded');
  assert.equal(state.experiences.find((e) => e.experienceId === expA).supersededBy, expC);
  // boot 不再注入 A
  const boot2 = buildBootDigest({
    ws,
    events: evs,
    config: normalizeConfig(cfg(ws)),
    basePrompt: fs.readFileSync(path.join(process.cwd(), 'prompts', 'base.md'), 'utf8'),
    goal: '取代',
    sessionId: null,
    runId: null,
    activeModes: [],
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: 1, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
  });
  assert.ok(!boot2.injected.experiences.normal.includes(expA));
  assert.ok(boot2.injected.experiences.normal.includes(expC));

  // retire --reason wrong → retired；已终态再 retire 不产生第二条
  const r1 = submitRequest(ws, { kind: 'experience.retire', payload: { experienceId: expB, reason: 'wrong' }, origin: {} });
  let r2;
  await consume(ws);
  evs = eventsOf(ws);
  const retB = ofType(evs, 'experience.retired').filter((e) => e.data.experienceId === expB);
  assert.equal(retB.length, 1);
  assert.equal(retB[0].data.reason, 'wrong');
  assert.equal(projectExperienceState(evs, { ws }).experiences.find((e) => e.experienceId === expB).state, 'retired');
  r2 = submitRequest(ws, { kind: 'experience.retire', payload: { experienceId: expB, reason: 'wrong' }, origin: {} });
  await consume(ws);
  evs = eventsOf(ws);
  assert.equal(ofType(evs, 'experience.retired').filter((e) => e.data.experienceId === expB).length, 1, '重复退休不写第二条');
  void r1;
  void r2;
  // show 仍可查
  const show = runCli(['experience', 'show', expB, '--workspace', ws, '--json'], { ws });
  assert.equal(show.status, 0, show.stderr);
  assert.equal(JSON.parse(show.stdout).state, 'retired');
});

test('去重/上限/无证据自造拒绝；tag/text 超限拒绝；active 上限生效', async () => {
  const ws = makeWs(root, 'limits');
  const { evidenceId } = await addEvidence(ws, 'evlim');
  const payload = { title: '去重条目', text: '一模一样', kind: 'pitfall', evidenceIds: [evidenceId] };
  const req1 = submitExp(ws, payload);
  const req2 = submitExp(ws, payload);
  await consume(ws);
  let evs = eventsOf(ws);
  // 两条同内容请求同一毫秒入队时没有“谁先谁后”的保证：只要求恰好一条被记录、
  // 另一条按 experience_duplicate 拒绝，不能把被拒绝的 requestId 写死。
  const recordedDup = ofType(evs, 'experience.recorded').filter(
    (e) => e.data.origin?.requestId === req1 || e.data.origin?.requestId === req2,
  );
  assert.equal(recordedDup.length, 1);
  const recordedReq = recordedDup[0].data.origin.requestId;
  const otherReq = recordedReq === req1 ? req2 : req1;
  const dupRej = ofType(evs, 'submission.rejected').find((e) => e.data.requestId === otherReq);
  assert.ok(dupRej);
  assert.equal(dupRej.data.reason, 'experience_duplicate');
  assert.equal(dupRej.data.errors.length, 1);

  // tag 数量超限（schema 允许 17 个，config maxTags=16 拒绝）
  const tags = Array.from({ length: 17 }, (_, i) => `t${i}`);
  const reqTags = submitExp(ws, { title: '标签超限', text: 'x', kind: 'recipe', evidenceIds: [evidenceId], tags });
  const reqText = submitExp(ws, { title: '文本超限', text: '字'.repeat(4001), kind: 'recipe', evidenceIds: [evidenceId] });
  await consume(ws);
  evs = eventsOf(ws);
  for (const req of [reqTags, reqText]) {
    const rej = ofType(evs, 'submission.rejected').find((e) => e.data.requestId === req);
    assert.ok(rej, `应拒绝 ${req}`);
    assert.equal(rej.data.reason, 'experience_invalid');
  }
  assert.equal(ofType(evs, 'experience.recorded').filter((e) => e.data.title === '标签超限' || e.data.title === '文本超限').length, 0);

  // active 上限（activeExperienceLimit=1）：先有 1 条 active，再提交不同内容 → experience_limit
  const ws2 = makeWs(root, 'active-limit');
  const { evidenceId: ev2 } = await addEvidence(ws2, 'evlim2');
  const limitedCfg = cfg(ws2, { civilization: { activeExperienceLimit: 1 } });
  const q1 = submitExp(ws2, { title: '上限一', text: 'a', kind: 'recipe', evidenceIds: [ev2] });
  await consume(ws2, limitedCfg);
  const q2 = submitExp(ws2, { title: '上限二', text: 'b', kind: 'recipe', evidenceIds: [ev2] });
  await consume(ws2, limitedCfg);
  const evs2 = eventsOf(ws2);
  assert.ok(ofType(evs2, 'experience.recorded').some((e) => e.data.origin?.requestId === q1));
  const rejLimit = ofType(evs2, 'submission.rejected').find((e) => e.data.requestId === q2);
  assert.ok(rejLimit);
  assert.equal(rejLimit.data.reason, 'experience_limit');

  // 无证据的观察只能进记忆：经验提交被拒；memory 文件不进 evidenceIds（引用被拒）
  const ws3 = makeWs(root, 'no-evidence');
  fs.mkdirSync(path.join(ws3, '.rsi', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(ws3, '.rsi', 'memory', 'note.md'), '无证据观察\n');
  const reqNoEv = submitExp(ws3, { title: '无证据', text: '观察', kind: 'recipe', evidenceIds: [] });
  const r0 = await runAgent({ workspace: ws3, config: cfg(ws3), model: createScriptedModel([{ text: '观察完成' }]), goal: '无证据观察' });
  assert.equal(r0.status, 'idle', r0.reason);
  const evs3 = eventsOf(ws3);
  const rej = ofType(evs3, 'submission.rejected').find((e) => e.data.requestId === reqNoEv);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'experience_ref_invalid');
  // 记忆快照事件存在，但经验不能用 memory.updated 的 event id 作为 evidence
  const memUp = ofType(evs3, 'memory.updated')[0];
  assert.ok(memUp);
  const reqMem = submitExp(ws3, { title: '记忆冒充', text: 'x', kind: 'recipe', evidenceIds: [memUp.id] });
  await consume(ws3, cfg(ws3));
  const rej2 = ofType(eventsOf(ws3), 'submission.rejected').find((e) => e.data.requestId === reqMem);
  assert.ok(rej2);
  assert.equal(rej2.data.reason, 'experience_ref_invalid');
});

test('CLI：record 终端写 human 命令、动作内写请求；retire 同理；只读 list 不写 .rsi', async () => {
  const ws = makeWs(root, 'cli');
  const { evidenceId } = await addEvidence(ws, 'evcli');
  // 终端 record → 人类命令
  const rec = runCli(['experience', 'record', '--workspace', ws, '--title', '终端记录', '--text', '正文', '--kind', 'recipe', '--evidence', evidenceId, '--json'], { ws });
  assert.equal(rec.status, 0, rec.stderr);
  const rid = JSON.parse(rec.stdout).commandId;
  assert.match(rid, /^cmd-/);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', `${rid}.json`)));
  // 动作内 record → 请求
  const actionId = eventsOf(ws).find((e) => e.type === 'action.registered').data.actionId;
  const recAct = runCli(['experience', 'record', '--workspace', ws, '--title', '动作记录', '--text', '正文2', '--kind', 'recipe', '--evidence', evidenceId, '--json'], { ws, actionId });
  assert.equal(recAct.status, 0, recAct.stderr);
  const reqId = JSON.parse(recAct.stdout).requestId;
  assert.match(reqId, /^req-/);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'requests', `${reqId}.json`)));
  // 终端 retire → 人类命令
  const ret = runCli(['experience', 'retire', 'exp-aaaaaaaa-11111111', '--reason', 'wrong', '--workspace', ws], { ws });
  assert.equal(ret.status, 0, ret.stderr);
  assert.match(ret.stdout.trim(), /^cmd-/);
  // 参数错误
  assert.equal(runCli(['experience', 'record', '--workspace', ws, '--title', 't', '--text', 't', '--kind', 'recipe'], { ws }).status, 2);
  assert.equal(runCli(['experience', 'retire', 'exp-aaaaaaaa-11111111', '--workspace', ws], { ws }).status, 2);
  // 空工作区只读 list 不创建 .rsi
  const empty = makeWs(root, 'cli-empty');
  const list = runCli(['experience', 'list', '--workspace', empty, '--json'], { ws: empty });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).experiences, []);
  assert.ok(!fs.existsSync(path.join(empty, '.rsi')));
  // 不存在的 show → 1
  assert.equal(runCli(['experience', 'show', 'exp-aaaaaaaa-00000000', '--workspace', ws], { ws }).status, 1);
});
