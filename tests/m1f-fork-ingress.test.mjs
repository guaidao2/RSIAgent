// M1f：父内核内的 fork 请求队列（动作内 agent）与 .rsi/human 人类队列入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inspectLedger } from '../src/kernel/ledger.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { submitHumanCommand } from '../src/kernel/requests.mjs';
import { getForkRecord } from '../src/kernel/fork.mjs';
import { makeTempDir, removeTempDir, localConfig, REPO_ROOT } from './helpers.mjs';
import { ofType, parentEvents, writeModelConfig, forkEnv, startServer, finalOpenAI, sendJsonAsSse, waitFor, sleep } from './m1f-fork-helpers.mjs';
import { startTuiHost } from '../src/cli/tui-host.mjs';

const RSI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'rsi.mjs');

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

test('M1f 动作内 agent 请求：rsi fork create 只写请求队列，父内核边界消费并写 fork.created{createdBy agent,requestId}', async () => {
  const root = makeTempDir('m1f-ingress');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    const bashPath = (await resolveBash({})).path;
    const config = localConfig(ws, { bash: { path: bashPath } });
    const cmd = `"${process.execPath}" "${RSI_PATH}" fork create --workspace "${ws}" --mission child-via-request --no-start --json`;
    const model = createScriptedModel([
      {
        toolCalls: [
          {
            callId: 'c1',
            name: 'bash',
            arguments: { command: cmd, expect: { statement: '写 fork 请求', assertions: [{ type: 'exit_eq', value: 0 }] } },
          },
        ],
      },
      { text: 'parent done' },
    ]);
    const res = await runAgent({ workspace: ws, config, model, goal: '父任务' });
    assert.equal(res.status, 'idle');
    const evs = eventsOf(ws);
    assert.equal(ofType(evs, 'submission.rejected').length, 0);
    const created = ofType(evs, 'fork.created')[0];
    assert.ok(created, '父内核边界应消费 fork.create 请求并写 fork.created');
    assert.equal(created.data.mission, 'child-via-request');
    assert.equal(created.data.createdBy.kind, 'agent');
    assert.ok(typeof created.data.createdBy.requestId === 'string' && created.data.createdBy.requestId.startsWith('req-'));
    assert.equal(created.data.supervisor.type, 'parent_agent');
    assert.equal(created.data.supervisor.parentRunId, res.runId);
    assert.equal(created.data.depth, 1);
    assert.equal(getForkRecord(evs, created.data.forkId).state, 'created');
    // 请求文件移入 processed
    const processed = fs.readdirSync(path.join(ws, '.rsi', 'requests', 'processed'));
    assert.ok(processed.some((n) => n.endsWith('.json')));
    // 动作内 CLI 没有直接写父账本：fork.created 由父内核边界（不是动作子进程）写
    const reg = ofType(evs, 'action.registered')[0];
    assert.ok(reg.seq < created.seq);
  } finally {
    removeTempDir(root);
  }
});

test('M1f 人类队列：.rsi/human 的 fork.create（ui/false）由内核边界执行并记 human.command{channel:"ui",verified:false}', async () => {
  const root = makeTempDir('m1f-ingress-human');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  try {
    const bashPath = (await resolveBash({})).path;
    const config = localConfig(ws, { bash: { path: bashPath } });
    const commandId = submitHumanCommand(ws, {
      kind: 'fork.create',
      payload: { mission: 'human-via-queue', start: false, workspacePolicy: 'new' },
      origin: 'ui',
      channel: 'ui',
      source: 'ui',
      confirmed: true,
    });
    const model = createScriptedModel([{ text: 'parent done' }]);
    const res = await runAgent({ workspace: ws, config, model, goal: '父任务-human' });
    assert.equal(res.status, 'idle');
    const evs = eventsOf(ws);
    const hc = ofType(evs, 'human.command').find((e) => e.data.commandId === commandId);
    assert.ok(hc, '应写 human.command');
    assert.equal(hc.data.kind, 'fork.create');
    assert.equal(hc.data.channel, 'ui');
    assert.equal(hc.data.verified, false);
    assert.equal(hc.actor.kind, 'human');
    const created = ofType(evs, 'fork.created')[0];
    assert.ok(created);
    assert.equal(created.data.mission, 'human-via-queue');
    assert.equal(created.data.createdBy.kind, 'human');
    assert.equal(created.data.createdBy.commandId, commandId);
    assert.equal(created.data.createdBy.channel, 'ui');
    assert.equal(fs.existsSync(path.join(ws, '.rsi', 'human', `${commandId}.json`)), false);
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', 'processed', `${commandId}.json`)));
    // 人类命令只触发一次（再次运行不重复 fork.created）
    const res2 = await runAgent({ workspace: ws, config, model: createScriptedModel([{ text: 'again' }]), goal: '父任务-human2' });
    assert.equal(res2.status, 'idle');
    assert.equal(ofType(eventsOf(ws), 'fork.created').length, 1);
  } finally {
    removeTempDir(root);
  }
});

test('M1f TUI host：空闲时消费 fork.create 人类命令，经受信控制事务（持父锁）写 fork.created 并记 ui/false，不直接写账本', async () => {
  const root = makeTempDir('m1f-host-fork');
  const ws = path.join(root, 'ws');
  const home = path.join(root, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  let server = null;
  let host = null;
  try {
    server = await startServer((rec, res) => sendJsonAsSse(res, finalOpenAI('done')));
    const cfg = writeModelConfig(root, server.port);
    const env = forkEnv(home, server.port, { RSI_CONFIG: cfg });
    const commandId = 'cmd-1765693200123456-ffff0001';
    const humanDir = path.join(ws, '.rsi', 'human');
    fs.mkdirSync(humanDir, { recursive: true });
    fs.writeFileSync(
      path.join(humanDir, `${commandId}.json`),
      `${JSON.stringify({
        schema: 'rsi.human/1',
        commandId,
        kind: 'fork.create',
        createdAt: new Date().toISOString(),
        origin: { kind: 'ui' },
        channel: 'ui',
        source: 'ui',
        confirmed: true,
        payload: { mission: 'host-fork', start: false, workspacePolicy: 'new' },
      })}\n`,
      'utf8',
    );
    host = startTuiHost({ workspace: ws, env, intervalMs: 80, onLog: () => {} });
    assert.ok(host);
    await waitFor(() => eventsOf(ws).some((e) => e.type === 'fork.created' && e.data?.mission === 'host-fork'), { timeoutMs: 20000, label: 'host fork.created' });
    const evs = eventsOf(ws);
    const hc = ofType(evs, 'human.command').find((e) => e.data.commandId === commandId);
    assert.ok(hc);
    assert.equal(hc.data.kind, 'fork.create');
    assert.equal(hc.data.channel, 'ui');
    assert.equal(hc.data.verified, false);
    const created = ofType(evs, 'fork.created')[0];
    assert.equal(created.data.createdBy.kind, 'human');
    assert.equal(created.data.createdBy.channel, 'ui');
    assert.equal(created.actor.id, 'fork');
    assert.equal(fs.existsSync(path.join(humanDir, `${commandId}.json`)), false);
    assert.ok(fs.existsSync(path.join(humanDir, 'processed', `${commandId}.json`)));
  } finally {
    try {
      host?.stop();
    } catch {
      /* ignore */
    }
    if (server) await server.close();
    removeTempDir(root);
  }
});
