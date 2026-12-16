// 只读投影：`rsi config show --json` 的载荷构建（脱敏）。
// 只经共享配置层只读加载；返回的 config 中任何 apiKey 只以 *** 出现，绝不返回真实密钥。
// 写入（config set/unset）不在此模块，仍走 src/cli/config-cli.mjs 的 CLI/确认路径。
import { loadConfigLayers, maskConfig } from '../kernel/config.mjs';

export const CONFIG_SHOW_SCHEMA = 'rsi.config/1';

/**
 * 构建 `rsi config show --json` 的载荷（只读、脱敏）。
 * 参数与 CLI 语义对齐：cwd 用于解析相对 configPath（CLI 用 process.cwd()；TUI 插件用自身 cwd=workspace）。
 */
export async function buildConfigShowProjection({ env = process.env, rsiHome = undefined, configPath = undefined, cwd = process.cwd(), installRoot = null } = {}) {
  const res = await loadConfigLayers({ cwd, rsiHome, configPath, env, flags: {}, installRoot });
  const masked = maskConfig(
    { ...res.config, model: { ...(res.config.model ?? {}), ...(res.secret.mode === 'inline' ? { apiKey: '***' } : {}) } },
    { apiKeySet: res.secret.found },
  );
  const out = {
    schema: CONFIG_SHOW_SCHEMA,
    ok: true,
    rsiHome: res.rsiHome,
    config: masked,
    sources: res.sources,
    warnings: res.warnings,
    missing: res.missing,
    files: res.files,
    m1aSource: res.m1aSource,
    credential: { found: res.secret.found, mode: res.secret.mode, apiKeyEnv: res.secret.apiKeyEnv, apiKeySet: res.secret.mode === 'inline' },
  };
  return out;
}
