// M1b boot digest：空历史、确定性、四类、配额/截断、全局损坏、fork 入口。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { buildBootDigest, fitLines } from '../src/kernel/civilization.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { StartupError } from '../src/kernel/errors.mjs';
import { makeTempDir, removeTempDir, localConfig, makeWs, eventsOf, ofType, lastOf, runCli, writeGlobalLedger } from './m1b-helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('m1b-boot');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, ...overrides });
}

test('空历史：boot.digest 在 run.started 后、首个 turn 前；四类为空、有界、section 顺序固定', async () => {
  const ws = makeWs(root, 'empty');
  const model = createScriptedModel([{ text: '完成' }]);
  const res = await runAgent({ workspace: ws, config: cfg(ws), model, goal: '空历史目标' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf('kernel.integrity') < types.indexOf('session.started'));
  assert.ok(types.indexOf('run.started') < types.indexOf('boot.digest'));
  assert.ok(types.indexOf('boot.digest') < types.indexOf('turn.started'));
  assert.equal(lastOf(events, 'run.ended').data.status, 'idle');
  assert.ok(types.indexOf('run.ended') < types.indexOf('ledger.checkpoint'));

  const boot = lastOf(events, 'boot.digest');
  assert.equal(boot.data.schema, 'rsi.boot.digest/1');
  assert.deepEqual(boot.data.injected.experiences, { normal: [], auto: [] });
  assert.deepEqual(boot.data.injected.toolVersions, []);
  assert.deepEqual(boot.data.injected.openIntentIds, []);
  assert.deepEqual(boot.data.injected.unknownActionIds, []);
  assert.equal(boot.data.injected.memorySnapshotId, null);
  assert.equal(boot.data.resumed, null);
  assert.equal(boot.data.truncated, false);
  assert.deepEqual(boot.data.truncation, []);
  assert.ok(boot.data.bytes <= 8192);
  assert.equal(boot.data.bytes, Buffer.byteLength(boot.data.text, 'utf8'));
  assert.equal(boot.data.digestSha256, sha256Tag(boot.data.text));
  // 无补丁时 promptSetSha = H(base 原始 UTF-8 文本)（P0-8）
  const base = fs.readFileSync(path.join(process.cwd(), 'prompts', 'base.md'), 'utf8');
  assert.equal(boot.data.basePromptSha, sha256Tag(base));
  assert.equal(boot.data.promptSetSha, boot.data.basePromptSha);
  // section 顺序：base → goal → constraints → boot → tools → modes → 自定义 → experience-index → memory → state → bootstrap
  assert.deepEqual(boot.data.sections.map((s) => s.name), ['base', 'goal', 'constraints', 'boot', 'tools', 'modes', 'experience-index', 'memory', 'state', 'bootstrap']);
  assert.equal(boot.data.sections.find((s) => s.name === 'boot').inDigest, true);
  assert.equal(boot.data.sections.find((s) => s.name === 'base').inDigest, false);
  assert.ok(boot.data.text.includes('## experience-index\n（无）'));
  assert.ok(boot.data.text.includes('## memory\n（无）'));
});

test('rsi boot 预演只读、确定性；删除 .rsi/views 后结果一致；不写账本/不建 .rsi', () => {
  const ws = makeWs(root, 'preview');
  const model = createScriptedModel([{ text: '完成' }]);
  return (async () => {
    const r = await runAgent({ workspace: ws, config: cfg(ws), model, goal: '预演目标' });
    assert.equal(r.status, 'idle');
    const before = eventsOf(ws).length;
    const fileBefore = fs.readFileSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl'));
    const a = runCli(['boot', '--workspace', ws, '--json'], { ws });
    assert.equal(a.status, 0, a.stderr);
    const b = runCli(['boot', '--workspace', ws, '--json'], { ws });
    assert.equal(b.status, 0, b.stderr);
    const ja = JSON.parse(a.stdout);
    const jb = JSON.parse(b.stdout);
    assert.equal(ja.digestSha256, jb.digestSha256);
    assert.equal(ja.systemSha256, jb.systemSha256);
    assert.equal(ja.text, jb.text);
    assert.equal(ja.preview, true);
    // 删除可重建视图后仍一致
    fs.mkdirSync(path.join(ws, '.rsi', 'views'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.rsi', 'views', 'junk.json'), '{}');
    fs.rmSync(path.join(ws, '.rsi', 'views'), { recursive: true, force: true });
    const c = runCli(['boot', '--workspace', ws, '--json'], { ws });
    assert.equal(JSON.parse(c.stdout).digestSha256, ja.digestSha256);
    // 只读
    assert.equal(eventsOf(ws).length, before);
    assert.ok(fs.readFileSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl')).equals(fileBefore));
    // 空工作区：不创建 .rsi
    const wsEmpty = makeWs(root, 'preview-empty');
    const e = runCli(['boot', '--workspace', wsEmpty, '--json'], { ws: wsEmpty });
    assert.equal(e.status, 0, e.stderr);
    assert.equal(JSON.parse(e.stdout).exists, false);
    assert.ok(!fs.existsSync(path.join(wsEmpty, '.rsi')));
  })();
});

test('全局层：缺失合法空；损坏拒绝启动且不写 session/run/boot；rsi boot 退出 1', async () => {
  // 缺失
  const ws = makeWs(root, 'global-empty');
  const ok = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: 'ok' }]), goal: '空全局' });
  assert.equal(ok.status, 'idle');
  assert.equal(lastOf(eventsOf(ws), 'boot.digest').data.globalStatus, 'empty');
  assert.equal(lastOf(eventsOf(ws), 'boot.digest').data.globalHead, null);

  // 损坏：中间事件改内容（hash 不重算）
  const ws2 = makeWs(root, 'global-corrupt');
  const home = path.join(ws2, '.rsi-home');
  const g = writeGlobalLedger(home, 4);
  const lines = fs.readFileSync(g.file, 'utf8').split('\n').filter(Boolean);
  const ev = JSON.parse(lines[2]);
  ev.data.n = 999;
  lines[2] = JSON.stringify(ev);
  fs.writeFileSync(g.file, `${lines.join('\n')}\n`, 'utf8');
  const r2 = await runAgent({ workspace: ws2, config: cfg(ws2), model: createScriptedModel([{ text: '不应完成' }]), goal: '坏全局' }).catch((e) => e);
  assert.ok(r2 instanceof StartupError);
  assert.equal(r2.code, 'GLOBAL_LEDGER_CORRUPT');
  const evs2 = eventsOf(ws2);
  assert.equal(ofType(evs2, 'session.started').length, 0);
  assert.equal(ofType(evs2, 'run.started').length, 0);
  assert.equal(ofType(evs2, 'boot.digest').length, 0);
  assert.ok(ofType(evs2, 'kernel.integrity').length >= 1);

  const b = runCli(['boot', '--workspace', ws2, '--rsi-home', home, '--json'], { ws: ws2 });
  assert.equal(b.status, 1);
  assert.match(b.stderr, /全局账本|GLOBAL_LEDGER_CORRUPT/);

  // 合法的全局账本 → status ok 且 head 记入 boot.digest
  const ws3 = makeWs(root, 'global-ok');
  const g3 = writeGlobalLedger(path.join(ws3, '.rsi-home'), 3);
  const r3 = await runAgent({ workspace: ws3, config: cfg(ws3), model: createScriptedModel([{ text: 'ok' }]), goal: '好全局' });
  assert.equal(r3.status, 'idle');
  const boot3 = lastOf(eventsOf(ws3), 'boot.digest');
  assert.equal(boot3.data.globalStatus, 'ok');
  assert.equal(boot3.data.globalHead.ledgerId, g3.ledgerId);
  assert.equal(boot3.data.globalHead.seq, 2);
});

test('有界/确定性/优先级：100 经验 + 30 工具 + 10 记忆 + 长约束；截断标记与总量', () => {
  const ws = makeWs(root, 'bounded');
  const events = [];
  let seq = 0;
  const push = (ev) => events.push({ seq: seq++, sessionId: 'ses-x', runId: 'run-x', ...ev });
  const rid = (n) => `aaaaaaaa`;
  for (let i = 0; i < 100; i += 1) {
    push({
      type: 'experience.recorded',
      data: {
        experienceId: `exp-${rid()}-${String(i).padStart(8, '0')}`,
        title: `经验条目 ${i} ` + '长'.repeat(80),
        text: `正文 ${i} `.repeat(20),
        kind: 'recipe',
        tags: ['build'],
        layer: 'workspace',
        scope: 'workspace',
        modes: [],
        evidenceIds: [{ ledger: 'workspace', sourceLedgerId: 'led-aaaaaaaa', id: `ev-${rid()}-${String(i).padStart(8, '0')}`, hash: `sha256:${'a'.repeat(64)}` }],
        evidenceScope: 'external',
        inject: 'normal',
        refs: { tool: null, changeId: null, intentId: null, verificationIds: [] },
        createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      },
    });
  }
  for (let i = 0; i < 30; i += 1) {
    push({ type: 'tool.lifecycle', data: { tool: `tool${String(i).padStart(2, '0')}`, version: '1.0.0', from: 'candidate', to: 'trial', reason: 'trial_only' } });
  }
  // 10 个记忆文件 + 快照
  const snapId = 'mem-aaaaaaaa-11111111';
  const memRoot = path.join(ws, '.rsi', 'memory', '.snapshots', snapId);
  fs.mkdirSync(memRoot, { recursive: true });
  const files = [];
  for (let i = 0; i < 10; i += 1) {
    const p = `m${i}.md`;
    const text = `${'记'.repeat(200)}\n内容 ${i}\n`;
    fs.writeFileSync(path.join(memRoot, p), text, 'utf8');
    files.push({ path: p, sha256: sha256Tag(Buffer.from(text, 'utf8')), bytes: Buffer.byteLength(text, 'utf8') });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  push({ type: 'memory.updated', data: { snapshotId: snapId, files, previousSnapshotId: null, count: files.length, totalBytes: files.reduce((n, f) => n + f.bytes, 0), reason: 'changed', restoredFrom: null, skipped: [], createdAt: '2026-01-01T00:00:00.000Z' } });
  const longConstraint = '只允许读工作区。'.repeat(800);
  push({ type: 'human.hint', data: { kind: 'constraint', text: longConstraint, persistence: 'workspace', channel: 'cli', verified: true } });
  const config = normalizeConfig({});
  const ctx = {
    ws,
    events,
    config,
    basePrompt: 'BASE PROMPT',
    goal: '有界测试目标',
    sessionId: 'ses-x',
    runId: 'run-x',
    activeModes: [],
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: events.length, hash: `sha256:${'b'.repeat(64)}` },
    resumed: null,
  };
  const r1 = buildBootDigest(ctx);
  const r2 = buildBootDigest(ctx);
  assert.equal(r1.digestSha256, r2.digestSha256);
  assert.equal(r1.systemSha256, r2.systemSha256);
  assert.equal(r1.text, r2.text);
  assert.ok(r1.bytes <= 8192, `bytes=${r1.bytes}`);
  assert.equal(r1.truncated, true);
  assert.ok(r1.truncation.length >= 1);
  for (const t of r1.truncation) {
    assert.ok(t.shown < t.total, JSON.stringify(t));
    assert.equal(t.omitted, t.total - t.shown);
    if (t.dropped) {
      assert.ok(r1.text.includes('[truncated sections:'), 'dropped section 应在 boot 摘要出现');
      assert.ok(r1.text.includes(`${t.section}=dropped`), `boot 摘要缺 ${t.section}=dropped`);
    } else {
      assert.ok(
        r1.text.includes(`[truncated section=${t.section} shown=${t.shown} omitted=${t.omitted} total=${t.total}; use \`rsi recall\` / \`rsi tools\` / \`rsi experience show\`]`),
        `section ${t.section} 缺少固定格式截断标记`,
      );
    }
    assert.equal(r1.sections.find((s) => s.name === t.section).truncated, true);
  }
  // 长约束原文在 constraints（不计入 digest 字节、不截断）
  assert.ok(r1.constraintsText.includes(longConstraint));
  assert.ok(!r1.text.includes(longConstraint), 'constraints 不在 digest text 内');
  assert.ok(r1.system.includes(longConstraint));
  assert.equal(r1.sections.find((s) => s.name === 'constraints').inDigest, false);
  // 配额调小：高优先级 boot 有头，低优先级 section 出现 shown=0 标记、不静默为空
  const smallCfg = normalizeConfig({
    civilization: {
      bootDigestBytes: 1024,
      quotas: { boot: 1024, tools: 1024, modes: 1024, experience: 1024, memory: 1024, state: 1024 },
    },
  });
  const events2 = [];
  let s2 = 0;
  for (let i = 0; i < 60; i += 1) {
    events2.push({ seq: s2++, sessionId: 'ses-x', runId: null, type: 'intent.created', actor: { kind: 'agent', id: 'main' }, data: { intentId: `int-aaaaaaaa-${String(i).padStart(8, '0')}`, title: `开放意图 ${i} 的标题要足够长用于撑满 boot 配额`, state: 'open', createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z` } });
  }
  const r3 = buildBootDigest({ ...ctx, events: events2, config: smallCfg });
  assert.ok(r3.truncated);
  assert.ok(r3.bytes <= 1024, `bytes=${r3.bytes} 必须 ≤ maxBytes`);
  assert.ok(r3.text.includes('## boot\n'));
  assert.ok(!r3.text.startsWith('## boot\n[truncated'), 'boot 段应保留头部而不是只有标记');
  assert.ok(r3.text.includes('[truncated sections:'), '应输出截断汇总');
  const zeroShown = ['modes', 'experience-index', 'memory', 'state'].filter((name) => r3.text.includes(`${name}=dropped`) || r3.text.includes(`## ${name}\n[truncated section=${name} shown=0 `));
  assert.ok(zeroShown.length >= 1, `低优先级 section 应有 shown=0/dropped 标记，实际 ${zeroShown.join(',')}`);
  // 每个 section 要么有内容，要么在 boot 摘要里显式 dropped（不静默为空）
  const droppedNames = r3.truncation.filter((t) => t.dropped).map((t) => t.section);
  for (const name of ['boot', 'tools', 'modes', 'experience-index', 'memory', 'state']) {
    if (droppedNames.includes(name)) assert.ok(r3.text.includes(`${name}=dropped`), `${name} dropped 应出现在摘要`);
    else assert.ok(new RegExp(`## ${name}\\n[^#]`).test(r3.text), `${name} 不应为空`);
  }
});

test('buildBootDigest：fork ctx 可选字段与全局约束 Ref 预留', () => {
  const ws = makeWs(root, 'fork-boot');
  const config = normalizeConfig({});
  const r = buildBootDigest({
    ws,
    events: [],
    config,
    basePrompt: 'BASE',
    goal: 'g',
    sessionId: 'ses-x',
    runId: 'run-x',
    activeModes: ['coding'],
    globalLayer: {
      status: 'ok',
      head: { ledgerId: 'led-00000000', seq: 1, hash: `sha256:${'c'.repeat(64)}` },
      experiences: [],
      constraints: [
        {
          eventId: 'evt-00000000-00000001',
          seq: 1,
          text: '全局约束文本',
          kind: 'constraint',
          persistence: 'global',
          createdAt: '2026-01-01T00:00:00.000Z',
          ref: { ledger: 'global', sourceLedgerId: 'led-00000000', id: 'evt-00000000-00000001', seq: 1, hash: `sha256:${'c'.repeat(64)}` },
        },
      ],
      tools: [],
      modes: [],
    },
    ledgerHead: { seq: 0, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
    fork: {
      mission: '子分支任务',
      seed: { bootDigestRef: { ledger: 'workspace', id: 'evt-aaaaaaaa-00000001' }, experiences: [], addenda: [] },
      candidates: ['cand-a'],
      globalHeadRef: { ledger: 'global', sourceLedgerId: 'led-00000000', seq: 1 },
    },
  });
  assert.ok(r.text.includes('fork.mission: 子分支任务'));
  assert.ok(r.injected.fork && r.injected.fork.mission === '子分支任务');
  assert.deepEqual(r.injected.globalConstraintRefs.length, 1);
  assert.equal(r.schema, 'rsi.boot.digest/1');
});

test('fitLines：按 UTF-8 码点边界裁剪，不切多字节字符，标记格式固定', () => {
  const lines = ['中文第一行'.repeat(6), '中文第二行'.repeat(6), '中文第三行'.repeat(6)];
  const res = fitLines('demo', lines, 120);
  assert.equal(res.truncated, true);
  assert.ok(res.text.includes('[truncated section=demo shown='));
  assert.equal(Buffer.byteLength(res.text, 'utf8') <= 120 || res.shown === 0, true);
  assert.ok(!res.text.includes('\uFFFD'));
});
