// M1e 连接测试：只依赖 Node fetch，不进内核启动路径。不重试、不打印请求头；错误文本脱敏。
// 契约：docs/m1e-contract.md §2.5。
import { redactKey, errorSnippet } from './convert.mjs';

const DEFAULT_TIMEOUT_MS = 10000;

function baseResult(kind, message, extra = {}) {
  return { ok: kind === 'ok', kind, message, nextSteps: [], durationMs: 0, ...extra };
}

function nextStepsFor(kind, { provider, baseUrl, model }) {
  switch (kind) {
    case 'ok':
      return [];
    case 'auth':
      return ['检查 API key 是否正确、是否过期/被撤销', '确认使用的环境变量名（model.apiKeyEnv）与平台一致', '确认 baseUrl 与密钥所属平台匹配'];
    case 'not_found':
      return [`检查 baseUrl 是否正确（当前 ${baseUrl}）`, 'OpenAI 兼容地址通常以 /v1 结尾；Anthropic 用主机根', `确认模型名 ${model || '（未设置）'} 存在且账号可用`];
    case 'rate_limit':
      return ['配额/限流：稍后重试或稍后重试', '检查账号额度与速率限制'];
    case 'server':
      return ['服务端错误：稍后重试', '检查 baseUrl 指向的服务状态'];
    case 'network':
      return ['检查代理/DNS/TLS 设置与网络连通性', `确认 baseUrl 可从本机访问（${baseUrl}）`];
    case 'timeout':
      return ['连接测试超时：检查网络/代理或服务是否过慢，稍后重试'];
    case 'config':
      return ['检查 provider/baseUrl/model 配置是否完整（可运行 rsi config show）'];
    default:
      return ['检查配置后重试'];
  }
}

function classifyStatus(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404 || status === 405) return 'not_found';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'server';
  return 'not_found';
}

function anthropicRoot(baseUrl) {
  return String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '');
}

/**
 * 探测模型服务。返回 {ok, kind, status?, message, nextSteps, durationMs}。
 * opts: {config, apiKey, env?, timeoutMs?, fetchImpl?}；config 为标准化生效配置（或 {provider,baseUrl,model}）。
 */
export async function probeConfig({ config, apiKey, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = null } = {}) {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const started = Date.now();
  const m = config?.model ?? config ?? {};
  const provider = m.provider === 'openai' ? 'openai-compatible' : m.provider ?? 'openai-compatible';
  const baseUrl = typeof m.baseUrl === 'string' ? m.baseUrl.trim() : '';
  const model = typeof m.model === 'string' ? m.model.trim() : '';
  const key = typeof apiKey === 'string' && apiKey.length > 0 ? apiKey : typeof env?.[m.apiKeyEnv] === 'string' ? env[m.apiKeyEnv] : '';
  const fail = (kind, message, extra = {}) => {
    const safe = errorSnippet(redactKey(String(message ?? ''), key), key, 400);
    return {
      ok: false,
      kind,
      ...extra,
      message: safe,
      nextSteps: nextStepsFor(kind, { provider, baseUrl, model }),
      durationMs: Math.max(0, Date.now() - started),
    };
  };
  if (!baseUrl || !model) return fail('config', '缺少 baseUrl 或 model，无法测试连接');
  if (!key) return fail('config', `缺少 API key（环境变量 ${m.apiKeyEnv ?? 'RSI_MODEL_KEY'} 为空）`);
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return fail('config', `baseUrl 不是合法 URL：${baseUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fail('config', `baseUrl 必须是 http/https：${baseUrl}`);
  if (typeof fetchFn !== 'function') return fail('network', '当前运行时没有 fetch');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  const request = async (url, init) => {
    const res = await fetchFn(url, { ...init, signal: ac.signal });
    const text = await res.text().catch(() => '');
    return { status: res.status, text };
  };
  try {
    if (provider === 'anthropic') {
      const root = anthropicRoot(baseUrl);
      const headers = { 'x-api-key': key, 'anthropic-version': m.anthropicVersion ?? '2023-06-01' };
      const getUrl = `${root}/v1/models`;
      let r = await request(getUrl, { method: 'GET', headers });
      if (r.status === 404 || r.status === 405) {
        r = await request(`${root}/v1/messages`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
        });
        if (r.status >= 200 && r.status < 300) {
          return { ok: true, kind: 'ok', status: r.status, message: '连接成功（回退到 /v1/messages，可能产生少量费用）', nextSteps: [], durationMs: Math.max(0, Date.now() - started) };
        }
      }
      if (r.status >= 200 && r.status < 300) {
        return { ok: true, kind: 'ok', status: r.status, message: '连接成功（GET /v1/models）', nextSteps: [], durationMs: Math.max(0, Date.now() - started) };
      }
      const kind = classifyStatus(r.status);
      return fail(kind, `连接测试失败（HTTP ${r.status}）：${r.text.slice(0, 200)}`, { status: r.status });
    }
    // openai-compatible
    const base = baseUrl.replace(/\/+$/, '');
    const headers = { Authorization: `Bearer ${key}` };
    let r = await request(`${base}/models`, { method: 'GET', headers });
    if (r.status === 404 || r.status === 405) {
      r = await request(`${base}/chat/completions`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
      });
      if (r.status >= 200 && r.status < 300) {
        return { ok: true, kind: 'ok', status: r.status, message: '连接成功（回退到 /chat/completions，可能产生少量费用）', nextSteps: [], durationMs: Math.max(0, Date.now() - started) };
      }
    }
    if (r.status >= 200 && r.status < 300) {
      return { ok: true, kind: 'ok', status: r.status, message: '连接成功（GET /models）', nextSteps: [], durationMs: Math.max(0, Date.now() - started) };
    }
    const kind = classifyStatus(r.status);
    return fail(kind, `连接测试失败（HTTP ${r.status}）：${r.text.slice(0, 200)}`, { status: r.status });
  } catch (err) {
    if (err?.name === 'AbortError' || ac.signal.aborted) return fail('timeout', `连接测试超时（${timeoutMs}ms）`);
    return fail('network', err?.message ?? String(err));
  } finally {
    clearTimeout(timer);
  }
}

export { DEFAULT_TIMEOUT_MS };
