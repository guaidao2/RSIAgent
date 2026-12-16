import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { inspectLedger, acquireWorkspaceLock, canonicalize, openLedger, sha256Tag } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, CLI_PATH, REPO_ROOT, TMP_ROOT } from './helpers.mjs';

const CLI_TEST_HOME = path.join(TMP_ROOT, 'cli-test-home');
fs.mkdirSync(CLI_TEST_HOME, { recursive: true });

function startFakeModel(handler) {
  const requests = [];
  const queue = [];
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          /* ignore */
        }
        const record = { method: req.method, url: req.url, headers: req.headers, body };
        requests.push(record);
        if (handler) {
          try {
            handler(record, res);
          } catch (err) {
            res.writeHead(500).end(String(err));
          }
          return;
        }
        const next = queue.shift();
        if (!next) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('no scripted response');
          return;
        }
        if (next.status && next.status !== 200) {
          res.writeHead(next.status, { 'Content-Type': 'text/plain' });
          res.end(next.body ?? 'error');
          return;
        }
        if (body && body.stream === true) {
          sendJsonAsSse(res, next.json);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(next.json));
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        queue,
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

function openAIToolCall(id, command, expect) {
  return {
    json: {
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command, expect }) } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    },
  };
}
function finalResponse(text) {
  return { json: { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } } };
}

/** 把非流式 JSON 响应转换为对应 provider 的 SSE 成功流（CLI 测试默认流式用）。 */
function sendJsonAsSse(res, json) {
  const isAnthropic = json && (json.type === 'message' || Array.isArray(json.content));
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  if (isAnthropic) {
    const write = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    write({ type: 'message_start', message: { id: 'msg_cli', role: 'assistant', usage: { input_tokens: json.usage?.input_tokens ?? 0, output_tokens: 0 } } });
    let index = 0;
    for (const block of json.content ?? []) {
      if (block.type === 'text') {
        write({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        write({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text ?? '' } });
        write({ type: 'content_block_stop', index });
        index += 1;
      } else if (block.type === 'tool_use') {
        write({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
        write({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) } });
        write({ type: 'content_block_stop', index });
        index += 1;
      }
    }
    write({ type: 'message_delta', delta: { stop_reason: json.stop_reason ?? 'end_turn' }, usage: { output_tokens: json.usage?.output_tokens ?? 0 } });
    write({ type: 'message_stop' });
    res.end();
    return;
  }
  const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const message = json?.choices?.[0]?.message ?? {};
  if (typeof message.content === 'string' && message.content !== '') write({ choices: [{ delta: { content: message.content } }] });
  (message.tool_calls ?? []).forEach((tc, index) => {
    write({
      choices: [
        {
          delta: {
            tool_calls: [
              { index, id: tc.id, type: 'function', function: { name: tc.function?.name, arguments: tc.function?.arguments ?? '{}' } },
            ],
          },
        },
      ],
    });
  });
  write({ choices: [{ delta: {}, finish_reason: json?.choices?.[0]?.finish_reason ?? 'stop' }] });
  if (json?.usage) write({ choices: [], usage: json.usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['RSI_MODEL', 'RSI_MODEL_BASE_URL', 'RSI_MODEL_KEY', 'RSI_CONFIG']) delete env[k];
  // 不读真实用户主目录下的全局配置；单个测试可通过 extra 覆盖 RSI_HOME。
  env.RSI_HOME = CLI_TEST_HOME;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runCli(args, { cwd, env, timeout = 60000 }) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { cwd, encoding: 'utf8', timeout, env });
}

function runCliAsync(args, { cwd, env, timeout = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code, signal, stdout, stderr });
    });
  });
}

function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

test('CLI 基础：help/version/未知命令/用法错误/缺 model/缺 key/空工作区只读命令不创建 .rsi', () => {
  const ws = makeTempDir('cli-basic');
  try {
    const help = runCli(['--help'], { cwd: ws, env: cleanEnv() });
    assert.equal(help.status, 0);
    // 默认帮助是给人类看的简明入口；完整内部命令索引在 `rsi help --all`。
    for (const text of ['rsi setup', 'rsi tui', 'rsi run --goal', 'rsi run --continue', 'rsi status', 'rsi events', 'rsi config', '--workspace', '--config', '--rsi-home', '--help', '--version', 'rsi help --all', 'rsi <命令> -h']) {
      assert.ok(help.stdout.includes(text), `help 应包含 ${text}`);
    }
    for (const internal of ['M1a 工具闭环', 'M1b 文明层', 'rsi tool publish', '--anthropic-version', '--persistence']) {
      assert.ok(!help.stdout.includes(internal), `默认帮助不应包含内部内容 ${internal}`);
    }
    const version = runCli(['--version'], { cwd: ws, env: cleanEnv() });
    assert.equal(version.status, 0);
    assert.equal(version.stdout.trim(), '0.1.1');
    const unknown = runCli(['frobnicate'], { cwd: ws, env: cleanEnv() });
    assert.equal(unknown.status, 2);
    assert.ok(unknown.stderr.includes('未知命令'));

    const noGoal = runCli(['run'], { cwd: ws, env: cleanEnv() });
    assert.equal(noGoal.status, 2);
    assert.ok(noGoal.stderr.includes('--goal'));
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), '用法错误不应创建 .rsi');

    const noConfig = runCli(['run', '--goal', 'x'], { cwd: ws, env: cleanEnv() });
    assert.equal(noConfig.status, 2);
    assert.ok(noConfig.stderr.includes('模型'));
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')));

    const noKey = runCli(['run', '--goal', 'x', '--model', 'm', '--base-url', 'http://127.0.0.1:9/v1'], { cwd: ws, env: cleanEnv() });
    assert.equal(noKey.status, 2);
    assert.ok(noKey.stderr.includes('RSI_MODEL_KEY'));
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), '缺 key 应在写账本前失败');

    const cont = runCli(['run', '--continue', '--model', 'm', '--base-url', 'http://127.0.0.1:9/v1'], { cwd: ws, env: cleanEnv({ RSI_MODEL_KEY: 'k' }) });
    assert.equal(cont.status, 2);
    assert.match(cont.stderr, /没有可继续的会话/);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')));

    const stJson = runCli(['status', '--json'], { cwd: ws, env: cleanEnv() });
    assert.equal(stJson.status, 0);
    const parsed = JSON.parse(stJson.stdout);
    assert.equal(parsed.exists, false);
    assert.equal(parsed.ledger.chainOk, true);
    const stText = runCli(['status'], { cwd: ws, env: cleanEnv() });
    assert.equal(stText.status, 0);
    assert.ok(stText.stdout.includes('尚无账本'));

    const verifyEmpty = runCli(['verify'], { cwd: ws, env: cleanEnv() });
    assert.equal(verifyEmpty.status, 0);
    assert.ok(verifyEmpty.stdout.includes('无账本'));
    const headEmpty = runCli(['ledger', 'head'], { cwd: ws, env: cleanEnv() });
    assert.equal(headEmpty.status, 1);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), '只读命令不得创建 .rsi');

    // provider 层使用官方 SDK 精确锁版本（M0.6）+ Node >=22.20.0 + type=module
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.type, 'module');
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), ['@anthropic-ai/sdk', 'openai']);
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      assert.match(version, /^\d+\.\d+\.\d+$/, `${name} 必须精确锁版本，不能带 ^/~`);
    }
    assert.equal(pkg.dependencies.openai, '7.74.0');
    assert.equal(pkg.dependencies['@anthropic-ai/sdk'], '1.20.0');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'package-lock.json')), '必须保留 package-lock.json');
    assert.match(pkg.engines.node, />=\s*22\.20\.0/);
  } finally {
    removeTempDir(ws);
  }
});

test('CLI 端到端（OpenAI 兼容）：run + verify + ledger head + status + --continue + 配置快照/密钥隔离', async () => {
  const ws = makeTempDir('cli-e2e');
  const server = await startFakeModel();
  try {
    server.queue.push(
      openAIToolCall('cli-call-1', 'echo cli-hello', { statement: '输出 cli-hello', assertions: [{ type: 'stdout_contains', value: 'cli-hello' }] }),
      finalResponse('CLI 第一次完成'),
      finalResponse('CLI 续跑完成'),
    );
    const secret = 'cli-unit-test-key-value';
    const env = cleanEnv({ RSI_MODEL_KEY: secret });
    const baseArgs = ['--model', 'fake-model', '--base-url', `${server.url}/v1`, '--max-turns', '5', '--max-actions', '5'];
    const run1 = await runCliAsync(
      ['run', '--goal', 'CLI 端到端目标', '--hint', '小心操作', '--kind', 'constraint', '--persistence', 'workspace', '--workspace', ws, ...baseArgs],
      { cwd: path.dirname(ws), env },
    );
    assert.equal(run1.status, 0, `run1 失败：\nstdout=${run1.stdout}\nstderr=${run1.stderr}`);
    assert.ok(run1.stdout.includes('status=idle'));
    assert.ok(run1.stdout.includes('预期判定: met'));
    assert.ok(run1.stdout.includes('CLI 第一次完成'));

    assert.equal(server.requests.length, 2);
    const req1 = server.requests[0];
    assert.equal(req1.url, '/v1/chat/completions');
    assert.equal(req1.headers.authorization, `Bearer ${secret}`);
    assert.equal(req1.body.model, 'fake-model');
    assert.equal(req1.body.tools[0].function.name, 'bash');
    assert.equal(req1.body.messages[0].role, 'system');
    assert.ok(req1.body.messages[0].content.includes('CLI 端到端目标'));
    assert.ok(req1.body.messages[0].content.includes('小心操作'));
    const toolMsg = server.requests[1].body.messages.at(-1);
    assert.equal(toolMsg.role, 'tool');
    assert.equal(toolMsg.tool_call_id, 'cli-call-1');
    assert.ok(toolMsg.content.includes('verdict: met'));

    const info1 = inspectLedger({ dir: path.join(ws, '.rsi') });
    assert.equal(info1.errors.length, 0);
    const types = info1.events.map((e) => e.type);
    for (const t of ['session.started', 'human.hint', 'run.started', 'turn.started', 'model.response', 'action.registered', 'action.started', 'evidence.recorded', 'action.executed', 'expectation.evaluated', 'run.ended']) {
      assert.ok(types.includes(t), `缺少事件 ${t}`);
    }
    const sessionStart = info1.events.find((e) => e.type === 'session.started');
    assert.equal(sessionStart.data.goal, 'CLI 端到端目标');
    assert.deepEqual(sessionStart.actor, { kind: 'human', id: 'cli' });
    const hint = info1.events.find((e) => e.type === 'human.hint');
    assert.equal(hint.data.kind, 'constraint');
    assert.equal(hint.data.persistence, 'workspace');
    assert.equal(hint.data.channel, 'cli');
    assert.equal(hint.data.verified, true);
    const runStart1 = info1.events.find((e) => e.type === 'run.started');
    assert.equal(runStart1.data.model, 'fake-model');
    assert.equal(runStart1.data.goal, 'CLI 端到端目标');
    assert.deepEqual(runStart1.data.budget, { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 7200000, maxTokens: null });
    assert.equal(runStart1.data.resumed, false);
    assert.match(runStart1.data.configSha, /^sha256:[0-9a-f]{64}$/);
    const eval1 = info1.events.find((e) => e.type === 'expectation.evaluated');
    assert.equal(eval1.data.verdict, 'met');
    assert.equal(info1.events.find((e) => e.type === 'action.executed').data.preview.invalidUtf8, 0);

    // 配置快照：存在、与 configSha 一致、不含密钥值
    const snapPath = path.join(ws, '.rsi', 'config.effective.json');
    const snapRaw = fs.readFileSync(snapPath, 'utf8');
    const snap = JSON.parse(snapRaw);
    assert.equal(runStart1.data.configSha, sha256Tag(canonicalize(snap)));
    assert.ok(!snapRaw.includes(secret));
    assert.ok(!JSON.stringify(info1.events).includes(secret), '账本不得包含密钥值');

    // verify / ledger head
    const verify = runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /校验通过/);
    const head = runCli(['ledger', 'head', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(head.status, 0);
    const headJson = JSON.parse(head.stdout);
    assert.deepEqual(headJson.head, info1.events.at(-1) && { seq: info1.events.at(-1).seq, id: info1.events.at(-1).id, hash: info1.events.at(-1).hash });
    assert.match(headJson.ledgerId, /^led-[0-9a-f]{8}$/);

    // --continue：沿用 goal 与 workspace 约束，previousRunId/resumed，不新建 session
    const run2 = await runCliAsync(['run', '--continue', '--workspace', ws, ...baseArgs], { cwd: path.dirname(ws), env });
    assert.equal(run2.status, 0, `run2 失败：\nstdout=${run2.stdout}\nstderr=${run2.stderr}`);
    assert.ok(run2.stdout.includes('CLI 续跑完成'));
    info1.events.length; // no-op
    const info2 = inspectLedger({ dir: path.join(ws, '.rsi') });
    assert.equal(info2.events.filter((e) => e.type === 'session.started').length, 1);
    const starts = info2.events.filter((e) => e.type === 'run.started');
    assert.equal(starts.length, 2);
    assert.equal(starts[1].data.goal, 'CLI 端到端目标');
    assert.equal(starts[1].sessionId, sessionStart.sessionId);
    assert.equal(starts[1].data.previousRunId, runStart1.runId);
    assert.equal(starts[1].data.resumed, true);
    assert.equal(info2.events.filter((e) => e.type === 'human.hint').length, 1, '续跑不重复写旧 hint');
    assert.ok(server.requests[2].body.messages[0].content.includes('CLI 端到端目标'));
    assert.ok(server.requests[2].body.messages[0].content.includes('小心操作'));

    const st = runCli(['status', '--workspace', ws, '--json'], { cwd: path.dirname(ws), env });
    assert.equal(st.status, 0);
    const payload = JSON.parse(st.stdout);
    assert.equal(payload.workspace, ws);
    assert.equal(payload.latestSession.goal, 'CLI 端到端目标');
    assert.equal(payload.lastRun.status, 'idle');
    assert.equal(payload.lastRun.runId, starts[1].runId);
    assert.equal(payload.recentActions.length, 1);
    assert.equal(payload.recentActions[0].verdict, 'met');
    assert.deepEqual(payload.unknownActions, []);
    assert.equal(payload.ledger.chainOk, true);
    assert.equal(payload.ledger.tailDroppedBytes, 0);

    // 删除派生快照后结论不变
    fs.unlinkSync(snapPath);
    const verify2 = runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(verify2.status, 0);
    const st2 = runCli(['status', '--workspace', ws, '--json'], { cwd: path.dirname(ws), env });
    assert.equal(st2.status, 0);
    assert.equal(JSON.parse(st2.stdout).lastRun.runId, starts[1].runId);
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('配置合并：内置默认 < RSI_HOME/config.json < --config < flags；快照不含未知字段/密钥', async () => {
  const ws = makeTempDir('cli-config');
  const home = path.join(ws, 'rsi-home');
  fs.mkdirSync(home, { recursive: true });
  const server = await startFakeModel();
  try {
    server.queue.push(finalResponse('配置测试完成'));
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ model: { provider: 'openai-compatible', model: 'global-model', baseUrl: server.url, apiKeyEnv: 'GLOBAL_KEY' }, budget: { maxTurns: 9 } }),
      'utf8',
    );
    const cfgFile = path.join(ws, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ model: { model: 'file-model', apiKey: 'secret-should-not-be-in-snapshot' }, budget: { maxTurns: 5 } }),
      'utf8',
    );
    const env = cleanEnv({ RSI_HOME: home, GLOBAL_KEY: 'global-key-value', RSI_CONFIG: cfgFile });
    const r = await runCliAsync(['run', '--goal', '配置合并', '--workspace', ws, '--model', 'flag-model', '--max-turns', '2'], { cwd: path.dirname(ws), env });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].body.model, 'flag-model');
    assert.equal(server.requests[0].headers.authorization, 'Bearer global-key-value');
    const events = eventsOf(ws);
    const start = events.find((e) => e.type === 'run.started');
    assert.equal(start.data.model, 'flag-model');
    assert.deepEqual(start.data.budget, { mode: 'limited', maxTurns: 2, maxActions: 100, wallClockMs: 7200000, maxTokens: null });
    const snapRaw = fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8');
    const snap = JSON.parse(snapRaw);
    assert.equal(snap.model.model, 'flag-model');
    assert.equal(snap.model.provider, 'openai-compatible');
    assert.equal(snap.model.apiKeyEnv, 'GLOBAL_KEY');
    assert.equal(snap.model.apiKey, undefined, '未知/密钥字段不得进入快照');
    assert.ok(!snapRaw.includes('secret-should-not-be-in-snapshot'));
    assert.ok(!JSON.stringify(events).includes('secret-should-not-be-in-snapshot'));
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('CLI 锁：已有活锁 → 退出码 3，且不创建账本', async () => {
  const ws = makeTempDir('cli-lock');
  let lock;
  try {
    lock = acquireWorkspaceLock(ws);
    const r = runCli(['run', '--goal', '锁测试', '--workspace', ws, '--model', 'm', '--base-url', 'http://127.0.0.1:9/v1'], {
      cwd: path.dirname(ws),
      env: cleanEnv({ RSI_MODEL_KEY: 'k' }),
    });
    assert.equal(r.status, 3, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stderr, /占用|锁/);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl')), '取锁失败不得创建账本');
  } finally {
    try {
      lock?.release();
    } catch {
      /* ignore */
    }
    removeTempDir(ws);
  }
});

test('CLI run：模型接口 500 → 退出码 1，model.call.failed + run.ended failed，不泄露密钥、不重试、账本可校验', async () => {
  const ws = makeTempDir('cli-fail');
  const server = await startFakeModel();
  const secret = 'cli-fail-secret-value';
  try {
    server.queue.push({ status: 500, body: `fake model exploded ${secret}` });
    const env = cleanEnv({ RSI_MODEL_KEY: secret });
    const r = await runCliAsync(
      ['run', '--goal', '失败目标', '--workspace', ws, '--model', 'fake-model', '--base-url', `${server.url}/v1`, '--model-retry-max-attempts', '0'],
      { cwd: path.dirname(ws), env },
    );
    assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(r.stdout.includes('status=failed'));
    assert.ok(r.stdout.includes('HTTP 500'));
    assert.ok(!r.stdout.includes(secret));
    assert.ok(!r.stderr.includes(secret));
    assert.equal(server.requests.length, 1, '--model-retry-max-attempts 0 时不重试');
    const info = inspectLedger({ dir: path.join(ws, '.rsi') });
    assert.equal(info.errors.length, 0);
    const failed = info.events.find((e) => e.type === 'model.call.failed');
    assert.ok(failed);
    assert.equal(failed.data.errorKind, 'http');
    assert.equal(failed.data.httpStatus, 500);
    assert.equal(failed.data.retryable, true);
    assert.ok(!JSON.stringify(info.events).includes(secret));
    assert.equal(info.events.find((e) => e.type === 'run.ended').data.status, 'failed');
    const verify = runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(verify.status, 0);
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('CLI Anthropic provider 端到端：x-api-key/anthropic-version/system/input_schema/tool_result 往返', async () => {
  const ws = makeTempDir('cli-anthropic');
  const requests = [];
  const server = await startFakeModel((record, res) => {
    requests.push(record);
    if (requests.length === 1) {
      sendJsonAsSse(res, {
        type: 'message',
        content: [{ type: 'tool_use', id: 'toolu_cli_1', name: 'bash', input: { command: 'echo anthro-cli', expect: { statement: '输出 anthro-cli', assertions: [{ type: 'stdout_contains', value: 'anthro-cli' }] } } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    } else {
      sendJsonAsSse(res, { type: 'message', content: [{ type: 'text', text: 'Anthropic CLI 完成' }], stop_reason: 'end_turn', usage: { input_tokens: 8, output_tokens: 3 } });
    }
  });
  try {
    const key = 'anthropic-cli-test-key';
    const env = cleanEnv({ ANTHRO_KEY: key });
    const r = await runCliAsync(
      [
        'run',
        '--goal',
        'Anthropic 端到端',
        '--workspace',
        ws,
        '--provider',
        'anthropic',
        '--model',
        'claude-test',
        '--base-url',
        server.url,
        '--api-key-env',
        'ANTHRO_KEY',
      ],
      { cwd: path.dirname(ws), env },
    );
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(r.stdout.includes('status=idle'));
    assert.ok(r.stdout.includes('Anthropic CLI 完成'));
    assert.equal(requests.length, 2);
    for (const req of requests) {
      assert.equal(req.url, '/v1/messages');
      assert.equal(req.headers['x-api-key'], key);
      assert.equal(req.headers['anthropic-version'], '2023-06-01');
      assert.equal(req.body.system !== undefined, true);
      assert.ok(req.body.system.includes('Anthropic 端到端'));
      assert.equal(req.body.tools[0].name, 'bash');
      assert.equal(req.body.tools[0].input_schema.type, 'object');
    }
    const second = requests[1].body;
    const userBlocks = second.messages.at(-1).content;
    assert.equal(second.messages.at(-1).role, 'user');
    assert.equal(userBlocks[0].type, 'tool_result');
    assert.equal(userBlocks[0].tool_use_id, 'toolu_cli_1');
    assert.ok(userBlocks[0].content.includes('verdict: met'));
    const events = eventsOf(ws);
    assert.equal(events.find((e) => e.type === 'run.started').data.model, 'claude-test');
    assert.equal(events.find((e) => e.type === 'expectation.evaluated').data.verdict, 'met');
    assert.ok(!JSON.stringify(events).includes(key));
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('M1：model.anthropicVersion 经配置文件与 --anthropic-version 传到请求头', async () => {
  const requests = [];
  const server = await startFakeModel((record, res) => {
    requests.push(record);
    sendJsonAsSse(res, { content: [{ type: 'text', text: 'Anthropic 版本测试完成' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 1 } });
  });
  const wsConfig = makeTempDir('cli-anthropic-version-config');
  const wsFlag = makeTempDir('cli-anthropic-version-flag');
  try {
    const cfgFile = path.join(wsConfig, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ model: { provider: 'anthropic', model: 'claude-test', baseUrl: server.url, apiKeyEnv: 'ANTHRO_KEY', anthropicVersion: '2024-01-01' } }),
      'utf8',
    );
    const env = cleanEnv({ ANTHRO_KEY: 'kh' });
    const r1 = await runCliAsync(
      ['run', '--goal', '配置文件版本', '--workspace', wsConfig, '--config', cfgFile],
      { cwd: path.dirname(wsConfig), env },
    );
    assert.equal(r1.status, 0, `stdout=${r1.stdout}\nstderr=${r1.stderr}`);
    assert.ok(r1.stdout.includes('Anthropic 版本测试完成'));
    assert.equal(requests[0].headers['anthropic-version'], '2024-01-01');
    assert.equal(requests[0].headers['x-api-key'], 'kh');

    const r2 = await runCliAsync(
      [
        'run',
        '--goal',
        'flag 版本',
        '--workspace',
        wsFlag,
        '--provider',
        'anthropic',
        '--model',
        'claude-test',
        '--base-url',
        server.url,
        '--api-key-env',
        'ANTHRO_KEY',
        '--anthropic-version',
        '2025-02-02',
      ],
      { cwd: path.dirname(wsFlag), env },
    );
    assert.equal(r2.status, 0, `stdout=${r2.stdout}\nstderr=${r2.stderr}`);
    assert.equal(requests[1].headers['anthropic-version'], '2025-02-02');
    const snap = JSON.parse(fs.readFileSync(path.join(wsConfig, '.rsi', 'config.effective.json'), 'utf8'));
    assert.equal(snap.model.anthropicVersion, '2024-01-01');
  } finally {
    await server.close();
    removeTempDir(wsConfig);
    removeTempDir(wsFlag);
  }
});

test('C4：CLI 端到端能力元数据进配置快照（gpt-4o / 未知模型 / 显式覆盖）', async () => {
  const server = await startFakeModel();
  const wsGpt = makeTempDir('cli-cap-gpt');
  const wsUnknown = makeTempDir('cli-cap-unknown');
  const wsOverride = makeTempDir('cli-cap-override');
  const wsFlag = makeTempDir('cli-cap-flag');
  try {
    server.queue.push(finalResponse('gpt-4o 完成'), finalResponse('未知模型完成'), finalResponse('覆盖完成'), finalResponse('flag 覆盖完成'));
    const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
    const run = async (ws, extraArgs) => {
      const r = await runCliAsync(
        ['run', '--goal', '能力元数据', '--workspace', ws, '--base-url', `${server.url}/v1`, '--max-turns', '2', ...extraArgs],
        { cwd: path.dirname(ws), env },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      return JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8'));
    };
    const gptSnap = await run(wsGpt, ['--model', 'gpt-4o']);
    assert.equal(gptSnap.model.contextWindow, 128000);
    assert.equal(gptSnap.model.maxTokens, 16384);
    assert.equal(gptSnap.model.maxOutputTokens, 16384, '已知模型能力推断 maxOutputTokens');
    assert.equal(gptSnap.model.capability, 'known');
    assert.equal(gptSnap.model.source.contextWindow, 'capability');
    const gptStart = eventsOf(wsGpt).find((e) => e.type === 'run.started');
    assert.equal(gptStart.data.contextWindow, 128000, 'run.started 记录生效 contextWindow');
    assert.equal(gptStart.data.maxOutputTokens, 16384, 'run.started 记录生效 maxOutputTokens');
    assert.equal(gptStart.data.modelConfig.source.contextWindow, 'capability');
    const unknownSnap = await run(wsUnknown, ['--model', 'mystery-model']);
    assert.equal(unknownSnap.model.contextWindow, 1_000_000);
    assert.equal(unknownSnap.model.maxOutputTokens, 64000);
    assert.equal(unknownSnap.model.maxTokens, null);
    assert.equal(unknownSnap.model.capability, 'unknown');
    assert.equal(unknownSnap.model.source.contextWindow, 'default');
    assert.equal(unknownSnap.model.source.maxOutputTokens, 'default');
    assert.ok(unknownSnap.model.warnings.some((w) => w.code === 'capability_unknown'));
    const unknownStart = eventsOf(wsUnknown).find((e) => e.type === 'run.started');
    assert.equal(unknownStart.data.contextWindow, 1_000_000);
    assert.equal(unknownStart.data.maxOutputTokens, 64000);
    assert.equal(unknownStart.data.modelConfig.capability, 'unknown');
    assert.ok(unknownStart.data.modelConfig.warnings.some((w) => w.code === 'capability_unknown'));
    const cfgFile = path.join(wsOverride, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ model: { contextWindow: 5000, maxTokens: 512, maxOutputTokens: 1024 } }), 'utf8');
    const overrideSnap = await run(wsOverride, ['--model', 'gpt-4o', '--config', cfgFile]);
    assert.equal(overrideSnap.model.contextWindow, 5000, '显式 contextWindow 覆盖能力元数据');
    assert.equal(overrideSnap.model.maxTokens, 512, '显式 maxTokens 覆盖能力元数据');
    assert.equal(overrideSnap.model.source.contextWindow, 'config');
    assert.equal(overrideSnap.model.source.maxTokens, 'config');
    assert.ok(overrideSnap.model.warnings.some((w) => w.code === 'context_window_below_capability'));
    const flagSnap = await run(wsFlag, ['--model', 'gpt-4o', '--context-window', '200000']);
    assert.equal(flagSnap.model.contextWindow, 200000, '配置保留用户原值');
    assert.equal(flagSnap.model.effectiveContextWindow, 128000, '超过已知能力时生效值被夹取');
    assert.equal(flagSnap.model.source.contextWindow, 'cli', 'CLI flag 覆盖的来源标为 cli');
    assert.equal(flagSnap.model.maxOutputTokens, 16384, '未显式覆盖的 maxOutputTokens 仍取能力推断');
    assert.ok(flagSnap.model.warnings.some((w) => w.code === 'context_window_clamped'));
    assert.equal(server.requests.length, 4);
  } finally {
    await server.close();
    removeTempDir(wsGpt);
    removeTempDir(wsUnknown);
    removeTempDir(wsOverride);
    removeTempDir(wsFlag);
  }
});

test('CLI verify 中间篡改 → 退出码 1；--workspace 跨目录可用', async () => {
  const ws = makeTempDir('cli-verify');
  const server = await startFakeModel();
  try {
    server.queue.push(finalResponse('ok'));
    const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
    const r = await runCliAsync(['run', '--goal', '校验', '--workspace', ws, '--model', 'm', '--base-url', `${server.url}/v1`], { cwd: path.dirname(ws), env });
    assert.equal(r.status, 0);
    const file = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const ev = JSON.parse(lines[0]);
    ev.data.createdAt = '2020-01-01T00:00:00.000Z';
    lines[0] = JSON.stringify(ev);
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    const verify = runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(verify.status, 1);
    assert.match(verify.stderr, /校验失败/);
    const status = runCli(['status', '--workspace', ws, '--json'], { cwd: path.dirname(ws), env });
    assert.equal(status.status, 1);
    assert.equal(JSON.parse(status.stdout).ledger.chainOk, false);
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('CLI 尾修复：verify 对未修复半行退出 1；下一次 run 启动截尾并写 ledger.repaired，verify --full 通过', async () => {
  const ws = makeTempDir('cli-repair');
  const server = await startFakeModel();
  try {
    server.queue.push(finalResponse('第一次'), finalResponse('修复后续跑'));
    const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
    const first = await runCliAsync(['run', '--goal', '尾修复', '--workspace', ws, '--model', 'm', '--base-url', `${server.url}/v1`], { cwd: path.dirname(ws), env });
    assert.equal(first.status, 0);
    const file = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
    const partial = '{"v":1,"seq":999,"type":"action.regis';
    fs.appendFileSync(file, partial);

    const badVerify = runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(badVerify.status, 1);
    assert.match(badVerify.stderr, /残行/);
    const st = runCli(['status', '--workspace', ws, '--json'], { cwd: path.dirname(ws), env });
    assert.equal(st.status, 0);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.ledger.chainOk, false);
    assert.equal(stJson.ledger.tailDroppedBytes, Buffer.byteLength(partial));

    const repairRun = await runCliAsync(['run', '--continue', '--workspace', ws, '--model', 'm', '--base-url', `${server.url}/v1`], { cwd: path.dirname(ws), env });
    assert.equal(repairRun.status, 0, `stdout=${repairRun.stdout}\nstderr=${repairRun.stderr}`);
    const repaired = eventsOf(ws).filter((e) => e.type === 'ledger.repaired');
    assert.equal(repaired.length, 1);
    assert.equal(repaired[0].data.droppedBytes, Buffer.byteLength(partial));
    assert.equal(repaired[0].data.reason, 'truncated-tail');
    const goodVerify = runCli(['verify', '--workspace', ws, '--full'], { cwd: path.dirname(ws), env });
    assert.equal(goodVerify.status, 0, goodVerify.stderr);
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('跨进程延续（验收 6）：A 完成含 unknown 动作 + CLI constraint，B 空上下文续跑读回 goal/约束/unknown 且不重跑', async () => {
  const ws = makeTempDir('cli-cross');
  const server = await startFakeModel();
  try {
    // 先制造一个“崩溃后未闭合”的动作（模拟进程 A 被杀在 registered 之后）。
    const dir = path.join(ws, '.rsi');
    const l = await openLedger({ dir, workspace: ws });
    const actor = { kind: 'kernel', id: 'main' };
    const sid = 'ses-cross-unknown';
    const rid = 'run-cross-unknown';
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '跨进程目标', createdBy: 'human', channel: 'cli' }, sessionId: sid, runId: null });
    l.append({ type: 'run.started', actor, sessionId: sid, runId: rid, data: { goal: '跨进程目标', parentRunId: null, previousRunId: null, resumed: false, workspace: ws.replace(/\\/g, '/'), workspaceId: l.workspaceId, platform: process.platform, nodeVersion: process.version, bashPath: 'bash', configSha: 'sha256:' + '1'.repeat(64), promptSetSha: 'sha256:' + '2'.repeat(64), model: 'test-model', budget: { maxTurns: 10, maxActions: 10, wallClockMs: 60000 }, activeModes: [] } });
    l.append({ type: 'turn.started', actor, sessionId: sid, runId: rid, data: { turn: 1, model: 'test-model', approxInputTokens: 1 } });
    l.append({ type: 'model.response', actor, sessionId: sid, runId: rid, data: { turn: 1, finishReason: 'tool_calls', text: '', toolCalls: [{ callIndex: 0, callId: 'old-call', name: 'bash', arguments: { command: 'echo should-not-rerun', expect: { statement: 'x' } } }], usage: { input: 1, output: 1 } } });
    l.append({ type: 'action.registered', actor, sessionId: sid, runId: rid, data: { actionId: 'act-cross-old', turn: 1, callIndex: 0, callId: 'old-call', tool: 'bash', args: { command: 'echo should-not-rerun', expect: { statement: 'x' }, cwd: null, timeoutMs: 120000 }, cwd: ws.replace(/\\/g, '/'), timeoutMs: 120000, envDigest: 'sha256:' + '3'.repeat(64) } });
    l.close();

    server.queue.push(finalResponse('A 进程完成'), finalResponse('B 进程完成'));
    const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
    const base = ['--continue', '--workspace', ws, '--model', 'fake-model', '--base-url', `${server.url}/v1`, '--max-turns', '3', '--max-actions', '3'];
    const a = await runCliAsync(['run', '--hint', '只允许读工作区', '--kind', 'constraint', '--persistence', 'workspace', ...base], { cwd: path.dirname(ws), env });
    assert.equal(a.status, 0, `A 失败：\nstdout=${a.stdout}\nstderr=${a.stderr}`);
    assert.ok(a.stdout.includes('A 进程完成'));
    const infoA = inspectLedger({ dir });
    const oldExec = infoA.events.filter((e) => e.type === 'action.executed' && e.data.actionId === 'act-cross-old');
    assert.equal(oldExec.length, 1);
    assert.equal(oldExec[0].data.outcome, 'unknown');
    const aStart = infoA.events.filter((e) => e.type === 'run.started').at(-1);
    assert.equal(aStart.data.previousRunId, rid);
    assert.equal(aStart.data.resumed, true);
    assert.equal(aStart.data.goal, '跨进程目标');
    assert.equal(infoA.events.filter((e) => e.type === 'human.hint').length, 1);

    const b = await runCliAsync(['run', ...base], { cwd: path.dirname(ws), env });
    assert.equal(b.status, 0, `B 失败：\nstdout=${b.stdout}\nstderr=${b.stderr}`);
    assert.ok(b.stdout.includes('B 进程完成'));
    assert.equal(server.requests.length, 2, 'A 恢复不应重跑旧动作；总共两次模型调用');
    const bSystem = server.requests[1].body.messages[0].content;
    assert.ok(bSystem.includes('跨进程目标'));
    assert.ok(bSystem.includes('只允许读工作区'));
    assert.ok(bSystem.includes('act-cross-old'));
    assert.ok(bSystem.includes('结果未知'));
    // B 不重跑 A 的动作：旧命令只有一条 registered
    const infoB = inspectLedger({ dir });
    assert.equal(infoB.events.filter((e) => e.type === 'action.registered' && e.data.args?.command === 'echo should-not-rerun').length, 1);
    assert.equal(infoB.events.filter((e) => e.type === 'action.executed' && e.data.actionId === 'act-cross-old').length, 1);
    const bStart = infoB.events.filter((e) => e.type === 'run.started').at(-1);
    assert.equal(bStart.data.previousRunId, aStart.runId);
    assert.equal(bStart.data.resumed, true);
    const st = runCli(['status', '--workspace', ws, '--json'], { cwd: path.dirname(ws), env });
    assert.equal(st.status, 0);
    const payload = JSON.parse(st.stdout);
    assert.equal(payload.latestSession.goal, '跨进程目标');
    assert.deepEqual(payload.hints.map((h) => [h.kind, h.persistence]), [['constraint', 'workspace']]);
    assert.ok(payload.unknownActions.some((a2) => a2.actionId === 'act-cross-old'));
    const verify = runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env });
    assert.equal(verify.status, 0);
    // 删除可选派生缓存后结论不变（M0 无 views；删除配置快照）
    fs.unlinkSync(path.join(dir, 'config.effective.json'));
    assert.equal(runCli(['verify', '--workspace', ws], { cwd: path.dirname(ws), env }).status, 0);
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('M1g CLI：模型 500 重试成功 + status.retry；--budget-mode unlimited 落盘并显示 ∞', async () => {
  const ws = makeTempDir('cli-retry-status');
  const ws2 = makeTempDir('cli-budget');
  const server = await startFakeModel();
  try {
    server.queue.push({ status: 500, body: 'temporary boom' }, finalResponse('重试后完成'));
    server.queue.push(finalResponse('无限预算完成'));
    const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
    const cfgFile = path.join(ws, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify({ model: { retry: { maxAttempts: 1, maxTotalAttempts: 4, baseDelayMs: 1, maxDelayMs: 2, jitter: 'none', totalWaitMs: 100 } } }),
      'utf8',
    );
    const r = await runCliAsync(
      ['run', '--goal', '重试', '--workspace', ws, '--model', 'fake-model', '--base-url', `${server.url}/v1`, '--config', cfgFile, '--max-turns', '2'],
      { cwd: path.dirname(ws), env },
    );
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(r.stdout.includes('重试后完成'));
    const status = runCli(['status', '--workspace', ws, '--json'], { cwd: path.dirname(ws), env });
    assert.equal(status.status, 0, status.stderr);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.lastRun.status, 'idle');
    assert.equal(payload.lastRun.retry.attempts, 1);
    assert.equal(payload.lastRun.retry.retries, 1);
    assert.equal(payload.lastRun.retry.state, 'recovered');
    assert.equal(payload.lastRun.retry.lastFailure.errorKind, 'http');
    assert.equal(payload.retry.state, 'recovered');
    const r2 = await runCliAsync(
      ['run', '--goal', '无限', '--workspace', ws2, '--model', 'fake-model', '--base-url', `${server.url}/v1`, '--budget-mode', 'unlimited'],
      { cwd: path.dirname(ws2), env },
    );
    assert.equal(r2.status, 0, `stdout=${r2.stdout}\nstderr=${r2.stderr}`);
    const started = eventsOf(ws2).filter((e) => e.type === 'run.started').at(-1);
    assert.equal(started.data.budget.mode, 'unlimited');
    const statusText = runCli(['status', '--workspace', ws2], { cwd: path.dirname(ws2), env });
    assert.equal(statusText.status, 0, statusText.stderr);
    assert.ok(statusText.stdout.includes('mode=unlimited'));
    assert.ok(statusText.stdout.includes('∞'));
  } finally {
    await server.close();
    removeTempDir(ws);
    removeTempDir(ws2);
  }
});

test('M4 CLI --continue：继承上一 run 的 unlimited 与 carried；显式预算覆盖重置 carried', async () => {
  const ws = makeTempDir('cli-budget-inherit');
  const server = await startFakeModel();
  try {
    server.queue.push(finalResponse('无限第一轮'), finalResponse('继承第二轮'), finalResponse('显式第三轮'));
    const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
    const run = async (extra) => {
      const r = await runCliAsync(
        ['run', '--workspace', ws, '--model', 'fake-model', '--base-url', `${server.url}/v1`, ...extra],
        { cwd: path.dirname(ws), env },
      );
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      return eventsOf(ws).filter((e) => e.type === 'run.started').at(-1);
    };
    const s1 = await run(['--goal', '继承链', '--budget-mode', 'unlimited', '--max-turns', '3', '--max-actions', '5']);
    assert.equal(s1.data.budget.mode, 'unlimited');
    assert.equal(s1.data.budget.maxTurns, 3);
    const s2 = await run(['--continue']);
    assert.equal(s2.data.budget.mode, 'unlimited', '续跑继承 unlimited');
    assert.equal(s2.data.budget.maxTurns, 3, '续跑继承 limits');
    assert.equal(s2.data.budget.maxActions, 5);
    assert.equal(s2.data.budget.carried.turns, 1, '续跑继承 turns');
    assert.ok(s2.data.budget.carried.tokens >= 2, '续跑继承 token 用量');
    assert.ok(Number.isFinite(s2.data.budget.carried.wallClockMs));
    const s3 = await run(['--continue', '--budget-mode', 'limited', '--max-turns', '5']);
    assert.equal(s3.data.budget.mode, 'limited');
    assert.equal(s3.data.budget.maxTurns, 5);
    assert.deepEqual(s3.data.budget.carried, { turns: 0, actions: 0, wallClockMs: 0, tokens: 0 }, '显式预算覆盖重置 carried');
  } finally {
    await server.close();
    removeTempDir(ws);
  }
});

test('M6 POSIX 信号：SIGTERM/SIGHUP 第一信号优雅取消并写 run.ended cancelled', { skip: process.platform === 'win32' }, async () => {
  for (const sig of ['SIGTERM', 'SIGHUP']) {
    const ws = makeTempDir(`cli-signal-${sig}`);
    let markSeen;
    const seen = new Promise((resolve) => {
      markSeen = resolve;
    });
    const server = await startFakeModel((record, res) => {
      markSeen();
      void res; // 保持连接不响应，等待信号取消
    });
    try {
      const env = cleanEnv({ RSI_MODEL_KEY: 'k' });
      const child = spawn(
        process.execPath,
        [
          CLI_PATH,
          'run',
          '--goal',
          `signal-${sig}`,
          '--workspace',
          ws,
          '--model',
          'fake-model',
          '--base-url',
          `${server.url}/v1`,
          '--model-connect-timeout-ms',
          '100000',
          '--model-idle-timeout-ms',
          '100000',
        ],
        { cwd: path.dirname(ws), env, windowsHide: true },
      );
      let stderr = '';
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      let exited = false;
      const exitPromise = new Promise((resolve) => {
        child.on('exit', (code) => {
          exited = true;
          resolve(code);
        });
      });
      await Promise.race([
        seen,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error(`等待请求超时：${sig}`)), 20000);
          exitPromise.then((code) => {
            clearTimeout(timer);
            if (!exited) reject(new Error('unreachable'));
            reject(new Error(`进程提前退出 code=${code} stderr=${stderr}`));
          });
        }),
      ]);
      child.kill(sig);
      const code = await exitPromise;
      assert.equal(code, 1, `${sig} 优雅取消退出码应为 1；stderr=${stderr}`);
      const events = eventsOf(ws);
      assert.equal(events.filter((e) => e.type === 'run.ended').at(-1)?.data?.status, 'cancelled', `${sig}: run.ended cancelled`);
      assert.equal(events.filter((e) => e.type === 'model.response').length, 0, `${sig}: 取消不提交 model.response`);
    } finally {
      await server.close();
      removeTempDir(ws);
    }
  }
});
