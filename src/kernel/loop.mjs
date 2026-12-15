// 主循环（M0）：锁 → 账本 → 恢复 → 配置/工作区/bash → session/hint/run → 模型 → 执行 → 证据 → 判定（expect 可选）。
// 契约：docs/architecture-v1.md §4.1–§4.8、§5。账本是唯一状态源。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  openLedger,
  ensureWorkspace,
  acquireWorkspaceLock,
  canonicalize,
  sha256Tag,
  blobPathFor,
  workspaceJsonPath,
} from './ledger.mjs';
import {
  resolveBash,
  runAction,
  resolveActionCwd,
  buildActionEnv,
  envDigest,
  pidFilePath,
  ensureEmptyBlob,
  killGroup,
  EMPTY_SHA256,
  DEFAULT_ACTION_TIMEOUT_MS,
  MAX_ACTION_TIMEOUT_MS,
} from './bash.mjs';
import { evaluate, validateExpect, EVALUATOR, DEFAULT_SCAN_LIMIT_BYTES, DEFAULT_REGEX_TIMEOUT_MS } from './eval.mjs';
import { ModelCallError, abortError, bashToolSchema, createModel, getCapabilities, normalizeUsage, isContextOverflowError } from './model.mjs';
import {
  DEFAULT_RETRY_CONFIG,
  abortableSleep,
  computeBackoffDelay,
  decideRetry,
  failureUsage,
  isRetryableFailure,
  ledgerUsageTokens,
  usageTokens,
} from './retry.mjs';
import { createM1aEngine } from './requests.mjs';
import { normalizeM1aConfig } from './m1a-config.mjs';
import { actionErrorSig } from './signature.mjs';
import {
  DEFAULT_CIVILIZATION,
  normalizeCivilization,
  resolveActiveModes,
  resolveActiveAddenda,
  computePromptSetSha,
  buildBootDigest,
  bootDigestEventData,
} from './civilization.mjs';
import { syncMemorySnapshot } from './memory.mjs';
import { checkKernelIntegrity } from './integrity.mjs';
import { loadGlobalLayer } from './layers.mjs';
import { normalizePromotionConfig, runPromotionMaintenance, parsePromotionTarget, evaluateCandidate } from './promotion.mjs';
import { resolveModeState } from './modes.mjs';
import { resolveToolCandidates } from './tool-resolve.mjs';
import { projectTools } from './tools.mjs';
import { selfProcessStartId } from './process-identity.mjs';
import { StartupError } from './errors.mjs';
import { READ_IMAGE_TOOL_SCHEMA, executeReadImage, loadImageDeps } from './image.mjs';
import {
  TASK_TEXT,
  estTokens,
  effectiveTokens,
  tokenBudget,
  calibrationFromEvents,
  projectHardFacts,
  buildRunUnits,
  renderMessages,
  assembleRunMessages,
  planCompaction,
  buildDigest,
  buildSummaryPrompt,
  deterministicDigest,
  carryPreviousSummary,
  validateSummary,
  summarySha256,
  validateCompactionChain,
  ESTIMATE_VERSION,
} from './context.mjs';
import { validateHumanObject, provenanceOf } from './human-control.mjs';
import { applyPluginHumanCommand, rebuildUiRegistry, ensureUiRegistryAtBoot, readUiRegistryCache, uiRegistryPath, consumeUiIncidents } from './plugins.mjs';
import { loadForkChildContext, reconcileForks, applyForkOp, listControlFiles, projectForks, getForkRecord, loadForkConfig } from './fork.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');
const BASE_PROMPT_PATH = path.resolve(INSTALL_ROOT, 'prompts', 'base.md');
export const BASE_PROMPT_MAX_BYTES = 4096;

// M1e：配置实现迁入 src/kernel/config.mjs（唯一 loader/标准化入口）；此处只 import + re-export 兼容既有导入。
import {
  DEFAULT_CONFIG,
  mergeConfig,
  normalizeConfig,
  resolveModelCapabilities,
  MODEL_EXPLICIT_KEYS,
  MODEL_EXPLICIT_SOURCES,
  copyUsageExtras,
  assertInt,
  assertPos,
} from './config.mjs';
export {
  DEFAULT_CONFIG,
  mergeConfig,
  normalizeConfig,
  resolveModelCapabilities,
  MODEL_EXPLICIT_KEYS,
  MODEL_EXPLICIT_SOURCES,
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function usageError(message) {
  const err = new Error(message);
  err.name = 'UsageError';
  err.code = 'USAGE';
  return err;
}

function randomHex(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** 生成带账本前缀的 8 位 hex 对象 ID：ses-<lp>-<8hex> 等。 */
export function generateId(prefix, ledgerPrefix) {
  return `${prefix}-${ledgerPrefix}-${randomHex(4)}`;
}

function eventPath(p) {
  if (typeof p !== 'string' || p.length === 0) return p;
  if (process.platform === 'win32') return p.replace(/\\/g, '/');
  return p;
}

function normalizeToolCall(tc, index, turn) {
  const callId =
    isPlainObject(tc) && typeof tc.callId === 'string' && tc.callId
      ? tc.callId
      : isPlainObject(tc) && typeof tc.id === 'string' && tc.id
        ? tc.id
        : `call_${turn}_${index}`;
  let args = isPlainObject(tc) ? tc.arguments : undefined;
  let argumentsRaw = isPlainObject(tc) ? tc.argumentsRaw : undefined;
  if (typeof args === 'string') {
    const raw = args;
    try {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) args = parsed;
      else {
        args = {};
        argumentsRaw = raw;
      }
    } catch {
      args = {};
      argumentsRaw = raw;
    }
  } else if (!isPlainObject(args)) {
    args = {};
  }
  return {
    callIndex: index,
    callId,
    name: isPlainObject(tc) && typeof tc.name === 'string' ? tc.name : '',
    arguments: args,
    ...(argumentsRaw !== undefined ? { argumentsRaw } : {}),
  };
}

function secretValues(config) {
  const vals = new Set();
  const keyEnv = config?.model?.apiKeyEnv;
  if (typeof keyEnv === 'string' && process.env[keyEnv]) vals.add(process.env[keyEnv]);
  if (typeof config?.model?.apiKey === 'string' && config.model.apiKey.length > 0) vals.add(config.model.apiKey);
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string' || v.length < 4) continue;
    if (/(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i.test(k)) vals.add(v);
  }
  return [...vals].sort((a, b) => b.length - a.length);
}

function sanitizeSecretText(text, config) {
  let out = String(text ?? '');
  for (const v of secretValues(config)) {
    if (v && out.includes(v)) out = out.split(v).join('***');
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer ***');
  out = out.replace(/(x-api-key\s*[:=]\s*)\S+/gi, '$1***');
  out = out.replace(/[\r\n]+/g, ' ').trim();
  if (out.length > 500) out = out.slice(0, 500);
  return out;
}

function truncateForPrompt(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function loadBasePrompt() {
  let buf;
  try {
    buf = fs.readFileSync(BASE_PROMPT_PATH);
  } catch (err) {
    throw new StartupError(`无法读取系统提示词 ${BASE_PROMPT_PATH}：${err.message}`, 'BASE_PROMPT_INVALID');
  }
  if (buf.length > BASE_PROMPT_MAX_BYTES) {
    throw new StartupError(`系统提示词超过 ${BASE_PROMPT_MAX_BYTES} UTF-8 字节上限（实际 ${buf.length} 字节）：${BASE_PROMPT_PATH}`, 'BASE_PROMPT_TOO_LARGE');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new StartupError(`系统提示词不是合法 UTF-8：${BASE_PROMPT_PATH}`, 'BASE_PROMPT_INVALID');
  }
}

function makeBlobReader(ws) {
  return (sha, maxBytes) => {
    const hex = String(sha ?? '').replace(/^sha256:/, '');
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`非法 sha256：${JSON.stringify(sha)}`);
    const file = path.join(ws, '.rsi', 'blobs', hex.slice(0, 2), `${hex}.bin`);
    const st = fs.statSync(file);
    const want = maxBytes === undefined ? st.size : Math.min(st.size, Math.max(0, Math.floor(maxBytes)));
    const buf = Buffer.alloc(want);
    const fd = fs.openSync(file, 'r');
    try {
      let off = 0;
      while (off < want) {
        const n = fs.readSync(fd, buf, off, want - off, off);
        if (n <= 0) break;
        off += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8');
  };
}

function collectActions(events) {
  const map = new Map();
  for (const ev of events) {
    const t = ev.type;
    if (t === 'action.registered') {
      const id = ev.data.actionId;
      if (!map.has(id)) map.set(id, { actionId: id, registered: ev, started: null, executed: null, evaluated: null, evidence: [] });
      else if (!map.get(id).registered) map.get(id).registered = ev;
    } else if (t === 'action.executed') {
      const a = map.get(ev.data.actionId);
      if (a) a.executed = ev;
    } else if (t === 'expectation.evaluated') {
      const a = map.get(ev.data.actionId);
      if (a) a.evaluated = ev;
    } else if (t === 'evidence.recorded') {
      const a = map.get(ev.data.actionId);
      if (a) a.evidence.push(ev);
    } else if (t === 'action.started') {
      const a = map.get(ev.data.actionId);
      if (a) a.started = ev;
    }
  }
  return [...map.values()];
}

function collectSkipped(events) {
  return events
    .filter((e) => e.type === 'action.skipped')
    .map((e) => ({ runId: e.runId, turn: e.data.turn, callIndex: e.data.callIndex, callId: e.data.callId, reason: e.data.reason, recoveredByRunId: e.data.recoveredByRunId ?? null }));
}

function buildLedgerSummary(events, limit, facts) {
  const views = collectActions(events);
  const skipped = collectSkipped(events);
  const lines = [];
  const last = events[events.length - 1];
  if (last) lines.push(`- 账本头: seq=${last.seq}, hash=${last.hash}`);
  lines.push(`- 最近动作（最多 ${limit} 条，旧→新）:`);
  const recent = views.slice(-limit);
  if (recent.length === 0) lines.push('  - （无）');
  for (const a of recent) {
    const cmd = truncateForPrompt(a.registered?.data?.args?.command ?? '', 200);
    const outcome = a.executed?.data?.outcome ?? 'no-executed';
    const exitCode = a.executed?.data?.exitCode;
    const verdict = a.evaluated?.data?.verdict ?? 'none';
    const evIds = a.evidence.map((e) => e.data.evidenceId).join(',');
    lines.push(
      `  - ${a.actionId} | turn=${a.registered?.data?.turn} | command=\`${cmd}\` | outcome=${outcome}` +
        `${exitCode !== undefined && exitCode !== null ? `(exit=${exitCode})` : ''} | verdict=${verdict}` +
        `${evIds ? ` | evidence=${evIds}` : ''}`,
    );
  }
  // 未知动作与 context.compacted.preserved.unknownActions 共用 projectHardFacts 的同一份投影，
  // 不再这里另算一套、也不静默截断最后 10 条。
  const unknown = Array.isArray(facts?.unknownActions) ? facts.unknownActions : [];
  if (unknown.length > 0) {
    lines.push('- 结果未知的动作（executed outcome=unknown；不会自动重跑，不要假设它成功或没有副作用）:');
    for (const a of unknown) {
      lines.push(`  - ${a.actionId} | command=\`${truncateForPrompt(a.command ?? '', 200)}\` | outcome=${a.outcome ?? 'unknown'}`);
    }
  } else {
    lines.push('- 结果未知的动作: 无');
  }
  if (skipped.length > 0) {
    lines.push('- 因中断未执行的工具调用（action.skipped；不要假定已执行，需要时重新决定）:');
    for (const s of skipped.slice(-10)) {
      lines.push(`  - run=${s.runId ?? '?'} turn=${s.turn} callIndex=${s.callIndex} callId=${s.callId} reason=${s.reason}`);
    }
  }
  return lines.join('\n');
}

const M1A_PROMPT_TYPES = new Set([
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

function m1aPromptLine(ev) {
  const d = ev.data ?? {};
  switch (ev.type) {
    case 'intent.created':
      return `intent.created ${d.intentId} trigger=${d.trigger?.type} title=${truncateForPrompt(d.title ?? '', 120)}`;
    case 'intent.state':
      return `intent.state ${d.intentId} ${d.from}→${d.to} reason=${d.reason}`;
    case 'verification.plan':
      return `verification.plan ${d.verificationId} change=${d.changeId} mode=${d.mode} suite=${d.oracle?.suiteId ?? '（无）'}`;
    case 'verification.verdict':
      return `verification.verdict ${d.verificationId} verdict=${d.verdict}${d.reason ? ` reason=${d.reason}` : ''}`;
    case 'change.adopted':
      return `change.adopted ${d.changeId} ${d.tool}@${d.version} stage=${d.stage} oracleMet=${d.oracleMet}`;
    case 'change.rejected':
      return `change.rejected ${d.changeId} ${d.tool}@${d.version} reason=${d.reason}`;
    case 'tool.lifecycle':
      return `tool.lifecycle ${d.tool}@${d.version} ${d.from}→${d.to} reason=${d.reason}`;
    case 'tool.rollback':
      return `tool.rollback ${d.tool} ${d.fromVersion ?? '（无）'}→${d.toVersion ?? '（无）'} reason=${d.reason}`;
    case 'tool.load.failed':
      return `tool.load.failed ${d.tool}@${d.version} phase=${d.phase} reason=${firstLineSafe(d.reason, 120)}`;
    case 'submission.rejected':
      return `submission.rejected request=${d.requestId ?? 'null'} kind=${d.kind} reason=${d.reason}`;
    case 'claim.recorded':
      return `claim.recorded ${d.claimId} | ${truncateForPrompt(d.text ?? '', 120)}`;
    case 'experience.recorded':
      return `experience.recorded ${d.experienceId} kind=${d.kind}`;
    case 'human.veto':
      return `human.veto ${d.commandId} target=${JSON.stringify(d.target)} reason=${truncateForPrompt(d.reason ?? '', 100)}`;
    case 'human.command':
      return `human.command ${d.commandId} kind=${d.kind}`;
    case 'tool.invoked':
      return `tool.invoked ${d.tool}@${d.version} outcome=${d.outcome} exit=${d.exitCode ?? 'null'} verdict=${d.actionVerdict}`;
    case 'tool.registry.swapped':
      return `tool.registry.swapped revision=${d.registryRevision} reason=${d.reason}`;
    default:
      return ev.type;
  }
}

function firstLineSafe(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function buildSystemPrompt({ basePrompt, goal, sessionId, runId, events, summaryLimit, pendingRequests = [] }) {
  const hints = events.filter(
    (ev) => ev.type === 'human.hint' && (ev.sessionId === sessionId || ev.data?.persistence === 'workspace'),
  );
  const hintLines = hints.length
    ? hints.slice(-20).map((ev) => {
        const kind = ev.data?.kind ?? 'directive';
        const text = String(ev.data?.text ?? '');
        // 约束必须原文保留（不折叠空白、不截断）；其他提示保持有界展示。
        return `- [${kind}] ${kind === 'constraint' ? text : truncateForPrompt(text, 1000)}`;
      })
    : ['（无）'];
  // 硬信息由账本投影重建：压缩只影响对话层，碰不到这些段（§3.4 / §7.1）。
  const facts = projectHardFacts(events, { sessionId, runId });
  const constraintLines = facts.constraints.length
    ? facts.constraints.map((c) => `- [constraint] ${c.text}`)
    : ['（无）'];
  const toolLines = facts.tools.length
    ? facts.tools.map((t) => `- ${t.name}${t.version ? `@${t.version}` : ''} state=${t.state}`)
    : ['（无）'];
  const intentLines = facts.openIntents.length
    ? facts.openIntents.map((i) => `- ${i.intentId}: ${i.state}${i.title ? ` — ${truncateForPrompt(i.title, 200)}` : ''}`)
    : ['（无）'];
  const m1aEvents = events.filter((ev) => M1A_PROMPT_TYPES.has(ev.type)).slice(-20);
  const m1aSection = [];
  if (m1aEvents.length > 0 || pendingRequests.length > 0) {
    m1aSection.push('', '## M1a 最近变更与请求摘要（账本为准；完整链用 rsi audit <id>）');
    if (m1aEvents.length === 0) m1aSection.push('- （无最近 M1a 事件）');
    for (const ev of m1aEvents) m1aSection.push(`- ${m1aPromptLine(ev)}`);
    if (pendingRequests.length > 0) {
      m1aSection.push(`- 未消费请求（下一个边界处理）: ${pendingRequests.map((r) => `${r.file}(${r.kind ?? '?'})`).join(', ')}`);
    }
  }
  return [
    basePrompt.trim(),
    '',
    '## 当前目标',
    facts.goal || goal,
    '',
    '## 人类约束与提示（来自账本 human.hint，按时间顺序，最新在后）',
    ...hintLines,
    '',
    '## 生效约束（verified 人类约束，逐条原文；压缩不替换）',
    ...constraintLines,
    '',
    '## 生效工具与模式（来自账本投影；无则空）',
    ...toolLines,
    '',
    '## 开放 intent（无终态；无则空）',
    ...intentLines,
    '',
    '## 工作区账本状态摘要（由内核生成，不是完整历史）',
    buildLedgerSummary(events, summaryLimit, facts),
    '',
    '本 run 不重放旧对话；需要细节时用 bash 查工作区文件、`.rsi` 账本或证据 blob。',
    '旧对话可能被内核摘要替换；摘要不是证据，引用必须回原始 actionId/evidenceId。',
    ...m1aSection,
  ].join('\n');
}

function readPidFileStrict(file) {
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    return /^\d+$/.test(s) ? s : null;
  } catch {
    return null;
  }
}

function cleanupStaleTemp(dataDir) {
  // 启动清理过期 pid 文件与 .part 临时文件（此时持有工作区锁）。
  const pidsDir = path.join(dataDir, 'tmp', 'pids');
  const tmpDir = path.join(dataDir, 'tmp');
  try {
    for (const name of fs.readdirSync(pidsDir)) {
      if (name.endsWith('.pid')) {
        try {
          fs.unlinkSync(path.join(pidsDir, name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* 目录不存在 */
  }
  try {
    for (const name of fs.readdirSync(tmpDir)) {
      if (name.endsWith('.part')) {
        try {
          fs.unlinkSync(path.join(tmpDir, name));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * 启动恢复（§4.5）：扫描未闭合动作 → 组杀 → unknown/unjudged；多 tool call 未注册的写 skipped；
 * 未闭合 run 补 run.ended{status:"failed", reason:"interrupted"}。不重跑任何动作。
 */
async function recoverLedger(ledger, { dataDir, bashPath, killGraceMs, newRunId, actor }) {
  const events = ledger.readAll();
  const executedIds = new Set();
  const evaluatedIds = new Set();
  const startedByAction = new Map();
  const executedByAction = new Map();
  const skippedKeys = new Set();
  for (const ev of events) {
    if (ev.type === 'action.executed') {
      executedIds.add(ev.data.actionId);
      if (!executedByAction.has(ev.data.actionId)) executedByAction.set(ev.data.actionId, ev);
    } else if (ev.type === 'expectation.evaluated') {
      evaluatedIds.add(ev.data.actionId);
    } else if (ev.type === 'action.started') {
      startedByAction.set(ev.data.actionId, ev);
    } else if (ev.type === 'action.skipped') {
      skippedKeys.add(`${ev.runId}|${ev.data.turn}|${ev.data.callIndex}|${ev.data.callId}`);
    }
  }

  let recoveredActions = 0;
  let skippedActions = 0;

  for (const ev of events) {
    if (ev.type !== 'action.registered') continue;
    const actionId = ev.data.actionId;
    if (!executedIds.has(actionId)) {
      // 命令可能已经产生副作用，绝不重跑；先尽力清理进程组。
      let pgid = startedByAction.get(actionId)?.data?.pgid ?? null;
      if (!pgid) pgid = readPidFileStrict(pidFilePath(dataDir, actionId));
      if (pgid && /^\d+$/.test(String(pgid)) && Number(pgid) > 1 && bashPath) {
        try {
          await killGroup(bashPath, String(pgid), killGraceMs);
        } catch {
          /* 忽略组杀失败 */
        }
      }
      ledger.append(
        {
          type: 'action.executed',
          actor,
          sessionId: ev.sessionId ?? null,
          runId: ev.runId ?? null,
          data: {
            actionId,
            tool: 'bash',
            outcome: 'unknown',
            reason: 'interrupted',
            exitCode: null,
            signal: null,
            startedAt: null,
            endedAt: null,
            durationMs: null,
            argv: null,
            cwd: null,
            stdout: null,
            stderr: null,
            evidenceIds: [],
            preview: null,
            kill: null,
            recovered: true,
            originalRunId: ev.runId ?? null,
            recoveredByRunId: newRunId,
          },
        },
        { fsync: true },
      );
      ledger.append(
        {
          type: 'expectation.evaluated',
          actor,
          sessionId: ev.sessionId ?? null,
          runId: ev.runId ?? null,
          data: {
            actionId,
            verdict: 'unjudged',
            matched: [],
            unmatched: [],
            evaluator: EVALUATOR,
            reason: 'outcome-not-completed',
          },
        },
        { fsync: true },
      );
      executedIds.add(actionId);
      evaluatedIds.add(actionId);
      recoveredActions += 1;
    } else if (!evaluatedIds.has(actionId)) {
      const ex = executedByAction.get(actionId);
      ledger.append(
        {
          type: 'expectation.evaluated',
          actor,
          sessionId: ex?.sessionId ?? ev.sessionId ?? null,
          runId: ex?.runId ?? ev.runId ?? null,
          data: {
            actionId,
            verdict: 'unjudged',
            matched: [],
            unmatched: [],
            evaluator: EVALUATOR,
            reason: 'evaluation-missing',
          },
        },
        { fsync: true },
      );
      evaluatedIds.add(actionId);
    }
  }

  // 多 tool call：未闭合 run 的最后一条 model.response 里，尚无 action.registered 的调用一律不执行，写 action.skipped。
  const all = ledger.readAll();
  const runStarted = new Set();
  const runEnded = new Set();
  const registeredKeys = new Set();
  for (const ev of all) {
    if (ev.type === 'run.started') runStarted.add(ev.runId);
    else if (ev.type === 'run.ended') runEnded.add(ev.runId);
    else if (ev.type === 'action.registered') {
      registeredKeys.add(`${ev.runId}|${ev.data.turn}|${ev.data.callIndex}|${ev.data.callId ?? ''}`);
    }
  }
  const lastResponseByRun = new Map();
  for (const ev of all) {
    if (ev.type === 'model.response' && ev.runId && !runEnded.has(ev.runId)) lastResponseByRun.set(ev.runId, ev);
  }
  for (const [runId, resp] of lastResponseByRun) {
    if (!runStarted.has(runId)) continue;
    const turn = resp.data.turn;
    const calls = Array.isArray(resp.data.toolCalls) ? resp.data.toolCalls : [];
    for (const tc of calls) {
      const callIndex = tc.callIndex;
      const callId = tc.callId;
      const regKey = `${runId}|${turn}|${callIndex}|${callId ?? ''}`;
      const regKeyNoId = `${runId}|${turn}|${callIndex}|`;
      if (registeredKeys.has(regKey) || registeredKeys.has(regKeyNoId)) continue;
      const skipKey = `${runId}|${turn}|${callIndex}|${callId}`;
      if (skippedKeys.has(skipKey)) continue;
      ledger.append(
        {
          type: 'action.skipped',
          actor,
          sessionId: resp.sessionId ?? null,
          runId,
          data: { turn, callIndex, callId, reason: 'interrupted', recoveredByRunId: newRunId },
        },
        { fsync: true },
      );
      skippedKeys.add(skipKey);
      skippedActions += 1;
    }
  }

  // run 有 started 无 ended → 补 failed/interrupted（原 run 信封）。
  for (const ev of all) {
    if (ev.type !== 'run.started') continue;
    if (!ev.runId || runEnded.has(ev.runId)) continue;
    ledger.append(
      {
        type: 'run.ended',
        actor,
        sessionId: ev.sessionId ?? null,
        runId: ev.runId,
        data: { status: 'failed', reason: 'interrupted', recoveredByRunId: newRunId },
      },
      { fsync: true },
    );
    runEnded.add(ev.runId);
  }

  cleanupStaleTemp(dataDir);
  return { recoveredActions, skippedActions };
}

function validateToolCall(call, ws, config, imageCtx = {}) {
  const name = call.name;
  const rawArgs = call.arguments;
  const rawForHash = call.argumentsRaw !== undefined ? String(call.argumentsRaw) : isPlainObject(rawArgs) ? canonicalize(rawArgs) : String(rawArgs ?? '');
  const argsSha256 = sha256Tag(rawForHash);
  const argsPreview = truncateForPrompt(call.argumentsRaw !== undefined ? String(call.argumentsRaw) : isPlainObject(rawArgs) ? JSON.stringify(rawArgs) : String(rawArgs ?? ''), 500);
  if (name === 'read_image') {
    if (!config.model.vision) {
      return {
        reason: 'vision_unsupported：当前模型/厂商不支持读图（model.vision=false）；可换支持视觉的模型或显式开启 model.vision',
        argsSha256,
        argsPreview,
      };
    }
    if (imageCtx.imageDeps && imageCtx.imageDeps.available === false) {
      return {
        reason: 'image_dependency_missing：缺少可选依赖 sharp/file-type，无法读取图片；请运行 npm ci（含 optionalDependencies）后重试',
        argsSha256,
        argsPreview,
      };
    }
    if (call.argumentsRaw !== undefined) {
      return { reason: `invalid_args：read_image 参数不是合法 JSON 对象（原始参数：${truncateForPrompt(call.argumentsRaw, 200)}）`, argsSha256, argsPreview };
    }
    const args = rawArgs;
    if (!isPlainObject(args)) return { reason: 'invalid_args：read_image 参数必须是 JSON 对象', argsSha256, argsPreview };
    const allowed = new Set(['path', 'maxWidth', 'maxHeight']);
    const unknown = Object.keys(args).filter((k) => !allowed.has(k));
    if (unknown.length > 0) return { reason: `invalid_args：read_image 参数包含未知字段：${unknown.join(', ')}`, argsSha256, argsPreview };
    if (typeof args.path !== 'string' || args.path.trim() === '' || args.path.includes('\u0000')) {
      return { reason: 'invalid_args：path 必须是非空字符串且不含 NUL', argsSha256, argsPreview };
    }
    for (const k of ['maxWidth', 'maxHeight']) {
      if (args[k] === undefined) continue;
      if (typeof args[k] !== 'number' || !Number.isInteger(args[k]) || args[k] < 64) {
        return { reason: `invalid_args：${k} 必须是 ≥64 的整数`, argsSha256, argsPreview };
      }
      if (args[k] > config.image.maxLongEdge) {
        return { reason: `invalid_args：${k} 不能超过 image.maxLongEdge=${config.image.maxLongEdge}`, argsSha256, argsPreview };
      }
    }
    const ledgerArgs = { path: args.path };
    if (args.maxWidth !== undefined) ledgerArgs.maxWidth = args.maxWidth;
    if (args.maxHeight !== undefined) ledgerArgs.maxHeight = args.maxHeight;
    return { ok: true, tool: 'read_image', args: ledgerArgs, resolvedCwd: ws, argsSha256, argsPreview };
  }
  if (name !== 'bash') {
    return { reason: `未知工具 ${JSON.stringify(name ?? null)}：唯一可用工具是 bash`, argsSha256, argsPreview };
  }
  if (call.argumentsRaw !== undefined) {
    return { reason: `bash 参数不是合法 JSON 对象（原始参数：${truncateForPrompt(call.argumentsRaw, 200)}）`, argsSha256, argsPreview };
  }
  const args = rawArgs;
  if (!isPlainObject(args)) return { reason: 'bash 参数必须是 JSON 对象', argsSha256, argsPreview };
  const allowed = new Set(['command', 'expect', 'cwd', 'timeoutMs']);
  const unknown = Object.keys(args).filter((k) => !allowed.has(k));
  if (unknown.length > 0) return { reason: `bash 参数包含未知字段：${unknown.join(', ')}`, argsSha256, argsPreview };
  if (typeof args.command !== 'string' || args.command.trim() === '') return { reason: 'command 必须是非空字符串', argsSha256, argsPreview };
  // expect 可选：旧调用方仍可带，内核校验并判定；模型面不再要求。
  let expect;
  if (args.expect !== undefined) {
    const validation = validateExpect(args.expect);
    if (!validation.ok) return { reason: `expect 不合法：${validation.errors.join('；')}`, argsSha256, argsPreview };
    expect = args.expect;
  }
  let timeoutMs = config.bash.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
      return { reason: 'timeoutMs 必须是正数', argsSha256, argsPreview };
    }
    timeoutMs = Math.max(1, Math.min(Math.floor(args.timeoutMs), config.bash.maxTimeoutMs ?? MAX_ACTION_TIMEOUT_MS));
  }
  let resolvedCwd;
  try {
    resolvedCwd = resolveActionCwd(ws, args.cwd);
  } catch (err) {
    return { reason: err.message, argsSha256, argsPreview };
  }
  const ledgerArgs = { command: args.command, cwd: args.cwd ?? null, timeoutMs };
  if (expect !== undefined) ledgerArgs.expect = expect;
  return { ok: true, command: args.command, expect, resolvedCwd, timeoutMs, ledgerArgs, argsSha256, argsPreview };
}

function makeFallbackObservation(ws, err, resolvedCwd, argv) {
  let evidenceWriteFailed = false;
  let empty;
  try {
    empty = ensureEmptyBlob(ws);
  } catch (emptyErr) {
    evidenceWriteFailed = true;
    empty = { sha256: EMPTY_SHA256, bytes: 0, path: null };
  }
  const now = new Date().toISOString();
  return {
    outcome: 'internal_error',
    exitCode: null,
    signal: null,
    startedAt: now,
    endedAt: now,
    durationMs: 0,
    argv,
    cwd: resolvedCwd,
    stdout: { sha256: empty.sha256, bytes: 0, path: empty.path },
    stderr: { sha256: empty.sha256, bytes: 0, path: empty.path },
    preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0, binary: false },
    kill: null,
    timedOut: false,
    error: `bash 执行壳异常：${err?.message ?? String(err)}${evidenceWriteFailed ? '；evidence_write_failed' : ''}`,
    ...(evidenceWriteFailed ? { evidenceWriteFailed: true } : {}),
  };
}

function validateHints(hints) {
  const out = [];
  const kinds = new Set(['directive', 'constraint', 'correction', 'info']);
  if (hints === undefined) return out;
  if (!Array.isArray(hints)) throw usageError('hints 必须是数组');
  for (const h of hints) {
    if (typeof h === 'string') {
      if (h.trim() === '') throw usageError('hint 不能为空');
      out.push({ kind: 'directive', text: h, persistence: 'session', channel: 'cli', verified: true });
      continue;
    }
    if (!isPlainObject(h) || typeof h.text !== 'string' || h.text.trim() === '') throw usageError('hint 每项必须是字符串或 {kind,text}');
    if (h.modes !== undefined) {
      const err = usageError('约束/提示不能绑定模式：带 modes 的 hint 被拒绝（constraint_modes_forbidden）');
      err.code = 'CONSTRAINT_MODES_FORBIDDEN';
      throw err;
    }
    const kind = h.kind ?? 'directive';
    if (!kinds.has(kind)) throw usageError(`hint.kind 不支持：${JSON.stringify(kind)}（允许 directive、constraint、correction、info）`);
    const persistence = h.persistence ?? 'session';
    if (persistence !== 'session' && persistence !== 'workspace') throw usageError(`hint.persistence 不支持：${JSON.stringify(persistence)}`);
    const channel = h.channel ?? 'cli';
    if (channel !== 'cli' && channel !== 'inbox') throw usageError(`hint.channel 不支持：${JSON.stringify(channel)}`);
    const verified = h.verified === undefined ? channel === 'cli' : Boolean(h.verified);
    const item = { kind, text: h.text, persistence, channel, verified };
    if (Array.isArray(h.refs)) item.refs = h.refs;
    out.push(item);
  }
  return out;
}

function peekGenesisKind(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString('utf8');
      const line = text.split('\n', 1)[0];
      const obj = JSON.parse(line);
      return obj?.data?.kind ?? null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * 运行一次 agent（§4.1 接口）。负责锁、openLedger、恢复、配置/工作区/bash、session/hint/run、主循环、结束。
 * 返回 {runId, sessionId, status, ...}。
 */
export async function runAgent(opts = {}) {
  const { workspace, config: rawConfig, hints, model, clock: rawClock, onEvent } = opts;
  if (typeof workspace !== 'string' || workspace.trim() === '') throw usageError('runAgent: workspace 必填');
  if (!model || typeof model.complete !== 'function') throw usageError('runAgent: 需要 model.complete');
  if (onEvent !== undefined && typeof onEvent !== 'function') throw usageError('runAgent: onEvent 必须是函数');
  const config = normalizeConfig(rawConfig ?? {});
  // 瞬态内联密钥：只挂在不可枚举属性上（不进快照/JSON/账本），供脱敏与适配器使用。
  if (typeof opts.apiKey === 'string' && opts.apiKey.length > 0) {
    Object.defineProperty(config.model, 'apiKey', { value: opts.apiKey, enumerable: false, configurable: true });
  }
  // M1g API 预算覆盖接口（M1e TUI/programmatic resume 用）：
  // - opts.budget 是显式的新预算对象（mode/maxTurns/maxActions/wallClockMs/maxTokens 的任意子集），
  //   与 opts.budgetExplicit:true 等价；显式覆盖时不继承上一 run 的预算，carried 从 0 开始。
  // - 未显式覆盖且 opts.continue/opts.resume（或只传 sessionId 续跑）时继承上一 run 的 mode/limits 与 carried。
  const budgetOverride = isPlainObject(opts.budget) ? opts.budget : null;
  if (budgetOverride) {
    if (budgetOverride.mode !== undefined) {
      const rawMode = String(budgetOverride.mode).toLowerCase();
      const mode = rawMode === 'infinite' ? 'unlimited' : rawMode;
      if (mode !== 'limited' && mode !== 'unlimited') throw usageError(`runAgent: budget.mode 不支持：${JSON.stringify(budgetOverride.mode)}`);
      config.budget.mode = mode;
    }
    if (budgetOverride.maxTurns !== undefined) config.budget.maxTurns = assertInt(budgetOverride.maxTurns, 'budget.maxTurns');
    if (budgetOverride.maxActions !== undefined) config.budget.maxActions = assertInt(budgetOverride.maxActions, 'budget.maxActions');
    if (budgetOverride.wallClockMs !== undefined) config.budget.wallClockMs = assertPos(budgetOverride.wallClockMs, 'budget.wallClockMs');
    if (budgetOverride.maxTokens !== undefined) {
      config.budget.maxTokens = budgetOverride.maxTokens === null ? null : assertInt(budgetOverride.maxTokens, 'budget.maxTokens');
    }
  }
  const budgetExplicit = opts.budgetExplicit === true || budgetOverride !== null;
  const resumeRequested = opts.continue === true || opts.resume === true || (typeof opts.sessionId === 'string' && opts.goal === undefined);
  const m1aConfig = normalizeM1aConfig(opts.m1aConfig ?? {});
  if (!config.rsiHome) config.rsiHome = process.env.RSI_HOME || path.join(os.homedir(), '.rsi');
  const normalizedHints = validateHints(hints);
  // 本地超时/预算/退避用单调时钟（默认 performance.now）；ts 等审计字段仍用墙钟。
  const clock = rawClock && typeof rawClock.now === 'function' ? rawClock : { now: () => performance.now() };
  const random = typeof opts.random === 'function' ? opts.random : Math.random;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : abortableSleep;
  const ws = path.resolve(workspace);
  // M1e（用户明确要求）：read_image 对所有模型每回合都暴露；是否视觉、依赖是否可用都不隐藏 schema。
  // 非视觉模型强制调用时由 validateToolCall 给明确失败文本；依赖缺失时同样在调用边界明确报错。
  const imageDeps = opts.imageDepsOverride ?? (await loadImageDeps());
  const toolsForRun = [bashToolSchema, READ_IMAGE_TOOL_SCHEMA];

  let st;
  try {
    st = fs.statSync(ws);
  } catch {
    fs.mkdirSync(ws, { recursive: true });
    st = fs.statSync(ws);
  }
  if (!st.isDirectory()) throw usageError(`workspace 不是目录：${ws}`);

  const dataDir = path.join(ws, '.rsi');
  const ledgerFile = path.join(dataDir, 'ledger', 'events-000001.jsonl');
  if (opts.forkChild && !fs.existsSync(ledgerFile)) {
    throw usageError(`fork 子账本不存在：${ledgerFile}`);
  }
  if (opts.continue === true && !fs.existsSync(ledgerFile)) {
    throw usageError('没有可继续的会话：账本里还没有 session.started');
  }
  if (!(typeof opts.goal === 'string' && opts.goal.trim() !== '') && !fs.existsSync(ledgerFile)) {
    throw usageError('缺少 goal（或使用 --continue 继续最近的会话）');
  }

  const lock = acquireWorkspaceLock(ws);
  let ledger = null;
  let forkHeartbeatTimer = null;
  try {
    // workspace.json 的创建放在锁内，避免两个内核并发生成不同 workspaceId。
    const wsInfo = ensureWorkspace(ws);
    const ledgerExists = fs.existsSync(ledgerFile);
    const ledgerKind = opts.forkChild || (ledgerExists && peekGenesisKind(ledgerFile) === 'fork') ? 'fork' : 'workspace';
    ledger = await openLedger({
      dir: dataDir,
      workspace: ws,
      kind: ledgerKind,
      ...(ledgerExists ? {} : { workspaceId: wsInfo.workspaceId }),
    });
    const bashInfo = await resolveBash(config);

    // 恢复用新 runId 作为 recoveredByRunId；新 runId 在恢复前分配。
    const runId = generateId('run', ledger.ledgerPrefix);
    const actor = { kind: 'kernel', id: 'main' };

    const emit = (type, data, appendOpts = {}) => {
      const ev = ledger.append(
        { type, actor: appendOpts.actor ?? actor, data, sessionId: appendOpts.sessionId ?? null, runId: appendOpts.runId ?? null },
        { fsync: appendOpts.fsync === undefined ? true : appendOpts.fsync },
      );
      if (onEvent) {
        try {
          onEvent({ type, data, event: ev });
        } catch {
          /* 进度回调失败不影响主循环 */
        }
      }
      return ev;
    };

    // M1b：启动完整性闸门（kernel.integrity，恢复前；失败且未 --allow-kernel-drift 时不写 session/run/boot）
    if (config.civilization.kernelIntegrity !== false) {
      const integrity = checkKernelIntegrity({ installRoot: INSTALL_ROOT });
      const override = Boolean(opts.allowKernelDrift);
      if (!integrity.ok && !override) {
        emit(
          'kernel.integrity',
          { ok: false, mismatches: integrity.mismatches, manifestSha: integrity.manifestSha, override: false, reason: 'kernel_drift' },
          { sessionId: null, runId: null, fsync: true },
        );
        throw new StartupError(
          '内核清单校验失败（内核文件被改动）；如确认是人工覆盖，请使用 --allow-kernel-drift',
          'KERNEL_DRIFT',
          { mismatches: integrity.mismatches },
        );
      }
      emit(
        'kernel.integrity',
        {
          ok: integrity.ok,
          mismatches: integrity.mismatches,
          manifestSha: integrity.manifestSha,
          override: !integrity.ok && override,
          ...(!integrity.ok && override ? { reason: 'allow_kernel_drift' } : {}),
        },
        { sessionId: null, runId: null, fsync: true },
      );
    }
    // M1c：全局层只读校验（缺失合法空；损坏拒绝启动，不写 session/run/boot）。
    // fork 子账本以 genesis.globalHeadRef 为 pinHead，只投影到该 seq。
    let forkCtx = null;
    {
      const preEvents = ledger.readAll();
      const genesisEv = preEvents.find((e) => e.type === 'ledger.genesis');
      if (genesisEv?.data?.kind === 'fork') {
        const loaded = loadForkChildContext({ workspace: ws, forkId: opts.forkChild ?? null, config, strict: true });
        if (!loaded.ok) {
          throw new StartupError(`fork 子分支拒绝启动：${loaded.reason}`, 'FORK_START_REFUSED', { reason: loaded.reason });
        }
        forkCtx = loaded.forkCtx;
        if (forkCtx.budget && !budgetExplicit) {
          const fb = forkCtx.budget;
          config.budget = {
            mode: fb.mode === 'unlimited' ? 'unlimited' : 'limited',
            maxTurns: fb.maxTurns ?? config.budget.maxTurns,
            maxActions: fb.maxActions ?? config.budget.maxActions,
            wallClockMs: fb.wallClockMs ?? config.budget.wallClockMs,
            maxTokens: fb.maxTokens === undefined ? null : fb.maxTokens,
          };
        }
      }
    }
    const globalPin = forkCtx?.globalHeadRef
      ? {
          ledgerId: forkCtx.globalHeadRef.ledgerId ?? forkCtx.globalHeadRef.sourceLedgerId,
          seq: forkCtx.globalHeadRef.seq,
          hash: forkCtx.globalHeadRef.hash,
        }
      : null;
    // C14：子分支若创建时没有全局头（globalHeadRef=null），固定为空全局基线，绝不回落实时全局层。
    const configForGlobal =
      forkCtx && !forkCtx.globalHeadRef
        ? { ...config, civilization: { ...(config.civilization ?? {}), global: { ...((config.civilization && config.civilization.global) || {}), enabled: false } } }
        : config;
    const globalLayer = loadGlobalLayer({
      rsiHome: config.rsiHome,
      config: configForGlobal,
      readOnly: true,
      pinHead: globalPin,
      readWaitMs: config.promotion?.readWaitMs ?? 3000,
    });

    const basePrompt = loadBasePrompt();

    const recovery = await recoverLedger(ledger, {
      dataDir,
      bashPath: bashInfo.path,
      killGraceMs: config.bash.killGraceMs,
      newRunId: runId,
      actor,
    });

    // 恢复后重读事件，解析 session/goal。
    const afterRecovery = ledger.readAll();
    const sessions = afterRecovery.filter((e) => e.type === 'session.started' && typeof e.sessionId === 'string');
    const sessionById = new Map(sessions.map((e) => [e.sessionId, e]));

    let sessionId;
    let goal;
    let newSession;
    if (opts.sessionId) {
      if (sessionById.has(opts.sessionId)) {
        sessionId = opts.sessionId;
        goal = sessionById.get(sessionId).data.goal;
        newSession = false;
      } else if (typeof opts.goal === 'string' && opts.goal.trim() !== '') {
        sessionId = opts.sessionId;
        goal = opts.goal;
        newSession = true;
      } else {
        throw usageError(`找不到要续跑的会话：${opts.sessionId}`);
      }
    } else if (opts.continue === true || (typeof opts.goal !== 'string' && sessions.length > 0)) {
      if (sessions.length === 0) throw usageError('没有可继续的会话：账本里还没有 session.started');
      const last = sessions[sessions.length - 1];
      sessionId = last.sessionId;
      goal = last.data.goal;
      newSession = false;
    } else if (typeof opts.goal === 'string' && opts.goal.trim() !== '') {
      sessionId = generateId('ses', ledger.ledgerPrefix);
      goal = opts.goal;
      newSession = true;
    } else {
      throw usageError('缺少 goal（或使用 --continue 继续最近的会话）');
    }
    if (typeof goal !== 'string' || goal.trim() === '') throw usageError('goal 不能为空');

    const sessionRuns = afterRecovery.filter((e) => e.type === 'run.started' && e.sessionId === sessionId);
    const previousRunId = sessionRuns.length > 0 ? sessionRuns[sessionRuns.length - 1].runId : null;
    const resumed = previousRunId !== null;
    // 续跑时 goal 以 session.started 为准（若存在）。
    if (!newSession && sessionById.has(sessionId)) goal = sessionById.get(sessionId).data.goal;
    let modeInit = resolveModeState(ledger.readAll(), config, { globalLayer, fork: forkCtx });
    const explicitStartupModes = Array.isArray(opts.modes)
      ? opts.modes.filter((x) => typeof x === 'string')
      : typeof opts.mode === 'string'
        ? [opts.mode]
        : null;
    if (explicitStartupModes) {
      const norm = [...new Set(explicitStartupModes)].sort();
      emit(
        'mode.switched',
        { modes: norm, trigger: 'startup', reason: 'startup', createdAt: new Date().toISOString() },
        { sessionId, runId: null, fsync: true },
      );
      modeInit = resolveModeState(ledger.readAll(), config, { globalLayer, fork: forkCtx });
    }
    const activeModes = modeInit.activeModes;
    const previousRunEnd = previousRunId ? afterRecovery.filter((e) => e.type === 'run.ended' && e.runId === previousRunId).at(-1) : null;
    const resumedInfo = previousRunId
      ? { sessionId, previousRunId, endStatus: previousRunEnd?.data?.status ?? 'unknown', endedAt: previousRunEnd?.ts ?? null }
      : null;
    const promptSetSha = computePromptSetSha({ events: ledger.readAll(), ws, activeModes, basePrompt });

    // M1g 续跑预算继承：只有调用方未显式给预算覆盖时，继承上一 run 的 mode/limits 与已用计数（carried）。
    // 显式预算覆盖 = 新预算（carried 从 0 开始）。仅改配置文件不影响续跑预算。
    const previousRunStart = sessionRuns.length > 0 ? sessionRuns[sessionRuns.length - 1] : null;
    let carried = null;
    if (resumed && resumeRequested) {
      const prevBudget = previousRunStart?.data?.budget;
      if (!budgetExplicit && isPlainObject(prevBudget)) {
        config.budget = {
          mode: prevBudget.mode === 'unlimited' ? 'unlimited' : 'limited',
          maxTurns: prevBudget.maxTurns ?? config.budget.maxTurns,
          maxActions: prevBudget.maxActions ?? config.budget.maxActions,
          wallClockMs: prevBudget.wallClockMs ?? config.budget.wallClockMs,
          maxTokens: prevBudget.maxTokens === undefined ? null : prevBudget.maxTokens,
        };
        const prevCarried = isPlainObject(prevBudget.carried) ? prevBudget.carried : {};
        const prevRunEvents = afterRecovery.filter((e) => e.runId === previousRunId);
        const prevTurns = prevRunEvents.filter((e) => e.type === 'turn.started').length;
        const prevActions = prevRunEvents.filter((e) => e.type === 'action.registered').length;
        const prevTokens = ledgerUsageTokens(prevRunEvents);
        let prevWall = 0;
        const endActive = Number.isFinite(previousRunEnd?.data?.activeWallMs) ? previousRunEnd.data.activeWallMs : null;
        if (endActive !== null) {
          prevWall = Math.max(0, endActive);
        } else {
          // 崩溃后恢复追加的 interrupted run.ended 没有 activeWallMs；用该 run 最后一个
          // checkpoint 的单调活跃时长，绝不把停机间隔算进 carried 墙钟。
          const cp = prevRunEvents.filter((e) => e.type === 'ledger.checkpoint' && Number.isFinite(e.data?.activeWallMs)).at(-1);
          if (cp) prevWall = Math.max(0, cp.data.activeWallMs);
          else if (previousRunStart?.ts && previousRunEnd?.ts) {
            const a = Date.parse(previousRunStart.ts);
            const b = Date.parse(previousRunEnd.ts);
            if (Number.isFinite(a) && Number.isFinite(b)) prevWall = Math.max(0, b - a);
          }
        }
        carried = {
          turns: (Number.isFinite(prevCarried.turns) ? prevCarried.turns : 0) + prevTurns,
          actions: (Number.isFinite(prevCarried.actions) ? prevCarried.actions : 0) + prevActions,
          wallClockMs: (Number.isFinite(prevCarried.wallClockMs) ? prevCarried.wallClockMs : 0) + prevWall,
          tokens: (Number.isFinite(prevCarried.tokens) ? prevCarried.tokens : 0) + prevTokens,
        };
      } else {
        carried = { turns: 0, actions: 0, wallClockMs: 0, tokens: 0 };
      }
    }

    // M1e：认领 host 的启动命令（session.new / run.resume）。先解析（budget 覆盖需在快照前生效），
    // 等 session.started 之后再写 human.command / human.hint 并移入 processed。
    const launchClaims = [];
    {
      const hdir = path.join(dataDir, 'human');
      let names = [];
      try {
        names = fs.readdirSync(hdir).filter((n) => /^cmd-\d{16}-[0-9a-f]{8}\.json$/.test(n)).sort();
      } catch {
        names = [];
      }
      for (const n of names) {
        let obj;
        try {
          const st = fs.lstatSync(path.join(hdir, n));
          if (!st.isFile() || st.isSymbolicLink()) continue;
          obj = JSON.parse(fs.readFileSync(path.join(hdir, n), 'utf8'));
        } catch {
          continue;
        }
        if (!isPlainObject(obj) || !['session.new', 'run.resume'].includes(obj.kind)) continue;
        if (!validateHumanObject(obj).ok) continue;
        if (obj.kind === 'session.new') {
          if (opts.continue) continue;
          if (!newSession || obj.payload.goal !== goal) continue;
        } else {
          if (newSession) continue;
          if (obj.payload.sessionId !== undefined && obj.payload.sessionId !== sessionId) continue;
        }
        const prov = provenanceOf(obj);
        launchClaims.push({ file: path.join(hdir, n), name: n, obj, prov });
        if (obj.kind === 'run.resume' && isPlainObject(obj.payload.budget) && Object.keys(obj.payload.budget).length > 0) {
          const b = obj.payload.budget;
          const nb = {};
          if (b.mode !== undefined) {
            const m = String(b.mode).toLowerCase();
            nb.mode = m === 'infinite' ? 'unlimited' : m;
            if (nb.mode !== 'limited' && nb.mode !== 'unlimited') throw usageError(`run.resume.budget.mode 不支持：${JSON.stringify(b.mode)}`);
          }
          for (const [f, fn] of [
            ['maxTurns', assertInt],
            ['maxActions', assertInt],
            ['wallClockMs', assertPos],
          ]) {
            if (b[f] !== undefined) nb[f] = fn(b[f], `budget.${f}`);
          }
          if (b.maxTokens !== undefined) nb.maxTokens = b.maxTokens === null ? null : assertInt(b.maxTokens, 'budget.maxTokens');
          config.budget = { ...config.budget, ...nb };
          carried = { turns: 0, actions: 0, wallClockMs: 0, tokens: 0 };
        }
      }
    }

    // 配置快照与 configSha（锁内写，供审计；记录续跑继承后的生效预算）。
    const configSha = sha256Tag(canonicalize(config));
    const snapshotPath = path.join(dataDir, 'config.effective.json');
    const snapshotTmp = `${snapshotPath}.${process.pid}.${randomHex(4)}.tmp`;
    const snapshotFd = fs.openSync(snapshotTmp, 'w');
    try {
      fs.writeFileSync(snapshotFd, `${canonicalize(config)}\n`, 'utf8');
      fs.fsyncSync(snapshotFd);
    } finally {
      fs.closeSync(snapshotFd);
    }
    fs.renameSync(snapshotTmp, snapshotPath);

    const channel = opts.channel === 'inbox' ? 'inbox' : 'cli';
    const modelName = config.model.model || model.model || model.name || 'unknown';

    if (newSession) {
      emit(
        'session.started',
        {
          goal,
          createdBy: forkCtx ? 'fork' : 'human',
          channel,
          ...(forkCtx
            ? {
                originFork: {
                  forkId: forkCtx.forkId,
                  parentRef: forkCtx.manifest?.parentRef ?? null,
                  snapshotSha: forkCtx.snapshotSha ?? forkCtx.manifest?.snapshotSha ?? null,
                  globalHeadRef: forkCtx.globalHeadRef ?? null,
                  ...(forkCtx.originForkRef ? { ref: forkCtx.originForkRef } : {}),
                },
              }
            : {}),
        },
        { actor: { kind: 'human', id: channel }, sessionId, runId: null, fsync: true },
      );
    }

    for (const c of launchClaims) {
      const o = c.obj;
      emit(
        'human.command',
        {
          commandId: o.commandId,
          kind: o.kind,
          payload: o.payload,
          channel: c.prov.channel,
          source: o.source ?? (c.prov.channel === 'ui' ? 'ui' : 'file'),
          verified: false,
          result: 'applied',
        },
        { actor: { kind: 'human', id: 'human' }, sessionId, runId: null, fsync: true },
      );
      if (o.kind === 'run.resume' && isPlainObject(o.payload.hint) && typeof o.payload.hint.text === 'string' && o.payload.hint.text.trim() !== '') {
        emit(
          'human.hint',
          {
            kind: o.payload.hint.hintKind ?? 'directive',
            text: o.payload.hint.text,
            persistence: o.payload.hint.persistence ?? 'session',
            delivery: 'steer',
            channel: c.prov.channel,
            source: o.source ?? (c.prov.channel === 'ui' ? 'ui' : 'file'),
            verified: false,
            commandId: o.commandId,
          },
          { actor: { kind: 'human', id: 'human' }, sessionId, runId: null, fsync: true },
        );
      }
      try {
        fs.mkdirSync(path.join(dataDir, 'human', 'processed'), { recursive: true });
        fs.renameSync(c.file, path.join(dataDir, 'human', 'processed', c.name));
      } catch {
        /* 认领后移动失败：文件保留会被再次看到，但由于已写 human.command（commandId 幂等）不会重复落事件 */
      }
    }

    for (const h of normalizedHints) {
      const hintChannel = h.channel ?? channel;
      emit(
        'human.hint',
        {
          kind: h.kind,
          text: h.text,
          persistence: h.persistence,
          channel: hintChannel,
          verified: h.channel === undefined ? hintChannel === 'cli' : h.verified,
          ...(h.refs ? { refs: h.refs } : {}),
        },
        { actor: { kind: 'human', id: hintChannel }, sessionId, runId: null, fsync: true },
      );
    }

    const runModelWarnings = [];
    for (const w of [...(config.model.warnings ?? []), ...(config.warnings ?? [])]) {
      const key = `${w?.code ?? ''}|${w?.field ?? ''}`;
      if (!runModelWarnings.some((x) => `${x?.code ?? ''}|${x?.field ?? ''}` === key)) runModelWarnings.push(w);
    }
    const fallbackConfigBrief = {
      enabled: config.model.fallback.enabled,
      sticky: config.model.fallback.sticky,
      profiles: config.model.fallback.profiles.map((p) => ({
        name: p.name,
        provider: p.provider,
        model: p.model,
        baseUrl: p.baseUrl,
        contextWindow: p.contextWindow,
        effectiveContextWindow: p.effectiveContextWindow,
        maxOutputTokens: p.maxOutputTokens,
        effectiveMaxOutputTokens: p.effectiveMaxOutputTokens,
        vision: p.vision,
        capability: p.capability,
        warnings: p.warnings,
      })),
    };
    emit(
      'run.started',
      {
        goal,
        parentRunId: null,
        previousRunId,
        resumed,
        workspace: eventPath(ws),
        workspaceId: ledger.workspaceId,
        platform: process.platform,
        nodeVersion: process.version,
        bashPath: eventPath(bashInfo.path),
        configSha,
        promptSetSha,
        model: modelName,
        contextWindow: config.model.effectiveContextWindow,
        maxOutputTokens: config.model.effectiveMaxOutputTokens,
        modelConfig: {
          provider: config.model.provider,
          model: config.model.model,
          baseUrl: config.model.baseUrl,
          contextWindow: config.model.contextWindow,
          maxOutputTokens: config.model.maxOutputTokens,
          maxTokens: config.model.maxTokens,
          effectiveContextWindow: config.model.effectiveContextWindow,
          effectiveMaxOutputTokens: config.model.effectiveMaxOutputTokens,
          effectiveMaxTokens: config.model.effectiveMaxTokens,
          stream: config.model.stream,
          streamFallback: config.model.streamFallback,
          connectTimeoutMs: config.model.connectTimeoutMs,
          idleTimeoutMs: config.model.idleTimeoutMs,
          effectiveConnectTimeoutMs: config.model.effectiveConnectTimeoutMs,
          effectiveIdleTimeoutMs: config.model.effectiveIdleTimeoutMs,
          ignoredTimeouts: config.model.ignoredTimeouts,
          totalTimeoutMs: config.model.totalTimeoutMs,
          maxStreamBytes: config.model.maxStreamBytes,
          retry: config.model.retry,
          fallback: fallbackConfigBrief,
          vision: config.model.vision,
          reasoning: config.model.reasoning,
          capability: config.model.capability,
          source: config.model.source,
          credentialMode: config.model.credentialMode ?? 'none',
          warnings: runModelWarnings,
        },
        budget: {
          mode: config.budget.mode,
          maxTurns: config.budget.maxTurns,
          maxActions: config.budget.maxActions,
          wallClockMs: config.budget.wallClockMs,
          maxTokens: config.budget.maxTokens,
          ...(carried ? { carried } : {}),
        },
        activeModes,
        globalHead:
          globalLayer.status === 'ok' && globalLayer.head
            ? { ledgerId: globalLayer.head.ledgerId, seq: globalLayer.head.seq, hash: globalLayer.head.hash }
            : null,
        globalStatus: globalLayer.status,
      },
      { sessionId, runId, fsync: true },
    );

    // M1c：启动对账 + 自动扫描（run.started 之后、boot.digest 之前；fork 子账本跳过）。
    const maintenanceCtx = () => ({
      ws,
      ledger,
      emit,
      config,
      events: () => ledger.readAll(),
      sessionId,
      runId,
      globalLayer,
      now: Date.now(),
    });
    try {
      await runPromotionMaintenance(maintenanceCtx());
    } catch {
      /* 晋升失败/全局锁忙不阻塞主循环 */
    }

    const startMs = clock.now();
    const elapsed = () => Math.max(0, clock.now() - startMs);

    // M1b：checkpoint 辅助（每 checkpointEvery 事件；run.ended 后必写）
    const readLastCheckpointSeq = () => {
      let s = -1;
      for (const e of ledger.readAll()) {
        if (e.type === 'ledger.checkpoint' && Number.isInteger(e.data?.upToSeq)) s = e.data.upToSeq;
      }
      return s;
    };
    const writeLedgerCheckpoint = () => {
      const all = ledger.readAll();
      const last = all[all.length - 1];
      if (!last) return null;
      if (readLastCheckpointSeq() === last.seq) return null;
      return emit(
        'ledger.checkpoint',
        { upToSeq: last.seq, upToHash: last.hash, eventCount: last.seq + 1, createdAt: new Date().toISOString(), activeWallMs: elapsed() },
        { sessionId, runId, fsync: true },
      );
    };
    const maybeCheckpoint = () => {
      const every = config.civilization.checkpointEvery;
      if (!(every > 0)) return;
      const all = ledger.readAll();
      const last = all[all.length - 1];
      if (!last) return;
      if (last.seq - readLastCheckpointSeq() >= every) writeLedgerCheckpoint();
    };
    const syncMemoryNow = () => {
      try {
        const memRes = syncMemorySnapshot({ ws, events: ledger.readAll(), ledgerPrefix: ledger.ledgerPrefix, config });
        if (memRes && memRes.ok === false) {
          process.stderr.write(`记忆快照失败（不阻塞 run）：${memRes.error ?? 'unknown'}\n`);
          return null;
        }
        const memData = memRes?.data ?? null;
        if (memData) {
          emit('memory.updated', memData, { sessionId, runId, fsync: true });
          return memData;
        }
      } catch {
        /* 记忆快照失败不阻塞主循环 */
      }
      return null;
    };

    // M1b：记忆快照（有变化才写）→ boot.digest（必须在首个 turn.started 之前）
    syncMemoryNow();
    let bootEvent = null;
    let bootResult = null;
    let lastAssembly = null;
    {
      const eventsBeforeBoot = ledger.readAll();
      const ledgerHead = ledger.head();
      bootResult = buildBootDigest({
        ws,
        events: eventsBeforeBoot,
        config,
        basePrompt,
        goal,
        sessionId,
        runId,
        activeModes,
        rawModes: modeInit.rawModes,
        undefinedModes: modeInit.undefinedModes,
        retiredModes: modeInit.retiredModes,
        globalLayer,
        fork: forkCtx,
        ledgerHead,
        resumed: resumedInfo,
      });
      bootEvent = emit('boot.digest', bootDigestEventData(bootResult), { sessionId, runId, fsync: true });
      lastAssembly = {
        sig: JSON.stringify(bootResult.sections.filter((s) => s.name !== 'state').map((s) => [s.name, s.sha256])),
        hashes: Object.fromEntries(bootResult.sections.map((s) => [s.name, s.sha256])),
        promptSetSha: bootResult.promptSetSha,
        memorySnapshotId: bootResult.injected?.memorySnapshotId ?? null,
        experienceKey: JSON.stringify([
          ...(bootResult.injected?.experiences?.normal ?? []),
          ...(bootResult.injected?.experiences?.auto ?? []),
        ]),
        modesKey: JSON.stringify(activeModes),
        seq: bootEvent.seq,
      };
    }
    maybeCheckpoint();

    // turnsUsed/actionsUsed/tokensUsed 记录本 run 的计数；续跑继承的 carried 单独计入预算判定与展示。
    let turnsUsed = 0;
    let actionsUsed = 0;
    let tokensUsed = 0;
    const carriedTurns = carried?.turns ?? 0;
    const carriedActions = carried?.actions ?? 0;
    const carriedTokens = carried?.tokens ?? 0;
    const carriedWallMs = carried?.wallClockMs ?? 0;
    const activeWallMs = () => carriedWallMs + elapsed();
    const totalTurnsUsed = () => carriedTurns + turnsUsed;
    const totalActionsUsed = () => carriedActions + actionsUsed;
    const totalTokensUsed = () => carriedTokens + tokensUsed;
    let compactionsDone = 0;
    let summaryTokensUsed = 0;
    let summaryModelCount = 0;
    let summaryCallAttempts = 0;
    let deterministicCount = 0;
    let summaryBudgetReported = false;

    const existingEvidenceIds = new Set(
      ledger.readAll().filter((e) => e.type === 'evidence.recorded').map((e) => e.data.evidenceId),
    );
    const existingActionIds = new Set(
      ledger.readAll().filter((e) => e.type === 'action.registered').map((e) => e.data.actionId),
    );

    // ---- M1f：fork 子内核控制通道 / 心跳 / 结果 ----
    const forkDir = forkCtx?.forkDir ?? null;
    const consumedForkControls = new Set(ledger.readAll().filter((e) => e.type === 'fork.control').map((e) => e.data?.controlId));
    let forkControlStop = null;
    const forkStatusFile = () => path.join(ws, '.rsi', 'fork', 'status.json');
    const writeForkStatusFile = (state, extra = {}) => {
      if (!forkCtx) return;
      try {
        const head = ledger.head();
        const obj = {
          forkId: forkCtx.forkId,
          pid: process.pid,
          processStartId: selfProcessStartId(),
          sessionId,
          runId,
          seq: head.seq,
          head: { seq: head.seq, id: head.id, hash: head.hash },
          state,
          updatedAt: new Date().toISOString(),
          ...extra,
        };
        const file = forkStatusFile();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.${randomHex(4)}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`, 'utf8');
        fs.renameSync(tmp, file);
      } catch {
        /* 状态文件是派生心跳，写失败不阻塞主循环 */
      }
    };
    const pollForkControlNow = () => {
      if (!forkCtx) return forkControlStop;
      try {
        if (fs.existsSync(path.join(ws, '.rsi', 'fork', 'archived.json')) && !forkControlStop) {
          forkControlStop = { reason: 'fork.archived', kind: 'archive', pause: false };
        }
      } catch {
        /* ignore */
      }
      if (forkDir) {
        for (const c of listControlFiles(forkDir)) {
          const cid = c.obj.controlId;
          if (consumedForkControls.has(cid)) continue;
          consumedForkControls.add(cid);
          try {
            emit(
              'fork.control',
              {
                controlId: cid,
                kind: c.obj.kind,
                requestedBy: c.obj.requestedBy ?? null,
                consumedAt: new Date().toISOString(),
                ...(c.obj.reason ? { reason: c.obj.reason } : {}),
              },
              { sessionId, runId, fsync: true },
            );
          } catch {
            /* 账本写失败由主循环处理 */
          }
          if (c.obj.kind === 'stop' || c.obj.kind === 'archive') {
            if (!forkControlStop) {
              forkControlStop = {
                reason: c.obj.reason ?? (c.obj.kind === 'archive' ? 'fork.archived' : 'fork.stop'),
                kind: c.obj.kind,
                controlId: cid,
                pause: false,
              };
            }
          } else if (c.obj.kind === 'pause') {
            if (!forkControlStop) {
              forkControlStop = { reason: 'fork.paused', kind: 'pause', controlId: cid, pause: true };
            }
          }
        }
      }
      return forkControlStop;
    };
    if (forkCtx) {
      writeForkStatusFile('running');
      forkHeartbeatTimer = setInterval(() => {
        pollForkControlNow();
        writeForkStatusFile('running');
      }, Math.max(100, config.fork?.heartbeatIntervalMs ?? 5000));
      if (typeof forkHeartbeatTimer.unref === 'function') forkHeartbeatTimer.unref();
    }

    const compactionCfg = config.compaction;
    const summaryAdapter =
      opts.summaryModel && typeof opts.summaryModel.complete === 'function' ? opts.summaryModel : model;

    let m1a = null;
    const finish = async (status, extra = {}) => {
      if (forkHeartbeatTimer) {
        clearInterval(forkHeartbeatTimer);
        forkHeartbeatTimer = null;
      }
      let finalStatus = status;
      let finalExtra = extra;
      if (m1a) {
        if (status === 'cancelled') {
          await m1a.stopOnlyBoundary();
          await m1a.cancelBoundary();
        } else {
          const b = await m1a.boundary({ atRunEnd: true });
          if (b.stop) {
            finalStatus = 'cancelled';
            finalExtra = { reason: 'human_stop' };
          }
        }
      }
      // run 结束前：晋升对账/自动扫描（run.ended 之前）
      try {
        await runPromotionMaintenance({
          ws,
          ledger,
          emit,
          config,
          events: () => ledger.readAll(),
          sessionId,
          runId,
          globalLayer,
          now: Date.now(),
        });
      } catch {
        /* 不阻塞收尾 */
      }
      if (forkCtx) {
        try {
          const stop = pollForkControlNow();
          if (stop && ['idle', 'budget', 'paused'].includes(finalStatus)) {
            finalStatus = 'cancelled';
            finalExtra = { ...finalExtra, reason: stop.reason };
          }
        } catch {
          /* ignore */
        }
        try {
          const allFork = ledger.readAll();
          const artifacts = [];
          const fTools = projectTools(allFork);
          for (const [name, t] of Object.entries(fTools)) {
            for (const [ver, v] of Object.entries(t.versions ?? {})) {
              if (v.active && (v.phase === 'trial' || v.phase === 'stable')) {
                artifacts.push({ kind: 'tool', name, version: ver, state: v.phase, manifestSha: v.manifestSha256 ?? null, filesSha: v.filesSha256 ?? null });
              }
            }
          }
          try {
            const fExp = projectExperienceState(allFork, { ws, globalLayer, fork: forkCtx, ledgerId: ledger.ledgerId });
            for (const e of fExp.experiences) {
              if (e.layer === 'workspace' && e.state === 'active' && e.evidenceValid) artifacts.push({ kind: 'experience', experienceId: e.experienceId });
            }
          } catch {
            /* ignore */
          }
          const seenModes = new Map();
          for (const e of allFork) {
            if (e.type === 'mode.registered' && typeof e.data?.name === 'string') seenModes.set(e.data.name, e);
            else if (e.type === 'mode.retired' && typeof e.data?.name === 'string') seenModes.delete(e.data.name);
          }
          for (const [name, e] of seenModes) artifacts.push({ kind: 'mode', name, definitionSha: e.data?.definitionSha256 ?? null });
          const claims = allFork.filter((e) => e.type === 'claim.recorded').map((e) => e.data.claimId);
          const evidenceIds = allFork.filter((e) => e.type === 'evidence.recorded').map((e) => e.data.evidenceId);
          const resultStatus = finalStatus === 'paused' ? 'cancelled' : finalStatus;
          const maxBytes = config.fork?.resultSummaryBytes ?? 2048;
          let summary = String(finalExtra.finalText ?? finalExtra.reason ?? '').trim();
          if (Buffer.byteLength(summary, 'utf8') > maxBytes) {
            let out = '';
            let bytes = 0;
            for (const ch of summary) {
              const b = Buffer.byteLength(ch, 'utf8');
              if (bytes + b > maxBytes - 3) break;
              out += ch;
              bytes += b;
            }
            summary = `${out}...`;
          }
          const headBeforeEnd = ledger.head();
          emit(
            'fork.result',
            {
              runId,
              status: resultStatus,
              summary: summary || (finalExtra.finalText ? '' : String(finalExtra.reason ?? '')),
              claims,
              evidenceIds,
              artifacts,
              usage: { turns: turnsUsed, actions: actionsUsed, wallClockMs: Math.round(elapsed()), tokens: tokensUsed, budgetMode: config.budget.mode },
              head: { seq: headBeforeEnd.seq, id: headBeforeEnd.id, hash: headBeforeEnd.hash },
            },
            { actor: { kind: 'kernel', id: 'fork' }, sessionId, runId, fsync: true },
          );
        } catch (err) {
          try {
            fs.appendFileSync(path.join(ws, '.rsi', 'fork', 'child.log'), `fork.result failed: ${err?.stack ?? err}\n`);
          } catch {
            /* ignore */
          }
        }
      }
      const endData = { status: finalStatus, activeWallMs: elapsed() };
      if (finalExtra.reason !== undefined) endData.reason = sanitizeSecretText(finalExtra.reason, config);
      if (finalExtra.finalMessageSeq !== undefined) endData.finalMessageSeq = finalExtra.finalMessageSeq;
      const endEv = emit('run.ended', endData, { sessionId, runId, fsync: true });
      if (forkCtx) writeForkStatusFile(finalStatus === 'idle' || finalStatus === 'budget' ? 'completed' : finalStatus, { lastError: endData.reason ?? null });
      let checkpointEv = null;
      try {
        checkpointEv = writeLedgerCheckpoint();
      } catch {
        /* 账本不可写时不阻塞结果返回 */
      }
      const result = {
        status: finalStatus,
        reason: endData.reason,
        finalMessageSeq: finalExtra.finalMessageSeq,
        finalText: finalExtra.finalText ?? '',
        runId,
        sessionId,
        turns: turnsUsed,
        actions: actionsUsed,
        recoveredActions: recovery.recoveredActions,
        skippedActions: recovery.skippedActions,
        ledgerHead: ledger.head(),
        runEndedSeq: endEv.seq,
        activeWallMs: endData.activeWallMs,
        budgetMode: config.budget.mode,
        tokens: tokensUsed,
        budget: {
          mode: config.budget.mode,
          maxTurns: config.budget.maxTurns,
          maxActions: config.budget.maxActions,
          wallClockMs: config.budget.wallClockMs,
          maxTokens: config.budget.maxTokens,
          ...(carried ? { carried } : {}),
        },
        ...(checkpointEv ? { checkpointSeq: checkpointEv.seq } : {}),
      };
      if (compactionsDone > 0) result.compactions = compactionsDone;
      return result;
    };

    const checkBudget = (phase) => {
      if (config.budget.mode === 'unlimited') return null;
      if (totalTurnsUsed() >= config.budget.maxTurns) return { kind: 'turns', limit: config.budget.maxTurns, used: totalTurnsUsed() };
      if (totalActionsUsed() >= config.budget.maxActions) return { kind: 'actions', limit: config.budget.maxActions, used: totalActionsUsed() };
      const e = activeWallMs();
      if (e >= config.budget.wallClockMs) return { kind: 'wallClock', limit: config.budget.wallClockMs, used: e };
      if (config.budget.maxTokens !== null && totalTokensUsed() >= config.budget.maxTokens) {
        return { kind: 'tokens', limit: config.budget.maxTokens, used: totalTokensUsed() };
      }
      void phase;
      return null;
    };
    const checkActionBudget = () => {
      if (config.budget.mode === 'unlimited') return null;
      if (totalActionsUsed() >= config.budget.maxActions) return { kind: 'actions', limit: config.budget.maxActions, used: totalActionsUsed() };
      const e = activeWallMs();
      if (e >= config.budget.wallClockMs) return { kind: 'wallClock', limit: config.budget.wallClockMs, used: e };
      return null;
    };
    const checkTokenBudget = () => {
      if (config.budget.mode === 'unlimited') return null;
      if (config.budget.maxTokens !== null && totalTokensUsed() >= config.budget.maxTokens) {
        return { kind: 'tokens', limit: config.budget.maxTokens, used: totalTokensUsed() };
      }
      return null;
    };
    const stopForBudget = async (b) => {
      emit('budget.exhausted', { limit: b.limit, used: b.used, kind: b.kind }, { sessionId, runId, fsync: true });
      return await finish('budget', { reason: `预算耗尽：kind=${b.kind} limit=${b.limit} used=${b.used}` });
    };

    const readBlobText = makeBlobReader(ws);

    // ---- M0.5 上下文装配与压缩 -------------------------------------------
    // 每轮都从账本重建 system/messages：压缩只替换对话层，硬信息由系统段重建，
    // 因此「实时发送」=「从账本重放」，可复现由构造保证（§7.4）。
    const buildSystem = (events) => {
      const modeState = resolveModeState(events, config, { globalLayer, fork: forkCtx });
      return buildBootDigest({
        ws,
        events,
        config,
        basePrompt,
        goal,
        sessionId,
        runId,
        activeModes: modeState.activeModes,
        rawModes: modeState.rawModes,
        undefinedModes: modeState.undefinedModes,
        retiredModes: modeState.retiredModes,
        globalLayer,
        fork: forkCtx,
        ledgerHead: bootEvent?.data?.ledgerHead ?? ledger.head(),
        fixed: bootEvent
          ? {
              ledgerHead: bootEvent.data.ledgerHead,
              globalHead: bootEvent.data.globalHead,
              globalStatus: bootEvent.data.globalStatus,
              resumed: bootEvent.data.resumed,
            }
          : {},
      });
    };

    const refreshView = () => {
      const events = ledger.readAll();
      const facts = projectHardFacts(events, { sessionId, runId });
      const sys = buildSystem(events);
      return {
        events,
        facts,
        system: sys.system,
        sections: sys.sections,
        systemSha256: sys.systemSha256,
        promptSetSha: sys.promptSetSha,
        basePromptSha: sys.basePromptSha,
        activeModes: sys.activeModes,
        activeAddenda: sys.activeAddenda,
        injected: sys.injected,
        messages: assembleRunMessages(events, { runId, sessionId, config, workspace: ws, vision: config.model.vision === true }),
      };
    };

    const nonStateSig = (sections) =>
      JSON.stringify(sections.filter((s) => s.name !== 'state').map((s) => [s.name, s.sha256]));
    const makeAssemblyState = (view, seq) => ({
      sig: nonStateSig(view.sections),
      hashes: Object.fromEntries(view.sections.map((s) => [s.name, s.sha256])),
      promptSetSha: view.promptSetSha,
      memorySnapshotId: view.injected?.memorySnapshotId ?? null,
      experienceKey: JSON.stringify([
        ...(view.injected?.experiences?.normal ?? []),
        ...(view.injected?.experiences?.auto ?? []),
      ]),
      modesKey: JSON.stringify(view.activeModes ?? []),
      seq,
    });
    const assemblyReason = (view) => {
      if (!lastAssembly) return 'hint';
      if (JSON.stringify(view.activeModes ?? []) !== lastAssembly.modesKey) return 'mode';
      if (view.promptSetSha !== lastAssembly.promptSetSha) {
        const rollback = ledger
          .readAll()
          .some((e) => e.seq > lastAssembly.seq && e.type === 'prompt.applied' && e.data?.action === 'rollback');
        return rollback ? 'rollback' : 'prompt.applied';
      }
      const hashes = Object.fromEntries(view.sections.map((s) => [s.name, s.sha256]));
      if (hashes.memory !== lastAssembly.hashes.memory) return 'memory';
      if (hashes['experience-index'] !== lastAssembly.hashes['experience-index'] || hashes.tools !== lastAssembly.hashes.tools) return 'experience';
      if (hashes.modes !== lastAssembly.hashes.modes) return 'mode';
      return 'hint';
    };

    const measure = (view, calibration) =>
      effectiveTokens({ system: view.system, messages: view.messages, tools: toolsForRun, calibration });

    const computeCalibration = (events) =>
      calibrationFromEvents(events, {
        runId,
        assemble: (cutoffSeq) => {
          const partial = events.filter((e) => e.seq < cutoffSeq);
          return {
            system: buildSystem(partial).system,
            messages: assembleRunMessages(partial, { runId, sessionId, config, workspace: ws, vision: config.model.vision === true }),
            tools: toolsForRun,
          };
        },
      });

    const isContextOverflow = (err) => {
      return isContextOverflowError(err);
    };

    const lastCompactionOf = (events) => {
      const runEvents = events.filter((e) => e.runId === runId);
      return validateCompactionChain(runEvents).valid.at(-1) ?? null;
    };

    const callSummaryModel = async (prompt) => {
      if (opts.signal?.aborted) return { cancelled: true };
      // M1g：摘要调用不再使用 30s 总生成计时器；流式连接/idle/可选 total 由适配器 watchdog 负责。
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      if (opts.signal) {
        if (opts.signal.aborted) ac.abort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      const stopPoll = setInterval(() => {
        try {
          if (!ac.signal.aborted && m1a && m1a.hasPendingStop()) ac.abort();
        } catch {
          /* ignore */
        }
      }, 250);
      const startedAt = clock.now();
      const usageOf = (u) => {
        if (!isPlainObject(u)) return null;
        const input = Number.isFinite(u.input) ? u.input : Number.isFinite(u.prompt_tokens) ? u.prompt_tokens : null;
        const output = Number.isFinite(u.output) ? u.output : Number.isFinite(u.completion_tokens) ? u.completion_tokens : null;
        if (input === null && output === null) return null;
        return copyUsageExtras(u, { input: input ?? 0, output: output ?? 0 });
      };
      try {
        const res = await summaryAdapter.complete(
          {
            system: prompt.system,
            messages: prompt.messages,
            tools: [],
            maxOutputTokens: prompt.maxOutputTokens,
            approximateInputTokens: estTokens(prompt.system) + prompt.messages.reduce((n, m) => n + estTokens(m.content), 0),
          },
          { signal: ac.signal },
        );
        if (opts.signal?.aborted || (m1a && m1a.hasPendingStop())) return { cancelled: true };
        const raw = isPlainObject(res) ? res : {};
        const usage = normalizeUsage(raw.usage);
        return {
          ok: true,
          text: typeof raw.text === 'string' ? raw.text : '',
          usage,
          callMs: Math.max(0, clock.now() - startedAt),
          modelName: typeof summaryAdapter.model === 'string' ? summaryAdapter.model : summaryAdapter.name ?? modelName,
        };
      } catch (err) {
        if (opts.signal?.aborted || (m1a && m1a.hasPendingStop()) || err?.name === 'AbortError') return { cancelled: true };
        const failureKind = typeof err?.kind === 'string' && err.kind ? err.kind : err?.name === 'AbortError' ? 'timeout' : 'model_error';
        // 适配器若在错误上附带 usage（或 OpenAI 风格 response.usage），记下实际值；否则后续按保守估算记。
        const usage = usageOf(err?.usage) ?? usageOf(err?.response?.usage) ?? null;
        return { ok: false, failureKind, error: err, callMs: Math.max(0, clock.now() - startedAt), usage };
      } finally {
        clearInterval(stopPoll);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const emitSummaryFailed = (error, failureKind, extra = {}) => {
      const data = {
        turn: turnsUsed + 1,
        attempt: 1,
        purpose: 'summary',
        retryable: Boolean(error?.retryable),
        errorKind: typeof error?.kind === 'string' && error.kind ? error.kind : failureKind,
        message: sanitizeSecretText(error?.message ?? `摘要调用失败（${failureKind}）`, config),
        ...extra,
      };
      if (Number.isInteger(error?.httpStatus)) data.httpStatus = error.httpStatus;
      emit('model.call.failed', data, { sessionId, runId, fsync: true });
    };

    const PLAN_FAILURE_KIND = {
      'no-new-actions': 'no_new_actions',
      'prefix-too-short': 'prefix_too_short',
      'no-turn-boundary': 'no_turn_boundary',
      'covers-run-ended': 'covers_run_ended',
      'empty-run': 'empty_run',
      'not-needed': 'not_needed',
    };
    const actualOrEstimate = (usage, estimate) => {
      const input = Number(usage?.input);
      const output = Number(usage?.output);
      if (Number.isFinite(input) && Number.isFinite(output) && input + output > 0) {
        return copyUsageExtras(usage, { input, output });
      }
      return { input: estimate.input, output: estimate.output };
    };

    /**
     * 执行一次压缩（L1–L4）。成功返回新的 view/effective，失败返回失败原因交给阶梯降级。
     * 只写 context.compacted（模型调用失败时另写 model.call.failed{purpose:"summary"}）。
     * 摘要失败/校验失败/超时的成本也入账：有实际 usage 记实际，没有按 prompt 估算 + 输出上限保守记，
     * 并计入 maxPerRun（尝试次数）与 maxSummaryTokensPerRun。
     */
    const performCompaction = async ({ level, trigger, effective, calibration, view, force, failureKind: inheritedFailure }) => {
      try {
        const runEvents = view.events.filter((e) => e.runId === runId);
        const plan = planCompaction({
          events: runEvents,
          runId,
          config,
          effective,
          level,
          force,
          ledgerPrefix: ledger.ledgerPrefix,
        });
        if (!plan || !plan.needed) {
          const reason = plan?.reason ?? 'not-needed';
          return { ok: false, reason, failureKind: PLAN_FAILURE_KIND[reason] ?? reason, planFailed: true };
        }

        const facts = view.facts;
        const previous = lastCompactionOf(view.events);
        const previousSummary = typeof previous?.data?.summary === 'string' ? previous.data.summary : '';
        let digest = '';
        let digestError = null;
        try {
          digest = buildDigest({
            events: runEvents,
            fromSeq: plan.coveredFromSeq,
            toSeq: plan.coveredToSeq,
            config,
            hardFacts: facts,
          });
        } catch (err) {
          digestError = err;
          try {
            emitSummaryFailed(err, 'digest_error', {
              message: `压缩输入构建失败：${sanitizeSecretText(err?.message ?? String(err), config)}`,
              summaryUsage: null,
              summaryCallMs: null,
            });
          } catch {
            /* 诊断写不进不阻塞 run */
          }
          if (level <= 2) return { ok: false, reason: 'digest_error', failureKind: 'digest_error' };
        }

        let method = 'deterministic';
        let summary = '';
        let failureKind = inheritedFailure ?? null;
        let summaryModelName = null;
        let summaryUsage = null;
        let summaryUsageCharged = null;
        let summaryCallMs = null;
        let summaryTruncated = false;
        let summaryWarnings = [];

        if (level <= 2) {
          let skipReason = null;
          if (summaryCallAttempts >= compactionCfg.maxPerRun) {
            skipReason = 'max_per_run';
          } else {
            const prompt = buildSummaryPrompt({
              goal: facts.goal,
              constraints: facts.constraints,
              previousSummary,
              digest,
              fromSeq: plan.coveredFromSeq,
              toSeq: plan.coveredToSeq,
              config,
            });
            // prompt 自身已按 maxSummaryInputTokens 裁剪；这里再量测一次用于成本预留与断言。
            const promptTokens =
              estTokens(prompt.system) + prompt.messages.reduce((n, m) => n + estTokens(m.content), 0);
            const reserve = promptTokens + prompt.maxOutputTokens;
            if (compactionCfg.maxSummaryTokensPerRun - summaryTokensUsed < reserve) {
              if (!summaryBudgetReported) {
                emit(
                  'budget.exhausted',
                  { limit: compactionCfg.maxSummaryTokensPerRun, used: summaryTokensUsed, kind: 'summary' },
                  { sessionId, runId, fsync: true },
                );
                summaryBudgetReported = true;
              }
              skipReason = 'cost_cap';
            } else {
              summaryCallAttempts += 1;
              const call = await callSummaryModel(prompt);
              if (call.cancelled) return { cancelled: true };
              if (!call.ok) {
                const charged = actualOrEstimate(call.usage, { input: promptTokens, output: prompt.maxOutputTokens });
                summaryTokensUsed += charged.input + charged.output;
                tokensUsed += charged.input + charged.output;
                emitSummaryFailed(call.error, call.failureKind, {
                  summaryUsage: charged,
                  summaryCallMs: call.callMs ?? null,
                });
                skipReason = call.failureKind;
              } else {
                const actualUsage = normalizeUsage(call.usage);
                const checked = validateSummary(call.text, config);
                if (!checked.ok) {
                  const charged = actualOrEstimate(actualUsage, { input: promptTokens, output: prompt.maxOutputTokens });
                  summaryTokensUsed += charged.input + charged.output;
                  tokensUsed += charged.input + charged.output;
                  emitSummaryFailed(undefined, checked.reason, {
                    summaryUsage: charged,
                    summaryCallMs: call.callMs ?? null,
                    message: `摘要输出不可用（${checked.reason}）`,
                  });
                  skipReason = checked.reason;
                } else {
                  // 成功但适配器没回 usage（{0,0}）时，预算按本次 prompt 估算 + 输出上限保守记账；
                  // 事件里的 summaryUsage 仍如实保留服务端给出的实际值。
                  const zeroUsage = actualUsage.input === 0 && actualUsage.output === 0;
                  const charged = zeroUsage ? { input: promptTokens, output: prompt.maxOutputTokens } : actualUsage;
                  summaryTokensUsed += charged.input + charged.output;
                  tokensUsed += charged.input + charged.output;
                  summary = checked.text;
                  summaryTruncated = checked.truncated;
                  summaryWarnings = checked.warnings ?? [];
                  method = 'model';
                  summaryModelName = call.modelName;
                  summaryUsage = actualUsage;
                  summaryUsageCharged = charged;
                  summaryCallMs = call.callMs;
                  failureKind = null;
                }
              }
            }
          }
          if (method !== 'model') {
            return { ok: false, reason: skipReason ?? 'summary_failed', failureKind: skipReason ?? 'summary_failed' };
          }
        } else {
          if (deterministicCount >= compactionCfg.maxDeterministicPerRun) {
            return { ok: false, reason: 'max_deterministic_per_run', failureKind: 'max_deterministic_per_run' };
          }
          summary = deterministicDigest({
            events: runEvents,
            fromSeq: plan.coveredFromSeq,
            toSeq: plan.coveredToSeq,
            config,
            hardFacts: facts,
            previousSummary,
          });
          // 确定性摘要必须带明确原因，禁止 failureKind=null 的静默降级。
          failureKind =
            inheritedFailure ??
            (trigger === 'context_overflow'
              ? 'context_overflow'
              : effective >= tokenBudget(config).usable
                ? 'hard_limit'
                : 'threshold');
        }

        if (typeof summary !== 'string' || summary === '') {
          return { ok: false, reason: 'empty_summary', failureKind: inheritedFailure ?? 'empty_summary' };
        }
        // 链式压缩：模型摘要也由内核补上「上一次摘要（保留）」，确定性摘要已内嵌（幂等）。
        const carried = carryPreviousSummary({
          summary,
          previousSummary,
          maxSummaryChars: compactionCfg.maxSummaryChars,
        });
        let summaryText = carried.text;
        if (carried.truncated) summaryTruncated = true;

        // tokensAfter 用同一渲染函数预算（事件落盘前先算）。
        const unitsAfter = buildRunUnits(runEvents, { trimPreviewChars: plan.trimPreviewChars, workspace: ws, vision: config.model.vision === true, maxImageBytes: config.image?.maxOutputBytes ?? null });
        const kept = unitsAfter.filter((u) => u.fromSeq >= plan.firstKeptSeq);
        const synthetic = {
          seq: -1,
          data: {
            summary: summaryText,
            coveredFromSeq: plan.coveredFromSeq,
            coveredToSeq: plan.coveredToSeq,
            firstKeptSeq: plan.firstKeptSeq,
          },
        };
        const messagesAfter = renderMessages({ taskText: TASK_TEXT, units: kept, compaction: synthetic });
        // 预测压缩事件落盘后的 system（账本头 seq/hash 长度固定，token 估算与真实事件一致），
        // 这样 tokensAfter 反映的是「压缩后账本头」的重建结果，而不是旧的 system。
        const predictedSystem = buildSystem([
          ...view.events,
          {
            seq: ledger.head().seq + 1,
            id: '',
            hash: `sha256:${'0'.repeat(64)}`,
            type: 'context.compacted',
            data: {},
          },
        ]).system;
        const tokensAfter = Math.max(
          1,
          effectiveTokens({ system: predictedSystem, messages: messagesAfter, tools: toolsForRun, calibration }),
        );
        const bootEvForCheckpoint = [...view.events].reverse().find((e) => e.type === 'boot.digest') ?? null;
        const bootDigestRef = bootEvForCheckpoint
          ? { ledger: 'workspace', ledgerId: ledger.ledgerId, id: bootEvForCheckpoint.id, seq: bootEvForCheckpoint.seq, hash: bootEvForCheckpoint.hash }
          : null;

        const data = {
          version: 1,
          summary: summaryText,
          summarySha256: summarySha256(summaryText),
          summaryChars: summaryText.length,
          ...(summaryTruncated ? { summaryTruncated: true } : {}),
          coveredFromSeq: plan.coveredFromSeq,
          coveredToSeq: plan.coveredToSeq,
          firstKeptSeq: plan.firstKeptSeq,
          firstKeptId: plan.firstKeptId,
          firstKeptEntryId: plan.firstKeptId,
          tokensBefore: effective,
          tokensAfter,
          estimateVersion: ESTIMATE_VERSION,
          calibration,
          method,
          trigger,
          failureKind: method === 'model' ? null : failureKind,
          summaryModel: summaryModelName,
          summaryUsage,
          ...(summaryUsageCharged ? { summaryUsageCharged } : {}),
          summaryCallMs,
          keepRecentActions: plan.keepRecentActions,
          trimPreviewChars: plan.trimPreviewChars ?? null,
          previousCompactionSeq: previous ? previous.seq : null,
          previousCompactionId: previous ? previous.id : null,
          chainDepth: previous ? (previous.data?.chainDepth ?? 0) + 1 : 1,
          checkpoint: {
            goalSeq: facts.goalSeq,
            constraintSeqs: facts.constraints.map((c) => c.seq),
            toolNames: facts.tools.map((t) => t.name),
            openIntentIds: facts.openIntents.map((i) => i.intentId),
            unknownActionIds: facts.unknownActions.map((a) => a.actionId),
            bootDigestSeq: facts.bootDigestSeq,
            bootDigestRef,
          },
          preserved: {
            goalSeq: facts.goalSeq,
            constraints: facts.constraints.length,
            tools: facts.tools.length,
            openIntents: facts.openIntents.length,
            unknownActions: facts.unknownActions.length,
            bootDigestSeq: facts.bootDigestSeq,
          },
          createdAt: new Date().toISOString(),
        };
        if (method !== 'model') data.reason = `确定性摘要（failureKind=${failureKind ?? 'unknown'}）`;
        if (summaryWarnings.length) data.warnings = summaryWarnings;

        const ev = emit('context.compacted', data, { sessionId, runId, fsync: true });
        if (method === 'model') summaryModelCount += 1;
        else deterministicCount += 1;
        compactionsDone += 1;

        // 压缩写事件后必须重建 system/facts/messages：本轮下一次请求的账本头就是新事件。
        const nextView = refreshView();
        const nextCalibration = computeCalibration(nextView.events);
        return {
          ok: true,
          event: ev,
          view: nextView,
          calibration: nextCalibration,
          effective: measure(nextView, nextCalibration),
          tokensBefore: effective,
          tokensAfter,
        };
      } catch (err) {
        if (err?.code === 'LEDGER_WRITE_FAILED') throw err;
        try {
          emitSummaryFailed(err, 'compaction_internal', {
            message: `压缩内部错误：${sanitizeSecretText(err?.message ?? String(err), config)}`,
            summaryUsage: null,
            summaryCallMs: null,
          });
        } catch {
          /* 诊断写不进不阻塞 run */
        }
        return { ok: false, reason: 'compaction_internal', failureKind: 'compaction_internal' };
      }
    };

    /** 降级阶梯：L1 模型摘要 → L2（保留 2）→ L3 确定性（保留 1）→ L4 确定性（保留 0 + 裁预览）→ L5。 */
    const runCompactionLadder = async ({ view, calibration, effective, trigger = 'threshold', forceLevel = null, force = false }) => {
      if (compactionCfg.enabled === false) return { view, calibration, effective };
      const budgetInfo = tokenBudget(config);
      if (!force && forceLevel === null && effective < budgetInfo.threshold) return { view, calibration, effective };
      let level = forceLevel ?? (effective >= budgetInfo.usable ? 3 : 1);
      let pendingFailure = null;
      for (let step = 0; step < 6; step += 1) {
        let outcome;
        try {
          outcome = await performCompaction({
            level,
            trigger,
            effective,
            calibration,
            view,
            force: force || forceLevel !== null,
            failureKind: pendingFailure,
          });
        } catch (err) {
          if (err?.code === 'LEDGER_WRITE_FAILED') throw err;
          try {
            emitSummaryFailed(err, 'compaction_internal', {
              message: `压缩内部错误：${sanitizeSecretText(err?.message ?? String(err), config)}`,
              summaryUsage: null,
              summaryCallMs: null,
            });
          } catch {
            /* ignore */
          }
          outcome = { ok: false, reason: 'compaction_internal', failureKind: 'compaction_internal' };
        }
        if (outcome.cancelled) return { cancelled: true };
        if (!outcome.ok) {
          const now = tokenBudget(config);
          // L1/L2 切点不前进、前缀不足等「计划失败」：若未到硬上限，本轮跳过压缩继续，
          // 绝不偷偷跳到 L3（保留窗口缩到 1）并产出 failureKind=null 的确定性摘要。
          if (level <= 2 && outcome.planFailed) {
            if (effective < now.usable) break;
            pendingFailure = outcome.failureKind ?? pendingFailure;
            level = 3;
            continue;
          }
          if (level <= 2) {
            if (outcome.failureKind) pendingFailure = outcome.failureKind;
            level = 3;
            continue;
          }
          if (level === 3 && effective >= now.usable) {
            pendingFailure = outcome.failureKind ?? pendingFailure;
            level = 4;
            continue;
          }
          break;
        }
        view = outcome.view;
        calibration = outcome.calibration;
        effective = outcome.effective;
        const now = tokenBudget(config);
        if (effective < now.threshold) break;
        if (level === 1) {
          level = effective >= now.usable ? 3 : 2;
          continue;
        }
        if (level === 2) {
          level = 3;
          continue;
        }
        if (level === 3) {
          if (effective >= now.usable) {
            level = 4;
            continue;
          }
          break;
        }
        break;
      }
      return { view, calibration, effective };
    };

    // ---- M1a：队列/工具/验证/claim 引擎 -----------------------------------
    m1a = createM1aEngine({
      ws,
      dataDir,
      ledger,
      config: m1aConfig,
      bashPath: bashInfo.path,
      installRoot: INSTALL_ROOT,
      sessionId,
      runId,
      emit,
      nodePath: process.execPath,
      mainConfig: config,
      basePrompt,
      globalLayer,
      fork: forkCtx,
      forkControl: async (req) => {
        const res = await applyForkOp(
          {
            workspace: ws,
            config,
            ledger,
            append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'fork' } }),
            actor: { kind: 'kernel', id: 'fork' },
            sessionId,
            runId,
            env: process.env,
            parentBudget: config.budget,
            m1aConfig,
            globalLayer,
            forkOpWaitMs: 500,
            createdBy: { kind: 'agent', id: req.origin?.agentId ?? 'main', channel: 'request' },
            requestId: req.requestId,
            requestedBy: { kind: 'agent', id: req.origin?.agentId ?? 'main' },
          },
          req.kind,
          req.payload ?? {},
        );
        return res;
      },
      pluginControl: async (pobj, prov) => {
        const appendPlugin = (type, data, opts = {}) =>
          emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'plugins' }, sessionId, runId });
        const rev = (readUiRegistryCache(ws)?.revision ?? 0) + 1;
        const pres = applyPluginHumanCommand({
          obj: pobj,
          channel: prov.channel,
          source: prov.source,
          verified: false,
          events: ledger.readAll(),
          append: appendPlugin,
          workspace: ws,
          rsiHome: config.rsiHome,
          installRoot: INSTALL_ROOT,
          registryRevision: rev,
        });
        if (pres && pres.noop) return { pending: false };
        if (pres && pres.ok) {
          try {
            rebuildUiRegistry({ workspace: ws, rsiHome: config.rsiHome, installRoot: INSTALL_ROOT, events: ledger.readAll(), append: appendPlugin, reason: pobj.kind === 'plugin.rollback' ? 'human_rollback' : 'lifecycle' });
          } catch {
            /* 注册表写失败不阻塞主循环 */
          }
        }
        return { pending: false };
      },
    });
    const bootRes = await m1a.boot();
    // M1f：父/本层内核消费 fork.* 人类命令（.rsi/human/，channel ui|file，verified:false）与对账。
    const forkHumanNow = async () => {
      try {
        const dir = path.join(dataDir, 'human');
        let names = [];
        try {
          names = fs.readdirSync(dir).filter((n) => /^cmd-\d{16}-[0-9a-f]{8}\.json$/.test(n)).sort();
        } catch {
          return;
        }
        for (const n of names) {
          const abs = path.join(dir, n);
          let obj;
          try {
            const st = fs.lstatSync(abs);
            if (!st.isFile() || st.isSymbolicLink()) continue;
            obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
          } catch {
            continue;
          }
          if (!isPlainObject(obj) || typeof obj.kind !== 'string') continue;
          if (!['fork.create', 'fork.cancel', 'fork.pause', 'fork.resume', 'fork.archive', 'merge.propose', 'fork.merge.propose'].includes(obj.kind)) continue;
          if (!validateHumanObject(obj).ok) continue;
          const commandId = obj.commandId;
          if (ledger.readAll().some((e) => e.type === 'human.command' && e.data?.commandId === commandId)) {
            try {
              fs.mkdirSync(path.join(dir, 'processed'), { recursive: true });
              fs.renameSync(abs, path.join(dir, 'processed', n));
            } catch {
              /* ignore */
            }
            continue;
          }
          const prov = provenanceOf(obj);
          const channel = prov.channel;
          const source = obj.source ?? (channel === 'ui' ? 'ui' : 'file');
          const op = obj.kind === 'fork.merge.propose' ? 'merge.propose' : obj.kind;
          emit(
            'human.command',
            { commandId, kind: obj.kind, payload: obj.payload, channel, source, verified: false, result: 'applied' },
            { actor: { kind: 'human', id: 'human' }, sessionId: null, runId: null, fsync: true },
          );
          const res = await applyForkOp(
            {
              workspace: ws,
              config,
              ledger,
              append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'fork' } }),
              actor: { kind: 'kernel', id: 'fork' },
              sessionId,
              runId,
              env: process.env,
              parentBudget: config.budget,
              m1aConfig,
              globalLayer,
              forkOpWaitMs: 500,
              createdBy: { kind: 'human', id: 'human', channel },
              channel,
              commandId,
              requestedBy: { kind: 'human', id: 'human', channel },
            },
            op,
            obj.payload ?? {},
          );
          if (res && res.ok === false) {
            emit(
              'submission.rejected',
              { requestId: null, kind: obj.kind, reason: res.reason ?? 'rejected', errors: res.errors ?? [], commandId },
              { actor: { kind: 'kernel', id: 'fork' }, sessionId: null, runId: null, fsync: true },
            );
          }
          try {
            fs.mkdirSync(path.join(dir, 'processed'), { recursive: true });
            fs.renameSync(abs, path.join(dir, 'processed', n));
          } catch {
            /* ignore */
          }
        }
        // 人类 veto 指向 fork：停止当前 run（分支保留）
        for (const ev of ledger.readAll()) {
          if (ev.type !== 'human.veto' || ev.data?.target?.type !== 'fork') continue;
          const fid = ev.data.target.id;
          const rec = getForkRecord(ledger.readAll(), fid);
          if (!rec || rec.archived) continue;
          if (!['created', 'running'].includes(rec.state)) continue;
          const vetoHandled = ledger.readAll().some((e) => e.type === 'fork.cancelled' && e.data?.forkId === fid && e.seq > ev.seq);
          if (vetoHandled) continue;
          await applyForkOp(
            {
              workspace: ws,
              config,
              ledger,
              append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'fork' } }),
              actor: { kind: 'kernel', id: 'fork' },
              sessionId,
              runId,
              env: process.env,
              parentBudget: config.budget,
              createdBy: { kind: 'human', id: 'human', channel: 'file' },
              channel: 'file',
              requestedBy: { kind: 'human', id: 'human', channel: 'file' },
            },
            'fork.cancel',
            { forkId: fid, reason: `human_veto:${ev.data.reason ?? ''}` },
          );
        }
      } catch {
        /* fork 人类命令处理失败不阻塞主循环 */
      }
    };
    const reconcileNow = async ({ waitMs = 3000 } = {}) => {
      try {
        await reconcileForks(
          {
            workspace: ws,
            config,
            ledger,
            append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'fork' } }),
            sessionId,
            runId,
            env: process.env,
            parentBudget: config.budget,
          },
          { waitMs },
        );
      } catch {
        /* 对账失败不阻塞主循环 */
      }
    };
    await forkHumanNow();
    await reconcileNow({ waitMs: 3000 });
    // M1e：维护边界核销 supervisor 写在 .rsi/ui/incidents 的故障（incidentId 幂等；处理完移 processed）。
    const consumeUiIncidentsNow = () => {
      try {
        consumeUiIncidents({
          workspace: ws,
          rsiHome: config.rsiHome,
          installRoot: INSTALL_ROOT,
          env: process.env,
          threshold: config.ui?.quarantineAfterFailures ?? 2,
          events: () => ledger.readAll(),
          append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'plugins' }, sessionId, runId }),
        });
      } catch {
        /* incident 核销失败不阻塞主循环 */
      }
    };
    // 契约 §3.2：启动时缓存缺失/损坏/revision 落后 → 重建 workspace UI 注册表并写
    // plugin.registry.swapped{reason:"boot_rebuild"}（每次 boot 同步；不静默跳过）。
    try {
      ensureUiRegistryAtBoot({
        workspace: ws,
        rsiHome: config.rsiHome,
        installRoot: INSTALL_ROOT,
        events: ledger.readAll(),
        append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'plugins' }, sessionId, runId }),
      });
    } catch {
      /* 注册表重建失败不阻塞主循环 */
    }
    consumeUiIncidentsNow();
    if (bootRes && bootRes.stop) return await finish('cancelled', { reason: bootRes.closed ? 'session_closed' : 'human_stop' });
    if (bootRes && bootRes.pause) return await finish('paused', { reason: 'human_pause' });
    {
      const bootBoundary = await m1a.boundary({ atRunEnd: false });
      if (bootBoundary.stop) return await finish('cancelled', { reason: bootBoundary.closed ? 'session_closed' : 'human_stop' });
      if (bootBoundary.pause) return await finish('paused', { reason: 'human_pause' });
    }
    syncMemoryNow();
    maybeCheckpoint();

    // ---- M1g：模型 profile（primary + 可选 fallback）与失败转移辅助 --------------
    const primaryProfile = {
      index: 0,
      name: 'primary',
      provider: config.model.provider,
      model: config.model.model || model.model || model.name || 'unknown',
      baseUrl: config.model.baseUrl,
      apiKeyEnv: config.model.apiKeyEnv,
      contextWindow: config.model.contextWindow,
      effectiveContextWindow: config.model.effectiveContextWindow,
      maxOutputTokens: config.model.maxOutputTokens,
      effectiveMaxOutputTokens: config.model.effectiveMaxOutputTokens,
      vision: config.model.vision,
      capability: config.model.capability,
    };
    const profiles = [primaryProfile];
    if (config.model.fallback.enabled) {
      for (const p of config.model.fallback.profiles) {
        profiles.push({ ...p, index: profiles.length });
      }
    }
    let stickyProfileIndex = 0;
    const profileAdapters = new Map([[0, model]]);
    const profileConfigForAdapter = (profile) => ({
      ...config.model,
      provider: profile.provider,
      model: profile.model,
      baseUrl: profile.baseUrl,
      apiKeyEnv: profile.apiKeyEnv ?? config.model.apiKeyEnv,
      anthropicVersion: profile.anthropicVersion ?? config.model.anthropicVersion,
      contextWindow: profile.contextWindow,
      maxOutputTokens: profile.maxOutputTokens,
      maxTokens: profile.maxTokens,
      effectiveContextWindow: profile.effectiveContextWindow,
      effectiveMaxOutputTokens: profile.effectiveMaxOutputTokens,
      effectiveMaxTokens: profile.effectiveMaxTokens,
      vision: profile.vision,
      reasoning: profile.reasoning,
      fallback: { enabled: false, sticky: false, profiles: [] },
    });
    const getProfileAdapter = (profile) => {
      if (profileAdapters.has(profile.index)) return profileAdapters.get(profile.index);
      let adapter;
      if (typeof opts.getModelForProfile === 'function') adapter = opts.getModelForProfile(profile, profile.index);
      else if (opts.fallbackModels && typeof opts.fallbackModels === 'object' && opts.fallbackModels[profile.name]) adapter = opts.fallbackModels[profile.name];
      else adapter = createModel(profileConfigForAdapter(profile));
      if (!adapter || typeof adapter.complete !== 'function') {
        throw new ModelCallError(`fallback profile ${profile.name} 没有可用的模型适配器`, { kind: 'config' });
      }
      profileAdapters.set(profile.index, adapter);
      return adapter;
    };
    const profileInputUsable = (profile) => {
      const win = Number.isInteger(profile.effectiveContextWindow) ? profile.effectiveContextWindow : profile.contextWindow;
      const out = Number.isInteger(profile.effectiveMaxOutputTokens) ? profile.effectiveMaxOutputTokens : profile.maxOutputTokens;
      return Math.max(1, win - out - config.compaction.reserveTokens);
    };
    const messagesHaveImages = (messages) => {
      for (const m of Array.isArray(messages) ? messages : []) {
        if (m && Array.isArray(m.content) && m.content.some((b) => isPlainObject(b) && b.type === 'image')) return true;
      }
      return false;
    };
    const findFailoverTarget = (fromIndex, effectiveForTarget, viewForTarget) => {
      const skipped = [];
      const hasImages = messagesHaveImages(viewForTarget?.messages);
      for (let i = fromIndex + 1; i < profiles.length; i += 1) {
        const candidate = profiles[i];
        if (hasImages && !candidate.vision) {
          skipped.push({ profile: candidate, skipReason: 'capability_mismatch' });
          continue;
        }
        if (effectiveForTarget >= profileInputUsable(candidate)) {
          skipped.push({ profile: candidate, skipReason: 'context_insufficient' });
          continue;
        }
        return { target: candidate, skipped };
      }
      return { target: null, skipped };
    };

    // ---- 主循环 ----------------------------------------------------------
    for (;;) {
      if (opts.signal?.aborted) return await finish('cancelled', { reason: '收到取消信号（模型调用前）' });
      const b = checkBudget('turn');
      if (b) return await stopForBudget(b);
      if (m1a) {
        const hr = await m1a.consumeHumanNow();
        if (hr.stop) return await finish('cancelled', { reason: hr.closed ? 'session_closed' : 'human_stop' });
        if (hr.pause) return await finish('paused', { reason: 'human_pause' });
      }
      {
        const fc = pollForkControlNow();
        if (fc) return await finish('cancelled', { reason: fc.reason });
      }
      await forkHumanNow();
      await reconcileNow({ waitMs: 3000 });
      consumeUiIncidentsNow();

      let view = refreshView();
      let calibration = computeCalibration(view.events);
      let effective = measure(view, calibration);

      if (compactionCfg.enabled === false) {
        if (effective >= tokenBudget(config).usable) return await finish('failed', { reason: 'context_window_exceeded' });
      } else {
        const ladder = await runCompactionLadder({ view, calibration, effective });
        if (ladder.cancelled) return await finish('cancelled', { reason: '压缩摘要调用期间收到取消信号' });
        view = ladder.view;
        calibration = ladder.calibration;
        effective = ladder.effective;
        if (effective >= tokenBudget(config).usable) return await finish('failed', { reason: 'context_window_exceeded' });
      }

      // M1b：非 state section 变化 → 下一回合装配记录（turn.started 之前）
      if (bootEvent && lastAssembly) {
        const sig = nonStateSig(view.sections);
        if (sig !== lastAssembly.sig) {
          const reason = assemblyReason(view);
          const headBefore = ledger.head();
          emit(
            'system.assembled',
            {
              atSeq: headBefore.seq,
              turn: turnsUsed + 1,
              bootDigestRef: { ledger: 'workspace', ledgerId: ledger.ledgerId, id: bootEvent.id, seq: bootEvent.seq, hash: bootEvent.hash },
              promptSetSha: view.promptSetSha,
              basePromptSha: view.basePromptSha,
              activeModes: view.activeModes ?? [],
              sections: view.sections.map((s) => ({ name: s.name, sha256: s.sha256, bytes: s.bytes })),
              systemSha256: view.systemSha256,
              changeIds: view.activeAddenda.map((a) => a.changeId),
              reason,
            },
            { sessionId, runId, fsync: false },
          );
          lastAssembly = makeAssemblyState(view, headBefore.seq);
          view = refreshView();
          calibration = computeCalibration(view.events);
          effective = measure(view, calibration);
        }
      }
      maybeCheckpoint();

      turnsUsed += 1;
      const turnStartProfileIndex = config.model.fallback.sticky ? Math.min(stickyProfileIndex, profiles.length - 1) : 0;
      const turnModelName = profiles[turnStartProfileIndex]?.model ?? modelName;
      emit(
        'turn.started',
        { turn: turnsUsed, model: turnModelName, approxInputTokens: Math.max(1, effective) },
        { sessionId, runId, fsync: false },
      );

      const retryCfg = config.model.retry;
      const attemptBudget = {
        maxRetries: retryCfg.maxAttempts,
        retriesUsed: 0,
        maxRequests: retryCfg.maxTotalAttempts,
        requestsUsed: 0,
        maxWaitMs: retryCfg.totalWaitMs,
        waitMsUsed: 0,
      };
      let attempt = 0;
      let profileIndex = turnStartProfileIndex;
      let profile = profiles[profileIndex];
      const profileRequests = new Map();
      let emptyResponses = 0;
      let badResponses = 0;
      let contextOverflowRetries = 0;
      let response = null;
      let responseProfile = profile;
      const buildModelRequest = () => ({
        system: view.system,
        messages: view.messages,
        tools: toolsForRun,
        maxOutputTokens: Number.isInteger(profile.effectiveMaxOutputTokens) ? profile.effectiveMaxOutputTokens : profile.maxOutputTokens,
        approximateInputTokens: Math.max(1, effective),
      });
      for (;;) {
        if (opts.signal?.aborted || (m1a && m1a.hasPendingStop())) {
          const errorKind = m1a && m1a.hasPendingStop() ? 'human_stop' : 'cancelled';
          // 尚未发出下一请求：写一条 phase=wait/notSent 的可审计事件（attempt=刚失败的尝试号）。
          if (attempt > 0) {
            emit(
              'model.call.failed',
              {
                turn: turnsUsed,
                attempt,
                nextAttempt: attempt + 1,
                profile: profile.name,
                phase: 'wait',
                notSent: true,
                errorKind,
                retryable: false,
                retryAfterMs: null,
                waitMs: 0,
                willRetry: false,
                final: true,
                retryReason: null,
                retryStopped: 'cancelled',
                attemptBudget: { ...attemptBudget, retriesUsed: Math.max(0, attemptBudget.requestsUsed - 1), waitMsUsed: attemptBudget.waitMsUsed },
                message: errorKind === 'human_stop' ? '人类 stop（等待重试期间）' : '等待重试期间收到取消信号',
                ...(errorKind === 'human_stop' ? { interruptedByHuman: true } : {}),
              },
              { sessionId, runId, fsync: true },
            );
          }
          return await finish('cancelled', { reason: forkControlStop && !forkControlStop.pause ? forkControlStop.reason : errorKind === 'human_stop' ? 'human_stop' : '模型调用期间收到取消信号' });
        }
        const tokenStop = checkTokenBudget();
        if (tokenStop) return await stopForBudget(tokenStop);
        if (config.budget.mode !== 'unlimited') {
          const e = activeWallMs();
          if (e >= config.budget.wallClockMs) return await stopForBudget({ kind: 'wallClock', limit: config.budget.wallClockMs, used: e });
        }

        attempt += 1;
        attemptBudget.requestsUsed = attempt;
        profileRequests.set(profile.name, (profileRequests.get(profile.name) ?? 0) + 1);
        const modelAc = new AbortController();
        let humanStopSeen = false;
        const onParentAbortModel = () => modelAc.abort();
        if (opts.signal) {
          if (opts.signal.aborted) modelAc.abort();
          else opts.signal.addEventListener('abort', onParentAbortModel, { once: true });
        }
        const stopPollModel = setInterval(() => {
          try {
            if (!modelAc.signal.aborted && m1a && m1a.hasPendingStop()) {
              humanStopSeen = true;
              modelAc.abort();
            }
            const fc = pollForkControlNow();
            if (!modelAc.signal.aborted && fc && !fc.pause) modelAc.abort();
          } catch {
            /* ignore */
          }
        }, 250);
        try {
          const adapter = getProfileAdapter(profile);
          const res = await adapter.complete(buildModelRequest(), { signal: modelAc.signal });
          const cancelledNow = Boolean(opts.signal?.aborted || modelAc.signal.aborted || (m1a && m1a.hasPendingStop()));
          if (cancelledNow) {
            const e = abortError('模型调用已取消');
            e.phase = 'response';
            throw e;
          }
          // kernel 侧再校验：不能只信适配器/SDK 的返回值。
          let validationError = null;
          if (!isPlainObject(res)) {
            validationError = new ModelCallError('模型响应不是对象', { kind: 'bad_response', retryable: true, phase: 'response' });
          } else if (Object.keys(res).length === 0) {
            validationError = new ModelCallError('模型返回空响应', { kind: 'empty_response', retryable: true, phase: 'response' });
          } else if (typeof res.text !== 'string' || !Array.isArray(res.toolCalls)) {
            validationError = new ModelCallError('模型响应缺少必要字段（text/toolCalls）', { kind: 'bad_response', retryable: true, phase: 'response' });
          } else if (res.usage !== undefined && res.usage !== null && !isPlainObject(res.usage)) {
            validationError = new ModelCallError('模型响应 usage 字段不合法', { kind: 'bad_response', retryable: true, phase: 'response' });
          } else if (res.finishReason !== undefined && typeof res.finishReason !== 'string') {
            validationError = new ModelCallError('模型响应 finishReason 字段不合法', { kind: 'bad_response', retryable: true, phase: 'response' });
          } else if (res.text.trim() === '' && res.toolCalls.length === 0) {
            const usage = isPlainObject(res.usage) && usageTokens(normalizeUsage(res.usage)) > 0 ? normalizeUsage(res.usage) : undefined;
            validationError = new ModelCallError('模型返回空响应', {
              kind: 'empty_response',
              retryable: true,
              phase: 'response',
              usage,
              usageEstimated: usage ? false : undefined,
            });
          }
          if (validationError) throw validationError;
          const resCalls = res.toolCalls.map((tc, i) => normalizeToolCall(tc, i, turnsUsed));
          if (res.finishReason === 'length' && resCalls.length === 0) {
            const usage = isPlainObject(res.usage) ? normalizeUsage(res.usage) : undefined;
            throw new ModelCallError('模型输出达到长度上限，未得到可执行动作或最终回答', {
              kind: 'output_truncated',
              retryable: false,
              fallbackEligible: false,
              phase: 'response',
              usage,
              usageEstimated: usage ? false : undefined,
            });
          }
          response = res;
          responseProfile = profile;
          break;
        } catch (err) {
          if (opts.signal?.aborted || modelAc.signal.aborted || err?.name === 'AbortError' || (m1a && m1a.hasPendingStop())) {
            const errorKind = humanStopSeen || (m1a && m1a.hasPendingStop()) ? 'human_stop' : 'cancelled';
            const fu = failureUsage(err, Math.max(1, effective));
            if (fu) tokensUsed += usageTokens(fu.usage);
            const data = {
              turn: turnsUsed,
              attempt,
              profile: profile.name,
              errorKind,
              retryable: false,
              retryAfterMs: null,
              waitMs: 0,
              willRetry: false,
              final: true,
              retryReason: null,
              retryStopped: 'cancelled',
              phase: typeof err?.phase === 'string' ? err.phase : 'request',
              attemptBudget: { ...attemptBudget, retriesUsed: Math.max(0, attempt - 1), waitMsUsed: attemptBudget.waitMsUsed },
              message: sanitizeSecretText(errorKind === 'human_stop' ? '人类 stop' : '模型调用已取消', config),
              ...(fu ? { usage: fu.usage, usageEstimated: fu.usageEstimated } : {}),
              ...(errorKind === 'human_stop' ? { interruptedByHuman: true } : {}),
            };
            if (Number.isInteger(err?.httpStatus)) data.httpStatus = err.httpStatus;
            emit('model.call.failed', data, { sessionId, runId, fsync: true });
            return await finish('cancelled', {
              reason: forkControlStop && !forkControlStop.pause ? forkControlStop.reason : errorKind === 'human_stop' ? 'human_stop' : '模型调用期间收到取消信号',
            });
          }

          const message = sanitizeSecretText(err?.message ?? String(err), config);
          const contextFailure = err?.kind === 'context' || isContextOverflowError(err);
          const failure = {
            kind: contextFailure ? 'context' : typeof err?.kind === 'string' && err.kind ? err.kind : 'unknown',
            retryable: Boolean(err?.retryable),
            httpStatus: Number.isInteger(err?.httpStatus) ? err.httpStatus : undefined,
            retryAfterMs: Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : undefined,
            streamOverLimit: Boolean(err?.streamOverLimit || err?.retryStopped === 'stream_over_limit'),
            retryStoppedFromError: typeof err?.retryStopped === 'string' ? err.retryStopped : undefined,
            phase: typeof err?.phase === 'string' ? err.phase : 'request',
            message,
          };
          const errUsage = failureUsage(err, Math.max(1, effective));
          if (errUsage) tokensUsed += usageTokens(errUsage.usage);
          if (failure.kind === 'empty_response') emptyResponses += 1;
          else if (failure.kind === 'bad_response' && !failure.streamOverLimit) badResponses += 1;

          let plan = { type: 'final', retryStopped: failure.retryStoppedFromError ?? 'none' };
          if (contextFailure) {
            if (
              compactionCfg.enabled !== false &&
              contextOverflowRetries <= compactionCfg.maxContextOverflowRetries &&
              attemptBudget.requestsUsed < retryCfg.maxTotalAttempts
            ) {
              plan = { type: 'context' };
            } else {
              plan = { type: 'final', retryStopped: compactionCfg.enabled === false ? 'context_compaction' : 'none' };
            }
          } else {
            const remainingWall =
              config.budget.mode === 'unlimited' ? Infinity : Math.max(0, config.budget.wallClockMs - activeWallMs());
            const decision = decideRetry({
              retry: retryCfg,
              failure,
              attemptBudget,
              profileRequests: profileRequests.get(profile.name) ?? 0,
              emptyCount: emptyResponses,
              badCount: badResponses,
              remainingWallMs: remainingWall,
              random,
            });
            if (decision.willRetry) {
              plan = { type: 'retry', delayMs: decision.delayMs };
            } else {
              plan = {
                type: 'final',
                retryStopped:
                  decision.retryStopped === 'none' && failure.retryStoppedFromError
                    ? failure.retryStoppedFromError
                    : decision.retryStopped,
              };
              const httpFailoverEligible =
                failure.kind !== 'http' ||
                failure.httpStatus === undefined ||
                (failure.httpStatus >= 500 && failure.httpStatus !== 501 && failure.httpStatus !== 505);
              const failoverEligibleKind =
                ['network', 'connect_timeout', 'idle_timeout', 'stream_interrupted', 'timeout', 'rate_limit', 'http', 'empty_response', 'bad_response', 'quota'].includes(
                  failure.kind,
                ) &&
                httpFailoverEligible &&
                !failure.streamOverLimit;
              const globalExhausted = attemptBudget.requestsUsed >= retryCfg.maxTotalAttempts;
              if (
                config.model.fallback.enabled &&
                profiles.length > profile.index + 1 &&
                failoverEligibleKind &&
                !globalExhausted &&
                decision.retryStopped !== 'deadline'
              ) {
                const found = findFailoverTarget(profile.index, effective, view);
                if (found.target) plan = { type: 'failover', target: found.target, skipped: found.skipped };
                else if (found.skipped.length > 0) {
                  plan = { type: 'final', retryStopped: plan.retryStopped, skipped: found.skipped };
                }
              }
            }
          }

          const retryReason = plan.type === 'retry' ? 'retry' : plan.type === 'failover' ? 'failover' : plan.type === 'context' ? 'context_compaction' : null;
          const willRetry = plan.type !== 'final';
          const plannedWait = plan.type === 'retry' ? plan.delayMs : 0;
          const failedData = {
            turn: turnsUsed,
            attempt,
            profile: profile.name,
            retryable: failure.retryable,
            errorKind: failure.kind,
            message,
            retryAfterMs: failure.retryAfterMs ?? null,
            waitMs: plannedWait,
            willRetry,
            final: !willRetry,
            retryReason,
            attemptBudget: {
              ...attemptBudget,
              retriesUsed: Math.max(0, attemptBudget.requestsUsed - 1),
              waitMsUsed: attemptBudget.waitMsUsed + plannedWait,
            },
            phase: failure.phase,
          };
          if (failure.httpStatus !== undefined) failedData.httpStatus = failure.httpStatus;
          if (!willRetry) {
            failedData.retryStopped = plan.retryStopped ?? failure.retryStoppedFromError ?? 'none';
            failedData.exhausted = true;
          } else if (failure.retryStoppedFromError) {
            failedData.retryStopped = failure.retryStoppedFromError;
          }
          if (errUsage) {
            failedData.usage = errUsage.usage;
            failedData.usageEstimated = errUsage.usageEstimated;
          }
          emit('model.call.failed', failedData, { sessionId, runId, fsync: true });

          // failover 候选全部被跳过时也要留下 switched:false 原因（不只在实际切换时写）。
          for (const skip of plan.skipped ?? []) {
            emit(
              'model.provider.fallback',
              {
                turn: turnsUsed,
                fromProfile: profile.name,
                toProfile: skip.profile.name,
                fromModel: profile.model,
                toModel: skip.profile.model,
                reason: failure.kind,
                attempt,
                nextAttempt: attempt + 1,
                ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
                ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
                switched: false,
                skipReason: skip.skipReason,
              },
              { sessionId, runId, fsync: true },
            );
          }

          if (plan.type === 'final') {
            const reason =
              failure.kind === 'output_truncated'
                ? message
                : contextFailure
                  ? 'context_window_exceeded'
                  : `模型调用失败（kind=${failure.kind}${failure.httpStatus !== undefined ? `，HTTP ${failure.httpStatus}` : ''}，尝试 ${attempt} 次）：${message}`;
            return await finish('failed', { reason });
          }
          if (plan.type === 'context') {
            contextOverflowRetries += 1;
            const beforeEffective = effective;
            const forced = await runCompactionLadder({
              view,
              calibration,
              effective,
              trigger: 'context_overflow',
              forceLevel: 3,
              force: true,
            });
            if (forced.cancelled) return await finish('cancelled', { reason: '强制压缩期间收到取消信号' });
            view = forced.view;
            calibration = forced.calibration;
            effective = forced.effective;
            if (!(effective < beforeEffective) || effective >= tokenBudget(config).usable) {
              emit(
                'model.call.failed',
                {
                  turn: turnsUsed,
                  attempt,
                  profile: profile.name,
                  errorKind: 'context',
                  retryable: false,
                  retryAfterMs: null,
                  waitMs: 0,
                  willRetry: false,
                  final: true,
                  retryReason: null,
                  retryStopped: 'context_compaction',
                  exhausted: true,
                  phase: 'response',
                  attemptBudget: { ...attemptBudget, retriesUsed: Math.max(0, attempt - 1), waitMsUsed: attemptBudget.waitMsUsed },
                  message: '上下文超限：强制压缩后仍无法容纳，停止重试',
                },
                { sessionId, runId, fsync: true },
              );
              return await finish('failed', { reason: 'context_window_exceeded' });
            }
            continue;
          }
          if (plan.type === 'failover') {
            const target = plan.target;
            emit(
              'model.provider.fallback',
              {
                turn: turnsUsed,
                fromProfile: profile.name,
                toProfile: target.name,
                fromModel: profile.model,
                toModel: target.model,
                reason: failure.kind,
                attempt,
                nextAttempt: attempt + 1,
                ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
                ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
                switched: true,
              },
              { sessionId, runId, fsync: true },
            );
            profile = target;
            profileIndex = target.index;
            if (config.model.fallback.sticky) {
              stickyProfileIndex = target.index;
              // 后续回合的压缩/预算按新 profile 能力重算。
              config.model.effectiveContextWindow = target.effectiveContextWindow;
              config.model.effectiveMaxOutputTokens = target.effectiveMaxOutputTokens;
              if (target.effectiveMaxTokens !== undefined) config.model.effectiveMaxTokens = target.effectiveMaxTokens;
              config.model.vision = target.vision;
            }
            continue;
          }
          // plan.type === 'retry'：可取消的退避等待，不占 turn/action。
          const waitAc = new AbortController();
          let waitHumanStop = false;
          const onParentAbortWait = () => waitAc.abort();
          if (opts.signal) {
            if (opts.signal.aborted) waitAc.abort();
            else opts.signal.addEventListener('abort', onParentAbortWait, { once: true });
          }
          const waitPoll = setInterval(() => {
            try {
              if (!waitAc.signal.aborted && m1a && m1a.hasPendingStop()) {
                waitHumanStop = true;
                waitAc.abort();
              }
              const fc = pollForkControlNow();
              if (!waitAc.signal.aborted && fc && !fc.pause) waitAc.abort();
            } catch {
              /* ignore */
            }
          }, 250);
          const waitStart = clock.now();
          const abortPromise = new Promise((resolve) => {
            if (waitAc.signal.aborted) resolve({ aborted: true });
            else waitAc.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
          });
          let waitedResult;
          try {
            waitedResult = await Promise.race([
              Promise.resolve()
                .then(() => sleep(plan.delayMs, waitAc.signal))
                .then((r) => r ?? { aborted: false })
                .catch(() => ({ aborted: true })),
              abortPromise,
            ]);
          } finally {
            clearInterval(waitPoll);
            if (opts.signal) opts.signal.removeEventListener('abort', onParentAbortWait);
          }
          const actuallyWaited = Math.max(0, clock.now() - waitStart);
          if (waitAc.signal.aborted || waitedResult?.aborted || opts.signal?.aborted || (m1a && m1a.hasPendingStop())) {
            const errorKind = waitHumanStop || (m1a && m1a.hasPendingStop()) ? 'human_stop' : 'cancelled';
            emit(
              'model.call.failed',
              {
                turn: turnsUsed,
                attempt,
                nextAttempt: attempt + 1,
                profile: profile.name,
                phase: 'wait',
                notSent: true,
                errorKind,
                retryable: false,
                retryAfterMs: null,
                waitMs: 0,
                waitedMs: actuallyWaited,
                willRetry: false,
                final: true,
                retryReason: null,
                retryStopped: 'cancelled',
                attemptBudget: { ...attemptBudget, retriesUsed: Math.max(0, attempt - 1), waitMsUsed: attemptBudget.waitMsUsed + actuallyWaited },
                message: errorKind === 'human_stop' ? '人类 stop（重试等待中）' : '重试等待期间收到取消信号',
                ...(errorKind === 'human_stop' ? { interruptedByHuman: true } : {}),
              },
              { sessionId, runId, fsync: true },
            );
            return await finish('cancelled', { reason: forkControlStop && !forkControlStop.pause ? forkControlStop.reason : errorKind === 'human_stop' ? 'human_stop' : '重试等待期间收到取消信号' });
          }
          attemptBudget.waitMsUsed += plan.delayMs;
          continue;
        } finally {
          clearInterval(stopPollModel);
          if (opts.signal) opts.signal.removeEventListener('abort', onParentAbortModel);
        }
      }
      if (m1a && m1a.hasPendingStop()) return await finish('cancelled', { reason: 'human_stop' });
      const rawCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
      const calls = rawCalls.map((tc, i) => normalizeToolCall(tc, i, turnsUsed));
      const text = typeof response.text === 'string' ? response.text : '';
      let finishReason = response.finishReason;
      if (finishReason !== 'stop' && finishReason !== 'tool_calls' && finishReason !== 'length') {
        finishReason = calls.length > 0 ? 'tool_calls' : 'stop';
      }
      if (calls.length > 0 && finishReason === 'stop') finishReason = 'tool_calls';
      if (calls.length === 0 && finishReason === 'tool_calls') finishReason = 'stop';
      const respUsage = isPlainObject(response.usage) ? response.usage : {};
      const usage = normalizeUsage(respUsage);
      tokensUsed += usageTokens(usage);

      const responseData = {
        turn: turnsUsed,
        finishReason,
        text,
        toolCalls: calls.map((c) => ({
          callIndex: c.callIndex,
          callId: c.callId,
          name: c.name,
          arguments: c.arguments,
          ...(c.argumentsRaw !== undefined ? { argumentsRaw: c.argumentsRaw } : {}),
        })),
        usage,
        attempts: attempt,
        ...(responseProfile.index !== 0 ? { profile: responseProfile.name } : {}),
        ...(finishReason === 'length' ? { truncated: true } : {}),
      };
      const modelResponseEv = emit('model.response', responseData, { sessionId, runId, fsync: true });

      if (calls.length === 0) {
        {
          const fc = pollForkControlNow();
          if (fc) return await finish('cancelled', { reason: fc.reason });
        }
        // 模型本应结束 run：先消费 steering；没有待注入 steering 且本回合没有工具调用时，
        // 才消费 follow-up 并继续下一回合；pause 则在回合边界结束为 paused。
        if (m1a) {
          const idleHuman = await m1a.consumeHumanNow();
          if (idleHuman.stop) return await finish('cancelled', { reason: idleHuman.closed ? 'session_closed' : 'human_stop' });
          if (idleHuman.pause) return await finish('paused', { reason: 'human_pause' });
          if (idleHuman.hint) continue;
          const idleFollowup = await m1a.consumeHumanNow({ includeFollowup: true });
          if (idleFollowup.stop) return await finish('cancelled', { reason: idleFollowup.closed ? 'session_closed' : 'human_stop' });
          if (idleFollowup.pause) return await finish('paused', { reason: 'human_pause' });
          if (idleFollowup.hint) continue;
        }
        return await finish('idle', { finalMessageSeq: modelResponseEv.seq, finalText: text });
      }

      for (let i = 0; i < calls.length; i += 1) {
        const call = calls[i];
        if (opts.signal?.aborted) return await finish('cancelled', { reason: '执行动作前收到取消信号' });
        {
          const fc = pollForkControlNow();
          if (fc) return await finish('cancelled', { reason: fc.reason });
        }
        const bA = checkActionBudget();
        if (bA) return await stopForBudget(bA);

        const validation = validateToolCall(call, ws, config, { imageDeps });
        if (validation.reason) {
          emit(
            'action.rejected',
            {
              turn: turnsUsed,
              callIndex: call.callIndex,
              callId: call.callId,
              reason: sanitizeSecretText(validation.reason, config),
              argsSha256: validation.argsSha256,
              argsPreview: sanitizeSecretText(validation.argsPreview, config),
            },
            { sessionId, runId, fsync: true },
          );
          continue;
        }

        if (call.name === 'read_image') {
          // M1e read_image：只读处理器 + 内核证据阶段写 blob；事件顺序 registered → (blob → evidence) → executed → unjudged。
          let imageActionId;
          do {
            imageActionId = `act-${ledger.ledgerPrefix}-${randomHex(4)}`;
          } while (existingActionIds.has(imageActionId));
          existingActionIds.add(imageActionId);
          emit(
            'action.registered',
            {
              actionId: imageActionId,
              turn: turnsUsed,
              callIndex: call.callIndex,
              callId: call.callId,
              tool: 'read_image',
              args: validation.args,
              cwd: eventPath(ws),
            },
            { sessionId, runId, fsync: true },
          );
          actionsUsed += 1;
          const imgStartedAt = new Date().toISOString();
          const imgT0 = clock.now();
          let img;
          try {
            img = await executeReadImage({ workspace: ws, args: validation.args, imageConfig: config.image, deps: imageDeps.available ? imageDeps : undefined });
          } catch (err) {
            img = {
              ok: false,
              errorKind: 'internal_error',
              message: `未预期错误：${String(err?.message ?? err).slice(0, 200)}`,
              contentBlocks: [{ type: 'text', text: `read_image 失败（internal_error）：${String(err?.message ?? err).slice(0, 200)}` }],
            };
          }
          const imgEndedAt = new Date().toISOString();
          const imgDurationMs = Math.max(0, Math.round(clock.now() - imgT0));
          const writeBlobFsync = (buf) => {
            const hex = crypto.createHash('sha256').update(buf).digest('hex');
            const file = blobPathFor(ws, hex);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            // 写侧校验：已存在但大小或哈希不符（被裁剪/篡改）→ 重写正确内容，不把坏 blob 当证据保留。
            let intact = false;
            try {
              const st = fs.statSync(file);
              if (st.isFile() && st.size === buf.length) {
                const old = fs.readFileSync(file);
                intact = crypto.createHash('sha256').update(old).digest('hex') === hex;
              }
            } catch {
              intact = false;
            }
            if (!intact) {
              const fd = fs.openSync(file, 'w');
              try {
                fs.writeFileSync(fd, buf);
                fs.fsyncSync(fd);
              } finally {
                fs.closeSync(fd);
              }
            }
            return hex;
          };
          const imageEvidenceIds = [];
          let imageEvidenceFailed = false;
          let imgOutcome = img.ok ? 'completed' : img.errorKind === 'internal_error' ? 'internal_error' : 'completed';
          let imgError = img.ok ? null : sanitizeSecretText(img.message ?? img.errorKind ?? 'read_image failed', config);
          if (img.ok) {
            try {
              const origHex = writeBlobFsync(img.original.buffer);
              if (img.output && img.output.sha256 !== img.original.sha256) writeBlobFsync(img.output.buffer);
              let imageEvidenceId;
              do {
                imageEvidenceId = `ev-${ledger.ledgerPrefix}-${randomHex(4)}`;
              } while (existingEvidenceIds.has(imageEvidenceId));
              existingEvidenceIds.add(imageEvidenceId);
              const m = img.meta;
              emit(
                'evidence.recorded',
                {
                  evidenceId: imageEvidenceId,
                  actionId: imageActionId,
                  kind: 'image',
                  label: `image of ${imageActionId}`,
                  sha256: `sha256:${origHex}`,
                  bytes: m.originalBytes,
                  sourcePath: m.path,
                  image: {
                    format: m.format,
                    originalFormat: m.originalFormat,
                    mimeType: m.mimeType,
                    width: m.width,
                    height: m.height,
                    originalWidth: m.originalWidth,
                    originalHeight: m.originalHeight,
                    originalBytes: m.originalBytes,
                    returnedBytes: m.returnedBytes,
                    frames: m.frames,
                    resizedSha256: m.resizedSha256,
                  },
                },
                { sessionId, runId, fsync: true },
              );
              imageEvidenceIds.push(imageEvidenceId);
            } catch (err) {
              imageEvidenceFailed = true;
              imgOutcome = 'internal_error';
              imgError = sanitizeSecretText(`image_evidence_write_failed：${err?.message ?? err}`, config);
            }
          }
          const imgExecuted = {
            actionId: imageActionId,
            tool: 'read_image',
            outcome: imgOutcome,
            exitCode: null,
            signal: null,
            startedAt: imgStartedAt,
            endedAt: imgEndedAt,
            durationMs: imgDurationMs,
            cwd: eventPath(ws),
            argv: null,
            stdout: null,
            stderr: null,
            evidenceIds: imageEvidenceIds,
            preview: null,
            kill: null,
          };
          if (img.ok && !imageEvidenceFailed) {
            imgExecuted.image = img.meta;
          } else {
            imgExecuted.errorKind = imageEvidenceFailed ? 'internal_error' : img.errorKind ?? 'internal_error';
            if (imgError) imgExecuted.error = imgError;
          }
          emit('action.executed', imgExecuted, { sessionId, runId, fsync: true });
          emit(
            'expectation.evaluated',
            { actionId: imageActionId, verdict: 'unjudged', matched: [], unmatched: [], evaluator: EVALUATOR, reason: 'read-only-tool' },
            { sessionId, runId, fsync: true },
          );
          {
            const fc = pollForkControlNow();
            if (fc) return await finish('cancelled', { reason: fc.reason });
          }
          if (opts.signal?.aborted) return await finish('cancelled', { reason: '执行动作期间收到取消信号' });
          {
            const bres = await m1a.boundary({ atRunEnd: false });
            if (bres.stop) return await finish('cancelled', { reason: bres.closed ? 'session_closed' : 'human_stop' });
            if (bres.pause) return await finish('paused', { reason: 'human_pause' });
          }
          consumeUiIncidentsNow();
          try {
            await runPromotionMaintenance({
              ws,
              ledger,
              emit,
              config,
              events: () => ledger.readAll(),
              sessionId,
              runId,
              globalLayer,
              now: Date.now(),
            });
          } catch {
            /* 单个候选失败不影响主循环 */
          }
          syncMemoryNow();
          maybeCheckpoint();
          continue;
        }

        let actionId;
        do {
          actionId = `act-${ledger.ledgerPrefix}-${randomHex(4)}`;
        } while (existingActionIds.has(actionId));
        existingActionIds.add(actionId);

        const resolvedCwd = validation.resolvedCwd;
        const pidFile = pidFilePath(dataDir, actionId);
        const toolResolutionPath = path.join(dataDir, 'tmp', `tool-resolution-${actionId}.json`);
        const env = buildActionEnv({
          workspace: ws,
          command: validation.command,
          sessionId,
          runId,
          actionId,
          pidFile,
          dataDir,
          bashPath: bashInfo.path,
          config,
          rsiHome: config.rsiHome,
          rsiRoot: INSTALL_ROOT,
          modes: [],
          globalHead: '',
          agentId: 'main',
          toolResolutionPath,
        });
        const digest = envDigest(env);

        // 动作开始前固定工具解析快照（写入 .rsi/tmp/resolve/<actionId>.json）。
        try {
          m1a.writeResolve({ actionId, sessionId, runId });
        } catch {
          /* 解析表写失败：该动作内工具 shim 会以 127 退出，不影响主循环 */
        }
        emit(
          'action.registered',
          {
            actionId,
            turn: turnsUsed,
            callIndex: call.callIndex,
            callId: call.callId,
            tool: 'bash',
            args: validation.ledgerArgs,
            cwd: eventPath(resolvedCwd),
            timeoutMs: validation.timeoutMs,
            envDigest: digest,
          },
          { sessionId, runId, fsync: true },
        );
        actionsUsed += 1;

        let obs;
        const actionAc = new AbortController();
        const onParentAbort = () => actionAc.abort();
        if (opts.signal) {
          if (opts.signal.aborted) actionAc.abort();
          else opts.signal.addEventListener('abort', onParentAbort, { once: true });
        }
        let stopPoll = null;
        try {
          if (m1a.hasPendingStop()) actionAc.abort();
        } catch {
          /* ignore */
        }
        stopPoll = setInterval(() => {
          try {
            if (!actionAc.signal.aborted && m1a.hasPendingStop()) actionAc.abort();
            const fc = pollForkControlNow();
            if (!actionAc.signal.aborted && fc && !fc.pause) actionAc.abort();
          } catch {
            /* ignore */
          }
        }, 250);
        try {
          obs = await runAction(
            {
              bashPath: bashInfo.path,
              workspace: ws,
              command: validation.command,
              cwd: resolvedCwd,
              timeoutMs: validation.timeoutMs,
              actionId,
              sessionId,
              runId,
              config,
              env,
            },
            {
              signal: actionAc.signal,
              onStarted: ({ pgid, pid, startedAt, startId }) => {
                emit('action.started', { actionId, pgid, pid, startedAt, ...(startId ? { startId } : {}) }, { sessionId, runId, fsync: true });
              },
              // 测试/审计用故障注入：默认真实 fs；runAgent 可选传 opts.actionFsOps（仅内部测试使用）。
              ...(opts.actionFsOps ? { fsOps: opts.actionFsOps } : {}),
            },
          );
        } catch (err) {
          obs = makeFallbackObservation(ws, err, resolvedCwd, [bashInfo.path, '--noprofile', '--norc', '-c', '<wrapper>']);
        } finally {
          clearInterval(stopPoll);
          if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
          try {
            await m1a.cleanupActionToolProcesses(actionId);
          } catch {
            /* 进程组清理失败不阻塞动作收口 */
          }
        }

        // C3：证据 blob 写入/fsync/rename 失败时不得写引用缺失或不完整 blob 的 evidence.recorded；
        // 动作只按 internal_error/evidence_write_failed 收口并 unjudged。
        const evidenceWriteFailed = Boolean(obs?.evidenceWriteFailed);
        // 证据先于 action.executed 落账（stdout → stderr），空输出也各一条；evidenceId 独立生成。
        const evidenceIds = [];
        if (!evidenceWriteFailed) {
          for (const kind of ['stdout', 'stderr']) {
            const meta = obs[kind] ?? { sha256: EMPTY_SHA256, bytes: 0 };
            const sha256 = String(meta.sha256).replace(/^sha256:/, '');
            let evidenceId;
            do {
              evidenceId = `ev-${ledger.ledgerPrefix}-${randomHex(4)}`;
            } while (existingEvidenceIds.has(evidenceId));
            existingEvidenceIds.add(evidenceId);
            emit(
              'evidence.recorded',
              {
                evidenceId,
                actionId,
                kind,
                label: `${kind} of ${actionId}`,
                sha256: `sha256:${sha256}`,
                bytes: meta.bytes ?? 0,
                sourcePath: eventPath(meta.path ?? blobPathFor(ws, sha256)),
              },
              { sessionId, runId, fsync: true },
            );
            evidenceIds.push(evidenceId);
          }
          // 文件证据请求：动作结束后、action.executed 之前捕获（合法条目先落 evidence.recorded）。
          try {
            m1a.captureFileEvidence(actionId);
          } catch {
            /* 捕获异常不阻塞主循环 */
          }
        }

        const preview = obs.preview ?? {};
        const executedData = {
          actionId,
          tool: 'bash',
          outcome: obs.outcome,
          exitCode: obs.exitCode ?? null,
          signal: obs.signal ?? null,
          startedAt: obs.startedAt ?? null,
          endedAt: obs.endedAt ?? null,
          durationMs: obs.durationMs ?? 0,
          argv: obs.argv ?? null,
          cwd: eventPath(obs.cwd ?? resolvedCwd),
          stdout: { sha256: `sha256:${String(obs.stdout?.sha256 ?? EMPTY_SHA256).replace(/^sha256:/, '')}`, bytes: obs.stdout?.bytes ?? 0 },
          stderr: { sha256: `sha256:${String(obs.stderr?.sha256 ?? EMPTY_SHA256).replace(/^sha256:/, '')}`, bytes: obs.stderr?.bytes ?? 0 },
          evidenceIds,
          preview: {
            stdoutHead: preview.stdoutHead ?? '',
            stdoutTail: preview.stdoutTail ?? '',
            stderrHead: preview.stderrHead ?? '',
            stderrTail: preview.stderrTail ?? '',
            truncated: Boolean(preview.truncated),
            invalidUtf8: Number.isFinite(preview.invalidUtf8) ? preview.invalidUtf8 : 0,
          },
          kill: obs.kill ?? null,
        };
        if (evidenceWriteFailed) {
          executedData.outcome = 'internal_error';
          executedData.error = sanitizeSecretText(obs.error || 'evidence_write_failed', config);
          executedData.evidenceWriteFailed = true;
          executedData.errorCode = 'evidence_write_failed';
        } else if (obs.error) executedData.error = sanitizeSecretText(obs.error, config);
        if (obs.outcome !== 'completed' || obs.exitCode === null || obs.exitCode === undefined || obs.exitCode !== 0) {
          try {
            const stderrText = readBlobText(obs.stderr?.sha256 ?? EMPTY_SHA256, 65536).replace(/^(?:\[trial\] [^\n]*\r?\n)+/, '');
            executedData.errorSig = actionErrorSig({
              stderrText,
              workspace: ws,
              outcome: obs.outcome,
              exitCode: obs.exitCode ?? null,
            });
          } catch {
            /* errorSig 计算失败不阻塞 */
          }
        }
        emit('action.executed', executedData, { sessionId, runId, fsync: true });

        let evaluation;
        if (validation.expect === undefined) {
          evaluation = { verdict: 'unjudged', matched: [], unmatched: [], reason: 'no-expectation' };
        } else {
          try {
            evaluation = evaluate(validation.expect, obs, {
              readBlobText,
              workspace: ws,
              scanLimitBytes: config.eval.maxScanBytes,
              regexTimeoutMs: config.eval.regexTimeoutMs,
            });
          } catch (err) {
            evaluation = { verdict: 'unjudged', matched: [], unmatched: [], reason: `评估异常：${err?.message ?? String(err)}` };
          }
        }
        const evalData = {
          actionId,
          verdict: evaluation.verdict,
          matched: evaluation.matched ?? [],
          unmatched: evaluation.unmatched ?? [],
          evaluator: EVALUATOR,
        };
        if (evaluation.reason) evalData.reason = sanitizeSecretText(evaluation.reason, config);
        emit('expectation.evaluated', evalData, { sessionId, runId, fsync: true });

        // 证据请求的不合格条目：在 expectation.evaluated 之后写一条 rejection。
        try {
          m1a.finishFileEvidence(actionId);
        } catch {
          /* ignore */
        }
        {
          const fc = pollForkControlNow();
          if (fc) return await finish('cancelled', { reason: fc.reason });
        }
        if (opts.signal?.aborted) {
          return await finish('cancelled', { reason: '执行动作期间收到取消信号' });
        }
        // 边界：人类命令 → 请求队列 → 生命周期规则 → 注册表 swap。
        {
          const bres = await m1a.boundary({ atRunEnd: false });
          if (bres.stop) return await finish('cancelled', { reason: bres.closed ? 'session_closed' : 'human_stop' });
          if (bres.pause) return await finish('paused', { reason: 'human_pause' });
        }
        consumeUiIncidentsNow();
        // 动作边界：生命周期规则之后做晋升对账/自动扫描（不插入 action.registered..expectation.evaluated 之间）
        try {
          await runPromotionMaintenance({
            ws,
            ledger,
            emit,
            config,
            events: () => ledger.readAll(),
            sessionId,
            runId,
            globalLayer,
            now: Date.now(),
          });
        } catch {
          /* 单个候选失败不影响主循环 */
        }
        syncMemoryNow();
        maybeCheckpoint();
      }
    }

  } finally {
    if (forkHeartbeatTimer) {
      try {
        clearInterval(forkHeartbeatTimer);
      } catch {
        /* ignore */
      }
      forkHeartbeatTimer = null;
    }
    try {
      ledger?.close();
    } catch {
      /* ignore */
    }
    lock.release();
  }
}

export { validateHints, workspaceJsonPath };
