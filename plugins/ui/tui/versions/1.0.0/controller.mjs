// TUI 交互控制器（M1e，headless 可测）：按键 → 状态迁移 / human 命令 / 设置写入请求。
// 不直接渲染、不直接读写账本；写 human 命令与配置写入通过注入回调或 supervisor-client。
import fs from 'node:fs';
import path from 'node:path';
import { createInputState, inputText, setInputText, handleInputKey, restoreDraft, applyInputKey, moveInputVertical } from './input.mjs';
import { parseCommand } from './commands.mjs';
import { deriveModel } from './views.mjs';
import { writeHumanCommand, removeHumanCommand } from './supervisor-client.mjs';

const TABS = ['overview', 'actions', 'events', 'sessions', 'civilization', 'tools', 'boot', 'fork', 'plugins', 'settings'];
const SETTINGS_FIELDS = [
  { key: 'baseUrl', label: 'baseUrl' },
  { key: 'model', label: 'model' },
  { key: 'contextWindow', label: 'contextWindow' },
  { key: 'maxOutputTokens', label: 'maxOutputTokens' },
  { key: 'budgetMode', label: 'budget.mode' },
  { key: 'apiKey', label: 'model.apiKey（掩码输入）', secret: true },
];

function isPrintable(key) {
  // 仅单个可打印码点；ArrowUp/ArrowDown/功能键/控制序列一律不算文本，绝不能插入字面量。
  if (typeof key !== 'string') return false;
  const chars = Array.from(key);
  if (chars.length !== 1) return false;
  const cp = key.codePointAt(0);
  return cp >= 0x20 && cp !== 0x7f;
}

export function createController({
  workspace,
  env = process.env,
  writeHuman: writeHumanImpl = null,
  removeHuman = null,
  onConfig = async () => ({ ok: false, error: { message: '配置写入不可用' } }),
  onReload = null,
  onExit = null,
  onRefreshRequest = null,
  now = () => Date.now(),
  eventWindow = 500,
  actionWindow = 200,
  snapshot = false,
  workerId = null,
} = {}) {
  const ws = path.resolve(workspace);
  const doWriteHuman = writeHumanImpl ?? ((args) => writeHumanCommand({ workspace: ws, ...args }));
  const doRemoveHuman = removeHuman ?? (({ commandId }) => removeHumanCommand({ workspace: ws, commandId }));

  const state = {
    input: createInputState(),
    focused: 'input',
    overlay: null,
    queue: [],
    flash: null,
    lastCtrlCAt: 0,
    exitRequested: false,
    exitCode: 0,
    reloadRequested: false,
    tab: 'overview',
    filter: '',
    autoPaused: false,
    pendingResumeBudget: null,
    pendingAfterRun: null,
    data: { status: null, events: [], config: null },
    sessionId: null,
    lastRunning: false,
    lastRunId: null,
    startNew: false,
    settingsReadOnly: Boolean(snapshot),
    pendingStart: null,
    history: [],
    historyIndex: null,
    historyDraft: null,
    scrollFromBottom: 0,
  };

  const running = () => {
    const st = state.data.status;
    if (state.lastRunning) return true;
    const r = st?.lastRun;
    return Boolean(r && (r.status === 'open' || r.status === 'running'));
  };

  const flash = (text, kind = 'info') => {
    state.flash = { text, kind, at: now() };
  };

  const currentSession = () => {
    const sessions = state.data.status?.sessions ?? [];
    const id = state.sessionId ?? state.data.status?.restore?.sessionId ?? state.data.status?.latestSession?.sessionId ?? null;
    return { id, session: id ? sessions.find((s) => s.sessionId === id) ?? null : null, sessions };
  };

  const writeHuman = (kind, payload, extra = {}) => {
    const r = doWriteHuman({ kind, payload, confirmed: true, sessionId: extra.sessionId ?? currentSession().id ?? null, runId: extra.runId ?? state.data.status?.lastRun?.runId ?? null });
    return r?.commandId ?? null;
  };

  const queueHint = (text, delivery) => {
    const commandId = writeHuman('hint', { text, hintKind: 'directive', persistence: 'session', delivery });
    state.queue.push({ commandId, text, delivery, status: 'queued', createdAt: now() });
    state.input = createInputState();
    flash(delivery === 'followup' ? '已排队（follow-up，将在模型本应结束时注入）' : '已排队（steering，下一安全边界注入）');
  };

  /** 输入历史翻阅：只翻已提交/排队消息；进入历史时保存当前草稿，Down 到底恢复草稿。 */
  const navigateHistory = (dir) => {
    if (state.history.length === 0) return;
    if (state.historyIndex === null) {
      if (dir > 0) return;
      state.historyDraft = inputText(state.input);
      state.historyIndex = state.history.length - 1;
    } else if (dir < 0) {
      if (state.historyIndex > 0) state.historyIndex -= 1;
      else return;
    } else if (state.historyIndex < state.history.length - 1) {
      state.historyIndex += 1;
    } else {
      state.historyIndex = null;
      const draft = state.historyDraft ?? '';
      state.historyDraft = null;
      state.input = setInputText(createInputState(), draft);
      return;
    }
    state.input = setInputText(createInputState(), state.history[state.historyIndex] ?? '');
  };

  const scrollBy = (delta) => {
    state.scrollFromBottom = Math.max(0, (state.scrollFromBottom || 0) + delta);
  };
  const scrollTop = () => {
    state.scrollFromBottom = Number.MAX_SAFE_INTEGER;
  };
  const scrollBottom = () => {
    state.scrollFromBottom = 0;
  };

  /** 跟踪启动类命令（session.new/run.resume）：等待真实账本出现新 run，失败时退回草稿并可重试。 */
  const trackStart = (commandId, kind, text) => {
    if (!commandId) return;
    state.pendingStart = { commandId, kind, text: String(text ?? ''), at: now(), warned: false, failed: false };
  };

  const failPendingStart = (reason) => {
    const p = state.pendingStart;
    if (!p || p.failed) return;
    p.failed = true;
    state.pendingStart = null;
    if (p.text) state.input = restoreDraft(state.input, [p.text]);
    flash(`启动失败：${reason}（已退回输入框，可 Enter 重试；诊断见 .rsi/ui/diagnostics）`, 'error');
  };

  const applyStop = () => {
    const commandId = writeHuman('stop', {});
    flash('正在停止当前 run（会话保留；Ctrl-C 不退出 TUI）');
    return commandId;
  };

  /** 处理 run.ended 后的队列回收（pi 语义）：已注入保留；未注入且文件仍在则删除并退回草稿。 */
  const recoverQueue = () => {
    const evs = state.data.events ?? [];
    const injected = new Set();
    for (const e of evs) {
      if (e.type === 'human.hint' && e.data?.commandId) injected.add(e.data.commandId);
    }
    for (const q of state.queue) if (injected.has(q.commandId)) q.status = 'injected';
    const revert = [];
    for (const q of state.queue) {
      if (q.status === 'injected') continue;
      if (q.status === 'reverted') continue;
      let removed = false;
      try {
        removed = Boolean(doRemoveHuman({ commandId: q.commandId }));
      } catch {
        removed = false;
      }
      if (removed) {
        q.status = 'reverted';
        revert.push(q.text);
      } else {
        // 文件已被消费但账本里还没看到对应 human.hint：保留队列与文本，不静默丢弃。
        q.status = 'uncertain';
      }
    }
    state.queue = state.queue.filter((q) => q.status !== 'reverted');
    if (revert.length > 0) {
      state.input = restoreDraft(state.input, revert);
      flash(`已停止 · ${revert.length} 条未注入消息已退回输入框`);
    } else if (state.queue.some((q) => q.status === 'uncertain')) {
      flash('已停止 · 队列消息可能已入账，保留在队列中（不重复注入）');
    }
  };

  /** 由主循环在每次刷新后调用；处理运行状态转换与队列回收。 */
  const observeData = (data) => {
    const prevRunning = state.lastRunning;
    const prevRunId = state.lastRunId;
    state.data = { status: data.status ?? null, events: Array.isArray(data.events) ? data.events.slice(-eventWindow) : [], config: data.config ?? state.data.config ?? null };
    const st = state.data.status;
    const r = st?.lastRun;
    const nowRunning = Boolean(r && (r.status === 'open' || r.status === 'running'));
    const runId = r?.runId ?? null;
    const startedRun = nowRunning && runId !== prevRunId;
    if (nowRunning && runId !== prevRunId) {
      // 新一轮 run 开始：清理上一轮已注入的队列展示；之前 /session 的只读查看或 --new 标记不再沿用。
      // 启动类命令（run.resume/session.new）不是 hint，不留在队列展示里（避免永久“已排队”残留）。
      state.queue = state.queue.filter((q) => (q.status === 'queued' || q.status === 'uncertain') && q.kind !== 'start');
      state.sessionId = null;
      state.startNew = false;
    }
    if (prevRunning && !nowRunning) {
      recoverQueue();
      if (state.pendingAfterRun) {
        const p = state.pendingAfterRun;
        state.pendingAfterRun = null;
        try {
          const pid2 = writeHuman(p.kind, p.payload, { sessionId: p.payload?.sessionId ?? null });
          if (p.kind === 'session.new' || p.kind === 'run.resume') trackStart(pid2, p.kind, p.payload?.goal ?? p.payload?.hint?.text ?? '');
          flash(`已提交 ${p.kind}（等待 host/内核启动）`);
        } catch (err) {
          flash(`提交 ${p.kind} 失败：${err?.message ?? err}`, 'error');
        }
      }
    }
    // 启动命令以真实账本/宿主状态为准：新 run 出现=已启动；host 启动失败=退回草稿并提示原因；
    // 长时间既无 run 也无失败记录=提示查看状态/诊断（不再乐观宣称“已启动”）。
    if (state.pendingStart) {
      if (startedRun) {
        flash(`run 已启动（${runId}）`);
        state.pendingStart = null;
      } else if (!nowRunning) {
        const ps = state.pendingStart;
        const host = st?.uiHost;
        if (host && host.commandId === ps.commandId && host.status === 'failed') {
          failPendingStart(String(host.error ?? '内核启动失败'));
        } else {
          const evs = state.data.events ?? [];
          const cmdEv = [...evs].reverse().find((e) => e.type === 'human.command' && e.data?.commandId === ps.commandId);
          if (cmdEv && cmdEv.data?.result && cmdEv.data.result !== 'applied' && !ps.failed) {
            failPendingStart(`命令被拒绝：${cmdEv.data?.reason ?? cmdEv.data.result}`);
          } else if (!ps.warned && now() - ps.at > 8000) {
            ps.warned = true;
            const hostInfo = host && host.commandId === ps.commandId ? `host 状态 ${host.status}` : '尚无 host 启动记录（可能 --no-host 或 host 未运行）';
            flash(`已提交 ${ps.kind}，但未检测到新 run：${hostInfo}；命令可能仍 pending。查看 rsi status / .rsi/ui/diagnostics，或重新 Enter 重试`);
          }
        }
      }
    }
    // 标记已注入（事件出现对应 human.hint）。
    const injected = new Set();
    for (const e of state.data.events) if (e.type === 'human.hint' && e.data?.commandId) injected.add(e.data.commandId);
    for (const q of state.queue) if (injected.has(q.commandId)) q.status = 'injected';
    state.lastRunning = nowRunning;
    state.lastRunId = runId;
    if (nowRunning && runId !== prevRunId) state.startNew = false;
    return { transitionedToIdle: prevRunning && !nowRunning, startedRun: nowRunning && runId !== prevRunId };
  };

  const overlayModel = () => {
    const o = state.overlay;
    if (!o) return null;
    if (o.type === 'confirm') return { type: 'confirm', title: o.title ?? '', text: o.text ?? '' };
    if (o.type === 'help') return { type: 'help', text: o.text ?? '' };
    if (o.type === 'budget') return { type: 'budget' };
    if (o.type === 'sessions') return { type: 'sessions', sessions: Array.isArray(o.sessions) ? o.sessions : state.data.status?.sessions ?? [] };
    if (o.type === 'settings') {
      const sv = settingsView();
      return {
        type: 'settings',
        index: o.index ?? 0,
        editing: o.editing ? { field: o.editing.field, buffer: o.editing.buffer ?? '' } : null,
        fields: SETTINGS_FIELDS.map((f, i) => ({ key: f.key, label: f.label, secret: Boolean(f.secret), value: sv[f.key] ?? '-', current: i === (o.index ?? 0) })),
      };
    }
    if (o.type === 'filter-prompt') return { type: 'filter-prompt', buffer: String(o.buffer ?? '') };
    return null;
  };

  const model = () => {
    const st = state.data.status;
    const cur = currentSession();
    const m = deriveModel({
      status: st,
      events: state.data.events,
      config: state.data.config,
      sessionId: state.sessionId,
      now: new Date(now()),
      actionWindow,
      eventWindow,
      queue: state.queue,
      flash: state.flash,
      input: snapshot ? null : { text: inputText(state.input), cursor: state.input.cursor },
      ui: { tab: state.tab, filter: state.filter, focused: state.focused, paused: state.autoPaused, settingsReadOnly: state.settingsReadOnly, scrollFromBottom: state.scrollFromBottom, snapshot, version: null, fallbackFrom: process.env.RSI_UI_FALLBACK_FROM ?? null, selfLabel: process.env.RSI_UI_SELF ?? null, configError: process.env.RSI_UI_CONFIG_ERROR || null },
      settings: state.overlay?.type === 'settings' || state.tab === 'settings' ? settingsView() : null,
      overlay: overlayModel(),
      pendingSessionNew: Boolean(state.pendingAfterRun?.kind === 'session.new'),
      pendingLaunch: state.pendingStart,
      filter: state.filter,
      tab: state.tab,
    });
    if (state.startNew) {
      m.restore = { mode: 'new', sessions: m.sessionList, unknownActions: [], pendingActions: [], openIntents: [], hints: [], constraints: [], tools: [], modes: [], budget: null, bootDigest: null, error: null };
      m.pendingSessionNew = true;
    }
    return m;
  };

  const settingsView = () => {
    const cfg = state.data.config?.config ?? null;
    const raw = state.data.config ?? null;
    return {
      provider: cfg?.model?.provider ?? '-',
      model: cfg?.model?.model ?? '-',
      baseUrl: cfg?.model?.baseUrl ?? '-',
      contextWindow: cfg?.model?.contextWindow ?? '-',
      maxOutputTokens: cfg?.model?.maxOutputTokens ?? '-',
      credential: raw?.credential?.found ? `${raw.credential.mode} (${raw.credential.apiKeyEnv})` : cfg?.model?.credentialMode && cfg.model.credentialMode !== 'none' ? `${cfg.model.credentialMode}（已配置）` : '未设置',
      budgetMode: cfg?.budget?.mode ?? '-',
    };
  };

  const openSettings = () => {
    state.tab = 'settings';
    state.overlay = { type: 'settings', index: 0, editing: null, error: null };
    flash('设置：↑/↓ 选择字段 · Enter 编辑 · Esc 关闭（密钥仅掩码）');
  };

  const confirmOverlay = (title, text, onYes) => {
    state.overlay = { type: 'confirm', title, text, onYes };
  };

  const applyHumanAction = (kind, payload, extraFlags = {}) => {
    // session.new / session.close 在运行中需按 stop → run.ended → 命令 的两步执行。
    if (extraFlags.stopFirst && running()) {
      writeHuman('stop', {});
      state.pendingAfterRun = { kind, payload };
      flash(`已请求停止当前 run，结束后将提交 ${kind}`);
      return;
    }
    const id = writeHuman(kind, payload);
    if (kind === 'session.new' || kind === 'run.resume') {
      trackStart(id, kind, payload?.goal ?? payload?.hint?.text ?? '');
    }
    if (kind === 'session.new') {
      // /new：不再沿用旧的查看会话；新 run 开始前由 host 认领 session.new。
      state.sessionId = null;
      state.startNew = true;
    }
    if (kind === 'run.pause') flash('已请求暂停：当前模型响应与工具批次结束后在回合边界暂停');
    else if (kind === 'stop') flash('正在停止当前 run（会话保留）');
    else if (kind === 'run.resume') flash('已提交 run.resume（host 将在空闲时启动同会话新 run）');
    else if (kind === 'session.new') flash('已提交 session.new（host 将启动新 run）');
    else if (kind === 'session.close') flash('已提交 session.close（会话关闭后只读）');
    else if (kind === 'mode.set') flash('已提交 mode.set（下一回合边界生效）');
    else if (kind.startsWith('fork.')) flash('已提交 fork 命令（由 host/内核协调器在锁空闲时经受信控制事务执行）');
    else if (kind.startsWith('plugin.')) flash('已提交 plugin 命令');
    void id;
  };

  const handleConfigConfirm = async (patch, confirmInfo, applyToResume) => {
    // 先 dry-run 取脱敏 diff（TUI 自身不写配置；配置写入走 CLI 子进程）。
    let dry;
    try {
      dry = await onConfig({ patch, dryRun: true, testConnection: false });
    } catch (err) {
      dry = { ok: false, error: { message: err?.message ?? String(err) } };
    }
    if (dry && dry.ok === false) {
      flash(`配置校验失败：${dry.error?.message ?? '未知错误'}`, 'error');
      return;
    }
    confirmOverlay(
      '确认修改配置',
      `${confirmInfo.text}\n将写入的字段 diff：\n${(dry?.diff ?? []).map((d) => `  ${d.path}: ${JSON.stringify(d.from)} → ${JSON.stringify(d.to)}`).join('\n') || '（无变化）'}\n设置修改只影响新 session/新 run（当前 run 不变）。`,
      async () => {
        let res;
        try {
          res = await onConfig({ patch, dryRun: false, testConnection: true });
        } catch (err) {
          res = { ok: false, error: { message: err?.message ?? String(err) } };
        }
        if (!res || res.ok === false) {
          flash(`写入失败（未落盘）：${res?.error?.message ?? '未知错误'}${res?.test?.nextSteps?.length ? ` · 下一步：${res.test.nextSteps[0]}` : ''}`, 'error');
          return false;
        }
        if (applyToResume) state.pendingResumeBudget = applyToResume;
        state.data.config = { ...(state.data.config ?? {}), config: { ...(state.data.config?.config ?? {}), budget: { ...(state.data.config?.config?.budget ?? {}), ...patch.budget } } };
        flash('配置已更新（下一次 run/tui 生效）');
        return true;
      },
    );
  };

  const executeAction = async (action) => {
    if (!action) return;
    if (action.type === 'help') {
      state.overlay = { type: 'help', text: action.text };
      return;
    }
    if (action.type === 'exit') {
      requestExit();
      return;
    }
    if (action.type === 'reload') {
      state.reloadRequested = true;
      requestExit(75);
      return;
    }
    if (action.type === 'settings') {
      openSettings();
      return;
    }
    if (action.type === 'view') {
      const map = { sessions: 'sessions', tools: 'tools', civilization: 'civilization', boot: 'boot', plugins: 'plugins', budget: null };
      if (action.view === 'budget') {
        state.overlay = { type: 'budget' };
        return;
      }
      if (action.view === 'sessions') {
        state.tab = 'sessions';
        const sessions = state.data.status?.sessions ?? [];
        state.overlay = { type: 'sessions', sessions };
        return;
      }
      if (map[action.view]) {
        // 切到普通 tab 时关闭旧浮层（否则 /sessions 的浮层会黏住后续标签切换）。
        state.overlay = null;
        state.tab = map[action.view];
      }
      return;
    }
    if (action.type === 'select-session') {
      const sessions = state.data.status?.sessions ?? [];
      const s = sessions.find((x) => x.sessionId === action.sessionId);
      if (!s) {
        flash(`找不到会话：${action.sessionId}（/sessions 查看）`, 'error');
        return;
      }
      state.sessionId = s.sessionId;
      flash(`已切换查看会话 ${s.sessionId}（只读，不写账本）`);
      return;
    }
    if (action.type === 'queue') {
      if (!running()) {
        // 空闲时 follow-up 当作普通消息（续跑/新会话）。
        await submitText(action.text, 'steer');
        return;
      }
      queueHint(action.text, action.delivery);
      return;
    }
    if (action.type === 'config') {
      if (state.settingsReadOnly) {
        flash('快照/只读模式：设置页只读，禁用保存', 'error');
        return;
      }
      await handleConfigConfirm(action.patch, action.confirm ?? { text: '修改配置？' }, action.applyToResume ?? null);
      return;
    }
    if (action.type === 'human') {
      if (action.kind === 'run.resume' && action.payload?.sessionId) {
        if (state.pendingResumeBudget) action.payload.budget = { ...state.pendingResumeBudget };
        else if (state.pendingResumeBudget) action.payload.budget = { ...state.pendingResumeBudget };
      }
      const runIt = () => applyHumanAction(action.kind, action.payload ?? {}, { stopFirst: Boolean(action.stopFirst) });
      if (action.confirm) {
        confirmOverlay(
          `确认 ${action.kind}`,
          action.confirm.text,
          () => {
            runIt();
            return true;
          },
        );
      } else runIt();
    }
  };

  /** 输入框提交（非命令文本）：运行中队列 steering/follow-up；空闲续跑/新会话。 */
  const submitText = async (text, delivery) => {
    // 记录用户提交/排队的输入历史（供 ArrowUp/ArrowDown 翻阅；只翻真实消息，不含斜杠命令）。
    if (typeof text === 'string' && text.length > 0 && !text.trim().startsWith('/')) {
      if (state.history[state.history.length - 1] !== text) state.history.push(text);
      if (state.history.length > 100) state.history.shift();
      state.historyIndex = null;
      state.historyDraft = null;
    }
    state.scrollFromBottom = 0;
    // 允许直接传入斜杠命令（面板命令/脚本化测试入口）；与输入框 Enter 走同一解析。
    if (typeof text === 'string' && text.trim().startsWith('/')) {
      const cmd = parseCommand(text, {
        running: running(),
        sessionId: currentSession().id,
        hasSession: Boolean(currentSession().id),
        closed: Boolean(currentSession().session?.closed),
      });
      if (!cmd.ok) {
        flash(cmd.error, 'error');
        return;
      }
      state.input = createInputState();
      await executeAction(cmd.action);
      return;
    }
    const st = state.data.status;
    const hasSession = Boolean(currentSession().id);
    if (state.startNew) {
      // --new / /new 之后的首条消息必须新建会话（即使旧 run 仍在显示），不能落回恢复/查看中的旧 session。
      state.sessionId = null;
      state.input = createInputState();
      const id = writeHuman('session.new', { goal: text }, { sessionId: null });
      state.queue.push({ commandId: id, text, delivery: 'steer', kind: 'start', status: 'queued', createdAt: now() });
      trackStart(id, 'session.new', text);
      flash('已提交 session.new（等待 host/内核启动；以后续账本 run.started 为准）');
      return;
    }
    if (running()) {
      queueHint(text, delivery);
      state.input = createInputState();
      return;
    }
    const cur = currentSession();
    if (cur.session && cur.session.closed) {
      flash('会话已关闭（只读）：不能续跑；/new 新建或 /sessions 选择其它会话', 'error');
      return;
    }
    state.input = createInputState();
    if (hasSession && cur.id) {
      const payload = { sessionId: cur.id, hint: { text, hintKind: 'directive', persistence: 'session' } };
      if (state.pendingResumeBudget) payload.budget = { ...state.pendingResumeBudget };
      const id = writeHuman('run.resume', payload);
      state.queue.push({ commandId: id, text, delivery: 'steer', kind: 'start', status: 'queued', createdAt: now() });
      trackStart(id, 'run.resume', text);
      flash(`已提交 run.resume（session ${cur.id}；等待 host 启动，以后续账本 run.started 为准）`);
    } else {
      const id = writeHuman('session.new', { goal: text });
      state.queue.push({ commandId: id, text, delivery: 'steer', kind: 'start', status: 'queued', createdAt: now() });
      trackStart(id, 'session.new', text);
      flash('已提交 session.new（等待 host/内核启动；以后续账本 run.started 为准）');
    }
  };

  const requestExit = (code = 0) => {
    if (state.exitRequested) return;
    state.exitRequested = true;
    state.exitCode = code;
    if (typeof onExit === 'function') onExit(code);
  };

  const handleOverlayKey = async (key) => {
    const o = state.overlay;
    if (!o) return;
    if (o.type === 'confirm') {
      // 默认取消：只有 y/Y 才确认；Enter/Return 等同取消（避免盲按 Enter 确认危险操作）。
      if (key === 'y' || key === 'Y') {
        state.overlay = null;
        const ok = await o.onYes?.();
        if (ok === false) return;
        return;
      }
      if (key === 'n' || key === 'N' || key === 'Enter' || key === 'Return' || key === 'Escape' || key === 'Esc') {
        state.overlay = null;
        flash('已取消');
        return;
      }
      return; // 确认浮层期间忽略无关按键
    }
    if (o.type === 'settings') {
      if (key === 'Escape' || key === 'Esc') {
        state.overlay = null;
        return;
      }
      if (o.editing) {
        if (key === 'Escape' || key === 'Esc') {
          o.editing = null;
          return;
        }
        if (key === 'Enter' || key === 'Return') {
          const field = SETTINGS_FIELDS[o.index];
          const value = o.editing.buffer;
          o.editing = null;
          if (value === '') {
            flash(`${field.label} 未修改`);
            return;
          }
          const patch = { model: {} };
          if (field.key === 'budgetMode') {
            const mode = value.trim().toLowerCase();
            if (!['limited', 'unlimited', 'infinite'].includes(mode)) {
              flash('budget.mode 只接受 limited|unlimited|infinite', 'error');
              return;
            }
            patch.budget = { mode: mode === 'infinite' ? 'unlimited' : mode };
            delete patch.model;
          } else if (field.key === 'apiKey') {
            patch.model.apiKey = value;
            o.editing = null;
            await handleConfigConfirm(patch, { text: '把 API key 写入配置文件（0600）？也可以选择环境变量模式。' }, null);
            return;
          } else if (field.key === 'contextWindow') {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 4096) {
              flash('contextWindow 必须是 ≥4096 的整数', 'error');
              return;
            }
            patch.model.contextWindow = n;
          } else if (field.key === 'maxOutputTokens') {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 1) {
              flash('maxOutputTokens 必须是正整数', 'error');
              return;
            }
            patch.model.maxOutputTokens = n;
          } else {
            patch.model[field.key] = value;
          }
          await handleConfigConfirm(patch, { text: `修改 model.${field.key}？` }, null);
          return;
        }
        if (key === 'Backspace') {
          o.editing.buffer = o.editing.buffer.slice(0, -1);
          return;
        }
        if (key === 'Ctrl+U') {
          o.editing.buffer = '';
          return;
        }
        if (isPrintable(key) && !/^[\u0000-\u001f]/.test(key)) {
          o.editing.buffer = `${o.editing.buffer}${key}`;
          if (o.editing.buffer.length > 512) o.editing.buffer = o.editing.buffer.slice(0, 512);
          return;
        }
        return;
      }
      if (key === 'ArrowUp' || key === 'Up' || key === 'k') {
        o.index = (o.index + SETTINGS_FIELDS.length - 1) % SETTINGS_FIELDS.length;
        return;
      }
      if (key === 'ArrowDown' || key === 'Down' || key === 'j') {
        o.index = (o.index + 1) % SETTINGS_FIELDS.length;
        return;
      }
      if (key === 'Enter' || key === 'Return') {
        if (state.settingsReadOnly) {
          flash('快照/只读模式：设置页只读，禁用保存', 'error');
          return;
        }
        o.editing = { field: SETTINGS_FIELDS[o.index].key, buffer: '' };
        return;
      }
      return;
    }
    if (o.type === 'help' || o.type === 'budget' || o.type === 'sessions') {
      // 方向键/翻页滚动 overlay 内容（不写输入框）；Esc/q/Enter 关闭。'
      if (key === 'ArrowUp' || key === 'Up' || key === 'k') {
        scrollBy(1);
        return;
      }
      if (key === 'ArrowDown' || key === 'Down' || key === 'j') {
        scrollBy(-1);
        return;
      }
      if (key === 'PgUp') {
        scrollBy(10);
        return;
      }
      if (key === 'PgDn') {
        scrollBy(-10);
        return;
      }
      if (key === 'Home' || key === 'g') {
        scrollTop();
        return;
      }
      if (key === 'End' || key === 'G') {
        scrollBottom();
        return;
      }
      if (key === 'Escape' || key === 'Esc' || key === 'q' || key === 'Enter' || key === 'Return') {
        state.overlay = null;
      }
    }
  };

  const handlePanelKey = async (key) => {
    if (key === 'Tab' || key === 'Shift+Tab') {
      state.focused = 'input';
      state.tab = 'overview';
      scrollBottom();
      return;
    }
    if (key === '?') {
      state.overlay = { type: 'help', text: '(帮助) Tab 打开/关闭总面板 · Esc 关闭面板 · ↑/↓/滚轮滚动 · PgUp/PgDn/Home/End/g/G · ←/→ 或数字切单面板 · 鼠标可点击标签/分区/关闭/确认取消/输入框 · / 回到输入框输入斜杠命令 · f 过滤 · s 设置 · p 插件 · R 重载 UI · r 刷新 · Space 暂停 · Shift+拖拽选择复制' };
      return;
    }
    if (key === 's') {
      openSettings();
      return;
    }
    if (key === 'p') {
      state.tab = 'plugins';
      return;
    }
    if (key === 'R') {
      state.reloadRequested = true;
      requestExit(75);
      return;
    }
    if (key === 'r') {
      onRefreshRequest?.();
      return;
    }
    if (key === ' ') {
      state.autoPaused = !state.autoPaused;
      flash(state.autoPaused ? '已暂停自动刷新' : '已恢复自动刷新');
      return;
    }
    if (key === 'Escape' || key === 'Esc') {
      if (state.filter) state.filter = '';
      else {
        state.focused = 'input';
        state.tab = 'overview';
        scrollBottom();
      }
      return;
    }
    if (/^[0-9]$/.test(key)) {
      const idx = key === '0' ? 9 : Number(key) - 1;
      if (TABS[idx]) {
        state.tab = TABS[idx];
        if (state.tab === 'overview') scrollTop();
        else scrollBottom();
      }
      return;
    }
    if (key === 'ArrowRight' || key === 'Right' || key === 'l') {
      const idx = TABS.indexOf(state.tab);
      state.tab = TABS[(idx + 1 + TABS.length) % TABS.length];
      if (state.tab === 'overview') scrollTop();
      else scrollBottom();
      return;
    }
    if (key === 'ArrowLeft' || key === 'Left' || key === 'h') {
      const idx = TABS.indexOf(state.tab);
      state.tab = TABS[(idx - 1 + TABS.length) % TABS.length];
      if (state.tab === 'overview') scrollTop();
      else scrollBottom();
      return;
    }
    if (key === 'ArrowUp' || key === 'Up' || key === 'k') {
      scrollBy(1);
      return;
    }
    if (key === 'ArrowDown' || key === 'Down' || key === 'j') {
      scrollBy(-1);
      return;
    }
    if (key === 'PgUp') {
      scrollBy(10);
      return;
    }
    if (key === 'PgDn') {
      scrollBy(-10);
      return;
    }
    if (key === 'g' || key === 'Home') {
      scrollTop();
      return;
    }
    if (key === 'G' || key === 'End') {
      scrollBottom();
      return;
    }
    if (key === 'f') {
      // 过滤统一改用 f；'/' 永远表示斜杠命令（即使面板聚焦）。
      state.overlay = { type: 'filter-prompt', buffer: '' };
      return;
    }
    if (key === '/') {
      // 面板聚焦时按 / 回到输入框并预填 "/"，让用户直接接着输入 /new、/sessions、/budget、/help 等。
      state.focused = 'input';
      state.tab = 'overview';
      scrollBottom();
      const cur = inputText(state.input);
      state.input = setInputText(createInputState(), cur === '' ? '/' : `${cur}/`);
      return;
    }
  };

  const handleFilterKey = async (key) => {
    const o = state.overlay;
    if (!o || o.type !== 'filter-prompt') return false;
    if (key === 'Escape' || key === 'Esc') {
      // Esc 退出过滤并保留当前已应用的过滤（不应用正在编辑的 buffer）。
      state.overlay = null;
      return true;
    }
    if (key === 'Enter' || key === 'Return') {
      state.filter = o.buffer.trim();
      state.overlay = null;
      return true;
    }
    if (key === 'Backspace') {
      o.buffer = o.buffer.slice(0, -1);
      return true;
    }
    if (isPrintable(key) && !/^[\u0000-\u001f]/.test(key)) o.buffer += key;
    return true;
  };

  /** 统一按键入口（异步，因为确认/设置可能 await 配置子进程）。 */
  const handleKey = async (key) => {
    if (state.exitRequested) return;
    if (state.overlay) {
      if (await handleFilterKey(key)) return;
      await handleOverlayKey(key);
      return;
    }
    if (state.focused === 'panel') {
      await handlePanelKey(key);
      return;
    }
    // 输入框聚焦
    if (key === 'Ctrl+C') {
      handleCtrlC();
      return;
    }
    if (key === 'Tab' || key === 'Shift+Tab') {
      // 默认会话流按 Tab 打开“总面板”（overview 全览）；再按 Tab/Esc 关闭回会话流。
      state.focused = 'panel';
      state.tab = 'overview';
      scrollTop();
      return;
    }
    // 输入框 ↑/↓：多行先按行移动；单行/边界时翻历史（绝不插入字面量）。
    if (key === 'ArrowUp' || key === 'Up' || key === 'ArrowDown' || key === 'Down') {
      const dir = key === 'ArrowUp' || key === 'Up' ? -1 : 1;
      const vm = moveInputVertical(state.input, dir);
      if (vm.moved) {
        state.input = vm.state;
        return;
      }
      navigateHistory(dir);
      return;
    }
    const res = handleInputKey(state.input, key);
    if (res.state) state.input = res.state;
    if (!res.action) return;
    if (res.action.type === 'focus') {
      state.focused = 'panel';
      return;
    }
    if (res.action.type === 'cancel') {
      if (state.filter) {
        state.filter = '';
        return;
      }
      if (running()) {
        applyStop();
        return;
      }
      if (inputText(state.input).length > 0) {
        state.input = createInputState();
        flash('已取消编辑');
      }
      return;
    }
    if (res.action.type === 'submit') {
      const text = res.action.text;
      const delivery = res.action.delivery;
      if (text.trim().startsWith('/')) {
        const cmd = parseCommand(text, {
          running: running(),
          sessionId: currentSession().id,
          hasSession: Boolean(currentSession().id),
          closed: Boolean(currentSession().session?.closed),
        });
        if (!cmd.ok) {
          flash(cmd.error, 'error');
          return;
        }
        state.input = createInputState();
        await executeAction(cmd.action);
        return;
      }
      await submitText(text, delivery);
    }
  };

  const handleCtrlC = () => {
    if (running()) {
      applyStop();
      return;
    }
    if (inputText(state.input).length > 0) {
      state.input = createInputState();
      flash('已清空输入');
      return;
    }
    const t = now();
    if (t - state.lastCtrlCAt <= 2000) {
      requestExit(0);
      return;
    }
    state.lastCtrlCAt = t;
    flash('再按一次 Ctrl-C 退出 TUI（或 /exit）；空闲 Ctrl-C 不停止/删除会话');
  };

  /**
   * 鼠标左键点击对应的动作（由 render 生成的 hits 决定；坐标→命中在 main/hitTest 完成）。
   * action 为 null 表示点击空白处：帮助 overlay 与总面板（overview）关闭；其它情况无操作。
   * 键盘等价操作始终保留。
   */
  const handleMouseClick = async (action) => {
    if (action === null || action === undefined) {
      if (state.overlay?.type === 'help') {
        state.overlay = null;
        return;
      }
      if (!state.overlay && state.focused === 'panel' && state.tab === 'overview') {
        state.focused = 'input';
        state.tab = 'overview';
        scrollBottom();
        return;
      }
      return;
    }
    if (action === 'focus-input') {
      if (!state.overlay) {
        state.focused = 'input';
        if (state.tab === 'overview') scrollBottom();
      }
      return;
    }
    if (action.startsWith('tab:')) {
      const id = action.slice(4);
      if (!TABS.includes(id)) return;
      state.tab = id;
      state.focused = 'panel';
      if (id === 'overview') scrollTop();
      else scrollBottom();
      return;
    }
    if (action === 'close-panel') {
      if (state.overlay) return;
      state.focused = 'input';
      state.tab = 'overview';
      scrollBottom();
      return;
    }
    if (action === 'close-overlay') {
      if (state.overlay) state.overlay = null;
      return;
    }
    if (action === 'overlay-confirm' || action === 'overlay-cancel') {
      if (state.overlay?.type === 'confirm') {
        // 与键盘 y / Esc 完全等价（含异步写入与配置确认）。
        await handleOverlayKey(action === 'overlay-confirm' ? 'y' : 'Escape');
        return;
      }
      if (state.overlay?.type === 'help') {
        state.overlay = null;
        return;
      }
      return;
    }
    if (action === 'open-settings') {
      if (state.overlay) return;
      openSettings();
      return;
    }
  };

  return {
    state,
    handleKey,
    handleCtrlC,
    handleMouseClick,
    observeData,
    model,
    flushFlash: () => {
      state.flash = null;
    },
    applyStop,
    submitText,
    executeAction,
    requestExit,
    running,
    currentSession,
    // 测试/宿主用
    _internals: { recoverQueue, queueHint, openSettings },
  };
}

export { SETTINGS_FIELDS, TABS };
