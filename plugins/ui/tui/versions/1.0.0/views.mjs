// TUI 只读数据投影（M1e）：把 rsi status --json / rsi events --json 的事件窗口整理成视图模型。
// 纯函数；不读账本、不写文件、不联网。10k+ 事件时只保留 eventWindow/actionWindow 窗口。
import os from 'node:os';
import path from 'node:path';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function firstLine(text, max = 160) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function basenameOf(p) {
  try {
    const b = path.basename(String(p).replace(/[\\/]+$/, ''));
    return b || String(p);
  } catch {
    return String(p);
  }
}

function budgetView(b, used) {
  if (!b) return null;
  const infinite = b.mode === 'unlimited';
  const u = used ?? b.used ?? {};
  return {
    mode: b.mode ?? 'limited',
    infinite,
    maxTurns: b.maxTurns,
    maxActions: b.maxActions,
    wallClockMs: b.wallClockMs,
    maxTokens: b.maxTokens ?? null,
    used: {
      turns: Number.isFinite(u.turns) ? u.turns : 0,
      actions: Number.isFinite(u.actions) ? u.actions : 0,
      wallClockMs: Number.isFinite(u.wallClockMs) ? u.wallClockMs : 0,
      tokens: Number.isFinite(u.tokens) ? u.tokens : 0,
    },
  };
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60}s`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

export function formatBudgetLine(budget) {
  if (!budget) return '预算: （无 run 记录）';
  const u = budget.used ?? {};
  if (budget.infinite) {
    return `预算: ∞ (unlimited) · turns used ${u.turns ?? 0} · actions used ${u.actions ?? 0} · 墙钟 ${formatDuration(u.wallClockMs ?? 0)} · tokens ${u.tokens ?? 0}`;
  }
  return `预算: ${budget.mode} · turns ${u.turns ?? 0}/${budget.maxTurns} · actions ${u.actions ?? 0}/${budget.maxActions} · 墙钟 ${formatDuration(u.wallClockMs ?? 0)}/${formatDuration(budget.wallClockMs)} · tokens ${u.tokens ?? 0}`;
}

/** 从事件窗口推导动作/证据/提示/fork。 */
export function deriveFromEvents(events, { actionWindow = 200 } = {}) {
  const evs = Array.isArray(events) ? events : [];
  const reg = new Map();
  const exec = new Map();
  const evalv = new Map();
  const evidence = [];
  const seenEvidence = new Set();
  const hints = [];
  const seenHint = new Set();
  const forks = new Map();
  const merges = new Map();
  const unknown = [];
  const actionOrder = [];
  for (const ev of evs) {
    const d = ev.data ?? {};
    if (ev.type === 'action.registered') {
      if (!reg.has(d.actionId)) {
        reg.set(d.actionId, { actionId: d.actionId, seq: ev.seq, turn: d.turn, tool: d.tool ?? 'bash', args: d.args ?? {}, callId: d.callId ?? null });
        actionOrder.push(d.actionId);
      }
    } else if (ev.type === 'action.executed') {
      exec.set(d.actionId, ev);
    } else if (ev.type === 'expectation.evaluated') {
      evalv.set(d.actionId, ev);
    } else if (ev.type === 'evidence.recorded') {
      if (d.evidenceId && !seenEvidence.has(d.evidenceId)) {
        seenEvidence.add(d.evidenceId);
        evidence.push({ evidenceId: d.evidenceId, actionId: d.actionId ?? null, kind: d.kind ?? null, sha256: d.sha256 ?? null, bytes: d.bytes ?? 0, sourcePath: d.sourcePath ?? null, image: d.image ?? null, seq: ev.seq });
      }
    } else if (ev.type === 'human.hint') {
      const key = d.commandId ?? `seq:${ev.seq}`;
      if (!seenHint.has(key)) {
        seenHint.add(key);
        hints.push({ seq: ev.seq, kind: d.kind ?? 'directive', text: d.text ?? '', persistence: d.persistence ?? null, delivery: d.delivery ?? null, commandId: d.commandId ?? null, channel: d.channel ?? null, verified: d.verified === true });
      }
    } else if (ev.type === 'fork.created') {
      forks.set(d.forkId ?? `fork-${ev.seq}`, {
        forkId: d.forkId ?? `fork-${ev.seq}`,
        mission: d.mission ?? '',
        status: 'created',
        budget: d.budget ?? null,
        recoverable: null,
        resumeCount: 0,
        lastResumeReason: null,
        lastResumeId: null,
        baseline: Boolean(d.baseline),
        seq: ev.seq,
      });
    } else if (ev.type === 'fork.status' || ev.type === 'fork.completed' || ev.type === 'fork.cancelled' || ev.type === 'fork.archived' || ev.type === 'fork.failed' || ev.type === 'fork.started' || ev.type === 'fork.resumed') {
      const id = d.forkId;
      if (id) {
        const cur = forks.get(id) ?? { forkId: id, mission: d.mission ?? '', status: 'running', budget: d.budget ?? null, recoverable: null, resumeCount: 0, lastResumeReason: null, lastResumeId: null, baseline: false, seq: ev.seq };
        if (ev.type === 'fork.status') cur.status = d.status ?? cur.status;
        else if (ev.type === 'fork.completed') cur.status = d.status === 'completed' ? 'completed' : d.status ?? 'completed';
        else if (ev.type === 'fork.cancelled') cur.status = 'cancelled';
        else if (ev.type === 'fork.archived') cur.status = 'archived';
        else if (ev.type === 'fork.failed') cur.status = 'failed';
        else if (ev.type === 'fork.started') cur.status = 'running';
        else if (ev.type === 'fork.resumed') {
          cur.status = 'running';
          cur.resumeCount = (cur.resumeCount ?? 0) + 1;
          cur.lastResumeReason = d.reason ?? null;
          cur.lastResumeId = d.resumeId ?? null;
          cur.recoverable = null;
        }
        if (ev.type === 'fork.status' || ev.type === 'fork.completed' || ev.type === 'fork.failed') {
          if (d.recoverable !== undefined) cur.recoverable = d.recoverable;
          if (d.reason) cur.reason = d.reason;
        }
        if (ev.type === 'fork.status' && Number.isInteger(d.resumeCount)) cur.resumeCount = Math.max(cur.resumeCount ?? 0, d.resumeCount);
        forks.set(id, cur);
      }
    } else if (ev.type === 'merge.proposed' || ev.type === 'merge.adopted' || ev.type === 'merge.rejected') {
      const mid = d.mergeId;
      if (mid) {
        const cur = merges.get(mid) ?? { mergeId: mid, forkId: d.forkId ?? null, target: d.target ?? null, status: 'open', reason: null, adoptedRefs: [] };
        if (ev.type === 'merge.proposed') cur.target = d.target ?? cur.target;
        else if (ev.type === 'merge.adopted') {
          cur.status = 'adopted';
          cur.adoptedRefs = Array.isArray(d.adoptedRefs) ? d.adoptedRefs : [];
        } else {
          cur.status = 'rejected';
          cur.reason = d.reason ?? null;
        }
        merges.set(mid, cur);
      }
    }
  }
  const actions = [];
  for (const id of actionOrder) {
    const r = reg.get(id);
    if (!r) continue;
    const ex = exec.get(id);
    const ev = evalv.get(id);
    const d = ex?.data ?? {};
    const image = d.image ?? null;
    let label;
    if (r.tool === 'read_image') {
      const p = r.args?.path ?? '?';
      if (image) label = `read_image ${firstLine(String(p), 24)} · ${image.format} ${image.width}×${image.height} · ${image.returnedBytes}B · sha ${String(image.resizedSha256 ?? image.sha256 ?? '').slice(0, 8)}`;
      else label = `read_image ${p}${d.errorKind ? ` · 失败 ${d.errorKind}` : ''}`;
    } else {
      label = `bash: ${firstLine(r.args?.command ?? '', 48)}`;
    }
    actions.push({
      actionId: id,
      seq: r.seq,
      turn: r.turn,
      tool: r.tool,
      label,
      command: r.tool === 'bash' ? String(r.args?.command ?? '') : null,
      image,
      outcome: d.outcome ?? null,
      exitCode: d.exitCode ?? null,
      verdict: ev?.data?.verdict ?? null,
      durationMs: d.durationMs ?? null,
      error: d.error ?? null,
      errorKind: d.errorKind ?? null,
      evidenceIds: Array.isArray(d.evidenceIds) ? d.evidenceIds : [],
      evidence: evidence.filter((e) => e.actionId === id),
      unknown: !ex,
    });
    if (!ex) unknown.push({ actionId: id, label, seq: r.seq });
  }
  return { actions: actions.slice(-actionWindow), evidence: evidence.slice(-50), hints: hints.slice(-50), forks: [...forks.values()], merges: [...merges.values()], unknown };
}

/**
 * 组装视图模型。
 * @param {object} input {status, events, config, sessionId, now, actionWindow, eventWindow, queue, flash, input, ui, settings}
 */
export function deriveModel({ status = null, events = [], config = null, sessionId = null, now = new Date(), actionWindow = 200, eventWindow = 500, queue = [], flash = null, input = null, ui = {}, settings = null, overlay = null, pendingSessionNew = false, pendingLaunch = null, filter = '', tab = null } = {}) {
  const evs = (Array.isArray(events) ? events : []).slice(-eventWindow);
  const derived = deriveFromEvents(evs, { actionWindow });
  const st = status ?? {};
  const restore = st.restore ?? null;
  const cfg = config?.config ?? config ?? null;
  const modelCfg = cfg?.model ?? null;
  const configured = Boolean(modelCfg && modelCfg.model && modelCfg.baseUrl && !(Array.isArray(config?.missing) && config.missing.includes('credential')));
  const run = st.lastRun ?? null;
  const budgetRaw = st.budget ?? restore?.budget ?? run?.budget ?? cfgbudget(cfg);
  const used = st.budget?.used ?? null;
  const budget = budgetView(budgetRaw, used);
  // 运行中墙钟实时：status 的 budget.used.wallClockMs 只在 checkpoint/run.ended 更新（事件写入时），
  // 运行中的 active run 用 startedAt 到当前时间补齐，避免顶部/状态行长期显示 0s。
  const runActive = Boolean(run && (run.status === 'open' || run.status === 'running'));
  if (budget && runActive && run.startedAt) {
    const startMs = Date.parse(run.startedAt);
    if (Number.isFinite(startMs)) {
      const computed = Math.max(0, now.getTime() - startMs);
      // 快照必须确定（不能把墙钟的真实流逝带进 golden）：只用 --now 与 startedAt 计算；
      // 交互模式则用 status 的已记录墙钟与实时差值取大。
      budget.used.wallClockMs = ui?.snapshot ? computed : Math.max(budget.used.wallClockMs, computed);
    }
  }
  const assistantMsgs = evs
    .filter((e) => e.type === 'model.response' && typeof e.data?.text === 'string' && e.data.text.trim() !== '')
    .map((e) => ({ seq: e.seq, text: e.data.text, toolCalls: Array.isArray(e.data.toolCalls) ? e.data.toolCalls.length : 0, at: e.ts }));
  const conversation = [
    ...(derived.actions ?? []).map((a) => ({ kind: 'action', seq: a.seq, action: a })),
    ...assistantMsgs.map((m) => ({ kind: 'assistant', seq: m.seq, text: m.text, hasTools: m.toolCalls > 0 })),
  ].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const lastAssistant = assistantMsgs.filter((m) => m.toolCalls === 0).at(-1)?.text ?? assistantMsgs.at(-1)?.text ?? null;
  const runEndedEv = [...evs].reverse().find((e) => e.type === 'run.ended') ?? null;
  const sessionList = Array.isArray(st.sessions) ? st.sessions : [];
  const current = sessionId ? sessionList.find((s) => s.sessionId === sessionId) ?? null : restore?.sessionId ? sessionList.find((s) => s.sessionId === restore.sessionId) ?? null : run?.sessionId ? sessionList.find((s) => s.sessionId === run.sessionId) ?? null : null;
  const boot = st.boot ?? null;
  const bootDigest = restore?.bootDigest ?? null;
  const pluginsUi = st.plugins?.ui ?? null;
  const experiences = Array.isArray(st.experiences) ? st.experiences : [];
  const intents = Array.isArray(restore?.openIntents) ? restore.openIntents : Array.isArray(st.intents) ? st.intents.filter((i) => i.state === 'open') : [];
  const tools = Array.isArray(st.tools) && st.tools.length > 0 ? st.tools.map((t) => ({ name: t.name, version: t.activeVersion ?? t.version ?? null, state: t.activeState ?? t.state ?? null })) : Array.isArray(restore?.tools) ? restore.tools : [];
  const modes = st.modes?.activeModes ?? restore?.modes ?? [];
  const hints = derived.hints;
  const constraints = hints.filter((h) => h.kind === 'constraint' || h.persistence === 'workspace');
  const pendingHuman = Array.isArray(st.human?.pending) ? st.human.pending : [];
  const pendingRequests = Array.isArray(st.requests?.pending) ? st.requests.pending : [];
  const actionFilter = String(filter ?? '').trim().toLowerCase();
  // 损坏账本错误信息里的路径归一为 <workspace>，让快照/golden 跨机器可复现。
  const wsPathRaw = String(st.workspace ?? process.cwd());
  const wsPathSlash = wsPathRaw.split(String.fromCharCode(92)).join('/');
  const sanitizePathText = (text) => {
    let out = String(text ?? '');
    for (const p of [wsPathRaw, wsPathSlash]) if (p) out = out.split(p).join('<workspace>');
    // 统一分隔符，避免 Windows '' 与 POSIX '/' 导致 golden 不一致。
    return out.split(String.fromCharCode(92)).join('/');
  };
  const restoreError = restore?.error
    ? { ...restore.error, message: sanitizePathText(restore.error.message ?? ''), ...(restore.error.suggestion ? { suggestion: sanitizePathText(restore.error.suggestion) } : {}) }
    : null;
  let overlayOut = null;
  if (overlay && typeof overlay === 'object') {
    if (overlay.type === 'confirm') overlayOut = { type: 'confirm', title: String(overlay.title ?? ''), text: String(overlay.text ?? '') };
    else if (overlay.type === 'help') overlayOut = { type: 'help', text: String(overlay.text ?? '') };
    else if (overlay.type === 'budget') overlayOut = { type: 'budget' };
    else if (overlay.type === 'sessions') overlayOut = { type: 'sessions', sessions: Array.isArray(overlay.sessions) ? overlay.sessions : sessionList };
    else if (overlay.type === 'settings')
      overlayOut = {
        type: 'settings',
        index: Number.isInteger(overlay.index) ? overlay.index : 0,
        editing: overlay.editing ? { field: String(overlay.editing.field ?? ''), buffer: String(overlay.editing.buffer ?? '') } : null,
        fields: Array.isArray(overlay.fields) ? overlay.fields.map((f) => ({ ...f })) : [],
      };
    else if (overlay.type === 'filter-prompt') overlayOut = { type: 'filter-prompt', buffer: String(overlay.buffer ?? '') };
  }
  const filteredActions = actionFilter ? derived.actions.filter((a) => a.label.toLowerCase().includes(actionFilter) || String(a.outcome ?? '').toLowerCase().includes(actionFilter)) : derived.actions;
  return {
    product: 'RSIAgent',
    version: st.version ?? ui.version ?? '0.0.0',
    workspace: st.workspace ?? process.cwd(),
    workspaceName: basenameOf(st.workspace ?? process.cwd()),
    now,
    nowText: now.toISOString().replace('T', ' ').slice(0, 19),
    configured,
    configWarnings: Array.isArray(config?.warnings) ? config.warnings : [],
    configMissing: Array.isArray(config?.missing) ? config.missing : [],
    model: modelCfg
      ? {
          provider: modelCfg.provider,
          model: modelCfg.model || '（未设置）',
          contextWindow: modelCfg.contextWindow,
          maxOutputTokens: modelCfg.maxOutputTokens,
          vision: Boolean(modelCfg.vision),
          credentialMode: modelCfg.credentialMode ?? 'none',
        }
      : run
        ? { provider: '?', model: run.model ?? '?', contextWindow: null, maxOutputTokens: null, vision: false, credentialMode: 'none' }
        : null,
    run: run
      ? {
          runId: run.runId,
          sessionId: run.sessionId,
          status: run.status,
          reason: run.reason ?? null,
          model: run.model ?? null,
          previousRunId: run.previousRunId ?? null,
          active: run.status === 'open',
          startedAt: run.startedAt ?? null,
          endedAt: run.endedAt ?? null,
        }
      : null,
    running: Boolean(run && (run.status === 'open' || run.status === 'running')),
    session: current,
    sessionId: current?.sessionId ?? restore?.sessionId ?? run?.sessionId ?? null,
    goal: current?.goal ?? restore?.goal ?? run?.goal ?? null,
    restore: restore
      ? {
          mode: restore.mode,
          sessionId: restore.sessionId ?? null,
          goal: restore.goal ?? null,
          lastRun: restore.lastRun ?? null,
          unknownActions: restore.unknownActions ?? [],
          pendingActions: restore.pendingActions ?? [],
          openIntents: restore.openIntents ?? [],
          hints: restore.hints ?? [],
          constraints: restore.constraints ?? [],
          tools: restore.tools ?? [],
          modes: restore.modes ?? [],
          budget: restore.budget ?? null,
          bootDigest: restore.bootDigest ?? null,
          closed: restore.closed === true,
          error: restoreError,
        }
      : null,
    sessionList,
    budget,
    boot: {
      digest: bootDigest,
      summary: boot,
      label:
        bootDigest?.source === 'boot.digest'
          ? `boot digest（seq ${bootDigest.seq ?? '?'}）`
          : boot?.lastDigestSeq != null
            ? '旧账本摘要（无 boot digest）'
            : '旧账本摘要（无 boot digest）',
    },
    actions: filteredActions,
    allActions: derived.actions,
    events: evs,
    conversation,
    lastAssistant,
    runEnded: runEndedEv
      ? {
          status: runEndedEv.data?.status ?? null,
          reason: runEndedEv.data?.reason ?? null,
          activeWallMs: Number.isFinite(runEndedEv.data?.activeWallMs) ? runEndedEv.data.activeWallMs : null,
          seq: runEndedEv.seq,
        }
      : null,
    evidence: derived.evidence,
    hints,
    intents,
    tools,
    modes,
    experiences,
    constraints,
    forks: derived.forks,
    merges: derived.merges,
    unknownActions: derived.unknown,
    pendingHuman,
    pendingRequests,
    plugins: pluginsUi
      ? {
          active: pluginsUi.active ?? null,
          previousStable: pluginsUi.previousStable ?? null,
          builtin: pluginsUi.builtin ?? { name: 'tui', version: '1.0.0' },
          fallbackChain: pluginsUi.fallbackChain ?? [],
          quarantined: pluginsUi.quarantined ?? [],
          registry: pluginsUi.registry ?? { revision: 0, sha256: null },
        }
      : null,
    queue: Array.isArray(queue) ? queue : [],
    flash,
    input,
    ui: {
      fallbackFrom: ui.fallbackFrom ?? null,
      selfLabel: ui.selfLabel ?? null,
      tab: tab ?? ui.tab ?? 'overview',
      filter: filter ?? '',
      focused: ui.focused ?? 'input',
      paused: Boolean(ui.paused),
      settingsReadOnly: Boolean(ui.settingsReadOnly),
      ...ui,
    },
    settings,
    overlay: overlayOut,
    pendingLaunch,
    configError: ui.configError ?? null,
    pendingSessionNew,
    planMode: Boolean(cfg?.budget?.mode && cfg.budget.mode === 'unlimited'),
  };
}

function cfgbudget(cfg) {
  if (!cfg?.budget) return null;
  return { ...cfg.budget, used: { turns: 0, actions: 0, wallClockMs: 0, tokens: 0 } };
}

export { os };
