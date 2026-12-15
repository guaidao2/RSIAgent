// M1g 评审修复批次回归：totalWait、HTTP 失败用量口径、证据写失败、活跃墙钟、status 投影、
// 预算覆盖接口、非流式回退、human stop、failover 跳过/排除、密钥脱敏。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createOpenAIModel, createScriptedModel, ModelCallError } from '../src/kernel/model.mjs';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { collectStatus } from '../src/cli/rsi.mjs';
import { ledgerUsageTokens } from '../src/kernel/retry.mjs';
import { inspectLedger, openLedger } from '../src/kernel/ledger.mjs';
import { submitHumanCommand } from '../src/kernel/requests.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { makeTempDir, removeTempDir, localConfig, sleep, setEnv } from './helpers.mjs';

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch(() => {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r) => {
            try {
              if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            } catch {
              /* ignore */
            }
            server.close(() => r());
          }),
      });
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}

function sendOpenAiSse(res, text, usage = { prompt_tokens: 1, completion_tokens: 1 }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}
function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

const RETRY_BASE = {
  maxAttempts: 5,
  maxTotalAttempts: 12,
  baseDelayMs: 1,
  maxDelayMs: 2,
  jitter: 'none',
  respectRetryAfter: true,
  maxRetryAfterMs: 1000,
  totalWaitMs: 1000,
  maxEmptyAttempts: 2,
};
function retry(overrides = {}) {
  return { ...RETRY_BASE, ...overrides };
}
let bashPath;
test.before(async () => {
  bashPath = (await resolveBash({})).path;
});

test('C1 totalWaitMs：跨多次重试累计等待达到上限后停，retryStopped=wait_budget 且不再发请求', async () => {
  const ws = makeTempDir('rep-wait-budget');
  const fail429 = () => {
    throw new ModelCallError('429', { kind: 'rate_limit', httpStatus: 429, retryable: true, retryAfterMs: 30 });
  };
  const model = createScriptedModel([fail429, fail429, fail429, { text: '不应到达' }]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, {
      bash: { path: bashPath },
      model: { retry: retry({ maxAttempts: 5, maxTotalAttempts: 10, baseDelayMs: 30, maxDelayMs: 30, totalWaitMs: 50, maxRetryAfterMs: 1000 }) },
    }),
    model,
    goal: 'wait budget',
  });
  assert.equal(res.status, 'failed');
  assert.equal(model.calls.length, 2, '第一次等待 30ms；第二次计划等待 30ms 超过累计上限 50ms，不再发第三个请求');
  const events = eventsOf(ws);
  const failed = ofType(events, 'model.call.failed');
  assert.equal(failed.length, 2);
  assert.equal(failed[0].data.willRetry, true);
  assert.equal(failed[0].data.waitMs, 30);
  assert.equal(failed[0].data.attemptBudget.waitMsUsed, 30);
  assert.equal(failed[1].data.final, true);
  assert.equal(failed[1].data.willRetry, false);
  assert.equal(failed[1].data.waitMs, 0);
  assert.equal(failed[1].data.retryStopped, 'wait_budget');
  assert.equal(failed[1].data.attemptBudget.waitMsUsed, 30);
  removeTempDir(ws);
});

test('C2 HTTP 5xx/429 无 usage 不按输入 token 估算：500+maxTokens 仍重试成功；429 Retry-After 经 SDK→loop', async () => {
  {
    const ws = makeTempDir('rep-500-max-tokens');
    let requests = 0;
    const server = await startServer(async (req, res) => {
      await readBody(req);
      requests += 1;
      if (requests === 1) {
        sendJson(res, 500, { error: { message: 'temporary 500' } });
        return;
      }
      sendOpenAiSse(res, '500 后成功', { prompt_tokens: 1, completion_tokens: 1 });
    });
    try {
      const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 2000, idleTimeoutMs: 2000 }, { apiKey: 'k' });
      const res = await runAgent({
        workspace: ws,
        config: localConfig(ws, {
          bash: { path: bashPath },
          model: { retry: retry({ maxAttempts: 1, maxTotalAttempts: 3 }) },
          budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: 100 },
        }),
        model,
        goal: '500 不扣预算',
      });
      assert.equal(res.status, 'idle', `reason=${res.reason}`);
      assert.equal(res.finalText, '500 后成功');
      assert.equal(requests, 2);
      const events = eventsOf(ws);
      assert.equal(ofType(events, 'budget.exhausted').length, 0, '500 失败尝试不得按输入 token 把 maxTokens 耗尽');
      const failed = ofType(events, 'model.call.failed')[0];
      assert.equal(failed.data.httpStatus, 500);
      assert.equal(failed.data.usage, undefined, 'HTTP 500 无 provider usage 时失败事件省略 usage');
      assert.equal(res.tokens, 2, '只记成功响应 usage');
    } finally {
      await server.close();
      removeTempDir(ws);
    }
  }
  {
    const ws = makeTempDir('rep-429-retry-after');
    let requests = 0;
    const server = await startServer(async (req, res) => {
      await readBody(req);
      requests += 1;
      if (requests === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      sendOpenAiSse(res, '429 头后成功', { prompt_tokens: 1, completion_tokens: 1 });
    });
    try {
      const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 2000, idleTimeoutMs: 2000 }, { apiKey: 'k' });
      const res = await runAgent({
        workspace: ws,
        config: localConfig(ws, {
          bash: { path: bashPath },
          model: { retry: retry({ maxAttempts: 1, maxTotalAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, maxRetryAfterMs: 5000, totalWaitMs: 5000 }) },
          budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: 100 },
        }),
        model,
        goal: '429 头',
      });
      assert.equal(res.status, 'idle', `reason=${res.reason}`);
      assert.equal(res.finalText, '429 头后成功');
      assert.equal(requests, 2);
      const events = eventsOf(ws);
      assert.equal(ofType(events, 'budget.exhausted').length, 0);
      const failed = ofType(events, 'model.call.failed')[0];
      assert.equal(failed.data.httpStatus, 429);
      assert.equal(failed.data.retryAfterMs, 1000, 'SDK 响应头 Retry-After 传到 loop');
      assert.equal(failed.data.waitMs, 1000);
      assert.equal(failed.data.usage, undefined);
    } finally {
      await server.close();
      removeTempDir(ws);
    }
  }
});

async function runEvidenceFailure(mode) {
  const ws = makeTempDir(`rep-evidence-${mode}`);
  const err = (code) => Object.assign(new Error(`${code}: simulated evidence write failure`), { code });
  let fsOps;
  if (mode === 'write') {
    fsOps = { ...fs, writeSync: () => { throw err('ENOSPC'); } };
  } else if (mode === 'fsync') {
    fsOps = { ...fs, fsyncSync: () => { throw err('EROFS'); } };
  } else {
    fsOps = {
      ...fs,
      renameSync: (from, to) => {
        if (String(to).endsWith('.bin')) throw err('EACCES');
        return fs.renameSync(from, to);
      },
    };
  }
  const call = { callId: `c-${mode}`, name: 'bash', arguments: { command: 'echo evidence', expect: { statement: '成功', assertions: [{ type: 'exit_eq', value: 0 }] } } };
  const model = createScriptedModel([{ text: '', toolCalls: [call] }, { text: '动作后完成' }]);
  try {
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath } }),
      model,
      goal: `证据失败-${mode}`,
      actionFsOps: fsOps,
    });
    assert.equal(res.status, 'idle', `${mode}: reason=${res.reason}`);
    const events = eventsOf(ws);
    assert.equal(ofType(events, 'evidence.recorded').length, 0, `${mode}: 不得写引用缺失/不完整 blob 的 evidence.recorded`);
    const executed = ofType(events, 'action.executed')[0];
    assert.ok(executed, `${mode}: 应写 action.executed 保留副作用事实`);
    assert.equal(executed.data.outcome, 'internal_error', `${mode}: outcome`);
    assert.equal(executed.data.evidenceWriteFailed, true, `${mode}: evidenceWriteFailed`);
    assert.equal(executed.data.errorCode, 'evidence_write_failed');
    assert.match(executed.data.error, /evidence_write_failed/);
    assert.deepEqual(executed.data.evidenceIds, []);
    const evaluated = ofType(events, 'expectation.evaluated')[0];
    assert.equal(evaluated.data.verdict, 'unjudged', `${mode}: 证据写失败必须 unjudged`);
  } finally {
    removeTempDir(ws);
  }
}

test('C3 证据写失败：sink write ENOSPC / sink fsync EROFS / blob rename EACCES 均不写 evidence.recorded', async () => {
  await runEvidenceFailure('write');
  await runEvidenceFailure('fsync');
  await runEvidenceFailure('rename');
});

test('C3 兜底：blob rename 失败且 ensureEmptyBlob 兜底也写失败时 runAction 仍 resolve，runAgent 正常收口', async () => {
  const ws = makeTempDir('rep-evidence-fallback');
  const denied = (code) => Object.assign(new Error(`${code}: simulated blob storage failure`), { code });
  const fsOps = {
    ...fs,
    renameSync: (from, to) => {
      if (String(to).endsWith('.bin')) throw denied('EACCES');
      return fs.renameSync(from, to);
    },
    // safeEmptyBlob 兜底写空 blob 也失败（真实 EROFS/EACCES 下的故障路径）。
    mkdirSync: () => {
      throw denied('EROFS');
    },
    writeFileSync: () => {
      throw denied('EROFS');
    },
  };
  const call = { callId: 'c-fallback', name: 'bash', arguments: { command: 'echo fallback', expect: { statement: '成功', assertions: [{ type: 'exit_eq', value: 0 }] } } };
  const model = createScriptedModel([{ text: '', toolCalls: [call] }, { text: '兜底后完成' }]);
  try {
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath } }),
      model,
      goal: '证据兜底失败',
      actionFsOps: fsOps,
    });
    assert.equal(res.status, 'idle', `兜底失败也不能让 runAgent 挂起/抛异常：${res.reason}`);
    const events = eventsOf(ws);
    assert.equal(ofType(events, 'evidence.recorded').length, 0);
    const executed = ofType(events, 'action.executed')[0];
    assert.ok(executed, '必须写 action.executed');
    assert.equal(executed.data.outcome, 'internal_error');
    assert.equal(executed.data.evidenceWriteFailed, true);
    assert.equal(executed.data.errorCode, 'evidence_write_failed');
    assert.deepEqual(executed.data.evidenceIds, []);
    assert.equal(ofType(events, 'expectation.evaluated')[0].data.verdict, 'unjudged');
    assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'idle');
  } finally {
    removeTempDir(ws);
  }
});

test('H5 密钥不泄：流内 error 事件与 fallback profile 错误体中的假 key 不进错误消息/账本', async () => {
  const secret = 'repair-secret-key-should-not-leak-7f3a';
  const streamServer = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ error: { message: `bad key echo=${secret}`, type: 'invalid_request_error' } })}\n\n`);
    res.end();
  });
  try {
    const adapter = createOpenAIModel({ baseUrl: `${streamServer.url}/v1`, model: 'm', connectTimeoutMs: 2000, idleTimeoutMs: 2000 }, { apiKey: secret });
    await assert.rejects(
      () => adapter.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => {
        assert.ok(!String(err.message).includes(secret), `流内错误消息泄露 key：${err.message}`);
        return true;
      },
    );
  } finally {
    await streamServer.close();
  }

  const ws = makeTempDir('rep-h5-fallback');
  const restore = setEnv('RSI_REPAIR_BACKUP_KEY', secret);
  const backupServer = await startServer(async (req, res) => {
    await readBody(req);
    sendJson(res, 401, { error: { message: `unauthorized key=${secret}` } });
  });
  try {
    const primary = createScriptedModel([
      () => {
        throw new ModelCallError('primary failed', { kind: 'http', httpStatus: 500, retryable: true });
      },
    ]);
    const cfg = localConfig(ws, {
      bash: { path: bashPath },
      model: {
        retry: retry({ maxAttempts: 0 }),
        fallback: {
          enabled: true,
          sticky: true,
          profiles: [{ name: 'backup', provider: 'openai-compatible', baseUrl: `${backupServer.url}/v1`, model: 'backup', apiKeyEnv: 'RSI_REPAIR_BACKUP_KEY' }],
        },
      },
    });
    const res = await runAgent({ workspace: ws, config: cfg, model: primary, goal: 'H5 fallback' });
    assert.equal(res.status, 'failed');
    const events = eventsOf(ws);
    assert.ok(events.some((e) => e.type === 'model.provider.fallback' && e.data.switched === true));
    assert.ok(events.some((e) => e.type === 'model.call.failed' && e.data.profile === 'backup' && e.data.httpStatus === 401));
    assert.ok(!JSON.stringify(events).includes(secret), '账本/事件不得包含 fallback key 明文');
    const snapshot = fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8');
    assert.ok(!snapshot.includes(secret), '配置快照不得包含 key 值');
  } finally {
    restore();
    await backupServer.close();
    removeTempDir(ws);
  }
});

test('M1 carried wallClock：崩溃恢复用例优先用 checkpoint.activeWallMs，不把停机一小时算进预算', async () => {
  const ws = makeTempDir('rep-carried-wall');
  const dir = path.join(ws, '.rsi');
  const actor = { kind: 'kernel', id: 'main' };
  const sid = 'ses-repair-1';
  const oldRun = 'run-old-repair-1';
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const l = await openLedger({ dir, workspace: ws, now: () => now });
  try {
    l.append(
      { type: 'session.started', actor: { kind: 'human', id: 'cli' }, sessionId: sid, runId: null, data: { goal: '崩溃续跑', createdBy: 'human', channel: 'cli' } },
      { fsync: true },
    );
    l.append(
      {
        type: 'run.started',
        actor,
        sessionId: sid,
        runId: oldRun,
        data: {
          goal: '崩溃续跑',
          parentRunId: null,
          previousRunId: null,
          resumed: false,
          workspace: ws.split(path.sep).join('/'),
          workspaceId: l.workspaceId,
          platform: process.platform,
          nodeVersion: process.version,
          bashPath: 'bash',
          configSha: 'sha256:' + '1'.repeat(64),
          promptSetSha: 'sha256:' + '2'.repeat(64),
          model: 'm',
          budget: { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 1000, maxTokens: null },
          activeModes: [],
        },
      },
      { fsync: true },
    );
    // 模拟崩溃后停机 1 小时，恢复先补一个带活跃墙钟的 checkpoint，再补 interrupted run.ended（无 activeWallMs）。
    now += 60 * 60 * 1000;
    const head = l.head();
    l.append(
      {
        type: 'ledger.checkpoint',
        actor,
        sessionId: sid,
        runId: oldRun,
        data: { upToSeq: head.seq, upToHash: head.hash, eventCount: head.seq + 1, createdAt: new Date(now).toISOString(), activeWallMs: 120 },
      },
      { fsync: true },
    );
    l.append({ type: 'run.ended', actor, sessionId: sid, runId: oldRun, data: { status: 'failed', reason: 'interrupted' } }, { fsync: true });
  } finally {
    l.close();
  }
  const model = createScriptedModel([{ text: '续跑完成' }]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, budget: { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 1000, maxTokens: null } }),
    model,
    continue: true,
  });
  assert.equal(res.status, 'idle', `停机时间不得计入 carried 墙钟：${res.reason}`);
  const events = eventsOf(ws);
  const start = ofType(events, 'run.started').at(-1);
  assert.equal(start.data.budget.carried.wallClockMs, 120, 'carried 墙钟只取活跃时间');
  assert.ok(Number.isFinite(ofType(events, 'run.ended').at(-1).data.activeWallMs), 'run.ended 记录单调活跃墙钟');
  removeTempDir(ws);
});

test('M2 status/carried 用量统一派生：model.response + 失败 usage + 成功摘要 summaryUsage', () => {
  const events = [
    { seq: 0, type: 'run.started', runId: 'run-x', sessionId: 's', ts: '2026-01-01T00:00:00Z', data: { goal: 'g', model: 'm', budget: { mode: 'limited', maxTurns: 2, maxActions: 2, wallClockMs: 1000, maxTokens: null } } },
    { seq: 1, type: 'model.response', runId: 'run-x', data: { turn: 1, usage: { input: 10, output: 5 } } },
    { seq: 2, type: 'context.compacted', runId: 'run-x', data: { summaryUsage: { input: 20, output: 10 } } },
    { seq: 3, type: 'model.call.failed', runId: 'run-x', data: { turn: 2, attempt: 1, errorKind: 'http', usage: { input: 4, output: 1 }, retryable: true, willRetry: true, final: false } },
    { seq: 4, type: 'run.ended', runId: 'run-x', data: { status: 'idle' } },
  ];
  assert.equal(ledgerUsageTokens(events), 10 + 5 + 20 + 10 + 4 + 1);
  const st = collectStatus(events);
  assert.equal(st.lastRun.tokens, 50);
});

test('M3 status retry.state：保留 open run 才是 retrying；崩溃恢复补 run.ended 后必须是 failed', () => {
  const base = [
    { seq: 0, type: 'run.started', runId: 'run-y', sessionId: 's', ts: '2026-01-01T00:00:00Z', data: { goal: 'g', model: 'm', budget: { mode: 'limited', maxTurns: 2, maxActions: 2, wallClockMs: 1000, maxTokens: null } } },
    { seq: 1, type: 'model.call.failed', runId: 'run-y', data: { turn: 1, attempt: 1, errorKind: 'http', retryable: true, willRetry: true, final: false, waitMs: 10, message: '500' } },
  ];
  assert.equal(collectStatus(base).lastRun.retry.state, 'retrying');
  const closed = [...base, { seq: 2, type: 'run.ended', runId: 'run-y', data: { status: 'failed', reason: 'interrupted' } }];
  assert.equal(collectStatus(closed).lastRun.retry.state, 'failed', '崩溃于 backoff 后不能显示 retrying');
});

test('M4 runAgent 预算接口：opts.budget 显式覆盖重置 carried；只传 sessionId/TUI resume 继承上一 run 预算', async () => {
  const ws = makeTempDir('rep-budget-api');
  const baseCfg = () => localConfig(ws, { bash: { path: bashPath }, budget: { mode: 'limited', maxTurns: 3, maxActions: 3, wallClockMs: 60000, maxTokens: null } });
  // 第一 run：显式 budget 对象 → unlimited/maxTurns=1。
  const r1 = await runAgent({
    workspace: ws,
    config: baseCfg(),
    model: createScriptedModel([{ text: '第一 run' }]),
    goal: '预算继承',
    budget: { mode: 'unlimited', maxTurns: 1, maxActions: 2, wallClockMs: 5000, maxTokens: null },
  });
  assert.equal(r1.status, 'idle');
  const s1 = ofType(eventsOf(ws), 'run.started').at(-1);
  assert.equal(s1.data.budget.mode, 'unlimited');
  assert.equal(s1.data.budget.maxTurns, 1);

  // TUI/API resume 只传 sessionId（无 goal/continue）：应继承 unlimited 与 carried turns=1。
  const r2 = await runAgent({
    workspace: ws,
    config: baseCfg(),
    model: createScriptedModel([{ text: '第二 run' }]),
    sessionId: r1.sessionId,
  });
  assert.equal(r2.status, 'idle');
  const s2 = ofType(eventsOf(ws), 'run.started').at(-1);
  assert.equal(s2.data.budget.mode, 'unlimited', 'resume 继承 unlimited');
  assert.equal(s2.data.budget.maxTurns, 1, 'resume 继承 limits');
  assert.equal(s2.data.budget.carried.turns, 1, 'resume 继承已用 turns');

  // 显式 opts.budget 覆盖：新预算、carried 清零。
  const r3 = await runAgent({
    workspace: ws,
    config: baseCfg(),
    model: createScriptedModel([{ text: '第三 run' }]),
    continue: true,
    budget: { mode: 'limited', maxTurns: 5 },
  });
  assert.equal(r3.status, 'idle');
  const s3 = ofType(eventsOf(ws), 'run.started').at(-1);
  assert.equal(s3.data.budget.mode, 'limited');
  assert.equal(s3.data.budget.maxTurns, 5);
  assert.deepEqual(s3.data.budget.carried, { turns: 0, actions: 0, wallClockMs: 0, tokens: 0 });
  removeTempDir(ws);
});

test('M6 stream_unsupported/streamFallback/stream=false：明确的流不支持才允许一次非流式回退', async () => {
  const requests = [];
  const server = await startServer(async (req, res) => {
    const raw = await readBody(req);
    const body = JSON.parse(raw);
    requests.push(body);
    if (body.stream === true) {
      sendJson(res, 400, { error: { message: 'streaming is not supported by this endpoint', type: 'invalid_request_error' } });
      return;
    }
    sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'fallback ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } });
  });
  try {
    const withFallback = createOpenAIModel(
      { baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 2000, idleTimeoutMs: 2000, streamFallback: true },
      { apiKey: 'k' },
    );
    const r = await withFallback.complete({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r.text, 'fallback ok');
    assert.equal(r.streamFallback, true);
    assert.equal(requests[0].stream, true);
    assert.notEqual(requests[1].stream, true, '回退请求必须是非流式');

    const withoutFallback = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 2000, idleTimeoutMs: 2000 }, { apiKey: 'k' });
    await assert.rejects(
      () => withoutFallback.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.kind === 'stream_unsupported' && err.retryable === false && err.httpStatus === 400,
    );
    const before = requests.length;
    const explicitNonStream = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', stream: false, totalTimeoutMs: 5000 }, { apiKey: 'k' });
    const r2 = await explicitNonStream.complete({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r2.text, 'fallback ok');
    assert.notEqual(requests[before].stream, true, 'stream=false 显式非流式');
    assert.equal(explicitNonStream.timeoutConfig.connectTimeoutMs, null);
    assert.equal(explicitNonStream.timeoutConfig.idleTimeoutMs, null);
  } finally {
    await server.close();
  }
});

test('M6 human stop：模型流中与退避等待中都能取消（human_stop，无 model.response）', async () => {
  {
    const ws = makeTempDir('rep-stop-stream');
    const model = createScriptedModel([
      ({ signal }) =>
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('没有被 stop 中止')), 3000);
          const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath } }),
      model,
      goal: '流中 human stop',
      onEvent: ({ type }) => {
        if (type === 'turn.started') setTimeout(() => submitHumanCommand(ws, { kind: 'stop', payload: {} }), 20);
      },
    });
    assert.equal(res.status, 'cancelled');
    const events = eventsOf(ws);
    assert.equal(ofType(events, 'model.response').length, 0);
    assert.equal(ofType(events, 'action.registered').length, 0);
    const failed = ofType(events, 'model.call.failed')[0];
    assert.equal(failed.data.errorKind, 'human_stop');
    assert.equal(failed.data.interruptedByHuman, true);
    assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'cancelled');
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rep-stop-backoff');
    const model = createScriptedModel([
      () => {
        throw new ModelCallError('500', { kind: 'http', httpStatus: 500, retryable: true });
      },
      { text: '不应到达' },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retry({ baseDelayMs: 5000, maxDelayMs: 5000, totalWaitMs: 10000 }) } }),
      model,
      goal: '退避 human stop',
      onEvent: ({ type, data }) => {
        if (type === 'model.call.failed' && data.willRetry) setTimeout(() => submitHumanCommand(ws, { kind: 'stop', payload: {} }), 20);
      },
    });
    assert.equal(res.status, 'cancelled');
    assert.equal(model.calls.length, 1);
    const events = eventsOf(ws);
    const waitEv = ofType(events, 'model.call.failed').at(-1);
    assert.equal(waitEv.data.phase, 'wait');
    assert.equal(waitEv.data.notSent, true);
    assert.equal(waitEv.data.errorKind, 'human_stop');
    assert.equal(ofType(events, 'model.response').length, 0);
    removeTempDir(ws);
  }
});

test('M6 failover：候选不兼容写 switched:false，401/403/400/context 不切换', async () => {
  {
    const ws = makeTempDir('rep-failover-skip');
    const primary = createScriptedModel([
      () => {
        throw new ModelCallError('500', { kind: 'http', httpStatus: 500, retryable: true });
      },
    ]);
    const backup = createScriptedModel([{ text: '不应调用' }]);
    const cfg = localConfig(ws, {
      bash: { path: bashPath },
      model: {
        retry: retry({ maxAttempts: 0 }),
        fallback: {
          enabled: true,
          sticky: true,
          profiles: [
            {
              name: 'tiny',
              provider: 'openai-compatible',
              baseUrl: 'http://127.0.0.1:1/v1',
              model: 'tiny-model',
              apiKeyEnv: 'RSI_MODEL_KEY',
              contextWindow: 4096,
              maxOutputTokens: 3000,
            },
          ],
        },
      },
    });
    const res = await runAgent({ workspace: ws, config: cfg, model: primary, fallbackModels: { tiny: backup }, goal: 'skip' });
    assert.equal(res.status, 'failed');
    assert.equal(backup.calls.length, 0, '上下文不足的候选不得发送');
    const events = eventsOf(ws);
    const skip = ofType(events, 'model.provider.fallback');
    assert.equal(skip.length, 1);
    assert.equal(skip[0].data.switched, false);
    assert.equal(skip[0].data.skipReason, 'context_insufficient');
    assert.ok(ofType(events, 'model.call.failed').some((e) => e.data.final === true));
    removeTempDir(ws);
  }
  for (const status of [400, 401, 403]) {
    const ws = makeTempDir(`rep-no-switch-${status}`);
    const primary = createScriptedModel([
      () => {
        throw new ModelCallError(`HTTP ${status}`, { kind: status === 401 || status === 403 ? 'auth' : 'http', httpStatus: status, retryable: false });
      },
    ]);
    const backup = createScriptedModel([{ text: '不应调用' }]);
    const cfg = localConfig(ws, {
      bash: { path: bashPath },
      model: {
        retry: retry({ maxAttempts: 0 }),
        fallback: {
          enabled: true,
          sticky: true,
          profiles: [{ name: 'backup', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'backup', apiKeyEnv: 'RSI_MODEL_KEY' }],
        },
      },
    });
    const res = await runAgent({ workspace: ws, config: cfg, model: primary, fallbackModels: { backup }, goal: `no-switch-${status}` });
    assert.equal(res.status, 'failed');
    assert.equal(backup.calls.length, 0, `${status} 不切换`);
    assert.equal(ofType(eventsOf(ws), 'model.provider.fallback').length, 0, `${status} 不写 fallback`);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rep-no-switch-context');
    const primary = createScriptedModel([
      () => {
        throw new ModelCallError('prompt is too long', { kind: 'context', httpStatus: 400, retryable: false });
      },
    ]);
    const backup = createScriptedModel([{ text: '不应调用' }]);
    const cfg = localConfig(ws, {
      bash: { path: bashPath },
      model: {
        retry: retry({ maxAttempts: 0 }),
        fallback: {
          enabled: true,
          sticky: true,
          profiles: [{ name: 'backup', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'backup', apiKeyEnv: 'RSI_MODEL_KEY' }],
        },
      },
      compaction: { maxContextOverflowRetries: 0 },
    });
    const res = await runAgent({ workspace: ws, config: cfg, model: primary, fallbackModels: { backup }, goal: 'context no switch' });
    assert.equal(res.status, 'failed');
    assert.equal(backup.calls.length, 0);
    assert.equal(ofType(eventsOf(ws), 'model.provider.fallback').length, 0);
    removeTempDir(ws);
  }
});

test('M5 超时迁移告警：idle=0 告警、stream=false 忽略 connect/idle 告警与 effective null/ignored 字段', async () => {
  const c1 = normalizeConfig({ model: { stream: false, idleTimeoutMs: 0 } });
  assert.ok(c1.model.warnings.some((w) => w.code === 'stream_timeouts_ignored'));
  assert.ok(c1.model.warnings.some((w) => w.code === 'idle_timeout_disabled'));
  assert.equal(c1.model.effectiveConnectTimeoutMs, null);
  assert.equal(c1.model.effectiveIdleTimeoutMs, null);
  assert.deepEqual(c1.model.ignoredTimeouts, ['connectTimeoutMs', 'idleTimeoutMs']);
  const c2 = normalizeConfig({ model: { stream: true, idleTimeoutMs: 0 } });
  assert.ok(c2.model.warnings.some((w) => w.code === 'idle_timeout_disabled'));
  assert.equal(c2.model.effectiveIdleTimeoutMs, null);
  assert.deepEqual(c2.model.ignoredTimeouts, ['idleTimeoutMs']);
  const c3 = normalizeConfig({});
  assert.equal(c3.model.effectiveConnectTimeoutMs, 30000);
  assert.equal(c3.model.effectiveIdleTimeoutMs, 60000);
  assert.deepEqual(c3.model.ignoredTimeouts, []);

  const ws = makeTempDir('rep-timeout-start');
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, model: { stream: false, connectTimeoutMs: 1234, idleTimeoutMs: 4321 } }),
    model: createScriptedModel([{ text: 'ok' }]),
    goal: 'timeout effective 字段',
  });
  assert.equal(res.status, 'idle');
  const start = ofType(eventsOf(ws), 'run.started')[0];
  assert.equal(start.data.modelConfig.stream, false);
  assert.equal(start.data.modelConfig.connectTimeoutMs, 1234);
  assert.equal(start.data.modelConfig.effectiveConnectTimeoutMs, null);
  assert.equal(start.data.modelConfig.effectiveIdleTimeoutMs, null);
  assert.ok(start.data.modelConfig.warnings.some((w) => w.code === 'stream_timeouts_ignored'));
  const snap = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8'));
  assert.equal(snap.model.effectiveConnectTimeoutMs, null);
  assert.deepEqual(snap.model.ignoredTimeouts, ['connectTimeoutMs', 'idleTimeoutMs']);
  removeTempDir(ws);
});

test('Minor context 重试也受 maxTotalAttempts 硬上限约束（不得突破整 turn 实际请求上限）', async () => {
  const ws = makeTempDir('rep-context-cap');
  const model = createScriptedModel([
    () => {
      throw new ModelCallError('prompt is too long', { kind: 'context', httpStatus: 400, retryable: false });
    },
    { text: '不应到达' },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, {
      bash: { path: bashPath },
      model: { retry: retry({ maxAttempts: 5, maxTotalAttempts: 1, maxEmptyAttempts: 1 }), contextWindow: 8000, maxOutputTokens: 256 },
      compaction: { maxContextOverflowRetries: 2, keepRecentActions: 1, maxPerRun: 4, maxDeterministicPerRun: 4 },
    }),
    model,
    goal: 'context cap',
  });
  assert.equal(res.status, 'failed');
  assert.equal(model.calls.length, 1, 'maxTotalAttempts=1 时 context 恢复也不得发第二个请求');
  assert.match(res.reason, /context_window_exceeded/);
  removeTempDir(ws);
});
