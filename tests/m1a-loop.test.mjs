// M1a 验收 6/12：端到端自主闭环（违规动作 → intent → plan → publish → oracle met → trial → 3 次真实调用 → stable），以及文件证据请求捕获顺序。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveBash } from '../src/kernel/bash.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import {
  eventsOf,
  ofType,
  makeWs,
  writeOracleSuite,
  oracleConfig,
  ledgerModel,
  writeStagingTool,
  jsonqSource,
  submitRequest,
} from './m1a-helpers.mjs';
import { makeTempDir, removeTempDir, localConfig } from './helpers.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1a-loop');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

const bashCall = (callId, command, expect) => ({ callId, name: 'bash', arguments: { command, expect } });

test('端到端自主闭环：violated → intent → plan → publish → oracle met → trial → 3 次经 PATH 调用 → 自动 stable', async () => {
  const ws = makeWs(root, 'e2e');
  const suiteDir = makeWs(root, 'e2e-suite');
  writeOracleSuite(suiteDir, {
    tool: 'jsonq',
    tasks: [
      { id: 'a', args: ['[1,2,3]'], expectStdout: '3' },
      { id: 'b', args: ['[]'], expectStdout: '0' },
      { id: 'c', args: ['[1,2,3,4,5]'], expectStdout: '5' },
    ],
    negatives: 1,
  });
  const oracle = { suiteId: 'suite-e2e', argv: ['node', 'suite.mjs'], cwd: suiteDir, files: ['suite.mjs'], timeoutMs: 30000 };
  const model = ledgerModel(ws, (step, { events }) => {
    if (step === 1) {
      return { toolCalls: [bashCall('c1', 'echo hello', { statement: '预期失败', assertions: [{ type: 'stdout_contains', value: 'nope' }] })] };
    }
    if (step === 2) {
      const violated = ofType(events, 'expectation.evaluated').find((e) => e.data.verdict === 'violated');
      return {
        toolCalls: [
          bashCall('c2', `rsi intent create --title "add jsonq" --trigger expectation_violated --ref ${violated.data.actionId}`, {
            statement: 'intent 请求提交',
            assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^req-' }],
          }),
        ],
      };
    }
    if (step === 3) {
      const intent = ofType(events, 'intent.created').at(-1);
      writeStagingTool(ws, { name: 'jsonq', version: '1.0.0', intentId: intent.data.intentId, source: jsonqSource() });
      return {
        toolCalls: [
          bashCall(
            'c3',
            `rsi verify plan --intent ${intent.data.intentId} --tool jsonq --mode oracle --suite suite-e2e && rsi tool publish jsonq 1.0.0`,
            { statement: 'plan 与 publish 请求提交', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^req-' }] },
          ),
        ],
      };
    }
    if (step <= 6) {
      return {
        toolCalls: [
          bashCall(`c${step}`, `jsonq '[1,2,3]'`, {
            statement: '输出 3',
            assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^3$' }],
          }),
        ],
      };
    }
    return { text: '完成' };
  });
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 20, wallClockMs: 120000 } }),
    model,
    goal: '端到端工具闭环',
    hints: [{ kind: 'constraint', text: '只读检查', persistence: 'session' }],
    m1aConfig: { eval: { oracles: [oracle], trialStableUses: 3 } },
  });
  assert.equal(res.status, 'idle', `status=${res.status} reason=${res.reason}`);
  assert.equal(res.actions, 6);
  const evs = eventsOf(ws);
  // 无 human.* 权威事件、无审批等待
  for (const t of ['human.veto', 'human.command']) assert.equal(ofType(evs, t).length, 0);
  // 触发链与 oracle 链顺序
  const idx = (type, pred = () => true) => evs.findIndex((e) => e.type === type && pred(e));
  const iPlan = idx('verification.plan');
  const iProp = idx('change.proposed');
  const iRun = idx('verification.run');
  const iEv = idx('evidence.recorded', (e) => e.data.kind === 'verification');
  const iVerdict = idx('verification.verdict');
  const iAdopt = idx('change.adopted');
  const iIntState = idx('intent.state', (e) => e.data.to === 'satisfied');
  const iLife = idx('tool.lifecycle', (e) => e.data.to === 'trial');
  assert.ok(iPlan < iProp && iProp < iRun && iRun < iEv && iEv < iVerdict && iVerdict < iAdopt && iAdopt < iIntState && iIntState < iLife, 'oracle 采纳链写序');
  const plan = ofType(evs, 'verification.plan')[0];
  assert.equal(plan.data.mode, 'oracle');
  assert.equal(plan.data.oracle.suiteId, 'suite-e2e');
  assert.match(plan.data.oracle.suiteSha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(plan.data.baseline, null);
  const adopt = ofType(evs, 'change.adopted')[0];
  assert.equal(adopt.data.oracleMet, true);
  assert.equal(adopt.data.stage, 'trial');
  const verdict = ofType(evs, 'verification.verdict')[0];
  assert.equal(verdict.data.verdict, 'met');
  assert.equal(verdict.data.decidedBy, 'kernel-eval');
  // 自动经验：仅 oracle 采纳时一条 index-only
  const autoExps = ofType(evs, 'experience.recorded').filter((e) => e.data.origin?.type === 'auto-change');
  assert.equal(autoExps.length, 1);
  assert.equal(autoExps[0].data.inject, 'index-only');
  assert.equal(autoExps[0].data.kind, 'auto-change');
  assert.equal(autoExps[0].data.origin.changeId, adopt.data.changeId);
  assert.ok(autoExps[0].data.evidenceIds.length > 0);
  assert.equal(autoExps[0].actor.kind, 'kernel');

  // 恰好 3 次 tool.invoked，全部由 runner 请求产生（requestId 前缀 req-），stateAtInvoke=trial
  const inv = ofType(evs, 'tool.invoked').filter((e) => e.data.tool === 'jsonq');
  assert.equal(inv.length, 3);
  for (const e of inv) {
    assert.equal(e.data.version, '1.0.0');
    assert.equal(e.data.stateAtInvoke, 'trial');
    assert.equal(e.data.outcome, 'completed');
    assert.equal(e.data.exitCode, 0);
    assert.equal(e.data.actionVerdict, 'met');
    assert.match(e.data.requestId, /^req-\d{16}-[0-9a-f]{8}$/);
    assert.ok(evs.some((x) => x.type === 'submission.rejected' && x.data.requestId === e.data.requestId) === false);
  }
  // stable 升级事件
  const stable = ofType(evs, 'tool.lifecycle').filter((e) => e.data.to === 'stable');
  assert.equal(stable.length, 1);
  assert.equal(stable[0].data.from, 'trial');
  assert.equal(stable[0].data.reason, 'trial_criteria_met');
  assert.equal(stable[0].data.trialUses, 3);
  // 最后一个 registry swap 指向 stable，且 swap 前有 lifecycle
  const swaps = ofType(evs, 'tool.registry.swapped');
  const lastSwap = swaps.at(-1);
  assert.equal(lastSwap.data.entries.jsonq.version, '1.0.0');
  assert.equal(lastSwap.data.entries.jsonq.state, 'stable');
  assert.ok(idx('tool.lifecycle', (e) => e.data.to === 'stable') < lastSwap.seq, 'stable 之后有 registry.swapped');
  // intent satisfied / 工具 shim 文件存在
  assert.equal(ofType(evs, 'intent.state').filter((e) => e.data.to === 'satisfied').length, 1);
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'bin', 'jsonq')));
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'bin', 'rsi')));
  // verification.run 只有聚合
  const run = ofType(evs, 'verification.run')[0];
  assert.ok(!JSON.stringify(run.data).includes('"tasks":'));
  assert.equal(run.data.candidateResult.passed, 3);
  assert.equal(run.data.candidateResult.total, 3);
});

test('文件证据请求：合法文件在 action.executed 前捕获；越界条目被拒但合法条目仍捕获；请求移入 processed', async () => {
  const ws = makeWs(root, 'file-evidence');
  const command = [
    "node -e 'const fs=require(\"fs\");const id=process.env.RSI_ACTION_ID;",
    'fs.mkdirSync("out",{recursive:true});fs.writeFileSync("out/report.txt","file-evidence-body");',
    'fs.mkdirSync(".rsi/evidence-requests",{recursive:true});const p=".rsi/evidence-requests/"+id;',
    'fs.writeFileSync(p+".tmp",JSON.stringify({schema:"rsi.evidence-request/1",actionId:id,files:[{path:"out/report.txt",label:"report"},{path:"../escape.txt"},{path:"out/missing.txt"}]}));',
    'fs.renameSync(p+".tmp",p+".json");\'',
  ].join('');
  const model = ledgerModel(ws, (step) => {
    if (step === 1) {
      return {
        toolCalls: [
          bashCall('c1', command, {
            statement: '写文件与证据请求',
            assertions: [{ type: 'exit_eq', value: 0 }, { type: 'file_exists', path: 'out/report.txt' }],
          }),
        ],
      };
    }
    return { text: '完成' };
  });
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 60000 } }),
    model,
    goal: '文件证据',
  });
  assert.equal(res.status, 'idle', `status=${res.status} reason=${res.reason}`);
  const evs = eventsOf(ws);
  const actionId = ofType(evs, 'action.registered')[0].data.actionId;
  const stdoutEv = evs.findIndex((e) => e.type === 'evidence.recorded' && e.data.kind === 'stdout');
  const stderrEv = evs.findIndex((e) => e.type === 'evidence.recorded' && e.data.kind === 'stderr');
  const fileEv = evs.findIndex((e) => e.type === 'evidence.recorded' && e.data.kind === 'file');
  const executed = evs.findIndex((e) => e.type === 'action.executed');
  const evaluated = evs.findIndex((e) => e.type === 'expectation.evaluated');
  const rejected = evs.findIndex((e) => e.type === 'submission.rejected' && e.data.kind === 'evidence-request');
  assert.ok(stdoutEv < stderrEv && stderrEv < fileEv && fileEv < executed && executed < evaluated && evaluated < rejected, '写序：stdout→stderr→file→executed→evaluated→evidence rejection');
  const file = evs[fileEv];
  assert.equal(file.data.actionId, actionId);
  assert.equal(file.data.label, 'report');
  assert.equal(file.data.sourcePath, 'out/report.txt');
  assert.equal(file.data.bytes, Buffer.byteLength('file-evidence-body'));
  assert.equal(file.data.sha256, sha256Tag('file-evidence-body'));
  const hex = file.data.sha256.slice(7);
  assert.equal(fs.readFileSync(path.join(ws, '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`), 'utf8'), 'file-evidence-body');
  const rej = evs[rejected];
  assert.equal(rej.data.requestId, null);
  assert.equal(rej.data.actionId, actionId);
  assert.ok(rej.data.errors.some((e) => e.includes('escape.txt')));
  assert.ok(rej.data.errors.some((e) => e.includes('missing.txt')));
  // 请求文件已移入 processed，且不会在下次启动重放
  assert.ok(fs.existsSync(path.join(ws, '.rsi', 'evidence-requests', 'processed', `${actionId}.json`)));
  assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'evidence-requests', `${actionId}.json`)));
  // 只有合法条目落 blob
  assert.equal(ofType(evs, 'evidence.recorded').filter((e) => e.data.kind === 'file').length, 1);
  assert.equal(ofType(evs, 'evidence.recorded').filter((e) => e.data.kind === 'stdout' || e.data.kind === 'stderr').length, 2);
});
