// 进程身份校验（B5）：避免 PID 复用后误杀无关进程。
// Linux: /proc/<pid>/stat starttime（boot 内唯一）；Windows: 进程 CreationDate（wmic/powershell）。
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

let selfStartIdCache = null;

function isWin() {
  return process.platform === 'win32';
}

function runWinQuery(args, timeout = 4000) {
  try {
    const r = spawnSync(args[0], args.slice(1), { encoding: 'utf8', windowsHide: true, timeout });
    if (r.status !== 0) return null;
    const out = String(r.stdout ?? '').trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function winStartTime(pid) {
  // wmic 在旧版 Windows 可用；失败回退 PowerShell CIM。
  const wmic = runWinQuery(['wmic', 'process', 'where', `ProcessId=${Number(pid)}`, 'get', 'CreationDate', '/value']);
  if (wmic) {
    const m = /CreationDate=([^\r\n]+)/.exec(wmic);
    if (m && m[1].trim()) return `win:${m[1].trim()}`;
  }
  const ps = runWinQuery([
    'powershell',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `try { (Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o') } catch { }`,
  ]);
  if (ps) return `win:${ps.trim()}`;
  return null;
}

function winCommandLine(pid) {
  const wmic = runWinQuery(['wmic', 'process', 'where', `ProcessId=${Number(pid)}`, 'get', 'CommandLine', '/value']);
  if (wmic) {
    const m = /CommandLine=([\s\S]+)/.exec(wmic);
    if (m && m[1].trim()) return m[1].trim().replace(/\r?\n/g, ' ');
  }
  const ps = runWinQuery([
    'powershell',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `try { (Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine } catch { }`,
  ]);
  return ps ? ps.trim() : null;
}

/** 平台进程启动标识；不可得返回 null。 */
export function processStartId(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return null;
  if (isWin()) return winStartTime(p);
  try {
    const stat = fs.readFileSync(`/proc/${p}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const rest = stat.slice(close + 2).trim().split(/\s+/);
    // /proc stat 第 3 字段 state 在 rest[0]；starttime 是第 22 字段 → rest[19]。
    const start = rest[19];
    return typeof start === 'string' && /^\d+$/.test(start) ? `linux:${start}` : null;
  } catch {
    return null;
  }
}

export function selfProcessStartId() {
  if (selfStartIdCache === null) selfStartIdCache = processStartId(process.pid);
  return selfStartIdCache;
}

/** 读取进程命令行（Linux /proc；Windows wmic/powershell）；不可得返回 null。 */
export function processCommandLine(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return null;
  if (isWin()) return winCommandLine(p);
  try {
    return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\u0000').join(' ').trim() || null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  const p = Number(pid);
  if (!Number.isInteger(p) || p <= 0) return false;
  try {
    process.kill(p, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 校验 pid 是否仍是“记录的那个 fork 子进程”。
 * 返回 {alive, verified, reason?}：alive=false 时无需 kill；verified=false 表示身份不符/不可验证，禁止 kill。
 */
export function verifyForkProcess({ pid, startId = null, forkId = null, childWs = null } = {}) {
  if (!pidAlive(pid)) return { alive: false, verified: false, reason: 'not_alive' };
  const currentStart = processStartId(pid);
  if (typeof startId === 'string' && startId.length > 0) {
    if (!currentStart) return { alive: true, verified: false, reason: 'identity_unavailable' };
    if (currentStart !== startId) return { alive: true, verified: false, reason: 'start_id_mismatch' };
    // startId 匹配时若还能读命令行，再确认它确实是目标 fork 子内核（防伪造 runtime 指向普通进程）。
    if (forkId) {
      const cmd = processCommandLine(pid);
      if (cmd) {
        const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase();
        const c = norm(cmd);
        if (!c.includes('--fork-child')) return { alive: true, verified: false, reason: 'not_fork_child' };
        if (forkId && !c.includes(norm(forkId))) return { alive: true, verified: false, reason: 'fork_id_mismatch' };
      }
    }
    return { alive: true, verified: true };
  }
  if (forkId) {
    const cmd = processCommandLine(pid);
    if (!cmd) return { alive: true, verified: false, reason: 'identity_unavailable' };
    const norm = (s) => String(s).replace(/\\/g, '/').toLowerCase();
    const c = norm(cmd);
    if (forkId && !c.includes(norm(forkId))) return { alive: true, verified: false, reason: 'fork_id_mismatch' };
    if (!c.includes('--fork-child')) return { alive: true, verified: false, reason: 'not_fork_child' };
    return { alive: true, verified: true };
  }
  return { alive: true, verified: false, reason: 'identity_unknown' };
}
