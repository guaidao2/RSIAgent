// provider 层共享：中性消息/工具/响应/usage 映射与统一错误类型。
// 不依赖任何 SDK，供 SDK 适配器（sdk.mjs）、手写基线适配器（legacy.mjs）与内核复用。

const FALLBACK_ELIGIBLE_KINDS = new Set([
  'connect_timeout',
  'idle_timeout',
  'stream_interrupted',
  'timeout',
  'network',
  'rate_limit',
  'http',
  'empty_response',
  'bad_response',
  'quota',
]);

export class ModelCallError extends Error {
  constructor(
    message,
    {
      kind = 'http',
      httpStatus,
      retryable = false,
      cause,
      retryAfterMs,
      fallbackEligible,
      phase,
      usage,
      usageEstimated,
      partialOutputChars,
      attemptKey,
      retryStopped,
      streamOverLimit,
    } = {},
  ) {
    super(message);
    this.name = 'ModelCallError';
    this.kind = kind;
    this.retryable = Boolean(retryable);
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
    if (cause !== undefined) this.cause = cause;
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
    this.fallbackEligible = fallbackEligible === undefined ? FALLBACK_ELIGIBLE_KINDS.has(kind) : Boolean(fallbackEligible);
    if (phase !== undefined) this.phase = phase;
    if (usage !== undefined) this.usage = usage;
    if (usageEstimated !== undefined) this.usageEstimated = Boolean(usageEstimated);
    if (partialOutputChars !== undefined) this.partialOutputChars = partialOutputChars;
    if (attemptKey !== undefined) this.attemptKey = attemptKey;
    if (retryStopped !== undefined) this.retryStopped = retryStopped;
    if (streamOverLimit !== undefined) this.streamOverLimit = Boolean(streamOverLimit);
  }
}

export function abortError(message = '操作已取消') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function redactKey(text, key) {
  if (!text || !key) return String(text ?? '');
  return String(text).split(key).join('***');
}

export function errorSnippet(text, key, max = 500) {
  return redactKey(String(text ?? ''), key)
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, max);
}

export function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return { kind: 'auth', retryable: false };
  if (status === 408) return { kind: 'timeout', retryable: true };
  if (status === 429) return { kind: 'rate_limit', retryable: true };
  if (status === 501 || status === 505) return { kind: 'http', retryable: false };
  if (status === 402) return { kind: 'quota', retryable: false };
  if (status >= 500) return { kind: 'http', retryable: true };
  return { kind: 'http', retryable: false };
}

const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|context window|maximum context|too many tokens|prompt is too long|input length|tokens?\s*>\s*\d+\s*maximum|exceeds?.{0,30}context|超出.{0,8}(上下文|窗口)|上下文.{0,8}(超长|超出)/i;

/** 两家（及常见兼容网关）上下文超限措辞的宽松匹配。 */
export function isContextOverflowMessage(text) {
  return CONTEXT_OVERFLOW_RE.test(String(text ?? ''));
}

const QUOTA_RE =
  /insufficient[_ ]quota|quota[_ ]exceeded|billing[_ ]hard[_ ]limit[_ ]reached|exceeded your current quota|insufficient quota|quota.*exceeded|billing.*limit/i;

/** 429/402 错误体是否表示配额耗尽（而不是可等待的限速）。 */
export function isQuotaDetail(text) {
  return QUOTA_RE.test(String(text ?? ''));
}

/** provider 明确表示不支持流式（或 stream 相关参数被拒）的 400 措辞。 */
export function isStreamUnsupportedMessage(text) {
  const s = String(text ?? '');
  if (!/stream/i.test(s)) return false;
  return /(not\s*support|unsupported|does\s*not\s*support|unknown (?:parameter|field|name|argument)|unrecognized|unexpected|invalid.*stream|stream.*(?:not|disabled|forbidden|unavailable))/i.test(s);
}

/** 与 estTokens 相同的字符启发式：ASCII 约 4 字符/token，非 ASCII 约 1 字符/token。 */
export function estimateTextTokens(text) {
  const s = String(text ?? '');
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

function headerGet(headers, name) {
  if (!headers) return undefined;
  try {
    if (typeof headers.get === 'function') {
      const v = headers.get(name);
      if (v !== null && v !== undefined) return v;
    }
  } catch {
    /* ignore */
  }
  if (typeof headers === 'object') {
    const want = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === want) {
        if (Array.isArray(v)) return v[0];
        return v;
      }
    }
  }
  return undefined;
}

function parseLooseDurationMs(text) {
  const s = String(text ?? '').trim();
  if (s === '') return undefined;
  // 纯数字按秒（宽松解析 provider 的 reset 字段）
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.ceil(Number(s) * 1000);
  const iso = Date.parse(s);
  if (Number.isFinite(iso)) {
    const delta = iso - Date.now();
    return delta > 0 ? delta : 0;
  }
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let total = 0;
  let matched = false;
  for (const m of s.matchAll(re)) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    total += unit === 'ms' ? n : unit === 's' ? n * 1000 : unit === 'm' ? n * 60000 : n * 3600000;
  }
  return matched ? Math.ceil(total) : undefined;
}

const RETRY_AFTER_RESET_HEADERS = [
  'x-ratelimit-reset-requests',
  'x-ratelimit-reset-tokens',
  'x-ratelimit-reset',
  'anthropic-ratelimit-requests-reset',
  'anthropic-ratelimit-tokens-reset',
  'anthropic-ratelimit-input-tokens-reset',
  'anthropic-ratelimit-output-tokens-reset',
];

/**
 * 解析 Retry-After（秒或 HTTP-date），其次尝试 provider 的等价重置字段。
 * 只返回数值毫秒；解析失败返回 undefined。绝不返回原始响应头文本。
 */
export function parseRetryAfterMs(headers, nowMs = Date.now()) {
  const raw = headerGet(headers, 'retry-after');
  if (raw !== undefined && raw !== null) {
    const s = String(raw).trim();
    if (/^\d+(?:\.\d+)?$/.test(s)) return Math.max(0, Math.ceil(Number(s) * 1000));
    const at = Date.parse(s);
    if (Number.isFinite(at)) {
      const delta = at - nowMs;
      return delta > 0 ? delta : 0;
    }
    return undefined;
  }
  for (const name of RETRY_AFTER_RESET_HEADERS) {
    const v = headerGet(headers, name);
    if (v === undefined || v === null) continue;
    const ms = parseLooseDurationMs(v);
    if (ms !== undefined) return ms;
  }
  return undefined;
}

/** 从 ModelCallError / SDK 错误对象（含嵌套错误体）判断是否上下文超限。 */
export function isContextOverflowError(err) {
  if (err === undefined || err === null) return false;
  if (typeof err !== 'object') return isContextOverflowMessage(err);
  const kind = String(err.kind ?? '').toLowerCase();
  if (kind.includes('context') || kind.includes('length')) return true;
  const parts = [err.message, err.code, err.type];
  const e = err.error;
  if (typeof e === 'string') parts.push(e);
  else if (isPlainObject(e)) {
    parts.push(e.message, e.code, e.type);
    if (isPlainObject(e.error)) parts.push(e.error.message, e.error.code, e.error.type);
  }
  if (isPlainObject(err.response)) {
    parts.push(err.response.message);
    if (isPlainObject(err.response.error)) parts.push(err.response.error.message, err.response.error.code, err.response.error.type);
  }
  return parts.some((p) => typeof p === 'string' && isContextOverflowMessage(p));
}

// ---------------------------------------------------------------------------
// 消息/工具形状转换
// ---------------------------------------------------------------------------

function collectSystem(system, messages) {
  const parts = [];
  if (typeof system === 'string' && system.trim() !== '') parts.push(system);
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (m && m.role === 'system' && typeof m.content === 'string' && m.content.trim() !== '') parts.push(m.content);
    }
  }
  return parts.join('\n\n');
}

function stringifyArgs(args) {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return '{}';
  }
}

function imageBlockFields(block, where) {
  if (typeof block.mimeType !== 'string' || block.mimeType.trim() === '' || typeof block.dataBase64 !== 'string' || block.dataBase64.length === 0) {
    throw new ModelCallError(`${where} 的 image 块缺少 mimeType/dataBase64`, { kind: 'format' });
  }
  return { mimeType: block.mimeType, dataBase64: block.dataBase64 };
}

/** 中性 ContentBlock[] → OpenAI content parts（文本 + image_url data URL）。 */
function openAIContentParts(content, where) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : String(content ?? '');
  return content.map((block, i) => {
    if (!isPlainObject(block)) throw new ModelCallError(`${where}[${i}] 不是内容块对象`, { kind: 'format' });
    if (block.type === 'text') return { type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') };
    if (block.type === 'image') {
      const { mimeType, dataBase64 } = imageBlockFields(block, `${where}[${i}]`);
      return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${dataBase64}` } };
    }
    throw new ModelCallError(`${where}[${i}].type 不支持：${JSON.stringify(block.type)}`, { kind: 'format' });
  });
}

function openAIAssistantText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => isPlainObject(b) && b.type === 'text')
      .map((b) => (typeof b.text === 'string' ? b.text : String(b.text ?? '')))
      .join('');
  }
  return '';
}

/**
 * OpenAI tool 消息的 content 只允许文本（SDK 类型约束）：数组里只保留 text 块，
 * 图像块由调用方拆到紧随其后的 user 消息。
 */
function openAIToolTextContent(content, where) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content : String(content ?? '');
  const parts = [];
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (!isPlainObject(block)) throw new ModelCallError(`${where}[${i}] 不是内容块对象`, { kind: 'format' });
    if (block.type === 'text') parts.push({ type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') });
    else if (block.type === 'image') continue;
    else throw new ModelCallError(`${where}[${i}].type 不支持：${JSON.stringify(block.type)}`, { kind: 'format' });
  }
  return parts.length > 0 ? parts : '';
}

/** 中性 ContentBlock[] → Anthropic content block（text / image base64 source）。 */
function anthropicContentBlock(block, where) {
  if (!isPlainObject(block)) throw new ModelCallError(`${where} 不是内容块对象`, { kind: 'format' });
  if (block.type === 'text') return { type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') };
  if (block.type === 'image') {
    const { mimeType, dataBase64 } = imageBlockFields(block, where);
    return { type: 'image', source: { type: 'base64', media_type: mimeType, data: dataBase64 } };
  }
  throw new ModelCallError(`${where}.type 不支持：${JSON.stringify(block.type)}`, { kind: 'format' });
}

function anthropicUserContent(content) {
  if (Array.isArray(content)) return content.map((b, i) => anthropicContentBlock(b, `content[${i}]`));
  return typeof content === 'string' ? content : String(content ?? '');
}

function anthropicToolResultContent(content) {
  if (Array.isArray(content)) return content.map((b, i) => anthropicContentBlock(b, `content[${i}]`));
  return typeof content === 'string' ? content : String(content ?? '');
}

function anthropicAssistantBlocks(content) {
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => isPlainObject(b) && b.type === 'text')
    .map((b) => ({ type: 'text', text: typeof b.text === 'string' ? b.text : String(b.text ?? '') }));
}

export function mapMessagesOpenAI(messages, system) {
  if (!Array.isArray(messages)) throw new ModelCallError('mapMessages: messages 必须是数组', { kind: 'format' });
  const out = [];
  const sys = collectSystem(system, messages);
  if (sys) out.push({ role: 'system', content: sys });
  // 连续一段 tool 消息结束后统一补一条 user 消息（图像/文本元数据），
  // 绝不在 tool 组中间插入 user，保证 assistant.tool_calls 与 tool 结果配对。
  const pendingToolImages = [];
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    const parts = pendingToolImages.flat();
    pendingToolImages.length = 0;
    out.push({ role: 'user', content: parts });
  };
  for (let idx = 0; idx < messages.length; idx += 1) {
    const m = messages[idx];
    if (!m || typeof m !== 'object') throw new ModelCallError(`messages[${idx}] 不合法`, { kind: 'format' });
    if (m.role !== 'tool') flushToolImages();
    switch (m.role) {
      case 'system':
        break;
      case 'user':
        out.push({ role: 'user', content: openAIContentParts(m.content, `messages[${idx}].content`) });
        break;
      case 'assistant': {
        const assistantText = openAIAssistantText(m.content);
        const msg = { role: 'assistant', content: assistantText.length > 0 ? assistantText : null };
        if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
          msg.tool_calls = m.toolCalls.map((tc, i) => ({
            id: typeof tc.callId === 'string' && tc.callId ? tc.callId : typeof tc.id === 'string' && tc.id ? tc.id : `call_${idx}_${i}`,
            type: 'function',
            function: { name: typeof tc.name === 'string' ? tc.name : '', arguments: stringifyArgs(tc.arguments) },
          }));
        } else if (msg.content === null) {
          msg.content = '';
        }
        out.push(msg);
        break;
      }
      case 'tool':
        out.push({
          role: 'tool',
          tool_call_id: typeof m.toolCallId === 'string' ? m.toolCallId : '',
          content: openAIToolTextContent(m.content, `messages[${idx}].content`),
        });
        // OpenAI Chat Completions 的 tool 消息 content 只接受文本；read_image 的文本元数据
        // 留在 tool 消息里，仅把 image 块暂存到当前连续 tool 组结束后的 user 消息（image_url），
        // 不重复复制 tool 文本/元数据全文。
        if (Array.isArray(m.content) && m.content.some((b) => isPlainObject(b) && b.type === 'image')) {
          const imageOnly = m.content.filter((b) => isPlainObject(b) && b.type === 'image');
          pendingToolImages.push(openAIContentParts(imageOnly, `messages[${idx}].content`));
        }
        break;
      default:
        throw new ModelCallError(`messages[${idx}].role 未知：${JSON.stringify(m.role)}`, { kind: 'format' });
    }
  }
  flushToolImages();
  return out;
}

function anthropicToolUseBlock(tc, idx, i) {
  let input = tc.arguments;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      input = isPlainObject(parsed) ? parsed : {};
    } catch {
      input = {};
    }
  }
  if (!isPlainObject(input)) input = {};
  return {
    type: 'tool_use',
    id: typeof tc.callId === 'string' && tc.callId ? tc.callId : typeof tc.id === 'string' && tc.id ? tc.id : `call_${idx}_${i}`,
    name: typeof tc.name === 'string' ? tc.name : '',
    input,
  };
}

export function mapMessagesAnthropic(messages, system) {
  if (!Array.isArray(messages)) throw new ModelCallError('mapMessages: messages 必须是数组', { kind: 'format' });
  const out = [];
  const sys = collectSystem(system, messages);
  for (let idx = 0; idx < messages.length; idx += 1) {
    const m = messages[idx];
    if (!m || typeof m !== 'object') throw new ModelCallError(`messages[${idx}] 不合法`, { kind: 'format' });
    switch (m.role) {
      case 'system':
        break;
      case 'user':
        out.push({ role: 'user', content: anthropicUserContent(m.content) });
        break;
      case 'assistant': {
        const blocks = anthropicAssistantBlocks(m.content);
        if (Array.isArray(m.toolCalls)) {
          m.toolCalls.forEach((tc, i) => blocks.push(anthropicToolUseBlock(tc, idx, i)));
        }
        out.push({ role: 'assistant', content: blocks.length > 0 ? blocks : '' });
        break;
      }
      case 'tool': {
        const block = {
          type: 'tool_result',
          tool_use_id: typeof m.toolCallId === 'string' ? m.toolCallId : '',
          content: anthropicToolResultContent(m.content),
        };
        const prev = out[out.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content.every((b) => b && b.type === 'tool_result')) {
          prev.content.push(block);
        } else {
          out.push({ role: 'user', content: [block] });
        }
        break;
      }
      default:
        throw new ModelCallError(`messages[${idx}].role 未知：${JSON.stringify(m.role)}`, { kind: 'format' });
    }
  }
  const result = { messages: out };
  if (sys) result.system = sys;
  return result;
}

export function toolsForOpenAI(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: t.inputSchema ?? { type: 'object', properties: {} },
    },
  }));
}

export function toolsForAnthropic(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    input_schema: t.inputSchema ?? { type: 'object', properties: {} },
  }));
}

// ---------------------------------------------------------------------------
// usage 与响应映射
// ---------------------------------------------------------------------------

function firstFiniteNumber(...vals) {
  for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v;
  return undefined;
}

/**
 * 把两家 usage 归一为 {input, output}；有缓存/推理用量时附带可选字段
 * （cacheRead/cacheWrite/reasoning），缺省不出现以保持账本向后兼容。
 *
 * 输入口径：input 是「总输入 token」。OpenAI 的 prompt_tokens 本身已含 cached tokens；
 * Anthropic 的 input_tokens 不含缓存，因此这里把 cache_creation_input_tokens +
 * cache_read_input_tokens 计入 input，同时用 cacheRead/cacheWrite 保留拆分。
 */
export function normalizeUsage(raw) {
  if (!isPlainObject(raw)) return { input: 0, output: 0 };
  const baseInput = firstFiniteNumber(raw.input_tokens, raw.prompt_tokens, raw.input) ?? 0;
  const cacheRead = firstFiniteNumber(
    raw.cache_read_input_tokens,
    raw.prompt_tokens_details && isPlainObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens : undefined,
    raw.cacheRead,
  );
  const cacheWrite = firstFiniteNumber(raw.cache_creation_input_tokens, raw.cacheWrite);
  const reasoning = firstFiniteNumber(
    raw.reasoning_tokens,
    raw.completion_tokens_details && isPlainObject(raw.completion_tokens_details) ? raw.completion_tokens_details.reasoning_tokens : undefined,
    raw.reasoning,
  );
  const anthropicInputShape =
    !('prompt_tokens' in raw) &&
    ('input_tokens' in raw || 'cache_read_input_tokens' in raw || 'cache_creation_input_tokens' in raw);
  const usage = {
    input: anthropicInputShape ? baseInput + (cacheRead ?? 0) + (cacheWrite ?? 0) : baseInput,
    output: firstFiniteNumber(raw.output_tokens, raw.completion_tokens, raw.output) ?? 0,
  };
  if (cacheRead !== undefined) usage.cacheRead = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite;
  if (reasoning !== undefined) usage.reasoning = reasoning;
  return usage;
}

export function parseOpenAIFunctionArgs(raw) {
  let args = {};
  let argumentsRaw;
  if (typeof raw === 'string') {
    if (raw.trim() === '') args = {};
    else {
      try {
        const parsed = JSON.parse(raw);
        if (isPlainObject(parsed)) args = parsed;
        else argumentsRaw = raw;
      } catch {
        argumentsRaw = raw;
      }
    }
  } else if (isPlainObject(raw)) {
    args = raw;
  } else if (raw !== undefined && raw !== null) {
    argumentsRaw = String(raw);
  }
  const out = { arguments: args };
  if (argumentsRaw !== undefined) out.argumentsRaw = argumentsRaw;
  return out;
}

export function mapOpenAIFinishReason(raw, toolCalls) {
  if (raw === 'length') return 'length';
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return 'tool_calls';
  if (raw === 'tool_calls' || raw === 'function_call') return 'tool_calls';
  if (raw === 'stop') return 'stop';
  return 'stop';
}

/** OpenAI chat/completions 非流式响应 → 统一 ModelResponse。 */
export function mapOpenAIResponse(data) {
  if (!isPlainObject(data)) throw new ModelCallError('模型响应不是 JSON 对象', { kind: 'format' });
  const choice = Array.isArray(data.choices) ? data.choices[0] : undefined;
  if (!isPlainObject(choice)) throw new ModelCallError('模型响应缺少 choices[0]', { kind: 'format' });
  const message = isPlainObject(choice.message) ? choice.message : {};
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : Array.isArray(message.toolCalls) ? message.toolCalls : [];
  const text = typeof message.content === 'string' ? message.content : message.content == null ? '' : String(message.content);
  const toolCalls = rawCalls.map((tc, i) => {
    const fn = isPlainObject(tc?.function) ? tc.function : {};
    const parsed = parseOpenAIFunctionArgs(fn.arguments ?? tc?.arguments);
    const callId = typeof tc?.id === 'string' && tc.id ? tc.id : typeof tc?.callId === 'string' && tc.callId ? tc.callId : `call_${i}`;
    return { callId, name: typeof fn.name === 'string' ? fn.name : typeof tc?.name === 'string' ? tc.name : '', ...parsed };
  });
  return {
    text,
    toolCalls,
    usage: normalizeUsage(data.usage),
    finishReason: mapOpenAIFinishReason(choice.finish_reason, toolCalls),
  };
}

export function mapAnthropicFinishReason(raw, toolCalls) {
  if (raw === 'max_tokens') return 'length';
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return 'tool_calls';
  if (raw === 'tool_use') return 'tool_calls';
  if (raw === 'end_turn' || raw === 'stop_sequence' || raw === 'pause_turn' || raw === 'refusal' || raw === 'model_context_window_exceeded') return 'stop';
  return 'stop';
}

function anthropicToolUseToCall(block, i) {
  let args = {};
  let argumentsRaw;
  if (isPlainObject(block.input)) args = block.input;
  else if (typeof block.input === 'string') {
    if (block.input.trim() === '') args = {};
    else {
      try {
        const parsed = JSON.parse(block.input);
        if (isPlainObject(parsed)) args = parsed;
        else argumentsRaw = block.input;
      } catch {
        argumentsRaw = block.input;
      }
    }
  }
  const call = {
    callId: typeof block.id === 'string' && block.id ? block.id : `call_${i}`,
    name: typeof block.name === 'string' ? block.name : '',
    arguments: args,
  };
  if (argumentsRaw !== undefined) call.argumentsRaw = argumentsRaw;
  return call;
}

/** Anthropic /v1/messages 非流式响应 → 统一 ModelResponse。 */
export function mapAnthropicResponse(data) {
  if (!isPlainObject(data)) throw new ModelCallError('模型响应不是 JSON 对象', { kind: 'format' });
  const blocks = Array.isArray(data.content) ? data.content : null;
  if (!blocks) throw new ModelCallError('Anthropic 响应缺少 content 数组', { kind: 'format' });
  let text = '';
  const toolCalls = [];
  for (const block of blocks) {
    if (!isPlainObject(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'tool_use') toolCalls.push(anthropicToolUseToCall(block, toolCalls.length));
  }
  return {
    text,
    toolCalls,
    usage: normalizeUsage(data.usage),
    finishReason: mapAnthropicFinishReason(data.stop_reason, toolCalls),
  };
}
