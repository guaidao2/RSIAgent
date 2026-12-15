// M1c 全局层：<RSI_HOME> 布局、全局账本 genesis/校验、只读投影 loadGlobalLayer、持锁写者与 fencing。
// 契约：docs/m1cd-contract.md §2、§3、§5。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  canonicalize,
  computeEventHash,
  eventIdFor,
  sha256Tag,
  GENESIS_PREV_HASH,
  LEDGER_VERSION,
} from './ledger.mjs';
import { StartupError } from './errors.mjs';
import { checkRequires, compareCodePoints, verifyVersionDir } from './tools.mjs';
import { validateRefShape } from './claims.mjs';
import {
  acquireGlobalLock,
  assertSafeGlobalPath,
  assertSafeGlobalSubpath,
  GlobalLockBusyError,
  GlobalLockLostError,
  GlobalPathUnsafeError,
  readOwnerSafe,
} from './global-lock.mjs';

export const GLOBAL_SCHEMA = 'rsi.global.ledger/1';
export const GLOBAL_LAYER_SCHEMA = 'rsi.global.layer/1';
export const GLOBAL_HEAD_SCHEMA = 'rsi.global.head/1';
export const GLOBAL_LEDGER_DIR = 'ledger';
export const GLOBAL_LEDGER_FILE = 'events-000001.jsonl';
export const GLOBAL_HEAD_FILE = 'head.json';

export const ALLOWED_GLOBAL_TYPES = new Set([
  'ledger.genesis',
  'ledger.repaired',
  'ledger.checkpoint',
  'experience.recorded',
  'experience.retired',
  'tool.lifecycle',
  'tool.rollback',
  'mode.registered',
  'mode.retired',
  'human.hint',
  'plugin.lifecycle',
  'plugin.enabled',
  'plugin.disabled',
  'plugin.rollback',
]);

export const GLOBAL_SCAN_RULE_VERSION = 'rsi.scan/1';

const LEDGER_ID_RE = /^led-[0-9a-f]{8}$/;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ACTOR_KINDS = new Set(['kernel', 'human']);

export class GlobalEventForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GlobalEventForbiddenError';
    this.code = 'GLOBAL_EVENT_FORBIDDEN';
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nowIso(now) {
  const v = typeof now === 'function' ? now() : now ?? Date.now();
  return new Date(v).toISOString();
}

export function globalPaths(rsiHome) {
  const home = path.resolve(rsiHome);
  return {
    home,
    ledgerDir: path.join(home, GLOBAL_LEDGER_DIR),
    ledgerFile: path.join(home, GLOBAL_LEDGER_DIR, GLOBAL_LEDGER_FILE),
    headFile: path.join(home, GLOBAL_LEDGER_DIR, GLOBAL_HEAD_FILE),
    toolsDir: path.join(home, 'tools'),
    orphansDir: path.join(home, 'tools', '.orphans'),
    locksDir: path.join(home, 'locks'),
    lockDir: path.join(home, 'locks', 'global.lock'),
  };
}

export function globalToolVersionDir(rsiHome, name, version) {
  return path.join(path.resolve(rsiHome), 'tools', name, 'versions', version);
}

export function globalRef({ ledgerId, id, seq, hash }) {
  return { ledger: 'global', ledgerId, id, seq, hash };
}

export function refFromEvent(ev, ledgerId) {
  return { ledger: 'global', ledgerId, id: ev.id, seq: ev.seq, hash: ev.hash };
}

function splitLines(buf) {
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

function validateGlobalEnvelope(ev, { seq, prevHash, prefix, expectGenesis }) {
  const errors = [];
  if (!isPlainObject(ev)) return { errors: ['事件不是对象'], incompatible: false };
  let incompatible = false;
  if (ev.v !== LEDGER_VERSION) {
    errors.push(`v 应为 ${LEDGER_VERSION}`);
    incompatible = true;
  }
  if (typeof ev.type !== 'string') errors.push('type 缺失');
  else if (!ALLOWED_GLOBAL_TYPES.has(ev.type)) {
    errors.push(`未知/禁止的全局事件类型：${ev.type}`);
    incompatible = true;
  }
  if (ev.seq !== seq) errors.push(`seq 应为 ${seq}`);
  if (prefix && ev.id !== eventIdFor(prefix, seq)) errors.push('id 不合法');
  if (typeof ev.ts !== 'string' || !ISO_RE.test(ev.ts)) errors.push('ts 不合法');
  if (ev.sessionId !== null || ev.runId !== null) errors.push('全局事件 sessionId/runId 必须为 null');
  if (!isPlainObject(ev.data)) errors.push('data 不是对象');
  if (!isPlainObject(ev.actor) || !ACTOR_KINDS.has(ev.actor.kind) || typeof ev.actor.id !== 'string' || ev.actor.id.length === 0) {
    errors.push('actor 不合法');
  }
  if (ev.prevHash !== prevHash) errors.push('prevHash 不衔接');
  if (typeof ev.hash !== 'string' || !HASH_RE.test(ev.hash)) errors.push('hash 不合法');
  if (expectGenesis) {
    if (ev.seq !== 0) errors.push('genesis 的 seq 必须为 0');
    if (ev.type !== 'ledger.genesis') errors.push('第一条事件必须是 ledger.genesis');
    if (ev.prevHash !== GENESIS_PREV_HASH) errors.push('genesis 的 prevHash 必须全 0');
    if (ev.sessionId !== null || ev.runId !== null) errors.push('genesis sessionId/runId 必须为 null');
    if (isPlainObject(ev.data)) {
      if (ev.data.kind !== 'global') errors.push('genesis.data.kind 必须为 global');
      if (typeof ev.data.ledgerId !== 'string' || !LEDGER_ID_RE.test(ev.data.ledgerId)) errors.push('genesis.data.ledgerId 不合法');
      if (ev.data.schema !== GLOBAL_SCHEMA) {
        errors.push(`genesis.data.schema 必须是 ${GLOBAL_SCHEMA}`);
        incompatible = true;
      }
      if (typeof ev.data.createdAt !== 'string' || !ISO_RE.test(ev.data.createdAt)) errors.push('genesis.data.createdAt 不合法');
      if (typeof ev.data.ledgerId === 'string' && LEDGER_ID_RE.test(ev.data.ledgerId) && ev.id !== eventIdFor(ev.data.ledgerId.slice(4), 0)) {
        errors.push('genesis id 不合法');
      }
    }
  } else if (ev.type === 'ledger.genesis') {
    errors.push('ledger.genesis 只能出现在 seq 0');
  }
  if (ev.type === 'human.hint' && isPlainObject(ev.data)) {
    if (ev.data.kind !== 'constraint') {
      errors.push('全局 human.hint 仅允许 kind=constraint');
      incompatible = true;
    }
    if (Object.prototype.hasOwnProperty.call(ev.data, 'modes')) errors.push('全局约束不允许 modes 字段');
  }
  if (errors.length === 0) {
    try {
      if (computeEventHash(ev) !== ev.hash) errors.push('hash 与内容不符');
    } catch (err) {
      errors.push(`内容无法规范化：${err.message}`);
    }
  }
  return { errors, incompatible };
}

function scanGlobalLines(buf, { limit = null, prefix = null } = {}) {
  const lines = splitLines(buf);
  const max = limit === null ? lines.length : Math.min(lines.length, limit);
  const events = [];
  let prevHash = GENESIS_PREV_HASH;
  let ledgerId = null;
  let ledgerPrefix = null;
  let error = null;
  let incompatible = false;
  let goodEnd = 0;
  let pendingTail = null;
  for (let i = 0; i < max; i += 1) {
    const line = lines[i];
    const isCurrentLast = i === max - 1 && max === lines.length;
    let ev;
    try {
      ev = JSON.parse(line.text);
    } catch (err) {
      if (isCurrentLast && i > 0) {
        pendingTail = { bytes: buf.length - line.start, tolerated: true };
        break;
      }
      error = `第 ${i + 1} 行不是合法 JSON：${err.message}`;
      break;
    }
    if (i === 0) {
      if (!isPlainObject(ev) || !isPlainObject(ev.data) || typeof ev.data.ledgerId !== 'string' || !LEDGER_ID_RE.test(ev.data.ledgerId)) {
        error = '第 1 行不是合法的全局 ledger.genesis';
        break;
      }
      ledgerId = ev.data.ledgerId;
      ledgerPrefix = ledgerId.slice(4);
    }
    const r = validateGlobalEnvelope(ev, { seq: i, prevHash, prefix: ledgerPrefix, expectGenesis: i === 0 });
    if (r.errors.length > 0) {
      error = `第 ${i + 1} 行校验失败：${r.errors.join('；')}`;
      incompatible = r.incompatible;
      break;
    }
    events.push(ev);
    prevHash = ev.hash;
    goodEnd = line.end;
  }
  return { events, errors: error ? [error] : [], incompatible, ledgerId, ledgerPrefix, goodEnd, pendingTail };
}

function globalFileState(rsiHome) {
  const p = globalPaths(rsiHome);
  let buf = null;
  try {
    buf = fs.readFileSync(p.ledgerFile);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, buf: null, paths: p };
    throw new StartupError(`全局账本读取失败：${err.message}`, 'GLOBAL_LEDGER_CORRUPT');
  }
  return { exists: true, buf, paths: p };
}

/**
 * RSI_HOME 顶层受管目录（已存在的组件）不得是符号链接/junction。
 * 更深的工具名/版本目录由 cleanup 与 loadGlobalLayer 逐级检查。
 */
function assertGlobalTopology(rsiHome) {
  for (const segs of [['ledger'], ['locks'], ['tools'], ['tools', '.orphans'], ['plugins'], ['plugins', 'ui']]) {
    assertSafeGlobalSubpath(rsiHome, ...segs);
  }
  try {
    const st = fs.lstatSync(path.join(path.resolve(rsiHome), 'ledger', GLOBAL_LEDGER_FILE));
    if (st.isSymbolicLink()) throw new GlobalPathUnsafeError('全局账本文件是符号链接');
  } catch (err) {
    if (err?.code !== 'ENOENT' && !(err instanceof GlobalPathUnsafeError)) throw err;
    if (err instanceof GlobalPathUnsafeError) throw err;
  }
}

function lockHeldOrRecent(rsiHome, fileMtimeMs, readWaitMs, nowMs) {
  const p = globalPaths(rsiHome);
  try {
    const owner = readOwnerSafe(p.lockDir);
    if (owner) {
      const lease = Date.parse(owner.leaseUntil);
      if (Number.isFinite(lease) && nowMs < lease) return true;
    }
  } catch {
    /* ignore */
  }
  try {
    const st = fs.statSync(p.lockDir);
    if (nowMs - st.mtimeMs < 2000) return true;
  } catch {
    /* no lock */
  }
  if (fileMtimeMs !== null && nowMs - fileMtimeMs < readWaitMs) return true;
  return false;
}

/**
 * 只读校验并返回全局账本事件。容忍末尾残尾（活写者/宽限/readWaitMs 内重试），中间损坏拒绝。
 * pinHead 时只读/校验 seq<=pin.seq。
 */
export function readGlobalLedger({ rsiHome, pinHead = null, readWaitMs = 3000, now = () => Date.now(), retry = true } = {}) {
  const hasPin = pinHead !== null && pinHead !== undefined;
  let pin = null;
  if (hasPin) {
    if (
      !isPlainObject(pinHead) ||
      !Number.isInteger(pinHead.seq) ||
      pinHead.seq < 0 ||
      typeof pinHead.ledgerId !== 'string' ||
      !LEDGER_ID_RE.test(pinHead.ledgerId) ||
      typeof pinHead.hash !== 'string' ||
      !HASH_RE.test(pinHead.hash)
    ) {
      throw new StartupError('pinHead 形状不合法（需要 ledgerId/seq/hash）', 'GLOBAL_LEDGER_INCOMPATIBLE');
    }
    pin = { ledgerId: pinHead.ledgerId, seq: pinHead.seq, hash: pinHead.hash };
  }
  if (typeof rsiHome !== 'string' || rsiHome.trim() === '') {
    if (pin) throw new StartupError('全局层为空，无法校验 pinHead', 'GLOBAL_LEDGER_INCOMPATIBLE');
    return {
      status: 'empty',
      events: [],
      ledgerId: null,
      ledgerPrefix: null,
      genesis: null,
      head: null,
      pendingTail: null,
      filePath: null,
    };
  }
  try {
    assertGlobalTopology(rsiHome);
  } catch (err) {
    if (err instanceof GlobalPathUnsafeError) throw new StartupError(err.message, 'GLOBAL_PATH_UNSAFE');
    throw err;
  }
  let { exists, buf, paths } = globalFileState(rsiHome);
  if (!exists || buf.length === 0) {
    if (pin) throw new StartupError('全局账本不存在/为空，无法校验 pinHead', 'GLOBAL_LEDGER_INCOMPATIBLE');
    return {
      status: 'empty',
      events: [],
      ledgerId: null,
      ledgerPrefix: null,
      genesis: null,
      head: null,
      pendingTail: null,
      filePath: paths.ledgerFile,
    };
  }
  const limit = pin ? pin.seq + 1 : null;
  const deadline = now() + Math.max(0, readWaitMs);
  let scan;
  for (;;) {
    scan = scanGlobalLines(buf, { limit });
    if (scan.pendingTail && retry) {
      const t = now();
      if (t < deadline) {
        let mtime = null;
        try {
          mtime = fs.statSync(paths.ledgerFile).mtimeMs;
        } catch {
          /* ignore */
        }
        if (lockHeldOrRecent(paths.ledgerFile, mtime, readWaitMs, t)) {
          sleepShort(25);
          // 重新读取文件：写者可能已补齐尾部（或追加了新事件）。
          try {
            buf = fs.readFileSync(paths.ledgerFile);
          } catch (err) {
            if (err?.code === 'ENOENT') {
              if (pin) throw new StartupError('全局账本在读取期间消失，无法校验 pinHead', 'GLOBAL_LEDGER_INCOMPATIBLE');
              throw new StartupError('全局账本读取失败：文件消失', 'GLOBAL_LEDGER_CORRUPT');
            }
            throw new StartupError(`全局账本重读失败：${err.message}`, 'GLOBAL_LEDGER_CORRUPT');
          }
          continue;
        }
      }
    }
    break;
  }
  if (scan.errors.length > 0) {
    if (scan.incompatible) throw new StartupError(`全局账本不兼容：${scan.errors[0]}`, 'GLOBAL_LEDGER_INCOMPATIBLE');
    throw new StartupError(`全局账本损坏：${scan.errors[0]}`, 'GLOBAL_LEDGER_CORRUPT');
  }
  if (scan.events.length === 0) {
    if (pin) throw new StartupError('全局账本缺少 genesis，无法校验 pinHead', 'GLOBAL_LEDGER_INCOMPATIBLE');
    throw new StartupError('全局账本缺少 genesis', 'GLOBAL_LEDGER_CORRUPT');
  }
  const ledgerId = scan.ledgerId;
  const prefix = scan.ledgerPrefix;
  const genesisEv = scan.events[0];
  const last = scan.events[scan.events.length - 1];
  if (pin) {
    if (pin.ledgerId !== ledgerId) throw new StartupError('pinHead.ledgerId 与全局 genesis 不一致', 'GLOBAL_LEDGER_INCOMPATIBLE');
    if (last.seq !== pin.seq) throw new StartupError('pinHead.seq 在全局账本中不存在', 'GLOBAL_LEDGER_INCOMPATIBLE');
    if (last.hash !== pin.hash) throw new StartupError('pinHead.hash 与全局事件不符', 'GLOBAL_LEDGER_INCOMPATIBLE');
  }
  return {
    status: 'ok',
    events: scan.events,
    ledgerId,
    ledgerPrefix: prefix,
    genesis: {
      ledgerId,
      schema: genesisEv.data.schema,
      createdAt: genesisEv.data.createdAt,
    },
    head: { ledgerId, seq: last.seq, hash: last.hash, id: last.id },
    pendingTail: scan.pendingTail,
    filePath: paths.ledgerFile,
  };
}

function sleepShort(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function validSha(v) {
  return typeof v === 'string' && HASH_RE.test(v);
}

function bindingOf(modes) {
  return Array.isArray(modes) && modes.length > 0 ? modes.slice().sort(compareCodePoints).join(',') : '';
}

// ---------------------------------------------------------------------------
// 投影
// ---------------------------------------------------------------------------

/** 投影全局账本事件（纯函数）。返回 layer 的实体部分。 */
export function projectGlobalEvents(events, { ledgerId = null } = {}) {
  const id = ledgerId ?? events.find((e) => e.type === 'ledger.genesis')?.data?.ledgerId ?? null;
  const prefix = id ? id.slice(4) : null;
  const diagnostics = [];
  const constraints = [];
  const toolsByKey = new Map(); // `${name}\u0000${binding}`
  const toolHistory = [];
  const experienceMap = new Map();
  const modeMap = new Map();
  const modeRetired = [];
  const pluginMap = new Map();

  const ensureToolEntry = (name, version, binding, modes) => {
    const key = `${name}\u0000${binding}`;
    let b = toolsByKey.get(key);
    if (!b) {
      b = { name, binding, modes: modes ?? [], activeVersion: null, previousStable: null, versions: new Map(), order: [] };
      toolsByKey.set(key, b);
    }
    if (!b.versions.has(version)) {
      b.versions.set(version, { version, state: 'retired', modes: modes ?? b.modes, manifestSha256: null, filesSha256: null, snapshotSha256: null, origin: null, verification: null, eventRef: null });
      b.order.push(version);
    }
    return b;
  };

  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'tool.lifecycle' && d.layer === 'global') {
      const name = d.tool;
      const version = d.version;
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      const modes = Array.isArray(d.modes) ? d.modes.filter((x) => typeof x === 'string') : [];
      const binding = typeof d.modeBinding === 'string' ? d.modeBinding : bindingOf(modes);
      const b = ensureToolEntry(name, version, binding, modes);
      const v = b.versions.get(version);
      if (modes.length) v.modes = modes;
      if (validSha(d.manifestSha256)) v.manifestSha256 = d.manifestSha256;
      if (validSha(d.filesSha256)) v.filesSha256 = d.filesSha256;
      if (validSha(d.snapshotSha256)) v.snapshotSha256 = d.snapshotSha256;
      if (d.origin) v.origin = d.origin;
      if (d.origin?.verification) v.verification = d.origin.verification;
      v.scope = d.scope ?? (modes.length ? 'mode' : 'global');
      v.eventRef = refFromEvent(ev, id);
      if (d.to === 'stable') {
        if (b.activeVersion && b.activeVersion !== version) {
          const prev = b.versions.get(b.activeVersion);
          if (prev) {
            prev.state = 'stable';
            b.previousStable = b.activeVersion;
            // 更早的 previousStable 隐式退休
            for (const [ver, vv] of b.versions) {
              if (ver !== b.activeVersion && ver !== version && vv.state === 'stable') vv.state = 'retired';
            }
          }
        }
        v.state = 'stable';
        b.activeVersion = version;
      } else if (d.to === 'retired') {
        v.state = 'retired';
        if (b.activeVersion === version) b.activeVersion = null;
        if (b.previousStable === version) b.previousStable = null;
      }
    } else if (ev.type === 'tool.rollback' && d.layer === 'global') {
      const name = d.tool;
      if (typeof name !== 'string') continue;
      const modes = Array.isArray(d.modes) ? d.modes.filter((x) => typeof x === 'string') : [];
      const binding = typeof d.modeBinding === 'string' ? d.modeBinding : bindingOf(modes);
      const key = `${name}\u0000${binding}`;
      const b = toolsByKey.get(key);
      if (!b) continue;
      if (typeof d.fromVersion === 'string') {
        const fv = b.versions.get(d.fromVersion);
        if (fv) fv.state = 'retired';
        if (b.activeVersion === d.fromVersion) b.activeVersion = null;
      }
      if (typeof d.toVersion === 'string') {
        let tv = b.versions.get(d.toVersion);
        if (!tv) {
          tv = { version: d.toVersion, state: 'stable', modes, manifestSha256: null, filesSha256: null, snapshotSha256: null, origin: d.origin ?? null, verification: null, eventRef: refFromEvent(ev, id) };
          b.versions.set(d.toVersion, tv);
          b.order.push(d.toVersion);
        }
        tv.state = 'stable';
        if (d.origin) tv.origin = d.origin;
        b.activeVersion = d.toVersion;
        b.previousStable = null;
      } else if (d.toVersion === null) {
        b.activeVersion = null;
      }
    } else if (ev.type === 'experience.recorded' && d.layer === 'global') {
      if (typeof d.experienceId !== 'string') continue;
      experienceMap.set(d.experienceId, { event: ev, data: d, state: 'active', retiredBy: null });
    } else if (ev.type === 'experience.retired') {
      const target = experienceMap.get(d.experienceId);
      if (target) {
        target.state = d.reason === 'superseded' ? 'superseded' : 'retired';
        target.retiredBy = { event: ev, data: d };
      }
    } else if (ev.type === 'mode.registered' && d.layer === 'global') {
      const name = d.name;
      if (typeof name !== 'string') continue;
      const prev = modeMap.get(name);
      if (prev) prev.state = 'retired';
      modeMap.set(name, { event: ev, data: d, state: 'active' });
    } else if (ev.type === 'mode.retired' && d.layer === 'global') {
      const cur = modeMap.get(d.name);
      if (cur && cur.data.modeId === d.modeId) {
        cur.state = 'retired';
        cur.retiredBy = { event: ev, data: d };
        modeRetired.push(cur);
      }
    } else if (ev.type === 'human.hint' && d.kind === 'constraint') {
      if (Object.prototype.hasOwnProperty.call(d, 'modes')) continue;
      constraints.push({
        eventId: ev.id,
        seq: ev.seq,
        text: d.text ?? '',
        kind: 'constraint',
        persistence: d.persistence ?? 'global',
        createdAt: d.createdAt ?? ev.ts,
        ref: refFromEvent(ev, id),
      });
    } else if (ev.type.startsWith('plugin.')) {
      const name = d.plugin ?? d.name;
      if (typeof name !== 'string') continue;
      let p = pluginMap.get(name);
      if (!p) {
        p = { name, versions: new Map(), activeVersion: null, previousStable: null, enabled: false, history: [] };
        pluginMap.set(name, p);
      }
      if (ev.type === 'plugin.lifecycle' && typeof d.version === 'string') {
        const ver = { version: d.version, state: d.to === 'stable' ? 'stable' : d.to === 'retired' ? 'retired' : (d.to ?? 'trial'), active: false, enabled: false, layer: 'global', manifestSha256: d.manifestSha256 ?? null, filesSha256: d.filesSha256 ?? null, snapshotSha256: d.snapshotSha256 ?? null, origin: d.origin ?? null };
        if (d.to === 'stable') {
          if (p.activeVersion && p.activeVersion !== d.version) {
            const old = p.versions.get(p.activeVersion);
            if (old) {
              old.state = 'stable';
              p.previousStable = p.activeVersion;
            }
          }
          p.activeVersion = d.version;
        } else if (d.to === 'retired') {
          if (p.activeVersion === d.version) p.activeVersion = null;
        }
        p.versions.set(d.version, ver);
        p.history.push(ver);
      } else if (ev.type === 'plugin.enabled' && typeof d.version === 'string') {
        const vv = p.versions.get(d.version);
        if (vv) vv.enabled = true;
        p.enabled = true;
      } else if (ev.type === 'plugin.disabled') {
        p.enabled = false;
        if (typeof d.version === 'string') {
          const vv = p.versions.get(d.version);
          if (vv) vv.enabled = false;
        }
      } else if (ev.type === 'plugin.rollback') {
        if (typeof d.toVersion === 'string') {
          const fv = p.versions.get(d.fromVersion);
          if (fv) fv.state = 'retired';
          p.activeVersion = d.toVersion;
          p.previousStable = null;
        }
      }
    }
  }

  const tools = [];
  for (const b of toolsByKey.values()) {
    for (const ver of b.order) {
      const v = b.versions.get(ver);
      const active = b.activeVersion === ver;
      const prev = b.previousStable === ver;
      if (active && v.state === 'stable') {
        tools.push({
          name: b.name,
          version: ver,
          state: 'stable',
          active: true,
          previousStable: false,
          modes: v.modes ?? [],
          modeBinding: b.binding,
          scope: v.scope ?? ((v.modes ?? []).length ? 'mode' : 'global'),
          manifestSha256: v.manifestSha256,
          filesSha256: v.filesSha256,
          snapshotSha256: v.snapshotSha256,
          origin: v.origin,
          ...(v.verification ? { verification: v.verification } : {}),
          integrity: 'ok',
          eventRef: v.eventRef ?? null,
          versionDir: null,
        });
      }
      toolHistory.push({
        name: b.name,
        version: ver,
        state: v.state === 'stable' ? 'stable' : 'retired',
        active,
        previousStable: prev,
        modes: v.modes ?? [],
        modeBinding: b.binding,
        scope: v.scope ?? ((v.modes ?? []).length ? 'mode' : 'global'),
        manifestSha256: v.manifestSha256,
        filesSha256: v.filesSha256,
        snapshotSha256: v.snapshotSha256,
        origin: v.origin,
        eventRef: v.eventRef ?? null,
      });
    }
  }
  tools.sort((a, b) => compareCodePoints(a.name, b.name) || compareCodePoints(a.modeBinding ?? '', b.modeBinding ?? '') || compareCodePoints(String(a.version), String(b.version)));

  const experiences = [];
  const experiencesRetired = [];
  for (const [expId, rec] of experienceMap) {
    const d = rec.data;
    const evidenceIds = Array.isArray(d.evidenceIds) ? d.evidenceIds : [];
    let shapeOk = evidenceIds.length > 0 && validSha(d.contentSha256) && validSha(d.sourceContentSha256) && validSha(d.dedupeSha256);
    if (shapeOk) {
      for (const ref of evidenceIds) {
        const s = validateRefShape(ref);
        if (!s.ok) {
          shapeOk = false;
          break;
        }
      }
    }
    if (shapeOk) {
      if (!d.origin || typeof d.origin !== 'object' || !validSha(d.origin.sourceHash)) shapeOk = false;
      else {
        const sr = validateRefShape(d.origin.sourceRef);
        if (!sr.ok) shapeOk = false;
      }
    }
    const recordedRef = refFromEvent(rec.event, id);
    const item = {
      experienceId: expId,
      title: d.title ?? '',
      text: d.text ?? '',
      kind: d.kind ?? 'recipe',
      tags: Array.isArray(d.tags) ? d.tags.slice() : [],
      modes: Array.isArray(d.modes) ? d.modes.slice() : [],
      layer: 'global',
      scope: 'global',
      inject: d.inject ?? 'normal',
      refs: isPlainObject(d.refs) ? d.refs : {},
      evidenceIds: evidenceIds.slice(),
      evidenceScope: 'external',
      sourceContentSha256: d.sourceContentSha256 ?? null,
      dedupeSha256: d.dedupeSha256 ?? null,
      contentSha256: d.contentSha256 ?? null,
      origin: d.origin ?? null,
      createdAt: d.createdAt ?? rec.event.ts ?? null,
      state: rec.state,
      recordedRef,
    };
    if (rec.retiredBy) {
      item.retiredBy = { ...refFromEvent(rec.retiredBy.event, id), reason: rec.retiredBy.data.reason ?? null, ...(rec.retiredBy.data.supersededBy ? { supersededBy: rec.retiredBy.data.supersededBy } : {}) };
    }
    if (!shapeOk) {
      item.state = 'stale';
      diagnostics.push({ code: 'GLOBAL_EXPERIENCE_STALE', name: expId, message: '全局经验元数据/Ref 形状不完整，不注入' });
    }
    if (rec.state === 'active' && shapeOk) experiences.push(item);
    else experiencesRetired.push(item);
  }

  const modes = [];
  for (const [name, rec] of modeMap) {
    const d = rec.data;
    const modeItem = {
      name,
      modeId: d.modeId ?? null,
      description: d.description ?? '',
      extends: Array.isArray(d.extends) ? d.extends.slice() : [],
      tags: Array.isArray(d.tags) ? d.tags.slice() : [],
      definitionSha256: d.definitionSha256 ?? null,
      layer: 'global',
      registrationRef: refFromEvent(rec.event, id),
      state: rec.state,
      origin: d.origin ?? null,
    };
    if (rec.state === 'retired') {
      modeItem.retiredBy = rec.retiredBy ? refFromEvent(rec.retiredBy.event, id) : null;
      modes.push(modeItem);
    } else {
      modes.push(modeItem);
    }
  }

  const plugins = [];
  for (const p of pluginMap.values()) {
    for (const [ver, v] of p.versions) {
      const active = p.activeVersion === ver;
      if (v.state === 'retired') continue;
      plugins.push({
        name: p.name,
        version: ver,
        state: v.state,
        active,
        previousStable: p.previousStable === ver,
        enabled: active ? p.enabled : Boolean(v.enabled),
        layer: 'global',
        manifestSha256: v.manifestSha256,
        filesSha256: v.filesSha256,
        snapshotSha256: v.snapshotSha256,
        origin: v.origin,
      });
    }
  }

  return {
    tools,
    toolHistory,
    experiences,
    experiencesRetired,
    modes,
    constraints: constraints.sort((a, b) => a.seq - b.seq),
    plugins,
    diagnostics,
  };
}

function emptyLayer(status, pin = null) {
  return {
    status,
    schema: GLOBAL_LAYER_SCHEMA,
    head: null,
    headRef: null,
    pinnedHead: pin,
    genesis: null,
    pendingTail: null,
    tools: [],
    toolHistory: [],
    experiences: [],
    experiencesRetired: [],
    modes: [],
    plugins: [],
    constraints: [],
    diagnostics: [],
    lock: { held: false, busy: false, owner: null },
  };
}

export function globalLayerLockInfo(rsiHome) {
  try {
    const p = globalPaths(rsiHome);
    const owner = readOwnerSafe(p.lockDir);
    if (!owner) return { held: false, busy: false, owner: null };
    const lease = Date.parse(owner.leaseUntil);
    const busy = Number.isFinite(lease) && lease > Date.now();
    return { held: busy, busy, owner: busy ? { pid: owner.pid, hostname: owner.hostname, leaseUntil: owner.leaseUntil, fence: owner.fence } : null };
  } catch {
    return { held: false, busy: false, owner: null };
  }
}

/**
 * 全局读投影（契约 §5.1）。只读：不取写锁、不修复、不创建 RSI_HOME。
 */
export function loadGlobalLayer({ rsiHome, config, readOnly = true, pinHead = null, readWaitMs = 3000, now } = {}) {
  void readOnly;
  if (config?.civilization?.global?.enabled === false) return emptyLayer('disabled', pinHead ?? null);
  let read;
  try {
    read = readGlobalLedger({ rsiHome, pinHead: pinHead ?? null, readWaitMs, now });
  } catch (err) {
    if (err instanceof StartupError) throw err;
    throw new StartupError(`全局层读取失败：${err?.message ?? String(err)}`, 'GLOBAL_LEDGER_CORRUPT');
  }
  if (read.status === 'empty') return emptyLayer('empty', null);
  const events = read.events;
  const ledgerId = read.ledgerId;
  const proj = projectGlobalEvents(events, { ledgerId });

  // 校验 active 全局工具版本目录（完整性为主；requires 不满足只诊断）。
  const toolsOut = [];
  for (const t of proj.tools) {
    if (typeof t.name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(t.name) || typeof t.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(t.version) || t.version.includes('..')) {
      throw new StartupError(`全局工具事件含不合法 name/version：${String(t.name)}@${String(t.version)}`, 'GLOBAL_LEDGER_CORRUPT');
    }
    try {
      assertSafeGlobalSubpath(rsiHome, 'tools', t.name, 'versions', t.version);
    } catch (err) {
      if (err instanceof GlobalPathUnsafeError) throw new StartupError(err.message, 'GLOBAL_PATH_UNSAFE');
      throw err;
    }
    const dir = globalToolVersionDir(rsiHome, t.name, t.version);
    const vd = verifyVersionDir({
      ws: path.dirname(path.dirname(path.dirname(dir))),
      name: t.name,
      version: t.version,
      dir,
      checkDependencies: false,
    });
    if (!vd.ok) {
      throw new StartupError(
        `全局工具版本完整性校验失败：${t.name}@${t.version}（${vd.errors?.join('；') ?? vd.reason}）`,
        'GLOBAL_STORE_CORRUPT',
      );
    }
    if (
      (t.manifestSha256 && vd.manifestSha256 !== t.manifestSha256) ||
      (t.filesSha256 && vd.filesSha256 !== t.filesSha256) ||
      (t.snapshotSha256 && vd.snapshotSha256 !== t.snapshotSha256)
    ) {
      throw new StartupError(`全局工具版本哈希与账本不符：${t.name}@${t.version}`, 'GLOBAL_STORE_CORRUPT');
    }
    const missing = checkRequires(vd.manifest);
    if (missing.length > 0) {
      proj.diagnostics.push({ code: 'GLOBAL_TOOL_UNAVAILABLE', name: t.name, message: `requires 不满足：${missing.join('；')}` });
      continue;
    }
    toolsOut.push({ ...t, versionDir: dir, entry: vd.manifest.entry, runtime: vd.manifest.runtime, timeoutMs: vd.manifest.timeoutMs });
  }

  const last = events[events.length - 1];
  const head = { ledgerId, seq: last.seq, hash: last.hash, id: last.id };
  return {
    status: 'ok',
    schema: GLOBAL_LAYER_SCHEMA,
    head,
    headRef: refFromEvent(last, ledgerId),
    pinnedHead: pinHead ? { ledgerId: pinHead.ledgerId, seq: pinHead.seq, hash: pinHead.hash } : null,
    genesis: read.genesis,
    pendingTail: read.pendingTail,
    tools: toolsOut,
    toolHistory: proj.toolHistory,
    experiences: proj.experiences,
    experiencesRetired: proj.experiencesRetired,
    modes: proj.modes,
    plugins: proj.plugins,
    constraints: proj.constraints,
    diagnostics: proj.diagnostics,
    lock: globalLayerLockInfo(rsiHome),
  };
}

// ---------------------------------------------------------------------------
// 全局写者（仅持锁内核模块内部使用）
// ---------------------------------------------------------------------------

function writeFileFsyncAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.tmp-${path.basename(file)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function tryFsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* Windows 等不支持目录 fsync */
  }
}

function actorCheck(type, data, actor, event) {
  if (!isPlainObject(actor) || !ACTOR_KINDS.has(actor.kind) || typeof actor.id !== 'string' || actor.id.length === 0) {
    throw new GlobalEventForbiddenError('全局事件 actor 非法');
  }
  if (type === 'ledger.genesis' || type === 'ledger.repaired' || type === 'ledger.checkpoint') {
    if (actor.kind !== 'kernel' || actor.id !== 'global') throw new GlobalEventForbiddenError(`${type} 的 actor 必须是 kernel/global`);
  }
  if (type.startsWith('plugin.')) {
    if (actor.kind !== 'kernel' || actor.id !== 'plugins') throw new GlobalEventForbiddenError('plugin.* 全局事件的 actor 必须是 kernel/plugins');
  } else if (type === 'human.hint') {
    if (actor.kind !== 'human' || actor.id !== 'cli') throw new GlobalEventForbiddenError('全局 human.hint 的 actor 必须是 human/cli');
    if (!isPlainObject(data) || data.kind !== 'constraint') throw new GlobalEventForbiddenError('全局 human.hint 仅允许 constraint');
    if (Object.prototype.hasOwnProperty.call(data, 'modes')) throw new GlobalEventForbiddenError('全局约束不允许 modes 字段');
  } else if (actor.kind === 'human') {
    if (actor.id !== 'cli') throw new GlobalEventForbiddenError('全局 human 事件 actor 必须是 human/cli');
  } else if (type === 'mode.registered' || type === 'mode.retired' || type === 'tool.lifecycle' || type === 'tool.rollback' || type === 'experience.recorded' || type === 'experience.retired') {
    // 内核晋升实体事件 actor 恒 kernel/global；人类触发的全局退休/回滚仍写人工 actor（在上面的 human 分支已覆盖）。
    if (actor.id !== 'global') throw new GlobalEventForbiddenError(`${type} 的 actor 必须是 kernel/global（或人类命令 human/cli）`);
  }
  void event;
}

/**
 * 持锁打开全局账本（首次持锁创建 genesis；尾修复写 ledger.repaired）。调用方必须已持锁。
 */
export function openGlobalLedgerLocked({ rsiHome, lock, now = () => Date.now(), fsync = true } = {}) {
  if (!lock || typeof lock.assertOwned !== 'function' || typeof lock.setFence !== 'function') {
    throw new StartupError('全局账本写者必须持有全局锁（openGlobalLedgerLocked 需要 lock）', 'GLOBAL_LOCK_REQUIRED');
  }
  const p = globalPaths(rsiHome);
  try {
    assertGlobalTopology(rsiHome);
  } catch (err) {
    if (err instanceof GlobalPathUnsafeError) throw new StartupError(err.message, 'GLOBAL_PATH_UNSAFE');
    throw err;
  }
  fs.mkdirSync(p.ledgerDir, { recursive: true });
  // 防止 ledger/ 或文件被替换为符号链接。
  for (const check of [p.ledgerDir, p.ledgerFile]) {
    try {
      const st = fs.lstatSync(check);
      if (st.isSymbolicLink()) throw new StartupError(`全局账本路径含符号链接：${check}`, 'GLOBAL_PATH_UNSAFE');
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  let buf = null;
  try {
    buf = fs.readFileSync(p.ledgerFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw new StartupError(`全局账本读取失败：${err.message}`, 'GLOBAL_LEDGER_CORRUPT');
  }
  const isEmpty = buf === null || buf.length === 0;
  const state = { events: [], ledgerId: null, ledgerPrefix: null, headHash: GENESIS_PREV_HASH, filePath: p.ledgerFile };

  const append = (type, data, actor = { kind: 'kernel', id: 'global' }, { fsync: doFsync = fsync, internal = false } = {}) => {
    if (!internal && !ALLOWED_GLOBAL_TYPES.has(type)) {
      throw new GlobalEventForbiddenError(`全局账本禁止写入事件类型：${type}`);
    }
    if (internal && !ALLOWED_GLOBAL_TYPES.has(type)) throw new GlobalEventForbiddenError(`未知全局事件类型：${type}`);
    if (type === 'ledger.genesis' && state.events.length > 0) throw new GlobalEventForbiddenError('ledger.genesis 只能作为全局账本首条事件');
    if (!isPlainObject(data)) throw new GlobalEventForbiddenError('全局事件 data 必须是对象');
    actorCheck(type, data, actor);
    if (lock) {
      lock.assertOwned();
      const fence = lock.fence;
      // fencing：重读磁盘头必须与内存头一致且 seq+1 === fence。
      let disk;
      try {
        disk = readGlobalLedger({ rsiHome, readWaitMs: 0, retry: false });
      } catch (err) {
        throw new StartupError(err.message, err.code ?? 'GLOBAL_LEDGER_CORRUPT');
      }
      const diskLastSeq = disk.status === 'empty' ? -1 : disk.head.seq;
      if (diskLastSeq !== state.events.length - 1 || fence !== state.events.length) {
        throw new GlobalLockLostError('全局锁失效：账本头与 fencing 不一致');
      }
    }
    const seq = state.events.length;
    const ev = {
      v: LEDGER_VERSION,
      seq,
      id: eventIdFor(state.ledgerPrefix, seq),
      ts: nowIso(now),
      sessionId: null,
      runId: null,
      actor,
      type,
      data,
      prevHash: state.headHash,
    };
    ev.hash = computeEventHash(ev);
    const line = `${canonicalize(ev)}\n`;
    const fd = fs.openSync(state.filePath, 'a');
    try {
      fs.writeFileSync(fd, line, 'utf8');
      if (doFsync) fs.fsyncSync(fd);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      throw new Error(`全局账本写入失败：${err.message}`);
    }
    fs.closeSync(fd);
    state.events.push(structuredClone(ev));
    state.headHash = ev.hash;
    writeHeadFile();
    if (lock) {
      if (!lock.setFence(state.events.length)) throw new GlobalLockLostError('全局锁在追加后丢失');
    }
    return structuredClone(ev);
  };

  const writeHeadFile = () => {
    const last = state.events[state.events.length - 1];
    if (!last) return;
    try {
      writeFileFsyncAtomic(p.headFile, `${canonicalize({ schema: GLOBAL_HEAD_SCHEMA, ledgerId: state.ledgerId, seq: last.seq, hash: last.hash, updatedAt: nowIso(now) })}\n`);
    } catch {
      /* head.json 是派生缓存，失败不阻断 */
    }
  };

  if (isEmpty) {
    fs.mkdirSync(path.dirname(p.ledgerFile), { recursive: true });
    const ledgerId = `led-${crypto.randomBytes(4).toString('hex')}`;
    state.ledgerId = ledgerId;
    state.ledgerPrefix = ledgerId.slice(4);
    // 空文件视为尚未写 genesis；写者首次持锁创建。
    fs.writeFileSync(p.ledgerFile, '', 'utf8');
    const createdAt = nowIso(now);
    if (lock) lock.setFence(0);
    append('ledger.genesis', { ledgerId, kind: 'global', schema: GLOBAL_SCHEMA, createdAt }, { kind: 'kernel', id: 'global' });
    tryFsyncDir(p.ledgerDir);
  } else {
    const scan = scanGlobalLines(buf, {});
    if (scan.errors.length > 0) {
      if (scan.incompatible) throw new StartupError(`全局账本不兼容：${scan.errors[0]}`, 'GLOBAL_LEDGER_INCOMPATIBLE');
      throw new StartupError(`全局账本损坏：${scan.errors[0]}`, 'GLOBAL_LEDGER_CORRUPT');
    }
    if (scan.events.length === 0) throw new StartupError('全局账本缺少 genesis', 'GLOBAL_LEDGER_CORRUPT');
    state.events = scan.events.map((e) => structuredClone(e));
    state.ledgerId = scan.ledgerId;
    state.ledgerPrefix = scan.ledgerPrefix;
    state.headHash = scan.events[scan.events.length - 1].hash;
    if (lock) lock.setFence(state.events.length);
    if (scan.pendingTail) {
      const truncFd = fs.openSync(p.ledgerFile, 'r+');
      try {
        fs.ftruncateSync(truncFd, scan.goodEnd);
        fs.fsyncSync(truncFd);
      } finally {
        fs.closeSync(truncFd);
      }
      append(
        'ledger.repaired',
        { droppedBytes: scan.pendingTail.bytes, reason: 'truncated-tail' },
        { kind: 'kernel', id: 'global' },
      );
    }
    writeHeadFile();
  }

  // 写者持锁清理：.tmp-* 临时目录删除；无账本引用的版本目录移入 tools/.orphans/（不投影、不激活）。
  // 安全：逐级 lstat + readdir(withFileTypes)，绝不跟随符号链接/junction；发现链接即拒绝（越界）。
  try {
    const referenced = new Set(projectGlobalEvents(state.events, { ledgerId: state.ledgerId }).toolHistory.map((t) => `${t.name}\u0000${t.version}`));
    const toolsDir = assertSafeGlobalSubpath(rsiHome, 'tools');
    let toolsStat = null;
    try {
      toolsStat = fs.lstatSync(toolsDir);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (toolsStat && toolsStat.isDirectory()) {
      for (const ent of fs.readdirSync(toolsDir, { withFileTypes: true })) {
        const nameAbs = path.join(toolsDir, ent.name);
        const nst = fs.lstatSync(nameAbs);
        if (nst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局工具目录含符号链接：${nameAbs}`);
        if (ent.name === '.orphans') {
          if (!nst.isDirectory()) throw new GlobalPathUnsafeError(`全局 .orphans 不是目录：${nameAbs}`);
          continue;
        }
        if (!nst.isDirectory()) continue;
        const versionsRoot = path.join(nameAbs, 'versions');
        let vst = null;
        try {
          vst = fs.lstatSync(versionsRoot);
        } catch (err) {
          if (err?.code !== 'ENOENT') throw err;
        }
        if (!vst) continue;
        if (vst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局工具 versions 目录是符号链接：${versionsRoot}`);
        if (!vst.isDirectory()) continue;
        for (const child of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
          const abs = path.join(versionsRoot, child.name);
          const cst = fs.lstatSync(abs);
          if (cst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局工具版本目录含符号链接：${abs}`);
          if (!cst.isDirectory()) continue;
          if (child.name.startsWith('.tmp-')) {
            try {
              fs.rmSync(abs, { recursive: true, force: true });
            } catch {
              /* ignore */
            }
            continue;
          }
          if (!referenced.has(`${ent.name}\u0000${child.name}`)) {
            try {
              const orphans = assertSafeGlobalSubpath(rsiHome, 'tools', '.orphans');
              fs.mkdirSync(orphans, { recursive: true });
              fs.renameSync(abs, path.join(orphans, `${ent.name}-${child.name}-${crypto.randomBytes(4).toString('hex')}`));
            } catch (err) {
              if (err instanceof GlobalPathUnsafeError || err instanceof StartupError) throw err;
              /* 忽略移动失败 */
            }
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof GlobalPathUnsafeError) throw new StartupError(err.message, 'GLOBAL_PATH_UNSAFE');
    throw err;
  }

  const writer = {
    rsiHome: p.home,
    filePath: p.ledgerFile,
    ledgerId: state.ledgerId,
    ledgerPrefix: state.ledgerPrefix,
    readAll() {
      return structuredClone(state.events);
    },
    head() {
      const last = state.events[state.events.length - 1];
      if (!last) return { seq: -1, id: null, hash: GENESIS_PREV_HASH };
      return { ledgerId: state.ledgerId, seq: last.seq, id: last.id, hash: last.hash };
    },
    headRef() {
      const last = state.events[state.events.length - 1];
      return last ? refFromEvent(last, state.ledgerId) : null;
    },
    appendGlobal(type, data, actor = { kind: 'kernel', id: 'global' }, opts = {}) {
      return append(type, data, actor, opts);
    },
    findByPromotionId(promotionId) {
      const out = [];
      for (const ev of state.events) {
        const d = ev.data ?? {};
        const pid = d.origin?.promotionId ?? d.promotionId;
        if (pid !== promotionId) continue;
        out.push({ event: ev, role: ev.type === 'plugin.lifecycle' ? 'lifecycle' : ev.type === 'plugin.enabled' ? 'enabled' : 'primary' });
      }
      return out;
    },
    /** 查全局已存在实体（冲突/幂等判定）。 */
    lookupEntity({ kind, name, version, dedupeSha256, definitionSha256 } = {}) {
      const proj = projectGlobalEvents(state.events, { ledgerId: state.ledgerId });
      if (kind === 'tool' || kind === 'ui') {
        const list = kind === 'ui' ? proj.plugins : proj.toolHistory;
        const hit = kind === 'tool'
          ? list.find((t) => t.name === name && t.version === version)
          : list.find((t) => t.name === name && t.version === version);
        return hit ? { exists: true, item: hit, ref: hit.eventRef ?? null } : { exists: false };
      }
      if (kind === 'experience') {
        const all = [...proj.experiences, ...proj.experiencesRetired];
        const hit = all.find((e) => e.dedupeSha256 === dedupeSha256);
        return hit ? { exists: true, item: hit, ref: hit.recordedRef ?? null } : { exists: false };
      }
      if (kind === 'mode') {
        const all = proj.modes;
        const active = all.find((m) => m.name === name && m.state === 'active');
        if (active) return { exists: true, item: active, ref: active.registrationRef ?? null, active: true };
        const any = all.find((m) => m.name === name);
        return any ? { exists: true, item: any, ref: any.registrationRef ?? null, active: false } : { exists: false };
      }
      return { exists: false };
    },
  };
  return writer;
}

/**
 * 持全局锁执行一段写操作（内核模块用）：取锁 → 开账/校验/尾修复 → mutate(writer, lock) → 释放。
 */
export function withGlobalWriter({ rsiHome, leaseMs, waitMs, now, mutate, readWaitMs } = {}) {
  const lock = acquireGlobalLock({ rsiHome, leaseMs, waitMs, now });
  try {
    const writer = openGlobalLedgerLocked({ rsiHome, lock, now });
    return mutate(writer, lock);
  } finally {
    lock.release();
  }
}

export { acquireGlobalLock, GlobalLockBusyError, GlobalLockLostError, GlobalPathUnsafeError };
