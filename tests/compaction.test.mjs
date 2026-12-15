// M0.5 上下文压缩测试：估算/校准、触发与保留窗口、四类硬信息、确定性兜底、
// 压缩链、重建一致、摘要调用参数、摘要预算。全部离线（scripted model），零网络。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { createScriptedModel, createOpenAIModel, createAnthropicModel, ModelCallError, bashToolSchema } from '../src/kernel/model.mjs';
import { runAgent, normalizeConfig, resolveModelCapabilities, MODEL_EXPLICIT_KEYS } from '../src/kernel/loop.mjs';
import { collectStatus } from '../src/cli/rsi.mjs';
import {
  estTokens,
  effectiveTokens,
  tokenBudget,
  calibrationFromEvents,
  projectHardFacts,
  buildRunUnits,
  renderMessages,
  buildSummaryPrompt,
  carryPreviousSummary,
  summarySha256,
  TASK_TEXT,
  assembleRunMessages,
  assembleRun,
  planCompaction,
  validateSummary,
  buildDigest,
  deterministicDigest,
  validateCompactionChain,
  compactionSummary,
  ESTIMATE_VERSION,
} from '../src/kernel/context.mjs';
import { makeTempDir, removeTempDir, localConfig } from './helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('compaction');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function newWs(name) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

function cfg(ws, overrides = {}) {
  const deep = (a, b) => {
    if (b === null || typeof b !== 'object' || Array.isArray(b) || a === null || typeof a !== 'object' || Array.isArray(a)) return b;
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in a ? deep(a[k], v) : v;
    return out;
  };
  const base = {
    bash: { path: bashPath },
    model: { maxOutputTokens: 256, contextWindow: 4200 },
    budget: { maxTurns: 30, maxActions: 40, wallClockMs: 120000 },
    compaction: {
      reserveTokens: 128,
      keepRecentActions: 2,
      minPrefixActions: 1,
      maxPerRun: 4,
      maxDeterministicPerRun: 4,
      maxSummaryTokensPerRun: 100000,
      summaryModel: null,
    },
  };
  return localConfig(ws, deep(base, overrides));
}

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

async function verifyLedger(ws) {
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
  try {
    return l.verify({ full: true });
  } finally {
    l.close();
  }
}

function startFakeServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch(() => {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            try {
              if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            } catch {
              /* ignore */
            }
            server.close(() => r());
          }),
      });
    });
  });
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const bashCall = (callId, command, expect = { statement: 'x' }) => ({ callId, name: 'bash', arguments: { command, expect } });
const summaryText = (label) =>
  `## 目标\n${label}\n## 约束\n- [constraint] 只读检查\n## 已完成\n- 无\n## 失败与未决\n- 无\n## 当前状态与下一步线索\n- 继续执行（这段摘要足够长以满足最小长度限制）`;

function scriptedActions(n, prefix = 'c') {
  return Array.from({ length: n }, (_, i) => ({ toolCalls: [bashCall(`${prefix}${i}`, 'true', { statement: '命令成功' })] }));
}

/** 每 turn 批量发 perTurn 个 bash 调用（验证整批保留与多工具调用形状）。 */
function scriptedBatchedActions(turns, perTurn, prefix = 'b', command = 'true') {
  let n = 0;
  return Array.from({ length: turns }, () => {
    const calls = [];
    for (let j = 0; j < perTurn; j += 1) {
      calls.push(bashCall(`${prefix}${n}`, command, { statement: '命令成功' }));
      n += 1;
    }
    return { toolCalls: calls };
  });
}

function summaryResponses(count, labelPrefix = 'UNIQUE-SUMMARY-', usage = { input: 80, output: 30 }) {
  return Array.from({ length: count }, (_, i) => ({
    text: summaryText(`${labelPrefix}${i + 1}`),
    usage,
  }));
}

// ---------------------------------------------------------------------------
// 单元：估算 / 校准 / 校验 / 选择
// ---------------------------------------------------------------------------

test('estTokens：ASCII 按 4 字符/token，非 ASCII 按 1 字符/token', () => {
  assert.equal(estTokens(''), 0);
  assert.equal(estTokens('abcd'), 1);
  assert.equal(estTokens('abcde'), 2);
  assert.equal(estTokens('中文字'), 3);
  assert.equal(estTokens('ab中'), 2);
  assert.equal(estTokens('中abcd'), 2);
});

test('effectiveTokens：含 messages/toolCalls/tools 与校准系数', () => {
  const base = effectiveTokens({ system: 'a'.repeat(400), messages: [{ role: 'user', content: 'b'.repeat(40) }], tools: [] });
  assert.equal(base, 116);
  const scaled = effectiveTokens({ system: 'a'.repeat(400), messages: [], tools: [], calibration: 1.5 });
  assert.equal(scaled, 152);
  assert.equal(effectiveTokens({ system: '', messages: [], tools: [] }), 1, '最低返回 1');
  const withTools = effectiveTokens({ system: '', messages: [], tools: [{ name: 'bash' }] });
  assert.ok(withTools > 1);
});

test('tokenBudget：按 contextWindow/maxTokens/reserve/threshold 计算可用窗口与阈值', () => {
  const budget = tokenBudget({ model: { contextWindow: 4000, maxTokens: 512, maxOutputTokens: 2048 }, compaction: { reserveTokens: 0, thresholdRatio: 0.7 } });
  assert.equal(budget.usable, 1952, '输出预留按实际下发的 maxOutputTokens（M1g 不再优先 maxTokens）');
  assert.equal(budget.threshold, 1366);
  const dflt = tokenBudget({ model: { contextWindow: 65536, maxOutputTokens: 2048 }, compaction: { reserveTokens: 1024, thresholdRatio: 0.7 } });
  assert.equal(dflt.usable, 62464);
  assert.equal(dflt.threshold, 43724);
});

test('calibrationFromEvents：中位数、clamp、样本不足回退 1.0', () => {
  const events = [];
  let seq = 0;
  const push = (type, data) => events.push({ seq: seq++, type, runId: 'run-1', data });
  push('run.started', { goal: 'g' });
  // reqTokens 固定 100（system 400 ASCII）
  const assemble = () => ({ system: 'a'.repeat(800), messages: [], tools: [] });
  push('turn.started', { turn: 1, approxInputTokens: 1 });
  push('model.response', { turn: 1, usage: { input: 201, output: 1 } });
  assert.equal(calibrationFromEvents(events, { runId: 'run-1', assemble }), 1, '单样本回退 1.0');
  push('turn.started', { turn: 2, approxInputTokens: 1 });
  push('model.response', { turn: 2, usage: { input: 402, output: 1 } });
  assert.equal(calibrationFromEvents(events, { runId: 'run-1', assemble }), 1.5);
  // usage.input=0 丢弃
  push('turn.started', { turn: 3, approxInputTokens: 1 });
  push('model.response', { turn: 3, usage: { input: 0, output: 1 } });
  assert.equal(calibrationFromEvents(events, { runId: 'run-1', assemble }), 1.5);
  // reqTokens < 200 的样本也丢弃
  const small = () => ({ system: 'a', messages: [], tools: [] });
  const ev2 = [];
  let s2 = 0;
  const p2 = (type, data) => ev2.push({ seq: s2++, type, runId: 'run-2', data });
  p2('run.started', { goal: 'g' });
  p2('turn.started', { turn: 1, approxInputTokens: 1 });
  p2('model.response', { turn: 1, usage: { input: 999, output: 1 } });
  assert.equal(calibrationFromEvents(ev2, { runId: 'run-2', assemble: small }), 1);
});

test('validateSummary：空/过短拒绝，超长截断并置位，代码围栏只告警', () => {
  const config = { compaction: { minSummaryChars: 80, maxSummaryChars: 100 } };
  assert.deepEqual(validateSummary('   ', config).ok, false);
  assert.equal(validateSummary('', config).reason, 'empty');
  assert.equal(validateSummary('太短', config).reason, 'too_short');
  const long = validateSummary('字'.repeat(120), config);
  assert.equal(long.ok, true);
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, 100);
  const fence = validateSummary('```\n## 目标\n' + '字'.repeat(100), config);
  assert.equal(fence.ok, true);
  assert.ok(fence.warnings.includes('code-fence'));
});

function syntheticRun(actionCount) {
  const events = [];
  let seq = 0;
  const push = (type, data) => events.push({ seq: seq++, id: `evt-${seq}`, runId: 'run-1', sessionId: 'ses-1', type, data });
  push('run.started', { goal: 'g' });
  for (let i = 0; i < actionCount; i += 1) {
    push('turn.started', { turn: i + 1, approxInputTokens: 1 });
    push('model.response', {
      turn: i + 1,
      text: '',
      toolCalls: [{ callIndex: 0, callId: `c${i}`, name: 'bash', arguments: { command: 'true' } }],
      usage: { input: 1, output: 1 },
    });
    push('action.registered', { actionId: `act-${i}`, turn: i + 1, callId: `c${i}`, tool: 'bash', args: { command: 'true' }, cwd: '/ws' });
    push('action.executed', {
      actionId: `act-${i}`,
      outcome: 'completed',
      exitCode: 0,
      durationMs: 1,
      evidenceIds: [],
      stdout: { sha256: `sha256:${'a'.repeat(64)}`, bytes: 0 },
      stderr: { sha256: `sha256:${'a'.repeat(64)}`, bytes: 0 },
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 },
    });
    push('expectation.evaluated', { actionId: `act-${i}`, verdict: 'met', matched: [], unmatched: [] });
  }
  return events;
}

const planConfig = {
  model: { contextWindow: 4000, maxTokens: 512, maxOutputTokens: 2048 },
  compaction: {
    enabled: true,
    thresholdRatio: 0.7,
    reserveTokens: 0,
    keepRecentActions: 2,
    minPrefixActions: 1,
    maxPerRun: 4,
    maxDeterministicPerRun: 4,
    digestPerActionChars: 600,
    maxSummaryChars: 8000,
    trimPreviewChars: 512,
  },
};

test('planCompaction：低于阈值不压，达到阈值按 keepRecentActions 切在 model.response', () => {
  const events = syntheticRun(3);
  assert.equal(planCompaction({ events, runId: 'run-1', config: planConfig, effective: 1365, level: 1 }), null);
  const plan = planCompaction({ events, runId: 'run-1', config: planConfig, effective: 1366, level: 1 });
  assert.equal(plan.needed, true);
  assert.equal(plan.keepRecentActions, 2);
  // 3 个已执行动作，保留最近 2 个 → 切在第 1 个动作所在 turn 的 model.response
  const boundary = events.find((e) => e.type === 'model.response' && e.data.turn === 2);
  assert.equal(plan.firstKeptSeq, boundary.seq);
  assert.equal(plan.firstKeptId, boundary.id);
  assert.equal(plan.coveredFromSeq, 0);
  assert.equal(plan.coveredToSeq, boundary.seq - 1);
  // 前缀不足
  const events2 = syntheticRun(2);
  assert.equal(planCompaction({ events: events2, runId: 'run-1', config: planConfig, effective: 3000, level: 1 }).reason, 'prefix-too-short');
  // 硬上限时直接 L3
  const hard = planCompaction({ events, runId: 'run-1', config: planConfig, effective: 3500, level: 3 });
  assert.equal(hard.keepRecentActions, 1);
});

test('projectHardFacts：goal/约束/工具/intent/未知动作投影，未知动作=有 registered 无 executed', () => {
  const events = [
    { seq: 0, sessionId: 'ses-1', type: 'session.started', data: { goal: '目标 A' } },
    { seq: 1, sessionId: 'ses-1', type: 'human.hint', data: { kind: 'constraint', text: '约束一', verified: true, persistence: 'session' } },
    { seq: 2, sessionId: 'ses-1', type: 'human.hint', data: { kind: 'constraint', text: '未核验约束', verified: false, persistence: 'session' } },
    { seq: 3, sessionId: 'ses-1', type: 'intent.created', data: { intentId: 'intent-1', title: '意图', state: 'open' } },
    { seq: 4, sessionId: 'ses-1', type: 'tool.lifecycle', data: { tool: 'grep-lite', state: 'active', version: '1.0.0' } },
    { seq: 5, runId: 'run-1', type: 'action.registered', data: { actionId: 'act-x', turn: 1, args: { command: 'sleep 1' } } },
    { seq: 6, runId: 'run-1', type: 'action.registered', data: { actionId: 'act-y', turn: 1, args: { command: 'true' } } },
    { seq: 7, runId: 'run-1', type: 'action.executed', data: { actionId: 'act-y', outcome: 'completed' } },
  ];
  const facts = projectHardFacts(events, { sessionId: 'ses-1', runId: 'run-1' });
  assert.equal(facts.goal, '目标 A');
  assert.equal(facts.goalSeq, 0);
  assert.deepEqual(facts.constraints.map((c) => c.text), ['约束一']);
  assert.deepEqual(facts.tools.map((t) => t.name), ['grep-lite']);
  assert.deepEqual(facts.openIntents.map((i) => i.intentId), ['intent-1']);
  assert.deepEqual(facts.unknownActions.map((a) => a.actionId), ['act-x']);
  assert.equal(facts.bootDigestSeq, null);
});

test('确定性摘要：含 goal/约束/动作/证据引用，并标注非模型生成', () => {
  const events = syntheticRun(2);
  const text = deterministicDigest({
    events,
    fromSeq: 0,
    toSeq: events.at(-1).seq,
    config: planConfig,
    hardFacts: { goal: '目标 B', constraints: [{ text: '不许联网' }], openIntents: [], unknownActions: [] },
  });
  assert.ok(text.includes('确定性裁剪'));
  assert.ok(text.includes('目标 B'));
  assert.ok(text.includes('不许联网'));
  assert.ok(text.includes('act-0'));
  assert.ok(text.includes('outcome=completed'));
  assert.ok(text.includes('不是证据'));
});

test('buildDigest 输入超限：按 seq 从旧到新截断并留标记', () => {
  const events = syntheticRun(10);
  const config = {
    compaction: {
      digestPerActionChars: 600,
      maxSummaryInputTokens: 50,
      maxSummaryChars: 8000,
      maxSummaryOutputTokens: 800,
      minSummaryChars: 80,
    },
  };
  const digest = buildDigest({ events, fromSeq: 0, toSeq: events.at(-1).seq, config, hardFacts: { goal: 'g' } });
  assert.ok(digest.includes('摘要输入已截断'));
  assert.ok(digest.length < 50 * 3 + 400);
});

// ---------------------------------------------------------------------------
// 集成：触发 / 保留窗口 / 四类硬信息 / 兜底 / 链 / 重建 / 摘要参数 / 预算
// ---------------------------------------------------------------------------

test('压缩触发：小 contextWindow 下按阈值触发，保留窗口切在 model.response，tokensAfter < tokensBefore', async () => {
  const ws = newWs('trigger');
  const model = createScriptedModel([...scriptedActions(8), { text: '完成' }]);
  const summaryModel = createScriptedModel(
    Array.from({ length: 8 }, () => ({ text: summaryText('触发压缩'), usage: { input: 120, output: 40 } })),
  );
  const res = await runAgent({ workspace: ws, config: cfg(ws), model, summaryModel, goal: '触发压缩' });
  assert.equal(res.status, 'idle');
  assert.equal(res.actions, 8);
  const events = eventsOf(ws);
  const compactions = ofType(events, 'context.compacted');
  assert.ok(compactions.length >= 1, '应至少压缩一次');
  assert.ok(res.compactions >= 1);

  const cmp = compactions.find((c) => c.data.method === 'model');
  assert.ok(cmp, '应有模型摘要');
  assert.equal(cmp.data.version, 1);
  assert.equal(cmp.data.estimateVersion, ESTIMATE_VERSION);
  assert.equal(cmp.data.keepRecentActions, 2);
  assert.equal(cmp.data.trigger, 'threshold');
  assert.equal(cmp.data.failureKind, null);
  assert.match(cmp.data.summarySha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(cmp.data.summaryChars, cmp.data.summary.length);
  assert.ok(cmp.data.tokensAfter < cmp.data.tokensBefore);
  assert.equal(cmp.actor.kind, 'kernel');
  assert.equal(cmp.runId, res.runId);

  // 保留窗口：切点是「保留段第一个动作」所在 turn 的 model.response
  const executedBefore = events
    .filter((e) => e.type === 'action.registered' && e.seq < cmp.seq)
    .filter((e) => events.some((x) => x.type === 'action.executed' && x.data.actionId === e.data.actionId && x.seq < cmp.seq))
    .sort((a, b) => a.seq - b.seq);
  const firstKeptAction = executedBefore[executedBefore.length - 2];
  const boundary = events.find(
    (e) => e.type === 'model.response' && e.runId === cmp.runId && e.data.turn === firstKeptAction.data.turn,
  );
  assert.equal(cmp.data.firstKeptSeq, boundary.seq);
  assert.equal(cmp.data.firstKeptId, boundary.id);
  assert.equal(cmp.data.coveredToSeq, boundary.seq - 1);
  const previous = compactions.filter((c) => c.seq < cmp.seq).at(-1);
  assert.equal(
    cmp.data.coveredFromSeq,
    previous ? previous.data.firstKeptSeq : ofType(events, 'run.started')[0].seq,
  );

  // 压缩发生在下一轮 turn.started 之前；第一轮之前不可能压缩
  const nextTurn = events.find((e) => e.type === 'turn.started' && e.seq > cmp.seq);
  assert.ok(cmp.seq < nextTurn.seq);
  const firstResponse = events.find((e) => e.type === 'model.response' && e.data.turn === 1);
  assert.ok(cmp.seq > firstResponse.seq);

  // 系统消息仍是硬信息（goal 原文）
  assert.ok(model.calls.at(-1).system.includes('触发压缩'));
  // 投影里旧原文被摘要替换：保留窗口之外的 actionId 不再出现在对话消息里
  const afterCmpMessages = model.calls[nextTurn.data.turn - 1].messages;
  assert.ok(afterCmpMessages[0].content.includes('内核上下文摘要'));
  assert.ok(afterCmpMessages[0].content.includes('摘要不是证据'));
  assert.ok(!afterCmpMessages.some((m) => m.role === 'tool' && m.content.includes(executedBefore[0].data.actionId)));
  assert.ok(afterCmpMessages.some((m) => m.role === 'tool' && m.content.includes(firstKeptAction.data.actionId)));
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('四类硬信息：压缩后系统消息仍含 goal、两条约束、工具、开放 intent、未知动作；preserved 计数正确', async () => {
  const ws = newWs('hard-info');
  const sid = 'ses-hard-info';
  const dir = path.join(ws, '.rsi');
  const l = await openLedger({ dir, workspace: ws });
  const actor = { kind: 'kernel', id: 'main' };
  const oldRun = 'run-old-hard';
  l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '四类硬信息目标', createdBy: 'human', channel: 'cli' }, sessionId: sid, runId: null });
  l.append({ type: 'human.hint', actor: { kind: 'human', id: 'cli' }, data: { kind: 'constraint', text: '只允许读工作区', persistence: 'workspace', channel: 'cli', verified: true }, sessionId: sid, runId: null });
  l.append({ type: 'human.hint', actor: { kind: 'human', id: 'cli' }, data: { kind: 'constraint', text: '不要联网', persistence: 'workspace', channel: 'cli', verified: true }, sessionId: sid, runId: null });
  l.append({ type: 'intent.created', actor, data: { intentId: 'intent-open-1', title: '验证目录结构', state: 'open', expectedObservation: '能看到 src/' }, sessionId: sid, runId: oldRun });
  l.append({ type: 'tool.lifecycle', actor, data: { tool: 'grep-lite', state: 'active', version: '1.0.0', layer: 'workspace' }, sessionId: sid, runId: oldRun });
  l.append({ type: 'run.started', actor, data: { goal: '四类硬信息目标', parentRunId: null, previousRunId: null, resumed: false, workspace: ws.replace(/\\/g, '/'), workspaceId: l.workspaceId, platform: process.platform, nodeVersion: process.version, bashPath: bashPath.replace(/\\/g, '/'), configSha: 'sha256:' + '1'.repeat(64), promptSetSha: 'sha256:' + '2'.repeat(64), model: 'test-model', budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, activeModes: [] }, sessionId: sid, runId: oldRun });
  l.append({ type: 'turn.started', actor, data: { turn: 1, model: 'test-model', approxInputTokens: 1 }, sessionId: sid, runId: oldRun });
  l.append({ type: 'model.response', actor, data: { turn: 1, finishReason: 'tool_calls', text: '', toolCalls: [{ callIndex: 0, callId: 'old-call', name: 'bash', arguments: { command: 'sleep 999', expect: { statement: 'x' } } }], usage: { input: 1, output: 1 } }, sessionId: sid, runId: oldRun });
  l.append({ type: 'action.registered', actor, data: { actionId: 'act-old-unknown', turn: 1, callIndex: 0, callId: 'old-call', tool: 'bash', args: { command: 'sleep 999', expect: { statement: 'x' }, cwd: null, timeoutMs: 1000 }, cwd: ws.replace(/\\/g, '/'), timeoutMs: 1000, envDigest: 'sha256:' + '3'.repeat(64) }, sessionId: sid, runId: oldRun });
  l.append({ type: 'action.executed', actor, data: { actionId: 'act-old-unknown', tool: 'bash', outcome: 'unknown', reason: 'interrupted', exitCode: null, signal: null, startedAt: null, endedAt: null, durationMs: null, argv: null, cwd: null, stdout: null, stderr: null, evidenceIds: [], preview: null, kill: null }, sessionId: sid, runId: oldRun });
  l.append({ type: 'expectation.evaluated', actor, data: { actionId: 'act-old-unknown', verdict: 'unjudged', matched: [], unmatched: [], evaluator: 'rsi-eval/0.1', reason: 'outcome-not-completed' }, sessionId: sid, runId: oldRun });
  l.append({ type: 'run.ended', actor, data: { status: 'idle' }, sessionId: sid, runId: oldRun });
  const sessionSeq = l.readAll().find((e) => e.type === 'session.started').seq;
  l.close();

  const model = createScriptedModel([...scriptedActions(5, 'h'), { text: '完成' }]);
  const promptSummary = summaryText('四类硬信息目标');
  const summaryModel = createScriptedModel(Array.from({ length: 8 }, () => ({ text: promptSummary, usage: { input: 80, output: 30 } })));
  const res = await runAgent({ workspace: ws, config: cfg(ws, { compaction: { keepRecentActions: 1 } }), model, summaryModel, continue: true });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const cmp = ofType(events, 'context.compacted').at(-1);
  assert.ok(cmp, '应发生压缩');

  // 摘要 prompt 含目标/约束原文/待压缩事件（摘要首段兜底）
  const promptCall = summaryModel.calls[0];
  assert.ok(promptCall.messages[0].content.includes('四类硬信息目标'));
  assert.ok(promptCall.messages[0].content.includes('只允许读工作区'));
  assert.ok(promptCall.messages[0].content.includes('不要联网'));
  assert.ok(promptCall.messages[0].content.includes('待压缩事件'));

  // 压缩后的系统消息四类齐全
  const sys = model.calls.at(-1).system;
  assert.ok(sys.includes('四类硬信息目标'));
  assert.ok(sys.includes('只允许读工作区'));
  assert.ok(sys.includes('不要联网'));
  assert.ok(sys.includes('grep-lite'));
  assert.ok(sys.includes('intent-open-1'));
  assert.ok(sys.includes('act-old-unknown'));
  assert.ok(sys.includes('结果未知'));

  assert.equal(cmp.data.preserved.goalSeq, sessionSeq);
  assert.equal(cmp.data.preserved.constraints, 2);
  assert.equal(cmp.data.preserved.tools, 1);
  assert.equal(cmp.data.preserved.openIntents, 1);
  assert.equal(cmp.data.preserved.bootDigestSeq, ofType(events, 'boot.digest').at(-1).seq);
  assert.ok(cmp.data.checkpoint.bootDigestRef && cmp.data.checkpoint.bootDigestRef.seq === ofType(events, 'boot.digest').at(-1).seq);
  // M8：preserved.unknownActions 与系统消息共用 projectHardFacts 口径（跨 run、含 outcome=unknown）。
  const factsNow = projectHardFacts(events, { sessionId: res.sessionId, runId: res.runId });
  assert.equal(cmp.data.preserved.unknownActions, factsNow.unknownActions.length);
  assert.ok(factsNow.unknownActions.some((a) => a.actionId === 'act-old-unknown'), '旧 run 的未知动作应计入');
  for (const u of factsNow.unknownActions) assert.ok(sys.includes(u.actionId), `系统消息应列出未知动作 ${u.actionId}`);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('原文与证据保留：被覆盖动作仍在账本、evidence blob 可解析，摘要事件不是证据', async () => {
  const ws = newWs('evidence');
  const model = createScriptedModel([...scriptedActions(6), { text: '完成' }]);
  const summaryModel = createScriptedModel(Array.from({ length: 8 }, () => ({ text: summaryText('证据保留'), usage: { input: 90, output: 20 } })));
  const res = await runAgent({ workspace: ws, config: cfg(ws), model, summaryModel, goal: '证据保留' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const cmp = ofType(events, 'context.compacted')[0];
  const coveredRegs = events.filter((e) => e.type === 'action.registered' && e.seq >= cmp.data.coveredFromSeq && e.seq <= cmp.data.coveredToSeq);
  assert.ok(coveredRegs.length >= 1, '覆盖区间应含真实动作');
  for (const reg of coveredRegs) {
    const ex = events.find((e) => e.type === 'action.executed' && e.data.actionId === reg.data.actionId);
    assert.ok(ex, 'action.executed 仍在账本');
    const evs = events.filter((e) => e.type === 'evidence.recorded' && e.data.actionId === reg.data.actionId);
    assert.equal(evs.length, 2);
    for (const ev of evs) {
      const hex = ev.data.sha256.slice(7);
      const file = path.join(ws, '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`);
      assert.ok(fs.existsSync(file), `证据 blob 可解析：${ev.data.evidenceId}`);
      assert.equal(fs.readFileSync(file).length, ev.data.bytes);
    }
    // 引用回到原始事件
    assert.ok(ex.data.evidenceIds.every((id) => events.some((e) => e.type === 'evidence.recorded' && e.data.evidenceId === id)));
  }
  assert.equal(cmp.data.evidenceIds, undefined, '摘要事件不得携带 evidenceIds');
  assert.equal(cmp.data.claimIds, undefined);
  const stats = compactionSummary(events, { runId: res.runId });
  assert.equal(stats.count, ofType(events, 'context.compacted').length);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('摘要失败 → 确定性兜底：写 model.call.failed{purpose:"summary"}，run 继续完成', async () => {
  const ws = newWs('fallback');
  const model = createScriptedModel([...scriptedActions(8), { text: '兜底后完成' }]);
  const summaryModel = createScriptedModel([() => {
    throw new ModelCallError('摘要模型炸了', { kind: 'http', httpStatus: 500, retryable: true });
  }]);
  const res = await runAgent({
    workspace: ws,
    // C1 起确定性摘要会保留上一条摘要，链式兜底会比旧实现多占一些上下文；给测试窗口留余量。
    config: cfg(ws, { model: { contextWindow: 4600 }, compaction: { keepRecentActions: 1 } }),
    model,
    summaryModel,
    goal: '兜底目标',
  });
  assert.equal(res.status, 'idle');
  assert.equal(res.finalText, '兜底后完成');
  const events = eventsOf(ws);
  const cmp = ofType(events, 'context.compacted')[0];
  assert.equal(cmp.data.method, 'deterministic');
  assert.equal(cmp.data.failureKind, 'http');
  assert.equal(cmp.data.summaryModel, null);
  assert.equal(cmp.data.summaryUsage, null);
  assert.ok(cmp.data.summary.includes('确定性裁剪'));
  assert.ok(cmp.data.summary.includes('兜底目标'), '确定性摘要含 goal 原文');
  assert.ok(cmp.data.summary.includes('不是证据'));
  const failed = ofType(events, 'model.call.failed');
  assert.ok(failed.length >= 1);
  assert.ok(failed.every((e) => e.data.purpose === 'summary'), '摘要失败必须带 purpose=summary');
  assert.equal(failed[0].data.errorKind, 'http');
  assert.equal(failed[0].data.httpStatus, 500);
  assert.equal(failed[0].data.message.includes('摘要模型炸了'), true);
  // 压缩后仍继续执行动作
  assert.ok(events.some((e) => e.type === 'action.executed' && e.seq > cmp.seq));
  assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'idle');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('反复压缩 chain（C1）：keep=2 + 每 turn 多 bash，新摘要含上一条摘要，最早事实仍在最终消息，链等价', async () => {
  const ws = newWs('chain');
  const overrides = {
    model: { maxOutputTokens: 256, contextWindow: 4096 },
    compaction: { reserveTokens: 64, keepRecentActions: 2 },
  };
  const config = cfg(ws, overrides);
  // 6 个 turn × 2 个 bash 调用 = 12 个动作；每个模型摘要都带唯一标记。
  const model = createScriptedModel([...scriptedBatchedActions(6, 2, 'k'), { text: '链完成' }]);
  const summaryModel = createScriptedModel(summaryResponses(12, 'UNIQUE-SUMMARY-'));
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: '链式压缩' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const compactions = ofType(events, 'context.compacted');
  assert.ok(compactions.length >= 2, `应发生多次压缩，实际 ${compactions.length}`);
  assert.ok(compactions.length <= 8, '链深合计 ≤ 8');
  assert.ok(compactions.filter((c) => c.data.method === 'model').length <= 4, 'method:"model" 事件 ≤ maxPerRun');
  assert.ok(compactions.filter((c) => c.data.method === 'deterministic').length <= 4);
  for (let i = 0; i < compactions.length; i += 1) {
    const c = compactions[i].data;
    assert.ok(Number.isInteger(c.tokensBefore) && Number.isInteger(c.tokensAfter));
    if (i === 0) {
      assert.equal(c.previousCompactionSeq, null);
      assert.equal(c.previousCompactionId, null);
      assert.equal(c.chainDepth, 1);
      assert.equal(c.coveredFromSeq, ofType(events, 'run.started')[0].seq);
    } else {
      assert.equal(c.previousCompactionSeq, compactions[i - 1].seq);
      assert.equal(c.previousCompactionId, compactions[i - 1].id);
      assert.equal(c.chainDepth, compactions[i - 1].data.chainDepth + 1);
      assert.equal(c.coveredFromSeq, compactions[i - 1].data.firstKeptSeq);
    }
    assert.ok(c.tokensAfter < c.tokensBefore + 1);
  }
  // C1：新摘要必须保留上一条摘要的正文（模型摘要由内核补段，确定性摘要内嵌）。
  for (let i = 1; i < compactions.length; i += 1) {
    assert.ok(
      compactions[i].data.summary.includes(compactions[i - 1].data.summary),
      `第 ${i + 1} 条摘要应包含第 ${i} 条摘要`,
    );
  }
  // 最早的关键摘要标记必须一路保留到最终请求的消息里，而不是只断言旧摘要「不重复」。
  const lastMessages = model.calls.at(-1).messages;
  const latestSummary = compactions.at(-1).data.summary;
  assert.ok(lastMessages[0].content.includes(latestSummary));
  const earliestLabel = compactions[0].data.summary.match(/UNIQUE-SUMMARY-\d+/)?.[0];
  assert.ok(earliestLabel, '首条摘要里应有唯一标记');
  assert.ok(compactions.at(-1).data.summary.includes(earliestLabel), '最终摘要应仍含最早的摘要事实');
  assert.ok(lastMessages[0].content.includes(earliestLabel), '最终消息应仍能读到最早的摘要事实');

  // 链等价性：逐条应用压缩与只应用最新一条，投影消息必须 deepEqual。
  const runEvents = events.filter((e) => e.runId === res.runId);
  const latest = compactions.at(-1);
  const trim = Number.isInteger(latest.data.trimPreviewChars) ? latest.data.trimPreviewChars : null;
  const allUnits = buildRunUnits(runEvents, { trimPreviewChars: trim });
  let stepUnits = allUnits;
  for (const c of compactions) stepUnits = stepUnits.filter((u) => u.fromSeq >= c.data.firstKeptSeq);
  const onlyLatestUnits = allUnits.filter((u) => u.fromSeq >= latest.data.firstKeptSeq);
  const messagesStep = renderMessages({ taskText: TASK_TEXT, units: stepUnits, compaction: latest });
  const messagesOnly = renderMessages({ taskText: TASK_TEXT, units: onlyLatestUnits, compaction: latest });
  assert.deepEqual(messagesStep, messagesOnly, '逐条应用与只应用最新摘要应等价');
  const asm = assembleRun(events, { runId: res.runId, sessionId: res.sessionId, config });
  assert.equal(asm.diagnostics.length, 0);
  assert.equal(asm.compactions.length, compactions.length);
  assert.deepEqual(asm.messages, messagesStep);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('重建一致：每轮实际 messages 与「seq 截断后重建」deepEqual', async () => {
  const ws = newWs('rebuild');
  const model = createScriptedModel([...scriptedActions(9, 'r'), { text: '重建完成' }]);
  const summaryModel = createScriptedModel(Array.from({ length: 12 }, () => ({ text: summaryText('重建'), usage: { input: 70, output: 20 } })));
  const config = cfg(ws);
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: '重建一致' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const runs = ofType(events, 'run.started');
  assert.equal(runs.length, 1);
  assert.equal(model.calls.length, 10);
  for (let i = 0; i < model.calls.length; i += 1) {
    const turnStarted = events.find((e) => e.type === 'turn.started' && e.data.turn === i + 1);
    assert.ok(turnStarted, `缺少 turn ${i + 1}`);
    const rebuilt = assembleRunMessages(events.filter((e) => e.seq < turnStarted.seq), {
      runId: res.runId,
      sessionId: res.sessionId,
      config,
    });
    assert.deepEqual(rebuilt, model.calls[i].messages, `turn ${i + 1} 重建消息应一致`);
  }
});

test('摘要调用参数：maxOutputTokens=maxSummaryOutputTokens、tools=[]、usage 入账', async () => {
  const ws = newWs('summary-params');
  const model = createScriptedModel([...scriptedActions(5), { text: '完成' }]);
  const summaryModel = createScriptedModel([
    { text: summaryText('参数'), usage: { input: 111, output: 22 } },
    { text: summaryText('参数2'), usage: { input: 33, output: 11 } },
    { text: summaryText('参数3'), usage: { input: 44, output: 12 } },
    { text: summaryText('参数4'), usage: { input: 55, output: 13 } },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, { compaction: { maxSummaryOutputTokens: 321, maxSummaryChars: 85, keepRecentActions: 1 } }),
    model,
    summaryModel,
    goal: '参数',
  });
  assert.equal(res.status, 'idle');
  assert.ok(summaryModel.calls.length >= 1);
  assert.equal(summaryModel.calls[0].maxOutputTokens, 321);
  assert.deepEqual(summaryModel.calls[0].tools, []);
  assert.ok(summaryModel.calls[0].system.includes('上下文压缩器'));
  const cmp = ofType(eventsOf(ws), 'context.compacted').find((c) => c.data.method === 'model');
  assert.deepEqual(cmp.data.summaryUsage, { input: 111, output: 22 });
  assert.equal(cmp.data.summaryModel, 'scripted');
  assert.equal(typeof cmp.data.summaryCallMs, 'number');
  assert.equal(cmp.data.summaryTruncated, true, '超长摘要应截断并置位');
  assert.equal(cmp.data.summaryChars, 85);
  assert.equal(cmp.data.summary.length, 85);
  // 摘要不占主循环 turns：turn 编号连续
  const turns = ofType(eventsOf(ws), 'turn.started').map((e) => e.data.turn);
  assert.deepEqual(turns, turns.map((_, i) => i + 1));
});

test('摘要预算耗尽：写 budget.exhausted{kind:"summary"}，走确定性摘要且 run 继续', async () => {
  const ws = newWs('summary-budget');
  const model = createScriptedModel([...scriptedActions(8), { text: '预算后完成' }]);
  const summaryModel = createScriptedModel([{ text: summaryText('不应被调用') }]);
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, { model: { contextWindow: 4600 }, compaction: { maxSummaryTokensPerRun: 1, keepRecentActions: 1 } }),
    model,
    summaryModel,
    goal: '摘要预算',
  });
  assert.equal(res.status, 'idle', '摘要预算耗尽不结束 run');
  assert.equal(res.finalText, '预算后完成');
  assert.equal(summaryModel.calls.length, 0, '预算耗尽后不再调用摘要模型');
  const events = eventsOf(ws);
  const budgets = ofType(events, 'budget.exhausted');
  assert.equal(budgets.length, 1);
  assert.equal(budgets[0].data.kind, 'summary');
  assert.equal(budgets[0].data.limit, 1);
  const cmp = ofType(events, 'context.compacted')[0];
  assert.equal(cmp.data.method, 'deterministic');
  assert.equal(cmp.data.failureKind, 'cost_cap');
  assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'idle');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('主模型上下文超长：写 model.call.failed、强制确定性压缩、只重试一次', async () => {
  const ws = newWs('overflow');
  const model = createScriptedModel([
    ...scriptedActions(3, 'p'),
    () => {
      const err = new ModelCallError('This model maximum context length is 8192 tokens', { kind: 'http', httpStatus: 400 });
      err.kind = 'context_length';
      throw err;
    },
    ...scriptedActions(2, 'o'),
    { text: '重试后完成' },
  ]);
  const summaryModel = createScriptedModel(Array.from({ length: 4 }, () => ({ text: summaryText('溢出') })));
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, { model: { maxOutputTokens: 256, contextWindow: 8000 } }),
    model,
    summaryModel,
    goal: '溢出重试',
  });
  assert.equal(res.status, 'idle');
  assert.equal(res.finalText, '重试后完成');
  const events = eventsOf(ws);
  const failed = ofType(events, 'model.call.failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.errorKind, 'context');
  const cmps = ofType(events, 'context.compacted');
  assert.ok(cmps.length >= 1, '应强制压缩');
  assert.equal(cmps[0].data.trigger, 'context_overflow');
  assert.equal(cmps[0].data.method, 'deterministic');
  assert.equal(ofType(events, 'turn.started').length, 6, '重试不新增 turn');
  assert.equal(model.calls.length, 7, '3 次正常 + 1 次失败 + 重试 + 2 次正常 = 7');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('压缩关闭且超窗：不压缩，run.ended failed/context_window_exceeded', async () => {
  const ws = newWs('disabled');
  const model = createScriptedModel([{ text: '不应完成' }]);
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, { model: { maxOutputTokens: 3000, contextWindow: 4096 }, compaction: { enabled: false, reserveTokens: 64 } }),
    model,
    goal: '关闭压缩',
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'context_window_exceeded');
  const events = eventsOf(ws);
  assert.equal(ofType(events, 'context.compacted').length, 0);
  assert.equal(ofType(events, 'turn.started').length, 0);
  assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'failed');
});

test('配置校验：contextWindow/thresholdRatio/summaryModel 非法时报中文错误', () => {
  assert.throws(() => normalizeConfig({ model: { contextWindow: 1024 } }), /contextWindow/);
  assert.throws(() => normalizeConfig({ compaction: { thresholdRatio: 0.2 } }), /thresholdRatio/);
  assert.throws(() => normalizeConfig({ compaction: { summaryModel: '' } }), /summaryModel/);
  assert.throws(() => normalizeConfig({ compaction: { enabled: 'yes' } }), /enabled/);
  const ok = normalizeConfig({});
  assert.equal(ok.model.contextWindow, 1_000_000);
  assert.equal(ok.model.maxOutputTokens, 64000);
  assert.equal(ok.model.capability, 'unknown');
  assert.equal(ok.compaction.thresholdRatio, 0.7);
  assert.equal(ok.compaction.keepRecentActions, 6);
  assert.equal(ok.compaction.summaryModel, null);
});

test('validateCompactionChain：summarySha256/覆盖连续/切点/firstKeptId/链深上限，篡改摘要拒绝应用', () => {
  const run = syntheticRun(12);
  const boundary = (turn) => run.find((e) => e.type === 'model.response' && e.data.turn === turn);
  let seq = run.at(-1).seq + 1;
  const mk = (data, id) => ({
    seq: seq++,
    id: id ?? `evt-cmp-${seq}`,
    runId: 'run-1',
    type: 'context.compacted',
    data: { version: 1, previousCompactionSeq: null, previousCompactionId: null, chainDepth: 1, keepRecentActions: 2, ...data },
  });
  const withSha = (summary, extra) => ({ ...extra, summary, summarySha256: summarySha256(summary) });

  // 非法切点：诊断应先命中 firstKeptSeq/摘要哈希校验顺序中的可读原因。
  const badSeq = mk(
    withSha('s', {
      firstKeptSeq: 9999,
      firstKeptId: 'evt-nope',
      coveredFromSeq: 0,
      coveredToSeq: 9998,
    }),
  );
  const badSeqRes = validateCompactionChain([...run, badSeq]);
  assert.equal(badSeqRes.valid.length, 0);
  assert.ok(badSeqRes.diagnostics.some((d) => d.includes('不是本 run 的真实事件')));

  // 合法首条
  const b2 = boundary(2);
  const firstCmp = mk(
    withSha('合法摘要 s', {
      firstKeptSeq: b2.seq,
      firstKeptId: b2.id,
      coveredFromSeq: 0,
      coveredToSeq: b2.seq - 1,
    }),
  );
  assert.equal(validateCompactionChain([...run, firstCmp]).valid.length, 1);

  // summarySha256 篡改（填错哈希）→ 拒绝
  const tampered = {
    ...firstCmp,
    seq: run.at(-1).seq + 20,
    data: { ...firstCmp.data, summarySha256: `sha256:${'f'.repeat(64)}` },
  };
  const tamperedRes = validateCompactionChain([...run, tampered]);
  assert.equal(tamperedRes.valid.length, 0);
  assert.ok(tamperedRes.diagnostics.some((d) => d.includes('summarySha256')));

  // coveredFromSeq 出现缺口 → 拒绝第二条及其后的链
  const b3 = boundary(3);
  const gap = {
    ...mk(
      withSha('合法摘要 2', {
        firstKeptSeq: b3.seq,
        firstKeptId: b3.id,
        coveredFromSeq: b2.seq + 1,
        coveredToSeq: b3.seq - 1,
      }),
    ),
    data: {
      ...withSha('合法摘要 2', {
        firstKeptSeq: b3.seq,
        firstKeptId: b3.id,
        coveredFromSeq: b2.seq + 1,
        coveredToSeq: b3.seq - 1,
      }),
      previousCompactionSeq: firstCmp.seq,
      previousCompactionId: firstCmp.id,
      chainDepth: 2,
    },
  };
  const gapRes = validateCompactionChain([...run, firstCmp, gap]);
  assert.equal(gapRes.valid.length, 1);
  assert.ok(gapRes.diagnostics.some((d) => d.includes('coveredFromSeq')));

  // previousCompactionSeq 不连续
  const broken = {
    ...gap,
    id: 'evt-cmp-broken',
    data: { ...gap.data, previousCompactionSeq: 999 },
  };
  const res2 = validateCompactionChain([...run, firstCmp, broken]);
  assert.equal(res2.valid.length, 1);
  assert.ok(res2.diagnostics.some((d) => d.includes('previousCompactionSeq')));

  // firstKeptId 与 firstKeptSeq 对应事件不一致
  const wrongId = mk(
    withSha('合法摘要 id', {
      firstKeptSeq: b2.seq,
      firstKeptId: 'evt-wrong',
      coveredFromSeq: 0,
      coveredToSeq: b2.seq - 1,
    }),
  );
  const wrongIdRes = validateCompactionChain([...run, wrongId]);
  assert.equal(wrongIdRes.valid.length, 0);
  assert.ok(wrongIdRes.diagnostics.some((d) => d.includes('firstKeptId')));

  // 链深上限 8：第 9 条必须被拒绝
  const chainEvents = [...run];
  let prev = null;
  for (let i = 1; i <= 9; i += 1) {
    const b = boundary(i + 1);
    const summary = `链摘要 ${i}`;
    const c = mk({
      summary,
      summarySha256: summarySha256(summary),
      firstKeptSeq: b.seq,
      firstKeptId: b.id,
      coveredFromSeq: prev ? prev.data.firstKeptSeq : 0,
      coveredToSeq: b.seq - 1,
      previousCompactionSeq: prev ? prev.seq : null,
      previousCompactionId: prev ? prev.id : null,
      chainDepth: i,
    });
    chainEvents.push(c);
    prev = c;
  }
  const chainRes = validateCompactionChain(chainEvents);
  assert.equal(chainRes.valid.length, 8, '链深 > 8 的第 9 条必须被拒绝');
  assert.ok(chainRes.diagnostics.some((d) => d.includes('chainDepth')));
  assert.equal(chainRes.valid.at(-1).data.chainDepth, 8);
});

test('status 投影：collectStatus 能读到 context.compacted 的次数与 tokens', async () => {
  const ws = newWs('status');
  const model = createScriptedModel([...scriptedActions(4, 's'), { text: '完成' }]);
  const summaryModel = createScriptedModel(Array.from({ length: 6 }, () => ({ text: summaryText('状态'), usage: { input: 50, output: 10 } })));
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, { compaction: { keepRecentActions: 1 } }),
    model,
    summaryModel,
    goal: '状态投影',
  });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const st = collectStatus(events);
  const cmp = ofType(events, 'context.compacted');
  assert.ok(cmp.length >= 1);
  assert.equal(st.compactions.length, cmp.length);
  assert.equal(st.compactions.at(-1).method, cmp.at(-1).data.method);
  assert.equal(st.compactions.at(-1).tokensBefore, cmp.at(-1).data.tokensBefore);
  assert.equal(st.compactions.at(-1).tokensAfter, cmp.at(-1).data.tokensAfter);
  assert.ok(st.compactions.at(-1).seq > 0);
  // verify 仍通过：context.compacted 是普通账本事件，不改信封/哈希规则
  assert.equal((await verifyLedger(ws)).ok, true);
});

// ---------------------------------------------------------------------------
// M0.5 评审返修专项：C1/M1/M2/M3/M4/M5/M6/M7/M8 与 M1a 事件形状
// ---------------------------------------------------------------------------

test('M3：默认 keep=6 且摘要模型健康，L2 切点不前进时本轮跳过，不静默产出 failureKind=null 的确定性摘要', async () => {
  const ws = newWs('skip-no-new-actions');
  const overrides = {
    model: { maxOutputTokens: 256, contextWindow: 5600 },
    compaction: { keepRecentActions: 6, reserveTokens: 128, maxPerRun: 4, maxDeterministicPerRun: 4 },
  };
  // turn1 8 个 bash → turn2 1 个 bash：L1(keep6) 与 L2(keep2) 都切在 turn1 的 model.response（同一 turn），
  // 只有 L3(keep1) 会前进到 turn2。修复前这里会偷偷写一条 keep=1、failureKind=null 的确定性摘要。
  const model = createScriptedModel([
    { toolCalls: Array.from({ length: 8 }, (_, i) => bashCall(`m3a${i}`, 'true')) },
    { toolCalls: [bashCall('m3b0', 'true')] },
    { text: '跳过后正常完成' },
  ]);
  const summaryModel = createScriptedModel(summaryResponses(6, 'UNIQ-M3-'));
  const res = await runAgent({ workspace: ws, config: cfg(ws, overrides), model, summaryModel, goal: '切点不前进' });
  assert.equal(res.status, 'idle');
  assert.equal(res.finalText, '跳过后正常完成');
  const events = eventsOf(ws);
  const comps = ofType(events, 'context.compacted');
  assert.equal(comps.length, 1, '切点不前进的 L2 应跳过，不产生额外确定性摘要');
  assert.equal(summaryModel.calls.length, 1, '摘要模型健康时只应调用一次');
  const cmp = comps[0];
  assert.equal(cmp.data.method, 'model');
  assert.equal(cmp.data.failureKind, null);
  assert.equal(cmp.data.keepRecentActions, 6);
  assert.ok(!comps.some((c) => c.data.method === 'deterministic'), '不应无故出现确定性摘要');
  // 跳过压缩后 run 仍继续执行/结束
  assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'idle');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('C1/M2：默认 keep=6 + 每 turn 多 bash 连续压缩，最早摘要事实仍在最终消息；摘要输入与链深受限', async () => {
  const ws = newWs('default-keep6-chain');
  const overrides = {
    model: { maxOutputTokens: 256, contextWindow: 5600 },
    compaction: {
      keepRecentActions: 6,
      reserveTokens: 128,
      maxPerRun: 4,
      maxDeterministicPerRun: 4,
      maxSummaryTokensPerRun: 100000,
      maxSummaryInputTokens: 1000,
    },
  };
  const model = createScriptedModel([...scriptedBatchedActions(8, 2, 'd'), { text: '默认保留窗口完成' }]);
  const summaryModel = createScriptedModel(summaryResponses(12, 'UNIQ-DEFAULT-'));
  const config = cfg(ws, overrides);
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: '默认保留窗口' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const comps = ofType(events, 'context.compacted');
  assert.ok(comps.length >= 2, '应发生多次压缩');
  assert.equal(comps[0].data.method, 'model');
  assert.equal(comps[0].data.keepRecentActions, 6, 'L1 应保持默认保留窗口 6');
  assert.equal(comps[0].data.failureKind, null);
  // 确定性摘要只能由明确原因触发（模型次数上限、硬上限、成本等），不能 failureKind=null。
  for (const c of comps.filter((x) => x.data.method === 'deterministic')) {
    assert.ok(c.data.failureKind, `确定性摘要必须有 failureKind（seq=${c.seq}）`);
    assert.ok(c.data.reason?.includes('failureKind='), '确定性摘要应写明原因');
  }
  assert.ok(comps.filter((c) => c.data.method === 'model').length <= 4);
  // 摘要模型调用次数不超过 maxPerRun，且每次 prompt（system+user）的 token 估算不超 maxSummaryInputTokens。
  assert.ok(summaryModel.calls.length <= 4);
  for (const call of summaryModel.calls) {
    const tokens = estTokens(call.system) + call.messages.reduce((n, m) => n + estTokens(m.content), 0);
    assert.ok(tokens <= 1000, `摘要 prompt 估算 ${tokens} 超过 maxSummaryInputTokens=1000`);
  }
  // 最早的一条摘要事实必须仍在最终请求的消息和最终摘要里。
  const earliest = comps[0].data.summary.match(/UNIQ-DEFAULT-\d+/)?.[0];
  assert.ok(earliest, '首条摘要应有唯一标记');
  assert.ok(comps.at(-1).data.summary.includes(earliest), '最终摘要应保留最早摘要事实');
  assert.ok(model.calls.at(-1).messages[0].content.includes(earliest), '最终消息应保留最早摘要事实');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('L2：模型摘要保留窗口降到 2，previousCompactionId/coveredFromSeq 连续且保留两段摘要文本', async () => {
  const ws = newWs('l2');
  // cw=7000 + 每个动作约 800 字节输出：L1(keep6) 后仍超阈值但未到硬上限 → L2(keep2)。
  const config = cfg(ws, {
    model: { maxOutputTokens: 64, contextWindow: 5600 },
    compaction: { keepRecentActions: 6, reserveTokens: 64, thresholdRatio: 0.7 },
  });
  const actions = Array.from({ length: 7 }, (_, i) => ({
    toolCalls: [bashCall(`l2c${i}`, `printf 'x%.0s' {1..800}`)],
  }));
  const model = createScriptedModel([...actions, { text: 'L2完成' }]);
  const summaryModel = createScriptedModel(summaryResponses(8, 'UNIQ-L2-'));
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: 'L2 保留窗口' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const comps = ofType(events, 'context.compacted');
  const l1 = comps.find((c) => c.data.method === 'model' && c.data.keepRecentActions === 6);
  const l2 = comps.find((c) => c.data.method === 'model' && c.data.keepRecentActions === 2);
  assert.ok(l1, '应有 L1 模型摘要 keep=6');
  assert.ok(l2, '应有 L2 模型摘要 keep=2');
  assert.equal(l2.data.trigger, 'threshold');
  assert.equal(l2.data.failureKind, null);
  assert.equal(l2.data.previousCompactionSeq, l1.seq);
  assert.equal(l2.data.previousCompactionId, l1.id);
  assert.equal(l2.data.coveredFromSeq, l1.data.firstKeptSeq);
  assert.equal(l2.data.coveredToSeq, l2.data.firstKeptSeq - 1);
  assert.equal(l2.data.chainDepth, l1.data.chainDepth + 1);
  // 链式内容：第二条摘要包含第一条摘要。
  assert.ok(l2.data.summary.includes(l1.data.summary));
  const finalContent = model.calls.at(-1).messages[0].content;
  assert.ok(finalContent.includes(l1.data.summary) && finalContent.includes(l2.data.summary));
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('L4：keep=0 的 firstKeptSeq/firstKeptId 语义正确，预览裁剪保留 blob 路径/sha256/bytes 与截断说明', async () => {
  const ws = newWs('l4');
  const config = cfg(ws, {
    // 全模型暴露 read_image schema 后每轮工具定义略增；抬高窗口让本用例仍覆盖 L3→L4 的层级序列。
    model: { maxOutputTokens: 1024, contextWindow: 4300 },
    compaction: { keepRecentActions: 6, reserveTokens: 64, thresholdRatio: 0.3, trimPreviewChars: 512 },
  });
  const actions = Array.from({ length: 3 }, (_, i) => ({
    toolCalls: [bashCall(`l4c${i}`, `printf 'x%.0s' {1..8000}`)],
  }));
  const model = createScriptedModel([...actions, { text: 'L4完成' }]);
  const summaryModel = createScriptedModel(summaryResponses(8, 'UNIQ-L4-'));
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: 'L4 裁剪' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const comps = ofType(events, 'context.compacted');
  const l4 = comps.find((c) => c.data.keepRecentActions === 0);
  assert.ok(l4, '应触发 L4（keep=0）');
  assert.equal(l4.data.method, 'deterministic');
  assert.equal(l4.data.trimPreviewChars, 512);
  assert.ok(l4.data.failureKind, 'L4 也必须带明确 failureKind');
  // keep=0：边界是本压缩事件自身（真实事件），firstKeptId 与事件 id 对应，coveredToSeq = firstKeptSeq-1。
  assert.equal(l4.data.firstKeptSeq, l4.seq);
  assert.equal(l4.data.firstKeptId, l4.id);
  assert.equal(l4.data.coveredToSeq, l4.seq - 1);
  const prev = comps[comps.indexOf(l4) - 1];
  assert.ok(prev, 'L4 之前应有 L3');
  assert.equal(l4.data.coveredFromSeq, prev.data.firstKeptSeq);
  // 链校验通过、重建保留 trimPreviewChars。
  const asm = assembleRun(events, { runId: res.runId, sessionId: res.sessionId, config });
  assert.equal(asm.diagnostics.length, 0);
  assert.equal(asm.compactions.length, comps.length);
  assert.equal(asm.trimPreviewChars, 512);
  // 压缩之后的工具消息按 trimPreviewChars 重渲染，但 blob 地址与 sha256/bytes 仍在。
  const toolMsgs = model.calls.at(-1).messages.filter((m) => m.role === 'tool');
  const trimmed = toolMsgs.filter((m) => m.content.includes('…[preview trimmed by compaction]'));
  assert.ok(trimmed.length >= 1, '保留窗口内的 tool 消息应带裁剪标记');
  const content = trimmed.at(-1).content;
  assert.ok(content.includes('blob=.rsi/blobs/'), '裁剪后仍保留 blob 路径');
  assert.match(content, /sha256=sha256:[0-9a-f]{64}/);
  assert.match(content, /bytes=\d+/);
  assert.ok(content.includes('preview trimmed by compaction：原始'), '应保留截断信息');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('M4：压缩后下一次请求的 system 是压缩后账本头（每轮从账本重建，非旧视图）', async () => {
  const ws = newWs('system-head');
  const config = cfg(ws, { model: { contextWindow: 5000 }, compaction: { keepRecentActions: 2 } });
  const model = createScriptedModel([...scriptedActions(9, 'sys'), { text: '头部重建' }]);
  const summaryModel = createScriptedModel(summaryResponses(12, 'UNIQ-SYS-', { input: 70, output: 20 }));
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: '系统消息账本头' });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  const comps = ofType(events, 'context.compacted');
  assert.ok(comps.length >= 1);
  for (let i = 0; i < model.calls.length; i += 1) {
    const ts = events.find((e) => e.type === 'turn.started' && e.data.turn === i + 1);
    assert.ok(ts, `缺少 turn ${i + 1}`);
    const head = events.filter((e) => e.seq < ts.seq).at(-1);
    const expected = `账本头: seq=${head.seq}, hash=${head.hash}`;
    assert.ok(model.calls[i].system.includes(expected), `turn ${i + 1} 的 system 应含压缩后的当前账本头 ${expected}`);
    if (head.type === 'context.compacted') {
      assert.equal(
        ts.data.approxInputTokens,
        head.data.tokensAfter,
        `turn ${i + 1} 的 approxInputTokens 应使用压缩后的 system/messages 估算`,
      );
    }
  }
  // 压缩事件确实发生过：存在某次请求的 system 账本头 seq >= 某条 context.compacted 的 seq。
  assert.ok(
    comps.some((c) => events.some((e) => e.type === 'turn.started' && e.seq > c.seq)),
    '压缩后应有下一次请求',
  );
  const afterCmpCall = model.calls.find((_, i) => {
    const ts = events.find((e) => e.type === 'turn.started' && e.data.turn === i + 1);
    return ts && comps.some((c) => c.seq < ts.seq);
  });
  assert.ok(afterCmpCall, '压缩后至少有一次实际请求');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('M2：buildSummaryPrompt 对整条 prompt（digest+previousSummary+约束+goal+模板）按 token 预算裁剪，断言不超限', () => {
  const constraints = Array.from({ length: 12 }, (_, i) => ({ text: `约束${i}：${'不要做危险操作 '.repeat(30)}` }));
  const bigGoal = '目标：' + '验证目录结构与文件内容 '.repeat(120);
  const previousSummary = '上一次摘要：' + '旧动作 act-1 outcome=completed；'.repeat(160);
  const digest = Array.from({ length: 40 }, (_, i) => `- 动作 act-${i} 命令 ${'x'.repeat(80)} outcome=completed verdict=met`).join('\n');
  for (const budget of [2500, 800, 300, 120]) {
    const config = { compaction: { maxSummaryInputTokens: budget, maxSummaryChars: 8000, maxSummaryOutputTokens: 100 } };
    const prompt = buildSummaryPrompt({
      goal: bigGoal,
      constraints,
      previousSummary,
      digest,
      fromSeq: 1,
      toSeq: 99,
      config,
    });
    const tokens = estTokens(prompt.system) + prompt.messages.reduce((n, m) => n + estTokens(m.content), 0);
    assert.ok(tokens <= budget, `预算 ${budget}：实际 prompt 估算 ${tokens}`);
    assert.equal(prompt.maxOutputTokens, 100);
    if (budget >= 800) {
      assert.ok(prompt.messages[0].content.includes('# 任务目标'));
      assert.ok(prompt.messages[0].content.includes('# 人类约束（逐字保留）'));
      assert.ok(prompt.messages[0].content.includes('# 上一次摘要（可能为空）'));
      assert.ok(prompt.messages[0].content.includes('# 待压缩事件'));
    }
  }
  // previousSummary 在中等预算下应被保留（优先于旧 digest 块）。
  const mid = buildSummaryPrompt({
    goal: '小目标',
    constraints: [],
    previousSummary: 'UNIQUE-PREV-SUMMARY '.repeat(30),
    digest,
    fromSeq: 1,
    toSeq: 99,
    config: { compaction: { maxSummaryInputTokens: 1500, maxSummaryChars: 8000, maxSummaryOutputTokens: 100 } },
  });
  assert.ok(mid.messages[0].content.includes('UNIQUE-PREV-SUMMARY'), '预算裁剪不应先丢 previousSummary');
  // carryPreviousSummary：模型摘要漏写上一条时由内核补段；超长时 previous 优先保留。
  const carried = carryPreviousSummary({ summary: '新摘要正文', previousSummary: '旧摘要关键事实', maxSummaryChars: 500 });
  assert.ok(carried.text.includes('旧摘要关键事实'));
  assert.ok(carried.text.includes('新摘要正文'));
  const tight = carryPreviousSummary({ summary: '新'.repeat(400), previousSummary: '旧'.repeat(400), maxSummaryChars: 200 });
  assert.ok(tight.text.length <= 200);
  assert.ok(tight.text.includes('旧旧'));
  assert.equal(tight.truncated, true);
});

test('M1：摘要超时/空/过短都写 model.call.failed{summary}（含 usage）、计成本、失败当轮不重试，run 继续', async () => {
  const waitForAbort = (signal) =>
    new Promise((_, reject) => {
      const err = Object.assign(new Error('aborted'), { name: 'AbortError' });
      if (signal.aborted) return reject(err);
      signal.addEventListener('abort', () => reject(err), { once: true });
    });
  const cases = [
    {
      name: 'timeout',
      fail: 'idle_timeout',
      make: () => () => {
        throw new ModelCallError('摘要流空闲超时', { kind: 'idle_timeout', retryable: true });
      },
    },
    { name: 'empty', fail: 'empty', make: () => () => ({ text: '   \n ', usage: { input: 120, output: 5 } }) },
    { name: 'too_short', fail: 'too_short', make: () => () => ({ text: '太短', usage: { input: 130, output: 10 } }) },
  ];
  for (const c of cases) {
    const ws = newWs(`summary-fail-${c.name}`);
    const config = cfg(ws, {
      model: { contextWindow: 4600 },
      compaction: { keepRecentActions: 1, maxPerRun: 1 },
    });
    const model = createScriptedModel([...scriptedActions(8, `f${c.name}`), { text: `完成-${c.name}` }]);
    const summaryModel = createScriptedModel(Array.from({ length: 8 }, () => c.make()));
    const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: `摘要失败-${c.name}` });
    assert.equal(res.status, 'idle', `${c.name}: run 不应因摘要失败结束（status=${res.status}, reason=${res.reason}）`);
    assert.equal(res.finalText, `完成-${c.name}`);
    const events = eventsOf(ws);
    const comps = ofType(events, 'context.compacted');
    assert.ok(comps.length >= 1);
    const first = comps[0];
    assert.equal(first.data.method, 'deterministic', `${c.name}: 应走确定性兜底`);
    assert.equal(first.data.failureKind, c.fail, `${c.name}: failureKind`);
    assert.equal(first.data.summaryModel, null);
    assert.equal(first.data.summaryUsage, null);
    const failed = ofType(events, 'model.call.failed').filter((e) => e.data.purpose === 'summary');
    assert.ok(failed.length >= 1, `${c.name}: 应写 model.call.failed{purpose:"summary"}`);
    // 同一轮只失败一次，不在当轮重试摘要模型；失败尝试也记录 usage（无实际 usage 时按保守估算）。
    const failedBeforeFirst = failed.filter((e) => e.seq < first.seq);
    assert.equal(failedBeforeFirst.length, 1, `${c.name}: 当轮只能有一次摘要失败`);
    const usage = failedBeforeFirst[0].data.summaryUsage;
    assert.ok(usage && Number.isInteger(usage.input) && Number.isInteger(usage.output), `${c.name}: 失败尝试应记录 summaryUsage`);
    assert.ok(usage.input + usage.output > 0, `${c.name}: 失败成本应为正`);
    assert.equal(typeof failedBeforeFirst[0].data.summaryCallMs, 'number');
    if (c.name === 'timeout') assert.equal(failedBeforeFirst[0].data.errorKind, 'idle_timeout');
    if (c.name === 'empty') assert.equal(failedBeforeFirst[0].data.errorKind, 'empty');
    if (c.name === 'too_short') assert.equal(failedBeforeFirst[0].data.errorKind, 'too_short');
    assert.ok(events.some((e) => e.type === 'action.executed' && e.seq > first.seq), `${c.name}: 压缩后仍继续动作`);
    assert.equal((await verifyLedger(ws)).ok, true);
  }
});

test('M1：run 取消打断摘要调用时不写 context.compacted，run.ended 为 cancelled', async () => {
  const ws = newWs('summary-cancel');
  const config = cfg(ws, { compaction: { keepRecentActions: 1 } });
  const ac = new AbortController();
  const model = createScriptedModel([...scriptedActions(5, 'cx'), { text: '不应完成' }]);
  const summaryModel = createScriptedModel([
    async () => {
      ac.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  ]);
  const res = await runAgent({
    workspace: ws,
    config,
    model,
    summaryModel,
    goal: '取消摘要',
    signal: ac.signal,
  });
  assert.equal(res.status, 'cancelled');
  const events = eventsOf(ws);
  assert.equal(ofType(events, 'context.compacted').length, 0);
  assert.ok(summaryModel.calls.length >= 1);
  assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'cancelled');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('M1：失败摘要尝试计入 maxPerRun（失败不无限重试）且记录实际 usage', async () => {
  const ws = newWs('fail-maxperrun');
  const config = cfg(ws, {
    // 摘要失败后走确定性兜底，链式摘要会随工作区绝对路径长度（digest 里的 cwd）略有增长；
    // 5000 的窗口在 Debian 较长路径下会耗尽确定性次数后触发 L5。留足跨平台余量，但断言不放宽。
    model: { contextWindow: 4600 },
    compaction: { keepRecentActions: 1, maxPerRun: 1, maxSummaryTokensPerRun: 100000 },
  });
  const model = createScriptedModel([...scriptedActions(8, 'fm'), { text: '失败限额完成' }]);
  const fail = () => {
    const err = new ModelCallError('摘要服务失败', { kind: 'http', httpStatus: 500, retryable: true });
    err.usage = { input: 400, output: 100 };
    throw err;
  };
  const summaryModel = createScriptedModel(Array.from({ length: 8 }, () => fail));
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: '失败计入上限' });
  assert.equal(res.status, 'idle', `摘要失败后 run 不应结束（实际 status=${res.status}, reason=${res.reason}）`);
  assert.equal(summaryModel.calls.length, 1, 'maxPerRun=1 时失败尝试也只能调一次摘要模型');
  const events = eventsOf(ws);
  const failed = ofType(events, 'model.call.failed').filter((e) => e.data.purpose === 'summary');
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].data.summaryUsage, { input: 400, output: 100 }, '失败尝试应记录实际 usage');
  const comps = ofType(events, 'context.compacted');
  assert.equal(comps[0].data.failureKind, 'http');
  assert.ok(comps.some((c) => c.data.method === 'deterministic' && c.data.failureKind === 'max_per_run'), '后续应因次数上限走确定性');
  assert.equal(comps.filter((c) => c.data.method === 'model').length, 0);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('M1：成功摘要的实际 usage 超过 maxSummaryTokensPerRun 后不再调用摘要模型，改确定性兜底 cost_cap', async () => {
  const ws = newWs('actual-over-budget');
  const config = cfg(ws, {
    model: { contextWindow: 4096 },
    compaction: { keepRecentActions: 1, maxPerRun: 4, maxSummaryTokensPerRun: 3000 },
  });
  const model = createScriptedModel([...scriptedActions(8, 'ob'), { text: '成本上限完成' }]);
  const summaryModel = createScriptedModel([
    { text: summaryText('UNIQ-OVER-BUDGET'), usage: { input: 2600, output: 600 } },
    ...summaryResponses(8, 'UNIQ-SHOULD-NOT-CALL-'),
  ]);
  const res = await runAgent({ workspace: ws, config, model, summaryModel, goal: '实际 usage 超预算' });
  assert.equal(res.status, 'idle');
  assert.equal(summaryModel.calls.length, 1, '实际 usage 超过上限后不得再调摘要模型');
  const events = eventsOf(ws);
  const comps = ofType(events, 'context.compacted');
  const modelCmp = comps.find((c) => c.data.method === 'model');
  assert.ok(modelCmp, '第一次摘要应成功');
  assert.deepEqual(modelCmp.data.summaryUsage, { input: 2600, output: 600 });
  assert.ok(comps.some((c) => c.data.method === 'deterministic' && c.data.failureKind === 'cost_cap'));
  assert.ok(comps.filter((c) => c.seq > modelCmp.seq).every((c) => c.data.method === 'deterministic'));
  const budgets = ofType(events, 'budget.exhausted').filter((e) => e.data.kind === 'summary');
  assert.ok(budgets.length >= 1);
  assert.ok(budgets[0].data.used >= 3200, `budget.exhausted.used=${budgets[0].data.used} 应反映实际 usage`);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('崩溃恢复/尾修复：压缩事件后留半行，重启补 ledger.repaired，旧 run 退回上一条摘要，新 run 不继承压缩', async () => {
  const ws = newWs('crash-after-compaction');
  const config = cfg(ws, { model: { contextWindow: 4096 }, compaction: { keepRecentActions: 2 } });
  const model = createScriptedModel([...scriptedActions(10, 'cr'), { text: '第一次完成' }]);
  const summaryModel = createScriptedModel(summaryResponses(12, 'UNIQ-CRASH-', { input: 70, output: 20 }));
  const first = await runAgent({ workspace: ws, config, model, summaryModel, goal: '压缩后崩溃' });
  assert.equal(first.status, 'idle');
  const before = eventsOf(ws);
  const compsBefore = ofType(before, 'context.compacted');
  assert.ok(compsBefore.length >= 2, `需要至少两条压缩才能验证退回上一条，实际 ${compsBefore.length}`);
  const dropped = compsBefore.at(-1);
  const ledgerFile = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
  const lines = fs.readFileSync(ledgerFile, 'utf8').split('\n').filter((l) => l.length > 0);
  const idx = lines.findIndex((l) => JSON.parse(l).seq === dropped.seq);
  assert.ok(idx > 0);
  // 模拟压缩事件写入前崩掉：截到上一条完整事件，再追加半行。
  fs.writeFileSync(ledgerFile, `${lines.slice(0, idx).join('\n')}\n{"v":1,"seq":`);

  const model2 = createScriptedModel([{ text: '恢复完成' }]);
  const second = await runAgent({ workspace: ws, config, model: model2, continue: true });
  assert.equal(second.status, 'idle');
  const after = eventsOf(ws);
  assert.ok(ofType(after, 'ledger.repaired').length >= 1, '尾修复应写 ledger.repaired');
  const oldEnd = ofType(after, 'run.ended').filter((e) => e.runId === first.runId);
  assert.equal(oldEnd.length, 1);
  assert.equal(oldEnd[0].data.reason, 'interrupted');
  // 旧 run 重建退回到上一条摘要（drop 掉最后一条后 chain 仍连续）。
  const asmOld = assembleRun(after, { runId: first.runId, sessionId: first.sessionId, config });
  assert.equal(asmOld.diagnostics.length, 0);
  assert.equal(asmOld.compactions.length, compsBefore.length - 1);
  assert.equal(asmOld.compactions.at(-1).seq, compsBefore.at(-2).seq);
  // 新 run 不继承旧 run 的压缩与对话。
  const asmNew = assembleRun(after, { runId: second.runId, sessionId: second.sessionId, config });
  assert.equal(asmNew.compactions.length, 0);
  // 新 run 只有任务消息 + 自己的最终 assistant 消息，没有旧 run 的 tool/摘要历史。
  assert.deepEqual(asmNew.messages, [
    { role: 'user', content: TASK_TEXT },
    { role: 'assistant', content: '恢复完成' },
  ]);
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('M1a 事件形状：claim.cites 两种形状、intent.state 的 to、tool.lifecycle retired 不显示为生效、摘要不抛异常', () => {
  const runId = 'run-m1a';
  const sid = 'ses-m1a';
  const events = [
    { seq: 0, id: 'e0', sessionId: sid, runId: null, type: 'session.started', data: { goal: 'M1a 形状' } },
    { seq: 1, id: 'e1', sessionId: sid, runId, type: 'run.started', data: { goal: 'M1a 形状' } },
    { seq: 2, id: 'e2', sessionId: sid, runId, type: 'turn.started', data: { turn: 1 } },
    { seq: 3, id: 'e3', sessionId: sid, runId, type: 'model.response', data: { turn: 1, text: '', toolCalls: [{ callId: 'c0', name: 'bash', arguments: { command: 'true' } }] } },
    { seq: 4, id: 'e4', sessionId: sid, runId, type: 'action.registered', data: { actionId: 'act-1', turn: 1, callId: 'c0', args: { command: 'true' } } },
    { seq: 5, id: 'e5', sessionId: sid, runId, type: 'action.executed', data: { actionId: 'act-1', outcome: 'completed', exitCode: 0, durationMs: 1, evidenceIds: ['ev-1'], preview: { stdoutHead: 'ok' } } },
    { seq: 6, id: 'e6', sessionId: sid, runId, type: 'expectation.evaluated', data: { actionId: 'act-1', verdict: 'met', matched: [], unmatched: [] } },
    { seq: 7, id: 'e7', sessionId: sid, runId, type: 'claim.recorded', data: { claimId: 'clm-1', text: '对象 cites 的 claim', cites: { actions: ['act-1'], evidence: ['ev-1'] } } },
    { seq: 8, id: 'e8', sessionId: sid, runId, type: 'claim.recorded', data: { claimId: 'clm-2', text: '数组 cites 的 claim', cites: ['act-1', 'ev-1'] } },
    { seq: 9, id: 'e9', sessionId: sid, runId, type: 'intent.created', data: { intentId: 'int-1', title: '保持开放', state: 'open', expectedObservation: '看 src/' } },
    { seq: 10, id: 'e10', sessionId: sid, runId, type: 'intent.state', data: { intentId: 'int-1', from: 'open', to: 'satisfied' } },
    { seq: 11, id: 'e11', sessionId: sid, runId, type: 'intent.created', data: { intentId: 'int-2', title: '另一个意图', state: 'open' } },
    { seq: 12, id: 'e12', sessionId: sid, runId, type: 'intent.state', data: { intentId: 'int-2', from: 'open', to: 'exhausted' } },
    { seq: 13, id: 'e13', sessionId: sid, runId, type: 'intent.created', data: { intentId: 'int-3', title: '仍在进行', state: 'open' } },
    { seq: 14, id: 'e14', sessionId: sid, runId, type: 'tool.lifecycle', data: { tool: 't-trial', version: '1.0.0', from: 'candidate', to: 'trial' } },
    { seq: 15, id: 'e15', sessionId: sid, runId, type: 'tool.lifecycle', data: { tool: 't-retired', version: '1.0.0', from: 'stable', to: 'stable' } },
    { seq: 16, id: 'e16', sessionId: sid, runId, type: 'tool.lifecycle', data: { tool: 't-retired', version: '1.0.0', from: 'stable', to: 'retired' } },
    { seq: 17, id: 'e17', sessionId: sid, runId, type: 'tool.registry.swapped', data: { registryRevision: 1, entries: { 't-swapped': { version: '2.0.0', state: 'stable' }, 't-gone': { version: '1.0.0', state: 'retired' } } } },
  ];
  const facts = projectHardFacts(events, { sessionId: sid, runId });
  // registry.swapped 之后以 entries 为权威快照：t-trial 不在新注册表里，t-gone 是 retired，都不生效。
  assert.deepEqual(facts.tools.map((t) => t.name).sort(), ['t-swapped']);
  const beforeSwap = projectHardFacts(events.filter((e) => e.seq <= 16), { sessionId: sid, runId });
  assert.deepEqual(beforeSwap.tools.map((t) => t.name).sort(), ['t-trial'], 'retired 工具不得显示为生效');
  assert.deepEqual(facts.openIntents.map((i) => i.intentId), ['int-3'], 'intent.state 的 to 终态应关闭 intent');
  assert.equal(facts.openIntents[0].title, '仍在进行');
  // 不应抛异常；cites 两种形状都能展示；intent.state 显示 to；摘要含前一条摘要与 goal。
  const digest = buildDigest({ events, fromSeq: 0, toSeq: 17, config: planConfig, hardFacts: facts });
  assert.ok(digest.includes('claim clm-1'));
  assert.ok(digest.includes('actions=act-1'));
  assert.ok(digest.includes('evidence=ev-1'));
  assert.ok(digest.includes('claim clm-2'));
  assert.ok(digest.includes('state=satisfied'));
  assert.ok(digest.includes('state=exhausted'));
  const det = deterministicDigest({
    events,
    fromSeq: 0,
    toSeq: 17,
    config: planConfig,
    hardFacts: facts,
    previousSummary: 'PREVIOUS-M1A-FACT',
  });
  assert.ok(det.includes('PREVIOUS-M1A-FACT'));
  const asm = assembleRun(events, { runId, sessionId: sid, config: planConfig });
  assert.ok(Array.isArray(asm.messages));
});

test('M7：长/多行人类约束在系统消息中逐字原文保留（不折空白、不截 1000 字）', async () => {
  const ws = newWs('long-constraint');
  const longConstraint = `第一条：不要联网\n第二条：${'禁止修改工作区之外的文件。'.repeat(120)}\n第三条：保留这一行`;
  const config = cfg(ws, {
    // M1b：系统 section 重构后约束只在 constraints 段保留一份（不再重复进 hints 段），
    // 调小窗口让本用例仍能触发压缩并验证约束逐字保留。
    model: { contextWindow: 6800 },
    compaction: { keepRecentActions: 1 },
  });
  const model = createScriptedModel([...scriptedActions(6, 'lcon'), { text: '约束完成' }]);
  const summaryModel = createScriptedModel(summaryResponses(8, 'UNIQ-LCON-'));
  const res = await runAgent({
    workspace: ws,
    config,
    model,
    summaryModel,
    goal: '长约束',
    hints: [{ kind: 'constraint', text: longConstraint, persistence: 'workspace' }],
  });
  assert.equal(res.status, 'idle');
  const events = eventsOf(ws);
  assert.ok(ofType(events, 'context.compacted').length >= 1);
  const sys = model.calls.at(-1).system;
  assert.ok(sys.includes(longConstraint), '系统消息必须逐字包含完整约束（含换行）');
  assert.ok(sys.includes(`第二条：${'禁止修改工作区之外的文件。'.repeat(120)}`), '约束不得被截断到 1000 字');
  assert.ok(!sys.includes(`${longConstraint.slice(0, 1000)}…`), '不应出现 1000 字截断省略号');
  assert.equal((await verifyLedger(ws)).ok, true);
});

test('C4：getCapabilities 接入配置/预算；gpt-4o、未知模型、显式覆盖与摘要模型路径', () => {
  const gptDefault = normalizeConfig({ model: { provider: 'openai-compatible', model: 'gpt-4o' } });
  assert.equal(gptDefault.model.contextWindow, 128000, 'gpt-4o 无显式配置时取能力上下文窗口');
  assert.equal(gptDefault.model.maxOutputTokens, 16384, 'gpt-4o 无显式配置时取能力最大输出');
  assert.equal(gptDefault.model.maxTokens, 16384);
  assert.equal(gptDefault.model.capability, 'known');
  assert.equal(gptDefault.model.source.contextWindow, 'capability');
  assert.equal(gptDefault.model.source.maxOutputTokens, 'capability');
  assert.equal(gptDefault.model.vision, true, '已知视觉模型由能力推断');
  assert.equal(gptDefault.model.reasoning, false);
  assert.equal(gptDefault.model.source.vision, 'capability');

  const unknownDefault = normalizeConfig({ model: { model: 'mystery-model' } });
  assert.equal(unknownDefault.model.contextWindow, 1_000_000, '未知模型默认 1,000,000');
  assert.equal(unknownDefault.model.maxOutputTokens, 64000, '未知模型默认 64,000');
  assert.equal(unknownDefault.model.maxTokens, null);
  assert.equal(unknownDefault.model.capability, 'unknown');
  assert.equal(unknownDefault.model.source.contextWindow, 'default');
  assert.equal(unknownDefault.model.source.maxOutputTokens, 'default');
  assert.equal(unknownDefault.model.vision, false);
  assert.equal(unknownDefault.model.reasoning, false);
  assert.equal(unknownDefault.model.source.vision, 'default');
  assert.ok(unknownDefault.model.warnings.some((w) => w.code === 'capability_unknown'));
  assert.equal(tokenBudget(unknownDefault).usable, 1_000_000 - 64000 - 1024);

  const gpt = normalizeConfig({ model: { provider: 'openai-compatible', model: 'gpt-4o', maxOutputTokens: 256 } });
  assert.equal(gpt.model.contextWindow, 128000, 'gpt-4o 应取能力元数据上下文窗口');
  assert.equal(gpt.model.maxTokens, 16384, 'gpt-4o 应取能力元数据输出上限');
  assert.equal(gpt.model.anthropicVersion, '2023-06-01', 'anthropicVersion 默认值应保留在归一化配置中');
  assert.equal(tokenBudget(gpt).usable, 128000 - 256 - 1024, '预算使用实际下发的 effectiveMaxOutputTokens');

  const unknown = normalizeConfig({ model: { model: 'mystery-model', maxOutputTokens: 256 } });
  assert.equal(unknown.model.contextWindow, 1_000_000, '未知模型回退保守默认 1,000,000');
  assert.equal(unknown.model.maxTokens, null, '未知模型 maxTokens 交回配置（null → maxOutputTokens）');
  assert.equal(unknown.model.maxOutputTokens, 256);
  assert.equal(tokenBudget(unknown).usable, 1_000_000 - 256 - 1024);
  assert.equal(unknown.model.source.maxOutputTokens, 'config');

  const overridden = normalizeConfig({
    model: { model: 'gpt-4o', maxOutputTokens: 256, contextWindow: 5000, maxTokens: 512 },
  });
  assert.equal(overridden.model.contextWindow, 5000, '显式 contextWindow 优先');
  assert.equal(overridden.model.maxTokens, 512, '显式 maxTokens 优先');
  assert.equal(overridden.model.source.contextWindow, 'config');
  assert.ok(overridden.model.warnings.some((w) => w.code === 'context_window_below_capability'));
  assert.equal(tokenBudget(overridden).usable, 5000 - 256 - 1024);

  const explicitNull = normalizeConfig({ model: { model: 'gpt-4o', maxOutputTokens: 256, maxTokens: null } });
  assert.equal(explicitNull.model.maxTokens, null, '显式 maxTokens:null 表示不用能力默认值');

  // 摘要模型：同一解析路径，模型名替换后重新取能力；用户显式覆盖仍优先。
  const summaryCaps = resolveModelCapabilities(
    { ...unknown.model, model: 'claude-sonnet-4-5', provider: 'anthropic' },
    unknown[MODEL_EXPLICIT_KEYS],
  );
  assert.equal(summaryCaps.contextWindow, 200000);
  assert.equal(summaryCaps.maxTokens, 64000);
  const summaryOverridden = resolveModelCapabilities(
    { ...overridden.model, model: 'claude-sonnet-4-5', provider: 'anthropic' },
    overridden[MODEL_EXPLICIT_KEYS],
  );
  assert.equal(summaryOverridden.contextWindow, 5000);
  assert.equal(summaryOverridden.maxTokens, 512);
  const abilityOverride = normalizeConfig({ model: { model: 'mystery-model', vision: true, reasoning: true } });
  assert.equal(abilityOverride.model.vision, true, 'model.vision 可显式覆盖');
  assert.equal(abilityOverride.model.reasoning, true, 'model.reasoning 可显式覆盖');
  assert.equal(abilityOverride.model.source.vision, 'config');
  assert.equal(abilityOverride.model.source.reasoning, 'config');
  const knownAbilityOff = normalizeConfig({ model: { model: 'gpt-4o', vision: false, reasoning: true } });
  assert.equal(knownAbilityOff.model.vision, false, '已知模型也可显式关闭 vision');
  assert.equal(knownAbilityOff.model.reasoning, true, '已知模型也可显式开启 reasoning');
  assert.equal(knownAbilityOff.model.source.vision, 'config');
  assert.equal(knownAbilityOff.model.source.reasoning, 'config');
  assert.throws(() => normalizeConfig({ model: { vision: 'yes' } }), /vision/);
  assert.throws(() => normalizeConfig({ model: { reasoning: 1 } }), /reasoning/);
  assert.throws(() => normalizeConfig({ model: { anthropicVersion: '   ' } }), /anthropicVersion/);
});

test('C2a：真实 SDK 主模型 usage 可选字段落入 model.response（假服务器 + runAgent + 账本）', async () => {
  const ws = newWs('usage-main-ledger');
  const server = await startFakeServer(async (req, res) => {
    await readRequestBody(req);
    sendJson(res, 200, {
      choices: [{ message: { role: 'assistant', content: 'usage 落账完成' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 60,
        completion_tokens: 8,
        prompt_tokens_details: { cached_tokens: 6 },
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    });
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'usage-model', maxOutputTokens: 256, stream: false }, { apiKey: 'k' });
    const res = await runAgent({ workspace: ws, config: cfg(ws), model, goal: 'usage 主循环落账' });
    assert.equal(res.status, 'idle');
    assert.equal(res.finalText, 'usage 落账完成');
    const events = eventsOf(ws);
    const response = ofType(events, 'model.response').at(-1);
    assert.ok(response);
    assert.deepEqual(response.data.usage, { input: 60, output: 8, cacheRead: 6, reasoning: 1 });
    assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'idle');
    assert.equal((await verifyLedger(ws)).ok, true);
  } finally {
    await server.close();
  }
});

test('C2b：摘要 usage 可选字段落入 summaryUsage；脚本主模型 usage 透传到账本（假服务器 + runAgent）', async () => {
  const ws = newWs('usage-summary-ledger');
  const summary = '## 目标\nusage 落账\n## 约束\n- 只读检查\n## 已完成\n- 已完成若干动作并核对证据\n## 失败与未决\n- 无\n## 当前状态与下一步线索\n- 继续执行并完成目标';
  let summaryCalls = 0;
  const server = await startFakeServer(async (req, res) => {
    const body = JSON.parse(await readRequestBody(req));
    assert.equal(body.tools, undefined, '摘要调用不应发送 tools');
    summaryCalls += 1;
    sendJson(res, 200, {
      choices: [{ message: { role: 'assistant', content: summary }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 40 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    });
  });
  try {
    const model = createScriptedModel([...scriptedActions(5), { text: 'usage 落账完成', usage: { input: 100, output: 10, cacheRead: 7, reasoning: 3 } }]);
    const summaryModel = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'usage-summary', maxOutputTokens: 256, stream: false }, { apiKey: 'k' });
    const res = await runAgent({
      workspace: ws,
      config: cfg(ws, { compaction: { keepRecentActions: 1 } }),
      model,
      summaryModel,
      goal: 'usage 摘要落账',
    });
    assert.equal(res.status, 'idle');
    assert.equal(res.finalText, 'usage 落账完成');
    assert.ok(summaryCalls >= 1);
    const events = eventsOf(ws);
    const responses = ofType(events, 'model.response');
    assert.deepEqual(responses.at(-1).data.usage, { input: 100, output: 10, cacheRead: 7, reasoning: 3 }, '脚本模型 usage 可选字段应透传到账本');
    const cmps = ofType(events, 'context.compacted').filter((c) => c.data.method === 'model');
    assert.ok(cmps.length >= 1, '应产生模型摘要');
    assert.deepEqual(cmps[0].data.summaryUsage, { input: 100, output: 20, cacheRead: 40, reasoning: 5 });
    assert.equal(collectStatus(events).lastRun.tokens, res.tokens, 'status 的 run token 合计必须包含成功摘要 summaryUsage，与 run 结果一致');
    assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'idle');
    assert.equal((await verifyLedger(ws)).ok, true, '旧事件读取与链校验仍兼容');
  } finally {
    await server.close();
  }
});

test('M1g 摘要流式：停流 idle_timeout → 确定性摘要兜底，不使用旧 30s 总生成计时器', async () => {
  const ws = newWs('summary-stream-idle');
  let requests = 0;
  const server = await startFakeServer(async (req, res) => {
    await readRequestBody(req);
    requests += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '半截摘要' } }] })}\n\n`);
    // 不发 finish_reason / [DONE]，也不结束响应：由适配器 idleTimeoutMs 触发 idle_timeout。
  });
  try {
    const model = createScriptedModel([...scriptedActions(5), { text: '摘要失败后完成' }]);
    const summaryModel = createOpenAIModel(
      { baseUrl: `${server.url}/v1`, model: 'summary-stream', maxOutputTokens: 256, connectTimeoutMs: 2000, idleTimeoutMs: 80 },
      { apiKey: 'k' },
    );
    const started = Date.now();
    const res = await runAgent({
      workspace: ws,
      config: cfg(ws, { compaction: { keepRecentActions: 1 } }),
      model,
      summaryModel,
      goal: '摘要流式空闲超时',
    });
    assert.equal(res.status, 'idle', `reason=${res.reason}`);
    assert.equal(res.finalText, '摘要失败后完成');
    assert.ok(Date.now() - started < 10000, '不得等待旧 30s 计时器');
    assert.ok(requests >= 1);
    const events = eventsOf(ws);
    const failed = ofType(events, 'model.call.failed').filter((e) => e.data.purpose === 'summary');
    assert.ok(failed.length >= 1);
    assert.equal(failed[0].data.errorKind, 'idle_timeout');
    assert.equal(failed[0].data.retryable, true);
    const cmp = ofType(events, 'context.compacted')[0];
    assert.equal(cmp.data.method, 'deterministic');
    assert.equal(cmp.data.failureKind, 'idle_timeout');
    assert.equal((await verifyLedger(ws)).ok, true);
  } finally {
    await server.close();
  }
});

test('M3：两家 400 上下文超限 JSON 错误触发强制压缩并重试一次（假服务器 + 真 SDK 适配器）', async () => {
  for (const provider of ['openai-compatible', 'anthropic']) {
    const ws = newWs(`overflow-sdk-${provider}`);
    const requests = [];
    const server = await startFakeServer(async (req, res) => {
      const body = JSON.parse(await readRequestBody(req));
      requests.push({ url: req.url, headers: req.headers, body });
      const idx = requests.length - 1;
      if (provider === 'anthropic') {
        if (idx < 3) {
          sendJson(res, 200, {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'tool_use', id: `toolu_${idx}`, name: 'bash', input: { command: 'true', expect: { statement: '命令成功' } } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 5, output_tokens: 2 },
          });
        } else if (idx === 3) {
          sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 213478 tokens > 200000 maximum' } });
        } else {
          sendJson(res, 200, {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'text', text: '溢出后完成' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 8, output_tokens: 3 },
          });
        }
      } else if (idx < 3) {
        sendJson(res, 200, {
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: `call_${idx}`,
                    type: 'function',
                    function: { name: 'bash', arguments: JSON.stringify({ command: 'true', expect: { statement: '命令成功' } }) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2 },
        });
      } else if (idx === 3) {
        sendJson(res, 400, {
          error: {
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
            message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.",
          },
        });
      } else {
        sendJson(res, 200, {
          choices: [{ message: { role: 'assistant', content: '溢出后完成' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 8, completion_tokens: 3 },
        });
      }
    });
    try {
      const model =
        provider === 'anthropic'
          ? createAnthropicModel({ baseUrl: server.url, model: 'claude-test', maxOutputTokens: 64, stream: false }, { apiKey: 'k' })
          : createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'test-model', maxOutputTokens: 64, stream: false }, { apiKey: 'k' });
      const res = await runAgent({
        workspace: ws,
        config: cfg(ws, { model: { provider, maxOutputTokens: 64, contextWindow: 8000 } }),
        model,
        goal: `溢出-${provider}`,
      });
      assert.equal(res.status, 'idle', `${provider} 应在强制压缩后重试成功`);
      assert.equal(res.finalText, '溢出后完成');
      assert.equal(requests.length, 5, `${provider} 请求序列：3 次动作 + 1 次 400 + 1 次重试`);
      const events = eventsOf(ws);
      const failed = ofType(events, 'model.call.failed');
      assert.equal(failed.length, 1);
      assert.equal(failed[0].data.errorKind, 'context');
      assert.equal(failed[0].data.httpStatus, 400);
      const cmps = ofType(events, 'context.compacted');
      assert.ok(cmps.length >= 1);
      assert.equal(cmps[0].data.trigger, 'context_overflow');
      assert.equal(cmps[0].data.method, 'deterministic');
      assert.equal((await verifyLedger(ws)).ok, true);
    } finally {
      await server.close();
    }
  }
});
