#!/usr/bin/env node
// 工具 runner（docs/m1a-contract.md §6.2、§6.4、§13.3）：
//   tool-run.mjs --tool <name> [args...]                 动作内经 shim 调用，读解析表
//   tool-run.mjs --verify <dir> --name <name> -- <args...>  验证直调（不记使用）
// 只启动 entry 子进程，不写账本/工具状态；结束时写 tool.invoked 请求（验证模式不写）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { verifyVersionDir, checkRequires, RESOLVE_SCHEMA } from '../kernel/tools.mjs';
import { toolErrorSig } from '../kernel/signature.mjs';
import { canonicalize } from '../kernel/ledger.mjs';

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.tmp-${path.basename(file)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const text = `${canonicalize(obj)}\n`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function makeRequestId() {
  const us = `${Date.now()}${String(process.hrtime.bigint() % 1000000n).padStart(6, '0')}`.slice(0, 16).padStart(16, '0');
  return `req-${us}-${crypto.randomBytes(4).toString('hex')}`;
}

function parseNormalArgs(argv) {
  if (argv[0] !== '--tool' || argv.length < 2) return null;
  return { name: argv[1], childArgs: argv.slice(2) };
}

function parseVerifyArgs(argv) {
  // --verify <dir> --name <name> [--verify-state <state>] -- <args...>
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const childArgs = sep === -1 ? [] : argv.slice(sep + 1);
  let dir = null;
  let name = null;
  let state = 'candidate';
  let manifestSha256 = null;
  let filesSha256 = null;
  for (let i = 0; i < head.length; i += 1) {
    const a = head[i];
    if (a === '--verify') {
      dir = head[i + 1] ?? null;
      i += 1;
    } else if (a === '--name') {
      name = head[i + 1] ?? null;
      i += 1;
    } else if (a === '--verify-state') {
      state = head[i + 1] ?? 'candidate';
      i += 1;
    } else if (a === '--verify-manifest-sha') {
      manifestSha256 = head[i + 1] ?? null;
      i += 1;
    } else if (a === '--verify-files-sha') {
      filesSha256 = head[i + 1] ?? null;
      i += 1;
    } else {
      return null;
    }
  }
  if (!dir || !name) return null;
  return { dir, name, state, manifestSha256, filesSha256, childArgs };
}

function readResolve(ws, actionId) {
  const file = path.join(ws, '.rsi', 'tmp', 'resolve', `${actionId}.json`);
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!obj || obj.schema !== RESOLVE_SCHEMA) return null;
    if (obj.actionId !== actionId) return null;
    if (!obj.tools || typeof obj.tools !== 'object') return null;
    return obj;
  } catch {
    return null;
  }
}

function fail(msg) {
  try {
    process.stderr.write(`${msg}\n`);
  } catch {
    /* ignore */
  }
}

async function runChild({ cmd, args, cwd, env, timeoutMs, workspace, toolName, pgidFile = null }) {
  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const result = {
    outcome: 'completed',
    exitCode: null,
    signal: null,
    durationMs: 0,
    startedAt,
    endedAt: startedAt,
    stderrText: '',
    stdoutBytes: 0,
    spawnError: null,
    timedOut: false,
    startupFailure: false,
  };
  let child;
  try {
    child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['inherit', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (err) {
    result.outcome = 'spawn_error';
    result.exitCode = 127;
    result.spawnError = err?.message ?? String(err);
    result.durationMs = Date.now() - startMs;
    result.endedAt = new Date().toISOString();
    return result;
  }
  // C4：POSIX 下工具 entry 在新进程组里运行；把 pgid 登记给内核（动作结束/取消时组杀），
  // 并安装信号处理器：tool-run 被 SIGTERM/SIGINT 时先杀自己的工具组。
  if (process.platform !== 'win32' && child.pid && typeof pgidFile === 'string' && pgidFile) {
    try {
      fs.mkdirSync(path.dirname(pgidFile), { recursive: true });
      fs.writeFileSync(pgidFile, `${JSON.stringify({ pgid: child.pid, pid: child.pid, tool: toolName ?? null, createdAt: new Date().toISOString() })}\n`, 'utf8');
    } catch {
      /* 登记失败仍由信号处理器兜底 */
    }
  }
  const signalHandlers = [];
  const removeSignalHandlers = () => {
    for (const [sig, fn] of signalHandlers) {
      try {
        process.removeListener(sig, fn);
      } catch {
        /* ignore */
      }
    }
    signalHandlers.length = 0;
  };
  if (process.platform !== 'win32') {
    for (const [sig, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) {
      const fn = () => {
        try {
          killTree(child);
        } finally {
          removeSignalHandlers();
          process.exit(code);
        }
      };
      signalHandlers.push([sig, fn]);
      process.on(sig, fn);
    }
  }
  let stderrBuf = '';
  const maxBuf = 512 * 1024;
  child.stdout.on('data', (chunk) => {
    result.stdoutBytes += chunk.length;
    try {
      process.stdout.write(chunk);
    } catch {
      /* ignore */
    }
  });
  child.stderr.on('data', (chunk) => {
    if (stderrBuf.length < maxBuf) stderrBuf += chunk.toString('utf8').slice(0, maxBuf - stderrBuf.length);
    try {
      process.stderr.write(chunk);
    } catch {
      /* ignore */
    }
  });
  let spawnErr = null;
  const spawnErrorPromise = new Promise((resolve) => {
    child.once('error', (err) => {
      spawnErr = err;
      resolve();
    });
  });
  let timer = null;
  let timedOut = false;
  const closePromise = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, timeoutMs);
  await Promise.race([closePromise, spawnErrorPromise]);
  if (spawnErr && result.exitCode === null && !child.pid) {
    clearTimeout(timer);
    removeSignalHandlers();
    result.outcome = 'spawn_error';
    result.exitCode = 127;
    result.spawnError = spawnErr.message;
    result.durationMs = Date.now() - startMs;
    result.endedAt = new Date().toISOString();
    return result;
  }
  const closed = await closePromise;
  clearTimeout(timer);
  removeSignalHandlers();
  result.durationMs = Date.now() - startMs;
  result.endedAt = new Date().toISOString();
  result.stderrText = stderrBuf;
  result.signal = closed.signal ?? null;
  if (timedOut) {
    result.outcome = 'timeout';
    result.exitCode = null;
  } else if (closed.signal) {
    result.outcome = 'spawn_error';
    result.exitCode = null;
    result.startupFailure = true;
  } else {
    result.outcome = 'completed';
    result.exitCode = closed.code;
  }
  void workspace;
  void toolName;
  return result;
}

function killTree(child) {
  try {
    if (process.platform !== 'win32') {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    } else if (child.pid) {
      // Windows：taskkill 终止整棵进程树；同步等待，随后兜底 child.kill。
      const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      if (r.error) child.kill();
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

async function normalMode({ name, childArgs }) {
  const actionId = process.env.RSI_ACTION_ID || '';
  const ws = path.resolve(process.env.RSI_WORKSPACE || process.cwd());
  if (!actionId) {
    fail('tool-run: 缺少 RSI_ACTION_ID（只能由内核动作内的 shim 调用）');
    return 127;
  }
  const resolve = readResolve(ws, actionId);
  if (!resolve) {
    fail(`tool-run: 找不到或无法解析本动作的工具解析表（action=${actionId}）`);
    return 127;
  }
  const entry = resolve.tools[name];
  if (!entry) {
    if (resolve.conflicts && resolve.conflicts[name]) {
      const c = resolve.conflicts[name];
      const lines = [`[rsi] TOOL_NAME_CONFLICT name=${name}`];
      for (const cand of Array.isArray(c.candidates) ? c.candidates : []) {
        lines.push(
          `  - layer=${cand.layer ?? '?'} modes=${Array.isArray(cand.modes) && cand.modes.length ? cand.modes.join(',') : '-'} version=${cand.version ?? '?'} manifestSha256=${cand.manifestSha256 ?? '?'} snapshot=${cand.snapshotSha256 ?? cand.snapshot ?? '?'}`,
        );
      }
      lines.push("resolve: disable a mode, retag a binding, or publish a workspace override; see 'rsi tools --json'");
      fail(lines.join('\n'));
      return 65;
    }
    fail(`tool-run: 工具 ${name} 在当前动作的解析表中不可用（未发布/未激活/已退休）`);
    return 127;
  }
  const state = entry.state;
  if (state !== 'trial' && state !== 'stable') {
    fail(`tool-run: 工具 ${name} 状态 ${state} 不可调用`);
    return 127;
  }
  const version = entry.version;
  const depth = Number(process.env.RSI_TOOL_DEPTH || '0');
  if (!Number.isFinite(depth) || depth >= 8) {
    fail(`tool-run: 工具嵌套深度超过上限（RSI_TOOL_DEPTH=${process.env.RSI_TOOL_DEPTH ?? ''}）`);
    return 127;
  }
  const requestId = makeRequestId();
  const invocation = {
    requestId,
    version,
    stateAtInvoke: state,
    registryRevision: entry.registryRevision ?? resolve.registryRevision ?? null,
  };
  const writeInvocation = (payloadExtra) => {
    if (childArgs[0] === '--help' || childArgs[0] === '-h') return;
    const payload = {
      tool: name,
      version,
      stateAtInvoke: state,
      outcome: payloadExtra.outcome,
      exitCode: payloadExtra.exitCode ?? null,
      durationMs: payloadExtra.durationMs ?? 0,
      startedAt: payloadExtra.startedAt ?? null,
      endedAt: payloadExtra.endedAt ?? null,
      errorSig: payloadExtra.errorSig ?? null,
      depth,
      registryRevision: invocation.registryRevision,
      layer: entry.layer === 'global' ? 'global' : 'workspace',
      scope: entry.layer === 'global' ? 'global' : 'workspace',
      ...(payloadExtra.startupFailure ? { startupFailure: true } : {}),
    };
    const req = {
      schema: 'rsi.request/1',
      requestId,
      kind: 'tool.invoked',
      createdAt: new Date().toISOString(),
      origin: {
        ...(resolve.sessionId ? { sessionId: resolve.sessionId } : {}),
        ...(resolve.runId ? { runId: resolve.runId } : {}),
        actionId,
        agentId: 'main',
      },
      payload,
    };
    try {
      atomicWriteJson(path.join(ws, '.rsi', 'requests', `${requestId}.json`), req);
    } catch (err) {
      fail(`tool-run: 写 tool.invoked 请求失败：${err.message}`);
    }
  };

  const vd = verifyVersionDir({
    ws,
    name,
    version,
    ...(typeof entry.versionDir === 'string' && entry.versionDir ? { dir: entry.versionDir } : {}),
    checkDependencies: false,
    expected: {
      manifestSha256: entry.manifestSha256 ?? null,
      filesSha256: entry.filesSha256 ?? null,
    },
  });
  if (!vd.ok) {
    fail(`tool-run: 工具 ${name}@${version} 完整性校验失败（tampered，不执行）：${vd.errors.join('；')}`);
    writeInvocation({ outcome: 'tampered', exitCode: 127, durationMs: 0, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), errorSig: null });
    return 127;
  }
  const missing = checkRequires(vd.manifest);
  if (missing.length > 0) {
    fail(`tool-run: 工具 ${name}@${version} 依赖不满足：${missing.join('；')}`);
    const now = new Date().toISOString();
    writeInvocation({ outcome: 'spawn_error', exitCode: 127, durationMs: 0, startedAt: now, endedAt: now, errorSig: null });
    return 127;
  }
  if (state === 'trial') {
    try {
      fs.writeSync(2, `[trial] ${name}@${version}\n`);
    } catch {
      /* ignore */
    }
  }
  const nodePath = resolve.nodePath || process.execPath;
  const bashPath = resolve.bashPath || 'bash';
  const cmd = vd.manifest.runtime === 'bash' ? bashPath : nodePath;
  const args = vd.manifest.runtime === 'bash' ? ['--noprofile', '--norc', vd.entryPath, ...childArgs] : [vd.entryPath, ...childArgs];
  const childEnv = {
    ...process.env,
    RSI_TOOL_NAME: name,
    RSI_TOOL_VERSION: version,
    RSI_TOOL_STATE: state,
    RSI_TOOL_DEPTH: String(depth + 1),
    RSI_TOOL_INVOCATION_ID: requestId,
  };
  const pgidFile = path.join(ws, '.rsi', 'tmp', 'tool-pgids', `${actionId}-${requestId}.json`);
  const r = await runChild({
    cmd,
    args,
    cwd: process.cwd(),
    env: childEnv,
    timeoutMs: vd.manifest.timeoutMs,
    workspace: ws,
    toolName: name,
    pgidFile,
  });
  const success = r.outcome === 'completed' && r.exitCode === 0;
  const errorSig = toolErrorSig({
    tool: name,
    stderrText: r.stderrText,
    workspace: ws,
    outcome: r.outcome,
    exitCode: r.outcome === 'completed' ? r.exitCode : null,
    success,
  });
  writeInvocation({
    outcome: r.outcome,
    exitCode: r.exitCode ?? null,
    durationMs: r.durationMs,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    errorSig,
    startupFailure: r.startupFailure,
  });
  if (r.outcome === 'timeout') return 124;
  if (r.outcome === 'spawn_error') return r.exitCode === 127 && r.spawnError ? 127 : 1;
  return typeof r.exitCode === 'number' ? r.exitCode : 1;
}

async function verifyMode({ dir, name, state, manifestSha256, filesSha256, childArgs }) {
  const absDir = path.resolve(dir);
  const version = path.basename(absDir);
  const depth = Number(process.env.RSI_TOOL_DEPTH || '0');
  if (!Number.isFinite(depth) || depth >= 8) {
    fail(`tool-run: 验证直调嵌套深度超过上限`);
    return 127;
  }
  const vd = verifyVersionDir({
    ws: process.cwd(),
    name,
    version,
    dir: absDir,
    checkDependencies: true,
    expected: { manifestSha256, filesSha256 },
  });
  if (!vd.ok) {
    fail(`tool-run: 验证直调完整性/依赖校验失败（${name}@${version}，state=${state}）：${vd.errors.join('；')}`);
    return 127;
  }
  const nodePath = process.execPath;
  const bashPath = process.env.RSI_BASH_PATH || 'bash';
  const cmd = vd.manifest.runtime === 'bash' ? bashPath : nodePath;
  const args = vd.manifest.runtime === 'bash' ? ['--noprofile', '--norc', vd.entryPath, ...childArgs] : [vd.entryPath, ...childArgs];
  const childEnv = {
    ...process.env,
    RSI_TOOL_NAME: name,
    RSI_TOOL_VERSION: version,
    RSI_TOOL_STATE: state,
    RSI_TOOL_DEPTH: String(depth + 1),
  };
  const wsForPgid = path.resolve(process.env.RSI_WORKSPACE || process.cwd());
  const verifyId = process.env.RSI_VERIFY_ID || 'unknown';
  const pgidFile = path.join(wsForPgid, '.rsi', 'tmp', 'verify', verifyId, 'tool-pgids', `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`);
  const r = await runChild({
    cmd,
    args,
    cwd: process.cwd(),
    env: childEnv,
    timeoutMs: vd.manifest.timeoutMs,
    workspace: process.cwd(),
    toolName: name,
    pgidFile,
  });
  if (r.outcome === 'timeout') return 124;
  if (r.outcome === 'spawn_error') return r.exitCode === 127 ? 127 : 1;
  return typeof r.exitCode === 'number' ? r.exitCode : 1;
}

async function main(argv) {
  if (argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(
      '用法:\n  tool-run.mjs --tool <name> [args...]\n  tool-run.mjs --verify <版本目录> --name <name> [--verify-state candidate|baseline] -- [args...]\n',
    );
    return 0;
  }
  if (argv[0] === '--verify') {
    const parsed = parseVerifyArgs(argv);
    if (!parsed) {
      fail('tool-run: --verify 参数不合法');
      return 2;
    }
    return verifyMode(parsed);
  }
  const parsed = parseNormalArgs(argv);
  if (!parsed) {
    fail('tool-run: 用法错误（需要 --tool <name>）');
    return 2;
  }
  return normalMode(parsed);
}

const code = await main(process.argv.slice(2));
process.exitCode = code;
