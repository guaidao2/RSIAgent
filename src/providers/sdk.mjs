// 官方 SDK 适配器（M1g）：openai 与 @anthropic-ai/sdk 只出现在这一层。
// 默认流式（OpenAI chat.completions SSE / Anthropic messages SSE）；统一 ModelAdapter 接口：
// complete(req, {signal}) -> {text, toolCalls, usage, finishReason}。
// SDK 自带重试被关闭（maxRetries:0），SDK 自带 timeout 设为远大于本地 watchdog 的值；
// 超时/取消由每次尝试的 AbortController + watchdog（connect/idle/total）控制；
// 错误统一映射为 ModelCallError（kind/httpStatus/retryable/retryAfterMs/usage/phase），消息脱敏、不含响应头。

import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import {
  ModelCallError,
  abortError,
  isPlainObject,
  errorSnippet,
  redactKey,
  classifyHttpStatus,
  isContextOverflowMessage,
  isQuotaDetail,
  isStreamUnsupportedMessage,
  parseRetryAfterMs,
  mapMessagesOpenAI,
  mapMessagesAnthropic,
  mapOpenAIResponse,
  mapAnthropicResponse,
  toolsForOpenAI,
  toolsForAnthropic,
} from './convert.mjs';
import { getCapabilities } from './capabilities.mjs';
import {
  createAttempt,
  wrapFetchWithAttempt,
  createOpenAIStreamAccumulator,
  createAnthropicStreamAccumulator,
} from './stream.mjs';

const DEFAULT_CONNECT_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_TIMEOUT_MS = 60000;
const DEFAULT_MAX_STREAM_BYTES = 16 * 1024 * 1024;
const SDK_TIMEOUT_FLOOR_MS = 24 * 60 * 60 * 1000;

function sdkErrorMessage(err) {
  const body = err?.error;
  // OpenAI: err.error = {message,type,code}；Anthropic: err.error = {type,error:{type,message}}
  if (typeof body === 'string' && body) return body;
  if (isPlainObject(body)) {
    if (typeof body.message === 'string' && body.message) return body.message;
    if (isPlainObject(body.error) && typeof body.error.message === 'string' && body.error.message) return body.error.message;
  }
  return typeof err?.message === 'string' ? err.message : String(err ?? '');
}

function errorHaystack(err) {
  const parts = [];
  const push = (v) => {
    if (typeof v === 'string' && v) parts.push(v);
    else if (typeof v === 'number' && Number.isFinite(v)) parts.push(String(v));
  };
  push(err?.message);
  push(err?.code);
  push(err?.type);
  push(err?.name);
  const add = (o, depth = 0) => {
    if (depth > 3 || o === undefined || o === null) return;
    if (typeof o === 'string') {
      push(o);
      return;
    }
    if (!isPlainObject(o)) return;
    push(o.message);
    push(o.code);
    push(o.type);
    push(o.status);
    if (isPlainObject(o.error)) add(o.error, depth + 1);
  };
  add(err?.error);
  add(err?.response?.error);
  add(err?.response);
  return parts.join(' ');
}

function networkErrorCode(err) {
  const codes = [];
  let cur = err;
  for (let i = 0; i < 4 && cur; i += 1) {
    if (typeof cur.code === 'string') codes.push(cur.code);
    cur = cur.cause;
  }
  return codes;
}

const TLS_CONFIG_CODES = /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|HOSTNAME_MISMATCH|ERR_TLS_CERT_ALTNAME_INVALID)/i;

function isConfigTlsError(err, haystack) {
  if (networkErrorCode(err).some((c) => TLS_CONFIG_CODES.test(c))) return true;
  return /(certificate|self[- ]signed|cert_|tls certificate|hostname.*(mismatch|invalid)|altnames?|unable to verify)/i.test(haystack);
}

function parseRetryAfterFromError(err) {
  const headers = err?.headers ?? err?.response?.headers;
  return parseRetryAfterMs(headers);
}

const POST_200_ESTIMATE_KINDS = new Set([
  'idle_timeout',
  'stream_interrupted',
  'total_timeout',
  'empty_response',
  'bad_response',
  'cancelled',
  'human_stop',
  'timeout',
]);

function attachEstimate(err, { attempt, approximateInputTokens, partialTokens, partialOutputChars, connectTimeoutMs, idleTimeoutMs, totalTimeoutMs }) {
  if (!err || typeof err !== 'object') return err;
  if (err.phase === undefined) {
    if (attempt?.timedOutKind === 'connect') err.phase = 'connect';
    else if (attempt?.timedOutKind === 'idle') err.phase = 'stream';
    else if (attempt?.headersReceived) err.phase = 'stream';
    else if (attempt?.phase === 'request') err.phase = 'request';
  }
  if (err.partialOutputChars === undefined && Number.isFinite(partialOutputChars) && partialOutputChars > 0) {
    err.partialOutputChars = partialOutputChars;
  }
  if (err.usage === undefined) {
    const kind = err.kind;
    const post200 = attempt?.headersReceived || POST_200_ESTIMATE_KINDS.has(kind);
    const hasPartial = Number.isFinite(partialTokens) && partialTokens > 0;
    if (post200 && (hasPartial || POST_200_ESTIMATE_KINDS.has(kind))) {
      err.usage = { input: Number.isFinite(approximateInputTokens) ? approximateInputTokens : 0, output: hasPartial ? partialTokens : 0 };
      err.usageEstimated = true;
    }
  }
  if (err.message) err.message = redactKey(err.message, undefined);
  void connectTimeoutMs;
  void idleTimeoutMs;
  void totalTimeoutMs;
  return err;
}

/**
 * SDK/流错误 → ModelCallError 或 AbortError。
 * 优先级：外部取消 → watchdog（overLimit/connect/idle/total）→ 显式 ModelCallError → context/quota/rate/auth/status → 网络/解析 → internal。
 */
export function mapSdkError(
  err,
  {
    apiKey,
    attempt,
    signal,
    approximateInputTokens,
    partialTokens = 0,
    partialOutputChars = 0,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    totalTimeoutMs = 0,
  } = {},
) {
  const ctx = { attempt, approximateInputTokens, partialTokens, partialOutputChars, connectTimeoutMs, idleTimeoutMs, totalTimeoutMs };
  const finish = (e) => {
    if (typeof apiKey === 'string' && apiKey && typeof e.message === 'string') e.message = redactKey(e.message, apiKey);
    return attachEstimate(e, ctx);
  };
  if (signal?.aborted || attempt?.externalAborted) {
    const e = abortError('模型调用已取消');
    e.phase = attempt?.headersReceived ? 'stream' : 'request';
    return finish(e);
  }
  if (attempt?.overLimit) {
    return finish(
      new ModelCallError('模型流超过 maxStreamBytes 上限', {
        kind: 'bad_response',
        retryable: false,
        streamOverLimit: true,
        retryStopped: 'stream_over_limit',
        phase: 'stream',
      }),
    );
  }
  if (attempt?.timedOutKind === 'connect') {
    return finish(
      new ModelCallError(`连接模型服务超时（connectTimeoutMs=${connectTimeoutMs}ms）`, {
        kind: 'connect_timeout',
        retryable: true,
        phase: 'connect',
      }),
    );
  }
  if (attempt?.timedOutKind === 'idle') {
    return finish(
      new ModelCallError(`模型响应空闲超时（idleTimeoutMs=${idleTimeoutMs}ms）`, {
        kind: 'idle_timeout',
        retryable: true,
        phase: 'stream',
      }),
    );
  }
  if (attempt?.timedOutKind === 'total') {
    return finish(
      new ModelCallError(`模型请求总超时（totalTimeoutMs=${totalTimeoutMs}ms）`, {
        kind: 'total_timeout',
        retryable: false,
        fallbackEligible: false,
        phase: attempt?.headersReceived ? 'stream' : 'request',
      }),
    );
  }
  if (err instanceof ModelCallError) {
    return finish(
      new ModelCallError(err.message, {
        kind: err.kind,
        httpStatus: err.httpStatus,
        retryable: err.retryable,
        retryAfterMs: err.retryAfterMs,
        fallbackEligible: err.fallbackEligible,
        phase: err.phase,
        usage: err.usage,
        usageEstimated: err.usageEstimated,
        partialOutputChars: err.partialOutputChars,
        attemptKey: err.attemptKey,
        retryStopped: err.retryStopped,
        streamOverLimit: err.streamOverLimit,
        cause: err.cause,
      }),
    );
  }
  const cls = err?.constructor?.name ?? err?.name ?? '';
  if (cls === 'APIUserAbortError') {
    return finish(new ModelCallError('模型请求被中止', { kind: 'cancelled', retryable: false, phase: attempt?.headersReceived ? 'stream' : 'request' }));
  }
  if (cls === 'APIConnectionTimeoutError' || cls === 'TimeoutError') {
    return finish(new ModelCallError('模型请求超时（SDK timeout）', { kind: 'timeout', retryable: true, phase: attempt?.headersReceived ? 'stream' : 'request' }));
  }
  const status = Number.isInteger(err?.status) ? err.status : undefined;
  const haystack = errorHaystack(err);
  const detail = errorSnippet(sdkErrorMessage(err), apiKey, 400);
  const retryAfterMs = parseRetryAfterFromError(err);
  const phase = status !== undefined ? 'response' : attempt?.headersReceived ? 'stream' : 'request';
  const mk = (message, opts) =>
    finish(new ModelCallError(message, { ...opts, retryAfterMs: opts.retryAfterMs ?? retryAfterMs, phase: opts.phase ?? phase }));

  if (isContextOverflowMessage(haystack)) {
    return mk(`模型接口上下文超限${status !== undefined ? `（HTTP ${status}）` : ''}${detail ? `：${detail}` : ''}`, {
      kind: 'context',
      httpStatus: status,
      retryable: false,
      fallbackEligible: false,
    });
  }
  if (status === 400 && isStreamUnsupportedMessage(haystack)) {
    return mk(`模型接口不支持流式请求（HTTP 400）${detail ? `：${detail}` : ''}`, {
      kind: 'stream_unsupported',
      httpStatus: 400,
      retryable: false,
      fallbackEligible: false,
    });
  }
  if (status === 402 || (status === 429 && isQuotaDetail(haystack))) {
    return mk(`模型接口配额耗尽${status !== undefined ? `（HTTP ${status}）` : ''}${detail ? `：${detail}` : ''}`, {
      kind: 'quota',
      httpStatus: status,
      retryable: false,
    });
  }
  if (status !== undefined) {
    const c = classifyHttpStatus(status);
    return mk(`模型接口返回 HTTP ${status}${detail ? `：${detail}` : ''}`, {
      kind: c.kind,
      httpStatus: status,
      retryable: c.retryable,
    });
  }
  if (cls === 'SyntaxError' || /malformed server-sent event|unexpected token|json/i.test(haystack)) {
    return mk(`模型响应不是合法 JSON/SSE：${detail}`, { kind: 'bad_response', retryable: true, phase: 'stream' });
  }
  if (isQuotaDetail(haystack)) {
    return mk(`模型接口配额耗尽${detail ? `：${detail}` : ''}`, { kind: 'quota', retryable: false });
  }
  if (/(rate[ _-]?limit|too many requests|http\s*429\b|status\s*429\b|retry[_-]?after)/i.test(haystack)) {
    return mk(`模型接口限速${detail ? `：${detail}` : ''}`, { kind: 'rate_limit', retryable: true });
  }
  if (/(overloaded|service[ _-]?unavailable|server[ _-]?error|internal[ _-]?server|bad gateway|gateway[ _-]?timeout|http\s*5\d\d\b|status\s*5\d\d\b)/i.test(haystack)) {
    return mk(`模型服务暂时不可用${detail ? `：${detail}` : ''}`, { kind: 'http', retryable: true });
  }
  if (/(authentication|unauthorized|invalid[ _-]?api[ _-]?key|permission[ _-]?denied|forbidden|http\s*40[13]\b|status\s*40[13]\b)/i.test(haystack)) {
    return mk(`模型接口鉴权失败${detail ? `：${detail}` : ''}`, { kind: 'auth', retryable: false, fallbackEligible: false });
  }
  const codes = networkErrorCode(err);
  const networkLike =
    cls === 'APIConnectionError' ||
    err instanceof TypeError ||
    codes.some((c) => /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_|ERR_STREAM_PREMATURE_CLOSE)/.test(c)) ||
    /(fetch failed|socket hang up|terminated|other side closed|network|econnreset|econnrefused|etimedout|enotfound)/i.test(haystack);
  if (networkLike) {
    if (isConfigTlsError(err, haystack)) {
      return mk(`模型连接配置错误（TLS/证书/主机名校验）：${detail}`, { kind: 'config', retryable: false, fallbackEligible: false });
    }
    return mk(`模型请求失败：${detail}`, { kind: 'network', retryable: true });
  }
  return mk(`模型请求失败（未分类）：${detail}`, { kind: 'internal', retryable: false, fallbackEligible: false });
}

function validateCommon(opts, label) {
  const {
    baseUrl,
    model,
    apiKeyEnv = 'RSI_MODEL_KEY',
    maxOutputTokens = 64000,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    totalTimeoutMs = 0,
    stream = true,
    streamFallback = false,
    maxStreamBytes = DEFAULT_MAX_STREAM_BYTES,
    streamIncludeUsage = true,
  } = opts;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new ModelCallError(`${label}: baseUrl 必填`, { kind: 'config' });
  if (typeof model !== 'string' || model.trim() === '') throw new ModelCallError(`${label}: model 必填`, { kind: 'config' });
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv.trim() === '') throw new ModelCallError(`${label}: apiKeyEnv 必填`, { kind: 'config' });
  if (typeof maxOutputTokens !== 'number' || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) throw new ModelCallError(`${label}: maxOutputTokens 必须是正数`, { kind: 'config' });
  if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs <= 0) throw new ModelCallError(`${label}: connectTimeoutMs 必须是正整数`, { kind: 'config' });
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 0) throw new ModelCallError(`${label}: idleTimeoutMs 必须是非负整数`, { kind: 'config' });
  if (!Number.isInteger(totalTimeoutMs) || totalTimeoutMs < 0) throw new ModelCallError(`${label}: totalTimeoutMs 必须是非负整数`, { kind: 'config' });
  if (!Number.isInteger(maxStreamBytes) || maxStreamBytes <= 0) throw new ModelCallError(`${label}: maxStreamBytes 必须是正整数`, { kind: 'config' });
  if (typeof stream !== 'boolean') throw new ModelCallError(`${label}: stream 必须是布尔值`, { kind: 'config' });
  if (typeof streamFallback !== 'boolean') throw new ModelCallError(`${label}: streamFallback 必须是布尔值`, { kind: 'config' });
  // timeoutMs 已弃用并被忽略：不再作为总生成超时（迁移告警在配置层）。
  return {
    baseUrl: baseUrl.trim(),
    model,
    apiKeyEnv,
    maxOutputTokens,
    connectTimeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    stream,
    streamFallback,
    maxStreamBytes,
    streamIncludeUsage: streamIncludeUsage !== false,
  };
}

function resolveApiKey(opts, extras, apiKeyEnv) {
  return (typeof extras.apiKey === 'string' && extras.apiKey) || (typeof opts.apiKey === 'string' && opts.apiKey) || process.env[apiKeyEnv];
}

function sdkTimeoutFor(opts) {
  // SDK 要求 timeout 为正整数，且不能先于本地 watchdog 触发。
  const total = Number.isInteger(opts.totalTimeoutMs) ? opts.totalTimeoutMs : 0;
  return total > 0 ? Math.max(SDK_TIMEOUT_FLOOR_MS, total + 60000) : SDK_TIMEOUT_FLOOR_MS;
}

function annotateEmptyOrInterrupted(out) {
  if (!out.completed) {
    return new ModelCallError('模型流提前结束（未收到完成标记）', {
      kind: 'stream_interrupted',
      retryable: true,
      phase: 'stream',
      partialOutputChars: out.partialOutputChars,
    });
  }
  if (out.text.trim() === '' && out.toolCalls.length === 0) {
    const usage = isPlainObject(out.usage) && ((out.usage.input ?? 0) > 0 || (out.usage.output ?? 0) > 0) ? out.usage : undefined;
    return new ModelCallError('模型返回空响应', {
      kind: 'empty_response',
      retryable: true,
      phase: 'response',
      usage,
      usageEstimated: usage ? false : undefined,
      partialOutputChars: out.partialOutputChars,
    });
  }
  return null;
}

function responseMappingError(err, apiKey) {
  if (err instanceof ModelCallError && err.kind === 'format') {
    return new ModelCallError(redactKey(err.message, apiKey), {
      kind: 'bad_response',
      retryable: true,
      phase: 'response',
      cause: err,
    });
  }
  return err;
}

/**
 * OpenAI 兼容适配器（官方 openai SDK，默认 chat.completions streaming）。
 * @param {{baseUrl:string, model:string, apiKeyEnv?:string, apiKey?:string, maxOutputTokens?:number,
 *   connectTimeoutMs?:number, idleTimeoutMs?:number, totalTimeoutMs?:number, stream?:boolean,
 *   streamFallback?:boolean, maxStreamBytes?:number, streamIncludeUsage?:boolean, fetchImpl?:Function}} opts
 */
export function createOpenAIModel(opts = {}, extras = {}) {
  const cfg = validateCommon(opts, 'createOpenAIModel');
  const { baseUrl, model, apiKeyEnv, maxOutputTokens } = cfg;
  const baseURL = baseUrl.replace(/\/+$/, '');
  const endpoint = `${baseURL}/chat/completions`;
  const fetchImpl = extras.fetchImpl ?? opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ModelCallError('createOpenAIModel: fetchImpl 必须是函数', { kind: 'config' });
  const capabilities = getCapabilities(model, 'openai-compatible', opts.reasoning !== undefined ? { reasoning: opts.reasoning } : {});
  // OpenAI 推理模型（o1/o3/o4 等）要求 max_completion_tokens；其余模型仍用 max_tokens。
  const outputTokenField = capabilities.reasoning ? 'max_completion_tokens' : 'max_tokens';
  const sdkTimeout = sdkTimeoutFor(cfg);

  return {
    name: model,
    model,
    provider: 'openai-compatible',
    endpoint,
    capabilities,
    timeoutConfig: {
      stream: cfg.stream,
      connectTimeoutMs: cfg.stream ? cfg.connectTimeoutMs : null,
      idleTimeoutMs: cfg.stream ? cfg.idleTimeoutMs : null,
      totalTimeoutMs: cfg.totalTimeoutMs > 0 ? cfg.totalTimeoutMs : null,
    },
    async complete(req = {}, callOpts = {}) {
      const signal = callOpts.signal ?? req.signal;
      const apiKey = resolveApiKey(opts, extras, apiKeyEnv);
      if (typeof apiKey !== 'string' || apiKey.length === 0) throw new ModelCallError(`缺少模型 API key：请设置环境变量 ${apiKeyEnv}`, { kind: 'config', retryable: false });
      if (signal?.aborted) throw abortError('模型调用已取消');
      const effectiveMaxOutputTokens =
        Number.isInteger(req.maxOutputTokens) && req.maxOutputTokens > 0 ? req.maxOutputTokens : maxOutputTokens;
      const approximateInputTokens = Number.isFinite(req.approximateInputTokens) ? req.approximateInputTokens : undefined;
      let body;
      try {
        body = {
          model,
          messages: mapMessagesOpenAI(req.messages ?? [], req.system),
          [outputTokenField]: effectiveMaxOutputTokens,
        };
        const tools = toolsForOpenAI(req.tools);
        if (tools) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }
      } catch (err) {
        throw mapSdkError(err, { apiKey, signal });
      }

      const perform = async (streaming) => {
        const attempt = createAttempt({
          signal,
          connectTimeoutMs: streaming ? cfg.connectTimeoutMs : 0,
          idleTimeoutMs: streaming ? cfg.idleTimeoutMs : 0,
          totalTimeoutMs: cfg.totalTimeoutMs,
          maxStreamBytes: cfg.maxStreamBytes,
        });
        const acc = streaming ? createOpenAIStreamAccumulator() : null;
        try {
          const client = new OpenAI({
            apiKey,
            baseURL,
            organization: null,
            project: null,
            maxRetries: 0,
            timeout: sdkTimeout,
            fetch: wrapFetchWithAttempt(fetchImpl, attempt),
          });
          const requestBody = streaming
            ? { ...body, stream: true, ...(cfg.streamIncludeUsage ? { stream_options: { include_usage: true } } : {}) }
            : { ...body };
          let result;
          if (streaming) {
            const stream = await client.chat.completions.create(requestBody, { signal: attempt.signal });
            if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
              throw new ModelCallError('模型未返回流式响应（provider 可能不支持 stream）', { kind: 'bad_response', retryable: true, phase: 'response' });
            }
            for await (const chunk of stream) {
              if (chunk && chunk.error) {
                const e = new Error('模型流返回错误');
                e.error = chunk.error;
                throw e;
              }
              acc.onChunk(chunk);
            }
            if (attempt.timedOutKind || attempt.overLimit || attempt.externalAborted) {
              throw new ModelCallError('模型流被中止', { kind: 'network', retryable: true });
            }
            result = acc.result();
          } else {
            const raw = await client.chat.completions.create(requestBody, { signal: attempt.signal });
            try {
              result = mapOpenAIResponse(raw);
            } catch (e) {
              throw responseMappingError(e, apiKey);
            }
            result.completed = true;
            result.partialOutputChars = typeof result.text === 'string' ? result.text.length : 0;
          }
          const empty = annotateEmptyOrInterrupted(result);
          if (empty) throw empty;
          return result;
        } catch (err) {
          throw mapSdkError(err, {
            apiKey,
            attempt,
            signal,
            approximateInputTokens,
            partialTokens: acc ? acc.partialTokens() : 0,
            partialOutputChars: acc ? acc.partialOutputChars : typeof err?.partialOutputChars === 'number' ? err.partialOutputChars : 0,
            connectTimeoutMs: cfg.connectTimeoutMs,
            idleTimeoutMs: cfg.idleTimeoutMs,
            totalTimeoutMs: cfg.totalTimeoutMs,
          });
        } finally {
          attempt.cleanup();
        }
      };

      if (!cfg.stream) return await perform(false);
      try {
        return await perform(true);
      } catch (err) {
        if (cfg.streamFallback && err instanceof ModelCallError && err.kind === 'stream_unsupported') {
          const fallback = await perform(false);
          return { ...fallback, streamFallback: true };
        }
        throw err;
      }
    },
  };
}

/**
 * Anthropic 适配器（官方 @anthropic-ai/sdk，默认 messages streaming）。
 * baseUrl 约定为主机根（SDK 自动拼 /v1/messages）；为兼容旧配置，末尾的 /v1 会被去掉。
 */
export function createAnthropicModel(opts = {}, extras = {}) {
  const cfg = validateCommon(opts, 'createAnthropicModel');
  const { baseUrl, model, apiKeyEnv, maxOutputTokens } = cfg;
  const apiVersion = opts.apiVersion ?? opts.anthropicVersion ?? '2023-06-01';
  const trimmed = baseUrl.replace(/\/+$/, '');
  const baseURL = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
  const endpoint = `${baseURL}/v1/messages`;
  const fetchImpl = extras.fetchImpl ?? opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ModelCallError('createAnthropicModel: fetchImpl 必须是函数', { kind: 'config' });
  const sdkTimeout = sdkTimeoutFor(cfg);

  return {
    name: model,
    model,
    provider: 'anthropic',
    endpoint,
    capabilities: getCapabilities(model, 'anthropic'),
    timeoutConfig: {
      stream: cfg.stream,
      connectTimeoutMs: cfg.stream ? cfg.connectTimeoutMs : null,
      idleTimeoutMs: cfg.stream ? cfg.idleTimeoutMs : null,
      totalTimeoutMs: cfg.totalTimeoutMs > 0 ? cfg.totalTimeoutMs : null,
    },
    async complete(req = {}, callOpts = {}) {
      const signal = callOpts.signal ?? req.signal;
      const apiKey = resolveApiKey(opts, extras, apiKeyEnv);
      if (typeof apiKey !== 'string' || apiKey.length === 0) throw new ModelCallError(`缺少模型 API key：请设置环境变量 ${apiKeyEnv}`, { kind: 'config', retryable: false });
      if (signal?.aborted) throw abortError('模型调用已取消');
      const effectiveMaxOutputTokens =
        Number.isInteger(req.maxOutputTokens) && req.maxOutputTokens > 0 ? req.maxOutputTokens : maxOutputTokens;
      const approximateInputTokens = Number.isFinite(req.approximateInputTokens) ? req.approximateInputTokens : undefined;
      let body;
      try {
        const mapped = mapMessagesAnthropic(req.messages ?? [], req.system);
        body = {
          model,
          max_tokens: effectiveMaxOutputTokens,
          messages: mapped.messages,
        };
        if (mapped.system) body.system = mapped.system;
        const tools = toolsForAnthropic(req.tools);
        if (tools) body.tools = tools;
      } catch (err) {
        throw mapSdkError(err, { apiKey, signal });
      }

      const perform = async (streaming) => {
        const attempt = createAttempt({
          signal,
          connectTimeoutMs: streaming ? cfg.connectTimeoutMs : 0,
          idleTimeoutMs: streaming ? cfg.idleTimeoutMs : 0,
          totalTimeoutMs: cfg.totalTimeoutMs,
          maxStreamBytes: cfg.maxStreamBytes,
        });
        const acc = streaming ? createAnthropicStreamAccumulator() : null;
        try {
          const client = new Anthropic({
            apiKey,
            baseURL,
            maxRetries: 0,
            timeout: sdkTimeout,
            // 官方 SDK 1.20 把 apiKey 发成 Authorization: Bearer；Anthropic 兼容端点仍要求
            // x-api-key + anthropic-version（且不带 Authorization）。用 defaultHeaders 显式覆盖。
            defaultHeaders: { 'x-api-key': apiKey, Authorization: null, 'anthropic-version': apiVersion },
            fetch: wrapFetchWithAttempt(fetchImpl, attempt),
          });
          const requestBody = streaming ? { ...body, stream: true } : { ...body };
          let result;
          if (streaming) {
            const stream = await client.messages.create(requestBody, { signal: attempt.signal });
            if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
              throw new ModelCallError('模型未返回流式响应（provider 可能不支持 stream）', { kind: 'bad_response', retryable: true, phase: 'response' });
            }
            for await (const event of stream) {
              if (event && (event.type === 'error' || event.event === 'error')) {
                const e = new Error('模型流返回错误');
                e.error = event.error ?? event.data?.error ?? event;
                throw e;
              }
              if (!event || typeof event !== 'object') continue;
              acc.onEvent(event.type ?? event.event, event);
            }
            if (attempt.timedOutKind || attempt.overLimit || attempt.externalAborted) {
              throw new ModelCallError('模型流被中止', { kind: 'network', retryable: true });
            }
            result = acc.result();
          } else {
            const raw = await client.messages.create(requestBody, { signal: attempt.signal });
            try {
              result = mapAnthropicResponse(raw);
            } catch (e) {
              throw responseMappingError(e, apiKey);
            }
            result.completed = true;
            result.partialOutputChars = typeof result.text === 'string' ? result.text.length : 0;
          }
          const empty = annotateEmptyOrInterrupted(result);
          if (empty) throw empty;
          return result;
        } catch (err) {
          throw mapSdkError(err, {
            apiKey,
            attempt,
            signal,
            approximateInputTokens,
            partialTokens: acc ? acc.partialTokens() : 0,
            partialOutputChars: acc ? acc.partialOutputChars : typeof err?.partialOutputChars === 'number' ? err.partialOutputChars : 0,
            connectTimeoutMs: cfg.connectTimeoutMs,
            idleTimeoutMs: cfg.idleTimeoutMs,
            totalTimeoutMs: cfg.totalTimeoutMs,
          });
        } finally {
          attempt.cleanup();
        }
      };

      if (!cfg.stream) return await perform(false);
      try {
        return await perform(true);
      } catch (err) {
        if (cfg.streamFallback && err instanceof ModelCallError && err.kind === 'stream_unsupported') {
          const fallback = await perform(false);
          return { ...fallback, streamFallback: true };
        }
        throw err;
      }
    },
  };
}
