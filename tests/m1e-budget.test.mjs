import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { localConfig } from './helpers.mjs';
import { makeTempDir, removeTempDir, eventsOf, ofType, cleanEnv, runCliAsync, startServer, sendJsonAsSse, finalOpenAI, openAIToolCall } from './m1e-helpers.mjs';

const bashCall = (id, cmd) => ({ toolCalls: [{ callId: id, name: 'bash', arguments: { command: cmd, expect: { statement: 'ok', assertions: [{ type: 'exit_eq', value: 0 }] } } }] });

test('budget unlimited：越过旧 maxTurns/maxActions/wallClock 上限继续，不写 budget.exhausted，run.started 保留数值上限', async () => {
  const root = makeTempDir('m1e-budget-unl');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const model = createScriptedModel([bashCall('c1', 'true'), bashCall('c2', 'true'), bashCall('c3', 'true'), bashCall('c4', 'true'), { text: '无限模式完成' }]);
    const config = normalizeConfig({ ...localConfig(ws), budget: { mode: 'unlimited', maxTurns: 1, maxActions: 1, wallClockMs: 1 } });
    const res = await runAgent({ workspace: ws, config, model, goal: '无限' });
    assert.equal(res.status, 'idle', `reason=${res.reason}`);
    assert.equal(res.finalText, '无限模式完成');
    assert.equal(res.turns, 5);
    assert.equal(res.actions, 4);
    assert.equal(res.budgetMode, 'unlimited');
    const evs = eventsOf(ws);
    assert.equal(ofType(evs, 'budget.exhausted').length, 0, 'unlimited 不写 budget.exhausted');
    const ended = ofType(evs, 'run.ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].data.status, 'idle');
    const start = evs.find((e) => e.type === 'run.started');
    assert.equal(start.data.budget.mode, 'unlimited');
    assert.equal(start.data.budget.maxTurns, 1, '数值上限仍保留供审计/切回 limited');
    assert.equal(start.data.budget.maxActions, 1);
    assert.equal(start.data.budget.wallClockMs, 1);
    assert.equal(start.data.budget.maxTokens, null);
    // 配置 snapshot budget.mode unlimited
    const snap = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8'));
    assert.equal(snap.budget.mode, 'unlimited');
    assert.equal(snap.budget.maxTurns, 1);
  } finally {
    removeTempDir(root);
  }
});

test('budget limited 保持原行为：到 maxTurns 写 budget.exhausted(turns) + run.ended(budget)；maxActions 同理', async () => {
  const root = makeTempDir('m1e-budget-lim');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const model = createScriptedModel([bashCall('c1', 'true'), { text: '不应到达' }]);
    const config = normalizeConfig({ ...localConfig(ws), budget: { mode: 'limited', maxTurns: 1, maxActions: 10, wallClockMs: 60000 } });
    const res = await runAgent({ workspace: ws, config, model, goal: '有限' });
    assert.equal(res.status, 'budget');
    const evs = eventsOf(ws);
    const be = ofType(evs, 'budget.exhausted');
    assert.equal(be.length, 1);
    assert.equal(be[0].data.kind, 'turns');
    assert.equal(be[0].data.limit, 1);
    assert.equal(evs.at(-1).type === 'run.ended' || evs.some((e) => e.type === 'run.ended' && e.data.status === 'budget'), true);
    assert.equal(model.calls.length, 1);
    // maxActions
    const ws2 = path.join(root, 'ws2');
    fs.mkdirSync(ws2, { recursive: true });
    const m2 = createScriptedModel([
      { toolCalls: [{ callId: 'a1', name: 'bash', arguments: { command: 'true', expect: { statement: 'ok' } } }, { callId: 'a2', name: 'bash', arguments: { command: 'true', expect: { statement: 'ok' } } }] },
      { text: 'x' },
    ]);
    const r2 = await runAgent({ workspace: ws2, config: normalizeConfig({ ...localConfig(ws2), budget: { mode: 'limited', maxTurns: 10, maxActions: 1, wallClockMs: 60000 } }), model: m2, goal: '动作上限' });
    assert.equal(r2.status, 'budget');
    const be2 = ofType(eventsOf(ws2), 'budget.exhausted');
    assert.equal(be2.some((e) => e.data.kind === 'actions'), true);
  } finally {
    removeTempDir(root);
  }
});

test('CLI --budget-mode infinite 归一 unlimited；run.started.budget 新形状；status 文本/JSON 显示 ∞ 与用量', async () => {
  const root = makeTempDir('m1e-budget-cli');
  const server = await startServer((rec, res) => {
    if (rec.url === '/v1/chat/completions') {
      sendJsonAsSse(res, finalOpenAI('预算 CLI 完成'));
      return;
    }
    res.writeHead(404).end('nf');
  });
  try {
    const home = path.join(root, 'home');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: { provider: 'openai-compatible', baseUrl: `${server.url}/v1`, model: 'gpt-4o' } }), 'utf8');
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'k' });
    const r = await runCliAsync(['run', '--goal', '无限预算', '--workspace', ws, '--budget-mode', 'infinite', '--max-turns', '1', '--max-actions', '1', '--allow-kernel-drift'], { ws, env });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    const evs = eventsOf(ws);
    const start = evs.find((e) => e.type === 'run.started');
    assert.equal(start.data.budget.mode, 'unlimited');
    assert.equal(start.data.budget.maxTurns, 1);
    assert.equal(start.data.budget.maxActions, 1);
    assert.equal(start.data.budget.wallClockMs, 7200000);
    // status JSON
    const st = await runCliAsync(['status', '--json', '--workspace', ws], { ws, env });
    assert.equal(st.status, 0, st.stderr);
    const sj = JSON.parse(st.stdout);
    assert.equal(sj.schema, 'rsi.status/1');
    assert.equal(sj.lastRun.budget.mode, 'unlimited');
    assert.equal(typeof sj.budget.used.turns, 'number');
    assert.equal(sj.budget.used.turns, 1);
    assert.equal(sj.budget.used.tokens > 0, true);
    // status 文本 ∞
    const stText = await runCliAsync(['status', '--workspace', ws], { ws, env });
    assert.equal(stText.status, 0, stText.stderr);
    assert.match(stText.stdout, /budget: mode=unlimited/);
    assert.match(stText.stdout, /turns=∞ actions=∞ wallClockMs=∞/);
    // run 结束摘要显示预算模式
    assert.match(r.stdout, /budget=unlimited/);
    // status --json 有 sessions/human/restore 增量
    assert.ok(Array.isArray(sj.sessions));
    assert.ok(sj.human && Array.isArray(sj.human.pending) && typeof sj.human.processedCount === 'number');
    assert.ok(sj.restore && sj.restore.mode === 'restore');
    assert.equal(sj.restore.budget.mode, 'unlimited');
    // events --json schema
    const ev = await runCliAsync(['events', '--json', '--tail', '5', '--workspace', ws], { ws, env });
    assert.equal(ev.status, 0);
    const ej = JSON.parse(ev.stdout);
    assert.equal(ej.schema, 'rsi.events/1');
    assert.equal(ej.exists, true);
    assert.equal(ej.events.length, 5);
    assert.equal(ej.events.every((e, i, a) => i === 0 || e.seq > a[i - 1].seq), true);
    // --after-seq 严格大于
    const after = await runCliAsync(['events', '--json', '--after-seq', String(ej.events[0].seq), '--workspace', ws], { ws, env });
    const aj = JSON.parse(after.stdout);
    assert.ok(aj.events.every((e) => e.seq > ej.events[0].seq));
    // 不存在的账本：exists:false、退出 0，不创建 .rsi
    const wsEmpty = path.join(root, 'empty');
    fs.mkdirSync(wsEmpty, { recursive: true });
    const evEmpty = await runCliAsync(['events', '--json', '--workspace', wsEmpty], { ws: wsEmpty, env });
    assert.equal(evEmpty.status, 0);
    assert.equal(JSON.parse(evEmpty.stdout).exists, false);
    assert.ok(!fs.existsSync(path.join(wsEmpty, '.rsi')));
  } finally {
    await server.close();
    removeTempDir(root);
  }
});

test('配置模式输入别名 infinite 归一为 unlimited（normalizeConfig/loadConfigLayers）', async () => {
  const root = makeTempDir('m1e-budget-mode');
  try {
    const cfg = normalizeConfig({ budget: { mode: 'infinite' } });
    assert.equal(cfg.budget.mode, 'unlimited');
    const { loadConfigLayers } = await import('../src/kernel/config.mjs');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ budget: { mode: 'infinite' } }), 'utf8');
    const res = await loadConfigLayers({ cwd: root, rsiHome: home, env: {}, flags: {} });
    assert.equal(res.config.budget.mode, 'unlimited');
    assert.throws(() => normalizeConfig({ budget: { mode: 'never' } }), /budget\.mode/);
    assert.throws(() => normalizeConfig({ budget: { maxTurns: 0 } }), /maxTurns/);
  } finally {
    removeTempDir(root);
  }
});
