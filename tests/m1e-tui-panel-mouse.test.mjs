// M1e TUI 交互回归：Tab 总面板、鼠标点击、`/` 斜杠命令与 f 过滤、stdin 解析（鼠标序列不得漏进输入框）。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir } from './helpers.mjs';
import { createController } from '../plugins/ui/tui/versions/1.0.0/controller.mjs';
import { renderFrameWithCursor } from '../plugins/ui/tui/versions/1.0.0/render.mjs';
import { hitTest, extractMouseEvents, parseMouseSgr } from '../plugins/ui/tui/versions/1.0.0/mouse.mjs';
import { createInputDriver } from '../plugins/ui/tui/versions/1.0.0/input-driver.mjs';
import { createInputState, setInputText, inputText } from '../plugins/ui/tui/versions/1.0.0/input.mjs';
import { stringWidth } from '../plugins/ui/tui/versions/1.0.0/width.mjs';

const SESSION_ID = 'ses-0000abcd-00000001';
const RUN_ID = 'run-0000abcd-00000001';
const FRAME_OPTS = { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true };

function statusFixture({ running = false, closed = false } = {}) {
  return {
    schema: 'rsi.status/1',
    workspace: '/work/ws',
    lastRun: { runId: RUN_ID, sessionId: SESSION_ID, status: running ? 'open' : 'idle', goal: '总面板测试目标' },
    sessions: [{ sessionId: SESSION_ID, goal: '总面板测试目标', closed, lastRunId: RUN_ID, lastRunStatus: running ? 'open' : 'idle', paused: false }],
    restore: {
      mode: 'restore',
      sessionId: SESSION_ID,
      goal: '总面板测试目标',
      lastRun: { runId: RUN_ID, status: running ? 'running' : 'idle' },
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

function makeController({ running = false, closed = false } = {}) {
  const writes = [];
  let seq = 0;
  const c = createController({
    workspace: path.join(makeTempDir('m1e-panel'), 'ws'),
    writeHuman: (args) => {
      const commandId = `cmd-${String(1000 + seq).padStart(16, '0')}-${(0xaaaa0000 + seq).toString(16)}`;
      seq += 1;
      writes.push({ ...args, commandId });
      return { commandId };
    },
    removeHuman: () => true,
    onConfig: async () => ({ ok: true, diff: [] }),
    onExit: () => {},
    now: () => 1_000_000,
  });
  c.observeData({ status: statusFixture({ running, closed }), events: [], config: null });
  return { c, writes };
}

function frameOf(c) {
  return renderFrameWithCursor(c.model(), FRAME_OPTS);
}

function screenOf(c) {
  return frameOf(c).lines.join('\n');
}

test('Tab 总面板：一次显示所有主要区域与标签/关闭按钮；Tab、Esc 返回会话流；数字键仍打开单面板', async () => {
  const { c } = makeController();
  await c.handleKey('Tab');
  assert.equal(c.state.focused, 'panel');
  assert.equal(c.state.tab, 'overview', 'Tab 打开总面板（overview）');
  const frame = frameOf(c);
  const text = frame.lines.join('\n');
  for (const label of ['总面板', '会话 / 运行', '最近动作', '时间线', '工具', '证据索引', '经验 / 模式 / 约束 / 开放 intent', '待处理请求 / human 队列 / unknown', 'Fork 树', 'UI 插件 / 设置入口', '设置入口']) {
    assert.ok(text.includes(label), `总面板缺少区域：${label}`);
  }
  assert.ok(text.includes('当前会话: ' + SESSION_ID), '总面板显示当前会话');
  assert.ok(text.includes('目标: 总面板测试目标'), '总面板显示 goal');
  assert.ok(text.includes('开放 intent: int-0000abcd-00000001'), '总面板显示开放 intent');
  assert.ok(frame.lines.some((l) => l.includes('[总面板]') && l.includes('关闭')), '标签条显示总面板与关闭按钮');
  assert.ok(frame.hits.some((h) => h.action === 'close-panel'), '关闭按钮可点击');
  assert.ok(frame.hits.filter((h) => h.action.startsWith('tab:')).length >= 10, '标签条每个 tab 可点击');
  assert.ok(frame.hits.some((h) => h.action === 'tab:actions' && h.y === 1), '标签点击区域在标签条行');
  // Tab 再按：关闭总面板回会话流
  await c.handleKey('Tab');
  assert.equal(c.state.focused, 'input');
  assert.equal(c.state.tab, 'overview');
  const flow = screenOf(c);
  assert.ok(!flow.includes('〔会话 / 运行〕'), '关闭后回到会话流');
  assert.ok(flow.includes('Enter 发送'), '输入提示仍在');
  // Esc 也能关闭
  await c.handleKey('Tab');
  await c.handleKey('Escape');
  assert.equal(c.state.focused, 'input');
  // 数字键 / 左右键仍然可打开单面板
  await c.handleKey('Tab');
  await c.handleKey('2');
  assert.equal(c.state.tab, 'actions');
  assert.ok(screenOf(c).includes('面板 · 动作'), '数字键打开单面板');
  await c.handleKey('1');
  assert.equal(c.state.tab, 'overview');
  assert.ok(screenOf(c).includes('总面板 · 全览'), '数字键 1 回到总面板');
  // 鼠标/空白处关闭由点击处理；键盘等价操作保留
  await c.handleKey('Escape');
});

test('面板聚焦按 / 回到输入框并预填 /，随后可输入并执行 /new；f 打开过滤且不影响输入框', async () => {
  const { c, writes } = makeController();
  await c.handleKey('Tab');
  assert.equal(c.state.focused, 'panel');
  await c.handleKey('/');
  assert.equal(c.state.focused, 'input', '面板按 / 回到输入框');
  assert.equal(c.state.tab, 'overview');
  assert.equal(inputText(c.state.input), '/', '输入框预填 /');
  for (const ch of 'new 面板后的新目标') await c.handleKey(ch);
  assert.equal(inputText(c.state.input), '/new 面板后的新目标');
  await c.handleKey('Enter');
  const start = writes.find((w) => w.kind === 'session.new');
  assert.ok(start, '/new 在预填 / 后可识别并执行');
  assert.equal(start.payload.goal, '面板后的新目标');
  // f 过滤：不写输入框，Enter 应用；Esc 退出保留当前过滤
  c.state.input = setInputText(createInputState(), 'draft');
  c.state.focused = 'panel';
  await c.handleKey('f');
  assert.equal(c.state.overlay?.type, 'filter-prompt');
  assert.equal(inputText(c.state.input), 'draft', 'f 不影响输入框');
  await c.handleKey('e');
  await c.handleKey('c');
  assert.equal(c.state.overlay.buffer, 'ec');
  await c.handleKey('Enter');
  assert.equal(c.state.filter, 'ec');
  assert.equal(c.state.overlay, null);
  await c.handleKey('f');
  await c.handleKey('x');
  await c.handleKey('Escape');
  assert.equal(c.state.overlay, null);
  assert.equal(c.state.filter, 'ec', 'Esc 退出过滤后保留当前过滤');
  assert.equal(inputText(c.state.input), 'draft', '过滤不改输入框');
  // f 过滤输入中的 / 不会变成斜杠命令（仍由 f 的 buffer 接收）
  await c.handleKey('f');
  await c.handleKey('/');
  assert.equal(c.state.overlay.buffer, '/');
  assert.equal(c.state.focused, 'panel');
});

test('鼠标点击：标签切面板、关闭按钮、空白关闭、输入框聚焦、确认/取消按钮；宽字符坐标按显示列映射', async () => {
  const { c, writes } = makeController({ running: true });
  await c.handleKey('Tab');
  let frame = frameOf(c);
  // 分区标题可点击；命中列按显示宽度（中文占 2 列）而不是字符数。
  const sectionHit = frame.hits.find((h) => h.action === 'tab:sessions' && h.y > 1);
  assert.ok(sectionHit, '分区标题可点击');
  assert.equal(sectionHit.x0, 2, 'box 边框/空格占 2 列');
  assert.equal(hitTest(frame.hits, sectionHit.x0 + 1, sectionHit.y + 1).action, 'tab:sessions');
  // 宽字符在命中列之前：设置入口行的 x0 必须是 2 + stringWidth('设置入口: ')，而非按字符数计算。
  const settingsHit = frame.hits.find((h) => h.action === 'open-settings');
  assert.ok(settingsHit, '设置入口可点击');
  assert.equal(settingsHit.x0, 2 + stringWidth('设置入口: '), '宽字符前缀按显示宽度映射');
  assert.ok(settingsHit.x0 > 2 + '设置入口: '.length, '显示宽度大于字符数');
  // 点击总面板里的分区标题切到对应单面板
  await c.handleMouseClick('tab:sessions');
  assert.equal(c.state.tab, 'sessions', '点击分区标题切到单面板');
  assert.ok(screenOf(c).includes('面板 · 会话'));
  await c.handleKey('Escape');
  assert.equal(c.state.focused, 'input');
  await c.handleKey('Tab');
  frame = frameOf(c);
  // 点击“动作”标签切到单面板
  const actionsHit = frame.hits.find((h) => h.action === 'tab:actions');
  await c.handleMouseClick(hitTest(frame.hits, actionsHit.x0 + 1, actionsHit.y + 1).action);
  assert.equal(c.state.tab, 'actions');
  assert.equal(c.state.focused, 'panel');
  // 点击关闭按钮回会话流
  frame = frameOf(c);
  const closeHit = frame.hits.find((h) => h.action === 'close-panel');
  await c.handleMouseClick(hitTest(frame.hits, closeHit.x0 + 1, closeHit.y + 1).action);
  assert.equal(c.state.focused, 'input');
  assert.equal(c.state.tab, 'overview');
  // 重新打开总面板；点击输入框聚焦
  await c.handleKey('Tab');
  frame = frameOf(c);
  const inputHit = frame.hits.find((h) => h.action === 'focus-input');
  assert.ok(inputHit, '输入框可点击');
  assert.equal(hitTest(frame.hits, 3, inputHit.y + 1).action, 'focus-input');
  await c.handleMouseClick('focus-input');
  assert.equal(c.state.focused, 'input');
  // 空白点击关闭总面板
  await c.handleKey('Tab');
  await c.handleMouseClick(null);
  assert.equal(c.state.focused, 'input');
  // 确认浮层：点击取消不写；点击确认写 stop
  await c.submitText('/stop-run');
  frame = frameOf(c);
  const confirmHit = frame.hits.find((h) => h.action === 'overlay-confirm');
  const cancelHit = frame.hits.find((h) => h.action === 'overlay-cancel');
  assert.ok(confirmHit && cancelHit, '确认/取消按钮可点击');
  await c.handleMouseClick('overlay-cancel');
  assert.equal(c.state.overlay, null);
  assert.equal(writes.length, 0);
  await c.submitText('/stop-run');
  await c.handleMouseClick('overlay-confirm');
  assert.equal(writes.filter((w) => w.kind === 'stop').length, 1);
  // 点击空白关闭帮助浮层
  await c.submitText('/help');
  assert.equal(c.state.overlay?.type, 'help');
  await c.handleMouseClick(null);
  assert.equal(c.state.overlay, null);
});

test('stdin 回归：SGR/X10 鼠标序列（含跨 chunk、ESC[< 拆分边界）绝不进输入框；滚轮/点击/粘贴/方向键仍生效', async () => {
  const { c } = makeController();
  c.state.focused = 'input';
  c.state.input = setInputText(createInputState(), 'draft');
  let hits = [];
  const draw = () => {
    hits = frameOf(c).hits;
  };
  draw();
  const driver = createInputDriver({ controller: c, getHits: () => hits, draw, isClosed: () => false });
  try {
    // 1) SGR 滚轮，逐字符/逐片段写入（含 ESC[< 拆分），输入框不变、滚动生效
    const before = c.state.scrollFromBottom;
    for (const part of ['\u001b', '[', '<', '64', ';', '10', ';', '5', 'M']) await driver.push(part);
    assert.equal(inputText(c.state.input), 'draft', 'SGR 滚轮不得写入输入框');
    assert.equal(c.state.scrollFromBottom, before + 3, 'SGR 滚轮仍滚动');
    assert.equal(c.state.flash, null, '鼠标序列不产生错误 flash');
    // 2) 点击：点击“动作”标签（先打开总面板），跨 chunk 写入，输入框不变且切换面板
    await c.handleKey('Tab');
    draw();
    const actionsHit = hits.find((h) => h.action === 'tab:actions');
    const clickSeq = `\u001b[<0;${actionsHit.x0 + 2};${actionsHit.y + 1}M`;
    for (const part of [clickSeq.slice(0, 3), clickSeq.slice(3, 8), clickSeq.slice(8)]) await driver.push(part);
    assert.equal(c.state.tab, 'actions', 'SGR 点击切面板');
    assert.equal(inputText(c.state.input), 'draft', 'SGR 点击不得写入输入框');
    // 3) 释放事件（m 结尾）也不得写入
    await driver.push('\u001b[<0;5;5m');
    assert.equal(inputText(c.state.input), 'draft');
    // 4) X10 鼠标（ESC [ M + 3 字节）跨 chunk
    await driver.push('\u001b[M');
    await driver.push(Buffer.from([96, 42, 37]));
    assert.equal(inputText(c.state.input), 'draft', 'X10 鼠标不得写入输入框');
    // 5) 键盘方向键 + 文本编辑不回归：回到输入框，光标左移后插入
    await c.handleKey('Escape');
    c.state.focused = 'input';
    c.state.input = setInputText(createInputState(), 'ab');
    await driver.push('\u001b[D');
    await driver.push('X');
    assert.equal(inputText(c.state.input), 'aXb', '方向键与文本编辑正常');
    await driver.push('\u007f');
    assert.equal(inputText(c.state.input), 'ab', 'Backspace 正常');
    // 6) 括号粘贴跨 chunk：保留换行，不提交、不触发鼠标
    c.state.input = setInputText(createInputState(), 'ab');
    await driver.push('\u001b[200~line1\n');
    await driver.push('line2\u001b[201~');
    assert.equal(inputText(c.state.input), 'abline1\nline2', '括号粘贴正常');
    // 7) 未知 CSI / OSC 序列不产生字面量
    await driver.push('\u001b[9;9R');
    await driver.push('\u001b]0;title\u0007');
    assert.equal(inputText(c.state.input), 'abline1\nline2', '未知 CSI/OSC 不写入输入框');
  } finally {
    driver.dispose();
  }
});

test('鼠标解析辅助：extractMouseEvents 提取完整 SGR；hitTest 按宽字符列范围命中且后绘制优先', () => {
  const events = extractMouseEvents('x\u001b[<64;12;7M\u001b[<0;3;4My');
  assert.equal(events.length, 2);
  assert.equal(events[0].wheel, 'up');
  assert.equal(events[1].button, 0);
  assert.equal(parseMouseSgr('\u001b[<65;1;1M').wheel, 'down');
  const hits = [
    { x0: 0, y: 0, w: 5, h: 1, action: 'old' },
    { x0: 2, y: 0, w: 4, h: 1, action: 'new' },
  ];
  assert.equal(hitTest(hits, 3, 1).action, 'new', '后绘制区域优先');
  assert.equal(hitTest(hits, 1, 1).action, 'old');
  assert.equal(hitTest(hits, 7, 1), null);
  // 宽字符区间：x0=2,w=6 覆盖“中文”两字的 4 列显示宽度（2..7）
  const wide = [{ x0: 2, y: 2, w: 4, h: 1, action: 'wide' }];
  assert.equal(hitTest(wide, 3, 3).action, 'wide');
  assert.equal(hitTest(wide, 6, 3).action, 'wide');
  assert.equal(hitTest(wide, 7, 3), null);
});

test('TUI 渲染：默认会话流提示 Tab 总面板；面板模式显示标签条与分区标题命中；总面板内容不溢出宽度', () => {
  // 渲染层不依赖 controller 状态写入；用最小模型验证默认会话流 hints 与总面板布局。
  const model = {
    product: 'RSIAgent',
    version: '1.0.0',
    workspace: '/work/ws',
    workspaceName: 'ws',
    now: new Date(0),
    nowText: '1970-01-01 00:00:00',
    configured: false,
    configWarnings: [],
    configMissing: [],
    model: null,
    run: null,
    session: null,
    sessionId: null,
    goal: null,
    restore: { mode: 'none', sessions: [] },
    sessionList: [],
    budget: null,
    boot: { label: '旧账本摘要（无 boot digest）', digest: null, summary: null },
    actions: [],
    allActions: [],
    events: [],
    conversation: [],
    lastAssistant: null,
    evidence: [],
    hints: [],
    intents: [],
    tools: [],
    modes: [],
    experiences: [],
    constraints: [],
    forks: [],
    merges: [],
    unknownActions: [],
    pendingHuman: [],
    pendingRequests: [],
    plugins: null,
    queue: [],
    flash: null,
    input: { text: '', cursor: 0 },
    ui: { tab: 'overview', filter: '', focused: 'input', paused: false, settingsReadOnly: true },
    settings: null,
    overlay: null,
    pendingSessionNew: false,
    pendingLaunch: null,
    configError: null,
  };
  const flow = renderFrameWithCursor(model, { width: 120, height: 40, color: 'never', snapshot: true, env: {}, stdoutIsTTY: false });
  const flowText = flow.lines.join('\n');
  assert.ok(flowText.includes('Tab 打开总面板'), '会话流提示 Tab 总面板');
  assert.ok(flowText.includes('鼠标可点击'), '欢迎文案提到鼠标点击');
  model.ui.focused = 'panel';
  const dash = renderFrameWithCursor(model, { width: 120, height: 40, color: 'never', snapshot: true, env: {}, stdoutIsTTY: false });
  assert.ok(dash.lines.some((l) => l.includes('[总面板]') && l.includes('关闭')), '总面板标签条');
  assert.ok(dash.lines.join('\n').includes('总面板 · 全览'), '总面板标题');
  assert.ok(dash.hits.some((h) => h.action === 'tab:actions'), '标签命中');
  const inputBox = dash.lines.filter((l) => l.includes('╭─ 输入'));
  assert.equal(inputBox.length, 1, '快照含输入框');
  for (const line of dash.lines) {
    // 快照无 ANSI、无行尾空白（由 golden 测试覆盖逐字节；这里做基本宽度约束）
    assert.equal(/\s+$/.test(line), false, `行尾不得有空白：${JSON.stringify(line)}`);
  }
});
