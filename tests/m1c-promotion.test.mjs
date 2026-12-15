// M1c：晋升默认自主（成功/幂等/阈值负例/敏感扫描 fail-closed/外部证据/A→B 延续/全局约束）。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { blobPathFor, sha256Tag } from '../src/kernel/ledger.mjs';
import { openLedger } from '../src/kernel/ledger.mjs';
import {
  makeTempDir,
  removeTempDir,
  makeWs,
  eventsOf,
  ofType,
  lastOf,
  runCli,
  localConfig,
  setupStableTool,
  invokeOnceInNewSession,
  globalEvents,
  resolveBash,
  runAgent,
  createScriptedModel,
  bashCall,
  ledgerModel,
  readGlobalLedger,
} from './m1c-helpers.mjs';
import { loadGlobalLayer } from '../src/kernel/layers.mjs';
import { scanFields, scanToolDir } from '../src/kernel/promotion.mjs';
import { globalToolVersionDir } from '../src/kernel/global.mjs';

let root;
let bashPath;
before(async () => {
  root = makeTempDir('m1c-promotion');
  bashPath = (await resolveBash({})).path;
});
after(() => removeTempDir(root));

function makeSyntheticExperienceWs({ name, text, kind = 'recipe', modes = [], evidenceCount = 3, sessions = 2, title = '可晋升经验' }) {
  const ws = makeWs(root, name);
  const dataDir = path.join(ws, '.rsi');
  return (async () => {
    const ledger = await openLedger({ dir: dataDir, workspace: ws });
    const lp = ledger.ledgerPrefix;
    const ids = [];
    for (let i = 0; i < evidenceCount; i += 1) {
      const content = `evidence-content-${name}-${i}`;
      const buf = Buffer.from(content, 'utf8');
      const sha = sha256Tag(buf);
      const file = blobPathFor(ws, sha);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buf);
      const evidenceId = `ev-${lp}-${String(i + 1).padStart(8, '0')}`;
      ids.push(evidenceId);
      ledger.append(
        {
          type: 'evidence.recorded',
          actor: { kind: 'kernel', id: 'main' },
          data: { evidenceId, actionId: `act-${lp}-${String(i + 1).padStart(8, '0')}`, kind: 'stdout', label: 'x', sha256: sha, bytes: buf.length, sourcePath: file },
          sessionId: `ses-${(i % sessions) + 1}`,
          runId: `run-${(i % sessions) + 1}`,
        },
        { fsync: false },
      );
    }
    const experienceId = `exp-${lp}-00000001`;
    ledger.append(
      {
        type: 'experience.recorded',
        actor: { kind: 'agent', id: 'main' },
        data: {
          experienceId,
          title,
          text,
          kind,
          tags: ['tag-a'],
          layer: 'workspace',
          scope: 'workspace',
          modes,
          evidenceIds: ids,
          claimIds: [],
          refs: {},
          origin: { type: 'agent' },
          evidenceScope: 'local',
          inject: 'normal',
          supersedes: [],
          contentSha256: sha256Tag(`${title}\n${text}`),
          createdAt: new Date().toISOString(),
        },
        sessionId: 'ses-1',
        runId: 'run-1',
      },
      { fsync: false },
    );
    ledger.close();
    return { ws, experienceId, evidenceIds: ids };
  })();
}

test('晋升成功：stable 工具跨 2 session 成功使用 → proposed/accepted/adopted → 全局 tool.lifecycle + 版本目录；幂等不重复写', async () => {
  const ws = makeWs(root, 'promo-ws');
  const home = path.join(ws, '.rsi-home');
  const setup = await setupStableTool({ root, ws, bashPath, uses: 3 });
  assert.ok(setup.stable, '工具应达到 stable');
  const r2 = await invokeOnceInNewSession({ ws, bashPath });
  assert.equal(r2.status, 'idle', r2.reason);
  const evs = eventsOf(ws);
  const proposed = ofType(evs, 'promotion.proposed');
  assert.ok(proposed.length >= 1);
  const accepted = ofType(evs, 'promotion.accepted').find((e) => e.data.target && e.data.target.scope === 'global');
  const adopted = ofType(evs, 'promotion.adopted').at(-1);
  assert.ok(accepted, '应有 promotion.accepted');
  assert.ok(adopted, '应有 promotion.adopted');
  assert.equal(accepted.data.scan.ok, true);
  assert.equal(accepted.data.scan.ruleVersion, 'rsi.scan/1');
  assert.equal(accepted.data.decidedBy, 'kernel');
  assert.equal(accepted.data.eligibility.uses >= 4, true);
  assert.equal(accepted.data.eligibility.sessions >= 2, true);
  assert.match(adopted.data.globalRef.ledgerId, /^led-/);
  // 无人类审批
  assert.equal(ofType(evs, 'human.command').filter((e) => e.data.kind && String(e.data.kind).includes('promotion')).length, 0);

  // 全局事件
  const gEvs = globalEvents(home);
  const lifecycle = gEvs.filter((e) => e.type === 'tool.lifecycle' && e.data.layer === 'global' && e.data.tool === 'jsonq');
  assert.equal(lifecycle.length, 1);
  const g = lifecycle[0];
  assert.equal(g.actor.kind, 'kernel');
  assert.equal(g.actor.id, 'global');
  assert.equal(g.data.to, 'stable');
  assert.equal(g.data.origin.type, 'promotion');
  const toolAdopted = ofType(evs, 'promotion.adopted').find((e) => e.data.globalRef && e.data.globalRef.id === g.id);
  assert.ok(toolAdopted, '应找到该全局实体对应的 adopted');
  assert.equal(g.data.origin.promotionId, toolAdopted.data.promotionId);
  assert.equal(g.data.origin.sourceLedgerId, evs.find((e) => e.type === 'ledger.genesis').data.ledgerId);
  assert.equal(g.data.origin.workspaceId, evs.find((e) => e.type === 'ledger.genesis').data.workspaceId);
  assert.equal(g.data.origin.sourceRef.ledger, 'workspace');
  assert.equal(g.data.origin.scan.ruleVersion, 'rsi.scan/1');
  assert.match(g.data.origin.verification.verdict, /^met$/);
  assert.match(g.data.origin.verification.verificationId, /^ver-/);
  assert.equal(toolAdopted.data.globalRef.id, g.id);
  assert.equal(toolAdopted.data.globalRef.seq, g.seq);
  // 版本目录与源快照哈希一致
  const srcManifest = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tools', 'jsonq', 'versions', '1.0.0', 'manifest.json'), 'utf8'));
  const gManifest = JSON.parse(fs.readFileSync(path.join(globalToolVersionDir(home, 'jsonq', '1.0.0'), 'manifest.json'), 'utf8'));
  assert.equal(gManifest.integrity.manifestSha256, srcManifest.integrity.manifestSha256);
  assert.equal(gManifest.integrity.filesSha256, srcManifest.integrity.filesSha256);
  assert.equal(g.data.snapshotSha256, gManifest.integrity.snapshotSha256 ?? g.data.snapshotSha256);

  // 幂等：再次新会话使用工具，不写第二个全局实体事件
  const r3 = await invokeOnceInNewSession({ ws, bashPath, goal: '第三次会话幂等' });
  assert.equal(r3.status, 'idle', r3.reason);
  const gEvs2 = globalEvents(home);
  assert.equal(gEvs2.filter((e) => e.type === 'tool.lifecycle' && e.data.tool === 'jsonq').length, 1, '全局版本事件不重复');
  const promotedSameSource = ofType(eventsOf(ws), 'promotion.adopted').filter((e) => e.data.globalRef && e.data.globalRef.id === g.id);
  assert.equal(promotedSameSource.length, 1, '同一全局实体只 adopted 一次');

  // A→B 延续：B 全空启动，boot 注入全局工具，可直接调用且 layer=global
  const wsB = makeWs(root, 'promo-B');
  const modelB = ledgerModel(wsB, (step) => {
    if (step === 1) return { toolCalls: [bashCall('b1', "jsonq '[1,2,3]'", { statement: '调用全局工具', assertions: [{ type: 'exit_eq', value: 0 }, { type: 'stdout_regex', pattern: '^3$' }] })] };
    return { text: '完成' };
  });
  const resB = await runAgent({
    workspace: wsB,
    config: localConfig(wsB, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 } }),
    model: modelB,
    goal: 'B 使用全局工具',
  });
  assert.equal(resB.status, 'idle', resB.reason);
  const evsB = eventsOf(wsB);
  const bootB = lastOf(evsB, 'boot.digest');
  assert.equal(bootB.data.globalStatus, 'ok');
  assert.ok(bootB.data.injected.toolVersions.some((t) => t.name === 'jsonq' && t.layer === 'global' && t.version === '1.0.0'));
  const invB = ofType(evsB, 'tool.invoked').find((e) => e.data.tool === 'jsonq');
  assert.ok(invB, 'B 应能调用全局工具');
  assert.equal(invB.data.layer, 'global');
  assert.equal(invB.data.outcome, 'completed');
  assert.equal(invB.data.actionVerdict, 'met');
  // B 不继承 A 的会话/记忆/提示词补丁
  assert.equal(ofType(evsB, 'experience.recorded').length, 0);
  assert.equal(ofType(evsB, 'memory.updated').length, 0);
  assert.ok(!bootB.data.injected.experiences.normal.some((x) => x && x.title === 'A-only'));
});

test('阈值负例：minRealUses 不足 → promotion.rejected insufficient_real_uses，全局无条目；auto=false 不产生 promotion.*', async () => {
  const ws = makeWs(root, 'threshold-ws');
  const home = path.join(ws, '.rsi-home');
  await setupStableTool({ root, ws, bashPath, uses: 3, extraConfig: { promotion: { minRealUses: 99 } } });
  const r2 = await invokeOnceInNewSession({ ws, bashPath, extraConfig: { promotion: { minRealUses: 99 } } });
  assert.equal(r2.status, 'idle', r2.reason);
  const evs = eventsOf(ws);
  const rejected = ofType(evs, 'promotion.rejected');
  assert.ok(rejected.some((e) => e.data.reason === 'insufficient_real_uses'), `原因：${rejected.map((e) => e.data.reason).join(',')}`);
  assert.ok(ofType(evs, 'promotion.accepted').length === 0);
  assert.equal(globalEvents(home).filter((e) => e.type === 'tool.lifecycle').length, 0);
  assert.equal(fs.existsSync(globalToolVersionDir(home, 'jsonq', '1.0.0')), false);

  // auto=false：整个流程不写任何 promotion.*
  const wsAuto = makeWs(root, 'auto-off-ws');
  await setupStableTool({ root, ws: wsAuto, bashPath, uses: 3, extraConfig: { promotion: { auto: false } } });
  await invokeOnceInNewSession({ ws: wsAuto, bashPath, extraConfig: { promotion: { auto: false } } });
  const evsAuto = eventsOf(wsAuto);
  assert.equal(ofType(evsAuto, 'promotion.proposed').length, 0);
  assert.equal(ofType(evsAuto, 'promotion.accepted').length, 0);
  assert.equal(globalEvents(path.join(wsAuto, '.rsi-home')).filter((e) => e.type === 'tool.lifecycle').length, 0);
});

test('敏感扫描 fail-closed：经验含 token/私钥 → sensitive_scan_hit；findings 不含秘密值；扫描规则版本落账；干净经验晋升成功', () => {
  // 纯函数扫描
  const hit = scanFields('experience', { title: 't', text: 'use token sk-abcdefghijklmnopqrstuvwxyz012345 then go', tags: [] });
  assert.equal(hit.ok, false);
  assert.equal(hit.ruleVersion, 'rsi.scan/1');
  assert.ok(hit.findings.length >= 1);
  assert.ok(!JSON.stringify(hit.findings).includes('sk-abcdefghijklmnopqrstuvwxyz012345'));
  for (const f of hit.findings) assert.equal(f.redacted, true);
  const clean = scanFields('experience', { title: 't', text: 'just a normal recipe', tags: [] });
  assert.equal(clean.ok, true);
  // 工具目录扫描：私密路径/密钥；不跟随符号链接；超限 fail-closed
  const toolDir = makeWs(root, 'scan-tool-dir');
  fs.writeFileSync(path.join(toolDir, 'main.mjs'), "const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';\n", 'utf8');
  const r1 = scanToolDir(toolDir, { maxBytes: 1024 * 1024, maxFiles: 10 });
  assert.equal(r1.scan.ok, false);
  assert.ok(r1.scan.findings.some((f) => f.path === 'main.mjs' && f.rule === 'token_prefix'));
  const r2 = scanToolDir(toolDir, { maxBytes: 4, maxFiles: 10 });
  assert.equal(r2.limitExceeded, true);
});

test('敏感扫描集成：合格但含密钥的经验被拒绝；全局无该经验；干净经验晋升后 B 可注入（external），删源后仍 active，退休后不再注入', async () => {
  // 含敏感文本
  const bad = await makeSyntheticExperienceWs({ name: 'exp-bad', text: 'recipe with key sk-abcdefghijklmnopqrstuvwxyz0123456789', title: '带密钥经验' });
  const badRun = await runAgent({
    workspace: bad.ws,
    config: localConfig(bad.ws, { bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 }, promotion: { minRealUses: 3, minSessions: 2 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: '扫描拒绝',
  });
  assert.equal(badRun.status, 'idle', badRun.reason);
  const badEvs = eventsOf(bad.ws);
  const rej = ofType(badEvs, 'promotion.rejected').find((e) => e.data.reason === 'sensitive_scan_hit');
  assert.ok(rej, `应有 sensitive_scan_hit；实际：${ofType(badEvs, 'promotion.rejected').map((e) => e.data.reason).join(',')}`);
  assert.ok(!JSON.stringify(rej).includes('sk-abcdefghijklmnopqrstuvwxyz0123456789'), '拒绝事件不落秘密值');
  assert.ok(rej.data.scan && rej.data.scan.findingsHash);
  assert.equal(globalEvents(path.join(bad.ws, '.rsi-home')).filter((e) => e.type === 'experience.recorded').length, 0);

  // 干净经验
  const good = await makeSyntheticExperienceWs({ name: 'exp-good', text: '普通可晋升经验正文', title: '干净经验' });
  const home = path.join(root, 'exp-global-home');
  const goodRun = await runAgent({
    workspace: good.ws,
    config: localConfig(good.ws, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: '经验晋升',
  });
  assert.equal(goodRun.status, 'idle', goodRun.reason);
  const goodEvs = eventsOf(good.ws);
  const adopted = ofType(goodEvs, 'promotion.adopted').find((e) => e.data.globalRef && e.data.globalRef.ledgerId === 'led-' + goodEvs[0].data.ledgerId.slice(4));
  const gEvs = globalEvents(home);
  const gExp = gEvs.find((e) => e.type === 'experience.recorded');
  assert.ok(gExp, '全局应有 experience.recorded');
  assert.equal(gExp.data.layer, 'global');
  assert.equal(gExp.data.evidenceScope, 'external');
  assert.equal(gExp.data.modes.length, 0);
  assert.equal(gExp.data.origin.type, 'promotion');
  assert.ok(gExp.data.origin.sourceRef.ledger === 'workspace');
  assert.match(gExp.data.dedupeSha256, /^sha256:/);
  assert.match(gExp.data.sourceContentSha256, /^sha256:/);
  assert.ok(Array.isArray(gExp.data.evidenceIds) && gExp.data.evidenceIds.every((r) => r.ledger === 'workspace' && r.ledgerId));
  const adoptedEv = ofType(goodEvs, 'promotion.adopted').at(-1);
  assert.equal(adoptedEv.data.globalRef.id, gExp.id);
  assert.equal(adoptedEv.data.globalRef.ledgerId, gEvs[0].data.ledgerId);

  // 删除源工作区（包括源 blob）后 B 仍注入 external 经验
  fs.rmSync(good.ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  const wsB = makeWs(root, 'exp-B');
  const resB = await runAgent({
    workspace: wsB,
    config: localConfig(wsB, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: 'B 经验注入',
  });
  assert.equal(resB.status, 'idle', resB.reason);
  const bootB = lastOf(eventsOf(wsB), 'boot.digest');
  assert.ok(bootB.data.injected.experiences.normal.some((x) => x && x.id === gExp.id), 'B 注入全局经验 Ref');
  assert.ok(bootB.data.text.includes(`global:${gEvs[0].data.ledgerId}:${gExp.id}`));
  // 全局层只读投影：active，无工作区 blob 副本
  const layer = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer.experiences.length, 1);
  assert.equal(layer.experiences[0].state, 'active');
  assert.equal(layer.experiences[0].evidenceScope, 'external');
  // 全局退休
  const veto = runCli(['global', 'veto', `exp-${gExp.data.experienceId.slice(4)}`, '--reason', '不再使用', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  // exp id 说明：global veto 目标用全局 experienceId
  const veto2 = veto.status === 0 ? veto : runCli(['global', 'veto', gExp.data.experienceId, '--reason', '不再使用', '--json', '--workspace', wsB], { ws: wsB, extraEnv: { RSI_HOME: home } });
  assert.equal(veto2.status, 0, veto2.stderr);
  const layer2 = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer2.experiences.length, 0);
  assert.equal(layer2.experiencesRetired.length, 1);
  const resB2 = await runAgent({
    workspace: wsB,
    config: localConfig(wsB, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: 'B 退休后',
    continue: true,
  });
  assert.equal(resB2.status, 'idle', resB2.reason);
  const lastBoot = ofType(eventsOf(wsB), 'boot.digest').at(-1);
  assert.ok(!lastBoot.data.text.includes(`global:${gEvs[0].data.ledgerId}:${gExp.id}`));
  // 全局历史保留
  const all = readGlobalLedger({ rsiHome: home });
  assert.ok(all.events.some((e) => e.type === 'experience.recorded' && e.data.experienceId === gExp.data.experienceId));
  assert.ok(all.events.some((e) => e.type === 'experience.retired' && e.data.experienceId === gExp.data.experienceId));
});

test('启动对账：全局已写、工作区 accepted 后缺 adopted（崩溃窗口）→ 补 adopted，全局事件不增', async () => {
  const ws1 = makeWs(root, 'crash-ws1');
  const home = path.join(ws1, '.rsi-home');
  await setupStableTool({ root, ws: ws1, bashPath, uses: 3 });
  await invokeOnceInNewSession({ ws: ws1, bashPath });
  const gEvs = globalEvents(home);
  const g = gEvs.find((e) => e.type === 'tool.lifecycle' && e.data.layer === 'global');
  assert.ok(g);
  const P = g.data.origin.promotionId;
  const adopted1 = ofType(eventsOf(ws1), 'promotion.adopted').find((e) => e.data.promotionId === P);
  assert.ok(adopted1);
  // 构造 ws2：工作区账本只有 proposed+accepted，全局已有该 promotionId 的实体
  const ws2 = makeWs(root, 'crash-ws2');
  const ledger2 = await openLedger({ dir: path.join(ws2, '.rsi'), workspace: ws2 });
  const propData = ofType(eventsOf(ws1), 'promotion.proposed').find((e) => e.data.promotionId === P).data;
  const accData = ofType(eventsOf(ws1), 'promotion.accepted').find((e) => e.data.promotionId === P).data;
  const actor = { kind: 'kernel', id: 'main' };
  ledger2.append({ type: 'promotion.proposed', actor, data: { ...propData, promotionId: P }, sessionId: 'ses-c', runId: 'run-c' }, { fsync: false });
  ledger2.append({ type: 'promotion.accepted', actor, data: { ...accData, promotionId: P }, sessionId: 'ses-c', runId: 'run-c' }, { fsync: false });
  ledger2.close();
  const globalCountBefore = globalEvents(home).length;
  const res = await runAgent({
    workspace: ws2,
    config: localConfig(ws2, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: '对账补 adopted',
  });
  assert.equal(res.status, 'idle', res.reason);
  const evs2 = eventsOf(ws2);
  const adopted2 = ofType(evs2, 'promotion.adopted').find((e) => e.data.promotionId === P);
  assert.ok(adopted2, '启动对账应补 promotion.adopted');
  assert.equal(adopted2.data.globalRef.id, g.id);
  assert.equal(adopted2.data.globalRef.ledgerId, gEvs[0].data.ledgerId);
  assert.equal(globalEvents(home).length, globalCountBefore, '对账不产生重复全局事件');
  // 再次启动对账幂等
  await runAgent({
    workspace: ws2,
    config: localConfig(ws2, { rsiHome: home, bash: { path: bashPath }, budget: { maxTurns: 5, maxActions: 5, wallClockMs: 30000 } }),
    model: createScriptedModel([{ text: '完成' }]),
    goal: '再次对账',
    continue: true,
  });
  assert.equal(ofType(eventsOf(ws2), 'promotion.adopted').filter((e) => e.data.promotionId === P).length, 1, 'adopted 幂等');
});
