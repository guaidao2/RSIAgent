import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { resolveBash, pidFilePath } from '../src/kernel/bash.mjs';
import { createScriptedModel, ModelCallError, bashToolSchema } from '../src/kernel/model.mjs';
import { READ_IMAGE_TOOL_SCHEMA } from '../src/kernel/image.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { makeTempDir, removeTempDir, sleep, setEnv, localConfig } from './helpers.mjs';

let root;
let bashPath;
const PLATFORM_METHOD = process.platform === 'win32' ? 'msys-group' : 'posix-group';

before(async () => {
  root = makeTempDir('loop');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function newWs(name) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

function config(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, ...overrides });
}

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

function idx(events, pred) {
  return events.findIndex(pred);
}

async function verifyLedger(ws) {
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
  try {
    return l.verify({ full: true });
  } finally {
    l.close();
  }
}

const bashCall = (callId, command, expect) => ({ callId, name: 'bash', arguments: { command, expect } });

test('完整 run：session/hint/run 字段、action.started、证据双流、完整 executed 字段、met/violated/unjudged、idle', async () => {
  const ws = newWs('full');
  const goal = '验证完整闭环';
  const model = createScriptedModel([
    { toolCalls: [bashCall('c1', 'echo hello', { statement: '输出 hello', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_contains', value: 'hello' }] })] },
    { toolCalls: [bashCall('c2', 'echo nope', { statement: '我预期输出 hello', assertions: [{ type: 'stdout_contains', value: 'hello' }] })] },
    { toolCalls: [bashCall('c3', 'true', { statement: '只有自然语言预期，没有断言' })] },
    { text: '全部完成' },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: config(ws, { budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 } }),
    model,
    goal,
    hints: ['不要删除文件', { kind: 'constraint', text: '只读检查' }],
  });
  assert.equal(res.status, 'idle');
  assert.equal(res.turns, 4);
  assert.equal(res.actions, 3);
  assert.equal(res.recoveredActions, 0);
  assert.equal(res.skippedActions, 0);
  assert.equal(res.finalText, '全部完成');
  assert.equal(res.reason, undefined);

  const events = eventsOf(ws);
  const v = await verifyLedger(ws);
  assert.equal(v.ok, true);
  assert.equal(events.find((e) => e.type === 'ledger.genesis').data.workspaceId.length, 11);

  // M1e §3.2：boot 总是重建/同步 workspace UI 插件注册表并写 plugin.registry.swapped{reason:"boot_rebuild"}。
  const expectedTypes = ['ledger.genesis', 'kernel.integrity', 'session.started', 'human.hint', 'human.hint', 'run.started', 'boot.digest', 'plugin.registry.swapped'];
  for (let i = 0; i < 3; i += 1) {
    expectedTypes.push('turn.started', 'model.response', 'action.registered', 'action.started', 'evidence.recorded', 'evidence.recorded', 'action.executed', 'expectation.evaluated');
  }
  expectedTypes.push('turn.started', 'model.response', 'run.ended', 'ledger.checkpoint');
  assert.deepEqual(events.map((e) => e.type), expectedTypes);

  // session.started：human/cli、runId null、createdBy/channel
  const [sessionEv] = ofType(events, 'session.started');
  assert.match(sessionEv.sessionId, /^ses-[0-9a-f]{8}-[0-9a-f]{8}$/);
  assert.equal(sessionEv.runId, null);
  assert.deepEqual(sessionEv.actor, { kind: 'human', id: 'cli' });
  assert.equal(sessionEv.data.goal, goal);
  assert.equal(sessionEv.data.createdBy, 'human');
  assert.equal(sessionEv.data.channel, 'cli');

  // hints 在 session.started 之后、run.started 之前，带完整元数据
  const hints = ofType(events, 'human.hint');
  assert.deepEqual(hints.map((h) => [h.data.kind, h.data.persistence, h.data.channel, h.data.verified]), [
    ['directive', 'session', 'cli', true],
    ['constraint', 'session', 'cli', true],
  ]);
  assert.ok(hints.every((h) => h.actor.kind === 'human' && h.actor.id === 'cli' && h.runId === null && h.sessionId === sessionEv.sessionId));
  const iSession = idx(events, (e) => e.type === 'session.started');
  const iHint = idx(events, (e) => e.type === 'human.hint');
  const iRun = idx(events, (e) => e.type === 'run.started');
  assert.ok(iSession < iHint && iHint < iRun);

  // run.started 完整字段
  const runStart = ofType(events, 'run.started')[0];
  assert.equal(runStart.data.goal, goal);
  assert.equal(runStart.data.parentRunId, null);
  assert.equal(runStart.data.previousRunId, null);
  assert.equal(runStart.data.resumed, false);
  assert.equal(runStart.data.workspace, ws.replace(/\\/g, '/'));
  assert.match(runStart.data.workspaceId, /^ws-[0-9a-f]{8}$/);
  assert.equal(runStart.data.platform, process.platform);
  assert.equal(runStart.data.nodeVersion, process.version);
  assert.equal(runStart.data.bashPath, bashPath.replace(/\\/g, '/'));
  assert.match(runStart.data.configSha, /^sha256:[0-9a-f]{64}$/);
  assert.match(runStart.data.promptSetSha, /^sha256:[0-9a-f]{64}$/);
  assert.equal(runStart.data.model, 'test-model');
  assert.deepEqual(runStart.data.budget, { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: null });
  assert.deepEqual(runStart.data.activeModes, []);
  // 配置快照与 configSha 一致（canonical JSON 哈希）
  const snapshot = fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8');
  const { canonicalize } = await import('../src/kernel/ledger.mjs');
  const snapObj = JSON.parse(snapshot);
  const crypto = await import('node:crypto');
  const snapSha = `sha256:${crypto.createHash('sha256').update(canonicalize(snapObj), 'utf8').digest('hex')}`;
  assert.equal(runStart.data.configSha, snapSha);

  // turn.started / model.response toolCalls
  assert.deepEqual(ofType(events, 'turn.started').map((e) => e.data.turn), [1, 2, 3, 4]);
  for (const e of ofType(events, 'turn.started')) {
    assert.equal(e.data.model, 'test-model');
    assert.ok(Number.isInteger(e.data.approxInputTokens) && e.data.approxInputTokens > 0);
  }
  const responses = ofType(events, 'model.response');
  assert.deepEqual(responses.map((e) => e.data.turn), [1, 2, 3, 4]);
  assert.equal(responses[3].data.text, '全部完成');
  assert.deepEqual(responses[3].data.toolCalls, []);
  assert.equal(responses[0].data.finishReason, 'tool_calls');
  assert.equal(responses[0].data.toolCalls[0].callIndex, 0);
  assert.equal(responses[0].data.toolCalls[0].callId, 'c1');
  assert.equal(responses[0].data.toolCalls[0].name, 'bash');

  // 动作事件与写序
  const regs = ofType(events, 'action.registered');
  const starts = ofType(events, 'action.started');
  const evidence = ofType(events, 'evidence.recorded');
  const execs = ofType(events, 'action.executed');
  const evals = ofType(events, 'expectation.evaluated');
  assert.equal(regs.length, 3);
  assert.equal(starts.length, 3);
  assert.equal(evidence.length, 6, '每个动作 stdout/stderr 各一条证据（含空输出）');
  assert.equal(execs.length, 3);
  assert.equal(evals.length, 3);
  const actionIds = regs.map((e) => e.data.actionId);
  assert.equal(new Set(actionIds).size, 3);
  const lp = actionIds[0].split('-')[1];
  for (const r of regs) {
    assert.match(r.data.actionId, new RegExp(`^act-${lp}-[0-9a-f]{8}$`));
    assert.equal(r.data.tool, 'bash');
    assert.equal(r.data.callIndex, 0);
    assert.equal(r.data.cwd, ws.replace(/\\/g, '/'));
    assert.equal(r.data.timeoutMs, 120000);
    assert.equal(typeof r.data.args.command, 'string');
    assert.equal(r.data.args.expect.statement.length > 0, true);
    assert.match(r.data.envDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(typeof r.data.callId, 'string');
  }
  for (const s of starts) {
    assert.match(s.data.pgid, /^\d+$/);
    assert.match(s.data.pid, /^\d+$/);
    assert.match(s.data.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  }

  const verdicts = [];
  for (let i = 0; i < 3; i += 1) {
    const actionId = actionIds[i];
    const regIdx = events.findIndex((e) => e.type === 'action.registered' && e.data.actionId === actionId);
    const startIdx = events.findIndex((e) => e.type === 'action.started' && e.data.actionId === actionId);
    const evIdx = events.map((e, n) => ({ e, n })).filter((x) => x.e.type === 'evidence.recorded' && x.e.data.actionId === actionId);
    const execIdx = events.findIndex((e) => e.type === 'action.executed' && e.data.actionId === actionId);
    const evalIdx = events.findIndex((e) => e.type === 'expectation.evaluated' && e.data.actionId === actionId);
    assert.equal(evIdx.length, 2);
    assert.ok(regIdx < startIdx && startIdx < evIdx[0].n && evIdx[0].n < evIdx[1].n, 'registered < started < evidence(stdout) < evidence(stderr)');
    assert.ok(evIdx[1].n < execIdx && execIdx < evalIdx, 'evidence < executed < evaluated');

    const evs = evIdx.map((x) => x.e);
    assert.deepEqual(evs.map((e) => e.data.kind), ['stdout', 'stderr']);
    for (const ev of evs) {
      assert.match(ev.data.evidenceId, new RegExp(`^ev-${lp}-[0-9a-f]{8}$`));
      assert.equal(ev.data.actionId, actionId);
      assert.equal(ev.data.label, `${ev.data.kind} of ${actionId}`);
      assert.match(ev.data.sha256, /^sha256:[0-9a-f]{64}$/);
      assert.match(ev.data.sourcePath, /blobs\/[0-9a-f]{2}\/[0-9a-f]{64}\.bin$/);
      const hex = ev.data.sha256.slice(7);
      const blobPath = path.join(ws, '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`);
      assert.ok(fs.existsSync(blobPath), `evidence blob 应存在：${blobPath}`);
      assert.equal(fs.readFileSync(blobPath).length, ev.data.bytes);
    }
    const executed = events[execIdx];
    assert.deepEqual(
      Object.keys(executed.data).sort(),
      ['actionId', 'argv', 'cwd', 'durationMs', 'endedAt', 'evidenceIds', 'exitCode', 'kill', 'outcome', 'preview', 'signal', 'startedAt', 'stderr', 'stdout', 'tool'],
    );
    assert.equal(executed.data.tool, 'bash');
    assert.deepEqual(executed.data.evidenceIds, evs.map((e) => e.data.evidenceId));
    assert.equal(new Set(executed.data.evidenceIds).size, 2);
    assert.equal(executed.data.outcome, 'completed');
    assert.equal(executed.data.exitCode, 0);
    assert.match(executed.data.startedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(executed.data.endedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(executed.data.durationMs >= 0);
    assert.equal(executed.data.argv[0], bashPath);
    assert.deepEqual(executed.data.argv.slice(1, 4), ['--noprofile', '--norc', '-c']);
    assert.equal(executed.data.cwd, ws.replace(/\\/g, '/'));
    assert.equal(executed.data.stdout.sha256, evs[0].data.sha256);
    assert.equal(executed.data.stderr.sha256, evs[1].data.sha256);
    assert.equal(executed.data.kill, null);
    assert.deepEqual(Object.keys(executed.data.preview).sort(), ['invalidUtf8', 'stderrHead', 'stderrTail', 'stdoutHead', 'stdoutTail', 'truncated']);
    assert.equal(executed.data.preview.invalidUtf8, 0);
    const evaluated = events[evalIdx];
    assert.equal(evaluated.data.evaluator, 'rsi-eval/0.1');
    verdicts.push(evaluated.data.verdict);
  }
  assert.deepEqual(verdicts, ['met', 'violated', 'unjudged']);

  // 空输出也留证据：c3 的 stdout/stderr 都是空串哈希、0 字节
  const emptyEv = evidence.filter((e) => e.data.actionId === actionIds[2]);
  assert.deepEqual(emptyEv.map((e) => e.data.bytes), [0, 0]);
  for (const e of emptyEv) {
    assert.equal(e.data.sha256, 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.notEqual(e.data.evidenceId, `ev-${e.data.sha256.slice(0, 16)}`);
  }

  // 模型上下文：system 独立、工具结果有界并说明不支持跨动作后台进程
  assert.equal(model.calls.length, 4);
  const sys0 = model.calls[0].system;
  assert.ok(sys0.includes(goal));
  assert.ok(sys0.includes('[directive] 不要删除文件'));
  assert.ok(sys0.includes('[constraint] 只读检查'));
  assert.deepEqual(model.calls[0].messages.map((m) => m.role), ['user']);
  for (const call of model.calls) assert.deepEqual(call.tools, [bashToolSchema, READ_IMAGE_TOOL_SCHEMA]);
  const call2 = model.calls[1].messages;
  assert.deepEqual(call2.map((m) => m.role), ['user', 'assistant', 'tool']);
  assert.deepEqual(call2[1].toolCalls, [{ callId: 'c1', name: 'bash', arguments: { command: 'echo hello', expect: { statement: '输出 hello', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_contains', value: 'hello' }] } } }]);
  const toolText = call2[2].content;
  assert.ok(toolText.includes('actionId: ' + actionIds[0]));
  assert.ok(toolText.includes('outcome: completed'));
  assert.ok(toolText.includes('verdict: met'));
  assert.ok(toolText.includes('hello'));
  assert.ok(toolText.includes('进程组'));
  assert.ok(toolText.includes('...[truncated') === false);

  const runEnd = ofType(events, 'run.ended')[0];
  assert.equal(runEnd.data.status, 'idle');
  assert.equal(runEnd.data.finalMessageSeq, responses[3].seq);
  assert.equal(runEnd, events.filter((e) => e.type !== 'ledger.checkpoint').at(-1));
});

test('无 expect 的 bash 正常执行并收口为 unjudged（no-expectation），证据与事件顺序不变', async () => {
  const ws = newWs('no-expect');
  const model = createScriptedModel([
    { toolCalls: [{ callId: 'n1', name: 'bash', arguments: { command: 'echo plain' } }] },
    { text: '完成' },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: config(ws, { budget: { maxTurns: 5, maxActions: 5, wallClockMs: 60000 } }),
    model,
    goal: '无 expect 测试',
  });
  assert.equal(res.status, 'idle');
  assert.equal(res.actions, 1);
  const events = eventsOf(ws);
  assert.deepEqual(
    events
      .map((e) => e.type)
      .filter((t) => t.startsWith('action.') || t === 'evidence.recorded' || t === 'expectation.evaluated'),
    ['action.registered', 'action.started', 'evidence.recorded', 'evidence.recorded', 'action.executed', 'expectation.evaluated'],
  );
  const reg = ofType(events, 'action.registered')[0];
  assert.equal(reg.data.args.command, 'echo plain');
  assert.equal('expect' in reg.data.args, false);
  assert.equal(reg.data.args.cwd, null);
  assert.equal(reg.data.args.timeoutMs, 120000);
  const exec = ofType(events, 'action.executed')[0];
  assert.equal(exec.data.outcome, 'completed');
  assert.equal(exec.data.exitCode, 0);
  assert.equal(exec.data.evidenceIds.length, 2);
  const ev = ofType(events, 'expectation.evaluated')[0];
  assert.equal(ev.data.actionId, reg.data.actionId);
  assert.equal(ev.data.verdict, 'unjudged');
  assert.equal(ev.data.reason, 'no-expectation');
  assert.equal((await verifyLedger(ws)).ok, true);
  const toolText = model.calls[1].messages.at(-1).content;
  assert.ok(toolText.includes('verdict: unjudged'));
});

test('action.rejected：callId/argsSha256/argsPreview 齐全，不执行也不写证据', async () => {
  const ws = newWs('reject');
  const model = createScriptedModel([
    {
      toolCalls: [
        { callId: 'bad1', name: 'write', arguments: { command: 'x' } },
        { callId: 'bad2', name: 'bash', arguments: { command: 'echo hi', expect: { statement: 'x', assertions: [{ type: 'not_a_type' }] } } },
        { callId: 'bad3', name: 'bash', arguments: { command: 'echo hi', expect: { statement: 'x' }, cwd: '../outside' } },
        { callId: 'bad4', name: 'bash', arguments: { command: 'echo hi', expect: { statement: '' } } },
        { callId: 'bad5', name: 'bash', arguments: { command: 'echo hi', timeoutMs: 0 } },
        { callId: 'bad6', name: 'bash', arguments: {}, argumentsRaw: '{not json' },
        { callId: 'bad7', name: 'bash', arguments: { command: '', expect: { statement: 'x' } } },
        { callId: 'bad8', name: 'bash', arguments: { command: 'echo hi', expect: { statement: 'x' }, extra: 1 } },
      ],
    },
    { text: '已结束' },
  ]);
  const res = await runAgent({ workspace: ws, config: config(ws, { budget: { maxTurns: 5, maxActions: 5, wallClockMs: 60000 } }), model, goal: '拒绝测试' });
  assert.equal(res.status, 'idle');
  assert.equal(res.actions, 0);
  const events = eventsOf(ws);
  const rejected = ofType(events, 'action.rejected');
  assert.equal(rejected.length, 8);
  assert.deepEqual(rejected.map((e) => e.data.callIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(rejected.map((e) => e.data.callId), ['bad1', 'bad2', 'bad3', 'bad4', 'bad5', 'bad6', 'bad7', 'bad8']);
  assert.ok(rejected.every((e) => e.data.turn === 1));
  for (const e of rejected) {
    assert.match(e.data.argsSha256, /^sha256:[0-9a-f]{64}$/);
    assert.equal(typeof e.data.argsPreview, 'string');
    assert.ok(e.data.argsPreview.length <= 501);
  }
  assert.match(rejected[0].data.reason, /未知工具/);
  assert.match(rejected[1].data.reason, /expect 不合法/);
  assert.match(rejected[2].data.reason, /越界/);
  assert.match(rejected[3].data.reason, /expect 不合法/);
  assert.match(rejected[4].data.reason, /timeoutMs/);
  assert.match(rejected[5].data.reason, /不是合法 JSON 对象/);
  assert.match(rejected[6].data.reason, /command/);
  assert.match(rejected[7].data.reason, /未知字段/);
  assert.equal(ofType(events, 'action.registered').length, 0);
  assert.equal(ofType(events, 'action.executed').length, 0);
  assert.equal(ofType(events, 'evidence.recorded').length, 0);
  assert.equal(ofType(events, 'expectation.evaluated').length, 0);
  assert.equal(ofType(events, 'ledger.repaired').length, 0);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('预算：maxActions 在同回合第二个动作前触发 budget.exhausted + run.ended(budget)，已执行动作落盘', async () => {
  const ws = newWs('budget-actions');
  const model = createScriptedModel([{ toolCalls: [bashCall('a1', 'true', { statement: 'x' }), bashCall('a2', 'true', { statement: 'x' })] }]);
  const res = await runAgent({
    workspace: ws,
    config: config(ws, { budget: { maxTurns: 10, maxActions: 1, wallClockMs: 60000 } }),
    model,
    goal: '预算测试',
  });
  assert.equal(res.status, 'budget');
  assert.equal(res.actions, 1);
  assert.equal(res.turns, 1);
  assert.equal(model.calls.length, 1);
  const events = eventsOf(ws);
  const budget = ofType(events, 'budget.exhausted');
  assert.equal(budget.length, 1);
  assert.deepEqual(
    { limit: budget[0].data.limit, used: budget[0].data.used, kind: budget[0].data.kind },
    { limit: 1, used: 1, kind: 'actions' },
  );
  const ended = ofType(events, 'run.ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].data.status, 'budget');
  assert.match(ended[0].data.reason, /actions/);
  assert.equal(ofType(events, 'action.registered').length, 1);
  assert.equal(ofType(events, 'action.executed').length, 1);
  assert.equal(ofType(events, 'expectation.evaluated').length, 1);
  assert.equal(events.filter((e) => e.type !== 'ledger.checkpoint').at(-1).type, 'run.ended');
});

test('预算：maxTurns 在动作结果落盘后、下一回合前触发', async () => {
  const ws = newWs('budget-turns');
  const model = createScriptedModel([{ toolCalls: [bashCall('a1', 'true', { statement: 'x' })] }, { text: '不应被调用' }]);
  const res = await runAgent({
    workspace: ws,
    config: config(ws, { budget: { maxTurns: 1, maxActions: 10, wallClockMs: 60000 } }),
    model,
    goal: '预算测试',
  });
  assert.equal(res.status, 'budget');
  assert.equal(res.turns, 1);
  assert.equal(res.actions, 1);
  assert.equal(model.calls.length, 1);
  const events = eventsOf(ws);
  const budget = ofType(events, 'budget.exhausted')[0];
  assert.deepEqual({ limit: budget.data.limit, used: budget.data.used, kind: budget.data.kind }, { limit: 1, used: 1, kind: 'turns' });
  assert.equal(ofType(events, 'run.ended')[0].data.status, 'budget');
  assert.equal(ofType(events, 'action.executed').length, 1);
});

test('预算：wallClock 由可注入时钟判定，超时不执行动作', async () => {
  const ws = newWs('budget-wall');
  let t = 1000;
  const clock = { now: () => t };
  const model = createScriptedModel([
    async () => {
      t += 100;
      return { toolCalls: [bashCall('slow', 'echo should-not-run', { statement: 'x' })] };
    },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: config(ws, { budget: { maxTurns: 5, maxActions: 5, wallClockMs: 50 } }),
    model,
    clock,
    goal: '墙钟预算',
  });
  assert.equal(res.status, 'budget');
  assert.equal(res.actions, 0);
  assert.equal(res.turns, 1);
  const events = eventsOf(ws);
  assert.equal(ofType(events, 'action.registered').length, 0);
  const budget = ofType(events, 'budget.exhausted')[0];
  assert.equal(budget.data.kind, 'wallClock');
  assert.equal(budget.data.limit, 50);
  assert.ok(budget.data.used >= 50);
  assert.equal(ofType(events, 'run.ended')[0].data.status, 'budget');
  assert.equal(events.filter((e) => e.type !== 'ledger.checkpoint').at(-1).type, 'run.ended');
});

test('模型失败：写 model.call.failed（分类/脱敏）并 run.ended failed；retry.maxAttempts=0 时不重试', async () => {
  const ws = newWs('model-fail');
  const secret = 'loop-unit-test-secret-value';
  const restore = setEnv('RSI_MODEL_KEY', secret);
  const model = createScriptedModel([
    () => {
      throw new ModelCallError(`上游错误 ${secret} Bearer ${secret}`, { kind: 'http', httpStatus: 500, retryable: true });
    },
  ]);
  try {
    const res = await runAgent({
      workspace: ws,
      config: config(ws, { model: { retry: { maxAttempts: 0 } } }),
      model,
      goal: '失败测试',
    });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /模型调用失败/);
    assert.equal(model.calls.length, 1, 'maxAttempts=0 时不重试');
    const events = eventsOf(ws);
    const failed = ofType(events, 'model.call.failed');
    assert.equal(failed.length, 1);
    assert.equal(failed[0].data.turn, 1);
    assert.equal(failed[0].data.attempt, 1);
    assert.equal(failed[0].data.retryable, true);
    assert.equal(failed[0].data.errorKind, 'http');
    assert.equal(failed[0].data.httpStatus, 500);
    assert.ok(!failed[0].data.message.includes(secret), 'message 必须脱敏');
    assert.match(failed[0].data.message, /\*\*\*/);
    const ended = ofType(events, 'run.ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].data.status, 'failed');
    assert.equal(events.filter((e) => e.type !== 'ledger.checkpoint').at(-1).type, 'run.ended');
    assert.ok(!JSON.stringify(events).includes(secret), '账本不得包含密钥值');
  } finally {
    restore();
  }
});

test('evidenceId 独立生成：两个空输出动作的 4 条证据 ID 互不相同，executed 各引用两条双流', async () => {
  const ws = newWs('evidence-ids');
  const model = createScriptedModel([
    { toolCalls: [bashCall('t1', 'true', { statement: 'x' })] },
    { toolCalls: [bashCall('t2', 'true', { statement: 'x' })] },
    { text: 'done' },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: config(ws, { budget: { maxTurns: 5, maxActions: 10, wallClockMs: 60000 } }),
    model,
    goal: '证据 ID',
  });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const evidence = ofType(events, 'evidence.recorded');
  const execs = ofType(events, 'action.executed');
  assert.equal(evidence.length, 4);
  assert.equal(execs.length, 2);
  const allIds = evidence.map((e) => e.data.evidenceId);
  assert.equal(new Set(allIds).size, 4, '空输出/相同内容也必须得到不同 evidenceId');
  for (const e of evidence) {
    assert.match(e.data.evidenceId, /^ev-[0-9a-f]{8}-[0-9a-f]{8}$/);
    assert.equal(e.data.sha256, 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(e.data.bytes, 0);
  }
  for (const ex of execs) {
    assert.equal(ex.data.evidenceIds.length, 2);
    assert.equal(new Set(ex.data.evidenceIds).size, 2);
    for (const id of ex.data.evidenceIds) assert.ok(allIds.includes(id));
  }
});

function spawnSleepGroup(marker) {
  return new Promise((resolve, reject) => {
    const child = spawn(bashPath, ['--noprofile', '--norc', '-c', `echo $$; exec sleep ${marker}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      const m = /^(\d+)\s*\n/.exec(out);
      if (m) resolve({ pgid: m[1], child });
    });
    child.on('error', reject);
    const timer = setTimeout(() => reject(new Error('spawn sleep timeout')), 5000);
    child.on('exit', () => clearTimeout(timer));
  });
}

function countSleep(marker) {
  const r = spawnSync(bashPath, ['--noprofile', '--norc', '-c', `ps -ef | grep '[s]leep ${marker}' | grep -v grep | wc -l`], { encoding: 'utf8', timeout: 10000 });
  return Number(String(r.stdout).trim());
}

async function seedRun(ws, { sessionId, runId, actionId, withStarted, pgid, command }) {
  const dir = path.join(ws, '.rsi');
  const l = await openLedger({ dir, workspace: ws });
  const actor = { kind: 'kernel', id: 'main' };
  l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '旧目标', createdBy: 'human', channel: 'cli' }, sessionId, runId: null }, { fsync: true });
  l.append(
    {
      type: 'run.started',
      actor,
      sessionId,
      runId,
      data: {
        goal: '旧目标',
        parentRunId: null,
        previousRunId: null,
        resumed: false,
        workspace: ws.replace(/\\/g, '/'),
        workspaceId: l.workspaceId,
        platform: process.platform,
        nodeVersion: process.version,
        bashPath: bashPath.replace(/\\/g, '/'),
        configSha: 'sha256:' + '1'.repeat(64),
        promptSetSha: 'sha256:' + '2'.repeat(64),
        model: 'test-model',
        budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 },
        activeModes: [],
      },
    },
    { fsync: true },
  );
  l.append({ type: 'turn.started', actor, sessionId, runId, data: { turn: 1, model: 'test-model', approxInputTokens: 1 } }, { fsync: true });
  l.append(
    { type: 'model.response', actor, sessionId, runId, data: { turn: 1, finishReason: 'tool_calls', text: '', toolCalls: [{ callIndex: 0, callId: 'old-call', name: 'bash', arguments: { command, expect: { statement: 'x' } } }], usage: { input: 1, output: 1 } } },
    { fsync: true },
  );
  l.append(
    {
      type: 'action.registered',
      actor,
      sessionId,
      runId,
      data: { actionId, turn: 1, callIndex: 0, callId: 'old-call', tool: 'bash', args: { command, expect: { statement: 'x' }, cwd: null, timeoutMs: 120000 }, cwd: ws.replace(/\\/g, '/'), timeoutMs: 120000, envDigest: 'sha256:' + '3'.repeat(64) },
    },
    { fsync: true },
  );
  if (withStarted) {
    l.append({ type: 'action.started', actor, sessionId, runId, data: { actionId, pgid: String(pgid), pid: String(pgid), startedAt: new Date().toISOString() } }, { fsync: true });
  } else {
    fs.mkdirSync(path.join(dir, 'tmp', 'pids'), { recursive: true });
    fs.writeFileSync(pidFilePath(dir, actionId), `${pgid}\n`);
  }
  l.close();
  return { sessionId, runId, actionId };
}

test('崩溃恢复（有 action.started）：组杀残留进程、unknown/unjudged、run.ended failed/interrupted、不重跑', async () => {
  const ws = newWs('recover-started');
  const marker = '62.11';
  const { pgid, child } = await spawnSleepGroup(marker);
  try {
    const seeded = await seedRun(ws, { sessionId: 'ses-recover-1', runId: 'run-old-1', actionId: 'act-old-1', withStarted: true, pgid, command: `sleep ${marker}` });
    assert.ok(countSleep(marker) >= 1, '前置条件：sleep 进程在跑');
    const model = createScriptedModel([{ text: '恢复完成' }]);
    const res = await runAgent({ workspace: ws, config: config(ws), model, continue: true });
    assert.equal(res.status, 'idle');
    assert.equal(res.recoveredActions, 1);
    assert.equal(res.actions, 0);
    assert.equal(model.calls.length, 1);
    const newRunId = res.runId;
    const events = eventsOf(ws);

    const oldExec = events.filter((e) => e.type === 'action.executed' && e.data.actionId === 'act-old-1');
    assert.equal(oldExec.length, 1);
    const d = oldExec[0].data;
    assert.deepEqual(
      Object.keys(d).sort(),
      [
        'actionId',
        'argv',
        'cwd',
        'durationMs',
        'endedAt',
        'evidenceIds',
        'exitCode',
        'kill',
        'outcome',
        'preview',
        'reason',
        'recovered',
        'recoveredByRunId',
        'originalRunId',
        'signal',
        'startedAt',
        'stderr',
        'stdout',
        'tool',
      ].sort(),
    );
    assert.equal(d.tool, 'bash');
    assert.equal(d.outcome, 'unknown');
    assert.equal(d.reason, 'interrupted');
    assert.equal(d.exitCode, null);
    assert.equal(d.startedAt, null);
    assert.equal(d.endedAt, null);
    assert.equal(d.durationMs, null);
    assert.equal(d.argv, null);
    assert.equal(d.cwd, null);
    assert.equal(d.stdout, null);
    assert.equal(d.stderr, null);
    assert.deepEqual(d.evidenceIds, []);
    assert.equal(d.preview, null);
    assert.equal(d.kill, null);
    assert.equal(d.recovered, true);
    assert.equal(d.originalRunId, seeded.runId);
    assert.equal(d.recoveredByRunId, newRunId);
    assert.equal(oldExec[0].runId, seeded.runId, '恢复占位沿用原 run 信封');
    const oldEval = events.filter((e) => e.type === 'expectation.evaluated' && e.data.actionId === 'act-old-1');
    assert.equal(oldEval.length, 1);
    assert.equal(oldEval[0].data.verdict, 'unjudged');
    assert.equal(oldEval[0].data.reason, 'outcome-not-completed');
    assert.equal(oldEval[0].runId, seeded.runId);
    const oldEnd = events.filter((e) => e.type === 'run.ended' && e.runId === seeded.runId);
    assert.equal(oldEnd.length, 1);
    assert.equal(oldEnd[0].data.status, 'failed');
    assert.equal(oldEnd[0].data.reason, 'interrupted');
    assert.equal(oldEnd[0].data.recoveredByRunId, newRunId);

    const newStart = events.find((e) => e.type === 'run.started' && e.runId === newRunId);
    assert.equal(newStart.data.previousRunId, seeded.runId);
    assert.equal(newStart.data.resumed, true);
    assert.equal(newStart.data.goal, '旧目标');
    // 不重跑：没有第二个 registered for 旧命令
    assert.equal(events.filter((e) => e.type === 'action.registered' && e.data.args?.command === `sleep ${marker}`).length, 1);
    assert.equal(events.filter((e) => e.type === 'action.executed').length, 1);
    // 上下文提示 unknown
    const sys = model.calls[0].system;
    assert.ok(sys.includes('act-old-1'));
    assert.ok(sys.includes('结果未知'));
    assert.ok(sys.includes(`sleep ${marker}`));
    assert.equal(countSleep(marker), 0, '恢复应杀掉 pgid 进程组');
    assert.equal((await verifyLedger(ws)).ok, true);
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
});

test('崩溃恢复（无 action.started）：读 .rsi/tmp/pids/<actionId>.pid 兜底组杀并清理 pid 文件', async () => {
  const ws = newWs('recover-pidfile');
  const marker = '62.12';
  const { pgid, child } = await spawnSleepGroup(marker);
  try {
    const seeded = await seedRun(ws, { sessionId: 'ses-recover-2', runId: 'run-old-2', actionId: 'act-old-2', withStarted: false, pgid, command: `sleep ${marker}` });
    assert.ok(fs.existsSync(pidFilePath(path.join(ws, '.rsi'), seeded.actionId)));
    const model = createScriptedModel([{ text: '恢复完成' }]);
    const res = await runAgent({ workspace: ws, config: config(ws), model, continue: true });
    assert.equal(res.status, 'idle');
    assert.equal(res.recoveredActions, 1);
    assert.equal(countSleep(marker), 0, '无 action.started 时应通过 pidfile 组杀');
    assert.ok(!fs.existsSync(pidFilePath(path.join(ws, '.rsi'), seeded.actionId)), '启动清理应删除过期 pid 文件');
    const events = eventsOf(ws);
    assert.equal(events.find((e) => e.type === 'action.executed' && e.data.actionId === seeded.actionId).data.outcome, 'unknown');
    assert.equal((await verifyLedger(ws)).ok, true);
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
});

test('崩溃恢复（多 tool call）：已执行保留、registered 无 executed 补 unknown、未注册写 action.skipped、不重放、不重复恢复', async () => {
  const ws = newWs('recover-multi');
  const dir = path.join(ws, '.rsi');
  const l = await openLedger({ dir, workspace: ws });
  const actor = { kind: 'kernel', id: 'main' };
  const sid = 'ses-multi';
  const rid = 'run-old-multi';
  l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '多调用恢复', createdBy: 'human', channel: 'cli' }, sessionId: sid, runId: null });
  l.append({ type: 'run.started', actor, sessionId: sid, runId: rid, data: { goal: '多调用恢复', parentRunId: null, previousRunId: null, resumed: false, workspace: ws.replace(/\\/g, '/'), workspaceId: l.workspaceId, platform: process.platform, nodeVersion: process.version, bashPath: bashPath.replace(/\\/g, '/'), configSha: 'sha256:' + '1'.repeat(64), promptSetSha: 'sha256:' + '2'.repeat(64), model: 'test-model', budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, activeModes: [] } });
  l.append({ type: 'turn.started', actor, sessionId: sid, runId: rid, data: { turn: 1, model: 'test-model', approxInputTokens: 1 } });
  const calls = ['c0', 'c1', 'c2'].map((callId, i) => ({ callIndex: i, callId, name: 'bash', arguments: { command: `echo ${callId}`, expect: { statement: 'x' } } }));
  l.append({ type: 'model.response', actor, sessionId: sid, runId: rid, data: { turn: 1, finishReason: 'tool_calls', text: '', toolCalls: calls, usage: { input: 1, output: 1 } } });
  // call0 已执行并判定
  l.append({ type: 'action.registered', actor, sessionId: sid, runId: rid, data: { actionId: 'act-c0', turn: 1, callIndex: 0, callId: 'c0', tool: 'bash', args: { command: 'echo c0', expect: { statement: 'x' }, cwd: null, timeoutMs: 120000 }, cwd: ws.replace(/\\/g, '/'), timeoutMs: 120000, envDigest: 'sha256:' + '3'.repeat(64) } });
  l.append({ type: 'action.executed', actor, sessionId: sid, runId: rid, data: { actionId: 'act-c0', outcome: 'completed', exitCode: 0, signal: null, startedAt: null, endedAt: null, durationMs: 1, argv: null, cwd: null, stdout: { sha256: 'sha256:' + '4'.repeat(64), bytes: 0 }, stderr: { sha256: 'sha256:' + '4'.repeat(64), bytes: 0 }, evidenceIds: [], preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 }, kill: null } });
  l.append({ type: 'expectation.evaluated', actor, sessionId: sid, runId: rid, data: { actionId: 'act-c0', verdict: 'met', matched: [], unmatched: [], evaluator: 'rsi-eval/0.1' } });
  // call1 只有 registered
  l.append({ type: 'action.registered', actor, sessionId: sid, runId: rid, data: { actionId: 'act-c1', turn: 1, callIndex: 1, callId: 'c1', tool: 'bash', args: { command: 'echo c1', expect: { statement: 'x' }, cwd: null, timeoutMs: 120000 }, cwd: ws.replace(/\\/g, '/'), timeoutMs: 120000, envDigest: 'sha256:' + '3'.repeat(64) } });
  l.close();

  const model = createScriptedModel([{ text: '恢复后完成' }]);
  const res = await runAgent({ workspace: ws, config: config(ws), model, continue: true });
  assert.equal(res.status, 'idle');
  assert.equal(res.recoveredActions, 1);
  assert.equal(res.skippedActions, 1);
  const events = eventsOf(ws);
  assert.equal(events.filter((e) => e.type === 'action.executed' && e.data.actionId === 'act-c0').length, 1, '已执行动作保留且不重复');
  assert.equal(events.filter((e) => e.type === 'expectation.evaluated' && e.data.actionId === 'act-c0').length, 1);
  const c1Exec = events.filter((e) => e.type === 'action.executed' && e.data.actionId === 'act-c1');
  assert.equal(c1Exec.length, 1);
  assert.equal(c1Exec[0].data.outcome, 'unknown');
  assert.equal(c1Exec[0].data.recoveredByRunId, res.runId);
  const skipped = events.filter((e) => e.type === 'action.skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].data.turn, 1);
  assert.equal(skipped[0].data.callIndex, 2);
  assert.equal(skipped[0].data.callId, 'c2');
  assert.equal(skipped[0].data.reason, 'interrupted');
  assert.equal(skipped[0].data.recoveredByRunId, res.runId);
  assert.equal(skipped[0].runId, rid, 'action.skipped 用原 run 信封');
  const oldEnd = events.filter((e) => e.type === 'run.ended' && e.runId === rid);
  assert.equal(oldEnd.length, 1);
  assert.equal(oldEnd[0].data.status, 'failed');
  assert.equal(oldEnd[0].data.reason, 'interrupted');
  // 不重放：没有为 c1/c2 登记新动作
  assert.equal(events.filter((e) => e.type === 'action.registered').length, 2);
  // 新 run 上下文说明未知/跳过
  const sys = model.calls[0].system;
  assert.ok(sys.includes('act-c1'));
  assert.ok(sys.includes('action.skipped'));
  assert.ok(sys.includes('c2'));

  // 第二次续跑：不重复补记
  const model2 = createScriptedModel([{ text: '第二次' }]);
  const res2 = await runAgent({ workspace: ws, config: config(ws), model: model2, continue: true });
  assert.equal(res2.status, 'idle');
  assert.equal(res2.recoveredActions, 0);
  assert.equal(res2.skippedActions, 0);
  const events2 = eventsOf(ws);
  assert.equal(events2.filter((e) => e.type === 'action.skipped').length, 1);
  assert.equal(events2.filter((e) => e.type === 'action.executed' && e.data.actionId === 'act-c1').length, 1);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('取消：当前 bash 被组杀，run.ended cancelled，不再调用模型，残留进程消失', async () => {
  const ws = newWs('cancel');
  const marker = '62.13';
  const model = createScriptedModel([
    { toolCalls: [bashCall('cancel-1', `sleep ${marker} & wait`, { statement: 'x', assertions: [{ type: 'exit_eq', value: 0 }] })] },
    { text: '不应被调用' },
  ]);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 400);
  try {
    const res = await runAgent({
      workspace: ws,
      config: config(ws),
      model,
      goal: '取消测试',
      signal: ac.signal,
    });
    assert.equal(res.status, 'cancelled');
    assert.equal(model.calls.length, 1);
    assert.equal(res.actions, 1);
    const events = eventsOf(ws);
    const executed = ofType(events, 'action.executed');
    assert.equal(executed.length, 1);
    assert.equal(executed[0].data.outcome, 'cancelled');
    assert.ok(executed[0].data.kill);
    assert.equal(executed[0].data.kill.method, PLATFORM_METHOD);
    assert.equal(ofType(events, 'expectation.evaluated')[0].data.verdict, 'unjudged');
    assert.equal(ofType(events, 'run.ended')[0].data.status, 'cancelled');
    assert.equal(events.filter((e) => e.type !== 'ledger.checkpoint').at(-1).type, 'run.ended');
    assert.equal(countSleep(marker), 0, '取消后 sleep 不应存活');
    assert.equal((await verifyLedger(ws)).ok, true);
  } finally {
    clearTimeout(timer);
  }
});

test('动作超时：outcome=timeout、expectation unjudged、组杀清残留，run 继续到下一回合', async () => {
  const ws = newWs('action-timeout');
  const marker = '62.14';
  const model = createScriptedModel([
    { toolCalls: [{ callId: 'slow-1', name: 'bash', arguments: { command: `sleep ${marker} & wait`, timeoutMs: 900, expect: { statement: '一秒内完成', assertions: [{ type: 'exit_eq', value: 0 }] } } }] },
    { text: '超时后继续' },
  ]);
  const res = await runAgent({ workspace: ws, config: config(ws), model, goal: '超时测试' });
  assert.equal(res.status, 'idle');
  assert.equal(res.actions, 1);
  assert.equal(res.turns, 2);
  const events = eventsOf(ws);
  const executed = ofType(events, 'action.executed')[0];
  assert.equal(executed.data.outcome, 'timeout');
  assert.equal(executed.data.kill.method, PLATFORM_METHOD);
  assert.ok(executed.data.preview);
  const evaluated = ofType(events, 'expectation.evaluated')[0];
  assert.equal(evaluated.data.verdict, 'unjudged');
  assert.match(evaluated.data.reason, /timeout/);
  assert.equal(countSleep(marker), 0, '超时后应清掉整个进程组');
  assert.equal(ofType(events, 'run.ended')[0].data.status, 'idle');
});

test('续跑：--continue 沿用 goal、previousRunId/resumed、workspace 持久 hint 进入新上下文', async () => {
  const ws = newWs('continue');
  const model1 = createScriptedModel([{ text: '第一次完成' }]);
  const r1 = await runAgent({
    workspace: ws,
    config: config(ws),
    model: model1,
    goal: '续跑目标',
    hints: [{ kind: 'constraint', text: '工作区级约束', persistence: 'workspace' }],
  });
  assert.equal(r1.status, 'idle');
  const model2 = createScriptedModel([{ text: '续跑完成' }]);
  const r2 = await runAgent({ workspace: ws, config: config(ws), model: model2, continue: true });
  assert.equal(r2.status, 'idle');
  assert.equal(r2.sessionId, r1.sessionId);
  assert.notEqual(r2.runId, r1.runId);
  const events = eventsOf(ws);
  const starts = ofType(events, 'run.started');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].data.previousRunId, r1.runId);
  assert.equal(starts[1].data.resumed, true);
  assert.equal(starts[1].data.goal, '续跑目标');
  assert.equal(ofType(events, 'session.started').length, 1);
  assert.equal(ofType(events, 'human.hint').length, 1, '续跑不重复写旧 hint');
  assert.ok(model2.calls[0].system.includes('工作区级约束'));
  assert.ok(model2.calls[0].system.includes('续跑目标'));
  assert.equal((await verifyLedger(ws)).ok, true);
});
