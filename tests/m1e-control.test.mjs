import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { acquireWorkspaceLock, inspectLedger } from '../src/kernel/ledger.mjs';
import { startTuiHost, acquireHostLock, hostLockDir } from '../src/cli/tui-host.mjs';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { localConfig } from './helpers.mjs';
import { makeTempDir, removeTempDir, eventsOf, ofType, cleanEnv, startServer, sendJsonAsSse, finalOpenAI, sleep } from './m1e-helpers.mjs';

const REPO_ROOT = process.cwd();

function writeConfig(home, serverUrl) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ model: { provider: 'openai-compatible', baseUrl: `${serverUrl}/v1`, model: 'gpt-4o', apiKeyEnv: 'RSI_MODEL_KEY' } }),
    'utf8',
  );
}

function writeHuman(ws, { commandId, kind, payload, channel = 'ui', source = 'ui', confirmed = true }) {
  fs.mkdirSync(path.join(ws, '.rsi', 'human'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, '.rsi', 'human', `${commandId}.json`),
    JSON.stringify({ schema: 'rsi.human/1', commandId, kind, createdAt: new Date().toISOString(), origin: { kind: channel }, channel, source, confirmed, payload }),
    'utf8',
  );
}

async function waitFor(fn, timeoutMs = 25000, interval = 100) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await sleep(interval);
  }
}

test('host 控制主机：空闲 session.new → 启动独立内核（boot 认领 human.command applied）；session.close → 受信控制事务落账并移动文件；host 不直接写账本', async () => {
  const root = makeTempDir('m1e-host');
  const server = await startServer((rec, res) => {
    if (rec.url === '/v1/chat/completions' || rec.url === '/v1/chat/completions?') {
      sendJsonAsSse(res, finalOpenAI('host 启动的 run 完成'));
      return;
    }
    res.writeHead(404).end('nf');
  });
  let host = null;
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeConfig(home, server.url);
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'host-test-key' });
    // 预检查：host 锁单实例
    const l1 = acquireHostLock(ws);
    assert.ok(l1);
    assert.equal(acquireHostLock(ws), null, '同一 workspace 同时只有一个 host');
    l1.release();
    assert.ok(!fs.existsSync(hostLockDir(ws)));
    // 写 session.new 人类命令（UI 来源）
    const newId = 'cmd-1765693200123456-aaaa0001';
    writeHuman(ws, { commandId: newId, kind: 'session.new', payload: { goal: 'host 启动目标' } });
    host = startTuiHost({ workspace: ws, env, intervalMs: 80 });
    assert.ok(host, 'host 启动成功');
    const done = await waitFor(() => {
      const evs = eventsOf(ws);
      return evs.some((e) => e.type === 'run.ended');
    });
    assert.ok(done, 'host 启动的独立内核应在超时内完成 run');
    const evs = eventsOf(ws);
    assert.ok(evs.some((e) => e.type === 'session.started' && e.data.goal === 'host 启动目标'));
    const hc = ofType(evs, 'human.command').find((e) => e.data.commandId === newId);
    assert.ok(hc, '内核 boot 认领 session.new 并写 human.command');
    assert.equal(hc.data.kind, 'session.new');
    assert.equal(hc.data.result, 'applied');
    assert.equal(hc.data.channel, 'ui');
    assert.equal(hc.data.source, 'ui');
    assert.equal(hc.data.verified, false);
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', 'processed', `${newId}.json`)), '启动命令移入 processed');
    assert.equal(inspectLedger({ dir: path.join(ws, '.rsi') }).errors.length, 0, 'host 启动的账本链完整');
    // session.close（空闲）→ host 调受信控制事务写 session.closed
    const sessionId = ofType(evs, 'session.started').at(-1).sessionId;
    const closeId = 'cmd-1765693200123456-aaaa0002';
    writeHuman(ws, { commandId: closeId, kind: 'session.close', payload: { sessionId, reason: 'human_close' } });
    const closedOk = await waitFor(() => eventsOf(ws).some((e) => e.type === 'session.closed' && e.data.commandId === closeId));
    assert.ok(closedOk, 'host 调 control-transaction 写 session.closed');
    const evs2 = eventsOf(ws);
    const sc = ofType(evs2, 'session.closed').find((e) => e.data.commandId === closeId);
    assert.equal(sc.data.sessionId, sessionId);
    assert.equal(sc.data.channel, 'ui');
    assert.equal(sc.data.verified, false);
    const hc2 = ofType(evs2, 'human.command').find((e) => e.data.commandId === closeId);
    assert.equal(hc2.data.kind, 'session.close');
    assert.equal(hc2.data.result, 'applied');
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', 'processed', `${closeId}.json`)));
  } finally {
    try {
      host?.stop();
    } catch {
      /* ignore */
    }
    await server.close();
    removeTempDir(root);
  }
});

test('host 控制主机：外部内核持锁时不启动第二个 run；锁释放后才启动；陈旧 host 锁可被新 host 接管', async () => {
  const root = makeTempDir('m1e-host-lock');
  const server = await startServer((rec, res) => {
    if (rec.url.startsWith('/v1/chat/completions')) {
      sendJsonAsSse(res, finalOpenAI('锁测试完成'));
      return;
    }
    res.writeHead(404).end('nf');
  });
  let host = null;
  let kernelLock = null;
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeConfig(home, server.url);
    // 陈旧 host 锁：owner pid 不存在
    const lockDir = hostLockDir(ws);
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 999999, hostname: 'stale-host', token: 'x', startedAt: new Date().toISOString() }), 'utf8');
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'lock-test-key' });
    kernelLock = acquireWorkspaceLock(ws);
    const newId = 'cmd-1765693200123456-bbbb0001';
    writeHuman(ws, { commandId: newId, kind: 'session.new', payload: { goal: '锁忙时不启动' } });
    host = startTuiHost({ workspace: ws, env, intervalMs: 80 });
    assert.ok(host, '陈旧 host 锁被清理并接管');
    await sleep(900);
    assert.equal(eventsOf(ws).filter((e) => e.type === 'run.started').length, 0, '外部内核持锁时 host 不启动第二个 run');
    assert.ok(fs.existsSync(path.join(ws, '.rsi', 'human', `${newId}.json`)), '启动命令保持 pending');
    kernelLock.release();
    kernelLock = null;
    const started = await waitFor(() => eventsOf(ws).some((e) => e.type === 'run.started'), 25000);
    assert.ok(started, '锁释放后 host 启动内核');
    const ended = await waitFor(() => eventsOf(ws).some((e) => e.type === 'run.ended'), 25000);
    assert.ok(ended);
    assert.equal(eventsOf(ws).filter((e) => e.type === 'run.started').length, 1, '只启动一个 run');
  } finally {
    try {
      kernelLock?.release();
    } catch {
      /* ignore */
    }
    try {
      host?.stop();
    } catch {
      /* ignore */
    }
    await server.close();
    removeTempDir(root);
  }
});

test('运行中 session.close（同会话）：内核在动作边界收口并关闭会话，run.ended cancelled/session_closed；不留下仅 registered 的动作', async () => {
  const root = makeTempDir('m1e-close-active');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const model = createScriptedModel([
      { toolCalls: [{ callId: 'c1', name: 'bash', arguments: { command: 'echo close-me', expect: { statement: '输出', assertions: [{ type: 'stdout_contains', value: 'close-me' }] } } }] },
      { text: '不应到达' },
    ]);
    let sid = null;
    let closeId = 'cmd-1765693200123456-cccc0001';
    const config = normalizeConfig({ ...localConfig(ws), budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000 } });
    const res = await runAgent({
      workspace: ws,
      config,
      model,
      goal: '运行中关闭会话',
      onEvent: (ev) => {
        if (ev.type === 'human.hint' || ev.type === 'run.started') {
          sid = ev.event.sessionId;
          if (ev.type === 'run.started' && sid) {
            // 动作开始前写入 session.close（同会话）；内核在动作边界消费
            fs.mkdirSync(path.join(ws, '.rsi', 'human'), { recursive: true });
            fs.writeFileSync(
              path.join(ws, '.rsi', 'human', `${closeId}.json`),
              JSON.stringify({ schema: 'rsi.human/1', commandId: closeId, kind: 'session.close', createdAt: new Date().toISOString(), origin: { kind: 'ui' }, channel: 'ui', source: 'ui', confirmed: true, payload: { sessionId: sid, reason: 'human_close' } }),
              'utf8',
            );
          }
        }
      },
    });
    const evs = eventsOf(ws);
    const closed = ofType(evs, 'session.closed');
    assert.equal(closed.length, 1, 'session.closed 写入');
    assert.equal(closed[0].data.sessionId, res.sessionId);
    assert.equal(closed[0].data.channel, 'ui');
    assert.equal(closed[0].data.verified, false);
    const hc = ofType(evs, 'human.command').find((e) => e.data.commandId === closeId);
    assert.ok(hc);
    assert.equal(hc.data.kind, 'session.close');
    const ended = ofType(evs, 'run.ended').at(-1);
    assert.equal(ended.data.status, 'cancelled');
    assert.equal(ended.data.reason, 'session_closed');
    if (res.sessionId) {
      const reg = ofType(evs, 'action.registered').filter((e) => e.sessionId === res.sessionId);
      const ex = new Set(ofType(evs, 'action.executed').filter((e) => e.sessionId === res.sessionId).map((e) => e.data.actionId));
      for (const r of reg) assert.ok(ex.has(r.data.actionId), `动作 ${r.data.actionId} 必须有终态`);
    }
    void sid;
    void crypto;
    void REPO_ROOT;
  } finally {
    removeTempDir(root);
  }
});

test('run.pause：回合边界暂停（不发起模型调用，run.ended paused/human_pause）；stop 与 pause 同时排队时 stop 优先且 pause 被拒 run_ended', async () => {
  const root = makeTempDir('m1e-pause');
  try {
    const writeHumanFile = (ws, commandId, kind, payload = {}) => {
      fs.mkdirSync(path.join(ws, '.rsi', 'human'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.rsi', 'human', `${commandId}.json`),
        JSON.stringify({ schema: 'rsi.human/1', commandId, kind, createdAt: new Date().toISOString(), origin: { kind: 'ui' }, channel: 'ui', source: 'ui', confirmed: true, payload }),
        'utf8',
      );
    };
    const config = () => normalizeConfig({ ...localConfig(wsFor()), budget: { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 60000 } });
    const ws1 = path.join(root, 'ws1');
    fs.mkdirSync(ws1, { recursive: true });
    let wsFor = () => ws1;
    const m1 = createScriptedModel([{ text: '不应到达' }]);
    const pauseId = 'cmd-1765693200123456-dddd0001';
    const r1 = await runAgent({
      workspace: ws1,
      config: config(),
      model: m1,
      goal: '暂停测试',
      onEvent: (ev) => {
        if (ev.type === 'run.started') writeHumanFile(ws1, pauseId, 'run.pause');
      },
    });
    assert.equal(r1.status, 'paused');
    assert.equal(r1.reason, 'human_pause');
    assert.equal(m1.calls.length, 0, '暂停在回合边界生效，不发起模型调用');
    const evs1 = eventsOf(ws1);
    const hc1 = ofType(evs1, 'human.command').find((e) => e.data.commandId === pauseId);
    assert.equal(hc1.data.kind, 'run.pause');
    assert.equal(hc1.data.result, 'applied');
    const ended1 = ofType(evs1, 'run.ended').at(-1);
    assert.equal(ended1.data.status, 'paused');
    assert.equal(ended1.data.reason, 'human_pause');
    // stop + pause 同时排队（pause 先写、stop 后写）：stop 优先，pause 被拒 run_ended
    const ws2 = path.join(root, 'ws2');
    fs.mkdirSync(ws2, { recursive: true });
    wsFor = () => ws2;
    const pause2 = 'cmd-1765693200123456-dddd0002';
    const stop2 = 'cmd-1765693200123456-dddd0003';
    const m2 = createScriptedModel([{ text: '不应到达' }]);
    let wrote = false;
    const r2 = await runAgent({
      workspace: ws2,
      config: config(),
      model: m2,
      goal: '停止优先',
      onEvent: (ev) => {
        if (ev.type === 'run.started' && !wrote) {
          wrote = true;
          writeHumanFile(ws2, pause2, 'run.pause');
          writeHumanFile(ws2, stop2, 'stop');
        }
      },
    });
    assert.equal(r2.status, 'cancelled');
    assert.equal(r2.reason, 'human_stop');
    assert.equal(m2.calls.length, 0);
    const evs2 = eventsOf(ws2);
    const pauseCmd = ofType(evs2, 'human.command').find((e) => e.data.commandId === pause2);
    assert.ok(pauseCmd, 'pause 也要有 human.command');
    assert.equal(pauseCmd.data.result, 'rejected');
    assert.equal(pauseCmd.data.reason, 'run_ended');
    const stopCmd = ofType(evs2, 'human.command').find((e) => e.data.commandId === stop2);
    assert.equal(stopCmd.data.kind, 'stop');
    assert.equal(stopCmd.data.result, 'applied');
    assert.equal(eventsOf(ws2).filter((e) => e.type === 'run.ended').at(-1).data.status, 'cancelled');
  } finally {
    removeTempDir(root);
  }
});
