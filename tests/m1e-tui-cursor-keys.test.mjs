// M1e TUI 改版：光标定位/隐藏显示、方向键历史、面板/overlay 滚动、鼠标 SGR 解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createController } from '../plugins/ui/tui/versions/1.0.0/controller.mjs';
import { createInputState, setInputText, inputText } from '../plugins/ui/tui/versions/1.0.0/input.mjs';
import { renderFrameWithCursor, renderFrame, frameSequence, finishSequence, layoutInputText } from '../plugins/ui/tui/versions/1.0.0/render.mjs';
import { normalizeKey } from '../plugins/ui/tui/versions/1.0.0/keys.mjs';
import { MOUSE_ENABLE, MOUSE_DISABLE, parseMouseSgr, extractMouseEvents } from '../plugins/ui/tui/versions/1.0.0/mouse.mjs';
import { stringWidth } from '../plugins/ui/tui/versions/1.0.0/width.mjs';

const statusBase = (extra = {}) => ({
  version: '0.1.0',
  workspace: process.cwd(),
  restore: { mode: 'restore', sessionId: 'ses-A', goal: 'A', sessions: [], lastRun: { status: 'idle' }, unknownActions: [], pendingActions: [], openIntents: [], hints: [], constraints: [], tools: [], modes: [], budget: null, error: null },
  sessions: [{ sessionId: 'ses-A', goal: 'A', closed: false, lastRunStatus: 'idle' }],
  lastRun: { runId: 'run-1', sessionId: 'ses-A', status: 'idle' },
  budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: null, used: { turns: 1, actions: 1, wallClockMs: 1000, tokens: 100 } },
  ...extra,
});

function makeController({ status = statusBase() } = {}) {
  const writes = [];
  const c = createController({
    workspace: process.cwd(),
    writeHuman: (args) => {
      writes.push(args);
      return { commandId: `cmd-${writes.length}` };
    },
    removeHuman: () => false,
    onConfig: async () => ({ ok: true, diff: [] }),
    now: () => Date.parse('2026-01-02T03:04:05.000Z'),
  });
  c.observeData({ status, events: [], config: null });
  return { c, writes };
}

test('normalizeKey：up/down→Up/Down token，Left/Right/Ctrl+Left/Ctrl+Right/Home/End 正确；未知 ESC 序列/功能键不返回可打印文本', () => {
  assert.equal(normalizeKey('', { name: 'up' }), 'Up');
  assert.equal(normalizeKey('', { name: 'down' }), 'Down');
  assert.equal(normalizeKey('', { name: 'left' }), 'Left');
  assert.equal(normalizeKey('', { name: 'right' }), 'Right');
  assert.equal(normalizeKey('', { name: 'pageup' }), 'PgUp');
  assert.equal(normalizeKey('', { name: 'home' }), 'Home');
  assert.equal(normalizeKey('', { name: 'end' }), 'End');
  assert.equal(normalizeKey('', { name: 'left', ctrl: true }), 'Ctrl+Left');
  assert.equal(normalizeKey('', { name: 'right', ctrl: true }), 'Ctrl+Right');
  assert.equal(normalizeKey('', { name: 'return', meta: true }), 'Alt+Enter');
  // 原始 ESC 序列（readline 未识别的功能键/鼠标）→ null，绝不返回字符串让输入框插入
  assert.equal(normalizeKey('\u001b[1;5D', { name: undefined }), null);
  assert.equal(normalizeKey('\u001b[<64;10;5M', { name: undefined }), null);
  assert.equal(normalizeKey('ArrowUp', { name: undefined }), null);
  assert.equal(normalizeKey('x', { name: undefined }), 'x');
  assert.equal(normalizeKey('你', { name: undefined }), '你');
});

test('输入框：ArrowUp/ArrowDown 不插入字面量；单行翻历史（保留草稿）、多行先按行移动、Left/Right/Home/End/Delete/Backspace/Ctrl 键可用', async () => {
  const { c } = makeController();
  // 单行无历史：ArrowUp/ArrowDown 不改输入
  c.state.input = setInputText(createInputState(), 'draft');
  await c.handleKey('Up');
  assert.equal(inputText(c.state.input), 'draft');
  await c.handleKey('Down');
  assert.equal(inputText(c.state.input), 'draft');
  // 未知功能 token 不插入
  await c.handleKey('ArrowUp');
  await c.handleKey('F5');
  assert.equal(inputText(c.state.input), 'draft');
  assert.ok(!inputText(c.state.input).includes('Arrow'));
  // 提交三条消息建立历史（空闲续跑/新会话均可）
  for (const text of ['first', 'second', 'third']) {
    c.state.input = setInputText(createInputState(), text);
    await c.handleKey('Enter');
  }
  // 空输入上翻最近一条；继续上翻；Down 回到较新；再 Down 恢复草稿
  c.state.input = setInputText(createInputState(), 'my-draft');
  await c.handleKey('Up');
  assert.equal(inputText(c.state.input), 'third');
  await c.handleKey('Up');
  assert.equal(inputText(c.state.input), 'second');
  await c.handleKey('Down');
  assert.equal(inputText(c.state.input), 'third');
  await c.handleKey('Down');
  assert.equal(inputText(c.state.input), 'my-draft', '回到底部恢复草稿');
  // 编辑键
  c.state.input = setInputText(createInputState(), 'abc');
  await c.handleKey('Left');
  await c.handleKey('X');
  assert.equal(inputText(c.state.input), 'abXc', 'Left 后插入');
  await c.handleKey('Home');
  await c.handleKey('Z');
  assert.equal(inputText(c.state.input), 'ZabXc');
  await c.handleKey('End');
  await c.handleKey('Backspace');
  assert.equal(inputText(c.state.input), 'ZabX');
  await c.handleKey('Home');
  await c.handleKey('Delete');
  assert.equal(inputText(c.state.input), 'abX');
  await c.handleKey('Ctrl+Right');
  assert.equal(c.state.input.cursor, 3);
  await c.handleKey('Ctrl+Left');
  assert.equal(c.state.input.cursor, 0);
  await c.handleKey('Ctrl+E');
  assert.equal(c.state.input.cursor, 3);
  await c.handleKey('Ctrl+U');
  assert.equal(inputText(c.state.input), '');
  // 多行：Up/Down 先在行间移动，到边界才翻历史
  c.state.input = setInputText(createInputState(), 'ab\ncd');
  const before = c.state.input.cursor;
  await c.handleKey('Up');
  assert.equal(c.state.input.cursor, 2, 'cd 行上移到 ab 行尾');
  assert.equal(inputText(c.state.input), 'ab\ncd');
  await c.handleKey('Down');
  assert.equal(c.state.input.cursor, before, '下移回 cd 行尾');
  await c.handleKey('Up');
  await c.handleKey('Up');
  assert.equal(inputText(c.state.input), 'third', '首行再 Up 翻历史');
});

test('光标：宽字符中文列/多行/折行位置确定；overlay/面板焦点/快照隐藏；frameSequence 隐藏→定位显示；颜色 never 仍可定位', () => {
  const { c } = makeController();
  // 宽字符 + 中文光标（文本起始列 = 边框 2 + 提示符 2 = 4）
  c.state.input = setInputText(createInputState(), '你好ab');
  let frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(frame.cursor.visible, true);
  let inputIdx = frame.lines.findIndex((l) => l.includes('› 你好ab'));
  assert.ok(inputIdx >= 0);
  assert.equal(frame.cursor.row, inputIdx);
  assert.equal(frame.cursor.col, 4 + stringWidth('你好ab'));
  c.state.input.cursor = 1;
  frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  inputIdx = frame.lines.findIndex((l) => l.includes('› 你好ab'));
  assert.equal(frame.cursor.col, 4 + stringWidth('你'));
  // 多行（Ctrl+J 粘贴/草稿内换行）
  c.state.input = setInputText(createInputState(), 'ab\ncd');
  frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  const cdIdx = frame.lines.findIndex((l) => l.includes('  cd'));
  assert.ok(cdIdx >= 0);
  assert.equal(frame.cursor.row, cdIdx);
  assert.equal(frame.cursor.col, 4 + 2);
  // 长文本折行：光标落在下一行
  c.state.input = setInputText(createInputState(), 'abcdefghijklmnopqrstuvwxyz');
  frame = renderFrameWithCursor(c.model(), { width: 24, height: 10, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  const lastIdx = frame.lines.findIndex((l) => l.includes('uvwxyz'));
  assert.ok(lastIdx >= 0, `wrap line not found:\n${frame.lines.join('\n')}`);
  assert.equal(frame.cursor.row, lastIdx);
  assert.equal(frame.cursor.col, 4 + 8);
  // 颜色 never 无 ANSI 行，但光标仍可定位
  assert.ok(frame.lines.every((l) => !/\u001b\[/.test(l)));
  // 面板焦点隐藏；overlay 隐藏；关闭后恢复
  c.state.input = setInputText(createInputState(), 'x');
  c.state.focused = 'panel';
  frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(frame.cursor.visible, false);
  c.state.focused = 'input';
  c.submitText('/stop-run');
  frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(frame.cursor.visible, false, '确认 overlay 打开时隐藏光标');
  c.state.overlay = null;
  frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(frame.cursor.visible, true);
  // 快照隐藏光标
  frame = renderFrameWithCursor(c.model(), { width: 80, height: 24, color: 'never', snapshot: true, env: {}, stdoutIsTTY: false });
  assert.equal(frame.cursor.visible, false);
  // 终端序列：隐藏→清屏→内容→定位显示；不可见时不显示；exit 恢复显示
  const seq = frameSequence({ lines: ['a', 'b'], cursor: { row: 1, col: 2, visible: true } });
  assert.ok(seq.startsWith('\u001b[?25l\u001b[2J\u001b[H'));
  assert.ok(seq.includes('a\nb'));
  assert.ok(seq.endsWith('\u001b[2;3H\u001b[?25h'));
  const hidden = frameSequence({ lines: ['a'], cursor: { row: 0, col: 0, visible: false } });
  assert.ok(hidden.startsWith('\u001b[?25l'));
  assert.ok(!hidden.includes('\u001b[?25h'));
  assert.ok(finishSequence().includes('\u001b[?25h'));
  // 布局函数纯测试：中文/折行/光标列
  const lay = layoutInputText('你好ab', 2, 80);
  assert.equal(lay.cursorCol, 4);
  const lay2 = layoutInputText('abcd', 2, 2);
  assert.equal(lay2.cursorRow, 0);
  assert.equal(lay2.cursorCol, 2);
});

test('面板/overlay 滚动：Up/Down 滚动不切 tab、Left/Right 切 tab；PgUp/PgDn/Home/End/g/G 有界；overlay 中方向键不写输入框', async () => {
  const { c } = makeController();
  await c.handleKey('Tab');
  assert.equal(c.state.focused, 'panel');
  await c.handleKey('Right');
  assert.equal(c.state.tab, 'actions');
  await c.handleKey('Left');
  assert.equal(c.state.tab, 'overview');
  // 数字切 tab + 方向键滚动（不改变 tab）
  await c.handleKey('4');
  assert.equal(c.state.tab, 'sessions');
  await c.handleKey('Up');
  assert.ok(c.state.scrollFromBottom > 0);
  const afterUp = c.state.scrollFromBottom;
  await c.handleKey('Down');
  assert.ok(c.state.scrollFromBottom < afterUp);
  await c.handleKey('PgUp');
  assert.ok(c.state.scrollFromBottom > 0);
  await c.handleKey('Home');
  const top = renderFrameWithCursor(c.model(), { width: 80, height: 20, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(top.scroll.fromBottom, top.scroll.max, 'Home 钳制到最大滚动（顶部）');
  assert.equal(top.scroll.max, 0, '短会话列表无可滚动内容');
  await c.handleKey('End');
  // overlay：sessions overlay 打开时 Up 滚动 overlay，不改输入框
  c.state.focused = 'input';
  await c.submitText('/sessions');
  c.state.input = setInputText(createInputState(), 'keep');
  await c.handleKey('Up');
  assert.equal(inputText(c.state.input), 'keep');
  assert.equal(c.state.overlay?.type, 'sessions');
  await c.handleKey('Down');
  await c.handleKey('Escape');
  assert.equal(c.state.overlay, null);
  // confirm overlay 中方向键被忽略、不改输入
  await c.submitText('/stop-run');
  c.state.input = setInputText(createInputState(), 'draft-confirm');
  const before = inputText(c.state.input);
  await c.handleKey('Up');
  await c.handleKey('Down');
  assert.equal(inputText(c.state.input), before);
  assert.equal(c.state.overlay?.type, 'confirm');
  await c.handleKey('Escape');
  // settings overlay 中 Up/Down 选字段，不写输入
  await c.submitText('/settings');
  c.state.input = setInputText(createInputState(), 'draft-settings');
  const settingsBefore = inputText(c.state.input);
  const idx0 = c.state.overlay.index;
  await c.handleKey('Up');
  assert.notEqual(c.state.overlay.index, idx0);
  await c.handleKey('Down');
  assert.equal(c.state.overlay.index, idx0);
  assert.equal(inputText(c.state.input), settingsBefore);
});

test('鼠标：SGR 解析滚轮/点击/修饰键；extractMouseEvents 混合序列；启用/关闭序列；滚轮滚动 clamp', async () => {
  assert.ok(MOUSE_ENABLE.includes('\u001b[?1000h') && MOUSE_ENABLE.includes('\u001b[?1006h'));
  assert.ok(MOUSE_DISABLE.includes('\u001b[?1000l') && MOUSE_DISABLE.includes('\u001b[?1006l'));
  const up = parseMouseSgr('\u001b[<64;12;7M');
  assert.equal(up.wheel, 'up');
  assert.equal(up.action, 'press');
  assert.equal(up.col, 12);
  assert.equal(up.row, 7);
  const down = parseMouseSgr('\u001b[<65;1;1M');
  assert.equal(down.wheel, 'down');
  const shiftWheel = parseMouseSgr('\u001b[<68;1;1M');
  assert.equal(shiftWheel.wheel, 'up');
  assert.equal(shiftWheel.shift, true);
  const leftClick = parseMouseSgr('\u001b[<0;5;3M');
  assert.equal(leftClick.wheel, null);
  assert.equal(leftClick.button, 0);
  assert.equal(parseMouseSgr('not mouse'), null);
  const both = extractMouseEvents('x\u001b[<64;1;1Mmid\u001b[<65;2;2M');
  assert.equal(both.length, 2);
  assert.deepEqual(both.map((e) => e.wheel), ['up', 'down']);
  assert.deepEqual(extractMouseEvents('plain text'), []);
  // 滚轮滚动通过 controller scroll 状态 + render clamp 完成
  const { c } = makeController();
  c.state.scrollFromBottom = 0;
  c.state.scrollFromBottom += 3;
  const frame = renderFrameWithCursor(c.model(), { width: 80, height: 20, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(frame.scroll.fromBottom, Math.min(3, frame.scroll.max));
  // 短内容时 scroll max=0，滚动不产生虚假偏移
  const shortFrame = renderFrameWithCursor(c.model(), { width: 80, height: 20, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  assert.equal(shortFrame.scroll.max, 0);
  // 空 overlay 过滤文本不插入方向键 token
  c.state.overlay = { type: 'filter-prompt', buffer: '' };
  await c.handleKey('Up');
  await c.handleKey('ArrowDown');
  assert.equal(c.state.overlay.buffer, '');
});

test('会话流：显示助手最终回复与 run 状态/下一步提示；运行中墙钟按 startedAt 实时补齐（不是 0s）；idle 清楚显示已停止', () => {
  const { c } = makeController();
  const runningStatus = statusBase({
    lastRun: { runId: 'run-2', sessionId: 'ses-A', status: 'open', reason: null, startedAt: '2026-01-02T03:03:55.000Z' },
    budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, used: { turns: 2, actions: 3, wallClockMs: 0, tokens: 0 } },
  });
  const events = [
    { seq: 1, type: 'model.response', data: { text: '这是最终回复：任务完成。', toolCalls: [] } },
  ];
  c.observeData({ status: runningStatus, events, config: null });
  const m = c.model();
  assert.ok(m.budget.used.wallClockMs >= 10000, `运行中墙钟应实时 ≥10s，实际 ${m.budget.used.wallClockMs}`);
  const frame = renderFrameWithCursor(m, { width: 120, height: 30, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true });
  const out = frame.lines.join('\n');
  assert.match(out, /运行中/);
  assert.match(out, /⏺ 这是最终回复：任务完成。/);
  assert.ok(!/墙钟 0s\//.test(out), '运行中不得显示墙钟 0s');
  assert.match(out, /墙钟 10s/);
  // 结束后：清晰显示已停止 + 最后回复 + 下一步
  const idleStatus = statusBase({
    lastRun: { runId: 'run-2', sessionId: 'ses-A', status: 'idle', reason: null, startedAt: '2026-01-02T03:03:55.000Z' },
    budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, used: { turns: 2, actions: 3, wallClockMs: 10000, tokens: 0 } },
  });
  c.observeData({ status: idleStatus, events: [...events, { seq: 2, type: 'run.ended', data: { status: 'idle', activeWallMs: 10000 } }], config: null });
  const idleFrame = renderFrameWithCursor(c.model(), { width: 120, height: 30, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).lines.join('\n');
  assert.match(idleFrame, /已停止（idle）/);
  assert.match(idleFrame, /⏺ 这是最终回复：任务完成。/);
  assert.match(idleFrame, /下一步：直接输入消息 Enter 续跑/);
});

test('启动命令与真实状态一致：host 启动失败→提示原因并退回草稿可重试；新 run 出现→清除启动等待并提示已启动', async () => {
  const { c, writes } = makeController();
  await c.submitText('请执行任务');
  assert.equal(c.state.pendingStart?.kind, 'run.resume');
  const cmdId = c.state.pendingStart.commandId;
  // host 记录启动失败（缺配置/内核退出）→ 从真实状态得到错误，不做乐观提示
  c.observeData({
    status: statusBase({ uiHost: { schema: 'rsi.ui-host/1', commandId: cmdId, kind: 'run.resume', status: 'failed', error: '内核退出 code=1' } }),
    events: [],
    config: null,
  });
  assert.equal(c.state.pendingStart, null);
  assert.match(c.state.flash?.text ?? '', /启动失败/);
  assert.match(c.state.flash?.text ?? '', /内核退出 code=1/);
  assert.equal(inputText(c.state.input), '请执行任务', '失败后消息退回输入框，可直接重试');
  assert.equal(c.state.flash?.kind, 'error');
  // 重试后 host spawned + 新 run.started 出现 → 清除等待并提示已启动
  const { c: c2, writes: w2 } = makeController();
  await c2.submitText('第二次');
  const cid2 = c2.state.pendingStart.commandId;
  c2.observeData({
    status: statusBase({
      uiHost: { schema: 'rsi.ui-host/1', commandId: cid2, kind: 'run.resume', status: 'spawned', pid: 123 },
      lastRun: { runId: 'run-new', sessionId: 'ses-A', status: 'open', reason: null, startedAt: '2026-01-02T03:04:04.000Z' },
    }),
    events: [],
    config: null,
  });
  assert.equal(c2.state.pendingStart, null);
  assert.match(c2.state.flash?.text ?? '', /run 已启动/);
});
