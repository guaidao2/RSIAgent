// M1a 验收 15：status/audit 只读与字段、请求类 CLI（不等 ack、别名）、动作内 veto/stop、配置位置检查。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { verifyVersionDir } from '../src/kernel/tools.mjs';
import { CLI_PATH, makeTempDir, removeTempDir } from './helpers.mjs';
import {
  eventsOf,
  ofType,
  makeTestEngine,
  makeWs,
  createToolVersion,
  jsonqSource,
  submitRequest,
  writeOracleSuite,
  oracleConfig,
} from './m1a-helpers.mjs';

let root;
before(() => {
  root = makeTempDir('m1a-cli');
});
after(() => removeTempDir(root));

function runCli(args, { ws, env = {} } = {}) {
  const full = [...args];
  if (ws && !full.includes('--workspace')) full.push('--workspace', ws);
  return spawnSync(process.execPath, [CLI_PATH, ...full], {
    cwd: ws ?? process.cwd(),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function snapshotTree(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === 'locks' && rel === '.rsi') continue;
      const abs = path.join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) out[r] = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    }
  };
  walk(dir, '');
  return out;
}

test('status/audit 只读（文件字节不变）且字段齐全；audit 能串起 intent/change/tool/requestId 链；坏链退出 1', async () => {
  const ws = makeWs(root, 'status');
  const suiteDir = makeWs(root, 'status-suite');
  writeOracleSuite(suiteDir, { tool: 'jsonq', tasks: [{ id: 'a', args: ['[1,2]'], expectStdout: '2' }], negatives: 1 });
  const oracle = { suiteId: 'suite-cli', argv: ['node', 'suite.mjs'], cwd: suiteDir, files: ['suite.mjs'], timeoutMs: 30000 };
  const { engine, close, emit, ledger } = await makeTestEngine(ws, { m1aConfig: { eval: { oracles: [oracle] } }, boot: true });
  const lp = ledger.ledgerPrefix;
  const intentId = `int-${lp}-90000001`;
  emit('intent.created', { intentId, requestId: 'req-0000000000000001-90000001', title: 'CLI 审计链', trigger: { type: 'human_hint', refs: [] }, state: 'open', createdAt: new Date().toISOString() }, { actor: { kind: 'agent', id: 'main' } });
  const planId = submitRequest(ws, { kind: 'verification.plan', payload: { intentId, tool: 'jsonq', mode: 'oracle', suiteId: 'suite-cli' }, origin: {} });
  void planId;
  await engine.testHooks.consumeRequests();
  createToolVersion(ws, { name: 'jsonq', version: '1.0.0', intentId, source: jsonqSource() });
  const pubId = submitRequest(ws, { kind: 'tool.publish', payload: { name: 'jsonq', version: '1.0.0' }, origin: {} });
  await engine.testHooks.consumeRequests();
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  const vd = verifyVersionDir({ ws, name: 'jsonq', version: '1.0.0' });
  emit('tool.lifecycle', { tool: 'jsonq', version: '1.0.0', from: 'trial', to: 'stable', reason: 'trial_criteria_met', layer: 'workspace', manifestSha256: vd.manifestSha256, filesSha256: vd.filesSha256, trialUses: 3 });
  engine.testHooks.maybeSwapRegistry({ reason: 'lifecycle' });
  const claimReq = submitRequest(ws, { kind: 'claim.record', payload: { text: '空证据声明' }, origin: {} });
  await engine.testHooks.consumeRequests();
  // 未消费请求（用于 status.pending）
  const pendingReq = submitRequest(ws, { kind: 'claim.record', payload: { text: '等待处理' }, origin: {} });
  close();
  const evs = eventsOf(ws);
  const changeId = ofType(evs, 'change.proposed')[0].data.changeId;
  const verificationId = ofType(evs, 'change.proposed')[0].data.verificationId;

  const cfgFile = path.join(root, 'status-m1a.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ schema: 'rsi.m1a.config/1', eval: { oracles: [oracle] } }), 'utf8');
  const before = snapshotTree(ws);
  const st = runCli(['status', '--json'], { ws, env: { RSI_M1A_CONFIG: cfgFile } });
  assert.equal(st.status, 0, st.stderr);
  const payload = JSON.parse(st.stdout);
  for (const k of ['tools', 'requests', 'intents', 'claims', 'changes', 'verifications', 'experiences', 'oracles', 'limits', 'registry']) {
    assert.ok(k in payload, `status 缺字段 ${k}`);
  }
  assert.equal(payload.tools.length, 1);
  assert.equal(payload.tools[0].name, 'jsonq');
  assert.equal(payload.tools[0].activeVersion, '1.0.0');
  assert.equal(payload.tools[0].activeState, 'stable');
  const ver = payload.tools[0].versions[0];
  for (const k of ['version', 'phase', 'active', 'previousStable', 'rejected', 'health', 'candidateChangeId', 'manifestSha256', 'description', 'quarantined']) {
    assert.ok(k in ver, `tools[].versions[] 缺字段 ${k}`);
  }
  assert.equal(ver.description, 'count JSON array elements');
  assert.deepEqual(payload.requests.pending, [{ file: `${pendingReq}.json`, requestId: pendingReq, kind: 'claim.record' }]);
  assert.ok(payload.requests.processedCount >= 3);
  assert.equal(payload.intents[0].intentId, intentId);
  assert.equal(payload.intents[0].state, 'satisfied');
  assert.equal(payload.intents[0].candidatesUsed, 1);
  assert.equal(payload.intents[0].verificationsUsed, 1);
  assert.equal(payload.claims.length, 1);
  assert.equal(payload.claims[0].claimId, ofType(evs, 'claim.recorded')[0].data.claimId);
  assert.equal(payload.claims[0].state, 'unsupported');
  assert.equal(payload.changes[0].changeId, changeId);
  assert.equal(payload.changes[0].state, 'adopted');
  assert.equal(payload.verifications[0].verdict, 'met');
  assert.equal(payload.verifications[0].mode, 'oracle');
  assert.ok(Array.isArray(payload.experiences));
  assert.deepEqual(payload.oracles, { configured: [{ suiteId: 'suite-cli' }] });
  assert.equal(payload.limits.maxCandidatesPerIntent, 2);
  assert.ok(payload.registry.revision >= 1);
  assert.ok(payload.registry.lastKnownGood.jsonq);
  assert.ok(payload.registry.entries.jsonq);
  // audit：intent / change / verification / tool / requestId / claim
  const auditExpect = [
    [intentId, ['intent.created', 'verification.plan', 'change.proposed', 'verification.run', 'verification.verdict', 'change.adopted', 'tool.lifecycle', 'tool.registry.swapped']],
    [changeId, ['change.proposed', 'verification.run', 'verification.verdict', 'change.adopted', 'tool.lifecycle']],
    [verificationId, ['verification.plan', 'verification.run', 'verification.verdict']],
    ['jsonq', ['change.proposed', 'change.adopted', 'tool.lifecycle', 'tool.registry.swapped']],
    [pubId, ['change.proposed', 'verification.verdict', 'change.adopted', 'tool.lifecycle']],
    [ofType(evs, 'claim.recorded')[0].data.claimId, ['claim.recorded']],
  ];
  for (const [id, must] of auditExpect) {
    const a = runCli(['audit', id, '--json'], { ws });
    assert.equal(a.status, 0, `audit ${id}: ${a.stderr}`);
    const aj = JSON.parse(a.stdout);
    const types = aj.events.map((e) => e.type);
    for (const m of must) assert.ok(types.includes(m), `audit ${id} 缺 ${m}`);
    for (let i = 1; i < aj.events.length; i += 1) assert.ok(aj.events[i].seq > aj.events[i - 1].seq, 'audit 按账本顺序');
    for (const e of aj.events) {
      assert.ok(e.eventId && Number.isInteger(e.seq) && e.type && e.summary, 'audit 事件要素齐全');
    }
  }
  // 找不到 → 1
  assert.equal(runCli(['audit', 'no-such-object'], { ws }).status, 1);
  // 只读命令不写任何文件
  const after = snapshotTree(ws);
  assert.deepEqual(after, before, 'status/audit/read 命令不得改工作区文件');
  void claimReq;

  // 损坏尾行：audit 退出 1
  const ws2 = makeWs(root, 'status-corrupt');
  fs.mkdirSync(path.join(ws2, '.rsi', 'ledger'), { recursive: true });
  fs.copyFileSync(path.join(ws, '.rsi', 'workspace.json'), path.join(ws2, '.rsi', 'workspace.json'));
  fs.copyFileSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl'), path.join(ws2, '.rsi', 'ledger', 'events-000001.jsonl'));
  const ledgerFile = path.join(ws2, '.rsi', 'ledger', 'events-000001.jsonl');
  fs.appendFileSync(ledgerFile, '{"v":1,"seq":999,"type":"action.regis');
  assert.equal(runCli(['audit', 'jsonq'], { ws: ws2 }).status, 1);
});

test('请求类 CLI 只写队列并立即打印 requestId（不等 ack）；别名；参数错误退出 2；空工作区只读不创建 .rsi', () => {
  const ws = makeWs(root, 'cli-requests');
  const cases = [
    ['claim', 'add', '--text', '声明'],
    ['submit', 'claim', '--text', '别名声明'],
    ['intent', 'create', '--title', 't', '--trigger', 'human_hint', '--ref', 'evt-00000000-00000001'],
    ['submit', 'intent', '--title', 't2', '--trigger', 'human_hint', '--ref', 'evt-00000000-00000001'],
    ['verify', 'plan', '--intent', 'int-00000000-00000001', '--tool', 'jsonq', '--mode', 'oracle', '--suite', 's'],
    ['tool', 'publish', 'jsonq', '1.0.0'],
    ['experience', 'submit', '--title', 't', '--text', 't', '--kind', 'recipe', '--evidence', 'ev-00000000-00000001'],
    ['submit', 'experience', '--title', 't', '--text', 't', '--kind', 'recipe', '--evidence', 'ev-00000000-00000001'],
  ];
  const ids = [];
  for (const args of cases) {
    const r = runCli(args, { ws });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    const id = r.stdout.trim();
    assert.match(id, /^req-\d{16}-[0-9a-f]{8}$/, `应打印 requestId：${id}`);
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'requests', `${id}.json`)));
    ids.push(id);
  }
  assert.equal(new Set(ids).size, ids.length);
  // 没有账本：请求不被消费（无 ack），也未创建 ledger
  assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'ledger')));
  // 参数错误 → 2
  for (const args of [
    ['intent', 'create', '--title', 'x', '--trigger', 'human_hint'],
    ['verify', 'plan', '--intent', 'int-00000000-00000001', '--tool', 'jsonq'],
    ['submit', 'other'],
    ['claim', 'add'],
    ['experience', 'submit', '--title', 't', '--text', 't', '--kind', 'recipe'],
  ]) {
    assert.equal(runCli(args, { ws }).status, 2, `${args.join(' ')} 应用法错误`);
  }
  // 空工作区：只读命令不创建 .rsi
  const wsEmpty = makeWs(root, 'cli-empty');
  for (const args of [['status', '--json'], ['tool', 'list', '--json'], ['intent', 'list', '--json'], ['verify', 'list', '--json'], ['claim', 'list', '--json'], ['experience', 'list', '--json']]) {
    const r = runCli(args, { ws: wsEmpty });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  }
  assert.ok(!fs.existsSync(path.join(wsEmpty, '.rsi')), '只读命令不得创建 .rsi');
});

test('读命令输入校验：tool show/intent show/verify show 找不到退出 1；m1a 配置位于工作区内时 run 拒绝启动（用法错误，不创建 .rsi）', () => {
  const ws = makeWs(root, 'cli-show');
  assert.equal(runCli(['tool', 'show', 'nope', '--json'], { ws }).status, 1);
  const wsNoLedger = makeWs(root, 'cli-show-empty');
  assert.equal(runCli(['intent', 'show', 'int-00000000-00000001'], { ws: wsNoLedger }).status, 1);
  assert.equal(runCli(['verify', 'show', 'ver-00000000-00000001'], { ws: wsNoLedger }).status, 1);

  const wsCfg = makeWs(root, 'cli-config-inside');
  const cfgFile = path.join(wsCfg, 'm1a.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ schema: 'rsi.m1a.config/1', eval: {} }), 'utf8');
  const home = path.join(root, 'home');
  const r = runCli(['run', '--goal', 'x', '--m1a-config', cfgFile], { ws: wsCfg, env: { RSI_MODEL_KEY: '', RSI_HOME: home } });
  assert.equal(r.status, 2, `config inside ws 应拒绝启动：${r.stdout} ${r.stderr}`);
  assert.ok(/m1a 配置/.test(r.stderr));
  assert.ok(!fs.existsSync(path.join(wsCfg, '.rsi')), '拒绝启动不应创建 .rsi');
  // 未知键的 m1a 配置也拒绝
  const cfgFile2 = path.join(root, 'bad-m1a.json');
  fs.writeFileSync(cfgFile2, JSON.stringify({ schema: 'rsi.m1a.config/1', eval: { unknownKey: 1 } }), 'utf8');
  const r2 = runCli(['run', '--goal', 'x', '--m1a-config', cfgFile2], { ws: wsCfg, env: { RSI_MODEL_KEY: '', RSI_HOME: home } });
  assert.equal(r2.status, 2, r2.stderr);
  assert.ok(/m1a 配置/.test(r2.stderr));
});

test('M3：动作内禁止 rsi run（含换 --workspace）退出 2 且不创建 .rsi；CLI 参数阶段拒绝 --mode shadow', () => {
  const wsOther = makeWs(root, 'run-guard');
  const r = runCli(['run', '--goal', 'nested'], { ws: wsOther, env: { RSI_ACTION_ID: 'act-00000000-11111111' } });
  assert.equal(r.status, 2, `动作内 rsi run 应退出 2：${r.stdout} ${r.stderr}`);
  assert.ok(r.stderr.includes('动作内禁止 rsi run'));
  assert.ok(!fs.existsSync(path.join(wsOther, '.rsi')), '动作内 run 不得在目标工作区创建 .rsi');

  const wsShadow = makeWs(root, 'shadow-cli');
  const s = runCli(['verify', 'plan', '--intent', 'int-00000000-00000001', '--tool', 'jsonq', '--mode', 'shadow', '--suite', 'x'], { ws: wsShadow });
  assert.equal(s.status, 2, `shadow 应在 CLI 参数阶段拒绝：${s.stdout} ${s.stderr}`);
  assert.ok(/oracle\|trial/.test(s.stderr));
  assert.ok(!fs.existsSync(path.join(wsShadow, '.rsi', 'requests')), '被拒的参数不应写请求文件');
});
