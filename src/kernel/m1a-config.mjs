// M1a 配置：人类侧 eval 阈值与 oracle 注册表（docs/m1a-contract.md §7.1）。
// 配置默认全部内置；未知键一律拒绝。agent 不能修改配置。
import fs from 'node:fs';
import path from 'node:path';

export const M1A_CONFIG_SCHEMA = 'rsi.m1a.config/1';

export const DEFAULT_EVAL = Object.freeze({
  maxCandidatesPerIntent: 2,
  maxVerificationsPerIntent: 3,
  maxVerificationsPerRun: 10,
  maxOracleTasks: 50,
  maxVerificationWallMs: 600000,
  minPassRate: 1.0,
  noRegression: true,
  perTaskNoRegression: true,
  negativeMustFail: true,
  requireNegatives: true,
  requireBaseline: false,
  trialStableUses: 3,
  maxTrialUses: 30,
  maxTrialRuns: 3,
  quarantineAfterFailures: 3,
  maxFileEvidence: 16,
  maxFileEvidenceBytes: 16777216,
  oracles: Object.freeze([]),
});

const EVAL_KEYS = new Set(Object.keys(DEFAULT_EVAL));
const ORACLE_KEYS = new Set(['suiteId', 'kind', 'argv', 'cwd', 'files', 'timeoutMs']);
const INT_LIMITS = {
  maxCandidatesPerIntent: 1,
  maxVerificationsPerIntent: 1,
  maxVerificationsPerRun: 1,
  maxOracleTasks: 1,
  trialStableUses: 1,
  maxTrialUses: 1,
  maxTrialRuns: 1,
  quarantineAfterFailures: 1,
  maxFileEvidence: 1,
};
const POS_NUMBERS = { maxVerificationWallMs: 1, maxFileEvidenceBytes: 1 };

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function assertClosed(obj, allowed, label) {
  if (!isPlainObject(obj)) throw new Error(`${label} 必须是对象`);
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw new Error(`${label} 含未知字段：${k}`);
  }
}

/**
 * 校验并规范化单条 oracle（配置 eval.oracles[i] 与 verification.plan 请求 payload.oracle 共用）。
 * 返回 {suiteId, kind, argv, cwd, files, timeoutMs}（全部为副本）。
 */
export function normalizeOracleSpec(raw, label = 'oracle') {
  if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象`);
  for (const k of Object.keys(raw)) {
    if (!ORACLE_KEYS.has(k)) throw new Error(`${label} 含未知字段：${k}`);
  }
  if (typeof raw.suiteId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.suiteId)) {
    throw new Error(`${label}.suiteId 不合法`);
  }
  let kind = 'tool';
  if (raw.kind !== undefined) {
    if (raw.kind !== 'tool' && raw.kind !== 'prompt' && raw.kind !== 'ui') throw new Error(`${label}.kind 必须是 tool|prompt|ui`);
    kind = raw.kind;
  }
  if (!Array.isArray(raw.argv) || raw.argv.length === 0 || raw.argv.some((a) => typeof a !== 'string' || a.length === 0)) {
    throw new Error(`${label}.argv 必须是非空字符串数组`);
  }
  if (typeof raw.cwd !== 'string' || raw.cwd.trim() === '') throw new Error(`${label}.cwd 必须是非空字符串`);
  if (!Array.isArray(raw.files) || raw.files.length === 0 || raw.files.some((f) => typeof f !== 'string' || f.trim() === '')) {
    throw new Error(`${label}.files 必须是非空字符串数组`);
  }
  let timeoutMs = 120000;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 100) {
      throw new Error(`${label}.timeoutMs 必须是不小于 100 的整数`);
    }
    timeoutMs = raw.timeoutMs;
  }
  return {
    suiteId: raw.suiteId,
    kind,
    argv: [...raw.argv],
    cwd: raw.cwd,
    files: [...raw.files],
    timeoutMs,
  };
}

export const DEFAULT_M1A_CONFIG = Object.freeze({
  schema: M1A_CONFIG_SCHEMA,
  eval: DEFAULT_EVAL,
});

/**
 * 校验并补全 M1a 配置。返回 {schema, eval:{...,oracles:[规范化副本]}}。
 * @param {object|undefined} raw
 * @param {{allowEmpty?:boolean, partial?:boolean}} opts partial 供测试/内部使用：只在缺失时补默认
 */
export function normalizeM1aConfig(raw, { partial = false } = {}) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new Error('m1a 配置必须是对象');
  const allowedTop = new Set(['schema', 'eval']);
  for (const k of Object.keys(raw)) {
    if (!allowedTop.has(k)) throw new Error(`m1a 配置含未知顶层字段：${k}`);
  }
  if (raw.schema !== undefined && raw.schema !== M1A_CONFIG_SCHEMA) {
    throw new Error(`m1a 配置 schema 必须是 ${M1A_CONFIG_SCHEMA}`);
  }
  const rawEval = raw.eval === undefined ? {} : raw.eval;
  if (!isPlainObject(rawEval)) throw new Error('m1a 配置 eval 必须是对象');
  for (const k of Object.keys(rawEval)) {
    if (!EVAL_KEYS.has(k)) throw new Error(`m1a 配置 eval 含未知字段：${k}`);
  }
  const out = {};
  for (const [key, def] of Object.entries(DEFAULT_EVAL)) {
    if (key === 'oracles') continue;
    const v = hasOwn(rawEval, key) ? rawEval[key] : def;
    if (INT_LIMITS[key] !== undefined) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < INT_LIMITS[key]) {
        throw new Error(`m1a 配置 eval.${key} 必须是不小于 ${INT_LIMITS[key]} 的整数`);
      }
      out[key] = v;
    } else if (POS_NUMBERS[key] !== undefined) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < POS_NUMBERS[key]) {
        throw new Error(`m1a 配置 eval.${key} 必须是有限非负数`);
      }
      out[key] = v;
    } else if (typeof def === 'boolean') {
      if (typeof v !== 'boolean') throw new Error(`m1a 配置 eval.${key} 必须是布尔值`);
      out[key] = v;
    } else if (typeof def === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
        throw new Error(`m1a 配置 eval.${key} 必须是 0..1 之间的数`);
      }
      out[key] = v;
    } else {
      out[key] = v;
    }
  }
  // minPassRate 上限 1；allowEmpty 参数保留以兼容未来。
  void partial;

  const rawOracles = hasOwn(rawEval, 'oracles') ? rawEval.oracles : [];
  if (!Array.isArray(rawOracles)) throw new Error('m1a 配置 eval.oracles 必须是数组');
  const seen = new Set();
  const oracles = [];
  for (let i = 0; i < rawOracles.length; i += 1) {
    const o = rawOracles[i];
    const label = `m1a 配置 eval.oracles[${i}]`;
    const normalized = normalizeOracleSpec(o, label);
    if (seen.has(normalized.suiteId)) throw new Error(`m1a 配置 oracles[].suiteId 重复：${normalized.suiteId}`);
    seen.add(normalized.suiteId);
    oracles.push(normalized);
  }
  out.oracles = oracles;
  return { schema: M1A_CONFIG_SCHEMA, eval: out };
}

/**
 * 读取 agent 侧 --oracle-config 文件（允许位于工作区内）。支持三种形态：
 *   完整 m1a 配置 {eval:{oracles:[...]}}（或 {oracles:[...]}）、oracles 数组、单条 oracle。
 * 返回规范化后的 oracle 数组（重复 suiteId 拒绝）。
 */
export function readOracleRequestConfigFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`oracle 配置读取/解析失败（${file}）：${err.message}`);
  }
  let list;
  if (Array.isArray(raw)) {
    list = raw.map((o, i) => normalizeOracleSpec(o, `oracle 配置[${i}]`));
  } else if (isPlainObject(raw) && (hasOwn(raw, 'eval') || hasOwn(raw, 'schema'))) {
    list = normalizeM1aConfig(raw).eval.oracles;
  } else if (isPlainObject(raw) && hasOwn(raw, 'oracles')) {
    if (!Array.isArray(raw.oracles)) throw new Error('oracle 配置 oracles 必须是数组');
    for (const k of Object.keys(raw)) if (k !== 'oracles') throw new Error(`oracle 配置含未知字段：${k}`);
    list = raw.oracles.map((o, i) => normalizeOracleSpec(o, `oracle 配置 oracles[${i}]`));
  } else {
    list = [normalizeOracleSpec(raw, 'oracle 配置')];
  }
  const seen = new Set();
  for (const o of list) {
    if (seen.has(o.suiteId)) throw new Error(`oracle 配置 suiteId 重复：${o.suiteId}`);
    seen.add(o.suiteId);
  }
  return list;
}

/** 计划里冻结的 criteria/limits 副本。 */
export function criteriaFromConfig(m1aConfig) {
  const e = m1aConfig.eval;
  return {
    minPassRate: e.minPassRate,
    noRegression: e.noRegression,
    perTaskNoRegression: e.perTaskNoRegression,
    negativeMustFail: e.negativeMustFail,
    requireNegatives: e.requireNegatives,
    requireBaseline: e.requireBaseline,
  };
}

export function limitsFromConfig(m1aConfig) {
  const e = m1aConfig.eval;
  return {
    maxCandidatesPerIntent: e.maxCandidatesPerIntent,
    maxVerificationsPerIntent: e.maxVerificationsPerIntent,
    maxVerificationsPerRun: e.maxVerificationsPerRun,
    maxOracleTasks: e.maxOracleTasks,
    maxVerificationWallMs: e.maxVerificationWallMs,
    trialStableUses: e.trialStableUses,
    maxTrialUses: e.maxTrialUses,
    maxTrialRuns: e.maxTrialRuns,
  };
}

/** 判断 target 是否位于 workspace 内（用于拒绝工作区内配置）。 */
export function isInsideWorkspace(workspace, file) {
  const ws = path.resolve(workspace);
  const abs = path.resolve(file);
  const rel = path.relative(ws, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 加载 M1a 配置（CLI 用）：--m1a-config 路径 → RSI_M1A_CONFIG → <install>/config/rsi.config.json → 默认。
 * 返回 {config, source}。文件不存在/不是对象/校验失败抛错。
 */
export function loadM1aConfig({ file, env = process.env, installRoot, workspace } = {}) {
  const explicit = file ?? env.RSI_M1A_CONFIG ?? null;
  let chosen = null;
  let source = 'default';
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    chosen = path.resolve(process.cwd(), explicit);
    source = file ? 'flag' : 'env';
  } else if (installRoot) {
    const fallback = path.join(installRoot, 'config', 'rsi.config.json');
    if (fs.existsSync(fallback)) {
      chosen = fallback;
      source = 'install';
    }
  }
  if (!chosen) return { config: normalizeM1aConfig({}), source };
  if (workspace && isInsideWorkspace(workspace, chosen)) {
    throw new Error(`m1a 配置不得位于工作区内：${chosen}`);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(chosen, 'utf8'));
  } catch (err) {
    throw new Error(`m1a 配置读取/解析失败（${chosen}）：${err.message}`);
  }
  return { config: normalizeM1aConfig(raw), source, file: chosen };
}

/** 从磁盘读取配置对象并校验（测试/内部用）。 */
export function readM1aConfigFile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return normalizeM1aConfig(raw);
}
