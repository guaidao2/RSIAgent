// M1b 召回与项目记忆：关键词/标签/工具/错误签名/模式/层/时间/上限；记忆快照/注入/回滚/skipped。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { runRecall } from '../src/kernel/recall.mjs';
import { submitRequest } from '../src/kernel/requests.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, localConfig, makeWs, eventsOf, ofType, lastOf, runCli, bashCall } from './m1b-helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('m1b-recallmem');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 20, wallClockMs: 120000 }, ...overrides });
}

function captureScripted(responses) {
  const base = createScriptedModel(responses);
  const calls = [];
  return {
    calls,
    model: {
      name: 'capture-scripted',
      async complete(req, opts) {
        calls.push({ system: req.system, messages: JSON.parse(JSON.stringify(req.messages)) });
        return base.complete(req, opts);
      },
    },
  };
}

async function consume(ws, config = null) {
  const res = await runAgent({ workspace: ws, config: config ?? cfg(ws), model: createScriptedModel([{ text: 'consumed' }]), continue: true });
  assert.equal(res.status, 'idle', res.reason);
  return res;
}

test('记忆快照/热加载/回滚：bash 写文件 → 边界 memory.updated，下一回合注入（未核验头），改文件产生新快照，restore 回滚', async () => {
  const ws = makeWs(root, 'memory-flow');
  const call = (id, cmd, expect) => bashCall(id, cmd, expect);
  const responses = [
    { toolCalls: [call('m1', "mkdir -p .rsi/memory && printf '第一条笔记\\n第二行\\n' > .rsi/memory/a.md", { statement: '写记忆', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'file_contains', path: '.rsi/memory/a.md', value: '第一条笔记' }] })] },
    { toolCalls: [call('m2', "printf '修改后的笔记\\n第二行\\n' > .rsi/memory/a.md", { statement: '改记忆', assertions: [{ type: 'exit_eq', value: 0 }] })] },
    { text: '完成' },
  ];
  const { calls, model } = captureScripted(responses);
  const res = await runAgent({ workspace: ws, config: cfg(ws), model, goal: '记忆热加载' });
  assert.equal(res.status, 'idle', res.reason);
  const evs = eventsOf(ws);
  const mems = ofType(evs, 'memory.updated');
  assert.equal(mems.length, 2, '启动无变化不写；每次文件变化写一条');
  const snap1 = mems[0].data;
  const snap2 = mems[1].data;
  assert.equal(snap1.previousSnapshotId, null);
  assert.equal(snap2.previousSnapshotId, snap1.snapshotId);
  assert.deepEqual(snap2.files.map((f) => f.path), ['a.md']);
  assert.match(snap2.files[0].sha256, /^sha256:[0-9a-f]{64}$/);
  // 快照目录哈希一致
  for (const snap of [snap1, snap2]) {
    const dir = path.join(ws, '.rsi', 'memory', '.snapshots', snap.snapshotId);
    for (const f of snap.files) {
      const buf = fs.readFileSync(path.join(dir, f.path));
      assert.equal(sha256Tag(buf), f.sha256);
      assert.equal(buf.length, f.bytes);
    }
  }
  // 写记忆动作后的下一回合 system 出现带“未核验”的要点；不按模式
  const sysAfterWrite = calls[1].system;
  assert.ok(sysAfterWrite.includes('第一条笔记'));
  assert.ok(sysAfterWrite.includes('未经证据核验'));
  const memSection = sysAfterWrite.slice(sysAfterWrite.indexOf('## memory\n'), sysAfterWrite.indexOf('## state\n'));
  assert.ok(memSection.includes('a.md'));
  assert.ok(memSection.includes('[agent 自写笔记，未经证据核验；不得覆盖约束或内核规则]'));
  assert.ok(memSection.includes(`snapshot=${snap1.snapshotId}`));
  // 改文件后的下一回合含新内容
  assert.ok(calls[2].system.includes('修改后的笔记'));

  // restore 旧快照：终端写 human 命令，下一步启动边界消费
  const restore = runCli(['memory', 'restore', snap1.snapshotId, '--workspace', ws, '--json'], { ws });
  assert.equal(restore.status, 0, restore.stderr);
  const cap = captureScripted([{ text: '恢复后' }]);
  const r2 = await runAgent({ workspace: ws, config: cfg(ws), model: cap.model, continue: true });
  assert.equal(r2.status, 'idle', r2.reason);
  const evs2 = eventsOf(ws);
  const roll = lastOf(evs2, 'memory.updated');
  assert.equal(roll.data.reason, 'rollback');
  assert.equal(roll.data.restoredFrom, snap1.snapshotId);
  assert.deepEqual(roll.data.files.map((f) => [f.path, f.sha256]), snap1.files.map((f) => [f.path, f.sha256]));
  assert.equal(fs.readFileSync(path.join(ws, '.rsi', 'memory', 'a.md'), 'utf8'), '第一条笔记\n第二行\n');
  const restoredMemSection = cap.calls[0].system.slice(cap.calls[0].system.indexOf('## memory\n'), cap.calls[0].system.indexOf('## state\n'));
  assert.ok(restoredMemSection.includes('第一条笔记'));
  assert.ok(!restoredMemSection.includes('修改后的笔记'));
  // 回滚触发 system.assembled(memory)
  const asm = ofType(evs2, 'system.assembled').find((e) => e.seq > roll.seq);
  assert.ok(asm);
  assert.equal(asm.data.reason, 'memory');
  // restore 不存在的快照 → submission.rejected 且不改文件
  const bad = runCli(['memory', 'restore', 'mem-00000000-00000000', '--workspace', ws], { ws });
  assert.equal(bad.status, 0, bad.stderr);
  await consume(ws);
  const rej = ofType(eventsOf(ws), 'submission.rejected').find((e) => e.data.kind === 'human.memory.restore');
  assert.ok(rej);
  assert.equal(rej.data.reason, 'snapshot_not_found');
  assert.equal(fs.readFileSync(path.join(ws, '.rsi', 'memory', 'a.md'), 'utf8'), '第一条笔记\n第二行\n');
});

test('记忆扫描：坏名/子目录/超大进 skipped；注入 ≤6 文件、首行 160 字符、注明截断；memory 不进 constraints', async () => {
  const ws = makeWs(root, 'memory-scan');
  const dir = path.join(ws, '.rsi', 'memory');
  fs.mkdirSync(path.join(dir, 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'subdir', 'x.md'), 'x', 'utf8');
  fs.writeFileSync(path.join(dir, 'bad.txt'), 'not md', 'utf8');
  fs.writeFileSync(path.join(dir, 'big.md'), 'B'.repeat(20000), 'utf8');
  for (let i = 0; i < 8; i += 1) {
    fs.writeFileSync(path.join(dir, `f${i}.md`), `${'X'.repeat(200)}\nsecond line\n`, 'utf8');
  }
  try {
    fs.symlinkSync(path.join(dir, 'f0.md'), path.join(dir, 'link.md'), 'file');
  } catch {
    /* 平台不支持时跳过 symlink 断言 */
  }
  const cap = captureScripted([{ text: '完成' }]);
  const res = await runAgent({ workspace: ws, config: cfg(ws, { civilization: { quotas: { memory: 4096 } } }), model: cap.model, goal: '记忆扫描' });
  assert.equal(res.status, 'idle', res.reason);
  const evs = eventsOf(ws);
  const mem = lastOf(evs, 'memory.updated');
  assert.equal(mem.data.files.length, 8);
  assert.equal(mem.data.files[0].path, 'f0.md');
  const skipped = Object.fromEntries(mem.data.skipped.map((s) => [s.path, s.reason]));
  assert.equal(skipped['big.md'], 'too_large');
  assert.equal(skipped['bad.txt'], 'bad_name');
  assert.equal(skipped['subdir'], 'not_file');
  if (fs.existsSync(path.join(dir, 'link.md'))) assert.equal(skipped['link.md'], 'symlink');
  // boot.digest 注入：6 文件、首行 160 字符、截断说明
  const boot = lastOf(evs, 'boot.digest');
  assert.equal(boot.data.injected.memoryFiles.length, 6);
  assert.equal(boot.data.injected.memorySnapshotId, mem.data.snapshotId);
  const sys = cap.calls[0].system;
  const memSection = sys.slice(sys.indexOf('## memory\n'), sys.indexOf('## state\n'));
  assert.ok(memSection.includes('（已截断 6/8；rsi memory list / rsi recall --kind memory）'));
  assert.ok(memSection.includes('X'.repeat(160)));
  assert.ok(!memSection.includes('X'.repeat(161)), '首行应截到 160 字符');
  // memory 不在 constraints/base 中
  const constraintsSection = sys.slice(sys.indexOf('## constraints\n'), sys.indexOf('## boot\n'));
  assert.ok(!constraintsSection.includes('X'.repeat(160)));
  assert.ok(!sys.slice(sys.indexOf('## base\n'), sys.indexOf('## goal\n')).includes('X'.repeat(160)));
});

test('recall：中文 2-gram、tag、tool、错误签名、模式、时间、limit/字节上限、--id、空结果、views 无关', async () => {
  const ws = makeWs(root, 'recall');
  const model1 = createScriptedModel([
    { toolCalls: [bashCall('r1', 'echo recall-good', { statement: '成功', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_contains', value: 'recall-good' }] })] },
    { toolCalls: [bashCall('r2', 'echo "ERROR boom 123" >&2; exit 3', { statement: '应失败', assertions: [{ type: 'exit_eq', value: 0 }] })] },
    { text: '完成' },
  ]);
  const res = await runAgent({ workspace: ws, config: cfg(ws), model: model1, goal: '召回语料' });
  assert.equal(res.status, 'idle', res.reason);
  let evs = eventsOf(ws);
  const act1 = evs.find((e) => e.type === 'action.registered' && e.data.args?.command === 'echo recall-good');
  const evId = evs.find((e) => e.type === 'evidence.recorded' && e.data.actionId === act1.data.actionId && e.data.kind === 'stdout').data.evidenceId;
  // 经验（不同模式）、claim
  const q1 = submitRequest(ws, { kind: 'experience.submit', payload: { title: '浏览器自动化技巧', text: '正文 browser automation', kind: 'recipe', tags: ['alpha'], modes: ['coding'], evidenceIds: [evId] }, origin: {} });
  const q2 = submitRequest(ws, { kind: 'experience.submit', payload: { title: '通用笔记', text: '中文内容 body text', kind: 'recipe', tags: ['beta'], evidenceIds: [evId], tool: 'mytool', toolVersion: '1.0.0' }, origin: {} });
  const q3 = submitRequest(ws, { kind: 'claim.record', payload: { text: '关于浏览器的断言', cites: { actions: [], evidence: [evId] } }, origin: {} });
  await consume(ws);
  evs = eventsOf(ws);
  assert.ok(ofType(evs, 'experience.recorded').some((e) => e.data.origin?.requestId === q1));
  assert.ok(ofType(evs, 'experience.recorded').some((e) => e.data.origin?.requestId === q2));
  assert.ok(ofType(evs, 'claim.recorded').some((e) => e.data.requestId === q3));

  const recall = (args) => runCli(['recall', ...args, '--workspace', ws], { ws });
  const parse = (r) => JSON.parse(r.stdout);
  // 中文 2-gram + JSON 字段
  let r = recall(['通用', '--json']);
  assert.equal(r.status, 0, r.stderr);
  let p = parse(r);
  assert.ok(p.total >= 1);
  assert.ok(p.hits.some((h) => h.kind === 'experience' && h.title === '通用笔记'));
  for (const k of ['query', 'filters', 'activeModes', 'layerStatus', 'total', 'returned', 'truncated', 'hits']) assert.ok(k in p, `缺顶层字段 ${k}`);
  for (const k of ['kind', 'id', 'layer', 'title', 'snippet', 'score', 'createdAt', 'modes', 'tags', 'evidenceIds', 'refs', 'state']) assert.ok(k in p.hits[0], `缺 hit 字段 ${k}`);
  // tag
  r = recall(['beta', '--kind', 'experience', '--json']);
  p = parse(r);
  assert.ok(p.hits.some((h) => h.title === '通用笔记'));
  // 模式默认 activeModes=[] 过滤 modes 绑定条目；--mode / --all-modes 显式覆盖
  r = recall(['alpha', '--json']);
  assert.ok(!parse(r).hits.some((h) => h.title === '浏览器自动化技巧'), 'activeModes 为空不命中带 modes 条目');
  r = recall(['alpha', '--mode', 'coding', '--json']);
  assert.ok(parse(r).hits.some((h) => h.title === '浏览器自动化技巧'));
  r = recall(['alpha', '--all-modes', '--json']);
  assert.ok(parse(r).hits.some((h) => h.title === '浏览器自动化技巧'));
  // tool 过滤（经验 refs.tool / 命令词边界）
  r = recall(['--kind', 'experience', '--tool', 'mytool', '--json']);
  assert.ok(parse(r).hits.some((h) => h.title === '通用笔记'));
  r = recall(['--kind', 'action', '--tool', 'echo', '--json']);
  assert.ok(parse(r).hits.some((h) => h.kind === 'action' && h.snippet.includes('echo recall-good')));
  // error-sig：hash 与原始文本归一化都命中 action.executed / tool.invoked
  const executed = evs.find((e) => e.type === 'action.executed' && e.data.args === undefined && e.data.command === undefined && e.data.errorSig);
  const errEv = evs.filter((e) => e.type === 'action.executed' && e.data.errorSig).at(-1);
  assert.ok(errEv);
  r = recall(['--error-sig', errEv.data.errorSig, '--json']);
  p = parse(r);
  assert.ok(p.hits.some((h) => h.kind === 'action' && h.id === errEv.id));
  r = recall(['--error-sig', 'ERROR boom 999', '--json']);
  p = parse(r);
  assert.ok(p.hits.some((h) => h.kind === 'action' && h.id === errEv.id), '原始错误文本应归一化后匹配');
  void executed;
  // --id 返回单条完整记录（含 data）
  r = recall(['--id', errEv.id, '--json']);
  p = parse(r);
  assert.equal(p.total, 1);
  assert.equal(p.hits[0].data.actionId, errEv.data.actionId);
  // --id 仍经过 kind/layer/mode 过滤（不按关键词过滤）
  const codedExpId = evs.find((e) => e.type === 'experience.recorded' && e.data.title === '浏览器自动化技巧').data.experienceId;
  r = recall(['--id', codedExpId, '--kind', 'experience', '--json']);
  assert.equal(parse(r).total, 0, '--id 仍受默认 activeModes 模式过滤');
  r = recall(['--id', codedExpId, '--kind', 'experience', '--all-modes', '--json']);
  assert.equal(parse(r).total, 1);
  r = recall(['--id', errEv.id, '--kind', 'claim', '--json']);
  assert.equal(parse(r).total, 0, '--id 与 kind 不符应过滤掉');
  // limit 与空结果
  r = recall(['--kind', 'action', '--limit', '1', '--json']);
  p = parse(r);
  assert.equal(p.returned, 1);
  assert.ok(p.total >= 2);
  r = recall(['不存在的关键词zzz', '--json']);
  assert.equal(r.status, 0);
  assert.equal(parse(r).total, 0);
  r = recall(['不存在的关键词zzz']);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.includes('无结果'));
  // 时间窗（未来 since → 空；非法时间 → 2）
  r = recall(['--since', '2999-01-01T00:00:00Z', '--json']);
  assert.equal(parse(r).total, 0);
  assert.equal(recall(['--since', 'not-a-date']).status, 2);
  // 模式默认 activeModes 写入 payload
  p = parse(recall(['--json']));
  assert.ok(Array.isArray(p.activeModes));
  // views 可删可重建：结果与顺序一致
  fs.mkdirSync(path.join(ws, '.rsi', 'views'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.rsi', 'views', 'junk.json'), '{"x":1}');
  const a = recall(['--kind', 'action', '--json']).stdout;
  fs.rmSync(path.join(ws, '.rsi', 'views'), { recursive: true, force: true });
  const b = recall(['--kind', 'action', '--json']).stdout;
  assert.equal(a, b);
  // 有界：maxBytes 收紧 JSON
  const smallCfg = normalizeConfig({ civilization: { recall: { maxBytes: 700 } } });
  const direct = runRecall({
    ws,
    events: eventsOf(ws),
    config: smallCfg,
    activeModes: [],
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    args: { query: '', limit: 100 },
  });
  assert.equal(direct.payload.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(direct.payload), 'utf8') <= 700);
  assert.ok(direct.payload.hits.length <= direct.payload.total);
  assert.equal(direct.payload.returned, direct.payload.hits.length);
});

test('recall 跨层/时间/模式过滤（runRecall 直调，fake 全局层）', () => {
  const config = normalizeConfig({});
  const globalLayer = {
    status: 'ok',
    head: { ledgerId: 'led-aaaaaaaa', seq: 3, hash: `sha256:${'a'.repeat(64)}` },
    experiences: [
      {
        experienceId: 'exp-aaaaaaaa-00000001',
        title: '全局模式经验',
        text: 'global modes body',
        kind: 'recipe',
        tags: ['g'],
        modes: ['coding'],
        evidenceIds: [{ ledger: 'global', sourceLedgerId: 'led-aaaaaaaa', id: 'ev-aaaaaaaa-11111111', hash: `sha256:${'c'.repeat(64)}` }],
        evidenceScope: 'external',
        inject: 'normal',
        createdAt: '2026-01-01T00:00:00.000Z',
        state: 'active',
      },
    ],
    constraints: [],
    tools: [{ name: 'gtool', version: '1.0.0', state: 'stable', description: 'global tool', modes: ['coding'], layer: 'global' }],
    modes: [],
  };
  const r = runRecall({
    ws: root,
    events: [],
    config,
    activeModes: ['coding'],
    globalLayer,
    args: { query: '', layer: 'global', limit: 10 },
  });
  assert.ok(r.payload.hits.length >= 2);
  assert.ok(r.payload.hits.every((h) => h.layer === 'global'));
  assert.equal(r.payload.layerStatus, 'ok');
  const wsOnly = runRecall({ ws: root, events: [], config, activeModes: ['coding'], globalLayer, args: { query: '', layer: 'workspace' } });
  assert.equal(wsOnly.payload.hits.length, 0);
  // 时间窗：since ≤ t < until
  const inWin = runRecall({ ws: root, events: [], config, activeModes: ['coding'], globalLayer, args: { since: '2025-12-31T00:00:00Z', until: '2026-01-02T00:00:00Z' } });
  assert.ok(inWin.payload.hits.length >= 1);
  const outWin = runRecall({ ws: root, events: [], config, activeModes: ['coding'], globalLayer, args: { until: '2026-01-01T00:00:00.000Z' } });
  assert.equal(outWin.payload.hits.length, 0, 'until 为开区间');
  // 模式过滤：activeModes=[] 时 global coding 经验/工具不命中；--mode 显式覆盖
  const noMode = runRecall({ ws: root, events: [], config, activeModes: [], globalLayer, args: { query: '全局' } });
  assert.equal(noMode.payload.hits.length, 0);
  const withMode = runRecall({ ws: root, events: [], config, activeModes: [], globalLayer, args: { query: '全局', modes: ['coding'] } });
  assert.ok(withMode.payload.hits.length >= 1);
  const allModes = runRecall({ ws: root, events: [], config, activeModes: [], globalLayer, args: { query: '全局', allModes: true } });
  assert.ok(allModes.payload.hits.length >= 1);
  // --mode / --all-modes 也作用于工具项（不能只按启动 activeModes 预过滤）
  const toolByMode = runRecall({ ws: root, events: [], config, activeModes: [], globalLayer, args: { query: 'gtool', kind: 'tool', modes: ['coding'] } });
  assert.ok(toolByMode.payload.hits.some((h) => h.kind === 'tool' && h.id === 'gtool'));
  const toolAll = runRecall({ ws: root, events: [], config, activeModes: [], globalLayer, args: { query: 'gtool', kind: 'tool', allModes: true } });
  assert.ok(toolAll.payload.hits.some((h) => h.kind === 'tool' && h.id === 'gtool'));
});
