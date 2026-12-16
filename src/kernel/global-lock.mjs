// M1c 全局锁：<RSI_HOME>/locks/global.lock/（租约 + fencing + 陈旧锁原子接管）。
// 契约：docs/m1cd-contract.md §2.3。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

export class GlobalLockBusyError extends Error {
  constructor(message, owner = null) {
    super(message);
    this.name = 'GlobalLockBusyError';
    this.code = 'GLOBAL_LOCK_BUSY';
    this.owner = owner;
  }
}

export class GlobalLockLostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GlobalLockLostError';
    this.code = 'GLOBAL_LOCK_LOST';
  }
}

export class GlobalPathUnsafeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GlobalPathUnsafeError';
    this.code = 'GLOBAL_PATH_UNSAFE';
  }
}

export const GLOBAL_LOCK_GRACE_MS = 2000;
export const DEFAULT_LOCK_LEASE_MS = 10000;
export const DEFAULT_LOCK_WAIT_MS = 2000;

export function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, Math.max(0, ms));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/**
 * 路径安全：RSI_HOME 及其已存在的祖先/子目录不得是符号链接（防止越界写）。
 * 只检查已存在组件；不创建任何东西。
 */
export function assertSafeGlobalPath(target) {
  if (typeof target !== 'string' || target.trim() === '') throw new GlobalPathUnsafeError('全局路径为空');
  const abs = path.resolve(target);
  const chain = [];
  let cur = abs;
  for (;;) {
    chain.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const p of chain) {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw new GlobalPathUnsafeError(`无法检查全局路径组件 ${p}：${err.message}`);
    }
    if (st.isSymbolicLink()) {
      throw new GlobalPathUnsafeError(`全局路径含符号链接，拒绝越界访问：${p}`);
    }
  }
  return abs;
}

export function globalLockDir(rsiHome) {
  return path.join(path.resolve(rsiHome), 'locks', 'global.lock');
}

/**
 * 检查 RSI_HOME 内受管子路径（逐级已存在组件）。任一级为符号链接/junction 即拒绝。
 * 返回拼接后的绝对路径；目标及子级不存在时提前停止（不创建任何东西）。
 */
export function assertSafeGlobalSubpath(rsiHome, ...segments) {
  const home = assertSafeGlobalPath(rsiHome);
  let cur = home;
  for (const seg of segments) {
    if (typeof seg !== 'string' || seg === '' || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      throw new GlobalPathUnsafeError(`全局子路径段不合法：${String(seg)}`);
    }
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw new GlobalPathUnsafeError(`无法检查全局子路径 ${cur}：${err.message}`);
    }
    if (st.isSymbolicLink()) {
      throw new GlobalPathUnsafeError(`全局受管子树含符号链接，拒绝越界访问：${cur}`);
    }
  }
  return cur;
}

function removeDirQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function readOwner(lockDir) {
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (typeof obj.token !== 'string' || !Number.isInteger(obj.pid) || typeof obj.hostname !== 'string') return null;
    if (typeof obj.leaseUntil !== 'string' || typeof obj.acquiredAt !== 'string') return null;
    if (typeof obj.fence !== 'number' || !Number.isInteger(obj.fence)) return null;
    return obj;
  } catch {
    return null;
  }
}

/** 读取锁 owner（失败/不存在返回 null，不抛错）。 */
export function readOwnerSafe(lockDir) {
  return readOwner(lockDir);
}

function lockDirAgeMs(lockDir, nowMs) {
  try {
    return nowMs - fs.statSync(lockDir).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY']);

function writeOwnerAtomic(lockDir, owner) {
  const file = path.join(lockDir, 'owner.json');
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const tmp = path.join(lockDir, `.owner.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, `${JSON.stringify(owner)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      if (!RENAME_RETRY_CODES.has(err?.code) || attempt === 39) throw err;
      // Windows：另一个写者正在读 owner.json 时，替换重命名可能短暂失败。
      sleepSync(Math.min(25, 3 + attempt * 2));
    }
  }
  throw new Error('writeOwnerAtomic 重试耗尽');
}

function readOwnerStable(lockDir) {
  let cur = readOwner(lockDir);
  for (let attempt = 0; !cur && attempt < 8; attempt += 1) {
    sleepSync(2 + attempt);
    cur = readOwner(lockDir);
  }
  return cur;
}

/**
 * 获取全局锁。返回句柄：{token, dir, owner, fence, renew(ms), setFence(n), updateOwner(), release(), stillOwned(), assertOwned()}。
 * 拿不到活锁会等待到 waitMs 再抛 GlobalLockBusyError。
 */
export function acquireGlobalLock({
  rsiHome,
  leaseMs = DEFAULT_LOCK_LEASE_MS,
  waitMs = DEFAULT_LOCK_WAIT_MS,
  now = () => Date.now(),
  token: fixedToken = null,
} = {}) {
  if (typeof rsiHome !== 'string' || rsiHome.trim() === '') throw new GlobalLockBusyError('缺少 rsiHome');
  const home = assertSafeGlobalPath(rsiHome);
  const locksDir = path.join(home, 'locks');
  const lockDir = path.join(locksDir, 'global.lock');
  const hostname = os.hostname();
  const token = fixedToken ?? crypto.randomBytes(16).toString('hex');
  const startWall = now();
  const deadline = startWall + Math.max(0, waitMs);

  const makeHandle = () => {
    let released = false;
    let lost = false;
    const owner = readOwner(lockDir) ?? {};
    const handle = {
      token,
      dir: lockDir,
      rsiHome: home,
      get fence() {
        return handle._fence;
      },
      _fence: -1,
      owner,
      renew(ms = leaseMs) {
        if (released || lost) return false;
        const cur = readOwnerStable(lockDir);
        if (!cur || cur.token !== token) {
          lost = true;
          return false;
        }
        const t = now();
        cur.leaseUntil = new Date(t + ms).toISOString();
        cur.fence = handle._fence;
        try {
          writeOwnerAtomic(lockDir, cur);
          Object.assign(owner, cur);
          return true;
        } catch {
          lost = true;
          return false;
        }
      },
      setFence(n) {
        handle._fence = n;
        return handle.renew();
      },
      updateOwner(patch = {}) {
        if (released || lost) return false;
        const cur = readOwnerStable(lockDir);
        if (!cur || cur.token !== token) {
          lost = true;
          return false;
        }
        Object.assign(cur, patch, { fence: handle._fence });
        try {
          writeOwnerAtomic(lockDir, cur);
          Object.assign(owner, cur);
          return true;
        } catch {
          lost = true;
          return false;
        }
      },
      stillOwned() {
        if (released || lost) return false;
        const cur = readOwnerStable(lockDir);
        if (!cur || cur.token !== token) {
          lost = true;
          return false;
        }
        if (Date.parse(cur.leaseUntil) <= now()) {
          lost = true;
          return false;
        }
        return true;
      },
      assertOwned() {
        if (!handle.stillOwned()) throw new GlobalLockLostError('全局锁已丢失（被接管或租约过期）');
      },
      lost() {
        return lost;
      },
      release() {
        if (released) return;
        released = true;
        try {
          const cur = readOwner(lockDir);
          if (cur && cur.token === token) {
            // 原子重命名后删除，避免删到别人新拿到的锁。
            const rel = path.join(locksDir, `global.lock.released-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
            try {
              fs.renameSync(lockDir, rel);
              removeDirQuiet(rel);
            } catch {
              // rename 失败后重读 owner：只有仍确认是自己的 token 才允许删除，绝不强删别人的锁。
              const again = readOwner(lockDir);
              if (again && again.token === token) removeDirQuiet(lockDir);
            }
          }
        } catch {
          /* 释放失败不掩盖调用方结果；崩溃由租约接管 */
        }
      },
    };
    return handle;
  };

  for (;;) {
    // RSI_HOME/locks 不得是符号链接（包含被替换的情况）。
    assertSafeGlobalSubpath(home, 'locks');
    fs.mkdirSync(locksDir, { recursive: true });
    // 再次确认锁目录本身不是符号链接（例如被替换）。
    try {
      const st = fs.lstatSync(lockDir);
      if (st.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局锁路径是符号链接：${lockDir}`);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    // 领取：候选目录写 owner.json（fence=-1），rename 到 global.lock。
    let candidate = null;
    try {
      candidate = fs.mkdtempSync(path.join(locksDir, 'global.lock.candidate-'));
      const t = now();
      const owner = {
        token,
        pid: process.pid,
        hostname,
        acquiredAt: new Date(t).toISOString(),
        leaseUntil: new Date(t + leaseMs).toISOString(),
        fence: -1,
      };
      const fd = fs.openSync(path.join(candidate, 'owner.json'), 'w');
      try {
        fs.writeFileSync(fd, `${JSON.stringify(owner)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      let claimed = false;
      try {
        fs.renameSync(candidate, lockDir);
        claimed = true;
      } catch (err) {
        removeDirQuiet(candidate);
        candidate = null;
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'ENOENT'].includes(err?.code)) throw err;
      }
      if (claimed) {
        const h = makeHandle();
        h.setFence(-1);
        return h;
      }
    } catch (err) {
      if (candidate) removeDirQuiet(candidate);
      if (err instanceof GlobalPathUnsafeError) throw err;
      throw err;
    }

    const observed = readOwnerStable(lockDir);
    const t = now();
    let canSteal = false;
    let stealReason = '';
    if (observed) {
      const lease = Date.parse(observed.leaseUntil);
      const aliveSameHost = observed.hostname === hostname && pidAlive(observed.pid);
      if (aliveSameHost && Number.isFinite(lease) && t < lease) {
        canSteal = false;
      } else if (Number.isFinite(lease) && lease <= t) {
        canSteal = true;
        stealReason = 'lease_expired';
      } else if (observed.hostname === hostname && !pidAlive(observed.pid)) {
        canSteal = true;
        stealReason = 'pid_dead';
      } else {
        canSteal = false;
      }
    } else {
      const age = lockDirAgeMs(lockDir, t);
      if (age > GLOBAL_LOCK_GRACE_MS) {
        canSteal = true;
        stealReason = 'owner_unparsable';
      }
    }

    if (canSteal) {
      const staleDir = path.join(locksDir, `global.lock.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      let moved = false;
      try {
        fs.renameSync(lockDir, staleDir);
        moved = true;
      } catch (err) {
        if (!['ENOENT', 'EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(err?.code)) throw err;
      }
      if (moved) {
        const after = readOwner(staleDir);
        if (observed && (!after || after.token !== observed.token)) {
          // rename 后 token 变了：不删，尽量还原。
          try {
            if (!fs.existsSync(lockDir)) fs.renameSync(staleDir, lockDir);
            else removeDirQuiet(staleDir);
          } catch {
            removeDirQuiet(staleDir);
          }
        } else {
          removeDirQuiet(staleDir);
        }
      }
      if (now() > deadline) throw new GlobalLockBusyError(`全局锁陈旧锁清理未完成（${stealReason}）`, observed);
      sleepSync(10);
      continue;
    }

    if (now() > deadline) {
      throw new GlobalLockBusyError('全局锁被占用，等待超时', observed);
    }
    sleepSync(Math.min(50, Math.max(10, Math.floor((deadline - now()) / 4) || 10)));
  }
}
