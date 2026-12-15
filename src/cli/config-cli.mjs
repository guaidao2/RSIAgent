// rsi config show|get|set|unset（M1e）：只经共享配置层读取/校验/脱敏/落盘。
// 契约：docs/m1e-contract.md §2.7。输出 JSON schema:"rsi.config/1"；密钥只以 *** 出现。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfigLayers, applyConfigPatch, maskConfig, ConfigError } from '../kernel/config.mjs';

const SCHEMA = 'rsi.config/1';
const MAX_STDIN_JSON_BYTES = 256 * 1024;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export class ConfigCliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigCliUsageError';
    this.exitCode = 2;
  }
}

function parseArgs(args, { value = [], multi = [], bool = [] } = {}) {
  const valueSet = new Set([...value, ...multi]);
  const multiSet = new Set(multi);
  const boolSet = new Set(bool);
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    let a = args[i];
    let inline;
    if (a.startsWith('--') && a.includes('=')) {
      const idx = a.indexOf('=');
      inline = a.slice(idx + 1);
      a = a.slice(0, idx);
    }
    if (a === '--help' || a === '-h') {
      out.help = true;
      continue;
    }
    if (boolSet.has(a)) {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') throw new ConfigCliUsageError(`选项 ${a} 不接受参数`);
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = inline === undefined ? true : inline === 'true';
      continue;
    }
    if (valueSet.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        if (i + 1 >= args.length) throw new ConfigCliUsageError(`选项 ${a} 缺少参数`);
        v = args[i + 1];
        i += 1;
      }
      const key = a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
      if (multiSet.has(a)) {
        if (!Array.isArray(out[key])) out[key] = [];
        out[key].push(v);
      } else out[key] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') throw new ConfigCliUsageError(`未知选项：${a}`);
    out._.push(a);
  }
  return out;
}

function toCamel(flag) {
  return flag.replace(/^--/, '').replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

function getDotted(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setDotted(obj, dotted, value) {
  const parts = String(dotted).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur[parts[i]] === null || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function parseValue(raw) {
  const s = String(raw);
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function configUsage() {
  return `用法:
  rsi config show [--json] [--rsi-home <dir>] [--config <file>]    生效配置 + 来源 + 告警 + 文件（密钥仅 ***，只读）
  rsi config get <dotted.path> [--json] [--rsi-home <dir>]         读取单个字段（密钥路径输出 ***）
  rsi config set <dotted.path> <value> [--dry-run] [--test-connection] [--json] [--rsi-home <dir>]
  rsi config set --stdin-json [--dry-run] [--test-connection] [--json] [--rsi-home <dir>]
                                    补丁经 stdin 传入（可含 model.apiKey），校验/连接测试/diff 后原子写入
  rsi config unset <dotted.path> [--dry-run] [--json] [--rsi-home <dir>]
写入 <RSI_HOME>/config.json（0600）；密钥只接受 --stdin-json 或 rsi setup，不能作为位置参数。
`;
}

async function cmdShow(rest, deps) {
  const flags = parseArgs(rest, { value: ['--rsi-home', '--config'], bool: ['--json'] });
  if (flags.help) return printText(configUsage());
  if (flags._.length > 0) throw new ConfigCliUsageError(`config show 不接受位置参数：${flags._.join(' ')}`);
  const env = deps.env ?? process.env;
  const res = await loadConfigLayers({ cwd: process.cwd(), rsiHome: flags.rsiHome, configPath: flags.config, env, flags: {}, installRoot: deps.installRoot ?? null });
  const masked = maskConfig({ ...res.config, model: { ...(res.config.model ?? {}), ...(res.secret.mode === 'inline' ? { apiKey: '***' } : {}) } }, { apiKeySet: res.secret.found });
  const out = {
    schema: SCHEMA,
    ok: true,
    rsiHome: res.rsiHome,
    config: masked,
    sources: res.sources,
    warnings: res.warnings,
    missing: res.missing,
    files: res.files,
    m1aSource: res.m1aSource,
    credential: { found: res.secret.found, mode: res.secret.mode, apiKeyEnv: res.secret.apiKeyEnv, apiKeySet: res.secret.mode === 'inline' },
    secret: undefined,
  };
  delete out.secret;
  if (flags.json) {
    printJson(out);
    return 0;
  }
  const c = masked;
  process.stdout.write(`配置（生效值；密钥脱敏）\n`);
  process.stdout.write(`  model.provider: ${c.model.provider}\n  model.baseUrl: ${c.model.baseUrl || '（未设置）'}\n  model.model: ${c.model.model || '（未设置）'}\n`);
  process.stdout.write(`  model.contextWindow: ${c.model.contextWindow}  model.maxOutputTokens: ${c.model.maxOutputTokens}\n`);
  process.stdout.write(`  凭据: ${res.secret.found ? `已设置（${res.secret.mode}; apiKeyEnv=${res.secret.apiKeyEnv}）` : '未设置'}${res.secret.mode === 'inline' ? '  apiKey=***' : ''}\n`);
  process.stdout.write(`  budget: mode=${c.budget.mode} maxTurns=${c.budget.maxTurns} maxActions=${c.budget.maxActions} wallClockMs=${c.budget.wallClockMs}\n`);
  process.stdout.write(`  image: maxOriginalBytes=${c.image.maxOriginalBytes} maxPixels=${c.image.maxPixels} maxLongEdge=${c.image.maxLongEdge} maxOutputBytes=${c.image.maxOutputBytes}\n`);
  process.stdout.write(`  ui: color=${c.ui.color} refreshMs=${c.ui.refreshMs} eventWindow=${c.ui.eventWindow} actionWindow=${c.ui.actionWindow}\n`);
  process.stdout.write(`  fork: maxDepth=${c.fork.maxDepth} maxTotalPerTree=${c.fork.maxTotalPerTree} allowUnlimited=${c.fork.allowUnlimited}\n`);
  process.stdout.write(`  文件:\n${res.files.map((f) => `    ${f.path}（${f.exists ? f.format : '不存在'}${f.mode != null ? `，mode ${f.mode.toString(8)}` : ''}）`).join('\n')}\n`);
  if (res.missing.length > 0) process.stdout.write(`  缺失: ${res.missing.join(', ')}\n`);
  for (const w of res.warnings) process.stdout.write(`  告警[${w.code}] ${w.field ?? ''}: ${w.message}\n`);
  return 0;
}

async function cmdGet(rest, deps) {
  const flags = parseArgs(rest, { value: ['--rsi-home', '--config'], bool: ['--json'] });
  if (flags.help) return printText(configUsage());
  if (flags._.length !== 1) throw new ConfigCliUsageError('config get 需要且仅需要一个 dotted.path');
  const dotted = flags._[0];
  const env = deps.env ?? process.env;
  const res = await loadConfigLayers({ cwd: process.cwd(), rsiHome: flags.rsiHome, configPath: flags.config, env, flags: {}, installRoot: deps.installRoot ?? null });
  let value;
  if (dotted === 'model.apiKey') value = res.secret.found ? '***' : null;
  else if (dotted === 'model.apiKeySet') value = res.secret.found;
  else if (dotted === 'model.apiKeyEnv') value = res.config.model.apiKeyEnv;
  else value = getDotted(maskConfig(res.config), dotted);
  if (flags.json) {
    printJson({ schema: SCHEMA, ok: true, path: dotted, value: value === undefined ? null : value });
  } else if (value === undefined) {
    process.stdout.write('null\n');
  } else if (typeof value === 'string') process.stdout.write(`${value}\n`);
  else process.stdout.write(`${JSON.stringify(value)}\n`);
  return 0;
}

async function cmdSet(rest, deps) {
  const flags = parseArgs(rest, { value: ['--rsi-home', '--config'], bool: ['--json', '--dry-run', '--test-connection', '--stdin-json'] });
  if (flags.help) return printText(configUsage());
  if (flags.config !== undefined) throw new ConfigCliUsageError('config set 只写 <RSI_HOME>/config.json；不接受 --config（用 --rsi-home 指定目录）');
  const env = deps.env ?? process.env;
  const home = flags.rsiHome ?? env.RSI_HOME;
  let patch;
  let asJson = Boolean(flags.json || flags.stdinJson);
  if (flags.stdinJson) {
    if (flags._.length > 0) throw new ConfigCliUsageError('config set --stdin-json 不接受位置参数');
    const chunks = [];
    let total = 0;
    for await (const chunk of deps.input ?? process.stdin) {
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += b.length;
      if (total > MAX_STDIN_JSON_BYTES) {
        return failResult(asJson, { code: 'config_too_large', message: `--stdin-json 补丁超过 256 KiB 上限（${total} 字节）` }, 2);
      }
      chunks.push(b);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      patch = JSON.parse(raw);
    } catch (err) {
      return failResult(asJson, { code: 'config_invalid', message: `--stdin-json 不是合法 JSON：${err.message}` }, 2);
    }
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      return failResult(asJson, { code: 'config_invalid', message: '--stdin-json 顶层必须是 JSON 对象' }, 2);
    }
  } else {
    if (flags._.length !== 2) throw new ConfigCliUsageError('config set 需要 <dotted.path> <value>（或 --stdin-json 从 stdin 读补丁）');
    const [dotted, rawValue] = flags._;
    if (dotted === 'model.apiKey' || dotted.startsWith('model.apiKey.')) {
      return failResult(asJson, { code: 'secret_positional_rejected', message: 'model.apiKey 不能作为位置参数传入；请用 --stdin-json（从 stdin 读）或 rsi setup --api-key-stdin' }, 2);
    }
    patch = {};
    setDotted(patch, dotted, parseValue(rawValue));
  }
  // 凭据模式互斥：只给 apiKey 时自动移除现有 apiKeyEnv（反之亦然），与 setup 一致；diff 会显示移除与新增。
  const removePaths = [];
  if (isPlainObject(patch) && isPlainObject(patch.model)) {
    const hasKey = hasOwn(patch.model, 'apiKey');
    const hasEnv = hasOwn(patch.model, 'apiKeyEnv');
    if (hasKey && !hasEnv) removePaths.push('model.apiKeyEnv');
    else if (hasEnv && !hasKey) removePaths.push('model.apiKey');
  }
  let res;
  try {
    res = await applyConfigPatch({ patch, rsiHome: home, env, dryRun: Boolean(flags.dryRun), testConnection: Boolean(flags.testConnection), installRoot: deps.installRoot ?? null, removePaths });
  } catch (err) {
    if (err instanceof ConfigError) return failResult(asJson, { code: err.code, message: err.message }, 2);
    throw err;
  }
  if (!res.ok) {
    const out = { schema: SCHEMA, ok: false, file: res.file, diff: res.diff ?? [], warnings: res.warnings ?? [], test: res.test ?? null, error: res.error ?? { code: 'config_invalid', message: '未知错误' } };
    if (asJson) printJson(out);
    else process.stderr.write(`配置错误：${res.error?.message ?? '未知错误'}${res.test?.nextSteps?.length ? `\n下一步：${res.test.nextSteps.join('；')}` : ''}\n`);
    return res.error?.code === 'connection_test_failed' ? 1 : 2;
  }
  const out = { schema: SCHEMA, ok: true, file: res.file, diff: res.diff, warnings: res.warnings, ...(res.test !== undefined ? { test: res.test } : {}), ...(flags.dryRun ? { dryRun: true } : {}) };
  if (asJson) printJson(out);
  else {
    if (flags.dryRun) process.stdout.write(`（dry-run，未写入）${res.file}\n`);
    else process.stdout.write(`已写入配置：${res.file}\n`);
    for (const d of res.diff) process.stdout.write(`  ${d.path}: ${JSON.stringify(d.from)} → ${JSON.stringify(d.to)}\n`);
    for (const w of res.warnings) process.stdout.write(`告警[${w.code}] ${w.message}\n`);
    if (res.test) process.stdout.write(`连接测试：${res.test.ok ? '成功' : '失败'}（${res.test.kind}）\n`);
    if (!flags.dryRun) process.stdout.write('下一次 rsi run / rsi tui 生效。\n');
  }
  return 0;
}

async function cmdUnset(rest, deps) {
  const flags = parseArgs(rest, { value: ['--rsi-home', '--config'], bool: ['--json', '--dry-run'] });
  if (flags.help) return printText(configUsage());
  if (flags._.length !== 1) throw new ConfigCliUsageError('config unset 需要且仅需要一个 dotted.path');
  if (flags.config !== undefined) throw new ConfigCliUsageError('config unset 只写 <RSI_HOME>/config.json；不接受 --config（用 --rsi-home 指定目录）');
  const dotted = flags._[0];
  const env = deps.env ?? process.env;
  const homeDir = path.resolve(flags.rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi'));
  const jsonFile = path.join(homeDir, 'config.json');
  const yamlFiles = ['config.yaml', 'config.yml'].map((n) => path.join(homeDir, n)).filter((f) => fs.existsSync(f));
  if (!fs.existsSync(jsonFile) && yamlFiles.length === 0) {
    // 没有配置时 unset 是 no-op：不创建 <RSI_HOME>/config.json。
    const out = { schema: SCHEMA, ok: true, file: jsonFile, diff: [], warnings: [], noop: true };
    if (flags.json) printJson(out);
    else process.stdout.write(`配置不存在，无需 unset：${jsonFile}
`);
    return 0;
  }
  const res = await applyConfigPatch({ patch: {}, removePaths: [dotted], rsiHome: flags.rsiHome, env, dryRun: Boolean(flags.dryRun), installRoot: deps.installRoot ?? null });
  const asJson = Boolean(flags.json);
  if (!res.ok) {
    const out = { schema: SCHEMA, ok: false, file: res.file, diff: [], warnings: [], error: res.error };
    if (asJson) printJson(out);
    else process.stderr.write(`配置错误：${res.error?.message}\n`);
    return 2;
  }
  const out = { schema: SCHEMA, ok: true, file: res.file, diff: res.diff, warnings: res.warnings, ...(flags.dryRun ? { dryRun: true } : {}) };
  if (asJson) printJson(out);
  else process.stdout.write(`${flags.dryRun ? '（dry-run，未写入）' : '已更新配置：'}${res.file}\n`);
  return 0;
}

function failResult(asJson, error, code) {
  if (asJson) printJson({ schema: SCHEMA, ok: false, file: null, diff: [], warnings: [], test: null, error });
  else process.stderr.write(`配置错误：${error.message}\n`);
  return code;
}

function printText(text) {
  process.stdout.write(text);
  return 0;
}

export async function cmdConfig(args, deps = {}) {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    process.stdout.write(configUsage());
    return 0;
  }
  if (sub === 'show') return await cmdShow(rest, deps);
  if (sub === 'get') return await cmdGet(rest, deps);
  if (sub === 'set') return await cmdSet(rest, deps);
  if (sub === 'unset') return await cmdUnset(rest, deps);
  throw new ConfigCliUsageError(`未知 config 子命令：${sub}（支持 show|get|set|unset）`);
}

export { toCamel as configToCamel };
