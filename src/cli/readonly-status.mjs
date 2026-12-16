// 只读投影：`rsi status --json` 的载荷构建（公共只读 API 入口见 src/cli/read-api.mjs）。
// 仅做只读：inspectLedger 只读扫描、不取写锁、不修残行、不创建 .rsi；配置只经 loadConfigLayers 只读加载。
// CLI（src/cli/rsi.mjs）与所有 UI 插件（经 read-api.mjs 的 readStatus/readSnapshot）共用同一份投影，避免两套语义漂移。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectLedger, sha256Tag } from '../kernel/ledger.mjs';
import { ledgerUsageTokens } from '../kernel/retry.mjs';
import { listPendingRequests, countProcessedRequests, listPendingHuman, countProcessedHuman } from '../kernel/requests.mjs';
import { projectTools, projectChanges, projectVerifications, quarantineFromEvents } from '../kernel/tools.mjs';
import { projectIntents, projectClaims } from '../kernel/claims.mjs';
import { loadM1aConfig, normalizeM1aConfig } from '../kernel/m1a-config.mjs';
import { normalizeConfig } from '../kernel/loop.mjs';
import { resolveToolCandidates } from '../kernel/tool-resolve.mjs';
import { resolveModeState, vetoedModeNames } from '../kernel/modes.mjs';
import { projectPromotions } from '../kernel/promotion.mjs';
import { resolveActiveAddenda, computePromptSetSha, projectExperienceState } from '../kernel/civilization.mjs';
import { loadGlobalLayer } from '../kernel/layers.mjs';
import { latestMemorySnapshot, scanMemory } from '../kernel/memory.mjs';
import { StartupError } from '../kernel/errors.mjs';
import { loadConfigLayers, ConfigError } from '../kernel/config.mjs';
import { resolveRestore, projectSessions } from '../kernel/restore.mjs';
import { projectUiPlugins } from '../kernel/plugins.mjs';
import { projectForks, effectiveBudgetForRecord } from '../kernel/fork.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');
export const BASE_PROMPT_MAX_BYTES = 1024 * 1024;

export function firstLine(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function readBasePromptCli(installRoot = DEFAULT_INSTALL_ROOT) {
  const file = path.join(installRoot, 'prompts', 'base.md');
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    throw new StartupError(`无法读取系统提示词 ${file}：${err.message}`, 'BASE_PROMPT_INVALID');
  }
  if (buf.length > BASE_PROMPT_MAX_BYTES) {
    throw new StartupError(`系统提示词超过 ${BASE_PROMPT_MAX_BYTES} UTF-8 字节上限（实际 ${buf.length} 字节）：${file}`, 'BASE_PROMPT_TOO_LARGE');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new StartupError(`系统提示词不是合法 UTF-8：${file}`, 'BASE_PROMPT_INVALID');
  }
}

export function manifestOf(ws, name, version) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tools', name, 'versions', version, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function collectStatus(events) {
  const sessions = [];
  const runs = [];
  const runById = new Map();
  const actions = new Map();
  const hints = [];
  const skipped = [];
  const budgets = [];
  const compactions = [];
  for (const ev of events) {
    switch (ev.type) {
      case 'session.started':
        sessions.push({
          sessionId: ev.sessionId ?? null,
          goal: ev.data?.goal ?? '',
          createdBy: ev.data?.createdBy ?? null,
          channel: ev.data?.channel ?? null,
          createdAt: ev.ts,
          seq: ev.seq,
        });
        break;
      case 'run.started': {
        const run = {
          runId: ev.runId,
          sessionId: ev.sessionId,
          goal: ev.data?.goal ?? '',
          model: ev.data?.model ?? null,
          previousRunId: ev.data?.previousRunId ?? null,
          resumed: Boolean(ev.data?.resumed),
          budget: ev.data?.budget ?? null,
          startedSeq: ev.seq,
          startedAt: ev.ts,
          status: 'open',
          reason: null,
          endedSeq: null,
          endedAt: null,
        };
        runs.push(run);
        runById.set(ev.runId, run);
        break;
      }
      case 'run.ended': {
        const run = runById.get(ev.runId);
        if (run) {
          run.status = ev.data?.status ?? 'unknown';
          run.reason = ev.data?.reason ?? null;
          run.endedSeq = ev.seq;
          run.endedAt = ev.ts;
          if (Number.isFinite(ev.data?.activeWallMs)) run.activeWallMs = ev.data.activeWallMs;
        }
        break;
      }
      case 'human.hint':
        hints.push({
          kind: ev.data?.kind ?? 'directive',
          text: ev.data?.text ?? '',
          persistence: ev.data?.persistence ?? null,
          channel: ev.data?.channel ?? null,
          verified: ev.data?.verified ?? null,
          sessionId: ev.sessionId ?? null,
          seq: ev.seq,
          ts: ev.ts,
        });
        break;
      case 'action.registered': {
        const id = ev.data.actionId;
        if (!actions.has(id)) {
          actions.set(id, {
            actionId: id,
            turn: ev.data.turn ?? null,
            callIndex: ev.data.callIndex ?? null,
            callId: ev.data.callId ?? null,
            command: ev.data.args?.command ?? '',
            cwd: ev.data.cwd ?? null,
            registeredSeq: ev.seq,
            executedSeq: null,
            evaluatedSeq: null,
            outcome: null,
            exitCode: null,
            verdict: null,
            evidenceIds: [],
            unmatched: [],
          });
        }
        break;
      }
      case 'action.executed': {
        const a = actions.get(ev.data.actionId);
        if (a) {
          a.executedSeq = ev.seq;
          a.outcome = ev.data.outcome ?? null;
          a.exitCode = ev.data.exitCode ?? null;
          a.evidenceIds = Array.isArray(ev.data.evidenceIds) ? ev.data.evidenceIds : [];
        }
        break;
      }
      case 'expectation.evaluated': {
        const a = actions.get(ev.data.actionId);
        if (a) {
          a.evaluatedSeq = ev.seq;
          a.verdict = ev.data.verdict ?? null;
          a.unmatched = Array.isArray(ev.data.unmatched) ? ev.data.unmatched : [];
        }
        break;
      }
      case 'action.skipped':
        skipped.push({
          runId: ev.runId ?? null,
          turn: ev.data?.turn ?? null,
          callIndex: ev.data?.callIndex ?? null,
          callId: ev.data?.callId ?? null,
          reason: ev.data?.reason ?? null,
          recoveredByRunId: ev.data?.recoveredByRunId ?? null,
        });
        break;
      case 'budget.exhausted':
        budgets.push({ limit: ev.data?.limit, used: ev.data?.used, kind: ev.data?.kind, seq: ev.seq });
        break;
      case 'context.compacted':
        compactions.push({
          seq: ev.seq,
          runId: ev.runId ?? null,
          method: ev.data?.method ?? null,
          failureKind: ev.data?.failureKind ?? null,
          coveredFromSeq: ev.data?.coveredFromSeq ?? null,
          coveredToSeq: ev.data?.coveredToSeq ?? null,
          firstKeptSeq: ev.data?.firstKeptSeq ?? null,
          keepRecentActions: ev.data?.keepRecentActions ?? null,
          tokensBefore: ev.data?.tokensBefore ?? null,
          tokensAfter: ev.data?.tokensAfter ?? null,
          chainDepth: ev.data?.chainDepth ?? null,
        });
        break;
      default:
        break;
    }
  }
  const actionList = [...actions.values()];
  const unknownActions = actionList
    .filter((a) => a.outcome === 'unknown' || a.executedSeq === null)
    .map((a) => ({ ...a, unknownReason: a.executedSeq === null ? 'no-executed' : 'interrupted' }));
  for (const run of runs) {
    const runEvents = events.filter((e) => e.runId === run.runId);
    run.tokens = ledgerUsageTokens(runEvents);
    const failures = runEvents.filter((e) => e.type === 'model.call.failed' && e.data?.purpose !== 'summary');
    const mainFailures = failures.filter((e) => e.data?.phase !== 'wait' && e.data?.notSent !== true);
    const fallbacks = runEvents
      .filter((e) => e.type === 'model.provider.fallback' && e.data?.switched !== false)
      .map((e) => ({ from: e.data?.fromProfile ?? null, to: e.data?.toProfile ?? null, atSeq: e.seq }));
    const last = failures.length ? failures[failures.length - 1] : null;
    let state = 'none';
    if (last) {
      const recoveredAfter = runEvents.some((e) => e.seq > last.seq && e.type === 'model.response');
      const lastKind = last.data?.errorKind;
      if (last.data?.final === true) {
        state = run.status === 'cancelled' || lastKind === 'cancelled' || lastKind === 'human_stop' ? 'cancelled' : 'failed';
      } else if (run.status === 'open') {
        state = 'retrying';
      } else if (recoveredAfter || run.status === 'idle' || run.status === 'budget') {
        state = 'recovered';
      } else if (run.status === 'cancelled') {
        state = 'cancelled';
      } else {
        state = 'failed';
      }
    }
    run.retry = {
      attempts: mainFailures.length,
      retries: failures.filter((e) => e.data?.willRetry === true).length,
      fallbacks,
      lastFailure: last
        ? {
            seq: last.seq,
            attempt: last.data?.attempt ?? null,
            errorKind: last.data?.errorKind ?? null,
            ...(Number.isInteger(last.data?.httpStatus) ? { httpStatus: last.data.httpStatus } : {}),
            retryable: Boolean(last.data?.retryable),
            final: Boolean(last.data?.final),
            willRetry: Boolean(last.data?.willRetry),
            waitMs: last.data?.waitMs ?? 0,
            message: last.data?.message ?? '',
            ...(last.data?.profile ? { profile: last.data.profile } : {}),
          }
        : null,
      state,
    };
  }
  return {
    sessions,
    runs,
    lastRun: runs.length ? runs[runs.length - 1] : null,
    actions: actionList,
    unknownActions,
    hints,
    skippedActions: skipped,
    budgets,
    compactions,
  };
}

export function collectM1aStatus(ws, events) {
  const toolsProj = projectTools(events);
  const tools = Object.entries(toolsProj).map(([name, t]) => ({
    name,
    activeVersion: t.activeVersion,
    activeState: t.activeState,
    previousStable: t.previousStable,
    bindings: Object.entries(t.bindings ?? {}).map(([binding, b]) => ({
      modeBinding: binding,
      modes: Array.isArray(b.modes) ? b.modes : [],
      activeVersion: b.activeVersion ?? null,
      activeState: b.activeVersion ? t.versions[b.activeVersion]?.phase ?? null : null,
      previousStable: b.previousStable ?? null,
    })),
    versions: t.versionOrder.map((ver) => {
      const v = t.versions[ver];
      const m = manifestOf(ws, name, ver);
      return {
        version: ver,
        phase: v.phase,
        active: v.active,
        previousStable: v.previousStable,
        rejected: v.rejected,
        health: v.quarantined ? 'quarantined' : v.health ?? 'ok',
        candidateChangeId: v.candidateChangeId ?? null,
        manifestSha256: v.manifestSha256 ?? null,
        description: m?.description ?? null,
        quarantined: Boolean(v.quarantined),
        ...(v.quarantineReason ? { quarantineReason: v.quarantineReason } : {}),
        ...(v.quarantinePhase ? { quarantinePhase: v.quarantinePhase } : {}),
        ...(v.quarantineId ? { quarantineId: v.quarantineId } : {}),
        ...(v.quarantineFailedEventId ? { quarantineFailedEventId: v.quarantineFailedEventId, failedEventId: v.quarantineFailedEventId } : {}),
      };
    }),
  }));
  const intents = projectIntents(events).map((i) => ({
    intentId: i.intentId,
    title: i.title,
    state: i.state,
    trigger: i.trigger,
    candidatesUsed: i.candidatesUsed,
    verificationsUsed: i.verificationsUsed,
  }));
  const claims = projectClaims(events, { ws }).map((c) => ({
    claimId: c.claimId,
    text: c.text,
    state: c.state,
    evidenceIds: c.evidenceIds,
  }));
  const changes = projectChanges(events).map((c) => ({
    changeId: c.changeId,
    intentId: c.intentId,
    verificationId: c.verificationId,
    tool: c.tool,
    version: c.version,
    state: c.state,
  }));
  const verifications = projectVerifications(events).map((v) => ({
    verificationId: v.verificationId,
    changeId: v.changeId,
    mode: v.mode,
    ...(v.verdict ? { verdict: v.verdict } : {}),
    ...(v.reason ? { reason: v.reason } : {}),
  }));
  const expState = projectExperienceState(events, { ws });
  const experiences = expState.experiences.map((e) => ({
    experienceId: e.experienceId,
    title: e.title,
    kind: e.kind,
    evidenceIds: e.evidenceIds,
    valid: e.evidenceValid,
    state: e.state,
    inject: e.inject,
    modes: e.modes,
    evidenceValid: e.evidenceValid,
    conflict: e.conflict,
    layer: e.layer,
  }));
  const swaps = events.filter((e) => e.type === 'tool.registry.swapped');
  const lastSwap = swaps.length ? swaps[swaps.length - 1] : null;
  const qev = quarantineFromEvents(events);
  const quarantined = {};
  for (const [name, vers] of Object.entries(qev)) {
    quarantined[name] = Object.entries(vers)
      .map(([version, info]) => ({
        version,
        reason: info.reason ?? null,
        phase: info.phase ?? null,
        quarantineId: info.quarantineId ?? null,
        failedEventId: info.failedEventId ?? null,
      }))
      .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  }
  const registry = {
    revision: lastSwap?.data?.registryRevision ?? 0,
    sha256: lastSwap?.data?.registrySha256 ?? null,
    rebuiltFromSeq: lastSwap?.data?.rebuiltFromSeq ?? null,
    lastKnownGood: lastSwap?.data?.lastKnownGood ?? {},
    entries: lastSwap?.data?.entries ?? {},
    quarantined,
  };
  return { tools, intents, claims, changes, verifications, experiences, registry };
}

export function m1aConfigForStatus(env = process.env, installRoot = DEFAULT_INSTALL_ROOT) {
  try {
    const { config } = loadM1aConfig({ env, installRoot });
    const { oracles, ...limits } = config.eval;
    return { oracles: { configured: oracles.map((o) => ({ suiteId: o.suiteId })) }, limits };
  } catch (err) {
    const { oracles: _o, ...limits } = normalizeM1aConfig({}).eval;
    void _o;
    return { oracles: { configured: [], error: err.message }, limits };
  }
}

export function rsiHomeForRead(flags = {}, env = process.env) {
  return flags.rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi');
}

async function loadConfigForStatus({ rsiHome, configPath, env, cwd, installRoot, onWarning }) {
  let res;
  try {
    res = await loadConfigLayers({ cwd, rsiHome, configPath, flags: {}, env, installRoot });
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw err;
  }
  for (const w of res.warnings ?? []) {
    if (w && w.code && typeof onWarning === 'function') onWarning(w);
  }
  return res.config;
}

/**
 * 构建 `rsi status --json` 的载荷（只读）。
 * 参数与 CLI 语义对齐：cwd 用于解析配置层与 m1a 配置（CLI 用 process.cwd()；TUI 插件进程用自身 cwd=workspace）。
 */
export async function buildStatusPayload({
  workspace,
  session = null,
  boot = false,
  rsiHome = undefined,
  configPath = undefined,
  env = process.env,
  cwd = process.cwd(),
  installRoot = DEFAULT_INSTALL_ROOT,
  onWarning = null,
  detail = null,
} = {}) {
  const ws = path.resolve(workspace ?? cwd);
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  const st = collectStatus(info.events);
  // 内部调用方（CLI 人类可读输出）可取回同一次扫描的 info/st，避免二次 inspectLedger 的显示层竞态；不属于公共 API 契约。
  if (detail && typeof detail === 'object') {
    detail.info = info;
    detail.st = st;
    detail.ws = ws;
  }
  const latestSession = session ? st.sessions.find((s) => s.sessionId === session) ?? null : st.sessions.length ? st.sessions[st.sessions.length - 1] : null;
  const m1a = collectM1aStatus(ws, info.events);
  const cfg = m1aConfigForStatus(env, installRoot);
  const basePrompt = readBasePromptCli(installRoot);
  let cfgStatus;
  try {
    cfgStatus = await loadConfigForStatus({ rsiHome, configPath, env, cwd, installRoot, onWarning });
  } catch {
    cfgStatus = normalizeConfig({});
  }
  const homeForRead = cfgStatus.rsiHome ?? rsiHomeForRead({ rsiHome }, env);
  const globalLayerForStatus = loadGlobalLayer({
    rsiHome: homeForRead,
    config: cfgStatus,
    readOnly: true,
    readWaitMs: cfgStatus.promotion?.readWaitMs ?? 3000,
  });
  const modeStateFull = resolveModeState(info.events, cfgStatus, { globalLayer: globalLayerForStatus });
  const modeState = {
    activeModes: modeStateFull.activeModes,
    rawModes: modeStateFull.rawModes,
    undefinedModes: modeStateFull.undefinedModes,
    retiredModes: modeStateFull.retiredModes,
    invalidModes: modeStateFull.invalidModes,
    definitions: modeStateFull.definitions,
    vetoed: [...vetoedModeNames(info.events)],
  };
  const activeModes = modeState.activeModes;
  const toolResolveForStatus = resolveToolCandidates({ workspaceEvents: info.events, globalLayer: globalLayerForStatus, activeModes, ws });
  const promosForStatus = projectPromotions(info.events);
  const activeAddenda = resolveActiveAddenda({ events: info.events, ws, activeModes });
  const memLatest = latestMemorySnapshot(info.events);
  const memCfg = cfgStatus.civilization.memory;
  const memScan = scanMemory(ws, memCfg, { withText: false });
  const bootEvs = info.events.filter((e) => e.type === 'boot.digest');
  const lastBoot = bootEvs.length ? bootEvs[bootEvs.length - 1] : null;
  const bootSummary = lastBoot
    ? {
        lastDigestSeq: lastBoot.seq,
        digestSha256: lastBoot.data?.digestSha256 ?? null,
        bytes: lastBoot.data?.bytes ?? null,
        maxBytes: lastBoot.data?.maxBytes ?? null,
        truncated: Boolean(lastBoot.data?.truncated),
        sections: lastBoot.data?.sections ?? [],
        ...(boot ? { text: lastBoot.data?.text ?? '', injected: lastBoot.data?.injected ?? {}, systemSha256: lastBoot.data?.systemSha256 ?? null, promptSetSha: lastBoot.data?.promptSetSha ?? null } : {}),
      }
    : { lastDigestSeq: null, digestSha256: null, bytes: null, maxBytes: null, truncated: false, sections: [], ...(boot ? { text: '' } : {}) };
  const restoreProjection = resolveRestore({ workspace: ws, sessionId: session ?? null });
  let pluginsProjection;
  try {
    pluginsProjection = projectUiPlugins({ workspace: ws, rsiHome: homeForRead, installRoot, events: info.events });
  } catch {
    pluginsProjection = { ui: { active: null, previousStable: null, builtin: { name: 'tui', version: '1.0.0' }, fallbackChain: [], quarantined: [], registry: { revision: 0, sha256: null } }, list: [] };
  }
  let uiHost = null;
  try {
    const hostStateFile = path.join(dataDir, 'ui', 'host-state.json');
    const hostStat = fs.lstatSync(hostStateFile);
    if (hostStat.isFile() && !hostStat.isSymbolicLink() && hostStat.size <= 8192) {
      const parsed = JSON.parse(fs.readFileSync(hostStateFile, 'utf8'));
      if (parsed && parsed.schema === 'rsi.ui-host/1') uiHost = parsed;
    }
  } catch {
    uiHost = null;
  }
  const runEventSlice = st.lastRun ? info.events.filter((e) => e.runId === st.lastRun.runId) : [];
  const runWallCandidates = runEventSlice.filter((e) => e.type === 'ledger.checkpoint' && Number.isFinite(e.data?.activeWallMs)).map((e) => e.data.activeWallMs);
  const liveRunWall =
    st.lastRun && (st.lastRun.status === 'open' || st.lastRun.status === 'running') && st.lastRun.startedAt && Number.isFinite(Date.parse(st.lastRun.startedAt))
      ? Math.max(0, Date.now() - Date.parse(st.lastRun.startedAt))
      : 0;
  const budgetProjection = st.lastRun?.budget
    ? {
        ...st.lastRun.budget,
        used: {
          turns: runEventSlice.filter((e) => e.type === 'turn.started').length,
          actions: runEventSlice.filter((e) => e.type === 'action.registered').length,
          wallClockMs: Math.max(
            Number.isFinite(st.lastRun.activeWallMs) ? st.lastRun.activeWallMs : runWallCandidates.length ? runWallCandidates[runWallCandidates.length - 1] : 0,
            liveRunWall,
          ),
          tokens: ledgerUsageTokens(runEventSlice),
        },
      }
    : null;
  const forkRecordsForStatus = projectForks(info.events);
  const forksForStatus = forkRecordsForStatus.map((f) => ({
    forkId: f.forkId,
    status: f.state,
    mission: f.mission,
    depth: f.depth,
    baseline: Boolean(f.createdData?.baseline),
    purpose: f.createdData?.purpose ?? null,
    budget: effectiveBudgetForRecord(f) ?? null,
    recoverable: f.recoverable,
    resumeCount: f.resumeCount,
    lastResumeId: f.lastResumeId,
    lastResumeReason: f.lastResumeReason,
    childRunId: f.resumed.at(-1)?.data?.resumedByRunId ?? f.started?.data?.child?.runId ?? null,
    childHead: f.completed?.data?.childHead ?? f.cancelled?.data?.childHead ?? null,
    ...(f.archived ? { archived: true } : {}),
  }));
  const mergeMapForStatus = new Map();
  for (const e of info.events) {
    if (!['merge.proposed', 'merge.adopted', 'merge.rejected'].includes(e.type)) continue;
    const mid = e.data?.mergeId;
    if (typeof mid !== 'string') continue;
    if (!mergeMapForStatus.has(mid)) mergeMapForStatus.set(mid, { mergeId: mid, forkId: e.data?.forkId ?? null, status: 'open', target: null, reason: null });
    const cur = mergeMapForStatus.get(mid);
    if (e.type === 'merge.proposed') cur.target = e.data?.target ?? null;
    else if (e.type === 'merge.adopted') cur.status = 'adopted';
    else {
      cur.status = 'rejected';
      cur.reason = e.data?.reason ?? null;
    }
  }
  const mergeProposalsForStatus = [...mergeMapForStatus.values()];
  const payload = {
    schema: 'rsi.status/1',
    workspace: ws,
    exists: info.exists,
    ledger: {
      file: info.filePath,
      events: info.events.length,
      head: info.head,
      ledgerId: info.ledgerId,
      ledgerPrefix: info.ledgerPrefix,
      workspaceId: info.workspaceId,
      chainOk: info.errors.length === 0 && info.droppedBytes === 0,
      errors: info.errors,
      tailDroppedBytes: info.droppedBytes,
      tailReason: info.tailReason,
    },
    sessions: projectSessions(info.events).sessions.map((s) => ({
      sessionId: s.sessionId,
      goal: s.goal,
      createdAt: s.createdAt,
      createdBy: s.createdBy,
      ...(s.originFork ? { originFork: s.originFork } : {}),
      lastRunId: s.lastRunId,
      lastRunStatus: s.lastRunStatus,
      paused: s.paused,
      closed: s.closed,
      ...(s.closedAt ? { closedAt: s.closedAt } : {}),
    })),
    latestSession,
    runs: st.runs,
    lastRun: st.lastRun,
    retry: st.lastRun?.retry ?? null,
    recentActions: st.actions.slice(-5),
    unknownActions: st.unknownActions,
    skippedActions: st.skippedActions,
    hints: st.hints,
    budgets: st.budgets,
    compactions: st.compactions,
    tools: m1a.tools,
    toolResolve: { tools: toolResolveForStatus.tools, conflicts: toolResolveForStatus.conflicts, unavailable: toolResolveForStatus.unavailable },
    modes: {
      activeModes: modeState.activeModes,
      rawModes: modeState.rawModes,
      undefinedModes: modeState.undefinedModes,
      retiredModes: modeState.retiredModes,
      definitions: modeState.definitions,
      vetoed: modeState.vetoed,
      conflicts: toolResolveForStatus.conflicts,
    },
    promotions: {
      counts: {
        proposed: promosForStatus.filter((p) => p.state === 'proposed').length,
        accepted: promosForStatus.filter((p) => p.state === 'accepted').length,
        failed: promosForStatus.filter((p) => p.state === 'failed').length,
        rejected: promosForStatus.filter((p) => p.state === 'rejected').length,
        adopted: promosForStatus.filter((p) => p.state === 'adopted').length,
      },
      latest: promosForStatus.slice(-10).map((p) => ({ promotionId: p.promotionId, kind: p.kind, state: p.state, globalRef: p.globalRef })),
      pendingReconcile: promosForStatus.filter((p) => p.state === 'proposed' || p.state === 'accepted' || p.state === 'failed').length,
    },
    global: {
      status: globalLayerForStatus.status,
      head: globalLayerForStatus.head,
      headRef: globalLayerForStatus.headRef,
      ...(globalLayerForStatus.pendingTail ? { pendingTail: globalLayerForStatus.pendingTail } : {}),
    },
    requests: {
      pending: listPendingRequests(ws),
      processedCount: countProcessedRequests(ws),
    },
    human: { pending: listPendingHuman(ws), processedCount: countProcessedHuman(ws) },
    uiHost,
    intents: m1a.intents,
    claims: m1a.claims,
    changes: m1a.changes,
    verifications: m1a.verifications,
    experiences: m1a.experiences,
    prompts: {
      active: activeAddenda.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, modes: a.modes })),
      promptSetSha: computePromptSetSha({ events: info.events, ws, activeModes, basePrompt, activeAddenda }),
      basePromptSha: sha256Tag(basePrompt),
    },
    memory: memLatest
      ? {
          snapshotId: memLatest.data?.snapshotId ?? null,
          files: memLatest.data?.files ?? [],
          totalBytes: memLatest.data?.totalBytes ?? 0,
          skipped: memLatest.data?.skipped ?? [],
        }
      : {
          snapshotId: null,
          files: memScan.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })),
          totalBytes: memScan.totalBytes,
          skipped: memScan.skipped,
        },
    boot: bootSummary,
    oracles: cfg.oracles,
    limits: cfg.limits,
    registry: m1a.registry,
    restore: restoreProjection,
    plugins: { ui: pluginsProjection.ui, list: pluginsProjection.list },
    budget: budgetProjection,
    forks: forksForStatus,
    mergeProposals: mergeProposalsForStatus,
  };
  return payload;
}
