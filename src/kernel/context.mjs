// 上下文压缩与消息装配（M0.5）：纯函数，零依赖。
// 契约：docs/compaction-contract.md、docs/architecture-v1.md §4A。
//
// 设计要点：
// 1) 消息只从账本事件投影（buildRunUnits/renderMessages/assembleRunMessages），
//    因此「实时发送」与「从账本重建」由构造保证一致。
// 2) 压缩只影响投影，不删改任何原始事件；摘要文本入 context.compacted。
// 3) 本模块不读时钟、网络、视图；摘要生成由主循环调模型后传入。
import { sha256Tag, eventIdFor } from './ledger.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ESTIMATE_VERSION = 1;
export const TASK_TEXT = '现在开始执行目标。';

const ACTION_NOTE =
  '注意：动作结束（含正常退出）会清理整个进程组；后台进程不会保留到下一次调用，不支持跨动作常驻进程（不要用 nohup/setsid 起服务），需要服务时在同一动作内前台完成。';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asArray(v) {
  return Array.isArray(v) ? v : [];
}

function truncateForPrompt(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function oneLine(text, max = 400) {
  const s = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, '␤').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function clampNumber(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function median(values) {
  const arr = [...values].sort((a, b) => a - b);
  const mid = Math.floor(arr.length / 2);
  if (arr.length % 2 === 1) return arr[mid];
  return (arr[mid - 1] + arr[mid]) / 2;
}

// ---------------------------------------------------------------------------
// §2.2 估算与校准
// ---------------------------------------------------------------------------

/** 字符启发式 token 估算：ASCII 约 4 字符/token，非 ASCII 约 1 字符/token。 */
export function estTokens(text) {
  if (Array.isArray(text)) {
    let total = 0;
    for (const block of text) {
      if (block && block.type === 'image') {
        const w = Number(block.width) || 0;
        const h = Number(block.height) || 0;
        total += Math.max(256, Math.ceil((w * h) / 750));
      } else if (block && block.type === 'text') total += estTokens(block.text);
    }
    return total;
  }
  const s = String(text ?? '');
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

function rawRequestTokens({ system = '', messages = [], tools = [] } = {}) {
  let req = estTokens(system);
  for (const m of Array.isArray(messages) ? messages : []) {
    req += estTokens(m?.content) + estTokens(JSON.stringify(m?.toolCalls ?? '')) + 4;
  }
  req += estTokens(JSON.stringify(tools ?? []));
  return req;
}

/** 一次请求的 effective token 估算（含校准系数）。 */
export function effectiveTokens({ system = '', messages = [], tools = [], calibration = 1 } = {}) {
  const req = rawRequestTokens({ system, messages, tools });
  const cal = Number.isFinite(calibration) && calibration > 0 ? calibration : 1;
  return Math.max(1, Math.ceil(req * cal));
}

/**
 * 从本 run 已入账的 model.response.usage.input 校准。
 * assemble(cutoffSeq) 需返回该轮实际请求的 {system, messages, tools}。
 * 样本 <2 时返回 1.0；取最近至多 8 个样本的中位数，clamp(0.5,2.5)，保留两位小数。
 */
export function calibrationFromEvents(events, { runId, assemble } = {}) {
  if (typeof assemble !== 'function') return 1;
  const runEvents = (events ?? []).filter((e) => e.runId === runId).sort((a, b) => a.seq - b.seq);
  const turnStarts = new Map();
  for (const e of runEvents) {
    if (e.type === 'turn.started' && Number.isInteger(e.data?.turn)) turnStarts.set(e.data.turn, e);
  }
  const samples = [];
  for (const e of runEvents) {
    if (e.type !== 'model.response') continue;
    const usageInput = Number(e.data?.usage?.input);
    if (!(usageInput > 0)) continue;
    const ts = turnStarts.get(e.data?.turn);
    if (!ts || !Number.isInteger(ts.seq) || ts.seq >= e.seq) continue;
    let request;
    try {
      request = assemble(ts.seq);
    } catch {
      continue;
    }
    if (!request) continue;
    const reqTokens = rawRequestTokens(request);
    if (reqTokens < 200) continue;
    samples.push({ seq: e.seq, ratio: usageInput / reqTokens });
  }
  samples.sort((a, b) => a.seq - b.seq);
  const recent = samples.slice(-8).map((s) => s.ratio);
  if (recent.length < 2) return 1;
  return round2(clampNumber(median(recent), 0.5, 2.5));
}

/** 依据 contextWindow 计算可用窗口与阈值（§2.3）。 */
export function tokenBudget(config = {}) {
  // 预算的输出预留应与实际下发的 max_tokens 一致（M1g §6.1）：优先 effective 夹取后的值，
  // 不再优先取 model.maxTokens。
  const model = config?.model ?? {};
  const windowSize = Number.isInteger(model.effectiveContextWindow)
    ? model.effectiveContextWindow
    : Number.isInteger(model.contextWindow)
      ? model.contextWindow
      : 1_000_000;
  const maxOut = Number.isInteger(model.effectiveMaxOutputTokens)
    ? model.effectiveMaxOutputTokens
    : Number.isInteger(model.maxOutputTokens)
      ? model.maxOutputTokens
      : 64_000;
  const reserve = Number.isInteger(config?.compaction?.reserveTokens) ? config.compaction.reserveTokens : 1024;
  const ratio = Number.isFinite(config?.compaction?.thresholdRatio) ? config.compaction.thresholdRatio : 0.7;
  const usable = Math.max(1, windowSize - maxOut - reserve);
  return { usable, threshold: Math.min(usable, Math.floor(usable * ratio)) };
}

// ---------------------------------------------------------------------------
// §3.4 硬信息投影（永不进摘要，每轮从账本装配）
// ---------------------------------------------------------------------------

function isConstraintHint(ev, sessionId) {
  if (ev.type !== 'human.hint') return false;
  if (ev.data?.kind !== 'constraint') return false;
  if (ev.data?.verified === false) return false;
  if (sessionId === undefined || sessionId === null) return true;
  return ev.sessionId === sessionId || ev.data?.persistence === 'workspace';
}

const INTENT_CLOSED = new Set([
  'done',
  'closed',
  'abandoned',
  'resolved',
  'stale',
  'cancelled',
  'refuted',
  'satisfied',
  'exhausted',
]);
const TOOL_ACTIVE = new Set(['active', 'stable', 'enabled', 'trial']);

/** 从账本投影出硬信息：goal、约束、工具/模式、开放 intent、未知动作、boot digest。 */
export function projectHardFacts(events, { sessionId, runId } = {}) {
  const all = Array.isArray(events) ? events : [];
  let goalEvent = null;
  if (sessionId !== undefined && sessionId !== null) {
    goalEvent = all.find((e) => e.type === 'session.started' && e.sessionId === sessionId) ?? null;
  }
  if (!goalEvent && runId !== undefined && runId !== null) {
    goalEvent = all.find((e) => e.type === 'run.started' && e.runId === runId) ?? null;
  }
  if (!goalEvent) {
    const sessions = all.filter((e) => e.type === 'session.started');
    goalEvent = sessions[sessions.length - 1] ?? null;
  }
  if (!goalEvent) {
    const runs = all.filter((e) => e.type === 'run.started');
    goalEvent = runs[runs.length - 1] ?? null;
  }
  const goal = typeof goalEvent?.data?.goal === 'string' ? goalEvent.data.goal : '';
  const goalSeq = Number.isInteger(goalEvent?.seq) ? goalEvent.seq : null;

  const constraints = all
    .filter((e) => isConstraintHint(e, sessionId))
    .map((e) => ({ seq: e.seq, text: String(e.data?.text ?? ''), kind: 'constraint', sessionId: e.sessionId ?? null }));

  // 工具/模式：按事件顺序维护状态机。M1a 的 tool.lifecycle 用 from/to 表达状态，
  // retired/quarantined 不算生效；tool.registry.swapped.entries 是权威快照。
  const toolStates = new Map();
  const modeStates = new Map();
  for (const e of all) {
    if (e.type === 'tool.lifecycle' && typeof e.data?.tool === 'string') {
      const name = e.data.tool;
      const state = String(e.data.to ?? e.data.state ?? e.data.status ?? 'active');
      if (TOOL_ACTIVE.has(state)) {
        toolStates.set(name, { seq: e.seq, version: e.data.version ?? null, state });
      } else {
        toolStates.delete(name);
      }
    } else if (e.type === 'tool.rollback' && typeof e.data?.tool === 'string') {
      const name = e.data.tool;
      if (typeof e.data.toVersion === 'string' && e.data.toVersion) {
        toolStates.set(name, { seq: e.seq, version: e.data.toVersion, state: 'stable' });
      } else {
        toolStates.delete(name);
      }
    } else if (e.type === 'tool.registry.swapped' && isPlainObject(e.data?.entries)) {
      toolStates.clear();
      for (const [name, info] of Object.entries(e.data.entries)) {
        const state = String(info?.state ?? 'active');
        if (TOOL_ACTIVE.has(state)) toolStates.set(name, { seq: e.seq, version: info?.version ?? null, state });
      }
    } else if (e.type === 'tool.enabled' && typeof e.data?.tool === 'string') {
      const name = e.data.tool;
      const state = String(e.data.state ?? e.data.status ?? (e.data.enabled === false ? 'disabled' : 'active'));
      if (TOOL_ACTIVE.has(state)) toolStates.set(name, { seq: e.seq, version: e.data.version ?? null, state });
      else toolStates.delete(name);
    } else if (e.type === 'mode.switched' && typeof e.data?.mode === 'string') {
      modeStates.set(`mode:${e.data.mode}`, { seq: e.seq, version: null, state: 'active' });
    }
  }
  const tools = [
    ...[...toolStates.entries()].map(([name, t]) => ({ seq: t.seq, name, version: t.version, state: t.state })),
    ...[...modeStates.entries()].map(([name, t]) => ({ seq: t.seq, name, version: null, state: t.state })),
  ].sort((a, b) => a.seq - b.seq);

  // 开放 intent：按 intentId 取最后状态，非终态即开放。M1a 的 intent.state 用 `to` 表示新状态，
  // title/expectedObservation 来自对应的 intent.created。
  const openIntents = [];
  const lastIntent = new Map();
  const intentTitles = new Map();
  for (const e of all) {
    const id = e.data?.intentId;
    if (typeof id !== 'string') continue;
    if (e.type === 'intent.created') {
      if (typeof e.data?.title === 'string') intentTitles.set(id, e.data.title);
      lastIntent.set(id, {
        seq: e.seq,
        state: String(e.data?.state ?? 'open'),
        expectedObservation: String(e.data?.expectedObservation ?? ''),
      });
    } else if (e.type === 'intent.state') {
      const prev = lastIntent.get(id);
      lastIntent.set(id, {
        seq: e.seq,
        state: String(e.data?.to ?? e.data?.state ?? prev?.state ?? 'open'),
        expectedObservation: String(e.data?.expectedObservation ?? prev?.expectedObservation ?? ''),
      });
    }
  }
  for (const [intentId, info] of lastIntent) {
    if (!INTENT_CLOSED.has(info.state)) {
      openIntents.push({
        seq: info.seq,
        intentId,
        title: intentTitles.get(intentId) ?? '',
        state: info.state,
        expectedObservation: info.expectedObservation,
      });
    }
  }

  // 未知动作：系统消息与 preserved.unknownActions 共用这一份投影（跨 run，避免续跑漏掉旧 run）。
  // 口径 = 有 registered 无 executed，或 executed.outcome === "unknown"。
  const executedById = new Map();
  for (const e of all) {
    if (e.type === 'action.executed' && !executedById.has(e.data?.actionId)) executedById.set(e.data?.actionId, e);
  }
  const unknownActions = [];
  const seenUnknown = new Set();
  for (const e of all) {
    if (e.type !== 'action.registered') continue;
    const actionId = e.data?.actionId ?? null;
    if (seenUnknown.has(actionId)) continue;
    const ex = executedById.get(actionId) ?? null;
    if (!ex || ex.data?.outcome === 'unknown') {
      seenUnknown.add(actionId);
      unknownActions.push({
        seq: e.seq,
        actionId,
        turn: e.data?.turn ?? ex?.data?.turn ?? null,
        command: String(e.data?.args?.command ?? ''),
        outcome: ex ? 'unknown' : 'no-executed',
      });
    }
  }

  const boot = all.filter((e) => e.type === 'boot.digest');
  const bootDigestSeq = boot.length ? boot[boot.length - 1].seq : null;

  return { goal, goalSeq, constraints, tools, openIntents, unknownActions, bootDigestSeq };
}

// ---------------------------------------------------------------------------
// §5.4 / §6.3 消息投影
// ---------------------------------------------------------------------------

function relBlobPath(sha) {
  const hex = String(sha ?? '').replace(/^sha256:/, '');
  return `.rsi/blobs/${hex.slice(0, 2)}/${hex}.bin`;
}

function metaSha(meta) {
  const s = String(meta?.sha256 ?? '');
  return s.startsWith('sha256:') ? s : `sha256:${s}`;
}

function previewBlock(meta, head, tail) {
  if (!meta) return ['(无)'];
  const lines = [];
  const fullPath = typeof meta.path === 'string' && meta.path !== '' ? meta.path.replace(/\\/g, '/') : relBlobPath(meta.sha256);
  lines.push(`bytes=${meta.bytes} sha256=${metaSha(meta)} blob=${fullPath}`);
  if (meta.bytes === 0) {
    lines.push('(empty)');
    return lines;
  }
  const headText = typeof head === 'string' ? head : '';
  const tailText = typeof tail === 'string' ? tail : '';
  lines.push('head:');
  lines.push(headText);
  const headBytes = Buffer.byteLength(headText, 'utf8');
  const tailBytes = Buffer.byteLength(tailText, 'utf8');
  if (meta.bytes > headBytes + tailBytes) {
    lines.push(`...[truncated ${meta.bytes - headBytes - tailBytes} bytes, full: ${fullPath}]`);
    if (tailText) {
      lines.push('tail:');
      lines.push(tailText);
    }
  }
  return lines;
}

/**
 * §6.3 L4 裁剪版本：只留 actionId/outcome/exitCode/verdict/evidenceIds 与两流各前 N 字符，
 * 但每流的 bytes= / sha256= / blob= 元数据与截断说明必须保留（证据引用与 blob 路径不变）。
 */
function renderTrimmedActionResult(registered, executed, evaluated, n) {
  const actionId = executed?.data?.actionId ?? registered?.data?.actionId ?? '?';
  const obs = executed?.data ?? {};
  const evaluation = evaluated?.data ?? { verdict: 'none' };
  const head = String(obs.preview?.stdoutHead ?? '').slice(0, n);
  const err = String(obs.preview?.stderrHead ?? '').slice(0, n);
  const streamLines = (label, meta, text) => {
    const lines = [`${label}:`];
    if (!meta) {
      lines.push('(无)');
      return lines;
    }
    const fullPath = typeof meta.path === 'string' && meta.path !== '' ? meta.path.replace(/\\/g, '/') : relBlobPath(meta.sha256);
    lines.push(`bytes=${meta.bytes} sha256=${metaSha(meta)} blob=${fullPath}`);
    lines.push(text);
    const shownBytes = Buffer.byteLength(text, 'utf8');
    if ((meta.bytes ?? 0) > shownBytes) {
      lines.push(`...[preview trimmed by compaction：原始 ${meta.bytes} bytes，仅显示前 ${n} 字符，full: ${fullPath}]`);
    }
    return lines;
  };
  return [
    `actionId: ${actionId}`,
    `outcome: ${obs.outcome ?? 'no-executed'}`,
    `exitCode: ${obs.exitCode == null ? 'null' : obs.exitCode}`,
    `verdict: ${evaluation.verdict ?? 'none'}`,
    `evidence: ${(obs.evidenceIds ?? []).join(',') || '（无）'}`,
    ...streamLines('stdout', obs.stdout, head),
    ...streamLines('stderr', obs.stderr, err),
    '…[preview trimmed by compaction]',
  ].join('\n');
}

/**
 * 渲染一条动作结果消息。输入是账本字段（action.registered/executed/evaluated 事件），
 * 不是内存观测，保证实时与重建逐字节一致。
 */
export function renderActionResult(registered, executed, evaluated, { trimPreviewChars = null } = {}) {
  if (Number.isInteger(trimPreviewChars) && trimPreviewChars >= 0) {
    return renderTrimmedActionResult(registered, executed, evaluated, trimPreviewChars);
  }
  const actionId = executed?.data?.actionId ?? registered?.data?.actionId ?? '?';
  const obs = executed?.data ?? {};
  const evaluation = evaluated?.data ?? { verdict: 'none' };
  const lines = [];
  lines.push(`actionId: ${actionId}`);
  lines.push(`outcome: ${obs.outcome}`);
  lines.push(`exitCode: ${obs.exitCode === null || obs.exitCode === undefined ? 'null' : obs.exitCode}`);
  if (obs.signal) lines.push(`signal: ${obs.signal}`);
  lines.push(`durationMs: ${obs.durationMs ?? 0}`);
  if (obs.error) lines.push(`error: ${obs.error}`);
  if (obs.kill) lines.push(`kill: method=${obs.kill.method} pgid=${obs.kill.pgid}`);
  if (obs.preview && obs.preview.invalidUtf8 > 0) {
    lines.push(`invalidUtf8: ${obs.preview.invalidUtf8}（预览里的替换符来自原始非法字节，blob 保留原字节）`);
  }
  lines.push(`verdict: ${evaluation.verdict}`);
  if (evaluation.reason) lines.push(`evaluationReason: ${truncateForPrompt(evaluation.reason, 500)}`);
  if (evaluation.unmatched?.length > 0) lines.push(`unmatched: ${truncateForPrompt(JSON.stringify(evaluation.unmatched), 1200)}`);
  lines.push('stdout:');
  lines.push(...previewBlock(obs.stdout, obs.preview?.stdoutHead, obs.preview?.stdoutTail));
  lines.push('stderr:');
  lines.push(...previewBlock(obs.stderr, obs.preview?.stderrHead, obs.preview?.stderrTail));
  lines.push(ACTION_NOTE);
  return lines.join('\n');
}

function indexRunEvents(runEvents) {
  const registered = new Map();
  const executed = new Map();
  const evaluated = new Map();
  const evidence = new Map();
  for (const e of runEvents) {
    if (e.type === 'action.registered') {
      if (!registered.has(e.data?.actionId)) registered.set(e.data.actionId, e);
    } else if (e.type === 'action.executed') {
      if (!executed.has(e.data?.actionId)) executed.set(e.data.actionId, e);
    } else if (e.type === 'expectation.evaluated') {
      if (!evaluated.has(e.data?.actionId)) evaluated.set(e.data.actionId, e);
    } else if (e.type === 'evidence.recorded') {
      const a = e.data?.actionId;
      if (!evidence.has(a)) evidence.set(a, []);
      evidence.get(a).push(e);
    }
  }
  return { registered, executed, evaluated, evidence };
}

const M1A_SUMMARY_TYPES = new Set([
  'intent.created',
  'intent.state',
  'verification.plan',
  'verification.run',
  'verification.verdict',
  'change.proposed',
  'change.adopted',
  'change.rejected',
  'tool.lifecycle',
  'tool.rollback',
  'tool.invoked',
  'tool.registry.swapped',
  'tool.load.failed',
  'submission.rejected',
  'claim.recorded',
  'experience.recorded',
  'human.veto',
  'human.command',
]);

function m1aSummaryType(e) {
  if (e.type === 'evidence.recorded' && (e.data?.kind === 'file' || e.data?.kind === 'verification')) return true;
  return M1A_SUMMARY_TYPES.has(e.type);
}

function m1aSummaryLine(e) {
  const d = e.data ?? {};
  switch (e.type) {
    case 'submission.rejected':
      return `submission.rejected request=${d.requestId ?? 'null'} kind=${d.kind} reason=${d.reason}`;
    case 'tool.invoked':
      return `tool.invoked ${d.tool}@${d.version} outcome=${d.outcome} exit=${d.exitCode ?? 'null'} verdict=${d.actionVerdict} revision=${d.registryRevision ?? '?'}`;
    case 'tool.lifecycle':
      return `tool.lifecycle ${d.tool}@${d.version} ${d.from}→${d.to} reason=${d.reason}${d.health ? ` health=${d.health}` : ''}`;
    case 'tool.rollback':
      return `tool.rollback ${d.tool} ${d.fromVersion ?? '（无）'}→${d.toVersion ?? '（无）'} reason=${d.reason}`;
    case 'tool.registry.swapped':
      return `tool.registry.swapped revision=${d.registryRevision} reason=${d.reason} entries=${Object.keys(d.entries ?? {}).join(',') || '（空）'}`;
    case 'tool.load.failed':
      return `tool.load.failed ${d.tool}@${d.version} phase=${d.phase} reason=${d.reason} quarantined=${d.quarantined}`;
    case 'intent.created':
      return `intent.created ${d.intentId} trigger=${d.trigger?.type} title=${truncateForPrompt(d.title ?? '', 120)}`;
    case 'intent.state':
      return `intent.state ${d.intentId} ${d.from}→${d.to} reason=${d.reason}`;
    case 'verification.plan':
      return `verification.plan ${d.verificationId} change=${d.changeId} mode=${d.mode} suite=${d.oracle?.suiteId ?? '（无）'}`;
    case 'verification.run':
      return `verification.run ${d.verificationId} valid=${d.aggregate?.valid} passed=${d.candidateResult?.passed ?? 'null'}/${d.candidateResult?.total ?? 'null'} reason=${d.aggregate?.reason ?? 'null'}`;
    case 'verification.verdict':
      return `verification.verdict ${d.verificationId} verdict=${d.verdict}${d.reason ? ` reason=${d.reason}` : ''}`;
    case 'change.proposed':
      return `change.proposed ${d.changeId} ${d.target?.name}@${d.target?.version} verification=${d.verificationId}`;
    case 'change.adopted':
      return `change.adopted ${d.changeId} ${d.tool}@${d.version} stage=${d.stage} oracleMet=${d.oracleMet}`;
    case 'change.rejected':
      return `change.rejected ${d.changeId} ${d.tool}@${d.version} reason=${d.reason}`;
    case 'claim.recorded':
      return `claim.recorded ${d.claimId} | ${truncateForPrompt(d.text ?? '', 120)}`;
    case 'experience.recorded':
      return `experience.recorded ${d.experienceId} kind=${d.kind} inject=${d.inject}`;
    case 'human.veto':
      return `human.veto ${d.commandId} target=${JSON.stringify(d.target)} reason=${truncateForPrompt(d.reason ?? '', 100)}`;
    case 'human.command':
      return `human.command ${d.commandId} kind=${d.kind}`;
    case 'evidence.recorded':
      return `evidence.recorded ${d.evidenceId} kind=${d.kind} sha=${String(d.sha256 ?? '').slice(0, 23)}${d.sourcePath ? ` source=${truncateForPrompt(d.sourcePath, 80)}` : ''}`;
    default:
      return e.type;
  }
}

/**
 * 账本事件 → 对话单元。单元带 fromSeq/toSeq，供压缩按 seq 过滤。
 * 只产生 assistant / tool 两类；turn.started、evidence、budget 等不产生独立消息。
 */
function readImageContentBlock(imageMeta, workspace, maxBytes = null) {
  if (!imageMeta || typeof imageMeta !== 'object' || !workspace) return null;
  const hex = String(imageMeta.resizedSha256 || imageMeta.sha256 || '').replace(/^sha256:/, '');
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  const file = path.join(path.resolve(workspace), '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`);
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 64 * 1024 * 1024) return null;
    if (Number.isFinite(maxBytes) && maxBytes > 0 && st.size > maxBytes) return null;
    const buf = fs.readFileSync(file);
    // 读侧校验内容寻址：blob 被裁剪/替换时不得冒充原图进入模型上下文。
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual !== hex) return null;
    return {
      type: 'image',
      mimeType: imageMeta.mimeType,
      dataBase64: buf.toString('base64'),
      width: imageMeta.width,
      height: imageMeta.height,
      bytes: buf.length,
    };
  } catch {
    return null;
  }
}

export function buildRunUnits(runEvents, { trimPreviewChars = null, workspace = null, vision = false, maxImageBytes = null } = {}) {
  const events = [...(runEvents ?? [])].sort((a, b) => a.seq - b.seq);
  const idx = indexRunEvents(events);
  const stopSeqs = events.filter((e) => e.type === 'action.registered' || e.type === 'model.response' || e.type === 'run.ended').map((e) => e.seq);
  const units = [];
  const seenExecuted = new Set();
  for (const e of events) {
    if (e.type === 'model.response') {
      const calls = Array.isArray(e.data?.toolCalls) ? e.data.toolCalls : [];
      const message = {
        role: 'assistant',
        content: typeof e.data?.text === 'string' ? e.data.text : '',
        ...(calls.length > 0
          ? {
              toolCalls: calls.map((c) => ({
                callId: c.callId,
                name: c.name,
                arguments: isPlainObject(c.arguments) ? c.arguments : {},
              })),
            }
          : {}),
      };
      units.push({ kind: 'assistant', fromSeq: e.seq, toSeq: e.seq, message });
    } else if (e.type === 'action.rejected') {
      units.push({
        kind: 'tool',
        fromSeq: e.seq,
        toSeq: e.seq,
        message: {
          role: 'tool',
          toolCallId: typeof e.data?.callId === 'string' ? e.data.callId : '',
          name: 'unknown',
          content: `动作被拒绝（未执行）：${e.data?.reason ?? ''}`,
        },
      });
    } else if (e.type === 'action.executed') {
      const actionId = e.data?.actionId;
      if (seenExecuted.has(actionId)) continue;
      seenExecuted.add(actionId);
      const reg = idx.registered.get(actionId) ?? null;
      const ev = idx.evaluated.get(actionId) ?? null;
      let content = renderActionResult(reg, e, ev, { trimPreviewChars });
      // M1e read_image：文本元数据始终保留；仅当模型视觉可用且 blob 可读时追加 image 块。
      let imageBlock = null;
      if (e.data?.tool === 'read_image') {
        const im = e.data?.image;
        if (im && typeof im === 'object') {
          const metaLines = [
            `image: path=${im.path} format=${im.format} originalFormat=${im.originalFormat} mimeType=${im.mimeType}`,
            `image: width=${im.width} height=${im.height} originalWidth=${im.originalWidth} originalHeight=${im.originalHeight} frames=${im.frames}`,
            `image: originalBytes=${im.originalBytes} returnedBytes=${im.returnedBytes} sha256=sha256:${im.sha256} resizedSha256=sha256:${im.resizedSha256}`,
          ];
          if (e.data.errorKind) metaLines.push(`image: errorKind=${e.data.errorKind}`);
          content = `${content}\n${metaLines.join('\n')}`;
          if (ev?.data?.verdict === 'unjudged') {
            const textOnlyNote = !vision
              ? '\n图像未附加：当前模型未声明视觉能力（仅文本元数据）'
              : '\n图像未附加：blob 缺失或损坏（仅文本元数据）';
            if (!vision) content += textOnlyNote;
            else {
              imageBlock = readImageContentBlock(im, workspace, maxImageBytes);
              if (!imageBlock) content += textOnlyNote;
            }
          }
        }
      }
      // 本动作结束后的边界事件（M1a）追加到该动作的 tool 消息摘要；M0 无此类事件时逐字节不变。
      const startSeq = ev?.seq ?? e.seq;
      const stopSeq = stopSeqs.find((s) => s > startSeq) ?? Number.POSITIVE_INFINITY;
      const boundaryEvents = events.filter((x) => x.seq > startSeq && x.seq < stopSeq && m1aSummaryType(x));
      let toSeq = e.seq;
      if (boundaryEvents.length > 0) {
        const lines = boundaryEvents.slice(-20).map((x) => `- ${m1aSummaryLine(x)}`);
        content = `${content}\n\n[内核 M1a 边界摘要｜完整链用 rsi audit <id>]\n${lines.join('\n')}`;
        toSeq = boundaryEvents[boundaryEvents.length - 1].seq;
      }
      units.push({
        kind: 'tool',
        fromSeq: reg?.seq ?? e.seq,
        toSeq,
        message: {
          role: 'tool',
          toolCallId: typeof reg?.data?.callId === 'string' && reg.data.callId ? reg.data.callId : typeof e.data?.callId === 'string' ? e.data.callId : '',
          name: typeof reg?.data?.tool === 'string' && reg.data.tool ? reg.data.tool : 'bash',
          content: imageBlock ? [{ type: 'text', text: content }, imageBlock] : content,
        },
      });
    }
  }
  return units;
}

function summaryHeader(compaction) {
  const d = compaction?.data ?? compaction ?? {};
  return `【内核上下文摘要｜覆盖 seq ${d.coveredFromSeq}–${d.coveredToSeq}｜firstKeptSeq=${d.firstKeptSeq}｜原文保存在账本｜摘要不是证据】`;
}

/** §7.2：摘要并入唯一一条 user 任务消息，不单独成 assistant 消息。 */
export function renderMessages({ taskText = TASK_TEXT, units = [], compaction = null } = {}) {
  const first = { role: 'user', content: taskText };
  if (compaction && typeof compaction.data?.summary === 'string' && compaction.data.summary !== '') {
    first.content = `${taskText}\n\n${summaryHeader(compaction)}\n${compaction.data.summary}`;
  }
  return [first, ...(Array.isArray(units) ? units.map((u) => u.message) : [])];
}

// ---------------------------------------------------------------------------
// §5.5 压缩链校验
// ---------------------------------------------------------------------------

/** 压缩链深度上限（契约 §2.5：maxPerRun + maxDeterministicPerRun 合计 ≤ 8）。 */
export const MAX_COMPACTION_CHAIN_DEPTH = 8;

/**
 * 校验本 run 的 context.compacted 链：字段完整、summarySha256 正确、切点合法、
 * coveredFromSeq 连续、firstKeptId 对应真实事件、chainDepth 连续且 ≤ 8。
 * 返回 {valid, diagnostics}；非法事件及其后的链一律不应用。
 */
export function validateCompactionChain(runEvents) {
  const events = [...(runEvents ?? [])].sort((a, b) => a.seq - b.seq);
  const compactions = events.filter((e) => e.type === 'context.compacted');
  const runStart = events.find((e) => e.type === 'run.started') ?? null;
  const runStartSeq = Number.isInteger(runStart?.seq) ? runStart.seq : 0;
  const endedSeqs = new Set(events.filter((e) => e.type === 'run.ended').map((e) => e.seq));
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const diagnostics = [];
  const valid = [];
  let prev = null;
  for (const c of compactions) {
    const d = c.data ?? {};
    const problem = (msg) => diagnostics.push(`context.compacted seq=${c.seq} 被丢弃：${msg}`);
    if (!Number.isInteger(d.firstKeptSeq) || !Number.isInteger(d.coveredFromSeq) || !Number.isInteger(d.coveredToSeq)) {
      problem('coveredFromSeq/coveredToSeq/firstKeptSeq 必须是整数');
      break;
    }
    if (typeof d.summary !== 'string' || d.summary === '') {
      problem('summary 不是非空字符串');
      break;
    }
    if (d.summarySha256 !== summarySha256(d.summary)) {
      problem('summarySha256 与 summary 重算结果不一致（摘要被篡改或缺失哈希）');
      break;
    }
    if (prev !== null) {
      if (d.previousCompactionSeq !== prev.seq) {
        problem(`previousCompactionSeq=${JSON.stringify(d.previousCompactionSeq)} 与上一条 seq=${prev.seq} 不连续`);
        break;
      }
      if (d.previousCompactionId !== undefined && d.previousCompactionId !== prev.id) {
        problem(`previousCompactionId=${JSON.stringify(d.previousCompactionId)} 与上一条 id=${prev.id} 不连续`);
        break;
      }
      if (d.chainDepth !== (prev.data?.chainDepth ?? 0) + 1) {
        problem(`chainDepth=${JSON.stringify(d.chainDepth)} 不连续`);
        break;
      }
      if (d.coveredFromSeq !== prev.data.firstKeptSeq) {
        problem(`coveredFromSeq=${d.coveredFromSeq} 未紧接上一条 firstKeptSeq=${prev.data.firstKeptSeq}`);
        break;
      }
    } else {
      if (d.chainDepth !== undefined && d.chainDepth !== 1) {
        problem(`首条压缩的 chainDepth 必须为 1（实际 ${JSON.stringify(d.chainDepth)}）`);
        break;
      }
      if (d.previousCompactionSeq !== null && d.previousCompactionSeq !== undefined) {
        problem('首条压缩的 previousCompactionSeq 必须为 null');
        break;
      }
      if (d.previousCompactionId !== null && d.previousCompactionId !== undefined) {
        problem('首条压缩的 previousCompactionId 必须为 null');
        break;
      }
      if (d.coveredFromSeq !== runStartSeq) {
        problem(`首条压缩的 coveredFromSeq=${d.coveredFromSeq} 必须等于 run.started seq=${runStartSeq}`);
        break;
      }
    }
    if (!Number.isInteger(d.chainDepth) || d.chainDepth < 1 || d.chainDepth > MAX_COMPACTION_CHAIN_DEPTH) {
      problem(`chainDepth=${JSON.stringify(d.chainDepth)} 超出 1..${MAX_COMPACTION_CHAIN_DEPTH}`);
      break;
    }
    const keptEvent = bySeq.get(d.firstKeptSeq) ?? null;
    if (!keptEvent) {
      problem(`firstKeptSeq=${d.firstKeptSeq} 不是本 run 的真实事件`);
      break;
    }
    if (d.firstKeptId !== keptEvent.id) {
      problem(`firstKeptId=${JSON.stringify(d.firstKeptId)} 与 seq=${d.firstKeptSeq} 的事件 id=${keptEvent.id} 不一致`);
      break;
    }
    if (d.coveredFromSeq < runStartSeq) {
      problem(`coveredFromSeq=${d.coveredFromSeq} 早于 run.started seq=${runStartSeq}`);
      break;
    }
    if (d.coveredFromSeq > d.coveredToSeq) {
      problem(`coveredFromSeq=${d.coveredFromSeq} 大于 coveredToSeq=${d.coveredToSeq}`);
      break;
    }
    if (d.firstKeptSeq <= d.coveredToSeq) {
      problem(`firstKeptSeq=${d.firstKeptSeq} 未大于 coveredToSeq=${d.coveredToSeq}`);
      break;
    }
    if (keptEvent.type === 'context.compacted' && d.keepRecentActions !== 0) {
      problem('firstKeptSeq 指向压缩事件本身，但 keepRecentActions 不是 0');
      break;
    }
    let hasEnded = false;
    for (const s of endedSeqs) if (s >= d.coveredFromSeq && s <= d.coveredToSeq) hasEnded = true;
    if (hasEnded) {
      problem('覆盖区间包含 run.ended');
      break;
    }
    if (prev !== null && d.firstKeptSeq <= prev.data.firstKeptSeq) {
      problem(`firstKeptSeq=${d.firstKeptSeq} 未超过上一条 firstKeptSeq=${prev.data.firstKeptSeq}`);
      break;
    }
    valid.push(c);
    prev = c;
  }
  return { valid, diagnostics };
}

/** 计算本 run 的最新有效压缩（供状态/审计）。 */
export function compactionSummary(events, { runId } = {}) {
  const all = (events ?? []).filter((e) => e.type === 'context.compacted');
  const scoped = runId === undefined || runId === null ? all : all.filter((e) => e.runId === runId);
  const last = scoped.length ? scoped[scoped.length - 1] : null;
  return {
    count: scoped.length,
    modelCount: scoped.filter((e) => e.data?.method === 'model').length,
    deterministicCount: scoped.filter((e) => e.data?.method === 'deterministic').length,
    last,
  };
}

// ---------------------------------------------------------------------------
// §5.4 从账本重建消息序列
// ---------------------------------------------------------------------------

/**
 * 纯函数：同一账本 + 同一配置 → 同一消息序列。
 * 返回 {messages, units, compactions, diagnostics, summary, hardFacts}。
 */
export function assembleRun(events, opts = {}) {
  const { runId, sessionId, config } = opts;
  const runEvents = (events ?? []).filter((e) => e.runId === runId).sort((a, b) => a.seq - b.seq);
  const { valid, diagnostics } = validateCompactionChain(runEvents);
  const latest = valid.length ? valid[valid.length - 1] : null;
  const trimPreviewChars = Number.isInteger(latest?.data?.trimPreviewChars) ? latest.data.trimPreviewChars : null;
  const imageOpts = { workspace: opts?.workspace ?? opts?.ws ?? null, vision: opts?.vision ?? config?.model?.vision === true, maxImageBytes: config?.image?.maxOutputBytes ?? null };
  let units = buildRunUnits(runEvents, { trimPreviewChars, ...imageOpts });
  // 逐条应用（旧→新）：过滤掉被覆盖的单元；摘要文本只在任务消息里保留最新一条。
  for (const c of valid) {
    units = units.filter((u) => u.fromSeq >= c.data.firstKeptSeq);
  }
  // 配对检查：tool.toolCallId 必须在某个 assistant.toolCalls 里出现，否则退回未压缩版本。
  const callIds = new Set();
  for (const u of units) {
    if (u.kind === 'assistant' && Array.isArray(u.message.toolCalls)) {
      for (const tc of u.message.toolCalls) if (typeof tc.callId === 'string') callIds.add(tc.callId);
    }
  }
  let paired = true;
  for (const u of units) {
    if (u.kind === 'tool' && !callIds.has(u.message.toolCallId)) paired = false;
  }
  if (!paired) {
    diagnostics.push('压缩后 tool 消息与 assistant.toolCalls 无法配对，退回未压缩序列');
    units = buildRunUnits(runEvents, { trimPreviewChars: null, ...imageOpts });
  }
  const applied = paired ? latest : null;
  const messages = renderMessages({ taskText: TASK_TEXT, units, compaction: applied });
  // M1d：模式切换在下一请求的消息流尾部追加一条由账本派生的提示（不写事件/不进证据，压缩后可按账本重建）。
  const modeSwitches = runEvents.filter((e) => e.type === 'mode.switched');
  if (modeSwitches.length > 0) {
    const last = modeSwitches[modeSwitches.length - 1];
    const d = last.data ?? {};
    const prev = Array.isArray(d.previousModes) ? d.previousModes.join(',') || '-' : '-';
    const now = Array.isArray(d.modes) ? d.modes.join(',') || '-' : '-';
    const trigger = d.trigger ?? 'unknown';
    messages.push({
      role: 'user',
      content: `[mode-change] seq=${last.seq} trigger=${trigger} previousModes=${prev} -> modes=${now} (由账本派生；通知模型按新 activeModes 重新规划，不是人类消息，也不进证据)`,
    });
  }
  const hardFacts = projectHardFacts(events ?? [], { sessionId, runId });
  void config;
  return { messages, units, compactions: valid, diagnostics, summary: applied ? applied.data.summary : null, hardFacts, trimPreviewChars: applied?.data?.trimPreviewChars ?? null };
}

/** §5.4 对外主函数：只返回消息数组。 */
export function assembleRunMessages(events, opts = {}) {
  return assembleRun(events, opts).messages;
}

// ---------------------------------------------------------------------------
// §3 压缩内容选择
// ---------------------------------------------------------------------------

function runStartSeqOf(runEvents) {
  const runStart = runEvents.find((e) => e.type === 'run.started');
  return Number.isInteger(runStart?.seq) ? runStart.seq : 0;
}

function actionRecords(runEvents) {
  const idx = indexRunEvents(runEvents);
  const records = [];
  for (const e of runEvents) {
    if (e.type !== 'action.registered') continue;
    const actionId = e.data?.actionId;
    const ex = idx.executed.get(actionId) ?? null;
    if (!ex) continue;
    records.push({
      actionId,
      turn: Number.isInteger(e.data?.turn) ? e.data.turn : ex.data?.turn ?? null,
      seq: e.seq,
      executedSeq: ex.seq,
      registered: e,
      executed: ex,
      evaluated: idx.evaluated.get(actionId) ?? null,
    });
  }
  return records.sort((a, b) => a.seq - b.seq);
}

/**
 * §2.4 / §5.3 压缩计划：算切点、覆盖区间与本次保留动作数。
 * level 1/2=模型摘要（保留 keepRecentActions/2），3=确定性摘要（保留 1），4=确定性摘要（保留 0）。
 */
export function planCompaction({ events, runId, config, effective, level = 1, force = false, ledgerPrefix = null } = {}) {
  const comp = config?.compaction ?? {};
  if (comp.enabled === false) return null;
  const { usable, threshold } = tokenBudget(config);
  if (!force && !(effective >= threshold)) return null;
  const runEvents = (events ?? []).filter((e) => e.runId === runId).sort((a, b) => a.seq - b.seq);
  if (runEvents.length === 0) return { needed: false, reason: 'empty-run', level: 0 };
  const configuredKeep = Number.isInteger(comp.keepRecentActions) ? comp.keepRecentActions : 6;
  const keep = level === 2 ? 2 : level === 3 ? 1 : level === 4 ? 0 : configuredKeep;
  const prefixMin = Number.isInteger(comp.minPrefixActions) ? comp.minPrefixActions : 1;
  const actions = actionRecords(runEvents);
  if (actions.length < keep + prefixMin) {
    return { needed: false, reason: 'prefix-too-short', level: 0, usable, threshold, actions: actions.length };
  }
  const previous = validateCompactionChain(runEvents).valid.at(-1) ?? null;
  const coveredFromSeq = previous ? previous.data.firstKeptSeq : runStartSeqOf(runEvents);
  let firstKeptSeq;
  let firstKeptId;
  let firstKeptAction = null;
  if (keep > 0) {
    firstKeptAction = actions[actions.length - keep];
    const turn = firstKeptAction.turn;
    const boundary = runEvents.find(
      (e) => e.type === 'model.response' && e.data?.turn === turn && e.seq <= firstKeptAction.seq,
    );
    if (!boundary) return { needed: false, reason: 'no-turn-boundary', level: 0, usable, threshold };
    firstKeptSeq = boundary.seq;
    firstKeptId = boundary.id;
  } else {
    // L4（keep=0）：没有保留的旧单元，边界就是本压缩事件自身（seq=last.seq+1）。
    // firstKeptSeq 指向一个真实事件、firstKeptId 是该事件 id；投影只会保留它之后的事件。
    const last = runEvents[runEvents.length - 1];
    firstKeptSeq = last.seq + 1;
    let prefix = typeof ledgerPrefix === 'string' ? ledgerPrefix : null;
    if (!prefix) {
      const m = /^evt-([0-9a-f]{8})-\d{8}$/.exec(String(last.id ?? ''));
      if (m) prefix = m[1];
    }
    firstKeptId = prefix && /^[0-9a-f]{8}$/.test(prefix) ? eventIdFor(prefix, firstKeptSeq) : null;
  }
  const coveredToSeq = firstKeptSeq - 1;
  if (previous && firstKeptSeq <= previous.data.firstKeptSeq) {
    return { needed: false, reason: 'no-new-actions', level: 0, usable, threshold };
  }
  if (coveredFromSeq > coveredToSeq) return { needed: false, reason: 'no-new-actions', level: 0, usable, threshold };
  const endedInRange = runEvents.some((e) => e.type === 'run.ended' && e.seq >= coveredFromSeq && e.seq <= coveredToSeq);
  if (endedInRange) return { needed: false, reason: 'covers-run-ended', level: 0, usable, threshold };
  return {
    needed: true,
    level,
    keepRecentActions: keep,
    firstKeptSeq,
    firstKeptId,
    firstKeptAction,
    coveredFromSeq,
    coveredToSeq,
    usable,
    threshold,
    trimPreviewChars: level === 4 ? comp.trimPreviewChars ?? 512 : null,
  };
}

/** 动作列表（供摘要输入/确定性摘要共用）：只取覆盖区间内已执行动作。 */
function actionsInRange(runEvents, fromSeq, toSeq) {
  const idx = indexRunEvents(runEvents);
  const out = [];
  for (const e of runEvents) {
    if (e.type !== 'action.registered' || e.seq < fromSeq || e.seq > toSeq) continue;
    const actionId = e.data?.actionId;
    const ex = idx.executed.get(actionId);
    if (!ex) continue;
    out.push({
      actionId,
      turn: e.data?.turn ?? null,
      command: String(e.data?.args?.command ?? ''),
      expectStatement: String(e.data?.args?.expect?.statement ?? ''),
      cwd: String(e.data?.cwd ?? ''),
      registered: e,
      executed: ex,
      evaluated: idx.evaluated.get(actionId) ?? null,
      evidence: (idx.evidence.get(actionId) ?? []).map((x) => x.data?.evidenceId).filter((x) => typeof x === 'string'),
    });
  }
  return out;
}

/** §3.1 摘要输入：事件块，逐动作有上限，总量按 seq 从旧到新截断。 */
export function buildDigest({ events, fromSeq, toSeq, config, hardFacts } = {}) {
  const comp = config?.compaction ?? {};
  const perAction = Number.isInteger(comp.digestPerActionChars) ? comp.digestPerActionChars : 600;
  const runEvents = [...(events ?? [])].sort((a, b) => a.seq - b.seq);
  const slice = runEvents.filter((e) => e.seq >= fromSeq && e.seq <= toSeq);
  const intentTitles = new Map();
  for (const e of runEvents) {
    if (e.type === 'intent.created' && typeof e.data?.intentId === 'string' && typeof e.data?.title === 'string') {
      intentTitles.set(e.data.intentId, e.data.title);
    }
  }
  const blocks = [];
  const idx = indexRunEvents(slice);
  for (const e of slice) {
    if (e.type === 'model.response') {
      const callLines = (Array.isArray(e.data?.toolCalls) ? e.data.toolCalls : []).map(
        (c) => `- 工具调用 ${c.callId ?? '?'} ${c.name ?? '?'} 命令前120：${oneLine(c.arguments?.command, 120)}`,
      );
      blocks.push({
        seq: e.seq,
        text: `### turn=${e.data?.turn ?? '?'} 模型自述（前200字符，未核验）：${oneLine(e.data?.text, 200)}${callLines.length ? `\n${callLines.join('\n')}` : ''}`,
      });
    } else if (e.type === 'action.executed') {
      const reg = idx.registered.get(e.data?.actionId) ?? null;
      const ev = idx.evaluated.get(e.data?.actionId) ?? null;
      const d = e.data;
      const lines = [
        `- 动作 ${d?.actionId ?? '?'} | turn=${reg?.data?.turn ?? '?'} | cwd=${oneLine(reg?.data?.cwd, 120)}`,
        `  命令：${oneLine(reg?.data?.args?.command, 200)}`,
        `  结果：outcome=${d?.outcome} exit=${d?.exitCode ?? 'null'} signal=${d?.signal ?? 'null'} durationMs=${d?.durationMs ?? 'null'}`,
        `  证据：${asArray(d?.evidenceIds).join(',') || '（无）'} | stdout=${metaSha(d?.stdout)} bytes=${d?.stdout?.bytes ?? 0} | stderr=${metaSha(d?.stderr)} bytes=${d?.stderr?.bytes ?? 0}`,
        `  预览前300：${oneLine(d?.preview?.stdoutHead, 300)}`,
        `  判定：${ev?.data?.verdict ?? 'none'}${ev?.data?.reason ? `（${oneLine(ev.data.reason, 120)}）` : ''}`,
      ];
      blocks.push({ seq: e.seq, text: truncateForPrompt(lines.join('\n'), perAction) });
    } else if (e.type === 'action.registered') {
      if (!idx.executed.has(e.data?.actionId)) {
        blocks.push({
          seq: e.seq,
          text: truncateForPrompt(
            `- 动作 ${e.data?.actionId ?? '?'} 已登记但结果未知 | turn=${e.data?.turn ?? '?'} | cwd=${oneLine(e.data?.cwd, 120)} | 命令：${oneLine(e.data?.args?.command, 200)}`,
            perAction,
          ),
        });
      }
    } else if (e.type === 'action.rejected' || e.type === 'action.skipped') {
      blocks.push({ seq: e.seq, text: `- ${e.type === 'action.rejected' ? '被拒绝' : '未执行'} ${e.data?.callId ?? '?'}：${oneLine(e.data?.reason, 200)}` });
    } else if (e.type === 'expectation.evaluated') {
      const matched = asArray(e.data?.matched).map((m) => `${m?.type}:${oneLine(m?.value ?? m?.pattern, 120)}`).join('；');
      const unmatched = asArray(e.data?.unmatched).map((m) => `${m?.type}:${oneLine(m?.value ?? m?.pattern, 120)}`).join('；');
      blocks.push({
        seq: e.seq,
        text: `- 判定 ${e.data?.actionId ?? '?'}: ${e.data?.verdict ?? '?'}${unmatched ? ` | 未满足：${unmatched}` : ''}${matched ? ` | 满足：${matched}` : ''}${e.data?.reason ? ` | reason=${oneLine(e.data.reason, 120)}` : ''}`,
      });
    } else if (e.type === 'claim.recorded') {
      // M1a：cites 是 {actions:[...], evidence:[...]}；旧形状/手写事件可能是数组。两者都接受。
      const cites = e.data?.cites;
      let citesText = '';
      if (Array.isArray(cites)) citesText = cites.map((x) => String(x)).join(',');
      else if (isPlainObject(cites)) {
        const parts = [];
        if (Array.isArray(cites.actions) && cites.actions.length) parts.push(`actions=${cites.actions.join(',')}`);
        if (Array.isArray(cites.evidence) && cites.evidence.length) parts.push(`evidence=${cites.evidence.join(',')}`);
        citesText = parts.join(';');
      }
      blocks.push({
        seq: e.seq,
        text: `- claim ${e.data?.claimId ?? '?'}：${oneLine(e.data?.text, 200)} | cites=${citesText || '（无）'}`,
      });
    } else if (e.type === 'intent.created' || e.type === 'intent.state') {
      const title = intentTitles.get(e.data?.intentId) ?? e.data?.title ?? '';
      const state = e.type === 'intent.state' ? e.data?.to ?? e.data?.state ?? 'open' : e.data?.state ?? 'open';
      blocks.push({
        seq: e.seq,
        text: `- intent ${e.data?.intentId ?? '?'}：${oneLine(title, 120)} | state=${state} | 预期：${oneLine(e.data?.expectedObservation, 120)}`,
      });
    } else if (String(e.type).startsWith('change.') || String(e.type).startsWith('verification.')) {
      blocks.push({ seq: e.seq, text: `- ${e.type} ${e.data?.id ?? e.data?.changeId ?? '?'} verdict=${e.data?.verdict ?? '?'}` });
    }
  }
  const maxChars = (Number.isInteger(comp.maxSummaryInputTokens) ? comp.maxSummaryInputTokens : 6000) * 3;
  let truncated = false;
  while (blocks.length > 0 && blocks.map((b) => b.text).join('\n').length > maxChars) {
    blocks.shift();
    truncated = true;
  }
  const body = blocks.map((b) => b.text).join('\n');
  const goalPrefix = hardFacts?.goal ? `目标：${oneLine(hardFacts.goal, 400)}\n` : '';
  const marker = truncated ? `\n…[摘要输入已截断：共 ${slice.length} 个事件，覆盖 seq ${fromSeq}–${toSeq}]` : '';
  return `${goalPrefix}${body || '（无可用事件）'}${marker}`;
}

/**
 * §6.1 确定性兜底摘要。不调模型、不读时钟、不引入随机。
 * previousSummary 作为固定段落保留（链式压缩不丢历史）；超长时先省略最旧动作块，再动摘要文本。
 */
export function deterministicDigest({ events, fromSeq, toSeq, config, hardFacts, previousSummary = '' } = {}) {
  const comp = config?.compaction ?? {};
  const perAction = Number.isInteger(comp.digestPerActionChars) ? comp.digestPerActionChars : 600;
  const maxChars = Number.isInteger(comp.maxSummaryChars) ? comp.maxSummaryChars : 8000;
  const runEvents = [...(events ?? [])].sort((a, b) => a.seq - b.seq);
  const actions = actionsInRange(runEvents, fromSeq, toSeq);
  const constraintLines = (hardFacts?.constraints ?? []).length
    ? hardFacts.constraints.map((c) => `  - ${c.text}`)
    : ['  - （无）'];
  const openIntentLines = (hardFacts?.openIntents ?? []).length
    ? hardFacts.openIntents.map((i) => `- ${i.intentId}: ${i.state}`)
    : ['- （无）'];
  const header = [
    '## 上下文摘要（确定性裁剪，非模型生成）',
    `- 覆盖：seq ${fromSeq}–${toSeq}（原文在账本，可用 \`rsi status\` / 读 \`.rsi/ledger/events-000001.jsonl\` 查看）`,
    `- 目标：${oneLine(hardFacts?.goal ?? '', 800) || '未知'}`,
    '- 约束：',
    ...constraintLines,
  ];
  if (typeof previousSummary === 'string' && previousSummary.trim() !== '') {
    header.push('- 上一次摘要（保留，不得丢弃）：', previousSummary);
  }
  const actionLines = [];
  const failures = [];
  for (const a of actions) {
    const d = a.executed?.data ?? {};
    const ev = a.evaluated?.data ?? {};
    const line = truncateForPrompt(
      `  - ${a.actionId} | turn=${a.turn ?? '?'} | cwd=${oneLine(a.cwd, 120)} | cmd=\`${oneLine(a.command, 160)}\` | outcome=${d.outcome} exit=${d.exitCode ?? 'null'} durationMs=${d.durationMs ?? 'null'} | verdict=${ev.verdict ?? 'none'} | evidence=${a.evidence.join(',') || '（无）'} | stdout: ${oneLine(d.preview?.stdoutHead, 200)} | stderr: ${oneLine(d.preview?.stderrHead, 120)}`,
      perAction,
    );
    actionLines.push(line);
    if (d.outcome === 'unknown' || d.outcome === 'timeout' || ev.verdict === 'violated' || ev.verdict === 'unjudged') {
      failures.push(`  - ${a.actionId} | outcome=${d.outcome} | verdict=${ev.verdict ?? 'none'}${d.reason ? ` | reason=${oneLine(d.reason, 120)}` : ''}${ev.reason ? ` | evalReason=${oneLine(ev.reason, 120)}` : ''}`);
    }
  }
  const unknown = (hardFacts?.unknownActions ?? []).filter((u) => u.seq >= fromSeq && u.seq <= toSeq);
  for (const u of unknown) failures.push(`  - ${u.actionId} | outcome=unknown（无 action.executed） | 命令=${oneLine(u.command, 120)}`);
  const out = [
    ...header,
    `- 已完成动作（旧→新，共 ${actions.length} 个）：`,
    ...(actionLines.length ? actionLines : ['  - （无）']),
    '- 失败/未决：',
    ...(failures.length ? failures : ['  - （无）']),
    '- 开放 intent：',
    ...openIntentLines,
    '- 备注：本摘要由内核按账本事件生成，不是证据；细节以原始事件与 blob 为准。',
  ].join('\n');
  if (out.length <= maxChars) return out;
  // 超长：从最旧动作块开始省略。
  let omitted = 0;
  let lines = actionLines.slice();
  let rendered = '';
  for (;;) {
    const body = [
      ...header,
      `- 已完成动作（旧→新，共 ${actions.length} 个${omitted ? `，已省略 ${omitted} 个较早动作` : ''}）：`,
      ...(lines.length ? lines : ['  - （无）']),
      '- 失败/未决：',
      ...(failures.length ? failures : ['  - （无）']),
      '- 开放 intent：',
      ...openIntentLines,
      '- 备注：本摘要由内核按账本事件生成，不是证据；细节以原始事件与 blob 为准。',
    ].join('\n');
    if (body.length <= maxChars || lines.length === 0) {
      rendered = body;
      break;
    }
    lines.shift();
    omitted += 1;
  }
  if (rendered.length > maxChars) rendered = `${rendered.slice(0, Math.max(0, maxChars - 24))}…[摘要已截断]`;
  return rendered;
}

/**
 * 把一个字符串按 token 估算裁剪到 <= maxTokens（按字符边界，不切 UTF-8 代理对之外的语义保证由调用方负责）。
 * 只用于摘要 prompt 的可选/可截断段；系统消息里的约束不走这里。
 */
export function truncateTextToTokens(text, maxTokens) {
  const s = String(text ?? '');
  const limit = Number.isFinite(maxTokens) ? Math.max(0, Math.floor(maxTokens)) : 0;
  if (estTokens(s) <= limit) return s;
  if (limit <= 0) return '';
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estTokens(s.slice(0, mid)) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo);
}

function splitDigestBlocks(digest) {
  const s = String(digest ?? '');
  if (s.trim() === '') return [];
  return s.split(/\n(?=\S)/);
}

/**
 * 链式压缩：新摘要必须包含 previousSummary 的正文。确定性摘要在生成时已包含；
 * 模型摘要哪怕模型没照做，也由内核在末尾附「上一次摘要（保留）」段兜底。
 * 超长时 previousSummary 优先（最多占 maxChars 的约 60%），其余给新摘要正文。
 */
export function carryPreviousSummary({ summary, previousSummary, maxSummaryChars } = {}) {
  const maxChars = Number.isInteger(maxSummaryChars) && maxSummaryChars > 0 ? maxSummaryChars : 8000;
  const body = String(summary ?? '');
  const prev = typeof previousSummary === 'string' ? previousSummary.trim() : '';
  if (!prev || body.includes(prev)) {
    return { text: body.length > maxChars ? body.slice(0, maxChars) : body, truncated: body.length > maxChars };
  }
  const marker = '\n\n## 上一次摘要（保留）\n';
  const full = `${body}${marker}${prev}`;
  if (full.length <= maxChars) return { text: full, truncated: false };
  const room = Math.max(0, maxChars - marker.length);
  if (room <= 0) return { text: full.slice(0, maxChars), truncated: true };
  const prevBudget = Math.min(prev.length, Math.floor(room * 0.6));
  const bodyBudget = room - prevBudget;
  const bodyPart = body.length > bodyBudget ? body.slice(0, bodyBudget) : body;
  const prevPart = prev.length > prevBudget ? prev.slice(0, prevBudget) : prev;
  const out = `${bodyPart}${marker}${prevPart}`.slice(0, maxChars);
  return { text: out, truncated: bodyPart.length < body.length || prevPart.length < prev.length };
}

/**
 * §4.2 摘要 prompt。只基于事件与硬信息，不允许模型推测。
 * 预算算法（maxSummaryInputTokens 是硬上限）：
 * 先量 estTokens(system)+Σ estTokens(user content)；超限时依次：
 *   1) 从旧到新丢弃 digest 块（digest 已按 seq 生成）；
 *   2) 折半裁剪 previousSummary；
 *   3) 折半裁剪约束文本；
 *   4) 折半裁剪 goal；
 *   5) 折半裁剪固定输出模板；
 *   6) 仍超限则按 token 硬裁 user，最后兜底裁 system。
 * 因此任何输入下都不会把超过 maxSummaryInputTokens 的 prompt 发出去。
 */
export function buildSummaryPrompt({ goal, constraints = [], previousSummary = '', digest = '', fromSeq, toSeq, config } = {}) {
  const comp = config?.compaction ?? {};
  const maxSummaryChars = Number.isInteger(comp.maxSummaryChars) ? comp.maxSummaryChars : 8000;
  const maxInputTokens = Number.isInteger(comp.maxSummaryInputTokens) ? comp.maxSummaryInputTokens : 6000;
  const system = [
    '你是 RSIAgent 的上下文压缩器。你只做有界压缩，不参与任务决策，不调用工具。',
    '硬规则：',
    '1. 只能用「目标」「约束」「上一次摘要」「待压缩事件」里的信息；不得推测、补全、编造。',
    '2. 目标与每条人类约束逐字保留；缺失就写「未知」，不要自己写一个。',
    '3. 每个动作保留 actionId、命令要点、outcome/exitCode、verdict、evidenceId 或 blob 引用。',
    '4. 失败、未决、结果未知的动作单独成条，不得省略。',
    '5. 摘要不是证据，不得把「摘要里说成功」写成事实；引用只写 id。',
    '6. 只输出下列小节的纯文本，不要 JSON、代码块、前言或道歉。',
  ].join('\n');
  const constraintTextOf = (c) => (isPlainObject(c) ? String(c.text ?? '') : String(c ?? ''));
  const fullConstraintText = constraints.length
    ? constraints.map((c) => `- [constraint] ${constraintTextOf(c)}`).join('\n')
    : '（无）';
  let goalText = typeof goal === 'string' && goal !== '' ? goal : '未知';
  let constraintText = fullConstraintText;
  let prevText = typeof previousSummary === 'string' && previousSummary.trim() !== '' ? previousSummary : '（无）';
  let blocks = splitDigestBlocks(digest);
  let digestDropped = false;
  let tail = [
    `# 输出小节（总长 ≤ ${maxSummaryChars} 字符）`,
    '## 目标',
    '## 约束',
    '## 已完成（actionId | 命令要点 | outcome/exit | verdict | evidenceId）',
    '## 失败与未决（含结果未知的动作）',
    '## 当前状态与下一步线索',
  ].join('\n');
  const compose = () => {
    const digestText = `${blocks.length ? blocks.join('\n') : '（无）'}${
      digestDropped ? '\n…[摘要输入已按 maxSummaryInputTokens 预算截断]' : ''
    }`;
    const user = [
      '# 任务目标',
      goalText,
      '# 人类约束（逐字保留）',
      constraintText,
      '# 上一次摘要（可能为空）',
      prevText,
      `# 待压缩事件（seq ${fromSeq}–${toSeq}，旧→新）`,
      digestText,
      tail,
    ].join('\n');
    return { digestText, user };
  };
  const tokensOf = (user) => estTokens(system) + estTokens(user);
  let message = compose();
  let guard = 0;
  while (tokensOf(message.user) > maxInputTokens && guard < 10000) {
    guard += 1;
    if (blocks.length > 0) {
      blocks.shift();
      digestDropped = true;
      message = compose();
      continue;
    }
    if (prevText !== '（无）') {
      prevText = truncateTextToTokens(prevText, Math.floor(estTokens(prevText) / 2)) || '（无）';
      message = compose();
      continue;
    }
    if (constraintText !== '（无）') {
      constraintText = truncateTextToTokens(constraintText, Math.floor(estTokens(constraintText) / 2)) || '（无）';
      message = compose();
      continue;
    }
    if (goalText !== '未知') {
      goalText = truncateTextToTokens(goalText, Math.floor(estTokens(goalText) / 2)) || '未知';
      message = compose();
      continue;
    }
    if (tail.length > 0) {
      tail = tail.slice(0, Math.floor(tail.length / 2));
      message = compose();
      continue;
    }
    break;
  }
  let finalSystem = system;
  let finalUser = message.user;
  if (tokensOf(finalUser) > maxInputTokens) {
    const allowedUser = Math.max(0, maxInputTokens - estTokens(finalSystem));
    finalUser = truncateTextToTokens(finalUser, allowedUser);
    if (estTokens(finalSystem) + estTokens(finalUser) > maxInputTokens) {
      finalSystem = truncateTextToTokens(finalSystem, Math.max(0, maxInputTokens - estTokens(finalUser)));
    }
  }
  return {
    system: finalSystem,
    messages: [{ role: 'user', content: finalUser }],
    maxOutputTokens: Number.isInteger(comp.maxSummaryOutputTokens) ? comp.maxSummaryOutputTokens : 800,
  };
}

/**
 * §4.3 摘要校验：空/过短拒绝；超长按字符边界截断并置 truncated；
 * 代码围栏/JSON/对话前言只记 warning，不拒绝。
 */
export function validateSummary(text, config = {}) {
  const comp = config?.compaction ?? {};
  const minChars = Number.isInteger(comp.minSummaryChars) ? comp.minSummaryChars : 80;
  const maxChars = Number.isInteger(comp.maxSummaryChars) ? comp.maxSummaryChars : 8000;
  let s = typeof text === 'string' ? text : '';
  if (s.trim() === '') return { ok: false, text: '', truncated: false, reason: 'empty' };
  s = s.trim();
  const warnings = [];
  if (s.startsWith('```') || s.includes('```')) warnings.push('code-fence');
  if (/^\{[\s\S]*\}$/.test(s)) warnings.push('json-like');
  if (/^(好的|OK|当然|以下是|好的，|Sure)[，,。\s]/i.test(s)) warnings.push('preamble');
  if (s.length < minChars) return { ok: false, text: s, truncated: false, reason: 'too_short', warnings };
  let truncated = false;
  if (s.length > maxChars) {
    s = s.slice(0, maxChars);
    truncated = true;
  }
  return { ok: true, text: s, truncated, reason: null, warnings };
}

/** 摘要文本哈希（与 context.compacted.summarySha256 同源）。 */
export function summarySha256(text) {
  return sha256Tag(String(text ?? ''));
}
