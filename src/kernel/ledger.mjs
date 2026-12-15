// 只追加 JSONL 事件账本（M0：单段 events-000001.jsonl，单写入者）。
// 契约：docs/architecture-v1.md §3.1–§3.4、§4.1、§4.2、§4.5。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

export const LEDGER_VERSION = 1;
export const GENESIS_PREV_HASH = `sha256:${'0'.repeat(64)}`;
export const LEDGER_DIR = 'ledger';
export const LEDGER_FILE = 'events-000001.jsonl';

export class LedgerError extends Error {
  constructor(message, code = 'LEDGER_ERROR') {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export class LedgerCorruptionError extends LedgerError {
  constructor(message, details = {}) {
    super(message, 'LEDGER_CORRUPT');
    this.name = 'LedgerCorruptionError';
    this.details = details;
    if (Number.isInteger(details.brokenAtSeq)) this.brokenAtSeq = details.brokenAtSeq;
  }
}

export class LockHeldError extends LedgerError {
  constructor(message, owner = null) {
    super(message, 'LOCK_HELD');
    this.name = 'LockHeldError';
    this.owner = owner;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isJsonObject(v) {
  if (!isPlainObject(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

// 按 Unicode 码点比较字符串（JS 默认 sort 按 UTF-16 code unit，和码点序在增补平面字符上不同）。
function compareByCodePoints(a, b) {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done && y.done) return 0;
    if (x.done) return -1;
    if (y.done) return 1;
    const cx = x.value.codePointAt(0);
    const cy = y.value.codePointAt(0);
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

/**
 * 规范化 JSON：对象键按 Unicode 码点排序、无多余空白、数组保持顺序。
 * 只接受 JSON 可表示的值；NaN/Infinity/undefined/函数/symbol/bigint/非普通对象一律拒绝，
 * 不做任何静默归一化（§3.2）。
 */
export function canonicalize(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new LedgerError(`canonicalize: 不接受非有限数 ${String(value)}`);
    return JSON.stringify(value);
  }
  if (t === 'object') {
    if (Array.isArray(value)) {
      const parts = [];
      for (let i = 0; i < value.length; i += 1) {
        if (value[i] === undefined) throw new LedgerError(`canonicalize: 数组第 ${i} 项是 undefined`);
        parts.push(canonicalize(value[i]));
      }
      return `[${parts.join(',')}]`;
    }
    if (!isJsonObject(value)) throw new LedgerError('canonicalize: 只接受普通对象（不接受 Date/Map/类实例等非 JSON 类型）');
    const keys = Object.keys(value).sort(compareByCodePoints);
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) throw new LedgerError(`canonicalize: 对象字段 ${JSON.stringify(k)} 是 undefined`);
      parts.push(`${JSON.stringify(k)}:${canonicalize(value[k])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new LedgerError(`canonicalize: 不支持的值类型 ${t}`);
}

/** 64 位小写十六进制 sha256（内部与 blob 文件名用）。 */
export function sha256Hex(data) {
  const h = crypto.createHash('sha256');
  if (typeof data === 'string') h.update(data, 'utf8');
  else h.update(data);
  return h.digest('hex');
}

/** 账本/事件里统一的带前缀哈希：sha256:<64hex>。 */
export function sha256Tag(data) {
  return `sha256:${sha256Hex(data)}`;
}

export function eventIdFor(ledgerPrefix, seq) {
  if (typeof ledgerPrefix !== 'string' || !/^[0-9a-f]{8}$/.test(ledgerPrefix)) throw new LedgerError('eventIdFor: ledgerPrefix 必须是 8 位小写 hex');
  if (!Number.isInteger(seq) || seq < 0) throw new LedgerError('eventIdFor: seq 必须是非负整数');
  return `evt-${ledgerPrefix}-${String(seq).padStart(8, '0')}`;
}

export function computeEventHash(event) {
  const { hash: _ignored, ...rest } = event;
  return `sha256:${sha256Hex(canonicalize(rest))}`;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ACTOR_KINDS = new Set(['kernel', 'agent', 'human']);
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const LEDGER_ID_RE = /^led-[0-9a-f]{8}$/;
const WORKSPACE_ID_RE = /^ws-[0-9a-f]{8}$/;

function buildEvent({ seq, ledgerPrefix, prevHash, sessionId, runId, actor, type, data, ts }) {
  const event = {
    v: LEDGER_VERSION,
    seq,
    id: eventIdFor(ledgerPrefix, seq),
    ts,
    sessionId: sessionId ?? null,
    runId: runId ?? null,
    actor,
    type,
    data,
    prevHash,
  };
  event.hash = computeEventHash(event);
  return event;
}

function validateEnvelope(ev, { seq, prevHash, ledgerPrefix, expectGenesis }) {
  const errs = [];
  if (!isPlainObject(ev)) return ['事件不是 JSON 对象'];
  if (ev.v !== LEDGER_VERSION) errs.push(`v 应为 ${LEDGER_VERSION}，实际 ${JSON.stringify(ev.v)}`);
  if (ev.seq !== seq) errs.push(`seq 应为 ${seq}，实际 ${JSON.stringify(ev.seq)}`);
  if (typeof ev.id !== 'string') errs.push('id 缺失或不是字符串');
  else if (ledgerPrefix && ev.id !== eventIdFor(ledgerPrefix, seq)) errs.push(`id 应为 ${eventIdFor(ledgerPrefix, seq)}`);
  if (typeof ev.ts !== 'string' || !ISO_RE.test(ev.ts)) errs.push('ts 不是带毫秒的 ISO-8601 UTC 时间');
  if (typeof ev.type !== 'string' || ev.type.length === 0) errs.push('type 缺失或为空');
  if (!isJsonObject(ev.data)) errs.push('data 不是普通对象');
  if (!isPlainObject(ev.actor) || !ACTOR_KINDS.has(ev.actor.kind) || typeof ev.actor.id !== 'string') errs.push('actor 不合法');
  if (ev.sessionId !== null && typeof ev.sessionId !== 'string') errs.push('sessionId 不合法');
  if (ev.runId !== null && typeof ev.runId !== 'string') errs.push('runId 不合法');
  if (ev.prevHash !== prevHash) errs.push('prevHash 与上一事件哈希不衔接');
  if (typeof ev.hash !== 'string' || !HASH_RE.test(ev.hash)) errs.push('hash 应为 sha256:<64位小写hex>');
  if (expectGenesis) {
    if (ev.seq !== 0) errs.push('genesis 的 seq 必须为 0');
    if (ev.type !== 'ledger.genesis') errs.push('第一条事件必须是 ledger.genesis');
    if (ev.sessionId !== null || ev.runId !== null) errs.push('genesis 的 sessionId/runId 必须为 null');
    if (ev.prevHash !== GENESIS_PREV_HASH) errs.push('genesis 的 prevHash 必须是 sha256:000…0');
    if (isJsonObject(ev.data)) {
      if (typeof ev.data.ledgerId !== 'string' || !LEDGER_ID_RE.test(ev.data.ledgerId)) errs.push('genesis.data.ledgerId 应为 led-<8hex>');
      if (ev.data.kind !== 'workspace' && ev.data.kind !== 'fork') errs.push('genesis.data.kind 应为 workspace|fork');
      if (typeof ev.data.workspaceId !== 'string' || !WORKSPACE_ID_RE.test(ev.data.workspaceId)) errs.push('genesis.data.workspaceId 应为 ws-<8hex>');
      if (typeof ev.data.createdAt !== 'string' || !ISO_RE.test(ev.data.createdAt)) errs.push('genesis.data.createdAt 缺失或格式不对');
      if (typeof ev.data.ledgerId === 'string' && LEDGER_ID_RE.test(ev.data.ledgerId) && typeof ev.id === 'string') {
        const expected = `evt-${ev.data.ledgerId.slice(4)}-00000000`;
        if (ev.id !== expected) errs.push(`genesis id 应为 ${expected}`);
      }
    }
  } else if (ev.type === 'ledger.genesis') {
    errs.push('ledger.genesis 只能出现在 seq 0');
  }
  if (errs.length === 0) {
    try {
      const want = computeEventHash(ev);
      if (ev.hash !== want) errs.push('hash 与内容不匹配（内容被改动或哈希未重算）');
    } catch (err) {
      errs.push(`内容无法规范化：${err.message}`);
    }
  }
  return errs;
}

function splitLedgerLines(buf) {
  const lines = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) {
      lines.push({ start: pos, end: buf.length, text: buf.subarray(pos).toString('utf8'), hasNewline: false });
      pos = buf.length;
    } else {
      lines.push({ start: pos, end: nl + 1, text: buf.subarray(pos, nl).toString('utf8'), hasNewline: true });
      pos = nl + 1;
    }
  }
  return lines;
}

/**
 * checkpoint 快启（架构 §3.4）：取最近合法 ledger.checkpoint 作锚，校验其自身 hash/链位置
 * 与锚点 upToSeq 事件，再从锚后做尾段校验；锚之前的事件只解析不重算（verify --full 才全链校验）。
 * 找不到合法 checkpoint 或前缀无法解析时返回 null，退回全量扫描。
 */
function tryCheckpointFast(buf) {
  const lines = splitLedgerLines(buf);
  const parsed = [];
  let limit = lines.length;
  let droppedBytes = 0;
  let tailReason = null;
  for (let i = 0; i < lines.length; i += 1) {
    try {
      parsed.push(JSON.parse(lines[i].text));
    } catch {
      if (i === lines.length - 1 && parsed.length > 0) {
        limit = i;
        droppedBytes = buf.length - lines[i].start;
        tailReason = lines[i].hasNewline ? 'invalid-tail' : 'truncated-tail';
        break;
      }
      return null;
    }
  }
  const genesis = parsed[0];
  if (!isPlainObject(genesis) || !isJsonObject(genesis.data) || typeof genesis.data.ledgerId !== 'string' || !LEDGER_ID_RE.test(genesis.data.ledgerId)) return null;
  const ledgerId = genesis.data.ledgerId;
  const ledgerPrefix = ledgerId.slice(4);
  for (let k = limit - 1; k >= 1; k -= 1) {
    const ev = parsed[k];
    if (!isPlainObject(ev) || ev.type !== 'ledger.checkpoint') continue;
    if (ev.v !== LEDGER_VERSION || ev.seq !== k || typeof ev.id !== 'string' || ev.id !== eventIdFor(ledgerPrefix, k)) continue;
    if (typeof ev.hash !== 'string' || !HASH_RE.test(ev.hash)) continue;
    if (typeof ev.prevHash !== 'string' || !HASH_RE.test(ev.prevHash)) continue;
    if (!isJsonObject(ev.data)) continue;
    // 链位置：checkpoint 的 prevHash 必须等于上一行事件的 hash（只读字段，不重算前缀链）
    const prevLine = k > 0 ? parsed[k - 1] : null;
    if (!isPlainObject(prevLine) || prevLine.hash !== ev.prevHash) continue;
    try {
      if (computeEventHash(ev) !== ev.hash) continue;
    } catch {
      continue;
    }
    const d = ev.data;
    if (!Number.isInteger(d.upToSeq) || d.upToSeq < 0 || d.upToSeq >= k) continue;
    if (typeof d.upToHash !== 'string' || !HASH_RE.test(d.upToHash)) continue;
    if (!Number.isInteger(d.eventCount) || d.eventCount < 1) continue;
    if (typeof d.createdAt !== 'string' || !ISO_RE.test(d.createdAt)) continue;
    const anchor = parsed[d.upToSeq];
    if (!isPlainObject(anchor) || anchor.hash !== d.upToHash) continue;
    try {
      if (computeEventHash(anchor) !== anchor.hash) continue;
    } catch {
      continue;
    }
    let prevHash = ev.hash;
    let ok = true;
    for (let j = k + 1; j < limit; j += 1) {
      const errs = validateEnvelope(parsed[j], { seq: j, prevHash, ledgerPrefix, expectGenesis: false });
      if (errs.length > 0) {
        ok = false;
        break;
      }
      prevHash = parsed[j].hash;
    }
    if (!ok) continue;
    const events = parsed.slice(0, limit);
    return {
      events,
      errors: [],
      goodEnd: limit > 0 ? lines[limit - 1].end : 0,
      droppedBytes,
      tailReason,
      ledgerId,
      ledgerPrefix,
      endsWithNewline: droppedBytes > 0 ? true : buf.length > 0 && buf[buf.length - 1] === 0x0a,
    };
  }
  return null;
}

/**
 * 扫描账本字节缓冲。返回：
 * - events：合法的完整事件
 * - goodEnd：最后一条合法事件结束处的字节偏移（不含被丢弃的残尾）
 * - droppedBytes / tailReason：仅最后一行可修复的残尾
 * - errors：不可修复的损坏（任意一条即拒绝启动）
 * opts.checkpointFast=true 时先尝试最近 checkpoint + 尾段校验（openLedger 用）；默认全链校验。
 */
export function scanLedgerBuffer(buf, { checkpointFast = false } = {}) {
  if (checkpointFast) {
    const fast = tryCheckpointFast(buf);
    if (fast) return fast;
  }
  const events = [];
  const errors = [];
  let goodEnd = 0;
  let droppedBytes = 0;
  let tailReason = null;
  let ledgerId = null;
  let ledgerPrefix = null;

  const lines = splitLedgerLines(buf);

  let prevHash = GENESIS_PREV_HASH;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isLast = i === lines.length - 1;
    let ev;
    try {
      ev = JSON.parse(line.text);
    } catch (err) {
      if (isLast && events.length > 0) {
        droppedBytes = buf.length - line.start;
        tailReason = line.hasNewline ? 'invalid-tail' : 'truncated-tail';
        break;
      }
      errors.push(`第 ${i + 1} 行不是合法 JSON：${err.message}`);
      break;
    }
    if (i === 0) {
      if (!isPlainObject(ev) || !isJsonObject(ev.data) || typeof ev.data.ledgerId !== 'string' || !LEDGER_ID_RE.test(ev.data.ledgerId)) {
        errors.push('第 1 行不是合法的 ledger.genesis（缺少 led-<8hex> ledgerId）');
        break;
      }
      ledgerId = ev.data.ledgerId;
      ledgerPrefix = ledgerId.slice(4);
    }
    const errs = validateEnvelope(ev, { seq: i, prevHash, ledgerPrefix, expectGenesis: i === 0 });
    if (errs.length > 0) {
      errors.push(`第 ${i + 1} 行校验失败：${errs.join('；')}`);
      break;
    }
    events.push(ev);
    prevHash = ev.hash;
    goodEnd = line.end;
  }

  return {
    events,
    errors,
    goodEnd,
    droppedBytes,
    tailReason,
    ledgerId,
    ledgerPrefix,
    endsWithNewline: buf.length > 0 && buf[buf.length - 1] === 0x0a,
  };
}

function writeAllSync(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const n = fs.writeSync(fd, buffer, offset, buffer.length - offset);
    if (!Number.isFinite(n) || n <= 0) throw new LedgerError('账本写入未推进');
    offset += n;
  }
}

function ledgerFilePath(dir) {
  return path.join(dir, LEDGER_DIR, LEDGER_FILE);
}

function nowIso(now) {
  const v = typeof now === 'function' ? now() : now;
  if (v === undefined || v === null) return new Date().toISOString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'number') return new Date(v).toISOString();
  if (typeof v === 'string') return new Date(v).toISOString();
  throw new LedgerError('now 必须是函数、Date、时间戳或 ISO 字符串');
}

// ---------------------------------------------------------------------------
// 工作区标识（.rsi/workspace.json）
// ---------------------------------------------------------------------------

export function workspaceJsonPath(workspace) {
  return path.join(path.resolve(workspace), '.rsi', 'workspace.json');
}

export function readWorkspaceFile(workspace) {
  try {
    const raw = fs.readFileSync(workspaceJsonPath(workspace), 'utf8');
    const obj = JSON.parse(raw);
    if (!isPlainObject(obj) || typeof obj.workspaceId !== 'string' || !WORKSPACE_ID_RE.test(obj.workspaceId)) return null;
    return obj;
  } catch {
    return null;
  }
}

/** 读取或创建 `<workspace>/.rsi/workspace.json`（ws-<8hex>）。 */
export function ensureWorkspace(workspace, { now } = {}) {
  const ws = path.resolve(workspace);
  const dataDir = path.join(ws, '.rsi');
  const existing = readWorkspaceFile(ws);
  if (existing) return existing;
  fs.mkdirSync(dataDir, { recursive: true });
  const obj = { workspaceId: `ws-${crypto.randomBytes(4).toString('hex')}`, createdAt: nowIso(now) };
  const file = path.join(dataDir, 'workspace.json');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    const again = readWorkspaceFile(ws);
    if (again) return again;
    throw err;
  }
  return obj;
}

// ---------------------------------------------------------------------------
// 工作区锁（<workspace>/.rsi/locks/kernel.lock/，原子 mkdir + owner.json）
// ---------------------------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export function workspaceLockDir(workspace) {
  return path.join(path.resolve(workspace), '.rsi', 'locks', 'kernel.lock');
}

export const LOCK_OWNER_GRACE_MS = 2000;

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function readLockOwner(lockDir) {
  try {
    const raw = fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8');
    const owner = JSON.parse(raw);
    if (!isPlainObject(owner)) return null;
    if (!Number.isInteger(owner.pid) || typeof owner.hostname !== 'string' || typeof owner.token !== 'string' || typeof owner.startedAt !== 'string') {
      return null;
    }
    return owner;
  } catch {
    return null;
  }
}

function lockDirAgeMs(lockDir) {
  try {
    return Date.now() - fs.statSync(lockDir).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function removeDirQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * 取工作区锁。原子领取：先在 locks/ 下 mkdtemp 私有候选目录并写好 owner.json，再
 * rename(candidate, kernel.lock)；rename 成功才算持锁。已有活锁抛 LockHeldError
 * （CLI 退出码 3）；只有 owner 可解析且 pid 已死才清 stale；owner 缺失按 mtime 宽限
 * LOCK_OWNER_GRACE_MS，绝不立即 steal。release 校验 token 后再删。
 * @returns {{path:string, owner:object, release:Function, isHeld:Function}}
 */
export function acquireWorkspaceLock(workspace, { now } = {}) {
  const ws = path.resolve(workspace);
  const locksDir = path.dirname(workspaceLockDir(ws));
  const lockDir = workspaceLockDir(ws);
  fs.mkdirSync(locksDir, { recursive: true });
  const token = crypto.randomBytes(16).toString('hex');
  const hostname = os.hostname();
  const owner = { pid: process.pid, hostname, startedAt: nowIso(now), token };
  const ownerFile = path.join(lockDir, 'owner.json');
  const deadline = Date.now() + LOCK_OWNER_GRACE_MS + 3000;

  const makeHandle = () => {
    let released = false;
    return {
      path: lockDir,
      owner,
      release() {
        if (released) return;
        released = true;
        try {
          const cur = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
          if (cur && cur.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          /* 锁已被清理或 owner 不可读：不误删别人的锁 */
        }
      },
      isHeld() {
        try {
          const cur = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
          return Boolean(cur && cur.token === token) && fs.existsSync(lockDir);
        } catch {
          return false;
        }
      },
    };
  };

  for (;;) {
    fs.mkdirSync(locksDir, { recursive: true });

    // 只有确认 kernel.lock 不存在时才尝试 rename 领取。POSIX 的 rename 允许用目录
    // 覆盖“空目录”，所以不能先 rename 再判断：那会在 lockDir 为空（旧算法/崩溃
    // 半成品）时直接覆盖，绕过 owner 缺失的 mtime 宽限。当前写法的候选目录在 rename
    // 前已经写好 owner.json；正常竞争者建出的 kernel.lock 必为非空目录，第二个
    // rename 会得到 ENOTEMPTY/EEXIST，不会互相覆盖。
    if (!fs.existsSync(lockDir)) {
      let candidate = null;
      try {
        candidate = fs.mkdtempSync(path.join(locksDir, 'kernel.lock.candidate-'));
        fs.writeFileSync(path.join(candidate, 'owner.json'), `${JSON.stringify(owner)}\n`, 'utf8');
      } catch (err) {
        if (candidate) removeDirQuiet(candidate);
        throw err;
      }

      let claimed = false;
      try {
        fs.renameSync(candidate, lockDir);
        claimed = true;
      } catch (err) {
        removeDirQuiet(candidate);
        const code = err && err.code;
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'ENOENT'].includes(code)) throw err;
        if (code === 'ENOENT') {
          if (Date.now() > deadline) throw new LockHeldError('无法获取工作区锁（locks 目录状态变化，稍后重试）');
          sleepSync(10);
          continue;
        }
        // 竞态：existsSync 之后别的进程建出了 lockDir；落到下面的现有锁检查。
      }
      if (claimed) return makeHandle();
    }

    const observed = readLockOwner(lockDir);
    if (observed) {
      if (observed.hostname !== hostname) {
        // 另一台主机的 owner 无法用本机 pid 判活；宁可拒绝，不做猜测性 steal。
        throw new LockHeldError(
          `工作区锁由另一台主机持有（host=${observed.hostname}, pid=${observed.pid}, startedAt=${observed.startedAt}）`,
          observed,
        );
      }
      if (pidAlive(observed.pid)) {
        throw new LockHeldError(`工作区已被另一个内核进程占用（pid=${observed.pid}, host=${observed.hostname}, startedAt=${observed.startedAt}）`, observed);
      }
      // 只有“owner 可解析 + pid 已死”才允许清 stale。
      const staleDir = path.join(locksDir, `kernel.lock.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      let stolen = false;
      try {
        fs.renameSync(lockDir, staleDir);
        stolen = true;
      } catch (stealErr) {
        if (!['ENOENT', 'EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(stealErr.code)) throw stealErr;
      }
      if (stolen) {
        const after = readLockOwner(staleDir);
        if (!after || after.token !== observed.token) {
          // rename 后 token 不是刚才看到的那把锁：绝不静默删掉，尽量还原。
          try {
            if (!fs.existsSync(lockDir)) fs.renameSync(staleDir, lockDir);
            else removeDirQuiet(staleDir);
          } catch {
            removeDirQuiet(staleDir);
          }
          if (Date.now() > deadline) throw new LockHeldError('陈旧锁清理与并发领取冲突，稍后重试', observed);
          continue;
        }
        removeDirQuiet(staleDir);
      }
      if (Date.now() > deadline) throw new LockHeldError('陈旧锁清理未完成，稍后重试', observed);
      continue;
    }

    // owner 缺失/不可解析：旧算法或崩溃中的半成品。按 mtime 宽限，绝不立即 steal。
    const age = lockDirAgeMs(lockDir);
    if (age < LOCK_OWNER_GRACE_MS) {
      if (Date.now() > deadline) throw new LockHeldError('工作区锁正在初始化（owner.json 尚未出现），稍后重试');
      sleepSync(Math.min(25, Math.max(5, LOCK_OWNER_GRACE_MS - age)));
      continue;
    }
    const staleDir = path.join(locksDir, `kernel.lock.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      fs.renameSync(lockDir, staleDir);
      removeDirQuiet(staleDir);
    } catch (staleErr) {
      if (!['ENOENT', 'EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(staleErr.code)) throw staleErr;
    }
    if (Date.now() > deadline) throw new LockHeldError('清理无 owner 的陈旧锁未完成，稍后重试');
    continue;
  }
}

// ---------------------------------------------------------------------------
// 打开/创建账本
// ---------------------------------------------------------------------------

/**
 * 打开（或创建）工作区账本。
 * @param {{dir:string, kind?:string, workspaceId?:string, workspace?:string, now?:Function|string|number, fsync?:boolean}} opts
 *   dir 是数据目录 <workspace>/.rsi；workspace 可选，仅用于在 workspaceId 缺失时创建 workspace.json。
 */
export async function openLedger({ dir, kind = 'workspace', workspaceId, workspace, now, fsync = true, ledgerId: presetLedgerId, forkId = null, origin = null, globalHeadRef = null, genesisExtra = null } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) throw new LedgerError('openLedger: 缺少 dir');
  if (kind !== 'workspace' && kind !== 'fork') throw new LedgerError(`openLedger: 只支持 kind="workspace"|"fork"（收到 ${kind}）`);
  const wsRoot = workspace ? path.resolve(workspace) : path.dirname(path.resolve(dir));
  if (workspaceId !== undefined && (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId))) {
    throw new LedgerError('openLedger: workspaceId 必须是 ws-<8hex>');
  }
  if (kind === 'fork' && presetLedgerId !== undefined && (typeof presetLedgerId !== 'string' || !LEDGER_ID_RE.test(presetLedgerId))) {
    throw new LedgerError('openLedger: fork 预分配 ledgerId 必须是 led-<8hex>');
  }

  const filePath = ledgerFilePath(dir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  let buf = null;
  if (fs.existsSync(filePath)) buf = fs.readFileSync(filePath);
  const isNew = buf === null || buf.length === 0;

  // 已存在账本时，workspaceId 以 genesis 为准；不要先生成新的再发现不一致。
  let genesisWsId = null;
  let genesisKind = null;
  if (!isNew) {
    const nl = buf.indexOf(0x0a);
    const firstText = buf.subarray(0, nl === -1 ? buf.length : nl).toString('utf8');
    try {
      const first = JSON.parse(firstText);
      if (first && first.data && typeof first.data.workspaceId === 'string' && WORKSPACE_ID_RE.test(first.data.workspaceId)) {
        genesisWsId = first.data.workspaceId;
      }
      if (first && first.data && (first.data.kind === 'workspace' || first.data.kind === 'fork')) genesisKind = first.data.kind;
    } catch {
      /* 交给 scanLedgerBuffer 报损坏 */
    }
  }
  if (workspaceId !== undefined && genesisWsId !== null && workspaceId !== genesisWsId) {
    throw new LedgerCorruptionError(
      `genesis.workspaceId (${genesisWsId}) 与调用方 workspaceId (${workspaceId}) 不一致`,
      { brokenAtSeq: 0 },
    );
  }
  if (!isNew && genesisKind !== null && genesisKind !== kind) {
    throw new LedgerCorruptionError(`账本 genesis.kind (${genesisKind}) 与调用方 kind (${kind}) 不一致`, { brokenAtSeq: 0 });
  }
  let wsId = workspaceId ?? genesisWsId;
  if (!wsId) {
    wsId = ensureWorkspace(wsRoot, { now }).workspaceId;
  }
  // workspace.json 是派生索引：以账本为准；缺失或不一致时同步。
  if (workspace) {
    const existing = readWorkspaceFile(wsRoot);
    if (!existing || existing.workspaceId !== wsId) {
      try {
        fs.mkdirSync(path.join(wsRoot, '.rsi'), { recursive: true });
        fs.writeFileSync(path.join(wsRoot, '.rsi', 'workspace.json'), `${JSON.stringify({ workspaceId: wsId, createdAt: nowIso(now) })}\n`, 'utf8');
      } catch {
        /* workspace.json 是派生索引，写入失败不阻断（账本自带 workspaceId） */
      }
    }
  }

  if (isNew) {
    const fd = fs.openSync(filePath, 'a');
    if (kind === 'fork') {
      if (typeof forkId !== 'string' || !/^frk-[0-9a-f]{8}-[0-9a-f]{8}$/.test(forkId)) throw new LedgerError('openLedger: fork 账本创建需要 forkId（frk-<lp>-<8hex>）');
      if (!isPlainObject(origin) || typeof origin.id !== 'string') throw new LedgerError('openLedger: fork 账本创建需要 origin Ref');
      if (globalHeadRef !== null && !isPlainObject(globalHeadRef)) throw new LedgerError('openLedger: fork 账本 globalHeadRef 必须是对象或 null');
    }
    const ledgerId = presetLedgerId ?? `led-${crypto.randomBytes(4).toString('hex')}`;
    const ledgerPrefix = ledgerId.slice(4);
    const handle = createHandle({ filePath, dir, workspace: wsRoot, workspaceId: wsId, fd, ledgerId, ledgerPrefix, events: [], headHash: GENESIS_PREV_HASH, atLineStart: true, now, defaultFsync: fsync });
    const createdAt = nowIso(now);
    const genesisData = { ledgerId, kind, workspaceId: wsId, createdAt };
    if (kind === 'fork') {
      genesisData.forkId = forkId;
      genesisData.origin = origin;
      genesisData.globalHeadRef = globalHeadRef;
    }
    if (isPlainObject(genesisExtra)) {
      for (const [k, v] of Object.entries(genesisExtra)) {
        if (['ledgerId', 'kind', 'workspaceId', 'createdAt'].includes(k)) continue;
        genesisData[k] = v;
      }
    }
    handle.append(
      { type: 'ledger.genesis', actor: { kind: 'kernel', id: 'init' }, data: genesisData },
      { fsync: true },
    );
    return handle;
  }

  const scan = scanLedgerBuffer(buf, { checkpointFast: true });
  if (scan.errors.length > 0) {
    const brokenAtSeq = scan.events.length;
    throw new LedgerCorruptionError(`账本损坏，拒绝打开（${filePath}）：${scan.errors[0]}`, { errors: scan.errors, brokenAtSeq });
  }
  if (scan.events.length === 0) throw new LedgerCorruptionError(`账本为空或缺少 genesis（${filePath}）`);
  wsId = scan.events[0].data.workspaceId;
  const ledgerId = scan.ledgerId;
  const ledgerPrefix = scan.ledgerPrefix;
  const last = scan.events[scan.events.length - 1];

  if (scan.droppedBytes > 0) {
    // 先截掉末尾残行并 fsync，再用追加模式打开（Windows 上追加模式的 fd 不能 ftruncate）。
    const truncFd = fs.openSync(filePath, 'r+');
    try {
      fs.ftruncateSync(truncFd, scan.goodEnd);
      fs.fsyncSync(truncFd);
    } finally {
      fs.closeSync(truncFd);
    }
  }
  const fd = fs.openSync(filePath, 'a');
  const handle = createHandle({
    filePath,
    dir,
    workspace: wsRoot,
    workspaceId: wsId,
    fd,
    ledgerId,
    ledgerPrefix,
    events: scan.events,
    headHash: last.hash,
    // 残尾截断后文件停在最后一个换行处；不能沿用原文件的“末尾是否有换行”。
    atLineStart: scan.droppedBytes > 0 ? true : scan.endsWithNewline,
    now,
    defaultFsync: fsync,
  });

  if (scan.droppedBytes > 0) {
    handle.append(
      { type: 'ledger.repaired', actor: { kind: 'kernel', id: 'main' }, data: { droppedBytes: scan.droppedBytes, reason: scan.tailReason ?? 'truncated-tail' } },
      { fsync: true },
    );
  }
  return handle;
}

function createHandle({ filePath, dir, workspace, workspaceId, fd, ledgerId, ledgerPrefix, events, headHash, atLineStart, now, defaultFsync }) {
  let closed = false;
  let broken = false;
  let atStart = atLineStart;
  let head = headHash;

  const handle = {
    filePath,
    dir,
    workspace,
    workspaceId,
    ledgerId,
    ledgerPrefix,
    fd,
    get broken() {
      return broken;
    },

    /** 追加一条事件（整行一次写入 + 可选 fsync）。返回写入的事件。 */
    append(input, opts = {}) {
      if (closed) throw new LedgerError('账本已关闭，不能追加');
      if (broken) throw new LedgerError('账本写入状态已损坏（上次 fsync/写入失败），拒绝继续追加；请重启校验');
      if (!isJsonObject(input)) throw new LedgerError('append: 参数必须是 {type, actor, data, sessionId?, runId?}');
      const { type, actor = { kind: 'kernel', id: 'main' }, data, sessionId = null, runId = null } = input;
      const fsync = opts.fsync === undefined ? defaultFsync : Boolean(opts.fsync);
      if (typeof type !== 'string' || type.length === 0) throw new LedgerError('append: type 必须是非空字符串');
      if (!isJsonObject(data)) throw new LedgerError('append: data 必须是对象');
      if (!isPlainObject(actor) || !ACTOR_KINDS.has(actor.kind) || typeof actor.id !== 'string') throw new LedgerError('append: actor 必须是 {kind, id}');
      if (sessionId !== null && typeof sessionId !== 'string') throw new LedgerError('append: sessionId 必须是字符串或 null');
      if (runId !== null && typeof runId !== 'string') throw new LedgerError('append: runId 必须是字符串或 null');
      const seq = events.length;
      let ev;
      try {
        ev = buildEvent({ seq, ledgerPrefix, prevHash: head, sessionId, runId, actor, type, data, ts: nowIso(now) });
      } catch (err) {
        throw err instanceof LedgerError ? err : new LedgerError(`append: 无法构造事件：${err.message}`);
      }
      let line;
      try {
        line = canonicalize(ev) + '\n';
      } catch (err) {
        throw err instanceof LedgerError ? err : new LedgerError(`append: 事件无法规范化：${err.message}`);
      }
      const payload = Buffer.from((atStart ? '' : '\n') + line, 'utf8');
      try {
        writeAllSync(fd, payload);
        if (fsync) fs.fsyncSync(fd);
      } catch (err) {
        // 写入或 fsync 失败：磁盘可能已有半行；标记账本不可继续写，避免内存头与磁盘错位。
        broken = true;
        throw new LedgerError(`账本写入失败（已停止继续写入，请重启校验）：${err.message}`, 'LEDGER_WRITE_FAILED');
      }
      atStart = true;
      events.push(ev);
      head = ev.hash;
      return structuredClone(ev);
    },

    readAll() {
      return structuredClone(events);
    },

    readFromSeq(seq) {
      if (!Number.isInteger(seq)) throw new LedgerError('readFromSeq: seq 必须是整数');
      return structuredClone(events.filter((e) => e.seq >= seq));
    },

    /** 重新从磁盘全链校验；返回 {ok, brokenAtSeq?, reason?}，不抛错。 */
    verify({ full = true } = {}) {
      void full;
      if (!fs.existsSync(filePath)) return { ok: false, reason: `账本文件不存在：${filePath}` };
      let buf;
      try {
        buf = fs.readFileSync(filePath);
      } catch (err) {
        return { ok: false, reason: `账本读取失败：${err.message}` };
      }
      const scan = scanLedgerBuffer(buf);
      if (scan.errors.length > 0) {
        return { ok: false, brokenAtSeq: scan.events.length, reason: scan.errors[0] };
      }
      if (scan.droppedBytes > 0) {
        return { ok: false, brokenAtSeq: scan.events.length, reason: `账本末尾存在残行（${scan.droppedBytes} 字节），需要启动时修复` };
      }
      if (scan.events.length !== events.length) {
        return { ok: false, brokenAtSeq: Math.min(scan.events.length, events.length), reason: `账本事件数与内存状态不一致（磁盘 ${scan.events.length}，内存 ${events.length}）` };
      }
      const last = scan.events[scan.events.length - 1];
      if (!last || last.hash !== head) return { ok: false, reason: '账本头哈希与内存状态不一致（可能被外部修改）' };
      return { ok: true, count: scan.events.length, head: { seq: last.seq, id: last.id, hash: last.hash }, ledgerId, ledgerPrefix, workspaceId };
    },

    head() {
      const last = events[events.length - 1];
      if (!last) return { seq: -1, id: null, hash: GENESIS_PREV_HASH };
      return { seq: last.seq, id: last.id, hash: last.hash };
    },

    close() {
      if (closed) return;
      closed = true;
      try {
        fs.closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    },
  };
  return handle;
}

/**
 * 只读检查账本（不修复、不写入、不创建目录）。供 `rsi status`/`rsi verify`/`rsi ledger head` 使用。
 * 容忍末尾半行（报告 droppedBytes），中间损坏放入 errors。
 */
export function inspectLedger({ dir } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) throw new LedgerError('inspectLedger: 缺少 dir');
  const filePath = ledgerFilePath(dir);
  const base = {
    exists: false,
    filePath,
    events: [],
    errors: [],
    droppedBytes: 0,
    tailReason: null,
    ledgerId: null,
    ledgerPrefix: null,
    workspaceId: null,
    head: null,
    endsWithNewline: true,
  };
  if (!fs.existsSync(filePath)) return base;
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    return { ...base, exists: true, errors: [`账本读取失败：${err.message}`] };
  }
  if (buf.length === 0) return { ...base, exists: true };
  const scan = scanLedgerBuffer(buf);
  const last = scan.events[scan.events.length - 1] ?? null;
  const wsId = scan.events[0]?.data?.workspaceId ?? null;
  return {
    exists: true,
    filePath,
    events: scan.events,
    errors: scan.errors,
    droppedBytes: scan.droppedBytes,
    tailReason: scan.tailReason,
    ledgerId: scan.ledgerId,
    ledgerPrefix: scan.ledgerPrefix,
    workspaceId: wsId,
    head: last ? { seq: last.seq, id: last.id, hash: last.hash } : null,
    endsWithNewline: scan.endsWithNewline,
  };
}

/** 证据 blob 的绝对路径（M0 blob 布局）。sha256 可带或不带 sha256: 前缀。 */
export function blobPathFor(workspace, sha256) {
  const hex = String(sha256).replace(/^sha256:/, '');
  return path.join(path.resolve(workspace), '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`);
}
