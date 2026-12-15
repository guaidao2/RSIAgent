// 共享只读恢复投影（M1e）：TUI 默认恢复、/sessions、rsi run --continue、status --session 共用。
// 只读账本/状态：不修尾、不写视图、不创建 .rsi、不取锁。
// 契约：docs/m1e-contract.md §4.5、§6.4、§7（默认恢复验收）。
import fs from 'node:fs';
import path from 'node:path';
import { inspectLedger } from './ledger.mjs';
import { projectIntents } from './claims.mjs';
import { projectTools } from './tools.mjs';

function isForkSession(sessionEv, genesis) {
  // 父账本中的 fork 子会话（createdBy/originFork/forkId）不属于父工作区可恢复会话；
  // 但 fork 子账本自己的会话（无论 createdBy 是否为 fork）就是子工作区自己的，必须可恢复。
  if (genesis?.data?.kind === 'fork') return false;
  const d = sessionEv.data ?? {};
  if (d.createdBy === 'fork') return true;
  if (d.originFork !== undefined || d.forkId !== undefined) return true;
  return false;
}

/** 从事件构建 sessions 投影（含 closed/paused/lastRun）。fork 会话默认从列表排除。 */
export function projectSessions(events) {
  const genesis = events.find((e) => e.type === 'ledger.genesis') ?? null;
  const sessions = [];
  const byId = new Map();
  const runsBySession = new Map();
  for (const ev of events) {
    if (ev.type === 'session.started' && typeof ev.sessionId === 'string') {
      if (isForkSession(ev, genesis)) continue;
      const s = {
        sessionId: ev.sessionId,
        goal: ev.data?.goal ?? '',
        createdAt: ev.ts,
        createdBy: ev.data?.createdBy ?? null,
        originFork: ev.data?.originFork ?? null,
        forkId: ev.data?.forkId ?? null,
        lastRunId: null,
        lastRunStatus: null,
        paused: false,
        closed: false,
        closedAt: null,
        _startedSeq: ev.seq,
        _lastAt: Date.parse(ev.ts) || 0,
      };
      sessions.push(s);
      byId.set(s.sessionId, s);
    } else if (ev.type === 'session.closed') {
      const s = byId.get(ev.data?.sessionId);
      if (s) {
        s.closed = true;
        s.closedAt = ev.data?.closedAt ?? ev.ts;
      }
    } else if (ev.type === 'run.started' && typeof ev.sessionId === 'string') {
      const s = byId.get(ev.sessionId);
      if (!s) continue;
      if (!runsBySession.has(ev.sessionId)) runsBySession.set(ev.sessionId, []);
      const run = { runId: ev.runId, sessionId: ev.sessionId, status: 'running', reason: null, startedAt: ev.ts, endedAt: null, startedSeq: ev.seq, endedSeq: null, budget: ev.data?.budget ?? null, previousRunId: ev.data?.previousRunId ?? null };
      runsBySession.get(ev.sessionId).push(run);
      s.lastRunId = ev.runId;
      s.lastRunStatus = 'running';
      s._lastAt = Math.max(s._lastAt, Date.parse(ev.ts) || 0);
      s._lastRun = run;
    } else if (ev.type === 'run.ended' && typeof ev.runId === 'string') {
      for (const s of sessions) {
        if (s.lastRunId !== ev.runId) continue;
        s.lastRunStatus = ev.data?.status ?? 'unknown';
        s.reason = ev.data?.reason ?? null;
        s.paused = ev.data?.status === 'paused';
        s._lastAt = Math.max(s._lastAt, Date.parse(ev.ts) || 0);
        if (s._lastRun) {
          s._lastRun.status = ev.data?.status ?? 'unknown';
          s._lastRun.reason = ev.data?.reason ?? null;
          s._lastRun.endedAt = ev.ts;
          s._lastRun.endedSeq = ev.seq;
        }
      }
    }
  }
  // 每个 session 的最后 run 状态来自 runsBySession
  for (const s of sessions) {
    const runs = runsBySession.get(s.sessionId) ?? [];
    const last = runs[runs.length - 1];
    if (last) {
      s.lastRunId = last.runId;
      s.lastRunStatus = last.status;
      s.paused = last.status === 'paused';
      s.lastRun = { runId: last.runId, status: last.status, reason: last.reason, startedAt: last.startedAt, endedAt: last.endedAt, budget: last.budget, previousRunId: last.previousRunId, active: last.status === 'running' };
    } else s.lastRun = null;
  }
  return { sessions, runsBySession, genesis };
}

/**
 * 解析恢复目标。返回 {mode, sessionId, goal, lastRun, unknownActions, pendingActions, openIntents,
 * hints, constraints, tools, modes, budget, bootDigest, sessions, error?}。
 * 不写任何文件。
 */
export function resolveRestore({ workspace, sessionId = null, includeClosed = false } = {}) {
  const ws = path.resolve(workspace);
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  const empty = {
    mode: 'none',
    sessionId: null,
    goal: null,
    lastRun: null,
    unknownActions: [],
    pendingActions: [],
    openIntents: [],
    hints: [],
    constraints: [],
    tools: [],
    modes: [],
    budget: null,
    bootDigest: null,
    sessions: [],
    error: null,
  };
  if (!info.exists || info.events.length === 0) {
    return { ...empty, mode: 'none' };
  }
  if (info.errors.length > 0) {
    return { ...empty, mode: 'error', error: { code: 'ledger_corrupt', message: `账本损坏（${info.filePath}）：${info.errors[0]}`, file: info.filePath, suggestion: '运行 rsi verify --full 排查；需要修复后再恢复' } };
  }
  const events = info.events;
  const { sessions } = projectSessions(events);
  const genesis = events.find((e) => e.type === 'ledger.genesis') ?? null;
  const sessionList = sessions.map((s) => ({
    sessionId: s.sessionId,
    goal: s.goal,
    createdAt: s.createdAt,
    createdBy: s.createdBy,
    originFork: s.originFork ?? undefined,
    lastRunId: s.lastRunId,
    lastRunStatus: s.lastRunStatus,
    paused: s.paused,
    closed: s.closed,
    closedAt: s.closedAt ?? undefined,
    lastAt: new Date(s._lastAt).toISOString(),
  }));

  let target = null;
  if (sessionId) {
    const ev = events.find((e) => e.type === 'session.started' && e.sessionId === sessionId);
    if (!ev) {
      return { ...empty, mode: 'error', sessions: sessionList, error: { code: 'session_not_found', message: `找不到会话：${sessionId}`, suggestion: '用 /sessions 查看可用会话，或用 /new 新建' } };
    }
    if (isForkSession(ev, genesis)) {
      return { ...empty, mode: 'error', sessions: sessionList, error: { code: 'session_is_fork', message: `fork 子会话 ${sessionId} 不在父工作区恢复（只在 /fork 面板）`, suggestion: '选择父工作区会话，或进入子工作区' } };
    }
    target = sessions.find((s) => s.sessionId === sessionId) ?? null;
    if (!target) {
      return { ...empty, mode: 'error', sessions: sessionList, error: { code: 'session_not_found', message: `找不到会话：${sessionId}` } };
    }
    if (target.closed && !includeClosed) {
      return { ...empty, mode: 'error', sessions: sessionList, error: { code: 'session_closed', message: `会话 ${sessionId} 已关闭（只读）；不能恢复执行`, suggestion: '用 /sessions 选择其它会话，或 /new 新建' } };
    }
  } else {
    // 活跃 run 优先（附着他所在会话）。
    const active = sessions.find((s) => s.lastRun?.status === 'running');
    if (active) target = active;
    else {
      const candidates = sessions.filter((s) => !s.closed).sort((a, b) => b._lastAt - a._lastAt || b._startedSeq - a._startedSeq);
      target = candidates[0] ?? null;
    }
  }
  if (!target) {
    return { ...empty, mode: 'new', sessions: sessionList };
  }
  const sid = target.sessionId;
  const sessEvents = events.filter((e) => e.sessionId === sid);
  const sessionStarts = events.filter((e) => e.type === 'run.started' && e.sessionId === sid);
  const lastRunStart = sessionStarts[sessionStarts.length - 1] ?? null;
  const runIds = new Set(sessionStarts.map((e) => e.runId));
  const registered = new Map();
  const executed = new Map();
  const evaluated = new Map();
  for (const e of events) {
    if (e.type === 'action.registered' && runIds.has(e.runId)) registered.set(e.data?.actionId, e);
    else if (e.type === 'action.executed' && runIds.has(e.runId)) executed.set(e.data?.actionId, e);
    else if (e.type === 'expectation.evaluated' && runIds.has(e.runId)) evaluated.set(e.data?.actionId, e);
  }
  const unknownActions = [];
  const pendingActions = [];
  for (const [actionId, ev] of registered) {
    if (!executed.has(actionId)) {
      const tool = ev.data?.tool ?? 'bash';
      const args = ev.data?.args ?? {};
      unknownActions.push({ actionId, sessionId: sid, runId: ev.runId, tool, summary: tool === 'bash' ? String(args.command ?? '').slice(0, 200) : JSON.stringify(args).slice(0, 200), seq: ev.seq });
    } else if (!evaluated.has(actionId)) {
      pendingActions.push({ actionId, sessionId: sid, runId: ev.runId, tool: ev.data?.tool ?? 'bash', seq: ev.seq });
    }
  }
  const intents = projectIntents(events).filter((it) => it.state === 'open' && (it.sessionId === sid || !it.sessionId));
  const hints = [];
  for (const e of sessEvents) {
    if (e.type === 'human.hint') {
      hints.push({ seq: e.seq, kind: e.data?.kind ?? 'directive', text: e.data?.text ?? '', persistence: e.data?.persistence ?? null, delivery: e.data?.delivery ?? null, channel: e.data?.channel ?? null, verified: e.data?.verified ?? false });
    }
  }
  const constraints = hints.filter((h) => h.kind === 'constraint' || h.persistence === 'workspace');
  const toolProj = projectTools(events);
  const tools = Object.entries(toolProj).map(([name, t]) => ({ name, version: t.activeVersion ?? null, layer: t.versions?.[t.activeVersion]?.layer ?? 'workspace', state: t.versions?.[t.activeVersion]?.phase ?? null }));
  let modes = [];
  for (const e of events) {
    if (e.type === 'mode.switched' && Array.isArray(e.data?.modes)) modes = e.data.modes.slice();
  }
  const lastBoot = [...events].reverse().find((e) => e.type === 'boot.digest' && e.sessionId === sid) ?? null;
  const ledgerSummary = {
    goal: target.goal,
    hints: hints.length,
    openIntents: intents.length,
    unknownActions: unknownActions.length,
    tools: tools.map((t) => `${t.name}@${t.version ?? '?'}`),
    modes,
    lastRunStatus: target.lastRun?.status ?? null,
  };
  const bootDigest = lastBoot
    ? { source: 'boot.digest', seq: lastBoot.seq, createdAt: lastBoot.ts, data: lastBoot.data }
    : { source: 'ledger-summary', summary: ledgerSummary };
  return {
    mode: 'restore',
    sessionId: sid,
    goal: target.goal,
    lastRun: target.lastRun ?? null,
    unknownActions,
    pendingActions,
    openIntents: intents.map((i) => ({ intentId: i.intentId, title: i.title, state: i.state, seq: i.createdSeq ?? null })),
    hints,
    constraints,
    tools,
    modes,
    budget: lastRunStart?.data?.budget ?? null,
    bootDigest,
    sessions: sessionList,
    closed: target.closed,
    error: null,
  };
}
