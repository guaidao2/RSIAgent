// 模型调用重试的纯函数（M1g）：退避/抖动、Retry-After 上限、可中断 sleep、失败用量估算。
// 不直接写账本；事件由 loop 回调发出。契约：docs/reliability-contract.md §5。

import { isPlainObject } from '../providers/convert.mjs';

export const DEFAULT_RETRY_CONFIG = Object.freeze({
  maxAttempts: 3,
  maxTotalAttempts: 6,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  jitter: 'full',
  respectRetryAfter: true,
  maxRetryAfterMs: 120000,
  totalWaitMs: 120000,
  maxEmptyAttempts: 2,
});

export const RETRYABLE_KINDS = Object.freeze([
  'connect_timeout',
  'idle_timeout',
  'stream_interrupted',
  'timeout',
  'network',
  'rate_limit',
  'http',
  'empty_response',
  'bad_response',
]);

const RETRYABLE_SET = new Set(RETRYABLE_KINDS);

/** 只重试 retryable 且 kind 允许的失败（5xx 的 501/505 已在分类表排除）。 */
export function isRetryableFailure(failure = {}) {
  if (!failure || failure.retryable !== true) return false;
  const kind = String(failure.kind ?? '');
  if (!RETRYABLE_SET.has(kind)) return false;
  if (kind === 'http' && (failure.httpStatus === 501 || failure.httpStatus === 505)) return false;
  if (failure.streamOverLimit) return false;
  return true;
}

/**
 * 第 retryNumber 次退避（首次失败后 retryNumber=1）：
 * cap = min(maxDelayMs, baseDelayMs * 2^(retryNumber-1))。
 * jitter: full = floor(random()*cap)；equal = floor(cap/2 + random()*cap/2)；none = cap。
 */
export function computeBackoffDelay({ retryNumber = 1, baseDelayMs = 1000, maxDelayMs = 30000, jitter = 'full', random = Math.random } = {}) {
  const r = Math.max(1, Number.isFinite(retryNumber) ? Math.floor(retryNumber) : 1);
  const base = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 0;
  const max = Number.isFinite(maxDelayMs) && maxDelayMs > 0 ? maxDelayMs : base;
  const rawCap = base * 2 ** (r - 1);
  const cap = Math.max(0, Math.min(max, Number.isFinite(rawCap) ? rawCap : max));
  let rnd = typeof random === 'function' ? Number(random()) : 0.5;
  if (!Number.isFinite(rnd)) rnd = 0;
  rnd = Math.min(1, Math.max(0, rnd));
  if (jitter === 'none') return Math.floor(cap);
  if (jitter === 'equal') return Math.floor(cap / 2 + (rnd * cap) / 2);
  return Math.floor(rnd * cap);
}

/** 可被 AbortSignal 立即唤醒的 sleep；返回 {aborted}。 */
export function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ aborted: true });
      return;
    }
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ aborted: true });
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ aborted: false });
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 决定是否还能再发一次普通重试（不处理 failover / context 恢复）。
 * 调用方已把本次失败计入 requestsUsed，并更新 emptyCount/badCount。
 */
export function decideRetry({
  retry,
  failure,
  attemptBudget,
  profileRequests,
  emptyCount,
  badCount,
  remainingWallMs = Infinity,
  random = Math.random,
} = {}) {
  const stop = (retryStopped) => ({ willRetry: false, delayMs: 0, retryStopped });
  if (!isRetryableFailure(failure)) return stop(failure?.retryStopped ?? 'none');
  const maxEmpty = Number.isInteger(retry?.maxEmptyAttempts) ? retry.maxEmptyAttempts : DEFAULT_RETRY_CONFIG.maxEmptyAttempts;
  if (failure.kind === 'empty_response' && (emptyCount ?? 0) >= maxEmpty) return stop('empty_limit');
  if (failure.kind === 'bad_response' && (badCount ?? 0) >= maxEmpty) return stop('empty_limit');
  if (attemptBudget.requestsUsed >= attemptBudget.maxRequests) return stop('none');
  const maxAttempts = Number.isInteger(retry?.maxAttempts) ? retry.maxAttempts : DEFAULT_RETRY_CONFIG.maxAttempts;
  if (profileRequests >= maxAttempts + 1) return stop('none');
  let delay = computeBackoffDelay({
    // 退避序号按当前 profile 的失败次数（首次失败 r=1）；切到 fallback 后从该 profile 的第 1 次重新起算。
    retryNumber: Math.max(1, profileRequests),
    baseDelayMs: retry?.baseDelayMs ?? DEFAULT_RETRY_CONFIG.baseDelayMs,
    maxDelayMs: retry?.maxDelayMs ?? DEFAULT_RETRY_CONFIG.maxDelayMs,
    jitter: retry?.jitter ?? DEFAULT_RETRY_CONFIG.jitter,
    random,
  });
  const respect = retry?.respectRetryAfter !== false;
  if (respect && Number.isFinite(failure.retryAfterMs)) {
    const maxRetryAfter = Number.isInteger(retry?.maxRetryAfterMs) ? retry.maxRetryAfterMs : DEFAULT_RETRY_CONFIG.maxRetryAfterMs;
    if (failure.retryAfterMs > maxRetryAfter) return stop('retry_after_too_long');
    delay = Math.max(delay, failure.retryAfterMs);
  }
  const totalWait = Number.isInteger(retry?.totalWaitMs) ? retry.totalWaitMs : DEFAULT_RETRY_CONFIG.totalWaitMs;
  if (attemptBudget.waitMsUsed + delay > totalWait) return stop('wait_budget');
  if (Number.isFinite(remainingWallMs) && remainingWallMs <= delay) return stop('deadline');
  return { willRetry: true, delayMs: delay, retryStopped: null };
}

const POST_200_ESTIMATE_KINDS = new Set([
  'idle_timeout',
  'stream_interrupted',
  'total_timeout',
  'empty_response',
  'bad_response',
  'output_truncated',
  'cancelled',
  'human_stop',
]);

function usageOf(err) {
  if (!isPlainObject(err?.usage)) return null;
  const input = Number.isFinite(err.usage.input) ? err.usage.input : Number.isFinite(err.usage.prompt_tokens) ? err.usage.prompt_tokens : 0;
  const output = Number.isFinite(err.usage.output) ? err.usage.output : Number.isFinite(err.usage.completion_tokens) ? err.usage.completion_tokens : 0;
  const usage = { input, output };
  for (const k of ['cacheRead', 'cacheWrite', 'reasoning']) {
    if (Number.isFinite(err.usage[k])) usage[k] = err.usage[k];
  }
  return usage;
}

/**
 * 一次失败尝试的用量：优先 provider 报出的 usage；否则对已发出且有生成/已到响应头的失败
 * 按保守估算（input=本轮估算输入，output≈已接收文本/工具参数的字符启发式）。
 * 返回 {usage, usageEstimated} 或 null（未生成且未到响应头，不计）。
 */
export function failureUsage(err, approximateInputTokens) {
  const actual = usageOf(err);
  if (actual && (actual.input > 0 || actual.output > 0)) {
    return { usage: actual, usageEstimated: Boolean(err?.usageEstimated) };
  }
  // C2：带 HTTP 状态但 provider 未报 usage 的失败（408/429/4xx/5xx/402）没有生成证据，
  // 不得按整段输入 token 估算扣 maxTokens；只省略，下一次尝试照常进行。
  if (Number.isInteger(err?.httpStatus)) return null;
  const kind = String(err?.kind ?? '');
  const phase = err?.phase;
  const generationPhase =
    phase === 'stream' ||
    (phase === 'response' && POST_200_ESTIMATE_KINDS.has(kind));
  if (!generationPhase) return null;
  const input = Number.isFinite(approximateInputTokens) && approximateInputTokens > 0 ? approximateInputTokens : 0;
  const chars = Number.isFinite(err?.partialOutputChars) ? err.partialOutputChars : 0;
  const output = chars > 0 ? Math.ceil(chars / 4) : 0;
  return { usage: { input, output }, usageEstimated: true };
}

export function usageTokens(usage) {
  if (!isPlainObject(usage)) return 0;
  const input = Number.isFinite(usage.input) ? usage.input : 0;
  const output = Number.isFinite(usage.output) ? usage.output : 0;
  return Math.max(0, input) + Math.max(0, output);
}

/**
 * 从账本事件派生 run 的累计 token 用量（与 loop 的 tokensUsed 同口径）：
 * model.response.usage、model.call.failed.usage/summaryUsage、context.compacted.summaryUsage。
 * status 与续跑 carried 共用，避免成功后摘要漏计。
 */
export function ledgerUsageTokens(events) {
  let total = 0;
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev.type === 'model.response') total += usageTokens(ev.data?.usage);
    else if (ev.type === 'model.call.failed') {
      total += usageTokens(ev.data?.usage);
      total += usageTokens(ev.data?.summaryUsage);
    } else if (ev.type === 'context.compacted') {
      total += usageTokens(ev.data?.summaryUsageCharged ?? ev.data?.summaryUsage);
    }
  }
  return total;
}
