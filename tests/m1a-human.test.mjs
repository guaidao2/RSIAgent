// M1a 验收 14：人类异步 veto/rollback/retire/stop（边界消费、stop 动作内约 250ms 中止、动作内 CLI 拒绝）。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBash } from '../src/kernel/bash.mjs';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { verifyVersionDir, createSnapshot } from '../src/kernel/tools.mjs';
import { submitHumanCommand } from '../src/kernel/requests.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { CLI_PATH, makeTempDir, removeTempDir, localConfig } from './helpers.mjs';
import {
  eventsOf,
  ofType,
  makeTestEngine,
  makeWs,
  createToolVersion,
  jsonqSource,
  submitRequest,
  ledgerModel,
} from './m1a-helpers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1a-human');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function limits() {
  const { eval: e } = normalizeM1aConfig({});
  return {
    maxCandidatesPerIntent: e.maxCandidatesPerIntent,
    maxVerificationsPerIntent: e.maxVerificationsPerIntent,
    maxVerificationsPerRun: e.maxVerificationsPerRun,
    maxOracleTasks: e.maxOracleTasks,
    maxVerificationWallMs: e.maxVerificationWallMs,
    trialStableUses: e.trialStableUses,
    maxTrialUses: e.maxTrialUses,
    maxTrialRuns: e.maxTrialRuns,
  };
}

function writeHalfChain(ws, prep, suffix) {
  const lp = prep.ledger.ledgerPrefix;
  const intentId = `int-${lp}-${suffix}`;
  const verId = `ver-${lp}-${suffix}`;
  const chgId = `chg-${lp}-${suffix}`;
  prep.emit('intent.created', { intentId, requestId: `req-0000000000000001-${suffix}`, title: '半链', trigger: { type: 'human_hint', refs: [] }, state: 'open', createdAt: new Date().toISOString() }, { actor: { kind: 'agent', id: 'main' } });
  prep.emit('verification.plan', {
    verificationId: verId,
    changeId: chgId,
    requestId: `req-0000000000000002-${suffix}`,
    intentId,
    target: { kind: 'tool', name: 'jsonq' },
    variable: 'tool:jsonq',
    baseline: null,
    mode: 'trial',
    oracle: null,
    criteria: { minPassRate: 1, noRegression: true, perTaskNoRegression: true, negativeMustFail: true, requireNegatives: true, requireBaseline: false },
    limits: limits(),
    createdAt: new Date().toISOString(),
  });
  createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
  const snap = createSnapshot({ ws, name: 'jsonq', version: '1.0.0', ledgerPrefix: lp });
  const reqId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '1.0.0' }, origin: {} });
  prep.emit('change.proposed', {
    changeId: chgId,
    verificationId: verId,
    requestId: reqId,
    intentId,
    kind: 'tool',
    target: { kind: 'tool', name: 'jsonq', version: '1.0.0' },
    variable: 'tool:jsonq',
    stagingPath: '.rsi/staging/tools/jsonq/1.0.0',
    layer: 'workspace',
    candidate: { manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, snapshotSha256: snap.snapshotSha256, fileCount: snap.fileCount },
  });
  return { intentId, verId, chgId, reqId };
}

async function publishTrialTool(ws, engine, emit, ledger, { version, suffix, promoteStable = false, name = 'jsonq', source = jsonqSource() }) {
  const lp = ledger.ledgerPrefix;
  const intentId = `int-${lp}-${suffix}`;
  emit('intent.created', { intentId, requestId: `req-0000000000000001-${suffix}`, title: 't', trigger: { type: 'human_hint', refs: [] }, state: 'open', createdAt: new Date().toISOString() }, { actor: { kind: 'agent', id: 'main' } });
  emit('verification.plan', {
    verificationId: `ver-${lp}-${suffix}`,
    changeId: `chg-${lp}-${suffix}`,
    requestId: `req-0000000000000002-${suffix}`,
    intentId,
    target: { kind: 'tool', name },
    variable: `tool:${name}`,
    baseline: null,
    mode: 'trial',
    oracle: null,
    criteria: { minPassRate: 1, noRegression: true, perTaskNoRegression: true, negativeMustFail: true, requireNegatives: true, requireBaseline: false },
    limits: limits(),
    createdAt: new Date().toISOString(),
  });
  createToolVersion(ws, { name, version, intentId, source });
  submitRequest(ws, { kind: 'tool.publish', payload: { name, version }, origin: {} });
  await engine.testHooks.consumeRequests();
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  if (promoteStable) {
    const vd = verifyVersionDir({ ws, name, version });
    emit('tool.lifecycle', { tool: name, version, from: 'trial', to: 'stable', reason: 'trial_criteria_met', layer: 'workspace', manifestSha256: vd.manifestSha256, filesSha256: vd.filesSha256, trialUses: 3 });
    engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  }
  engine.ensureShims();
  return intentId;
}

test('人类命令边界消费：veto tool → human.veto + rollback 到 previousStable；非法 rollback 只记 human.command；retire；veto intent', async () => {
  const ws = makeWs(root, 'commands');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  const lp = ledger.ledgerPrefix;
  // v1 stable + v2 trial
  await publishTrialTool(ws, engine, emit, ledger, { version: '1.0.0', suffix: '80000001', promoteStable: true });
  await publishTrialTool(ws, engine, emit, ledger, { version: '2.0.0', suffix: '80000002', promoteStable: false });
  assert.equal(engine.projectTools().jsonq.activeVersion, '2.0.0');
  assert.equal(engine.projectTools().jsonq.previousStable, '1.0.0');

  // veto 活跃工具（无 version）→ human.veto + tool.rollback 到 previousStable
  const c1 = submitHumanCommand(ws, { kind: 'veto', payload: { target: { type: 'tool', name: 'jsonq' }, reason: '不信任 v2' } });
  let b = await engine.boundary();
  assert.equal(b.stop, false);
  let evs = eventsOf(ws);
  const veto = evs.find((e) => e.type === 'human.veto' && e.data.commandId === c1);
  assert.ok(veto);
  assert.equal(veto.actor.kind, 'human');
  // P0-1：脚本直接写队列（含 submitHumanCommand 默认）是 file/false；verified 是来源标记，不是授权。
  assert.equal(veto.data.verified, false);
  assert.equal(veto.data.channel, 'file');
  const rb = evs.find((e) => e.type === 'tool.rollback' && e.data.commandId === c1);
  assert.ok(rb);
  assert.equal(rb.data.fromVersion, '2.0.0');
  assert.equal(rb.data.toVersion, '1.0.0');
  assert.equal(rb.data.reason, 'human_veto');
  assert.equal(engine.projectTools().jsonq.activeVersion, '1.0.0');
  assert.equal(engine.projectTools().jsonq.previousStable, null);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', 'processed', `${c1}.json`)));
  assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'human', `${c1}.json`)));
  const swap = ofType(evs, 'tool.registry.swapped').at(-1);
  assert.equal(swap.data.reason, 'human_rollback');
  assert.equal(swap.data.entries.jsonq.version, '1.0.0');

  // 非法人类 rollback：目标不是当前 stable → 只记 human.command，无效果事件
  const c2 = submitHumanCommand(ws, { kind: 'tool.rollback', payload: { name: 'jsonq', toVersion: '9.9.9', reason: 'bad target' } });
  await engine.boundary();
  evs = eventsOf(ws);
  const c2ev = evs.find((e) => e.type === 'human.command' && e.data.commandId === c2 && e.data.kind === 'tool.rollback');
  assert.ok(c2ev);
  assert.equal(c2ev.data.result, 'rejected');
  assert.ok(typeof c2ev.data.reason === 'string' && c2ev.data.reason.length > 0);
  assert.ok(!evs.some((e) => e.type === 'tool.rollback' && e.data.commandId === c2));
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', 'processed', `${c2}.json`)));
  assert.equal(engine.projectTools().jsonq.activeVersion, '1.0.0');

  // 人类 retire 只退休当前 active（不自动回退；当前没有 previousStable）
  const c3 = submitHumanCommand(ws, { kind: 'tool.retire', payload: { name: 'jsonq', reason: 'retire v1' } });
  await engine.boundary();
  evs = eventsOf(ws);
  const retired = evs.find((e) => e.type === 'tool.lifecycle' && e.data.commandId === c3);
  assert.ok(retired);
  assert.equal(retired.data.to, 'retired');
  assert.equal(retired.data.version, '1.0.0');
  assert.equal(retired.data.reason, 'retire v1');
  assert.equal(engine.projectTools().jsonq.activeVersion, null);
  const lastSwap = ofType(evs, 'tool.registry.swapped').at(-1);
  assert.ok(!lastSwap.data.entries.jsonq);

  // veto 开放 intent → intent.state cancelled
  const intentId = `int-${lp}-80000003`;
  emit('intent.created', { intentId, requestId: 'req-0000000000000003-80000003', title: '将被否决', trigger: { type: 'human_hint', refs: [] }, state: 'open', createdAt: new Date().toISOString() }, { actor: { kind: 'agent', id: 'main' } });
  const c4 = submitHumanCommand(ws, { kind: 'veto', payload: { target: { type: 'intent', id: intentId }, reason: '不做了' } });
  await engine.boundary();
  evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'human.veto' && e.data.commandId === c4));
  const cancelled = evs.find((e) => e.type === 'intent.state' && e.data.intentId === intentId && e.data.to === 'cancelled');
  assert.ok(cancelled);
  assert.equal(cancelled.data.reason, 'human_veto');
  // 对已终态对象 veto 只记 human.veto
  const c5 = submitHumanCommand(ws, { kind: 'veto', payload: { target: { type: 'intent', id: intentId }, reason: '再次' } });
  await engine.boundary();
  evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'human.veto' && e.data.commandId === c5));
  assert.equal(ofType(evs, 'intent.state').filter((e) => e.data.intentId === intentId && e.data.to === 'cancelled').length, 1);
  close();
});

test('CLI：veto/stop 在动作内退出 2；动作外写 .rsi/human/<cmd>.json 并打印 commandId', () => {
  const ws = makeWs(root, 'cli-human');
  const envInAction = { ...process.env, RSI_WORKSPACE: ws, RSI_ACTION_ID: 'act-00000000-11111111' };
  for (const args of [['veto', '--tool', 'jsonq', '--reason', 'x'], ['stop']]) {
    const r = spawnSync(process.execPath, [CLI_PATH, ...args, '--workspace', ws], { cwd: ws, env: envInAction, encoding: 'utf8' });
    assert.equal(r.status, 2, `动作内 ${args[0]} 应退出 2：${r.stderr}`);
    assert.ok(r.stderr.length > 0);
  }
  const envOut = { ...process.env, RSI_WORKSPACE: ws };
  delete envOut.RSI_ACTION_ID;
  let r = spawnSync(process.execPath, [CLI_PATH, 'veto', '--tool', 'jsonq', '--reason', 'x', '--workspace', ws], { cwd: ws, env: envOut, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const cmdId = r.stdout.trim();
  assert.match(cmdId, /^cmd-\d{16}-[0-9a-f]{8}$/);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', `${cmdId}.json`)));
  // P0-1：spawnSync 非 TTY → 非交互 CLI 写 file/false（只有交互 TTY CLI 直接入口才是 cli/true）
  assert.equal(JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'human', `${cmdId}.json`), 'utf8')).origin, 'file');
  r = spawnSync(process.execPath, [CLI_PATH, 'stop', '--workspace', ws], { cwd: ws, env: envOut, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const stopId = r.stdout.trim();
  assert.match(stopId, /^cmd-\d{16}-[0-9a-f]{8}$/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'human', `${stopId}.json`), 'utf8')).origin, 'file');
  // 只写队列，不产生账本事件（没有账本也不创建）
  assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'ledger')));
});

test('stop 动作执行中：约 250ms 内 abort、human.command 在 evaluated 之后、run.ended cancelled、不插动作中间事件', async () => {
  const ws = makeWs(root, 'stop-mid');
  let scheduled = false;
  const model = ledgerModel(ws, (step) => {
    if (step === 1) {
      if (!scheduled) {
        scheduled = true;
        setTimeout(() => {
          try {
            submitHumanCommand(ws, { kind: 'stop', payload: {} });
          } catch {
            /* ignore */
          }
        }, 400);
      }
      return {
        toolCalls: [
          {
            callId: 'sleep1',
            name: 'bash',
            arguments: {
              command: 'sleep 5',
              expect: { statement: '睡眠结束', assertions: [{ type: 'exit_eq', value: 0 }] },
              timeoutMs: 30000,
            },
          },
        ],
      };
    }
    return { text: '不应到达' };
  });
  const started = Date.now();
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 60000 } }),
    model,
    goal: 'stop 测试',
  });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 'cancelled');
  assert.ok(elapsed < 5000, `stop 应在动作中被快速消费，实际 ${elapsed}ms`);
  const evs = eventsOf(ws);
  const stopCmd = evs.find((e) => e.type === 'human.command' && e.data.kind === 'stop');
  assert.ok(stopCmd);
  assert.equal(stopCmd.actor.kind, 'human');
  const executed = evs.find((e) => e.type === 'action.executed');
  const evaluated = evs.find((e) => e.type === 'expectation.evaluated');
  assert.ok(executed && evaluated);
  assert.equal(executed.data.outcome, 'cancelled');
  assert.ok(evaluated.seq < stopCmd.seq, 'stop 的 human.command 必须在该动作 evaluated 之后');
  // 动作中间不插任何 human/m1a 事件：registered..evaluated 之间只有 M0 允许的事件
  const between = evs.filter((e) => e.seq > evs.find((x) => x.type === 'action.registered' && x.data.actionId === executed.data.actionId).seq && e.seq < evaluated.seq);
  const allowed = new Set(['action.started', 'evidence.recorded', 'action.executed']);
  for (const e of between) {
    if (e.type === 'evidence.recorded') continue;
    assert.ok(allowed.has(e.type), `动作中间出现不允许的事件：${e.type}`);
  }
  const ended = ofType(evs, 'run.ended').at(-1);
  assert.equal(ended.data.status, 'cancelled');
  assert.equal(evs.filter((e) => e.type === 'run.ended').length, 1);
  // stop 文件已移入 processed
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', 'processed', `${stopCmd.data.commandId}.json`)));
});

test('无动作时 stop 在下一边界/启动生效；cancelled 不消费待处理 agent 请求', async () => {
  const ws = makeWs(root, 'stop-startup');
  // runAgent 启动前写入 stop 与一个有效 agent 请求
  const stopId = submitHumanCommand(ws, { kind: 'stop', payload: {} });
  const reqId = submitRequest(ws, { kind: 'claim.record', payload: { text: '不应在 cancelled run 被消费' }, origin: {} });
  const model = createScriptedModel([{ text: '不应被调用' }]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 3, maxActions: 3, wallClockMs: 30000 } }),
    model,
    goal: '启动停止',
  });
  assert.equal(res.status, 'cancelled');
  assert.equal(model.calls.length, 0, 'stop 生效后不应调用模型');
  const evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'human.command' && e.data.commandId === stopId && e.data.kind === 'stop'));
  assert.equal(ofType(evs, 'claim.recorded').length, 0, 'cancelled run 不得消费 agent 请求');
  assert.equal(ofType(evs, 'action.registered').length, 0);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'requests', `${reqId}.json`)), 'agent 请求应保留给下次 run');
  assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'requests', 'processed', `${reqId}.json`)));
  assert.equal(ofType(evs, 'run.ended').at(-1).data.status, 'cancelled');
});

test('M2：boot 先消费人类 stop/veto 再续跑 change；stop 直接取消，不跑 oracle；veto change 阻止恢复采纳', async () => {
  const ws = makeWs(root, 'boot-stop');
  const prep = await makeTestEngine(ws, { boot: true });
  const h = writeHalfChain(ws, prep, 'b2000001');
  prep.close();
  const stopId = submitHumanCommand(ws, { kind: 'stop', payload: {} });
  const boot = await makeTestEngine(ws, { sessionId: 'ses-boot', runId: 'run-boot', boot: false });
  assert.deepEqual(await boot.engine.boot(), { stop: true });
  let evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'human.command' && e.data.commandId === stopId && e.data.kind === 'stop'));
  assert.equal(ofType(evs, 'change.adopted').length, 0, 'stop 时不得继续续跑 change');
  assert.equal(ofType(evs, 'tool.lifecycle').length, 0);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'requests', `${h.reqId}.json`)), 'agent 请求保留');
  boot.close();

  const ws2 = makeWs(root, 'boot-veto');
  const prep2 = await makeTestEngine(ws2, { boot: true });
  const h2 = writeHalfChain(ws2, prep2, 'b2000002');
  prep2.close();
  const vetoId = submitHumanCommand(ws2, { kind: 'veto', payload: { target: { type: 'change', id: h2.chgId }, reason: '不要采纳' } });
  const boot2 = await makeTestEngine(ws2, { sessionId: 'ses-boot', runId: 'run-boot', boot: false });
  const r2 = await boot2.engine.boot();
  assert.deepEqual(r2, { stop: false });
  const evs2 = eventsOf(ws2);
  assert.ok(evs2.some((e) => e.type === 'human.veto' && e.data.commandId === vetoId));
  const rej = ofType(evs2, 'change.rejected').find((e) => e.data.changeId === h2.chgId);
  assert.ok(rej);
  assert.equal(rej.data.reason, 'human_veto');
  assert.equal(ofType(evs2, 'change.adopted').length, 0, 'veto 后不得再续跑采纳');
  assert.equal(ofType(evs2, 'verification.run').length, 0);
  boot2.close();
});

test('M2：oracle 运行期间写入的 stop 在验证结束后立即被消费，boundary 返回 stop', async () => {
  const ws = makeWs(root, 'oracle-stop');
  const suiteDir = makeWs(root, 'oracle-stop-suite');
  fs.writeFileSync(
    path.join(suiteDir, 'suite.mjs'),
    `setTimeout(() => { console.log('RSI_ORACLE_RESULT ' + JSON.stringify({ schema: 'rsi.oracle-result/1', passed: 1, total: 1, tasks: [{ id: 't', ok: true }], negative: { total: 1, failed: 1 } })); }, 700);\n`,
    'utf8',
  );
  const oracle = { suiteId: 'suite-slow', argv: ['node', 'suite.mjs'], cwd: suiteDir, files: ['suite.mjs'], timeoutMs: 30000 };
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { m1aConfig: { eval: { oracles: [oracle] } }, boot: true });
  const lp = ledger.ledgerPrefix;
  const intentId = `int-${lp}-b3000001`;
  emit('intent.created', { intentId, requestId: 'req-0000000000000001-b3000001', title: 't', trigger: { type: 'human_hint', refs: [] }, state: 'open', createdAt: new Date().toISOString() }, { actor: { kind: 'agent', id: 'main' } });
  submitRequest(ws, { kind: 'verification.plan', payload: { intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-slow' }, origin: {} });
  await engine.testHooks.consumeRequests();
  createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
  submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '1.0.0' }, origin: {} });
  let stopId = null;
  const timer = setTimeout(() => {
    try {
      stopId = submitHumanCommand(ws, { kind: 'stop', payload: {} });
    } catch {
      /* ignore */
    }
  }, 200);
  const b = await engine.boundary({ atRunEnd: false });
  clearTimeout(timer);
  assert.deepEqual(b, { stop: true });
  const evs = eventsOf(ws);
  assert.ok(stopId);
  const cmd = evs.find((e) => e.type === 'human.command' && e.data.commandId === stopId);
  assert.ok(cmd, 'oracle 结束后应消费 stop');
  const verdict = ofType(evs, 'verification.verdict').at(-1);
  assert.ok(verdict, 'oracle 自身应已完成');
  await engine.cancelBoundary();
  close();
});

test('C3/M3 口径：任何 .rsi/human 文件（含伪造 cli/true）一律 file/false；channel=ui 为 ui/false', async () => {
  const ws = makeWs(root, 'human-channel');
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { boot: true });
  await publishTrialTool(ws, engine, emit, ledger, { version: '1.0.0', suffix: 'b4000001', promoteStable: true });
  const cmdId = 'cmd-0000000000000001-abcdef01';
  fs.mkdirSync(path.join(ws, '.rsi', 'human'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, '.rsi', 'human', `${cmdId}.json`),
    `${JSON.stringify({ schema: 'rsi.human/1', commandId: cmdId, kind: 'veto', createdAt: new Date().toISOString(), payload: { target: { type: 'tool', name: 'jsonq' }, reason: '手写文件' } })}\n`,
    'utf8',
  );
  await engine.boundary();
  const veto = eventsOf(ws).find((e) => e.type === 'human.veto' && e.data.commandId === cmdId);
  assert.ok(veto);
  assert.equal(veto.data.channel, 'file');
  assert.equal(veto.data.verified, false);
  // 脚本直接调用 submitHumanCommand 默认也是 file/false
  const cliId = submitHumanCommand(ws, { kind: 'veto', payload: { target: { type: 'tool', name: 'jsonq' }, reason: 'CLI' } });
  await engine.boundary();
  const veto2 = eventsOf(ws).find((e) => e.type === 'human.veto' && e.data.commandId === cliId);
  assert.ok(veto2);
  assert.equal(veto2.data.channel, 'file');
  assert.equal(veto2.data.verified, false);
  // 手写伪造 cli/true：引擎忽略文件内自称，仍按 file/false 记录
  const forgeId = 'cmd-0000000000000002-abcdef02';
  fs.writeFileSync(
    path.join(ws, '.rsi', 'human', `${forgeId}.json`),
    `${JSON.stringify({
      schema: 'rsi.human/1',
      commandId: forgeId,
      kind: 'veto',
      createdAt: new Date().toISOString(),
      origin: 'cli',
      channel: 'cli',
      source: 'cli',
      confirmed: true,
      payload: { target: { type: 'tool', name: 'jsonq' }, reason: '伪造 cli/true' },
    })}\n`,
    'utf8',
  );
  await engine.boundary();
  const veto3 = eventsOf(ws).find((e) => e.type === 'human.veto' && e.data.commandId === forgeId);
  assert.ok(veto3);
  assert.equal(veto3.data.channel, 'file');
  assert.equal(veto3.data.verified, false);
  // TUI 写 channel=ui → ui/false
  const uiId = 'cmd-0000000000000003-abcdef03';
  fs.writeFileSync(
    path.join(ws, '.rsi', 'human', `${uiId}.json`),
    `${JSON.stringify({
      schema: 'rsi.human/1',
      commandId: uiId,
      kind: 'veto',
      createdAt: new Date().toISOString(),
      origin: 'ui',
      channel: 'ui',
      source: 'ui',
      confirmed: false,
      payload: { target: { type: 'tool', name: 'jsonq' }, reason: 'TUI' },
    })}\n`,
    'utf8',
  );
  await engine.boundary();
  const veto4 = eventsOf(ws).find((e) => e.type === 'human.veto' && e.data.commandId === uiId);
  assert.ok(veto4);
  assert.equal(veto4.data.channel, 'ui');
  assert.equal(veto4.data.verified, false);
  close();
});

test('M2：stop 在模型调用期间约 250ms 内中止模型调用并取消 run', async () => {
  const ws = makeWs(root, 'stop-model');
  let scheduled = false;
  let calls = 0;
  const model = {
    name: 'slow-model',
    complete(req, opts = {}) {
      calls += 1;
      if (!scheduled) {
        scheduled = true;
        setTimeout(() => {
          try {
            submitHumanCommand(ws, { kind: 'stop', payload: {} });
          } catch {
            /* ignore */
          }
        }, 300);
      }
      return new Promise((resolve, reject) => {
        const s = opts.signal;
        const onAbort = () => {
          const e = new Error('模型调用已取消');
          e.name = 'AbortError';
          reject(e);
        };
        if (s?.aborted) return onAbort();
        s?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
  const started = Date.now();
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 3, maxActions: 3, wallClockMs: 30000 } }),
    model,
    goal: '模型期间 stop',
  });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 'cancelled');
  assert.ok(elapsed < 5000, `模型期间 stop 应及时生效，实际 ${elapsed}ms`);
  assert.equal(calls, 1);
  const evs = eventsOf(ws);
  assert.ok(evs.some((e) => e.type === 'human.command' && e.data.kind === 'stop'));
  assert.equal(evs.filter((e) => e.type === 'run.ended').at(-1).data.status, 'cancelled');
});
