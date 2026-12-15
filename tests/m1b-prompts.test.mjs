// M1b 提示词补丁：trial/oracle、热加载、回滚/重启用、保留 section、文件校验、human veto。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, localConfig, makeWs, eventsOf, ofType, lastOf, runCli, bashCall } from './m1b-helpers.mjs';

let root;
let bashPath;

before(async () => {
  root = makeTempDir('m1b-prompt');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function cfg(ws, overrides = {}) {
  return localConfig(ws, { bash: { path: bashPath }, budget: { maxTurns: 20, maxActions: 20, wallClockMs: 120000 }, ...overrides });
}

function captureModel(responses) {
  const base = createScriptedModel(responses);
  const calls = [];
  return {
    calls,
    model: {
      name: 'capture',
      async complete(req, opts) {
        calls.push(req);
        return base.complete(req, opts);
      },
    },
  };
}

function writeSuite(dir, { passMarker = 'GOOD' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const script = `import fs from 'node:fs';
const cand = fs.readFileSync(process.env.RSI_PROMPT_CANDIDATE, 'utf8');
const section = process.env.RSI_PROMPT_SECTION;
const ok = cand.includes(${JSON.stringify(passMarker)});
console.log('RSI_ORACLE_RESULT ' + JSON.stringify({ schema: 'rsi.oracle-result/1', passed: ok ? 1 : 0, total: 1, tasks: [{ id: section || 't', ok }], negative: { total: 1, failed: 1 } }));
`;
  fs.writeFileSync(path.join(dir, 'suite.mjs'), script, 'utf8');
}

function promptOracle(suiteId, suiteDir) {
  return { suiteId, kind: 'prompt', argv: ['node', 'suite.mjs'], cwd: suiteDir, files: ['suite.mjs'], timeoutMs: 30000 };
}

async function runPromptFlow(ws, { mode = 'trial', suiteId = null, oracle = null, candidate = 'GOOD patch body\n', suiteDir = null, tamperAfterPlan = false, hints = null } = {}) {
  fs.writeFileSync(path.join(ws, 'patch.md'), candidate, 'utf8');
  const calls = [];
  let tampered = false;
  const model = {
    name: 'prompt-flow',
    async complete(req) {
      calls.push({ system: req.system, messages: JSON.parse(JSON.stringify(req.messages)) });
      const evs = eventsOf(ws);
      const hint = evs.find((e) => e.type === 'human.hint');
      const intent = evs.find((e) => e.type === 'intent.created');
      const plan = evs.find((e) => e.type === 'verification.plan' && e.data.target?.kind === 'prompt');
      const proposed = evs.find((e) => e.type === 'change.proposed' && e.data.kind === 'prompt');
      if (!intent) {
        return { text: '', toolCalls: [bashCall('a1', `rsi intent create --title "改进工具提示" --trigger human_hint --ref ${hint.id}`, { statement: '建意图', assertions: [{ type: 'exit_eq', value: 0 }] })] };
      }
      if (!plan) {
        return {
          text: '',
          toolCalls: [
            bashCall('a2', `rsi verify plan --intent ${intent.data.intentId} --prompt tools --mode ${mode}${suiteId ? ` --suite ${suiteId}` : ''}`, {
              statement: '计划',
              assertions: [{ type: 'exit_eq', value: 0 }],
            }),
          ],
        };
      }
      if (!proposed) {
        if (tamperAfterPlan && !tampered) {
          tampered = true;
          fs.appendFileSync(path.join(suiteDir, 'suite.mjs'), '\n// tampered after plan\n');
        }
        return { text: '', toolCalls: [bashCall('a3', 'rsi prompt add --section tools --file patch.md', { statement: '提交补丁', assertions: [{ type: 'exit_eq', value: 0 }] })] };
      }
      return { text: 'flow 完成', toolCalls: [] };
    },
  };
  const m1aConfig = oracle ? { eval: { oracles: [oracle] } } : {};
  const res = await runAgent({
    workspace: ws,
    config: cfg(ws),
    model,
    m1aConfig,
    goal: '提示词补丁',
    hints: hints ?? [{ kind: 'correction', text: '改进提示', persistence: 'session' }],
  });
  return { res, calls };
}

test('trial：无 oracle 只 trial，change.adopted + prompt.applied(state=trial)，下一回合生效并写 system.assembled；不自动写经验', async () => {
  const ws = makeWs(root, 'trial');
  const baseBefore = fs.readFileSync(path.join(process.cwd(), 'prompts', 'base.md'), 'utf8');
  const { res, calls } = await runPromptFlow(ws, { mode: 'trial', candidate: 'TRIAL-PATCH-MARKER 只用于测试\n' });
  assert.equal(res.status, 'idle', `reason=${res.reason}`);
  const evs = eventsOf(ws);
  const adopted = ofType(evs, 'change.adopted')[0];
  assert.equal(adopted.data.kind, 'prompt');
  assert.equal(adopted.data.mode, 'trial');
  assert.equal(adopted.data.oracleMet, false);
  const applied = ofType(evs, 'prompt.applied')[0];
  assert.ok(applied);
  assert.equal(applied.data.action, 'apply');
  assert.equal(applied.data.state, 'trial');
  assert.equal(applied.data.section, 'tools');
  assert.equal(applied.data.actor ?? applied.actor.kind, 'kernel');
  assert.equal(applied.actor.kind, 'kernel');
  // addendum 文件与哈希
  const changeId = applied.data.changeId;
  const addPath = path.join(ws, '.rsi', 'prompts', 'addenda', `${changeId}.md`);
  assert.ok(fs.existsSync(addPath));
  assert.equal(sha256Tag(fs.readFileSync(addPath)), applied.data.addendumSha256);
  assert.equal(applied.data.addendumPath, `.rsi/prompts/addenda/${changeId}.md`);
  // 写序：change.adopted → prompt.applied；trial 不写自动经验
  const iAdopt = evs.findIndex((e) => e.type === 'change.adopted' && e.data.changeId === changeId);
  const iApplied = evs.findIndex((e) => e.type === 'prompt.applied' && e.data.changeId === changeId);
  assert.ok(iAdopt >= 0 && iApplied > iAdopt);
  assert.equal(ofType(evs, 'experience.recorded').filter((e) => e.data.origin?.type === 'auto-change').length, 0);

  // 热加载：补丁采纳前发出的模型请求不含补丁；采纳后下一回合 system 含补丁，且在 tools section、内核内容之后
  const beforeCall = calls.find((c) => !c.system.includes('TRIAL-PATCH-MARKER'));
  assert.ok(beforeCall, '采纳前应有不含补丁的请求');
  const afterCall = calls.find((c) => c.system.includes('TRIAL-PATCH-MARKER'));
  assert.ok(afterCall, '采纳后下一回合 system 应含补丁');
  const sys = afterCall.system;
  const toolsIdx = sys.indexOf('## tools\n');
  const patchIdx = sys.indexOf('TRIAL-PATCH-MARKER');
  const modesIdx = sys.indexOf('## modes\n');
  assert.ok(toolsIdx >= 0 && patchIdx > toolsIdx && patchIdx < modesIdx, '补丁应在 tools section 内且位于内核内容之后');
  assert.ok(sys.slice(0, sys.indexOf('## boot\n')).indexOf('TRIAL-PATCH-MARKER') === -1, '补丁不得进入 base/goal/constraints');
  assert.ok(!sys.slice(sys.indexOf('## bootstrap\n')).includes('TRIAL-PATCH-MARKER'), '补丁不得进入 bootstrap');
  assert.ok(sys.includes('<!-- rsi:addendum changeId='));
  // system.assembled 与 prompt.applied 的顺序
  const log = ofType(evs, 'system.assembled');
  const asm = log.find((e) => e.seq > applied.seq);
  assert.ok(asm, 'prompt.applied 之后应写 system.assembled');
  assert.equal(asm.data.reason, 'prompt.applied');
  assert.equal(asm.data.bootDigestRef.seq, lastOf(evs, 'boot.digest').seq);
  assert.ok(asm.data.sections.some((s) => s.name === 'tools'));
  // promptSetSha 变化且 basePromptSha 不变
  const boot = lastOf(evs, 'boot.digest');
  assert.equal(boot.data.basePromptSha, sha256Tag(baseBefore));
  assert.notEqual(applied.data.promptSetSha, boot.data.promptSetSha);
  // 回滚前置：最新 prompt.applied 生效
  const state = runCli(['prompt', 'list', '--workspace', ws, '--json'], { ws });
  assert.equal(state.status, 0, state.stderr);
  assert.ok(JSON.parse(state.stdout).active.some((a) => a.changeId === changeId && a.state === 'trial'));
  // base 文件未被修改
  assert.equal(fs.readFileSync(path.join(process.cwd(), 'prompts', 'base.md'), 'utf8'), baseBefore);
});

test('rollback/reapply 热加载：下一回合消失/恢复；写 prompt.applied rollback/reapply；system.assembled reason=rollback', async () => {
  const ws = makeWs(root, 'rollback');
  const { res } = await runPromptFlow(ws, { mode: 'trial', candidate: 'ROLLBACK-PATCH 内容\n' });
  assert.equal(res.status, 'idle');
  const evs = eventsOf(ws);
  const changeId = ofType(evs, 'prompt.applied')[0].data.changeId;
  // 终端 rollback → human 命令
  const rb = runCli(['prompt', 'rollback', changeId, '--reason', 'human_rollback', '--workspace', ws], { ws });
  assert.equal(rb.status, 0, rb.stderr);
  assert.match(rb.stdout.trim(), /^cmd-/);
  const cap1 = captureModel([{ text: '回滚后' }]);
  const r1 = await runAgent({ workspace: ws, config: cfg(ws), model: cap1.model, continue: true });
  assert.equal(r1.status, 'idle', r1.reason);
  assert.ok(!cap1.calls[0].system.includes('ROLLBACK-PATCH'), 'rollback 后下一回合 system 不再含补丁');
  let evs2 = eventsOf(ws);
  const rollEv = ofType(evs2, 'prompt.applied').find((e) => e.data.changeId === changeId && e.data.action === 'rollback');
  assert.ok(rollEv, '应写 prompt.applied rollback');
  assert.equal(rollEv.data.state, null);
  assert.equal(rollEv.data.reason, 'human_rollback');
  const asm = ofType(evs2, 'system.assembled').find((e) => e.seq > rollEv.seq);
  assert.ok(asm);
  assert.equal(asm.data.reason, 'rollback');
  // reapply
  const ap = runCli(['prompt', 'apply', changeId, '--reason', 'human_apply', '--workspace', ws], { ws });
  assert.equal(ap.status, 0, ap.stderr);
  const cap2 = captureModel([{ text: '重启用后' }]);
  const r2 = await runAgent({ workspace: ws, config: cfg(ws), model: cap2.model, continue: true });
  assert.equal(r2.status, 'idle', r2.reason);
  assert.ok(cap2.calls[0].system.includes('ROLLBACK-PATCH'), 'reapply 后下一回合 system 恢复补丁');
  evs2 = eventsOf(ws);
  const reEv = ofType(evs2, 'prompt.applied').find((e) => e.data.changeId === changeId && e.data.action === 'reapply');
  assert.ok(reEv);
  assert.equal(reEv.data.state, 'trial');
  // 已有 active 时 prompt apply 被拒（human.command result=rejected，不写新事件）
  const ap2 = runCli(['prompt', 'apply', changeId, '--workspace', ws], { ws });
  assert.equal(ap2.status, 0);
  const before = ofType(evs2, 'prompt.applied').length;
  const r3 = await runAgent({ workspace: ws, config: cfg(ws), model: createScriptedModel([{ text: '已生效' }]), continue: true });
  assert.equal(r3.status, 'idle');
  assert.equal(ofType(eventsOf(ws), 'prompt.applied').length, before);
  const rejCmd = lastOf(eventsOf(ws), 'human.command');
  assert.ok(rejCmd.data.result === 'rejected' || rejCmd.data.kind === 'prompt.apply');
});

test('human.veto 指向已采纳 prompt change → prompt.applied rollback(reason=human_veto)', async () => {
  const ws = makeWs(root, 'veto');
  const { res } = await runPromptFlow(ws, { mode: 'trial', candidate: 'VETO-PATCH 内容\n' });
  assert.equal(res.status, 'idle');
  const evs = eventsOf(ws);
  const changeId = ofType(evs, 'prompt.applied')[0].data.changeId;
  const v = runCli(['veto', '--change', changeId, '--reason', '不信任该补丁', '--workspace', ws], { ws });
  assert.equal(v.status, 0, v.stderr);
  const cap = captureModel([{ text: 'veto 后' }]);
  const r = await runAgent({ workspace: ws, config: cfg(ws), model: cap.model, continue: true });
  assert.equal(r.status, 'idle', r.reason);
  assert.ok(!cap.calls[0].system.includes('VETO-PATCH'));
  const evs2 = eventsOf(ws);
  const roll = ofType(evs2, 'prompt.applied').find((e) => e.data.changeId === changeId && e.data.action === 'rollback');
  assert.ok(roll);
  assert.equal(roll.data.reason, 'human_veto');
  assert.ok(ofType(evs2, 'human.veto').length >= 1);
});

test('保留 section 被拒（reserved_section）且不写 prompt.applied；非法文件名/超限/非 UTF-8/越界 CLI 退出 2', async () => {
  const ws = makeWs(root, 'reserved');
  fs.writeFileSync(path.join(ws, 'patch.md'), 'RESERVED-TRY\n', 'utf8');
  const reqIds = [];
  for (const section of ['base', 'goal', 'constraints', 'boot', 'state', 'bootstrap']) {
    const r = runCli(['prompt', 'add', '--section', section, '--file', 'patch.md', '--workspace', ws, '--json'], { ws });
    assert.equal(r.status, 0, `${section}: ${r.stderr}`);
    reqIds.push(JSON.parse(r.stdout).requestId);
  }
  const model = createScriptedModel([{ text: '处理拒绝' }]);
  const res = await runAgent({ workspace: ws, config: cfg(ws), model, goal: '保留 section 测试' });
  assert.equal(res.status, 'idle');
  const evs = eventsOf(ws);
  for (const id of reqIds) {
    const rej = ofType(evs, 'submission.rejected').find((e) => e.data.requestId === id);
    assert.ok(rej, `应拒绝 ${id}`);
    assert.equal(rej.data.reason, 'reserved_section');
  }
  assert.equal(ofType(evs, 'prompt.applied').length, 0);
  // 非法 section 名
  assert.equal(runCli(['prompt', 'add', '--section', 'Bad Name', '--file', 'patch.md', '--workspace', ws], { ws }).status, 2);
  assert.equal(runCli(['prompt', 'add', '--section', 'x', '--file', 'patch.md', '--workspace', ws], { ws }).status, 2);
  // 超 4096 字节
  fs.writeFileSync(path.join(ws, 'big.md'), 'x'.repeat(5000), 'utf8');
  assert.equal(runCli(['prompt', 'add', '--section', 'tools', '--file', 'big.md', '--workspace', ws], { ws }).status, 2);
  // 非 UTF-8
  fs.writeFileSync(path.join(ws, 'bad.md'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  assert.equal(runCli(['prompt', 'add', '--section', 'tools', '--file', 'bad.md', '--workspace', ws], { ws }).status, 2);
  // 越界
  assert.equal(runCli(['prompt', 'add', '--section', 'tools', '--file', '../outside.md', '--workspace', ws], { ws }).status, 2);
  // 符号链接（平台允许时）
  try {
    fs.symlinkSync(path.join(ws, 'patch.md'), path.join(ws, 'link.md'), 'file');
    assert.equal(runCli(['prompt', 'add', '--section', 'tools', '--file', 'link.md', '--workspace', ws], { ws }).status, 2);
  } catch {
    /* Windows 无权限创建符号链接时跳过 */
  }
  // 动作内 apply/rollback 退出 2
  const actId = 'act-00000000-00000001';
  assert.equal(runCli(['prompt', 'apply', 'chg-00000000-00000001', '--workspace', ws], { ws, actionId: actId }).status, 2);
  assert.equal(runCli(['prompt', 'rollback', 'chg-00000000-00000001', '--workspace', ws], { ws, actionId: actId }).status, 2);
  assert.equal(runCli(['memory', 'restore', 'mem-00000000-00000001', '--workspace', ws], { ws, actionId: actId }).status, 2);
});

test('oracle met：change.adopted(oracle)+prompt.applied(stable)+自动经验(index-only)；boot 只列 [auto] id 不注入正文', async () => {
  const ws = makeWs(root, 'oracle-met');
  const suiteDir = makeWs(root, 'suite-prompt-met');
  writeSuite(suiteDir);
  const oracle = promptOracle('suite-prompt-met', suiteDir);
  const { res, calls } = await runPromptFlow(ws, { mode: 'oracle', suiteId: 'suite-prompt-met', oracle, candidate: 'GOOD 通过验证的补丁\n', suiteDir });
  assert.equal(res.status, 'idle', `reason=${res.reason}`);
  const evs = eventsOf(ws);
  const adopted = ofType(evs, 'change.adopted')[0];
  assert.equal(adopted.data.mode, 'oracle');
  assert.equal(adopted.data.oracleMet, true);
  assert.equal(adopted.data.stage, 'stable');
  const applied = ofType(evs, 'prompt.applied')[0];
  assert.equal(applied.data.state, 'stable');
  const auto = ofType(evs, 'experience.recorded').filter((e) => e.data.origin?.type === 'auto-change');
  assert.equal(auto.length, 1);
  assert.equal(auto[0].data.kind, 'auto-change');
  assert.equal(auto[0].data.inject, 'index-only');
  assert.equal(auto[0].data.origin.changeId, adopted.data.changeId);
  assert.ok(auto[0].data.evidenceIds.length > 0);
  assert.equal(auto[0].actor.kind, 'kernel');
  assert.match(auto[0].data.contentSha256, /^sha256:[0-9a-f]{64}$/);
  // 写序：change.adopted → prompt.applied → auto experience
  const iAdopt = evs.findIndex((e) => e.type === 'change.adopted');
  const iApplied = evs.findIndex((e) => e.type === 'prompt.applied');
  const iAuto = evs.findIndex((e) => e.type === 'experience.recorded' && e.data.origin?.type === 'auto-change');
  assert.ok(iAdopt < iApplied && iApplied < iAuto);
  // 下一 run（新 session）boot 只列 auto id，不注入正文
  const cap = captureModel([{ text: '新会话' }]);
  const r2 = await runAgent({ workspace: ws, config: cfg(ws), model: cap.model, goal: '新会话看 boot' });
  assert.equal(r2.status, 'idle');
  const boot = lastOf(eventsOf(ws), 'boot.digest');
  assert.ok(boot.data.injected.experiences.auto.includes(auto[0].data.experienceId));
  const bootText = boot.data.text;
  assert.ok(bootText.includes(`- [auto] ${auto[0].data.experienceId}`));
  assert.ok(!bootText.includes('经 oracle 套件验证通过并采纳为 stable'), 'auto 经验正文不得进入 boot');
  assert.ok(cap.calls[0].system.includes(`- [auto] ${auto[0].data.experienceId}`));
  // verify plan/run/verdict 链存在
  assert.equal(ofType(evs, 'verification.verdict')[0].data.verdict, 'met');
  assert.ok(ofType(evs, 'evidence.recorded').some((e) => e.data.kind === 'verification'));
  void calls;
});

test('oracle violated → change.rejected 且无 active 补丁；oracle 文件在 plan 后被改 → 拒绝', async () => {
  // violated
  const ws = makeWs(root, 'oracle-bad');
  const suiteDir = makeWs(root, 'suite-prompt-bad');
  writeSuite(suiteDir);
  const oracle = promptOracle('suite-prompt-bad', suiteDir);
  const { res } = await runPromptFlow(ws, { mode: 'oracle', suiteId: 'suite-prompt-bad', oracle, candidate: 'BAD 不通过\n', suiteDir });
  assert.equal(res.status, 'idle', res.reason);
  let evs = eventsOf(ws);
  assert.ok(ofType(evs, 'change.rejected').length >= 1);
  assert.equal(ofType(evs, 'prompt.applied').length, 0);
  assert.equal(ofType(evs, 'experience.recorded').filter((e) => e.data.origin?.type === 'auto-change').length, 0);
  assert.equal(ofType(evs, 'verification.verdict')[0].data.verdict, 'violated');

  // 套件在 plan 后被改 → 不跑 oracle / 判 violated，不写 prompt.applied
  const ws2 = makeWs(root, 'oracle-tamper');
  const suiteDir2 = makeWs(root, 'suite-prompt-tamper');
  writeSuite(suiteDir2);
  const oracle2 = promptOracle('suite-prompt-tamper', suiteDir2);
  const { res: res2 } = await runPromptFlow(ws2, { mode: 'oracle', suiteId: 'suite-prompt-tamper', oracle: oracle2, candidate: 'GOOD 补丁\n', suiteDir: suiteDir2, tamperAfterPlan: true });
  assert.equal(res2.status, 'idle', res2.reason);
  evs = eventsOf(ws2);
  assert.equal(ofType(evs, 'prompt.applied').length, 0);
  const verdict = ofType(evs, 'verification.verdict').find((e) => e.data.verdict === 'violated');
  assert.ok(verdict);
  assert.equal(verdict.data.reason, 'oracle_hash_changed');
  assert.equal(ofType(evs, 'change.adopted').length, 0);
});
