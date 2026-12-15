// M0 手写协议适配器（内置 fetch + 手写 SSE 解析）：保留作基线/对照与假服务器契约测试。
// 新代码默认走 sdk.mjs 的官方 SDK 适配器；这里不引入任何 SDK。

import {
  ModelCallError,
  abortError,
  isPlainObject,
  redactKey,
  errorSnippet,
  classifyHttpStatus,
  mapMessagesOpenAI,
  mapMessagesAnthropic,
  mapOpenAIResponse,
  mapAnthropicResponse,
  toolsForOpenAI,
  toolsForAnthropic,
  normalizeUsage,
  parseOpenAIFunctionArgs,
  mapOpenAIFinishReason,
  mapAnthropicFinishReason,
} from './convert.mjs';
import { getCapabilities } from './capabilities.mjs';

// ---------------------------------------------------------------------------
// HTTP / SSE 通用读取
// ---------------------------------------------------------------------------

function makeAttempt({ signal, timeoutMs, idleTimeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  let idleTimedOut = false;
  let externalAborted = false;
  const totalTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let idleTimer = null;
  const resetIdle = () => {
    if (!(idleTimeoutMs > 0)) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      controller.abort();
    }, idleTimeoutMs);
  };
  const onExternal = () => {
    externalAborted = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) onExternal();
    else signal.addEventListener('abort', onExternal, { once: true });
  }
  return {
    signal: controller.signal,
    resetIdle,
    cleanup() {
      clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (signal) signal.removeEventListener('abort', onExternal);
    },
    get timedOut() {
      return timedOut;
    },
    get idleTimedOut() {
      return idleTimedOut;
    },
    get externalAborted() {
      return externalAborted;
    },
  };
}

function attemptError(err, attempt, { signal, timeoutMs, idleTimeoutMs }) {
  if (attempt.externalAborted || signal?.aborted) return abortError('模型调用已取消');
  if (attempt.idleTimedOut) return new ModelCallError(`模型响应空闲超时（${idleTimeoutMs}ms）`, { kind: 'timeout', retryable: true });
  if (attempt.timedOut) return new ModelCallError(`模型请求超时（${timeoutMs}ms）`, { kind: 'timeout', retryable: true });
  if (err instanceof ModelCallError) return err;
  return new ModelCallError(`模型请求失败：${err?.message || String(err)}`, { kind: 'network', retryable: true, cause: err });
}

async function readTextBody(res, attempt, apiKey, errCtx) {
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) return typeof res.text === 'function' ? await res.text() : '';
  const decoder = new TextDecoder('utf-8');
  let text = '';
  try {
    for (;;) {
      attempt.resetIdle();
      const { done, value } = await reader.read();
      if (done) break;
      if (value) text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    throw attemptError(err, attempt, errCtx);
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

async function readSse(res, attempt, apiKey, errCtx, onEvent) {
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) throw new ModelCallError('模型返回了 SSE 但没有响应体', { kind: 'format' });
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let doneFlag = false;
  const processFrame = (frame) => {
    let eventName = '';
    const dataLines = [];
    for (const rawLine of frame.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) {
        let d = line.slice(5);
        if (d.startsWith(' ')) d = d.slice(1);
        dataLines.push(d);
      }
    }
    if (dataLines.length === 0) return;
    const data = dataLines.join('\n');
    if (data.trim() === '[DONE]') {
      doneFlag = true;
      return;
    }
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new ModelCallError(`SSE 数据帧不是合法 JSON：${errorSnippet(data, apiKey, 200)}`, { kind: 'format' });
    }
    onEvent(eventName, payload);
  };
  try {
    for (;;) {
      attempt.resetIdle();
      const { done, value } = await reader.read();
      if (done) break;
      if (value) buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (frame.trim() !== '') processFrame(frame);
        if (doneFlag) return;
      }
    }
    buffer += decoder.decode();
    buffer = buffer.replace(/\r\n/g, '\n');
    for (const frame of buffer.split('\n\n')) {
      if (frame.trim() !== '') processFrame(frame);
      if (doneFlag) break;
    }
  } catch (err) {
    throw attemptError(err, attempt, errCtx);
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

async function postJson({ fetchImpl, url, headers, body, attempt, errCtx, apiKey }) {
  let res;
  try {
    res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: attempt.signal });
  } catch (err) {
    throw attemptError(err, attempt, errCtx);
  }
  if (!res.ok) {
    let snippet = '';
    try {
      snippet = await readTextBody(res, attempt, apiKey, errCtx);
    } catch {
      /* 忽略读取失败 */
    }
    snippet = errorSnippet(snippet, apiKey);
    const cls = classifyHttpStatus(res.status);
    throw new ModelCallError(`模型接口返回 HTTP ${res.status}${snippet ? `：${snippet}` : ''}`, {
      kind: cls.kind,
      httpStatus: res.status,
      retryable: cls.retryable,
    });
  }
  return res;
}

function contentType(res) {
  try {
    return String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// OpenAI 兼容适配器（手写基线）
// ---------------------------------------------------------------------------

function openAIErrorMessage(err, attempt, errCtx, apiKey) {
  if (err instanceof ModelCallError) {
    return new ModelCallError(redactKey(err.message, apiKey), { kind: err.kind, httpStatus: err.httpStatus, retryable: err.retryable, cause: err.cause });
  }
  return attemptError(err, attempt, errCtx);
}

/**
 * @param {{baseUrl:string, model:string, apiKeyEnv?:string, maxOutputTokens?:number, timeoutMs?:number, idleTimeoutMs?:number, fetchImpl?:Function, apiKey?:string}} opts
 */
export function createLegacyOpenAIModel(opts = {}, extras = {}) {
  const { baseUrl, model, apiKeyEnv = 'RSI_MODEL_KEY', maxOutputTokens = 64000, timeoutMs = 60000, idleTimeoutMs = 30000 } = opts;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new ModelCallError('createLegacyOpenAIModel: baseUrl 必填', { kind: 'config' });
  if (typeof model !== 'string' || model.trim() === '') throw new ModelCallError('createLegacyOpenAIModel: model 必填', { kind: 'config' });
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv.trim() === '') throw new ModelCallError('createLegacyOpenAIModel: apiKeyEnv 必填', { kind: 'config' });
  if (typeof maxOutputTokens !== 'number' || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) throw new ModelCallError('createLegacyOpenAIModel: maxOutputTokens 必须是正数', { kind: 'config' });
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ModelCallError('createLegacyOpenAIModel: timeoutMs 必须是正数', { kind: 'config' });
  const fetchImpl = extras.fetchImpl ?? opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ModelCallError('当前运行时没有 fetch', { kind: 'config' });
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return {
    name: model,
    model,
    provider: 'openai-compatible',
    endpoint,
    capabilities: getCapabilities(model, 'openai-compatible'),
    async complete(req = {}, callOpts = {}) {
      const signal = callOpts.signal ?? req.signal;
      const apiKey = (typeof extras.apiKey === 'string' && extras.apiKey) || (typeof opts.apiKey === 'string' && opts.apiKey) || process.env[apiKeyEnv];
      if (typeof apiKey !== 'string' || apiKey.length === 0) throw new ModelCallError(`缺少模型 API key：请设置环境变量 ${apiKeyEnv}`, { kind: 'config', retryable: false });
      if (signal?.aborted) throw abortError('模型调用已取消');
      const attempt = makeAttempt({ signal, timeoutMs, idleTimeoutMs });
      const errCtx = { signal, timeoutMs, idleTimeoutMs };
      try {
        const effectiveMaxOutputTokens =
          Number.isInteger(req.maxOutputTokens) && req.maxOutputTokens > 0 ? req.maxOutputTokens : maxOutputTokens;
        const body = {
          model,
          messages: mapMessagesOpenAI(req.messages ?? [], req.system),
          max_tokens: effectiveMaxOutputTokens,
          stream: true,
        };
        const tools = toolsForOpenAI(req.tools);
        if (tools) {
          body.tools = tools;
          body.tool_choice = 'auto';
        }
        const res = await postJson({
          fetchImpl,
          url: endpoint,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body,
          attempt,
          errCtx,
          apiKey,
        });
        const ct = contentType(res);
        if (ct.includes('text/event-stream')) {
          let text = '';
          let finishRaw = null;
          const calls = new Map();
          const usageBox = { raw: null };
          await readSse(res, attempt, apiKey, errCtx, (eventName, payload) => {
            if (!isPlainObject(payload)) return;
            if (payload.error) {
              const msg = isPlainObject(payload.error) ? payload.error.message ?? JSON.stringify(payload.error) : String(payload.error);
              throw new ModelCallError(`模型流返回错误：${errorSnippet(msg, apiKey, 300)}`, { kind: 'http', retryable: false });
            }
            if (Array.isArray(payload.choices)) {
              for (const choice of payload.choices) {
                if (!isPlainObject(choice)) continue;
                const delta = isPlainObject(choice.delta) ? choice.delta : isPlainObject(choice.message) ? choice.message : {};
                if (typeof delta.content === 'string') text += delta.content;
                if (Array.isArray(delta.tool_calls)) {
                  for (const tc of delta.tool_calls) {
                    if (!isPlainObject(tc)) continue;
                    const idx = Number.isInteger(tc.index) ? tc.index : calls.size;
                    if (!calls.has(idx)) calls.set(idx, { callId: '', name: '', argumentParts: [] });
                    const cur = calls.get(idx);
                    if (typeof tc.id === 'string' && tc.id) cur.callId = tc.id;
                    const fn = isPlainObject(tc.function) ? tc.function : {};
                    if (typeof fn.name === 'string') cur.name += fn.name;
                    if (typeof fn.arguments === 'string') cur.argumentParts.push(fn.arguments);
                  }
                }
                if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishRaw = choice.finish_reason;
              }
            }
            if (payload.usage) usageBox.raw = payload.usage;
          });
          const toolCalls = [...calls.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([idx, c]) => {
              const parsed = parseOpenAIFunctionArgs(c.argumentParts.join(''));
              const out = { callId: c.callId || `call_${idx}`, name: c.name, ...parsed };
              return out;
            });
          return { text, toolCalls, usage: normalizeUsage(usageBox.raw), finishReason: mapOpenAIFinishReason(finishRaw, toolCalls) };
        }
        const raw = await readTextBody(res, attempt, apiKey, errCtx);
        let data;
        try {
          data = JSON.parse(raw);
        } catch (err) {
          throw new ModelCallError(`模型响应不是合法 JSON：${errorSnippet(err?.message || err, apiKey, 200)}`, { kind: 'format' });
        }
        return mapOpenAIResponse(data);
      } catch (err) {
        throw openAIErrorMessage(err, attempt, errCtx, apiKey);
      } finally {
        attempt.cleanup();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Anthropic 适配器（手写基线）
// ---------------------------------------------------------------------------

export function createLegacyAnthropicModel(opts = {}, extras = {}) {
  const { baseUrl, model, apiKeyEnv = 'RSI_MODEL_KEY', maxOutputTokens = 64000, timeoutMs = 60000, idleTimeoutMs = 30000 } = opts;
  const apiVersion = opts.apiVersion ?? opts.anthropicVersion ?? '2023-06-01';
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new ModelCallError('createLegacyAnthropicModel: baseUrl 必填', { kind: 'config' });
  if (typeof model !== 'string' || model.trim() === '') throw new ModelCallError('createLegacyAnthropicModel: model 必填', { kind: 'config' });
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv.trim() === '') throw new ModelCallError('createLegacyAnthropicModel: apiKeyEnv 必填', { kind: 'config' });
  if (typeof maxOutputTokens !== 'number' || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) throw new ModelCallError('createLegacyAnthropicModel: maxOutputTokens 必须是正数', { kind: 'config' });
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ModelCallError('createLegacyAnthropicModel: timeoutMs 必须是正数', { kind: 'config' });
  const fetchImpl = extras.fetchImpl ?? opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new ModelCallError('当前运行时没有 fetch', { kind: 'config' });
  const trimmed = baseUrl.replace(/\/+$/, '');
  const endpoint = trimmed.endsWith('/v1') ? `${trimmed}/messages` : `${trimmed}/v1/messages`;

  return {
    name: model,
    model,
    provider: 'anthropic',
    endpoint,
    capabilities: getCapabilities(model, 'anthropic'),
    async complete(req = {}, callOpts = {}) {
      const signal = callOpts.signal ?? req.signal;
      const apiKey = (typeof extras.apiKey === 'string' && extras.apiKey) || (typeof opts.apiKey === 'string' && opts.apiKey) || process.env[apiKeyEnv];
      if (typeof apiKey !== 'string' || apiKey.length === 0) throw new ModelCallError(`缺少模型 API key：请设置环境变量 ${apiKeyEnv}`, { kind: 'config', retryable: false });
      if (signal?.aborted) throw abortError('模型调用已取消');
      const attempt = makeAttempt({ signal, timeoutMs, idleTimeoutMs });
      const errCtx = { signal, timeoutMs, idleTimeoutMs };
      try {
        const effectiveMaxOutputTokens =
          Number.isInteger(req.maxOutputTokens) && req.maxOutputTokens > 0 ? req.maxOutputTokens : maxOutputTokens;
        const mapped = mapMessagesAnthropic(req.messages ?? [], req.system);
        const body = {
          model,
          max_tokens: effectiveMaxOutputTokens,
          messages: mapped.messages,
          stream: true,
        };
        if (mapped.system) body.system = mapped.system;
        const tools = toolsForAnthropic(req.tools);
        if (tools) body.tools = tools;
        const res = await postJson({
          fetchImpl,
          url: endpoint,
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': apiVersion,
          },
          body,
          attempt,
          errCtx,
          apiKey,
        });
        const ct = contentType(res);
        if (ct.includes('text/event-stream')) {
          let text = '';
          let stopReason = null;
          const usageBox = { input: 0, output: 0 };
          const blocks = new Map();
          await readSse(res, attempt, apiKey, errCtx, (eventName, payload) => {
            if (!isPlainObject(payload)) return;
            const type = eventName || payload.type;
            if (type === 'message_start') {
              const u = isPlainObject(payload.message?.usage) ? payload.message.usage : {};
              if (typeof u.input_tokens === 'number') usageBox.input = u.input_tokens;
              if (typeof u.output_tokens === 'number') usageBox.output = u.output_tokens;
              return;
            }
            if (type === 'content_block_start') {
              const idx = Number.isInteger(payload.index) ? payload.index : blocks.size;
              const cb = isPlainObject(payload.content_block) ? payload.content_block : {};
              if (cb.type === 'tool_use') {
                blocks.set(idx, { type: 'tool_use', id: cb.id, name: cb.name, input: isPlainObject(cb.input) ? cb.input : {}, partial: '' });
              } else {
                blocks.set(idx, { type: 'text', text: typeof cb.text === 'string' ? cb.text : '' });
              }
              return;
            }
            if (type === 'content_block_delta') {
              const idx = Number.isInteger(payload.index) ? payload.index : 0;
              const delta = isPlainObject(payload.delta) ? payload.delta : {};
              if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                const b = blocks.get(idx) ?? { type: 'text', text: '' };
                b.text = (b.text ?? '') + delta.text;
                blocks.set(idx, b);
              } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                const b = blocks.get(idx);
                if (b) b.partial += delta.partial_json;
              }
              return;
            }
            if (type === 'message_delta') {
              if (isPlainObject(payload.delta) && payload.delta.stop_reason !== undefined) stopReason = payload.delta.stop_reason;
              if (isPlainObject(payload.usage) && typeof payload.usage.output_tokens === 'number') usageBox.output = payload.usage.output_tokens;
              return;
            }
            if (type === 'error') {
              const errObj = isPlainObject(payload.error) ? payload.error : {};
              throw new ModelCallError(`模型流返回错误：${errorSnippet(errObj.message ?? JSON.stringify(payload), apiKey, 300)}`, { kind: 'http', retryable: false });
            }
          });
          const toolCalls = [];
          for (const [, b] of [...blocks.entries()].sort((a, b2) => a[0] - b2[0])) {
            if (b.type === 'text') text += b.text ?? '';
            else if (b.type === 'tool_use') {
              let input = b.input;
              if (b.partial && b.partial.trim() !== '') {
                try {
                  const parsed = JSON.parse(b.partial);
                  if (isPlainObject(parsed)) input = parsed;
                } catch {
                  const call = { callId: b.id || `call_${toolCalls.length}`, name: b.name || '', arguments: {}, argumentsRaw: b.partial };
                  toolCalls.push(call);
                  continue;
                }
              }
              toolCalls.push({ callId: b.id || `call_${toolCalls.length}`, name: b.name || '', arguments: isPlainObject(input) ? input : {} });
            }
          }
          return {
            text,
            toolCalls,
            usage: { input: usageBox.input, output: usageBox.output },
            finishReason: mapAnthropicFinishReason(stopReason, toolCalls),
          };
        }
        const raw = await readTextBody(res, attempt, apiKey, errCtx);
        let data;
        try {
          data = JSON.parse(raw);
        } catch (err) {
          throw new ModelCallError(`模型响应不是合法 JSON：${errorSnippet(err?.message || err, apiKey, 200)}`, { kind: 'format' });
        }
        return mapAnthropicResponse(data);
      } catch (err) {
        if (err instanceof ModelCallError) {
          throw new ModelCallError(redactKey(err.message, apiKey), { kind: err.kind, httpStatus: err.httpStatus, retryable: err.retryable, cause: err.cause });
        }
        throw attemptError(err, attempt, errCtx);
      } finally {
        attempt.cleanup();
      }
    },
  };
}
