// M1a 测试共用工具：临时工作区、staging 工具、oracle 套件、引擎与账本模型。
// 所有临时文件只落在 <repo>/.tmp/ 下。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openLedger, inspectLedger } from '../src/kernel/ledger.mjs';
import { createM1aEngine, submitRequest } from '../src/kernel/requests.mjs';
import { normalizeM1aConfig } from '../src/kernel/m1a-config.mjs';
import { buildActionEnv, resolveBash } from '../src/kernel/bash.mjs';
import { sha256Tag } from '../src/kernel/ledger.mjs';
import { REPO_ROOT } from './helpers.mjs';

export const BASH_CALL = (callId, command, expect) => ({ callId, name: 'bash', arguments: { command, expect } });

export function eventsOf(ws) {
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

export function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

export function writeStagingTool(ws, opts) {
  return createToolVersion(ws, opts);
}

/** 在 .rsi/staging/tools/<name>/<version>/ 写 manifest + 源码（可附额外文件）。 */
export function createToolVersion(
  ws,
  {
    name = 'jsonq',
    version = '1.0.0',
    intentId,
    source = null,
    runtime = 'node',
    entry = 'main.mjs',
    extraFiles = {},
    manifestOverrides = {},
    description = 'count JSON array elements',
  } = {},
) {
  const dir = path.join(ws, '.rsi', 'staging', 'tools', name, version);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    schema: 'rsi.tool/1',
    name,
    version,
    description,
    runtime,
    entry,
    args: { usage: `${name} <args>`, options: [] },
    exitCodes: { 0: 'ok', 2: 'bad input' },
    timeoutMs: 5000,
    requires: { commands: [] },
    createdForIntent: intentId,
  };
  for (const [k, v] of Object.entries(manifestOverrides)) manifest[k] = v;
  if (source !== null) {
    const file = path.join(dir, ...entry.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source, 'utf8');
  }
  for (const [rel, content] of Object.entries(extraFiles)) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { dir, manifest };
}

/**
 * 建立测试用引擎（直接持有账本）。emit 的 session/run 由参数给定。
 * 返回 {engine, ledger, emit, close}
 */
export async function makeTestEngine(ws, { m1aConfig = {}, sessionId = 'ses-test', runId = 'run-test', boot = false, mainConfig = null } = {}) {
  const dataDir = path.join(ws, '.rsi');
  const ledger = await openLedger({ dir: dataDir, workspace: ws });
  const emit = (type, data, opts = {}) => {
    const ev = ledger.append(
      {
        type,
        actor: opts.actor ?? { kind: 'kernel', id: 'main' },
        data,
        sessionId: opts.sessionId ?? sessionId,
        runId: opts.runId ?? runId,
      },
      { fsync: false },
    );
    return ev;
  };
  const engine = createM1aEngine({
    ws,
    dataDir,
    ledger,
    config: normalizeM1aConfig(m1aConfig),
    bashPath: 'bash',
    installRoot: REPO_ROOT,
    sessionId,
    runId,
    emit,
    mainConfig,
  });
  if (boot) await engine.boot();
  return { engine, ledger, emit, close: () => ledger.close() };
}

/** 写一个 oracle 套件脚本：逐任务调用被测工具，比较 stdout / 退出码，输出协议行。 */
export function writeOracleSuite(dir, { tool, tasks = [], negatives = 1, fileName = 'suite.mjs' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const script = `// 生成的测试 oracle 套件（离线、不访问网络）
import { spawnSync } from 'node:child_process';
const tool = process.env.RSI_TOOL_UNDER_TEST || ${JSON.stringify(tool)};
const tasks = ${JSON.stringify(tasks)};
const negativeCount = ${Number(negatives)};
let passed = 0;
const outTasks = [];
for (const t of tasks) {
  const r = spawnSync(tool, t.args, { encoding: 'utf8', shell: true });
  const ok = (t.expectExit == null ? r.status === 0 : r.status === t.expectExit) && (t.expectStdout == null || String(r.stdout).trim() === t.expectStdout);
  if (ok) passed += 1;
  outTasks.push({ id: t.id, ok });
}
let negFailed = 0;
for (let i = 0; i < negativeCount; i += 1) {
  const r = spawnSync(tool, ['{not-json'], { encoding: 'utf8', shell: true });
  if (r.status !== 0) negFailed += 1;
}
console.log('RSI_ORACLE_RESULT ' + JSON.stringify({ schema: 'rsi.oracle-result/1', passed, total: tasks.length, tasks: outTasks, negative: { total: negativeCount, failed: negFailed } }));
`;
  fs.writeFileSync(path.join(dir, fileName), script, 'utf8');
  return { suiteId: null, argv: ['node', fileName], cwd: dir, files: [fileName], timeoutMs: 30000 };
}

export function oracleConfig(suiteId, dir, { argv = ['node', 'suite.mjs'], fileName = 'suite.mjs', timeoutMs = 30000 } = {}) {
  return { suiteId, argv, cwd: dir, files: [fileName], timeoutMs };
}

/** 由账本状态驱动的模型：handler(step, {events, req, ws}) 返回 {text?, toolCalls?}。 */
export function ledgerModel(ws, handler, name = 'm1a-test') {
  let step = 0;
  return {
    name,
    async complete(req) {
      step += 1;
      const out = handler(step, { events: eventsOf(ws), req, ws });
      if (!out || typeof out !== 'object' || out instanceof Error) return out;
      const toolCalls = Array.isArray(out.toolCalls) ? out.toolCalls : [];
      return {
        text: typeof out.text === 'string' ? out.text : '',
        toolCalls,
        finishReason: out.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
        usage: out.usage ?? { input: 0, output: 0 },
      };
    },
  };
}

/** 默认 jsonq 候选源码：JSON 数组长度；坏 JSON 退出 2。 */
export function jsonqSource() {
  return `if (process.argv[2] === '--help' || process.argv[2] === '-h') {
  process.stdout.write('jsonq usage: jsonq <json-array>\\n');
  process.exit(0);
}
const a = process.argv[2] ?? '[]';
let v;
try { v = JSON.parse(a); } catch { console.error('bad json'); process.exit(2); }
if (!Array.isArray(v)) { console.error('not array'); process.exit(2); }
process.stdout.write(String(v.length));
`;
}

/** 一个“只硬编码公开样例”的坏候选：总是输出 3。 */
export function hardcodedSource() {
  return `process.stdout.write('3');\n`;
}

export function makeWs(root, name) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

/** 在测试引擎的账本上写一个动作的 registered/executed/evaluated（可指定 verdict/runId）。 */
let actionCounter = 0;
export function emitActionEvents(emit, {
  actionId,
  sessionId = 'ses-test',
  runId = 'run-test',
  verdict = 'met',
  command = 'true',
  outcome = 'completed',
  exitCode = 0,
  stdoutText = '',
  stderrText = '',
  errorSig,
}) {
  emit(
    'action.registered',
    {
      actionId,
      turn: 1,
      callIndex: actionCounter++,
      callId: `call-${actionId}`,
      tool: 'bash',
      args: { command, expect: { statement: 'x' }, cwd: null, timeoutMs: 30000 },
      cwd: process.cwd(),
      timeoutMs: 30000,
      envDigest: sha256Tag('env'),
    },
    { sessionId, runId },
  );
  emit(
    'action.executed',
    {
      actionId,
      tool: 'bash',
      outcome,
      exitCode,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 1,
      argv: null,
      cwd: process.cwd(),
      stdout: { sha256: sha256Tag(stdoutText), bytes: Buffer.byteLength(stdoutText) },
      stderr: { sha256: sha256Tag(stderrText), bytes: Buffer.byteLength(stderrText) },
      evidenceIds: [],
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 },
      kill: null,
      ...(errorSig ? { errorSig } : {}),
    },
    { sessionId, runId },
  );
  emit('expectation.evaluated', { actionId, verdict, matched: [], unmatched: [], evaluator: 'rsi-eval/0.1' }, { sessionId, runId });
}

/** 只补 action.executed + expectation.evaluated（用于已手工注册的 in-flight 动作）。 */
export function emitActionResult(emit, {
  actionId,
  sessionId = 'ses-test',
  runId = 'run-test',
  verdict = 'met',
  outcome = 'completed',
  exitCode = 0,
  stdoutText = '',
  stderrText = '',
  errorSig,
}) {
  emit(
    'action.executed',
    {
      actionId,
      tool: 'bash',
      outcome,
      exitCode,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 1,
      argv: null,
      cwd: process.cwd(),
      stdout: { sha256: sha256Tag(stdoutText), bytes: Buffer.byteLength(stdoutText) },
      stderr: { sha256: sha256Tag(stderrText), bytes: Buffer.byteLength(stderrText) },
      evidenceIds: [],
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 },
      kill: null,
      ...(errorSig ? { errorSig } : {}),
    },
    { sessionId, runId },
  );
  emit('expectation.evaluated', { actionId, verdict, matched: [], unmatched: [], evaluator: 'rsi-eval/0.1' }, { sessionId, runId });
}

/** 直接以动作环境跑一条 bash 命令（用于经 PATH/shim 调用工具）。 */
export function runBashCommand(ws, bashPath, actionId, command, { sessionId = 'ses-test', runId = 'run-test' } = {}) {
  const env = buildActionEnv({
    workspace: ws,
    command,
    sessionId,
    runId,
    actionId,
    pidFile: path.join(ws, '.rsi', 'tmp', 'pids', `${actionId}.pid`),
    dataDir: path.join(ws, '.rsi'),
    bashPath,
    config: { model: { apiKeyEnv: '__RSI_TEST_NO_KEY__' }, bash: { envAllowlist: [] } },
    rsiHome: path.join(ws, '.rsi-home'),
    rsiRoot: REPO_ROOT,
    modes: [],
    toolResolutionPath: path.join(ws, '.rsi', 'tmp', 'resolve', `${actionId}.json`),
  });
  return spawnSync(bashPath, ['--noprofile', '--norc', '-c', command], { cwd: ws, env, encoding: 'utf8' });
}

/**
 * 直接驱动工具调用：写 action.registered → 写解析表 → 跑 bash → 写 executed/evaluated → 消费请求。
 * 返回 {actionId, runResult, events}
 */
export async function invokeToolAction(engine, emit, ws, bashPath, {
  command,
  verdict = 'met',
  sessionId = 'ses-test',
  runId = 'run-test',
  actionId,
  outcome = 'completed',
  exitCode = 0,
} = {}) {
  const aid = actionId ?? `act-${engine.ledgerPrefix}-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;
  emit(
    'action.registered',
    {
      actionId: aid,
      turn: 1,
      callIndex: 0,
      callId: `call-${aid}`,
      tool: 'bash',
      args: { command, expect: { statement: 'x' }, cwd: null, timeoutMs: 30000 },
      cwd: ws,
      timeoutMs: 30000,
      envDigest: sha256Tag('env'),
    },
    { sessionId, runId },
  );
  engine.writeResolve({ actionId: aid, sessionId, runId });
  const r = runBashCommand(ws, bashPath, aid, command, { sessionId, runId });
  emit(
    'action.executed',
    {
      actionId: aid,
      tool: 'bash',
      outcome,
      exitCode: r.status,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 1,
      argv: null,
      cwd: ws,
      stdout: { sha256: sha256Tag(r.stdout ?? ''), bytes: Buffer.byteLength(r.stdout ?? '') },
      stderr: { sha256: sha256Tag(r.stderr ?? ''), bytes: Buffer.byteLength(r.stderr ?? '') },
      evidenceIds: [],
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 },
      kill: null,
    },
    { sessionId, runId },
  );
  emit('expectation.evaluated', { actionId: aid, verdict, matched: [], unmatched: [], evaluator: 'rsi-eval/0.1' }, { sessionId, runId });
  await engine.testHooks.consumeRequests();
  return { actionId: aid, runResult: r, events: eventsOf(ws) };
}

export { submitRequest, REPO_ROOT };
