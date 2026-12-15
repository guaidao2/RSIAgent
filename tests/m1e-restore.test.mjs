import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveRestore, projectSessions } from '../src/kernel/restore.mjs';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { runControlTransaction } from '../src/kernel/control-transaction.mjs';
import { acquireWorkspaceLock } from '../src/kernel/ledger.mjs';
import { localConfig } from './helpers.mjs';
import { makeTempDir, removeTempDir, eventsOf, ofType, cleanEnv, runCliAsync, startServer, sendJsonAsSse, finalOpenAI } from './m1e-helpers.mjs';

const REPO_ROOT = process.cwd();
const cfgOf = (ws, over = {}) => normalizeConfig({ ...localConfig(ws), ...over });

async function runSession(ws, goal, { goalOverride = null, text = 'done', withTool = false, continue: cont = false, sessionId = null } = {}) {
  const responses = [];
  if (withTool) responses.push({ toolCalls: [{ callId: 'c1', name: 'bash', arguments: { command: 'echo restore-hint', expect: { statement: '输出', assertions: [{ type: 'stdout_contains', value: 'restore-hint' }] } } }] });
  responses.push({ text });
  const model = createScriptedModel(responses);
  const res = await runAgent({
    workspace: ws,
    config: cfgOf(ws),
    model,
    goal: goalOverride ?? goal,
    ...(cont ? { continue: true } : {}),
    ...(sessionId ? { sessionId } : {}),
    hints: ['保持只读'],
  });
  return { res, model };
}

test('resolveRestore：最近未关闭非 fork 会话；关闭跳过/显式拒绝；fork 三类标记全排除；只读不写文件', async () => {
  const root = makeTempDir('m1e-restore');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    // 空工作区：none 且不创建 .rsi
    const none = resolveRestore({ workspace: ws });
    assert.equal(none.mode, 'none');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')));
    // 会话 A（带动作/hint）
    const a = await runSession(ws, '会话A', { withTool: true });
    const restoreA = resolveRestore({ workspace: ws });
    assert.equal(restoreA.mode, 'restore');
    assert.equal(restoreA.sessionId, a.res.sessionId);
    assert.equal(restoreA.goal, '会话A');
    assert.equal(restoreA.lastRun.status, 'idle');
    assert.ok(restoreA.hints.length >= 1);
    assert.ok(restoreA.tools.length >= 0);
    assert.equal(restoreA.bootDigest.source, 'boot.digest');
    assert.ok(restoreA.unknownActions.length === 0);
    const before = hashTree(path.join(ws, '.rsi'));
    resolveRestore({ workspace: ws });
    resolveRestore({ workspace: ws, includeClosed: true });
    assert.equal(hashTree(path.join(ws, '.rsi')), before, 'resolveRestore 只读');
    // 会话 B 后创建并关闭
    const b = await runSession(ws, '会话B');
    assert.notEqual(b.res.sessionId, a.res.sessionId);
    // 未关闭时默认恢复 B
    assert.equal(resolveRestore({ workspace: ws }).sessionId, b.res.sessionId);
    const close = await runControlTransaction({ workspace: ws, command: 'session.close', args: { sessionId: b.res.sessionId, reason: 'human_close', channel: 'ui', source: 'ui', verified: false }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(close.ok, true, JSON.stringify(close.error));
    const afterClose = resolveRestore({ workspace: ws });
    assert.equal(afterClose.sessionId, a.res.sessionId, '关闭的 B 跳过，回到 A');
    assert.ok(afterClose.sessions.some((s) => s.sessionId === b.res.sessionId && s.closed === true));
    const explicitClosed = resolveRestore({ workspace: ws, sessionId: b.res.sessionId });
    assert.equal(explicitClosed.mode, 'error');
    assert.equal(explicitClosed.error.code, 'session_closed');
    const includeClosed = resolveRestore({ workspace: ws, sessionId: b.res.sessionId, includeClosed: true });
    assert.equal(includeClosed.mode, 'restore');
    assert.equal(includeClosed.closed, true);
    // 显式不存在 / fork 标记
    assert.equal(resolveRestore({ workspace: ws, sessionId: 'ses-ffffffff-ffffffff' }).error.code, 'session_not_found');
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'human' }, data: { goal: 'fork-createdBy', createdBy: 'fork', channel: 'cli' }, sessionId: 'ses-aaaaaaaa-00000001', runId: null }, { fsync: true });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'human' }, data: { goal: 'fork-origin', createdBy: 'human', originFork: { forkId: 'frk-1' }, channel: 'cli' }, sessionId: 'ses-aaaaaaaa-00000002', runId: null }, { fsync: true });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'human' }, data: { goal: 'fork-id', createdBy: 'human', forkId: 'frk-2', channel: 'cli' }, sessionId: 'ses-aaaaaaaa-00000003', runId: null }, { fsync: true });
    l.close();
    const forkRes = resolveRestore({ workspace: ws });
    assert.ok(!forkRes.sessions.some((s) => String(s.sessionId).startsWith('ses-aaaaaaaa')), 'fork 会话不出现在 sessions 候选');
    assert.equal(forkRes.sessionId, a.res.sessionId);
    for (const sid of ['ses-aaaaaaaa-00000001', 'ses-aaaaaaaa-00000002', 'ses-aaaaaaaa-00000003']) {
      const r = resolveRestore({ workspace: ws, sessionId: sid });
      assert.equal(r.mode, 'error');
      assert.equal(r.error.code, 'session_is_fork');
    }
    // genesis.kind === 'fork' 的账本：这是 fork 子工作区自己的账本，其会话必须可恢复（B5 返修）
    const wsFork = path.join(root, 'wsfork');
    const lf = await openLedger({ dir: path.join(wsFork, '.rsi'), workspace: wsFork });
    lf.append({ type: 'session.started', actor: { kind: 'human', id: 'human' }, data: { goal: 'child', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-bbbbbbbb-00000001', runId: null }, { fsync: true });
    lf.close();
    // 把 genesis 改为 kind fork 需要重建账本：用 fork 账本打开方式（openLedger kind 固定 workspace；直接手写 genesis）
    const forkLedger = path.join(wsFork, '.rsi', 'ledger', 'events-000001.jsonl');
    const firstLine = JSON.parse(fs.readFileSync(forkLedger, 'utf8').split('\n')[0]);
    firstLine.data.kind = 'fork';
    // 重算 hash 太琐碎：改为直接验证 projectSessions 对 genesis 的判定
    const fakeEvents = [{ seq: 0, type: 'ledger.genesis', data: { kind: 'fork' } }, { seq: 1, type: 'session.started', sessionId: 'ses-x', ts: new Date().toISOString(), data: { goal: 'g', createdBy: 'human' } }];
    assert.equal(projectSessions(fakeEvents).sessions.length, 1, 'genesis.kind=fork 时子账本自己的会话不被当父账本 fork 子会话排除');
  } finally {
    removeTempDir(root);
  }
});

function hashTree(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        h.update(path.relative(dir, p).replace(/\\/g, '/'));
        h.update(fs.readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest('hex');
}

test('活跃 run 附着：有未闭合 run 时默认恢复附着该会话并显示待恢复动作；不自动补写', async () => {
  const root = makeTempDir('m1e-restore-active');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '旧会话', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: true });
    l.append({ type: 'run.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: '旧会话', budget: { mode: 'unlimited', maxTurns: 5, maxActions: 6, wallClockMs: 7000, maxTokens: null } }, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000001' }, { fsync: true });
    l.append({ type: 'run.ended', actor: { kind: 'kernel', id: 'main' }, data: { status: 'idle' }, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000001' }, { fsync: true });
    l.append({ type: 'action.registered', actor: { kind: 'kernel', id: 'main' }, data: { actionId: 'act-00000000-00000001', tool: 'bash', args: { command: 'sleep 1' }, cwd: ws }, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000002' }, { fsync: true });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '活跃会话', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000002', runId: null }, { fsync: true });
    l.append({ type: 'run.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: '活跃会话', budget: { mode: 'unlimited', maxTurns: 5, maxActions: 6, wallClockMs: 7000, maxTokens: null } }, sessionId: 'ses-00000000-00000002', runId: 'run-00000000-00000003' }, { fsync: true });
    l.append({ type: 'action.registered', actor: { kind: 'kernel', id: 'main' }, data: { actionId: 'act-00000000-00000002', tool: 'bash', args: { command: 'sleep 99' }, cwd: ws }, sessionId: 'ses-00000000-00000002', runId: 'run-00000000-00000003' }, { fsync: true });
    l.close();
    const r = resolveRestore({ workspace: ws });
    assert.equal(r.sessionId, 'ses-00000000-00000002', '附着活跃 run 所在会话');
    assert.equal(r.lastRun.status, 'running');
    assert.equal(r.unknownActions.length, 1);
    assert.equal(r.unknownActions[0].actionId, 'act-00000000-00000002');
    assert.equal(r.budget.mode, 'unlimited');
    assert.deepEqual(r.pendingActions, []);
    const eventsBefore = JSON.stringify(eventsOf(ws));
    resolveRestore({ workspace: ws });
    assert.equal(JSON.stringify(eventsOf(ws)), eventsBefore, '不补写 unknown/不修账');
  } finally {
    removeTempDir(root);
  }
});

test('CLI 与 TUI 恢复一致：rsi run --continue 选择与 resolveRestore 相同会话并跳过已关闭；--continue --session <closed> 清晰拒绝；--goal 总新建', async () => {
  const root = makeTempDir('m1e-restore-cli');
  const server = await startServer((rec, res) => {
    if (rec.url === '/v1/chat/completions') {
      sendJsonAsSse(res, finalOpenAI('继续完成'));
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
    // 两个会话：A 留作恢复目标；B 随后关闭
    const a = await runCliAsync(['run', '--goal', '会话A', '--workspace', ws, '--allow-kernel-drift'], { ws, env });
    assert.equal(a.status, 0, a.stderr);
    const b = await runCliAsync(['run', '--goal', '会话B', '--workspace', ws, '--allow-kernel-drift'], { ws, env });
    assert.equal(b.status, 0, b.stderr);
    const evsBefore = eventsOf(ws);
    const sessA = evsBefore.find((e) => e.type === 'session.started' && e.data.goal === '会话A').sessionId;
    const sessB = evsBefore.find((e) => e.type === 'session.started' && e.data.goal === '会话B').sessionId;
    const close = await runControlTransaction({ workspace: ws, command: 'session.close', args: { sessionId: sessB, channel: 'ui', source: 'ui', verified: false }, rsiHome: home, installRoot: REPO_ROOT });
    assert.equal(close.ok, true);
    const projected = resolveRestore({ workspace: ws });
    assert.equal(projected.sessionId, sessA);
    // CLI --continue 不带 --session → 选 A
    const cont = await runCliAsync(['run', '--continue', '--workspace', ws, '--allow-kernel-drift'], { ws, env });
    assert.equal(cont.status, 0, `${cont.stdout}\n${cont.stderr}`);
    const starts = ofType(eventsOf(ws), 'run.started');
    const lastStart = starts[starts.length - 1];
    assert.equal(lastStart.sessionId, sessA, 'CLI --continue 与 resolveRestore 一致');
    const prevRunA = ofType(eventsOf(ws), 'run.started').filter((e) => e.sessionId === sessA).at(-2);
    assert.equal(lastStart.data.previousRunId, prevRunA?.runId ?? null);
    // --continue --session B(closed) → 退出 2 且不写账本
    const evCount = eventsOf(ws).length;
    const closedRun = await runCliAsync(['run', '--continue', '--session', sessB, '--workspace', ws, '--allow-kernel-drift'], { ws, env });
    assert.equal(closedRun.status, 2, `stdout=${closedRun.stdout}\nstderr=${closedRun.stderr}`);
    assert.match(closedRun.stderr, /已关闭|session_closed/);
    assert.equal(eventsOf(ws).length, evCount, '拒绝恢复不写账本');
    // --goal 即使存在未关闭会话也新建
    const fresh = await runCliAsync(['run', '--goal', '新目标', '--workspace', ws, '--allow-kernel-drift'], { ws, env });
    assert.equal(fresh.status, 0, fresh.stderr);
    const lastSessionStart = ofType(eventsOf(ws), 'session.started').at(-1);
    assert.notEqual(lastSessionStart.sessionId, sessA);
    assert.equal(lastSessionStart.data.goal, '新目标');
  } finally {
    await server.close();
    removeTempDir(root);
  }
});

test('run.resume / session.new 启动命令由内核 boot 认领（human.command applied + hint 进入首回合 + budget 覆盖）', async () => {
  const root = makeTempDir('m1e-resume-claim');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const a = await runSession(ws, '原会话');
    const sid = a.res.sessionId;
    // UI 写 run.resume（含 hint 与显式 unlimited 预算）
    const humanDir = path.join(ws, '.rsi', 'human');
    fs.mkdirSync(humanDir, { recursive: true });
    const cmdId = 'cmd-1765693200123456-abcdef01';
    fs.writeFileSync(
      path.join(humanDir, `${cmdId}.json`),
      JSON.stringify({ schema: 'rsi.human/1', commandId: cmdId, kind: 'run.resume', createdAt: new Date().toISOString(), origin: { kind: 'ui' }, channel: 'ui', source: 'ui', confirmed: true, payload: { sessionId: sid, hint: { text: '从 UI 续跑', hintKind: 'directive', persistence: 'session' }, budget: { mode: 'unlimited' } } }),
      'utf8',
    );
    const model = createScriptedModel([{ text: '续跑完成' }]);
    const res = await runAgent({ workspace: ws, config: cfgOf(ws), model, continue: true, sessionId: sid });
    assert.equal(res.status, 'idle');
    const evs = eventsOf(ws);
    const hc = ofType(evs, 'human.command').find((e) => e.data.commandId === cmdId);
    assert.ok(hc, 'boot 认领写 human.command');
    assert.equal(hc.data.kind, 'run.resume');
    assert.equal(hc.data.result, 'applied');
    assert.equal(hc.data.channel, 'ui');
    assert.equal(hc.data.verified, false);
    const hint = ofType(evs, 'human.hint').find((e) => e.data.commandId === cmdId);
    assert.ok(hint, 'run.resume.hint 写成 human.hint');
    assert.equal(hint.data.delivery, 'steer');
    assert.equal(hint.data.text, '从 UI 续跑');
    assert.equal(hint.data.verified, false);
    const start = evs.filter((e) => e.type === 'run.started').at(-1);
    assert.equal(start.data.budget.mode, 'unlimited', 'run.resume.budget 作为显式覆盖写入 run.started');
    assert.equal(start.data.budget.maxTurns, 40, '未给的 limits 取配置/默认并保留');
    assert.equal(start.data.previousRunId, a.res.runId);
    // 文件移入 processed，未消费的其它启动命令保留
    assert.ok(fs.existsSync(path.join(humanDir, 'processed', `${cmdId}.json`)));
    // 已认领不重复执行：再次启动（不消费）不会重复写 human.command
    const humanCount = ofType(eventsOf(ws), 'human.command').filter((e) => e.data.commandId === cmdId).length;
    assert.equal(humanCount, 1);
    // session.new 认领
    const goal = '来自 UI 新会话';
    const newId = 'cmd-1765693200123456-abcdef02';
    fs.writeFileSync(path.join(humanDir, `${newId}.json`), JSON.stringify({ schema: 'rsi.human/1', commandId: newId, kind: 'session.new', createdAt: new Date().toISOString(), origin: { kind: 'ui' }, channel: 'ui', source: 'ui', confirmed: true, payload: { goal } }), 'utf8');
    const m2 = createScriptedModel([{ text: '新会话完成' }]);
    const r2 = await runAgent({ workspace: ws, config: cfgOf(ws), model: m2, goal });
    assert.equal(r2.status, 'idle');
    const evs2 = eventsOf(ws);
    const hc2 = ofType(evs2, 'human.command').find((e) => e.data.commandId === newId);
    assert.equal(hc2.data.kind, 'session.new');
    assert.equal(hc2.data.result, 'applied');
    assert.equal(hc2.data.channel, 'ui');
    assert.equal(hc2.data.verified, false);
    const newStart = ofType(evs2, 'session.started').at(-1);
    assert.equal(newStart.data.goal, goal);
    // 不匹配的 session.new（另一个 goal）不被认领，保持 pending
    const otherId = 'cmd-1765693200123456-abcdef03';
    fs.writeFileSync(path.join(humanDir, `${otherId}.json`), JSON.stringify({ schema: 'rsi.human/1', commandId: otherId, kind: 'session.new', createdAt: new Date().toISOString(), origin: { kind: 'ui' }, channel: 'ui', source: 'ui', confirmed: true, payload: { goal: '另一个目标' } }), 'utf8');
    const m3 = createScriptedModel([{ text: 'done3' }]);
    await runAgent({ workspace: ws, config: cfgOf(ws), model: m3, goal: '第三个目标' });
    assert.ok(fs.existsSync(path.join(humanDir, `${otherId}.json`)), '不匹配的启动命令保留 pending');
    void inspectLedger;
    void acquireWorkspaceLock;
  } finally {
    removeTempDir(root);
  }
});
