// 测试共用工具：所有临时文件只落在 <repo>/.tmp/ 下，用完清理。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TMP_ROOT = path.join(REPO_ROOT, '.tmp');
export const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'rsi.mjs');

export function makeTempDir(prefix) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${prefix}-`));
}

export function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    /* 清理失败不影响断言 */
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 在测试里临时设置环境变量，返回恢复函数。 */
export function setEnv(name, value) {
  const had = Object.prototype.hasOwnProperty.call(process.env, name);
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (had) process.env[name] = old;
    else delete process.env[name];
  };
}

/** 直接调用 runAgent 时使用的本地配置（RSI_HOME 指向测试临时目录，不碰用户主目录）。 */
export function localConfig(ws, overrides = {}) {
  const base = {
    rsiHome: path.join(ws, '.rsi-home'),
    model: { provider: 'openai-compatible', model: 'test-model', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'RSI_MODEL_KEY' },
  };
  const merge = (a, b) => {
    if (b === null || typeof b !== 'object' || Array.isArray(b) || a === null || typeof a !== 'object' || Array.isArray(a)) return b;
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in a ? merge(a[k], v) : v;
    return out;
  };
  return merge(base, overrides);
}

export function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
}
