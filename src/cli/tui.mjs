// rsi tui 启动器 + UI supervisor（M1e）：解析 active UI、spawn/ready/heartbeat、失败回退与重启、
// 进程组清理、终端恢复；交互时同时启动受信控制 host。契约：docs/m1e-contract.md §4.1、§3.2。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { inspectLedger } from '../kernel/ledger.mjs';
import {
  discoverUiPlugins,
  resolveActiveUi,
  readUiQuarantineMarkers,
  BUILTIN_UI_NAME,
  BUILTIN_UI_VERSION,
  uiIncidentDir,
} from '../kernel/plugins.mjs';
import { runControlTransaction, kernelLockActive } from '../kernel/control-transaction.mjs';
import { loadConfigLayers } from '../kernel/config.mjs';
import { startTuiHost } from './tui-host.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');
const RSI_PATH = path.join(THIS_DIR, 'rsi.mjs');
const READ_API_PATH = path.join(THIS_DIR, 'read-api.mjs');

/** 公共只读信息 API 的稳定入口（注入给所有 UI 插件为 RSI_READ_API）。 */
function readonlyApiPath() {
  return READ_API_PATH;
}

export class TuiUsageError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = 'TuiUsageError';
    this.exitCode = code;
  }
}

function parseArgs(args) {
  const out = { _: [] };
  const value = new Set(['--workspace', '--color', '--width', '--height', '--after-seq', '--now', '--plugin', '--session', '--rsi-home', '--config', '--tab', '--filter']);
  const bool = new Set(['--snapshot', '--no-host', '--new', '--help']);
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
    if (bool.has(a)) {
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (value.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        if (i + 1 >= args.length) throw new TuiUsageError(`选项 ${a} 缺少参数`);
        v = args[i + 1];
        i += 1;
      }
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') throw new TuiUsageError(`未知选项：${a}`);
    out._.push(a);
  }
  return out;
}

function tuiUsage() {
  return `用法: rsi tui [--workspace <dir>] [--color auto|never|always] [--snapshot] [--width N] [--height N]
               [--after-seq N] [--now <ISO>] [--plugin <name>@<version>] [--no-host] [--session <id>] [--new]
               [--tab overview|actions|events|sessions|civilization|tools|boot|fork|plugins|settings] [--filter <文本>]

  --snapshot        只渲染一帧后退出（无 ANSI、不写 human 命令、不写账本）；--width/--height 默认 120×40
  --plugin          预览指定 stable/trial/builtin UI 版本（不写账本；不接受 candidate）
  --session <id>    显式恢复指定未关闭会话；--new 跳过默认恢复
  --no-host         不启动受信控制 host（仅界面；启动类 human 命令保持 pending）
  --tab <id>        直接打开单一面板（overview=总面板）；交互中数字键 1-0 同样切换
Tab               打开“总面板”（会话/运行/动作/时间线/工具/证据/文明层/待处理/Fork/插件一屏全览）；
                  再按 Tab 或 Esc 返回会话流。数字键、←/→ 或 --tab 仍可打开单面板。
鼠标              SGR 1000/1006：左键点击标签/分区标题/关闭按钮/确认取消/输入框；滚轮滚动；Shift+拖拽选择复制。
斜杠命令          输入框聚焦时 /xxx 为命令；面板聚焦按 / 会回到输入框并预填 “/”，不会触发过滤。
过滤              面板聚焦按 f 打开过滤；Enter 应用，Esc 退出并保留当前过滤。
默认恢复：最近一次未关闭、非 fork 的会话（不自动启动 run）；Enter 发送，运行中为 steering；
Ctrl-C 运行中停止当前 run（不退出 TUI），空闲有输入清空、空闲空输入双击退出；/exit 只退界面。
`;
}

function uiEnv({ workspace, rsiHome, color, pluginConfig, flags, env }) {
  // RSI_UI_DIRECT_READ=0 是面向 UI 插件的显式兼容开关：必须随白名单转发到插件进程（spawnUi 用 env 整体替换，不继承 process.env）。
  const allow = ['PATH', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'TERM', 'COLORTERM', 'NO_COLOR', 'LANG', 'LC_ALL', 'TZ', 'TEMP', 'TMP', 'RSI_UI_DIRECT_READ'];
  const out = {};
  for (const k of allow) if (env[k] !== undefined) out[k] = env[k];
  out.RSI_WORKSPACE = workspace;
  out.RSI_HOME = rsiHome;
  out.RSI_CLI = RSI_PATH;
  // 公共只读信息 API（同一入口对所有 UI 插件开放，内置/外部无差别）：插件进程内直接调用，无需 spawn CLI。
  out.RSI_READ_API = readonlyApiPath();
  out.RSI_READ_API_VERSION = '1';
  out.RSI_UI_PROTOCOL = '1';
  out.RSI_UI_COLOR = color;
  if (flags.config) out.RSI_CONFIG = flags.config;
  else if (env.RSI_CONFIG) out.RSI_CONFIG = env.RSI_CONFIG;
  const pkgPath = path.join(INSTALL_ROOT, 'package.json');
  try {
    out.RSI_VERSION = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? '0.0.0';
  } catch {
    /* ignore */
  }
  if (pluginConfig) {
    out.RSI_REFRESH_MS = String(pluginConfig.ui?.refreshMs ?? 500);
    out.RSI_HEARTBEAT_MS = String(pluginConfig.ui?.heartbeatMs ?? 2000);
    out.RSI_EVENT_WINDOW = String(pluginConfig.ui?.eventWindow ?? 500);
    out.RSI_ACTION_WINDOW = String(pluginConfig.ui?.actionWindow ?? 200);
  }
  return out;
}

/** 解析 active 与回退链候选（valid 版本对象）；--plugin 预览只允许 stable/trial/builtin。 */
export function resolveUiCandidates({ workspace, rsiHome, installRoot, events, pluginSpec = null } = {}) {
  const discovered = discoverUiPlugins({ workspace, rsiHome, installRoot });
  const markers = readUiQuarantineMarkers(workspace);
  const valid = discovered.versions.filter((v) => v.valid);
  const byKey = new Map(valid.map((v) => [`${v.name}@${v.version}@${v.layer}`, v]));
  const resolved = resolveActiveUi({ events, discovered, quarantineMarkers: markers, pluginName: BUILTIN_UI_NAME })[BUILTIN_UI_NAME] ?? { fallbackChain: [] };
  const chain = [];
  const seen = new Set();
  const push = (v) => {
    if (!v) return;
    const k = `${v.name}@${v.version}@${v.layer}`;
    if (seen.has(k)) return;
    seen.add(k);
    chain.push(v);
  };
  if (pluginSpec) {
    const m = /^([a-z][a-z0-9-]*)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(String(pluginSpec));
    if (!m) throw new TuiUsageError(`--plugin 需要 <name>@<version>（收到 ${pluginSpec}）`);
    const [, name, version] = m;
    const states = resolveActiveUi({ events, discovered, quarantineMarkers: markers, pluginName: name })[name];
    const stateList = states?._states ?? [];
    const found = valid.find((v) => v.name === name && v.version === version);
    if (!found) throw new TuiUsageError(`--plugin ${name}@${version} 不存在或未通过完整性校验`);
    if (found.layer !== 'builtin') {
      const st = stateList.find((s) => s.name === name && s.version === version);
      if (st?.quarantined) throw new TuiUsageError(`--plugin ${name}@${version} 已 quarantine，不能预览`);
      if (!st || !['stable', 'trial'].includes(st.lifecycle) || !st.enabled) throw new TuiUsageError(`--plugin ${name}@${version} 不是已启用的 stable/trial（candidate 不接受）`);
    }
    push(found);
  } else {
    for (const c of resolved.fallbackChain ?? []) {
      push(byKey.get(`${c.plugin}@${c.version}@${c.layer}`));
    }
  }
  const builtin = valid.find((v) => v.name === BUILTIN_UI_NAME && v.version === BUILTIN_UI_VERSION && v.layer === 'builtin');
  if (builtin) push(builtin);
  return { candidates: chain, discovered, resolved, markers, builtin };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 500).unref?.();
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

function spawnUi({ entry, args, env, interactive, cwd }) {
  const stdio = interactive ? ['inherit', 'inherit', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'];
  const child = spawn(process.execPath, [entry, ...args], {
    cwd,
    env,
    stdio,
    detached: process.platform !== 'win32',
    windowsHide: false,
  });
  const handle = {
    child,
    stderr: '',
    stdout: '',
    lastHeartbeat: Date.now(),
    ready: false,
    readyWaiters: [],
  };
  if (child.stderr) {
    child.stderr.on('data', (d) => {
      handle.stderr += d.toString('utf8');
      if (handle.stderr.length > 20000) handle.stderr = handle.stderr.slice(-20000);
    });
  }
  if (child.stdout) {
    child.stdout.on('data', (d) => {
      handle.stdout += d.toString('utf8');
    });
  }
  const fd3 = child.stdio[3];
  if (fd3) {
    let buf = '';
    fd3.on('data', (d) => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'ready') {
            handle.ready = true;
            for (const fn of handle.readyWaiters) fn(true);
            handle.readyWaiters = [];
          } else if (msg.type === 'heartbeat') handle.lastHeartbeat = Date.now();
        } catch {
          /* 忽略坏行 */
        }
      }
    });
  }
  handle.waitReady = (timeoutMs) =>
    new Promise((resolve) => {
      if (handle.ready) return resolve(true);
      const timer = setTimeout(() => resolve(false), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      handle.readyWaiters.push((ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  return handle;
}

/** UI 子进程结束结果的失败分类（B6：被信号杀死不算正常退出）。 */
export function uiFailureReason(result) {
  if (result?.type === 'error') return 'spawn_error';
  if (result?.type === 'hang') return 'heartbeat_timeout';
  if (result?.code === null || result?.code === undefined) return 'signaled';
  return 'exit_nonzero';
}

function writeUiDiagnostic({ workspace, candidate, phase, reason, exitCode, stderr }) {
  const text = String(stderr ?? '').trim();
  if (!text) return null;
  try {
    const dir = path.join(workspace, '.rsi', 'ui', 'diagnostics');
    fs.mkdirSync(dir, { recursive: true });
    const name = `ui-${Date.now()}-${candidate.version}.log`;
    const header = `[${new Date().toISOString()}] ${candidate.name}@${candidate.version} phase=${phase} reason=${reason}${Number.isInteger(exitCode) ? ` exit=${exitCode}` : ''}`;
    fs.writeFileSync(path.join(dir, name), `${header}
${text.slice(-4000)}
`, 'utf8');
    return name;
  } catch {
    return null;
  }
}

function writeIncident({ workspace, candidate, phase, reason, exitCode, stderr = '', diagnostic = null }) {
  try {
    const dir = uiIncidentDir(workspace);
    fs.mkdirSync(dir, { recursive: true });
    const incidentId = `inc-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const obj = {
      schema: 'rsi.incident/1',
      incidentId,
      plugin: candidate.name,
      version: candidate.version,
      phase,
      reason,
      ...(Number.isInteger(exitCode) ? { exitCode } : {}),
      ts: new Date().toISOString(),
      layer: candidate.layer,
      source: 'ui_supervisor',
      ...(diagnostic ? { diagnostic } : {}),
      ...(String(stderr ?? '').trim() ? { stderrTail: String(stderr).trim().slice(-2000) } : {}),
    };
    const file = path.join(dir, `${incidentId}.json`);
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(obj)}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch {
    /* incident 写失败不阻塞回退 */
  }
}

export async function reportUiFailure({ workspace, rsiHome, installRoot, env, candidate, phase, reason, exitCode, threshold, preview, stderr = '' }) {
  if (preview) return;
  const diagnostic = writeUiDiagnostic({ workspace, candidate, phase, reason, exitCode, stderr });
  if (kernelLockActive(workspace)) {
    // 拿不到工作区锁：不写账本，写 incident 供持锁内核/下一次控制事务核销；stderr 只落诊断，不进模型上下文。
    writeIncident({ workspace, candidate, phase, reason, exitCode, stderr, diagnostic });
    return;
  }
  try {
    await runControlTransaction({
      workspace,
      command: 'plugin.fail',
      args: { plugin: candidate.name, version: candidate.version, layer: candidate.layer, phase, reason, exitCode, threshold: candidate.layer === 'builtin' ? 999 : threshold, source: 'ui_supervisor' },
      rsiHome,
      installRoot,
      env,
    });
  } catch (err) {
    if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') writeIncident({ workspace, candidate, phase, reason, exitCode, stderr, diagnostic });
    /* 其它错误不阻塞回退 */
  }
}

function snapshotArgs(flags, ws, width, height) {
  const a = ['--workspace', ws, '--snapshot', '--width', String(width ?? 120), '--height', String(height ?? 40), '--color', 'never'];
  if (flags.afterSeq !== undefined) a.push('--after-seq', String(flags.afterSeq));
  if (flags.now !== undefined) a.push('--now', String(flags.now));
  if (flags.session !== undefined) a.push('--session', String(flags.session));
  if (flags.new) a.push('--new');
  if (flags.tab !== undefined) a.push('--tab', String(flags.tab));
  if (flags.filter !== undefined) a.push('--filter', String(flags.filter));
  return a;
}

async function runSnapshotMode({ workspace, rsiHome, flags, env, uiEnvVars }) {
  const info = inspectLedger({ dir: path.join(workspace, '.rsi') });
  const { candidates, resolved } = resolveUiCandidates({
    workspace,
    rsiHome,
    installRoot: INSTALL_ROOT,
    events: info.errors.length > 0 ? [] : info.events,
    pluginSpec: flags.plugin ?? null,
  });
  if (candidates.length === 0) {
    process.stderr.write('TUI 不可用：没有可加载的 UI 版本（builtin tui 缺失或完整性校验失败）\n');
    return 1;
  }
  const width = flags.width !== undefined ? Number(flags.width) : 120;
  const height = flags.height !== undefined ? Number(flags.height) : 40;
  const activeUiSnapshot = resolved?.active ?? null;
  for (const c of candidates) {
    const fallbackFrom = !flags.plugin && activeUiSnapshot && !(activeUiSnapshot.plugin === c.name && activeUiSnapshot.version === c.version && activeUiSnapshot.layer === c.layer) ? `${activeUiSnapshot.plugin}@${activeUiSnapshot.version}` : '';
    const selfLabel = `${c.name}@${c.version} ${c.layer}/${c.state ?? 'stable'}`;
    const envForCandidate = { ...uiEnvVars, RSI_UI_SELF: selfLabel, ...(fallbackFrom ? { RSI_UI_FALLBACK_FROM: fallbackFrom } : {}) };
    const h = spawnUi({ entry: c.entry, args: snapshotArgs(flags, workspace, width, height), env: envForCandidate, interactive: false, cwd: workspace });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        killTree(h.child);
        resolve(124);
      }, 30000);
      h.child.once('exit', (c2) => {
        clearTimeout(timer);
        resolve(c2 ?? 1);
      });
      h.child.once('error', () => {
        clearTimeout(timer);
        resolve(1);
      });
    });
    if (code === 0) {
      process.stdout.write(h.stdout);
      return 0;
    }
    /* 快照不写账本：失败只静默回退下一个候选 */
  }
  process.stderr.write('TUI 快照失败：所有候选 UI 都无法渲染（可运行 rsi status / rsi events 查看）\n');
  return 1;
}

async function loadUiConfig(flags, env, workspace) {
  try {
    const res = await loadConfigLayers({ cwd: workspace, rsiHome: flags.rsiHome, configPath: flags.config, flags: {}, env, installRoot: INSTALL_ROOT });
    return { config: res.config, credentialFound: Boolean(res.secret?.found) };
  } catch (err) {
    return { config: null, credentialFound: false, error: String(err?.message ?? err) };
  }
}

export async function cmdTui(args, deps = {}) {
  const flags = parseArgs(args);
  const env = deps.env ?? process.env;
  const out = deps.output ?? process.stdout;
  if (flags.help) {
    out.write(tuiUsage());
    return 0;
  }
  if (flags._.length > 0) throw new TuiUsageError(`tui 不接受位置参数：${flags._.join(' ')}`);
  const workspace = path.resolve(flags.workspace ?? env.RSI_WORKSPACE ?? process.cwd());
  const rsiHome = path.resolve(flags.rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi'));
  const loadedCfg = await loadUiConfig(flags, env, workspace);
  const config = loadedCfg?.config ?? null;
  // 命令行 --color 优先；否则用配置 ui.color（C2）。
  const color = flags.color ?? config?.ui?.color ?? 'auto';
  if (!['auto', 'never', 'always'].includes(color)) throw new TuiUsageError(`--color 必须 auto|never|always（收到 ${color}）`);
  const uiEnvVars = uiEnv({ workspace, rsiHome, color, pluginConfig: config, flags, env });
  // 只传“凭据可用”这一非秘密标记；绝不注入 provider 密钥变量或内联密钥。
  uiEnvVars.RSI_CREDENTIAL_AVAILABLE = loadedCfg?.credentialFound ? '1' : '0';
  if (loadedCfg?.error) uiEnvVars.RSI_UI_CONFIG_ERROR = String(loadedCfg.error).replace(/^配置错误：\s*/, '').slice(0, 600);
  if (config?.ui) {
    const minW = Math.max(60, Number(config.ui.minWidth) || 80);
    const minH = Math.max(16, Number(config.ui.minHeight) || 24);
    uiEnvVars.RSI_UI_MIN_WIDTH = String(minW);
    uiEnvVars.RSI_UI_MIN_HEIGHT = String(minH);
    if (process.stdout.isTTY && !flags.snapshot && (process.stdout.columns || 0) < minW) {
      process.stderr.write(`TUI 需要至少 ${minW} 列（当前 ${process.stdout.columns || 0}）；请放大终端或改用 rsi status / rsi events。
`);
      return 2;
    }
    if (process.stdout.isTTY && !flags.snapshot && (process.stdout.rows || 0) < minH) {
      process.stderr.write(`TUI 需要至少 ${minH} 行（当前 ${process.stdout.rows || 0}）；请放大终端或改用 rsi status / rsi events。
`);
      return 2;
    }
  }

  if (flags.snapshot) return await runSnapshotMode({ workspace, rsiHome, flags, env, uiEnvVars });

  const preview = Boolean(flags.plugin);
  const threshold = Number.isInteger(config?.ui?.quarantineAfterFailures) ? config.ui.quarantineAfterFailures : 2;
  const startTimeout = config?.ui?.startTimeoutMs ?? 5000;
  const hangMs = config?.ui?.hangMs ?? 10000;

  // 交互模式：先启动受信 host（单实例；已有活 host 时返回 null，只做界面）。
  let host = null;
  if (!flags.noHost) {
    try {
      // C2：host 启动的内核必须看到与 UI 相同的 RSI_HOME / RSI_CONFIG（否则 run 用另一套配置/插件）。
      const hostEnv = {
        ...env,
        RSI_HOME: rsiHome,
        ...(flags.config !== undefined
          ? { RSI_CONFIG: path.resolve(workspace, String(flags.config)) }
          : env.RSI_CONFIG !== undefined
            ? { RSI_CONFIG: env.RSI_CONFIG }
            : {}),
      };
      const hostLog = (msg) => {
        try {
          const dir = path.join(workspace, '.rsi', 'ui', 'diagnostics');
          fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(path.join(dir, 'tui-host.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');
        } catch {
          /* ignore */
        }
        try {
          deps.onLog?.(msg);
        } catch {
          /* ignore */
        }
      };
      host = startTuiHost({ workspace, env: hostEnv, onLog: hostLog });
    } catch {
      host = null;
    }
  }
  let currentHandle = null;
  let stoppingSignal = null;
  let forcedExitTimer = null;
  const signalExitCode = () => (stoppingSignal === 'SIGTERM' ? 143 : stoppingSignal === 'SIGHUP' ? 129 : 130);
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      if (host) host.stop();
    } catch {
      /* ignore */
    }
    if (currentHandle) {
      try {
        const fd3 = currentHandle.child.stdio && currentHandle.child.stdio[3];
        if (fd3 && !fd3.destroyed) fd3.destroy();
      } catch {
        /* ignore */
      }
    }
    if (process.stdout.isTTY) {
      try {
        process.stdout.write('\u001b[?25h\u001b[0m');
      } catch {
        /* ignore */
      }
    }
  };
  // B6：启动器收到 SIGINT/SIGTERM/SIGHUP 时杀 UI 树、关 fd3、恢复终端并以信号退出码结束；
  // 收到第二次信号立即退出（避免卡死）。
  const onSignal = (sig) => {
    if (stoppingSignal) {
      try {
        if (currentHandle) killTree(currentHandle.child);
      } catch {
        /* ignore */
      }
      cleanup();
      process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
    }
    stoppingSignal = sig;
    try {
      if (currentHandle) killTree(currentHandle.child);
    } catch {
      /* ignore */
    }
    cleanup();
    forcedExitTimer = setTimeout(() => process.exit(signalExitCode()), 1500);
    if (typeof forcedExitTimer.unref === 'function') forcedExitTimer.unref();
  };
  const signalNames = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signalNames) process.once(sig, onSignal);
  try {
    let reloadCount = 0;
    for (;;) {
      if (stoppingSignal) return signalExitCode();
      let reloaded = false;
      const info = inspectLedger({ dir: path.join(workspace, '.rsi') });
      const { candidates, resolved } = resolveUiCandidates({
        workspace,
        rsiHome,
        installRoot: INSTALL_ROOT,
        events: info.errors.length > 0 ? [] : info.events,
        pluginSpec: flags.plugin ?? null,
      });
      const activeUiRun = resolved?.active ?? null;
      for (const c of candidates) {
        if (stoppingSignal) return signalExitCode();
        const uiArgs = ['--workspace', workspace, '--color', color, '--plugin', `${c.name}@${c.version}`];
        if (flags.session !== undefined) uiArgs.push('--session', String(flags.session));
        if (flags.new) uiArgs.push('--new');
        if (flags.tab !== undefined) uiArgs.push('--tab', String(flags.tab));
        if (flags.filter !== undefined) uiArgs.push('--filter', String(flags.filter));
        const fallbackFrom = !flags.plugin && activeUiRun && !(activeUiRun.plugin === c.name && activeUiRun.version === c.version && activeUiRun.layer === c.layer) ? `${activeUiRun.plugin}@${activeUiRun.version}` : '';
        const selfLabel = `${c.name}@${c.version} ${c.layer}/${c.state ?? 'stable'}`;
        const envForCandidate = { ...uiEnvVars, RSI_UI_SELF: selfLabel, ...(fallbackFrom ? { RSI_UI_FALLBACK_FROM: fallbackFrom } : {}) };
        const h = spawnUi({ entry: c.entry, args: uiArgs, env: envForCandidate, interactive: true, cwd: workspace });
        currentHandle = h;
        const ready = await h.waitReady(startTimeout);
        if (!ready) {
          killTree(h.child);
          currentHandle = null;
          if (stoppingSignal) return signalExitCode();
          await reportUiFailure({ workspace, rsiHome, installRoot: INSTALL_ROOT, env, candidate: c, phase: 'start', reason: 'start_timeout', preview, stderr: h.stderr });
          continue;
        }
        if (stoppingSignal) {
          killTree(h.child);
          currentHandle = null;
          return signalExitCode();
        }
        // 运行期：监控心跳与退出。
        const result = await new Promise((resolve) => {
          let done = false;
          const finish = (r) => {
            if (done) return;
            done = true;
            clearInterval(watch);
            clearInterval(termWatch);
            resolve(r);
          };
          const watch = setInterval(() => {
            if (Date.now() - h.lastHeartbeat > hangMs) finish({ type: 'hang' });
          }, 250);
          const termWatch = setInterval(() => {
            if (stoppingSignal || deps.stopRequested?.()) finish({ type: 'signal' });
          }, 200);
          h.child.once('exit', (code, signal) => finish({ type: 'exit', code, signal }));
          h.child.once('error', (err) => finish({ type: 'error', err }));
        });
        currentHandle = null;
        if (stoppingSignal || result.type === 'signal') {
          killTree(h.child);
          return signalExitCode();
        }
        if (result.type === 'exit' && result.code === 0) {
          return 0;
        }
        if (result.type === 'exit' && result.code === 75) {
          // 用户显式 R 重载：重新 spawn（不 mid-render 换代码）。
          reloadCount += 1;
          if (reloadCount > 10) return 1;
          reloaded = true;
          break;
        }
        if (result.type === 'hang') {
          killTree(h.child);
          await reportUiFailure({ workspace, rsiHome, installRoot: INSTALL_ROOT, env, candidate: c, phase: 'runtime', reason: 'heartbeat_timeout', preview, stderr: h.stderr });
          continue;
        }
        // 非零退出 / 被信号杀死（code=null）/ spawn 错误：都不是正常退出，走 plugin.failed 并回退候选。
        killTree(h.child);
        const reason = uiFailureReason(result);
        await reportUiFailure({
          workspace,
          rsiHome,
          installRoot: INSTALL_ROOT,
          env,
          candidate: c,
          phase: 'runtime',
          reason,
          exitCode: Number.isInteger(result.code) ? result.code : null,
          preview,
          stderr: h.stderr,
        });
        continue;
      }
      if (reloaded) continue;
      process.stderr.write('TUI 不可用：所有候选 UI 均失败；请改用纯文本 CLI：rsi status / rsi events。\n');
      return 1;
    }
  } finally {
    for (const sig of signalNames) process.removeListener(sig, onSignal);
    if (forcedExitTimer) clearTimeout(forcedExitTimer);
    cleanup();
  }

}

export { tuiUsage, uiEnv };
