import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeTempDir, removeTempDir } from './helpers.mjs';
import { SCENARIOS, GOLDEN_DIR, buildScenario, runScenarioSnapshot } from './m1e-tui-scenarios.mjs';
import { createController, SETTINGS_FIELDS } from '../plugins/ui/tui/versions/1.0.0/controller.mjs';
import { createInputState, setInputText, inputText, handleInputKey, pasteText, applyInputKey, restoreDraft } from '../plugins/ui/tui/versions/1.0.0/input.mjs';
import { parseCommand } from '../plugins/ui/tui/versions/1.0.0/commands.mjs';
import { stringWidth, truncateToWidth } from '../plugins/ui/tui/versions/1.0.0/width.mjs';
import { renderFrame } from '../plugins/ui/tui/versions/1.0.0/render.mjs';
import { writeHumanCommand, removeHumanCommand } from '../plugins/ui/tui/versions/1.0.0/supervisor-client.mjs';

function hashTree(dir) {
  if (!fs.existsSync(dir)) return 'absent';
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        h.update(path.relative(dir, p).replace(/\\/g, '/'));
        h.update(fs.readFileSync(p));
      }
    }
  };
  walk(dir);
  return h.digest('hex');
}

for (const scenario of SCENARIOS) {
  test(`TUI 快照 golden：${scenario.name}（逐字节比较、无 ANSI、LF、无行尾空白、宽度不溢出、快照只读）`, async () => {
    const { ws, env, cleanup } = await buildScenario(scenario);
    try {
      const rsiBefore = hashTree(path.join(ws, '.rsi'));
      const r = runScenarioSnapshot(scenario, { ws, env });
      assert.equal(r.status, 0, `stderr=${r.stderr}`);
      const goldenFile = path.join(GOLDEN_DIR, `${scenario.name}.txt`);
      assert.ok(fs.existsSync(goldenFile), `缺少 golden：${goldenFile}`);
      const golden = fs.readFileSync(goldenFile, 'utf8');
      assert.equal(r.stdout, golden, `快照与 golden 不一致（${scenario.name}）；重新生成并人工审阅：tests/goldens/tui/${scenario.name}.txt`);
      assert.ok(!r.stdout.includes('\u001b'), '快照不得含 ANSI/OSC');
      assert.ok(!r.stdout.includes('\r'), '快照必须是 LF');
      const lines = r.stdout.split('\n');
      assert.equal(lines[lines.length - 1], '', '输出以单个换行结束');
      for (const line of lines.slice(0, -1)) {
        assert.equal(/\s+$/.test(line), false, `行尾不得有空白：${JSON.stringify(line)}`);
        assert.ok(stringWidth(line) <= scenario.width, `行宽 ${stringWidth(line)} > ${scenario.width}：${JSON.stringify(line)}`);
      }
      assert.ok(lines.length - 1 <= scenario.height, `行数 ${lines.length - 1} > ${scenario.height}`);
      assert.equal(hashTree(path.join(ws, '.rsi')), rsiBefore, '快照不得修改/创建 .rsi 下任何文件');
    } finally {
      cleanup();
    }
  });
}

test('TUI 快照内容要点：空态/恢复/新会话/∞/read_image 元数据/未知动作/插件 trial/quarantine/设置只读', () => {
  const read = (name) => fs.readFileSync(path.join(GOLDEN_DIR, `${name}.txt`), 'utf8');
  const empty = read('empty-120x40');
  assert.match(empty, /尚未配置模型 · 按 s 设置/);
  const restored = read('restored-120x40');
  assert.match(restored, /已恢复 ses-0000abcd-00000001/);
  assert.match(restored, /开放 intent 1/);
  assert.match(restored, /boot\.digest\(seq 5\)/);
  assert.match(restored, /verdict=met| met /);
  assert.match(read('restored-new-120x40'), /新会话 · 输入目标后 Enter/);
  const tools = read('tools-120x40');
  assert.match(tools, /read_image · /, '工具面板（Tab/数字键按需展开）仍可达');
  const unlimited = read('unlimited-120x40');
  assert.match(unlimited, /预算 ∞\(unlimited\)/);
  assert.match(unlimited, /turns用 1/);
  assert.match(unlimited, /tokens 150/);
  assert.ok(!/turns 1\/40/.test(unlimited), 'unlimited 不把 40 显示为上限');
  const img = read('read-image-120x40');
  assert.match(img, /read_image images\/demo\.png · png 640×480/);
  assert.match(img, /ev-0000abcd-00000010 image/);
  assert.ok(!/base64/.test(img), '渲染不出现 base64');
  const unk = read('unknown-pending-120x40');
  assert.match(unk, /待恢复/);
  assert.match(unk, /unknown 1/);
  assert.match(unk, /session\.close|人类 session\.close/);
  const trial = read('trial-plugin-120x40');
  assert.match(trial, /UI tui@2\.0\.0 workspace\/trial/, '状态头显示 trial');
  assert.match(trial, /quarantined: tui@1\.9\.0/);
  const settings = read('settings-readonly-100x30');
  assert.match(settings, /快照\/只读模式：设置页只读，禁用保存/);
  assert.match(settings, /apiKey: \*\*\*/);
  assert.ok(!/snapshot-dummy-key/.test(settings), '密钥不得渲染');
  // 总面板（Tab 全览，--tab overview 快照）：一屏展示全部主要区域，标签/关闭按钮可见
  const dashboard = read('dashboard-120x40');
  assert.match(dashboard, /\[总面板\].*关闭/, '总面板标签条含总面板与关闭按钮');
  assert.match(dashboard, /总面板 · 全览/);
  for (const label of ['会话 / 运行', '最近动作', '时间线', '工具', '证据索引', '经验 / 模式 / 约束 / 开放 intent', '待处理请求 / human 队列 / unknown', 'Fork 树', 'UI 插件 / 设置入口']) {
    assert.ok(dashboard.includes(label), `总面板 golden 缺少区域：${label}`);
  }
  assert.match(dashboard, /当前会话: ses-0000abcd-00000001/);
  assert.match(dashboard, /目标: 恢复目标：检查现有账本并补齐图片读取/);
  assert.match(dashboard, /开放 intent: int-0000abcd-00000001/);
  assert.ok(!/\u001b/.test(dashboard), '总面板快照无 ANSI');
  // 79×23 仍保持 Unicode 圆角（新改版：不默认退化为 ASCII 直角色）
  const compact = read('restored-79x23');
  assert.ok(/[╭╮╰╯]/.test(compact), '79×23 仍有 Unicode 圆角');
  assert.ok(!/\u001b/.test(compact), 'snapshot 无 ANSI');
});

function makeController(extra = {}) {
  const writes = [];
  let seq = 0;
  let now = 1_000_000;
  const removed = [];
  const c = createController({
    workspace: extra.workspace ?? path.join(makeTempDir('m1e-ctrl-tui'), 'ws'),
    writeHuman: (args) => {
      const commandId = `cmd-${String(1000 + seq).padStart(16, '0')}-${(0xaaaa0000 + seq).toString(16)}`;
      seq += 1;
      writes.push({ ...args, commandId });
      return { commandId };
    },
    removeHuman: ({ commandId }) => {
      removed.push(commandId);
      return extra.removeResult ? extra.removeResult(commandId) : true;
    },
    onConfig: extra.onConfig ?? (async () => ({ ok: true, diff: [] })),
    onExit: extra.onExit ?? (() => {}),
    now: () => now,
    snapshot: extra.snapshot ?? false,
  });
  return {
    c,
    writes,
    removed,
    advance: (ms) => {
      now += ms;
    },
  };
}

function statusRunning(id = 's1', runId = 'r1') {
  return {
    schema: 'rsi.status/1',
    workspace: '/work/ws',
    lastRun: { runId, sessionId: id, status: 'open', goal: 'g' },
    sessions: [{ sessionId: id, goal: 'g', closed: false, lastRunId: runId, lastRunStatus: 'open', paused: false }],
    restore: { mode: 'restore', sessionId: id, goal: 'g', lastRun: { runId, status: 'running' }, unknownActions: [], pendingActions: [], openIntents: [], hints: [], constraints: [], tools: [], modes: [], budget: null, bootDigest: null },
    human: { pending: [], processedCount: 0 },
    requests: { pending: [] },
  };
}

function statusIdle(id = 's1', runId = 'r1', closed = false, ended = true) {
  const s = statusRunning(id, runId);
  s.lastRun = { runId, sessionId: id, status: 'idle', goal: 'g' };
  s.sessions = [{ sessionId: id, goal: 'g', closed, lastRunId: runId, lastRunStatus: 'idle', paused: false }];
  s.restore = { ...s.restore, lastRun: { runId, status: 'idle', endedAt: '2026-01-02T03:04:05.000Z' }, sessionId: id };
  void ended;
  return s;
}

test('TUI 控制器：运行中打字并 Enter → steering 立即入队（human 文件 ui/ui/confirmed），不阻塞、不退出；事件 human.hint 后标记已注入', async () => {
  const { c, writes } = makeController();
  c.observeData({ status: statusRunning(), events: [], config: null });
  for (const ch of '先别改配置，继续跑测试') await c.handleKey(ch);
  await c.handleKey('Enter');
  assert.equal(writes.length, 1);
  const w = writes[0];
  assert.equal(w.kind, 'hint');
  assert.equal(w.payload.delivery, 'steer');
  assert.equal(w.payload.text, '先别改配置，继续跑测试');
  assert.equal(w.confirmed, true);
  assert.equal(w.channel ?? 'ui', 'ui', 'controller 默认由 writeHumanCommand 补 channel ui');
  assert.equal(c.state.queue.length, 1);
  assert.equal(c.state.queue[0].status, 'queued');
  assert.equal(inputText(c.state.input), '', '提交后输入框清空可立即继续输入');
  assert.match(c.state.flash.text, /已排队/);
  assert.equal(c.state.exitRequested, false);
  // 继续输入第二条 + Alt+Enter follow-up
  for (const ch of '第二个') await c.handleKey(ch);
  await c.handleKey('Alt+Enter');
  assert.equal(writes[1].payload.delivery, 'followup');
  assert.equal(c.state.queue.length, 2);
  // 注入事件到达
  const evs = [{ seq: 1, type: 'human.hint', data: { commandId: writes[0].commandId, text: writes[0].payload.text, delivery: 'steer' } }];
  c.observeData({ status: statusRunning(), events: evs, config: null });
  assert.equal(c.state.queue.find((q) => q.commandId === writes[0].commandId).status, 'injected');
  assert.equal(c.state.queue.find((q) => q.commandId === writes[1].commandId).status, 'queued');
});

test('TUI 控制器：运行中 Ctrl-C 立即写 stop（不退出/不清会话/不吞草稿），输入仍可用；不弹确认', async () => {
  const { c, writes } = makeController();
  c.observeData({ status: statusRunning(), events: [], config: null });
  for (const ch of 'draft') await c.handleKey(ch);
  await c.handleKey('Ctrl+C');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'stop');
  assert.equal(c.state.exitRequested, false, '运行中 Ctrl-C 不退出 TUI');
  assert.equal(c.state.overlay, null, '不弹确认');
  assert.equal(inputText(c.state.input), 'draft', '停止不吞草稿');
  // 停止后立刻输入仍可编辑/发送
  for (const ch of '马上继续') await c.handleKey(ch);
  await c.handleKey('Enter');
  assert.equal(writes[1].kind, 'hint');
  assert.match(c.state.flash.text ?? '', /已排队|已提交|已停止/);
});

test('TUI 控制器：abort/stop 后未注入的排队消息退回草稿（pi 语义）；已入账的 human.hint 不重复退回；无法确认的保留队列；顺序不丢', async () => {
  const { c, writes } = makeController();
  c.observeData({ status: statusRunning(), events: [], config: null });
  for (const text of ['第一条', '第二条']) {
    await c.submitText(text, 'steer');
  }
  assert.equal(writes.length, 2);
  const first = writes[0];
  const second = writes[1];
  // 第一条已写成 human.hint（已注入），第二条文件还在（未注入）
  const evs = [{ seq: 10, type: 'human.hint', data: { commandId: first.commandId, text: '第一条', delivery: 'steer' } }];
  c.observeData({ status: statusIdle(), events: evs, config: null });
  assert.equal(c.state.queue.find((q) => q.commandId === second.commandId), undefined, '未注入消息已退回并从队列移除');
  assert.ok(c.state.queue.find((q) => q.commandId === first.commandId)?.status === 'injected', '已入账消息保持 injected');
  assert.equal(inputText(c.state.input), '第二条', '退回草稿不重复、不丢失');
  assert.equal(c.state.exitRequested, false);
  // 再次 observe 同一状态不会再次退回（不重复）
  c.observeData({ status: statusIdle(), events: evs, config: null });
  assert.equal(inputText(c.state.input), '第二条');
  // 无法确认（removeHuman 返回 false）→ 保留队列/文本，不丢
  const { c: c2, writes: w2 } = makeController({ removeResult: () => false });
  c2.observeData({ status: statusRunning(), events: [], config: null });
  await c2.submitText('可能已入账', 'steer');
  c2.observeData({ status: statusIdle(), events: [], config: null });
  assert.equal(w2.length, 1);
  assert.equal(c2.state.queue.find((q) => q.commandId === w2[0].commandId)?.status, 'uncertain');
  assert.match(c2.state.flash.text ?? '', /可能已入账/);
});

test('TUI 控制器：空闲 Ctrl-C 有输入先清空（不写命令/不退出）；空输入提示再按一次，2s 内第二次退出；不删会话', async () => {
  const { c, writes, advance } = makeController();
  c.observeData({ status: statusIdle(), events: [], config: null });
  for (const ch of '草稿') await c.handleKey(ch);
  await c.handleKey('Ctrl+C');
  assert.equal(inputText(c.state.input), '');
  assert.equal(c.state.exitRequested, false);
  assert.equal(writes.length, 0, '空闲 Ctrl-C 不写 stop/hint');
  assert.match(c.state.flash.text, /已清空/);
  await c.handleKey('Ctrl+C');
  assert.equal(c.state.exitRequested, false, '第一次空输入只提示');
  assert.match(c.state.flash.text, /再按一次/);
  advance(1000);
  await c.handleKey('Ctrl+C');
  assert.equal(c.state.exitRequested, true, '2s 内第二次退出');
  assert.equal(c.state.exitCode, 0);
  assert.equal(writes.length, 0);
  // 超过 2s 重新计数
  const { c: c2, advance: adv2 } = makeController();
  c2.observeData({ status: statusIdle(), events: [], config: null });
  await c2.handleKey('Ctrl+C');
  adv2(2500);
  await c2.handleKey('Ctrl+C');
  assert.equal(c2.state.exitRequested, false, '超时后重新计数');
  // /exit 只退界面，不写 stop
  const { c: c3, writes: w3 } = makeController();
  c3.observeData({ status: statusRunning(), events: [], config: null });
  await c3.submitText('/exit', 'steer');
  assert.equal(c3.state.exitRequested, true, '/exit 运行中也只退界面');
  assert.equal(w3.length, 0, '/exit 不停止 run');
});

test('TUI 控制器：空闲 Enter 有会话写 run.resume{sessionId,hint}；无会话写 session.new；已关闭会话拒绝且不写；普通文本不弹确认', async () => {
  const { c, writes } = makeController();
  c.observeData({ status: statusIdle('s1'), events: [], config: null });
  for (const ch of '继续检查') await c.handleKey(ch);
  await c.handleKey('Enter');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'run.resume');
  assert.equal(writes[0].payload.sessionId, 's1');
  assert.deepEqual(writes[0].payload.hint, { text: '继续检查', hintKind: 'directive', persistence: 'session' });
  assert.equal(c.state.overlay, null, '普通消息不经过确认');
  assert.equal(c.state.queue[0].status, 'queued');
  // 无会话
  const { c: c2, writes: w2 } = makeController();
  c2.observeData({ status: { ...statusIdle('s1'), restore: { ...statusIdle('s1').restore, mode: 'new', sessionId: null }, sessions: [], latestSession: null, lastRun: null }, events: [], config: null });
  await c2.submitText('新目标', 'steer');
  assert.equal(w2.length, 1);
  assert.equal(w2[0].kind, 'session.new');
  assert.deepEqual(w2[0].payload, { goal: '新目标' });
  // 已关闭会话
  const { c: c3, writes: w3 } = makeController();
  c3.observeData({ status: statusIdle('s1', 'r1', true), events: [], config: null });
  await c3.submitText('不能续跑', 'steer');
  assert.equal(w3.length, 0);
  assert.match(c3.state.flash.text, /已关闭/);
  assert.equal(c3.state.flash.kind, 'error');
});

test('TUI 控制器：显式命令二次确认（取消不写/确认才写）；/pause 不确认；/budget 与设置页确认后写配置并产生续跑覆盖；只读设置页禁存', async () => {
  const cfgCalls = [];
  const { c, writes } = makeController({ onConfig: async (req) => { cfgCalls.push(req); return { ok: true, diff: [{ path: 'budget.mode', from: 'limited', to: 'unlimited' }] }; } });
  c.observeData({ status: statusRunning(), events: [], config: { config: { model: { provider: 'openai-compatible', model: 'gpt-4o', baseUrl: 'http://127.0.0.1:9/v1', contextWindow: 1000000, maxOutputTokens: 64000, credentialMode: 'env' }, budget: { mode: 'limited' } }, credential: { found: true, mode: 'env', apiKeyEnv: 'RSI_MODEL_KEY' } } });
  await c.submitText('/stop-run', 'steer');
  assert.equal(writes.length, 0, '确认前不写命令文件');
  assert.equal(c.state.overlay.type, 'confirm');
  await c.handleKey('n');
  assert.equal(c.state.overlay, null);
  assert.equal(writes.length, 0, '取消确认不写 stop');
  await c.submitText('/end', 'steer');
  assert.equal(c.state.overlay.type, 'confirm');
  await c.handleKey('y');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'stop');
  // /pause 不确认
  await c.submitText('/pause', 'steer');
  assert.equal(c.state.overlay, null);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].kind, 'run.pause');
  // /budget unlimited → 确认 → onConfig 先 dry-run 后真实写入
  await c.submitText('/budget unlimited', 'steer');
  assert.equal(c.state.overlay.type, 'confirm');
  await c.handleKey('y');
  assert.equal(cfgCalls.length, 2);
  assert.equal(cfgCalls[0].dryRun, true);
  assert.equal(cfgCalls[0].testConnection, false);
  assert.equal(cfgCalls[1].dryRun, false);
  assert.equal(cfgCalls[1].testConnection, true);
  assert.deepEqual(cfgCalls[1].patch, { budget: { mode: 'unlimited' } });
  assert.deepEqual(c.state.pendingResumeBudget, { mode: 'unlimited' });
  assert.equal(c.state.data.config.config.budget.mode, 'unlimited', '保存后仅刷新自身显示');
  // 空闲 Enter 续跑时带上显式预算覆盖
  c.observeData({ status: statusIdle('s1'), events: [], config: c.state.data.config });
  await c.submitText('续跑', 'steer');
  const resume = writes.find((w) => w.kind === 'run.resume');
  assert.ok(resume);
  assert.deepEqual(resume.payload.budget, { mode: 'unlimited' });
  assert.equal(resume.payload.sessionId, 's1');
  // 设置页（面板 s）：编辑 model 字段 → dry-run diff 确认 → 真实写入
  const { c: c2, writes: w2 } = makeController({ onConfig: async (req) => { cfgCalls.push(req); return { ok: true, diff: [] }; } });
  c2.observeData({ status: statusIdle('s1'), events: [], config: c.state.data.config });
  await c2.handleKey('Tab');
  await c2.handleKey('s');
  assert.equal(c2.state.overlay.type, 'settings');
  assert.equal(SETTINGS_FIELDS[0].key, 'baseUrl');
  await c2.handleKey('ArrowDown');
  await c2.handleKey('Enter');
  for (const ch of 'gpt-4.1') await c2.handleKey(ch);
  await c2.handleKey('Enter');
  assert.equal(c2.state.overlay.type, 'confirm');
  await c2.handleKey('y');
  const real = cfgCalls.at(-1);
  assert.equal(real.dryRun, false);
  assert.equal(real.testConnection, true);
  assert.equal(real.patch.model.model, 'gpt-4.1');
  assert.equal(w2.length, 0, '设置写入不经过 human 队列');
  // 失败不落盘、展示错误
  const { c: c3 } = makeController({ onConfig: async () => ({ ok: false, error: { message: 'connection failed' }, test: { nextSteps: ['检查密钥'] } }) });
  c3.observeData({ status: statusIdle('s1'), events: [], config: c.state.data.config });
  await c3.submitText('/budget unlimited', 'steer');
  await c3.handleKey('y');
  assert.match(c3.state.flash.text, /写入失败|失败/);
  assert.equal(c3.state.flash.kind, 'error');
  // --snapshot 只读：设置页禁用保存
  const cfgSnapCalls = [];
  const { c: c4 } = makeController({ snapshot: true, onConfig: async (r) => { cfgSnapCalls.push(r); return { ok: true }; } });
  c4.observeData({ status: statusIdle('s1'), events: [], config: c.state.data.config });
  await c4.handleKey('Tab');
  await c4.handleKey('s');
  assert.equal(c4.state.overlay.type, 'settings');
  await c4.handleKey('Enter');
  assert.equal(c4.state.overlay.editing, null, '只读模式不允许编辑');
  assert.match(c4.state.flash.text, /只读/);
  assert.equal(cfgSnapCalls.length, 0);
  await c4.submitText('/budget unlimited', 'steer');
  await c4.handleKey('y');
  assert.equal(cfgSnapCalls.length, 0, '只读模式不保存配置');
});

test('TUI 控制器：/new 运行中需确认并走 stop→run.ended→session.new 两步；不并发两个内核；/mode、/session 只读切换', async () => {
  const { c, writes } = makeController();
  const s = statusRunning();
  s.sessions.push({ sessionId: 's2', goal: '另一个会话', closed: false, lastRunId: 'r2', lastRunStatus: 'idle', paused: false });
  c.observeData({ status: s, events: [], config: null });
  await c.submitText('/new 新目标', 'steer');
  assert.equal(c.state.overlay.type, 'confirm');
  assert.equal(writes.length, 0, '确认前不写');
  await c.handleKey('y');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'stop', '运行中先 stop');
  assert.equal(c.state.pendingAfterRun?.kind, 'session.new');
  // run.ended 尚未发生：不再写 session.new（不并发）
  await c.handleKey('Enter');
  assert.ok(!writes.some((w) => w.kind === 'session.new'));
  // run.ended 观察到 → 提交 session.new
  const idleAfterNew = statusIdle('s1');
  idleAfterNew.sessions.push({ sessionId: 's2', goal: '另一个会话', closed: false, lastRunId: 'r2', lastRunStatus: 'idle', paused: false });
  c.observeData({ status: idleAfterNew, events: [], config: null });
  assert.ok(writes.some((w) => w.kind === 'session.new'));
  assert.deepEqual(writes.find((w) => w.kind === 'session.new').payload, { goal: '新目标' });
  // /session <id> 只读切换不写账本/命令
  const before = writes.length;
  await c.submitText('/session s2', 'steer');
  assert.equal(writes.length, before, '/session 只切视图');
  assert.equal(c.state.sessionId, 's2');
  // 不存在的会话给错误提示
  await c.submitText('/session nope', 'steer');
  assert.match(c.state.flash.text, /找不到会话/);
  // /mode
  await c.submitText('/mode coding,review', 'steer');
  const mode = writes.at(-1);
  assert.equal(mode.kind, 'mode.set');
  assert.deepEqual(mode.payload.modes, ['coding', 'review']);
  // 运行中 /resume 不写文件
  const { c: cr, writes: wr } = makeController();
  cr.observeData({ status: statusRunning(), events: [], config: null });
  await cr.submitText('/resume s1', 'steer');
  assert.equal(wr.length, 0);
  assert.match(cr.state.flash.text, /运行中|只在空闲/);
});

test('TUI 输入控制器：多行 Ctrl+J、括号粘贴、光标编辑、Backspace/Delete/Home/End/Ctrl+U/W；Enter/Alt+Enter 语义；abort 退回按顺序', () => {
  let st = createInputState('abc');
  st = applyInputKey(st, 'Left');
  st = applyInputKey(st, 'Left');
  st = applyInputKey(st, 'X');
  assert.equal(inputText(st), 'aXbc');
  st = applyInputKey(st, 'Backspace');
  assert.equal(inputText(st), 'abc');
  st = applyInputKey(st, 'Home');
  st = applyInputKey(st, 'Delete');
  assert.equal(inputText(st), 'bc');
  st = applyInputKey(st, 'End');
  st = applyInputKey(st, 'Ctrl+J');
  st = applyInputKey(st, 'd');
  assert.equal(inputText(st), 'bc\nd');
  assert.equal(st.cursor, 2 + 1 + 1, 'Ctrl+J 插入换行并移动光标');
  st = applyInputKey(st, 'Ctrl+U');
  assert.equal(inputText(st), '');
  st = setInputText(createInputState(), 'hello world');
  st = applyInputKey(st, 'Ctrl+W');
  assert.equal(inputText(st), 'hello ');
  // 粘贴（括号粘贴）归一 CRLF，控制字符剔除
  st = setInputText(createInputState(), 'ab');
  st = pasteText(st, '线1\r\nline2\u0007', 1000);
  assert.equal(inputText(st), 'ab线1\nline2');
  // Enter/Alt+Enter
  const r1 = handleInputKey(createInputState('steer me'), 'Enter');
  assert.deepEqual(r1.action, { type: 'submit', delivery: 'steer', text: 'steer me' });
  const r2 = handleInputKey(createInputState('follow'), 'Alt+Enter');
  assert.deepEqual(r2.action, { type: 'submit', delivery: 'followup', text: 'follow' });
  // 空输入 Enter 不提交
  assert.equal(handleInputKey(createInputState('   '), 'Enter').action, null);
  // 可打印字符不触发单键快捷键：直接进草稿
  const typed = applyInputKey(createInputState(), 'Tab');
  assert.equal(inputText(typed), '', '控制键不进入草稿');
  const typed2 = applyInputKey(createInputState(), 's');
  assert.equal(inputText(typed2), 's');
  // abort 退回草稿按原顺序
  const restored = restoreDraft(createInputState(), ['第一条', '第二条']);
  assert.equal(inputText(restored), '第一条\n第二条');
  const restored2 = restoreDraft(setInputText(createInputState(), '新输入'), ['旧消息']);
  assert.equal(inputText(restored2), '旧消息\n新输入');
});

test('TUI 渲染降级与宽度：79×23 紧凑纯文本；--color never 无 ANSI；CJK 不拆宽字符；tab 展开', () => {
  const ws = makeTempDir('m1e-render');
  try {
    const model = {
      product: 'RSIAgent',
      version: '0.0.1',
      workspace: ws,
      workspaceName: 'ws',
      now: new Date('2026-01-02T03:04:05.000Z'),
      nowText: '2026-01-02 03:04:05',
      configured: false,
      configWarnings: [],
      configMissing: ['model.model'],
      model: null,
      run: null,
      running: false,
      session: null,
      sessionId: null,
      goal: null,
      restore: { mode: 'none', sessionId: null, unknownActions: [], pendingActions: [], openIntents: [], hints: [], constraints: [], tools: [], modes: [], budget: null, bootDigest: null, error: null },
      sessionList: [],
      budget: null,
      boot: { digest: null, summary: null, label: '旧账本摘要（无 boot digest）' },
      actions: [],
      evidence: [],
      hints: [],
      intents: [],
      tools: [],
      modes: [],
      experiences: [],
      constraints: [],
      forks: [],
      unknownActions: [],
      pendingHuman: [],
      pendingRequests: [],
      plugins: null,
      queue: [],
      flash: null,
      input: null,
      ui: { tab: 'overview', filter: '', focused: 'input', paused: false, settingsReadOnly: true },
      settings: null,
      pendingSessionNew: false,
    };
    const compact = renderFrame(model, { width: 79, height: 23, color: 'never', snapshot: true, stdoutIsTTY: false }).join('\n');
    assert.ok(/[╭╮╰╯]/.test(compact), '79×23 默认仍用 Unicode 圆角（不默认 ASCII）');
    assert.ok(!/\u001b/.test(compact));
    assert.ok(!/Fork 树（只读）/.test(compact), '默认会话优先布局不铺双栏空面板');
    assert.match(compact, /╭─ 输入 /, '底部固定圆角输入框');
    const wide = renderFrame({ ...model, configured: true, model: { provider: 'openai-compatible', model: 'm', contextWindow: 1000, maxOutputTokens: 100, vision: false } }, { width: 120, height: 40, color: 'never', snapshot: true, stdoutIsTTY: false }).join('\n');
    assert.ok(!/\u001b/.test(wide));
    // CJK 宽度：每行显示宽度不超宽
    for (const line of wide.split('\n')) assert.ok(stringWidth(line) <= 120);
    // tab 展开为 4 空格
    assert.equal(stringWidth('\t'), 4);
    // 宽字符截断不拆
    assert.equal(truncateToWidth('你好世界', 5), '你好…');
    assert.ok(stringWidth(truncateToWidth('你好世界', 5)) <= 5);
  } finally {
    removeTempDir(ws);
  }
});

test('TUI human 命令文件：tmp+fsync+rename；顶层 channel/source ui、confirmed:true、origin 对象；removeHumanCommand 只删本 UI 的未消费文件', () => {
  const root = makeTempDir('m1e-human-ui');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const { commandId, file } = writeHumanCommand({ workspace: ws, kind: 'hint', payload: { text: 'x', hintKind: 'directive', persistence: 'session', delivery: 'steer' }, sessionId: 'ses-00000000-00000001' });
    assert.match(commandId, /^cmd-\d{16}-[0-9a-f]{8}$/);
    assert.ok(fs.existsSync(file));
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(obj.schema, 'rsi.human/1');
    assert.equal(obj.channel, 'ui');
    assert.equal(obj.source, 'ui');
    assert.equal(obj.confirmed, true);
    assert.equal(obj.origin.kind, 'ui');
    assert.equal(obj.origin.sessionId, 'ses-00000000-00000001');
    // 只删自己的（channel ui）且匹配 commandId
    assert.equal(removeHumanCommand({ workspace: ws, commandId: 'cmd-0000000000000000-00000000' }), false);
    assert.equal(removeHumanCommand({ workspace: ws, commandId }), true);
    assert.ok(!fs.existsSync(file));
    // 非 UI 写入的文件不删
    const other = path.join(ws, '.rsi', 'human', 'cmd-1765693200123456-abcdef12.json');
    fs.writeFileSync(other, JSON.stringify({ schema: 'rsi.human/1', commandId: 'cmd-1765693200123456-abcdef12', kind: 'hint', channel: 'file', source: 'file', confirmed: false, payload: {} }), 'utf8');
    assert.equal(removeHumanCommand({ workspace: ws, commandId: 'cmd-1765693200123456-abcdef12' }), false);
    assert.ok(fs.existsSync(other));
  } finally {
    removeTempDir(root);
  }
});

test('parseCommand：未知命令/缺参给可操作错误，不抛；危险操作带 confirm；infinite 归一 unlimited', () => {
  assert.equal(parseCommand('hello').ok, false);
  assert.match(parseCommand('/nope').error, /未知命令/);
  assert.match(parseCommand('/new').error, /需要/);
  assert.match(parseCommand('/budget forever').error, /limited\|unlimited\|infinite/);
  const budget = parseCommand('/budget infinite', {});
  assert.equal(budget.ok, true);
  assert.equal(budget.action.patch.budget.mode, 'unlimited');
  const stop = parseCommand('/stop-run', { running: true });
  assert.equal(stop.action.kind, 'stop');
  assert.ok(stop.action.confirm);
  const pause = parseCommand('/pause', { running: true });
  assert.equal(pause.action.confirm, undefined);
  assert.match(parseCommand('/resume', { running: true }).error, /运行中/);
  const fork = parseCommand('/fork cancel frk-1', {});
  assert.ok(fork.action.confirm);
  const forkCreate = parseCommand('/fork create 检查配置 --baseline', {});
  assert.deepEqual(forkCreate.action.payload, { mission: '检查配置', baseline: true });
  const follow = parseCommand('/followup 之后再看', {});
  assert.deepEqual(follow.action, { type: 'queue', delivery: 'followup', text: '之后再看' });
});

test('TUI 启动回退：workspace active UI 启动即失败时快照自动回退内置 TUI（显示回退来源，不写账本/不写失败事件）', async () => {
  const { runCli, cleanEnv, writeUiPluginVersion } = await import('./m1e-helpers.mjs');
  const { FIXED_NOW, writeFixedHome, seedRestoredSession } = await import('./m1e-tui-fixtures.mjs');
  const { openLedger, inspectLedger } = await import('../src/kernel/ledger.mjs');
  const root = makeTempDir('m1e-tui-fallback');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const broken = writeUiPluginVersion({
      workspace: ws,
      layer: 'workspace',
      name: 'tui',
      version: '2.0.0',
      source: "process.stderr.write('FAKE-BROKEN-UI\n');\nprocess.exit(3);\n",
    });
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append(
      {
        type: 'plugin.lifecycle',
        actor: { kind: 'kernel', id: 'plugins' },
        data: {
          plugin: 'tui',
          kind: 'ui',
          version: '2.0.0',
          from: 'candidate',
          to: 'stable',
          reason: 'oracle_met',
          layer: 'workspace',
          manifestSha256: broken.manifest.integrity.manifestSha256,
          filesSha256: broken.manifest.integrity.filesSha256,
          snapshotSha256: broken.manifest.integrity.snapshotSha256,
        },
      },
      { fsync: true },
    );
    l.append(
      { type: 'plugin.enabled', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', layer: 'workspace', reason: 'oracle_met', previous: null } },
      { fsync: true },
    );
    l.close();
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'snapshot-dummy-key' });
    const before = inspectLedger({ dir: path.join(ws, '.rsi') }).events.length;
    const r = runCli(['tui', '--workspace', ws, '--snapshot', '--width', '120', '--height', '40', '--color', 'never', '--now', FIXED_NOW], { ws, env });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stdout, /RSIAgent v/, '回退到内置 TUI 的渲染');
    assert.match(r.stdout, /回退自 tui@2\.0\.0/, 'UI 标题显示回退来源');
    assert.match(r.stdout, /UI 回退：活动插件 tui@2\.0\.0 启动失败，当前运行 tui@1\.0\.0 builtin\/stable/, '标题区显示回退状态');
    assert.match(r.stdout, /已恢复 ses-0000abcd-00000001/);
    assert.ok(!r.stdout.includes('FAKE-BROKEN-UI'), '失败候选输出未成为画面');
    // 快照模式不写账本、不写 plugin.failed/注册表
    const after = inspectLedger({ dir: path.join(ws, '.rsi') }).events;
    assert.equal(after.length, before, '快照回退不写事件');
    assert.equal(after.some((e) => e.type === 'plugin.failed'), false);
    assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'quarantine', '2.0.0.json')));
    // 显式 --plugin 预览 builtin：不标记为回退
    const pin = runCli(['tui', '--workspace', ws, '--snapshot', '--width', '120', '--height', '40', '--color', 'never', '--now', FIXED_NOW, '--plugin', 'tui@1.0.0'], { ws, env });
    assert.equal(pin.status, 0, pin.stderr);
    assert.match(pin.stdout, /RSIAgent v/);
    assert.ok(!pin.stdout.includes('回退自'), '显式预览不标回退');
  } finally {
    removeTempDir(root);
  }
});
