import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createOpenAIModel,
  createAnthropicModel,
  createLegacyOpenAIModel,
  createLegacyAnthropicModel,
  createModel,
  createScriptedModel,
  bashToolSchema,
  mapMessagesOpenAI,
  mapMessagesAnthropic,
  mapOpenAIResponse,
  mapAnthropicResponse,
  getCapabilities,
  ModelCallError,
} from '../src/kernel/model.mjs';
import { setEnv } from './helpers.mjs';

// 所有网络测试只访问本机 127.0.0.1 的 node:http 假服务器，不访问外网。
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
        port,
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

function sendSse(res, frames) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  for (const frame of frames) {
    if (typeof frame === 'string') res.write(frame);
    else res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.end();
}

/** OpenAI Chat Completions SSE 成功流（默认 stream:true 的适配器测试用）。 */
function sendOpenAiSse(res, { text = '', toolCalls = [], usage, finishReason = 'stop' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  if (text !== '') write({ choices: [{ index: 0, delta: { content: text } }] });
  toolCalls.forEach((tc, index) => {
    write({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id: tc.id ?? tc.callId,
                type: 'function',
                function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) },
              },
            ],
          },
        },
      ],
    });
  });
  write({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
  if (usage) write({ choices: [], usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

/** Anthropic Messages SSE 成功流（默认 stream:true 的适配器测试用）。 */
function sendAnthropicSse(res, { text = '', toolCalls = [], usage, stopReason = 'end_turn' } = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  const write = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
  write({ type: 'message_start', message: { id: 'msg_sse', role: 'assistant', usage: { input_tokens: usage?.input_tokens ?? 0, output_tokens: 0 } } });
  let index = 0;
  if (text !== '') {
    write({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    write({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
    write({ type: 'content_block_stop', index });
    index += 1;
  }
  for (const tc of toolCalls) {
    write({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: tc.id ?? tc.callId, name: tc.name, input: {} } });
    const args = typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {});
    write({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: args } });
    write({ type: 'content_block_stop', index });
    index += 1;
  }
  write({ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { output_tokens: usage?.output_tokens ?? 0 } });
  write({ type: 'message_stop' });
  res.end();
}

/** 可控响应闸门：测试先等请求到达，再显式放行，避免依赖固定 sleep 竞态。 */
function makeGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release() };
}

const OK_OPENAI = {
  id: 'chatcmpl-test',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: '你好，我是假模型',
        tool_calls: [{ id: 'call_2', type: 'function', function: { name: 'bash', arguments: '{"command":"echo 2","expect":{"statement":"s"}}' } }],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

test('OpenAI 请求形状与响应映射（/chat/completions、Bearer、system、tools 转换）', async () => {
  const requests = [];
  const server = await startServer(async (req, res) => {
    const raw = await readBody(req);
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) });
    sendOpenAiSse(res, {
      text: '你好，我是假模型',
      toolCalls: [{ id: 'call_2', name: 'bash', arguments: '{"command":"echo 2","expect":{"statement":"s"}}' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
      finishReason: 'tool_calls',
    });
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${server.url}/v1/`, model: 'test-model', maxOutputTokens: 512, connectTimeoutMs: 5000 }, { apiKey: 'unit-test-key-abc' });
    const result = await model.complete({
      system: '系统提示',
      maxOutputTokens: 123,
      messages: [
        { role: 'user', content: '用户消息' },
        { role: 'assistant', content: '', toolCalls: [{ callId: 'call_1', name: 'bash', arguments: { command: 'echo 1' } }] },
        { role: 'tool', toolCallId: 'call_1', name: 'bash', content: 'tool result' },
      ],
      tools: [bashToolSchema],
    });

    assert.equal(requests.length, 1);
    const r = requests[0];
    assert.equal(r.method, 'POST');
    assert.equal(r.url, '/v1/chat/completions');
    assert.equal(r.headers.authorization, 'Bearer unit-test-key-abc');
    assert.match(r.headers['content-type'], /application\/json/);
    assert.equal(r.body.model, 'test-model');
    assert.equal(r.body.max_tokens, 123, '请求级 maxOutputTokens 应覆盖配置');
    assert.equal(r.body.stream, true, 'SDK 适配器默认流式');
    assert.deepEqual(r.body.stream_options, { include_usage: true }, '默认请求 usage 块');
    assert.equal(r.body.tool_choice, 'auto');
    assert.equal(r.body.tools.length, 1);
    assert.equal(r.body.tools[0].type, 'function');
    assert.equal(r.body.tools[0].function.name, 'bash');
    assert.deepEqual(r.body.tools[0].function.parameters, bashToolSchema.inputSchema);
    assert.deepEqual(r.body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool']);
    assert.deepEqual(r.body.messages[0], { role: 'system', content: '系统提示' });
    assert.deepEqual(r.body.messages[1], { role: 'user', content: '用户消息' });
    assert.deepEqual(r.body.messages[2].tool_calls, [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"echo 1"}' } }]);
    assert.deepEqual(r.body.messages[3], { role: 'tool', tool_call_id: 'call_1', content: 'tool result' });

    assert.equal(result.text, '你好，我是假模型');
    assert.equal(result.finishReason, 'tool_calls');
    assert.deepEqual(result.usage, { input: 10, output: 5 });
    assert.deepEqual(result.toolCalls[0], { callId: 'call_2', name: 'bash', arguments: { command: 'echo 2', expect: { statement: 's' } } });
  } finally {
    await server.close();
  }
});

test('OpenAI 手写基线 SSE：delta 文本与 tool_calls 参数分片拼装、usage、[DONE]', async () => {
  let captured = null;
  const server = await startServer(async (req, res) => {
    captured = JSON.parse(await readBody(req));
    sendSse(res, [
      { choices: [{ delta: { content: '你好' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_sse', type: 'function', function: { name: 'bash', arguments: '{"command":"echo ' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'hi"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
      'data: [DONE]\n\n',
    ]);
  });
  try {
    const model = createLegacyOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', timeoutMs: 5000 }, { apiKey: 'k' });
    const r = await model.complete({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(captured.max_tokens, 64000, '未给请求级 maxOutputTokens 时使用适配器默认 64000');
    assert.equal(r.text, '你好');
    assert.equal(r.finishReason, 'tool_calls');
    assert.deepEqual(r.usage, { input: 7, output: 3 });
    assert.deepEqual(r.toolCalls, [{ callId: 'call_sse', name: 'bash', arguments: { command: 'echo hi' } }]);
  } finally {
    await server.close();
  }
});

test('OpenAI 非 2xx：ModelCallError{kind,httpStatus,retryable}，不泄露密钥/响应头', async () => {
  const secret = 'unit-test-secret-key-should-not-leak';
  let requests = 0;
  const server = await startServer(async (req, res) => {
    requests += 1;
    await readBody(req);
    res.writeHead(500, { 'Content-Type': 'text/plain', 'X-Secret-Header': 'header-value-should-not-leak' });
    res.end(`server exploded, echo=${secret}`);
  });
  try {
    const model = createOpenAIModel({ baseUrl: server.url, model: 'm', timeoutMs: 3000 }, { apiKey: secret });
    await assert.rejects(
      () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => {
        assert.ok(err instanceof ModelCallError);
        assert.equal(err.kind, 'http');
        assert.equal(err.httpStatus, 500);
        assert.equal(err.retryable, true);
        assert.match(err.message, /HTTP 500/);
        assert.ok(!err.message.includes(secret));
        assert.ok(!err.message.includes('header-value-should-not-leak'));
        return true;
      },
    );
    assert.equal(requests, 1, 'SDK 适配器必须关闭重试（maxRetries:0）');
  } finally {
    await server.close();
  }
});

test('OpenAI 429/401 分类；缺少 key / 自定义 apiKeyEnv；网络错误与超时', async () => {
  let requests = 0;
  let slowGate = null;
  const server = await startServer(async (req, res) => {
    requests += 1;
    await readBody(req);
    if (requests === 1) {
      res.writeHead(429, { 'Content-Type': 'text/plain' });
      res.end('rate limited');
    } else if (requests === 2) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('unauthorized');
    } else {
      await slowGate.promise;
      sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'late' }, finish_reason: 'stop' }] });
    }
  });
  const restoreMissing = setEnv('RSI_MODEL_KEY', undefined);
  try {
    const m = createOpenAIModel({ baseUrl: server.url, model: 'm', timeoutMs: 3000, apiKeyEnv: 'RSI_MODEL_KEY' });
    await assert.rejects(() => m.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'config' && /RSI_MODEL_KEY/.test(err.message));
    const limited = createOpenAIModel({ baseUrl: server.url, model: 'm', timeoutMs: 3000 }, { apiKey: 'k' });
    await assert.rejects(() => limited.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'rate_limit' && err.retryable === true && err.httpStatus === 429);
    await assert.rejects(() => limited.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'auth' && err.retryable === false && err.httpStatus === 401);
    slowGate = makeGate();
    const timed = createOpenAIModel({ baseUrl: server.url, model: 'm', connectTimeoutMs: 200 }, { apiKey: 'k' });
    await assert.rejects(
      () => timed.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => err.kind === 'connect_timeout' && err.retryable === true,
    );
    slowGate.release();
  } finally {
    slowGate?.release();
    restoreMissing();
    await server.close();
  }

  const restoreCustom = setEnv('MY_TEST_LLM_TOKEN', 'custom-token-value');
  const seen = [];
  const server2 = await startServer(async (req, res) => {
    await readBody(req);
    seen.push(req.headers.authorization);
    sendOpenAiSse(res, { text: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  try {
    const custom = createOpenAIModel({ baseUrl: server2.url, model: 'm', apiKeyEnv: 'MY_TEST_LLM_TOKEN' });
    assert.equal((await custom.complete({ messages: [{ role: 'user', content: 'x' }] })).text, 'ok');
    assert.deepEqual(seen, ['Bearer custom-token-value']);
  } finally {
    restoreCustom();
    await server2.close();
  }

  // 网络错误
  const server3 = await startServer((req, res) => sendJson(res, 200, {}));
  const url = server3.url;
  await server3.close();
  const net = createOpenAIModel({ baseUrl: url, model: 'm', timeoutMs: 3000 }, { apiKey: 'k' });
  await assert.rejects(() => net.complete({ messages: [{ role: 'user', content: 'x' }] }), (err) => err.kind === 'network' && /模型请求失败/.test(err.message));
});

test('外部 AbortSignal：中止请求并抛 AbortError；已取消不消耗请求', async () => {
  let requests = 0;
  const gate = makeGate();
  let markReceived;
  const received = new Promise((resolve) => {
    markReceived = resolve;
  });
  const server = await startServer(async (req, res) => {
    requests += 1;
    await readBody(req);
    markReceived();
    await gate.promise;
    sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'late' }, finish_reason: 'stop' }] });
  });
  try {
    const model = createOpenAIModel({ baseUrl: server.url, model: 'm', connectTimeoutMs: 10000 }, { apiKey: 'k' });
    const ac = new AbortController();
    const pending = model.complete({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal });
    await received;
    ac.abort();
    await assert.rejects(() => pending, (err) => err.name === 'AbortError' && err.kind === undefined);
    await assert.rejects(() => model.complete({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal }), (err) => err.name === 'AbortError');
    assert.equal(requests, 1, '已取消的 signal 不应再发请求');
  } finally {
    gate.release();
    await server.close();
  }
});

test('Anthropic 请求形状与响应映射（/v1/messages、x-api-key、anthropic-version、system、input_schema、tool_use/tool_result）', async () => {
  const requests = [];
  const server = await startServer(async (req, res) => {
    const raw = await readBody(req);
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(raw) });
    sendAnthropicSse(res, {
      text: '完成',
      toolCalls: [{ id: 'toolu_2', name: 'bash', arguments: { command: 'pwd' } }],
      stopReason: 'tool_use',
      usage: { input_tokens: 9, output_tokens: 4 },
    });
  });
  try {
    const model = createAnthropicModel({ baseUrl: server.url, model: 'claude-test', maxOutputTokens: 256, connectTimeoutMs: 5000 }, { apiKey: 'anthropic-key-123' });
    const result = await model.complete({
      system: '你是助手',
      maxOutputTokens: 77,
      messages: [
        { role: 'user', content: '请执行' },
        { role: 'assistant', content: '我来', toolCalls: [{ callId: 'toolu_1', name: 'bash', arguments: { command: 'ls' } }] },
        { role: 'tool', toolCallId: 'toolu_1', name: 'bash', content: '执行结果' },
      ],
      tools: [bashToolSchema],
    });

    assert.equal(requests.length, 1);
    const r = requests[0];
    assert.equal(r.method, 'POST');
    assert.equal(r.url, '/v1/messages');
    assert.equal(r.headers['x-api-key'], 'anthropic-key-123');
    assert.equal(r.headers['anthropic-version'], '2023-06-01');
    assert.equal(r.headers.authorization, undefined);
    assert.equal(r.body.model, 'claude-test');
    assert.equal(r.body.max_tokens, 77, '请求级 maxOutputTokens 应覆盖配置');
    assert.equal(r.body.stream, true, 'SDK 适配器默认流式');
    assert.equal(r.body.system, '你是助手');
    assert.equal(r.body.tools[0].name, 'bash');
    assert.deepEqual(r.body.tools[0].input_schema, bashToolSchema.inputSchema);
    assert.equal(r.body.messages[0].role, 'user');
    assert.equal(r.body.messages[0].content, '请执行');
    assert.equal(r.body.messages[1].role, 'assistant');
    assert.deepEqual(r.body.messages[1].content[0], { type: 'text', text: '我来' });
    assert.deepEqual(r.body.messages[1].content[1], { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } });
    assert.equal(r.body.messages[2].role, 'user');
    assert.deepEqual(r.body.messages[2].content[0], { type: 'tool_result', tool_use_id: 'toolu_1', content: '执行结果' });

    assert.equal(result.text, '完成');
    assert.equal(result.finishReason, 'tool_calls');
    assert.deepEqual(result.usage, { input: 9, output: 4 });
    assert.deepEqual(result.toolCalls[0], { callId: 'toolu_2', name: 'bash', arguments: { command: 'pwd' } });
  } finally {
    await server.close();
  }
});

test('Anthropic 手写基线 SSE：message_start/content_block/input_json_delta/message_delta 解析；baseUrl 已带 /v1 时不重复', async () => {
  const requests = [];
  const server = await startServer(async (req, res) => {
    await readBody(req);
    requests.push({ url: req.url, headers: req.headers });
    sendSse(res, [
      { type: 'message_start', message: { id: 'msg_1', role: 'assistant', usage: { input_tokens: 12, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_sse', name: 'bash', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"echo ' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'sse"}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } },
      { type: 'message_stop' },
    ]);
  });
  try {
    const model = createLegacyAnthropicModel({ baseUrl: `${server.url}/v1`, model: 'claude-test', timeoutMs: 5000 }, { apiKey: 'k' });
    const r = await model.complete({ messages: [{ role: 'user', content: 'x' }] });
    assert.equal(requests[0].url, '/v1/messages');
    assert.equal(r.text, '你好');
    assert.equal(r.finishReason, 'tool_calls');
    assert.deepEqual(r.usage, { input: 12, output: 6 });
    assert.deepEqual(r.toolCalls, [{ callId: 'toolu_sse', name: 'bash', arguments: { command: 'echo sse' } }]);
  } finally {
    await server.close();
  }
});

test('Anthropic 非 2xx：错误脱敏并保留分类；缺少 key', async () => {
  const secret = 'anthropic-secret-key-should-not-leak';
  const server = await startServer(async (req, res) => {
    await readBody(req);
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`boom key=${secret}`);
  });
  const restore = setEnv('RSI_MODEL_KEY', undefined);
  try {
    const model = createAnthropicModel({ baseUrl: server.url, model: 'm', timeoutMs: 3000 }, { apiKey: secret });
    await assert.rejects(
      () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
      (err) => {
        assert.equal(err.kind, 'http');
        assert.equal(err.httpStatus, 500);
        assert.equal(err.retryable, true);
        assert.ok(!err.message.includes(secret));
        return true;
      },
    );
    const noKey = createAnthropicModel({ baseUrl: server.url, model: 'm', apiKeyEnv: 'RSI_MODEL_KEY' });
    await assert.rejects(() => noKey.complete({ messages: [] }), (err) => err.kind === 'config' && /RSI_MODEL_KEY/.test(err.message));
  } finally {
    restore();
    await server.close();
  }
});

test('Anthropic SDK：超时/外部取消/网络错误 → ModelCallError/AbortError，不泄露密钥', async () => {
  const secret = 'anthropic-sdk-secret-key';
  let requests = 0;
  let currentGate = makeGate();
  let markRequest = null;
  const server = await startServer(async (req, res) => {
    requests += 1;
    await readBody(req);
    const gate = currentGate;
    if (markRequest) {
      const mark = markRequest;
      markRequest = null;
      mark();
    }
    await gate.promise;
    sendJson(res, 200, { content: [{ type: 'text', text: 'late' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  });
  try {
    const timed = createAnthropicModel({ baseUrl: server.url, model: 'claude-test', connectTimeoutMs: 400 }, { apiKey: secret });
    const got1 = new Promise((resolve) => {
      markRequest = resolve;
    });
    const p1 = timed.complete({ messages: [{ role: 'user', content: 'x' }] });
    await got1;
    await assert.rejects(
      () => p1,
      (err) => {
        assert.ok(err instanceof ModelCallError);
        assert.equal(err.kind, 'connect_timeout');
        assert.equal(err.retryable, true);
        assert.ok(!err.message.includes(secret));
        return true;
      },
    );
    currentGate.release();
    currentGate = makeGate();
    const aborted = createAnthropicModel({ baseUrl: server.url, model: 'claude-test', connectTimeoutMs: 10000 }, { apiKey: secret });
    const ac = new AbortController();
    const got2 = new Promise((resolve) => {
      markRequest = resolve;
    });
    const p2 = aborted.complete({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal });
    await got2;
    ac.abort();
    await assert.rejects(
      () => p2,
      (err) => err.name === 'AbortError' && !String(err.message).includes(secret),
    );
    const before = requests;
    await assert.rejects(() => aborted.complete({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal }), (err) => err.name === 'AbortError');
    assert.equal(requests, before, '已取消的 signal 不应再发请求');
    assert.equal(requests, 2);
  } finally {
    currentGate.release();
    await server.close();
  }

  const dead = await startServer((req, res) => sendJson(res, 200, {}));
  const deadUrl = dead.url;
  await dead.close();
  const net = createAnthropicModel({ baseUrl: deadUrl, model: 'claude-test', timeoutMs: 3000 }, { apiKey: secret });
  await assert.rejects(
    () => net.complete({ messages: [{ role: 'user', content: 'x' }] }),
    (err) => err instanceof ModelCallError && err.kind === 'network' && err.retryable === true && !err.message.includes(secret),
  );
});

test('C1：两家 JSON 错误体 400/401/429/500 与上下文超限 400 → ModelCallError 分类且脱敏', async () => {
  const secret = 'json-error-secret-should-not-leak';
  const cases = [
    { status: 400, kind: 'http', retryable: false },
    { status: 401, kind: 'auth', retryable: false },
    { status: 429, kind: 'rate_limit', retryable: true },
    { status: 500, kind: 'http', retryable: true },
  ];
  for (const provider of ['openai-compatible', 'anthropic']) {
    const requests = [];
    const server = await startServer(async (req, res) => {
      await readBody(req);
      const index = requests.length;
      requests.push(index);
      const c = cases[index];
      const message = `bad request key=${secret} status=${c.status}`;
      sendJson(
        res,
        c.status,
        provider === 'anthropic'
          ? { type: 'error', error: { type: 'invalid_request_error', message } }
          : { error: { type: 'invalid_request_error', message } },
      );
    });
    try {
      const model =
        provider === 'anthropic'
          ? createAnthropicModel({ baseUrl: server.url, model: 'claude-test', timeoutMs: 3000 }, { apiKey: secret })
          : createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', timeoutMs: 3000 }, { apiKey: secret });
      for (const c of cases) {
        await assert.rejects(
          () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
          (err) => {
            assert.ok(err instanceof ModelCallError, `${provider} ${c.status} 应为 ModelCallError`);
            assert.equal(err.kind, c.kind);
            assert.equal(err.httpStatus, c.status);
            assert.equal(err.retryable, c.retryable);
            assert.match(err.message, new RegExp(`HTTP ${c.status}`));
            assert.ok(!err.message.includes(secret));
            return true;
          },
        );
      }
      assert.equal(requests.length, 4, `${provider} 不重试`);
    } finally {
      await server.close();
    }
  }

  for (const provider of ['openai-compatible', 'anthropic']) {
    const server = await startServer(async (req, res) => {
      await readBody(req);
      sendJson(
        res,
        400,
        provider === 'anthropic'
          ? { type: 'error', error: { type: 'invalid_request_error', message: `prompt is too long: 213478 tokens > 200000 maximum key=${secret}` } }
          : {
              error: {
                type: 'invalid_request_error',
                code: 'context_length_exceeded',
                message: `This model's maximum context length is 8192 tokens. key=${secret}`,
              },
            },
      );
    });
    try {
      const model =
        provider === 'anthropic'
          ? createAnthropicModel({ baseUrl: server.url, model: 'claude-test', timeoutMs: 3000 }, { apiKey: secret })
          : createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', timeoutMs: 3000 }, { apiKey: secret });
      await assert.rejects(
        () => model.complete({ messages: [{ role: 'user', content: 'x' }] }),
        (err) =>
          err instanceof ModelCallError &&
          err.kind === 'context' &&
          err.httpStatus === 400 &&
          err.retryable === false &&
          !err.message.includes(secret),
      );
    } finally {
      await server.close();
    }
  }
});

test('C3/R1：ContentBlock[] 图像映射（OpenAI tool 只发文本 + 紧随 user image_url / Anthropic tool_result 内嵌 image）', async () => {
  const image = { type: 'image', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=', width: 1, height: 1, bytes: 8 };
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';

  let openaiBody = null;
  const openaiServer = await startServer(async (req, res) => {
    openaiBody = JSON.parse(await readBody(req));
    sendOpenAiSse(res, { text: '看到了', usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${openaiServer.url}/v1`, model: 'gpt-4o', timeoutMs: 5000 }, { apiKey: 'k' });
    const r = await model.complete({
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看图' }, image] },
        { role: 'assistant', content: [{ type: 'text', text: '好的' }] },
        { role: 'tool', toolCallId: 'call_1', name: 'read_image', content: [{ type: 'text', text: '元数据' }, image] },
      ],
    });
    assert.equal(r.text, '看到了');
    assert.deepEqual(openaiBody.messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    });
    assert.deepEqual(openaiBody.messages[1], { role: 'assistant', content: '好的' });
    assert.deepEqual(openaiBody.messages[2], {
      role: 'tool',
      tool_call_id: 'call_1',
      content: [{ type: 'text', text: '元数据' }],
    });
    // read_image 结果：tool 消息保留完整文本元数据（符合 ChatCompletionToolMessageParam）；
    // 紧随其后的 user 消息只附 image_url，不重复复制元数据全文（M1e 契约 §5.4）。
    assert.deepEqual(openaiBody.messages[3], {
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    });
    for (const msg of openaiBody.messages) {
      if (msg.role !== 'tool') continue;
      assert.ok(typeof msg.content === 'string' || msg.content.every((part) => part.type === 'text'), 'OpenAI tool 消息 content 只能含文本部分');
    }
  } finally {
    await openaiServer.close();
  }

  let anthropicBody = null;
  const anthropicServer = await startServer(async (req, res) => {
    anthropicBody = JSON.parse(await readBody(req));
    sendAnthropicSse(res, { text: '看到了', usage: { input_tokens: 1, output_tokens: 1 } });
  });
  try {
    const model = createAnthropicModel({ baseUrl: anthropicServer.url, model: 'claude-test', timeoutMs: 5000 }, { apiKey: 'k' });
    const r = await model.complete({
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看图' }, image] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: '我来' }],
          toolCalls: [{ callId: 'toolu_1', name: 'bash', arguments: { command: 'ls' } }],
        },
        { role: 'tool', toolCallId: 'toolu_1', name: 'bash', content: [{ type: 'text', text: '元数据' }, image] },
      ],
    });
    assert.equal(r.text, '看到了');
    assert.deepEqual(anthropicBody.messages[0], {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    });
    assert.deepEqual(anthropicBody.messages[1], {
      role: 'assistant',
      content: [
        { type: 'text', text: '我来' },
        { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } },
      ],
    });
    assert.deepEqual(anthropicBody.messages[2], {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            { type: 'text', text: '元数据' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
        },
      ],
    });
  } finally {
    await anthropicServer.close();
  }
});

test('R3：OpenAI 连续 tool 组先输出全部 tool，再在组末追加汇总 user（多图/纯文本混合/下一组重置）', () => {
  const img = (data) => ({ type: 'image', mimeType: 'image/png', dataBase64: data, width: 1, height: 1, bytes: 4 });
  const dataUrl = (data) => `data:image/png;base64,${data}`;
  const assistant = (calls) => ({
    role: 'assistant',
    content: '继续',
    toolCalls: calls.map(([callId, name, args]) => ({ callId, name, arguments: args })),
  });
  const tool = (callId, content) => ({ role: 'tool', toolCallId: callId, name: 'x', content });
  const assertToolTextOnly = (mapped) => {
    for (const m of mapped) {
      if (m.role !== 'tool') continue;
      assert.ok(typeof m.content === 'string' || m.content.every((part) => part.type === 'text'), 'OpenAI tool content 只能含 text part');
    }
  };

  // 两个 tool 结果都含文本+图：assistant(tool_calls) → tool1 → tool2 → user(合并图像/文本)，中间无 user。
  const mapped = mapMessagesOpenAI([
    assistant([
      ['c1', 'read_image', { path: 'a.png' }],
      ['c2', 'bash', { command: 'true' }],
    ]),
    tool('c1', [{ type: 'text', text: '图1元数据' }, img('AAAA')]),
    tool('c2', [{ type: 'text', text: '图2元数据' }, img('BBBB')]),
  ]);
  assert.deepEqual(mapped.map((m) => m.role), ['assistant', 'tool', 'tool', 'user']);
  assert.equal(mapped[0].tool_calls.length, 2);
  assert.deepEqual(mapped[1], { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: '图1元数据' }] });
  assert.deepEqual(mapped[2], { role: 'tool', tool_call_id: 'c2', content: [{ type: 'text', text: '图2元数据' }] });
  assert.deepEqual(mapped[3], {
    role: 'user',
    content: [
      { type: 'image_url', image_url: { url: dataUrl('AAAA') } },
      { type: 'image_url', image_url: { url: dataUrl('BBBB') } },
    ],
  });
  assertToolTextOnly(mapped);

  // 第一条有图、第二条纯文本：user 仍只在最后一条 tool 之后。
  const mixed = mapMessagesOpenAI([
    assistant([
      ['c1', 'read_image', { path: 'a.png' }],
      ['c2', 'bash', { command: 'true' }],
    ]),
    tool('c1', [{ type: 'text', text: '图1元数据' }, img('AAAA')]),
    tool('c2', '纯文本结果'),
  ]);
  assert.deepEqual(mixed.map((m) => m.role), ['assistant', 'tool', 'tool', 'user']);
  assert.equal(mixed[2].content, '纯文本结果');
  assert.deepEqual(mixed[3], {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: dataUrl('AAAA') } }],
  });
  assertToolTextOnly(mixed);

  // 图像在最后一条 tool：user 仍追加在组末（不是插在 tool 前面）。
  const last = mapMessagesOpenAI([
    assistant([
      ['c1', 'bash', { command: 'true' }],
      ['c2', 'read_image', { path: 'b.png' }],
    ]),
    tool('c1', '纯文本结果'),
    tool('c2', [{ type: 'text', text: '图2元数据' }, img('BBBB')]),
  ]);
  assert.deepEqual(last.map((m) => m.role), ['assistant', 'tool', 'tool', 'user']);
  assert.deepEqual(last[3], {
    role: 'user',
    content: [{ type: 'image_url', image_url: { url: dataUrl('BBBB') } }],
  });
  assertToolTextOnly(last);

  // 下一组 assistant/tool 重新开始：每组各自在自己的 tool 组末追加 user。
  const twoGroups = mapMessagesOpenAI([
    assistant([['c1', 'read_image', { path: 'a.png' }]]),
    tool('c1', [{ type: 'text', text: '图1元数据' }, img('AAAA')]),
    assistant([['c2', 'read_image', { path: 'b.png' }]]),
    tool('c2', [{ type: 'text', text: '图2元数据' }, img('BBBB')]),
  ]);
  assert.deepEqual(twoGroups.map((m) => m.role), ['assistant', 'tool', 'user', 'assistant', 'tool', 'user']);
  assertToolTextOnly(twoGroups);
});

test('M2：OpenAI 推理模型（o1/o3/o4）用 max_completion_tokens，普通模型仍用 max_tokens', async () => {
  const requests = [];
  const server = await startServer(async (req, res) => {
    requests.push(JSON.parse(await readBody(req)));
    sendOpenAiSse(res, { text: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  try {
    for (const modelName of ['o1', 'o3-mini', 'o4-mini']) {
      const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: modelName, timeoutMs: 5000 }, { apiKey: 'k' });
      const r = await model.complete({ messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 123 });
      assert.equal(r.text, 'ok');
      const body = requests.at(-1);
      assert.equal(body.max_completion_tokens, 123, `${modelName} 应使用 max_completion_tokens`);
      assert.equal(body.max_tokens, undefined);
    }
    const normal = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'gpt-4o', timeoutMs: 5000 }, { apiKey: 'k' });
    await normal.complete({ messages: [{ role: 'user', content: 'x' }], maxOutputTokens: 123 });
    assert.equal(requests.at(-1).max_tokens, 123);
    assert.equal(requests.at(-1).max_completion_tokens, undefined);
  } finally {
    await server.close();
  }
});

test('m1：显式 apiKey 时 OpenAI SDK 不透传 OPENAI_ORG_ID/OPENAI_PROJECT_ID 环境头', async () => {
  const restoreOrg = setEnv('OPENAI_ORG_ID', 'org-should-not-be-sent');
  const restoreProject = setEnv('OPENAI_PROJECT_ID', 'proj-should-not-be-sent');
  const headers = [];
  const server = await startServer(async (req, res) => {
    await readBody(req);
    headers.push(req.headers);
    sendOpenAiSse(res, { text: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  try {
    const model = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'gpt-4o', timeoutMs: 5000 }, { apiKey: 'k' });
    assert.equal((await model.complete({ messages: [{ role: 'user', content: 'x' }] })).text, 'ok');
    assert.equal(headers[0]['openai-organization'], undefined);
    assert.equal(headers[0]['openai-project'], undefined);
  } finally {
    restoreOrg();
    restoreProject();
    await server.close();
  }
});

test('摘要场景：请求级 maxOutputTokens 真正传到两家 max_tokens；tools:[] 不发工具字段', async () => {
  const requests = [];
  const server = await startServer(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    requests.push({ url: req.url, body });
    if (req.url.startsWith('/v1/chat/completions')) {
      sendOpenAiSse(res, { text: '摘要', usage: { prompt_tokens: 3, completion_tokens: 2 } });
    } else {
      sendAnthropicSse(res, { text: '摘要', usage: { input_tokens: 3, output_tokens: 2 } });
    }
  });
  try {
    const openai = createOpenAIModel({ baseUrl: `${server.url}/v1`, model: 'm', maxOutputTokens: 2048, timeoutMs: 5000 }, { apiKey: 'k' });
    const r1 = await openai.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], tools: [], maxOutputTokens: 800 });
    assert.equal(r1.text, '摘要');
    assert.deepEqual(requests[0].body.max_tokens, 800);
    assert.equal(requests[0].body.tools, undefined);
    assert.equal(requests[0].body.tool_choice, undefined);

    const anthropic = createAnthropicModel({ baseUrl: server.url, model: 'claude-test', maxOutputTokens: 2048, timeoutMs: 5000 }, { apiKey: 'k' });
    const r2 = await anthropic.complete({ system: 's', messages: [{ role: 'user', content: 'x' }], tools: [], maxOutputTokens: 800 });
    assert.equal(r2.text, '摘要');
    assert.equal(requests[1].url, '/v1/messages');
    assert.deepEqual(requests[1].body.max_tokens, 800);
    assert.equal(requests[1].body.tools, undefined);
    assert.equal(requests[1].body.system, 's');
  } finally {
    await server.close();
  }
});

test('getCapabilities：已知模型、未知模型保守默认、配置覆盖；usage 缓存/推理字段保留', () => {
  const gpt = getCapabilities('gpt-4o', 'openai-compatible');
  assert.equal(gpt.contextWindow, 128000);
  assert.equal(gpt.maxTokens, 16384);
  assert.equal(gpt.capability, 'known');
  assert.equal(gpt.vision, true);
  assert.equal(gpt.reasoning, false);
  assert.equal(gpt.usage.cacheRead, true);
  assert.equal(gpt.usage.cacheWrite, false);

  const claude = getCapabilities('claude-sonnet-4-5', 'anthropic');
  assert.equal(claude.contextWindow, 200000);
  assert.equal(claude.vision, true);
  assert.equal(claude.reasoning, true);
  assert.equal(claude.usage.cacheRead, true);
  assert.equal(claude.usage.cacheWrite, true);
  assert.equal(claude.usage.reasoning, true);

  const unknown = getCapabilities('totally-unknown-model', 'openai-compatible');
  assert.deepEqual(unknown, {
    contextWindow: 1_000_000,
    maxTokens: null,
    reasoning: false,
    vision: false,
    capability: 'unknown',
    usage: { cacheRead: false, cacheWrite: false, reasoning: false },
  });

  const overridden = getCapabilities('totally-unknown-model', 'openai-compatible', {
    contextWindow: 4096,
    maxTokens: 512,
    vision: true,
    usage: { cacheRead: true },
  });
  assert.equal(overridden.contextWindow, 4096);
  assert.equal(overridden.maxTokens, 512);
  assert.equal(overridden.vision, true);
  assert.equal(overridden.usage.cacheRead, true);

  const adapter = createOpenAIModel({ baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-4o' }, { apiKey: 'k' });
  assert.equal(adapter.capabilities.contextWindow, 128000);

  const u = mapOpenAIResponse({
    choices: [{ message: { content: 'x' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } },
  });
  assert.deepEqual(u.usage, { input: 10, output: 5, cacheRead: 4, reasoning: 2 });
  const a = mapAnthropicResponse({ content: [], stop_reason: 'end_turn', usage: { input_tokens: 9, output_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 7 } });
  assert.deepEqual(a.usage, { input: 19, output: 4, cacheRead: 3, cacheWrite: 7 }, 'Anthropic input 归为总输入（含缓存创建/读取），拆分字段保留');
});

test('createModel：按 provider 选择适配器；未知 provider 报错；映射函数边界', () => {
  const openai = createModel({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }, { apiKey: 'k' });
  assert.equal(openai.provider, 'openai-compatible');
  assert.equal(openai.endpoint, 'http://127.0.0.1:1/v1/chat/completions');
  const anthropic = createModel({ provider: 'anthropic', baseUrl: 'http://127.0.0.1:1', model: 'm' }, { apiKey: 'k' });
  assert.equal(anthropic.provider, 'anthropic');
  assert.equal(anthropic.endpoint, 'http://127.0.0.1:1/v1/messages');
  assert.throws(() => createModel({ provider: 'nope', baseUrl: 'x', model: 'm' }), /provider/);

  const mapped = mapMessagesOpenAI(
    [
      { role: 'assistant', content: '无工具', toolCalls: [] },
      { role: 'assistant', toolCalls: [{ name: 'bash', arguments: '{"a":1}' }] },
      { role: 'tool', toolCallId: 'c1', name: 'bash', content: 'ok' },
    ],
    'sys',
  );
  assert.deepEqual(mapped[0], { role: 'system', content: 'sys' });
  assert.deepEqual(mapped[1], { role: 'assistant', content: '无工具' });
  assert.equal(mapped[2].tool_calls[0].function.arguments, '{"a":1}');
  assert.ok(mapped[2].tool_calls[0].id);
  assert.deepEqual(mapped[3], { role: 'tool', tool_call_id: 'c1', content: 'ok' });
  assert.throws(() => mapMessagesOpenAI([{ role: 'weird', content: 'x' }]), /role/);
  assert.throws(() => mapMessagesOpenAI('nope'), /数组/);

  const am = mapMessagesAnthropic(
    [
      { role: 'user', content: 'u' },
      { role: 'assistant', content: '', toolCalls: [{ callId: 't1', name: 'bash', arguments: { x: 1 } }] },
      { role: 'tool', toolCallId: 't1', content: 'r1' },
      { role: 'tool', toolCallId: 't2', content: 'r2' },
    ],
    's',
  );
  assert.equal(am.system, 's');
  assert.equal(am.messages[2].content.length, 2, '连续 tool_result 应合并到同一条 user 消息');
  assert.equal(am.messages[2].content[1].tool_use_id, 't2');

  assert.throws(() => mapOpenAIResponse({}), /choices/);
  assert.throws(() => mapAnthropicResponse({}), /content/);
  const r = mapOpenAIResponse({
    choices: [{ message: { content: 'x', tool_calls: [{ id: 'i', function: { name: 'bash', arguments: '{bad' } }] }, finish_reason: 'tool_calls' }],
  });
  assert.equal(r.toolCalls[0].callId, 'i');
  assert.deepEqual(r.toolCalls[0].arguments, {});
  assert.equal(r.toolCalls[0].argumentsRaw, '{bad');
  const a = mapAnthropicResponse({ content: [{ type: 'text', text: 't' }, { type: 'tool_use', id: 'u', name: 'bash', input: { a: 1 } }], stop_reason: 'end_turn' });
  assert.equal(a.finishReason, 'tool_calls');
});

test('createScriptedModel：system/messages/tools 记录、callId 归一化、usage、耗尽/错误/取消', async () => {
  const model = createScriptedModel([
    { text: '第一步' },
    { toolCalls: [{ id: 'tc1', name: 'bash', arguments: { command: 'echo 1' } }], usage: { prompt_tokens: 2, completion_tokens: 3 } },
    new Error('脚本里的模型错误'),
    (ctx) => ({ text: `收到 ${ctx.messages.length} 条消息` }),
  ]);
  assert.equal(model.name, 'scripted');
  const r1 = await model.complete({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [bashToolSchema] });
  assert.equal(r1.text, '第一步');
  assert.deepEqual(r1.toolCalls, []);
  assert.deepEqual(r1.usage, { input: 0, output: 0 });
  const r2 = await model.complete({ system: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [bashToolSchema] });
  assert.deepEqual(r2.toolCalls[0], { callId: 'tc1', name: 'bash', arguments: { command: 'echo 1' } });
  assert.deepEqual(r2.usage, { input: 2, output: 3 });
  assert.equal(model.calls.length, 2);
  assert.equal(model.calls[0].system, 'sys');
  assert.deepEqual(model.calls[0].messages, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(model.calls[0].tools, [bashToolSchema]);
  await assert.rejects(() => model.complete({ messages: [] }), /脚本里的模型错误/);
  const r4 = await model.complete({ messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] });
  assert.equal(r4.text, '收到 2 条消息');
  await assert.rejects(() => model.complete({ messages: [] }), /响应队列已耗尽/);
  const ac = new AbortController();
  ac.abort();
  const scripted2 = createScriptedModel([{ text: 'x' }]);
  await assert.rejects(() => scripted2.complete({ messages: [], signal: ac.signal }), (err) => err.name === 'AbortError');
  assert.equal(scripted2.calls.length, 0);

  // 脚本模型也要透传可选 usage 字段（账本端到端断言见 compaction.test.mjs 的 C2 用例）。
  const scripted3 = createScriptedModel([{ text: 'x', usage: { input: 5, output: 2, cacheRead: 3, cacheWrite: 1, reasoning: 4 } }]);
  const r5 = await scripted3.complete({ messages: [] });
  assert.deepEqual(r5.usage, { input: 5, output: 2, cacheRead: 3, cacheWrite: 1, reasoning: 4 });
});

test('bashToolSchema：只要求 command，cwd/timeoutMs 可选，不暴露 expect', () => {
  assert.deepEqual(bashToolSchema.inputSchema.required, ['command']);
  assert.deepEqual(Object.keys(bashToolSchema.inputSchema.properties).sort(), ['command', 'cwd', 'timeoutMs']);
  assert.equal(bashToolSchema.inputSchema.properties.expect, undefined);
  assert.ok(!/必须/.test(bashToolSchema.description));
  assert.ok(!/expect/.test(bashToolSchema.description));
});
