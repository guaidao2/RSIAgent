// 流式模型调用的共享基础件（M1g）：每次尝试的 watchdog（连接/空闲/总墙钟与字节上限）
// 以及 OpenAI / Anthropic 流事件的纯累积器。不依赖任何 SDK，便于单测。
//
// 计时语义（docs/reliability-contract.md §4.2）：
// - connectTimeoutMs：从发起请求到响应头到达；
// - idleTimeoutMs：响应头之后，原始响应体连续无任何字节；
// - totalTimeoutMs：仅用户显式 >0 时启用，含生成时间；
// - maxStreamBytes：单次响应原始字节上限。

import {
  ModelCallError,
  abortError,
  isPlainObject,
  normalizeUsage,
  parseOpenAIFunctionArgs,
  mapOpenAIFinishReason,
  mapAnthropicFinishReason,
  estimateTextTokens,
} from './convert.mjs';

/**
 * 每次尝试一个 watchdog + AbortController。超时由 watchdog 主动 abort 当前尝试，
 * 调用方根据 timedOutKind / overLimit / externalAborted 分类错误（取消优先）。
 */
export function createAttempt({
  signal,
  connectTimeoutMs = 30000,
  idleTimeoutMs = 60000,
  totalTimeoutMs = 0,
  maxStreamBytes = 16 * 1024 * 1024,
} = {}) {
  const controller = new AbortController();
  let timedOutKind = null;
  let overLimit = false;
  let externalAborted = false;
  let headersReceived = false;
  let bytesReceived = 0;
  let connectTimer = null;
  let idleTimer = null;
  let totalTimer = null;

  const abortWith = (kind) => {
    if (!timedOutKind) timedOutKind = kind;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  };
  const clearTimer = (t) => {
    if (t) clearTimeout(t);
  };
  const startIdle = () => {
    clearTimer(idleTimer);
    idleTimer = null;
    if (!(idleTimeoutMs > 0) || timedOutKind) return;
    idleTimer = setTimeout(() => abortWith('idle'), idleTimeoutMs);
  };

  const onExternal = () => {
    externalAborted = true;
    try {
      controller.abort();
    } catch {
      /* ignore */
    }
  };
  if (signal) {
    if (signal.aborted) onExternal();
    else signal.addEventListener('abort', onExternal, { once: true });
  }
  if (connectTimeoutMs > 0 && !externalAborted) {
    connectTimer = setTimeout(() => abortWith('connect'), connectTimeoutMs);
  }
  if (totalTimeoutMs > 0 && !externalAborted) {
    totalTimer = setTimeout(() => abortWith('total'), totalTimeoutMs);
  }

  return {
    signal: controller.signal,
    phase: 'request',
    onHeaders() {
      if (headersReceived) return;
      headersReceived = true;
      this.phase = 'stream';
      clearTimer(connectTimer);
      connectTimer = null;
      if (!timedOutKind) startIdle();
    },
    /** 每收到一个原始响应体字节块调用；超过上限时 abort 并返回 false。 */
    onBytes(n) {
      if (!(n > 0)) return true;
      bytesReceived += n;
      if (maxStreamBytes > 0 && bytesReceived > maxStreamBytes) {
        overLimit = true;
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
        return false;
      }
      if (headersReceived && !timedOutKind) startIdle();
      return true;
    },
    onBodyEnd() {
      clearTimer(idleTimer);
      idleTimer = null;
      if (!timedOutKind) this.phase = 'done';
    },
    abort() {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    },
    cleanup() {
      clearTimer(connectTimer);
      clearTimer(idleTimer);
      clearTimer(totalTimer);
      connectTimer = null;
      idleTimer = null;
      totalTimer = null;
      if (signal) signal.removeEventListener('abort', onExternal);
    },
    get timedOutKind() {
      return timedOutKind;
    },
    get overLimit() {
      return overLimit;
    },
    get externalAborted() {
      return externalAborted;
    },
    get headersReceived() {
      return headersReceived;
    },
    get bytesReceived() {
      return bytesReceived;
    },
  };
}

/**
 * 用 attempt 包装 fetch：观察每个原始 Uint8Array（SSE 注释/心跳/usage 都算字节），
 * 刷新 idle、执行 maxStreamBytes；解析器只会读到原样的字节流，不被改变。
 */
export function wrapFetchWithAttempt(fetchImpl, attempt) {
  return async (url, init) => {
    if (attempt.externalAborted) throw abortError('模型调用已取消');
    const res = await fetchImpl(url, init);
    attempt.onHeaders();
    if (!res || !res.body || typeof res.body.getReader !== 'function') {
      attempt.onBodyEnd();
      return res;
    }
    const reader = res.body.getReader();
    const stream = new ReadableStream({
      async pull(controller) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch (err) {
          controller.error(err);
          return;
        }
        if (chunk.done) {
          attempt.onBodyEnd();
          controller.close();
          return;
        }
        if (chunk.value && chunk.value.byteLength !== undefined) {
          if (!attempt.onBytes(chunk.value.byteLength)) {
            controller.error(new ModelCallError('模型流超过 maxStreamBytes 上限', {
              kind: 'bad_response',
              retryable: false,
              streamOverLimit: true,
              retryStopped: 'stream_over_limit',
              phase: 'stream',
            }));
            return;
          }
        }
        controller.enqueue(chunk.value);
      },
      cancel(reason) {
        try {
          return reader.cancel(reason);
        } catch {
          return undefined;
        }
      },
    });
    return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

// ---------------------------------------------------------------------------
// 流事件累积器
// ---------------------------------------------------------------------------

/** OpenAI chat.completions chunk 累积器（delta.content / delta.tool_calls / usage / finish_reason）。 */
export function createOpenAIStreamAccumulator() {
  let text = '';
  let finishRaw = null;
  let usageRaw = null;
  let argumentChars = 0;
  const calls = new Map();
  const blockChars = new Map();
  return {
    onChunk(chunk) {
      if (!isPlainObject(chunk)) return;
      if (Array.isArray(chunk.choices)) {
        for (const choice of chunk.choices) {
          if (!isPlainObject(choice)) continue;
          const delta = isPlainObject(choice.delta)
            ? choice.delta
            : isPlainObject(choice.message)
              ? choice.message
              : {};
          if (typeof delta.content === 'string') {
            text += delta.content;
            blockChars.set('text', (blockChars.get('text') ?? 0) + delta.content.length);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              if (!isPlainObject(tc)) continue;
              const idx = Number.isInteger(tc.index) ? tc.index : calls.size;
              if (!calls.has(idx)) calls.set(idx, { callId: '', name: '', parts: [] });
              const cur = calls.get(idx);
              if (typeof tc.id === 'string' && tc.id) cur.callId = tc.id;
              const fn = isPlainObject(tc.function) ? tc.function : {};
              if (typeof fn.name === 'string') cur.name += fn.name;
              if (typeof fn.arguments === 'string') {
                cur.parts.push(fn.arguments);
                argumentChars += fn.arguments.length;
              }
            }
          }
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) finishRaw = choice.finish_reason;
        }
      }
      if (chunk.usage) usageRaw = chunk.usage;
    },
    get completed() {
      return finishRaw !== null;
    },
    get partialOutputChars() {
      return (blockChars.get('text') ?? 0) + argumentChars;
    },
    partialTokens() {
      let out = estimateTextTokens(text);
      for (const c of calls.values()) out += estimateTextTokens(c.parts.join('') + c.name);
      return out;
    },
    result() {
      const toolCalls = [...calls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([idx, c]) => {
          const parsed = parseOpenAIFunctionArgs(c.parts.join(''));
          return { callId: c.callId || `call_${idx}`, name: c.name, ...parsed };
        });
      return {
        text,
        toolCalls,
        usage: normalizeUsage(usageRaw),
        finishReason: mapOpenAIFinishReason(finishRaw, toolCalls),
        completed: finishRaw !== null,
        partialOutputChars: (blockChars.get('text') ?? 0) + argumentChars,
      };
    },
  };
}

/** Anthropic messages 流事件累积器（message_start、content_block_start/delta/stop、message_delta、message_stop）。 */
export function createAnthropicStreamAccumulator() {
  let text = '';
  let stopReason = null;
  let completed = false;
  let started = false;
  let usageRaw = {};
  const blocks = new Map();
  let argumentChars = 0;
  const mergeUsage = (u) => {
    if (!isPlainObject(u)) return;
    usageRaw = { ...usageRaw, ...u };
  };
  return {
    onEvent(eventName, payload) {
      if (!isPlainObject(payload)) return;
      const type = eventName || payload.type;
      if (type === 'message_start') {
        started = true;
        mergeUsage(payload.message?.usage);
        return;
      }
      if (type === 'content_block_start') {
        started = true;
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
        started = true;
        const idx = Number.isInteger(payload.index) ? payload.index : 0;
        const delta = isPlainObject(payload.delta) ? payload.delta : {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          const b = blocks.get(idx) ?? { type: 'text', text: '' };
          b.text = (b.text ?? '') + delta.text;
          blocks.set(idx, b);
        } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          const b = blocks.get(idx);
          if (b) {
            b.partial += delta.partial_json;
            argumentChars += delta.partial_json.length;
          }
        }
        return;
      }
      if (type === 'message_delta') {
        started = true;
        if (isPlainObject(payload.delta) && payload.delta.stop_reason !== undefined) stopReason = payload.delta.stop_reason;
        mergeUsage(payload.usage);
        return;
      }
      if (type === 'message_stop') {
        started = true;
        completed = true;
      }
    },
    get completed() {
      return completed;
    },
    get partialOutputChars() {
      let chars = argumentChars;
      for (const b of blocks.values()) if (b.type === 'text') chars += (b.text ?? '').length;
      return chars;
    },
    partialTokens() {
      let out = 0;
      for (const b of blocks.values()) {
        if (b.type === 'text') out += estimateTextTokens(b.text ?? '');
        else out += estimateTextTokens((b.partial ?? '') + (b.name ?? ''));
      }
      return out;
    },
    result() {
      const toolCalls = [];
      let fullText = '';
      for (const [, b] of [...blocks.entries()].sort((a, b2) => a[0] - b2[0])) {
        if (b.type === 'text') fullText += b.text ?? '';
        else if (b.type === 'tool_use') {
          let input = b.input;
          let argumentsRaw;
          if (b.partial && b.partial.trim() !== '') {
            try {
              const parsed = JSON.parse(b.partial);
              if (isPlainObject(parsed)) input = parsed;
              else argumentsRaw = b.partial;
            } catch {
              argumentsRaw = b.partial;
              input = {};
            }
          }
          const call = {
            callId: b.id || `call_${toolCalls.length}`,
            name: typeof b.name === 'string' ? b.name : '',
            arguments: isPlainObject(input) ? input : {},
          };
          if (argumentsRaw !== undefined) call.argumentsRaw = argumentsRaw;
          toolCalls.push(call);
        }
      }
      text = fullText;
      return {
        text: fullText,
        toolCalls,
        usage: normalizeUsage(usageRaw),
        finishReason: mapAnthropicFinishReason(stopReason, toolCalls),
        completed,
        partialOutputChars: argumentChars + fullText.length,
      };
    },
  };
}
