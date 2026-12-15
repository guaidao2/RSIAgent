// 真实 PTY 最小交互烟测（M1e 可选）：仅在 Linux 且存在 util-linux `script` 时运行；其他平台 skip。
// 不引入依赖：用 `script -q -e -c <cmd> /dev/null` 分配伪终端，向 stdin 写真实按键。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { openLedger } from '../src/kernel/ledger.mjs';
import { makeTempDir, removeTempDir, sleep } from './helpers.mjs';
import { cleanEnv, eventsOf } from './m1e-helpers.mjs';

const REPO_ROOT = process.cwd();
const CLI_PATH = path.join(REPO_ROOT, 'src', 'cli', 'rsi.mjs');
const SCRIPT_BIN = ['/usr/bin/script', '/bin/script'].find((p) => fs.existsSync(p)) ?? null;
const scriptUsable = (() => {
  if (process.platform !== 'linux' || !SCRIPT_BIN) return false;
  try {
    const r = spawnSync(SCRIPT_BIN, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0;
  } catch {
    return false;
  }
})();

const shQuote = (s) => `'${String(s).replace(/'/g, `'"'"'`)}'`;

function startPty(cmd, { cwd = process.cwd(), env } = {}) {
  const child = spawn(SCRIPT_BIN, ['-q', '-e', '-c', cmd, '/dev/null'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const st = { out: '', err: '', exited: false, exitCode: null };
  child.stdout.on('data', (d) => {
    st.out += d.toString('utf8');
  });
  child.stderr.on('data', (d) => {
    st.err += d.toString('utf8');
  });
  child.once('close', (code) => {
    st.exited = true;
    st.exitCode = code;
  });
  return { child, st };
}

const SETUP_STTY = "stty rows 40 cols 120 < /dev/tty 2>/dev/null || stty rows 40 cols 120 2>/dev/null || true";

function stripAnsi(s) {
  return String(s).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
}

async function waitFor(fn, timeoutMs = 12000, interval = 100) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeoutMs) return false;
    await sleep(interval);
  }
}

test('PTY 烟测：真实终端启动 TUI，运行中输入 steering（写 human/hint）、Ctrl-C 停 run 不退出、/exit 退出码 0', { skip: scriptUsable ? false : '平台无 PTY 工具（仅 Linux + util-linux script 运行）' }, async () => {
  const root = makeTempDir('m1e-pty');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    // 预置一个“活跃 run”账本：TUI 默认恢复并附着，输入应走 steering，Ctrl-C 应写 stop。
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    const sid = 'ses-00000000-00000001';
    const rid = 'run-00000000-00000001';
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: 'PTY 烟测目标', createdBy: 'human', channel: 'cli' }, sessionId: sid, runId: null }, { fsync: true });
    l.append({ type: 'run.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: 'PTY 烟测目标', previousRunId: null, budget: { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 60000, maxTokens: null }, model: 'gpt-4o' }, sessionId: sid, runId: rid }, { fsync: true });
    l.append({ type: 'action.registered', actor: { kind: 'kernel', id: 'main' }, data: { actionId: 'act-00000000-00000001', turn: 1, callIndex: 0, callId: 'c1', tool: 'bash', args: { command: 'sleep 60', expect: { statement: '等待' } }, cwd: ws }, sessionId: sid, runId: rid }, { fsync: true });
    l.close();
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'pty-test-key', RSI_WORKSPACE: ws, TERM: 'xterm-256color' });
    // util-linux script 在无控制终端时分配 0×0 PTY：在会话内先设行/列再启动 TUI（不改产品最小尺寸语义）。
    const setSize = 'stty rows 40 cols 120 < /dev/tty 2>/dev/null || stty rows 40 cols 120 2>/dev/null || true';
    const cmd = `${setSize}; ${[shQuote(process.execPath), shQuote(CLI_PATH), 'tui', '--workspace', shQuote(ws), '--color', 'never'].join(' ')}`;
    const child = spawn(SCRIPT_BIN, ['-q', '-e', '-c', cmd, '/dev/null'], { cwd: ws, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let exited = false;
    let exitCode = null;
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.once('close', (code) => {
      exited = true;
      exitCode = code;
    });
    try {
      const started = await waitFor(() => stripAnsi(out).includes('RSIAgent'), 15000);
      assert.ok(started, `TUI 未在 PTY 中启动：stdout=${stripAnsi(out).slice(-500)} stderr=${err.slice(-500)}`);
      await sleep(700); // 等 raw mode/读写就绪
      // 运行中输入 steer me + Enter
      child.stdin.write('steer me');
      await sleep(200);
      child.stdin.write('\r');
      const hintFile = await waitFor(() => {
        const dir = path.join(ws, '.rsi', 'human');
        try {
          return fs.readdirSync(dir).some((n) => /^cmd-/.test(n) && n.endsWith('.json') && JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).kind === 'hint');
        } catch {
          return false;
        }
      }, 10000);
      assert.ok(hintFile, `运行中 Enter 未写 human hint 文件：stdout=${stripAnsi(out).slice(-800)} stderr=${err.slice(-500)}`);
      const hintObj = fs
        .readdirSync(path.join(ws, '.rsi', 'human'))
        .filter((n) => /^cmd-/.test(n) && n.endsWith('.json'))
        .map((n) => JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'human', n), 'utf8')))
        .find((o) => o.kind === 'hint');
      assert.equal(hintObj.channel, 'ui');
      assert.equal(hintObj.source, 'ui');
      assert.equal(hintObj.payload.text, 'steer me');
      assert.equal(hintObj.payload.delivery, 'steer');
      // 运行中 Ctrl-C：写 stop，TUI 不退出
      child.stdin.write('\x03');
      const stopFile = await waitFor(() => {
        const dir = path.join(ws, '.rsi', 'human');
        try {
          return fs.readdirSync(dir).some((n) => /^cmd-/.test(n) && n.endsWith('.json') && JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).kind === 'stop');
        } catch {
          return false;
        }
      }, 10000);
      assert.ok(stopFile, `运行中 Ctrl-C 未写 stop：stdout=${stripAnsi(out).slice(-800)} stderr=${err.slice(-500)}`);
      await sleep(300);
      assert.equal(exited, false, 'Ctrl-C 停止 run 时 TUI 不得退出');
      // /exit 只退界面
      child.stdin.write('/exit');
      await sleep(200);
      child.stdin.write('\r');
      const done = await waitFor(() => exited, 10000);
      if (!done) child.kill('SIGKILL');
      assert.ok(done, `/exit 未退出 TUI：stdout=${stripAnsi(out).slice(-800)} stderr=${err.slice(-500)}`);
      assert.equal(exitCode, 0, `/exit 退出码应为 0（实际 ${exitCode}）`);
      // 账本中仍有该 session/run（退出不关闭/不删除）
      const evs = eventsOf(ws);
      assert.ok(evs.some((e) => e.type === 'run.started' && e.sessionId === sid));
      assert.ok(!evs.some((e) => e.type === 'session.closed'));
      // 光标/重绘/鼠标：隐藏→定位显示、退出关闭鼠标模式
      assert.ok(out.includes('[?25l'), '重绘前隐藏光标');
      assert.match(out, /\[\d+;\d+H\[\?25h/, '渲染后按输入框光标定位并显示');
      assert.ok(out.includes('[?1000h') && out.includes('[?1006h'), '进入交互开启 SGR 鼠标报告');
      assert.ok(out.includes('[?1000l') && out.includes('[?1006l'), '退出后关闭鼠标报告');
    } finally {
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    removeTempDir(root);
  }
});

test('PTY 烟测：启动器收到 SIGTERM 时杀 UI 子进程、恢复终端并按 143 退出（不残留 UI 进程）', { skip: scriptUsable ? false : '平台无 PTY 工具（仅 Linux + util-linux script 运行）' }, async () => {
  const root = makeTempDir('m1e-pty-signal');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'pty-signal-key', RSI_WORKSPACE: ws, TERM: 'xterm-256color' });
    const pidfile = path.join(root, 'launcher.pid');
    const setSize = 'stty rows 40 cols 120 < /dev/tty 2>/dev/null || stty rows 40 cols 120 2>/dev/null || true';
    const cmd = `${setSize}; echo $$ > ${shQuote(pidfile)}; exec ${shQuote(process.execPath)} ${shQuote(CLI_PATH)} tui --workspace ${shQuote(ws)} --color never --no-host`;
    const child = spawn(SCRIPT_BIN, ['-q', '-e', '-c', cmd, '/dev/null'], { cwd: ws, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let exited = false;
    let exitCode = null;
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.once('close', (code) => {
      exited = true;
      exitCode = code;
    });
    try {
      const ready = await waitFor(() => fs.existsSync(pidfile) && stripAnsi(out).includes('RSIAgent'), 15000);
      assert.ok(ready, `启动器未就绪：stdout=${stripAnsi(out).slice(-500)} stderr=${err.slice(-500)}`);
      const pid = Number(fs.readFileSync(pidfile, 'utf8').trim());
      assert.ok(Number.isInteger(pid) && pid > 0, 'launcher pid');
      await sleep(600);
      process.kill(pid, 'SIGTERM');
      const done = await waitFor(() => exited, 12000);
      if (!done) child.kill('SIGKILL');
      assert.ok(done, `SIGTERM 后启动器未退出：stdout=${stripAnsi(out).slice(-500)} stderr=${err.slice(-500)}`);
      assert.equal(exitCode, 143, `SIGTERM 退出码应为 143（实际 ${exitCode}）`);
      // 终端恢复：光标可见/复位序列已输出
      assert.ok(out.includes('\u001b[?25h'), '应输出恢复光标序列 ESC[?25h');
      // UI 子进程必须已被清理（给内核/进程组一点收尾时间）
      await sleep(700);
      const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
      if (ps.status === 0) {
        const alive = (ps.stdout || '')
          .split('\n')
          .filter((l) => l.includes(ws) && l.includes('tui') && l.includes('versions'));
        assert.equal(alive.length, 0, `启动器退出后仍有 UI 子进程：${alive.join(' | ')}`);
      }
    } finally {
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    removeTempDir(root);
  }
});

test('PTY setup：真实 TTY 行编辑（左移插入、Home/End、退格、Ctrl+U）与历史上下；连续多问完成并写 0600', { skip: scriptUsable ? false : '平台无 PTY 工具（仅 Linux + util-linux script 运行）' }, async () => {
  const root = makeTempDir('m1e-pty-setup-edit');
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'pty-setup-env-key', TERM: 'xterm-256color' });
    const cmd = `${SETUP_STTY}; exec ${shQuote(process.execPath)} ${shQuote(CLI_PATH)} setup --rsi-home ${shQuote(home)} --no-test`;
    const { child, st } = startPty(cmd, { env, cwd: process.cwd() });
    const waitPrompt = async (marker) => {
      const ok = await waitFor(() => stripAnsi(st.out).includes(marker), 15000);
      assert.ok(ok, `等待提示 ${marker} 超时；输出尾部：${stripAnsi(st.out).slice(-600)} stderr=${st.err.slice(-300)}`);
    };
    try {
      await waitPrompt('模型协议 provider');
      child.stdin.write('\r');
      await waitPrompt('接口 baseUrl');
      // 行编辑测试后 Ctrl+U 清空并输入最终合法 URL
      child.stdin.write('abc');
      await sleep(80);
      child.stdin.write('\u001b[D');
      await sleep(60);
      child.stdin.write('X');
      await sleep(60);
      child.stdin.write('\u001b[H');
      await sleep(60);
      child.stdin.write('H');
      await sleep(60);
      child.stdin.write('\u001b[F');
      await sleep(60);
      child.stdin.write('T');
      await sleep(60);
      child.stdin.write('\u007f');
      await sleep(60);
      child.stdin.write('\u0015');
      await sleep(60);
      child.stdin.write('http://127.0.0.1:9/v1\r');
      await waitPrompt('模型名 model');
      // Up 历史回忆上一条（baseUrl 行），Ctrl+U 清空后输入最终 model
      child.stdin.write('\u001b[A');
      await sleep(250);
      const recalled = stripAnsi(st.out).split('http://127.0.0.1:9/v1').length - 1;
      assert.ok(recalled >= 2, `Up 未回忆历史行（出现 ${recalled} 次）：${stripAnsi(st.out).slice(-500)}`);
      child.stdin.write('\u0015');
      await sleep(80);
      child.stdin.write('gpt-4o\r');
      await waitPrompt('密钥来源');
      child.stdin.write('\r'); // 默认 env（RSI_MODEL_KEY 已设置）
      await waitPrompt('密钥环境变量名');
      child.stdin.write('\r');
      await waitPrompt('contextWindow');
      child.stdin.write('\r');
      await waitPrompt('maxOutputTokens');
      child.stdin.write('\r');
      await waitPrompt('预算模式');
      child.stdin.write('\r');
      await waitPrompt('确认写入');
      child.stdin.write('y\r');
      const done = await waitFor(() => st.exited, 12000);
      assert.ok(done, `setup 未退出：${stripAnsi(st.out).slice(-600)} stderr=${st.err.slice(-300)}`);
      assert.equal(st.exitCode, 0, `stdout=${stripAnsi(st.out).slice(-600)} stderr=${st.err.slice(-300)}`);
      const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
      assert.equal(cfg.model.baseUrl, 'http://127.0.0.1:9/v1', '左移/Home/End/退格/Ctrl+U 后 baseUrl 正确');
      assert.equal(cfg.model.model, 'gpt-4o');
      assert.equal(cfg.model.apiKeyEnv, 'RSI_MODEL_KEY');
      assert.equal(cfg.model.apiKey, undefined);
      assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);
    } finally {
      if (!st.exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    removeTempDir(root);
  }
});

test('PTY setup：环境变量为空不打断——保留已填字段，选直接输入 key（掩码 raw 编辑）继续并写 inline 0600', { skip: scriptUsable ? false : '平台无 PTY 工具（仅 Linux + util-linux script 运行）' }, async () => {
  const root = makeTempDir('m1e-pty-setup-envfallback');
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = cleanEnv({ RSI_HOME: home, TERM: 'xterm-256color' }); // 无 RSI_MODEL_KEY
    const cmd = `${SETUP_STTY}; exec ${shQuote(process.execPath)} ${shQuote(CLI_PATH)} setup --rsi-home ${shQuote(home)} --no-test`;
    const { child, st } = startPty(cmd, { env, cwd: process.cwd() });
    const waitPrompt = async (marker) => {
      const ok = await waitFor(() => stripAnsi(st.out).includes(marker), 15000);
      assert.ok(ok, `等待提示 ${marker} 超时；输出尾部：${stripAnsi(st.out).slice(-600)} stderr=${st.err.slice(-300)}`);
    };
    try {
      await waitPrompt('模型协议 provider');
      child.stdin.write('\r');
      await waitPrompt('接口 baseUrl');
      child.stdin.write('http://127.0.0.1:9/v1\r');
      await waitPrompt('模型名 model');
      child.stdin.write('gpt-4o\r');
      await waitPrompt('密钥来源');
      child.stdin.write('env\r');
      await waitPrompt('密钥环境变量名');
      child.stdin.write('\r'); // 默认 RSI_MODEL_KEY 为空
      await waitPrompt('下一步：');
      child.stdin.write('\r'); // 默认：直接输入 key
      await waitPrompt('API key（输入不回显');
      // raw 模式密钥编辑：abc + 左移插入 X + Home Z + End + 退格 + Ctrl+U 清空 → 最终密钥
      child.stdin.write('abc');
      await sleep(60);
      child.stdin.write('\u001b[D');
      await sleep(60);
      child.stdin.write('X');
      await sleep(60);
      child.stdin.write('\u001b[H');
      await sleep(60);
      child.stdin.write('Z');
      await sleep(60);
      child.stdin.write('\u001b[F');
      await sleep(60);
      child.stdin.write('\u007f');
      await sleep(60);
      child.stdin.write('\u0015');
      await sleep(60);
      child.stdin.write('sk-pty-secret');
      await sleep(80);
      child.stdin.write('\r');
      await waitPrompt('contextWindow');
      child.stdin.write('\r');
      await waitPrompt('maxOutputTokens');
      child.stdin.write('\r');
      await waitPrompt('预算模式');
      child.stdin.write('\r');
      await waitPrompt('确认写入');
      child.stdin.write('y\r');
      const done = await waitFor(() => st.exited, 12000);
      assert.ok(done, `setup 未退出：${stripAnsi(st.out).slice(-600)} stderr=${st.err.slice(-300)}`);
      assert.equal(st.exitCode, 0, `stdout=${stripAnsi(st.out).slice(-600)} stderr=${st.err.slice(-300)}`);
      assert.ok(!st.out.includes('sk-pty-secret'), '密钥不得回显/落到终端输出');
      assert.ok(!stripAnsi(st.out).includes('sk-pty-secret'));
      const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
      assert.equal(cfg.model.apiKey, 'sk-pty-secret');
      assert.equal(cfg.model.apiKeyEnv, undefined);
      assert.equal(cfg.model.provider, 'openai-compatible', '已填 provider 保留');
      assert.equal(cfg.model.baseUrl, 'http://127.0.0.1:9/v1', '已填 baseUrl 保留');
      assert.equal(cfg.model.model, 'gpt-4o', '已填 model 保留');
      assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);
      assert.match(stripAnsi(st.out), /环境变量 RSI_MODEL_KEY 未设置\/为空/);
    } finally {
      if (!st.exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    removeTempDir(root);
  }
});

test('PTY setup：Ctrl-C 取消退出 130，不写配置半成品', { skip: scriptUsable ? false : '平台无 PTY 工具（仅 Linux + util-linux script 运行）' }, async () => {
  const root = makeTempDir('m1e-pty-setup-cancel');
  try {
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'pty-cancel-key', TERM: 'xterm-256color' });
    const cmd = `${SETUP_STTY}; exec ${shQuote(process.execPath)} ${shQuote(CLI_PATH)} setup --rsi-home ${shQuote(home)} --no-test`;
    const { child, st } = startPty(cmd, { env, cwd: process.cwd() });
    try {
      const ready = await waitFor(() => stripAnsi(st.out).includes('模型协议 provider'), 15000);
      assert.ok(ready, `setup 未启动：${stripAnsi(st.out).slice(-400)} stderr=${st.err.slice(-300)}`);
      child.stdin.write('\u0003');
      const done = await waitFor(() => st.exited, 12000);
      assert.ok(done, `Ctrl-C 后 setup 未退出：${stripAnsi(st.out).slice(-500)} stderr=${st.err.slice(-300)}`);
      assert.equal(st.exitCode, 130, `Ctrl-C 退出码应为 130（实际 ${st.exitCode}）`);
      assert.ok(!fs.existsSync(path.join(home, 'config.json')), '取消不得写出配置');
      assert.match(stripAnsi(st.out), /已取消，未写入任何配置/);
    } finally {
      if (!st.exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    removeTempDir(root);
  }
});
