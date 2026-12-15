// M1a 验证：oracle 套件注册/哈希、执行、聚合判定（docs/m1a-contract.md §7）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { canonicalize, sha256Tag } from './ledger.mjs';
import { shimPath, compareCodePoints, verifyVersionDir } from './tools.mjs';
import { verifyUiVersionDir } from './plugins.mjs';
import { BASELINE_WINDOWS, BASELINE_POSIX, envLookup, isExcludedEnvName, killGroup } from './bash.mjs';

export const ORACLE_RESULT_PREFIX = 'RSI_ORACLE_RESULT ';
export const ORACLE_RESULT_SCHEMA = 'rsi.oracle-result/1';
const MAX_ORACLE_OUTPUT_BYTES = 4 * 1024 * 1024;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function posixAbs(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function isWithin(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * 请求自带的 oracle（payload.oracle）只能引用工作区内的 cwd 与文件。
 * 人工配置的 oracle 不受此限（保持旧行为）；返回值是非空错误数组即拒绝。
 * 同时做词法路径与 realpath 检查，拒绝 ../ 与符号链接/联接点逃逸。
 */
export function requestOracleWorkspaceErrors(ws, oracleCfg) {
  const absWs = path.resolve(ws);
  const wsReal = realOrResolved(absWs);
  const cwdAbs = path.isAbsolute(oracleCfg.cwd) ? path.resolve(oracleCfg.cwd) : path.resolve(absWs, oracleCfg.cwd);
  const errors = [];
  if (!isWithin(absWs, cwdAbs) || !isWithin(wsReal, realOrResolved(cwdAbs))) {
    errors.push(`oracle cwd 必须位于工作区内：${oracleCfg.cwd}`);
  }
  for (const rawFile of oracleCfg.files) {
    const abs = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(cwdAbs, rawFile);
    if (!isWithin(absWs, abs) || !isWithin(wsReal, realOrResolved(abs))) {
      errors.push(`oracle 文件必须位于工作区内：${rawFile}`);
    }
  }
  return errors;
}

/** 解析并封存一个 oracle 套件（plan 时调用）。 */
export function resolveOracleSpec(ws, oracleCfg, { env = process.env } = {}) {
  const absWs = path.resolve(ws);
  const cwdAbs = path.isAbsolute(oracleCfg.cwd) ? path.resolve(oracleCfg.cwd) : path.resolve(absWs, oracleCfg.cwd);
  let cwdStat;
  try {
    cwdStat = fs.statSync(cwdAbs);
  } catch {
    return { ok: false, errors: [`oracle cwd 不存在：${cwdAbs}`] };
  }
  if (!cwdStat.isDirectory()) return { ok: false, errors: [`oracle cwd 不是目录：${cwdAbs}`] };
  const rsiDir = path.join(absWs, '.rsi');
  const entries = [];
  const seen = new Set();
  for (const rawFile of oracleCfg.files) {
    const abs = path.isAbsolute(rawFile) ? path.resolve(rawFile) : path.resolve(cwdAbs, rawFile);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return { ok: false, errors: [`oracle 文件不存在：${rawFile}`] };
    }
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, errors: [`oracle 文件不是普通文件：${rawFile}`] };
    const real = realOrResolved(abs);
    if (isWithin(rsiDir, abs) || isWithin(rsiDir, real)) {
      return { ok: false, errors: [`oracle 文件不得位于工作区 .rsi 内：${rawFile}`] };
    }
    let rel;
    if (path.isAbsolute(rawFile)) rel = posixAbs(abs);
    else {
      const relNative = path.relative(cwdAbs, abs);
      rel = isWithin(cwdAbs, abs) ? relNative.split(path.sep).join('/') : posixAbs(abs);
    }
    if (!rel || seen.has(rel)) return { ok: false, errors: [`oracle 文件路径重复或为空：${rawFile}`] };
    seen.add(rel);
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (err) {
      return { ok: false, errors: [`oracle 文件读取失败：${rawFile}（${err.message}）`] };
    }
    entries.push({ path: rel, sha256: sha256Tag(buf), bytes: buf.length });
  }
  entries.sort((a, b) => compareCodePoints(a.path, b.path));
  const suiteSha256 = sha256Tag(canonicalize(entries));
  return {
    ok: true,
    oracle: {
      suiteId: oracleCfg.suiteId,
      suiteSha256,
      argv: [...oracleCfg.argv],
      cwd: posixAbs(cwdAbs),
      files: entries,
      timeoutMs: oracleCfg.timeoutMs,
    },
  };
}

/** 校验 plan 里封存的 oracle 文件当前是否仍与哈希一致。 */
export function oracleFilesIntact(oracle) {
  try {
    const cwd = path.resolve(oracle.cwd);
    for (const f of oracle.files) {
      const abs = path.isAbsolute(f.path) ? path.resolve(f.path) : path.resolve(cwd, f.path);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      const buf = fs.readFileSync(abs);
      if (sha256Tag(buf) !== f.sha256 || buf.length !== f.bytes) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizedSuiteEnv({ oracle, verifyBin, tmpDir, toolName, version, ws, verificationId, bashPath, installRoot, mainConfig = null, extraEnv = null }) {
  // M6：与 bash runner 一样用白名单构造，不用关键词黑名单复制宿主环境；
  // 显式排除 model.apiKeyEnv 与密钥名，配置的 bash.envAllowlist 也不能覆盖密钥排除。
  const apiKeyEnv = mainConfig?.model && typeof mainConfig.model.apiKeyEnv === 'string' ? mainConfig.model.apiKeyEnv : undefined;
  const env = {};
  const copyIf = (name) => {
    if (isExcludedEnvName(name, apiKeyEnv)) return;
    if (name.startsWith('RSI_')) return;
    const v = envLookup(process.env, name);
    if (v !== undefined) env[name] = v;
  };
  for (const name of process.platform === 'win32' ? BASELINE_WINDOWS : BASELINE_POSIX) copyIf(name);
  // Windows Git Bash/Node 需要 HOME 兜底
  if (process.platform === 'win32' && env.HOME === undefined) {
    const up = envLookup(process.env, 'USERPROFILE');
    if (typeof up === 'string') env.HOME = up;
  }
  const allow = Array.isArray(mainConfig?.bash?.envAllowlist) ? mainConfig.bash.envAllowlist : [];
  for (const name of allow) {
    if (typeof name === 'string' && name.length > 0) copyIf(name);
  }
  // PATH 永远来自宿主 PATH（剥离动作的 .rsi/bin）并前置本次验证 bin。
  const hostPath = envLookup(process.env, 'PATH') ?? process.env.Path ?? '';
  const filtered = hostPath
    .split(path.delimiter)
    .filter((p) => p && !p.replace(/\\/g, '/').toLowerCase().endsWith('/.rsi/bin'));
  const newPath = [verifyBin, ...filtered].join(path.delimiter);
  env.PATH = newPath;
  if (process.platform === 'win32') env.Path = newPath;
  env.RSI_WORKSPACE = path.resolve(ws);
  env.RSI_VERIFY_ID = verificationId;
  env.RSI_TOOL_UNDER_TEST = toolName;
  env.RSI_TOOL_UNDER_TEST_VERSION = version;
  env.RSI_BASH_PATH = bashPath || 'bash';
  env.RSI_ROOT = installRoot || '';
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  if (isPlainObject(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  return env;
}

function writeShim(file, versionDir, name, state, installRoot, nodePath, expected = {}) {
  const q = (s) => `'${String(s).replace(/'/g, `'"'"'`)}'`;
  const expArgs = `${expected.manifestSha256 ? ` --verify-manifest-sha ${q(expected.manifestSha256)}` : ''}${expected.filesSha256 ? ` --verify-files-sha ${q(expected.filesSha256)}` : ''}`;
  const content = `#!/bin/sh\nexec ${q(shimPath(nodePath))} ${q(shimPath(path.join(installRoot, 'src', 'cli', 'tool-run.mjs')))} --verify ${q(shimPath(versionDir))} --name ${q(name)} --verify-state ${q(state)}${expArgs} -- "$@"\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  try {
    fs.chmodSync(file, 0o755);
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32') {
    const cmd = `@echo off\r\nchcp 65001 >nul\r\n"${path.resolve(nodePath)}" "${path.join(installRoot, 'src', 'cli', 'tool-run.mjs')}" --verify "${path.resolve(versionDir)}" --name "${name}" --verify-state ${state}${expected.manifestSha256 ? ` --verify-manifest-sha ${expected.manifestSha256}` : ''}${expected.filesSha256 ? ` --verify-files-sha ${expected.filesSha256}` : ''} -- %*\r\n`;
    fs.writeFileSync(`${file}.cmd`, cmd, 'utf8');
  }
}

function killChildTree(child) {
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

function runSuiteOnce({ oracle, env, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    let settled = false;
    let stdout = '';
    let stdoutBytes = 0;
    let overflow = false;
    let timedOut = false;
    let spawnErr = null;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ ...res, durationMs: Date.now() - started });
    };
    try {
      child = spawn(oracle.argv[0], oracle.argv.slice(1), {
        cwd: path.resolve(oracle.cwd),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      finish({ exitCode: null, timedOut: false, overflow: false, stdout: '', spawnError: err.message, signal: null });
      return;
    }
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_ORACLE_OUTPUT_BYTES) {
        overflow = true;
        killChildTree(child);
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', () => {
      /* 套件 stderr 不作为判据；丢弃 */
    });
    child.once('error', (err) => {
      spawnErr = err;
      finish({ exitCode: null, timedOut: false, overflow: false, stdout, spawnError: err.message, signal: null });
    });
    child.once('close', (code, signal) => {
      finish({ exitCode: code, timedOut, overflow, stdout, spawnError: spawnErr ? spawnErr.message : null, signal: signal ?? null });
    });
    timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, Math.max(1, timeoutMs));
  });
}

/** 解析协议行。返回 {valid, passed,total,exitCode,durationMs,negativeFailed,negativeTotal,tasks,reason}。 */
export function parseOracleOutput({ stdout, exitCode, durationMs, timedOut, overflow, spawnError, maxOracleTasks, requireNegatives }) {
  const base = {
    valid: false,
    passed: null,
    total: null,
    exitCode: exitCode ?? null,
    durationMs,
    negativeFailed: null,
    negativeTotal: null,
    tasks: null,
    reason: null,
  };
  if (timedOut) return { ...base, reason: 'oracle_timeout' };
  if (overflow) return { ...base, reason: 'oracle_output_limit' };
  if (spawnError) return { ...base, reason: 'oracle_spawn_failed' };
  const lines = String(stdout ?? '').split(/\r?\n/);
  let payloadLine = null;
  for (const line of lines) {
    if (line.startsWith(ORACLE_RESULT_PREFIX)) payloadLine = line.slice(ORACLE_RESULT_PREFIX.length);
  }
  if (payloadLine === null) return { ...base, reason: 'oracle_invalid' };
  let obj;
  try {
    obj = JSON.parse(payloadLine);
  } catch {
    return { ...base, reason: 'oracle_invalid' };
  }
  if (!isPlainObject(obj) || obj.schema !== ORACLE_RESULT_SCHEMA) return { ...base, reason: 'oracle_invalid' };
  if (!Number.isInteger(obj.passed) || !Number.isInteger(obj.total) || obj.passed < 0 || obj.total < 0 || obj.passed > obj.total) {
    return { ...base, reason: 'oracle_invalid' };
  }
  if (!Array.isArray(obj.tasks) || obj.tasks.length !== obj.total) return { ...base, reason: 'oracle_invalid' };
  const tasks = [];
  const ids = new Set();
  for (const t of obj.tasks) {
    if (!isPlainObject(t) || typeof t.id !== 'string' || t.id.length === 0 || typeof t.ok !== 'boolean') {
      return { ...base, reason: 'oracle_invalid' };
    }
    if (ids.has(t.id)) return { ...base, reason: 'oracle_invalid' };
    ids.add(t.id);
    tasks.push({ id: t.id, ok: t.ok });
  }
  if (!isPlainObject(obj.negative) || !Number.isInteger(obj.negative.total) || !Number.isInteger(obj.negative.failed)) {
    return { ...base, reason: 'oracle_invalid' };
  }
  if (obj.negative.total < 0 || obj.negative.failed < 0 || obj.negative.failed > obj.negative.total) {
    return { ...base, reason: 'oracle_invalid' };
  }
  if (obj.total > maxOracleTasks) return { ...base, reason: 'task_limit' };
  if (requireNegatives && obj.negative.total === 0) return { ...base, reason: 'negative_missing' };
  return {
    valid: true,
    passed: obj.passed,
    total: obj.total,
    exitCode: exitCode ?? null,
    durationMs,
    negativeFailed: obj.negative.failed,
    negativeTotal: obj.negative.total,
    tasks,
    reason: null,
  };
}

function publicResult(r) {
  return {
    valid: r.valid,
    passed: r.valid ? r.passed : null,
    total: r.valid ? r.total : null,
    exitCode: r.exitCode ?? null,
    durationMs: r.durationMs,
    negativeFailed: r.valid ? r.negativeFailed : null,
    negativeTotal: r.valid ? r.negativeTotal : null,
  };
}

function copyDirPlain(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isSymbolicLink()) throw new Error(`拒绝复制符号链接：${s}`);
    if (ent.isDirectory()) copyDirPlain(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
    else throw new Error(`拒绝复制非普通文件：${s}`);
  }
}

function hashDirFiles(dir) {
  const out = {};
  const walk = (d, rel) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const abs = path.join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(abs, r);
      else if (ent.isFile()) out[r] = sha256Tag(fs.readFileSync(abs));
    }
  };
  walk(dir, '');
  return canonicalize(out);
}

async function cleanupVerifyToolProcesses(verifyRoot, bashPath) {
  if (process.platform === 'win32') return;
  const dir = path.join(verifyRoot, 'tool-pgids');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Number.isInteger(obj.pgid) && obj.pgid > 1) await killGroup(bashPath, String(obj.pgid), 300);
    } catch {
      /* ignore */
    }
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 执行一次完整验证：候选 +（可选）基线。返回 {hasRun, reason?, runData?, candidate?, baseline?, aggregate?}。
 * 调用前 engine 已检查 oracle 哈希与 baseline；本函数在两次运行后再检查一次（由调用方通过 recheck 完成）。
 */
export async function executeOracleSuites({
  ws,
  dataDir,
  verificationId,
  tool,
  candidate, // {version, manifestSha256, filesSha256, dir}
  baseline, // {version, manifestSha256, dir} | null
  oracle,
  criteria,
  limits,
  nodePath = process.execPath,
  installRoot,
  bashPath = 'bash',
  mainConfig = null,
  expectedCandManifest = null,
  expectedCandFiles = null,
  expectedBaselineManifest = null,
  expectedBaselineFiles = null,
}) {
  const verifyRoot = path.join(path.resolve(dataDir), 'tmp', 'verify', verificationId);
  const candidateBin = path.join(verifyRoot, 'bin-candidate');
  const baselineBin = path.join(verifyRoot, 'bin-baseline');
  const candidateCopy = path.join(verifyRoot, 'candidate-src', candidate.version);
  const baselineCopy = path.join(verifyRoot, 'baseline-src', baseline ? baseline.version : 'none');
  const tmpDir = path.join(verifyRoot, 'tmp');
  const candExp = {
    manifestSha256: expectedCandManifest ?? candidate.manifestSha256 ?? null,
    filesSha256: expectedCandFiles ?? candidate.filesSha256 ?? null,
  };
  const baseExp = baseline
    ? {
        manifestSha256: expectedBaselineManifest ?? baseline.manifestSha256 ?? null,
        filesSha256: expectedBaselineFiles ?? baseline.filesSha256 ?? null,
      }
    : null;
  const checkDir = (dir, version, exp) => verifyVersionDir({ ws, name: tool, version, dir, checkDependencies: true, expected: exp });
  const tamper = (reason) => ({ tampered: true, reason });

  // C2：候选/基线都在隔离副本里跑；所有输入绑定到 plan/change 的期望哈希，运行前后复验。
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  if (!checkDir(candidate.dir, candidate.version, candExp).ok) return tamper('candidate_tampered');
  if (baseline && !checkDir(baseline.dir, baseline.version, baseExp).ok) return tamper('baseline_tampered');
  try {
    fs.rmSync(verifyRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(candidateBin, { recursive: true });
  try {
    copyDirPlain(candidate.dir, candidateCopy);
  } catch {
    return tamper('candidate_tampered');
  }
  if (!checkDir(candidateCopy, candidate.version, candExp).ok) return tamper('candidate_tampered');
  writeShim(path.join(candidateBin, tool), candidateCopy, tool, 'candidate', installRoot, nodePath, candExp);
  let baselineShimHash = null;
  if (baseline) {
    fs.mkdirSync(baselineBin, { recursive: true });
    writeShim(path.join(baselineBin, tool), baseline.dir, tool, 'candidate-baseline', installRoot, nodePath, baseExp);
    baselineShimHash = hashDirFiles(baselineBin);
  }
  const wallStart = Date.now();
  const remaining = () => limits.maxVerificationWallMs - (Date.now() - wallStart);

  const runOne = async (version, binDir) => {
    const env = sanitizedSuiteEnv({
      oracle,
      verifyBin: binDir,
      tmpDir,
      toolName: tool,
      version,
      ws,
      verificationId,
      bashPath,
      installRoot,
      mainConfig,
    });
    const rem = remaining();
    if (rem <= 0) {
      return parseOracleOutput({ stdout: '', exitCode: null, durationMs: 0, timedOut: true, overflow: false, spawnError: null, maxOracleTasks: limits.maxOracleTasks, requireNegatives: criteria.requireNegatives });
    }
    const timeoutMs = Math.min(oracle.timeoutMs, rem);
    const raw = await runSuiteOnce({ oracle, env, timeoutMs });
    return parseOracleOutput({
      stdout: raw.stdout,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      timedOut: raw.timedOut,
      overflow: raw.overflow,
      spawnError: raw.spawnError,
      maxOracleTasks: limits.maxOracleTasks,
      requireNegatives: criteria.requireNegatives,
    });
  };

  const candidateRaw = await runOne(candidate.version, candidateBin);
  await cleanupVerifyToolProcesses(verifyRoot, bashPath);
  // 候选结束后：复验候选原件/副本、基线原件、基线 shim、oracle 文件；再为基线重建隔离副本与 shim。
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  if (!checkDir(candidate.dir, candidate.version, candExp).ok || !checkDir(candidateCopy, candidate.version, candExp).ok) return tamper('candidate_tampered');
  if (baseline) {
    if (!checkDir(baseline.dir, baseline.version, baseExp).ok) return tamper('baseline_tampered');
    if (baselineShimHash === null || hashDirFiles(baselineBin) !== baselineShimHash) return tamper('baseline_shim_tampered');
    try {
      fs.rmSync(baselineCopy, { recursive: true, force: true });
      copyDirPlain(baseline.dir, baselineCopy);
    } catch {
      return tamper('baseline_tampered');
    }
    if (!checkDir(baselineCopy, baseline.version, baseExp).ok) return tamper('baseline_tampered');
    writeShim(path.join(baselineBin, tool), baselineCopy, tool, 'candidate-baseline', installRoot, nodePath, baseExp);
  }
  let baselineRaw = null;
  if (baseline) baselineRaw = await runOne(baseline.version, baselineBin);
  await cleanupVerifyToolProcesses(verifyRoot, bashPath);
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  if (!checkDir(candidate.dir, candidate.version, candExp).ok || !checkDir(candidateCopy, candidate.version, candExp).ok) return tamper('candidate_tampered');
  if (baseline && (!checkDir(baseline.dir, baseline.version, baseExp).ok || !checkDir(baselineCopy, baseline.version, baseExp).ok)) return tamper('baseline_tampered');

  const aggregate = computeAggregate({ candidateRaw, baselineRaw, criteria });
  const runData = {
    verificationId,
    changeId: null, // 调用方填
    intentId: null,
    requestId: null,
    tool,
    mode: 'oracle',
    candidate: { version: candidate.version, manifestSha256: candidate.manifestSha256, filesSha256: candidate.filesSha256 },
    baseline: baseline ? { version: baseline.version, manifestSha256: baseline.manifestSha256 } : null,
    suite: { suiteId: oracle.suiteId, suiteSha256: oracle.suiteSha256 },
    candidateResult: publicResult(candidateRaw),
    baselineResult: baselineRaw ? publicResult(baselineRaw) : null,
    aggregate,
    durationMs: Date.now() - wallStart,
  };
  return { candidateRaw, baselineRaw, runData };
}

/**
 * 执行 prompt oracle 套件：候选/基线通过环境变量交给套件，协议/聚合/判据与工具 oracle 相同。
 * 额外注入 RSI_PROMPT_SECTION / RSI_PROMPT_CANDIDATE / RSI_PROMPT_BASELINE；无基线时给空文件。
 */
export async function executePromptOracleSuites({
  ws,
  dataDir,
  verificationId,
  section,
  candidate, // {path, sha256, bytes}
  baseline, // {changeId, path, sha256} | null
  oracle,
  criteria,
  limits,
  nodePath = process.execPath,
  installRoot,
  bashPath = 'bash',
  mainConfig = null,
  expectedCandidateSha = null,
}) {
  void nodePath;
  const verifyRoot = path.join(path.resolve(dataDir), 'tmp', 'verify', verificationId);
  const tmpDir = path.join(verifyRoot, 'tmp');
  const tamper = (reason) => ({ tampered: true, reason });
  const readCand = () => {
    try {
      const st = fs.lstatSync(candidate.path);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const buf = fs.readFileSync(candidate.path);
      if (sha256Tag(buf) !== candidate.sha256) return null;
      if (expectedCandidateSha && candidate.sha256 !== expectedCandidateSha) return null;
      return buf;
    } catch {
      return null;
    }
  };
  const checkBaseline = () => {
    if (!baseline) return true;
    try {
      const st = fs.lstatSync(baseline.path);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      return sha256Tag(fs.readFileSync(baseline.path)) === baseline.sha256;
    } catch {
      return false;
    }
  };
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  if (!readCand()) return tamper('candidate_tampered');
  if (baseline && !checkBaseline()) return tamper('baseline_tampered');
  try {
    fs.rmSync(verifyRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(path.join(verifyRoot, 'bin-candidate'), { recursive: true });
  let baselinePath = baseline?.path ?? null;
  if (!baselinePath) {
    baselinePath = path.join(verifyRoot, 'baseline-empty.md');
    fs.writeFileSync(baselinePath, '', 'utf8');
  }
  const wallStart = Date.now();
  const remaining = () => limits.maxVerificationWallMs - (Date.now() - wallStart);
  const runOne = async (label) => {
    const bin = path.join(verifyRoot, label === 'candidate' ? 'bin-candidate' : 'bin-baseline');
    fs.mkdirSync(bin, { recursive: true });
    const env = sanitizedSuiteEnv({
      oracle,
      verifyBin: bin,
      tmpDir,
      toolName: '',
      version: '',
      ws,
      verificationId,
      bashPath,
      installRoot,
      mainConfig,
      extraEnv: {
        RSI_PROMPT_SECTION: section,
        RSI_PROMPT_CANDIDATE: candidate.path,
        RSI_PROMPT_BASELINE: baselinePath,
      },
    });
    const rem = remaining();
    if (rem <= 0) {
      return parseOracleOutput({ stdout: '', exitCode: null, durationMs: 0, timedOut: true, overflow: false, spawnError: null, maxOracleTasks: limits.maxOracleTasks, requireNegatives: criteria.requireNegatives });
    }
    const raw = await runSuiteOnce({ oracle, env, timeoutMs: Math.min(oracle.timeoutMs, rem) });
    return parseOracleOutput({
      stdout: raw.stdout,
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
      timedOut: raw.timedOut,
      overflow: raw.overflow,
      spawnError: raw.spawnError,
      maxOracleTasks: limits.maxOracleTasks,
      requireNegatives: criteria.requireNegatives,
    });
  };
  const candidateRaw = await runOne('candidate');
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  if (!readCand()) return tamper('candidate_tampered');
  if (baseline && !checkBaseline()) return tamper('baseline_tampered');
  let baselineRaw = null;
  if (baseline) {
    baselineRaw = await runOne('baseline');
    if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
    if (!readCand()) return tamper('candidate_tampered');
    if (!checkBaseline()) return tamper('baseline_tampered');
  }
  const aggregate = computeAggregate({ candidateRaw, baselineRaw, criteria });
  const runData = {
    verificationId,
    changeId: null,
    intentId: null,
    requestId: null,
    tool: null,
    target: { kind: 'prompt', name: section },
    mode: 'oracle',
    candidate: { version: null, sha256: candidate.sha256, bytes: candidate.bytes },
    baseline: baseline ? { version: null, changeId: baseline.changeId ?? null, sha256: baseline.sha256 } : null,
    prompt: {
      section,
      candidate: { sha256: candidate.sha256, bytes: candidate.bytes },
      baseline: baseline ? { changeId: baseline.changeId ?? null, sha256: baseline.sha256 } : null,
    },
    suite: { suiteId: oracle.suiteId, suiteSha256: oracle.suiteSha256 },
    candidateResult: publicResult(candidateRaw),
    baselineResult: baselineRaw ? publicResult(baselineRaw) : null,
    aggregate,
    durationMs: Date.now() - wallStart,
  };
  return { candidateRaw, baselineRaw, runData };
}

/** 按 7.3 第 4/5 步计算聚合。 */
export function computeAggregate({ candidateRaw, baselineRaw, criteria }) {
  const agg = {
    valid: false,
    passRate: null,
    baselinePassRate: null,
    taskRegressions: 0,
    negativeOk: false,
    reason: null,
  };
  if (!candidateRaw.valid) {
    agg.reason = candidateRaw.reason ?? 'oracle_invalid';
    return agg;
  }
  if (baselineRaw && !baselineRaw.valid) {
    agg.reason = baselineRaw.reason ?? 'oracle_invalid';
    return agg;
  }
  agg.valid = true;
  const candRate = candidateRaw.total > 0 ? candidateRaw.passed / candidateRaw.total : 0;
  agg.passRate = candRate;
  const negativeOkRaw = criteria.negativeMustFail === false
    ? (!criteria.requireNegatives || candidateRaw.negativeTotal > 0)
    : candidateRaw.negativeFailed === candidateRaw.negativeTotal && (!criteria.requireNegatives || candidateRaw.negativeTotal > 0);
  agg.negativeOk = negativeOkRaw;
  let taskSetMismatch = false;
  let taskRegressions = 0;
  if (baselineRaw) {
    const baseRate = baselineRaw.total > 0 ? baselineRaw.passed / baselineRaw.total : 0;
    agg.baselinePassRate = baseRate;
    const candById = new Map(candidateRaw.tasks.map((t) => [t.id, t.ok]));
    const baseById = new Map(baselineRaw.tasks.map((t) => [t.id, t.ok]));
    if (candById.size !== baseById.size) taskSetMismatch = true;
    else {
      for (const id of baseById.keys()) {
        if (!candById.has(id)) {
          taskSetMismatch = true;
          break;
        }
      }
    }
    if (!taskSetMismatch && criteria.perTaskNoRegression) {
      for (const t of baselineRaw.tasks) {
        if (t.ok && candById.get(t.id) !== true) taskRegressions += 1;
      }
    }
    agg.taskRegressions = taskRegressions;
  }
  if (taskSetMismatch) {
    agg.valid = false;
    agg.reason = 'task_set_mismatch';
    return agg;
  }
  if (!baselineRaw && criteria.requireBaseline) {
    agg.valid = false;
    agg.reason = 'baseline_missing';
    return agg;
  }
  if (!negativeOkRaw) {
    agg.valid = false;
    agg.reason = candidateRaw.negativeFailed === candidateRaw.negativeTotal ? 'negative_missing' : 'negative_failed';
    return agg;
  }
  if (candRate < criteria.minPassRate) {
    agg.valid = false;
    agg.reason = 'pass_rate_below_min';
    return agg;
  }
  if (baselineRaw) {
    if (criteria.noRegression && candRate < agg.baselinePassRate) {
      agg.valid = false;
      agg.reason = 'regression';
      return agg;
    }
    if (criteria.perTaskNoRegression && taskRegressions > 0) {
      agg.valid = false;
      agg.reason = 'task_regression';
      return agg;
    }
  }
  agg.reason = null;
  return agg;
}

/** 把 runData 补齐 id 字段并按契约顺序重建（固定字段）。 */
export function finalizeRunData(runData, { verificationId, changeId, intentId, requestId }) {
  return {
    verificationId,
    changeId,
    intentId,
    requestId,
    tool: runData.tool,
    ...(runData.target ? { target: runData.target } : {}),
    ...(runData.prompt ? { prompt: runData.prompt } : {}),
    mode: 'oracle',
    candidate: runData.candidate,
    baseline: runData.baseline,
    suite: runData.suite,
    candidateResult: runData.candidateResult,
    baselineResult: runData.baselineResult,
    aggregate: runData.aggregate,
    durationMs: runData.durationMs,
  };
}

export function verdictFromRun(runData) {
  const ok = Boolean(runData?.aggregate?.valid);
  return { verdict: ok ? 'met' : 'violated', matched: ok, reason: ok ? null : runData?.aggregate?.reason ?? 'oracle_invalid' };
}

export function sha256OfBuffer(buf) {
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

/**
 * 执行 UI 插件 oracle 套件（M1e §3.3）：内核把候选/基线 entry 通过环境变量交给套件，
 * 套件按固定尺寸/--now/--after-seq 运行 entry --snapshot 并比较 golden/基线摘要。
 * 协议与 M1a 相同（RSI_ORACLE_RESULT），聚合判据复用 computeAggregate。
 */
export async function executeUiOracleSuites({
  ws,
  dataDir,
  verificationId,
  name,
  candidate, // {version, manifestSha256, filesSha256, dir}
  baseline, // {version, manifestSha256, filesSha256, dir, layer} | null
  oracle,
  criteria,
  limits,
  nodePath = process.execPath,
  installRoot,
  bashPath = 'bash',
  mainConfig = null,
  expectedCandManifest = null,
  expectedCandFiles = null,
  expectedBaselineManifest = null,
  expectedBaselineFiles = null,
}) {
  const verifyRoot = path.join(path.resolve(dataDir), 'tmp', 'verify', verificationId);
  const tmpDir = path.join(verifyRoot, 'tmp');
  const candidateCopy = path.join(verifyRoot, 'candidate-src', candidate.version);
  const baselineCopy = path.join(verifyRoot, 'baseline-src', baseline ? baseline.version : 'none');
  const tamper = (reason) => ({ tampered: true, reason });
  const checkDir = (dir, version, expManifest, expFiles) => {
    const r = verifyUiVersionDir({ dir, name, version, env: process.env });
    if (!r.ok) return { ok: false, errors: r.errors };
    if (expManifest && r.integrity.manifestSha256 !== expManifest) return { ok: false, errors: ['manifestSha256 与期望不一致'], reason: 'integrity' };
    if (expFiles && r.integrity.filesSha256 !== expFiles) return { ok: false, errors: ['filesSha256 与期望不一致'], reason: 'integrity' };
    return { ok: true, manifest: r.manifest, entry: r.entry, entryRel: r.entryRel, integrity: r.integrity };
  };
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  const candBefore = checkDir(candidate.dir, candidate.version, expectedCandManifest ?? candidate.manifestSha256, expectedCandFiles ?? candidate.filesSha256);
  if (!candBefore.ok) return tamper('candidate_tampered');
  if (baseline) {
    const baseBefore = checkDir(baseline.dir, baseline.version, expectedBaselineManifest ?? baseline.manifestSha256, expectedBaselineFiles ?? baseline.filesSha256);
    if (!baseBefore.ok) return tamper('baseline_tampered');
  }
  try {
    fs.rmSync(verifyRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    copyDirPlain(candidate.dir, candidateCopy);
  } catch {
    return tamper('candidate_tampered');
  }
  if (!checkDir(candidateCopy, candidate.version, expectedCandManifest ?? candidate.manifestSha256, expectedCandFiles ?? candidate.filesSha256).ok) return tamper('candidate_tampered');
  let baseCopyCheck = null;
  if (baseline) {
    try {
      copyDirPlain(baseline.dir, baselineCopy);
    } catch {
      return tamper('baseline_tampered');
    }
    baseCopyCheck = checkDir(baselineCopy, baseline.version, expectedBaselineManifest ?? baseline.manifestSha256, expectedBaselineFiles ?? baseline.filesSha256);
    if (!baseCopyCheck.ok) return tamper('baseline_tampered');
  }
  const candidateEntry = path.join(candidateCopy, ...String(candBefore.entryRel).split('/'));
  const baselineEntry = baseline && baseCopyCheck ? path.join(baselineCopy, ...String(baseCopyCheck.entryRel).split('/')) : '';
  const env = sanitizedSuiteEnv({
    oracle,
    verifyBin: path.join(verifyRoot, 'bin'),
    tmpDir,
    toolName: name,
    version: candidate.version,
    ws,
    verificationId,
    bashPath,
    installRoot,
    mainConfig,
    extraEnv: {
      RSI_UI_CANDIDATE_ENTRY: candidateEntry,
      RSI_UI_BASELINE_ENTRY: baselineEntry,
      RSI_UI_NAME: name,
      RSI_UI_VERSION: candidate.version,
    },
  });
  const wallStart = Date.now();
  const timeoutMs = Math.max(1, Math.min(oracle.timeoutMs, limits.maxVerificationWallMs));
  const raw = await runSuiteOnce({ oracle, env, timeoutMs });
  try {
    await cleanupVerifyToolProcesses(verifyRoot, bashPath);
  } catch {
    /* ignore */
  }
  if (!oracleFilesIntact(oracle)) return tamper('oracle_hash_changed');
  if (!checkDir(candidate.dir, candidate.version, expectedCandManifest ?? candidate.manifestSha256, expectedCandFiles ?? candidate.filesSha256).ok) return tamper('candidate_tampered');
  if (!checkDir(candidateCopy, candidate.version, expectedCandManifest ?? candidate.manifestSha256, expectedCandFiles ?? candidate.filesSha256).ok) return tamper('candidate_tampered');
  if (baseline) {
    if (!checkDir(baseline.dir, baseline.version, expectedBaselineManifest ?? baseline.manifestSha256, expectedBaselineFiles ?? baseline.filesSha256).ok) return tamper('baseline_tampered');
    if (!baseCopyCheck.ok) return tamper('baseline_tampered');
  }
  const candidateRaw = parseOracleOutput({
    stdout: raw.stdout,
    exitCode: raw.exitCode,
    durationMs: raw.durationMs,
    timedOut: raw.timedOut,
    overflow: raw.overflow,
    spawnError: raw.spawnError,
    maxOracleTasks: limits.maxOracleTasks,
    requireNegatives: criteria.requireNegatives,
  });
  const aggregate = computeAggregate({ candidateRaw, baselineRaw: null, criteria });
  const runData = {
    verificationId,
    changeId: null,
    intentId: null,
    requestId: null,
    tool: name,
    target: { kind: 'ui', name },
    mode: 'oracle',
    candidate: { version: candidate.version, manifestSha256: candidate.manifestSha256, filesSha256: candidate.filesSha256 },
    baseline: baseline ? { version: baseline.version, manifestSha256: baseline.manifestSha256, filesSha256: baseline.filesSha256, layer: baseline.layer ?? null } : null,
    suite: { suiteId: oracle.suiteId, suiteSha256: oracle.suiteSha256 },
    candidateResult: publicResult(candidateRaw),
    baselineResult: null,
    aggregate,
    durationMs: Date.now() - wallStart,
  };
  return { candidateRaw, baselineRaw: null, runData };
}
