import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { loadConfigLayers, validateConfigObject, readConfigFile, applyConfigPatch, maskConfig, ConfigError } from '../src/kernel/config.mjs';
import { probeConfig, DEFAULT_TIMEOUT_MS } from '../src/providers/probe.mjs';
import { readSecret, runSetupInteractive } from '../src/cli/setup.mjs';
import {
  makeTempDir,
  removeTempDir,
  runCli,
  runCliAsync,
  cleanEnv,
  startServer,
  sendJsonAsSse,
  finalOpenAI,
  writeHomeConfig,
} from './m1e-helpers.mjs';

const baseModel = (serverUrl, extra = {}) => ({ provider: 'openai-compatible', baseUrl: `${serverUrl}/v1`, model: 'gpt-4o', ...extra });

test('配置层默认值/优先级/来源：home < --config < env 兜底 < flags；显式 1M/64k 与 secret 解析', async () => {
  const root = makeTempDir('m1e-cfg-prec');
  try {
    const home = path.join(root, 'home');
    writeHomeConfig(home, { model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'home-model', apiKeyEnv: 'HOME_KEY' }, budget: { maxTurns: 9 } });
    const explicit = path.join(root, 'explicit.json');
    fs.writeFileSync(explicit, JSON.stringify({ model: { model: 'file-model', apiKey: 'inline-secret' }, budget: { maxTurns: 5 } }), 'utf8');
    const res = await loadConfigLayers({
      cwd: root,
      rsiHome: home,
      configPath: explicit,
      flags: { model: 'flag-model', maxTurns: 2, contextWindow: 123456, maxOutputTokens: 4321 },
      env: { HOME_KEY: 'env-home-key', RSI_MODEL_BASE_URL: '' },
    });
    assert.equal(res.config.model.model, 'flag-model');
    assert.equal(res.config.model.baseUrl, 'http://127.0.0.1:9/v1');
    assert.equal(res.config.budget.maxTurns, 2);
    assert.equal(res.config.model.contextWindow, 123456);
    assert.equal(res.config.model.maxOutputTokens, 4321);
    assert.equal(res.secret.mode, 'env', '环境变量优先于内联密钥');
    assert.equal(res.secret.apiKey, 'env-home-key');
    assert.equal(res.secret.found, true);
    assert.equal(res.config.model.credentialMode, 'env');
    assert.equal(res.sources['model.model'], 'cli');
    assert.equal(res.sources['model.baseUrl'], 'config');
    assert.equal(res.sources['model.contextWindow'], 'cli');
    assert.equal(res.sources['budget.maxTurns'], 'cli');
    assert.equal(res.sources['bash.timeoutMs'], 'default');
    assert.deepEqual(res.missing, []);
    // 不显式配置时默认 contextWindow/maxOutputTokens 保留内置 1M/64k（能力推断若已知模型会覆盖）
    const res2 = await loadConfigLayers({ cwd: root, rsiHome: path.join(root, 'empty'), env: { RSI_MODEL: 'mystery-model', RSI_MODEL_BASE_URL: 'http://127.0.0.1:9/v1', RSI_MODEL_KEY: 'k' }, flags: {} });
    assert.equal(res2.config.model.contextWindow, 1_000_000);
    assert.equal(res2.config.model.maxOutputTokens, 64_000);
    assert.equal(res2.sources['model.model'], 'env');
    assert.equal(res2.secret.mode, 'env');
    // 内联密钥（无 env）回退
    const res3 = await loadConfigLayers({ cwd: root, rsiHome: home, configPath: explicit, env: {}, flags: {} });
    assert.equal(res3.secret.mode, 'inline');
    assert.equal(res3.secret.apiKey, 'inline-secret');
    assert.equal(res3.config.model.credentialMode, 'inline');
    assert.ok(!JSON.stringify(res3.config).includes('inline-secret'), 'normalize 后 config 不含明文密钥');
    const masked = maskConfig(res3.config, { apiKeySet: true });
    assert.equal(masked.model.apiKeySet, true);
    assert.ok(!JSON.stringify(masked).includes('inline-secret'));
  } finally {
    removeTempDir(root);
  }
});

test('严格校验：未知顶层/model 字段拒绝并给建议；类型/范围/枚举、密钥冲突、image/ui 范围', () => {
  const badTop = validateConfigObject({ foo: 1 });
  assert.ok(badTop.errors.some((e) => /未知顶层字段 foo/.test(e)));
  const badModel = validateConfigObject({ model: { modle: 'x' } });
  assert.ok(badModel.errors.some((e) => /未知字段 model\.modle/.test(e) && /是否想写/.test(e)));
  const badBudget = validateConfigObject({ budget: { mode: 'forever' } });
  assert.ok(badBudget.errors.some((e) => /budget\.mode/.test(e)));
  assert.ok(validateConfigObject({ budget: { maxTurns: 0 } }).errors.length > 0);
  assert.ok(validateConfigObject({ budget: { maxTurns: -1 } }).errors.length > 0);
  assert.ok(validateConfigObject({ budget: { maxTurns: 1.5 } }).errors.length > 0);
  assert.ok(validateConfigObject({ budget: { maxTokens: 0 } }).errors.length > 0);
  assert.ok(validateConfigObject({ image: { maxLongEdge: 100 } }).errors.length > 0);
  assert.ok(validateConfigObject({ image: { maxOutputBytes: 20 * 1024 * 1024, maxOriginalBytes: 2 * 1024 * 1024 } }).errors.length > 0);
  assert.ok(validateConfigObject({ ui: { color: 'rainbow' } }).errors.length > 0);
  assert.ok(validateConfigObject({ ui: { heartbeatMs: 5000, hangMs: 6000 } }).errors.length > 0);
  const conflict = validateConfigObject({ model: { apiKey: 'sk-x', apiKeyEnv: 'K' } }, { allowSecret: true });
  assert.ok(conflict.errors.some((e) => /secret_conflict/.test(e)));
  const secretOnly = validateConfigObject({ model: { apiKey: 'sk-x' } });
  assert.ok(secretOnly.errors.some((e) => /只能来自文件或 --stdin-json/.test(e)), '非文件入口不接受内联密钥');
  assert.ok(validateConfigObject({ model: { provider: 'openai', model: 'gpt-4o', vision: true } }, { allowSecret: true }).errors.length === 0);
  // 顶层并集接受各里程碑段
  const ok = validateConfigObject(
    {
      model: { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', apiKeyEnv: 'K' },
      budget: { mode: 'unlimited', maxTurns: 5, maxActions: 6, wallClockMs: 7000, maxTokens: null },
      image: { maxLongEdge: 1024 },
      ui: { color: 'never', refreshMs: 300 },
      fork: { maxDepth: 1, defaultBudget: { mode: 'infinite', maxTurns: 3, maxActions: 4, wallClockMs: 5000 }, allowUnlimited: true },
      modes: ['coding'],
      m1a: { schema: 'rsi.m1a.config/1', eval: {} },
    },
    { allowSecret: true },
  );
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.publicRaw.fork.defaultBudget.mode, 'infinite', '原始对象保持输入（归一由 normalize 做）');
});

test('配置文件读取：JSON 语法错误给行/列；YAML 可读；JSON+YAML 歧义；扩展名/大小拒绝', async () => {
  const root = makeTempDir('m1e-cfg-files');
  try {
    const bad = path.join(root, 'bad.json');
    fs.writeFileSync(bad, '{\n  "model": {\n    "model": "x",\n  }\n}\n', 'utf8');
    assert.throws(() => readConfigFile(bad), (e) => {
      assert.ok(e instanceof ConfigError);
      assert.match(e.message, /\d+:\d+/);
      assert.match(e.message, /配置错误|:/);
      return true;
    });
    const ok = path.join(root, 'ok.json');
    fs.writeFileSync(ok, JSON.stringify({ model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'y' } }), 'utf8');
    const parsed = await readConfigFile(ok);
    assert.equal(parsed.format, 'json');
    assert.equal(parsed.publicRaw.model.model, 'y');
    assert.match(parsed.sha256, /^sha256:[0-9a-f]{64}$/);

    const yamlFile = path.join(root, 'ok.yaml');
    fs.writeFileSync(yamlFile, 'model:\n  provider: anthropic\n  baseUrl: https://api.anthropic.com\n  model: claude-y\n  apiKeyEnv: K\n', 'utf8');
    const y = await readConfigFile(yamlFile);
    assert.equal(y.format, 'yaml');
    assert.equal(y.publicRaw.model.model, 'claude-y');
    // YAML 重复键/多文档拒绝
    const dup = path.join(root, 'dup.yaml');
    fs.writeFileSync(dup, 'model:\n  model: a\n  model: b\n', 'utf8');
    assert.throws(() => readConfigFile(dup), /配置|YAML/);
    const multi = path.join(root, 'multi.yaml');
    fs.writeFileSync(multi, 'model:\n  model: a\n---\nmodel:\n  model: b\n', 'utf8');
    assert.throws(() => readConfigFile(multi), /多|YAML/);
    // 同目录 JSON + YAML 歧义
    const home = path.join(root, 'home');
    writeHomeConfig(home, { model: { baseUrl: 'http://127.0.0.1:9/v1', model: 'a' } });
    fs.writeFileSync(path.join(home, 'config.yaml'), 'model:\n  model: b\n', 'utf8');
    assert.throws(() => loadConfigLayers({ cwd: root, rsiHome: home, env: {} }), (e) => e.code === 'config_ambiguous');
    // 不支持扩展名 / 过大
    const txt = path.join(root, 'x.txt');
    fs.writeFileSync(txt, '{}', 'utf8');
    assert.throws(() => readConfigFile(txt), (e) => e.code === 'config_unsupported_format');
    const big = path.join(root, 'big.json');
    fs.writeFileSync(big, `{"model":{"model":"${'a'.repeat(300 * 1024)}"}}`, 'utf8');
    assert.throws(() => readConfigFile(big), (e) => e.code === 'config_too_large');
  } finally {
    removeTempDir(root);
  }
});

test('applyConfigPatch：dry-run 不写、diff 脱敏、保留其它键、0600、未知旧键拒绝、unset/apiKey 切换', async () => {
  const root = makeTempDir('m1e-cfg-patch');
  try {
    const home = path.join(root, 'home');
    const existing = { model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'old', apiKey: 'old-secret' }, budget: { maxTurns: 7 }, image: { maxLongEdge: 1024 } };
    const file = writeHomeConfig(home, existing);
    const before = fs.readFileSync(file, 'utf8');
    const dry = await applyConfigPatch({ patch: { model: { apiKey: 'new-secret', model: 'new-model' } }, rsiHome: home, env: {}, dryRun: true });
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'dry-run 不落盘');
    assert.ok(dry.diff.some((d) => d.path === 'model.model' && d.to === 'new-model'));
    assert.ok(dry.diff.some((d) => d.path === 'model.apiKey' && d.to === '***'));
    assert.ok(!JSON.stringify(dry).includes('new-secret') && !JSON.stringify(dry).includes('old-secret'));

    const applied = await applyConfigPatch({ patch: { model: { apiKey: 'new-secret', model: 'new-model' } }, rsiHome: home, env: {} });
    assert.equal(applied.ok, true, JSON.stringify(applied.error));
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.model.model, 'new-model');
    assert.equal(written.model.apiKey, 'new-secret');
    assert.equal(written.budget.maxTurns, 7, '保留其它字段');
    assert.equal(written.image.maxLongEdge, 1024);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // 同文件 apiKey + apiKeyEnv 冲突拒绝
    const conflict = await applyConfigPatch({ patch: { model: { apiKeyEnv: 'K' } }, rsiHome: home, env: {} });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.error.code, 'secret_conflict');

    // unset model.maxTurns（保留其它 budget 字段）
    const un = await applyConfigPatch({ patch: {}, removePaths: ['budget.maxTurns'], rsiHome: home, env: {} });
    assert.equal(un.ok, true, JSON.stringify(un.error));
    const afterUnset = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(afterUnset.budget.maxTurns, undefined);
    assert.equal(afterUnset.model.model, 'new-model');

    // 已有文件含未知字段 → 拒绝且不丢弃用户配置
    const badHome = path.join(root, 'badhome');
    const badFile = writeHomeConfig(badHome, { unknownTop: true });
    const badBefore = fs.readFileSync(badFile, 'utf8');
    const badRes = await applyConfigPatch({ patch: { model: { model: 'x' } }, rsiHome: badHome, env: {} });
    assert.equal(badRes.ok, false);
    assert.match(badRes.error.message, /未知顶层字段|unknownTop/);
    assert.equal(fs.readFileSync(badFile, 'utf8'), badBefore);

    // 仅 YAML 的 home：写入报错并提示迁移，不制造并存
    const yamlHome = path.join(root, 'yamlhome');
    fs.mkdirSync(yamlHome, { recursive: true });
    fs.writeFileSync(path.join(yamlHome, 'config.yaml'), 'model:\n  model: a\n', 'utf8');
    const yres = await applyConfigPatch({ patch: { model: { model: 'b' } }, rsiHome: yamlHome, env: {} });
    assert.equal(yres.ok, false);
    assert.equal(yres.error.code, 'yaml_config_write_unsupported');
    assert.ok(!fs.existsSync(path.join(yamlHome, 'config.json')));
  } finally {
    removeTempDir(root);
  }
});

test('连接测试 probe：GET /models 成功、404 回退 /chat/completions、401、429、网络不可达、密钥脱敏、无重试', async () => {
  const seen = [];
  const server = await startServer((rec, res) => {
    seen.push(rec);
    if (rec.url === '/v1/models' && rec.headers.authorization === 'Bearer good-key') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
      return;
    }
    if (rec.url === '/v1/models') {
      if (rec.headers.authorization === 'Bearer bad-key') res.writeHead(401).end('bad key bad-key-secret');
      else if (rec.headers.authorization === 'Bearer rate-key') res.writeHead(429).end('slow down');
      else if (rec.headers.authorization === 'Bearer server-key') res.writeHead(500).end('boom');
      else res.writeHead(404).end('not found');
      return;
    }
    if (rec.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[]}');
      return;
    }
    res.writeHead(404).end('nope');
  });
  try {
    const cfg = { model: baseModel(server.url) };
    const ok = await probeConfig({ config: cfg, apiKey: 'good-key', env: {} });
    assert.equal(ok.ok, true);
    assert.equal(ok.kind, 'ok');
    assert.deepEqual(ok.nextSteps, []);
    assert.ok(ok.durationMs >= 0);
    const bad = await probeConfig({ config: cfg, apiKey: 'bad-key', env: {} });
    assert.equal(bad.ok, false);
    assert.equal(bad.kind, 'auth');
    assert.equal(bad.status, 401);
    assert.ok(!bad.message.includes('bad-key'), '错误文本不得泄漏密钥');
    assert.ok(bad.nextSteps.length > 0);
    const rate = await probeConfig({ config: cfg, apiKey: 'rate-key', env: {} });
    assert.equal(rate.kind, 'rate_limit');
    const srv = await probeConfig({ config: cfg, apiKey: 'server-key', env: {} });
    assert.equal(srv.kind, 'server');
    // 回退路径：/v1/models 对 any-key 返回 404 → POST /chat/completions
    const fb = await probeConfig({ config: cfg, apiKey: 'any-key', env: {} });
    assert.equal(fb.ok, true);
    assert.match(fb.message, /回退/);
    assert.ok(seen.some((r) => r.url === '/v1/chat/completions' && r.method === 'POST' && r.body.max_tokens === 1));
    // 网络不可达
    const net = await probeConfig({ config: { model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', model: 'x' } }, apiKey: 'k', env: {}, timeoutMs: 2000 });
    assert.equal(net.ok, false);
    assert.equal(net.kind, 'network');
    assert.ok(net.nextSteps.length > 0);
    // 配置缺失 / 无密钥
    assert.equal((await probeConfig({ config: { model: { provider: 'openai-compatible', model: 'x' } }, apiKey: 'k', env: {} })).kind, 'config');
    assert.equal((await probeConfig({ config: cfg, apiKey: '', env: {} })).kind, 'config');
    assert.equal(DEFAULT_TIMEOUT_MS, 10000);
  } finally {
    await server.close();
  }
});

test('probe anthropic：GET /v1/models 成功与 404 回退 /v1/messages，使用 x-api-key 与 anthropic-version', async () => {
  const seen = [];
  let mode = 'ok';
  const server = await startServer((rec, res) => {
    seen.push(rec);
    if (mode === 'ok' && rec.url === '/v1/models' && rec.headers['x-api-key'] === 'good') {
      res.writeHead(200).end('{"data":[]}');
      return;
    }
    if (rec.url === '/v1/models') {
      res.writeHead(404).end('nf');
      return;
    }
    if (rec.url === '/v1/messages') {
      res.writeHead(200).end('{"content":[]}');
      return;
    }
    res.writeHead(404).end();
  });
  try {
    const cfg = { model: { provider: 'anthropic', baseUrl: server.url, model: 'claude-x', anthropicVersion: '2023-06-01' } };
    const ok = await probeConfig({ config: cfg, apiKey: 'good', env: {} });
    assert.equal(ok.ok, true);
    assert.equal(seen[0].headers['anthropic-version'], '2023-06-01');
    mode = 'fallback';
    const fb = await probeConfig({ config: cfg, apiKey: 'good', env: {} });
    assert.equal(fb.ok, true);
    assert.match(fb.message, /回退/);
    const post = seen.find((r) => r.url === '/v1/messages' && r.method === 'POST');
    assert.equal(post.body.max_tokens, 1);
    assert.equal(post.headers['x-api-key'], 'good');
    // baseUrl 以 /v1 结尾时 root 去掉 /v1，不出现 /v1/v1
    mode = 'ok';
    const cfg2 = { model: { provider: 'anthropic', baseUrl: `${server.url}/v1`, model: 'claude-x' } };
    await probeConfig({ config: cfg2, apiKey: 'good', env: {} });
    assert.ok(seen.some((r) => r.url === '/v1/models'));
    assert.ok(!seen.some((r) => r.url === '/v1/v1/models'));
  } finally {
    await server.close();
  }
});

test('rsi setup 非交互：连接测试成功写入 1M/64k（0600）、--json setup.result 无密钥、预算 infinite 归一、不写账本', async () => {
  const root = makeTempDir('m1e-setup');
  const server = await startServer((rec, res) => {
    if (rec.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}');
      return;
    }
    res.writeHead(404).end('nf');
  });
  try {
    const home = path.join(root, 'home');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const secret = 'setup-secret-value-123';
    const env = cleanEnv({ RSI_HOME: home, SETUP_KEY: secret });
    const r = await runCliAsync(
      [
        'setup',
        '--non-interactive',
        '--provider',
        'openai-compatible',
        '--base-url',
        `${server.url}/v1`,
        '--model',
        'gpt-4o',
        '--api-key-env',
        'SETUP_KEY',
        '--budget-mode',
        'infinite',
        '--rsi-home',
        home,
        '--json',
      ],
      { ws, env },
    );
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    const lines = r.stdout.trim().split('\n').filter(Boolean);
    const out = JSON.parse(lines[lines.length - 1]);
    assert.equal(out.type, 'setup.result');
    assert.equal(out.ok, true);
    assert.ok(out.file.endsWith('config.json'));
    assert.ok(Array.isArray(out.changed));
    assert.equal(out.test.ok, true);
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), 'setup 输出不得出现密钥');
    const written = JSON.parse(fs.readFileSync(out.file, 'utf8'));
    assert.equal(written.model.contextWindow, 1000000);
    assert.equal(written.model.maxOutputTokens, 64000);
    assert.equal(written.model.apiKeyEnv, 'SETUP_KEY');
    assert.equal(written.model.apiKey, undefined, 'env 模式不落密钥');
    assert.equal(written.budget.mode, 'unlimited', 'infinite 落盘归一为 unlimited');
    if (process.platform !== 'win32') assert.equal(fs.statSync(out.file).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(home), '创建 RSI_HOME');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), 'setup 不创建 .rsi/账本');
    // 再次 setup 不传 budget-mode：保留现有 budget.mode
    const r2 = await runCliAsync(
      ['setup', '--non-interactive', '--base-url', `${server.url}/v1`, '--model', 'gpt-4o', '--api-key-env', 'SETUP_KEY', '--no-test', '--rsi-home', home, '--json'],
      { ws, env },
    );
    assert.equal(r2.status, 0, r2.stderr);
    const w2 = JSON.parse(fs.readFileSync(out.file, 'utf8'));
    assert.equal(w2.budget.mode, 'unlimited', '未选择预算模式时保留现有 budget.mode');
    assert.equal(w2.model.contextWindow, 1000000, '未给 --context-window 也显式落盘默认');
    // 连接测试 401：不写配置，退出 1
    const failHome = path.join(root, 'failhome');
    const failHomeFile = writeHomeConfig(failHome, { model: { baseUrl: 'http://127.0.0.1:9/v1', model: 'old', apiKeyEnv: 'SETUP_KEY' } });
    const before = fs.readFileSync(failHomeFile, 'utf8');
    const badServer = await startServer((rec, res) => {
      res.writeHead(401).end(`unauthorized ${secret}`);
    });
    try {
      const r3 = await runCliAsync(
        ['setup', '--non-interactive', '--provider', 'openai-compatible', '--base-url', `${badServer.url}/v1`, '--model', 'gpt-4o', '--api-key-env', 'SETUP_KEY', '--rsi-home', failHome, '--json'],
        { ws, env },
      );
      assert.equal(r3.status, 1, `stdout=${r3.stdout}\nstderr=${r3.stderr}`);
      assert.equal(fs.readFileSync(failHomeFile, 'utf8'), before, '测试失败不写半截配置');
      assert.ok(!r3.stderr.includes(secret) && !r3.stdout.includes(secret), '鉴权失败也不泄漏密钥');
      assert.match(r3.stderr, /auth|连接|下一步/);
    } finally {
      await badServer.close();
    }
  } finally {
    await server.close();
    removeTempDir(root);
  }
});

test('rsi setup 密钥路径/usage：--api-key-stdin 写 apiKey 不回显；缺失 env/missing_api_key 退出 2；互斥参数退出 2', async () => {
  const root = makeTempDir('m1e-setup-key');
  try {
    const home = path.join(root, 'home');
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: '', SETUP_KEY: '' });
    const secret = 'stdin-secret-abc';
    const r = runCli(
      ['setup', '--non-interactive', '--base-url', 'http://127.0.0.1:9/v1', '--model', 'gpt-4o', '--api-key-stdin', '--no-test', '--rsi-home', home, '--json'],
      { env, input: `${secret}\n` },
    );
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
    const written = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(written.model.apiKey, secret);
    assert.equal(written.model.apiKeyEnv, undefined);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);

    const r2 = runCli(['setup', '--non-interactive', '--base-url', 'http://127.0.0.1:9/v1', '--model', 'gpt-4o', '--no-test', '--rsi-home', path.join(root, 'h2')], { env });
    assert.equal(r2.status, 2);
    assert.match(r2.stderr, /missing_api_key|缺少/);
    const r3 = runCli(['setup', '--non-interactive', '--base-url', 'http://127.0.0.1:9/v1', '--model', 'gpt-4o', '--api-key-env', 'SETUP_KEY', '--no-test', '--rsi-home', path.join(root, 'h3')], { env });
    assert.equal(r3.status, 2);
    assert.match(r3.stderr, /missing_key_env/);
    const r4 = runCli(['setup', '--non-interactive', '--base-url', 'http://127.0.0.1:9/v1', '--model', 'gpt-4o', '--api-key-env', 'SETUP_KEY', '--api-key-stdin', '--no-test', '--rsi-home', path.join(root, 'h4')], { env, input: 'x\n' });
    assert.equal(r4.status, 2);
    assert.match(r4.stderr, /互斥/);
    // 环境变量 RSI_MODEL_KEY 已设置：未给 key 参数默认 env 模式
    const r5 = runCli(['setup', '--non-interactive', '--base-url', 'http://127.0.0.1:9/v1', '--model', 'gpt-4o', '--no-test', '--rsi-home', path.join(root, 'h5'), '--json'], { env: cleanEnv({ RSI_HOME: path.join(root, 'h5'), RSI_MODEL_KEY: 'env-default-secret' }) });
    assert.equal(r5.status, 0, r5.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'h5', 'config.json'), 'utf8')).model.apiKeyEnv, 'RSI_MODEL_KEY');
  } finally {
    removeTempDir(root);
  }
});

test('rsi config show/get/set/unset：show 只读脱敏；位置参数密钥拒绝；--stdin-json dry-run 不落盘；未知字段拒绝；不创建 .rsi', async () => {
  const root = makeTempDir('m1e-config-cli');
  try {
    const home = path.join(root, 'home');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const secret = 'config-cli-secret';
    writeHomeConfig(home, { model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm1', apiKey: secret }, budget: { maxTurns: 6 } }, { mode: 0o600 });
    const env = cleanEnv({ RSI_HOME: home });
    const show = runCli(['config', 'show', '--json'], { ws, env });
    assert.equal(show.status, 0, show.stderr);
    const shown = JSON.parse(show.stdout);
    assert.equal(shown.schema, 'rsi.config/1');
    assert.equal(shown.ok, true);
    assert.equal(shown.credential.found, true);
    assert.equal(shown.credential.apiKeySet, true);
    assert.ok(!show.stdout.includes(secret), 'show 不得输出密钥明文');
    assert.equal(shown.config.model.apiKey, '***');
    assert.equal(shown.config.budget.maxTurns, 6);
    assert.ok(shown.sources && typeof shown.sources === 'object');
    assert.equal(shown.sources['model.model'], 'config');
    assert.equal(shown.sources['model.contextWindow'], 'default');
    assert.equal(shown.config.budget.mode, 'limited');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), 'config show 不创建 .rsi');

    const get = runCli(['config', 'get', 'model.apiKey', '--json'], { ws, env });
    assert.equal(get.status, 0, get.stderr);
    assert.equal(JSON.parse(get.stdout).value, '***');
    const getModel = runCli(['config', 'get', 'model.model'], { ws, env });
    assert.equal(getModel.stdout.trim(), 'm1');

    const reject = runCli(['config', 'set', 'model.apiKey', 'plain-secret'], { ws, env });
    assert.equal(reject.status, 2);
    assert.ok(!reject.stderr.includes('plain-secret') || /不能作为位置参数/.test(reject.stderr));

    const file = path.join(home, 'config.json');
    const before = fs.readFileSync(file, 'utf8');
    const dry = runCli(['config', 'set', '--stdin-json', '--dry-run', '--json'], { ws, env, input: JSON.stringify({ model: { model: 'm2', apiKey: 'new-secret' }, budget: { mode: 'unlimited' } }) });
    assert.equal(dry.status, 0, `stdout=${dry.stdout}\nstderr=${dry.stderr}`);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'dry-run 不改文件');
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.ok, true);
    assert.equal(dryOut.dryRun, true);
    assert.ok(dryOut.diff.some((d) => d.path === 'model.model' && d.to === 'm2'));
    assert.ok(!dry.stdout.includes('new-secret') && !dry.stdout.includes(secret));

    const bad = runCli(['config', 'set', '--stdin-json', '--json'], { ws, env, input: JSON.stringify({ model: { unknownKey: 1 } }) });
    assert.equal(bad.status, 2, `stdout=${bad.stdout} stderr=${bad.stderr}`);
    assert.match(JSON.parse(bad.stdout).error.message, /未知字段/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);

    const real = runCli(['config', 'set', '--stdin-json', '--json'], { ws, env, input: JSON.stringify({ model: { model: 'm3' } }) });
    assert.equal(real.status, 0, `stdout=${real.stdout}\nstderr=${real.stderr}`);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.model.model, 'm3');
    assert.equal(after.model.apiKey, secret, '保留现有密钥');
    assert.equal(after.budget.maxTurns, 6);
    const unset = runCli(['config', 'unset', 'budget.maxTurns', '--json'], { ws, env });
    assert.equal(unset.status, 0, unset.stderr);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).budget.maxTurns, undefined);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')));
  } finally {
    removeTempDir(root);
  }
});

test('rsi setup 交互控制器：脚本化 ask 取消不写、成功后落盘默认 1M/64k；readSecret 不回显且去掉 CR/LF', async () => {
  const root = makeTempDir('m1e-setup-ctrl');
  try {
    const home = path.join(root, 'home');
    const out = { text: '', write(s) { this.text += s; } };
    const env = { SETUP_KEY: 'env-secret', RSI_HOME: home };
    const answers = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', 'env', 'SETUP_KEY', '', '', '', 'n'];
    let i = 0;
    const code = await runSetupInteractive({ home, env, flags: { noTest: true }, output: out, ask: async () => answers[i++] ?? '' });
    assert.equal(code, 130, '取消不写半截配置');
    assert.ok(!fs.existsSync(path.join(home, 'config.json')));
    assert.ok(/已取消/.test(out.text));
    // 成功路径：确认 y
    const answers2 = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', 'env', 'SETUP_KEY', '', '', 'infinite', 'y'];
    i = 0;
    const out2 = { text: '', write(s) { this.text += s; } };
    const code2 = await runSetupInteractive({ home, env, flags: { noTest: true }, output: out2, ask: async () => answers2[i++] ?? '' });
    assert.equal(code2, 0, out2.text);
    const written = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(written.model.contextWindow, 1000000);
    assert.equal(written.model.maxOutputTokens, 64000);
    assert.equal(written.model.apiKeyEnv, 'SETUP_KEY');
    assert.equal(written.budget.mode, 'unlimited');
    assert.ok(!out2.text.includes('env-secret'));
    // readSecret：非 TTY 读一行并去尾 CR/LF
    const input = Readable.from(['my-secret\r\n']);
    input.isTTY = false;
    const got = await readSecret({ input, output: { write() {} } });
    assert.equal(got, 'my-secret');
  } finally {
    removeTempDir(root);
  }
});

test('配置 → run：显式配置优先于能力推断；configSha 与快照一致；密钥不进快照/run.started；credentialMode 审计字段', async () => {
  const root = makeTempDir('m1e-cfg-run');
  const server = await startServer((rec, res) => {
    if (rec.url === '/v1/chat/completions') {
      sendJsonAsSse(res, finalOpenAI('配置完成'));
      return;
    }
    res.writeHead(404).end('nf');
  });
  try {
    const home = path.join(root, 'home');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const secret = 'run-inline-secret-xyz';
    writeHomeConfig(home, {
      model: { provider: 'openai-compatible', baseUrl: `${server.url}/v1`, model: 'mystery-model', apiKey: secret, contextWindow: 500000, maxOutputTokens: 12345, vision: true },
    });
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: '' });
    const r = await runCliAsync(['run', '--goal', '配置运行', '--workspace', ws, '--allow-kernel-drift'], { ws, env });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0].headers.authorization, `Bearer ${secret}`, '内联密钥作为瞬态凭据传给模型');
    const { eventsOf } = await import('./m1e-helpers.mjs');
    const events = eventsOf(ws);
    const start = events.find((e) => e.type === 'run.started');
    assert.equal(start.data.modelConfig.contextWindow, 500000);
    assert.equal(start.data.modelConfig.maxOutputTokens, 12345);
    assert.equal(start.data.modelConfig.vision, true);
    assert.equal(start.data.modelConfig.credentialMode, 'inline');
    const snapRaw = fs.readFileSync(path.join(ws, '.rsi', 'config.effective.json'), 'utf8');
    assert.ok(!snapRaw.includes(secret), '快照不含内联密钥');
    const { canonicalize, sha256Tag } = await import('../src/kernel/ledger.mjs');
    assert.equal(start.data.configSha, sha256Tag(canonicalize(JSON.parse(snapRaw))));
    assert.ok(!JSON.stringify(events).includes(secret), '账本不含密钥');
  } finally {
    await server.close();
    removeTempDir(root);
  }
});

test('无配置首启：rsi run 退出 2 且无堆栈、不创建 .rsi；rsi config show 只读；空态 TUI 快照可渲染', () => {
  const root = makeTempDir('m1e-empty');
  try {
    const home = path.join(root, 'home');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: '' });
    const r = runCli(['run', '--goal', 'x', '--workspace', ws], { ws, env });
    assert.equal(r.status, 2, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stderr, /rsi setup/);
    assert.match(r.stderr, /已查文件|缺少/);
    assert.ok(!/\n\s+at /.test(r.stderr), '不打印堆栈');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), '缺配置不创建 .rsi');
    const show = runCli(['config', 'show', '--json'], { ws, env });
    assert.equal(show.status, 0);
    assert.ok(!fs.existsSync(home), 'config show 不创建 RSI_HOME');
    const snap = runCli(['tui', '--workspace', ws, '--snapshot', '--width', '120', '--height', '40', '--color', 'never', '--now', '2026-01-01T00:00:00.000Z'], { ws, env });
    assert.equal(snap.status, 0, snap.stderr);
    assert.match(snap.stdout, /尚未配置模型 · 按 s 设置/);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), 'TUI 快照不创建 .rsi');
    assert.ok(!/\u001b/.test(snap.stdout), '快照无 ANSI');
  } finally {
    removeTempDir(root);
  }
});

test('configured setup→run：setup 产物为显式配置（1M/64k）；手写省略时能力推断仍保持', async () => {
  const { normalizeConfig } = await import('../src/kernel/config.mjs');
  const inferred = normalizeConfig({ model: { provider: 'openai-compatible', model: 'gpt-4o' } });
  assert.equal(inferred.model.contextWindow, 128000, '已知小窗模型按能力推断');
  assert.equal(inferred.model.source.contextWindow, 'capability');
  const explicit = normalizeConfig({ model: { provider: 'openai-compatible', model: 'gpt-4o', contextWindow: 1_000_000, maxOutputTokens: 64_000 } }, { explicitModelKeys: new Set(['contextWindow', 'maxOutputTokens']), explicitModelSources: { contextWindow: 'config', maxOutputTokens: 'config' } });
  assert.equal(explicit.model.contextWindow, 1_000_000);
  assert.equal(explicit.model.source.contextWindow, 'config');
  assert.ok(explicit.model.warnings.some((w) => /超过已知模型能力/.test(w.message)), '能力不一致给告警不阻止');
  void os;
});

test('setup 交互（注入 env）：默认 env 缺失时默认 inline；env 为空不退出，可选直接输入 key / 换 env 名 / 取消，且已填字段保留', async () => {
  const root = makeTempDir('m1e-setup-envfallback');
  try {
    const makeOut = () => ({ text: '', write(s) { this.text += s; } });
    // A) env 为空 → 选 inline（直接输入 key）→ 已填 provider/baseUrl/model 保留
    {
      const home = path.join(root, 'h-inline');
      const env = { RSI_HOME: home };
      const out = makeOut();
      const answers = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', 'env', 'MISSING_KEY', '直接输入', '', '', '', 'y'];
      let i = 0;
      const code = await runSetupInteractive({
        home,
        env,
        flags: { noTest: true },
        output: out,
        ask: async () => answers[i++] ?? '',
        askSecret: async () => 'sk-inline-from-env-empty',
      });
      assert.equal(code, 0, out.text);
      assert.match(out.text, /环境变量 MISSING_KEY 未设置\/为空/);
      assert.ok(!out.text.includes('sk-inline-from-env-empty'), '密钥不回显');
      const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
      assert.equal(cfg.model.provider, 'openai-compatible');
      assert.equal(cfg.model.baseUrl, 'http://127.0.0.1:9/v1');
      assert.equal(cfg.model.model, 'gpt-4o');
      assert.equal(cfg.model.apiKey, 'sk-inline-from-env-empty');
      assert.equal(cfg.model.apiKeyEnv, undefined);
    }
    // B) env 为空 → 换一个环境变量名
    {
      const home = path.join(root, 'h-rename');
      const env = { RSI_HOME: home, ALT_KEY: 'alt-secret' };
      const out = makeOut();
      const answers = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', 'env', 'MISSING_KEY', 'env', 'ALT_KEY', '', '', '', 'y'];
      let i = 0;
      const code = await runSetupInteractive({ home, env, flags: { noTest: true }, output: out, ask: async () => answers[i++] ?? '', askSecret: async () => '' });
      assert.equal(code, 0, out.text);
      const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
      assert.equal(cfg.model.apiKeyEnv, 'ALT_KEY');
      assert.equal(cfg.model.apiKey, undefined);
    }
    // C) env 为空 → 取消 130，不写任何配置
    {
      const home = path.join(root, 'h-cancel');
      const env = { RSI_HOME: home };
      const out = makeOut();
      const answers = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', 'env', 'MISSING_KEY', 'cancel'];
      let i = 0;
      const code = await runSetupInteractive({ home, env, flags: { noTest: true }, output: out, ask: async () => answers[i++] ?? '', askSecret: async () => '' });
      assert.equal(code, 130);
      assert.ok(!fs.existsSync(path.join(home, 'config.json')));
      assert.match(out.text, /已取消，未写入任何配置/);
    }
    // D) 默认 env 变量未设置时，密钥来源默认 inline（空回车走直接输入）
    {
      const home = path.join(root, 'h-default-inline');
      const env = { RSI_HOME: home };
      const out = makeOut();
      const answers = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', '', '', '', '', 'y'];
      let i = 0;
      const code = await runSetupInteractive({ home, env, flags: { noTest: true }, output: out, ask: async () => answers[i++] ?? '', askSecret: async () => 'sk-default-inline' });
      assert.equal(code, 0, out.text);
      const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
      assert.equal(cfg.model.apiKey, 'sk-default-inline');
    }
  } finally {
    removeTempDir(root);
  }
});
