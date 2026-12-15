// 模型能力元数据（M0.6）：只做小而保守的已知模型表，未知模型回退到保守默认。
// 供压缩（contextWindow）与预算（maxTokens）使用；调用方可用配置覆盖任意字段。

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;

/** 保守默认：未知模型 1,000,000 上下文、不声明视觉/推理/缓存能力、maxTokens 交给配置。 */
const DEFAULT_CAPABILITIES = Object.freeze({
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: null,
  reasoning: false,
  vision: false,
  usage: Object.freeze({ cacheRead: false, cacheWrite: false, reasoning: false }),
});

// 只收常见模型族；不做大型模型目录。maxTokens 为模型输出上限的保守值。
const OPENAI_FAMILIES = [
  // DeepSeek Flash 即当前助手使用的模型：已知支持视觉；上下文 1,000,000、输出上限 64,000，其余保守沿用默认。
  { prefix: 'deepseek-flash', contextWindow: 1000000, maxTokens: 64000, reasoning: false, vision: true, cacheRead: false },
  { prefix: 'gpt-4o', contextWindow: 128000, maxTokens: 16384, reasoning: false, vision: true, cacheRead: true },
  { prefix: 'gpt-4.1', contextWindow: 1047576, maxTokens: 32768, reasoning: false, vision: true, cacheRead: true },
  { prefix: 'gpt-4-turbo', contextWindow: 128000, maxTokens: 4096, reasoning: false, vision: true, cacheRead: true },
  { prefix: 'gpt-4-', contextWindow: 8192, maxTokens: 4096, reasoning: false, vision: false, cacheRead: false },
  { prefix: 'gpt-3.5', contextWindow: 16385, maxTokens: 4096, reasoning: false, vision: false, cacheRead: false },
  { prefix: 'o1', contextWindow: 200000, maxTokens: 100000, reasoning: true, vision: true, cacheRead: true },
  { prefix: 'o3', contextWindow: 200000, maxTokens: 100000, reasoning: true, vision: true, cacheRead: true },
  { prefix: 'o4-mini', contextWindow: 200000, maxTokens: 100000, reasoning: true, vision: true, cacheRead: true },
];

const ANTHROPIC_FAMILIES = [
  { prefix: 'claude-3-5', contextWindow: 200000, maxTokens: 8192, reasoning: false, vision: true },
  { prefix: 'claude-3-7', contextWindow: 200000, maxTokens: 64000, reasoning: true, vision: true },
  { prefix: 'claude-3', contextWindow: 200000, maxTokens: 4096, reasoning: false, vision: true },
  { prefix: 'claude-sonnet-4', contextWindow: 200000, maxTokens: 64000, reasoning: true, vision: true },
  { prefix: 'claude-opus-4', contextWindow: 200000, maxTokens: 32000, reasoning: true, vision: true },
  { prefix: 'claude-haiku-4', contextWindow: 200000, maxTokens: 32000, reasoning: true, vision: true },
  { prefix: 'claude-2', contextWindow: 100000, maxTokens: 4096, reasoning: false, vision: false },
];

function findFamily(modelId, provider) {
  const id = String(modelId ?? '').trim().toLowerCase();
  if (!id) return null;
  const p = String(provider ?? '').toLowerCase();
  const anthropic = p === 'anthropic' || (p === '' && id.startsWith('claude'));
  if (anthropic) {
    if (!id.startsWith('claude')) return null;
    for (const f of ANTHROPIC_FAMILIES) if (id.startsWith(f.prefix)) return { ...f, cacheRead: true, cacheWrite: true };
    return null;
  }
  for (const f of OPENAI_FAMILIES) if (id.startsWith(f.prefix)) return { ...f, cacheWrite: false };
  return null;
}

/**
 * 返回模型能力元数据：
 * {contextWindow, maxTokens, reasoning, vision, usage:{cacheRead,cacheWrite,reasoning}}。
 * overrides 可覆盖任意字段（配置优先）：{contextWindow, maxTokens, maxOutputTokens, reasoning, vision, usage}。
 * maxTokens 为 null 表示调用方应回退到配置的 model.maxOutputTokens。
 */
export function getCapabilities(modelId, provider = 'openai-compatible', overrides = {}) {
  const known = findFamily(modelId, provider);
  const knownUsage = known
    ? { cacheRead: Boolean(known.cacheRead), cacheWrite: Boolean(known.cacheWrite), reasoning: Boolean(known.reasoning) }
    : { ...DEFAULT_CAPABILITIES.usage };
  const contextWindow = overrides.contextWindow ?? (known ? known.contextWindow : DEFAULT_CAPABILITIES.contextWindow);
  const maxTokens =
    overrides.maxTokens !== undefined
      ? overrides.maxTokens
      : known && known.maxTokens !== undefined
        ? known.maxTokens
        : overrides.maxOutputTokens ?? DEFAULT_CAPABILITIES.maxTokens;
  return {
    contextWindow,
    maxTokens,
    reasoning: overrides.reasoning ?? (known ? known.reasoning : DEFAULT_CAPABILITIES.reasoning),
    vision: overrides.vision ?? (known ? known.vision : DEFAULT_CAPABILITIES.vision),
    capability: known ? 'known' : 'unknown',
    usage: { ...knownUsage, ...(overrides.usage && typeof overrides.usage === 'object' ? overrides.usage : {}) },
  };
}
