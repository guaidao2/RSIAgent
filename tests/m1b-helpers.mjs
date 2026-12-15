// M1b 测试共用工具：临时工作区、CLI 调用、脚本化模型、启动/经验辅助。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT, TMP_ROOT, CLI_PATH, makeTempDir, removeTempDir, localConfig } from './helpers.mjs';
import { inspectLedger, canonicalize, computeEventHash, GENESIS_PREV_HASH } from '../src/kernel/ledger.mjs';

export { REPO_ROOT, TMP_ROOT, CLI_PATH, makeTempDir, removeTempDir, localConfig };

export const bashCall = (callId, command, expect = { statement: 'x' }) => ({ callId, name: 'bash', arguments: { command, expect } });

export function makeWs(root, name) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  return ws;
}

export function eventsOf(ws, { full = false } = {}) {
  void full;
  return inspectLedger({ dir: path.join(ws, '.rsi') }).events;
}

export function ofType(events, type) {
  return events.filter((e) => e.type === type);
}

export function lastOf(events, type) {
  return [...events].reverse().find((e) => e.type === type) ?? null;
}

export function cleanCliEnv(ws, extra = {}) {
  const env = { ...process.env, RSI_HOME: path.join(ws, '.rsi-home'), RSI_MODEL_KEY: 'test-key' };
  delete env.RSI_ACTION_ID;
  delete env.RSI_WORKSPACE;
  delete env.RSI_SESSION_ID;
  delete env.RSI_RUN_ID;
  delete env.RSI_TUI;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export function runCli(args, { ws, cwd = null, actionId = undefined, extraEnv = {} } = {}) {
  const env = cleanCliEnv(ws, extraEnv);
  if (actionId !== undefined) env.RSI_ACTION_ID = actionId;
  return spawnSync(process.execPath, [CLI_PATH, ...args], { cwd: cwd ?? ws, env, encoding: 'utf8' });
}

export function scriptedActions(n, prefix = 'c', command = 'true') {
  return Array.from({ length: n }, (_, i) => ({ toolCalls: [bashCall(`${prefix}${i}`, command, { statement: '命令成功', assertions: [{ type: 'exit_eq', value: 0 }] })] }));
}

/** 在 .tmp 下复制一份可运行的安装根（node_modules 用符号链接/junction），用于内核漂移测试。 */
function copyDirManual(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) copyDirManual(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

export function copyInstallRoot(name) {
  const dest = path.join(TMP_ROOT, name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of ['src', 'prompts']) {
    copyDirManual(path.join(REPO_ROOT, rel), path.join(dest, rel));
  }
  for (const rel of ['manifest.json', 'package.json']) {
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(dest, rel));
  }
  const link = path.join(dest, 'node_modules');
  try {
    fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    copyDirManual(path.join(REPO_ROOT, 'node_modules'), link);
  }
  return dest;
}

/** 在复制根里跑一个最小 runAgent 子进程（不联网、用 scripted model）。返回 spawnSync 结果。 */
export function runScriptedInRoot(root, ws, { goal = '漂移测试', allowKernelDrift = false } = {}) {
  const script = `
import path from 'node:path';
import { runAgent } from './src/kernel/loop.mjs';
import { createScriptedModel } from './src/kernel/model.mjs';
const ws = process.argv[2];
const goal = process.argv[3];
const drift = process.argv[4] === '1';
const model = createScriptedModel([{ text: '完成' }]);
try {
  const r = await runAgent({ workspace: ws, config: { rsiHome: path.join(ws, '.rsi-home'), model: { provider: 'openai-compatible', model: 'test-model', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'RSI_MODEL_KEY' } }, model, goal, allowKernelDrift: drift });
  console.log(JSON.stringify({ status: r.status }));
} catch (err) {
  console.log(JSON.stringify({ error: err?.code ?? err?.name, message: err?.message }));
  process.exitCode = 1;
}
`;
  const runner = path.join(root, `.runner-${process.pid}-${Date.now()}.mjs`);
  fs.writeFileSync(runner, script, 'utf8');
  try {
    return spawnSync(process.execPath, [runner, ws, goal, allowKernelDrift ? '1' : '0'], { cwd: root, encoding: 'utf8' });
  } finally {
    try {
      fs.unlinkSync(runner);
    } catch {
      /* ignore */
    }
  }
}

/** 构造一个只含 genesis 的全局账本文件（返回 {file, ledgerId, events}）。 */
export function writeGlobalLedger(rsiHome, eventCount = 3) {
  const ledgerId = 'led-1234abcd';
  const prefix = ledgerId.slice(4);
  const lines = [];
  let prevHash = GENESIS_PREV_HASH;
  for (let i = 0; i < eventCount; i += 1) {
    const ev = {
      v: 1,
      seq: i,
      id: `evt-${prefix}-${String(i).padStart(8, '0')}`,
      ts: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      sessionId: null,
      runId: null,
      actor: { kind: 'kernel', id: 'global' },
      type: i === 0 ? 'ledger.genesis' : 'mode.registered',
      data: i === 0 ? { ledgerId, kind: 'global', schema: 'rsi.global.ledger/1', createdAt: new Date(2026, 0, 1).toISOString() } : { n: i },
      prevHash,
    };
    ev.hash = computeEventHash(ev);
    prevHash = ev.hash;
    lines.push(canonicalize(ev));
  }
  const dir = path.join(rsiHome, 'ledger');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events-000001.jsonl');
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return { file, ledgerId, lines };
}
