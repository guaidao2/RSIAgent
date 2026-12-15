// 共享配置层（M1e）：唯一 schema / 合并 / 校验 / 密钥 / 落盘实现。
// 契约：docs/m1e-contract.md §2。loop.mjs 只 import/re-export 这里的 DEFAULT_CONFIG/normalizeConfig；
// 文件加载器（loadConfigLayers/readConfigFile/validateConfigObject/applyConfigPatch）是严格入口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { canonicalize, sha256Tag } from './ledger.mjs';
import { DEFAULT_RETRY_CONFIG } from './retry.mjs';
import { DEFAULT_CIVILIZATION, normalizeCivilization } from './civilization.mjs';
import { normalizePromotionConfig } from './promotion.mjs';
import { normalizeM1aConfig } from './m1a-config.mjs';
import { getCapabilities } from '../providers/capabilities.mjs';

const requireCjs = createRequire(import.meta.url);

export const CONFIG_SCHEMA = 'rsi.config/1';
/** 非枚举元数据键：loadConfigLayers 把 secret/m1a/sources/files 挂在 config 上（不进快照/JSON）。 */
export const CONFIG_LOAD_META = Symbol.for('rsiagent.configLoadMeta');

/** 顶层字段并集（固定，不允许静默扩展；新增段必须先在这里注册校验器）。 */
export const CONFIG_TOP_UNION = Object.freeze([
  'model',
  'budget',
  'bash',
  'eval',
  'compaction',
  'rsiHome',
  'modes',
  'civilization',
  'promotion',
  'fork',
  'image',
  'ui',
  'm1a',
]);

export const DEFAULT_IMAGE_CONFIG = Object.freeze({
  maxOriginalBytes: 20971520,
  maxPixels: 40000000,
  maxLongEdge: 2048,
  maxOutputBytes: 3145728,
});

export const DEFAULT_UI_CONFIG = Object.freeze({
  color: 'auto',
  refreshMs: 500,
  minWidth: 80,
  minHeight: 24,
  startTimeoutMs: 5000,
  heartbeatMs: 2000,
  hangMs: 10000,
  quarantineAfterFailures: 2,
  eventWindow: 500,
  actionWindow: 200,
});

export const DEFAULT_FORK_CONFIG = Object.freeze({
  root: null,
  maxDepth: 2,
  maxActiveChildrenPerParent: 2,
  maxChildrenPerParent: 4,
  maxTotalPerTree: 8,
  maxWorkspaceCopyBytes: 268435456,
  copyExclude: Object.freeze(['.rsi', '.tmp']),
  defaultBudget: Object.freeze({ mode: 'limited', maxTurns: 20, maxActions: 60, wallClockMs: 1800000 }),
  maxBudget: Object.freeze({ maxTurns: 200, maxActions: 500 }),
  maxWallClockMs: 86400000,
  recover: Object.freeze({ auto: true, maxAutoResumes: 1 }),
  allowUnlimited: true,
  heartbeatIntervalMs: 5000,
  heartbeatTimeoutMs: 120000,
  killGraceMs: 3000,
  resultSummaryBytes: 2048,
  merge: Object.freeze({ allowedKinds: Object.freeze(['tool', 'experience', 'mode']), requireStable: true, reverifyInParent: true, archiveOnReject: true }),
  allowGlobalPromotion: false,
});

export const DEFAULT_CONFIG = Object.freeze({
  model: Object.freeze({
    provider: 'openai-compatible',
    model: '',
    baseUrl: '',
    apiKeyEnv: 'RSI_MODEL_KEY',
    maxOutputTokens: 64_000,
    contextWindow: 1_000_000,
    maxTokens: null,
    stream: true,
    streamFallback: false,
    connectTimeoutMs: 30000,
    idleTimeoutMs: 60000,
    totalTimeoutMs: 0,
    maxStreamBytes: 16 * 1024 * 1024,
    streamIncludeUsage: true,
    retry: Object.freeze({ ...DEFAULT_RETRY_CONFIG }),
    fallback: Object.freeze({ enabled: false, sticky: true, profiles: Object.freeze([]) }),
    anthropicVersion: '2023-06-01',
    vision: false,
    reasoning: false,
  }),
  budget: Object.freeze({ mode: 'limited', maxTurns: 40, maxActions: 100, wallClockMs: 7200000, maxTokens: null }),
  bash: Object.freeze({
    path: null,
    envAllowlist: Object.freeze([]),
    timeoutMs: 120000,
    maxTimeoutMs: 600000,
    maxStreamBytes: 64 * 1024 * 1024,
    killGraceMs: 500,
  }),
  eval: Object.freeze({
    maxScanBytes: 8 * 1024 * 1024,
    regexTimeoutMs: 1500,
  }),
  compaction: Object.freeze({
    enabled: true,
    thresholdRatio: 0.7,
    reserveTokens: 1024,
    keepRecentActions: 6,
    minPrefixActions: 1,
    maxPerRun: 4,
    maxDeterministicPerRun: 4,
    maxSummaryInputTokens: 6000,
    maxSummaryOutputTokens: 800,
    maxSummaryTokensPerRun: 20000,
    digestPerActionChars: 600,
    minSummaryChars: 80,
    maxSummaryChars: 8000,
    trimPreviewChars: 512,
    summaryModel: null,
    maxContextOverflowRetries: 2,
  }),
  rsiHome: null,
  modes: Object.freeze([]),
  civilization: DEFAULT_CIVILIZATION,
  promotion: Object.freeze({ auto: true, minRealUses: 3, minSessions: 2, maxAttempts: 3, lockWaitMs: 2000, lockLeaseMs: 10000, readWaitMs: 3000, scan: Object.freeze({ maxBytes: 4194304, maxFiles: 512 }) }),
  fork: DEFAULT_FORK_CONFIG,
  image: DEFAULT_IMAGE_CONFIG,
  ui: DEFAULT_UI_CONFIG,
});

// 内部 normalizeConfig 允许的顶层键（warnings 只出现在已标准化对象里，不是配置文件字段）。
const KNOWN_TOP = [...CONFIG_TOP_UNION, 'warnings'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function copyUsageExtras(raw, usage) {
  if (!isPlainObject(raw)) return usage;
  for (const key of ['cacheRead', 'cacheWrite', 'reasoning']) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) usage[key] = raw[key];
  }
  return usage;
}

function deepMerge(base, patch) {
  if (patch === undefined) return base;
  if (!isPlainObject(patch) || !isPlainObject(base)) return patch;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

/** 合并配置层（后者覆盖前者），并补齐内置默认；只保留已知顶层键。 */
export function mergeConfig(...layers) {
  let out = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  for (const layer of layers) {
    if (!isPlainObject(layer)) continue;
    const filtered = {};
    for (const k of KNOWN_TOP) if (layer[k] !== undefined) filtered[k] = layer[k];
    out = deepMerge(out, filtered);
  }
  return out;
}

export function assertInt(v, name, min = 1) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new Error(`配置 ${name} 必须是不小于 ${min} 的整数`);
  return v;
}

export function assertPos(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`配置 ${name} 必须是正数`);
  return v;
}

function assertWindow(v) {
  if (!Number.isInteger(v) || v < 4096) throw new Error('配置 model.contextWindow 必须是不小于 4096 的整数');
  return v;
}

function assertNonNegInt(v, name) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`配置 ${name} 必须是非负整数`);
  return v;
}

function assertHttpUrl(url, label) {
  if (typeof url !== 'string' || url.trim() === '') return;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error(`配置 ${label} 不是合法 URL：请使用 http:// 或 https:// 开头的完整地址`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`配置 ${label} 只支持 http/https URL（收到 ${parsed.protocol}）`);
  }
  if (parsed.username || parsed.password) throw new Error(`配置 ${label} 不得包含 userinfo（用户名/密码）`);
}
function assertNoUserinfo(url, label) {
  if (typeof url !== 'string' || url.trim() === '') return;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.username || parsed.password) throw new Error(`配置 ${label} 不得包含 userinfo（用户名/密码）`);
}

function normalizeCompaction(raw = {}) {
  if (!isPlainObject(raw)) throw new Error('配置 compaction 必须是对象');
  const ratio = raw.thresholdRatio;
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0.3 || ratio > 0.95) {
    throw new Error('配置 compaction.thresholdRatio 必须是 0.3–0.95 之间的数');
  }
  if (typeof raw.enabled !== 'boolean') throw new Error('配置 compaction.enabled 必须是布尔值');
  const summaryModel = raw.summaryModel;
  if (summaryModel !== null && summaryModel !== undefined && (typeof summaryModel !== 'string' || summaryModel.trim() === '')) {
    throw new Error('配置 compaction.summaryModel 必须是 null 或非空字符串');
  }
  const maxPerRun = assertInt(raw.maxPerRun, 'compaction.maxPerRun');
  const maxDeterministicPerRun = assertInt(raw.maxDeterministicPerRun, 'compaction.maxDeterministicPerRun');
  if (maxPerRun + maxDeterministicPerRun > 8) {
    throw new Error('配置 compaction.maxPerRun + maxDeterministicPerRun 合计不能超过 8（压缩链深度上限）');
  }
  const maxContextOverflowRetries = raw.maxContextOverflowRetries === undefined ? 2 : raw.maxContextOverflowRetries;
  if (!Number.isInteger(maxContextOverflowRetries) || maxContextOverflowRetries < 0 || maxContextOverflowRetries > 3) {
    throw new Error('配置 compaction.maxContextOverflowRetries 必须是 0–3 的整数');
  }
  return {
    enabled: raw.enabled,
    thresholdRatio: ratio,
    reserveTokens: assertInt(raw.reserveTokens, 'compaction.reserveTokens'),
    keepRecentActions: assertInt(raw.keepRecentActions, 'compaction.keepRecentActions'),
    minPrefixActions: assertInt(raw.minPrefixActions, 'compaction.minPrefixActions'),
    maxPerRun,
    maxDeterministicPerRun,
    maxSummaryInputTokens: assertInt(raw.maxSummaryInputTokens, 'compaction.maxSummaryInputTokens'),
    maxSummaryOutputTokens: assertInt(raw.maxSummaryOutputTokens, 'compaction.maxSummaryOutputTokens'),
    maxSummaryTokensPerRun: assertInt(raw.maxSummaryTokensPerRun, 'compaction.maxSummaryTokensPerRun'),
    digestPerActionChars: assertInt(raw.digestPerActionChars, 'compaction.digestPerActionChars'),
    minSummaryChars: assertInt(raw.minSummaryChars, 'compaction.minSummaryChars'),
    maxSummaryChars: assertInt(raw.maxSummaryChars, 'compaction.maxSummaryChars'),
    trimPreviewChars: assertInt(raw.trimPreviewChars, 'compaction.trimPreviewChars'),
    summaryModel: typeof summaryModel === 'string' ? summaryModel : null,
    maxContextOverflowRetries,
  };
}

export const MODEL_EXPLICIT_KEYS = Symbol.for('rsiagent.modelExplicitKeys');
export const MODEL_EXPLICIT_SOURCES = Symbol.for('rsiagent.modelExplicitSources');

/**
 * 把 getCapabilities 的能力字段合并进模型配置：显式配置优先，否则用能力元数据推断。
 * 与 M0.6 行为完全一致（迁入 config.mjs）。
 */
export function resolveModelCapabilities(modelConfig = {}, explicitKeys = [], explicitSources = {}) {
  const explicit = explicitKeys instanceof Set ? explicitKeys : new Set(explicitKeys);
  const sourceMap = explicitSources && typeof explicitSources === 'object' ? explicitSources : {};
  const explicitSource = (key) => (typeof sourceMap[key] === 'string' && sourceMap[key] ? sourceMap[key] : 'config');
  const caps = getCapabilities(modelConfig.model, modelConfig.provider);
  const known = caps.capability !== 'unknown';
  const warnings = [];
  const source = {};

  let contextWindow;
  let effectiveContextWindow;
  if (explicit.has('contextWindow') && modelConfig.contextWindow !== undefined) {
    contextWindow = modelConfig.contextWindow;
    source.contextWindow = explicitSource('contextWindow');
    if (known) {
      if (contextWindow > caps.contextWindow) {
        effectiveContextWindow = caps.contextWindow;
        warnings.push({
          code: 'context_window_clamped',
          field: 'contextWindow',
          original: contextWindow,
          effective: caps.contextWindow,
          adjusted: true,
          message: `显式 contextWindow=${contextWindow} 超过已知模型能力 ${caps.contextWindow}；生效值夹取为 ${caps.contextWindow}`,
        });
      } else if (contextWindow < caps.contextWindow) {
        effectiveContextWindow = contextWindow;
        warnings.push({
          code: 'context_window_below_capability',
          field: 'contextWindow',
          message: `显式 contextWindow=${contextWindow} 小于已知模型能力 ${caps.contextWindow}；以显式值为准`,
        });
      } else {
        effectiveContextWindow = contextWindow;
      }
    } else {
      effectiveContextWindow = contextWindow;
    }
  } else {
    contextWindow = caps.contextWindow;
    effectiveContextWindow = caps.contextWindow;
    source.contextWindow = known ? 'capability' : 'default';
  }

  let maxOutputTokens;
  let effectiveMaxOutputTokens;
  if (explicit.has('maxOutputTokens') && modelConfig.maxOutputTokens !== undefined) {
    maxOutputTokens = modelConfig.maxOutputTokens;
    source.maxOutputTokens = explicitSource('maxOutputTokens');
    if (known && Number.isFinite(caps.maxTokens)) {
      if (maxOutputTokens > caps.maxTokens) {
        effectiveMaxOutputTokens = caps.maxTokens;
        warnings.push({
          code: 'max_output_tokens_clamped',
          field: 'maxOutputTokens',
          original: maxOutputTokens,
          effective: caps.maxTokens,
          adjusted: true,
          message: `显式 maxOutputTokens=${maxOutputTokens} 超过已知模型能力 ${caps.maxTokens}；生效值夹取为 ${caps.maxTokens}`,
        });
      } else if (maxOutputTokens < caps.maxTokens) {
        effectiveMaxOutputTokens = maxOutputTokens;
        warnings.push({
          code: 'max_output_tokens_below_capability',
          field: 'maxOutputTokens',
          message: `显式 maxOutputTokens=${maxOutputTokens} 小于已知模型能力 ${caps.maxTokens}；以显式值为准`,
        });
      } else {
        effectiveMaxOutputTokens = maxOutputTokens;
      }
    } else {
      effectiveMaxOutputTokens = maxOutputTokens;
    }
  } else if (known && Number.isFinite(caps.maxTokens)) {
    maxOutputTokens = caps.maxTokens;
    effectiveMaxOutputTokens = caps.maxTokens;
    source.maxOutputTokens = 'capability';
  } else {
    maxOutputTokens = modelConfig.maxOutputTokens;
    effectiveMaxOutputTokens = modelConfig.maxOutputTokens;
    source.maxOutputTokens = 'default';
  }

  let maxTokens;
  let effectiveMaxTokens;
  if (explicit.has('maxTokens')) {
    maxTokens = modelConfig.maxTokens;
    source.maxTokens = explicitSource('maxTokens');
    if (known && maxTokens !== null && Number.isFinite(caps.maxTokens)) {
      if (maxTokens > caps.maxTokens) {
        effectiveMaxTokens = caps.maxTokens;
        warnings.push({
          code: 'max_tokens_clamped',
          field: 'maxTokens',
          original: maxTokens,
          effective: caps.maxTokens,
          adjusted: true,
          message: `显式 maxTokens=${maxTokens} 超过已知模型能力 ${caps.maxTokens}；生效值夹取为 ${caps.maxTokens}`,
        });
      } else if (maxTokens < caps.maxTokens) {
        effectiveMaxTokens = maxTokens;
        warnings.push({
          code: 'max_tokens_below_capability',
          field: 'maxTokens',
          message: `显式 maxTokens=${maxTokens} 小于已知模型能力 ${caps.maxTokens}；以显式值为准`,
        });
      } else {
        effectiveMaxTokens = maxTokens;
      }
    } else {
      effectiveMaxTokens = maxTokens;
    }
  } else if (known && Number.isFinite(caps.maxTokens)) {
    maxTokens = caps.maxTokens;
    effectiveMaxTokens = maxTokens;
    source.maxTokens = 'capability';
  } else {
    maxTokens = null;
    effectiveMaxTokens = null;
    source.maxTokens = 'default';
  }

  const vision = explicit.has('vision') && typeof modelConfig.vision === 'boolean' ? modelConfig.vision : caps.vision;
  source.vision = explicit.has('vision') ? explicitSource('vision') : known ? 'capability' : 'default';
  const reasoning = explicit.has('reasoning') && typeof modelConfig.reasoning === 'boolean' ? modelConfig.reasoning : caps.reasoning;
  source.reasoning = explicit.has('reasoning') ? explicitSource('reasoning') : known ? 'capability' : 'default';

  if (!known) {
    warnings.unshift({
      code: 'capability_unknown',
      field: 'model',
      message: `模型能力未知：${modelConfig.provider}/${modelConfig.model}；未显式配置的字段使用内置默认 contextWindow=1000000、maxOutputTokens=64000`,
    });
  }

  return {
    ...modelConfig,
    contextWindow,
    maxOutputTokens,
    maxTokens,
    effectiveContextWindow,
    effectiveMaxOutputTokens,
    effectiveMaxTokens,
    vision,
    reasoning,
    capability: caps.capability,
    source,
    warnings,
  };
}

const RETRY_KEYS = new Set(Object.keys(DEFAULT_RETRY_CONFIG));

function normalizeRetryConfig(raw, warnings = []) {
  if (!isPlainObject(raw)) throw new Error('配置 model.retry 必须是对象');
  for (const k of Object.keys(raw)) {
    if (!RETRY_KEYS.has(k)) warnings.push({ code: 'unknown_config_key', field: `model.retry.${k}`, message: `未知配置键 model.retry.${k} 已忽略` });
  }
  const retry = {
    maxAttempts: raw.maxAttempts,
    maxTotalAttempts: raw.maxTotalAttempts,
    baseDelayMs: raw.baseDelayMs,
    maxDelayMs: raw.maxDelayMs,
    jitter: raw.jitter,
    respectRetryAfter: raw.respectRetryAfter,
    maxRetryAfterMs: raw.maxRetryAfterMs,
    totalWaitMs: raw.totalWaitMs,
    maxEmptyAttempts: raw.maxEmptyAttempts,
  };
  if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 0 || retry.maxAttempts > 10) {
    throw new Error('配置 model.retry.maxAttempts 必须是 0–10 的整数');
  }
  if (!Number.isInteger(retry.maxTotalAttempts) || retry.maxTotalAttempts < 1 || retry.maxTotalAttempts > 20) {
    throw new Error('配置 model.retry.maxTotalAttempts 必须是 1–20 的整数');
  }
  assertInt(retry.baseDelayMs, 'model.retry.baseDelayMs');
  assertInt(retry.maxDelayMs, 'model.retry.maxDelayMs');
  if (retry.maxDelayMs < retry.baseDelayMs) throw new Error('配置 model.retry.maxDelayMs 必须不小于 baseDelayMs');
  if (!['full', 'equal', 'none'].includes(retry.jitter)) throw new Error('配置 model.retry.jitter 必须是 full/equal/none');
  if (typeof retry.respectRetryAfter !== 'boolean') throw new Error('配置 model.retry.respectRetryAfter 必须是布尔值');
  assertInt(retry.maxRetryAfterMs, 'model.retry.maxRetryAfterMs');
  assertInt(retry.totalWaitMs, 'model.retry.totalWaitMs');
  if (!Number.isInteger(retry.maxEmptyAttempts) || retry.maxEmptyAttempts < 0 || retry.maxEmptyAttempts > retry.maxTotalAttempts) {
    throw new Error('配置 model.retry.maxEmptyAttempts 必须是 0..maxTotalAttempts 的整数');
  }
  return retry;
}

const PROFILE_ALLOWED_KEYS = new Set([
  'name',
  'provider',
  'baseUrl',
  'model',
  'apiKeyEnv',
  'contextWindow',
  'maxOutputTokens',
  'maxTokens',
  'vision',
  'reasoning',
  'anthropicVersion',
]);

function resolveFallbackProfile(rawProfile, index, primaryModel, primaryRaw, warnings) {
  const label = `model.fallback.profiles[${index}]`;
  if (!isPlainObject(rawProfile)) throw new Error(`配置 ${label} 必须是对象`);
  for (const k of Object.keys(rawProfile)) {
    if (!PROFILE_ALLOWED_KEYS.has(k)) warnings.push({ code: 'unknown_config_key', field: `${label}.${k}`, message: `未知配置键 ${label}.${k} 已忽略` });
  }
  if (typeof rawProfile.name !== 'string' || rawProfile.name.trim() === '') throw new Error(`配置 ${label}.name 必须是非空字符串`);
  const provider = rawProfile.provider ?? 'openai-compatible';
  if (!['openai-compatible', 'openai', 'anthropic'].includes(provider)) {
    throw new Error(`配置 ${label}.provider 不支持：${JSON.stringify(provider)}`);
  }
  if (typeof rawProfile.baseUrl !== 'string' || rawProfile.baseUrl.trim() === '') throw new Error(`配置 ${label}.baseUrl 必填`);
  if (typeof rawProfile.model !== 'string' || rawProfile.model.trim() === '') throw new Error(`配置 ${label}.model 必填`);
  assertHttpUrl(rawProfile.baseUrl, `${label}.baseUrl`);
  const apiKeyEnv = rawProfile.apiKeyEnv ?? primaryModel.apiKeyEnv;
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv.trim() === '') throw new Error(`配置 ${label}.apiKeyEnv 必须是非空字符串`);
  const explicitKeys = new Set(['provider', 'model']);
  const sources = { provider: 'config', model: 'config' };
  const base = {
    ...primaryModel,
    provider: provider === 'openai' ? 'openai-compatible' : provider,
    model: rawProfile.model,
    baseUrl: rawProfile.baseUrl,
    apiKeyEnv,
    contextWindow: rawProfile.contextWindow !== undefined ? rawProfile.contextWindow : 1_000_000,
    maxOutputTokens: rawProfile.maxOutputTokens !== undefined ? rawProfile.maxOutputTokens : 64_000,
    maxTokens: rawProfile.maxTokens !== undefined ? rawProfile.maxTokens : null,
    vision: rawProfile.vision !== undefined ? rawProfile.vision : false,
    reasoning: rawProfile.reasoning !== undefined ? rawProfile.reasoning : false,
    anthropicVersion: rawProfile.anthropicVersion ?? primaryModel.anthropicVersion,
    streamIncludeUsage: primaryModel.streamIncludeUsage,
  };
  if (rawProfile.contextWindow !== undefined) {
    base.contextWindow = assertWindow(rawProfile.contextWindow);
    explicitKeys.add('contextWindow');
    sources.contextWindow = 'config';
  }
  if (rawProfile.maxOutputTokens !== undefined) {
    base.maxOutputTokens = assertPos(rawProfile.maxOutputTokens, `${label}.maxOutputTokens`);
    explicitKeys.add('maxOutputTokens');
    sources.maxOutputTokens = 'config';
  }
  if (rawProfile.maxTokens !== undefined && rawProfile.maxTokens !== null) {
    base.maxTokens = assertPos(rawProfile.maxTokens, `${label}.maxTokens`);
    explicitKeys.add('maxTokens');
    sources.maxTokens = 'config';
  }
  if (rawProfile.vision !== undefined) {
    if (typeof rawProfile.vision !== 'boolean') throw new Error(`配置 ${label}.vision 必须是布尔值`);
    explicitKeys.add('vision');
    sources.vision = 'config';
  }
  if (rawProfile.reasoning !== undefined) {
    if (typeof rawProfile.reasoning !== 'boolean') throw new Error(`配置 ${label}.reasoning 必须是布尔值`);
    explicitKeys.add('reasoning');
    sources.reasoning = 'config';
  }
  void primaryRaw;
  const resolved = resolveModelCapabilities(base, explicitKeys, sources);
  return {
    name: rawProfile.name.trim(),
    provider: resolved.provider,
    baseUrl: resolved.baseUrl,
    model: resolved.model,
    apiKeyEnv: resolved.apiKeyEnv,
    anthropicVersion: resolved.anthropicVersion,
    contextWindow: resolved.contextWindow,
    effectiveContextWindow: resolved.effectiveContextWindow,
    maxOutputTokens: resolved.maxOutputTokens,
    effectiveMaxOutputTokens: resolved.effectiveMaxOutputTokens,
    maxTokens: resolved.maxTokens,
    effectiveMaxTokens: resolved.effectiveMaxTokens,
    vision: resolved.vision,
    reasoning: resolved.reasoning,
    capability: resolved.capability,
    source: resolved.source,
    warnings: resolved.warnings,
  };
}

function normalizeFallbackConfig(raw, primaryModel, primaryRaw, warnings) {
  if (!isPlainObject(raw)) throw new Error('配置 model.fallback 必须是对象');
  if (typeof raw.enabled !== 'boolean') throw new Error('配置 model.fallback.enabled 必须是布尔值');
  if (typeof raw.sticky !== 'boolean') throw new Error('配置 model.fallback.sticky 必须是布尔值');
  if (!Array.isArray(raw.profiles)) throw new Error('配置 model.fallback.profiles 必须是数组');
  if (raw.profiles.length > 4) throw new Error('配置 model.fallback.profiles 最多 4 个 profile');
  const profiles = [];
  const seen = new Set();
  for (let i = 0; i < raw.profiles.length; i += 1) {
    const p = resolveFallbackProfile(raw.profiles[i], i, primaryModel, primaryRaw, warnings);
    if (seen.has(p.name)) throw new Error(`配置 model.fallback.profiles 名称重复：${p.name}`);
    seen.add(p.name);
    profiles.push(p);
  }
  if (raw.enabled && profiles.length === 0) throw new Error('配置 model.fallback.enabled=true 时 profiles 不能为空');
  return { enabled: raw.enabled, sticky: raw.sticky, profiles };
}

const KNOWN_MODEL_KEYS = new Set([
  'provider',
  'model',
  'baseUrl',
  'apiKeyEnv',
  'apiKey',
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
  'retry',
  'fallback',
  'anthropicVersion',
  'vision',
  'reasoning',
  'timeoutMs',
  'warnings',
  'effectiveContextWindow',
  'effectiveMaxOutputTokens',
  'effectiveMaxTokens',
  'effectiveConnectTimeoutMs',
  'effectiveIdleTimeoutMs',
  'ignoredTimeouts',
  'capability',
  'source',
  'credentialMode',
]);
const KNOWN_BUDGET_KEYS = new Set(['mode', 'maxTurns', 'maxActions', 'wallClockMs', 'maxTokens']);
const KNOWN_COMPACTION_KEYS = new Set([
  'enabled',
  'thresholdRatio',
  'reserveTokens',
  'keepRecentActions',
  'minPrefixActions',
  'maxPerRun',
  'maxDeterministicPerRun',
  'maxSummaryInputTokens',
  'maxSummaryOutputTokens',
  'maxSummaryTokensPerRun',
  'digestPerActionChars',
  'minSummaryChars',
  'maxSummaryChars',
  'trimPreviewChars',
  'summaryModel',
  'maxContextOverflowRetries',
  'summaryTimeoutMs',
]);

function pushWarning(list, w) {
  if (!w || typeof w !== 'object') return;
  const key = `${w.code ?? ''}|${w.field ?? ''}`;
  if (!list.some((x) => `${x.code ?? ''}|${x.field ?? ''}` === key)) list.push(w);
}

/** 校验并规范化生效配置（同时用于配置快照）。只重建已知字段的宽松语义不变。 */
export function normalizeConfig(config = {}, options = {}) {
  const cfg = mergeConfig(config);
  const rawModel = isPlainObject(config?.model) ? config.model : {};
  const rawCompactionInput = isPlainObject(config?.compaction) ? config.compaction : {};
  const explicitModelKeys =
    options.explicitModelKeys instanceof Set
      ? new Set(options.explicitModelKeys)
      : config?.[MODEL_EXPLICIT_KEYS] instanceof Set
        ? new Set(config[MODEL_EXPLICIT_KEYS])
        : new Set(Object.keys(rawModel));
  const explicitModelSources =
    options.explicitModelSources && typeof options.explicitModelSources === 'object'
      ? { ...options.explicitModelSources }
      : config?.[MODEL_EXPLICIT_SOURCES] && typeof config[MODEL_EXPLICIT_SOURCES] === 'object'
        ? { ...config[MODEL_EXPLICIT_SOURCES] }
        : Object.fromEntries([...explicitModelKeys].map((k) => [k, 'config']));
  const allWarnings = [];
  if (Array.isArray(config?.warnings)) for (const w of config.warnings) pushWarning(allWarnings, w);
  if (isPlainObject(config)) {
    for (const k of Object.keys(config)) {
      if (!KNOWN_TOP.includes(k)) pushWarning(allWarnings, { code: 'unknown_config_key', field: k, message: `未知配置键 ${k} 已忽略` });
    }
  }
  for (const k of Object.keys(rawModel)) {
    if (!KNOWN_MODEL_KEYS.has(k)) pushWarning(allWarnings, { code: 'unknown_config_key', field: `model.${k}`, message: `未知配置键 model.${k} 已忽略` });
  }
  if (isPlainObject(config?.budget)) {
    for (const k of Object.keys(config.budget)) {
      if (!KNOWN_BUDGET_KEYS.has(k)) pushWarning(allWarnings, { code: 'unknown_config_key', field: `budget.${k}`, message: `未知配置键 budget.${k} 已忽略` });
    }
  }
  for (const k of Object.keys(rawCompactionInput)) {
    if (!KNOWN_COMPACTION_KEYS.has(k)) {
      pushWarning(allWarnings, { code: 'unknown_config_key', field: `compaction.${k}`, message: `未知配置键 compaction.${k} 已忽略` });
    }
  }
  if (hasOwn(rawModel, 'timeoutMs')) {
    pushWarning(allWarnings, {
      code: 'deprecated_model_timeout_ms',
      field: 'model.timeoutMs',
      message:
        'model.timeoutMs 已弃用并被忽略（不再作为总生成超时）；请改用 model.connectTimeoutMs / model.idleTimeoutMs / model.totalTimeoutMs',
    });
  }
  if (hasOwn(rawCompactionInput, 'summaryTimeoutMs')) {
    pushWarning(allWarnings, {
      code: 'deprecated_compaction_summary_timeout_ms',
      field: 'compaction.summaryTimeoutMs',
      message:
        'compaction.summaryTimeoutMs 已弃用并被忽略；摘要调用使用 model.connectTimeoutMs / model.idleTimeoutMs / model.totalTimeoutMs',
    });
  }

  if (!isPlainObject(cfg.model)) throw new Error('配置 model 必须是对象');
  const provider = cfg.model.provider ?? 'openai-compatible';
  if (provider !== 'openai-compatible' && provider !== 'openai' && provider !== 'anthropic') {
    throw new Error(`配置 model.provider 不支持：${JSON.stringify(provider)}（支持 openai-compatible、anthropic）`);
  }
  if (typeof cfg.model.apiKeyEnv !== 'string' || cfg.model.apiKeyEnv.trim() === '') throw new Error('配置 model.apiKeyEnv 必须是非空字符串');
  if (typeof cfg.model.vision !== 'boolean') throw new Error('配置 model.vision 必须是布尔值');
  if (typeof cfg.model.reasoning !== 'boolean') throw new Error('配置 model.reasoning 必须是布尔值');
  if (typeof cfg.model.stream !== 'boolean') throw new Error('配置 model.stream 必须是布尔值');
  if (typeof cfg.model.streamFallback !== 'boolean') throw new Error('配置 model.streamFallback 必须是布尔值');
  if (typeof cfg.model.streamIncludeUsage !== 'boolean') throw new Error('配置 model.streamIncludeUsage 必须是布尔值');
  assertHttpUrl(cfg.model.baseUrl, 'model.baseUrl');
  const anthropicVersion =
    typeof cfg.model.anthropicVersion === 'string' && cfg.model.anthropicVersion.trim() !== ''
      ? cfg.model.anthropicVersion.trim()
      : (() => {
          throw new Error('配置 model.anthropicVersion 必须是非空字符串');
        })();
  const modelBase = {
    provider: provider === 'openai' ? 'openai-compatible' : provider,
    model: typeof cfg.model.model === 'string' ? cfg.model.model : '',
    baseUrl: typeof cfg.model.baseUrl === 'string' ? cfg.model.baseUrl : '',
    apiKeyEnv: cfg.model.apiKeyEnv,
    maxOutputTokens: assertPos(cfg.model.maxOutputTokens, 'model.maxOutputTokens'),
    contextWindow: assertWindow(cfg.model.contextWindow),
    maxTokens: cfg.model.maxTokens === null || cfg.model.maxTokens === undefined ? null : assertPos(cfg.model.maxTokens, 'model.maxTokens'),
    stream: cfg.model.stream,
    streamFallback: cfg.model.streamFallback,
    connectTimeoutMs: assertInt(cfg.model.connectTimeoutMs, 'model.connectTimeoutMs'),
    idleTimeoutMs: assertNonNegInt(cfg.model.idleTimeoutMs, 'model.idleTimeoutMs'),
    totalTimeoutMs: assertNonNegInt(cfg.model.totalTimeoutMs, 'model.totalTimeoutMs'),
    maxStreamBytes: assertInt(cfg.model.maxStreamBytes, 'model.maxStreamBytes'),
    streamIncludeUsage: cfg.model.streamIncludeUsage,
    retry: normalizeRetryConfig(cfg.model.retry, allWarnings),
    anthropicVersion,
    vision: cfg.model.vision,
    reasoning: cfg.model.reasoning,
  };
  if (typeof cfg.model.credentialMode === 'string') modelBase.credentialMode = cfg.model.credentialMode;
  if (cfg.model.stream === false) {
    pushWarning(allWarnings, {
      code: 'stream_timeouts_ignored',
      field: 'model.stream',
      message: 'model.stream=false（非流式）：connectTimeoutMs/idleTimeoutMs 不适用并被忽略；需要防挂死请显式设置 model.totalTimeoutMs 或改回流式',
    });
  }
  if (cfg.model.idleTimeoutMs === 0) {
    pushWarning(allWarnings, {
      code: 'idle_timeout_disabled',
      field: 'model.idleTimeoutMs',
      message: 'model.idleTimeoutMs=0 显式关闭了流响应空闲超时；停流连接可能长时间等待',
    });
  }
  const model = resolveModelCapabilities(modelBase, explicitModelKeys, explicitModelSources);
  model.effectiveConnectTimeoutMs = cfg.model.stream ? cfg.model.connectTimeoutMs : null;
  model.effectiveIdleTimeoutMs = cfg.model.stream && cfg.model.idleTimeoutMs > 0 ? cfg.model.idleTimeoutMs : null;
  model.ignoredTimeouts = cfg.model.stream ? (cfg.model.idleTimeoutMs === 0 ? ['idleTimeoutMs'] : []) : ['connectTimeoutMs', 'idleTimeoutMs'];
  model.fallback = normalizeFallbackConfig(cfg.model.fallback, model, rawModel, allWarnings);
  if (model.credentialMode === undefined && typeof cfg.model.credentialMode === 'string') model.credentialMode = cfg.model.credentialMode;
  for (const w of allWarnings) {
    if (typeof w.field === 'string' && (w.field === 'model' || w.field.startsWith('model.'))) {
      if (!Array.isArray(model.warnings)) model.warnings = [];
      pushWarning(model.warnings, w);
    }
  }
  for (const w of model.warnings ?? []) pushWarning(allWarnings, w);
  const out = {
    model,
    budget: {
      mode: (() => {
        const raw = cfg.budget.mode === undefined ? 'limited' : String(cfg.budget.mode).toLowerCase();
        const mode = raw === 'infinite' ? 'unlimited' : raw;
        if (mode !== 'limited' && mode !== 'unlimited') {
          throw new Error(`配置 budget.mode 不支持：${JSON.stringify(cfg.budget.mode)}（允许 limited、unlimited；infinite 归一为 unlimited）`);
        }
        return mode;
      })(),
      maxTurns: assertInt(cfg.budget.maxTurns, 'budget.maxTurns'),
      maxActions: assertInt(cfg.budget.maxActions, 'budget.maxActions'),
      wallClockMs: assertPos(cfg.budget.wallClockMs, 'budget.wallClockMs'),
      maxTokens: cfg.budget.maxTokens === null || cfg.budget.maxTokens === undefined ? null : assertInt(cfg.budget.maxTokens, 'budget.maxTokens'),
    },
    bash: {
      path: typeof cfg.bash.path === 'string' && cfg.bash.path.trim() !== '' ? cfg.bash.path : null,
      envAllowlist: Array.isArray(cfg.bash.envAllowlist)
        ? cfg.bash.envAllowlist.filter((x) => typeof x === 'string' && x.length > 0)
        : (() => {
            throw new Error('配置 bash.envAllowlist 必须是字符串数组');
          })(),
      timeoutMs: assertPos(cfg.bash.timeoutMs, 'bash.timeoutMs'),
      maxTimeoutMs: assertPos(cfg.bash.maxTimeoutMs, 'bash.maxTimeoutMs'),
      maxStreamBytes: assertPos(cfg.bash.maxStreamBytes, 'bash.maxStreamBytes'),
      killGraceMs: assertPos(cfg.bash.killGraceMs, 'bash.killGraceMs'),
    },
    eval: {
      maxScanBytes: assertPos(cfg.eval.maxScanBytes, 'eval.maxScanBytes'),
      regexTimeoutMs: assertPos(cfg.eval.regexTimeoutMs, 'eval.regexTimeoutMs'),
    },
    compaction: normalizeCompaction(cfg.compaction),
    rsiHome: typeof cfg.rsiHome === 'string' && cfg.rsiHome.trim() !== '' ? cfg.rsiHome : null,
    modes: Array.isArray(cfg.modes)
      ? cfg.modes.filter((x) => typeof x === 'string')
      : (() => {
          throw new Error('配置 modes 必须是数组');
        })(),
    civilization: normalizeCivilization(cfg.civilization),
    promotion: normalizePromotionConfig(cfg.promotion ?? {}),
    fork: normalizeForkConfig(cfg.fork ?? {}),
    image: normalizeImageConfig(cfg.image ?? {}),
    ui: normalizeUiConfig(cfg.ui ?? {}),
    warnings: allWarnings,
  };
  if (cfg.bash.path !== null && cfg.bash.path !== undefined && typeof cfg.bash.path !== 'string') throw new Error('配置 bash.path 必须是字符串或 null');
  Object.defineProperty(out, MODEL_EXPLICIT_KEYS, { value: explicitModelKeys, enumerable: false });
  Object.defineProperty(out, MODEL_EXPLICIT_SOURCES, { value: explicitModelSources, enumerable: false });
  return out;
}

// ---------------------------------------------------------------------------
// image / ui / fork 段
// ---------------------------------------------------------------------------

export function normalizeImageConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new Error('配置 image 必须是对象');
  const out = { ...DEFAULT_IMAGE_CONFIG, ...raw };
  const intIn = (name, lo, hi) => {
    const v = out[name];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw new Error(`配置 image.${name} 必须是 ${lo}–${hi} 的整数`);
    return v;
  };
  out.maxOriginalBytes = intIn('maxOriginalBytes', 1024 * 1024, 64 * 1024 * 1024);
  out.maxPixels = intIn('maxPixels', 1_000_000, 100_000_000);
  out.maxLongEdge = intIn('maxLongEdge', 256, 8192);
  out.maxOutputBytes = intIn('maxOutputBytes', 256 * 1024, 16 * 1024 * 1024);
  if (out.maxOutputBytes > out.maxOriginalBytes) throw new Error('配置 image.maxOutputBytes 不得大于 image.maxOriginalBytes');
  return out;
}

export function normalizeUiConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new Error('配置 ui 必须是对象');
  const out = { ...DEFAULT_UI_CONFIG, ...raw };
  if (!['auto', 'never', 'always'].includes(out.color)) throw new Error('配置 ui.color 必须是 auto|never|always');
  const intIn = (name, lo, hi) => {
    const v = out[name];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw new Error(`配置 ui.${name} 必须是 ${lo}–${hi} 的整数`);
    return v;
  };
  out.refreshMs = intIn('refreshMs', 100, 5000);
  out.minWidth = intIn('minWidth', 60, 200);
  out.minHeight = intIn('minHeight', 16, 80);
  out.startTimeoutMs = intIn('startTimeoutMs', 500, 30000);
  out.heartbeatMs = intIn('heartbeatMs', 250, 10000);
  out.hangMs = intIn('hangMs', 1, 60000);
  out.quarantineAfterFailures = intIn('quarantineAfterFailures', 1, 10);
  out.eventWindow = intIn('eventWindow', 50, 2000);
  out.actionWindow = intIn('actionWindow', 20, 500);
  if (out.hangMs < 2 * out.heartbeatMs) throw new Error('配置 ui.hangMs 必须 ≥ 2×ui.heartbeatMs');
  return out;
}

export function normalizeForkConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new Error('配置 fork 必须是对象');
  if (raw.defaultBudget !== undefined && !isPlainObject(raw.defaultBudget)) throw new Error('配置 fork.defaultBudget 必须是对象');
  if (raw.maxBudget !== undefined && !isPlainObject(raw.maxBudget)) throw new Error('配置 fork.maxBudget 必须是对象');
  if (raw.recover !== undefined && !isPlainObject(raw.recover)) throw new Error('配置 fork.recover 必须是对象');
  if (raw.merge !== undefined && !isPlainObject(raw.merge)) throw new Error('配置 fork.merge 必须是对象');
  const out = deepMerge({ ...DEFAULT_FORK_CONFIG, defaultBudget: { ...DEFAULT_FORK_CONFIG.defaultBudget }, maxBudget: { ...DEFAULT_FORK_CONFIG.maxBudget }, recover: { ...DEFAULT_FORK_CONFIG.recover }, merge: { ...DEFAULT_FORK_CONFIG.merge, allowedKinds: [...DEFAULT_FORK_CONFIG.merge.allowedKinds] }, copyExclude: [...DEFAULT_FORK_CONFIG.copyExclude] }, raw);
  if (out.root !== null && typeof out.root !== 'string') throw new Error('配置 fork.root 必须是字符串或 null');
  const posInt = (name, v) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`配置 fork.${name} 必须是正整数`);
  };
  posInt('maxDepth', out.maxDepth);
  posInt('maxActiveChildrenPerParent', out.maxActiveChildrenPerParent);
  posInt('maxChildrenPerParent', out.maxChildrenPerParent);
  posInt('maxTotalPerTree', out.maxTotalPerTree);
  posInt('maxWorkspaceCopyBytes', out.maxWorkspaceCopyBytes);
  posInt('maxWallClockMs', out.maxWallClockMs);
  posInt('heartbeatIntervalMs', out.heartbeatIntervalMs);
  posInt('heartbeatTimeoutMs', out.heartbeatTimeoutMs);
  posInt('killGraceMs', out.killGraceMs);
  posInt('resultSummaryBytes', out.resultSummaryBytes);
  for (const f of ['maxTurns', 'maxActions']) {
    posInt(`defaultBudget.${f}`, out.defaultBudget[f]);
  }
  posInt('defaultBudget.wallClockMs', out.defaultBudget.wallClockMs);
  for (const f of ['maxTurns', 'maxActions']) {
    posInt(`maxBudget.${f}`, out.maxBudget[f]);
  }
  if (out.maxBudget.wallClockMs !== undefined) posInt('maxBudget.wallClockMs', out.maxBudget.wallClockMs);
  const bm = String(out.defaultBudget.mode ?? 'limited').toLowerCase();
  if (!['limited', 'unlimited', 'infinite'].includes(bm)) throw new Error('配置 fork.defaultBudget.mode 必须是 limited|unlimited');
  out.defaultBudget.mode = bm === 'infinite' ? 'unlimited' : bm;
  if (!Array.isArray(out.copyExclude) || out.copyExclude.some((x) => typeof x !== 'string')) throw new Error('配置 fork.copyExclude 必须是字符串数组');
  if (typeof out.recover.auto !== 'boolean') throw new Error('配置 fork.recover.auto 必须是布尔值');
  posInt('recover.maxAutoResumes', out.recover.maxAutoResumes);
  if (typeof out.allowUnlimited !== 'boolean') throw new Error('配置 fork.allowUnlimited 必须是布尔值');
  if (typeof out.allowGlobalPromotion !== 'boolean') throw new Error('配置 fork.allowGlobalPromotion 必须是布尔值');
  if (!Array.isArray(out.merge.allowedKinds) || out.merge.allowedKinds.some((x) => typeof x !== 'string')) throw new Error('配置 fork.merge.allowedKinds 必须是字符串数组');
  for (const f of ['requireStable', 'reverifyInParent', 'archiveOnReject']) {
    if (typeof out.merge[f] !== 'boolean') throw new Error(`配置 fork.merge.${f} 必须是布尔值`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 严格校验与文件加载
// ---------------------------------------------------------------------------

export class ConfigError extends Error {
  constructor(message, { code = 'config_invalid', field = null, source = null, suggestion = null } = {}) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
    if (field) this.field = field;
    if (source) this.source = source;
    if (suggestion) this.suggestion = suggestion;
  }
}

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[m][n];
}

/** 最近似键建议（是否想写 X？）。没有足够接近的返回 null。 */
export function suggestKey(key, allowed) {
  let best = null;
  let bestD = Infinity;
  const k = String(key).toLowerCase();
  for (const cand of allowed) {
    const c = String(cand).toLowerCase();
    const d = c.includes(k) || k.includes(c) ? Math.min(editDistance(k, c), 2) : editDistance(k, c);
    if (d < bestD) {
      bestD = d;
      best = cand;
    }
  }
  if (best && bestD <= Math.max(2, Math.floor(String(key).length / 2))) return best;
  return null;
}

function suggestSuffix(key, allowed) {
  const s = suggestKey(key, allowed);
  return s ? `（是否想写 ${s}？）` : '';
}

function checkUnknownDeep(obj, schema, prefix, errors) {
  if (!isPlainObject(obj) || !isPlainObject(schema)) return;
  for (const [k, v] of Object.entries(obj)) {
    if (!hasOwn(schema, k) && !(k === '__proto__' || k === 'constructor' || k === 'prototype')) {
      errors.push({ field: `${prefix}.${k}`, message: `未知字段 ${prefix}.${k}${suggestSuffix(k, Object.keys(schema))}` });
      continue;
    }
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && isPlainObject(schema[k])) checkUnknownDeep(v, schema[k], `${prefix}.${k}`, errors);
  }
}

const STRICT_MODEL_KEYS = [
  'provider',
  'model',
  'baseUrl',
  'apiKeyEnv',
  'apiKey',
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
  'retry',
  'fallback',
  'anthropicVersion',
  'vision',
  'reasoning',
  'timeoutMs', // 旧字段：允许但忽略 + 告警（migrate）
];

const STRICT_BASH_SCHEMA = { path: null, envAllowlist: null, timeoutMs: null, maxTimeoutMs: null, maxStreamBytes: null, killGraceMs: null };
const STRICT_EVAL_SCHEMA = { maxScanBytes: null, regexTimeoutMs: null };
const STRICT_COMPACTION_SCHEMA = Object.fromEntries(
  ['enabled', 'thresholdRatio', 'reserveTokens', 'keepRecentActions', 'minPrefixActions', 'maxPerRun', 'maxDeterministicPerRun', 'maxSummaryInputTokens', 'maxSummaryOutputTokens', 'maxSummaryTokensPerRun', 'digestPerActionChars', 'minSummaryChars', 'maxSummaryChars', 'trimPreviewChars', 'summaryModel', 'maxContextOverflowRetries', 'summaryTimeoutMs'].map((k) => [k, null]),
);
const STRICT_RETRY_SCHEMA = Object.fromEntries(Object.keys(DEFAULT_RETRY_CONFIG).map((k) => [k, null]));
const STRICT_FALLBACK_SCHEMA = { enabled: null, sticky: null, profiles: null };
const STRICT_PROFILE_SCHEMA = Object.fromEntries([...PROFILE_ALLOWED_KEYS].map((k) => [k, null]));
const STRICT_FORK_SCHEMA = {
  root: null,
  maxDepth: null,
  maxActiveChildrenPerParent: null,
  maxChildrenPerParent: null,
  maxTotalPerTree: null,
  maxWorkspaceCopyBytes: null,
  copyExclude: null,
  defaultBudget: { mode: null, maxTurns: null, maxActions: null, wallClockMs: null },
  maxBudget: { maxTurns: null, maxActions: null, wallClockMs: null },
  maxWallClockMs: null,
  recover: { auto: null, maxAutoResumes: null },
  allowUnlimited: null,
  heartbeatIntervalMs: null,
  heartbeatTimeoutMs: null,
  killGraceMs: null,
  resultSummaryBytes: null,
  merge: { allowedKinds: null, requireStable: null, reverifyInParent: null, archiveOnReject: null },
  allowGlobalPromotion: null,
};
const STRICT_M1A_SCHEMA = { schema: null, eval: null };

/**
 * 严格校验配置对象（文件 / --stdin-json 补丁）。
 * 返回 {publicRaw, secret, errors}：publicRaw 去掉密钥字段；secret = {apiKey} 或 null。
 * errors 是字符串数组（含字段路径、原因、是否想写建议）。
 */
export function validateConfigObject(raw, { source = null, allowSecret = false } = {}) {
  const errors = [];
  const where = source ? `${source}: ` : '';
  if (!isPlainObject(raw)) {
    return { publicRaw: {}, secret: null, errors: [`${where}配置必须是普通对象`] };
  }
  const rawErrors = [];
  for (const k of Object.keys(raw)) {
    if (!CONFIG_TOP_UNION.includes(k)) {
      rawErrors.push({ field: k, message: `未知顶层字段 ${k}${suggestSuffix(k, CONFIG_TOP_UNION)}` });
    }
  }
  for (const { field, message } of rawErrors) errors.push(`${where}${field}: ${message}`);

  let secret = null;
  const publicRaw = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'model' && isPlainObject(v)) {
      const modelOut = {};
      for (const [mk, mv] of Object.entries(v)) {
        if (!STRICT_MODEL_KEYS.includes(mk)) {
          errors.push(`${where}model.${mk}: 未知字段 model.${mk}${suggestSuffix(mk, STRICT_MODEL_KEYS)}`);
          continue;
        }
        if (mk === 'apiKey') {
          if (typeof mv !== 'string' || mv.length === 0) errors.push(`${where}model.apiKey: 必须是非空字符串（或省略）`);
          else secret = { apiKey: mv };
          continue;
        }
        if (mk === 'apiKey') continue;
        // 迁移字段（model.timeoutMs / compaction.summaryTimeoutMs）保留在 publicRaw 里交给
        // normalizeConfig 产生弃用告警并忽略，不能在这里静默删掉而丢告警。
        modelOut[mk] = mv;
      }
      if (hasOwn(v, 'apiKey') && hasOwn(v, 'apiKeyEnv')) {
        errors.push(`${where}model: secret_conflict：同一配置同时写了 model.apiKey 与 model.apiKeyEnv；请只保留一种（推荐环境变量名）`);
      }
      checkUnknownDeep(v.retry ?? {}, STRICT_RETRY_SCHEMA, 'model.retry', rawErrors);
      if (isPlainObject(v.fallback)) {
        checkUnknownDeep({ enabled: v.fallback.enabled, sticky: v.fallback.sticky, profiles: null }, STRICT_FALLBACK_SCHEMA, 'model.fallback', rawErrors);
        if (Array.isArray(v.fallback.profiles)) {
          v.fallback.profiles.forEach((p, i) => checkUnknownDeep(p, STRICT_PROFILE_SCHEMA, `model.fallback.profiles[${i}]`, rawErrors));
        }
      }
      publicRaw.model = modelOut;
    } else if (k === 'budget' && isPlainObject(v)) {
      checkUnknownDeep(v, { mode: null, maxTurns: null, maxActions: null, wallClockMs: null, maxTokens: null }, 'budget', rawErrors);
      publicRaw.budget = v;
    } else if (k === 'bash' && isPlainObject(v)) {
      checkUnknownDeep(v, STRICT_BASH_SCHEMA, 'bash', rawErrors);
      publicRaw.bash = v;
    } else if (k === 'eval' && isPlainObject(v)) {
      checkUnknownDeep(v, STRICT_EVAL_SCHEMA, 'eval', rawErrors);
      publicRaw.eval = v;
    } else if (k === 'compaction' && isPlainObject(v)) {
      checkUnknownDeep(v, STRICT_COMPACTION_SCHEMA, 'compaction', rawErrors);
      publicRaw.compaction = { ...v };
    } else if (k === 'image' && isPlainObject(v)) {
      checkUnknownDeep(v, { ...DEFAULT_IMAGE_CONFIG }, 'image', rawErrors);
      publicRaw.image = v;
    } else if (k === 'ui' && isPlainObject(v)) {
      checkUnknownDeep(v, { ...DEFAULT_UI_CONFIG }, 'ui', rawErrors);
      publicRaw.ui = v;
    } else if (k === 'fork' && isPlainObject(v)) {
      checkUnknownDeep(v, STRICT_FORK_SCHEMA, 'fork', rawErrors);
      publicRaw.fork = v;
    } else if (k === 'civilization' && isPlainObject(v)) {
      publicRaw.civilization = v;
    } else if (k === 'promotion' && isPlainObject(v)) {
      publicRaw.promotion = v;
    } else if (k === 'm1a' && isPlainObject(v)) {
      checkUnknownDeep(v, STRICT_M1A_SCHEMA, 'm1a', rawErrors);
      publicRaw.m1a = v;
    } else if (k === 'modes') {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) errors.push(`${where}modes: 必须是字符串数组`);
      publicRaw.modes = v;
    } else if (k === 'rsiHome') {
      if (v !== null && typeof v !== 'string') errors.push(`${where}rsiHome: 必须是字符串或 null`);
      publicRaw.rsiHome = v;
    } else {
      if (CONFIG_TOP_UNION.includes(k)) {
        if (!isPlainObject(v)) errors.push(`${where}${k}: 必须是对象`);
        else publicRaw[k] = v;
      }
    }
  }
  for (const e of rawErrors) {
    // 避免重复（顶层已在上面直接推入）
    if (!errors.some((x) => x.includes(`: ${e.message}`))) errors.push(`${where}${e.field}: ${e.message}`);
  }

  // 段校验器 + 类型/范围校验：让 normalizeConfig 严格失败，形成同一字段级错误。
  if (errors.length === 0) {
    try {
      const explicit = new Set(Object.keys(publicRaw.model ?? {}));
      normalizeConfig(publicRaw, { explicitModelKeys: explicit, explicitModelSources: Object.fromEntries([...explicit].map((k) => [k, 'config'])) });
    } catch (err) {
      const msg = String(err?.message ?? err);
      let field = null;
      const fm = /配置\s+([A-Za-z0-9_.\[\]]+)/.exec(msg);
      if (fm) field = fm[1];
      errors.push(`${where}${field ?? '(配置)'}: ${msg}`);
    }
  }
  if (secret && !allowSecret) {
    errors.push(`${where}model.apiKey: 密钥字段只能来自文件或 --stdin-json，不能出现在命令行/环境变量；请改用 model.apiKeyEnv`);
    secret = null;
  }
  return { publicRaw, secret, errors };
}

function findJsonLineCol(text, position) {
  const pos = Number.isInteger(position) ? Math.max(0, Math.min(position, text.length)) : 0;
  let line = 1;
  let col = 1;
  for (let i = 0; i < pos && i < text.length; i += 1) {
    if (text[i] === '\n') {
      line += 1;
      col = 1;
    } else col += 1;
  }
  return { line, col };
}

function parseJsonStrict(text, source) {
  try {
    return JSON.parse(text);
  } catch (err) {
    const msg = String(err?.message ?? err);
    let detail = msg;
    const pm = /position (\d+)/.exec(msg);
    if (pm) {
      const { line, col } = findJsonLineCol(text, Number(pm[1]));
      detail = `${line}:${col} ${msg}`;
    }
    throw new ConfigError(`${source}: ${detail}（请检查逗号/引号/括号；可用 JSON 校验器或改回简化配置）`, {
      code: 'config_json_syntax',
      suggestion: '修复 JSON 语法后重试；或运行 rsi config show 查看加载路径',
    });
  }
}

function parseYamlStrict(text, source) {
  let yaml;
  try {
    yaml = requireCjs('yaml');
  } catch {
    throw new ConfigError(
      `yaml_dependency_missing：读取 ${source} 需要可选依赖 yaml@2.9.1，但当前未安装。请在安装目录运行 npm ci（或 npm install --include=optional），或改用 JSON 配置。`,
      { code: 'yaml_dependency_missing', suggestion: 'npm ci 安装可选依赖，或把配置改为 <RSI_HOME>/config.json' },
    );
  }
  const parseAllDocuments = yaml.parseAllDocuments ?? yaml.default?.parseAllDocuments;
  if (typeof parseAllDocuments !== 'function') {
    throw new ConfigError(`yaml_dependency_missing：yaml 包未导出 parseAllDocuments（${source}）`, { code: 'yaml_dependency_missing' });
  }
  let docs;
  try {
    docs = parseAllDocuments(text, { maxAliasCount: 10, uniqueKeys: true, schema: 'core', customTags: [] });
  } catch (err) {
    throw new ConfigError(`${source}: YAML 解析失败：${err?.message ?? err}`, { code: 'config_yaml_syntax' });
  }
  if (docs.length === 0) throw new ConfigError(`${source}: YAML 文件为空`, { code: 'config_yaml_syntax' });
  if (docs.length > 1 && docs.slice(1).some((d) => d.contents !== null && d.contents !== undefined)) {
    throw new ConfigError(`${source}: YAML 含多个文档（只接受单文档）`, { code: 'config_yaml_syntax', suggestion: '只保留一个顶层文档，用 --- 分隔的内容请拆开' });
  }
  const doc = docs[0];
  if (Array.isArray(doc.errors) && doc.errors.length > 0) {
    const e = doc.errors[0];
    const line = e.linePos?.[0]?.line ?? '?';
    const col = e.linePos?.[0]?.col ?? '?';
    throw new ConfigError(`${source}: ${line}:${col} YAML 语法错误：${e.message}`, {
      code: 'config_yaml_syntax',
      suggestion: '检查缩进、重复键与别名数量（最多 10 个）；不支持自定义标签',
    });
  }
  let value;
  try {
    value = doc.toJS({ maxAliasCount: 10 });
  } catch (err) {
    throw new ConfigError(`${source}: YAML 解析失败：${err?.message ?? err}`, { code: 'config_yaml_syntax' });
  }
  return value;
}

/**
 * 读取并严格校验一个配置文件。
 * 返回 {raw, publicRaw, secret, format, bytes, sha256}。文件不存在抛 ConfigError(code=config_not_found)。
 * YAML 由可选依赖 yaml 解析；缺失时 code=yaml_dependency_missing。
 */
export function readConfigFile(file) {
  const abs = path.resolve(file);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new ConfigError(`配置文件不存在：${abs}`, { code: 'config_not_found', source: abs, suggestion: '检查路径或用 rsi setup 生成配置' });
  }
  if (!st.isFile()) throw new ConfigError(`配置路径不是普通文件：${abs}`, { code: 'config_invalid', source: abs });
  if (st.size > 256 * 1024) {
    throw new ConfigError(`配置文件过大（${st.size} 字节 > 262144）：${abs}`, { code: 'config_too_large', source: abs });
  }
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch (err) {
    throw new ConfigError(`配置文件读取失败（${abs}）：${err.message}`, { code: 'config_invalid', source: abs });
  }
  const ext = path.extname(abs).toLowerCase();
  let format;
  if (ext === '.json') format = 'json';
  else if (ext === '.yaml' || ext === '.yml') format = 'yaml';
  else {
    throw new ConfigError(`配置文件格式不支持（${abs}）：扩展名必须是 .json/.yaml/.yml`, {
      code: 'config_unsupported_format',
      source: abs,
      suggestion: '改用 .json 或 .yaml 扩展名',
    });
  }
  const text = buf.toString('utf8');
  let raw;
  if (format === 'json') raw = parseJsonStrict(text, abs);
  else raw = parseYamlStrict(text, abs);
  if (!isPlainObject(raw)) {
    throw new ConfigError(`${abs}: 配置顶层必须是普通对象`, { code: 'config_invalid', source: abs });
  }
  const checked = validateConfigObject(raw, { source: abs, allowSecret: true });
  if (checked.errors.length > 0) {
    throw new ConfigError(`配置错误：\n  - ${checked.errors.join('\n  - ')}\n文件：${abs}\n修复后重试；可用 rsi config show 查看生效值。`, {
      code: 'config_invalid',
      source: abs,
      suggestion: '检查上述字段路径与取值；未知字段请删除或改用正确名称',
    });
  }
  return {
    raw: checked.publicRaw,
    publicRaw: checked.publicRaw,
    secret: checked.secret,
    format,
    bytes: buf.length,
    sha256: sha256Tag(buf),
    file: abs,
  };
}

// ---------------------------------------------------------------------------
// 密钥/掩码
// ---------------------------------------------------------------------------

export function maskSecret(v) {
  return v === undefined || v === null || v === '' ? v : '***';
}

/** 脱敏副本：任何 apiKey 字段值替换为 ***；可选补 apiKeySet。 */
export function maskConfig(configOrPatch, { apiKeySet = undefined } = {}) {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (!isPlainObject(v)) return v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === 'apiKey') out.apiKey = '***';
      else out[k] = walk(val);
    }
    return out;
  };
  const out = walk(configOrPatch);
  if (apiKeySet !== undefined && isPlainObject(out)) {
    if (isPlainObject(out.model)) out.model.apiKeySet = Boolean(apiKeySet);
    else out.apiKeySet = Boolean(apiKeySet);
  }
  return out;
}

function flattenSources(obj, prefix, source, out) {
  if (!isPlainObject(obj)) {
    if (prefix) out[prefix] = source;
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'apiKey') continue;
    const key = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) flattenSources(v, key, source, out);
    else out[key] = source;
  }
}

function diffObjects(from, to, prefix, out) {
  const keys = new Set([...Object.keys(isPlainObject(from) ? from : {}), ...Object.keys(isPlainObject(to) ? to : {})]);
  for (const k of keys) {
    const a = isPlainObject(from) ? from[k] : undefined;
    const b = isPlainObject(to) ? to[k] : undefined;
    const p = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(a) && isPlainObject(b)) {
      diffObjects(a, b, p, out);
    } else if (canonicalize(a ?? null) !== canonicalize(b ?? null)) {
      out.push({ path: p, from: a === undefined ? null : a, to: b === undefined ? null : b });
    }
  }
  return out;
}

/** 读取 home 配置：JSON 优先；若只有 YAML/YML 读它；同时存在则歧义错误。 */
function readHomeConfig(rsiHome) {
  const jsonFile = path.join(rsiHome, 'config.json');
  const yamlFiles = ['config.yaml', 'config.yml'].map((n) => path.join(rsiHome, n)).filter((f) => fs.existsSync(f));
  const jsonExists = fs.existsSync(jsonFile);
  if (jsonExists && yamlFiles.length > 0) {
    throw new ConfigError(`配置歧义：${rsiHome} 同时存在 config.json 与 ${path.basename(yamlFiles[0])}，不静默择一；请只保留一个。`, {
      code: 'config_ambiguous',
      source: rsiHome,
      suggestion: '删除其中一个（推荐保留 config.json）',
    });
  }
  if (jsonExists) {
    const r = readConfigFile(jsonFile);
    return { ...r, layer: 'home' };
  }
  if (yamlFiles.length > 1) {
    throw new ConfigError(`配置歧义：${rsiHome} 同时存在 config.yaml 与 config.yml，请只保留一个。`, { code: 'config_ambiguous', source: rsiHome });
  }
  if (yamlFiles.length === 1) {
    const r = readConfigFile(yamlFiles[0]);
    return { ...r, layer: 'home' };
  }
  return null;
}

function modeToConfigMode(v, flag = 'budget.mode') {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'limited') return 'limited';
  if (s === 'unlimited' || s === 'infinite') return 'unlimited';
  throw new ConfigError(`${flag} 不支持：${JSON.stringify(v)}（允许 limited|unlimited|infinite）`, { code: 'config_invalid', field: flag });
}

function flagsToLayers(flags = {}, env = {}) {
  const cfgFlag = {};
  const m = {};
  const copyNum = (key, name, parse) => {
    if (flags[key] !== undefined) m[name] = parse(flags[key]);
  };
  if (flags.provider !== undefined) m.provider = flags.provider;
  if (flags.model !== undefined) m.model = flags.model;
  if (flags.baseUrl !== undefined) m.baseUrl = flags.baseUrl;
  if (flags.apiKeyEnv !== undefined) m.apiKeyEnv = flags.apiKeyEnv;
  if (flags.anthropicVersion !== undefined) m.anthropicVersion = flags.anthropicVersion;
  copyNum('contextWindow', 'contextWindow', (v) => assertInt(Number(v), 'model.contextWindow', 4096));
  copyNum('maxOutputTokens', 'maxOutputTokens', (v) => assertPos(Number(v), 'model.maxOutputTokens'));
  const onOff = (v, name) => {
    const s = String(v).trim().toLowerCase();
    if (['on', 'true', '1'].includes(s)) return true;
    if (['off', 'false', '0'].includes(s)) return false;
    throw new ConfigError(`${name} 需要 on|off`, { code: 'config_invalid', field: name });
  };
  if (flags.modelStream !== undefined) m.stream = onOff(flags.modelStream, '--model-stream');
  if (flags.modelStreamFallback !== undefined) m.streamFallback = onOff(flags.modelStreamFallback, '--model-stream-fallback');
  copyNum('modelConnectTimeoutMs', 'connectTimeoutMs', (v) => assertInt(Number(v), 'model.connectTimeoutMs'));
  copyNum('modelIdleTimeoutMs', 'idleTimeoutMs', (v) => assertNonNegInt(Number(v), 'model.idleTimeoutMs'));
  copyNum('modelTotalTimeoutMs', 'totalTimeoutMs', (v) => assertNonNegInt(Number(v), 'model.totalTimeoutMs'));
  const retry = {};
  if (flags.modelRetryMaxAttempts !== undefined) retry.maxAttempts = assertNonNegInt(Number(flags.modelRetryMaxAttempts), 'model.retry.maxAttempts');
  if (flags.noModelRetry) retry.maxAttempts = 0;
  if (Object.keys(retry).length > 0) m.retry = retry;
  if (flags.modelFallback !== undefined) m.fallback = { enabled: onOff(flags.modelFallback, '--model-fallback') };
  if (Object.keys(m).length > 0) cfgFlag.model = m;
  const budget = {};
  if (flags.maxTurns !== undefined) budget.maxTurns = assertInt(Number(flags.maxTurns), 'budget.maxTurns');
  if (flags.maxActions !== undefined) budget.maxActions = assertInt(Number(flags.maxActions), 'budget.maxActions');
  if (flags.wallClockMs !== undefined) budget.wallClockMs = assertPos(Number(flags.wallClockMs), 'budget.wallClockMs');
  if (flags.budgetMode !== undefined) budget.mode = modeToConfigMode(flags.budgetMode, '--budget-mode');
  if (flags.budgetMaxTokens !== undefined) budget.maxTokens = assertInt(Number(flags.budgetMaxTokens), 'budget.maxTokens');
  if (Object.keys(budget).length > 0) cfgFlag.budget = budget;

  const envLayer = {};
  const em = {};
  const envOnOff = (name, key, field) => {
    if (env[key] !== undefined) em[field] = onOff(env[key], key);
  };
  if (env.RSI_MODEL_STREAM !== undefined) em.stream = onOff(env.RSI_MODEL_STREAM, 'RSI_MODEL_STREAM');
  if (env.RSI_MODEL_CONNECT_TIMEOUT_MS !== undefined) em.connectTimeoutMs = assertInt(Number(env.RSI_MODEL_CONNECT_TIMEOUT_MS), 'model.connectTimeoutMs');
  if (env.RSI_MODEL_IDLE_TIMEOUT_MS !== undefined) em.idleTimeoutMs = assertNonNegInt(Number(env.RSI_MODEL_IDLE_TIMEOUT_MS), 'model.idleTimeoutMs');
  if (env.RSI_MODEL_TOTAL_TIMEOUT_MS !== undefined) em.totalTimeoutMs = assertNonNegInt(Number(env.RSI_MODEL_TOTAL_TIMEOUT_MS), 'model.totalTimeoutMs');
  if (env.RSI_MODEL_RETRY_MAX_ATTEMPTS !== undefined) em.retry = { maxAttempts: assertNonNegInt(Number(env.RSI_MODEL_RETRY_MAX_ATTEMPTS), 'model.retry.maxAttempts') };
  if (env.RSI_MODEL_FALLBACK !== undefined) em.fallback = { enabled: onOff(env.RSI_MODEL_FALLBACK, 'RSI_MODEL_FALLBACK') };
  envOnOff('RSI_MODEL_STREAM', 'RSI_MODEL_STREAM', 'stream');
  if (Object.keys(em).length > 0) envLayer.model = em;
  if (env.RSI_BUDGET_MODE !== undefined) envLayer.budget = { mode: modeToConfigMode(env.RSI_BUDGET_MODE, 'RSI_BUDGET_MODE') };
  return { cfgFlag, envLayer };
}

function readExplicitM1aFile(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    throw new ConfigError(`m1a 配置读取失败（${file}）：${err.message}`, { code: 'config_invalid', source: file });
  }
  let raw;
  try {
    raw = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new ConfigError(`m1a 配置解析失败（${file}）：${err.message}`, { code: 'config_invalid', source: file, suggestion: '检查 JSON 语法' });
  }
  try {
    return normalizeM1aConfig(raw);
  } catch (err) {
    throw new ConfigError(`m1a 配置不合法（${file}）：${err.message}`, { code: 'config_invalid', source: file, suggestion: '对照 docs/m1a-contract.md §7.1 修正字段' });
  }
}

/**
 * 分层加载配置。async（YAML 可选依赖动态 import）。
 * 返回 {config, secret, sources, warnings, missing, files, m1aSource, m1a, rsiHome}.
 */
export function loadConfigLayers({ cwd = process.cwd(), rsiHome, configPath, flags = {}, env = process.env, installRoot = null, workspace = null } = {}) {
  const home = path.resolve(rsiHome ?? flags.rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi'));
  const files = [];
  const warnings = [];
  let homeCfg = null;
  try {
    homeCfg = readHomeConfig(home);
  } catch (err) {
    if (err?.code === 'yaml_dependency_missing') throw err;
    throw err;
  }
  if (homeCfg) {
    let mode = null;
    try {
      mode = fs.statSync(homeCfg.file).mode & 0o777;
    } catch {
      mode = null;
    }
    if (process.platform !== 'win32' && mode !== null && (mode & 0o077) !== 0) {
      warnings.push({
        code: 'config_permissions_too_open',
        field: 'file',
        message: `${homeCfg.file} 权限为 ${mode.toString(8)}（group/other 可读）；建议 chmod 600`,
      });
    }
    files.push({ path: homeCfg.file, layer: 'home', format: homeCfg.format, exists: true, mode });
  } else {
    const jsonFile = path.join(home, 'config.json');
    files.push({ path: jsonFile, layer: 'home', format: 'json', exists: false, mode: null });
  }
  let explicitCfg = null;
  const explicitPath = configPath ?? env.RSI_CONFIG;
  if (explicitPath) {
    const abs = path.resolve(cwd, explicitPath);
    explicitCfg = readConfigFile(abs);
    let mode = null;
    try {
      mode = fs.statSync(abs).mode & 0o777;
    } catch {
      mode = null;
    }
    files.push({ path: abs, layer: 'explicit', format: explicitCfg.format, exists: true, mode });
    if (process.platform !== 'win32' && mode !== null && (mode & 0o077) !== 0) {
      warnings.push({
        code: 'config_permissions_too_open',
        field: 'file',
        message: `${abs} 权限为 ${mode.toString(8)}（group/other 可读）；建议 chmod 600`,
      });
    }
  }

  const { envLayer, cfgFlag } = flagsToLayers(flags, env);
  const fileLayers = [
    ['home-config', homeCfg?.publicRaw ?? null],
    ['config', explicitCfg?.publicRaw ?? null],
  ];
  const explicitModelKeys = new Set();
  const explicitModelSources = {};
  for (const [source, layer] of [...fileLayers, ['env', envLayer], ['cli', cfgFlag]]) {
    const ml = isPlainObject(layer?.model) ? layer.model : null;
    if (!ml) continue;
    for (const k of Object.keys(ml)) {
      if (k === 'apiKey') continue;
      explicitModelKeys.add(k);
      explicitModelSources[k] = source;
    }
  }
  const mergedRaw = mergeConfig(homeCfg?.publicRaw ?? {}, explicitCfg?.publicRaw ?? {}, envLayer, cfgFlag);
  let modelFromEnvFallback = false;
  let baseUrlFromEnvFallback = false;
  if (!mergedRaw.model.model && env.RSI_MODEL) {
    mergedRaw.model.model = env.RSI_MODEL;
    explicitModelKeys.add('model');
    explicitModelSources.model = 'env';
    modelFromEnvFallback = true;
  }
  if (!mergedRaw.model.baseUrl && env.RSI_MODEL_BASE_URL) {
    mergedRaw.model.baseUrl = env.RSI_MODEL_BASE_URL;
    explicitModelKeys.add('baseUrl');
    explicitModelSources.baseUrl = 'env';
    baseUrlFromEnvFallback = true;
  }
  mergedRaw.rsiHome = home;
  let config;
  try {
    config = normalizeConfig(mergedRaw, { explicitModelKeys, explicitModelSources });
  } catch (err) {
    throw new ConfigError(`配置错误：${err.message}`, { code: 'config_invalid', suggestion: '用 rsi config show 检查生效值；修正配置文件后重试' });
  }
  // 密钥解析：环境变量（按生效 apiKeyEnv）优先于最高层内联 apiKey。
  const inlineKey = cfgFlag.model?.apiKey ?? null;
  // 兼容：flags/model 层不允许 apiKey（flagsToLayers 不读），只从文件读取。
  const inline = explicitCfg?.secret?.apiKey ?? homeCfg?.secret?.apiKey ?? inlineKey;
  const envName = config.model.apiKeyEnv;
  const envValue = typeof env[envName] === 'string' ? env[envName] : '';
  let secret;
  if (envValue) secret = { mode: 'env', apiKey: envValue, apiKeyEnv: envName, found: true };
  else if (typeof inline === 'string' && inline.length > 0) secret = { mode: 'inline', apiKey: inline, apiKeyEnv: envName, found: true };
  else secret = { mode: 'none', apiKeyEnv: envName, found: false };
  config.model.credentialMode = secret.found ? secret.mode : 'none';

  const sources = {};
  flattenSources(mergedRaw, '', 'default', sources);
  // 重新按层记录（后层覆盖来源）。
  flattenSources(homeCfg?.publicRaw ?? {}, '', 'config', sources);
  flattenSources(explicitCfg?.publicRaw ?? {}, '', 'config', sources);
  flattenSources(envLayer, '', 'env', sources);
  flattenSources(cfgFlag, '', 'cli', sources);
  if (modelFromEnvFallback) sources['model.model'] = 'env';
  if (baseUrlFromEnvFallback) sources['model.baseUrl'] = 'env';
  for (const k of Object.keys(sources)) {
    if (k === 'model.credentialMode') continue;
  }
  const warningsOut = [...warnings];
  for (const w of config.warnings ?? []) {
    if (!warningsOut.some((x) => `${x.code}|${x.field}` === `${w.code}|${w.field}`)) warningsOut.push(w);
  }
  // 非秘密提示：host 启动的 UI 子进程不继承 provider 密钥环境变量，但可继承 RSI_CREDENTIAL_AVAILABLE=1
  // 表示“父进程已确认凭据可用”；只影响 missing/credentialMode 展示，不提供密钥值。
  const credentialHint = !secret.found && env.RSI_CREDENTIAL_AVAILABLE === '1';
  if (credentialHint) config.model.credentialMode = 'env';
  const missing = [];
  if (!config.model.model) missing.push('model.model');
  if (!config.model.baseUrl) missing.push('model.baseUrl');
  if (!secret.found && !credentialHint) missing.push('credential');

  // m1a：内置默认 < install 兜底（仅当主配置无 m1a 段且无显式独立文件）< 主配置 m1a < RSI_M1A_CONFIG < --m1a-config。
  let m1a;
  let m1aSource = 'default';
  const explicitM1a = flags.m1aConfig ?? env.RSI_M1A_CONFIG ?? null;
  if (typeof explicitM1a === 'string' && explicitM1a.trim() !== '') {
    if (workspace) {
      const wsAbs = path.resolve(workspace);
      const absM1a = path.resolve(cwd, explicitM1a);
      const rel = path.relative(wsAbs, absM1a);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
        throw new ConfigError(`m1a 配置不得位于工作区内：${absM1a}`, {
          code: 'config_invalid',
          field: 'm1a',
          source: absM1a,
          suggestion: '把 m1a 配置移到工作区之外（例如 <RSI_HOME> 或安装目录）',
        });
      }
    }
    m1a = readExplicitM1aFile(path.resolve(cwd, explicitM1a));
    m1aSource = flags.m1aConfig ? 'flag' : 'env';
  } else if (isPlainObject(mergedRaw.m1a)) {
    try {
      m1a = normalizeM1aConfig(mergedRaw.m1a);
    } catch (err) {
      throw new ConfigError(`配置错误：m1a: ${err.message}`, { code: 'config_invalid', field: 'm1a', suggestion: '对照 m1a schema 修正' });
    }
    m1aSource = 'main-config';
  } else if (installRoot && fs.existsSync(path.join(installRoot, 'config', 'rsi.config.json'))) {
    m1a = readExplicitM1aFile(path.join(installRoot, 'config', 'rsi.config.json'));
    m1aSource = 'install';
  } else {
    m1a = normalizeM1aConfig({});
  }
  Object.defineProperty(config, CONFIG_LOAD_META, {
    value: { secret, sources, warnings: warningsOut, missing, files, m1aSource, m1a, rsiHome: home },
    enumerable: false,
    configurable: true,
  });
  return { config, secret, sources, warnings: warningsOut, missing, files, m1aSource, m1a, rsiHome: home };
}

// ---------------------------------------------------------------------------
// 落盘（0600 / ACL）
// ---------------------------------------------------------------------------

function atomicWriteConfig(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  } catch {
    /* 目录权限尽力而为 */
  }
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  fs.renameSync(tmp, file);
  const warnings = [];
  if (process.platform === 'win32') {
    try {
      const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME;
      if (user) {
        const r = spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { encoding: 'utf8', windowsHide: true });
        if (r.error || r.status !== 0) {
          warnings.push({
            code: 'config_acl_failed',
            field: 'file',
            message: `icacls 限制 ACL 失败（配置已写入，但请手动检查权限）：${r.error?.message ?? r.stderr?.trim() ?? 'icacls error'}`,
          });
        }
      }
    } catch (err) {
      warnings.push({ code: 'config_acl_failed', field: 'file', message: `限制 ACL 失败：${err.message}` });
    }
  }
  return warnings;
}

function readHomeRawForPatch(home) {
  const jsonFile = path.join(home, 'config.json');
  const yamlFiles = ['config.yaml', 'config.yml'].map((n) => path.join(home, n)).filter((f) => fs.existsSync(f));
  if (!fs.existsSync(jsonFile) && yamlFiles.length > 0) {
    throw new ConfigError(`<RSI_HOME> 只有 YAML 配置（${path.basename(yamlFiles[0])}）；rsi config set/setup 不会制造 JSON+YAML 并存。请先手动迁移为 config.json（或删除 YAML）再重试。`, {
      code: 'yaml_config_write_unsupported',
      source: yamlFiles[0],
      suggestion: '把 YAML 转成 config.json（可保留注释另存），确认后删除 YAML',
    });
  }
  if (fs.existsSync(jsonFile)) {
    const rawText = fs.readFileSync(jsonFile, 'utf8');
    let raw;
    try {
      raw = JSON.parse(rawText);
    } catch (err) {
      throw new ConfigError(`配置错误：${jsonFile}: JSON 语法错误：${err.message}`, { code: 'config_invalid', source: jsonFile });
    }
    // 已有文件也用严格校验；未知字段/非法值不丢弃用户已有配置。
    const checked = validateConfigObject(raw, { source: jsonFile, allowSecret: true });
    if (checked.errors.length > 0) {
      throw new ConfigError(`配置错误：\n  - ${checked.errors.join('\n  - ')}\n文件：${jsonFile}`, { code: 'config_invalid', source: jsonFile });
    }
    return { raw, publicRaw: checked.publicRaw, secret: checked.secret, file: jsonFile, format: 'json' };
  }
  return { raw: null, publicRaw: {}, secret: null, file: jsonFile, format: 'json' };
}

/**
 * 补丁写 <RSI_HOME>/config.json：深度合并保留其它字段；0600 + fsync + rename。
 * dryRun 只校验/出 diff；testConnection 先做连接测试（失败不落盘）。
 */
export async function applyConfigPatch({ patch, rsiHome, env = process.env, cwd = process.cwd(), dryRun = false, testConnection = false, probe = null, installRoot = null, removePaths = [] } = {}) {
  if (!isPlainObject(patch)) {
    return { ok: false, file: null, diff: [], warnings: [], test: null, error: { code: 'config_invalid', message: 'patch 必须是 JSON 对象' } };
  }
  const home = path.resolve(rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi'));
  let existing;
  try {
    existing = readHomeRawForPatch(home);
  } catch (err) {
    return { ok: false, file: null, diff: [], warnings: [], test: null, error: { code: err.code ?? 'config_invalid', message: err.message, ...(err.suggestion ? { suggestion: err.suggestion } : {}) } };
  }
  const patchCopy = JSON.parse(JSON.stringify(patch));
  let patchSecret = null;
  let patchPublic = patchCopy;
  if (isPlainObject(patchCopy.model) && hasOwn(patchCopy.model, 'apiKey')) {
    patchSecret = patchCopy.model.apiKey;
    delete patchCopy.model.apiKey;
    // validateConfigObject 面向原始文件语义：保持 apiKey+apiKeyEnv 冲突检测。
    patchPublic = { ...patchCopy, model: { ...patchCopy.model, ...(patchCopy.model.apiKeyEnv !== undefined ? { apiKeyEnv: patchCopy.model.apiKeyEnv } : {}) } };
  }
  // 现有文件内联密钥 + 补丁内联密钥合并规则：补丁 apiKey 覆盖；removePaths 可显式移除。
  const removeSet = new Set(Array.isArray(removePaths) ? removePaths : []);
  let existingKey = existing.secret?.apiKey ?? null;
  const existingKeyRaw = existingKey;
  if (removeSet.has('model.apiKey')) existingKey = null;
  const mergedSecret = patchSecret !== null ? patchSecret : existingKey;
  const mergedRaw = deepMerge(JSON.parse(JSON.stringify(existing.publicRaw ?? {})), patchPublic);
  // 删除显式 unset 的字段（setup 在 env/inline 模式间切换时移除另一方的字段）。
  for (const rp of removeSet) {
    if (rp === 'model.apiKey') continue;
    const parts = rp.split('.');
    let cur = mergedRaw;
    for (let i = 0; i < parts.length - 1; i += 1) cur = cur?.[parts[i]];
    if (isPlainObject(cur)) delete cur[parts[parts.length - 1]];
  }
  // 同一文件不能同时有 apiKey 与 apiKeyEnv。
  if (mergedSecret !== null && mergedRaw.model && hasOwn(mergedRaw.model, 'apiKeyEnv')) {
    return {
      ok: false,
      file: existing.file,
      diff: [],
      warnings: [],
      test: null,
      error: { code: 'secret_conflict', field: 'model', message: '同一配置不能同时写 model.apiKey 与 model.apiKeyEnv；请只保留一种（setup 会自动移除另一方）' },
    };
  }
  const toValidate = JSON.parse(JSON.stringify(mergedRaw));
  if (mergedSecret !== null) {
    toValidate.model = { ...(toValidate.model ?? {}), apiKey: mergedSecret };
  }
  const checked = validateConfigObject(toValidate, { source: existing.file, allowSecret: true });
  if (checked.errors.length > 0) {
    return {
      ok: false,
      file: existing.file,
      diff: [],
      warnings: [],
      test: null,
      error: { code: 'config_invalid', message: `配置错误：\n  - ${checked.errors.join('\n  - ')}` },
    };
  }
  const nextPublic = checked.publicRaw;
  const fromMasked = maskConfig({ ...existing.publicRaw, ...(existingKeyRaw ? { model: { ...(existing.publicRaw.model ?? {}), apiKey: existingKeyRaw } } : {}) });
  const toMasked = maskConfig({ ...nextPublic, ...(mergedSecret ? { model: { ...(nextPublic.model ?? {}), apiKey: mergedSecret } } : {}) });
  const diff = diffObjects(fromMasked, toMasked, '', []);
  // apiKey 只显示 ***；从内联切换到 env（或反向）时 diff 明确显示 *** → null / null → ***。
  if (mergedSecret !== existingKeyRaw) {
    const er = diff.find((d) => d.path === 'model.apiKey');
    if (!er) diff.push({ path: 'model.apiKey', from: existingKeyRaw === null ? null : '***', to: mergedSecret === null ? null : '***' });
  }
  let merged;
  try {
    merged = normalizeConfig(nextPublic, { explicitModelKeys: new Set(Object.keys(nextPublic.model ?? {})), explicitModelSources: Object.fromEntries(Object.keys(nextPublic.model ?? {}).map((k) => [k, 'config'])) });
  } catch (err) {
    return { ok: false, file: existing.file, diff, warnings: [], test: null, error: { code: 'config_invalid', message: `配置错误：${err.message}` } };
  }
  const warnings = [...(merged.warnings ?? [])];
  if (testConnection) {
    let res;
    try {
      const runProbe = probe ?? (await import('../providers/probe.mjs')).probeConfig;
      // 与运行时一致：生效 apiKeyEnv 的环境变量优先于文件内联 apiKey（C1 返修）。
      const cred = resolveCredential(merged, env, mergedSecret);
      const key = cred.apiKey ?? '';
      res = await runProbe({ config: merged, apiKey: key, env });
    } catch (err) {
      res = { ok: false, kind: 'config', message: `连接测试异常：${err?.message ?? err}`, nextSteps: ['检查 baseUrl 与网络设置'], durationMs: 0 };
    }
    if (!res?.ok) {
      return { ok: false, file: existing.file, diff, warnings, test: res, error: { code: 'connection_test_failed', message: res?.message ?? '连接测试失败', kind: res?.kind ?? 'network', nextSteps: res?.nextSteps ?? [] } };
    }
    if (dryRun) return { ok: true, file: existing.file, diff, warnings, test: res, dryRun: true };
    const writeWarnings = atomicWriteConfig(existing.file, `${JSON.stringify(toValidate, null, 2)}\n`);
    return { ok: true, file: existing.file, diff, warnings: [...warnings, ...writeWarnings], test: res };
  }
  if (dryRun) return { ok: true, file: existing.file, diff, warnings, test: null, dryRun: true };
  const writeWarnings = atomicWriteConfig(existing.file, `${JSON.stringify(toValidate, null, 2)}\n`);
  return { ok: true, file: existing.file, diff, warnings: [...warnings, ...writeWarnings], test: null };
}

/** 解析凭据（供 probe/run 复用）。返回 {mode, apiKey, apiKeyEnv, found}。 */
export function resolveCredential(config, env = process.env, inlineKey = null) {
  const name = config?.model?.apiKeyEnv ?? 'RSI_MODEL_KEY';
  const envVal = typeof env?.[name] === 'string' ? env[name] : '';
  if (envVal) return { mode: 'env', apiKey: envVal, apiKeyEnv: name, found: true };
  const inline = inlineKey ?? config?.model?.apiKey;
  if (typeof inline === 'string' && inline.length > 0) return { mode: 'inline', apiKey: inline, apiKeyEnv: name, found: true };
  return { mode: 'none', apiKeyEnv: name, found: false };
}

export { normalizeM1aConfig };
