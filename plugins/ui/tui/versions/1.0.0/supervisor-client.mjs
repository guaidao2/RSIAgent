// TUI ↔ 内核只读接口桥（M1e）：首选举公共只读信息 API（RSI_READ_API 注入的 src/cli/read-api.mjs），
// 在自己进程内直接读取 status/events/config 的只读投影；API 不可用时回退到 RSI_CLI 子进程读同一组只读命令。
// 人类命令只写 <workspace>/.rsi/human/<commandId>.json（tmp+fsync+rename）；不打开账本、不写其它 .rsi 路径。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI = path.resolve(THIS_DIR, '..', '..', '..', '..', '..', 'src', 'cli', 'rsi.mjs');

export function cliPath(env = process.env) {
  return env.RSI_CLI && String(env.RSI_CLI).trim() !== '' ? String(env.RSI_CLI) : DEFAULT_CLI;
}

// 子进程非零退出不等于“没有输出”：status --json 在损坏账本上 exit 1 但 stdout 仍是可渲染的 JSON（B8）。
function runCliSync(args, { env = process.env, timeoutMs = 15000, cwd = null } = {}) {
  try {
    const out = execFileSync(process.execPath, [cliPath(env), ...args], {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(cwd ? { cwd } : {}),
    });
    return { status: 0, stdout: String(out), stderr: '' };
  } catch (err) {
    return {
      status: typeof err?.status === 'number' ? err.status : 1,
      stdout: err?.stdout ? String(err.stdout) : '',
      stderr: err?.stderr ? String(err.stderr) : String(err?.message ?? err),
    };
  }
}

async function runCliAsync(args, { env = process.env, timeoutMs = 15000, cwd = null } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath(env), ...args], {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(cwd ? { cwd } : {}),
    });
    return { status: 0, stdout, stderr: stderr ?? '' };
  } catch (err) {
    return {
      status: typeof err?.status === 'number' ? err.status : 1,
      stdout: err?.stdout ? String(err.stdout) : '',
      stderr: err?.stderr ? String(err.stderr) : String(err?.message ?? err),
    };
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 同步取一帧数据（快照/首帧）：status + events（--tail）+ config show（只读）。
 * 读接口失败返回 {error}，由调用方打印明确错误并非零退出。
 */
export function fetchSnapshotData({ workspace, sessionId = null, eventWindow = 500, env = process.env, afterSeq = null } = {}) {
  const ws = path.resolve(workspace);
  const statusArgs = ['status', '--json', '--workspace', ws];
  if (sessionId) statusArgs.push('--session', sessionId);
  const stRes = runCliSync(statusArgs, { env });
  const status = parseJson(stRes.stdout);
  if (!status) {
    return { error: `status 读取失败：${String(stRes.stderr || stRes.stdout || '无输出').trim().slice(0, 300)}` };
  }
  let events = [];
  {
    const evArgs = afterSeq !== null && afterSeq !== undefined ? ['events', '--json', '--after-seq', String(afterSeq), '--limit', '2000', '--workspace', ws] : ['events', '--json', '--tail', String(eventWindow), '--workspace', ws];
    const evRes = runCliSync(evArgs, { env });
    const ev = parseJson(evRes.stdout);
    if (ev && Array.isArray(ev.events)) events = ev.events;
  }
  let config = null;
  {
    const cfgRes = runCliSync(['config', 'show', '--json'], { env });
    config = parseJson(cfgRes.stdout);
  }
  return { status, events, config, statusExit: stRes.status };
}

export async function fetchDataAsync({ workspace, sessionId = null, eventWindow = 500, env = process.env, afterSeq = null } = {}) {
  const ws = path.resolve(workspace);
  const statusArgs = ['status', '--json', '--workspace', ws];
  if (sessionId) statusArgs.push('--session', sessionId);
  const [stRes, evRes, cfgRes] = await Promise.all([
    runCliAsync(statusArgs, { env }),
    afterSeq !== null
      ? runCliAsync(['events', '--json', '--after-seq', String(afterSeq), '--limit', '2000', '--workspace', ws], { env })
      : runCliAsync(['events', '--json', '--tail', String(eventWindow), '--workspace', ws], { env }),
    runCliAsync(['config', 'show', '--json'], { env }),
  ]);
  const status = parseJson(stRes.stdout);
  const ev = parseJson(evRes.stdout);
  return {
    status,
    events: ev?.events ?? [],
    eventsMore: Boolean(ev?.more),
    nextAfterSeq: ev?.nextAfterSeq ?? null,
    config: cfgRes ? parseJson(cfgRes.stdout) : null,
    statusExit: stRes.status,
  };
}

/**
 * 公共只读信息 API 入口（所有 UI 插件统一）：由 `rsi tui` 启动器注入 RSI_READ_API；
 * 未注入时按文档化的稳定位置 <RSI_CLI 所在目录>/read-api.mjs 回退解析（不依赖内置插件的私有相对路径）。
 */
export function readApiPath(env = process.env) {
  const injected = env.RSI_READ_API && String(env.RSI_READ_API).trim() !== '' ? String(env.RSI_READ_API) : '';
  if (injected) return injected;
  return path.join(path.dirname(cliPath(env)), 'read-api.mjs');
}

/** 加载公共只读 API；不可用（缺失/版本不符/加载失败/显式禁用）返回 null，由调用方回退 CLI。 */
export async function loadReadApi(env = process.env) {
  if (env.RSI_UI_DIRECT_READ === '0') return null;
  try {
    // 版本协商：启动器声明的版本（RSI_READ_API_VERSION，缺省 '1'）与入口自报的 READ_API_VERSION 必须都是本插件支持的 '1'；
    // 任一不符都视为不可用并回退 CLI spawn（不尝试猜测不兼容的 API 形状）。
    const declared = env.RSI_READ_API_VERSION === undefined || String(env.RSI_READ_API_VERSION).trim() === '' ? '1' : String(env.RSI_READ_API_VERSION).trim();
    if (declared !== '1') return null;
    const entry = readApiPath(env);
    if (!fs.existsSync(entry)) return null;
    const mod = await import(pathToFileURL(entry).href);
    if (!mod || typeof mod.readSnapshot !== 'function') return null;
    if (String(mod.READ_API_VERSION ?? '') !== '1') return null;
    return mod;
  } catch {
    return null;
  }
}

/**
 * 交互数据读取器：
 *  - direct：公共只读 API 进程内直读（0 个 CLI 子进程；内置 TUI 与外部插件走同一 API）；
 *  - cli：API 不可用时的兼容回退（旧行为：spawn `rsi status/events/config show`）。
 */
export async function createTuiDataReader(env = process.env) {
  const api = await loadReadApi(env);
  if (api) {
    const read = async (args = {}) => {
      const { workspace, sessionId = null, eventWindow = 500, afterSeq = null } = args;
      return await api.readSnapshot({
        workspace,
        sessionId,
        eventWindow,
        afterSeq,
        env,
        cwd: process.cwd(),
      });
    };
    return { mode: 'direct', fetchSnapshotData: read, fetchDataAsync: read };
  }
  return {
    mode: 'cli',
    fetchSnapshotData: (args = {}) => fetchSnapshotData({ ...args, env }),
    fetchDataAsync: (args = {}) => fetchDataAsync({ ...args, env }),
  };
}

export function makeCommandId(now = Date.now()) {
  const us = `${now}${String(process.hrtime.bigint() % 1000000n).padStart(6, '0')}`.slice(0, 16).padStart(16, '0');
  return `cmd-${us}-${crypto.randomBytes(4).toString('hex')}`;
}

function humanDir(workspace) {
  return path.join(path.resolve(workspace), '.rsi', 'human');
}

/** 原子写 human 命令文件（tmp+fsync+rename）；TUI 顶层固定 channel/source ui、confirmed:true。 */
export function writeHumanCommand({ workspace, kind, payload = {}, delivery = null, confirmed = true, sessionId = null, runId = null } = {}) {
  const commandId = makeCommandId();
  const obj = {
    schema: 'rsi.human/1',
    commandId,
    kind,
    createdAt: new Date().toISOString(),
    origin: { kind: 'ui', ...(runId ? { runId } : {}), ...(sessionId ? { sessionId } : {}) },
    channel: 'ui',
    source: 'ui',
    confirmed: Boolean(confirmed),
    payload: payload ?? {},
  };
  void delivery;
  const dir = humanDir(workspace);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${commandId}.json`);
  const tmp = path.join(dir, `.${commandId}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, `${JSON.stringify(obj)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  return { commandId, file, obj };
}

/** 删除仍存在且 commandId 匹配的 UI 命令文件（abort 退回未注入消息）；返回是否删除。 */
export function removeHumanCommand({ workspace, commandId }) {
  if (!/^cmd-\d{16}-[0-9a-f]{8}$/.test(String(commandId ?? ''))) return false;
  const file = path.join(humanDir(workspace), `${commandId}.json`);
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!obj || obj.commandId !== commandId || obj.channel !== 'ui') return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** 写 fd 3 协议行（ready/heartbeat）。fd 3 不存在时静默忽略。 */
export function writeFd3(obj) {
  try {
    fs.writeSync(3, `${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

export function startHeartbeat(intervalMs) {
  if (typeof writeFd3 !== 'function') return () => {};
  const timer = setInterval(() => writeFd3({ type: 'heartbeat', ts: Date.now() }), intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

export { runCliSync, runCliAsync, parseJson, execFileSync, humanDir };
