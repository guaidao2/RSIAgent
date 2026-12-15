// TUI 受信控制主机（M1e）：单实例 host；观察独立内核；空闲时消费启动类命令
// （session.new/run.resume 只 spawn 内核，由内核 boot 认领；session.close/plugin.* 调用受信控制事务）。
// host 自身不打开/追加/修复账本。契约：docs/m1e-contract.md §4.5。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectLedger } from '../kernel/ledger.mjs';
import { validateHumanObject, provenanceOf } from '../kernel/human-control.mjs';
import { resolveRestore } from '../kernel/restore.mjs';
import { runControlTransaction, kernelLockActive } from '../kernel/control-transaction.mjs';
import { runForkTransaction } from '../kernel/fork.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');
const RSI_PATH = path.join(THIS_DIR, 'rsi.mjs');

export function hostLockDir(workspace) {
  return path.join(path.resolve(workspace), '.rsi', 'locks', 'tui-host.lock');
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** 单实例 host 选举（mkdir 原子 + owner.json）；已有活 host 返回 null。 */
export function acquireHostLock(workspace) {
  const ws = path.resolve(workspace);
  const lockDir = hostLockDir(ws);
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  try {
    fs.mkdirSync(lockDir);
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let owner = null;
    try {
      owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    } catch {
      owner = null;
    }
    if (owner && owner.hostname === (await_hostname()) && pidAlive(owner.pid)) return null;
    // 陈旧 host 锁：确认 owner 已死或不可解析后清理再抢。
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.mkdirSync(lockDir);
    } catch {
      return null;
    }
  }
  const token = crypto.randomBytes(12).toString('hex');
  const owner = { pid: process.pid, hostname: await_hostname(), token, startedAt: new Date().toISOString() };
  try {
    fs.writeFileSync(path.join(lockDir, 'owner.json'), `${JSON.stringify(owner)}\n`, 'utf8');
  } catch {
    /* ignore */
  }
  return {
    lockDir,
    token,
    release() {
      try {
        const cur = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
        if (cur && cur.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

function await_hostname() {
  return os.hostname();
}

function humanDir(ws) {
  return path.join(path.resolve(ws), '.rsi', 'human');
}

function listHumanFiles(ws) {
  let names = [];
  try {
    names = fs.readdirSync(humanDir(ws)).filter((n) => /^cmd-\d{16}-[0-9a-f]{8}\.json$/.test(n)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const abs = path.join(humanDir(ws), n);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (!obj || typeof obj !== 'object' || typeof obj.kind !== 'string') continue;
      out.push({ file: n, abs, obj });
    } catch {
      /* 坏文件留给内核 quarantine */
    }
  }
  return out;
}

function moveToProcessed(ws, name) {
  const dir = humanDir(ws);
  const dst = path.join(dir, 'processed');
  try {
    fs.mkdirSync(dst, { recursive: true });
    fs.renameSync(path.join(dir, name), path.join(dst, name));
  } catch {
    /* ignore */
  }
}

/** 启动状态（TUI 通过 rsi status --json 读取，用来区分“已提交/已启动/启动失败”，不写账本）。 */
function writeHostState(workspace, state) {
  try {
    const dir = path.join(workspace, '.rsi', 'ui');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'host-state.json');
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const obj = { schema: 'rsi.ui-host/1', ...state, at: new Date().toISOString() };
    fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return obj;
  } catch {
    return null;
  }
}

function spawnKernel(args, { workspace, env, commandId = null, kind = null, onLog = () => {} } = {}) {
  let errFd = null;
  let logPath = null;
  try {
    const dir = path.join(workspace, '.rsi', 'ui', 'diagnostics');
    fs.mkdirSync(dir, { recursive: true });
    logPath = path.join(dir, 'tui-kernel.log');
    errFd = fs.openSync(logPath, 'a');
  } catch {
    errFd = null;
  }
  let child;
  try {
    child = spawn(process.execPath, [RSI_PATH, ...args], {
      cwd: workspace,
      env: { ...env, RSI_CLI: RSI_PATH },
      detached: true,
      stdio: ['ignore', errFd ?? 'ignore', errFd ?? 'ignore'],
      windowsHide: true,
    });
  } finally {
    if (errFd !== null) {
      try {
        fs.closeSync(errFd);
      } catch {
        /* ignore */
      }
    }
  }
  const fail = (reason, extra = {}) => {
    if (!commandId) return;
    writeHostState(workspace, { commandId, kind, status: 'failed', error: reason, ...(logPath ? { logPath } : {}), ...extra });
    onLog(`host: 内核启动失败 commandId=${commandId} kind=${kind}：${reason}`);
  };
  child.once('error', (err) => fail(String(err?.message ?? err)));
  child.once('exit', (code, signal) => {
    if (code === 0) return;
    if (code === null && !signal) return;
    fail(`内核退出 code=${code}${signal ? ` signal=${signal}` : ''}`, { exitCode: code, signal: signal ?? null });
  });
  child.unref();
  return child.pid;
}

/**
 * 启动 host 控制循环。返回 {stop(), lock}；若已有活 host 返回 null。
 * onLog: (msg) => void（诊断；不进模型上下文）。
 */
export function startTuiHost({ workspace, env = process.env, intervalMs = 250, onLog = () => {} } = {}) {
  const ws = path.resolve(workspace);
  const lock = acquireHostLock(ws);
  if (!lock) return null;
  const launched = new Map(); // commandId -> last spawn ms
  let stopped = false;
  let inFlight = false;

  const tick = async () => {
    if (stopped || inFlight) return;
    if (kernelLockActive(ws)) return; // 活跃内核会在边界消费；host 只观察
    inFlight = true;
    try {
      const files = listHumanFiles(ws).filter(({ obj }) => validateHumanObject(obj).ok && !['hint', 'run.pause', 'mode.set', 'stop', 'veto', 'experience.record', 'experience.retire', 'prompt.apply', 'prompt.rollback', 'memory.restore', 'tool.rollback', 'tool.retire'].includes(obj.kind));
      if (files.length === 0) return;
      const restore = resolveRestore({ workspace: ws });
      for (const { file, obj } of files) {
        if (stopped) break;
        if (kernelLockActive(ws)) break;
        const prov = provenanceOf(obj);
        const channel = prov.channel;
        const source = obj.source ?? (channel === 'ui' ? 'ui' : 'file');
        if (obj.kind === 'session.new') {
          const last = launched.get(obj.commandId) ?? 0;
          if (Date.now() - last < 5000) continue;
          const args = ['run', '--workspace', ws, '--goal', obj.payload.goal];
          launched.set(obj.commandId, Date.now());
          try {
            const pid = spawnKernel(args, { workspace: ws, env, commandId: obj.commandId, kind: 'session.new', onLog });
            writeHostState(ws, { commandId: obj.commandId, kind: 'session.new', status: 'spawned', pid });
            onLog(`host: 启动内核 session.new commandId=${obj.commandId} pid=${pid}`);
          } catch (err) {
            writeHostState(ws, { commandId: obj.commandId, kind: 'session.new', status: 'failed', error: String(err?.message ?? err) });
            onLog(`host: 启动内核失败：${err?.message ?? err}`);
          }
          return; // 一次只启动一个 run 子进程
        }
        if (obj.kind === 'run.resume') {
          const sid = obj.payload.sessionId ?? restore.sessionId ?? null;
          if (!sid) {
            onLog('host: run.resume 缺少可恢复会话（保留 pending）');
            continue;
          }
          const target = (restore.sessions ?? []).find((s) => s.sessionId === sid);
          if (!target) {
            onLog(`host: run.resume 会话不存在 ${sid}（保留 pending）`);
            continue;
          }
          if (target.closed) {
            onLog(`host: run.resume 会话已关闭 ${sid}（保留 pending）`);
            continue;
          }
          const last = launched.get(obj.commandId) ?? 0;
          if (Date.now() - last < 5000) continue;
          launched.set(obj.commandId, Date.now());
          try {
            const pid = spawnKernel(['run', '--workspace', ws, '--continue', '--session', sid], { workspace: ws, env, commandId: obj.commandId, kind: 'run.resume', onLog });
            writeHostState(ws, { commandId: obj.commandId, kind: 'run.resume', status: 'spawned', pid, sessionId: sid });
            onLog(`host: 启动内核 run.resume commandId=${obj.commandId} session=${sid} pid=${pid}`);
          } catch (err) {
            writeHostState(ws, { commandId: obj.commandId, kind: 'run.resume', status: 'failed', error: String(err?.message ?? err) });
            onLog(`host: 启动内核失败：${err?.message ?? err}`);
          }
          return;
        }
        if (obj.kind === 'session.close') {
          const sid = obj.payload.sessionId ?? restore.sessionId ?? null;
          if (!sid) continue;
          try {
            const res = await runControlTransaction({
              workspace: ws,
              command: 'session.close',
              args: { sessionId: sid, reason: obj.payload.reason ?? 'human_close', commandId: obj.commandId, channel, source, verified: false },
              rsiHome: env.RSI_HOME ?? null,
              installRoot: INSTALL_ROOT,
              env,
            });
            if (res.ok) moveToProcessed(ws, file);
            else onLog(`host: session.close 失败：${res.error?.message ?? 'unknown'}（保留 pending）`);
          } catch (err) {
            if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') break;
            onLog(`host: session.close 异常：${err?.message ?? err}`);
          }
          continue;
        }
        if (obj.kind.startsWith('plugin.')) {
          try {
            const res = await runControlTransaction({
              workspace: ws,
              command: obj.kind,
              args: { ...obj.payload, commandId: obj.commandId, channel, source, verified: false },
              rsiHome: env.RSI_HOME ?? null,
              installRoot: INSTALL_ROOT,
              env,
            });
            if (res.ok || res.error?.code !== 'unsupported_command') moveToProcessed(ws, file);
            else onLog(`host: ${obj.kind} 不支持：${res.error?.message ?? ''}`);
          } catch (err) {
            if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') break;
            onLog(`host: ${obj.kind} 异常：${err?.message ?? err}`);
          }
          continue;
        }
        if (['fork.create', 'fork.cancel', 'fork.pause', 'fork.resume', 'fork.archive', 'merge.propose', 'fork.merge.propose'].includes(obj.kind)) {
          try {
            const op = obj.kind === 'fork.merge.propose' ? 'merge.propose' : obj.kind;
            const res = await runForkTransaction({
              workspace: ws,
              op,
              payload: obj.payload ?? {},
              env,
              rsiHome: env.RSI_HOME ?? null,
              installRoot: INSTALL_ROOT,
              human: {
                commandId: obj.commandId,
                kind: obj.kind,
                channel,
                source,
                verified: false,
              },
            });
            if (res.ok) moveToProcessed(ws, file);
            else if (res.reason === 'unsupported_command') onLog(`host: ${obj.kind} 不支持`);
            else {
              moveToProcessed(ws, file);
              onLog(`host: ${obj.kind} 被拒绝：${res.reason ?? 'rejected'}`);
            }
          } catch (err) {
            if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') break;
            onLog(`host: ${obj.kind} 异常：${err?.message ?? err}`);
          }
          continue;
        }
      }
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    tick().catch((err) => onLog(`host tick 异常：${err?.message ?? err}`));
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  tick().catch(() => {});
  return {
    lock,
    stop() {
      stopped = true;
      clearInterval(timer);
      lock.release();
    },
  };
}

export { RSI_PATH, INSTALL_ROOT, inspectLedger };
