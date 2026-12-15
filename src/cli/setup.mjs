// rsi setup（M1e）：交互/非交互配置向导。只经共享 config 层校验/落盘（0600），绝不写账本/事件。
// 契约：docs/m1e-contract.md §2.6。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { loadConfigLayers, applyConfigPatch, ConfigError, maskConfig } from '../kernel/config.mjs';

export class SetupUsageError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = 'SetupUsageError';
    this.exitCode = code;
    this.code = 'USAGE';
  }
}

function parseArgs(args, { value = [], bool = [] } = {}) {
  const valueSet = new Set(value);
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
      if (inline !== undefined && inline !== 'true' && inline !== 'false') throw new SetupUsageError(`选项 ${a} 不接受参数`);
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = inline === undefined ? true : inline === 'true';
      continue;
    }
    if (valueSet.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        if (i + 1 >= args.length) throw new SetupUsageError(`选项 ${a} 缺少参数`);
        v = args[i + 1];
        i += 1;
      }
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') throw new SetupUsageError(`未知选项：${a}`);
    out._.push(a);
  }
  return out;
}

function parsePositiveInt(raw, flag) {
  if (!/^\d+$/.test(String(raw))) throw new SetupUsageError(`${flag} 需要正整数值，收到 ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new SetupUsageError(`${flag} 需要正整数值，收到 ${JSON.stringify(raw)}`);
  return n;
}

function parseBudgetModeInput(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'limited') return 'limited';
  if (s === 'unlimited' || s === 'infinite') return 'unlimited';
  throw new SetupUsageError(`--budget-mode 需要 limited|unlimited|infinite，收到 ${JSON.stringify(raw)}`);
}

/** 从 stdin 读一行/全部（去尾部 CR/LF）。 */
export async function readStdinText(stream = process.stdin, { firstLine = false } = {}) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    if (firstLine && chunks.some((b) => b.includes(0x0a))) break;
  }
  let text = Buffer.concat(chunks).toString('utf8').replace(/[\r\n]+$/, '');
  if (firstLine) {
    const nl = text.search(/[\r\n]/);
    if (nl >= 0) text = text.slice(0, nl);
  }
  return text;
}

/**
 * 不回显读取密钥（真实 TTY 用 raw mode + '*' 掩码；非 TTY 退化为读一行）。
 * 返回 Promise<string>；Ctrl+C 时 reject(err.code='CANCEL_SECRET')。
 */
/**
 * 不回显读取密钥（真实 TTY 用 raw mode + '*' 掩码；非 TTY 退化为读一行）。
 * raw 模式支持 Left/Right/Home/End/Delete/Backspace/Ctrl+U/W/A/E 与粘贴；ESC 序列不被当作文字。
 * 返回 Promise<string>；Ctrl+C 时 reject(err.code='CANCEL_SECRET')。
 */
export function readSecret({ prompt = 'API key: ', input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    const isTTY = Boolean(input.isTTY && typeof input.setRawMode === 'function');
    if (!isTTY) {
      let buf = '';
      output.write(prompt);
      const rl = readline.createInterface({ input, output, terminal: false });
      let done = false;
      rl.once('line', (line) => {
        done = true;
        rl.close();
        output.write('\n');
        resolve(String(line).replace(/[\r\n]+$/, ''));
      });
      rl.once('close', () => {
        if (!done) {
          output.write('\n');
          resolve(buf);
        }
      });
      return;
    }
    let chars = [];
    let cursor = 0;
    let pending = '';
    const redraw = () => {
      const masked = '*'.repeat(chars.length);
      const back = chars.length - cursor;
      output.write(`\r${prompt}${masked}\u001b[K${back > 0 ? `\u001b[${back}D` : ''}`);
    };
    input.setRawMode(true);
    input.resume();
    output.write(prompt);
    let finished = false;
    const cleanup = () => {
      try {
        input.setRawMode(false);
      } catch {
        /* ignore */
      }
      input.removeListener('data', onData);
      input.pause();
    };
    const cancel = () => {
      if (finished) return;
      finished = true;
      cleanup();
      output.write('\n');
      const e = new Error('已取消');
      e.code = 'CANCEL_SECRET';
      reject(e);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      output.write('\n');
      resolve(chars.join(''));
    };
    const applySeq = (seq) => {
      if (seq === '\u001b[D' || seq === '\u001bOD') cursor = Math.max(0, cursor - 1);
      else if (seq === '\u001b[C' || seq === '\u001bOC') cursor = Math.min(chars.length, cursor + 1);
      else if (seq === '\u001b[H' || seq === '\u001bOH' || seq === '\u001b[1~') cursor = 0;
      else if (seq === '\u001b[F' || seq === '\u001bOF' || seq === '\u001b[4~') cursor = chars.length;
      else if (seq === '\u001b[3~') {
        if (cursor < chars.length) chars.splice(cursor, 1);
      } else if (seq === '\u001b[200~' || seq === '\u001b[201~') {
        /* 括号粘贴标记 */
      } else if (seq === '\u001b[5~' || seq === '\u001b[6~') {
        /* PgUp/PgDn：密钥无历史，忽略 */
      } else if (seq === '\u001b') {
        /* 裸 ESC：忽略，不当作文字 */
      }
      redraw();
    };
    const applyChar = (ch) => {
      if (ch === '\u0003') {
        cancel();
        return;
      }
      if (ch === '\r' || ch === '\n') {
        finish();
        return;
      }
      if (ch === '\u007f' || ch === '\b') {
        if (cursor > 0) {
          chars.splice(cursor - 1, 1);
          cursor -= 1;
        }
        redraw();
        return;
      }
      if (ch === '\u0001') {
        cursor = 0;
        redraw();
        return;
      }
      if (ch === '\u0005') {
        cursor = chars.length;
        redraw();
        return;
      }
      if (ch === '\u0015') {
        chars.splice(0, cursor);
        cursor = 0;
        redraw();
        return;
      }
      if (ch === '\u000b') {
        chars = chars.slice(0, cursor);
        redraw();
        return;
      }
      if (ch === '\u0017') {
        let i = cursor;
        while (i > 0 && /\s/.test(chars[i - 1])) i -= 1;
        while (i > 0 && !/\s/.test(chars[i - 1])) i -= 1;
        chars.splice(i, cursor - i);
        cursor = i;
        redraw();
        return;
      }
      if (ch < ' ' || ch === '\u007f') return;
      chars.splice(cursor, 0, ch);
      cursor += 1;
      redraw();
    };
    const onData = (chunk) => {
      if (finished) return;
      let s = pending + chunk.toString('utf8');
      pending = '';
      let i = 0;
      while (i < s.length) {
        if (s[i] === '\u001b') {
          const rest = s.slice(i);
          const m = /^\u001b(?:\[[0-9;?]*[A-Za-z~]|O[A-Za-z])/.exec(rest);
          if (m) {
            applySeq(m[0]);
            i += m[0].length;
            continue;
          }
          // 可能是被分片截断的转义序列：暂存；纯 ESC 忽略。
          if (/^\u001b(\[[0-9;?]*)?$/.test(rest)) {
            pending = rest;
            break;
          }
          i += 1;
          continue;
        }
        const cp = s.codePointAt(i);
        const ch = String.fromCodePoint(cp);
        i += ch.length;
        applyChar(ch);
        if (finished) return;
      }
    };
    input.on('data', onData);
  });
}

/**
 * 持久行读取器（M1e 返修 + 行编辑）：TTY 用 readline.Interface(terminal:true) 整个 setup 会话复用，
 * 支持 Left/Right/Home/End/Backspace/Delete/Ctrl+A/E/U/W 与 Up/Down 历史；非 TTY/管道仍逐行读且多问共用。
 * pause/resume 供 readSecret 临时接管输入；close 恢复终端并释放 stdin，避免子进程常驻。
 */
export function createLineReader({ input = process.stdin, output = process.stdout } = {}) {
  if (input.isTTY && output && output.isTTY) {
    // muted 输出代理：密钥输入复用同一个 readline（行编辑/历史完整），但回显/重绘全部丢弃，
    // 不把密钥写进终端输出（等价 masked/muted；不要求重新创建 interface）。
    let muted = false;
    const rlOutput = new Proxy(output, {
      get(target, prop) {
        if (prop === 'write') {
          return (chunk, ...args) => {
            if (muted) return true;
            return typeof target.write === 'function' ? target.write(chunk, ...args) : true;
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const rl = readline.createInterface({ input, output: rlOutput, terminal: true, historySize: 100, removeHistoryDuplicates: true });
    const lines = [];
    const waiters = [];
    let closed = false;
    let cancelErr = null;
    rl.on('line', (line) => {
      const wasMuted = muted;
      muted = false;
      if (wasMuted) {
        try {
          output.write('\n');
        } catch {
          /* ignore */
        }
      }
      const w = waiters.shift();
      if (w) w.resolve(line);
      else lines.push(line);
    });
    rl.on('close', () => {
      closed = true;
      muted = false;
      while (waiters.length > 0) waiters.shift().resolve(undefined);
    });
    // terminal:true 下 Ctrl-C 触发 SIGINT（不默认关闭）。
    rl.on('SIGINT', () => {
      const e = new Error('已取消');
      e.code = 'SETUP_CANCEL';
      cancelErr = e;
      muted = false;
      while (waiters.length > 0) waiters.shift().reject(e);
      try {
        rl.close();
      } catch {
        /* ignore */
      }
    });
    return {
      readLine(promptText = '', opts = {}) {
        if (cancelErr) return Promise.reject(cancelErr);
        if (lines.length > 0) return Promise.resolve(lines.shift());
        if (closed) return Promise.resolve(undefined);
        const isMuted = Boolean(opts?.muted);
        if (promptText) {
          if (isMuted) {
            muted = true;
            // 密钥提示正常显示，但后续回显全部丢弃。
            try {
              output.write(promptText);
            } catch {
              /* ignore */
            }
            rl.setPrompt('');
          } else {
            rl.setPrompt(promptText);
          }
          rl.prompt();
        }
        return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
      },
      /** 密钥输入：与问题共用同一 readline 行编辑/历史，但输出静音（不回显、不写日志）。 */
      readSecret(promptText = 'API key: ') {
        return this.readLine(promptText, { muted: true });
      },
      pause() {
        try {
          rl.pause();
        } catch {
          /* ignore */
        }
      },
      resume() {
        try {
          rl.resume();
        } catch {
          /* ignore */
        }
      },
      close() {
        try {
          rl.close();
        } catch {
          /* ignore */
        }
        try {
          if (typeof input.pause === 'function') input.pause();
        } catch {
          /* ignore */
        }
      },
    };
  }
  let buf = '';
  const lines = [];
  const waiters = [];
  let ended = false;
  let attached = false;
  const deliver = (line) => {
    const w = waiters.shift();
    if (w) w(line);
    else lines.push(line);
  };
  const onData = (chunk) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      deliver(line);
    }
  };
  const onEnd = () => {
    ended = true;
    if (buf.length > 0) {
      deliver(buf.endsWith('\r') ? buf.slice(0, -1) : buf);
      buf = '';
    }
    while (waiters.length > 0) {
      const w = waiters.shift();
      w(undefined);
    }
  };
  const attach = () => {
    if (attached) return;
    attached = true;
    input.on('data', onData);
    input.on('end', onEnd);
    if (typeof input.resume === 'function') input.resume();
  };
  const detach = () => {
    if (!attached) return;
    attached = false;
    input.removeListener('data', onData);
    input.removeListener('end', onEnd);
  };
  attach();
  return {
    readLine(promptText = '') {
      if (promptText) output.write(promptText);
      if (lines.length > 0) return Promise.resolve(lines.shift());
      if (ended) return Promise.resolve(undefined);
      return new Promise((resolve) => waiters.push(resolve));
    },
    pause() {
      detach();
    },
    resume() {
      attach();
    },
    close() {
      detach();
      try {
        if (typeof input.pause === 'function') input.pause();
      } catch {
        /* ignore */
      }
    },
  };
}

function makeAsk({ reader, output = process.stdout }) {
  return async (question, defaultValue = '') => {
    const suffix = defaultValue !== '' && defaultValue !== undefined ? ` [${defaultValue}]` : '';
    const line = await reader.readLine(`${question}${suffix}: `);
    const v = String(line ?? '').trim();
    return v === '' ? defaultValue : v;
  };
}

function normalizeHome(flags, env) {
  return path.resolve(flags.rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi'));
}

async function showCurrent(home, env, output) {
  try {
    const res = await loadConfigLayers({ cwd: process.cwd(), rsiHome: home, env, flags: {} });
    const masked = maskConfig(res.config);
    output.write('当前配置（密钥脱敏）：\n');
    output.write(`  provider: ${masked.model.provider}\n  baseUrl: ${masked.model.baseUrl || '（未设置）'}\n  model: ${masked.model.model || '（未设置）'}\n`);
    output.write(`  凭据: ${res.secret.found ? `已设置（${res.secret.mode}；env=${res.secret.apiKeyEnv}）` : '未设置'}\n`);
    output.write(`  contextWindow: ${masked.model.contextWindow}  maxOutputTokens: ${masked.model.maxOutputTokens}\n`);
    output.write(`  budget.mode: ${masked.budget.mode}\n`);
    output.write(`  文件: ${res.files.filter((f) => f.exists).map((f) => f.path).join(', ') || '（无）'}\n`);
    return res;
  } catch (err) {
    output.write(`当前配置无法读取：${err.message}\n`);
    return null;
  }
}

function diffText(diff) {
  if (!diff || diff.length === 0) return '（无变化）';
  return diff.map((d) => `  ${d.path}: ${JSON.stringify(d.from)} → ${JSON.stringify(d.to)}`).join('\n');
}

function resultJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/** 非交互 setup。返回退出码。 */
async function runNonInteractive(flags, { env, output = process.stdout, input = process.stdin }) {
  const home = normalizeHome(flags, env);
  let existing;
  try {
    existing = await loadConfigLayers({ cwd: process.cwd(), rsiHome: home, env, flags: {} });
  } catch (err) {
    if (err instanceof ConfigError) throw new SetupUsageError(err.message, 2);
    throw err;
  }
  const cur = existing.config;
  const patch = { model: {} };
  const removePaths = [];
  const provider = flags.provider ?? cur.model.provider;
  if (!['openai-compatible', 'openai', 'anthropic'].includes(provider)) throw new SetupUsageError(`--provider 不支持：${provider}（支持 openai-compatible、anthropic）`);
  const baseUrl = flags.baseUrl ?? cur.model.baseUrl;
  const model = flags.model ?? cur.model.model;
  if (!baseUrl) throw new SetupUsageError('缺少 baseUrl：请传 --base-url（或先在配置中设置 model.baseUrl）', 2);
  if (!model) throw new SetupUsageError('缺少模型名：请传 --model（或先在配置中设置 model.model）', 2);
  if (flags.apiKeyStdin && flags.apiKeyEnv) throw new SetupUsageError('--api-key-stdin 与 --api-key-env 互斥', 2);
  patch.model.provider = provider;
  patch.model.baseUrl = baseUrl;
  patch.model.model = model;
  patch.model.contextWindow = flags.contextWindow !== undefined ? parsePositiveInt(flags.contextWindow, '--context-window') : 1_000_000;
  if (patch.model.contextWindow < 4096) throw new SetupUsageError('--context-window 必须 ≥ 4096', 2);
  patch.model.maxOutputTokens = flags.maxOutputTokens !== undefined ? parsePositiveInt(flags.maxOutputTokens, '--max-output-tokens') : 64_000;
  if (flags.apiKeyStdin) {
    const secret = await readStdinText(input, { firstLine: true });
    if (!secret) throw new SetupUsageError('missing_api_key：--api-key-stdin 读到空值；没有写入配置', 2);
    patch.model.apiKey = secret;
    removePaths.push('model.apiKeyEnv');
  } else if (flags.apiKeyEnv) {
    const name = String(flags.apiKeyEnv);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new SetupUsageError(`--api-key-env 不是合法环境变量名：${name}`, 2);
    if (!env[name]) throw new SetupUsageError(`missing_key_env：环境变量 ${name} 在当前进程为空；请先导出它，或改用 --api-key-stdin 写入配置文件（0600）`, 2);
    patch.model.apiKeyEnv = name;
    removePaths.push('model.apiKey');
  } else if (env.RSI_MODEL_KEY) {
    patch.model.apiKeyEnv = 'RSI_MODEL_KEY';
    removePaths.push('model.apiKey');
  } else {
    throw new SetupUsageError('missing_api_key：未提供凭据。请设置 RSI_MODEL_KEY（或 --api-key-env <NAME> 指向已设置的变量），或用 --api-key-stdin 写入配置文件', 2);
  }
  if (flags.budgetMode !== undefined) patch.budget = { mode: parseBudgetModeInput(flags.budgetMode) };
  if (flags.testConnection && flags.noTest) throw new SetupUsageError('--test-connection 与 --no-test 不能同时使用', 2);
  const doTest = !flags.noTest;
  // 先 dry-run 校验（含连接测试），失败不落盘。
  let dry = await applyConfigPatch({ patch, rsiHome: home, env, dryRun: true, testConnection: doTest, removePaths });
  if (!dry.ok) {
    const code = dry.error?.code === 'connection_test_failed' ? 1 : 2;
    const msg = `setup 失败：${dry.error?.message ?? '未知错误'}${dry.test?.nextSteps?.length ? `\n下一步：${dry.test.nextSteps.join('；')}` : ''}`;
    throw new SetupUsageError(msg, code);
  }
  let written = await applyConfigPatch({ patch, rsiHome: home, env, dryRun: false, testConnection: false, removePaths });
  if (!written.ok) throw new SetupUsageError(`setup 写入失败：${written.error?.message ?? '未知错误'}`, 2);
  const changed = (written.diff ?? dry.diff ?? []).map((d) => d.path);
  if (flags.json) {
    resultJson({ type: 'setup.result', ok: true, file: written.file, changed, warnings: written.warnings ?? [], test: dry.test ?? null });
  } else {
    output.write(`已写入配置：${written.file}\n`);
    output.write(`变更字段：\n${diffText(written.diff ?? dry.diff)}\n`);
    for (const w of written.warnings ?? []) output.write(`告警[${w.code}] ${w.message}\n`);
    if (dry.test) output.write(`连接测试：${dry.test.ok ? '成功' : '失败'}（${dry.test.kind}）\n`);
    output.write('下一次 rsi run / rsi tui 生效。\n');
  }
  return 0;
}

/**
 * 交互 setup 控制器（ask/askSecret 可注入，测试可脚本化驱动）。
 * 返回退出码。不直接 process.exit。
 */
export async function runSetupInteractive({
  home,
  env = process.env,
  flags = {},
  ask = null,
  askSecret = null,
  output = process.stdout,
  probe = null,
}) {
  const reader = ask === null ? createLineReader({ input: process.stdin, output }) : null;
  const doAsk = ask ?? makeAsk({ reader, output });
  const doSecret =
    askSecret ??
    (async (promptText) => {
      if (reader && typeof reader.readSecret === 'function') return await reader.readSecret(promptText);
      if (reader) reader.pause();
      try {
        return await readSecret({ prompt: promptText });
      } finally {
        if (reader) reader.resume();
      }
    });
  try {
  const existing = await showCurrent(home, env, output);
  const cur = existing?.config ?? null;
  output.write('\n开始配置（回车接受方括号默认值）：\n');
  const provider = await doAsk('模型协议 provider（openai-compatible|anthropic）', cur?.model.provider ?? 'openai-compatible');
  if (!['openai-compatible', 'openai', 'anthropic'].includes(provider)) throw new SetupUsageError(`provider 不支持：${provider}`, 2);
  let baseUrl = await doAsk('接口 baseUrl（OpenAI 兼容含 /v1；Anthropic 用主机根）', cur?.model.baseUrl ?? '');
  if (!baseUrl) throw new SetupUsageError('baseUrl 必填', 2);
  let model = await doAsk('模型名 model', cur?.model.model ?? '');
  if (!model) throw new SetupUsageError('模型名必填', 2);
  const patch = { model: { provider, baseUrl, model } };
  const removePaths = [];
  const defaultEnvName = cur?.model.apiKeyEnv ?? 'RSI_MODEL_KEY';
  const envReady = typeof env[defaultEnvName] === 'string' && env[defaultEnvName].length > 0;
  // 默认更合理：默认 env 变量已设置才默认 env；未设置/为空默认直接输入（inline，写 0600），不默认给必然失败的 env。
  const keySource = await doAsk(
    `密钥来源（env=环境变量${envReady ? `；${defaultEnvName} 已设置` : `；${defaultEnvName} 未设置`}；inline=现在输入并写入配置文件 0600）`,
    envReady ? 'env' : 'inline',
  );
  if (keySource === 'inline' || keySource === '') {
    const secret = await doSecret('API key（输入不回显，将写入配置文件 0600）: ');
    if (!secret) throw new SetupUsageError('API key 为空，未写入配置；可直接重跑 rsi setup，或设置环境变量后选 env', 130);
    patch.model.apiKey = secret;
    delete patch.model.apiKeyEnv;
    removePaths.push('model.apiKeyEnv');
  } else if (keySource === 'env') {
    let envName = await doAsk('密钥环境变量名', defaultEnvName);
    while (!(typeof env[envName] === 'string' && env[envName].length > 0)) {
      output.write(`环境变量 ${envName || '（空）'} 未设置/为空；已填写的 provider/baseUrl/model 保留，不会丢失。\n`);
      const choice = await doAsk('下一步：直接输入=现在输入 key 并写入配置(0600) / env=换一个环境变量名 / cancel=取消', '直接输入');
      const c = String(choice ?? '').trim().toLowerCase();
      if (['cancel', 'c', '取消', 'n', 'no'].includes(c)) {
        output.write('已取消，未写入任何配置。\n');
        return 130;
      }
      if (['env', 'e', '换环境变量名', '环境变量'].includes(c)) {
        envName = await doAsk('密钥环境变量名', defaultEnvName);
        continue;
      }
      // 默认/其它输入：直接输入 key（等价 inline），保留已填字段继续后面的流程。
      const secret = await doSecret('API key（输入不回显，将写入配置文件 0600）: ');
      if (!secret) throw new SetupUsageError('API key 为空，未写入配置', 130);
      patch.model.apiKey = secret;
      delete patch.model.apiKeyEnv;
      removePaths.push('model.apiKeyEnv');
      break;
    }
    if (!patch.model.apiKey) {
      patch.model.apiKeyEnv = envName;
      removePaths.push('model.apiKey');
    }
  } else {
    throw new SetupUsageError(`密钥来源不支持：${keySource}（env|inline；也可直接输入 key 选择 inline）`, 2);
  }
  const cwRaw = await doAsk('contextWindow', String(cur?.model.contextWindow ?? 1_000_000));
  const cw = String(cwRaw ?? '').trim() === '' ? Number(cur?.model.contextWindow ?? 1_000_000) : parsePositiveInt(cwRaw, 'contextWindow');
  if (!Number.isInteger(cw) || cw < 4096) throw new SetupUsageError('contextWindow 必须 ≥ 4096', 2);
  patch.model.contextWindow = cw;
  const outRaw = await doAsk('maxOutputTokens', String(cur?.model.maxOutputTokens ?? 64_000));
  patch.model.maxOutputTokens = String(outRaw ?? '').trim() === '' ? Number(cur?.model.maxOutputTokens ?? 64_000) : parsePositiveInt(outRaw, 'maxOutputTokens');
  const budgetInput = await doAsk('预算模式 budget.mode（limited|unlimited|infinite；留空保留现有）', '');
  if (budgetInput !== '') patch.budget = { mode: parseBudgetModeInput(budgetInput) };
  if (!flags.noTest) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const testRes = await applyConfigPatch({ patch, rsiHome: home, env, dryRun: true, testConnection: true, probe, removePaths });
      if (testRes.ok) break;
      output.write(`连接测试失败（${testRes.test?.kind ?? 'unknown'}）：${testRes.test?.message ?? testRes.error?.message}\n`);
      for (const s of testRes.test?.nextSteps ?? []) output.write(`  - ${s}\n`);
      if (attempt === 2) return 1;
      const retry = await doAsk('重试连接测试？[Y/n]', 'y');
      if (/^n(o)?$/i.test(String(retry).trim())) return 130;
    }
  }
  // 预览 diff（不测试不写入）
  let preview = await applyConfigPatch({ patch, rsiHome: home, env, dryRun: true, testConnection: false, removePaths });
  if (!preview.ok) throw new SetupUsageError(`配置校验失败：${preview.error?.message ?? '未知错误'}`, 2);
  output.write(`\n将写入的字段（密钥掩码）：\n${diffText(preview.diff)}\n文件：${preview.file}\n`);
  const confirm = await doAsk('确认写入？[y/N]', 'n');
  if (!/^y(es)?$/i.test(String(confirm).trim())) {
    output.write('已取消，未写入任何配置。\n');
    return 130;
  }
  let written;
  try {
    written = await applyConfigPatch({ patch, rsiHome: home, env, dryRun: false, testConnection: false, removePaths });
  } catch (err) {
    if (err?.code === 'CANCEL_SECRET') {
      output.write('\n已取消，未写入任何配置。\n');
      return 130;
    }
    throw err;
  }
  if (!written.ok) throw new SetupUsageError(`写入失败：${written.error?.message ?? '未知错误'}`, 2);
  output.write(`已写入配置：${written.file}\n下一次 rsi run / rsi tui 生效。\n`);
  for (const w of written.warnings ?? []) output.write(`告警[${w.code}] ${w.message}\n`);
  return 0;
  } catch (err) {
    if (err && (err.code === 'SETUP_CANCEL' || err.code === 'CANCEL_SECRET')) {
      output.write('\n已取消，未写入任何配置。\n');
      return 130;
    }
    throw err;
  } finally {
    // 持久行读取器在交互结束后释放 stdin，否则监听会让子进程常驻不退出（B1）。
    if (reader) reader.close();
  }
}

const SETUP_USAGE = `用法: rsi setup [选项]
交互向导（默认）：读现有配置并展示 → provider → baseUrl → model → 密钥来源（env 推荐；
inline 写入配置文件 0600，输入不回显）→ contextWindow（默认 1,000,000）→ maxOutputTokens
（默认 64,000）→ 可选 budget.mode → 连接测试 → diff 确认 → 原子写入。绝不写账本。
交互行编辑：←/→、Home/End、Backspace/Delete、Ctrl+A/E/U/W、↑/↓ 历史；Ctrl-C 取消并退出 130。
默认 env 变量为空/未设置时不再直接失败：默认改为直接输入 key（inline），或在该提示处选择
直接输入 / 换一个环境变量名 / 取消；已填写的 provider/baseUrl/model 始终保留。密钥输入不回显。

非交互选项:
  --non-interactive            不提问；缺少必填项报错
  --provider <p>               openai-compatible（默认）| anthropic
  --base-url <url>             接口 baseUrl
  --model <name>               模型名
  --api-key-env <NAME>         只写环境变量名（要求当前进程该变量非空）
  --api-key-stdin              从 stdin 读一行密钥写入配置文件（与 --api-key-env 互斥）
  --context-window <N>         默认 1,000,000（未给也显式落盘）
  --max-output-tokens <N>      默认 64,000（未给也显式落盘）
  --budget-mode <m>            limited|unlimited|infinite（infinite 归一 unlimited）；未给不写 budget.mode
  --test-connection            非交互默认执行连接测试
  --no-test                    跳过连接测试（不绕过凭据可用性检查）
  --rsi-home <dir>             写入 <RSI_HOME>/config.json（RSI_HOME 环境变量）
  --json                       成功时输出一行 setup.result（无密钥）
退出码: 0 成功；1 连接测试失败；2 参数/配置/缺凭据；130 取消。
`;

export async function cmdSetup(args, deps = {}) {
  const env = deps.env ?? process.env;
  const flags = parseArgs(args, {
    value: ['--provider', '--base-url', '--model', '--api-key-env', '--context-window', '--max-output-tokens', '--budget-mode', '--rsi-home'],
    bool: ['--non-interactive', '--api-key-stdin', '--test-connection', '--no-test', '--json'],
  });
  if (flags.help) {
    (deps.output ?? process.stdout).write(SETUP_USAGE);
    return 0;
  }
  if (flags._.length > 0) throw new SetupUsageError(`setup 不接受位置参数：${flags._.join(' ')}`);
  const home = normalizeHome(flags, env);
  if (flags.nonInteractive) return await runNonInteractive(flags, { env, output: deps.output ?? process.stdout, input: deps.input ?? process.stdin });
  return await runSetupInteractive({
    home,
    env,
    flags,
    ask: deps.ask,
    askSecret: deps.askSecret,
    output: deps.output ?? process.stdout,
    probe: deps.probe,
  });
}

export { SETUP_USAGE };
