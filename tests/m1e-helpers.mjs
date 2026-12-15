// M1e 测试共用工具：临时目录只在 <repo>/.tmp/；不访问外网/真实 home；不打印真实密钥。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { inspectLedger, sha256Tag } from '../src/kernel/ledger.mjs';
import { scanToolDirectory, manifestHashOf, snapshotShaOf } from '../src/kernel/tools.mjs';
import { canonicalize } from '../src/kernel/ledger.mjs';
import { CLI_PATH, TMP_ROOT, makeTempDir, removeTempDir, sleep } from './helpers.mjs';

export { makeTempDir, removeTempDir, sleep, CLI_PATH, TMP_ROOT };

export function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

export function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ['RSI_MODEL', 'RSI_MODEL_BASE_URL', 'RSI_MODEL_KEY', 'RSI_CONFIG', 'RSI_M1A_CONFIG', 'RSI_BUDGET_MODE', 'RSI_MODEL_STREAM']) delete env[k];
  env.RSI_HOME = extra.RSI_HOME ?? path.join(TMP_ROOT, 'm1e-default-home');
  return Object.assign(env, extra);
}

export function runCli(args, { ws, env, timeoutMs = 60000, input = null } = {}) {
  const r = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ws ?? process.cwd(),
    env: env ?? process.env,
    encoding: 'utf8',
    timeout: timeoutMs,
    input,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function runCliAsync(args, { ws, env, timeoutMs = 60000, input = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: ws ?? process.cwd(),
      env: env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        resolve({ status: null, stdout, stderr: `${stderr}\n(timeout)` });
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    try {
      child.stdin.end(input ?? '');
    } catch {
      /* ignore */
    }
  });
}

export function sendJsonAsSse(res, json) {
  const isAnthropic = json && (json.type === 'message' || Array.isArray(json.content));
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  if (isAnthropic) {
    const write = (obj) => res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
    write({ type: 'message_start', message: { id: 'msg_m1e', role: 'assistant', usage: { input_tokens: json.usage?.input_tokens ?? 0, output_tokens: 0 } } });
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
    write({ choices: [{ delta: { tool_calls: [{ index, id: tc.id, type: 'function', function: { name: tc.function?.name, arguments: tc.function?.arguments ?? '{}' } }] } }] });
  });
  write({ choices: [{ delta: {}, finish_reason: json?.choices?.[0]?.finish_reason ?? 'stop' }] });
  if (json?.usage) write({ choices: [], usage: json.usage });
  res.write('data: [DONE]\n\n');
  res.end();
}

/** 通用本地 HTTP 假服务器：handler(record, res)；record.body 已解析 JSON。 */
export function startServer(handler) {
  const requests = [];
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
        try {
          handler(record, res);
        } catch (err) {
          res.writeHead(500).end(String(err));
        }
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        requests,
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

export function finalOpenAI(text = 'done') {
  return { choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } };
}

export function openAIToolCall(id, name, args) {
  return {
    choices: [
      {
        message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 2, completion_tokens: 1 },
  };
}

/**
 * 写一个 UI 插件版本目录并生成正确 integrity。返回 {dir, manifest}。
 * kind: 'ui'; 默认 tui。
 */
export function writeUiPluginVersion({
  workspace,
  layer = 'workspace',
  rsiHome = null,
  installRoot = null,
  name = 'tui',
  version = '2.0.0',
  entry = 'main.mjs',
  source = null,
  manifestOverrides = {},
  uiOverrides = {},
  extraFiles = {},
  writeManifest = true,
} = {}) {
  let base;
  if (layer === 'builtin') base = path.join(installRoot, 'plugins', 'ui');
  else if (layer === 'global') base = path.join(rsiHome, 'plugins', 'ui');
  else base = path.join(workspace, '.rsi', 'plugins', 'ui');
  const dir = path.join(base, name, 'versions', version);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    schema: 'rsi.plugin/1',
    name,
    version,
    kind: 'ui',
    entry,
    runtime: 'node',
    requires: { node: '>=22.20.0', commands: [] },
    ui: { title: 'Fake TUI', terminal: true, minWidth: 80, minHeight: 24, refreshMs: 500, color: 'auto', readOnly: true, snapshot: true, ...uiOverrides },
    ...manifestOverrides,
  };
  const src = source ?? "process.stdout.write('fake-ui\\n');\nprocess.exit(0);\n";
  const entryAbs = path.join(dir, ...entry.split('/'));
  fs.mkdirSync(path.dirname(entryAbs), { recursive: true });
  fs.writeFileSync(entryAbs, src, 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (writeManifest) {
    delete manifest.integrity;
    const scan = scanToolDirectory(dir);
    if (!scan.ok) throw new Error(`scan failed: ${scan.errors.join('; ')}`);
    const files = [...scan.files.keys()].sort().map((p) => {
      const buf = fs.readFileSync(scan.files.get(p));
      return { path: p, sha256: sha256Tag(buf), bytes: buf.length };
    });
    const filesSha = sha256Tag(canonicalize(Object.fromEntries(files.map((f) => [f.path, f.sha256]))));
    const provisional = { ...manifest, integrity: { manifestSha256: '', filesSha256: filesSha, snapshotSha256: '', files } };
    const manifestSha = manifestHashOf(provisional);
    const snapshotSha = snapshotShaOf({ manifestSha256: manifestSha, filesSha256: filesSha });
    manifest.integrity = { manifestSha256: manifestSha, filesSha256: filesSha, snapshotSha256: snapshotSha, files };
    fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } else {
    fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  return { dir, manifest, entry: entryAbs };
}

/** 写 <RSI_HOME>/config.json（可选 mode）。 */
export function writeHomeConfig(rsiHome, obj, { mode = null } = {}) {
  fs.mkdirSync(rsiHome, { recursive: true });
  const file = path.join(rsiHome, 'config.json');
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  if (mode !== null && process.platform !== 'win32') fs.chmodSync(file, mode);
  return file;
}

/** 写 UI 插件 staging 草稿（.rsi/staging/plugins/ui/<name>/<version>/，manifest 不带 integrity）。 */
export function writeUiPluginStaging({
  workspace,
  name = 'tui',
  version = '2.0.0',
  entry = 'main.mjs',
  source = null,
  manifestOverrides = {},
  uiOverrides = {},
  extraFiles = {},
} = {}) {
  const dir = path.join(workspace, '.rsi', 'staging', 'plugins', 'ui', name, version);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    schema: 'rsi.plugin/1',
    name,
    version,
    kind: 'ui',
    entry,
    runtime: 'node',
    requires: { node: '>=22.20.0', commands: [] },
    ui: { title: 'Fake TUI', terminal: true, minWidth: 80, minHeight: 24, refreshMs: 500, color: 'auto', readOnly: true, snapshot: true, ...uiOverrides },
    ...manifestOverrides,
  };
  const entryAbs = path.join(dir, ...entry.split('/'));
  fs.mkdirSync(path.dirname(entryAbs), { recursive: true });
  fs.writeFileSync(entryAbs, source ?? "process.stdout.write('FAKE-UI-SNAPSHOT\\n');\nprocess.exit(0);\n", 'utf8');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { dir, manifest };
}
