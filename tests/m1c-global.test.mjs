// M1c：全局层 genesis/信封/事件子集、全局锁并发/fencing/陈旧锁、读容忍、pinHead、损坏拒绝、CLI。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import {
  makeTempDir,
  removeTempDir,
  makeWs,
  runCli,
  cleanCliEnv,
  globalEvents,
  REPO_ROOT,
} from './m1c-helpers.mjs';
import { loadGlobalLayer, readGlobalLedger } from '../src/kernel/layers.mjs';
import {
  withGlobalWriter,
  globalPaths,
  GlobalEventForbiddenError,
  GlobalLockBusyError,
  GlobalLockLostError,
} from '../src/kernel/global.mjs';
import { acquireGlobalLock, readOwnerSafe } from '../src/kernel/global-lock.mjs';
import { openGlobalLedgerLocked } from '../src/kernel/global.mjs';
import { StartupError } from '../src/kernel/errors.mjs';
import { inspectLedger } from '../src/kernel/ledger.mjs';

let root;
before(() => {
  root = makeTempDir('m1c-global');
});
after(() => removeTempDir(root));

function appendConstraint(rsiHome, text, commandId = `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`) {
  return withGlobalWriter({
    rsiHome,
    waitMs: 3000,
    leaseMs: 5000,
    mutate: (w) => w.appendGlobal('human.hint', { kind: 'constraint', text, persistence: 'global', channel: 'cli', verified: true, commandId }, { kind: 'human', id: 'cli' }),
  });
}

test('空/disabled/0 字节合法空；写者首次持锁建 genesis；读方不创建目录', () => {
  const home = path.join(root, 'empty-home');
  assert.equal(fs.existsSync(home), false);
  const l = loadGlobalLayer({ rsiHome: home, config: {} });
  assert.equal(l.status, 'empty');
  assert.equal(l.head, null);
  assert.equal(fs.existsSync(home), false, '读空不创建 RSI_HOME');
  const l2 = loadGlobalLayer({ rsiHome: home, config: { civilization: { global: { enabled: false } } } });
  assert.equal(l2.status, 'disabled');
  // 0 字节文件：读当空
  fs.mkdirSync(path.join(home, 'ledger'), { recursive: true });
  fs.writeFileSync(path.join(home, 'ledger', 'events-000001.jsonl'), '', 'utf8');
  assert.equal(loadGlobalLayer({ rsiHome: home }).status, 'empty');
  // 写者建 genesis
  appendConstraint(home, 'c1');
  const l3 = loadGlobalLayer({ rsiHome: home });
  assert.equal(l3.status, 'ok');
  assert.equal(l3.head.seq, 1);
  assert.equal(l3.genesis.ledgerId, l3.head.ledgerId);
  const evs = globalEvents(home);
  assert.equal(evs[0].type, 'ledger.genesis');
  assert.equal(evs[0].data.kind, 'global');
  assert.equal(evs[0].sessionId, null);
  assert.equal(evs[0].runId, null);
  assert.deepEqual(evs[0].actor, { kind: 'kernel', id: 'global' });
  assert.equal(evs[1].actor.kind, 'human');
  assert.equal(evs[1].actor.id, 'cli');
  assert.throws(() => loadGlobalLayer({ rsiHome: home, pinHead: { ledgerId: 'led-00000000', seq: 0, hash: `sha256:${'0'.repeat(64)}` } }), (e) => e.code === 'GLOBAL_LEDGER_INCOMPATIBLE');
});

test('全局事件子集/actor 强制：禁止类型和带 modes 的约束抛出 GLOBAL_EVENT_FORBIDDEN 且账本不变', () => {
  const home = path.join(root, 'forbidden-home');
  appendConstraint(home, 'seed');
  const before = fs.readFileSync(globalPaths(home).ledgerFile);
  const forbidden = [
    ['run.started', {}, { kind: 'kernel', id: 'global' }],
    ['promotion.proposed', {}, { kind: 'kernel', id: 'global' }],
    ['mode.switched', {}, { kind: 'kernel', id: 'global' }],
    ['memory.updated', {}, { kind: 'kernel', id: 'global' }],
    ['fork.created', {}, { kind: 'kernel', id: 'global' }],
    ['human.veto', {}, { kind: 'human', id: 'cli' }],
    ['plugin.registry.swapped', {}, { kind: 'kernel', id: 'plugins' }],
  ];
  for (const [type, data, actor] of forbidden) {
    assert.throws(
      () => withGlobalWriter({ rsiHome: home, mutate: (w) => w.appendGlobal(type, data, actor) }),
      (e) => e.code === 'GLOBAL_EVENT_FORBIDDEN',
      `应拒绝 ${type}`,
    );
  }
  // 带 modes 的全局约束
  assert.throws(
    () =>
      withGlobalWriter({
        rsiHome: home,
        mutate: (w) => w.appendGlobal('human.hint', { kind: 'constraint', text: 'x', modes: ['coding'], persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-x' }, { kind: 'human', id: 'cli' }),
      }),
    (e) => e.code === 'GLOBAL_EVENT_FORBIDDEN',
  );
  // 非 constraint 的 hint
  assert.throws(
    () =>
      withGlobalWriter({
        rsiHome: home,
        mutate: (w) => w.appendGlobal('human.hint', { kind: 'directive', text: 'x' }, { kind: 'human', id: 'cli' }),
      }),
    (e) => e.code === 'GLOBAL_EVENT_FORBIDDEN',
  );
  // plugin 事件 actor 必须是 kernel/plugins；全局 plugin.enabled 不要求 registry 字段
  assert.throws(
    () =>
      withGlobalWriter({
        rsiHome: home,
        mutate: (w) => w.appendGlobal('plugin.enabled', { plugin: 'tui', kind: 'ui', version: '1.0.0', layer: 'global' }, { kind: 'kernel', id: 'global' }),
      }),
    (e) => e.code === 'GLOBAL_EVENT_FORBIDDEN',
  );
  withGlobalWriter({
    rsiHome: home,
    mutate: (w) =>
      w.appendGlobal('plugin.enabled', { plugin: 'tui', kind: 'ui', version: '1.0.0', layer: 'global' }, { kind: 'kernel', id: 'plugins' }),
  });
  const after = fs.readFileSync(globalPaths(home).ledgerFile);
  assert.notDeepEqual(before, after, '合法 plugin.enabled 写了事件');
  assert.equal(globalEvents(home).filter((e) => e.type === 'plugin.enabled').length, 1);
});

test('并发写者：多子进程各追加 K 条，seq 连续无重复无交错、链校验通过', async () => {
  const home = path.join(root, 'concurrent-home');
  const script = `
import { withGlobalWriter } from './src/kernel/global.mjs';
const home = process.argv[1];
const worker = process.argv[2];
const count = Number(process.argv[3]);
for (let i = 0; i < count; i += 1) {
  withGlobalWriter({ rsiHome: home, waitMs: 60000, leaseMs: 10000, mutate: (w) => {
    w.appendGlobal('human.hint', { kind: 'constraint', text: worker + '-' + i, persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-' + worker + '-' + i }, { kind: 'human', id: 'cli' });
  } });
}
`;
  const workers = 4;
  const k = 2;
  const runs = [];
  for (let w = 0; w < workers; w += 1) {
    runs.push(
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, home, String(w), String(k)], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        child.stderr.on('data', (c) => (err += c.toString()));
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${w} exit=${code}: ${err}`))));
      }),
    );
  }
  await Promise.all(runs);
  const evs = globalEvents(home);
  assert.equal(evs.length, 1 + workers * k);
  for (let i = 0; i < evs.length; i += 1) assert.equal(evs[i].seq, i);
  const texts = evs.filter((e) => e.type === 'human.hint').map((e) => e.data.text).sort();
  assert.equal(new Set(texts).size, workers * k);
  const layer = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer.status, 'ok');
  assert.equal(layer.constraints.length, workers * k);
  assert.equal(layer.head.seq, workers * k);
});

test('活锁不被抢；租约过期可被接管；旧写者醒来 fencing 失败且不写半行', () => {
  const home = path.join(root, 'lock-home');
  appendConstraint(home, 'base');
  const lockA = acquireGlobalLock({ rsiHome: home, leaseMs: 60000, waitMs: 200 });
  // 活锁时另一个写者等待超时
  assert.throws(() => acquireGlobalLock({ rsiHome: home, leaseMs: 1000, waitMs: 80 }), (e) => e.code === 'GLOBAL_LOCK_BUSY');
  const writerA = openGlobalLedgerLocked({ rsiHome: home, lock: lockA });
  // 人为让 A 的租约过期（模拟被接管）
  const ownerFile = path.join(home, 'locks', 'global.lock', 'owner.json');
  const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  owner.leaseUntil = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(ownerFile, `${JSON.stringify(owner)}\n`, 'utf8');
  const lockB = acquireGlobalLock({ rsiHome: home, leaseMs: 60000, waitMs: 3000 });
  assert.notEqual(lockB.token, lockA.token);
  const writerB = openGlobalLedgerLocked({ rsiHome: home, lock: lockB });
  writerB.appendGlobal('human.hint', { kind: 'constraint', text: 'B', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-b' }, { kind: 'human', id: 'cli' });
  const before = fs.readFileSync(globalPaths(home).ledgerFile);
  assert.throws(
    () => writerA.appendGlobal('human.hint', { kind: 'constraint', text: 'A-after-steal', persistence: 'global', channel: 'cli', verified: true, commandId: 'cmd-a' }, { kind: 'human', id: 'cli' }),
    (e) => e.code === 'GLOBAL_LOCK_LOST',
  );
  assert.deepEqual(fs.readFileSync(globalPaths(home).ledgerFile), before, '旧写者不写半行');
  lockB.release();
  lockA.release();
});

test('同主机 pid 已死可原子接管陈旧锁', () => {
  const home = path.join(root, 'stale-home');
  appendConstraint(home, 'x');
  const lockDir = path.join(home, 'locks', 'global.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(
    path.join(lockDir, 'owner.json'),
    JSON.stringify({ token: 'deadbeefdeadbeefdeadbeefdeadbeef', pid: 999999, hostname: (process.env.COMPUTERNAME ?? '') || 'unknown-host', acquiredAt: new Date().toISOString(), leaseUntil: new Date(Date.now() + 600000).toISOString(), fence: 2 }),
    'utf8',
  );
  // 若 hostname 不一致（不同平台命名），直接测过期租约接管
  const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  owner.hostname = os.hostname();
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner), 'utf8');
  const h = acquireGlobalLock({ rsiHome: home, leaseMs: 3000, waitMs: 5000 });
  assert.equal(h.token !== owner.token, true);
  h.release();
});

test('尾部残行读容忍（pendingTail）且读不修复；写者下次持锁截尾并写 ledger.repaired', () => {
  const home = path.join(root, 'tail-home');
  appendConstraint(home, 'one');
  const file = globalPaths(home).ledgerFile;
  fs.appendFileSync(file, '{"v":1,"seq":2,"partial', 'utf8');
  // 文件刚写入 → 宽限内不判损坏，返回 tolerated 残尾
  const layer = loadGlobalLayer({ rsiHome: home, readWaitMs: 20 });
  assert.equal(layer.status, 'ok');
  assert.equal(layer.pendingTail.bytes, '{"v":1,"seq":2,"partial'.length);
  assert.equal(layer.pendingTail.tolerated, true);
  assert.equal(layer.head.seq, 1);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('partial'), '读方不修复');
  // 写者持锁修复
  appendConstraint(home, 'two');
  const evs = globalEvents(home);
  assert.equal(evs.filter((e) => e.type === 'ledger.repaired').length, 1);
  assert.equal(evs.at(-1).data.text, 'two');
  assert.equal(evs.at(-1).seq, 3);
  const l2 = loadGlobalLayer({ rsiHome: home });
  assert.equal(l2.pendingTail, null);
});

test('中间行损坏/未知事件/schema 不符分别报 CORRUPT/INCOMPATIBLE；pinHead 只投影到该 seq', () => {
  const home = path.join(root, 'pin-home');
  appendConstraint(home, 'c1');
  appendConstraint(home, 'c2');
  const head2 = loadGlobalLayer({ rsiHome: home }).head;
  appendConstraint(home, 'c3');
  const pin = { ledgerId: head2.ledgerId, seq: 2, hash: head2.hash };
  const l = loadGlobalLayer({ rsiHome: home, pinHead: pin });
  assert.equal(l.head.seq, 2);
  assert.equal(l.constraints.length, 2);
  assert.deepEqual(l.pinnedHead, pin);
  assert.throws(
    () => loadGlobalLayer({ rsiHome: home, pinHead: { ...pin, hash: `sha256:${'f'.repeat(64)}` } }),
    (e) => e.code === 'GLOBAL_LEDGER_INCOMPATIBLE',
  );
  // 改中间行 hash → 损坏
  const file = globalPaths(home).ledgerFile;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const tampered = [...lines];
  const ev = JSON.parse(tampered[1]);
  ev.data.text = 'tampered';
  tampered[1] = JSON.stringify(ev);
  fs.writeFileSync(file, `${tampered.join('\n')}\n`, 'utf8');
  assert.throws(() => loadGlobalLayer({ rsiHome: home }), (e) => e.code === 'GLOBAL_LEDGER_CORRUPT');
});

test('CLI global：只读不建目录；constrain 写全局约束且幂等 commandId；动作内写命令退出 2；损坏 exit 1', () => {
  const ws = makeWs(root, 'cli-ws');
  const env = cleanCliEnv(ws, { RSI_HOME: path.join(root, 'cli-missing-home') });
  const before = fs.existsSync(path.join(root, 'cli-missing-home'));
  const r0 = runCli(['global', 'status', '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: path.join(root, 'cli-missing-home') } });
  assert.equal(r0.status, 0, r0.stderr);
  assert.equal(JSON.parse(r0.stdout).status, 'empty');
  assert.equal(fs.existsSync(path.join(root, 'cli-missing-home')), before);
  // constrain
  const home = path.join(root, 'cli-home');
  const r1 = runCli(['global', 'constrain', '--text', '全局约束A', '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(r1.status, 0, r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.match(j1.eventId, /^evt-/);
  const evs1 = globalEvents(home);
  assert.equal(evs1.filter((e) => e.type === 'human.hint').length, 1);
  assert.equal(evs1.find((e) => e.type === 'human.hint').data.text, '全局约束A');
  // 动作内写 → 退出 2，不写事件
  const r2 = runCli(['global', 'constrain', '--text', '动作内', '--workspace', ws], { ws, actionId: 'act-test', extraEnv: { RSI_HOME: home } });
  assert.equal(r2.status, 2);
  assert.equal(globalEvents(home).filter((e) => e.type === 'human.hint').length, 1);
  // status 包含
  const r3 = runCli(['global', 'constraints', '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(JSON.parse(r3.stdout).constraints.length, 1);
  // 损坏 → exit 1
  const file = globalPaths(home).ledgerFile;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const bad = JSON.parse(lines[1]);
  bad.data.text = 'x';
  lines[1] = JSON.stringify(bad);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  const r4 = runCli(['global', 'status', '--json', '--workspace', ws], { ws, extraEnv: { RSI_HOME: home } });
  assert.equal(r4.status, 1);
  assert.ok(r4.stderr.includes('GLOBAL') || r4.stderr.includes('损坏') || r4.stderr.includes('不兼容') || r4.stderr.length > 0);
  void env;
});

test('全局经验元数据/Ref 缺失 → 投影 stale 且不返回 active，带 diagnostics', () => {
  const home = path.join(root, 'stale-exp-home');
  appendConstraint(home, 'seed');
  withGlobalWriter({
    rsiHome: home,
    mutate: (w) =>
      w.appendGlobal(
        'experience.recorded',
        {
          experienceId: 'exp-00000000-00000001',
          title: '残缺全局经验',
          text: 'body',
          kind: 'recipe',
          tags: [],
          modes: [],
          layer: 'global',
          scope: 'global',
          inject: 'normal',
          refs: {},
          evidenceIds: [],
          evidenceScope: 'external',
          origin: { type: 'promotion' },
          createdAt: new Date().toISOString(),
        },
        { kind: 'kernel', id: 'global' },
      ),
  });
  const layer = loadGlobalLayer({ rsiHome: home });
  assert.equal(layer.experiences.length, 0, '缺字段的经验不进 active');
  assert.equal(layer.experiencesRetired.some((e) => e.experienceId === 'exp-00000000-00000001' && e.state === 'stale'), true);
  assert.ok(layer.diagnostics.some((d) => d.code === 'GLOBAL_EXPERIENCE_STALE'));
});

test('配置顶层未知字段/未知 promotion 字段在 CLI 被拒绝（退出 2）', () => {
  const ws = makeWs(root, 'bad-config-ws');
  const env = cleanCliEnv(ws, { RSI_HOME: path.join(root, 'bad-config-home'), RSI_MODEL: 'm', RSI_MODEL_BASE_URL: 'http://127.0.0.1:9/v1' });
  const f1 = path.join(root, 'bad-top.json');
  fs.writeFileSync(f1, JSON.stringify({ nope: 1 }), 'utf8');
  const r1 = runCli(['run', '--goal', 'x', '--workspace', ws, '--config', f1], { ws, extraEnv: env });
  assert.equal(r1.status, 2, `stderr=${r1.stderr}`);
  const f2 = path.join(root, 'bad-promotion.json');
  fs.writeFileSync(f2, JSON.stringify({ promotion: { unknownKey: 1 } }), 'utf8');
  const r2 = runCli(['run', '--goal', 'x', '--workspace', ws, '--config', f2], { ws, extraEnv: env });
  assert.equal(r2.status, 2, `stderr=${r2.stderr}`);
});
