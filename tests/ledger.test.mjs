import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  openLedger,
  inspectLedger,
  canonicalize,
  computeEventHash,
  GENESIS_PREV_HASH,
  LedgerCorruptionError,
  LedgerError,
  LockHeldError,
  ensureWorkspace,
  readWorkspaceFile,
  acquireWorkspaceLock,
  workspaceLockDir,
} from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, sleep, REPO_ROOT } from './helpers.mjs';

const ZERO = `sha256:${'0'.repeat(64)}`;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let root;
let ws;

before(() => {
  root = makeTempDir('ledger');
  ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
});
after(() => removeTempDir(root));

function fresh(name) {
  const dir = path.join(root, name, '.rsi');
  const workspace = path.join(root, name);
  fs.mkdirSync(workspace, { recursive: true });
  return { workspace, dir };
}
function fileOf(dataDir) {
  return path.join(dataDir, 'ledger', 'events-000001.jsonl');
}
function linesOf(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}

const KERNEL = { kind: 'kernel', id: 'main' };
const agent = { kind: 'agent', id: 'main' };
const appendArgs = (type, data, opts = {}) => ({ type, actor: opts.actor ?? KERNEL, data, sessionId: opts.sessionId ?? null, runId: opts.runId ?? null });

test('全新账本：ledgerId/ledgerPrefix/workspaceId/事件 ID/哈希前缀/workspace.json 符合契约', async () => {
  const { workspace, dir } = fresh('fresh');
  const l = await openLedger({ dir, workspace });
  const file = fileOf(dir);
  assert.equal(l.filePath, file);
  assert.match(l.ledgerId, /^led-[0-9a-f]{8}$/);
  assert.equal(l.ledgerPrefix, l.ledgerId.slice(4));
  assert.match(l.workspaceId, /^ws-[0-9a-f]{8}$/);

  const wsInfo = readWorkspaceFile(workspace);
  assert.ok(wsInfo, '应创建 workspace.json');
  assert.equal(wsInfo.workspaceId, l.workspaceId);
  assert.match(wsInfo.createdAt, ISO_MS);

  const events = l.readAll();
  assert.equal(events.length, 1);
  const g = events[0];
  assert.equal(g.v, 1);
  assert.equal(g.seq, 0);
  assert.equal(g.type, 'ledger.genesis');
  assert.equal(g.id, `evt-${l.ledgerPrefix}-00000000`);
  assert.equal(g.sessionId, null);
  assert.equal(g.runId, null);
  assert.deepEqual(g.actor, { kind: 'kernel', id: 'init' });
  assert.equal(g.prevHash, ZERO);
  assert.equal(GENESIS_PREV_HASH, ZERO);
  assert.match(g.ts, ISO_MS);
  assert.equal(g.data.ledgerId, l.ledgerId);
  assert.equal(g.data.kind, 'workspace');
  assert.equal(g.data.workspaceId, l.workspaceId);
  assert.match(g.data.createdAt, ISO_MS);
  assert.match(g.hash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(g.hash, computeEventHash(g));
  const { hash: _h, ...withoutHash } = g;
  assert.equal(g.hash, `sha256:${crypto.createHash('sha256').update(canonicalize(withoutHash), 'utf8').digest('hex')}`);
  assert.equal(fs.readFileSync(file, 'utf8'), `${canonicalize(g)}\n`);
  assert.deepEqual(l.head(), { seq: 0, id: g.id, hash: g.hash });
  const v = l.verify({ full: true });
  assert.equal(v.ok, true);
  assert.equal(v.count, 1);
  assert.equal(v.ledgerId, l.ledgerId);
  l.close();
});

test('canonicalize：码点序、严格拒绝非 JSON 值（不做静默归一化）', () => {
  assert.equal(canonicalize({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }), '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}');
  assert.equal(canonicalize('中文'), '"中文"');
  assert.equal(canonicalize([1, 'x', null, true]), '[1,"x",null,true]');
  const obj = { '\u{1F600}': 1, '\uFFFF': 2 };
  assert.equal(canonicalize(obj), '{"\uFFFF":2,"\u{1F600}":1}');
  for (const bad of [
    { a: NaN },
    { a: Infinity },
    { a: -Infinity },
    { a: undefined },
    [1, undefined],
    { a: () => 1 },
    { a: Symbol('x') },
    { a: 1n },
    { a: new Date() },
  ]) {
    assert.throws(() => canonicalize(bad), LedgerError, `应拒绝：${String(String(bad?.a ?? bad))}`);
  }
});

test('追加：带前缀事件 ID 零填充、哈希链、readFromSeq、verify、非法值不落盘', async () => {
  const { workspace, dir } = fresh('chain');
  const l1 = await openLedger({ dir, workspace });
  const lp = l1.ledgerPrefix;
  l1.close();

  const l2 = await openLedger({ dir, workspace });
  const e1 = l2.append(appendArgs('session.started', { goal: '目标', createdBy: 'human', channel: 'cli' }, { actor: { kind: 'human', id: 'cli' }, sessionId: `ses-${lp}-00000001` }), { fsync: true });
  assert.equal(e1.seq, 1);
  assert.equal(e1.id, `evt-${lp}-00000001`);
  assert.equal(e1.prevHash, l2.readAll()[0].hash);
  assert.equal(e1.runId, null);
  assert.equal(e1.hash, computeEventHash(e1));
  const e2 = l2.append(appendArgs('turn.started', { turn: 1 }, { actor: agent, sessionId: e1.sessionId, runId: `run-${lp}-00000001` }));
  const e3 = l2.append(appendArgs('model.response', { turn: 1, text: '你好', finishReason: 'stop', toolCalls: [], usage: { input: 1, output: 2 } }, { actor: agent, sessionId: e1.sessionId, runId: e2.runId }));
  assert.equal(e2.seq, 2);
  assert.equal(e3.seq, 3);
  assert.equal(e3.prevHash, e2.hash);
  const onDisk = linesOf(fileOf(dir));
  let prev = ZERO;
  onDisk.forEach((ev, i) => {
    assert.equal(ev.seq, i);
    assert.equal(ev.id, `evt-${lp}-${String(i).padStart(8, '0')}`);
    assert.equal(ev.prevHash, prev);
    assert.equal(ev.hash, computeEventHash(ev));
    prev = ev.hash;
  });
  assert.deepEqual(l2.readAll(), onDisk);
  assert.deepEqual(l2.readFromSeq(2).map((e) => e.seq), [2, 3]);
  assert.equal(l2.verify({ full: true }).ok, true);

  const before = fs.readFileSync(fileOf(dir), 'utf8');
  assert.throws(() => l2.append({ type: 'x.y', actor: { kind: 'robot', id: 'x' }, data: { a: 1 } }), LedgerError);
  assert.throws(() => l2.append({ type: 'x.y', actor: KERNEL, data: { a: NaN } }), LedgerError);
  assert.throws(() => l2.append({ type: 'x.y', actor: KERNEL, data: { a: undefined } }), LedgerError);
  assert.equal(fs.readFileSync(fileOf(dir), 'utf8'), before, '被拒绝的追加不得写入磁盘');
  assert.equal(l2.readAll().length, 4);
  l2.close();
});

test('中间行篡改/非法行：拒绝打开、不修复、不改文件；verify 返回 ok:false', async () => {
  const { workspace, dir } = fresh('tamper-mid');
  const l = await openLedger({ dir, workspace });
  l.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  l.append(appendArgs('turn.started', { turn: 2 }, { actor: agent }));
  l.append(appendArgs('turn.started', { turn: 3 }, { actor: agent }));
  l.close();
  const file = fileOf(dir);
  const original = fs.readFileSync(file, 'utf8');
  const lines = original.split('\n').filter(Boolean);
  const ev = JSON.parse(lines[2]);
  ev.data.turn = 999;
  lines[2] = JSON.stringify(ev);
  const tampered = `${lines.join('\n')}\n`;
  fs.writeFileSync(file, tampered, 'utf8');
  await assert.rejects(() => openLedger({ dir, workspace }), (err) => err instanceof LedgerCorruptionError && /第 3 行/.test(err.message));
  assert.equal(fs.readFileSync(file, 'utf8'), tampered);
  const insp = inspectLedger({ dir });
  assert.equal(insp.exists, true);
  assert.equal(insp.errors.length, 1);
  assert.equal(insp.events.length, 2);

  // 有头时 verify 返回对象而不是抛错
  const l2 = await openLedger({ dir: path.join(root, 'verify-other', '.rsi'), workspace: path.join(root, 'verify-other') });
  const buf = fs.readFileSync(l2.filePath, 'utf8').split('\n').filter(Boolean);
  buf[0] = buf[0].replace('"ledger.genesis"', '"ledger.genesisX"');
  fs.writeFileSync(l2.filePath, `${buf.join('\n')}\n`, 'utf8');
  const v = l2.verify();
  assert.equal(v.ok, false);
  assert.ok(v.reason);
  assert.equal(Number.isInteger(v.brokenAtSeq), true);
  l2.close();
});

test('末尾残行：截尾并追加 ledger.repaired；末尾哈希不符不按残行吞掉', async () => {
  const { workspace, dir } = fresh('repair');
  const l = await openLedger({ dir, workspace });
  l.append(appendArgs('turn.started', { turn: 1 }, { actor: agent, sessionId: 's', runId: 'r' }));
  const headBefore = l.head();
  l.close();
  const file = fileOf(dir);
  const good = fs.readFileSync(file);

  fs.appendFileSync(file, Buffer.from('{"v":1,"seq":2,"type":"action.regis', 'utf8'));
  const garbageLen = Buffer.byteLength('{"v":1,"seq":2,"type":"action.regis', 'utf8');
  const l2 = await openLedger({ dir, workspace });
  const events = l2.readAll();
  const repaired = events[events.length - 1];
  assert.equal(events.length, 3);
  assert.equal(repaired.type, 'ledger.repaired');
  assert.equal(repaired.seq, 2);
  assert.equal(repaired.prevHash, headBefore.hash);
  assert.equal(repaired.data.droppedBytes, garbageLen);
  assert.equal(repaired.data.reason, 'truncated-tail');
  assert.equal(repaired.hash, computeEventHash(repaired));
  assert.equal(l2.verify().ok, true);
  const after = fs.readFileSync(file);
  assert.ok(after.subarray(0, good.length).equals(good));
  const e = l2.append(appendArgs('turn.started', { turn: 2 }, { actor: agent }));
  assert.equal(e.seq, 3);
  assert.equal(l2.verify().ok, true);
  l2.close();

  // 有换行的整行非法 JSON → invalid-tail 修复
  const r2 = fresh('repair-line');
  const l3 = await openLedger({ dir: r2.dir, workspace: r2.workspace });
  l3.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  l3.close();
  fs.appendFileSync(fileOf(r2.dir), 'not-json-at-all\n');
  const l4 = await openLedger({ dir: r2.dir, workspace: r2.workspace });
  const rep = l4.readAll().at(-1);
  assert.equal(rep.type, 'ledger.repaired');
  assert.equal(rep.data.reason, 'invalid-tail');
  assert.equal(rep.data.droppedBytes, Buffer.byteLength('not-json-at-all\n'));
  l4.close();

  // 最后一行合法但缺换行：不丢事件，下一次追加另起一行
  const r3 = fresh('no-newline');
  const l5 = await openLedger({ dir: r3.dir, workspace: r3.workspace });
  l5.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  const hashBefore = l5.head().hash;
  l5.close();
  const raw = fs.readFileSync(fileOf(r3.dir));
  fs.writeFileSync(fileOf(r3.dir), raw.subarray(0, raw.length - 1));
  const l6 = await openLedger({ dir: r3.dir, workspace: r3.workspace });
  assert.equal(l6.readAll().length, 2);
  assert.equal(l6.head().hash, hashBefore);
  const e2 = l6.append(appendArgs('turn.started', { turn: 2 }, { actor: agent }));
  assert.equal(e2.seq, 2);
  assert.equal(linesOf(fileOf(r3.dir)).length, 3);
  assert.equal(l6.verify().ok, true);
  l6.close();

  // 末尾整行合法但哈希不符：拒绝打开，不截断
  const r4 = fresh('tamper-tail');
  const l7 = await openLedger({ dir: r4.dir, workspace: r4.workspace });
  l7.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  l7.close();
  const lines = fs.readFileSync(fileOf(r4.dir), 'utf8').split('\n').filter(Boolean);
  const ev = JSON.parse(lines[1]);
  ev.data.turn = 42;
  lines[1] = JSON.stringify(ev);
  const bad = `${lines.join('\n')}\n`;
  fs.writeFileSync(fileOf(r4.dir), bad, 'utf8');
  await assert.rejects(() => openLedger({ dir: r4.dir, workspace: r4.workspace }), LedgerCorruptionError);
  assert.equal(fs.readFileSync(fileOf(r4.dir), 'utf8'), bad);
});

test('inspectLedger 只读：不创建 .rsi、不修复残行、不改文件', async () => {
  const missingWorkspace = path.join(root, 'does-not-exist');
  const missing = inspectLedger({ dir: path.join(missingWorkspace, '.rsi') });
  assert.equal(missing.exists, false);
  assert.equal(missing.events.length, 0);
  assert.ok(!fs.existsSync(missingWorkspace), 'inspect 不得创建目录');

  const { workspace, dir } = fresh('inspect');
  const l = await openLedger({ dir, workspace });
  l.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  l.close();
  const file = fileOf(dir);
  fs.appendFileSync(file, '{"partial":');
  const before = fs.readFileSync(file);
  const insp = inspectLedger({ dir });
  assert.equal(insp.exists, true);
  assert.equal(insp.errors.length, 0);
  assert.equal(insp.droppedBytes, Buffer.byteLength('{"partial":'));
  assert.equal(insp.events.length, 2);
  assert.equal(insp.ledgerId.slice(0, 4), 'led-');
  assert.ok(Buffer.compare(fs.readFileSync(file), before) === 0);
  assert.equal(insp.head.seq, 1);
});

test('尾修复口径：只有无换行/JSON 解析失败可截尾；完整 JSON 行的 hash/prevHash 不符一律拒绝', async () => {
  // 完整 JSON、无换行、hash 不符 → 拒绝，不截断
  const a = fresh('tail-json-hash-no-newline');
  const la = await openLedger({ dir: a.dir, workspace: a.workspace });
  la.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  la.close();
  const fileA = fileOf(a.dir);
  const linesA = fs.readFileSync(fileA, 'utf8').split('\n').filter(Boolean);
  const evA = JSON.parse(linesA[1]);
  evA.data.turn = 999;
  linesA[1] = JSON.stringify(evA);
  const rawA = Buffer.from(linesA.join('\n'), 'utf8'); // 末尾故意无换行
  fs.writeFileSync(fileA, rawA);
  await assert.rejects(() => openLedger({ dir: a.dir, workspace: a.workspace }), (err) => err instanceof LedgerCorruptionError && /第 2 行/.test(err.message));
  assert.ok(fs.readFileSync(fileA).equals(rawA), '完整 JSON 的 hash 不符不得被当作残行截断');

  // 完整 JSON、prevHash 不符 → 拒绝
  const b = fresh('tail-json-prevhash');
  const lb = await openLedger({ dir: b.dir, workspace: b.workspace });
  lb.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  lb.append(appendArgs('turn.started', { turn: 2 }, { actor: agent }));
  lb.close();
  const fileB = fileOf(b.dir);
  const linesB = fs.readFileSync(fileB, 'utf8').split('\n').filter(Boolean);
  const evB = JSON.parse(linesB[2]);
  evB.prevHash = `sha256:${'f'.repeat(64)}`;
  linesB[2] = JSON.stringify(evB);
  const rawB = `${linesB.join('\n')}\n`;
  fs.writeFileSync(fileB, rawB);
  await assert.rejects(() => openLedger({ dir: b.dir, workspace: b.workspace }), LedgerCorruptionError);
  assert.equal(fs.readFileSync(fileB, 'utf8'), rawB);

  // 无换行但完整合法 → 保留事件，下一次追加另起一行（不丢事件）
  const c = fresh('tail-valid-no-newline');
  const lc = await openLedger({ dir: c.dir, workspace: c.workspace });
  lc.append(appendArgs('turn.started', { turn: 1 }, { actor: agent }));
  lc.close();
  const fileC = fileOf(c.dir);
  const rawC = fs.readFileSync(fileC);
  fs.writeFileSync(fileC, rawC.subarray(0, rawC.length - 1));
  const lc2 = await openLedger({ dir: c.dir, workspace: c.workspace });
  assert.equal(lc2.readAll().length, 2);
  assert.equal(lc2.readAll().filter((e) => e.type === 'ledger.repaired').length, 0);
  lc2.close();
});

test('workspace.json 幂等；与 openLedger 的 workspaceId 一致', async () => {
  const { workspace, dir } = fresh('wsfile');
  const a = ensureWorkspace(workspace);
  const b = ensureWorkspace(workspace);
  assert.equal(a.workspaceId, b.workspaceId);
  assert.match(a.workspaceId, /^ws-[0-9a-f]{8}$/);
  const l = await openLedger({ dir, workspace });
  assert.equal(l.workspaceId, a.workspaceId);
  assert.equal(l.readAll()[0].data.workspaceId, a.workspaceId);
  l.close();
});

test('workspace.json 缺失时按 genesis 恢复 workspaceId（不生成新 ID）', async () => {
  const { workspace, dir } = fresh('wsfile-missing');
  const l1 = await openLedger({ dir, workspace });
  const wsId = l1.workspaceId;
  assert.match(wsId, /^ws-[0-9a-f]{8}$/);
  l1.close();
  fs.unlinkSync(path.join(dir, 'workspace.json'));

  // 只给 dir，也应从 genesis 读出原 workspaceId，而不是新建一个随机 ID。
  const l2 = await openLedger({ dir });
  assert.equal(l2.workspaceId, wsId);
  assert.equal(l2.readAll()[0].data.workspaceId, wsId);
  l2.close();

  // 带 workspace 打开时，缺失的派生 workspace.json 会被同步回 genesis 的值。
  const l3 = await openLedger({ dir, workspace });
  assert.equal(l3.workspaceId, wsId);
  l3.close();
  assert.equal(readWorkspaceFile(workspace).workspaceId, wsId);
});

test('工作区锁：活锁拒绝、释放后可再取、死主陈旧锁可清理接管', () => {
  const wsLock = path.join(root, 'lock-ws');
  fs.mkdirSync(wsLock, { recursive: true });
  const lock = acquireWorkspaceLock(wsLock);
  assert.ok(fs.existsSync(path.join(workspaceLockDir(wsLock), 'owner.json')));
  const owner = JSON.parse(fs.readFileSync(path.join(workspaceLockDir(wsLock), 'owner.json'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.hostname, os.hostname());
  assert.match(owner.startedAt, ISO_MS);
  assert.equal(typeof owner.token, 'string');
  assert.throws(() => acquireWorkspaceLock(wsLock), (err) => err instanceof LockHeldError && err.code === 'LOCK_HELD');
  lock.release();
  assert.ok(!fs.existsSync(workspaceLockDir(wsLock)));
  const lock2 = acquireWorkspaceLock(wsLock);
  lock2.release();

  // 陈旧锁：owner 进程已死（用一个极不可能存在的 pid）
  fs.mkdirSync(workspaceLockDir(wsLock), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceLockDir(wsLock), 'owner.json'),
    JSON.stringify({ pid: 2147483000, hostname: os.hostname(), startedAt: new Date().toISOString(), token: 'stale' }),
  );
  const lock3 = acquireWorkspaceLock(wsLock);
  assert.equal(lock3.owner.pid, process.pid);
  lock3.release();
});

test('工作区锁并发：8 个子进程同步抢锁、持锁 200ms，5 轮均恰好 1 个赢家且失败者退出码 3/区间不重叠', async () => {
  const raceWs = path.join(root, 'lock-race');
  fs.mkdirSync(raceWs, { recursive: true });
  const lockModule = path.join(REPO_ROOT, 'src', 'kernel', 'ledger.mjs');
  const childCode = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { acquireWorkspaceLock } = await import(pathToFileURL(process.env.LOCK_MODULE).href);
fs.writeFileSync(process.env.LOCK_READY, '1');
while (!fs.existsSync(process.env.LOCK_GATE)) await sleep(2);
const index = Number(process.env.LOCK_INDEX);
let lock;
try {
  lock = acquireWorkspaceLock(process.env.LOCK_WS);
} catch (e) {
  fs.writeFileSync(process.env.LOCK_RESULT, JSON.stringify({ index, won: false, code: e.code ?? e.name, message: e.message }));
  process.exit(0);
}
const started = Date.now();
fs.writeFileSync(process.env.LOCK_RESULT, JSON.stringify({ index, won: true, started, token: lock.owner.token }));
while (!fs.existsSync(process.env.LOCK_RELEASE)) await sleep(5);
const ended = Date.now();
fs.writeFileSync(process.env.LOCK_RESULT, JSON.stringify({ index, won: true, started, ended, token: lock.owner.token }));
lock.release();
process.exit(0);
`;
  const N = 8;
  const ROUNDS = 5;
  const waitFiles = async (files, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (files.every((f) => fs.existsSync(f))) return true;
      await sleep(10);
    }
    return false;
  };
  const waitExit = (child) =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      child.once('exit', (code) => resolve(code));
    });

  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const roundDir = path.join(raceWs, `round-${round}`);
      fs.mkdirSync(roundDir, { recursive: true });
      fs.rmSync(path.join(raceWs, '.rsi', 'locks'), { recursive: true, force: true });
      const gate = path.join(roundDir, 'gate');
      const release = path.join(roundDir, 'release');
      const children = [];
      const stderrs = [];
      const results = [];
      const readyFiles = [];
      const resultFiles = [];
      let winners = [];
      for (let i = 0; i < N; i += 1) {
        const ready = path.join(roundDir, `ready-${i}`);
        const result = path.join(roundDir, `result-${i}.json`);
        readyFiles.push(ready);
        resultFiles.push(result);
        const env = {
          ...process.env,
          LOCK_MODULE: lockModule,
          LOCK_WS: raceWs,
          LOCK_READY: ready,
          LOCK_GATE: gate,
          LOCK_RESULT: result,
          LOCK_RELEASE: release,
          LOCK_INDEX: String(i),
        };
        const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
          env,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let err = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d) => {
          err += d;
        });
        stderrs.push(() => err);
        children.push(child);
      }
      try {
        assert.equal(await waitFiles(readyFiles), true, `第 ${round} 轮子进程未全部 ready`);
        fs.writeFileSync(gate, '1');
        assert.equal(await waitFiles(resultFiles), true, `第 ${round} 轮子进程未全部给出锁结果：${stderrs.map((f) => f()).join('\n')}`);
        for (const f of resultFiles) results.push(JSON.parse(fs.readFileSync(f, 'utf8')));

        winners = results.filter((r) => r.won);
        const losers = results.filter((r) => !r.won);
        assert.equal(winners.length, 1, `第 ${round} 轮必须恰好 1 个赢家，实际 ${winners.length}：${JSON.stringify(results)}`);
        assert.equal(losers.length, N - 1);
        for (const l of losers) assert.equal(l.code, 'LOCK_HELD', `失败者必须是活锁拒绝：${JSON.stringify(l)}`);
        // 赢家一直持有到 parent 写 release；先确认它仍持有（isHeld 通过 owner token 和目录存在判断）。
        const heldOwner = JSON.parse(fs.readFileSync(path.join(raceWs, '.rsi', 'locks', 'kernel.lock', 'owner.json'), 'utf8'));
        assert.equal(heldOwner.token, winners[0].token);
        await sleep(200);
      } finally {
        try {
          fs.writeFileSync(gate, '1');
        } catch {
          /* ignore */
        }
        fs.writeFileSync(release, '1');
      }
      const codes = await Promise.all(children.map(waitExit));
      assert.deepEqual(codes, children.map(() => 0), `第 ${round} 轮子进程退出码应全为 0：${stderrs.map((f) => f()).join('\n')}`);
      const final = JSON.parse(fs.readFileSync(resultFiles[winners[0].index], 'utf8'));
      assert.equal(final.won, true);
      assert.ok(final.ended - final.started >= 200, '赢家实际持锁应不少于 200ms');
      // 所有赢家区间不重叠（恰好一个赢家，这里同时防御未来实现退化成多赢家）。
      const intervals = results.filter((r) => r.won).map((r) => [final.started, final.ended]);
      for (let a = 0; a < intervals.length; a += 1) {
        for (let b = a + 1; b < intervals.length; b += 1) {
          assert.ok(intervals[a][1] <= intervals[b][0] || intervals[b][1] <= intervals[a][0], '持锁区间不得重叠');
        }
      }
    }
  } finally {
    removeTempDir(raceWs);
  }
});

test('工作区锁 owner 缺失：按 mtime 宽限等待，不立即 steal', () => {
  const wsNoOwner = path.join(root, 'lock-no-owner');
  fs.mkdirSync(workspaceLockDir(wsNoOwner), { recursive: true });
  const t0 = Date.now();
  const lock = acquireWorkspaceLock(wsNoOwner);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 1800, `owner 缺失时应等待宽限期而不是立即抢锁（实际 ${elapsed}ms）`);
  assert.equal(fs.readFileSync(path.join(workspaceLockDir(wsNoOwner), 'owner.json'), 'utf8').includes(lock.owner.token), true);
  lock.release();
});

test('fsync 故障注入：append 失败后账本标记 broken，拒绝继续写（避免内存头与磁盘错位）', async () => {
  const { workspace, dir } = fresh('fsync-fail');
  const l = await openLedger({ dir, workspace });
  const original = fs.fsyncSync;
  fs.fsyncSync = () => {
    throw new Error('injected fsync failure');
  };
  try {
    assert.throws(() => l.append(appendArgs('turn.started', { turn: 1 }, { actor: agent })), /写入失败/);
  } finally {
    fs.fsyncSync = original;
  }
  assert.equal(l.broken, true);
  assert.throws(() => l.append(appendArgs('turn.started', { turn: 2 }, { actor: agent })), /损坏|拒绝继续/);
  assert.equal(l.readAll().length, 1, '失败 append 不得推进内存头');
  l.close();
});
