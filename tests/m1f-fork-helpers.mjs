// M1f fork 测试辅助：临时目录只在 <repo>/.tmp；本地假服务器；不访问外网/真实 home。
import fs from 'node:fs';
import path from 'node:path';
import { inspectLedger } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, sleep, startServer, finalOpenAI, openAIToolCall, sendJsonAsSse, runCli, runCliAsync, cleanEnv } from './m1e-helpers.mjs';

export { makeTempDir, removeTempDir, sleep, startServer, finalOpenAI, openAIToolCall, sendJsonAsSse, runCli, runCliAsync };

export function forkWorkspace(prefix) {
  const root = makeTempDir(prefix);
  const ws = path.join(root, 'ws');
  const home = path.join(root, 'home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { root, ws, home };
}

export function writeModelConfig(root, port, extra = {}) {
  const cfg = {
    model: {
      provider: 'openai-compatible',
      model: 'test-model',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnv: 'RSI_MODEL_KEY',
      stream: true,
      contextWindow: 100000,
      maxOutputTokens: 2000,
      ...(extra.model ?? {}),
    },
    ...(extra.top ?? {}),
  };
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return file;
}

export function forkEnv(home, port, extra = {}) {
  return {
    ...cleanEnv(),
    RSI_HOME: home,
    RSI_MODEL_KEY: 'test-key',
    RSI_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
    RSI_MODEL: 'test-model',
    ...extra,
  };
}

export function parentEvents(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

export function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

export function forkDirOf(ws, forkId) {
  return path.join(ws, '.rsi', 'forks', forkId);
}

export function childWsOf(ws, forkId) {
  return path.join(forkDirOf(ws, forkId), 'workspace');
}

export function childEvents(ws, forkId) {
  return inspectLedger({ dir: path.join(childWsOf(ws, forkId), '.rsi') }).events;
}

export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = null;
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor 超时：${label}`);
}

export function forkStatus(ws, forkId, env, configPath) {
  const args = ['fork', 'status', forkId, '--workspace', ws, '--json'];
  if (configPath) args.push('--config', configPath);
  const r = runCli(args, { ws, env, timeoutMs: 30000 });
  if (r.status !== 0) throw new Error(`fork status 失败：${r.stderr}`);
  return JSON.parse(r.stdout);
}

export function forkReconcile(ws, env, configPath, extraArgs = ['--all']) {
  const args = ['fork', 'reconcile', ...extraArgs, '--workspace', ws, '--json'];
  if (configPath) args.push('--config', configPath);
  return runCli(args, { ws, env, timeoutMs: 60000 });
}

/** 创建 fork 并返回 forkId（CLI）。失败抛错。 */
export function createForkCli(ws, env, configPath, extra = []) {
  const args = ['fork', 'create', '--workspace', ws, '--mission', extra.mission ?? '测试 fork', '--json', ...extra.args];
  if (configPath) args.push('--config', configPath);
  const r = runCli(args, { ws, env, timeoutMs: 60000 });
  if (r.status !== 0) throw new Error(`fork create 失败（${r.status}）：${r.stderr}\n${r.stdout}`);
  return JSON.parse(r.stdout);
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
