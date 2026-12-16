// 0.1.1 TUI 回归：真彩色/ANSI 渲染管线（欢迎框 SGR 不再被去 ESC 后留下字面量 `[38;2;…m`）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir } from './helpers.mjs';
import { createController } from '../plugins/ui/tui/versions/1.0.0/controller.mjs';
import { renderFrame } from '../plugins/ui/tui/versions/1.0.0/render.mjs';
import { createTheme } from '../plugins/ui/tui/versions/1.0.0/theme.mjs';
import {
  stringWidth,
  stripAnsi,
  hasAnsi,
  ansiStringWidth,
  truncateAnsiToWidth,
  padAnsiToWidth,
  truncateToWidth,
  padToWidth,
} from '../plugins/ui/tui/versions/1.0.0/width.mjs';

const TRUECOLOR_ENV = { TERM: 'xterm-256color', COLORTERM: 'truecolor' };
// 无 ESC 的 SGR 字面量残留（正是 bug 现象：`[38;2;95;215;200m` / `[1m` / `[0m` …）。
const BROKEN_SGR = /\[\d+(?:;\d+)*m/;

function opts(extra = {}) {
  return { width: 100, height: 30, color: 'always', snapshot: false, env: TRUECOLOR_ENV, stdoutIsTTY: true, ...extra };
}

function emptyModel() {
  const c = createController({ workspace: process.cwd(), writeHuman: () => ({ commandId: 'cmd-0000000000000001-aaaaaaaa' }), now: () => 1_000_000 });
  c.observeData({ status: null, events: [], config: null });
  const m = c.model();
  m.version = '0.1.1';
  return m;
}

function statusFixture({ running = false } = {}) {
  return {
    schema: 'rsi.status/1',
    workspace: '/work/ws',
    lastRun: { runId: 'run-0000abcd-00000001', sessionId: 'ses-0000abcd-00000001', status: running ? 'open' : 'idle', goal: '颜色回归目标' },
    sessions: [{ sessionId: 'ses-0000abcd-00000001', goal: '颜色回归目标', closed: false, lastRunId: 'run-0000abcd-00000001', lastRunStatus: running ? 'open' : 'idle', paused: false }],
    restore: {
      mode: 'restore',
      sessionId: 'ses-0000abcd-00000001',
      goal: '颜色回归目标',
      lastRun: { runId: 'run-0000abcd-00000001', status: running ? 'running' : 'idle' },
      unknownActions: [],
      pendingActions: [],
      openIntents: [{ intentId: 'int-0000abcd-00000001', title: '补齐验收' }],
      hints: [],
      constraints: [],
      tools: [],
      modes: [],
      budget: null,
      bootDigest: null,
    },
    human: { pending: [], processedCount: 0 },
    requests: { pending: [] },
    tools: [],
    experiences: [],
    intents: [],
    modes: { activeModes: [] },
    plugins: { ui: null },
    boot: null,
    budget: null,
  };
}

function controllerWith(status) {
  const c = createController({
    workspace: path.join(makeTempDir('m1e-tui-color'), 'ws'),
    writeHuman: () => ({ commandId: 'cmd-0000000000000001-aaaaaaaa' }),
    onConfig: async () => ({ ok: true, diff: [] }),
    now: () => 1_000_000,
  });
  c.observeData({ status, events: [], config: null });
  return c;
}

test('color=always + truecolor：欢迎框着色完整（有 ESC、无字面量 SGR、不被错误截断、可见宽度不溢出）', () => {
  const model = emptyModel();
  const lines = renderFrame(model, opts());
  const text = lines.join('\n');
  assert.ok(text.includes('\u001b['), '应含 ANSI 着色');
  assert.match(text, /\u001b\[1m\u001b\[38;2;95;215;200m/, '标题应带主题 accent 真彩色 SGR');
  assert.match(text, /\u001b\[38;2;92;100;112m/, '边框应带主题 border 真彩色 SGR');
  const plain = stripAnsi(text);
  assert.ok(!BROKEN_SGR.test(plain), `剥离合法 ANSI 后不得残留字面量 SGR：${JSON.stringify(plain.slice(0, 400))}`);
  for (const line of lines) {
    assert.ok(ansiStringWidth(line) <= 100, `可见宽度溢出：${ansiStringWidth(line)}`);
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(stripAnsi(line)), '除 SGR 外不得有控制字符');
  }
  // 欢迎框 7 行（标题/5 行内容/底边）+ 输入框 3 行；着色后边框与内容完整、行宽恰好 100。
  for (const i of [1, 2, 3, 4, 5, 6, 7]) {
    assert.equal(ansiStringWidth(lines[i]), 100, `第 ${i} 行应恰好 100 列`);
    assert.ok(hasAnsi(lines[i]), `第 ${i} 行应保留 SGR`);
    assert.ok(!stripAnsi(lines[i]).endsWith('…'), `第 ${i} 行不应被错误截断成省略号`);
  }
  const top = stripAnsi(lines[1]);
  assert.match(top, /^╭─\s*RSIAgent v0\.1\.1\s+─+╮$/, `标题行应完整：${JSON.stringify(top)}`);
  assert.ok(top.includes('RSIAgent v0.1.1'));
  const body = stripAnsi(lines[2]);
  assert.match(body, /^│ 工作区 · .*│$/, '内容行左右边框应完整');
  assert.ok(stripAnsi(lines[7]).startsWith('╰') && stripAnsi(lines[7]).endsWith('╯'));
  // 输入框仍是彩色的
  assert.ok(lines.some((l) => l.includes('\u001b[1m\u001b[38;2;95;215;200m 输入 \u001b[0m')), '输入框标题应着色');
});

test('color=never、--snapshot、非 TTY auto：完全无 ANSI；color=always 的可见文本与 never 逐字一致', () => {
  const model = emptyModel();
  const never = renderFrame(model, opts({ color: 'never' })).join('\n');
  assert.ok(!never.includes('\u001b'), 'color=never 不得含任何 ESC');
  const snapAuto = renderFrame(model, opts({ color: 'always', snapshot: true })).join('\n');
  const snapNever = renderFrame(model, opts({ color: 'never', snapshot: true })).join('\n');
  assert.equal(snapAuto, snapNever, 'snapshot 强制无颜色，应与 never 快照完全一致');
  assert.ok(!snapAuto.includes('\u001b'));
  assert.ok(snapAuto.includes('（只读快照）'));
  const nonTty = renderFrame(model, opts({ color: 'auto', stdoutIsTTY: false })).join('\n');
  assert.ok(!nonTty.includes('\u001b'), '非 TTY 的 color=auto 不得启用颜色');
  const always = renderFrame(model, opts()).join('\n');
  assert.equal(stripAnsi(always), never, '去掉合法 SGR 后应与 color=never 逐字一致（颜色不改变布局）');
});

test('256 色终端回退到 38;5 序列：不出现 38;2 真彩色，也不残留字面量 SGR', () => {
  const model = emptyModel();
  const text = renderFrame(model, opts({ env: { TERM: 'xterm-256color' } })).join('\n');
  assert.match(text, /\u001b\[38;5;\d+m/, '应使用 256 色 SGR');
  assert.ok(!text.includes('38;2;'), '无 COLORTERM=truecolor 时不应使用真彩色序列');
  assert.ok(!BROKEN_SGR.test(stripAnsi(text)), '不得残留字面量 SGR');
});

test('面板/总面板/overlay/会话流在 color=always 下：着色合法、宽度不溢出、去 ANSI 后与 never 一致', () => {
  const c = controllerWith(statusFixture());
  const states = [
    ['会话流', () => {}],
    ['总面板', () => { c.state.focused = 'panel'; c.state.tab = 'overview'; c.state.scrollFromBottom = Number.MAX_SAFE_INTEGER; }],
    ['动作面板', () => { c.state.focused = 'input'; c.state.tab = 'actions'; c.state.overlay = null; }],
    ['设置面板', () => { c.state.tab = 'settings'; c.state.overlay = null; }],
    ['帮助 overlay', () => { c.state.tab = 'overview'; c.state.overlay = { type: 'help', text: '第一行帮助\n第二行帮助（普通文本）' }; }],
    ['确认 overlay', () => { c.state.overlay = { type: 'confirm', title: '确认执行', text: '是否继续？' }; }],
  ];
  for (const [name, prepare] of states) {
    prepare();
    const model = c.model();
    model.version = '0.1.1';
    const always = renderFrame(model, opts({ height: 40 }));
    const never = renderFrame(model, opts({ color: 'never', height: 40 }));
    const text = always.join('\n');
    assert.ok(text.includes('\u001b['), `${name}：color=always 应有着色（输入框/边框）`);
    for (const line of always) assert.ok(ansiStringWidth(line) <= 100, `${name}：宽度溢出 ${ansiStringWidth(line)}`);
    assert.ok(!BROKEN_SGR.test(stripAnsi(text)), `${name}：不得残留字面量 SGR`);
    assert.deepEqual(always.map(stripAnsi), never, `${name}：去 ANSI 后应与 color=never 完全一致`);
  }
});

test('外部/账本文本中的 ESC 仍被剥离（颜色模式也不放行终端注入）', () => {
  const c = controllerWith(statusFixture());
  c.state.flash = { text: '\u001b[31mRED\u001b[0m\u001b]0;title\u0007', kind: 'error', at: 1 };
  const model = c.model();
  const text = renderFrame(model, opts({ height: 40 })).join('\n');
  assert.ok(!text.includes('\u001b[31m'), '外来 SGR 不得进入输出');
  assert.ok(!text.includes('\u001b]'), '外来 OSC 不得进入输出');
  assert.ok(text.includes('[31mRED'), '外来文本只剩字面量，不再带 ESC（与旧 sanitize 语义一致）');
  // 主题着色序列仍应正常存在
  assert.match(text, /\u001b\[38;2;92;100;112m/);
});

test('主题/ANSI 宽度工具：ansiStringWidth 不计转义列、truncateAnsiToWidth 保留 SGR 并补 reset、普通 truncate/pad 仍剥 ESC', () => {
  const red = '\u001b[38;2;1;2;3m中文abc\u001b[0m';
  assert.equal(ansiStringWidth(red), 7);
  assert.equal(ansiStringWidth('\u001b[1m\u001b[38;5;79m X \u001b[0m'), 3);
  const cut = truncateAnsiToWidth(red, 5);
  assert.equal(ansiStringWidth(cut), 5, '截断后可见宽度应 ≤ maxWidth');
  assert.ok(cut.startsWith('\u001b[38;2;1;2;3m'), '应保留前缀 SGR');
  assert.ok(cut.includes('\u001b[0m'), '截断后应补 reset');
  assert.equal(stripAnsi(cut), '中文…');
  const pad = padAnsiToWidth(red, 12);
  assert.equal(ansiStringWidth(pad), 12);
  assert.ok(pad.startsWith(red), '内容足够时补齐不应改动原着色文本');
  const right = padAnsiToWidth(red, 10, 'right');
  assert.equal(ansiStringWidth(right), 10);
  assert.ok(right.startsWith('   '), '右对齐补在左侧');
  // 普通（外部）内容：继续剥 ESC，避免注入
  const evil = 'a\u001b[31mb\u001b[0mc';
  assert.ok(!truncateToWidth(evil, 80).includes('\u001b'));
  assert.ok(!padToWidth(evil, 20).includes('\u001b'));
  assert.ok(!truncateToWidth(evil, 4).includes('\u001b'));
  // stripAnsi：支持 CSI/OSC，不误伤普通方括号文本
  assert.equal(stripAnsi('\u001b]0;title\u0007x\u001b[2Jy'), 'xy');
  assert.equal(stripAnsi('[38;2;1;2;3m 普通文本'), '[38;2;1;2;3m 普通文本');
  assert.equal(hasAnsi('普通文本'), false);
  assert.equal(hasAnsi('\u001b[0m'), true);
  // 主题在 never 模式仍是恒等函数
  const off = createTheme({ color: 'never', env: TRUECOLOR_ENV, stdoutIsTTY: true });
  assert.equal(off.enabled, false);
  assert.equal(off.accent('x'), 'x');
  assert.equal(stringWidth('中文abc'), 7);
});
