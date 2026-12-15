// M1g 可靠性：流式传输、connect/idle/total、字节上限、重试/退避/Retry-After、取消、
// 预算 unlimited/maxTokens、failover、配置迁移。全部使用本机 loopback 假服务器/脚本模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createOpenAIModel, createAnthropicModel, createScriptedModel, ModelCallError } from '../src/kernel/model.mjs';
import { runAgent, normalizeConfig } from '../src/kernel/loop.mjs';
import { parseRetryAfterMs, classifyHttpStatus, isQuotaDetail } from '../src/providers/convert.mjs';
import { computeBackoffDelay } from '../src/kernel/retry.mjs';
import { resolveBash } from '../src/kernel/bash.mjs';
import { inspectLedger } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, localConfig, sleep } from './helpers.mjs';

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

const OPENAI_SSE_HEADERS = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' };
function openAiSseHead(res) {
  res.writeHead(200, OPENAI_SSE_HEADERS);
}
function writeData(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}
function writeOpenAiDelta(res, content) {
  writeData(res, { choices: [{ index: 0, delta: { content } }] });
}
function finishOpenAi(res, { finishReason = 'stop', usage } = {}) {
  writeData(res, { choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
  if (usage) writeData(res, { choices: [], usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}
function ofType(events, type) {
  return events.filter((e) => e.type === type);
}
function retryConfig(overrides = {}) {
  return {
    maxAttempts: 2,
    maxTotalAttempts: 5,
    baseDelayMs: 1,
    maxDelayMs: 5,
    jitter: 'none',
    respectRetryAfter: true,
    maxRetryAfterMs: 1000,
    totalWaitMs: 1000,
    maxEmptyAttempts: 2,
    ...overrides,
  };
}
let bashPath;
test.before(async () => {
  bashPath = (await resolveBash({})).path;
});

test('配置迁移/默认值/夹取：timeoutMs 与 summaryTimeoutMs 告警忽略，idle 生效，模式别名与 0 校验', () => {
  const cfg = normalizeConfig({
    model: { provider: 'openai-compatible', model: 'gpt-4o', timeoutMs: 60000, maxOutputTokens: 64000, idleTimeoutMs: 30000 },
    compaction: { summaryTimeoutMs: 30000 },
    budget: { mode: 'infinite' },
  });
  assert.equal('timeoutMs' in cfg.model, false, '旧 timeoutMs 不进入生效配置');
  assert.equal('summaryTimeoutMs' in cfg.compaction, false, '旧 summaryTimeoutMs 不进入生效配置');
  assert.equal(cfg.model.idleTimeoutMs, 30000, '旧显式 idleTimeoutMs 继续生效');
  assert.equal(cfg.model.connectTimeoutMs, 30000);
  assert.equal(cfg.model.totalTimeoutMs, 0);
  assert.equal(cfg.model.stream, true);
  assert.equal(cfg.model.streamFallback, false);
  assert.equal(cfg.model.effectiveContextWindow, 128000);
  assert.equal(cfg.model.effectiveMaxOutputTokens, 16384, '显式 64k 被 gpt-4o 能力夹取');
  assert.ok(cfg.model.warnings.some((w) => w.code === 'max_output_tokens_clamped'));
  assert.ok(cfg.model.warnings.some((w) => w.code === 'deprecated_model_timeout_ms'));
  assert.ok(cfg.warnings.some((w) => w.code === 'deprecated_compaction_summary_timeout_ms'));
  assert.equal(cfg.budget.mode, 'unlimited', 'infinite 归一为 unlimited');
  assert.equal(cfg.budget.maxTokens, null);
  const dflt = normalizeConfig({});
  assert.equal(dflt.model.connectTimeoutMs, 30000);
  assert.equal(dflt.model.idleTimeoutMs, 60000);
  assert.equal(dflt.model.totalTimeoutMs, 0);
  assert.throws(() => normalizeConfig({ budget: { maxTurns: 0 } }), /maxTurns/);
  assert.throws(() => normalizeConfig({ budget: { mode: 'forever' } }), /budget\.mode/);
  assert.throws(() => normalizeConfig({ budget: { maxTokens: 0 } }), /maxTokens/);
  assert.throws(() => normalizeConfig({ model: { retry: { jitter: 'weird' } } }), /jitter/);
});

test('分类/Retry-After/退避纯函数：401/403/400 不重试，501/505 不重试，408/5xx 重试，quota 优先', () => {
  assert.equal(classifyHttpStatus(400).retryable, false);
  assert.equal(classifyHttpStatus(401).kind, 'auth');
  assert.equal(classifyHttpStatus(408).kind, 'timeout');
  assert.equal(classifyHttpStatus(501).retryable, false);
  assert.equal(classifyHttpStatus(505).retryable, false);
  assert.equal(classifyHttpStatus(503).retryable, true);
  assert.equal(classifyHttpStatus(402).kind, 'quota');
  assert.ok(isQuotaDetail('insufficient_quota'));
  assert.ok(!isQuotaDetail('rate limit exceeded'));
  assert.equal(parseRetryAfterMs({ 'retry-after': '2' }), 2000);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfterMs({ 'retry-after': 'Thu, 01 Jan 2026 00:00:05 GMT' }, now), 5000);
  assert.equal(parseRetryAfterMs({ 'x-ratelimit-reset-requests': '1s' }), 1000);
  assert.equal(parseRetryAfterMs({ 'how': 'nope' }), undefined);
  assert.equal(computeBackoffDelay({ retryNumber: 1, baseDelayMs: 1000, maxDelayMs: 30000, jitter: 'none' }), 1000);
  assert.equal(computeBackoffDelay({ retryNumber: 3, baseDelayMs: 1000, maxDelayMs: 3000, jitter: 'none' }), 3000);
  assert.equal(computeBackoffDelay({ retryNumber: 1, baseDelayMs: 1000, maxDelayMs: 30000, jitter: 'full', random: () => 0.5 }), 500);
  assert.equal(computeBackoffDelay({ retryNumber: 1, baseDelayMs: 1000, maxDelayMs: 30000, jitter: 'equal', random: () => 0 }), 500);
});

test('OpenAI 流式：健康慢流总时长超过 idle 但块间隔小于 idle 仍成功；注释/心跳刷新 idle', async () => {
  const server = await startServer(async (req, res) => {
    await readBody(req);
    openAiSseHead(res);
    res.write(': keep-alive\n\n');
    // 总时长约 20*40+40=840ms，明显超过 idle=200ms；但每个块间隔都小于 idle。
    for (let i = 0; i < 20; i += 1) {
      await sleep(40);
      writeOpenAiDelta(res, `块${i}`);
    }
    res.write(': ping\n\n');
    await sleep(40);
    finishOpenAi(res, { usage: { prompt_tokens: 4, completion_tokens: 8 } });
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 2000, idleTimeoutMs: 200 }, { apiKey: 'k' });
    const r = await model.complete({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r.text, Array.from({ length: 20 }, (_, i) => `块${i}`).join(''));
    assert.deepEqual(r.usage, { input: 4, output: 8 });
  } finally {
    await server.close();
  }
});

test('OpenAI 流式：停流超过 idle → idle_timeout；连接挂起不回响应头 → connect_timeout', async () => {
  const stopServer = await startServer(async (req, res) => {
    await readBody(req);
    openAiSseHead(res);
    writeOpenAiDelta(res, '半截');
    // 不再发送任何字节
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${stopServer.url}/v1`, model: 'm', connectTimeoutMs: 1000, idleTimeoutMs: 60 }, { apiKey: 'k' });
    await assert.rejects(
      () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.kind === 'idle_timeout' && err.retryable === true && err.phase === 'stream' && err.usage?.output > 0 && err.usageEstimated === true,
    );
  } finally {
    await stopServer.close();
  }
  const hangServer = await startServer(async (req, res) => {
    await readBody(req);
    // 接受连接但永远不回响应头
    void res;
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${hangServer.url}/v1`, model: 'm', connectTimeoutMs: 60, idleTimeoutMs: 1000 }, { apiKey: 'k' });
    await assert.rejects(
      () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.kind === 'connect_timeout' && err.retryable === true && err.phase === 'connect',
    );
  } finally {
    await hangServer.close();
  }
});

test('OpenAI 流式：无 finish_reason EOF → stream_interrupted；坏 JSON → bad_response；空完成 → empty_response', async () => {
  let mode = 'interrupt';
  const server = await startServer(async (req, res) => {
    await readBody(req);
    openAiSseHead(res);
    if (mode === 'interrupt') {
      writeOpenAiDelta(res, '没有完成标记');
      res.end();
    } else if (mode === 'bad') {
      res.write('data: {not-json\n\n');
      res.end();
    } else {
      finishOpenAi(res, { usage: { prompt_tokens: 2, completion_tokens: 0 } });
    }
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 1000, idleTimeoutMs: 1000 }, { apiKey: 'k' });
    await assert.rejects(() => model.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'stream_interrupted' && err.retryable === true);
    mode = 'bad';
    await assert.rejects(() => model.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'bad_response' && err.retryable === true);
    mode = 'empty';
    await assert.rejects(() => model.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'empty_response' && err.retryable === true);
  } finally {
    await server.close();
  }
});

test('OpenAI 流式：maxStreamBytes 超限 → bad_response(retryable:false, retryStopped:stream_over_limit)', async () => {
  const server = await startServer(async (req, res) => {
    await readBody(req);
    openAiSseHead(res);
    for (let i = 0; i < 50; i += 1) writeOpenAiDelta(res, 'x'.repeat(100));
    res.end();
  });
  try {
    const model = createOpenAIModel(
      { baseUrl: `${server.url}/v1`, model: 'm', connectTimeoutMs: 1000, idleTimeoutMs: 1000, maxStreamBytes: 256 },
      { apiKey: 'k' },
    );
    await assert.rejects(
      () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.kind === 'bad_response' && err.retryable === false && err.retryStopped === 'stream_over_limit' && err.streamOverLimit === true,
    );
  } finally {
    await server.close();
  }
});

test('Anthropic 流式：message_start/block/delta/message_stop 成功；停流 idle_timeout', async () => {
  let stop = false;
  const server = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, OPENAI_SSE_HEADERS);
    const write = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    write({ type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 6, output_tokens: 0 } } });
    write({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    write({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } });
    if (!stop) {
      write({ type: 'content_block_stop', index: 0 });
      write({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } });
      write({ type: 'message_stop' });
      res.end();
    }
  });
  try {
    const ok = createAnthropicModel({ baseUrl: server.url, model: 'claude-test', connectTimeoutMs: 1000, idleTimeoutMs: 500 }, { apiKey: 'k' });
    const r = await ok.complete({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r.text, '你好');
    assert.deepEqual(r.usage, { input: 6, output: 3 });
    stop = true;
    const idle = createAnthropicModel({ baseUrl: server.url, model: 'claude-test', connectTimeoutMs: 1000, idleTimeoutMs: 60 }, { apiKey: 'k' });
    await assert.rejects(() => idle.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'idle_timeout' && err.retryable === true);
  } finally {
    await server.close();
  }
});

test('主循环重试：500→成功；429 Retry-After；400 不重试；turns 不增、model.response 只写一条', async () => {
  const retryable = (kind, extra = {}) => () => {
    throw new ModelCallError('临时失败', { kind, retryable: true, ...extra });
  };
  {
    const ws = makeTempDir('rel-retry-500');
    const model = createScriptedModel([retryable('http', { httpStatus: 500 }), { text: '重试成功', usage: { input: 5, output: 2 } }]);
    const res = await runAgent({ workspace: ws, config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig() } }), model, goal: '重试' });
    assert.equal(res.status, 'idle');
    assert.equal(model.calls.length, 2);
    const events = eventsOf(ws);
    assert.equal(ofType(events, 'turn.started').length, 1, '重试不新增 turn');
    assert.equal(ofType(events, 'model.response').length, 1, '只提交一次成功响应');
    assert.equal(ofType(events, 'model.response')[0].data.attempts, 2);
    const failed = ofType(events, 'model.call.failed')[0];
    assert.equal(failed.data.willRetry, true);
    assert.equal(failed.data.retryReason, 'retry');
    assert.equal(failed.data.errorKind, 'http');
    assert.equal(failed.data.httpStatus, 500);
    assert.equal(failed.data.attemptBudget.requestsUsed, 1);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-retry-after');
    const model = createScriptedModel([retryable('rate_limit', { httpStatus: 429, retryAfterMs: 30 }), { text: '限速后成功' }]);
    const started = Date.now();
    const res = await runAgent({ workspace: ws, config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig({ baseDelayMs: 1, maxDelayMs: 1 }) } }), model, goal: '限速' });
    assert.equal(res.status, 'idle');
    assert.ok(Date.now() - started >= 25, '应等待 Retry-After');
    const failed = ofType(eventsOf(ws), 'model.call.failed')[0];
    assert.equal(failed.data.retryAfterMs, 30);
    assert.equal(failed.data.waitMs, 30);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-retry-400');
    const model = createScriptedModel([
      () => {
        throw new ModelCallError('bad request', { kind: 'http', httpStatus: 400, retryable: false });
      },
      { text: '不应到达' },
    ]);
    const res = await runAgent({ workspace: ws, config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig() } }), model, goal: '400' });
    assert.equal(res.status, 'failed');
    assert.equal(model.calls.length, 1);
    const failed = ofType(eventsOf(ws), 'model.call.failed')[0];
    assert.equal(failed.data.final, true);
    assert.equal(failed.data.exhausted, true);
    assert.equal(failed.data.retryReason, null);
    removeTempDir(ws);
  }
});

test('重试上限：maxAttempts/空响应上限/Retry-After 过长停止；最后一事件 final+exhausted', async () => {
  {
    const ws = makeTempDir('rel-limits');
    const err500 = () => {
      throw new ModelCallError('500', { kind: 'http', httpStatus: 500, retryable: true });
    };
    const model = createScriptedModel([err500, err500, err500, { text: '不应到达' }]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig({ maxAttempts: 1, maxTotalAttempts: 10 }) } }),
      model,
      goal: '上限',
    });
    assert.equal(res.status, 'failed');
    assert.equal(model.calls.length, 2, 'maxAttempts=1 → 首次 + 1 次重试');
    const failed = ofType(eventsOf(ws), 'model.call.failed');
    assert.equal(failed.length, 2);
    assert.equal(failed[1].data.final, true);
    assert.equal(failed[1].data.exhausted, true);
    assert.equal(failed[1].data.attemptBudget.maxRequests, 10);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-empty-limit');
    const model = createScriptedModel([{ text: '', toolCalls: [] }, { text: '', toolCalls: [] }, { text: '不应到达' }]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig({ maxAttempts: 5, maxTotalAttempts: 10, maxEmptyAttempts: 2 }) } }),
      model,
      goal: '空响应',
    });
    assert.equal(res.status, 'failed');
    assert.equal(model.calls.length, 2);
    const failed = ofType(eventsOf(ws), 'model.call.failed');
    assert.equal(failed.at(-1).data.errorKind, 'empty_response');
    assert.equal(failed.at(-1).data.retryStopped, 'empty_limit');
    assert.equal(ofType(eventsOf(ws), 'model.response').length, 0, '空响应不得作为 idle 完成');
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-retry-after-too-long');
    const model = createScriptedModel([
      () => {
        throw new ModelCallError('429', { kind: 'rate_limit', httpStatus: 429, retryable: true, retryAfterMs: 5000 });
      },
      { text: '不应到达' },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig({ maxRetryAfterMs: 100 }) } }),
      model,
      goal: 'RetryAfter',
    });
    assert.equal(res.status, 'failed');
    assert.equal(model.calls.length, 1);
    assert.equal(ofType(eventsOf(ws), 'model.call.failed')[0].data.retryStopped, 'retry_after_too_long');
    removeTempDir(ws);
  }
});

test('finish_reason=length：无工具调用 → output_truncated failed；有完整工具调用 → truncated:true 正常提交', async () => {
  {
    const ws = makeTempDir('rel-length-fail');
    const model = createScriptedModel([{ text: '截断了', finishReason: 'length' }]);
    const res = await runAgent({ workspace: ws, config: localConfig(ws, { bash: { path: bashPath } }), model, goal: '截断' });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /输出达到长度上限/);
    assert.equal(ofType(eventsOf(ws), 'model.response').length, 0);
    const failed = ofType(eventsOf(ws), 'model.call.failed')[0];
    assert.equal(failed.data.errorKind, 'output_truncated');
    assert.equal(failed.data.final, true);
    assert.equal(model.calls.length, 1);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-length-tool');
    const call = { callId: 'c1', name: 'bash', arguments: { command: 'echo ok', expect: { statement: 'ok', assertions: [{ type: 'exit_eq', value: 0 }] } } };
    const model = createScriptedModel([{ text: '', toolCalls: [call], finishReason: 'length' }, { text: '完成' }], { name: 'm' });
    const res = await runAgent({ workspace: ws, config: localConfig(ws, { bash: { path: bashPath } }), model, goal: '有工具' });
    assert.equal(res.status, 'idle');
    const resp = ofType(eventsOf(ws), 'model.response')[0];
    assert.equal(resp.data.truncated, true);
    assert.equal(resp.data.finishReason, 'length');
    assert.equal(ofType(eventsOf(ws), 'action.executed').length, 1);
    removeTempDir(ws);
  }
});

test('取消：backoff 等待中立即取消（notSent）且不再发请求；in-flight 取消无 model.response', async () => {
  {
    const ws = makeTempDir('rel-cancel-wait');
    const ac = new AbortController();
    const model = createScriptedModel([
      () => {
        throw new ModelCallError('500', { kind: 'http', httpStatus: 500, retryable: true });
      },
      { text: '不应到达' },
    ]);
    const started = Date.now();
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig({ baseDelayMs: 5000, maxDelayMs: 5000, totalWaitMs: 10000 }) } }),
      model,
      goal: '退避取消',
      signal: ac.signal,
      onEvent: ({ type, data }) => {
        if (type === 'model.call.failed' && data.willRetry) setTimeout(() => ac.abort(), 5);
      },
    });
    assert.equal(res.status, 'cancelled');
    assert.ok(Date.now() - started < 1000, '不应等到退避结束');
    assert.equal(model.calls.length, 1, '取消后不再发下一请求');
    const events = eventsOf(ws);
    assert.equal(ofType(events, 'model.response').length, 0);
    const waitEv = ofType(events, 'model.call.failed').at(-1);
    assert.equal(waitEv.data.phase, 'wait');
    assert.equal(waitEv.data.notSent, true);
    assert.equal(waitEv.data.errorKind, 'cancelled');
    assert.equal(ofType(events, 'run.ended').at(-1).data.status, 'cancelled');
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-cancel-flight');
    const ac = new AbortController();
    let startedCall;
    const started = new Promise((resolve) => {
      startedCall = resolve;
    });
    const model = createScriptedModel([
      ({ signal }) =>
        new Promise((_, reject) => {
          startedCall();
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
    ]);
    const pending = runAgent({ workspace: ws, config: localConfig(ws, { bash: { path: bashPath } }), model, goal: '在飞取消', signal: ac.signal });
    await started;
    ac.abort();
    const res = await pending;
    assert.equal(res.status, 'cancelled');
    const events = eventsOf(ws);
    assert.equal(ofType(events, 'model.response').length, 0);
    const failed = ofType(events, 'model.call.failed')[0];
    assert.equal(failed.data.errorKind, 'cancelled');
    assert.equal(failed.data.willRetry, false);
    removeTempDir(ws);
  }
});

test('不重放已执行工具：后续 turn 模型 5xx 重试成功，计数文件只写一次、action/evidence 不重复', async () => {
  const ws = makeTempDir('rel-no-replay');
  const marker = path.join(ws, 'runs.txt');
  const call = {
    callId: 'c1',
    name: 'bash',
    arguments: {
      command: `printf 'once\\n' >> "${marker.replace(/\\/g, '/')}" && sleep 0.01`,
      expect: { statement: '写一次', assertions: [{ type: 'exit_eq', value: 0 }] },
    },
  };
  const model = createScriptedModel([
    { text: '', toolCalls: [call] },
    () => {
      throw new ModelCallError('5xx', { kind: 'http', httpStatus: 500, retryable: true });
    },
    { text: '', toolCalls: [{ ...call, callId: 'c2' }] },
    { text: '完成' },
  ]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, { bash: { path: bashPath }, model: { retry: retryConfig({ maxAttempts: 2 }) } }),
    model,
    goal: '不重放',
  });
  assert.equal(res.status, 'idle');
  assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 2, '两个不同动作各写一次；模型重试不重放动作');
  const events = eventsOf(ws);
  assert.equal(ofType(events, 'action.registered').length, 2);
  assert.equal(ofType(events, 'action.executed').length, 2);
  assert.equal(ofType(events, 'model.response').length, 3, '两个工具回合 + 最终回答各一条；失败尝试不写 model.response');
  assert.ok(ofType(events, 'model.call.failed').some((e) => e.data.willRetry === true));
  removeTempDir(ws);
});

test('预算：unlimited 超过旧 maxTurns 仍继续且只记账；limited 到限停；unlimited 下 maxTokens 不强制停', async () => {
  const illegalTool = (id) => ({ callId: id, name: 'nonexistent-tool', arguments: {} });
  {
    const ws = makeTempDir('rel-budget-unlimited');
    const model = createScriptedModel([
      { text: '', toolCalls: [illegalTool('a')] },
      { text: '', toolCalls: [illegalTool('b')] },
      { text: '', toolCalls: [illegalTool('c')] },
      { text: '无限完成' },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, budget: { mode: 'unlimited', maxTurns: 2, maxActions: 2, wallClockMs: 50 } }),
      model,
      goal: '无限',
    });
    assert.equal(res.status, 'idle');
    assert.equal(res.finalText, '无限完成');
    assert.equal(model.calls.length, 4);
    assert.equal(ofType(eventsOf(ws), 'budget.exhausted').length, 0);
    const started = ofType(eventsOf(ws), 'run.started')[0];
    assert.equal(started.data.budget.mode, 'unlimited');
    assert.equal(started.data.budget.maxTurns, 2, '无限模式仍保留数值上限审计');
    assert.equal(started.data.budget.wallClockMs, 50);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-budget-limited');
    const model = createScriptedModel([
      { text: '', toolCalls: [illegalTool('a')] },
      { text: '', toolCalls: [illegalTool('b')] },
      { text: '不应到达' },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, budget: { mode: 'limited', maxTurns: 1, maxActions: 5, wallClockMs: 60000 } }),
      model,
      goal: '有限',
    });
    assert.equal(res.status, 'budget');
    assert.equal(model.calls.length, 1);
    assert.equal(ofType(eventsOf(ws), 'budget.exhausted')[0].data.kind, 'turns');
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-budget-tokens');
    const model = createScriptedModel([
      { text: '', toolCalls: [illegalTool('a')], usage: { input: 80, output: 40 } },
      { text: '', toolCalls: [illegalTool('b')], usage: { input: 80, output: 40 } },
      { text: 'token 只记账', usage: { input: 10, output: 5 } },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, budget: { mode: 'unlimited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: 100 } }),
      model,
      goal: 'token 无限',
    });
    assert.equal(res.status, 'idle');
    assert.equal(model.calls.length, 3);
    assert.equal(ofType(eventsOf(ws), 'budget.exhausted').length, 0);
    assert.equal(ofType(eventsOf(ws), 'run.started')[0].data.budget.maxTokens, 100);
    removeTempDir(ws);
  }
  {
    const ws = makeTempDir('rel-budget-tokens-limited');
    const model = createScriptedModel([
      { text: '', toolCalls: [illegalTool('a')], usage: { input: 80, output: 40 } },
      { text: '不应到达' },
    ]);
    const res = await runAgent({
      workspace: ws,
      config: localConfig(ws, { bash: { path: bashPath }, budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: 100 } }),
      model,
      goal: 'token 有限',
    });
    assert.equal(res.status, 'budget');
    assert.equal(model.calls.length, 1);
    const exhausted = ofType(eventsOf(ws), 'budget.exhausted')[0];
    assert.equal(exhausted.data.kind, 'tokens');
    assert.equal(exhausted.data.limit, 100);
    assert.ok(exhausted.data.used >= 120);
    removeTempDir(ws);
  }
});

test('failover：primary 5xx 预算耗尽→fallback；sticky 后续回合不再回 primary；事件与 model.response.profile', async () => {
  const ws = makeTempDir('rel-failover');
  const primary = createScriptedModel([
    () => {
      throw new ModelCallError('primary 500', { kind: 'http', httpStatus: 500, retryable: true });
    },
  ]);
  const backup = createScriptedModel([
    { text: '', toolCalls: [{ callId: 'b1', name: 'nonexistent-tool', arguments: {} }] },
    { text: '备份完成' },
  ]);
  const cfg = localConfig(ws, {
    bash: { path: bashPath },
    model: {
      retry: retryConfig({ maxAttempts: 0 }),
      fallback: {
        enabled: true,
        sticky: true,
        profiles: [
          { name: 'backup', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'backup-model', apiKeyEnv: 'RSI_MODEL_KEY', contextWindow: 200000, maxOutputTokens: 4096 },
        ],
      },
    },
  });
  const res = await runAgent({ workspace: ws, config: cfg, model: primary, fallbackModels: { backup }, goal: 'failover' });
  assert.equal(res.status, 'idle');
  assert.equal(res.finalText, '备份完成');
  assert.equal(primary.calls.length, 1, 'primary 失败后不再调用');
  assert.equal(backup.calls.length, 2, 'sticky：第二回合仍用 backup');
  const events = eventsOf(ws);
  assert.equal(ofType(events, 'model.provider.fallback').length, 1);
  const fb = ofType(events, 'model.provider.fallback')[0];
  assert.equal(fb.data.switched, true);
  assert.equal(fb.data.fromProfile, 'primary');
  assert.equal(fb.data.toProfile, 'backup');
  const firstFailed = ofType(events, 'model.call.failed')[0];
  assert.equal(firstFailed.data.retryReason, 'failover');
  assert.equal(firstFailed.data.willRetry, true);
  const responses = ofType(events, 'model.response');
  assert.equal(responses[0].data.profile, 'backup');
  assert.equal(responses[1].data.profile, 'backup');
  removeTempDir(ws);
});

test('context overflow：按 maxContextOverflowRetries 有界重试（每次失败+压缩），不进入普通重试', async () => {
  const ws = makeTempDir('rel-context');
  const overflow = () => () => {
    throw new ModelCallError('This model maximum context length is 8192 tokens', { kind: 'context', retryable: false });
  };
  const model = createScriptedModel([overflow(), overflow(), overflow()]);
  const res = await runAgent({
    workspace: ws,
    config: localConfig(ws, {
      bash: { path: bashPath },
      model: { retry: retryConfig({ maxAttempts: 5 }), contextWindow: 8000, maxOutputTokens: 256 },
      compaction: { maxContextOverflowRetries: 1, keepRecentActions: 1, maxPerRun: 4, maxDeterministicPerRun: 4 },
    }),
    model,
    goal: 'context',
  });
  assert.equal(res.status, 'failed');
  assert.match(res.reason, /context_window_exceeded/);
  const events = eventsOf(ws);
  const failed = ofType(events, 'model.call.failed');
  assert.equal(failed.length, 2, '首次上下文失败 + 最后一次最终失败');
  assert.equal(failed[0].data.errorKind, 'context');
  assert.equal(failed[0].data.retryReason, 'context_compaction');
  assert.equal(failed[0].data.retryable, false);
  assert.equal(ofType(events, 'context.compacted').length, 0, '没有可压缩历史时压缩计划失败，但不会进入普通重试');
  assert.equal(model.calls.length, 1, '无可压缩历史时不发送注定再次超限的请求');
  removeTempDir(ws);
});
