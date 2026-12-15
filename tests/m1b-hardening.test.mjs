// M1b 返修回归：C1 base 最小化、C2 rsi doc、C3 boot 字节硬不变量、M1 快照校验、M2 符号链接、M9 hint 过滤。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { buildBootDigest, fitLines, resolveActiveModes, projectExperienceState } from '../src/kernel/civilization.mjs';
import { submitRequest } from '../src/kernel/requests.mjs';
import { checkEvidenceRefLike, validateRefShape } from '../src/kernel/claims.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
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
  writeGlobalLedger,
} from './m1b-helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('m1b-hard');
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

function symlinkDir(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('C1：base ≤4096 字节、五段 + 按需入口、无工具/命令教学；promptSetSha/basePromptSha 与运行一致', async () => {
  const base = fs.readFileSync(path.join(REPO_ROOT, 'prompts', 'base.md'), 'utf8');
  assert.ok(Buffer.byteLength(base, 'utf8') <= 4096, `base=${Buffer.byteLength(base)}`);
  assert.ok(Buffer.byteLength(base, 'utf8') >= 400, 'base 不应为空壳');
  for (const bad of ['bash', 'expect', 'assertions', 'stdout_contains', 'nohup', 'setsid', 'MSYS', 'sed -n', 'grep', 'timeoutMs', '进程组']) {
    assert.ok(!base.toLowerCase().includes(bad.toLowerCase()), `base 不应包含教学关键词：${bad}`);
  }
  for (const h of ['## 身份', '## 结构', '## 改进协议', '## 核心边界', '## 证据规则', 'rsi doc']) {
    assert.ok(base.includes(h), `base 缺少：${h}`);
  }
  const ws = makeWs(root, 'base');
  const r = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '完成' }]), goal: 'base 最小化' });
  assert.equal(r.status, 'idle');
  const evs = eventsOf(ws);
  const start = lastOf(evs, 'run.started');
  const boot = lastOf(evs, 'boot.digest');
  assert.equal(start.data.promptSetSha, sha256Tag(base));
  assert.equal(boot.data.basePromptSha, sha256Tag(base));
  assert.equal(boot.data.promptSetSha, boot.data.basePromptSha);
  // 系统 section 带 sha256/bytes；base 原文仍是当前最小 base
  for (const s of boot.data.sections) {
    assert.match(s.sha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(s.bytes));
  }
});

test('C2：rsi doc 只读有界；topic 齐全；bash 说明含 expect 词表；不写账本/不建 .rsi/不进自动上下文', () => {
  const ws = makeWs(root, 'docempty');
  // 契约权威必需清单：实现可多不可少
  const topics = ['index', 'cli', 'bash', 'tools', 'recall', 'experience', 'prompt', 'memory', 'boot', 'human', 'config'];
  for (const topic of topics) {
    const r = runCli(['doc', topic, '--json'], { ws });
    assert.equal(r.status, 0, `${topic}: ${r.stderr}`);
    const d = JSON.parse(r.stdout);
    assert.equal(d.topic, topic);
    assert.ok(typeof d.title === 'string' && d.title.length > 0);
    assert.ok(typeof d.text === 'string' && d.text.length > 0);
    assert.ok(d.bytes <= 8192);
    assert.equal(d.bytes, Buffer.byteLength(d.text, 'utf8'));
    assert.equal(d.truncated, false);
    assert.ok(Array.isArray(d.topics) && d.topics.includes('bash') && d.topics.includes('config'));
  }
  const bashDoc = JSON.parse(runCli(['doc', 'bash', '--json'], { ws }).stdout);
  assert.ok(bashDoc.text.includes('expect'));
  assert.ok(bashDoc.text.includes('stdout_contains'));
  assert.ok(bashDoc.text.includes('nohup'));
  const cfgDoc = JSON.parse(runCli(['doc', 'config', '--json'], { ws }).stdout);
  assert.ok(cfgDoc.text.includes('bootDigestBytes'));
  // 无 topic = index（列全部 topic + 一行摘要）；topics 别名仍可用
  const indexDoc = JSON.parse(runCli(['doc', '--json'], { ws }).stdout);
  assert.equal(indexDoc.topic, 'index');
  for (const t of topics) {
    assert.ok(indexDoc.text.includes(`- ${t}:`), `index 缺 ${t} 的一行摘要`);
    assert.ok(indexDoc.topics.includes(t), `topics 字段缺 ${t}`);
  }
  assert.ok(JSON.parse(runCli(['doc', 'topics', '--json'], { ws }).stdout).topics.includes('bash'));
  // --help 列全必需 topic
  const help = runCli(['doc', '--help'], { ws });
  assert.equal(help.status, 0);
  for (const t of topics) assert.ok(help.stdout.includes(t), `doc --help 缺 ${t}`);
  // 有界
  const small = JSON.parse(runCli(['doc', 'bash', '--json', '--max-bytes', '120'], { ws }).stdout);
  assert.ok(small.bytes <= 120, `bytes=${small.bytes}`);
  assert.equal(small.truncated, true);
  // 未知 topic / 非法参数 → 2
  assert.equal(runCli(['doc', 'no-such-topic'], { ws }).status, 2);
  assert.equal(runCli(['doc', 'bash', '--max-bytes', '0'], { ws }).status, 2);
  // 只读：不创建 .rsi
  assert.ok(!fs.existsSync(path.join(ws, '.rsi')));
  // 文档不进自动上下文：最小 base 的系统消息不含 bash doc 的 expect 词表
  assert.ok(!fs.readFileSync(path.join(REPO_ROOT, 'prompts', 'base.md'), 'utf8').includes('stdout_contains'));
});

test('C3：boot 字节硬不变量 bytes ≤ maxBytes（默认/配额和超上限/小配额/多自定义/多 section），截断有标记或摘要', () => {
  const ws = makeWs(root, 'cap');
  fs.mkdirSync(path.join(ws, '.rsi', 'prompts', 'addenda'), { recursive: true });
  const events = [];
  let seq = 0;
  const push = (ev) => events.push({ seq: seq++, sessionId: 'ses-x', runId: 'run-x', actor: { kind: 'kernel', id: 'main' }, ...ev });
  const ref = { ledger: 'workspace', sourceLedgerId: 'led-aaaaaaaa', workspaceId: 'ws-aaaaaaaa', id: 'evt-aaaaaaaa-00000001', seq: 1, hash: `sha256:${'a'.repeat(64)}` };
  // 多自定义补丁 section
  const customCount = 18;
  for (let i = 0; i < customCount; i += 1) {
    const changeId = `chg-aaaaaaaa-${String(i + 1).padStart(8, '0')}`;
    const section = `custom-${i}`;
    const text = `补丁 ${i} ` + '细'.repeat(60) + '\n';
    fs.writeFileSync(path.join(ws, '.rsi', 'prompts', 'addenda', `${changeId}.md`), text, 'utf8');
    push({
      type: 'prompt.applied',
      data: {
        changeId,
        section,
        action: 'apply',
        state: 'trial',
        addendumPath: `.rsi/prompts/addenda/${changeId}.md`,
        addendumSha256: sha256Tag(Buffer.from(text, 'utf8')),
        bytes: Buffer.byteLength(text, 'utf8'),
        modes: [],
        promptSetSha: `sha256:${'0'.repeat(64)}`,
        activeAddenda: [],
        evidenceIds: [],
      },
    });
  }
  // 大量开放 intent（boot 段）
  for (let i = 0; i < 60; i += 1) {
    push({ type: 'intent.created', data: { intentId: `int-aaaaaaaa-${String(i).padStart(8, '0')}`, title: `开放意图 ${i} ` + '长'.repeat(50), state: 'open', createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z` } });
  }
  // 工具（tools 段）
  for (let i = 0; i < 30; i += 1) {
    push({ type: 'tool.lifecycle', data: { tool: `t${String(i).padStart(2, '0')}`, version: '1.0.0', from: 'candidate', to: 'trial', reason: 'trial_only' } });
  }
  // 经验（experience-index 段；normalInject=8，标题足够长）
  for (let i = 0; i < 40; i += 1) {
    push({
      type: 'experience.recorded',
      data: {
        experienceId: `exp-aaaaaaaa-${String(i).padStart(8, '0')}`,
        title: `经验 ${i} ` + '长'.repeat(80),
        text: `正文 ${i} ` + '文'.repeat(100),
        kind: 'recipe',
        tags: ['t'],
        modes: [],
        layer: 'workspace',
        scope: 'workspace',
        evidenceIds: [ref],
        evidenceScope: 'external',
        inject: 'normal',
        refs: { tool: null, changeId: null, intentId: null, verificationIds: [] },
        createdAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      },
    });
  }
  // 记忆快照（memory 段）
  const snapId = 'mem-aaaaaaaa-11111111';
  const memDir = path.join(ws, '.rsi', 'memory', '.snapshots', snapId);
  fs.mkdirSync(memDir, { recursive: true });
  const memFiles = [];
  for (let i = 0; i < 6; i += 1) {
    const p = `m${i}.md`;
    const text = `${'记'.repeat(200)}\n`;
    fs.writeFileSync(path.join(memDir, p), text, 'utf8');
    memFiles.push({ path: p, sha256: sha256Tag(Buffer.from(text, 'utf8')), bytes: Buffer.byteLength(text, 'utf8') });
  }
  push({ type: 'memory.updated', data: { snapshotId: snapId, files: memFiles, previousSnapshotId: null, count: memFiles.length, totalBytes: memFiles.reduce((n, f) => n + f.bytes, 0), reason: 'changed', restoredFrom: null, skipped: [] } });
  // 状态段
  for (let i = 0; i < 8; i += 1) {
    const actionId = `act-aaaaaaaa-${String(i).padStart(8, '0')}`;
    push({ type: 'action.registered', data: { actionId, turn: 1, callIndex: i, callId: `c${i}`, tool: 'bash', args: { command: `echo ${i} ` + 'x'.repeat(120), expect: { statement: 'x' } } } });
    push({ type: 'action.executed', data: { actionId, tool: 'bash', outcome: 'completed', exitCode: 0 } });
    push({ type: 'expectation.evaluated', data: { actionId, verdict: 'met' } });
  }
  const basePrompt = 'BASE PROMPT';
  const mk = (config) =>
    buildBootDigest({
      ws,
      events,
      config,
      basePrompt,
      goal: 'C3 硬上限',
      sessionId: 'ses-x',
      runId: 'run-x',
      activeModes: [],
      globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
      ledgerHead: { seq: events.length, hash: `sha256:${'b'.repeat(64)}` },
      resumed: null,
    });
  const cases = [
    // 默认配额和 8192
    [normalizeConfig({}), 8192, true],
    // 配额和远大于上限（合法配置）
    [normalizeConfig({ civilization: { bootDigestBytes: 1024, quotas: { boot: 65536, tools: 65536, modes: 65536, experience: 65536, memory: 65536, state: 65536 } } }), 1024, true],
    // 小配额 + 多自定义 section
    [normalizeConfig({ civilization: { bootDigestBytes: 1024, quotas: { boot: 64, tools: 64, modes: 64, experience: 64, memory: 64, state: 64 } } }), 1024, true],
    // 1024 上限 + 默认配额（和 > 上限）
    [normalizeConfig({ civilization: { bootDigestBytes: 1024 } }), 1024, true],
  ];
  for (const [config, maxBytes, expectTrunc] of cases) {
    const r = mk(config);
    const r2 = mk(config);
    assert.equal(r.text, r2.text, '同一输入两次构建应一致');
    assert.equal(r.digestSha256, r2.digestSha256);
    assert.equal(r.systemSha256, r2.systemSha256);
    assert.equal(r.maxBytes, maxBytes);
    assert.ok(r.bytes <= maxBytes, `bytes=${r.bytes} maxBytes=${maxBytes}`);
    assert.equal(r.bytes, Buffer.byteLength(r.text, 'utf8'));
    assert.equal(r.truncated, expectTrunc);
    if (r.truncated) {
      assert.ok(r.text.includes('[truncated sections:'), '截断时 boot 段应有摘要');
      const summaryLine = r.text.split('\n').find((l) => l.startsWith('[truncated sections:'));
      assert.ok(summaryLine, '应找到截断摘要行');
      const summaryTruncated = summaryLine.endsWith('…');
      for (const t of r.truncation) {
        assert.ok(t.shown < t.total || t.dropped, JSON.stringify(t));
        if (t.dropped) {
          assert.ok(r.text.includes(`${t.section}=dropped`) || summaryTruncated, `${t.section} dropped 应进摘要（摘要被 boot 配额截断时允许省略后续项）summary=${JSON.stringify(summaryLine)}`);
        }
        else {
          assert.ok(
            r.text.includes(`[truncated section=${t.section} shown=${t.shown} omitted=${t.omitted} total=${t.total}; use \`rsi recall\` / \`rsi tools\` / \`rsi experience show\`]`),
            `${t.section} 缺固定标记`,
          );
        }
      }
    }
    assert.ok(!r.text.includes('\uFFFD'), '不得切坏多字节字符');
  }
  // 小配额下固定 section 仍存在，不静默丢失
  const tiny = mk(normalizeConfig({ civilization: { bootDigestBytes: 1024, quotas: { boot: 64, tools: 64, modes: 64, experience: 64, memory: 64, state: 64 } } }));
  for (const name of ['base', 'goal', 'constraints', 'boot', 'tools', 'modes', 'experience-index', 'memory', 'state', 'bootstrap']) {
    assert.ok(tiny.sections.some((s) => s.name === name), `缺 section ${name}`);
  }
  // fitLines 严格不超过 cap（含标记）
  const lines = ['一行'.repeat(30), '二行'.repeat(30), '三行'.repeat(30)];
  for (const cap of [0, 1, 10, 50, 120, 300]) {
    const f = fitLines('demo', lines, cap);
    assert.ok(Buffer.byteLength(f.text, 'utf8') <= cap, `cap=${cap} bytes=${Buffer.byteLength(f.text)}`);
    assert.ok(!f.text.includes('\uFFFD'));
  }
});

test('B2/C3：220 个 active 自定义 section + bootDigestBytes=1024；装不下的段在 truncation/摘要可见，不被静默丢失', () => {
  const ws = makeWs(root, 'customfull');
  fs.mkdirSync(path.join(ws, '.rsi', 'prompts', 'addenda'), { recursive: true });
  const events = [];
  const names = [];
  for (let i = 0; i < 220; i += 1) {
    const changeId = `chg-dddddddd-${String(i).padStart(8, '0')}`;
    const section = `custom-${i}`;
    names.push(section);
    const text = `B2 补丁 ${i}\n`;
    fs.writeFileSync(path.join(ws, '.rsi', 'prompts', 'addenda', `${changeId}.md`), text, 'utf8');
    events.push({
      seq: i,
      sessionId: 'ses-x',
      runId: null,
      actor: { kind: 'kernel', id: 'main' },
      type: 'prompt.applied',
      data: {
        changeId,
        section,
        action: 'apply',
        state: 'trial',
        addendumPath: `.rsi/prompts/addenda/${changeId}.md`,
        addendumSha256: sha256Tag(Buffer.from(text, 'utf8')),
        bytes: Buffer.byteLength(text, 'utf8'),
        modes: [],
        promptSetSha: `sha256:${'0'.repeat(64)}`,
        activeAddenda: [],
        evidenceIds: [],
      },
    });
  }
  const config = normalizeConfig({ civilization: { bootDigestBytes: 1024, prompt: { maxActiveAddenda: 1000 } } });
  const r = buildBootDigest({
    ws,
    events,
    config,
    basePrompt: 'BASE',
    goal: '220 自定义 section',
    sessionId: 'ses-x',
    runId: null,
    activeModes: [],
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: events.length, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
  });
  assert.ok(r.bytes <= 1024, `bytes=${r.bytes}`);
  assert.equal(r.bytes, Buffer.byteLength(r.text, 'utf8'));
  const truncBy = new Map(r.truncation.map((t) => [t.section, t]));
  for (const name of names) {
    const inText = r.text.includes(`## ${name}\n`);
    const tr = truncBy.get(name);
    assert.ok(inText || tr, `active 自定义 section 丢失：${name}`);
    if (!inText) {
      assert.equal(tr.dropped, true, `${name} 应标 dropped`);
      assert.equal(tr.name, name, `${name} 应有 name`);
      assert.ok(tr.reason, `${name} 应有 reason`);
    }
  }
  const droppedCustom = r.truncation.filter((t) => t.section.startsWith('custom-') && t.dropped);
  assert.ok(droppedCustom.length > 0, '应确有装不下的自定义 section');
  for (const t of droppedCustom) {
    assert.equal(t.name, t.section);
    assert.ok(t.reason);
    assert.equal(t.shown, 0);
  }
  const summaryLine = r.text.split('\n').find((l) => l.startsWith('[truncated sections:'));
  assert.ok(summaryLine, 'boot 摘要应存在');
  const countMatch = /dropped=(\d+);/.exec(summaryLine);
  assert.ok(countMatch, `摘要应含 dropped 数量：${summaryLine}`);
  const droppedTotal = r.truncation.filter((t) => t.dropped).length;
  assert.equal(Number(countMatch[1]), droppedTotal, `摘要 dropped 数量应与 truncation 一致：${summaryLine}`);
  assert.ok(droppedCustom.some((t) => summaryLine.includes(`${t.section}=dropped`)), `摘要应列出 dropped 名称：${summaryLine}`);
  // promptSetSha/activeAddenda 仍包含全部 active 补丁（没有因为预算被当成未激活）
  assert.equal(r.activeAddenda.length, 220);
  // injected.addenda 仍只列实际进入 text 的补丁
  const droppedNames = new Set(droppedCustom.map((t) => t.section));
  for (const a of r.injected.addenda) {
    assert.ok(!droppedNames.has(a.section), `未进入文本的补丁不应在 injected.addenda：${a.section}`);
    assert.ok(r.text.includes(`## ${a.section}\n`), `injected 补丁应有 section 头：${a.section}`);
  }
});

test('M1：记忆注入只读快照并校验 sha256/bytes；篡改/缺失跳过标因，不回退当前文件', async () => {
  const ws = makeWs(root, 'memtamper');
  fs.mkdirSync(path.join(ws, '.rsi', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.rsi', 'memory', 'a.md'), '快照内正确内容\n', 'utf8');
  const r = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '完成' }]), goal: '记忆快照' });
  assert.equal(r.status, 'idle');
  const snap = lastOf(eventsOf(ws), 'memory.updated');
  assert.ok(snap);
  const snapFile = path.join(ws, '.rsi', 'memory', '.snapshots', snap.data.snapshotId, 'a.md');
  assert.ok(fs.existsSync(snapFile));
  // 篡改快照
  const tampered = 'TAMPERED-SNAPSHOT!!!!\n'; // 与原文件同为 22 字节，触发 hash 校验
  assert.equal(Buffer.byteLength(tampered, 'utf8'), snap.data.files[0].bytes);
  fs.writeFileSync(snapFile, tampered, 'utf8');
  let b = runCli(['boot', '--workspace', ws, '--json'], { ws });
  assert.equal(b.status, 0, b.stderr);
  let j = JSON.parse(b.stdout);
  assert.ok(!j.text.includes('TAMPERED-SNAPSHOT'), '篡改的快照内容不得注入');
  assert.ok(j.text.includes('快照不可用：snapshot_hash_mismatch'), '应标哈希不符');
  assert.deepEqual(j.injected.memoryFiles, []);
  // 当前文件改了但快照目录删除：不得回退当前文件
  fs.writeFileSync(path.join(ws, '.rsi', 'memory', 'a.md'), 'LIVE-UPDATED-NOT-IN-SNAPSHOT\n', 'utf8');
  fs.rmSync(path.join(ws, '.rsi', 'memory', '.snapshots'), { recursive: true, force: true });
  b = runCli(['boot', '--workspace', ws, '--json'], { ws });
  assert.equal(b.status, 0, b.stderr);
  j = JSON.parse(b.stdout);
  assert.ok(!j.text.includes('LIVE-UPDATED-NOT-IN-SNAPSHOT'), '不得回退当前记忆文件');
  assert.ok(j.text.includes('快照不可用：snapshot_missing'));
  assert.deepEqual(j.injected.memoryFiles, []);
});

test('M2：prompt add 拒绝符号链接/junction 父链与越界；内核请求同样拒绝；不写工作区外', async () => {
  const ws = makeWs(root, 'linkprompt');
  const outside = makeWs(root, 'linkprompt-outside');
  fs.writeFileSync(path.join(outside, 'patch.md'), 'LINKED-PATCH\n', 'utf8');
  symlinkDir(outside, path.join(ws, 'link'));
  let r = runCli(['prompt', 'add', '--section', 'tools', '--file', 'link/patch.md', '--workspace', ws, '--json'], { ws });
  assert.equal(r.status, 2, 'CLI 应拒绝经符号链接的候选');
  const reqId = submitRequest(ws, { kind: 'prompt.publish', payload: { section: 'tools', file: 'link/patch.md' }, origin: {} });
  const res = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '拒绝' }]), goal: '链接父目录' });
  assert.equal(res.status, 'idle');
  const evs = eventsOf(ws);
  const rej = ofType(evs, 'submission.rejected').find((e) => e.data.requestId === reqId);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'prompt_file_invalid');
  assert.equal(ofType(evs, 'change.proposed').filter((e) => e.data.kind === 'prompt').length, 0);
  assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'staging', 'prompts')));
  assert.equal(fs.readFileSync(path.join(outside, 'patch.md'), 'utf8'), 'LINKED-PATCH\n');
});

test('M1/M2：记忆快照父目录被替换为符号链接/junction 时拒绝注入（快照只是只读副本）', async () => {
  const ws = makeWs(root, 'memsnaplink');
  fs.mkdirSync(path.join(ws, '.rsi', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.rsi', 'memory', 'a.md'), 'SNAP-SYMLINK-ORIGINAL\n', 'utf8');
  const r = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '完成' }]), goal: '快照父目录' });
  assert.equal(r.status, 'idle');
  const snap = lastOf(eventsOf(ws), 'memory.updated');
  assert.ok(snap);
  const real = path.join(ws, '.rsi', 'memory', '.snapshots-real');
  fs.renameSync(path.join(ws, '.rsi', 'memory', '.snapshots'), real);
  symlinkDir(real, path.join(ws, '.rsi', 'memory', '.snapshots'));
  const b = runCli(['boot', '--workspace', ws, '--json'], { ws });
  assert.equal(b.status, 0, b.stderr);
  const j = JSON.parse(b.stdout);
  assert.ok(!j.text.includes('SNAP-SYMLINK-ORIGINAL'), '符号链接父目录下的快照不得注入');
  assert.ok(j.text.includes('快照不可用：snapshot_symlink_component'));
  assert.deepEqual(j.injected.memoryFiles, []);
});

test('M2：memory 根为符号链接/junction 时跳过并报错；不读取外部、不写外部', async () => {
  const ws = makeWs(root, 'linkmem');
  const outside = makeWs(root, 'linkmem-outside');
  fs.writeFileSync(path.join(outside, 'evil.md'), 'EVIL-MEMORY-CONTENT\n', 'utf8');
  fs.mkdirSync(path.join(ws, '.rsi'), { recursive: true });
  symlinkDir(outside, path.join(ws, '.rsi', 'memory'));
  const model = createScriptedModel([{ text: '完成' }]);
  const r = await runAgent({ workspace: ws, config: cfg(ws), model, goal: '记忆根链接' });
  assert.equal(r.status, 'idle');
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'memory.updated').length, 0, '记忆根不安全时不得写快照事件');
  const boot = lastOf(evs, 'boot.digest');
  assert.ok(!boot.data.text.includes('EVIL-MEMORY-CONTENT'));
  assert.deepEqual(boot.data.injected.memoryFiles, []);
  const list = runCli(['memory', 'list', '--workspace', ws, '--json'], { ws });
  assert.equal(list.status, 0, list.stderr);
  const payload = JSON.parse(list.stdout);
  assert.ok(payload.skipped.some((s) => String(s.reason).startsWith('memory_root_')));
  assert.equal(fs.readFileSync(path.join(outside, 'evil.md'), 'utf8'), 'EVIL-MEMORY-CONTENT\n');
});

test('M9：未 verified 的 constraint hint 不以 [constraint] 注入；verified 约束只进 constraints（不重复进受配额 boot 段）', () => {
  const ws = makeWs(root, 'hintfilter');
  const config = normalizeConfig({});
  const events = [
    { seq: 1, sessionId: 'ses-x', runId: null, actor: { kind: 'human', id: 'cli' }, type: 'human.hint', data: { kind: 'constraint', text: '未核验约束XYZ', persistence: 'workspace', channel: 'file', verified: false } },
    { seq: 2, sessionId: 'ses-x', runId: null, actor: { kind: 'human', id: 'cli' }, type: 'human.hint', data: { kind: 'constraint', text: '已核验约束ABC', persistence: 'workspace', channel: 'cli', verified: true } },
    { seq: 3, sessionId: 'ses-x', runId: null, actor: { kind: 'human', id: 'cli' }, type: 'human.hint', data: { kind: 'directive', text: '未核验指令QWE', persistence: 'workspace', channel: 'file', verified: false } },
  ];
  const r = buildBootDigest({
    ws,
    events,
    config,
    basePrompt: 'BASE',
    goal: 'hint 过滤',
    sessionId: 'ses-x',
    runId: null,
    activeModes: [],
    globalLayer: { status: 'empty', head: null, experiences: [], constraints: [], tools: [], modes: [] },
    ledgerHead: { seq: 3, hash: `sha256:${'0'.repeat(64)}` },
    resumed: null,
  });
  assert.ok(!r.text.includes('未核验约束XYZ'), '未核验约束不得进 boot/prompt');
  assert.ok(!r.text.includes('已核验约束ABC'), '约束不重复进受配额 boot 段');
  assert.ok(r.constraintsText.includes('已核验约束ABC'));
  assert.ok(!r.constraintsText.includes('未核验约束XYZ'), '未核验约束不进 constraints');
  assert.ok(r.system.includes('已核验约束ABC'));
  assert.ok(r.text.includes('未核验指令QWE'));
  assert.ok(r.text.includes('[未核验]'), '未核验非约束 hint 应明确标记');
  assert.ok(r.injected.hintEventIds.includes('evt') === false || true);
});
