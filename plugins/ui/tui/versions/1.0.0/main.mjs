#!/usr/bin/env node
// 内置 TUI 插件入口（M1e）。独立进程（与外部 UI 插件同一地位，无内置特权）：
// 只读数据首选举公共只读信息 API（RSI_READ_API 注入的 src/cli/read-api.mjs，进程内直读，无 CLI 子进程），
// API 不可用时回退 spawn CLI；写操作仅 .rsi/human/ 队列与用户确认后的 config CLI。
// 启动参数: --workspace <abs> --color auto|never|always [--snapshot --width N --height N --now ISO --after-seq N] [--session <id>] [--new]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createController } from './controller.mjs';
import { renderFrame, renderFrameWithCursor, frameSequence, finishSequence } from './render.mjs';
import { createTheme } from './theme.mjs';
import { deriveModel } from './views.mjs';
import { createTuiDataReader, cliPath, writeFd3, startHeartbeat } from './supervisor-client.mjs';
import { MOUSE_ENABLE, MOUSE_DISABLE } from './mouse.mjs';
import { normalizeKey } from './keys.mjs';
import { createInputDriver } from './input-driver.mjs';

function parseArgs(argv) {
  const out = { _: [] };
  const value = new Set(['--workspace', '--color', '--width', '--height', '--now', '--after-seq', '--session', '--plugin', '--tab', '--filter']);
  const bool = new Set(['--snapshot', '--new', '--help']);
  for (let i = 0; i < argv.length; i += 1) {
    let a = argv[i];
    let inline;
    if (a.includes('=')) {
      const idx = a.indexOf('=');
      inline = a.slice(idx + 1);
      a = a.slice(0, idx);
    }
    if (bool.has(a)) {
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (value.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        v = argv[i + 1];
        i += 1;
      }
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = v;
      continue;
    }
    if (!a.startsWith('-')) out._.push(a);
  }
  return out;
}

function intOr(v, def) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : def;
}

function envInt(name, def) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : def;
}

/** 调 rsi config set --stdin-json（写配置只能走共享 CLI；密钥只经 stdin）。 */
function runConfigSet(patch, { dryRun, testConnection, env }) {
  return new Promise((resolve) => {
    const args = [cliPath(env), 'config', 'set', '--stdin-json', '--json'];
    if (dryRun) args.push('--dry-run');
    if (testConnection) args.push('--test-connection');
    let child;
    try {
      child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, error: { message: `无法启动 rsi config：${err.message}` } });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', (err) => resolve({ ok: false, error: { message: `rsi config 启动失败：${err.message}` } }));
    child.on('close', () => {
      try {
        const obj = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop() ?? '{}');
        resolve(obj);
      } catch {
        resolve({ ok: false, error: { message: `rsi config 输出无法解析：${(stderr || stdout).slice(0, 200)}` } });
      }
    });
    try {
      child.stdin.end(`${JSON.stringify(patch)}\n`);
    } catch {
      /* ignore */
    }
  });
}

async function runSnapshot(args) {
  const workspace = path.resolve(args.workspace ?? process.env.RSI_WORKSPACE ?? process.cwd());
  const width = intOr(args.width, 120);
  const height = intOr(args.height, 40);
  const eventWindow = envInt('RSI_EVENT_WINDOW', 500);
  const actionWindow = envInt('RSI_ACTION_WINDOW', 200);
  const reader = await createTuiDataReader(process.env);
  const data = await reader.fetchSnapshotData({ workspace, sessionId: args.session ?? null, eventWindow, env: process.env, afterSeq: args.afterSeq ?? null });
  if (data.error) {
    process.stderr.write(`TUI 读取失败：${data.error}\n`);
    return 1;
  }
  const now = args.now ? new Date(args.now) : new Date();
  const cfgView = data.config?.config ?? null;
  const settingsView = cfgView
    ? {
        provider: cfgView.model?.provider ?? '-',
        model: cfgView.model?.model ?? '-',
        baseUrl: cfgView.model?.baseUrl ?? '-',
        contextWindow: cfgView.model?.contextWindow ?? '-',
        maxOutputTokens: cfgView.model?.maxOutputTokens ?? '-',
        credential: data.config?.credential?.found ? `${data.config.credential.mode} (${data.config.credential.apiKeyEnv})` : cfgView.model?.credentialMode && cfgView.model.credentialMode !== 'none' ? `${cfgView.model.credentialMode}（已配置）` : '未设置',
        budgetMode: cfgView.budget?.mode ?? '-',
      }
    : null;
  const model = deriveModel({
    status: data.status,
    events: data.events,
    config: data.config,
    sessionId: args.session ?? null,
    now: Number.isNaN(now.getTime()) ? new Date() : now,
    actionWindow,
    eventWindow,
    queue: [],
    flash: null,
    input: null,
    ui: { settingsReadOnly: true, snapshot: true, tab: args.tab ?? 'overview', filter: args.filter ?? '', focused: args.tab === 'overview' ? 'panel' : 'input', scrollFromBottom: args.tab === 'overview' ? Number.MAX_SAFE_INTEGER : 0, fallbackFrom: process.env.RSI_UI_FALLBACK_FROM ?? null, selfLabel: process.env.RSI_UI_SELF ?? null, configError: process.env.RSI_UI_CONFIG_ERROR || null },
    settings: args.tab === 'settings' ? settingsView : null,
    pendingSessionNew: Boolean(args.new),
    filter: args.filter ?? '',
    tab: args.tab ?? 'overview',
  });
  model.version = process.env.RSI_VERSION ?? model.version;
  if (args.new) {
    model.restore = { mode: 'new', sessions: model.sessionList, unknownActions: [], pendingActions: [], openIntents: [], hints: [], constraints: [], tools: [], modes: [], budget: null, bootDigest: null, error: null };
    model.pendingSessionNew = true;
  }
  const lines = renderFrame(model, { width, height, color: 'never', snapshot: true, env: process.env, stdoutIsTTY: false });
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function runInteractive(args) {
  const workspace = path.resolve(args.workspace ?? process.env.RSI_WORKSPACE ?? process.cwd());
  const color = args.color ?? process.env.RSI_UI_COLOR ?? 'auto';
  const width = intOr(args.width, process.stdout.columns || 120);
  const height = intOr(args.height, process.stdout.rows || 40);
  const eventWindow = envInt('RSI_EVENT_WINDOW', 500);
  const actionWindow = envInt('RSI_ACTION_WINDOW', 200);
  const refreshMs = Math.max(100, envInt('RSI_REFRESH_MS', 500));
  const heartbeatMs = Math.max(250, envInt('RSI_HEARTBEAT_MS', 2000));
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    // 无终端：输出一帧纯文本后退出（不进入交互、不写 human 命令）。
    return await runSnapshot({ ...args, width: String(width), height: String(height) });
  }
  const nowDate = args.now ? new Date(args.now) : null;
  const theme = createTheme({ color, env: process.env, stdoutIsTTY: true });
  const controller = createController({
    workspace,
    env: process.env,
    eventWindow,
    actionWindow,
    now: () => (args.now ? new Date(args.now).getTime() : Date.now()),
    onConfig: (req) => runConfigSet(req.patch, { dryRun: req.dryRun, testConnection: req.testConnection, env: process.env }),
    onExit: () => {},
  });
  // 首帧：公共只读 API 进程内直读（API 不可用时 read reader 已回退 CLI）。
  const reader = await createTuiDataReader(process.env);
  const initial = await reader.fetchSnapshotData({ workspace, sessionId: args.session ?? null, eventWindow, env: process.env });
  if (initial.error) {
    process.stdout.write(`TUI 读取失败：${initial.error}\n`);
    return 1;
  }
  controller.observeData(initial);
  let lastSeq = (controller.state.data.events ?? []).reduce((m, e) => Math.max(m, Number.isFinite(e?.seq) ? e.seq : 0), 0);
  let hadEvents = (controller.state.data.events ?? []).length > 0;
  if (args.new) {
    controller.state.sessionId = null;
    controller.state.startNew = true;
  }
  if (args.tab && typeof args.tab === 'string') {
    controller.state.tab = args.tab;
    if (args.tab === 'overview') {
      controller.state.focused = 'panel';
      controller.state.scrollFromBottom = Number.MAX_SAFE_INTEGER;
    }
  }
  writeFd3({ type: 'ready' });
  const stopHeartbeat = startHeartbeat(heartbeatMs);

  let closed = false;
  let inFlight = false;
  let lastRender = '';
  let exitCode = 0;
  let lastHits = [];
  let inputDriver = null;
  const writeOut = (s) => {
    try {
      process.stdout.write(s);
    } catch {
      /* 终端关闭 */
    }
  };
  let mouseEnabled = false;
  const disableMouse = () => {
    if (!mouseEnabled) return;
    mouseEnabled = false;
    try {
      fs.writeSync(1, MOUSE_DISABLE);
    } catch {
      /* ignore */
    }
  };
  const draw = (force = false) => {
    if (closed) return;
    const m = controller.model();
    m.version = process.env.RSI_VERSION ?? m.version;
    const w = process.stdout.columns || width;
    const h = process.stdout.rows || height;
    // 光标：隐藏 → 清屏重绘 → 定位到输入框光标并显示（overlay/面板焦点/快照隐藏）；滚动 clamp 回写。
    const frame = renderFrameWithCursor(m, { width: w, height: h, color, snapshot: false, env: process.env, stdoutIsTTY: true, theme });
    controller.state.scrollFromBottom = frame.scroll.fromBottom;
    lastHits = Array.isArray(frame.hits) ? frame.hits : [];
    const body = frameSequence({ lines: frame.lines, cursor: frame.cursor });
    if (!force && body === lastRender) return;
    lastRender = body;
    writeOut(body);
  };
  const refresh = async () => {
    if (inFlight || closed) return;
    if (controller.state.autoPaused) return;
    inFlight = true;
    try {
      // 初始取 --tail；之后按 afterSeq 增量拉取并合并（窗口有界由 observeData 截断，C2）。
      const data = await reader.fetchDataAsync({
        workspace,
        sessionId: controller.state.sessionId ?? args.session ?? null,
        eventWindow,
        env: process.env,
        afterSeq: hadEvents ? lastSeq : null,
      });
      if (data.status) {
        let events = controller.state.data.events ?? [];
        if (Array.isArray(data.events) && data.events.length > 0) {
          const seen = new Set(events.map((e) => e.seq));
          const fresh = data.events.filter((e) => !seen.has(e.seq));
          if (fresh.length > 0) {
            events = [...events, ...fresh];
            lastSeq = Math.max(lastSeq, ...fresh.map((e) => (Number.isFinite(e?.seq) ? e.seq : 0)));
            hadEvents = true;
          }
        }
        controller.observeData({ status: data.status, events, config: data.config });
        draw();
        if (controller.state.exitRequested) finish(controller.state.exitCode);
      }
    } catch {
      /* 读取失败保留上一帧（不崩溃） */
    } finally {
      inFlight = false;
    }
  };
  const timer = setInterval(refresh, refreshMs);
  if (typeof timer.unref === 'function') timer.unref();

  const finish = (code) => {
    if (closed) return;
    closed = true;
    exitCode = typeof code === 'number' ? code : 0;
    clearInterval(timer);
    stopHeartbeat();
    if (inputDriver) inputDriver.dispose();
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
    } catch {
      /* ignore */
    }
    try {
      process.stdin.pause();
    } catch {
      /* ignore */
    }
    disableMouse();
    writeOut(finishSequence());
    process.exitCode = exitCode;
    // 给 stdout 一点时间 flush；用 exit 保证宿主及时收到状态。
    if (process.stdout.writableLength > 0) process.stdout.write('', () => process.exit(exitCode));
    else process.exit(exitCode);
  };

  process.stdin.setRawMode(true);
  process.stdin.resume();
  writeOut('[?2004h'); // 启用括号粘贴（多行粘贴由 pasteText 插入草稿，不按 Enter 提前提交）
  mouseEnabled = true;
  writeOut(MOUSE_ENABLE);
  // 不再使用 readline.emitKeypressEvents：它会把 SGR 鼠标序列拆成数字/分号 keypress 写进输入框。
  // 原始 stdin 由 input-driver/stdin 在字节层统一解析：鼠标（含跨 chunk 拆分）被完整吞掉，键盘/粘贴照常。
  inputDriver = createInputDriver({
    controller,
    getHits: () => lastHits,
    draw,
    finish: (code) => finish(code),
    isClosed: () => closed,
  });
  process.stdin.on('data', (chunk) => {
    if (closed) return;
    inputDriver.push(chunk);
  });
  const onResize = () => draw(true);
  process.stdout.on('resize', onResize);
  process.on('SIGWINCH', onResize);
  process.on('SIGINT', () => {
    controller.handleCtrlC();
    draw();
    if (controller.state.exitRequested) finish(controller.state.exitCode);
  });
  process.on('SIGTERM', () => finish(0));
  process.on('exit', () => {
    if (mouseEnabled) {
      try {
        fs.writeSync(1, MOUSE_DISABLE);
      } catch {
        /* ignore */
      }
    }
  });
  draw(true);
  await new Promise(() => {});
  return exitCode;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'rsi tui（内置 TUI 插件）：--workspace <dir> --color auto|never|always [--snapshot --width N --height N --now ISO] [--session <id>] [--new] [--tab <id>] [--filter <文本>]\n' +
        '交互：Tab 打开/关闭总面板（全部区域一屏）；数字键或 --tab 打开单面板；鼠标左键点击标签/分区/关闭/确认取消/输入框，滚轮滚动；\n' +
        '面板聚焦按 / 回到输入框并预填 /（斜杠命令），f 打开过滤（Enter 应用，Esc 退出保留当前过滤）；Esc/Tab 返回会话流。\n',
    );
    return 0;
  }
  if (args.snapshot) return await runSnapshot(args);
  return await runInteractive(args);
}

main()
  .then((code) => {
    if (typeof code === 'number') {
      process.exitCode = code;
      if (code !== 0 || process.argv.includes('--snapshot')) process.exit(code);
    }
  })
  .catch((err) => {
    process.stderr.write(`TUI 启动失败：${err?.message ?? err}\n`);
    process.exitCode = 1;
  });

export { parseArgs, normalizeKey };
