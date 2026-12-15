// M1f：fork 核心机制（快照、子工作区、子进程、监督、失败恢复、控制通道、观察投影）。
// 契约：docs/fork-contract.md（权威）、docs/architecture-v1.md §19/§13.9。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  openLedger,
  acquireWorkspaceLock,
  ensureWorkspace,
  inspectLedger,
  canonicalize,
  sha256Tag,
  sha256Hex,
  blobPathFor,
} from './ledger.mjs';
import { projectTools, verifyVersionDir, versionDir, stagingDir, projectChanges, projectVerifications } from './tools.mjs';
import {
  resolveActiveAddenda,
  computePromptSetSha,
  projectExperienceState,
  projectToolView,
  addendumAbsPath,
  readAddendumPath,
  addendumRelPath,
} from './civilization.mjs';
import { resolveModeState } from './modes.mjs';
import { loadGlobalLayer } from './layers.mjs';
import { resolveToolCandidates } from './tool-resolve.mjs';
import { projectClaims, checkEvidenceRefLike } from './claims.mjs';
import { resolveBash, killGroup } from './bash.mjs';
import { checkKernelIntegrity } from './integrity.mjs';
import { buildKernelManifest } from './integrity.mjs';
import { ledgerUsageTokens } from './retry.mjs';
import { loadConfigLayers, CONFIG_LOAD_META } from './config.mjs';
import { processStartId, selfProcessStartId, verifyForkProcess } from './process-identity.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');
const RSI_PATH = path.join(INSTALL_ROOT, 'src', 'cli', 'rsi.mjs');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function randomHex(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function newLocalId(prefix, ledgerPrefix) {
  return `${prefix}-${ledgerPrefix}-${randomHex(4)}`;
}

export const FORK_SNAPSHOT_SCHEMA = 'rsi.fork.snapshot/1';
export const FORK_SEED_SCHEMA = 'rsi.fork.seed/1';
export const FORK_ORIGIN_SCHEMA = 'rsi.fork.origin/1';
export const FORK_CONTROL_SCHEMA = 'rsi.fork.control/1';
export const FORK_WORKSPACE_SCHEMA = 'rsi.fork.workspace/1';

const FORK_ID_RE = /^frk-[0-9a-f]{8}-[0-9a-f]{8}$/;
const MERGE_ID_RE = /^mrg-[0-9a-f]{8}-[0-9a-f]{8}$/;
const LEDGER_ID_RE = /^led-[0-9a-f]{8}$/;
const WS_ID_RE = /^ws-[0-9a-f]{8}$/;

export class ForkError extends Error {
  constructor(message, code = 'FORK_ERROR', details = {}) {
    super(message);
    this.name = 'ForkError';
    this.code = code;
    this.details = details;
  }
}

export function isForkId(v) {
  return typeof v === 'string' && FORK_ID_RE.test(v);
}

// ---------------------------------------------------------------------------
// 跨账 Ref
// ---------------------------------------------------------------------------

/** 构造严格 §3.3 形状的 Ref（无 schema 字段）。 */
export function refOfEvent(ev, ledgerId, { ledger = 'workspace', workspaceId = null, forkId = null, contentSha256 = null, source = false } = {}) {
  if (!isPlainObject(ev) || typeof ev.id !== 'string') throw new ForkError('refOfEvent: 需要事件对象');
  const ref = { ledger };
  if (source) ref.sourceLedgerId = ledgerId;
  else ref.ledgerId = ledgerId;
  if (ledger !== 'global' && workspaceId) ref.workspaceId = workspaceId;
  if (ledger === 'fork' && forkId) ref.forkId = forkId;
  ref.id = ev.id;
  ref.seq = ev.seq;
  ref.hash = ev.hash;
  if (contentSha256) ref.contentSha256 = contentSha256;
  return ref;
}

export function workspaceRefOf(ev, ledgerInfo, workspaceId, extra = {}) {
  return refOfEvent(ev, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId, ...extra });
}

export function forkRefOf(ev, { ledgerId, workspaceId, forkId }, extra = {}) {
  return refOfEvent(ev, ledgerId, { ledger: 'fork', workspaceId, forkId, ...extra });
}

export function globalRefOf(ev, ledgerId) {
  return refOfEvent(ev, ledgerId, { ledger: 'global' });
}

// ---------------------------------------------------------------------------
// 目录
// ---------------------------------------------------------------------------

export function forkRootFor(workspace, config) {
  const ws = path.resolve(workspace);
  const root = config?.fork?.root;
  if (typeof root === 'string' && root.length > 0) return path.resolve(ws, root);
  return path.join(ws, '.rsi', 'forks');
}

export function forkDirFor(workspace, config, forkId) {
  return path.join(forkRootFor(workspace, config), forkId);
}

export function childWorkspaceOf(forkDir, createdData) {
  const rel = createdData?.child?.workspacePath ?? 'workspace';
  return path.isAbsolute(rel) ? rel : path.join(forkDir, rel);
}

export function forkControlDir(forkDir) {
  return path.join(forkDir, 'control');
}

export function forkProcessedControlDir(forkDir) {
  return path.join(forkDir, 'control', 'processed');
}

// ---------------------------------------------------------------------------
// 投影
// ---------------------------------------------------------------------------

export function projectForks(events) {
  const map = new Map();
  const ensure = (forkId, ev) => {
    if (!map.has(forkId)) {
      map.set(forkId, {
        forkId,
        created: null,
        createdData: null,
        mission: '',
        budget: null,
        depth: null,
        child: null,
        state: 'created',
        stateSeq: ev?.seq ?? null,
        status: 'created',
        statusReason: null,
        recoverable: null,
        started: null,
        completed: null,
        cancelled: null,
        archived: null,
        failed: [],
        resumed: [],
        statusEvents: [],
        resumeCount: 0,
        lastResumeId: null,
        lastResumeReason: null,
        lastResumeFromRunId: null,
        autoResumeIds: new Set(),
        events: [],
      });
    }
    return map.get(forkId);
  };
  for (const ev of events) {
    const d = ev.data ?? {};
    const id = d.forkId;
    if (typeof id !== 'string' || !FORK_ID_RE.test(id)) continue;
    if (!['fork.created', 'fork.status', 'fork.started', 'fork.completed', 'fork.failed', 'fork.cancelled', 'fork.archived', 'fork.resumed'].includes(ev.type)) continue;
    const cur = ensure(id, ev);
    cur.events.push(ev);
    if (ev.type === 'fork.created') {
      cur.created = ev;
      cur.createdData = d;
      cur.mission = d.mission ?? '';
      cur.budget = d.budget ?? null;
      cur.depth = d.depth ?? null;
      cur.child = d.child ?? null;
      cur.state = 'created';
      cur.stateSeq = ev.seq;
      cur.status = 'created';
    } else if (ev.type === 'fork.status') {
      cur.statusEvents.push(ev);
      cur.state = d.status ?? cur.state;
      cur.status = d.status ?? cur.status;
      cur.statusReason = d.reason ?? null;
      cur.stateSeq = ev.seq;
      if (d.recoverable !== undefined) cur.recoverable = d.recoverable;
      if (Number.isInteger(d.resumeCount)) cur.resumeCount = Math.max(cur.resumeCount, d.resumeCount);
      if (typeof d.resumeId === 'string') cur.lastResumeId = d.resumeId;
      if (d.autoResume === true && typeof d.resumeId === 'string') cur.autoResumeIds.add(d.resumeId);
    } else if (ev.type === 'fork.started') {
      cur.started = ev;
      if (cur.state === 'created') {
        cur.state = 'running';
        cur.stateSeq = ev.seq;
      }
    } else if (ev.type === 'fork.completed') {
      cur.completed = ev;
      cur.recoverable = d.recoverable ?? null;
      cur.state = d.status === 'completed' ? 'completed' : d.status === 'timeout' ? 'timeout' : 'failed';
      cur.status = cur.state;
      cur.stateSeq = ev.seq;
    } else if (ev.type === 'fork.failed') {
      cur.failed.push(ev);
      if (cur.state !== 'archived') {
        cur.state = 'failed';
        cur.status = 'failed';
        cur.stateSeq = ev.seq;
        cur.recoverable = d.recoverable ?? null;
      }
      if (d.auto === true && typeof d.resumeId === 'string') cur.autoResumeIds.add(d.resumeId);
    } else if (ev.type === 'fork.cancelled') {
      cur.cancelled = ev;
      cur.state = 'cancelled';
      cur.status = 'cancelled';
      cur.stateSeq = ev.seq;
    } else if (ev.type === 'fork.archived') {
      cur.archived = ev;
      cur.state = 'archived';
      cur.status = 'archived';
      cur.stateSeq = ev.seq;
    } else if (ev.type === 'fork.resumed') {
      cur.resumed.push(ev);
      cur.resumeCount += 1;
      if (typeof d.resumeId === 'string') cur.lastResumeId = d.resumeId;
      cur.lastResumeReason = d.reason ?? null;
      cur.lastResumeFromRunId = d.resumedFromRunId ?? null;
      cur.recoverable = null;
      cur.state = 'running';
      cur.status = 'running';
      cur.stateSeq = ev.seq;
      if (d.auto === true && typeof d.resumeId === 'string') cur.autoResumeIds.add(d.resumeId);
    }
  }
  return [...map.values()];
}

export function getForkRecord(events, forkId) {
  return projectForks(events).find((f) => f.forkId === forkId) ?? null;
}

/** B2：fork 当前生效预算 = 最近一次 fork.resumed.budget（显式/自动覆盖）否则 fork.created.budget。 */
export function effectiveBudgetForRecord(record) {
  const fromResume = record?.resumed?.length ? record.resumed[record.resumed.length - 1].data?.budget : null;
  const final = isPlainObject(fromResume) ? fromResume : record?.createdData?.budget ?? record?.budget ?? null;
  if (!isPlainObject(final)) return null;
  return {
    mode: final.mode === 'unlimited' ? 'unlimited' : 'limited',
    maxTurns: final.maxTurns,
    maxActions: final.maxActions,
    wallClockMs: final.wallClockMs,
    maxTokens: final.maxTokens === undefined ? null : final.maxTokens,
  };
}

export function forkIsArchived(record) {
  return Boolean(record && (record.archived || record.state === 'archived'));
}

// ---------------------------------------------------------------------------
// 子账本读取（只读、容忍尾半行；不取锁）
// ---------------------------------------------------------------------------

export function readChildState(forkDir, createdData) {
  const childWs = childWorkspaceOf(forkDir, createdData);
  const childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  let status = null;
  try {
    const raw = fs.readFileSync(path.join(childWs, '.rsi', 'fork', 'status.json'), 'utf8');
    const obj = JSON.parse(raw);
    if (isPlainObject(obj)) status = obj;
  } catch {
    status = null;
  }
  return { childWs, childInfo, status };
}

export function readJsonFileOrNull(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(obj) ? obj : null;
  } catch {
    return null;
  }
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

export function childStatusPid(forkDir, createdData) {
  // 父在每次 spawn 后写 runtime.json；优先它，避免子 status.json 陈旧 pid 误判。
  const rec = readJsonFileOrNull(path.join(forkDir, 'runtime.json'));
  if (rec && Number.isInteger(rec.pid) && rec.pid > 0) return rec.pid;
  const st = readChildState(forkDir, createdData).status;
  if (st && Number.isInteger(st.pid) && st.pid > 0) return st.pid;
  return null;
}

/** 返回子内核进程引用 {pid,startId,forkId,childWs}；startId 用于 PID 复用安全校验。 */
export function childProcessInfo(forkDir, createdData, record = null) {
  const rec = readJsonFileOrNull(path.join(forkDir, 'runtime.json'));
  const st = readChildState(forkDir, createdData).status;
  const pid = (rec && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : null) ?? (st && Number.isInteger(st.pid) && st.pid > 0 ? st.pid : null) ?? record?.started?.data?.child?.pid ?? null;
  const startId = (rec && typeof rec.startId === 'string' && rec.startId) || (st && typeof st.processStartId === 'string' && st.processStartId) || null;
  const childWs = childWorkspaceOf(forkDir, createdData);
  return { pid, startId, forkId: record?.forkId ?? createdData?.forkId ?? null, childWs, runId: rec?.runId ?? st?.runId ?? null };
}

/** B5：按 pid + 记录的身份判活（startId 不符视为旧进程已死，避免 PID 复用被当成活子）。 */
export function childProcessAlive(forkDir, createdData, record = null) {
  const info = childProcessInfo(forkDir, createdData, record);
  if (!info.pid || !pidAlive(info.pid)) return false;
  if (info.startId) {
    const cur = processStartId(info.pid);
    if (cur && cur !== info.startId) return false;
  }
  return true;
}

export function isForkChildAlive(forkDir, createdData, record = null) {
  const pid = childStatusPid(forkDir, createdData) ?? record?.started?.data?.child?.pid ?? null;
  return pid ? pidAlive(pid) : false;
}

// ---------------------------------------------------------------------------
// 进程/环境
// ---------------------------------------------------------------------------

const CHILD_ENV_ALLOW = ['PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'WINDIR'];

export function buildChildEnv(parentEnv, config, { forkId, forkDepth = 1, forkRoot = null, rsiHome = null } = {}) {
  const env = {};
  for (const k of CHILD_ENV_ALLOW) if (parentEnv?.[k] !== undefined) env[k] = parentEnv[k];
  const home = rsiHome ?? config?.rsiHome ?? parentEnv?.RSI_HOME;
  if (typeof home === 'string' && home.length > 0) env.RSI_HOME = home;
  const keyEnv = config?.model?.apiKeyEnv;
  if (typeof keyEnv === 'string' && keyEnv.length > 0 && parentEnv?.[keyEnv] !== undefined) env[keyEnv] = parentEnv[keyEnv];
  env.RSI_FORK_ID = forkId;
  env.RSI_FORK_DEPTH = String(forkDepth);
  if (typeof forkRoot === 'string' && forkRoot.length > 0) env.RSI_FORK_ROOT = path.resolve(forkRoot);
  return env;
}

export function writeControlFile(forkDir, { kind, reason = null, requestedBy = { kind: 'agent', id: 'main' }, controlId = null, extra = {} }) {
  const controlId2 = controlId ?? `ctl-${randomHex(8)}`;
  const dir = forkControlDir(forkDir);
  fs.mkdirSync(dir, { recursive: true });
  const obj = {
    schema: FORK_CONTROL_SCHEMA,
    controlId: controlId2,
    kind,
    reason,
    requestedBy,
    createdAt: new Date().toISOString(),
    ...extra,
  };
  const tmp = path.join(dir, `.tmp-${process.pid}-${randomHex(4)}`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, `${canonicalize(obj)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, path.join(dir, `${controlId2}.json`));
  return obj;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function peekGenesisKind(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const obj = JSON.parse(buf.subarray(0, n).toString('utf8').split('\n', 1)[0]);
      return obj?.data?.kind ?? null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function killPid(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * 终止 fork 子进程树：POSIX 用进程组（子进程 detached → pid 即 pgid）SIGTERM→SIGKILL；
 * Windows 用 taskkill /PID <pid> /T /F（等价 tree-kill）。返回 kill 记录。
 */
export async function killProcessTree(pid, { graceMs = 3000, includeGroup = true, startId = null, forkId = null, childWs = null } = {}) {
  const info = { pid: Number(pid), platform: process.platform, termAt: new Date().toISOString(), killAt: null, tookMs: 0, method: process.platform === 'win32' ? 'taskkill' : 'posix-pgid', killed: false };
  if (!Number.isInteger(info.pid) || info.pid <= 1) return info;
  const t0 = Date.now();
  // B5：kill 前校验进程身份；pid 已被复用时绝不杀无关进程。
  const identity = verifyForkProcess({ pid: info.pid, startId, forkId, childWs });
  if (!identity.alive) {
    info.killed = true;
    info.skipped = true;
    info.reason = 'not_alive';
    info.tookMs = Date.now() - t0;
    return info;
  }
  if (!identity.verified) {
    info.killed = false;
    info.skipped = true;
    info.reason = identity.reason ?? 'identity_unverified';
    info.tookMs = Date.now() - t0;
    return info;
  }
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(info.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
    } catch {
      /* ignore */
    }
    info.killAt = new Date().toISOString();
    info.killed = !pidAlive(info.pid);
    info.tookMs = Date.now() - t0;
    return info;
  }
  const targetGroup = includeGroup ? -info.pid : info.pid;
  try {
    process.kill(targetGroup, 'SIGTERM');
  } catch {
    try {
      process.kill(info.pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
  }
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline && (pidAlive(info.pid) || groupAlive(info.pid))) await sleep(25);
  if (pidAlive(info.pid) || groupAlive(info.pid)) {
    info.killAt = new Date().toISOString();
    try {
      process.kill(targetGroup, 'SIGKILL');
    } catch {
      try {
        process.kill(info.pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    const end = Date.now() + 1500;
    while (Date.now() < end && (pidAlive(info.pid) || groupAlive(info.pid))) await sleep(25);
  }
  info.killed = !pidAlive(info.pid);
  info.tookMs = Date.now() - t0;
  return info;
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** 清理子账本里未闭合动作的进程组（子内核被强杀后的无主动作 PGID）。 */
export async function cleanupChildActionGroups(childWs, childEvents, { bashPath = null, graceMs = 500 } = {}) {
  const started = new Map();
  const executed = new Set();
  for (const ev of childEvents ?? []) {
    if (ev.type === 'action.started' && ev.data?.actionId) started.set(ev.data.actionId, { pgid: ev.data.pgid ?? ev.data.pid ?? null, startId: ev.data.startId ?? null });
    if (ev.type === 'action.executed' && ev.data?.actionId) executed.add(ev.data.actionId);
  }
  const killed = [];
  for (const [actionId, info] of started) {
    if (executed.has(actionId)) continue;
    const pgid = info.pgid;
    const pidFile = path.join(childWs, '.rsi', 'tmp', 'pids', `${actionId}.pid`);
    let target = pgid;
    if (!target) {
      try {
        target = fs.readFileSync(pidFile, 'utf8').trim();
      } catch {
        target = null;
      }
    }
    if (!target || !/^\d+$/.test(String(target)) || Number(target) <= 1) continue;
    // B5：记录过 startId 的动作组先校验身份；不匹配/不可验证则跳过，避免 pgid 复用误杀。
    if (typeof info.startId === 'string' && info.startId.length > 0) {
      const current = processStartId(Number(target));
      if (!current || current !== info.startId) continue;
    }
    if (bashPath) {
      try {
        await killGroup(bashPath, String(target), graceMs);
        killed.push({ actionId, pgid: String(target) });
      } catch {
        /* ignore */
      }
    } else if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/PID', String(target), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15000 });
        killed.push({ actionId, pgid: String(target) });
      } catch {
        /* ignore */
      }
    } else {
      try {
        process.kill(-Number(target), 'SIGKILL');
        killed.push({ actionId, pgid: String(target) });
      } catch {
        /* ignore */
      }
    }
  }
  return killed;
}

// ---------------------------------------------------------------------------
// 文件工具
// ---------------------------------------------------------------------------

function writeFileAtomic(file, text, { mode = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomHex(4)}.tmp`;
  const fd = fs.openSync(tmp, 'w', mode ?? 0o666);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, obj, opts = {}) {
  writeFileAtomic(file, `${canonicalize(obj)}\n`, opts);
}

function copyFileFsync(src, dst) {
  const buf = fs.readFileSync(src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const fd = fs.openSync(dst, 'w');
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 复制目录树（跳过符号链接/联接点）。返回复制的文件数。 */
function copyTree(srcDir, dstDir) {
  let count = 0;
  const walk = (rel) => {
    const src = rel ? path.join(srcDir, ...rel.split('/')) : srcDir;
    const dst = rel ? path.join(dstDir, ...rel.split('/')) : dstDir;
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      for (const ent of fs.readdirSync(src).sort()) walk(rel ? `${rel}/${ent}` : ent);
      return;
    }
    if (!st.isFile()) return;
    copyFileFsync(src, dst);
    count += 1;
  };
  walk('');
  return count;
}

function walkFiles(rootDir, { skipSymlinks = true } = {}) {
  const out = [];
  const walk = (rel) => {
    const abs = rel ? path.join(rootDir, ...rel.split('/')) : rootDir;
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      if (!skipSymlinks) out.push({ rel, symlink: true });
      return;
    }
    if (st.isDirectory()) {
      for (const ent of fs.readdirSync(abs).sort()) walk(rel ? `${rel}/${ent}` : ent);
      return;
    }
    if (st.isFile()) out.push({ rel, abs, bytes: st.size, mode: st.mode & 0o777 });
  };
  walk('');
  return out;
}

function sha256File(file) {
  return sha256Tag(fs.readFileSync(file));
}

// ---------------------------------------------------------------------------
// 父工作区是否为 fork 自身
// ---------------------------------------------------------------------------

export function ownForkInfo(workspace, events) {
  const ws = path.resolve(workspace);
  const genesis = (events ?? []).find((e) => e.type === 'ledger.genesis');
  if (!genesis || genesis.data?.kind !== 'fork') return null;
  const manifest = readJsonFileOrNull(path.join(ws, '.rsi', 'fork', 'manifest.json'));
  const seed = readJsonFileOrNull(path.join(ws, '.rsi', 'fork', 'seed.json'));
  return {
    forkId: genesis.data.forkId,
    globalHeadRef: genesis.data.globalHeadRef ?? null,
    originRef: genesis.data.origin ?? null,
    manifest,
    seed,
    depth: Number.isInteger(manifest?.depth) ? manifest.depth : 1,
    rootForkId: manifest?.rootForkId ?? manifest?.forkId ?? genesis.data.forkId,
    limits: isPlainObject(manifest?.limits) ? manifest.limits : {},
    budget: manifest?.budget ?? null,
    snapshotSha: manifest?.snapshotSha ?? null,
    parentRef: manifest?.parentRef ?? null,
    mission: manifest?.mission ?? '',
  };
}

// ---------------------------------------------------------------------------
// 子运行时上下文（子内核启动/恢复用）
// ---------------------------------------------------------------------------

function verifySeedHash(seedFile) {
  if (!isPlainObject(seedFile) || typeof seedFile.seedSha !== 'string') return false;
  const body = { ...seedFile };
  delete body.seedSha;
  delete body.snapshotSha;
  delete body.origin;
  return sha256Tag(canonicalize(body)) === seedFile.seedSha;
}

/**
 * 读取并校验子工作区的 fork 上下文。strict=true 时（--fork-child）校验内核版本/manifest、
 * forkId、origin/manifest/seed 哈希与归档标记；任何不符返回 {ok:false, reason}。
 */
export function loadForkChildContext({ workspace, forkId = null, config = null, strict = false, installRoot = INSTALL_ROOT, allowArchived = false } = {}) {
  const ws = path.resolve(workspace);
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  if (!info.exists || info.errors.length > 0) return { ok: false, reason: `子账本不可读或损坏：${info.errors?.[0] ?? 'missing'}` };
  const genesis = info.events.find((e) => e.type === 'ledger.genesis');
  if (!genesis || genesis.data?.kind !== 'fork') return { ok: false, reason: '不是 fork 子账本（genesis.kind≠fork）' };
  if (forkId && genesis.data.forkId !== forkId) return { ok: false, reason: `forkId 不匹配：genesis=${genesis.data.forkId} 期望=${forkId}` };
  const forkDir = path.dirname(ws);
  const manifest = readJsonFileOrNull(path.join(ws, '.rsi', 'fork', 'manifest.json')) ?? readJsonFileOrNull(path.join(forkDir, 'snapshot', 'manifest.json'));
  const seedFile = readJsonFileOrNull(path.join(ws, '.rsi', 'fork', 'seed.json'));
  const origin = readJsonFileOrNull(path.join(ws, '.rsi', 'fork', 'origin.json'));
  const archivedMarker = fs.existsSync(path.join(ws, '.rsi', 'fork', 'archived.json'));
  const checks = { manifest: Boolean(manifest), seed: Boolean(seedFile), origin: Boolean(origin), archived: archivedMarker };
  if (!manifest) return { ok: false, reason: '缺少 fork manifest.json', forkDir, checks };
  if (!seedFile) return { ok: false, reason: '缺少 fork seed.json', forkDir, checks };
  if (forkId && manifest.forkId !== forkId) return { ok: false, reason: 'manifest.forkId 与 --fork-child 不一致', forkDir, checks };
  if (seedFile.forkId !== manifest.forkId) return { ok: false, reason: 'seed.forkId 与 manifest.forkId 不一致', forkDir, checks };
  if (seedFile.snapshotSha !== manifest.snapshotSha) return { ok: false, reason: 'seed.snapshotSha 与 manifest.snapshotSha 不一致', forkDir, checks };
  if (!verifySeedHash(seedFile)) return { ok: false, reason: 'seedSha 校验失败（seed.json 被改动）', forkDir, checks };
  // 复算 manifest snapshotSha
  try {
    const without = { ...manifest };
    delete without.snapshotSha;
    if (sha256Tag(canonicalize(without)) !== manifest.snapshotSha) return { ok: false, reason: 'snapshotSha 校验失败（manifest 被改动）', forkDir, checks };
  } catch (err) {
    return { ok: false, reason: `manifest 规范化失败：${err.message}`, forkDir, checks };
  }
  // origin/manifest 一致性
  const originRef = origin?.originRef ?? genesis.data.origin;
  if (!isPlainObject(originRef) || originRef.id !== genesis.data.origin?.id || originRef.ledgerId !== genesis.data.origin?.ledgerId) {
    return { ok: false, reason: 'origin.json 与 genesis.origin 不一致', forkDir, checks };
  }
  if (manifest.parentRef && originRef.seq !== undefined && manifest.parentRef.seq !== undefined && originRef.seq !== manifest.parentRef.seq + 1) {
    // fork.created 紧接 parentRef；hash 链由父账本校验，这里只做 seq 邻近审计（非致命）。
    checks.originSeqAdjacent = false;
  }
  if (archivedMarker && !allowArchived) return { ok: false, reason: 'fork 已归档，拒绝启动', archived: true, forkDir, checks };
  if (strict) {
    const integrity = checkKernelIntegrity({ installRoot });
    if (!integrity.manifestSha || manifest.kernelManifestSha !== integrity.manifestSha) {
      return { ok: false, reason: `内核清单不匹配：manifest=${manifest.kernelManifestSha} 当前=${integrity.manifestSha}`, forkDir, checks };
    }
    if (seedFile.kernelVersion && manifest.kernelVersion && seedFile.kernelVersion !== manifest.kernelVersion) {
      return { ok: false, reason: 'seed.kernelVersion 与 manifest 不一致', forkDir, checks };
    }
  }
  const forkCtx = {
    forkId: manifest.forkId,
    mission: seedFile.mission ?? manifest.mission ?? '',
    seed: seedFile,
    candidates: Array.isArray(seedFile.candidates) ? seedFile.candidates : [],
    activeModes: Array.isArray(seedFile.activeModes) ? seedFile.activeModes : Array.isArray(manifest.activeModes) ? manifest.activeModes : [],
    globalHeadRef: genesis.data.globalHeadRef ?? manifest.globalHeadRef ?? null,
    originForkRef: genesis.data.origin ?? originRef,
    manifest,
    forkDir,
    controlDir: forkControlDir(forkDir),
    budget: seedFile.budget ?? manifest.budget ?? null,
    timeoutMs: seedFile.timeoutMs ?? manifest.timeoutMs ?? null,
    depth: manifest.depth ?? 1,
    rootForkId: manifest.rootForkId ?? manifest.forkId,
    snapshotSha: manifest.snapshotSha,
    archived: archivedMarker,
  };
  return { ok: true, forkCtx, manifest, seedFile, genesis, forkDir, archived: archivedMarker };
}

/** 读取子账本中当前 run 执行所需的最新控制文件（control 文件按名排序）。 */
export function listControlFiles(forkDir) {
  const dir = forkControlDir(forkDir);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^ctl-[0-9a-f]+\.json$/.test(n) || /\.json$/.test(n)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const abs = path.join(dir, n);
    const obj = readJsonFileOrNull(abs);
    if (!obj) continue;
    if (obj.schema !== FORK_CONTROL_SCHEMA || typeof obj.controlId !== 'string' || !['stop', 'pause', 'resume', 'archive'].includes(obj.kind)) continue;
    out.push({ file: n, abs, obj });
  }
  return out;
}

export function moveControlToProcessed(forkDir, name) {
  try {
    const dir = forkProcessedControlDir(forkDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(path.join(forkControlDir(forkDir), name), path.join(dir, name));
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 快照构建
// ---------------------------------------------------------------------------

function readPackageVersion(installRoot = INSTALL_ROOT) {
  try {
    return JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function readBasePrompt(installRoot = INSTALL_ROOT) {
  try {
    return fs.readFileSync(path.join(installRoot, 'prompts', 'base.md'), 'utf8');
  } catch {
    return '';
  }
}

function latestEvent(events, pred) {
  for (let i = events.length - 1; i >= 0; i -= 1) if (pred(events[i])) return events[i];
  return null;
}

function toolOriginRef(events, ledgerInfo, workspaceId, name, version, parentSeed) {
  const ev = latestEvent(
    events,
    (e) =>
      (e.type === 'tool.lifecycle' && e.data?.tool === name && e.data?.version === version && ['trial', 'stable'].includes(e.data?.to)) ||
      (e.type === 'change.adopted' && (e.data?.tool === name || e.data?.target?.name === name) && (e.data?.version === version || e.data?.target?.version === version)) ||
      (e.type === 'tool.rollback' && e.data?.tool === name && e.data?.toVersion === version),
  );
  if (ev) return refOfEvent(ev, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId });
  const st = (parentSeed?.tools ?? []).find((t) => t && t.name === name && t.version === version);
  return st?.originRef ?? null;
}

function promptOriginRef(events, ledgerInfo, workspaceId, changeId, parentSeed) {
  const ev = latestEvent(events, (e) => e.type === 'prompt.applied' && e.data?.changeId === changeId);
  if (ev) return refOfEvent(ev, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId });
  const st = (parentSeed?.prompts ?? []).find((p) => p && p.changeId === changeId);
  return st?.originRef ?? null;
}

function modeDefinitionFromEvent(ev) {
  return {
    name: ev.data?.name,
    description: ev.data?.description ?? '',
    extends: Array.isArray(ev.data?.extends) ? ev.data.extends.slice() : [],
    tags: Array.isArray(ev.data?.tags) ? ev.data.tags.slice() : [],
  };
}

function scanWorkspaceCopy(ws, exclude) {
  const excluded = new Set(Array.isArray(exclude) ? exclude : []);
  const files = [];
  let bytes = 0;
  let symlinksSkipped = 0;
  const walk = (rel) => {
    const abs = rel ? path.join(ws, ...rel.split('/')) : ws;
    let ents;
    try {
      ents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      const segs = relPath.split('/');
      if (segs.some((s) => excluded.has(s))) continue;
      const absPath = path.join(ws, ...relPath.split('/'));
      let st;
      try {
        st = fs.lstatSync(absPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        symlinksSkipped += 1;
        continue;
      }
      if (st.isDirectory()) {
        walk(relPath);
        continue;
      }
      if (!st.isFile()) continue;
      let buf;
      try {
        buf = fs.readFileSync(absPath);
      } catch {
        continue;
      }
      bytes += buf.length;
      files.push({ path: relPath, sha256: sha256Tag(buf), bytes: buf.length, mode: st.mode & 0o777 });
    }
  };
  walk('');
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, bytes, symlinksSkipped };
}

function resolveCandidateSpecs({ ws, events, ledgerInfo, values, parentSeed, forkIdPrefix }) {
  const out = [];
  const seen = new Set();
  for (const rawValue of values ?? []) {
    if (typeof rawValue !== 'string' || rawValue.trim() === '') throw new ForkError('--candidate 必须是非空字符串', 'USAGE');
    const value = rawValue.trim();
    let stagingRel = null;
    let parentChangeRef = null;
    let intentRef = null;
    let kind = null;
    let manifestSha = null;
    if (/^chg-[0-9a-f]{8}-[0-9a-f]{8}$/.test(value)) {
      const changes = projectChanges(events);
      const ch = changes.find((c) => c.changeId === value);
      const proposed = events.find((e) => e.type === 'change.proposed' && e.data?.changeId === value);
      if (!ch || !proposed) throw new ForkError(`候选变更不存在或未落盘：${value}`, 'candidate_not_found');
      stagingRel = proposed.data?.stagingPath ?? null;
      kind = ch.kind === 'prompt' ? 'prompt' : 'tool';
      const adopted = latestEvent(events, (e) => e.type === 'change.adopted' && e.data?.changeId === value);
      if (adopted) parentChangeRef = refOfEvent(adopted, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId });
      const intentEv = events.find((e) => e.type === 'intent.created' && e.data?.intentId === proposed.data?.intentId);
      if (intentEv) intentRef = refOfEvent(intentEv, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId });
      if (!stagingRel) throw new ForkError(`候选变更没有 staging 路径：${value}`, 'candidate_not_found');
    } else {
      stagingRel = value.replace(/\\/g, '/');
    }
    if (!stagingRel.startsWith('.rsi/staging/')) throw new ForkError(`候选路径必须在 .rsi/staging/ 内：${rawValue}`, 'candidate_outside_staging');
    const absStaging = path.resolve(ws, ...stagingRel.split('/'));
    const stagingRoot = path.resolve(ws, '.rsi', 'staging');
    const relCheck = path.relative(stagingRoot, absStaging);
    if (relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
      throw new ForkError(`候选路径越出 staging：${rawValue}`, 'candidate_outside_staging');
    }
    let st;
    try {
      st = fs.lstatSync(absStaging);
    } catch {
      throw new ForkError(`候选 staging 不存在：${rawValue}`, 'candidate_not_found');
    }
    if (st.isSymbolicLink()) throw new ForkError(`候选 staging 不能是符号链接：${rawValue}`, 'candidate_invalid');
    let files = [];
    if (st.isDirectory()) {
      files = walkFiles(absStaging).map((f) => ({ rel: f.rel, abs: f.abs, bytes: f.bytes }));
    } else if (st.isFile()) {
      files = [{ rel: path.basename(absStaging), abs: absStaging, bytes: st.size }];
    } else {
      throw new ForkError(`候选 staging 不是普通文件/目录：${rawValue}`, 'candidate_invalid');
    }
    if (!kind) {
      if (absStaging.includes(`${path.sep}tools${path.sep}`)) kind = 'tool';
      else if (absStaging.includes(`${path.sep}prompts${path.sep}`)) kind = 'prompt';
      else kind = 'tool';
    }
    const fileEntries = files.map((f) => ({
      rel: f.rel,
      abs: f.abs,
      sha256: sha256File(f.abs),
      bytes: fs.statSync(f.abs).size,
    }));
    const manifestFile = fileEntries.find((f) => f.rel === 'manifest.json');
    manifestSha = manifestFile?.sha256 ?? null;
    let candidateId;
    do {
      candidateId = `fcand-${forkIdPrefix}-${randomHex(4)}`;
    } while (seen.has(candidateId));
    seen.add(candidateId);
    out.push({
      candidateId,
      kind,
      parentChangeRef,
      intentRef,
      manifestSha,
      absStaging,
      files: fileEntries,
      path: `.rsi/fork/candidates/${candidateId}`,
    });
  }
  return out;
}

function stripSecretFields(obj) {
  if (Array.isArray(obj)) return obj.map(stripSecretFields);
  if (!isPlainObject(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'apiKey' || k === 'secret' || k === 'token' || k === 'password') continue;
    out[k] = stripSecretFields(v);
  }
  return out;
}

function childSafeConfig(config, budget) {
  const model = isPlainObject(config?.model) ? config.model : {};
  const modelOut = {};
  for (const k of [
    'provider',
    'model',
    'baseUrl',
    'apiKeyEnv',
    'maxOutputTokens',
    'contextWindow',
    'maxTokens',
    'stream',
    'streamFallback',
    'connectTimeoutMs',
    'idleTimeoutMs',
    'totalTimeoutMs',
    'maxStreamBytes',
    'streamIncludeUsage',
    'anthropicVersion',
    'vision',
    'reasoning',
  ]) {
    if (model[k] !== undefined) modelOut[k] = model[k];
  }
  if (isPlainObject(model.retry)) {
    const retry = {};
    for (const k of ['maxAttempts', 'maxTotalAttempts', 'baseDelayMs', 'maxDelayMs', 'jitter', 'respectRetryAfter', 'maxRetryAfterMs', 'totalWaitMs', 'maxEmptyAttempts']) {
      if (model.retry[k] !== undefined) retry[k] = model.retry[k];
    }
    modelOut.retry = retry;
  }
  if (isPlainObject(model.fallback)) {
    const fallback = { enabled: Boolean(model.fallback.enabled), sticky: model.fallback.sticky !== false, profiles: [] };
    for (const p of Array.isArray(model.fallback.profiles) ? model.fallback.profiles : []) {
      if (!isPlainObject(p)) continue;
      const pick = {};
      for (const k of ['name', 'provider', 'baseUrl', 'model', 'apiKeyEnv', 'contextWindow', 'maxOutputTokens', 'maxTokens', 'vision', 'reasoning', 'anthropicVersion']) {
        if (p[k] !== undefined) pick[k] = p[k];
      }
      fallback.profiles.push(pick);
    }
    modelOut.fallback = fallback;
  }
  const out = {
    model: modelOut,
    budget: { ...budget },
    ...(isPlainObject(config?.bash) ? { bash: config.bash } : {}),
    ...(isPlainObject(config?.eval) ? { eval: config.eval } : {}),
    ...(isPlainObject(config?.compaction) ? { compaction: config.compaction } : {}),
    ...(isPlainObject(config?.image) ? { image: config.image } : {}),
    ...(isPlainObject(config?.ui) ? { ui: config.ui } : {}),
    ...(isPlainObject(config?.civilization) ? { civilization: config.civilization } : {}),
    ...(isPlainObject(config?.promotion) ? { promotion: config.promotion } : {}),
    fork: { ...(isPlainObject(config?.fork) ? config.fork : {}), root: null },
  };
  return out;
}

/**
 * B2：创建与恢复共用的预算规范化。override 非空字段覆盖 inherited；
 * 统一校验 mode/正整数/allowUnlimited/fork.maxBudget/fork.maxWallClockMs/timeoutMs。
 */
export function normalizeForkBudget({ config, inherited = null, override = null, timeoutMs = undefined } = {}) {
  const cfg = config?.fork ?? {};
  const base = isPlainObject(inherited)
    ? inherited
    : isPlainObject(cfg.defaultBudget)
      ? cfg.defaultBudget
      : { mode: 'limited', maxTurns: 20, maxActions: 60, wallClockMs: 1800000 };
  const over = isPlainObject(override) ? override : {};
  let mode = over.mode ?? base.mode ?? 'limited';
  mode = String(mode).toLowerCase() === 'infinite' ? 'unlimited' : String(mode).toLowerCase();
  if (!['limited', 'unlimited'].includes(mode)) throw new ForkError(`budget.mode 不支持：${mode}`, 'USAGE');
  if (mode === 'unlimited' && cfg.allowUnlimited === false) throw new ForkError('fork.allowUnlimited=false，禁止 unlimited 预算', 'USAGE');
  const maxTurns = over.maxTurns ?? base.maxTurns ?? 20;
  const maxActions = over.maxActions ?? base.maxActions ?? 60;
  const wallClockMs = over.wallClockMs ?? base.wallClockMs ?? 1800000;
  const maxTokens = over.maxTokens !== undefined ? over.maxTokens : base.maxTokens !== undefined ? base.maxTokens : null;
  for (const [k, v] of [['maxTurns', maxTurns], ['maxActions', maxActions], ['wallClockMs', wallClockMs]]) {
    if (!Number.isInteger(v) || v <= 0) throw new ForkError(`budget.${k} 必须是正整数（0/负数不是无限）`, 'USAGE');
  }
  const maxBudget = cfg.maxBudget ?? { maxTurns: 200, maxActions: 500 };
  const maxWall = cfg.maxWallClockMs ?? 86400000;
  if (maxTurns > maxBudget.maxTurns || maxActions > maxBudget.maxActions || wallClockMs > maxWall) {
    throw new ForkError('子预算超出 fork.maxBudget/maxWallClockMs 硬上限', 'fork_limit');
  }
  if (maxTokens !== null && (!Number.isInteger(maxTokens) || maxTokens <= 0)) throw new ForkError('budget.maxTokens 必须是正整数或 null', 'USAGE');
  const budget = { mode, maxTurns, maxActions, wallClockMs, maxTokens };
  let timeout = timeoutMs !== undefined ? timeoutMs : mode === 'unlimited' ? maxWall : Math.min(maxWall, wallClockMs + 60000);
  if (!Number.isInteger(timeout) || timeout <= 0) throw new ForkError('timeoutMs 必须是正整数', 'USAGE');
  if (timeout > maxWall) timeout = maxWall;
  return { budget, timeoutMs: timeout };
}

function seedExperienceMeta(x) {
  return {
    experienceId: x.experienceId,
    title: x.title,
    kind: x.kind ?? null,
    inject: x.inject ?? 'normal',
    evidenceScope: 'external',
    originRef: x.originRef ?? null,
  };
}

function seedModeMeta(x) {
  return { name: x.name, definitionSha: x.definitionSha, originRef: x.originRef ?? null };
}

function seedToolMeta(x) {
  return {
    name: x.name,
    version: x.version,
    state: x.state,
    modeBinding: x.modeBinding ?? '',
    manifestSha: x.manifestSha ?? null,
    filesSha: x.filesSha ?? null,
    modes: Array.isArray(x.modes) ? x.modes.slice() : [],
    originRef: x.originRef ?? null,
  };
}

/**
 * 构建快照内容（不写盘）：manifest、seed、copy plan、child config。
 */
export function buildForkSnapshot(ctx, opts = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const events = ctx.ledger.readAll();
  const ledgerInfo = { ledgerId: ctx.ledger.ledgerId, workspaceId: ctx.ledger.workspaceId, ledgerPrefix: ctx.ledger.ledgerPrefix };
  const myFork = ownForkInfo(ws, events);
  const forkCtx =
    ctx.forkCtx ??
    (myFork
      ? { forkId: myFork.forkId, seed: myFork.seed, activeModes: myFork.manifest?.activeModes ?? [], globalHeadRef: myFork.globalHeadRef, mission: myFork.mission, manifest: myFork.manifest }
      : null);
  const globalLayer = ctx.globalLayer ?? null;
  const mission = typeof opts.mission === 'string' ? opts.mission : '';
  if (mission.trim() === '') throw new ForkError('fork.create 需要 mission（非空）', 'USAGE');
  const purpose = opts.purpose ?? (opts.baseline ? 'baseline' : 'candidate');
  const baseline = opts.baseline === true || purpose === 'baseline';
  const workspacePolicy = opts.workspacePolicy ?? 'copy';
  if (!['copy', 'new'].includes(workspacePolicy)) {
    if (workspacePolicy === 'shared-ro') throw new ForkError('shared-ro 在 v0.1 不支持（退出 2）', 'USAGE');
    throw new ForkError(`workspacePolicy 不支持：${workspacePolicy}`, 'USAGE');
  }
  if (baseline && Array.isArray(opts.candidates) && opts.candidates.length > 0) throw new ForkError('baseline fork 不允许候选变更', 'USAGE');

  const modeState = resolveModeState(events, config, { globalLayer, fork: forkCtx });
  let activeModes = modeState.activeModes;
  if (Array.isArray(opts.modes) && opts.modes.length > 0) activeModes = [...new Set(opts.modes.filter((x) => typeof x === 'string'))].sort();
  const basePrompt = readBasePrompt(INSTALL_ROOT);
  const basePromptSha = sha256Tag(basePrompt);
  const promptSetSha = computePromptSetSha({ events, ws, activeModes, basePrompt, seed: forkCtx?.seed?.prompts ?? null });

  // 工具完整快照（含冲突/未注入 active 候选）
  const resolved = resolveToolCandidates({ workspaceEvents: events, globalLayer, activeModes, ws, fork: forkCtx });
  const conflictNames = new Set((resolved.conflicts ?? []).map((c) => c.name));
  const tools = [];
  const seedTools = [];
  const copyTools = [];
  for (const name of Object.keys(resolved.candidates).sort()) {
    for (const c of resolved.candidates[name]) {
      if (!['trial', 'stable'].includes(c.state)) continue;
      const modes = Array.isArray(c.modes) ? c.modes.slice() : [];
      if (modes.length > 0 && !modes.some((m) => activeModes.includes(m))) continue;
      let vd = null;
      let srcDir = null;
      if (c.layer === 'global') {
        const gt = (globalLayer?.tools ?? []).find((t) => t && t.name === name && t.version === c.version);
        if (gt) vd = { ok: true, manifestSha256: gt.manifestSha256, filesSha256: gt.filesSha256, snapshotSha256: gt.snapshotSha256 };
      } else {
        srcDir = path.join(ws, '.rsi', 'tools', name, 'versions', c.version);
        vd = verifyVersionDir({ ws, name, version: c.version, dir: srcDir, checkDependencies: false });
      }
      const manifestSha = vd?.ok ? vd.manifestSha256 : c.manifestSha256 ?? null;
      const filesSha = vd?.ok ? vd.filesSha256 : c.filesSha256 ?? null;
      const snapshotSha = vd?.ok ? vd.snapshotSha256 : c.snapshotSha256 ?? null;
      const originRef = toolOriginRef(events, ledgerInfo, ledgerInfo.workspaceId, name, c.version, forkCtx?.seed);
      const entry = {
        name,
        version: c.version,
        state: c.state,
        layer: c.layer,
        modes,
        modeBinding: c.modeBinding ?? '',
        conflict: conflictNames.has(name),
        manifestSha,
        filesSha,
        snapshotSha,
        integrity: snapshotSha ?? manifestSha,
        originRef,
        dir: c.layer === 'global' ? null : `.rsi/tools/${name}/versions/${c.version}`,
        healthy: vd ? vd.ok : false,
      };
      tools.push(entry);
      if (c.layer !== 'global' && vd?.ok) {
        const stMeta = {
          name,
          version: c.version,
          state: c.state,
          modeBinding: c.modeBinding ?? modes.slice().sort().join(','),
          manifestSha,
          filesSha,
          modes,
          originRef,
        };
        seedTools.push(stMeta);
        copyTools.push({ name, version: c.version, srcDir, manifestSha, filesSha });
      }
    }
  }
  const conflicts = (resolved.conflicts ?? []).map((c) => ({
    name: c.name,
    code: c.code ?? 'TOOL_NAME_CONFLICT',
    exitCode: c.exitCode ?? 65,
    candidates: (c.candidates ?? []).map((x) => ({
      layer: x.layer,
      modes: Array.isArray(x.modes) ? x.modes.slice() : [],
      version: x.version,
      manifestSha: x.manifestSha256 ?? null,
      snapshotSha: x.snapshotSha256 ?? null,
    })),
  }));
  const seedConflictMeta = conflicts.map((c) => ({
    name: c.name,
    code: c.code,
    exitCode: c.exitCode,
    candidates: c.candidates.map((x) => ({ layer: x.layer, version: x.version, modes: x.modes, manifestSha: x.manifestSha })),
  }));

  // 提示词补丁
  const addenda = resolveActiveAddenda({ events, ws, activeModes, seed: forkCtx?.seed?.prompts ?? null });
  const promptPatches = [];
  const copyPrompts = [];
  for (const a of addenda) {
    const rel = a.addendumPath ?? addendumRelPath(a.changeId);
    const f = readAddendumPath(ws, rel);
    if (!f.ok) continue;
    const sha = f.sha256;
    if (typeof a.sha256 === 'string' && a.sha256 !== sha) continue;
    promptPatches.push({
      changeId: a.changeId,
      path: `.rsi/prompts/addenda/${a.changeId}.md`,
      sha256: sha,
      bytes: f.bytes,
      section: a.section,
      state: a.state,
      modes: Array.isArray(a.modes) ? a.modes.slice() : [],
      layer: a.layer ?? 'workspace',
      originRef: promptOriginRef(events, ledgerInfo, ledgerInfo.workspaceId, a.changeId, forkCtx?.seed),
    });
    copyPrompts.push({ changeId: a.changeId, abs: path.resolve(ws, ...rel.split('/')), sha256: sha });
  }

  // 经验（工作区 + 父 fork seed 层；全局层经 pinHead 投影，不复制）
  const expState = projectExperienceState(events, { ws, globalLayer, fork: forkCtx, ledgerId: ledgerInfo.ledgerId });
  const seedExperiences = [];
  const experienceRefs = [];
  for (const e of expState.experiences) {
    if (e.state !== 'active') continue;
    if (e.layer !== 'workspace' && e.layer !== 'fork') continue;
    const ev = events.find((x) => x.type === 'experience.recorded' && x.data?.experienceId === e.experienceId) ?? null;
    const seedSrc = !ev && Array.isArray(forkCtx?.seed?.experiences) ? forkCtx.seed.experiences.find((x) => x && x.experienceId === e.experienceId) ?? null : null;
    let originRef = null;
    if (ev) originRef = refOfEvent(ev, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId });
    if (!originRef && seedSrc) originRef = seedSrc.originRef ?? seedSrc.recordedRef ?? null;
    if (originRef) experienceRefs.push(originRef);
    // 证据转结构化跨账 Ref（seed 经验按 external 投影）
    const evidenceIds = [];
    for (const raw of Array.isArray(e.evidenceIds) ? e.evidenceIds : []) {
      if (typeof raw === 'string') {
        const evd = events.find((x) => x.type === 'evidence.recorded' && x.data?.evidenceId === raw);
        if (!evd) continue;
        evidenceIds.push({
          ledger: 'workspace',
          ledgerId: ledgerInfo.ledgerId,
          workspaceId: ledgerInfo.workspaceId,
          id: raw,
          seq: evd.seq,
          hash: evd.hash,
          ...(evd.data?.sha256 ? { contentSha256: evd.data.sha256 } : {}),
          evidenceScope: 'external',
        });
      } else if (isPlainObject(raw)) {
        evidenceIds.push(raw);
      }
    }
    const x = {
      experienceId: e.experienceId,
      title: e.title,
      text: e.text,
      kind: e.kind,
      tags: Array.isArray(e.tags) ? e.tags.slice() : [],
      modes: Array.isArray(e.modes) ? e.modes.slice() : [],
      inject: e.inject,
      state: 'active',
      evidenceScope: 'external',
      evidenceIds,
      claimIds: Array.isArray(e.claimIds) ? e.claimIds.slice() : [],
      refs: isPlainObject(e.refs) ? e.refs : {},
      supersedes: Array.isArray(e.supersedes) ? e.supersedes.slice() : [],
      // C15：嵌套 fork 的 seed 经验保留原来源账本/forkId；来源以 originRef 为准。
      origin: (() => {
        if (seedSrc && isPlainObject(seedSrc.origin)) return { ...seedSrc.origin };
        const srcLedgerId = originRef && typeof originRef === 'object' ? originRef.ledgerId ?? originRef.sourceLedgerId ?? ledgerInfo.ledgerId : ledgerInfo.ledgerId;
        return {
          type: 'fork',
          forkId: originRef && typeof originRef === 'object' && originRef.forkId ? originRef.forkId : myFork?.forkId ?? null,
          workspaceId: originRef && typeof originRef === 'object' && originRef.workspaceId ? originRef.workspaceId : ledgerInfo.workspaceId,
          sourceLedgerId: srcLedgerId,
          sourceRef: originRef,
          snapshotSha: myFork?.snapshotSha ?? null,
        };
      })(),
      originRef,
      recordedRef: originRef,
      createdAt: e.createdAt ?? null,
    };
    seedExperiences.push(x);
  }
  seedExperiences.sort((a, b) => (a.experienceId < b.experienceId ? -1 : a.experienceId > b.experienceId ? 1 : 0));

  // 模式定义（工作区 + 父 fork seed；全局经 pinHead）
  const seedModes = [];
  const modeSeen = new Set();
  const modeCatalogEvents = [];
  for (const ev of events) {
    if (ev.type === 'mode.registered') modeCatalogEvents.push(ev);
    if (ev.type === 'mode.retired' && ev.data?.name) modeSeen.add(`retired:${ev.data.name}`);
  }
  const latestReg = new Map();
  for (const ev of events) {
    if (ev.type === 'mode.registered' && typeof ev.data?.name === 'string') latestReg.set(ev.data.name, ev);
    if (ev.type === 'mode.retired' && typeof ev.data?.name === 'string') latestReg.delete(ev.data.name);
  }
  for (const [name, ev] of [...latestReg.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const def = modeDefinitionFromEvent(ev);
    const sha = ev.data?.definitionSha256 ?? null;
    seedModes.push({
      name,
      modeId: typeof ev.data?.modeId === 'string' ? ev.data.modeId : null,
      description: def.description ?? '',
      extends: Array.isArray(def.extends) ? def.extends.slice() : [],
      tags: Array.isArray(def.tags) ? def.tags.slice() : [],
      definition: def,
      definitionSha: sha,
      definitionSha256: sha,
      layer: 'workspace',
      originRef: refOfEvent(ev, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId }),
    });
  }
  for (const sm of forkCtx?.seed?.modes ?? []) {
    if (!sm || typeof sm.name !== 'string' || latestReg.has(sm.name)) continue;
    if (seedModes.some((x) => x.name === sm.name)) continue;
    seedModes.push({
      name: sm.name,
      modeId: typeof sm.modeId === 'string' ? sm.modeId : typeof sm.definition?.modeId === 'string' ? sm.definition.modeId : null,
      description: typeof (sm.description ?? sm.definition?.description) === 'string' ? (sm.description ?? sm.definition?.description) : '',
      extends: Array.isArray(sm.extends ?? sm.definition?.extends) ? (sm.extends ?? sm.definition.extends).slice() : [],
      tags: Array.isArray(sm.tags ?? sm.definition?.tags) ? (sm.tags ?? sm.definition.tags).slice() : [],
      definition: sm.definition ?? null,
      definitionSha: sm.definitionSha ?? sm.definitionSha256 ?? null,
      definitionSha256: sm.definitionSha ?? sm.definitionSha256 ?? null,
      layer: 'fork',
      originRef: sm.originRef ?? null,
    });
  }
  seedModes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // 模式定义写进子 seed 文件，供子内核 resolveModeCatalog 使用
  for (const m of seedModes) {
    if (!m.definition && typeof m.definitionSha === 'string') {
      const g = (globalLayer?.modes ?? []).find((x) => x && x.name === m.name);
      if (g?.definition) m.definition = g.definition;
    }
  }

  // 记忆
  const memoryFiles = [];
  const copyMemory = [];
  try {
    const memDir = path.join(ws, '.rsi', 'memory');
    for (const ent of fs.readdirSync(memDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!ent.isFile() || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(ent.name)) continue;
      const abs = path.join(memDir, ent.name);
      const l = fs.lstatSync(abs);
      if (l.isSymbolicLink()) continue;
      const buf = fs.readFileSync(abs);
      memoryFiles.push({ path: `.rsi/memory/${ent.name}`, sha256: sha256Tag(buf), bytes: buf.length });
      copyMemory.push({ abs, rel: `.rsi/memory/${ent.name}` });
    }
  } catch {
    /* 无记忆目录 */
  }
  const memoryRefEv = latestEvent(events, (e) => e.type === 'memory.updated');
  const memoryRefs = [];
  if (memoryRefEv) memoryRefs.push(refOfEvent(memoryRefEv, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId }));

  // 约束（工作区持久化 human.hint）
  const seedConstraints = [];
  const constraintRefs = [];
  for (const ev of events) {
    if (ev.type !== 'human.hint') continue;
    const d = ev.data ?? {};
    if (d.persistence !== 'workspace') continue;
    if (!['constraint', 'directive'].includes(d.kind ?? 'directive')) continue;
    if (typeof d.text !== 'string' || d.text.trim() === '') continue;
    seedConstraints.push({ kind: 'constraint', text: d.text, persistence: 'workspace' });
    constraintRefs.push(refOfEvent(ev, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId }));
  }

  // boot digest / global head
  const bootEv = latestEvent(events, (e) => e.type === 'boot.digest' && e.sessionId);
  const bootDigestRef = bootEv ? refOfEvent(bootEv, ledgerInfo.ledgerId, { ledger: 'workspace', workspaceId: ledgerInfo.workspaceId }) : null;
  let globalHeadRef = null;
  if (globalLayer && globalLayer.status === 'ok' && globalLayer.head) {
    const h = globalLayer.head;
    if (!myFork?.globalHeadRef) {
      const gLast = latestEvent(globalLayer.events ?? [], () => true);
      globalHeadRef = { ledger: 'global', ledgerId: h.ledgerId, ...(gLast ? { id: gLast.id } : {}), seq: h.seq, hash: h.hash };
    }
  }
  if (myFork?.globalHeadRef) globalHeadRef = myFork.globalHeadRef;

  // 候选变更
  const candidateSpecs = resolveCandidateSpecs({
    ws,
    events,
    ledgerInfo,
    values: opts.candidates,
    parentSeed: forkCtx?.seed,
    forkIdPrefix: ledgerInfo.ledgerPrefix,
  });
  const candidates = candidateSpecs.map((c) => ({
    candidateId: c.candidateId,
    kind: c.kind,
    parentChangeRef: c.parentChangeRef,
    intentRef: c.intentRef,
    files: c.files.map((f) => ({ path: f.rel, sha256: f.sha256, bytes: f.bytes })),
    manifestSha: c.manifestSha,
    path: c.path,
  }));

  // 工作区复制索引
  let wsScan = { files: [], bytes: 0, symlinksSkipped: 0 };
  if (workspacePolicy === 'copy') {
    wsScan = scanWorkspaceCopy(ws, config.fork?.copyExclude ?? ['.rsi', '.tmp']);
    if (wsScan.bytes > (config.fork?.maxWorkspaceCopyBytes ?? 268435456)) {
      throw new ForkError(`工作区复制超出上限（${wsScan.bytes} > ${config.fork.maxWorkspaceCopyBytes} 字节）`, 'fork_limit');
    }
  }
  const wsFiles = wsScan.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes }));
  const wsFilesSha = sha256Tag(canonicalize(wsFiles));

  // 深度/allotment
  const parentDepth = myFork?.depth ?? 0;
  const depth = parentDepth + 1;
  const maxDepth = config.fork?.maxDepth ?? 2;
  if (depth > maxDepth) throw new ForkError(`fork 深度超限（depth=${depth} > maxDepth=${maxDepth}）`, 'fork_limit');
  const parentForkId = myFork?.forkId ?? null;
  const rootForkId = myFork?.rootForkId ?? 'pending';
  // 直接子计数只认父账本事件
  const existingForks = projectForks(events);
  const activeChildren = existingForks.filter((f) => !f.archived && ['created', 'running'].includes(f.state));
  if (activeChildren.length >= (config.fork?.maxActiveChildrenPerParent ?? 2)) {
    throw new ForkError(`并发活跃子 fork 超限（${activeChildren.length} ≥ ${config.fork.maxActiveChildrenPerParent}）`, 'fork_limit');
  }
  const liveChildren = existingForks.filter((f) => !f.archived);
  if (liveChildren.length >= (config.fork?.maxChildrenPerParent ?? 4)) {
    throw new ForkError(`直接子 fork 总数超限（${liveChildren.length} ≥ ${config.fork.maxChildrenPerParent}）`, 'fork_limit');
  }
  // C2：根自身占 1 个树节点配额，后代再消耗其余 maxTotalPerTree-1。
  const ownAllotment = myFork ? (Number.isInteger(myFork.limits?.childAllotment) ? myFork.limits.childAllotment : 0) : (config.fork?.maxTotalPerTree ?? 8) - 1;
  const reserved = existingForks.filter((f) => !f.archived).reduce((n, f) => n + 1 + (Number.isInteger(f.createdData?.limits?.childAllotment) ? f.createdData.limits.childAllotment : 0), 0);
  const remaining = ownAllotment - reserved;
  if (remaining < 1) throw new ForkError(`fork 树总配额不足（allotment 已耗尽/上限）`, 'fork_limit');
  const childAllotment = depth >= maxDepth ? 0 : Math.max(0, Math.min(remaining - 1, config.fork?.maxChildrenPerParent ?? 4, config.fork?.maxTotalPerTree ?? 8));
  const limits = {
    maxDepth,
    depth,
    maxChildrenPerParent: config.fork?.maxChildrenPerParent ?? 4,
    maxActiveChildrenPerParent: config.fork?.maxActiveChildrenPerParent ?? 2,
    maxTotalPerTree: config.fork?.maxTotalPerTree ?? 8,
    childAllotment,
  };

  // budget（B2：与恢复共用同一规范化）
  const parentBudget = isPlainObject(ctx.parentBudget) ? ctx.parentBudget : myFork?.budget ?? null;
  const normalizedBudget = normalizeForkBudget({
    config,
    inherited: parentBudget ?? config.fork?.defaultBudget ?? null,
    override: opts.budget,
    timeoutMs: opts.timeoutMs,
  });
  const budget = normalizedBudget.budget;
  const timeoutMs = normalizedBudget.timeoutMs;

  // 父 launcher 信息
  const forkPrefix = ledgerInfo.ledgerPrefix;
  const forkId = opts.forkId ?? `frk-${forkPrefix}-${randomHex(4)}`;
  if (!FORK_ID_RE.test(forkId)) throw new ForkError('forkId 不合法', 'FORK_ERROR');
  const childWsId = opts.childWorkspaceId ?? `ws-${randomHex(4)}`;
  const childLedgerId = opts.childLedgerId ?? `led-${randomHex(4)}`;
  if (!WS_ID_RE.test(childWsId) || !LEDGER_ID_RE.test(childLedgerId)) throw new ForkError('子 workspaceId/ledgerId 不合法', 'FORK_ERROR');
  const createdAt = new Date().toISOString();
  const head = ctx.ledger.head();
  const parentRef = { ledger: 'workspace', ledgerId: ledgerInfo.ledgerId, workspaceId: ledgerInfo.workspaceId, id: head.id, seq: head.seq, hash: head.hash };
  const kernelVersion = readPackageVersion();
  const integrity = checkKernelIntegrity({ installRoot: INSTALL_ROOT });
  const kernelManifestSha = integrity.manifestSha ?? sha256Tag(canonicalize(buildKernelManifest(INSTALL_ROOT)));
  const configSha = sha256Tag(canonicalize(config));
  const childConfig = childSafeConfig(config, budget);
  const childConfigSha = sha256Tag(canonicalize(childConfig));
  const supervisorType =
    opts.supervisor === 'parent' ? 'parent_agent' : opts.supervisor === 'both' ? 'both' : opts.supervisor === 'human' ? 'human' : ctx.createdBy?.kind === 'human' ? 'human' : 'parent_agent';
  const supervisor = {
    type: supervisorType,
    parentRunId: ctx.runId ?? null,
    ...(ctx.runId ? {} : {}),
    ...(ctx.channel ? { human: { channel: ctx.channel } } : {}),
    actor: ctx.actor ?? { kind: 'kernel', id: 'fork' },
  };
  // seed 正文（不含 snapshotSha/origin/seedSha；后三者由 fork.created 与文件写入时补）
  const seedBody = {
    schema: FORK_SEED_SCHEMA,
    forkId,
    mission,
    createdAt,
    activeModes,
    budget,
    timeoutMs,
    tools: seedTools,
    conflicts: seedConflictMeta,
    experiences: seedExperiences,
    modes: seedModes,
    prompts: promptPatches,
    memory: memoryFiles,
    constraints: seedConstraints,
    candidates: candidates.map((c) => ({ candidateId: c.candidateId, kind: c.kind, path: c.path, manifestSha: c.manifestSha, parentChangeRef: c.parentChangeRef, intentRef: c.intentRef })),
    bootDigestRef,
    globalHeadRef,
  };
  const seedSha = sha256Tag(canonicalize(seedBody));
  const counts = {
    tools: seedTools.length,
    experiences: seedExperiences.length,
    modes: seedModes.length,
    prompts: promptPatches.length,
    memory: memoryFiles.length,
    constraints: seedConstraints.length,
    candidates: candidates.length,
  };
  const seedMeta = {
    seedSha,
    counts,
    tools: seedTools.map((t) => ({ name: t.name, version: t.version, state: t.state, manifestSha: t.manifestSha, filesSha: t.filesSha })),
    conflicts: seedConflictMeta,
    experiences: seedExperiences.map(seedExperienceMeta),
    modes: seedModes.map(seedModeMeta),
    prompts: promptPatches.map((p) => ({ changeId: p.changeId, path: p.path, sha256: p.sha256, section: p.section, modes: p.modes, originRef: p.originRef })),
    memory: memoryFiles,
    constraints: seedConstraints,
  };

  const workspaceJson = { schema: FORK_WORKSPACE_SCHEMA, policy: workspacePolicy, files: wsFiles };
  const workspaceJsonText = canonicalize(workspaceJson);
  const workspaceManifest = {
    policy: workspacePolicy,
    manifestSha: sha256Tag(workspaceJsonText),
    filesSha: wsFilesSha,
    fileCount: wsFiles.length,
    bytes: wsScan.bytes,
    symlinksSkipped: wsScan.symlinksSkipped,
  };

  const experiment =
    opts.experiment && isPlainObject(opts.experiment)
      ? { id: opts.experiment.id ?? null, role: opts.experiment.role ?? null, baselineForkId: opts.experiment.baselineForkId ?? opts.baselineForkId ?? null }
      : { id: null, role: null, baselineForkId: opts.baselineForkId ?? null };

  const manifestBase = {
    schema: FORK_SNAPSHOT_SCHEMA,
    forkId,
    createdAt,
    purpose,
    baseline,
    mission,
    depth,
    parentForkId,
    rootForkId: rootForkId === 'pending' ? forkId : rootForkId,
    parentRef,
    parent: {
      workspacePath: ws,
      runId: ctx.runId ?? null,
      depth: parentDepth,
      parentForkId,
      rootForkId: rootForkId === 'pending' ? forkId : rootForkId,
    },
    kernel: { version: kernelVersion, manifestSha: kernelManifestSha, nodeVersion: process.version },
    kernelVersion,
    kernelManifestSha,
    promptSetSha,
    configSha,
    config: { configSha, childConfigSha },
    activeModes,
    tools,
    conflicts,
    prompts: { basePromptSha, patches: promptPatches },
    experienceRefs,
    memoryRefs,
    constraintRefs,
    bootDigestRef,
    globalHeadRef,
    seed: seedMeta,
    workspace: workspaceManifest,
    candidates,
    budget,
    timeoutMs,
    supervisor,
    limits,
    child: { workspaceId: childWsId, ledgerId: childLedgerId, workspacePath: 'workspace' },
    experiment,
    workspacePolicy,
    start: opts.start !== false,
  };
  manifestBase.rootForkId = manifestBase.parent.rootForkId;
  const snapshotSha = sha256Tag(canonicalize(manifestBase));
  const manifest = { ...manifestBase, snapshotSha };
  return {
    ws,
    ledgerInfo,
    myFork,
    mission,
    forkId,
    childWsId,
    childLedgerId,
    childConfig,
    childConfigSha,
    manifest,
    snapshotSha,
    seedBody,
    seedSha,
    createdAt,
    copyPlan: {
      workspacePolicy,
      wsFiles: wsScan.files,
      workspaceJsonText,
      copyTools,
      copyPrompts,
      copyMemory,
      candidateSpecs,
    },
    parentRef,
    rootForkId: manifest.rootForkId,
    parentForkId,
    depth,
    limits,
    budget,
    timeoutMs,
    activeModes,
  };
}

// ---------------------------------------------------------------------------
// 子进程启动
// ---------------------------------------------------------------------------

function writeRuntime(forkDir, obj) {
  try {
    writeJsonAtomic(path.join(forkDir, 'runtime.json'), obj);
  } catch {
    /* runtime 仅监督辅助 */
  }
}

export function spawnForkChild({ forkDir, forkId, childWs, mission, resume = false, config = null, env = process.env, budgetOverride = null, forkDepth = 1 }) {
  const logDir = path.join(childWs, '.rsi', 'fork');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, 'child.log');
  const logFd = fs.openSync(logPath, 'a');
  const args = [RSI_PATH, 'run', '--workspace', childWs, '--fork-child', forkId, '--config', path.join(forkDir, 'child-config.json')];
  if (resume) args.push('--continue');
  else args.push(`--goal=${mission}`);
  if (budgetOverride) {
    if (budgetOverride.mode) args.push('--budget-mode', budgetOverride.mode);
    if (budgetOverride.maxTurns !== undefined) args.push('--max-turns', String(budgetOverride.maxTurns));
    if (budgetOverride.maxActions !== undefined) args.push('--max-actions', String(budgetOverride.maxActions));
    if (budgetOverride.wallClockMs !== undefined) args.push('--wall-clock-ms', String(budgetOverride.wallClockMs));
  }
  const childEnv = { ...env, RSI_CLI: RSI_PATH };
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: childWs,
      env: childEnv,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {
      /* ignore */
    }
  }
  const pid = child?.pid ?? null;
  const startId = pid ? processStartId(pid) : null;
  if (pid) writeRuntime(forkDir, { forkId, pid, startId, startedAt: new Date().toISOString(), resume: Boolean(resume), depth: forkDepth });
  return { pid, startId, args };
}

function truncateBytes(text, maxBytes) {
  const s = typeof text === 'string' ? text : '';
  const max = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : 2048;
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > max - 3) break;
    out += ch;
    bytes += b;
  }
  return `${out}...`;
}

// ---------------------------------------------------------------------------
// 创建
// ---------------------------------------------------------------------------

/**
 * 创建 fork（调用方必须持有父工作区锁）。写入 fork.created → 物化子工作区/子账本/seed → spawn 子内核。
 * 返回 {ok, forkId, snapshotSha, ...} 或 {ok:false, reason, errors, code}。
 */
export async function createFork(ctx, opts = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const append = ctx.append;
  const actor = { kind: 'kernel', id: 'fork' };
  // B6：同一 requestId/commandId 的 fork.create 只执行一次（崩溃重放时返回既有 fork）。
  if (ctx.requestId || ctx.commandId) {
    const existing = projectForks(ledger.readAll()).find(
      (f) =>
        f.created &&
        ((ctx.requestId && (f.createdData?.requestId === ctx.requestId || f.createdData?.createdBy?.requestId === ctx.requestId)) ||
          (ctx.commandId && (f.createdData?.commandId === ctx.commandId || f.createdData?.createdBy?.commandId === ctx.commandId))),
    );
    if (existing) {
      const dir = path.join(forkRootFor(ws, config), existing.forkId);
      const cp = childProcessInfo(dir, existing.createdData, existing);
      return { ok: true, idempotent: true, forkId: existing.forkId, snapshotSha: existing.createdData.snapshotSha, forkDir: dir, childWs: childProcessInfo(dir, existing.createdData, existing).childWs, pid: cp.pid, budget: existing.createdData.budget, timeoutMs: existing.createdData.timeoutMs, limits: existing.createdData.limits, depth: existing.depth };
    }
  }
  let snap;
  try {
    snap = buildForkSnapshot(ctx, opts);
  } catch (err) {
    if (err instanceof ForkError) return { ok: false, reason: err.code === 'USAGE' ? 'invalid_request' : err.code === 'fork_limit' ? 'fork_limit' : err.code ?? 'fork_error', errors: [err.message], code: err.code };
    throw err;
  }
  const { forkId, childWsId, childLedgerId, manifest, seedBody, seedSha, snapshotSha } = snap;
  const forkRoot = forkRootFor(ws, config);
  const forkDir = path.join(forkRoot, forkId);
  const tmpDir = path.join(forkRoot, `.tmp-${forkId}-${randomHex(4)}`);
  const tmpWs = path.join(tmpDir, 'workspace');
  if (fs.existsSync(forkDir)) return { ok: false, reason: 'fork_exists', errors: [`fork 目录已存在：${forkId}`] };
  fs.mkdirSync(forkRoot, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'snapshot'), { recursive: true });
  fs.mkdirSync(tmpWs, { recursive: true });

  let createdEv = null;
  let phase = 'snapshot';
  try {
    const manifestText = `${canonicalize(manifest)}\n`;
    writeFileAtomic(path.join(tmpDir, 'snapshot', 'manifest.json'), manifestText);
    writeFileAtomic(path.join(tmpDir, 'snapshot', 'workspace.json'), `${snap.copyPlan.workspaceJsonText}\n`);
    writeFileAtomic(path.join(tmpDir, 'child-config.json'), `${canonicalize(snap.childConfig)}\n`);

    // fork.created（fsync）——父账本基线；之后物化任何一步失败都由 fork.failed 收敛。
    const createdData = {
      ...manifest,
      ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
      ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
      createdBy: {
        ...(ctx.createdBy ?? { kind: 'agent', id: 'main' }),
        ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
        ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
      },
    };
    createdEv = append('fork.created', createdData, { actor, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null });

    // 工作区普通文件
    if (snap.copyPlan.workspacePolicy === 'copy') {
      for (const f of snap.copyPlan.wsFiles) {
        const src = path.join(ws, ...f.path.split('/'));
        const dst = path.join(tmpWs, ...f.path.split('/'));
        copyFileFsync(src, dst);
        if (sha256File(dst) !== f.sha256) throw new ForkError(`复制后哈希不符：${f.path}`, 'snapshot_hash_mismatch');
      }
    }
    // 工具版本目录（复制后重算，不符拒绝）
    for (const t of snap.copyPlan.copyTools) {
      const dstDir = path.join(tmpWs, '.rsi', 'tools', t.name, 'versions', t.version);
      copyTree(t.srcDir, dstDir);
      const vd = verifyVersionDir({ ws: tmpWs, name: t.name, version: t.version, checkDependencies: false });
      if (!vd.ok || vd.manifestSha256 !== t.manifestSha || vd.filesSha256 !== t.filesSha) {
        throw new ForkError(`工具快照复制后哈希不符：${t.name}@${t.version}`, 'snapshot_hash_mismatch');
      }
    }
    // 提示词补丁
    for (const p of snap.copyPlan.copyPrompts) {
      const dst = path.join(tmpWs, '.rsi', 'prompts', 'addenda', `${p.changeId}.md`);
      copyFileFsync(p.abs, dst);
      if (sha256File(dst) !== p.sha256) throw new ForkError(`提示词补丁复制后哈希不符：${p.changeId}`, 'snapshot_hash_mismatch');
    }
    // 记忆文件
    for (const m of snap.copyPlan.copyMemory) {
      const dst = path.join(tmpWs, ...m.rel.split('/'));
      copyFileFsync(m.abs, dst);
    }
    // 候选变更文件
    for (const c of snap.copyPlan.candidateSpecs) {
      const dstRoot = path.join(tmpWs, '.rsi', 'fork', 'candidates', c.candidateId);
      for (const f of c.files) {
        const src = c.absStaging;
        let srcFile = f.abs;
        const dst = path.join(dstRoot, ...f.rel.split('/'));
        copyFileFsync(srcFile, dst);
        if (sha256File(dst) !== f.sha256) throw new ForkError(`候选文件复制后哈希不符：${c.candidateId}/${f.rel}`, 'snapshot_hash_mismatch');
        void src;
      }
    }

    // 子账本 genesis（origin 指向父 fork.created）
    phase = 'ledger';
    const originRef = refOfEvent(createdEv, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId });
    const childLedger = await openLedger({
      dir: path.join(tmpWs, '.rsi'),
      kind: 'fork',
      workspace: tmpWs,
      workspaceId: childWsId,
      ledgerId: childLedgerId,
      forkId,
      origin: originRef,
      globalHeadRef: manifest.globalHeadRef ?? null,
    });
    let genesisEv;
    try {
      genesisEv = childLedger.readAll()[0];
      const seedFileObj = { ...seedBody, snapshotSha, origin: originRef, seedSha };
      childLedger.append(
        {
          type: 'fork.seed',
          actor: { kind: 'kernel', id: 'fork-seed' },
          sessionId: null,
          runId: null,
          data: {
            forkId,
            snapshotSha,
            origin: originRef,
            seedSha,
            counts: manifest.seed.counts,
            tools: seedBody.tools,
            conflicts: seedBody.conflicts,
            experiences: manifest.seed.experiences,
            modes: manifest.seed.modes.map((m) => ({ name: m.name, definitionSha: m.definitionSha, originRef: m.originRef })),
            prompts: seedBody.prompts,
            activeModes: seedBody.activeModes,
          },
        },
        { fsync: true },
      );
      writeFileAtomic(path.join(tmpWs, '.rsi', 'fork', 'seed.json'), `${canonicalize(seedFileObj)}\n`);
    } finally {
      childLedger.close();
    }
    writeJsonAtomic(path.join(tmpWs, '.rsi', 'fork', 'origin.json'), {
      schema: FORK_ORIGIN_SCHEMA,
      forkId,
      snapshotSha,
      originRef,
      globalHeadRef: manifest.globalHeadRef ?? null,
      createdAt: snap.createdAt,
    });
    writeFileAtomic(path.join(tmpWs, '.rsi', 'fork', 'manifest.json'), manifestText);
    writeJsonAtomic(path.join(tmpWs, '.rsi', 'fork', 'status.json'), {
      forkId,
      pid: null,
      sessionId: null,
      runId: null,
      seq: genesisEv.seq,
      head: { seq: genesisEv.seq, id: genesisEv.id, hash: genesisEv.hash },
      state: 'created',
      updatedAt: new Date().toISOString(),
    });
    fs.renameSync(tmpDir, forkDir);
  } catch (err) {
    const reason = err?.message ?? String(err);
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        try {
          const orphans = path.join(forkRoot, '.orphans');
          fs.mkdirSync(orphans, { recursive: true });
          fs.writeFileSync(path.join(orphans, `${forkId}.json`), `${JSON.stringify({ forkId, at: new Date().toISOString(), reason })}\n`, 'utf8');
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    if (createdEv) {
      try {
        append(
          'fork.failed',
          { forkId, phase, recoverable: false, reason: truncateBytes(reason, 1000) },
          { actor, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null },
        );
      } catch {
        /* ignore */
      }
    }
    return { ok: false, reason: 'snapshot_failed', errors: [reason], forkId };
  }

  // spawn 子内核（默认 --start）
  let pid = null;
  let spawnError = null;
  if (opts.start !== false) {
    const childWs = path.join(forkDir, 'workspace');
    try {
      const env = buildChildEnv(ctx.env ?? process.env, config, {
        forkId,
        forkDepth: snap.depth,
        forkRoot: childWs,
        rsiHome: config.rsiHome ?? (ctx.env ?? process.env).RSI_HOME ?? null,
      });
      const res = spawnForkChild({
        forkDir,
        forkId,
        childWs,
        mission: snap.mission,
        resume: false,
        config,
        env,
        forkDepth: snap.depth,
      });
      pid = res.pid;
    } catch (err) {
      spawnError = err?.message ?? String(err);
    }
    if (spawnError || !pid) {
      append('fork.failed', { forkId, phase: 'spawn', recoverable: true, reason: truncateBytes(spawnError ?? 'spawn_failed', 1000) }, { actor, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null });
      return { ok: false, reason: 'spawn_failed', errors: [spawnError ?? 'spawn_failed'], forkId, snapshotSha };
    }
  }
  return {
    ok: true,
    forkId,
    snapshotSha,
    seedSha,
    manifest,
    forkDir,
    childWs: path.join(forkDir, 'workspace'),
    pid,
    depth: snap.depth,
    limits: snap.limits,
    budget: snap.budget,
  };
}

// ---------------------------------------------------------------------------
// 观察/完成投影
// ---------------------------------------------------------------------------

function verifyChildIntegrity(childWs, forkId, record) {
  const loaded = loadForkChildContext({ workspace: childWs, forkId, strict: false });
  if (!loaded.ok) return loaded;
  const origin = loaded.genesis?.data?.origin ?? null;
  const created = record.created;
  if (!created || !isPlainObject(origin)) return { ok: false, reason: 'origin_missing' };
  const parentLedgerId = record.createdData?.parentRef?.ledgerId ?? null;
  if (origin.ledgerId !== parentLedgerId || origin.id !== created.id || origin.hash !== created.hash) {
    return { ok: false, reason: 'origin_mismatch' };
  }
  if (loaded.manifest.snapshotSha !== record.createdData?.snapshotSha) return { ok: false, reason: 'snapshot_mismatch' };
  // 子账本链（checkpoint + 尾段）校验
  const info = inspectLedger({ dir: path.join(childWs, '.rsi') });
  if (info.errors.length > 0) return { ok: false, reason: `child_ledger_corrupt: ${info.errors[0]}` };
  return { ok: true, ...loaded, info };
}

function childRunState(childEvents) {
  const started = childEvents.filter((e) => e.type === 'run.started');
  const endedByRun = new Map();
  for (const e of childEvents) if (e.type === 'run.ended') endedByRun.set(e.runId, e);
  const lastStart = started.length > 0 ? started[started.length - 1] : null;
  const lastEnd = lastStart ? endedByRun.get(lastStart.runId) ?? null : null;
  return { started, endedByRun, lastStart, lastEnd };
}

function metricsOfChild(childEvents, budgetMode) {
  let turns = 0;
  let actions = 0;
  for (const e of childEvents) {
    if (e.type === 'turn.started') turns += 1;
    else if (e.type === 'action.registered') actions += 1;
  }
  let tokens = 0;
  try {
    tokens = ledgerUsageTokens(childEvents);
  } catch {
    tokens = 0;
  }
  let wallClockMs = 0;
  const runIds = [];
  for (const e of childEvents) if (e.type === 'run.started') runIds.push(e.runId);
  for (const runId of runIds) {
    const endEv = [...childEvents].reverse().find((e) => e.type === 'run.ended' && e.runId === runId);
    if (endEv && Number.isFinite(endEv.data?.activeWallMs)) {
      wallClockMs += Math.max(0, endEv.data.activeWallMs);
      continue;
    }
    const cps = childEvents.filter((e) => e.type === 'ledger.checkpoint' && e.runId === runId && Number.isFinite(e.data?.activeWallMs));
    if (cps.length > 0) wallClockMs += Math.max(0, cps[cps.length - 1].data.activeWallMs);
  }
  let verificationPassed = 0;
  let verificationRejected = 0;
  for (const e of childEvents) {
    if (e.type !== 'verification.verdict') continue;
    if (e.data?.verdict === 'met') verificationPassed += 1;
    else verificationRejected += 1;
  }
  return {
    turns,
    actions,
    tokens,
    wallClockMs: Math.round(wallClockMs),
    verifications: verificationPassed + verificationRejected,
    verificationPassed,
    verificationRejected,
    budgetMode: budgetMode ?? 'limited',
  };
}

function buildCompletedData({ record, childInfo, childEvents, status, recoverable = null, reason = null, extra = {}, maxSummaryBytes = 2048 }) {
  const forkId = record.forkId;
  const refInfo = { ledgerId: childInfo.ledgerId, workspaceId: childInfo.workspaceId, forkId };
  const last = childEvents[childEvents.length - 1] ?? null;
  const childLedgerRef = last ? forkRefOf(last, refInfo) : null;
  const childHead = last ? { seq: last.seq, id: last.id, hash: last.hash } : null;
  const resultEv = [...childEvents].reverse().find((e) => e.type === 'fork.result' && e.runId) ?? null;
  const runState = childRunState(childEvents);
  let summary = '';
  if (resultEv && typeof resultEv.data?.summary === 'string') summary = resultEv.data.summary;
  else {
    const lastResp = [...childEvents].reverse().find((e) => e.type === 'model.response' && typeof e.data?.text === 'string' && e.data.text !== '');
    if (lastResp) summary = lastResp.data.text;
  }
  summary = truncateBytes(String(summary ?? ''), maxSummaryBytes);
  const evidenceRefs = [];
  const claimRefs = [];
  const verificationRefs = [];
  const pushRef = (arr, ev, contentSha) => {
    if (!ev) return;
    const ref = forkRefOf(ev, refInfo, contentSha ? { contentSha256: contentSha } : {});
    if (!arr.some((r) => r.id === ref.id && r.seq === ref.seq)) arr.push(ref);
  };
  if (resultEv) {
    for (const raw of Array.isArray(resultEv.data?.evidenceIds) ? resultEv.data.evidenceIds : []) {
      if (typeof raw === 'string') {
        const ev = childEvents.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === raw);
        if (ev) pushRef(evidenceRefs, ev, typeof ev.data?.sha256 === 'string' ? ev.data.sha256 : null);
      } else if (isPlainObject(raw)) {
        evidenceRefs.push(raw);
      }
    }
    for (const raw of Array.isArray(resultEv.data?.claims) ? resultEv.data.claims : []) {
      if (typeof raw === 'string') {
        const ev = childEvents.find((e) => e.type === 'claim.recorded' && e.data?.claimId === raw);
        if (ev) pushRef(claimRefs, ev);
      }
    }
  }
  const verdicts = childEvents.filter((e) => e.type === 'verification.verdict');
  for (const ev of verdicts.slice(-20)) pushRef(verificationRefs, ev);
  const metrics = metricsOfChild(childEvents, effectiveBudgetForRecord(record)?.mode ?? 'limited');
  const data = {
    forkId,
    status,
    ...(recoverable !== null ? { recoverable: Boolean(recoverable) } : {}),
    childLedgerRef,
    childHead,
    resultSummary: summary,
    metrics,
    evidenceRefs,
    claimRefs,
    verificationRefs,
    ...(runState.lastEnd ? { childRunStatus: runState.lastEnd.data?.status ?? null } : {}),
    ...(reason ? { reason: truncateBytes(reason, 1000) } : {}),
    ...extra,
  };
  return data;
}

export function forkStatusView(record, childInfo, statusObj, { eventsLimit = 20 } = {}) {
  const childEvents = childInfo?.events ?? [];
  const metrics = childEvents.length > 0 ? metricsOfChild(childEvents, effectiveBudgetForRecord(record)?.mode ?? 'limited') : null;
  const recentCounts = {};
  for (const e of childEvents.slice(-Math.max(0, eventsLimit))) recentCounts[e.type] = (recentCounts[e.type] ?? 0) + 1;
  const runState = childRunState(childEvents);
  const childHead = childInfo?.head ?? (childEvents.length ? { seq: childEvents[childEvents.length - 1].seq, id: childEvents[childEvents.length - 1].id, hash: childEvents[childEvents.length - 1].hash } : null);
  const resultEv = [...childEvents].reverse().find((e) => e.type === 'fork.result' && e.runId) ?? null;
  const budget = effectiveBudgetForRecord(record);
  return {
    forkId: record.forkId,
    originForkId: record.createdData?.parentForkId ?? null,
    rootForkId: record.createdData?.rootForkId ?? record.forkId,
    mission: record.mission,
    purpose: record.createdData?.purpose ?? null,
    baseline: Boolean(record.createdData?.baseline),
    depth: record.depth,
    status: record.state,
    recoverable: record.recoverable,
    baselineStatus: record.status,
    budget,
    usage: metrics
      ? {
          turns: metrics.turns,
          actions: metrics.actions,
          wallClockMs: metrics.wallClockMs,
          tokens: metrics.tokens,
          budgetMode: budget?.mode ?? 'limited',
        }
      : null,
    childRunId: runState.lastStart?.runId ?? null,
    childRunStatus: runState.lastEnd?.data?.status ?? null,
    childHead,
    childLedgerId: childInfo?.ledgerId ?? record.child?.ledgerId ?? null,
    childWorkspaceId: childInfo?.workspaceId ?? record.child?.workspaceId ?? null,
    recoverable: record.recoverable,
    resumeCount: record.resumeCount,
    lastResumeId: record.lastResumeId,
    lastResumeReason: record.lastResumeReason,
    lastResumeFromRunId: record.lastResumeFromRunId,
    checkpointSeq: record.resumed.length ? record.resumed[record.resumed.length - 1].data?.checkpointSeq ?? null : null,
    resultSummary: resultEv?.data?.summary ?? record.completed?.data?.resultSummary ?? null,
    metrics,
    recentEvents: recentCounts,
    observedAt: new Date().toISOString(),
    statusReason: record.statusReason,
    pid: statusObj?.pid ?? null,
    heartbeatAt: statusObj?.updatedAt ?? null,
    ...(record.archived ? { archived: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// 孤儿目录清理
// ---------------------------------------------------------------------------

export function cleanupOrphanForkDirs(workspace, config, events) {
  const ws = path.resolve(workspace);
  const root = forkRootFor(ws, config);
  const created = new Set(projectForks(events).filter((f) => f.created).map((f) => f.forkId));
  const moved = [];
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return moved;
  }
  const orphanDir = path.join(root, '.orphans');
  const moveToOrphan = (name, reason) => {
    try {
      fs.mkdirSync(orphanDir, { recursive: true });
      const dst = path.join(orphanDir, `${name}-${Date.now()}`);
      fs.renameSync(path.join(root, name), dst);
      fs.writeFileSync(path.join(orphanDir, `${name}-${Date.now()}.json`), `${JSON.stringify({ name, at: new Date().toISOString(), reason })}\n`, 'utf8');
      moved.push(name);
    } catch {
      /* ignore */
    }
  };
  for (const name of names) {
    if (name === '.orphans' || name === 'control') continue;
    if (name.startsWith('.tmp-')) {
      // 有对应 fork.created 的临时目录留给 reconcile 尝试恢复；无引用的移入 .orphans
      const m = /^\.tmp-(frk-[0-9a-f]{8}-[0-9a-f]{8})-[0-9a-f]+$/.exec(name);
      if (!m || !created.has(m[1])) moveToOrphan(name, 'no_fork_created');
      continue;
    }
    if (FORK_ID_RE.test(name) && !created.has(name)) moveToOrphan(name, 'no_fork_created');
  }
  return moved;
}

// ---------------------------------------------------------------------------
// 观察/对账/自动恢复
// ---------------------------------------------------------------------------

export async function reconcileForks(ctx, { auto = null, waitMs = 6000, onlyForkId = null } = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const prefix = ledger.ledgerPrefix;
  let changed = 0;
  const emit = (type, data, extra = {}) => {
    const ev = ctx.append(type, data, {
      actor: extra.actor ?? { kind: 'kernel', id: 'fork' },
      sessionId: extra.sessionId !== undefined ? extra.sessionId : ctx.sessionId ?? null,
      runId: extra.runId !== undefined ? extra.runId : ctx.runId ?? null,
    });
    changed += 1;
    return ev;
  };
  const doAuto = auto === null || auto === undefined ? Boolean(config.fork?.recover?.auto) : Boolean(auto);
  const root = forkRootFor(ws, config);
  // C16：无 fork 且无 fork 目录时快速短路（不为每回合解析 bash/扫描目录）。
  const initialEvents = ledger.readAll();
  const initialIds = projectForks(initialEvents)
    .filter((f) => f.created && !f.archived)
    .filter((f) => !onlyForkId || f.forkId === onlyForkId)
    .map((f) => f.forkId);
  const openMerges = [];
  const proposedMerges = new Map();
  const closedMerges = new Set();
  for (const ev of initialEvents) {
    if (ev.type === 'merge.proposed' && typeof ev.data?.mergeId === 'string') proposedMerges.set(ev.data.mergeId, ev);
    else if ((ev.type === 'merge.adopted' || ev.type === 'merge.rejected') && typeof ev.data?.mergeId === 'string') closedMerges.add(ev.data.mergeId);
  }
  for (const [mergeId, prop] of proposedMerges) if (!closedMerges.has(mergeId)) openMerges.push(prop);
  if (initialIds.length === 0 && openMerges.length === 0 && !fs.existsSync(root)) return { changed: 0, forks: projectForks(initialEvents) };
  let bashPath = null;
  try {
    bashPath = (await resolveBash(config))?.path ?? null;
  } catch {
    bashPath = null;
  }
  cleanupOrphanForkDirs(ws, config, initialEvents);
  // 两遍：第一遍补终态/失败，第二遍允许同一次 reconcile 内自动恢复一次。
  for (let pass = 0; pass < 2; pass += 1) {
    const current = projectForks(ledger.readAll());
    for (const forkId of initialIds) {
      const rec = current.find((f) => f.forkId === forkId);
      if (!rec || !rec.created || rec.archived) continue;
      const forkDir = path.join(root, forkId);
    if (!fs.existsSync(forkDir)) {
      // 创建中崩溃：有 fork.created 无最终目录 → 尝试从 .tmp-<forkId>-* 恢复，否则标 failed
      let recovered = false;
      try {
        const cands = fs.readdirSync(root).filter((n) => n.startsWith(`.tmp-${forkId}-`));
        for (const c of cands) {
          const cand = path.join(root, c);
          if (fs.existsSync(path.join(cand, 'workspace', '.rsi', 'ledger', 'events-000001.jsonl'))) {
            fs.renameSync(cand, forkDir);
            recovered = true;
            break;
          }
        }
      } catch {
        recovered = false;
      }
      if (recovered) {
        continue;
      }
      if (['created', 'running'].includes(rec.state)) {
        const runtime = null;
        void runtime;
        emit('fork.failed', { forkId, phase: 'snapshot', recoverable: false, reason: 'fork_dir_missing_after_create' });
      }
      continue;
    }
      await reconcileOneFork(ctx, emit, rec, forkDir, { doAuto, waitMs, bashPath, root, prefix });
    }
  }
  // B8：崩溃遗留的 open merge（merge.proposed 无 adopted/rejected）由 reconcile 幂等拒绝，不永久悬挂。
  for (const prop of openMerges) {
    const mergeId = prop.data.mergeId;
    if (ledger.readAll().some((e) => (e.type === 'merge.adopted' || e.type === 'merge.rejected') && e.data?.mergeId === mergeId)) continue;
    const forkId = prop.data.forkId ?? null;
    emit('merge.rejected', {
      mergeId,
      forkId,
      reason: 'merge_incomplete',
      evidenceRefs: Array.isArray(prop.data.evidenceRefs) ? prop.data.evidenceRefs : [],
      decidedBy: 'kernel',
      recovered: true,
      ...(prop.data.requestId ? { requestId: prop.data.requestId } : {}),
      ...(prop.data.commandId ? { commandId: prop.data.commandId } : {}),
    });
    const record = forkId ? getForkRecord(ledger.readAll(), forkId) : null;
    if (record && !record.archived && config.fork?.merge?.archiveOnReject !== false) {
      try {
        await archiveFork(
          { workspace: ws, config, ledger, append: ctx.append, actor: { kind: 'kernel', id: 'fork' }, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null, env: ctx.env ?? process.env, requestedBy: ctx.requestedBy ?? { kind: 'agent', id: 'main' } },
          forkId,
          { reason: 'merge_rejected', mergeId },
        );
      } catch {
        /* ignore */
      }
    }
  }
  return { changed, forks: projectForks(ledger.readAll()) };
}

async function reconcileOneFork(ctx, emit, record, forkDir, { doAuto, waitMs, bashPath }) {
  const config = ctx.config;
  const forkId = record.forkId;
  const childWs = childWorkspaceOf(forkDir, record.createdData);
  const childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  const statusObj = readJsonFileOrNull(path.join(childWs, '.rsi', 'fork', 'status.json'));
  const childEvents = childInfo.events;
  const runtime = readJsonFileOrNull(path.join(forkDir, 'runtime.json'));
  const procInfo = childProcessInfo(forkDir, record.createdData, record);
  const pid = procInfo.pid;
  const alive = pid ? childProcessAlive(forkDir, record.createdData, record) : false;
  const startRequested = record.createdData?.start !== false;
  const childGenesisOk =
    childEvents.length > 0 && childEvents[0].type === 'ledger.genesis' && childEvents[0].data?.kind === 'fork' && childEvents[0].data?.forkId === forkId;
  const controls = listControlFiles(forkDir);

  if (!childGenesisOk) {
    if (alive) return; // 子仍在启动
    if (!startRequested) return; // --no-start：只建快照，不启动
    if (childInfo.errors.length === 0 && childEvents.length === 0) {
      if (record.failed.some((f) => ['boot', 'spawn'].includes(f.data?.phase))) return;
      // B3/C13：start:true 但 spawn 未发生/子账本未建立；可显式 resume 重走首次启动。
      emit('fork.failed', { forkId, phase: runtime ? 'boot' : 'spawn', recoverable: true, reason: runtime ? 'child_ledger_missing' : 'spawn_not_observed' });
    } else {
      if (record.failed.some((f) => f.data?.phase === 'recover' && f.data?.recoverable === false)) return;
      emit('fork.failed', { forkId, phase: 'recover', recoverable: false, reason: `child_ledger_corrupt: ${childInfo.errors[0] ?? 'invalid_genesis'}` });
    }
    return;
  }
  const integ = verifyChildIntegrity(childWs, forkId, record);
  if (!integ.ok) {
    if (record.failed.some((f) => f.data?.phase === 'recover' && f.data?.recoverable === false && f.data?.reason === integ.reason)) return;
    emit('fork.failed', { forkId, phase: 'recover', recoverable: false, reason: truncateBytes(integ.reason, 1000) });
    return;
  }
  const refInfo = { ledgerId: childInfo.ledgerId, workspaceId: childInfo.workspaceId, forkId };
  const lastEvent = (evs) => (evs.length ? evs[evs.length - 1] : null);
  const runState = childRunState(childEvents);

  // B7：控制优先级 archive > cancel(stop) > pause > resume/显式/自动恢复。
  // 未消费或已消费但子来不及收敛的 control 在恢复到决策前先落父状态；已生效/已收敛的不重复。
  {
    const childConsumedControls = new Map();
    for (const e of childEvents) if (e.type === 'fork.control' && e.data?.controlId) childConsumedControls.set(e.data.controlId, e.seq);
    const controlHandled = (kind, controlId) => {
      if (record.events.some((e) => e.data?.controlId === controlId && (e.type === 'fork.archived' || e.type === 'fork.cancelled' || (e.type === 'fork.status' && e.data?.status === 'paused')))) return true;
      if (kind === 'archive' && record.archived) return true;
      if (kind === 'pause' && record.state === 'paused') return true;
      if (kind === 'stop' && ['cancelled', 'completed'].includes(record.state)) return true;
      return false;
    };
    const decisive = controls
      .filter((c) => ['archive', 'stop', 'pause'].includes(c.obj.kind) && !controlHandled(c.obj.kind, c.obj.controlId))
      .filter((c) => {
        const consumed = childConsumedControls.has(c.obj.controlId);
        // 子已消费且已有 run.ended 的交回下方正常状态机；未消费或未收敛（子死在中间）优先处理。
        if (consumed && runState.lastEnd) return false;
        return true;
      });
    const pick =
      decisive.find((c) => c.obj.kind === 'archive') ?? decisive.find((c) => c.obj.kind === 'stop') ?? decisive.find((c) => c.obj.kind === 'pause') ?? null;
    if (pick) {
      const kind = pick.obj.kind;
      if (kind === 'archive') {
        if (alive) {
          try {
            await killProcessTree(pid, { graceMs: config.fork?.killGraceMs ?? 3000, startId: procInfo.startId, forkId, childWs });
          } catch {
            /* ignore */
          }
        }
        try {
          await archiveFork(
            { workspace: ctx.workspace, config, ledger: ctx.ledger, append: ctx.append, actor: { kind: 'kernel', id: 'fork' }, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null, env: ctx.env ?? process.env, requestedBy: ctx.requestedBy ?? { kind: 'agent', id: 'main' } },
            forkId,
            { reason: pick.obj.reason ?? 'control_archive', waitMs: 0 },
          );
        } catch {
          /* ignore */
        }
        moveControlToProcessed(forkDir, pick.file);
        return;
      }
      if (alive) {
        // 子仍存活：stop/pause 仍由子内核在动作/回合边界消费；期间禁止自动恢复。
        return;
      }
      const last = lastEvent(childEvents);
      const childHead = last ? { seq: last.seq, id: last.id, hash: last.hash } : null;
      if (kind === 'stop') {
        try {
          await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
        } catch {
          /* ignore */
        }
        emit('fork.cancelled', {
          forkId,
          reason: pick.obj.reason ?? 'cancelled',
          cancelledBy: pick.obj.requestedBy ?? { kind: 'kernel', id: 'fork' },
          childHead,
          controlId: pick.obj.controlId,
          ...(pick.obj.requestId ? { requestId: pick.obj.requestId } : {}),
          ...(pick.obj.commandId ? { commandId: pick.obj.commandId } : {}),
        });
        emit('fork.status', { forkId, status: 'cancelled', reason: pick.obj.reason ?? 'cancelled', childHead, observedAt: new Date().toISOString(), controlId: pick.obj.controlId });
      } else {
        emit('fork.status', { forkId, status: 'paused', reason: pick.obj.reason ?? 'paused', childHead, observedAt: new Date().toISOString(), controlId: pick.obj.controlId });
      }
      moveControlToProcessed(forkDir, pick.file);
      return;
    }
    // 子已消费并收敛的控制文件移入 processed；未消费的保留给子/后续恢复。
    for (const c of controls) if (childConsumedControls.has(c.obj.controlId)) moveControlToProcessed(forkDir, c.file);
  }

  // 1) 子已有 run.started{resumed:true} 但父无 fork.resumed（spawn 后父崩溃）→ 幂等补写，不重复 spawn
  const lastResumedRun = [...runState.started].reverse().find((r) => r.data?.resumed === true) ?? null;
  if (lastResumedRun && !record.resumed.some((r) => r.data?.resumedByRunId === lastResumedRun.runId)) {
    const pendingAuto = [...record.statusEvents].reverse().find((e) => e.data?.autoResume === true && typeof e.data?.resumeId === 'string' && !record.resumed.some((r) => r.data?.resumeId === e.data.resumeId));
    const resumeId = pendingAuto?.data?.resumeId ?? `res-${ctx.ledger.ledgerPrefix}-${randomHex(4)}`;
    const last = lastEvent(childEvents);
    const lastCheckpoint = [...childEvents].reverse().find((e) => e.type === 'ledger.checkpoint');
    emit('fork.resumed', {
      forkId,
      childLedgerRef: forkRefOf(last, refInfo),
      resumedFromRunId: lastResumedRun.data.previousRunId ?? null,
      budget: lastResumedRun.data?.budget ?? effectiveBudgetForRecord(record) ?? record.createdData?.budget ?? null,
      reason: pendingAuto?.data?.reason ?? 'resume_detected',
      resumedByRunId: lastResumedRun.runId,
      childHead: { seq: last.seq, id: last.id, hash: last.hash },
      resumeId,
      resumeCount: record.resumed.length + 1,
      ...(lastCheckpoint ? { checkpointSeq: lastCheckpoint.seq } : {}),
      ...(pendingAuto ? { auto: true } : {}),
    });
    emit('fork.status', { forkId, status: 'running', childHead: { seq: last.seq, hash: last.hash }, observedAt: new Date().toISOString(), resumeCount: record.resumed.length + 1 });
    return;
  }

  if (!record.started && runState.lastStart) {
    const firstRun = runState.started[0];
    const sessionEv = childEvents.find((e) => e.type === 'session.started');
    emit('fork.started', {
      forkId,
      snapshotSha: record.createdData?.snapshotSha,
      child: {
        workspaceId: childInfo.workspaceId,
        ledgerId: childInfo.ledgerId,
        sessionId: sessionEv?.sessionId ?? firstRun.sessionId ?? null,
        runId: firstRun.runId,
        pid,
        startedAt: firstRun.ts,
      },
      childHead: { seq: firstRun.seq, id: firstRun.id, hash: firstRun.hash },
    });
  }

  const state = record.state;
  if (state === 'created' || state === 'running') {
    if (runState.lastStart && !runState.lastEnd) {
      const timeoutMs = record.createdData?.timeoutMs ?? 0;
      const startTs = Date.parse(runState.lastStart.ts);
      const timedOutNow = timeoutMs > 0 && Number.isFinite(startTs) && Date.now() - startTs > timeoutMs;
      const hbAt = Date.parse(statusObj?.updatedAt ?? '');
      const hbTimeout = config.fork?.heartbeatTimeoutMs ?? 120000;
      // C9：心跳失联（updatedAt 超 heartbeatTimeoutMs）。pid 存活只记 fork.status，不杀；pid 不存活才判 timeout。
      const heartbeatStale = Number.isFinite(hbAt) && Date.now() - hbAt > hbTimeout;
      const budgetExhaustedNow = (() => {
        const eb = effectiveBudgetForRecord(record);
        if (!eb || eb.mode === 'unlimited') return false;
        const m = metricsOfChild(childEvents, eb.mode);
        return m.turns >= eb.maxTurns || m.actions >= eb.maxActions || m.wallClockMs >= eb.wallClockMs;
      })();
      if (alive && timedOutNow) {
        // 父/协调器硬超时：杀子进程树并记 timeout（可恢复）
        try {
          await killProcessTree(pid, { graceMs: config.fork?.killGraceMs ?? 3000, startId: procInfo.startId, forkId, childWs });
        } catch {
          /* ignore */
        }
        try {
          await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
        } catch {
          /* ignore */
        }
        const data = buildCompletedData({
          record,
          childInfo: inspectLedger({ dir: path.join(childWs, '.rsi') }),
          childEvents: inspectLedger({ dir: path.join(childWs, '.rsi') }).events,
          status: 'timeout',
          recoverable: !budgetExhaustedNow,
          reason: 'fork_timeout',
          maxSummaryBytes: config.fork?.resultSummaryBytes ?? 2048,
        });
        emit('fork.completed', data);
        emit('fork.status', { forkId, status: 'timeout', recoverable: data.recoverable, reason: data.reason, childHead: data.childHead, observedAt: new Date().toISOString() });
        return;
      }
      if (!alive) {
        // 子无 run.ended 且 pid 已死 → failed/timeout
        const timedOut = timedOutNow || heartbeatStale;
        try {
          await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
        } catch {
          /* ignore */
        }
        const data = buildCompletedData({
          record,
          childInfo,
          childEvents,
          status: timedOut ? 'timeout' : 'failed',
          recoverable: !budgetExhaustedNow,
          reason: budgetExhaustedNow && !timedOut ? 'budget_exhausted' : timedOut ? 'fork_timeout' : 'child_process_died',
          maxSummaryBytes: config.fork?.resultSummaryBytes ?? 2048,
        });
        emit('fork.completed', data);
        emit('fork.status', {
          forkId,
          status: timedOut ? 'timeout' : 'failed',
          recoverable: data.recoverable,
          reason: data.reason,
          childHead: data.childHead,
          observedAt: new Date().toISOString(),
        });
        return;
      }
      if (alive && heartbeatStale) {
        const lastStale = [...record.statusEvents].reverse().find((e) => e.data?.reason === 'heartbeat_stale');
        if (!lastStale || lastStale.data?.heartbeatAt !== statusObj?.updatedAt) {
          const last = lastEvent(childEvents);
          emit('fork.status', {
            forkId,
            status: 'running',
            reason: 'heartbeat_stale',
            heartbeatAt: statusObj?.updatedAt ?? null,
            childHead: last ? { seq: last.seq, hash: last.hash } : null,
            observedAt: new Date().toISOString(),
          });
        }
      }
      if (record.state === 'created' || !record.started) {
        const last = lastEvent(childEvents);
        emit('fork.status', {
          forkId,
          status: 'running',
          childHead: last ? { seq: last.seq, hash: last.hash } : null,
          observedAt: new Date().toISOString(),
          progress: metricsOfChild(childEvents, effectiveBudgetForRecord(record)?.mode ?? 'limited'),
        });
      }
      return;
    }
    if (runState.lastStart && runState.lastEnd) {
      const endEv = runState.lastEnd;
      const childStatus = endEv.data?.status ?? 'unknown';
      const reason = typeof endEv.data?.reason === 'string' ? endEv.data.reason : null;
      if (childStatus === 'idle' || childStatus === 'budget') {
        const data = buildCompletedData({
          record,
          childInfo,
          childEvents,
          status: 'completed',
          extra: { childRunStatus: childStatus },
          maxSummaryBytes: config.fork?.resultSummaryBytes ?? 2048,
        });
        emit('fork.completed', data);
        emit('fork.status', { forkId, status: 'completed', childHead: data.childHead, observedAt: new Date().toISOString() });
        return;
      }
      if (childStatus === 'cancelled' && (reason === 'fork.paused' || reason === 'human_pause')) {
        const last = lastEvent(childEvents);
        emit('fork.status', {
          forkId,
          status: 'paused',
          reason: reason,
          childHead: last ? { seq: last.seq, hash: last.hash } : null,
          observedAt: new Date().toISOString(),
          progress: metricsOfChild(childEvents, effectiveBudgetForRecord(record)?.mode ?? 'limited'),
        });
        return;
      }
      if (childStatus === 'paused') {
        const last = lastEvent(childEvents);
        emit('fork.status', { forkId, status: 'paused', reason: reason ?? 'paused', childHead: last ? { seq: last.seq, hash: last.hash } : null, observedAt: new Date().toISOString() });
        return;
      }
      if (childStatus === 'cancelled') {
        const last = lastEvent(childEvents);
        emit('fork.cancelled', {
          forkId,
          reason: reason ?? 'cancelled',
          cancelledBy: { kind: 'kernel', id: 'fork' },
          childHead: last ? { seq: last.seq, id: last.id, hash: last.hash } : null,
          childRunId: endEv.runId ?? null,
        });
        return;
      }
      if (childStatus === 'failed') {
        const ebF = effectiveBudgetForRecord(record);
        let exhaustedF = false;
        if (ebF && ebF.mode !== 'unlimited') {
          const mF = metricsOfChild(childEvents, ebF.mode);
          exhaustedF = mF.turns >= ebF.maxTurns || mF.actions >= ebF.maxActions || mF.wallClockMs >= ebF.wallClockMs;
        }
        const data = buildCompletedData({
          record,
          childInfo,
          childEvents,
          status: 'failed',
          recoverable: !exhaustedF,
          reason: exhaustedF ? 'budget_exhausted' : reason ?? 'child_run_failed',
          maxSummaryBytes: config.fork?.resultSummaryBytes ?? 2048,
        });
        emit('fork.completed', data);
        emit('fork.status', { forkId, status: 'failed', recoverable: data.recoverable, reason: data.reason, childHead: data.childHead, observedAt: new Date().toISOString() });
        return;
      }
      return;
    }
    if (!runState.lastStart) {
      if (alive) return;
      if (!startRequested) return;
      if (record.failed.some((f) => ['boot', 'spawn'].includes(f.data?.phase))) return;
      emit('fork.failed', { forkId, phase: runtime ? 'boot' : 'spawn', recoverable: true, reason: runtime ? 'child_exited_before_run' : 'spawn_not_observed' });
      return;
    }
    return;
  }

  // 2) 自动恢复：failed/timeout + recoverable + 未取消/暂停/归档 + 自动次数未用尽 + 预算可继续
  if (!doAuto) return;
  if (!['failed', 'timeout'].includes(state)) return;
  if (record.recoverable !== true) return;
  const recCfg = config.fork?.recover ?? { auto: true, maxAutoResumes: 1 };
  if (recCfg.auto === false) return;
  if (record.autoResumeIds.size >= (recCfg.maxAutoResumes ?? 1)) {
    if (!record.failed.some((f) => f.data?.phase === 'recover' && f.data?.reason === 'auto_resume_exhausted')) {
      emit('fork.failed', {
        forkId,
        phase: 'recover',
        recoverable: true,
        reason: 'auto_resume_exhausted',
        childRunId: runState.lastStart?.runId ?? null,
      });
    }
    return;
  }
  if (alive) return;
  const metricsNow = metricsOfChild(childEvents, effectiveBudgetForRecord(record)?.mode ?? 'limited');
  const b = effectiveBudgetForRecord(record);
  if (b && b.mode !== 'unlimited') {
    if (metricsNow.turns >= b.maxTurns || metricsNow.actions >= b.maxActions || metricsNow.wallClockMs >= b.wallClockMs) return;
  }
  // 同一失败 run 只允许一个成功 fork.resumed；已有 pending autoResume 未完成则等待下次对账
  const pending = [...record.statusEvents].reverse().find((e) => e.data?.autoResume === true && typeof e.data?.resumeId === 'string');
  if (pending) return;
  const resumeId = `res-${ctx.ledger.ledgerPrefix}-${randomHex(4)}`;
  const last = lastEvent(childEvents);
  const lastStart = runState.lastStart;
  emit('fork.status', {
    forkId,
    status: 'failed',
    reason: 'auto_resume',
    recoverable: true,
    autoResume: true,
    resumeId,
    childHead: last ? { seq: last.seq, id: last.id, hash: last.hash } : null,
    observedAt: new Date().toISOString(),
  });
  // 清理无主动作组与陈旧锁
  try {
    await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
  } catch {
    /* ignore */
  }
  let spawnPid = null;
  let spawnErr = null;
  const autoNeedsFresh = runState.started.length === 0;
  try {
    const env = buildChildEnv(ctx.env ?? process.env, config, {
      forkId,
      forkDepth: record.depth ?? 1,
      forkRoot: childWs,
      rsiHome: config.rsiHome ?? (ctx.env ?? process.env).RSI_HOME ?? null,
    });
    const res = spawnForkChild({
      forkDir,
      forkId,
      childWs,
      mission: record.mission,
      resume: !autoNeedsFresh,
      config,
      env,
      forkDepth: record.depth ?? 1,
    });
    spawnPid = res.pid;
  } catch (err) {
    spawnErr = err?.message ?? String(err);
  }
  if (!spawnPid) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: true, reason: truncateBytes(`auto_resume_spawn_failed: ${spawnErr ?? 'unknown'}`, 1000), resumeId, auto: true, childRunId: lastStart?.runId ?? null });
    return;
  }
  const knownRuns = new Set(runState.started.map((e) => e.runId));
  const deadline = Date.now() + Math.max(0, waitMs);
  let resumedEv = null;
  let afterInfo = childInfo;
  let afterEvents = childEvents;
  while (Date.now() < deadline) {
    await sleep(50);
    afterInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
    afterEvents = afterInfo.events;
    resumedEv = afterEvents.find((e) => e.type === 'run.started' && !knownRuns.has(e.runId) && (autoNeedsFresh || e.data?.resumed === true)) ?? null;
    if (resumedEv) break;
    if (!pidAlive(spawnPid)) break;
  }
  if (resumedEv) {
    const last2 = lastEvent(afterEvents);
    const lastCheckpoint = [...afterEvents].reverse().find((e) => e.type === 'ledger.checkpoint');
    emit('fork.resumed', {
      forkId,
      childLedgerRef: forkRefOf(last2, { ledgerId: afterInfo.ledgerId, workspaceId: afterInfo.workspaceId, forkId }),
      resumedFromRunId: resumedEv.data?.previousRunId ?? lastStart?.runId ?? null,
      budget: b ?? record.createdData?.budget ?? null,
      reason: autoNeedsFresh ? 'auto_recover_fresh' : 'auto_recover',
      resumedByRunId: resumedEv.runId,
      childHead: { seq: last2.seq, id: last2.id, hash: last2.hash },
      resumeId,
      resumeCount: record.resumed.length + 1,
      ...(lastCheckpoint ? { checkpointSeq: lastCheckpoint.seq } : {}),
      auto: true,
      ...(autoNeedsFresh ? { freshStart: true } : {}),
    });
    emit('fork.status', { forkId, status: 'running', childHead: { seq: last2.seq, hash: last2.hash }, observedAt: new Date().toISOString(), resumeCount: record.resumed.length + 1 });
  } else if (!pidAlive(spawnPid)) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: true, reason: 'auto_resume_failed', resumeId, auto: true, childRunId: lastStart?.runId ?? null });
  }
}

// ---------------------------------------------------------------------------
// 显式控制：resume / cancel / pause / archive
// ---------------------------------------------------------------------------

function supervisorCtx(ctx) {
  const emit = (type, data, extra = {}) =>
    ctx.append(type, data, {
      actor: extra.actor ?? { kind: 'kernel', id: 'fork' },
      sessionId: extra.sessionId !== undefined ? extra.sessionId : ctx.sessionId ?? null,
      runId: extra.runId !== undefined ? extra.runId : ctx.runId ?? null,
    });
  return emit;
}

function requestedByOf(ctx) {
  if (ctx.requestedBy) return ctx.requestedBy;
  if (ctx.createdBy?.kind === 'human') return { kind: 'human', id: ctx.createdBy.id ?? 'human', channel: ctx.channel ?? 'file' };
  return { kind: 'agent', id: 'main' };
}

function budgetOverrideOf(payload) {
  const b = isPlainObject(payload?.budget) ? payload.budget : isPlainObject(payload?.budgetOverride) ? payload.budgetOverride : null;
  if (!b) return null;
  const out = {};
  if (b.mode !== undefined) {
    const m = String(b.mode).toLowerCase();
    out.mode = m === 'infinite' ? 'unlimited' : m;
    if (!['limited', 'unlimited'].includes(out.mode)) throw new ForkError(`budget.mode 不支持：${b.mode}`, 'USAGE');
  }
  for (const f of ['maxTurns', 'maxActions', 'wallClockMs', 'maxTokens']) {
    if (b[f] !== undefined) {
      if (b[f] !== null && (!Number.isInteger(b[f]) || b[f] <= 0)) throw new ForkError(`budget.${f} 必须是正整数`, 'USAGE');
      out[f] = b[f];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export async function resumeFork(ctx, forkId, { reason = 'resume', budgetOverride = null, waitMs = 12000, installRoot = INSTALL_ROOT } = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const emit = supervisorCtx(ctx);
  if (!isForkId(forkId)) return { ok: false, reason: 'fork_id_invalid', errors: [`forkId 不合法：${forkId}`] };
  const record = getForkRecord(ledger.readAll(), forkId);
  if (!record) return { ok: false, reason: 'fork_not_found', errors: [`找不到 fork：${forkId}`] };
  if (record.archived) return { ok: false, reason: 'fork_archived', errors: ['fork 已归档，不可恢复'] };
  if (!record.created) return { ok: false, reason: 'fork_not_created', errors: ['fork 尚未创建完成'] };
  if (record.state === 'completed') return { ok: false, reason: 'already_completed', errors: ['fork 已完成，无需恢复'] };
  const forkDir = path.join(forkRootFor(ws, config), forkId);
  if (!fs.existsSync(forkDir)) return { ok: false, reason: 'fork_dir_missing', errors: ['fork 目录缺失'] };
  const childWs = childWorkspaceOf(forkDir, record.createdData);
  const loaded = loadForkChildContext({ workspace: childWs, forkId, strict: false });
  if (!loaded.ok) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: false, reason: truncateBytes(loaded.reason ?? 'child_context_invalid', 1000) });
    return { ok: false, reason: 'not_recoverable', errors: [loaded.reason ?? 'child_context_invalid'] };
  }
  const origin = loaded.genesis?.data?.origin;
  if (!origin || origin.id !== record.created.id || origin.hash !== record.created.hash || origin.ledgerId !== (record.createdData?.parentRef?.ledgerId ?? null)) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: false, reason: 'origin_mismatch' });
    return { ok: false, reason: 'not_recoverable', errors: ['genesis.origin 与父 fork.created 不符'] };
  }
  if (loaded.manifest.snapshotSha !== record.createdData?.snapshotSha) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: false, reason: 'snapshot_mismatch' });
    return { ok: false, reason: 'not_recoverable', errors: ['snapshotSha 与父 fork.created 不符'] };
  }
  const childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  if (childInfo.errors.length > 0) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: false, reason: truncateBytes(`child_ledger_corrupt: ${childInfo.errors[0]}`, 1000) });
    return { ok: false, reason: 'not_recoverable', errors: ['子账本损坏，保留现场'] };
  }
  const childEvents = childInfo.events;
  const runState = childRunState(childEvents);
  const refInfo = { ledgerId: childInfo.ledgerId, workspaceId: childInfo.workspaceId, forkId };
  const lastEvent = (evs) => (evs.length ? evs[evs.length - 1] : null);
  // 已有未补写的 resumed run → 幂等补写，不重新 spawn
  const lastResumedRun = [...runState.started].reverse().find((r) => r.data?.resumed === true) ?? null;
  if (lastResumedRun && !record.resumed.some((r) => r.data?.resumedByRunId === lastResumedRun.runId)) {
    const last = lastEvent(childEvents);
    const lastCheckpoint = [...childEvents].reverse().find((e) => e.type === 'ledger.checkpoint');
    const resumeId = `res-${ledger.ledgerPrefix}-${randomHex(4)}`;
    emit('fork.resumed', {
      forkId,
      childLedgerRef: forkRefOf(last, refInfo),
      resumedFromRunId: lastResumedRun.data.previousRunId ?? null,
      budget: effectiveBudgetForRecord(record) ?? record.createdData?.budget ?? null,
      reason,
      resumedByRunId: lastResumedRun.runId,
      childHead: { seq: last.seq, id: last.id, hash: last.hash },
      resumeId,
      resumeCount: record.resumed.length + 1,
      ...(lastCheckpoint ? { checkpointSeq: lastCheckpoint.seq } : {}),
      ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
      ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
    });
    emit('fork.status', { forkId, status: 'running', childHead: { seq: last.seq, hash: last.hash }, observedAt: new Date().toISOString(), resumeCount: record.resumed.length + 1 });
    return { ok: true, forkId, noop: true, resumedByRunId: lastResumedRun.runId, resumeId };
  }
  const cpInfo0 = childProcessInfo(forkDir, record.createdData, record);
  if (cpInfo0.pid && childProcessAlive(forkDir, record.createdData, record)) {
    // paused 事件在子写了 run.ended 时就可能到达，此时旧进程还在做最后收尾（写 checkpoint/释放锁）。
    // 若直接返回 alreadyRunning，resume 就是一次成功的空操作，fork 会卡在 paused。
    if (record.state !== 'paused') return { ok: true, forkId, alreadyRunning: true, pid: cpInfo0.pid };
    const deadline = Date.now() + (Number.isFinite(waitMs) ? Math.max(0, waitMs) : 12000);
    while (Date.now() < deadline && childProcessAlive(forkDir, record.createdData, record)) await sleep(50);
    if (childProcessAlive(forkDir, record.createdData, record)) {
      return { ok: false, forkId, reason: 'child_still_running', errors: ['暂停后的旧子进程尚未退出，请稍后重试 resume'] };
    }
  }
  // B2：恢复预算覆盖与创建共用规范化（mode/正整数/allowUnlimited/maxBudget/maxWallClockMs/timeoutMs）；超限拒绝。
  let resumeBudget = effectiveBudgetForRecord(record) ?? record.createdData?.budget ?? null;
  if (budgetOverride) {
    try {
      const nb = normalizeForkBudget({
        config,
        inherited: resumeBudget,
        override: budgetOverride,
        timeoutMs: record.createdData?.timeoutMs,
      });
      resumeBudget = nb.budget;
    } catch (err) {
      if (err instanceof ForkError) return { ok: false, reason: err.code === 'USAGE' ? 'invalid_request' : err.code, errors: [err.message] };
      throw err;
    }
  }
  // B3：没有历史 run 的 fork 用首次启动（--goal）重走，而不是 --continue；有 run 的才 --continue。
  const needsFreshStart = runState.started.length === 0;
  const recordResumeForFresh = needsFreshStart && (record.state !== 'created' && record.state !== 'running' ? true : Boolean(budgetOverride));
  let bashPath = null;
  try {
    bashPath = (await resolveBash(config))?.path ?? null;
  } catch {
    bashPath = null;
  }
  if (needsFreshStart) {
    let freshPid = null;
    let freshErr = null;
    try {
      const env = buildChildEnv(ctx.env ?? process.env, config, {
        forkId,
        forkDepth: record.depth ?? 1,
        forkRoot: childWs,
        rsiHome: config.rsiHome ?? (ctx.env ?? process.env).RSI_HOME ?? null,
      });
      const res = spawnForkChild({ forkDir, forkId, childWs, mission: record.mission, resume: false, config, env, budgetOverride, forkDepth: record.depth ?? 1 });
      freshPid = res.pid;
    } catch (err) {
      freshErr = err?.message ?? String(err);
    }
    if (!freshPid) {
      emit('fork.failed', { forkId, phase: 'spawn', recoverable: true, reason: truncateBytes(`resume_spawn_failed: ${freshErr ?? 'unknown'}`, 1000) });
      return { ok: false, reason: 'spawn_failed', errors: [freshErr ?? 'spawn_failed'] };
    }
    const resumeId = `res-${ledger.ledgerPrefix}-${randomHex(4)}`;
    const knownRunsF = new Set(runState.started.map((e) => e.runId));
    const deadlineF = Date.now() + Math.max(0, waitMs);
    let afterInfoF = childInfo;
    let startedEvF = null;
    while (Date.now() < deadlineF) {
      await sleep(50);
      afterInfoF = inspectLedger({ dir: path.join(childWs, '.rsi') });
      startedEvF = afterInfoF.events.find((e) => e.type === 'run.started' && !knownRunsF.has(e.runId)) ?? null;
      if (startedEvF) break;
      if (!pidAlive(freshPid)) break;
    }
    if (startedEvF && recordResumeForFresh) {
      const lastF = afterInfoF.events[afterInfoF.events.length - 1];
      const lastCheckpointF = [...afterInfoF.events].reverse().find((e) => e.type === 'ledger.checkpoint');
      emit('fork.resumed', {
        forkId,
        childLedgerRef: forkRefOf(lastF, { ledgerId: afterInfoF.ledgerId, workspaceId: afterInfoF.workspaceId, forkId }),
        resumedFromRunId: null,
        budget: resumeBudget,
        reason,
        resumedByRunId: startedEvF.runId,
        childHead: { seq: lastF.seq, id: lastF.id, hash: lastF.hash },
        resumeId,
        resumeCount: record.resumed.length + 1,
        ...(lastCheckpointF ? { checkpointSeq: lastCheckpointF.seq } : {}),
        freshStart: true,
        ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
        ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
      });
      emit('fork.status', { forkId, status: 'running', childHead: { seq: lastF.seq, hash: lastF.hash }, observedAt: new Date().toISOString(), resumeCount: record.resumed.length + 1 });
    }
    return { ok: true, forkId, started: true, ...(startedEvF ? { resumedByRunId: startedEvF.runId, resumeId } : { pending: true }), pid: freshPid };
  }
  if (record.failed.some((f) => f.data?.phase === 'recover' && f.data?.recoverable === false)) {
    return { ok: false, reason: 'not_recoverable', errors: ['此前恢复已判定不可恢复'] };
  }
  if (['failed', 'timeout'].includes(record.state) && record.recoverable === false) {
    // B9：有限预算已耗尽 ≠ 账本/快照损坏。显式 resume 必须带新的预算覆盖才能继续。
    const budgetExhausted = /budget/i.test(String(record.completed?.data?.reason ?? ''));
    if (!(budgetExhausted && budgetOverride)) {
      return { ok: false, reason: budgetExhausted ? 'budget_exhausted' : 'not_recoverable', errors: [budgetExhausted ? '预算已耗尽；显式 resume 需用新的 --budget-* 覆盖' : 'fork 标记为不可恢复'] };
    }
  }
  // 状态 running/created 但子已死且尚无 run.ended → 先补完成 failed，供审计
  if ((record.state === 'running' || record.state === 'created') && runState.lastStart && !runState.lastEnd) {
    const data = buildCompletedData({
      record,
      childInfo,
      childEvents,
      status: 'failed',
      recoverable: true,
      reason: 'child_process_died',
      maxSummaryBytes: config.fork?.resultSummaryBytes ?? 2048,
    });
    emit('fork.completed', data);
    emit('fork.status', { forkId, status: 'failed', recoverable: true, reason: 'child_process_died', childHead: data.childHead, observedAt: new Date().toISOString() });
  }
  const mergedBudget = resumeBudget;
  try {
    await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
  } catch {
    /* ignore */
  }
  let spawnPid = null;
  let spawnErr = null;
  try {
    const env = buildChildEnv(ctx.env ?? process.env, config, {
      forkId,
      forkDepth: record.depth ?? 1,
      forkRoot: childWs,
      rsiHome: config.rsiHome ?? (ctx.env ?? process.env).RSI_HOME ?? null,
    });
    const res = spawnForkChild({
      forkDir,
      forkId,
      childWs,
      mission: record.mission,
      resume: true,
      config,
      env,
      budgetOverride,
      forkDepth: record.depth ?? 1,
    });
    spawnPid = res.pid;
  } catch (err) {
    spawnErr = err?.message ?? String(err);
  }
  if (!spawnPid) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: true, reason: truncateBytes(`resume_spawn_failed: ${spawnErr ?? 'unknown'}`, 1000), childRunId: runState.lastStart?.runId ?? null });
    return { ok: false, reason: 'spawn_failed', errors: [spawnErr ?? 'spawn_failed'] };
  }
  const knownRuns = new Set(runState.started.map((e) => e.runId));
  const deadline = Date.now() + Math.max(0, waitMs);
  let afterInfo = childInfo;
  let afterEvents = childEvents;
  let resumedEv = null;
  while (Date.now() < deadline) {
    await sleep(50);
    afterInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
    afterEvents = afterInfo.events;
    resumedEv = afterEvents.find((e) => e.type === 'run.started' && !knownRuns.has(e.runId) && e.data?.resumed === true) ?? null;
    if (resumedEv) break;
    if (!pidAlive(spawnPid)) break;
  }
  const resumeId = `res-${ledger.ledgerPrefix}-${randomHex(4)}`;
  if (resumedEv) {
    const last2 = lastEvent(afterEvents);
    const lastCheckpoint = [...afterEvents].reverse().find((e) => e.type === 'ledger.checkpoint');
    emit('fork.resumed', {
      forkId,
      childLedgerRef: forkRefOf(last2, { ledgerId: afterInfo.ledgerId, workspaceId: afterInfo.workspaceId, forkId }),
      resumedFromRunId: resumedEv.data?.previousRunId ?? runState.lastStart?.runId ?? null,
      budget: mergedBudget,
      reason,
      resumedByRunId: resumedEv.runId,
      childHead: { seq: last2.seq, id: last2.id, hash: last2.hash },
      resumeId,
      resumeCount: record.resumed.length + 1,
      ...(lastCheckpoint ? { checkpointSeq: lastCheckpoint.seq } : {}),
      ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
      ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
    });
    emit('fork.status', { forkId, status: 'running', childHead: { seq: last2.seq, hash: last2.hash }, observedAt: new Date().toISOString(), resumeCount: record.resumed.length + 1 });
    return { ok: true, forkId, resumed: true, resumedByRunId: resumedEv.runId, resumeId, pid: spawnPid };
  }
  if (!pidAlive(spawnPid)) {
    emit('fork.failed', { forkId, phase: 'recover', recoverable: true, reason: 'resume_failed', childRunId: runState.lastStart?.runId ?? null });
    return { ok: false, reason: 'resume_failed', errors: ['子内核未能启动恢复 run（查看 child.log）'] };
  }
  return { ok: true, forkId, pending: true, pid: spawnPid };
}

export async function cancelFork(ctx, forkId, { reason = 'cancelled', waitMs = null, installRoot = INSTALL_ROOT } = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const emit = supervisorCtx(ctx);
  if (!isForkId(forkId)) return { ok: false, reason: 'fork_id_invalid', errors: [`forkId 不合法：${forkId}`] };
  const record = getForkRecord(ledger.readAll(), forkId);
  if (!record) return { ok: false, reason: 'fork_not_found', errors: [`找不到 fork：${forkId}`] };
  if (record.archived) return { ok: false, reason: 'fork_archived', errors: ['fork 已归档'] };
  if (record.state === 'completed') return { ok: false, reason: 'already_completed', errors: ['fork 已完成'] };
  if (record.state === 'cancelled') return { ok: true, forkId, noop: true, cancelled: true };
  const forkDir = path.join(forkRootFor(ws, config), forkId);
  if (!fs.existsSync(forkDir)) return { ok: false, reason: 'fork_dir_missing', errors: ['fork 目录缺失'] };
  const childWs = childWorkspaceOf(forkDir, record.createdData);
  const controlId = ctx.commandId ?? (ctx.requestId ? `ctl-${sha256Tag(`forkctl:${ctx.requestId}:stop`).slice(7, 23)}` : null);
  const control = writeControlFile(forkDir, {
    kind: 'stop',
    reason,
    requestedBy: requestedByOf(ctx),
    controlId,
    extra: { ...(ctx.requestId ? { requestId: ctx.requestId } : {}), ...(ctx.commandId ? { commandId: ctx.commandId } : {}) },
  });
  const procInfo = childProcessInfo(forkDir, record.createdData, record);
  const pid = procInfo.pid;
  const killGraceMs = config.fork?.killGraceMs ?? 3000;
  const deadline = Date.now() + (waitMs ?? killGraceMs + 2000);
  let childEvents = [];
  let childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  let ended = false;
  while (Date.now() < deadline) {
    childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
    childEvents = childInfo.events;
    const lastEnd = [...childEvents].reverse().find((e) => e.type === 'run.ended');
    const state = childRunState(childEvents);
    ended = Boolean(state.lastEnd && state.lastEnd.data?.status === 'cancelled');
    if (ended) break;
    if (!pid || !childProcessAlive(forkDir, record.createdData, record)) break;
    await sleep(50);
  }
  let killInfo = null;
  if (pid && childProcessAlive(forkDir, record.createdData, record)) {
    killInfo = await killProcessTree(pid, { graceMs: killGraceMs, startId: procInfo.startId, forkId, childWs });
  }
  try {
    let bashPath = null;
    try {
      bashPath = (await resolveBash(config))?.path ?? null;
    } catch {
      bashPath = null;
    }
    await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
  } catch {
    /* ignore */
  }
  childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  childEvents = childInfo.events;
  const last = childEvents.length ? childEvents[childEvents.length - 1] : null;
  const childHead = last ? { seq: last.seq, id: last.id, hash: last.hash } : null;
  const lastRun = [...childEvents].reverse().find((e) => e.type === 'run.started');
  emit('fork.cancelled', {
    forkId,
    reason,
    cancelledBy: requestedByOf(ctx),
    childHead,
    ...(lastRun?.runId ? { childRunId: lastRun.runId } : {}),
    controlId: control.controlId,
    ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
    ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
    ...(killInfo ? { kill: { method: killInfo.method, killed: killInfo.killed } } : {}),
  });
  return { ok: true, forkId, cancelled: true, controlId: control.controlId, childHead };
}

export async function pauseFork(ctx, forkId, { reason = 'paused', waitMs = null, installRoot = INSTALL_ROOT } = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const emit = supervisorCtx(ctx);
  if (!isForkId(forkId)) return { ok: false, reason: 'fork_id_invalid', errors: [`forkId 不合法：${forkId}`] };
  const record = getForkRecord(ledger.readAll(), forkId);
  if (!record) return { ok: false, reason: 'fork_not_found', errors: [`找不到 fork：${forkId}`] };
  if (record.archived) return { ok: false, reason: 'fork_archived', errors: ['fork 已归档'] };
  if (record.state === 'paused') return { ok: true, forkId, noop: true, paused: true };
  if (['completed', 'failed', 'timeout', 'cancelled'].includes(record.state)) {
    return { ok: false, reason: 'not_running', errors: [`fork 当前状态 ${record.state}，无 run 可暂停`] };
  }
  const forkDir = path.join(forkRootFor(ws, config), forkId);
  if (!fs.existsSync(forkDir)) return { ok: false, reason: 'fork_dir_missing', errors: ['fork 目录缺失'] };
  const childWs = childWorkspaceOf(forkDir, record.createdData);
  const controlId = ctx.commandId ?? (ctx.requestId ? `ctl-${sha256Tag(`forkctl:${ctx.requestId}:pause`).slice(7, 23)}` : null);
  const control = writeControlFile(forkDir, {
    kind: 'pause',
    reason,
    requestedBy: requestedByOf(ctx),
    controlId,
    extra: { ...(ctx.requestId ? { requestId: ctx.requestId } : {}), ...(ctx.commandId ? { commandId: ctx.commandId } : {}) },
  });
  const killGraceMs = config.fork?.killGraceMs ?? 3000;
  const deadline = Date.now() + (waitMs ?? Math.max(killGraceMs * 2, 15000));
  let childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  let paused = false;
  let childEvents = childInfo.events;
  while (Date.now() < deadline) {
    childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
    childEvents = childInfo.events;
    const st = childRunState(childEvents);
    if (st.lastEnd && st.lastEnd.data?.status === 'cancelled' && (st.lastEnd.data?.reason === 'fork.paused' || st.lastEnd.data?.reason === 'human_pause')) {
      paused = true;
      break;
    }
    if (!childProcessAlive(forkDir, record.createdData, record)) break;
    await sleep(50);
  }
  const last = childEvents.length ? childEvents[childEvents.length - 1] : null;
  const childHead = last ? { seq: last.seq, hash: last.hash } : null;
  if (paused) {
    emit('fork.status', {
      forkId,
      status: 'paused',
      reason,
      childHead,
      observedAt: new Date().toISOString(),
      controlId: control.controlId,
      ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
      ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
    });
    return { ok: true, forkId, paused: true, controlId: control.controlId };
  }
  return { ok: true, forkId, pending: true, controlId: control.controlId, childHead };
}

export async function archiveFork(ctx, forkId, { reason = 'archived', mergeId = null, waitMs = null, installRoot = INSTALL_ROOT } = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const emit = supervisorCtx(ctx);
  if (!isForkId(forkId)) return { ok: false, reason: 'fork_id_invalid', errors: [`forkId 不合法：${forkId}`] };
  const record = getForkRecord(ledger.readAll(), forkId);
  if (!record) return { ok: false, reason: 'fork_not_found', errors: [`找不到 fork：${forkId}`] };
  if (record.archived) return { ok: true, forkId, noop: true, archived: true };
  const forkDir = path.join(forkRootFor(ws, config), forkId);
  if (!fs.existsSync(forkDir)) return { ok: false, reason: 'fork_dir_missing', errors: ['fork 目录缺失'] };
  const childWs = childWorkspaceOf(forkDir, record.createdData);
  // 归档标记（子启动检查）+ 控制
  try {
    writeJsonAtomic(path.join(childWs, '.rsi', 'fork', 'archived.json'), {
      forkId,
      reason,
      mergeId,
      archivedAt: new Date().toISOString(),
    });
  } catch {
    /* ignore */
  }
  const controlId = ctx.commandId ?? (ctx.requestId ? `ctl-${sha256Tag(`forkctl:${ctx.requestId}:archive`).slice(7, 23)}` : null);
  const control = writeControlFile(forkDir, {
    kind: 'archive',
    reason,
    requestedBy: requestedByOf(ctx),
    controlId,
    extra: { ...(ctx.requestId ? { requestId: ctx.requestId } : {}), ...(ctx.commandId ? { commandId: ctx.commandId } : {}) },
  });
  const procInfo = childProcessInfo(forkDir, record.createdData, record);
  const pid = procInfo.pid;
  const killGraceMs = config.fork?.killGraceMs ?? 3000;
  if (pid && childProcessAlive(forkDir, record.createdData, record)) {
    const deadline = Date.now() + Math.min(waitMs ?? 1500, 5000);
    while (Date.now() < deadline && childProcessAlive(forkDir, record.createdData, record)) await sleep(50);
    if (childProcessAlive(forkDir, record.createdData, record)) await killProcessTree(pid, { graceMs: killGraceMs, startId: procInfo.startId, forkId, childWs });
  }
  let childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  let childEvents = childInfo.events;
  try {
    let bashPath = null;
    try {
      bashPath = (await resolveBash(config))?.path ?? null;
    } catch {
      bashPath = null;
    }
    await cleanupChildActionGroups(childWs, childEvents, { bashPath, graceMs: config.fork?.killGraceMs ?? 3000 });
  } catch {
    /* ignore */
  }
  childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  childEvents = childInfo.events;
  const last = childEvents.length ? childEvents[childEvents.length - 1] : null;
  const childHead = last ? { seq: last.seq, id: last.id, hash: last.hash } : null;
  let retainedBytes = 0;
  try {
    for (const f of walkFiles(childWs)) retainedBytes += f.bytes ?? 0;
  } catch {
    retainedBytes = 0;
  }
  emit('fork.archived', {
    forkId,
    reason,
    childHead,
    retainedBytes,
    ...(mergeId ? { mergeId } : {}),
    controlId: control.controlId,
    ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
    ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
    archivedAt: new Date().toISOString(),
  });
  return { ok: true, forkId, archived: true, childHead, retainedBytes };
}

// ---------------------------------------------------------------------------
// 操作分发与协调器事务
// ---------------------------------------------------------------------------

export async function applyForkOp(ctx, op, payload = {}) {
  const normalized = op === 'fork.merge.propose' ? 'merge.propose' : op;
  try {
    switch (normalized) {
      case 'fork.create': {
        const p = isPlainObject(payload) ? payload : {};
        if (typeof p.mission !== 'string' || p.mission.trim() === '') return { ok: false, reason: 'invalid_request', errors: ['mission 必填'] };
        let budget;
        if (isPlainObject(p.budget)) budget = p.budget;
        else {
          budget = {};
          if (p.budgetMode !== undefined) budget.mode = p.budgetMode;
        }
        const opts = {
          mission: p.mission,
          modes: Array.isArray(p.modes) ? p.modes : Array.isArray(p.mode) ? [p.mode] : undefined,
          candidates: Array.isArray(p.candidates) ? p.candidates : undefined,
          workspacePolicy: p.workspacePolicy,
          budget,
          timeoutMs: p.timeoutMs,
          supervisor: p.supervisor,
          purpose: p.purpose,
          baseline: p.baseline === true,
          experiment: p.experiment,
          baselineForkId: p.baselineForkId,
          start: p.start !== false && p.noStart !== true,
        };
        return await createFork(ctx, opts);
      }
      case 'fork.cancel':
        return await cancelFork(ctx, payload.forkId, { reason: payload.reason ?? 'cancelled' });
      case 'fork.pause':
        return await pauseFork(ctx, payload.forkId, { reason: payload.reason ?? 'paused' });
      case 'fork.resume': {
        let bo = null;
        try {
          bo = budgetOverrideOf(payload);
        } catch (err) {
          return { ok: false, reason: 'invalid_request', errors: [err.message] };
        }
        return await resumeFork(ctx, payload.forkId, {
          reason: payload.reason ?? 'resume',
          budgetOverride: bo,
          ...(Number.isInteger(ctx.forkOpWaitMs) ? { waitMs: ctx.forkOpWaitMs } : {}),
        });
      }
      case 'fork.archive':
        return await archiveFork(ctx, payload.forkId, { reason: payload.reason ?? 'archived' });
      case 'fork.reconcile':
        return { ok: true, ...(await reconcileForks(ctx, { onlyForkId: payload?.forkId ?? null })) };
      case 'merge.propose': {
        const mod = await import('./fork-merge.mjs');
        return await mod.mergePropose(ctx, payload);
      }
      default:
        return { ok: false, reason: 'unsupported_kind', errors: [`不支持的 fork 操作：${op}`] };
    }
  } catch (err) {
    if (err instanceof ForkError) {
      return { ok: false, reason: err.code === 'USAGE' ? 'invalid_request' : err.code, errors: [err.message], code: err.code };
    }
    return { ok: false, reason: 'internal_error', errors: [err?.message ?? String(err)] };
  }
}

export async function loadForkConfig({ workspace, env = process.env, rsiHome = null, installRoot = INSTALL_ROOT, configPath = null } = {}) {
  try {
    const res = await loadConfigLayers({
      cwd: workspace ?? process.cwd(),
      rsiHome,
      configPath: configPath ?? env.RSI_CONFIG ?? null,
      flags: {},
      env,
      installRoot,
      workspace: workspace ?? null,
    });
    const cfg = res.config;
    try {
      Object.defineProperty(cfg, CONFIG_LOAD_META, { value: res, enumerable: false, configurable: true });
    } catch {
      /* ignore */
    }
    return cfg;
  } catch (err) {
    throw new ForkError(`配置加载失败：${err?.message ?? String(err)}`, 'CONFIG_ERROR');
  }
}

/**
 * 协调器事务：人类/终端直接执行写命令（或 TUI host 调用）。持父工作区锁 → 开账本 → 执行 op → 关闭释放。
 */
export async function runForkTransaction({
  workspace,
  op,
  payload = {},
  config = null,
  env = process.env,
  rsiHome = null,
  installRoot = INSTALL_ROOT,
  human = null,
  requestId = null,
  sessionId = null,
  runId = null,
  requestedBy = null,
} = {}) {
  if (typeof workspace !== 'string' || workspace.trim() === '') throw new ForkError('runForkTransaction: workspace 必填', 'USAGE');
  const ws = path.resolve(workspace);
  const cfg = config ?? (await loadForkConfig({ workspace: ws, env, rsiHome, installRoot }));
  const lock = acquireWorkspaceLock(ws);
  let ledger = null;
  try {
    const wsInfo = ensureWorkspace(ws);
    const dataDir = path.join(ws, '.rsi');
    const exists = fs.existsSync(path.join(dataDir, 'ledger', 'events-000001.jsonl'));
    const ledgerKind = exists && peekGenesisKind(path.join(dataDir, 'ledger', 'events-000001.jsonl')) === 'fork' ? 'fork' : 'workspace';
    ledger = await openLedger({
      dir: dataDir,
      workspace: ws,
      kind: ledgerKind,
      ...(exists || ledgerKind !== 'workspace' ? {} : { workspaceId: wsInfo.workspaceId }),
    });
    const append = (type, data, opts = {}) =>
      ledger.append(
        { type, actor: opts.actor ?? { kind: 'kernel', id: 'fork' }, data, sessionId: opts.sessionId ?? null, runId: opts.runId ?? null },
        { fsync: opts.fsync === undefined ? true : opts.fsync },
      );
    if (human) {
      const cid = human.commandId;
      if (cid && !ledger.readAll().some((e) => e.type === 'human.command' && e.data?.commandId === cid)) {
        append(
          'human.command',
          {
            commandId: cid,
            kind: human.kind ?? op,
            payload,
            channel: human.channel ?? 'file',
            source: human.source ?? (human.channel === 'ui' ? 'ui' : 'file'),
            verified: Boolean(human.verified),
            result: 'applied',
          },
          { actor: { kind: 'human', id: 'human' } },
        );
      }
    }
    let globalLayerForCtx = null;
    try {
      const own = ownForkInfo(ws, ledger.readAll());
      const cfgForGlobal =
        own && !own.globalHeadRef
          ? { ...cfg, civilization: { ...(cfg.civilization ?? {}), global: { ...((cfg.civilization && cfg.civilization.global) || {}), enabled: false } } }
          : cfg;
      globalLayerForCtx = loadGlobalLayer({
        rsiHome: cfg.rsiHome ?? env.RSI_HOME ?? null,
        config: cfgForGlobal,
        readOnly: true,
        pinHead: own?.globalHeadRef ?? null,
        readWaitMs: cfg.promotion?.readWaitMs ?? 3000,
      });
    } catch {
      globalLayerForCtx = null;
    }
    const ctx = {
      workspace: ws,
      config: cfg,
      ledger,
      append,
      actor: { kind: 'kernel', id: 'fork' },
      sessionId,
      runId,
      env,
      createdBy: human ? { kind: 'human', id: human.channel === 'cli' ? 'cli' : 'human', channel: human.channel } : { kind: 'kernel', id: 'fork' },
      channel: human?.channel,
      requestId,
      commandId: human?.commandId,
      requestedBy: requestedBy ?? (human ? { kind: 'human', id: 'human', channel: human.channel } : { kind: 'agent', id: 'main' }),
      parentBudget: null,
      m1aConfig: cfg?.[CONFIG_LOAD_META]?.m1a ?? null,
      globalLayer: globalLayerForCtx,
    };
    const res = await applyForkOp(ctx, op, payload);
    if (!res.ok && human) {
      try {
        append(
          'submission.rejected',
          { requestId: null, kind: op, reason: res.reason ?? 'rejected', errors: res.errors ?? [], ...(human.commandId ? { commandId: human.commandId } : {}) },
          { actor: { kind: 'kernel', id: 'fork' } },
        );
      } catch {
        /* ignore */
      }
    }
    return { ...res, events: ledger.readAll() };
  } finally {
    try {
      ledger?.close();
    } catch {
      /* ignore */
    }
    lock.release();
  }
}
