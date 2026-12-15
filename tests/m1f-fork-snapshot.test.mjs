// M1f：fork 快照不可变、子账本 genesis/seed 哈希一致性、父子隔离基线。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalize, sha256Tag } from '../src/kernel/ledger.mjs';
import { ensureEmptyBlob } from '../src/kernel/bash.mjs';
import { openLedger } from '../src/kernel/ledger.mjs';
import { createSnapshot, verifyVersionDir } from '../src/kernel/tools.mjs';
import { createToolVersion, jsonqSource } from './m1a-helpers.mjs';
import { getForkRecord } from '../src/kernel/fork.mjs';
import {
  forkWorkspace,
  writeModelConfig,
  forkEnv,
  parentEvents,
  ofType,
  forkDirOf,
  childWsOf,
  childEvents,
  forkStatus,
  forkReconcile,
  createForkCli,
  readJson,
  startServer,
  finalOpenAI,
  sendJsonAsSse,
  runCli,
  removeTempDir,
} from './m1f-fork-helpers.mjs';

test('M1f 快照不可变：fork.created/manifest/seed/genesis 哈希一致；父后续变化不影响已建 fork', async () => {
  const { root, ws, home } = forkWorkspace('m1f-snapshot');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    fs.writeFileSync(path.join(ws, 'notes.txt'), 'parent notes\n');
    fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'sub', 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(ws, '.tmp'), 'excluded\n');
    const created = createForkCli(ws, env, cfg, { mission: '同题实验', args: ['--no-start', '--workspace-policy', 'copy'] });
    const forkId = created.forkId;
    assert.ok(/^frk-[0-9a-f]{8}-[0-9a-f]{8}$/.test(forkId));
    const pEvents = parentEvents(ws);
    const forkCreated = ofType(pEvents, 'fork.created')[0];
    assert.ok(forkCreated);
    assert.equal(forkCreated.data.forkId, forkId);
    assert.equal(forkCreated.data.snapshotSha, created.snapshotSha);
    assert.equal(forkCreated.data.kernelVersion, JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version);
    assert.equal(forkCreated.data.parentRef.seq, forkCreated.seq - 1);
    assert.equal(forkCreated.data.parentRef.hash, pEvents[forkCreated.seq - 1].hash);
    assert.ok(forkCreated.data.promptSetSha.startsWith('sha256:'));
    assert.equal(forkCreated.data.limits.depth, 1);
    assert.equal(forkCreated.data.depth, 1);
    assert.equal(forkCreated.data.workspace.policy, 'copy');
    assert.ok(forkCreated.data.workspace.fileCount >= 2);
    assert.equal(forkCreated.data.supervisor.type, 'human');
    const forkDir = forkDirOf(ws, forkId);
    const manifest = readJson(path.join(forkDir, 'snapshot', 'manifest.json'));
    assert.equal(manifest.forkId, forkId);
    const mBody = { ...manifest };
    delete mBody.snapshotSha;
    assert.equal(sha256Tag(canonicalize(mBody)), manifest.snapshotSha);
    assert.equal(manifest.snapshotSha, created.snapshotSha);
    const seedFile = readJson(path.join(childWsOf(ws, forkId), '.rsi', 'fork', 'seed.json'));
    assert.equal(seedFile.snapshotSha, manifest.snapshotSha);
    assert.equal(seedFile.forkId, forkId);
    const seedBody = { ...seedFile };
    delete seedBody.seedSha;
    delete seedBody.snapshotSha;
    delete seedBody.origin;
    assert.equal(sha256Tag(canonicalize(seedBody)), seedFile.seedSha);
    const cEvents = childEvents(ws, forkId);
    assert.equal(cEvents[0].type, 'ledger.genesis');
    assert.equal(cEvents[0].data.kind, 'fork');
    assert.equal(cEvents[0].data.forkId, forkId);
    assert.equal(cEvents[0].data.origin.id, forkCreated.id);
    assert.equal(cEvents[0].data.origin.hash, forkCreated.hash);
    assert.equal(cEvents[0].data.origin.ledgerId, forkCreated.data.parentRef.ledgerId);
    const forkSeed = ofType(cEvents, 'fork.seed');
    assert.equal(forkSeed.length, 1);
    assert.equal(forkSeed[0].data.seedSha, seedFile.seedSha);
    assert.equal(forkSeed[0].data.snapshotSha, manifest.snapshotSha);
    assert.equal(forkSeed[0].actor.id, 'fork-seed');
    // 工作区 copy：普通文件复制、.rsi/.tmp 排除
    const childWs = childWsOf(ws, forkId);
    assert.equal(fs.readFileSync(path.join(childWs, 'notes.txt'), 'utf8'), 'parent notes\n');
    assert.equal(fs.readFileSync(path.join(childWs, 'sub', 'a.txt'), 'utf8'), 'a\n');
    assert.ok(!fs.existsSync(path.join(childWs, '.tmp')));
    // 父后续变化
    fs.writeFileSync(path.join(ws, 'notes.txt'), 'parent changed\n');
    fs.writeFileSync(path.join(ws, 'late.txt'), 'late\n');
    const manifestAfter = readJson(path.join(forkDir, 'snapshot', 'manifest.json'));
    assert.deepEqual(manifestAfter, manifest);
    assert.equal(fs.readFileSync(path.join(childWs, 'notes.txt'), 'utf8'), 'parent notes\n');
    assert.ok(!fs.existsSync(path.join(childWs, 'late.txt')));
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'created');
    // --no-start 不因 reconcile 被判失败
    const rec1 = forkReconcile(ws, env, cfg);
    assert.equal(rec1.status, 0, rec1.stderr);
    assert.equal(getForkRecord(parentEvents(ws), forkId).state, 'created');
    // 只读命令不写父账本
    const before = fs.statSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl')).size;
    const st = forkStatus(ws, forkId, env, cfg);
    assert.equal(st.status, 'created');
    assert.equal(st.budget.mode, 'limited');
    assert.equal(fs.statSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl')).size, before);
    const list = runCli(['fork', 'list', '--workspace', ws, '--config', cfg, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(list.status, 0, list.stderr);
    const listJson = JSON.parse(list.stdout);
    assert.equal(listJson.forks.some((f) => f.forkId === forkId), true);
    // 父 status 不混入 fork 子会话
    const statusCli = runCli(['status', '--workspace', ws, '--json'], { ws, env, timeoutMs: 30000 });
    assert.equal(statusCli.status, 0, statusCli.stderr);
    const statusJson = JSON.parse(statusCli.stdout);
    assert.equal(statusJson.sessions.some((s) => s.createdBy === 'fork'), false);
    assert.equal(statusJson.forks.some((f) => f.forkId === forkId), true);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 种子基线：父经验/约束/记忆复制进子 seed，子不伪造父事件；父后续变化不进入子', async () => {
  const { root, ws, home } = forkWorkspace('m1f-seed');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    // 造一个带证据的父经验
    const { openLedger } = await import('../src/kernel/ledger.mjs');
    const empty = ensureEmptyBlob(ws);
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const e1 = l.append({ type: 'evidence.recorded', data: { evidenceId: 'ev-00000001-00000001', actionId: null, kind: 'note', label: 'note', sha256: `sha256:${empty.sha256}`, bytes: 0 } }, { fsync: true });
    void e1;
    l.append(
      {
        type: 'experience.recorded',
        actor: { kind: 'agent', id: 'main' },
        data: {
          experienceId: 'exp-00000001-00000001',
          title: '先看日志再改',
          text: '每次失败先读 stderr 再定位',
          kind: 'recipe',
          tags: ['debug'],
          evidenceIds: ['ev-00000001-00000001'],
          inject: 'normal',
          createdAt: new Date().toISOString(),
        },
      },
      { fsync: true },
    );
    l.append({ type: 'human.hint', actor: { kind: 'human', id: 'cli' }, data: { kind: 'constraint', text: '不要删除证据', persistence: 'workspace', channel: 'cli', verified: true } }, { fsync: true });
    l.append({ type: 'memory.updated', actor: { kind: 'kernel', id: 'main' }, data: { snapshotId: 'mem-00000001', files: [], totalBytes: 0 } }, { fsync: true });
    fs.mkdirSync(path.join(ws, '.rsi', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.rsi', 'memory', 'notes.md'), '# 项目记忆\n- 只读优先\n');
    l.close();
    const created = createForkCli(ws, env, cfg, { mission: '带种子', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const childWs = childWsOf(ws, forkId);
    const seedFile = readJson(path.join(childWs, '.rsi', 'fork', 'seed.json'));
    assert.equal(seedFile.experiences.length, 1);
    assert.equal(seedFile.experiences[0].experienceId, 'exp-00000001-00000001');
    assert.equal(seedFile.experiences[0].evidenceScope, 'external');
    assert.ok(seedFile.experiences[0].evidenceIds[0].ledger === 'workspace');
    assert.equal(seedFile.constraints.some((c) => c.text === '不要删除证据'), true);
    assert.equal(seedFile.memory.some((m) => m.path === '.rsi/memory/notes.md'), true);
    assert.ok(fs.existsSync(path.join(childWs, '.rsi', 'memory', 'notes.md')));
    const cEvents = childEvents(ws, forkId);
    assert.equal(ofType(cEvents, 'experience.recorded').length, 0);
    assert.equal(ofType(cEvents, 'mode.registered').length, 0);
    assert.equal(ofType(cEvents, 'prompt.applied').length, 0);
    const forkCreated = ofType(parentEvents(ws), 'fork.created')[0];
    assert.ok(forkCreated.data.seed.experiences.length === 1);
    assert.ok(forkCreated.data.experienceRefs.length >= 1);
    assert.ok(forkCreated.data.constraintRefs.length >= 1);
    assert.ok(forkCreated.data.memoryRefs.length >= 1);
    // 父后续经验/约束不进入已建子
    const l2 = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l2.append({ type: 'human.hint', actor: { kind: 'human', id: 'cli' }, data: { kind: 'constraint', text: '后来加的约束', persistence: 'workspace', channel: 'cli', verified: true } }, { fsync: true });
    l2.close();
    const seedAfter = readJson(path.join(childWs, '.rsi', 'fork', 'seed.json'));
    assert.equal(seedAfter.constraints.some((c) => c.text === '后来加的约束'), false);
    assert.equal(seedAfter.seedSha, seedFile.seedSha);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});

test('M1f 工具快照：active stable 工具版本目录复制并重算哈希；父后续改动不影响子', async () => {
  const { root, ws, home } = forkWorkspace('m1f-tool-snapshot');
  let server;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port);
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const prefix = l.ledgerPrefix;
    const name = 'jsonq';
    const version = '1.0.0';
    const intentId = `int-${prefix}-aaaaaaaa`;
    createToolVersion(ws, { name, version, intentId, source: jsonqSource() });
    const snap = createSnapshot({ ws, name, version, ledgerPrefix: prefix });
    assert.equal(snap.ok, true, JSON.stringify(snap));
    l.append(
      { type: 'tool.lifecycle', actor: { kind: 'kernel', id: 'main' }, data: { tool: name, version, from: 'candidate', to: 'trial', reason: 'verification_met', layer: 'workspace', manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, modes: [], modeBinding: '' } },
      { fsync: true },
    );
    l.append(
      { type: 'tool.lifecycle', actor: { kind: 'kernel', id: 'main' }, data: { tool: name, version, from: 'trial', to: 'stable', reason: 'oracle_met', layer: 'workspace', manifestSha256: snap.manifestSha256, filesSha256: snap.filesSha256, modes: [], modeBinding: '' } },
      { fsync: true },
    );
    l.close();
    const created = createForkCli(ws, env, cfg, { mission: '复制工具', args: ['--no-start', '--workspace-policy', 'new'] });
    const forkId = created.forkId;
    const forkCreated = ofType(parentEvents(ws), 'fork.created').find((e) => e.data.forkId === forkId);
    const tool = forkCreated.data.tools.find((t) => t.name === name && t.version === version);
    assert.ok(tool, 'manifest.tools 应列出 active stable 工具');
    assert.equal(tool.state, 'stable');
    assert.equal(tool.manifestSha, snap.manifestSha256);
    assert.equal(tool.filesSha, snap.filesSha256);
    assert.equal(tool.dir, `.rsi/tools/${name}/versions/${version}`);
    const seed = readJson(path.join(childWsOf(ws, forkId), '.rsi', 'fork', 'seed.json'));
    assert.equal(seed.tools.some((t) => t.name === name && t.version === version && t.manifestSha === snap.manifestSha256), true);
    const childWs = childWsOf(ws, forkId);
    const vd = verifyVersionDir({ ws: childWs, name, version, checkDependencies: false });
    assert.equal(vd.ok, true, JSON.stringify(vd.errors ?? []));
    assert.equal(vd.manifestSha256, snap.manifestSha256);
    assert.equal(vd.filesSha256, snap.filesSha256);
    // 父后续改动工具目录/账本，不影响子
    fs.appendFileSync(path.join(ws, '.rsi', 'tools', name, 'versions', version, 'main.mjs'), '\n// parent changed\n');
    const l2 = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l2.append({ type: 'tool.retire', actor: { kind: 'kernel', id: 'main' }, data: { tool: name, version, reason: 'test' } }, { fsync: true });
    l2.close();
    const childDir = path.join(childWs, '.rsi', 'tools', name, 'versions', version);
    const vd2 = verifyVersionDir({ ws: childWs, name, version, checkDependencies: false });
    assert.equal(vd2.ok, true);
    assert.equal(vd2.manifestSha256, snap.manifestSha256);
    assert.ok(!fs.readFileSync(path.join(childDir, 'main.mjs'), 'utf8').includes('parent changed'));
    const mAfter = readJson(path.join(forkDirOf(ws, forkId), 'snapshot', 'manifest.json'));
    assert.equal(mAfter.snapshotSha, forkCreated.data.snapshotSha);
    assert.equal(mAfter.tools.find((t) => t.name === name).manifestSha, snap.manifestSha256);
  } finally {
    if (server) await server.close();
    removeTempDir(root);
  }
});
