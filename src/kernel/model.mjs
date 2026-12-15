// 模型适配层的公开入口：统一 ModelAdapter 接口与脚本化测试模型。
// M0.6 起两个真实 provider 使用官方 SDK（src/providers/sdk.mjs）；
// M0 手写 fetch/SSE 适配器保留为基线（src/providers/legacy.mjs）。
// 协议映射与错误类型在 src/providers/convert.mjs，能力元数据在 src/providers/capabilities.mjs。
// 密钥只从环境变量读取（apiKeyEnv 或显式 apiKey），不打印、不落账。

import {
  ModelCallError,
  abortError,
  normalizeUsage,
  isContextOverflowMessage,
  isContextOverflowError,
  mapMessagesOpenAI,
  mapMessagesAnthropic,
  mapOpenAIResponse,
  mapAnthropicResponse,
  toolsForOpenAI,
  toolsForAnthropic,
} from '../providers/convert.mjs';
import { createOpenAIModel, createAnthropicModel } from '../providers/sdk.mjs';
import { createLegacyOpenAIModel, createLegacyAnthropicModel } from '../providers/legacy.mjs';
import { getCapabilities } from '../providers/capabilities.mjs';

export {
  ModelCallError,
  abortError,
  normalizeUsage,
  isContextOverflowMessage,
  isContextOverflowError,
  mapMessagesOpenAI,
  mapMessagesAnthropic,
  mapOpenAIResponse,
  mapAnthropicResponse,
  toolsForOpenAI,
  toolsForAnthropic,
  createOpenAIModel,
  createAnthropicModel,
  createLegacyOpenAIModel,
  createLegacyAnthropicModel,
  getCapabilities,
};

/** 唯一工具 bash 的中性 schema（适配层负责转成各 provider 的 tools 形状）。 */
export const bashToolSchema = Object.freeze({
  name: 'bash',
  description:
    '在 bash 中执行一条短命令；内核记录 stdout/stderr 证据。' +
    '动作结束（包括正常退出）会清理整个进程组，不支持跨动作常驻后台进程（不要用 nohup/setsid 起服务）。',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: '要执行的 bash 命令' },
      cwd: { type: 'string', description: '可选，工作区内的工作目录（默认工作区根）' },
      timeoutMs: { type: 'number', description: '可选，超时毫秒（默认 120000，上限 600000）' },
    },
    required: ['command'],
  },
});

/**
 * 配置驱动的模型工厂：model.provider 决定适配器（openai-compatible | anthropic）。
 * 返回的适配器带 capabilities（getCapabilities 的保守结果）；配置覆盖由调用方按需合并。
 */
export function createModel(config = {}, extras = {}) {
  const provider = config.provider ?? 'openai-compatible';
  if (provider === 'openai-compatible' || provider === 'openai') return createOpenAIModel({ ...config, provider: undefined }, extras);
  if (provider === 'anthropic') return createAnthropicModel(config, extras);
  throw new ModelCallError(`未知模型 provider：${JSON.stringify(provider)}（支持 openai-compatible、anthropic）`, { kind: 'config' });
}

// ---------------------------------------------------------------------------
// 脚本化模型（仅测试）
// ---------------------------------------------------------------------------

function normalizeScriptedUsage(raw) {
  return normalizeUsage(raw);
}

export function createScriptedModel(responses = [], { name = 'scripted', provider = 'scripted' } = {}) {
  const queue = [...responses];
  const calls = [];
  const model = {
    name,
    model: name,
    provider,
    calls,
    remaining: () => queue.length,
    async complete(req = {}, callOpts = {}) {
      const { messages, tools, system } = req;
      const signal = callOpts.signal ?? req.signal;
      if (signal?.aborted) throw abortError('模型调用已取消');
      calls.push({
        system: system ?? '',
        messages: structuredClone(messages ?? []),
        tools: tools === undefined ? undefined : structuredClone(tools),
        maxOutputTokens: req.maxOutputTokens,
      });
      if (queue.length === 0) throw new ModelCallError('scripted model 响应队列已耗尽', { kind: 'scripted', retryable: false });
      let item = queue.shift();
      if (typeof item === 'function') item = await item({ messages, tools, system, signal });
      if (signal?.aborted) throw abortError('模型调用已取消');
      if (item instanceof Error) throw item;
      item = item ?? {};
      const rawCalls = Array.isArray(item.toolCalls) ? item.toolCalls : [];
      const toolCalls = rawCalls.map((tc, i) => {
        const out = {
          callId: typeof tc?.callId === 'string' && tc.callId ? tc.callId : typeof tc?.id === 'string' && tc.id ? tc.id : `call_${calls.length}_${i}`,
          name: tc?.name,
          arguments: tc?.arguments ?? {},
        };
        if (tc?.argumentsRaw !== undefined) out.argumentsRaw = tc.argumentsRaw;
        return out;
      });
      return {
        text: typeof item.text === 'string' ? item.text : '',
        toolCalls,
        finishReason: item.finishReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
        usage: normalizeScriptedUsage(item.usage),
      };
    },
  };
  return model;
}
