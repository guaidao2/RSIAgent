// M1b 跨会话延续、checkpoint/尾段、内核完整性、CLI 只读。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { checkKernelIntegrity, buildKernelManifest } from '../src/kernel/integrity.mjs';
import { openLedger, inspectLedger, sha256Tag, canonicalize } from '../src/kernel/ledger.mjs';
import { writeOracleSuite, oracleConfig, createToolVersion, jsonqSource } from './m1a-helpers.mjs';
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
  bashCall,
  copyInstallRoot,
  runScriptedInRoot,
} from './m1b-helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('m1b-resume');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 30, maxActions: 40, wallClockMs: 180000 }, ...overrides });
}

function captureModel(inner) {
  const calls = [];
  return {
    calls,
    model: {
      name: 'capture',
      async complete(req, opts) {
        calls.push({ system: req.system, messages: JSON.parse(JSON.stringify(req.messages)) });
        return inner.complete(req, opts);
      },
    },
  };
}

test('A→B 延续：工具版本+约束原文+手动经验头+自动经验仅索引+补丁摘要+开放 intent+activeModes；B 可经 PATH 调工具', async () => {
  const wsA = makeWs(root, 'ws-A');
  const suiteDir = makeWs(root, 'tool-suite');
  const suite = writeOracleSuite(suiteDir, { tool: 'jsonq', tasks: [{ id: 't1', args: ['[1,2,3]'], expectExit: 0, expectStdout: '3' }], negatives: 1 });
  const toolOracle = oracleConfig('suite-tool', suiteDir, { argv: suite.argv, fileName: 'suite.mjs' });
  const m1aCfg = { eval: { maxTrialRuns: 10, maxTrialUses: 30, oracles: [toolOracle] } };
  const hintConstraint = '只允许读工作区内的文件';
  const hintCorrection = '把工具发布出来并验证';

  // A1：oracle 采纳工具 + 第二个保持开放的 intent
  const a1Model = {
    name: 'A1',
    async complete() {
      const evs = eventsOf(wsA);
      const hint = evs.find((e) => e.type === 'human.hint' && e.data.kind === 'correction');
      const intents = ofType(evs, 'intent.created');
      const intent1 = intents.find((e) => e.data.title === '发布 jsonq');
      const intent2 = intents.find((e) => e.data.title === '保持开放意图');
      const plan = ofType(evs, 'verification.plan').find((e) => e.data.target?.kind === 'tool');
      const adopted = ofType(evs, 'change.adopted').find((e) => e.data.tool === 'jsonq' && e.data.version === '1.0.0');
      const calledJsonq = evs.some((e) => e.type === 'action.registered' && e.data.args?.command?.startsWith('jsonq'));
      if (!intent1) return { text: '', toolCalls: [bashCall('a1', `rsi intent create --title "发布 jsonq" --trigger human_hint --ref ${hint.id}`, { statement: '建工具意图' })] };
      if (!plan) {
        return { text: '', toolCalls: [bashCall('a2', `rsi verify plan --intent ${intent1.data.intentId} --tool jsonq --mode oracle --suite suite-tool`, { statement: '计划', assertions: [{ type: 'exit_eq', value: 0 }] })] };
      }
      if (!adopted) {
        createToolVersion(wsA, { name: 'jsonq', version: '1.0.0', intentId: intent1.data.intentId, source: jsonqSource() });
        return { text: '', toolCalls: [bashCall('a2b', 'rsi tool publish jsonq 1.0.0', { statement: '发布', assertions: [{ type: 'exit_eq', value: 0 }] })] };
      }
      if (!intent2) return { text: '', toolCalls: [bashCall('a3', `rsi intent create --title "保持开放意图" --trigger human_hint --ref ${hint.id}`, { statement: '保持开放 intent' })] };
      if (!calledJsonq) return { text: '', toolCalls: [bashCall('a4', "jsonq '[1,2,3]'", { statement: 'jsonq 输出 3', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^3$' }] })] };
      return { text: 'A1 完成', toolCalls: [] };
    },
  };
  const rA1 = await runAgent({
    workspace: wsA,
    config: cfg(wsA),
    model: a1Model,
    goal: 'A 工作区目标',
    hints: [
      { kind: 'constraint', text: hintConstraint, persistence: 'workspace' },
      { kind: 'correction', text: hintCorrection, persistence: 'session' },
    ],
    m1aConfig: m1aCfg,
  });
  assert.equal(rA1.status, 'idle', `A1 reason=${rA1.reason}`);
  let evsA = eventsOf(wsA);
  const autoExp = ofType(evsA, 'experience.recorded').find((e) => e.data.origin?.type === 'auto-change');
  assert.ok(autoExp, '工具 oracle 采纳应写自动经验');
  const openIntent2 = ofType(evsA, 'intent.created').find((e) => e.data.title === '保持开放意图');
  const acceptedAction = ofType(evsA, 'action.registered').find((e) => e.data.args?.command?.startsWith('jsonq'));
  assert.equal(ofType(evsA, 'expectation.evaluated').find((e) => e.data.actionId === acceptedAction.data.actionId).data.verdict, 'met');

  // 找一个可用证据（jsonq 输出的 stdout 证据）
  const evId = evsA.find((e) => e.type === 'evidence.recorded' && e.data.actionId === acceptedAction.data.actionId && e.data.kind === 'stdout').data.evidenceId;
  // 终端写手动经验（human 命令）
  const rec = runCli(['experience', 'record', '--workspace', wsA, '--title', '手动经验标题', '--text', '手动经验正文不应注入', '--kind', 'recipe', '--evidence', evId, '--tag', 'manual'], { ws: wsA });
  assert.equal(rec.status, 0, rec.stderr);
  // 请求：新 intent（用于提示词补丁）
  const planIntentReq = runCli(['intent', 'create', '--workspace', wsA, '--title', '提示词补丁意图', '--trigger', 'human_hint', '--ref', ofType(evsA, 'human.hint').find((e) => e.data.kind === 'correction').id], { ws: wsA });
  assert.equal(planIntentReq.status, 0, planIntentReq.stderr);
  // A2：消费手动经验与 intent.create 请求
  const rA2 = await runAgent({ workspace: wsA, config: cfg(wsA), model: createScriptedModel([{ text: 'A2 完成' }]), continue: true, m1aConfig: m1aCfg });
  assert.equal(rA2.status, 'idle', rA2.reason);
  evsA = eventsOf(wsA);
  const manualExp = ofType(evsA, 'experience.recorded').find((e) => e.data.title === '手动经验标题');
  assert.ok(manualExp);
  const promptIntent = ofType(evsA, 'intent.created').find((e) => e.data.title === '提示词补丁意图');
  assert.ok(promptIntent);
  // 提交提示词补丁（trial）请求并写候选文件
  fs.writeFileSync(path.join(wsA, 'patch.md'), '提示词补丁：优先使用 jsonq。\n', 'utf8');
  assert.equal(runCli(['verify', 'plan', '--workspace', wsA, '--intent', promptIntent.data.intentId, '--prompt', 'tools', '--mode', 'trial'], { ws: wsA }).status, 0);
  const rA3a = await runAgent({ workspace: wsA, config: cfg(wsA), model: createScriptedModel([{ text: 'A3a 计划' }]), continue: true, m1aConfig: m1aCfg });
  assert.equal(rA3a.status, 'idle', rA3a.reason);
  assert.ok(ofType(eventsOf(wsA), 'verification.plan').some((e) => e.data.target?.kind === 'prompt'));
  assert.equal(runCli(['prompt', 'add', '--workspace', wsA, '--section', 'tools', '--file', 'patch.md'], { ws: wsA }).status, 0);
  // A3：采纳 trial 补丁
  const rA3 = await runAgent({ workspace: wsA, config: cfg(wsA), model: createScriptedModel([{ text: 'A3 完成' }]), continue: true, m1aConfig: m1aCfg });
  assert.equal(rA3.status, 'idle', rA3.reason);
  evsA = eventsOf(wsA);
  const promptApplied = lastOf(evsA, 'prompt.applied');
  assert.ok(promptApplied && promptApplied.data.action === 'apply' && promptApplied.data.state === 'trial');
  assert.ok(manualExp.data.experienceId);
  const constraintEv = ofType(evsA, 'human.hint').find((e) => e.data.kind === 'constraint');

  // B：新 session、空上下文；activeModes coding；首调 jsonq
  let bCalls = [];
  let bInner = null;
  const bModel = {
    name: 'B',
    async complete(req, opts) {
      bCalls.push({ system: req.system, messages: JSON.parse(JSON.stringify(req.messages)) });
      const evs = eventsOf(wsA);
      const runStart = lastOf(evs, 'run.started');
      const acted = evs.some((e) => e.type === 'action.registered' && e.runId === runStart.runId);
      if (!acted) return { text: '', toolCalls: [bashCall('b1', "jsonq '[1,2,3]'", { statement: 'jsonq 输出 3', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^3$' }] })] };
      return { text: 'B 完成', toolCalls: [] };
    },
  };
  void bInner;
  const rB = await runAgent({ workspace: wsA, config: cfg(wsA, { modes: ['coding'] }), model: bModel, goal: 'B 新任务', m1aConfig: m1aCfg });
  assert.equal(rB.status, 'idle', `B reason=${rB.reason}`);
  const evsB = eventsOf(wsA);
  const bootB = lastOf(evsB, 'boot.digest');
  assert.equal(bootB.data.resumed, null, '新 session 的 resumed 为 null');
  assert.deepEqual(bootB.data.activeModes, ['coding']);
  assert.ok(bootB.data.injected.constraintEventIds.includes(constraintEv.id));
  assert.ok(bootB.data.injected.toolVersions.some((t) => t.name === 'jsonq' && t.version === '1.0.0' && t.state === 'trial'));
  assert.ok(bootB.data.injected.experiences.normal.includes(manualExp.data.experienceId));
  assert.ok(bootB.data.injected.experiences.auto.includes(autoExp.data.experienceId));
  assert.equal(bootB.data.injected.addenda.length, 1);
  assert.equal(bootB.data.injected.addenda[0].changeId, promptApplied.data.changeId);
  assert.ok(bootB.data.injected.openIntentIds.includes(openIntent2.data.intentId));
  const sysB = bCalls[0].system;
  assert.ok(sysB.includes(hintConstraint), '约束原文');
  assert.ok(sysB.includes('只允许读工作区内的文件'));
  assert.ok(sysB.includes('jsonq@1.0.0 state=trial'), '工具版本');
  assert.ok(sysB.includes(manualExp.data.experienceId), '手动经验头部');
  assert.ok(!sysB.includes('手动经验正文不应注入'), '手动经验不注入正文');
  assert.ok(sysB.includes(`- [auto] ${autoExp.data.experienceId}`), '自动经验只列 ID');
  assert.ok(!sysB.includes(autoExp.data.text), '自动经验正文不注入');
  assert.ok(sysB.includes('提示词补丁：优先使用 jsonq。'), '补丁摘要/正文');
  assert.ok(sysB.includes('保持开放意图') || sysB.includes(openIntent2.data.intentId), '开放 intent');
  assert.ok(sysB.includes('activeModes: coding'));
  assert.deepEqual(bCalls[0].messages.map((m) => m.role), ['user'], 'B 首调不重放旧对话');
  // B 的 jsonq 动作 met
  const bStart = lastOf(evsB, 'run.started');
  const bAct = ofType(evsB, 'action.registered').find((e) => e.runId === bStart.runId);
  assert.ok(bAct && bAct.data.args.command.startsWith('jsonq'));
  assert.equal(ofType(evsB, 'expectation.evaluated').find((e) => e.data.actionId === bAct.data.actionId).data.verdict, 'met');
  // 删除 views 后 boot 预演结果一致
  const p1 = JSON.parse(runCli(['boot', '--workspace', wsA, '--json'], { ws: wsA }).stdout);
  fs.mkdirSync(path.join(wsA, '.rsi', 'views'), { recursive: true });
  fs.writeFileSync(path.join(wsA, '.rsi', 'views', 'x.json'), '{}');
  fs.rmSync(path.join(wsA, '.rsi', 'views'), { recursive: true, force: true });
  const p2 = JSON.parse(runCli(['boot', '--workspace', wsA, '--json'], { ws: wsA }).stdout);
  assert.equal(p1.digestSha256, p2.digestSha256);
  assert.equal(p1.systemSha256, p2.systemSha256);
  assert.equal(p1.text, p2.text);
});

test('--continue：resumed{previousRunId,endStatus,endedAt}、开放 intent、未知动作入 boot；不重放旧消息、unknown 不重跑', async () => {
  const ws = makeWs(root, 'resume');
  const dir = path.join(ws, '.rsi');
  const l = await openLedger({ dir, workspace: ws });
  const actor = { kind: 'kernel', id: 'main' };
  const sid = 'ses-resume-old';
  const rid = 'run-resume-old';
  l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '续跑目标', createdBy: 'human', channel: 'cli' }, sessionId: sid, runId: null });
  l.append({ type: 'human.hint', actor: { kind: 'human', id: 'cli' }, data: { kind: 'constraint', text: '工作区持久约束', persistence: 'workspace', channel: 'cli', verified: true }, sessionId: sid, runId: null });
  l.append({ type: 'intent.created', actor, data: { intentId: 'int-aaaaaaaa-00000001', title: '续跑后的开放意图', state: 'open', expectedObservation: 'x' }, sessionId: sid, runId: rid });
  l.append({ type: 'run.started', actor, sessionId: sid, runId: rid, data: { goal: '续跑目标', parentRunId: null, previousRunId: null, resumed: false, workspace: ws.replace(/\\/g, '/'), workspaceId: l.workspaceId, platform: process.platform, nodeVersion: process.version, bashPath: 'bash', configSha: `sha256:${'1'.repeat(64)}`, promptSetSha: `sha256:${'2'.repeat(64)}`, model: 'test-model', budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, activeModes: [] } });
  l.append({ type: 'turn.started', actor, data: { turn: 1, model: 'test-model', approxInputTokens: 1 }, sessionId: sid, runId: rid });
  l.append({ type: 'model.response', actor, data: { turn: 1, finishReason: 'tool_calls', text: '', toolCalls: [{ callIndex: 0, callId: 'old-call', name: 'bash', arguments: { command: 'echo old-action', expect: { statement: 'x' } } }], usage: { input: 1, output: 1 } }, sessionId: sid, runId: rid });
  l.append({ type: 'action.registered', actor, data: { actionId: 'act-aaaaaaaa-00000001', turn: 1, callIndex: 0, callId: 'old-call', tool: 'bash', args: { command: 'echo old-action', expect: { statement: 'x' }, cwd: null, timeoutMs: 1000 }, cwd: ws.replace(/\\/g, '/'), timeoutMs: 1000, envDigest: `sha256:${'3'.repeat(64)}` }, sessionId: sid, runId: rid });
  l.close();

  const captured = captureModel(createScriptedModel([{ text: '续跑完成' }]));
  const res = await runAgent({ workspace: ws, config: cfg(ws), model: captured.model, continue: true });
  assert.equal(res.status, 'idle', res.reason);
  const evs = eventsOf(ws);
  // 旧 run 恢复为 failed/interrupted，补 unknown
  const oldEnd = ofType(evs, 'run.ended').find((e) => e.runId === rid);
  assert.equal(oldEnd.data.status, 'failed');
  assert.equal(oldEnd.data.reason, 'interrupted');
  const unknownExec = ofType(evs, 'action.executed').find((e) => e.data.actionId === 'act-aaaaaaaa-00000001');
  assert.equal(unknownExec.data.outcome, 'unknown');
  assert.equal(ofType(evs, 'action.registered').filter((e) => e.data.actionId === 'act-aaaaaaaa-00000001').length, 1, 'unknown 动作不重跑');
  const boot = lastOf(evs, 'boot.digest');
  assert.equal(boot.data.resumed.sessionId, sid);
  assert.equal(boot.data.resumed.previousRunId, rid);
  assert.equal(boot.data.resumed.endStatus, 'failed');
  assert.ok(typeof boot.data.resumed.endedAt === 'string');
  assert.ok(boot.data.injected.openIntentIds.includes('int-aaaaaaaa-00000001'));
  assert.ok(boot.data.injected.unknownActionIds.includes('act-aaaaaaaa-00000001'));
  const sys = captured.calls[0].system;
  assert.ok(sys.includes('续跑目标'));
  assert.ok(sys.includes('工作区持久约束'));
  assert.ok(sys.includes('续跑后的开放意图'));
  assert.ok(sys.includes('act-aaaaaaaa-00000001'));
  assert.ok(sys.includes('结果未知'));
  assert.deepEqual(captured.calls[0].messages.map((m) => m.role), ['user'], '不重放旧消息/摘要');
  const newStart = lastOf(evs, 'run.started');
  assert.equal(newStart.data.resumed, true);
  assert.equal(newStart.data.previousRunId, rid);
});

test('checkpoint：checkpointEvery 触发 run 内 checkpoint，run.ended 后再写一条；checkpoint 之后尾部校验成功；checkpoint 前篡改可启动但 verify --full 退出 1', async () => {
  const ws = makeWs(root, 'checkpoint');
  const model = createScriptedModel([...Array.from({ length: 8 }, (_, i) => ({ toolCalls: [bashCall(`c${i}`, 'true', { statement: 'x', assertions: [{ type: 'exit_eq', value: 0 }] })] })), { text: '完成' }]);
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws, { civilization: { checkpointEvery: 64 } }),
    model,
    goal: 'checkpoint 目标',
    hints: [{ kind: 'directive', text: 'checkpoint 提示', persistence: 'session' }],
  });
  assert.equal(res.status, 'idle', res.reason);
  let evs = eventsOf(ws);
  const cps = ofType(evs, 'ledger.checkpoint');
  assert.ok(cps.length >= 2, `应有 run 内与 run 结束 checkpoint，实际 ${cps.length}`);
  const runEnd = lastOf(evs, 'run.ended');
  const lastCp = cps.at(-1);
  assert.equal(lastCp.data.upToSeq, runEnd.seq);
  assert.equal(lastCp.data.upToHash, runEnd.hash);
  assert.equal(lastCp.data.eventCount, runEnd.seq + 1);
  assert.ok(cps.some((c) => c.data.upToSeq < runEnd.seq), 'run 内应有较早 checkpoint');
  // 重启从最近 checkpoint 校验尾部成功
  const r2 = await runAgent({ workspace: ws, config: cfg(ws, { civilization: { checkpointEvery: 64 } }), model: createScriptedModel([{ text: '重启' }]), continue: true });
  assert.equal(r2.status, 'idle', r2.reason);

  // checkpoint 之后的尾段：末行半行 → 启动截尾并写 ledger.repaired
  const file = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
  const partial = '{"v":1,"seq":999999,"type":"action.regis';
  fs.appendFileSync(file, partial);
  const r3 = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '修复' }]), continue: true });
  assert.equal(r3.status, 'idle', r3.reason);
  evs = eventsOf(ws);
  assert.ok(ofType(evs, 'ledger.repaired').some((e) => e.data.droppedBytes === Buffer.byteLength(partial)));

  // 中间篡改（checkpoint 前、非锚点事件）：正常启动可用 checkpoint 少查；verify --full 必须退出 1
  evs = eventsOf(ws);
  const lastCp2 = ofType(evs, 'ledger.checkpoint').at(-1);
  const hint = ofType(evs, 'human.hint')[0];
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const idx = lines.findIndex((line) => JSON.parse(line).seq === hint.seq);
  assert.ok(idx > 0);
  const tampered = JSON.parse(lines[idx]);
  tampered.data.text = '篡改后的提示';
  lines[idx] = JSON.stringify(tampered); // 不重算 hash
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  const verify = runCli(['verify', '--workspace', ws, '--full'], { ws });
  assert.equal(verify.status, 1);
  assert.match(verify.stderr, /校验失败/);
  // 正常启动（openLedger checkpoint 快启）：可启动；不应因 checkpoint 之前被跳过区间而在启动时拒绝
  const r4 = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '篡改后仍启动' }]), continue: true });
  assert.equal(r4.status, 'idle', r4.reason);
  assert.ok(verify === verify); // no-op
  void lastCp2;
});

test('内核完整性：改内核文件 → kernel.integrity{ok:false,mismatches} 且 exit/拒绝启动、无 session/run/boot；--allow-kernel-drift 留痕继续；还原后正常', () => {
  // 当前仓库清单应一致
  const current = checkKernelIntegrity({ installRoot: REPO_ROOT });
  assert.equal(current.ok, true, JSON.stringify(current.mismatches));
  const install = copyInstallRoot('install-drift');
  const loopFile = path.join(install, 'src', 'kernel', 'loop.mjs');
  const original = fs.readFileSync(loopFile, 'utf8');
  fs.writeFileSync(loopFile, `${original}\n// drift for test\n`, 'utf8');
  const ws = makeWs(root, 'drift-ws');
  const r1 = runScriptedInRoot(install, ws);
  assert.equal(r1.status, 1, `stdout=${r1.stdout} stderr=${r1.stderr}`);
  let out;
  try {
    out = JSON.parse(r1.stdout.trim().split('\n').pop());
  } catch {
    out = null;
  }
  assert.ok(out && out.error === 'KERNEL_DRIFT', r1.stdout + r1.stderr);
  let evs = eventsOf(ws);
  const ki = lastOf(evs, 'kernel.integrity');
  assert.equal(ki.data.ok, false);
  assert.ok(ki.data.mismatches.some((m) => m.path === 'src/kernel/loop.mjs'));
  assert.equal(ki.data.override, false);
  assert.equal(ofType(evs, 'session.started').length, 0);
  assert.equal(ofType(evs, 'run.started').length, 0);
  assert.equal(ofType(evs, 'boot.digest').length, 0);

  // --allow-kernel-drift：写 override:true 并继续
  const r2 = runScriptedInRoot(install, ws, { allowKernelDrift: true });
  assert.equal(r2.status, 0, `stdout=${r2.stdout} stderr=${r2.stderr}`);
  evs = eventsOf(ws);
  const ki2 = lastOf(evs, 'kernel.integrity');
  assert.equal(ki2.data.override, true);
  assert.equal(ki2.data.ok, false);
  assert.ok(ki2.data.mismatches.length >= 1);
  assert.ok(ofType(evs, 'session.started').length >= 1);
  assert.ok(ofType(evs, 'boot.digest').length >= 1);

  // 还原后正常（ok:true, override:false）
  fs.writeFileSync(loopFile, original, 'utf8');
  const ws2 = makeWs(root, 'drift-ws2');
  const r3 = runScriptedInRoot(install, ws2);
  assert.equal(r3.status, 0, `stdout=${r3.stdout} stderr=${r3.stderr}`);
  evs = eventsOf(ws2);
  const ki3 = lastOf(evs, 'kernel.integrity');
  assert.equal(ki3.data.ok, true);
  assert.equal(ki3.data.override, false);
  assert.ok(ofType(evs, 'boot.digest').length >= 1);
});

test('B3：base 超过 4096 UTF-8 字节或缺失时，加载阶段拒绝启动（重算 manifest 后也不得写 session/run/boot）', () => {
  // 超限：7385 字节 base + 重算 manifest
  const installBig = copyInstallRoot('install-base-big');
  fs.writeFileSync(path.join(installBig, 'prompts', 'base.md'), 'x'.repeat(7385), 'utf8');
  const manifestBig = buildKernelManifest(installBig);
  fs.writeFileSync(path.join(installBig, 'manifest.json'), `${JSON.stringify(manifestBig, null, 2)}\n`, 'utf8');
  const wsBig = makeWs(root, 'base-big-ws');
  const rBig = runScriptedInRoot(installBig, wsBig);
  assert.equal(rBig.status, 1, `stdout=${rBig.stdout} stderr=${rBig.stderr}`);
  let outBig = null;
  try {
    outBig = JSON.parse(rBig.stdout.trim().split('\n').pop());
  } catch {
    outBig = null;
  }
  assert.ok(outBig, rBig.stdout + rBig.stderr);
  assert.equal(outBig.error, 'BASE_PROMPT_TOO_LARGE');
  assert.match(outBig.message, /4096/);
  let evs = eventsOf(wsBig);
  assert.equal(ofType(evs, 'session.started').length, 0);
  assert.equal(ofType(evs, 'run.started').length, 0);
  assert.equal(ofType(evs, 'boot.digest').length, 0);
  // 缺失：base 不存在，重算 manifest（清单不再含 base）后加载仍拒绝
  const installMissing = copyInstallRoot('install-base-missing');
  fs.rmSync(path.join(installMissing, 'prompts', 'base.md'));
  const manifestMissing = buildKernelManifest(installMissing);
  fs.writeFileSync(path.join(installMissing, 'manifest.json'), `${JSON.stringify(manifestMissing, null, 2)}\n`, 'utf8');
  const wsMissing = makeWs(root, 'base-missing-ws');
  const rMissing = runScriptedInRoot(installMissing, wsMissing);
  assert.equal(rMissing.status, 1, `stdout=${rMissing.stdout} stderr=${rMissing.stderr}`);
  let outMissing = null;
  try {
    outMissing = JSON.parse(rMissing.stdout.trim().split('\n').pop());
  } catch {
    outMissing = null;
  }
  assert.ok(outMissing, rMissing.stdout + rMissing.stderr);
  assert.equal(outMissing.error, 'BASE_PROMPT_INVALID');
  evs = eventsOf(wsMissing);
  assert.equal(ofType(evs, 'session.started').length, 0);
  assert.equal(ofType(evs, 'run.started').length, 0);
  assert.equal(ofType(evs, 'boot.digest').length, 0);
});

function snapshotTree(ws) {
  const out = {};
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) out[r] = sha256Tag(fs.readFileSync(abs));
    }
  };
  walk(ws, '');
  return out;
}

test('CLI 只读/兼容：boot/status --boot/recall 前后文件字节不变、不创建 .rsi；status --json 含 prompts/memory/boot/扩展 experiences', async () => {
  const ws = makeWs(root, 'readonly');
  fs.writeFileSync(path.join(ws, '.rsi-placeholder'), '');
  const r = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '完成' }]), goal: '只读命令' });
  assert.equal(r.status, 'idle');
  fs.unlinkSync(path.join(ws, '.rsi-placeholder'));
  const before = snapshotTree(ws);
  for (const args of [
    ['boot', '--workspace', ws, '--json'],
    ['status', '--workspace', ws, '--boot', '--json'],
    ['recall', '只读', '--workspace', ws, '--json'],
    ['experience', 'list', '--workspace', ws, '--json'],
    ['prompt', 'list', '--workspace', ws, '--json'],
    ['memory', 'list', '--workspace', ws, '--json'],
  ]) {
    const rr = runCli(args, { ws });
    assert.equal(rr.status, 0, `${args.join(' ')}: ${rr.stderr}`);
  }
  const after = snapshotTree(ws);
  assert.deepEqual(after, before, '只读命令不得改工作区文件');

  const st = runCli(['status', '--workspace', ws, '--json'], { ws });
  assert.equal(st.status, 0, st.stderr);
  const payload = JSON.parse(st.stdout);
  assert.ok(payload.prompts && 'promptSetSha' in payload.prompts && 'basePromptSha' in payload.prompts && Array.isArray(payload.prompts.active));
  assert.ok(payload.memory && 'snapshotId' in payload.memory && Array.isArray(payload.memory.files));
  assert.ok(payload.boot && 'lastDigestSeq' in payload.boot && Array.isArray(payload.boot.sections));
  assert.ok(Array.isArray(payload.experiences));
  assert.ok(Array.isArray(payload.human.pending));
  const stBoot = JSON.parse(runCli(['status', '--workspace', ws, '--boot', '--json'], { ws }).stdout);
  assert.ok(typeof stBoot.boot.text === 'string' && stBoot.boot.text.length > 0);

  // 空工作区只读命令不创建 .rsi
  const empty = makeWs(root, 'readonly-empty');
  for (const args of [
    ['status', '--workspace', empty, '--json'],
    ['recall', 'x', '--workspace', empty, '--json'],
    ['boot', '--workspace', empty, '--json'],
    ['memory', 'list', '--workspace', empty, '--json'],
  ]) {
    const rr = runCli(args, { ws: empty });
    assert.equal(rr.status, 0, `${args.join(' ')}: ${rr.stderr}`);
  }
  assert.ok(!fs.existsSync(path.join(empty, '.rsi')));
  // 坏账本 exit 1
  const bad = makeWs(root, 'bad-ledger');
  fs.mkdirSync(path.join(bad, '.rsi', 'ledger'), { recursive: true });
  fs.writeFileSync(path.join(bad, '.rsi', 'ledger', 'events-000001.jsonl'), 'not-json\n', 'utf8');
  assert.equal(runCli(['recall', 'x', '--workspace', bad, '--json'], { ws: bad }).status, 1);
  assert.equal(runCli(['boot', '--workspace', bad, '--json'], { ws: bad }).status, 1);
  assert.equal(runCli(['status', '--workspace', bad, '--json'], { ws: bad }).status, 1, 'status 对坏账本只读报告并退出 1');
  void normalizeConfig;
  void canonicalize;
  void inspectLedger;
});

test('P0-1 人类队列并集：宿主启动类/未知 kind 保留 pending 不 quarantine，status 可见；已支持的 prompt.apply 被正常消费', async () => {
  const ws = makeWs(root, 'human-pending');
  const r = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '初始化' }]), goal: '人类队列' });
  assert.equal(r.status, 'idle');
  const dir = path.join(ws, '.rsi', 'human');
  fs.mkdirSync(dir, { recursive: true });
  const base = (commandId, kind, payload = {}) => ({
    schema: 'rsi.human/1',
    commandId,
    kind,
    createdAt: new Date().toISOString(),
    origin: 'file',
    channel: 'file',
    source: 'file',
    confirmed: false,
    payload,
  });
  const hostId = 'cmd-0000000000000001-aaaaaaaa';
  const unknownId = 'cmd-0000000000000002-bbbbbbbb';
  const supportedId = 'cmd-0000000000000003-cccccccc';
  fs.writeFileSync(path.join(dir, `${hostId}.json`), JSON.stringify(base(hostId, 'session.new', { goal: 'future' })), 'utf8');
  fs.writeFileSync(path.join(dir, `${unknownId}.json`), JSON.stringify(base(unknownId, 'totally.unknown', { x: 1 })), 'utf8');
  fs.writeFileSync(path.join(dir, `${supportedId}.json`), JSON.stringify(base(supportedId, 'prompt.apply', { changeId: 'chg-aaaaaaaa-00000000' })), 'utf8');
  const r2 = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '继续' }]), continue: true });
  assert.equal(r2.status, 'idle', r2.reason);
  // 宿主启动类与未知 kind 保留 pending，不被 quarantine
  assert.ok(fs.existsSync(path.join(dir, `${hostId}.json`)));
  assert.ok(fs.existsSync(path.join(dir, `${unknownId}.json`)));
  assert.ok(!fs.existsSync(path.join(dir, 'quarantine', `${hostId}.json`)));
  assert.ok(!fs.existsSync(path.join(dir, 'quarantine', `${unknownId}.json`)));
  // 已支持的 prompt.apply 被消费到 processed（目标不存在 → human.command rejected）
  assert.ok(fs.existsSync(path.join(dir, 'processed', `${supportedId}.json`)));
  const evs = eventsOf(ws);
  assert.equal(ofType(evs, 'human.command').filter((e) => e.data.commandId === hostId || e.data.commandId === unknownId).length, 0);
  const cmd = ofType(evs, 'human.command').find((e) => e.data.commandId === supportedId);
  assert.ok(cmd && cmd.data.result === 'rejected');
  const st = JSON.parse(runCli(['status', '--workspace', ws, '--json'], { ws }).stdout);
  const pending = st.human.pending;
  assert.ok(pending.some((h) => h.commandId === hostId && h.supported === false && h.known === true));
  assert.ok(pending.some((h) => h.commandId === unknownId && h.supported === false && h.known === false));
});
