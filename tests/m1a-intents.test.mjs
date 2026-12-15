// M1a 验收 3：intent 触发门（violated / repeated_error / human_hint / human_veto）与 errorSig 归一化。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { actionErrorSig, normalizeErrorLine, toolErrorSig } from '../src/kernel/signature.mjs';
import { eventsOf, ofType, makeTestEngine, makeWs, submitRequest } from './m1a-helpers.mjs';
import { makeTempDir, removeTempDir } from './helpers.mjs';

let root;
before(() => {
  root = makeTempDir('m1a-intents');
});
after(() => removeTempDir(root));

function emitAction(emit, { actionId, sessionId = 'ses-x', runId = 'run-x', outcome = 'completed', exitCode = 0, verdict = 'met', errorSig, tool = 'bash' }) {
  emit(
    'action.registered',
    {
      actionId,
      turn: 1,
      callIndex: 0,
      callId: `call-${actionId}`,
      tool,
      args: { command: 'true', expect: { statement: 'x' }, cwd: null, timeoutMs: 1000 },
      cwd: '/tmp',
      timeoutMs: 1000,
      envDigest: sha256Tag('env'),
    },
    { sessionId, runId },
  );
  emit(
    'action.executed',
    {
      actionId,
      tool,
      outcome,
      exitCode,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 1,
      argv: null,
      cwd: '/tmp',
      stdout: { sha256: sha256Tag(''), bytes: 0 },
      stderr: { sha256: sha256Tag(''), bytes: 0 },
      evidenceIds: [],
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 },
      kill: null,
      ...(errorSig ? { errorSig } : {}),
    },
    { sessionId, runId },
  );
  emit('expectation.evaluated', { actionId, verdict, matched: [], unmatched: [], evaluator: 'rsi-eval/0.1' }, { sessionId, runId });
}

async function submitAndConsume(ws, engine, kind, payload, origin = {}) {
  const id = submitRequest(ws, { kind, payload, origin });
  await engine.testHooks.consumeRequests();
  return { id, events: eventsOf(ws) };
}

test('expectation_violated：只有 violated action 可通过触发门；否则 trigger_invalid', async () => {
  const ws = makeWs(root, 'violated');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const lp = ledger.ledgerPrefix;
  const badAct = `act-${lp}-11111111`;
  const goodAct = `act-${lp}-22222222`;
  const missingAct = `act-${lp}-33333333`;
  emitAction(emit, { actionId: badAct, verdict: 'violated' });
  emitAction(emit, { actionId: goodAct, verdict: 'met' });
  // 合法
  let r = await submitAndConsume(ws, engine, 'intent.submit', { title: '从失败动作触发', trigger: { type: 'expectation_violated', refs: [badAct] } });
  const created = ofType(r.events, 'intent.created');
  assert.equal(created.length, 1);
  assert.equal(created[0].data.requestId, r.id);
  assert.equal(created[0].data.state, 'open');
  assert.equal(created[0].actor.kind, 'agent');
  assert.deepEqual(created[0].data.trigger, { type: 'expectation_violated', refs: [badAct] });
  // 非 violated
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'expectation_violated', refs: [goodAct] } });
  const rej = ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'trigger_invalid');
  // 不存在的 action
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'expectation_violated', refs: [missingAct] } });
  assert.equal(ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id).data.reason, 'trigger_invalid');
  // 缺 refs / 未知 trigger type → schema 或 trigger 拒绝
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'expectation_violated', refs: [] } });
  assert.ok(ofType(r.events, 'submission.rejected').some((e) => e.data.requestId === r.id));
  close();
});

test('repeated_error：同 session 两次相同 errorSig 通过；签名不同/不足两次/session 不符/缺签名被拒', async () => {
  const ws = makeWs(root, 'repeated');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const lp = ledger.ledgerPrefix;
  const sigA = sha256Tag('bash\ncompleted\n1\nsame error');
  const sigB = sha256Tag('bash\ncompleted\n1\nother error');
  const a1 = `act-${lp}-aaaaaaa1`;
  const a2 = `act-${lp}-aaaaaaa2`;
  const a3 = `act-${lp}-aaaaaaa3`;
  const b1 = `act-${lp}-bbbbbbb1`;
  emitAction(emit, { actionId: a1, sessionId: 'ses-r', outcome: 'completed', exitCode: 1, verdict: 'met', errorSig: sigA });
  emitAction(emit, { actionId: a2, sessionId: 'ses-r', outcome: 'completed', exitCode: 1, verdict: 'met', errorSig: sigA });
  emitAction(emit, { actionId: a3, sessionId: 'ses-r', outcome: 'completed', exitCode: 1, verdict: 'met' });
  emitAction(emit, { actionId: b1, sessionId: 'ses-r', outcome: 'completed', exitCode: 1, verdict: 'met', errorSig: sigB });
  // 合法
  let r = await submitAndConsume(ws, engine, 'intent.submit', { title: '重复错误', trigger: { type: 'repeated_error', refs: [a1, a2] } }, { sessionId: 'ses-r' });
  assert.equal(ofType(r.events, 'intent.created').length, 1);
  // 签名不同
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'repeated_error', refs: [a1, b1] } });
  assert.equal(ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id).data.reason, 'trigger_invalid');
  // 只有一次 + 一个缺签名
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'repeated_error', refs: [a1, a3] } });
  assert.equal(ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id).data.reason, 'trigger_invalid');
  // 少于 2 个
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'repeated_error', refs: [a1] } });
  assert.equal(ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id).data.reason, 'trigger_invalid');
  // origin.sessionId 不符
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'repeated_error', refs: [a1, a2] } }, { sessionId: 'ses-other' });
  assert.equal(ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id).data.reason, 'trigger_invalid');
  close();
});

test('human_hint / human_veto：只接受 verified 的 correction/constraint hint 与 human.veto 事件 id', async () => {
  const ws = makeWs(root, 'human-trigger');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const lp = ledger.ledgerPrefix;
  const hintOk = emit('human.hint', { kind: 'correction', text: '别那样做', persistence: 'session', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' } });
  // M0 形状：无 verified 字段，actor human 且 channel 不是 inbox → 视为 verified
  const hintLegacy = emit('human.hint', { kind: 'constraint', text: '只读', persistence: 'workspace', channel: 'cli' }, { actor: { kind: 'human', id: 'cli' } });
  const hintUnverified = emit('human.hint', { kind: 'correction', text: 'inbox 未验证', persistence: 'session', channel: 'inbox', verified: false }, { actor: { kind: 'human', id: 'inbox' } });
  const hintInfo = emit('human.hint', { kind: 'info', text: '仅供参考', persistence: 'session', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' } });
  let r = await submitAndConsume(ws, engine, 'intent.submit', { title: '基于修正', trigger: { type: 'human_hint', refs: [hintOk.id] } });
  assert.equal(ofType(r.events, 'intent.created').length, 1);
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: '基于约束', trigger: { type: 'human_hint', refs: [hintLegacy.id] } });
  assert.equal(ofType(r.events, 'intent.created').length, 2);
  for (const bad of [hintUnverified.id, hintInfo.id, `evt-${lp}-99999999`]) {
    r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'human_hint', refs: [bad] } });
    const rej = ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id);
    assert.ok(rej, `应拒绝 ${bad}`);
    assert.equal(rej.data.reason, 'trigger_invalid');
  }
  // human_veto 事件 id
  const veto = emit('human.veto', { commandId: 'cmd-0000000000000001-aaaaaaaa', target: { type: 'tool', name: 'x' }, reason: 'x', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'human' } });
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: '基于人类否决', trigger: { type: 'human_veto', refs: [veto.id] } });
  assert.equal(ofType(r.events, 'intent.created').length, 3);
  r = await submitAndConsume(ws, engine, 'intent.submit', { title: 'x', trigger: { type: 'human_veto', refs: [hintOk.id] } });
  assert.equal(ofType(r.events, 'submission.rejected').find((e) => e.data.requestId === r.id).data.reason, 'trigger_invalid');
  close();
});

test('errorSig：ANSI/工作区路径/空白/hex/数字归一化、200 字符截断、成功工具无签名', () => {
  const ws = 'C:\\work\\proj';
  const a = normalizeErrorLine('\u001b[31mError\u001b[0m at C:\\work\\proj\\x.js token DEADBEEF1234 code 42\t\tboom', { workspace: ws });
  const b = normalizeErrorLine('Error at C:\\work\\proj\\x.js token 0BADF00D9 code 7  boom', { workspace: ws });
  assert.equal(a, b);
  assert.ok(a.startsWith('Error at <ws>'));
  assert.ok(!a.includes('DEADBEEF'));
  assert.ok(a.includes('<hex>'));
  assert.ok(a.includes('<n>'));
  const c = normalizeErrorLine('a\n\n   \nb', { workspace: ws });
  assert.equal(c, 'a');
  const long = normalizeErrorLine('x'.repeat(300), { workspace: ws });
  assert.equal(Array.from(long).length, 200);
  assert.equal(normalizeErrorLine('', { workspace: ws }), '');

  const s1 = actionErrorSig({ stderrText: 'boom 1', workspace: ws, outcome: 'completed', exitCode: 1 });
  const s2 = actionErrorSig({ stderrText: 'boom 2', workspace: ws, outcome: 'completed', exitCode: 1 });
  assert.equal(s1, s2, '数字归一化后同签名');
  const s3 = actionErrorSig({ stderrText: 'boom 1', workspace: ws, outcome: 'completed', exitCode: 2 });
  assert.notEqual(s1, s3, 'exitCode 不同签名不同');
  const s4 = actionErrorSig({ stderrText: '', workspace: ws, outcome: 'completed', exitCode: 1 });
  assert.match(s4, /^sha256:[0-9a-f]{64}$/, 'bash 错误即使 stderr 为空也记签名');
  assert.equal(toolErrorSig({ tool: 'jsonq', stderrText: 'err', workspace: ws, outcome: 'completed', exitCode: 0, success: true }), null);
  assert.equal(toolErrorSig({ tool: 'jsonq', stderrText: '', workspace: ws, outcome: 'completed', exitCode: 1, success: false }), null);
  const t1 = toolErrorSig({ tool: 'jsonq', stderrText: 'bad 1', workspace: ws, outcome: 'completed', exitCode: 2, success: false });
  const t2 = actionErrorSig({ stderrText: 'bad 2', workspace: ws, outcome: 'completed', exitCode: 2 });
  assert.notEqual(t1, t2, '工具与 bash 命名空间不同');
});
