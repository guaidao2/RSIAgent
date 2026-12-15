// M1a 请求队列、人类命令队列与工具/验证/claim 闭环引擎。
// 契约：docs/m1a-contract.md §4、§5、§7、§8、§13。
// 内核仍是唯一账本写者；请求只在没有未闭合动作的边界被消费。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { canonicalize, sha256Tag, sha256Hex, blobPathFor } from './ledger.mjs';
import { archiveFork } from './fork.mjs';
import {
  validateManifest,
  validateToolName,
  isValidVersion,
  createSnapshot,
  verifyVersionDir,
  projectTools,
  projectChanges,
  projectVerifications,
  quarantineFromEvents,
  readQuarantineMarkers,
  writeQuarantineMarker,
  removeQuarantineMarker,
  registryShaOf,
  readRegistryCache,
  writeRegistryCache,
  REGISTRY_SCHEMA,
  RESOLVE_SCHEMA,
  atomicWriteFile,
  readJsonFileOrNull,
  stagingDir,
  versionDir,
  toolDir,
  ensureRsiShim,
  ensureToolShim,
  shimNamesFromEvents,
  compareCodePoints,
} from './tools.mjs';
import {
  validateIntentTrigger,
  projectIntents,
  validateClaimRefs,
  validateExperienceRefs,
  M1A_ID_RE,
} from './claims.mjs';
import {
  resolveOracleSpec,
  oracleFilesIntact,
  requestOracleWorkspaceErrors,
  executeOracleSuites,
  executePromptOracleSuites,
  executeUiOracleSuites,
  finalizeRunData,
  verdictFromRun,
} from './verify.mjs';
import { criteriaFromConfig, limitsFromConfig, normalizeOracleSpec } from './m1a-config.mjs';
import { killGroup } from './bash.mjs';
import {
  validateHumanObject,
  validateExperiencePayload,
  validateExperienceRetirePayload,
  provenanceOf,
  isKnownHumanKind,
  isConsumedHumanKind,
  HUMAN_SCHEMA as HUMAN_SCHEMA_SHARED,
  COMMAND_ID_RE as COMMAND_ID_RE_SHARED,
} from './human-control.mjs';
import {
  createUiSnapshot,
  discoverUiPlugins,
  projectPluginEvents,
  resolveActiveUi,
  readUiQuarantineMarkers,
  verifyUiVersionDir,
  uiVersionDirFor,
  rebuildUiRegistry,
  BUILTIN_UI_NAME,
  UI_PLUGIN_RESERVED,
} from './plugins.mjs';
import {
  resolveActiveModes,
  resolveActiveAddenda,
  computePromptSetSha,
  projectExperienceState,
  experienceContentSha,
  readAddendumFile,
  addendumAbsPath,
  addendumRelPath,
  stagingPromptDir,
  isValidPatchSectionName,
  isReservedSection,
  DEFAULT_CIVILIZATION,
} from './civilization.mjs';
import {
  syncMemorySnapshot,
  verifyMemorySnapshot,
  restoreMemoryFiles,
  latestMemorySnapshot,
  memorySnapshotDir,
} from './memory.mjs';
import { checkWorkspacePath, ensureWorkspaceDir } from './path-safety.mjs';
import {
  validateModeDefinition,
  validateModeName,
  resolveModeState,
  resolveModeCatalog,
  checkExtendsResolvable,
  vetoedModeNames,
  modeDefinitionSha,
} from './modes.mjs';
import { resolveToolCandidates } from './tool-resolve.mjs';
import { attemptPromotion, parsePromotionTarget, projectPromotions, globalLayerEnabled } from './promotion.mjs';
import {
  applyModeProposal,
  planModeCommand,
  applyModeCommand,
  validModeEvidence,
} from './mode-control.mjs';

const REQUEST_SCHEMA = 'rsi.request/1';
const HUMAN_SCHEMA = HUMAN_SCHEMA_SHARED;
const REQUEST_ID_RE = /^req-\d{16}-[0-9a-f]{8}$/;
const COMMAND_ID_RE = COMMAND_ID_RE_SHARED;
const HASH_RE = /^sha256:[0-9a-f]{64}$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function closedKeys(obj, allowed, label, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${label} 含未知字段：${k}`);
  }
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

export function requestsDir(ws) {
  return path.join(path.resolve(ws), '.rsi', 'requests');
}
export function humanDir(ws) {
  return path.join(path.resolve(ws), '.rsi', 'human');
}
export function evidenceRequestsDir(ws) {
  return path.join(path.resolve(ws), '.rsi', 'evidence-requests');
}

// ---------------------------------------------------------------------------
// ID 与请求文件写入
// ---------------------------------------------------------------------------

function nowMicros16() {
  const us = BigInt(Date.now()) * 1000n + (process.hrtime.bigint() % 1000n);
  return String(us).padStart(16, '0').slice(-16);
}

export function makeRequestId() {
  return `req-${nowMicros16()}-${crypto.randomBytes(4).toString('hex')}`;
}

export function makeCommandId() {
  return `cmd-${nowMicros16()}-${crypto.randomBytes(4).toString('hex')}`;
}

export function makeQuarantineId() {
  return `qtn-${nowMicros16()}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 内容寻址 blob 写入并 fsync（先落盘再写 evidence.recorded，避免账本引用到不存在的证据）。 */
function writeBlobFsync(ws, buf) {
  const hex = sha256Hex(buf);
  const file = blobPathFor(ws, hex);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) {
    const fd = fs.openSync(file, 'w');
    try {
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  return { hex, file };
}

/** CLI/runner 写请求文件：tmp + fsync + rename；绝不等 ack。 */
export function submitRequest(ws, { kind, payload, origin }) {
  const requestId = makeRequestId();
  const obj = {
    schema: REQUEST_SCHEMA,
    requestId,
    kind,
    createdAt: new Date().toISOString(),
    origin: origin && isPlainObject(origin) ? origin : {},
    payload: payload ?? {},
  };
  atomicWriteFile(path.join(requestsDir(ws), `${requestId}.json`), `${canonicalize(obj)}\n`);
  return requestId;
}

/**
 * 人类命令写入 .rsi/human/。来源/可信度由入口派生（P0-1）：
 * 只有交互 TTY CLI 直接入口传 cli/true；脚本/文件/测试默认 file/false；TUI 写 ui/false。
 */
export function submitHumanCommand(ws, { kind, payload, origin = 'file', channel = 'file', source = 'file', confirmed = false }) {
  const commandId = makeCommandId();
  const obj = {
    schema: HUMAN_SCHEMA,
    commandId,
    kind,
    createdAt: new Date().toISOString(),
    origin,
    channel,
    source,
    confirmed: Boolean(confirmed),
    payload: payload ?? {},
  };
  atomicWriteFile(path.join(humanDir(ws), `${commandId}.json`), `${canonicalize(obj)}\n`);
  return commandId;
}

// ---------------------------------------------------------------------------
// 封闭 schema 校验
// ---------------------------------------------------------------------------

const AUTHORITY_KIND_RE =
  /^(human\.|tool\.lifecycle$|change\.(proposed|adopted|rejected)$|verification\.(run|verdict)$|evidence\.recorded$|intent\.(created|state)$|claim\.recorded$|experience\.recorded$|promotion\.|mode\.|plugin\.|ledger\.|tool\.registry\.|tool\.load\.|session\.|run\.|action\.|expectation\.|context\.|budget\.|turn\.|model\.)/;

const ALLOWED_REQUEST_KINDS = new Set([
  'intent.submit',
  'verification.plan',
  'tool.publish',
  'tool.rollback',
  'tool.retire',
  'claim.record',
  'experience.submit',
  'experience.retire',
  'prompt.publish',
  'tool.invoked',
  'promotion.propose',
  'mode.propose',
  'plugin.publish',
  'fork.create',
  'fork.cancel',
  'fork.pause',
  'fork.resume',
  'fork.archive',
  'fork.reconcile',
  'merge.propose',
  'fork.merge.propose',
]);

export function classifyRequestKind(kind) {
  if (typeof kind !== 'string' || kind.length === 0) return { ok: false, reason: 'schema_invalid' };
  if (ALLOWED_REQUEST_KINDS.has(kind)) return { ok: true, reason: null };
  if (AUTHORITY_KIND_RE.test(kind)) return { ok: false, reason: 'authority_denied' };
  return { ok: false, reason: 'unsupported_kind' };
}

function validateTriggerShape(trigger, errors) {
  if (!isPlainObject(trigger)) {
    errors.push('trigger 必须是对象');
    return;
  }
  closedKeys(trigger, ['type', 'refs'], 'trigger', errors);
  if (typeof trigger.type !== 'string') errors.push('trigger.type 必须是字符串');
  if (!Array.isArray(trigger.refs) || trigger.refs.some((r) => typeof r !== 'string')) errors.push('trigger.refs 必须是字符串数组');
}

function validateCitesShape(cites, errors) {
  if (!isPlainObject(cites)) {
    errors.push('cites 必须是对象');
    return;
  }
  closedKeys(cites, ['actions', 'evidence'], 'cites', errors);
  for (const f of ['actions', 'evidence']) {
    if (cites[f] !== undefined && (!Array.isArray(cites[f]) || cites[f].some((x) => typeof x !== 'string'))) {
      errors.push(`cites.${f} 必须是字符串数组`);
    }
  }
}

function validatePayloadShape(kind, payload) {
  const errors = [];
  if (!isPlainObject(payload)) return { ok: false, errors: ['payload 必须是对象'] };
  const str = (v) => typeof v === 'string';
  switch (kind) {
    case 'intent.submit': {
      closedKeys(payload, ['title', 'statement', 'trigger'], 'payload', errors);
      if (!isNonEmptyString(payload.title) || payload.title.length > 500) errors.push('payload.title 必须是 1..500 字符字符串');
      if (payload.statement !== undefined && (!str(payload.statement) || payload.statement.length > 4000)) errors.push('payload.statement 必须是不超过 4000 字符的字符串');
      if (payload.trigger === undefined) errors.push('缺少 payload.trigger');
      else validateTriggerShape(payload.trigger, errors);
      break;
    }
    case 'verification.plan': {
      closedKeys(payload, ['intentId', 'tool', 'prompt', 'plugin', 'mode', 'suiteId', 'oracle'], 'payload', errors);
      if (!str(payload.intentId)) errors.push('payload.intentId 必须是字符串');
      const hasTool = payload.tool !== undefined;
      const hasPrompt = payload.prompt !== undefined;
      const hasPlugin = payload.plugin !== undefined;
      if ([hasTool, hasPrompt, hasPlugin].filter(Boolean).length !== 1) errors.push('payload 必须且只能包含 tool、prompt 或 plugin 之一');
      if (hasTool && !str(payload.tool)) errors.push('payload.tool 必须是字符串');
      if (hasPrompt && (!str(payload.prompt) || !isValidPatchSectionName(payload.prompt))) errors.push('payload.prompt 必须是合法提示词 section 名');
      if (hasPlugin && (!str(payload.plugin) || !/^[a-z][a-z0-9-]*$/.test(payload.plugin))) errors.push('payload.plugin 必须是字符串');
      if (!['oracle', 'trial', 'shadow'].includes(payload.mode)) errors.push('payload.mode 必须是 oracle|trial');
      if (payload.suiteId !== undefined && !str(payload.suiteId)) errors.push('payload.suiteId 必须是字符串');
      if (payload.oracle !== undefined) {
        if (!isPlainObject(payload.oracle)) errors.push('payload.oracle 必须是对象');
        else if (payload.mode !== 'oracle') errors.push('payload.oracle 仅在 mode:"oracle" 时允许');
      }
      break;
    }
    case 'plugin.publish': {
      closedKeys(payload, ['name', 'version'], 'payload', errors);
      if (!str(payload.name) || !/^[a-z][a-z0-9-]*$/.test(payload.name)) errors.push('payload.name 必须是合法 UI 插件名');
      if (!str(payload.version)) errors.push('payload.version 必须是字符串');
      break;
    }
    case 'tool.publish': {
      closedKeys(payload, ['name', 'version'], 'payload', errors);
      if (!str(payload.name)) errors.push('payload.name 必须是字符串');
      if (!str(payload.version)) errors.push('payload.version 必须是字符串');
      break;
    }
    case 'tool.rollback': {
      closedKeys(payload, ['name', 'toVersion', 'reason', 'modeSet'], 'payload', errors);
      if (!str(payload.name)) errors.push('payload.name 必须是字符串');
      if (payload.toVersion !== undefined && !str(payload.toVersion)) errors.push('payload.toVersion 必须是字符串');
      if (payload.reason !== undefined && (!str(payload.reason) || payload.reason.length > 500)) errors.push('payload.reason 必须是不超过 500 字符的字符串');
      if (payload.modeSet !== undefined && typeof payload.modeSet !== 'string') errors.push('payload.modeSet 必须是字符串');
      break;
    }
    case 'tool.retire': {
      closedKeys(payload, ['name', 'version', 'reason', 'modeSet'], 'payload', errors);
      if (!str(payload.name)) errors.push('payload.name 必须是字符串');
      if (payload.version !== undefined && !str(payload.version)) errors.push('payload.version 必须是字符串');
      if (payload.reason !== undefined && (!str(payload.reason) || payload.reason.length > 500)) errors.push('payload.reason 必须是不超过 500 字符的字符串');
      if (payload.modeSet !== undefined && typeof payload.modeSet !== 'string') errors.push('payload.modeSet 必须是字符串');
      break;
    }
    case 'claim.record': {
      closedKeys(payload, ['text', 'confidence', 'intentId', 'cites'], 'payload', errors);
      if (!isNonEmptyString(payload.text) || payload.text.length > 4000) errors.push('payload.text 必须是 1..4000 字符字符串');
      if (payload.confidence !== undefined && (typeof payload.confidence !== 'number' || !Number.isFinite(payload.confidence) || payload.confidence < 0 || payload.confidence > 1)) {
        errors.push('payload.confidence 必须是 0..1 的数');
      }
      if (payload.intentId !== undefined && !str(payload.intentId)) errors.push('payload.intentId 必须是字符串');
      if (payload.cites !== undefined) validateCitesShape(payload.cites, errors);
      break;
    }
    case 'experience.submit': {
      const r = validateExperiencePayload(payload);
      if (!r.ok) errors.push(...r.errors);
      break;
    }
    case 'experience.retire': {
      const r = validateExperienceRetirePayload(payload);
      if (!r.ok) errors.push(...r.errors);
      break;
    }
    case 'prompt.publish': {
      closedKeys(payload, ['section', 'file', 'modes'], 'payload', errors);
      if (!str(payload.section)) errors.push('payload.section 必须是字符串');
      if (!isNonEmptyString(payload.file)) errors.push('payload.file 必须是非空字符串');
      if (payload.modes !== undefined && (!Array.isArray(payload.modes) || payload.modes.some((m) => typeof m !== 'string' || m.length === 0 || m.length > 64))) {
        errors.push('payload.modes 必须是字符串数组');
      }
      break;
    }
    case 'tool.invoked': {
      closedKeys(payload, ['tool', 'version', 'stateAtInvoke', 'outcome', 'exitCode', 'durationMs', 'startedAt', 'endedAt', 'errorSig', 'depth', 'registryRevision', 'startupFailure', 'layer', 'scope'], 'payload', errors);
      if (payload.layer !== undefined && !['workspace', 'global'].includes(payload.layer)) errors.push('payload.layer 必须是 workspace|global');
      if (payload.scope !== undefined && typeof payload.scope !== 'string') errors.push('payload.scope 必须是字符串');
      if (!str(payload.tool)) errors.push('payload.tool 必须是字符串');
      if (!str(payload.version)) errors.push('payload.version 必须是字符串');
      if (!['trial', 'stable'].includes(payload.stateAtInvoke)) errors.push('payload.stateAtInvoke 必须是 trial|stable');
      if (!['completed', 'timeout', 'spawn_error', 'tampered'].includes(payload.outcome)) errors.push('payload.outcome 不合法');
      if (payload.exitCode !== null && !(typeof payload.exitCode === 'number' && Number.isInteger(payload.exitCode))) errors.push('payload.exitCode 必须是整数或 null');
      if (typeof payload.durationMs !== 'number' || !Number.isFinite(payload.durationMs) || payload.durationMs < 0) errors.push('payload.durationMs 必须是非负数');
      for (const f of ['startedAt', 'endedAt']) {
        if (typeof payload[f] !== 'string' || Number.isNaN(Date.parse(payload[f]))) errors.push(`payload.${f} 必须是可解析的 ISO 时间`);
      }
      if (payload.errorSig !== null && !(typeof payload.errorSig === 'string' && HASH_RE.test(payload.errorSig))) errors.push('payload.errorSig 必须是 sha256:<64hex> 或 null');
      if (!Number.isInteger(payload.depth) || payload.depth < 0 || payload.depth > 8) errors.push('payload.depth 必须是 0..8 整数');
      if (!Number.isInteger(payload.registryRevision) || payload.registryRevision < 0) errors.push('payload.registryRevision 必须是非负整数');
      if (payload.startupFailure !== undefined && typeof payload.startupFailure !== 'boolean') errors.push('payload.startupFailure 必须是布尔值');
      break;
    }
    case 'promotion.propose': {
      closedKeys(payload, ['kind', 'id', 'name', 'version', 'reason'], 'payload', errors);
      if (!['tool', 'ui', 'experience', 'mode'].includes(payload.kind)) errors.push('payload.kind 必须是 tool|ui|experience|mode');
      for (const f of ['id', 'name', 'version', 'reason']) if (payload[f] !== undefined && payload[f] !== null && !str(payload[f])) errors.push(`payload.${f} 必须是字符串`);
      if (payload.kind === 'experience' && !isNonEmptyString(payload.id)) errors.push('experience 晋升需要 payload.id');
      if (payload.kind === 'mode' && !isNonEmptyString(payload.name)) errors.push('mode 晋升需要 payload.name');
      if ((payload.kind === 'tool' || payload.kind === 'ui') && (!isNonEmptyString(payload.name) || !isNonEmptyString(payload.version))) errors.push('tool/ui 晋升需要 payload.name 与 payload.version');
      if (typeof payload.reason === 'string' && payload.reason.length > 1000) errors.push('payload.reason 过长');
      break;
    }
    case 'mode.propose': {
      closedKeys(payload, ['action', 'modes', 'definition', 'modeId', 'evidenceIds', 'reason'], 'payload', errors);
      if (!['activate', 'deactivate', 'create', 'extend', 'retire'].includes(payload.action)) errors.push('payload.action 必须是 activate|deactivate|create|extend|retire');
      if (payload.modes !== undefined && (!Array.isArray(payload.modes) || payload.modes.some((m) => typeof m !== 'string'))) errors.push('payload.modes 必须是字符串数组');
      if (payload.definition !== undefined && payload.definition !== null && !isPlainObject(payload.definition)) errors.push('payload.definition 必须是对象或 null');
      if (payload.evidenceIds !== undefined && (!Array.isArray(payload.evidenceIds) || payload.evidenceIds.some((x) => typeof x !== 'string'))) errors.push('payload.evidenceIds 必须是字符串数组');
      if (payload.modeId !== undefined && payload.modeId !== null && typeof payload.modeId !== 'string') errors.push('payload.modeId 必须是字符串或 null');
      if (payload.reason !== undefined && payload.reason !== null && typeof payload.reason !== 'string') errors.push('payload.reason 必须是字符串或 null');
      break;
    }
    case 'fork.create': {
      closedKeys(payload, ['mission', 'modes', 'mode', 'candidates', 'workspacePolicy', 'budget', 'budgetMode', 'timeoutMs', 'supervisor', 'purpose', 'baseline', 'experiment', 'baselineForkId', 'start', 'noStart', 'reason'], 'payload', errors);
      if (!isNonEmptyString(payload.mission) || payload.mission.length > 20000) errors.push('payload.mission 必须是 1..20000 字符字符串');
      if (payload.modes !== undefined && (!Array.isArray(payload.modes) || payload.modes.some((m) => typeof m !== 'string'))) errors.push('payload.modes 必须是字符串数组');
      if (payload.mode !== undefined && !str(payload.mode)) errors.push('payload.mode 必须是字符串');
      if (payload.candidates !== undefined && (!Array.isArray(payload.candidates) || payload.candidates.some((c) => typeof c !== 'string'))) errors.push('payload.candidates 必须是字符串数组');
      if (payload.workspacePolicy !== undefined && !['copy', 'new'].includes(payload.workspacePolicy)) errors.push('payload.workspacePolicy 必须是 copy|new');
      if (payload.budget !== undefined && !isPlainObject(payload.budget)) errors.push('payload.budget 必须是对象');
      if (payload.budgetMode !== undefined && !['limited', 'unlimited', 'infinite'].includes(String(payload.budgetMode).toLowerCase())) errors.push('payload.budgetMode 必须是 limited|unlimited');
      if (payload.timeoutMs !== undefined && (!Number.isInteger(payload.timeoutMs) || payload.timeoutMs <= 0)) errors.push('payload.timeoutMs 必须是正整数');
      if (payload.supervisor !== undefined && !['parent', 'human', 'both'].includes(payload.supervisor)) errors.push('payload.supervisor 必须是 parent|human|both');
      if (payload.experiment !== undefined && !isPlainObject(payload.experiment)) errors.push('payload.experiment 必须是对象');
      break;
    }
    case 'fork.cancel':
    case 'fork.pause':
    case 'fork.archive': {
      closedKeys(payload, ['forkId', 'reason'], 'payload', errors);
      if (!str(payload.forkId)) errors.push('payload.forkId 必须是字符串');
      if (payload.reason !== undefined && !str(payload.reason)) errors.push('payload.reason 必须是字符串');
      break;
    }
    case 'fork.resume': {
      closedKeys(payload, ['forkId', 'reason', 'budget', 'budgetMode', 'maxTurns', 'maxActions', 'wallClockMs'], 'payload', errors);
      if (!str(payload.forkId)) errors.push('payload.forkId 必须是字符串');
      if (payload.reason !== undefined && !str(payload.reason)) errors.push('payload.reason 必须是字符串');
      if (payload.budget !== undefined && !isPlainObject(payload.budget)) errors.push('payload.budget 必须是对象');
      break;
    }
    case 'fork.reconcile': {
      closedKeys(payload, ['forkId'], 'payload', errors);
      if (payload.forkId !== undefined && typeof payload.forkId !== 'string') errors.push('payload.forkId 必须是字符串');
      break;
    }
    case 'merge.propose':
    case 'fork.merge.propose': {
      closedKeys(payload, ['forkId', 'target', 'refs', 'supersede', 'reason', 'baselineForkId', 'comparison'], 'payload', errors);
      if (!isNonEmptyString(payload.forkId)) errors.push('payload.forkId 必须是非空字符串');
      if (!isNonEmptyString(payload.target)) errors.push('payload.target 必须是非空字符串（kind:id）');
      for (const f of ['refs', 'supersede']) {
        if (payload[f] !== undefined && (!Array.isArray(payload[f]) || payload[f].some((x) => typeof x !== 'string'))) errors.push(`payload.${f} 必须是字符串数组`);
      }
      if (payload.reason !== undefined && !str(payload.reason)) errors.push('payload.reason 必须是字符串');
      if (payload.baselineForkId !== undefined && payload.baselineForkId !== null && !str(payload.baselineForkId)) errors.push('payload.baselineForkId 必须是字符串或 null');
      if (payload.comparison !== undefined && payload.comparison !== null && !isPlainObject(payload.comparison)) errors.push('payload.comparison 必须是对象或 null');
      break;
    }
    default:
      errors.push(`未知 kind：${kind}`);
  }
  return { ok: errors.length === 0, errors };
}

/** 校验请求对象（文件名已确认是 <requestId>.json 形式）。 */
export function validateRequestObject(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, reason: 'schema_invalid', errors: ['请求必须是 JSON 对象'], kind: null };
  const topAllowed = ['schema', 'requestId', 'kind', 'createdAt', 'origin', 'payload'];
  for (const k of Object.keys(obj)) {
    if (!topAllowed.includes(k)) errors.push(`顶层含未知字段：${k}`);
  }
  if (obj.schema !== REQUEST_SCHEMA) errors.push(`schema 必须是 ${REQUEST_SCHEMA}`);
  if (typeof obj.requestId !== 'string' || !REQUEST_ID_RE.test(obj.requestId)) errors.push('requestId 不合法');
  if (typeof obj.createdAt !== 'string' || Number.isNaN(Date.parse(obj.createdAt))) errors.push('createdAt 必须可解析为 ISO 时间');
  if (!isPlainObject(obj.origin)) errors.push('origin 必须是对象');
  else {
    closedKeys(obj.origin, ['sessionId', 'runId', 'actionId', 'agentId'], 'origin', errors);
    for (const [k, v] of Object.entries(obj.origin)) {
      if (typeof v !== 'string') errors.push(`origin.${k} 必须是字符串`);
    }
  }
  if (!hasOwn(obj, 'payload')) errors.push('缺少 payload');
  if (errors.length > 0) return { ok: false, reason: 'schema_invalid', errors, kind: typeof obj.kind === 'string' ? obj.kind : null };
  const kindCheck = classifyRequestKind(obj.kind);
  if (!kindCheck.ok) return { ok: false, reason: kindCheck.reason, errors, kind: obj.kind };
  const payloadCheck = validatePayloadShape(obj.kind, obj.payload);
  if (!payloadCheck.ok) return { ok: false, reason: 'schema_invalid', errors: payloadCheck.errors, kind: obj.kind };
  return { ok: true, reason: null, errors: [], kind: obj.kind };
}

export { validateHumanObject };

// ---------------------------------------------------------------------------
// 只读队列视图（status 用）
// ---------------------------------------------------------------------------

function safeListDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).map((d) => d.name);
  } catch {
    return [];
  }
}

export function listPendingRequests(ws) {
  const out = [];
  for (const name of safeListDir(requestsDir(ws)).sort(compareCodePoints)) {
    if (name.startsWith('.') || name === 'processed' || name === 'quarantine') continue;
    const abs = path.join(requestsDir(ws), name);
    let kind = null;
    let requestId = null;
    try {
      const obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (isPlainObject(obj)) {
        kind = typeof obj.kind === 'string' ? obj.kind : null;
        requestId = typeof obj.requestId === 'string' ? obj.requestId : null;
      }
    } catch {
      /* 无法解析的仍列为 pending */
    }
    out.push({ file: name, requestId, kind });
  }
  return out;
}

export function countProcessedRequests(ws) {
  const dir = path.join(requestsDir(ws), 'processed');
  return safeListDir(dir).filter((n) => !n.startsWith('.') && n.endsWith('.json')).length;
}

/** 只读列出 .rsi/human/ 中仍未消费的命令（宿主启动类/未知 kind 保留 pending）。 */
export function listPendingHuman(ws) {
  const out = [];
  for (const name of safeListDir(humanDir(ws)).sort(compareCodePoints)) {
    if (name.startsWith('.') || name === 'processed' || name === 'quarantine') continue;
    if (!/^cmd-\d{16}-[0-9a-f]{8}\.json$/.test(name)) continue;
    const abs = path.join(humanDir(ws), name);
    let obj = null;
    try {
      if (fs.lstatSync(abs).isFile()) obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch {
      obj = null;
    }
    const kind = isPlainObject(obj) && typeof obj.kind === 'string' ? obj.kind : null;
    out.push({
      file: name,
      commandId: isPlainObject(obj) && typeof obj.commandId === 'string' ? obj.commandId : null,
      kind,
      channel: isPlainObject(obj) ? obj.channel ?? (obj.origin?.kind ?? null) : null,
      source: isPlainObject(obj) ? obj.source ?? null : null,
      createdAt: isPlainObject(obj) && typeof obj.createdAt === 'string' ? obj.createdAt : null,
      supported: kind !== null && isConsumedHumanKind(kind),
      known: kind !== null && isKnownHumanKind(kind),
      unsupported: !(kind !== null && isConsumedHumanKind(kind)),
    });
  }
  return out;
}

/** 已消费人类命令数量（processed/ 下文件数，只读；目录缺失返回 0）。 */
export function countProcessedHuman(ws) {
  try {
    return fs.readdirSync(path.join(humanDir(ws), 'processed')).filter((n) => n.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// 引擎
// ---------------------------------------------------------------------------

/**
 * M1a 引擎：持有一份内存注册表，提供 boot/boundary/writeResolve/文件证据捕获等接口。
 * 所有事件都通过 options.emit 写账本（loop 注入，保证 onEvent/会话信封一致）。
 */
export function createM1aEngine(options) {
  const {
    ws: rawWs,
    dataDir: rawDataDir,
    ledger,
    config,
    bashPath = 'bash',
    installRoot,
    sessionId,
    runId,
    emit: rawEmit,
    nodePath = process.execPath,
    mainConfig = null,
    basePrompt: rawBasePrompt = null,
    globalLayer: globalLayerOption = null,
    fork: forkOption = null,
    pluginControl = null,
    forkControl = null,
    originFork = null,
  } = options;
  const ws = path.resolve(rawWs);
  const dataDir = path.resolve(rawDataDir);
  const prefix = ledger.ledgerPrefix;
  const cfg = config;
  const mainCfg = mainConfig;

  function basePromptText() {
    if (typeof rawBasePrompt === 'string') return rawBasePrompt;
    try {
      return fs.readFileSync(path.join(installRoot ?? '', 'prompts', 'base.md'), 'utf8');
    } catch {
      return '';
    }
  }

  function activeModesNow(events = eventsNow()) {
    return resolveActiveModes(events, mainCfg ?? {}, { globalLayer: globalLayerOption, fork: forkOption }).activeModes;
  }

  function modeStateNow(events = eventsNow()) {
    return resolveModeState(events, mainCfg ?? {}, { globalLayer: globalLayerOption, fork: forkOption });
  }

  function civCfg() {
    return mainCfg?.civilization ?? DEFAULT_CIVILIZATION;
  }

  const engine = {
    ws,
    dataDir,
    sessionId,
    runId,
    ledgerPrefix: prefix,
    registry: null, // {data, sha256, revision, dirty}
    pendingSwapReason: null,
    pendingEvidence: new Map(),
    lastSwapMeta: null,
  };

  function emit(type, data, { actor } = {}) {
    let payload = data;
    if (originFork && isPlainObject(data) && !data.originFork && ['change.adopted', 'change.rejected', 'tool.lifecycle', 'verification.plan', 'experience.recorded', 'mode.registered'].includes(type)) {
      payload = { ...data, originFork };
    }
    return rawEmit(type, payload, {
      actor: actor ?? { kind: 'kernel', id: 'main' },
      sessionId,
      runId,
      fsync: true,
    });
  }

  function eventsNow() {
    return ledger.readAll();
  }

  function newId(like, idPrefix, events) {
    void like;
    for (let i = 0; i < 100; i += 1) {
      const id = `${idPrefix}-${prefix}-${crypto.randomBytes(4).toString('hex')}`;
      if (!events.some((e) => e.id === id || Object.values(e.data ?? {}).includes(id))) return id;
    }
    throw new Error(`无法分配唯一 ID：${idPrefix}`);
  }

  function allocEvidenceId(events) {
    for (let i = 0; i < 100; i += 1) {
      const id = `ev-${prefix}-${crypto.randomBytes(4).toString('hex')}`;
      if (!events.some((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === id)) return id;
    }
    throw new Error('无法分配唯一 evidenceId');
  }

  function lastRegistryRevision(events) {
    let rev = 0;
    for (const e of events) {
      if (e.type === 'tool.registry.swapped' && Number.isInteger(e.data?.registryRevision)) rev = e.data.registryRevision;
    }
    return rev;
  }

  function eventRequestId(ev) {
    if (ev.type === 'experience.recorded' && ev.data?.origin?.type === 'agent') return ev.data.origin.requestId ?? null;
    return typeof ev.data?.requestId === 'string' ? ev.data.requestId : null;
  }

  const TERMINAL_TYPES = new Set([
    'intent.created',
    'verification.plan',
    'change.adopted',
    'change.rejected',
    'tool.rollback',
    'tool.lifecycle',
    'claim.recorded',
    'experience.recorded',
    'experience.retired',
    'tool.invoked',
    'submission.rejected',
    'fork.created',
    'fork.cancelled',
    'fork.archived',
    'fork.resumed',
    'fork.status',
    'merge.adopted',
    'merge.rejected',
  ]);

  function hasRequestTerminal(events, requestId) {
    return events.some((e) => TERMINAL_TYPES.has(e.type) && eventRequestId(e) === requestId);
  }

  function knownFileSha(events, fileSha256) {
    return events.some((e) => e.type === 'submission.rejected' && e.data?.fileSha256 === fileSha256);
  }

  function writeFileRejected({ kind, reason, fileSha256, actionId, errors }) {
    if (fileSha256 && knownFileSha(eventsNow(), fileSha256)) return null;
    const data = { requestId: null, kind, reason };
    if (Array.isArray(errors) && errors.length > 0) data.errors = errors;
    if (actionId !== undefined) data.actionId = actionId;
    if (fileSha256 !== undefined) data.fileSha256 = fileSha256;
    return emit('submission.rejected', data);
  }

  function moveFile(src, destDir, destName) {
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, destName);
    try {
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    fs.renameSync(src, dest);
  }

  function listQueueEntries(dir) {
    return safeListDir(dir)
      .filter((n) => !n.startsWith('.') && n !== 'processed' && n !== 'quarantine')
      .sort(compareCodePoints);
  }

  function hashQueueFile(abs) {
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        try {
          return sha256Tag(`symlink:${fs.readlinkSync(abs)}`);
        } catch {
          return sha256Tag('symlink:unreadable');
        }
      }
      if (!st.isFile()) return sha256Tag(`nonfile:${path.basename(abs)}`);
      return sha256Tag(fs.readFileSync(abs));
    } catch {
      return sha256Tag(`unreadable:${path.basename(abs)}`);
    }
  }

  // ---------------- 注册表与 shim ----------------

  function ensureShimsAll(events) {
    try {
      fs.mkdirSync(path.join(dataDir, 'bin'), { recursive: true });
      ensureRsiShim({ ws, nodePath, installRoot });
      const names = new Set(shimNamesFromEvents(events));
      for (const gt of Array.isArray(globalLayerOption?.tools) ? globalLayerOption.tools : []) {
        if (gt && typeof gt.name === 'string') names.add(gt.name);
      }
      if (forkOption?.seed && Array.isArray(forkOption.seed.tools)) {
        for (const st of forkOption.seed.tools) if (st && typeof st.name === 'string') names.add(st.name);
      }
      for (const name of names) {
        try {
          ensureToolShim({ ws, name, nodePath, installRoot });
        } catch {
          /* 单个 shim 失败不阻塞 */
        }
      }
    } catch {
      /* 派生文件失败不阻塞 */
    }
  }

  function readManifestQuiet(name, version) {
    const obj = readJsonFileOrNull(path.join(versionDir(ws, name, version), 'manifest.json'));
    return isPlainObject(obj) ? obj : null;
  }

  function activeEntriesDesired(events) {
    const tools = projectTools(events);
    const entries = {};
    const lastKnownGood = {};
    for (const [name, t] of Object.entries(tools)) {
      for (const [binding, b] of Object.entries(t.bindings ?? {})) {
        if (!b || !b.activeVersion) continue;
        const key = binding ? `${name}@${binding}` : name;
        const active = t.versions[b.activeVersion];
        if (active && (active.phase === 'trial' || active.phase === 'stable') && !active.quarantined) {
          entries[key] = {
            version: active.version,
            state: active.phase,
            layer: 'workspace',
            manifestSha256: active.manifestSha256,
            filesSha256: active.filesSha256,
            changeId: active.changeId,
            verificationId: active.verificationId,
            modes: Array.isArray(active.modes) ? active.modes : [],
            modeBinding: binding,
          };
        }
        let lkgVersion = null;
        if (active && active.phase === 'stable' && !active.quarantined) lkgVersion = active.version;
        else if (b.previousStable && t.versions[b.previousStable]?.phase === 'stable' && !t.versions[b.previousStable]?.quarantined) lkgVersion = b.previousStable;
        if (lkgVersion) lastKnownGood[key] = { version: lkgVersion, state: 'stable' };
      }
    }
    return { tools, entries, lastKnownGood };
  }

  function registryContentKey(data) {
    return canonicalize({ entries: data.entries, lastKnownGood: data.lastKnownGood, quarantined: data.quarantined });
  }

  function writeStateJson(events, revision) {
    try {
      const tools = projectTools(events);
      for (const [name, t] of Object.entries(tools)) {
        const versions = {};
        for (const [ver, v] of Object.entries(t.versions)) {
          versions[ver] = { phase: v.phase, active: v.active, previousStable: v.previousStable, rejected: v.rejected, quarantined: v.quarantined };
        }
        const obj = {
          schema: 'rsi.tool-state/1',
          name,
          activeVersion: t.activeVersion,
          activeState: t.activeState,
          previousStable: t.previousStable,
          registryRevision: revision,
          versions,
        };
        atomicWriteFile(path.join(toolDir(ws, name), 'state.json'), `${canonicalize(obj)}\n`);
      }
    } catch {
      /* 派生缓存 */
    }
  }

  function emitRegistrySwapped(doneData, reason, meta) {
    const data = {
      registryRevision: doneData.revision,
      registrySha256: doneData.sha256,
      previousRegistrySha256: engine.registry?.data?.sha256 ?? null,
      rebuiltFromSeq: doneData.rebuiltFromSeq,
      entries: {},
      lastKnownGood: doneData.lastKnownGood,
      reason,
    };
    for (const [name, e] of Object.entries(doneData.entries)) {
      data.entries[name] = {
        version: e.version,
        state: e.state,
        manifestSha256: e.manifestSha256,
        filesSha256: e.filesSha256,
        ...(Array.isArray(e.modes) && e.modes.length ? { modes: e.modes } : {}),
        ...(e.modeBinding ? { modeBinding: e.modeBinding } : {}),
      };
    }
    if (meta) {
      if (meta.changeId) data.changeId = meta.changeId;
      if (meta.tool) data.tool = meta.tool;
      if (meta.version) data.version = meta.version;
    }
    const events = eventsNow();
    const ev = emit('tool.registry.swapped', data);
    engine.registry = { data: doneData, sha256: doneData.sha256, revision: doneData.revision, dirty: false };
    writeStateJson(events, doneData.revision);
    return ev;
  }

  function commitRegistry(nextFileObj, reason, meta) {
    const doneData = { ...nextFileObj, sha256: registryShaOf(nextFileObj) };
    try {
      writeRegistryCache(ws, doneData);
    } catch {
      // 写盘失败：内存立即切换到 next（绝不回退到已知坏版本），下次边界重试写盘。
      engine.registry = { data: doneData, sha256: doneData.sha256, revision: doneData.revision, dirty: true };
      return false;
    }
    emitRegistrySwapped(doneData, reason, meta);
    return true;
  }

  function retryDirtyRegistry() {
    const cur = engine.registry;
    if (!cur || !cur.dirty) return;
    try {
      writeRegistryCache(ws, { ...cur.data, sha256: cur.sha256 });
    } catch {
      return;
    }
    emitRegistrySwapped({ ...cur.data, sha256: cur.sha256 }, 'lifecycle', engine.lastSwapMeta);
  }

  function maybeSwapRegistry({ reason, atBoot = false } = {}) {
    retryDirtyRegistry();
    const events = eventsNow();
    const { entries, lastKnownGood } = activeEntriesDesired(events);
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
        .sort((a, b) => compareCodePoints(a.version, b.version));
    }
    const lastRev = lastRegistryRevision(events);
    const current = engine.registry;

    if (atBoot) {
      const hasToolActivity =
        lastRev > 0 ||
        Object.keys(entries).length > 0 ||
        Object.keys(quarantined).length > 0 ||
        Object.keys(lastKnownGood).length > 0 ||
        events.some(
          (e) =>
            e.type === 'change.adopted' ||
            (e.type === 'tool.lifecycle' && typeof e.data?.to === 'string') ||
            e.type === 'tool.rollback' ||
            e.type === 'tool.load.failed',
        );
      if (!hasToolActivity) return false;
      const cache = readRegistryCache(ws);
      const desiredKey = registryContentKey({ entries, lastKnownGood, quarantined });
      if (cache) {
        // 缓存即使内容不一致也作为 revision 基线，避免重建时重用已写盘但未落事件的 revision。
        engine.registry = { data: cache, sha256: cache.sha256, revision: cache.revision, dirty: false };
      }
      // M1：只有缓存 revision 与账本最后一次 swap 完全一致才复用；领先/落后都从账本重建。
      if (cache && cache.revision === lastRev) {
        try {
          const cacheKey = registryContentKey({ entries: cache.entries, lastKnownGood: cache.lastKnownGood, quarantined: cache.quarantined });
          if (cacheKey === desiredKey) {
            return false;
          }
        } catch {
          /* 损坏则重建 */
        }
      }
    } else if (!reason) {
      return false;
    }

    // 用（可能刚从缓存载入的）engine.registry 作为 revision 基线，避免重用已写盘的 revision。
    const newRevision = Math.max(lastRev, engine.registry?.data?.revision ?? 0, current?.data?.revision ?? 0) + 1;
    const fileObj = {
      schema: REGISTRY_SCHEMA,
      revision: newRevision,
      rebuiltFromSeq: events[events.length - 1]?.seq ?? -1,
      entries,
      lastKnownGood,
      quarantined,
    };
    return commitRegistry(fileObj, atBoot ? 'boot_rebuild' : reason, engine.lastSwapMeta);
  }

  function pendingMetadataForSwap(meta) {
    engine.lastSwapMeta = meta;
  }

  // ---------------- 启动清理 ----------------

  function cleanupTempRequests(dir) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const n of names) {
      if (!n.startsWith('.tmp-')) continue;
      try {
        const st = fs.statSync(path.join(dir, n));
        if (st.mtimeMs < cutoff) fs.unlinkSync(path.join(dir, n));
      } catch {
        /* ignore */
      }
    }
  }

  function cleanUnreferencedSnapshots(events) {
    const tools = projectTools(events);
    const toolsRoot = path.join(dataDir, 'tools');
    let names = [];
    try {
      names = fs.readdirSync(toolsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const versionsRoot = path.join(toolsRoot, name, 'versions');
      let vers = [];
      try {
        vers = fs.readdirSync(versionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        continue;
      }
      for (const ver of vers) {
        const abs = path.join(versionsRoot, ver);
        if (ver.startsWith('.tmp-')) {
          try {
            fs.rmSync(abs, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
          continue;
        }
        const referenced = tools[name]?.versions?.[ver] != null;
        if (!referenced) {
          const orphanRoot = path.join(toolsRoot, '.orphans', name);
          try {
            fs.mkdirSync(orphanRoot, { recursive: true });
            let destName = ver;
            if (fs.existsSync(path.join(orphanRoot, destName))) destName = `${ver}-${crypto.randomBytes(4).toString('hex')}`;
            fs.renameSync(abs, path.join(orphanRoot, destName));
          } catch {
            /* 移动失败也不会被投影引用 */
          }
        }
      }
    }
  }

  function syncQuarantineMarkers() {
    const events = eventsNow();
    const fromEvents = quarantineFromEvents(events);
    const markers = readQuarantineMarkers(ws);
    for (const [name, vers] of Object.entries(fromEvents)) {
      for (const [version, info] of Object.entries(vers)) {
        const cur = markers[name]?.[version];
        if (!cur || cur.failedEventId !== info.failedEventId || cur.quarantineId !== info.quarantineId || cur.reason !== info.reason || cur.phase !== info.phase) {
          try {
            writeQuarantineMarker(ws, name, version, {
              quarantineId: info.quarantineId,
              reason: info.reason,
              phase: info.phase,
              failedEventId: info.failedEventId,
              actionId: info.actionId ?? null,
              createdAt: info.createdAt ?? events.find((e) => e.id === info.failedEventId)?.ts ?? new Date().toISOString(),
            });
          } catch {
            /* boot 下次再补 */
          }
        }
      }
    }
    for (const [name, vers] of Object.entries(markers)) {
      for (const version of Object.keys(vers)) {
        if (!fromEvents[name]?.[version]) {
          try {
            removeQuarantineMarker(ws, name, version);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  function cleanupResolveAndVerify() {
    const resolveDir = path.join(dataDir, 'tmp', 'resolve');
    try {
      for (const n of fs.readdirSync(resolveDir)) {
        try {
          fs.unlinkSync(path.join(resolveDir, n));
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    const verifyRoot = path.join(dataDir, 'tmp', 'verify');
    try {
      fs.rmSync(verifyRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    const evDir = evidenceRequestsDir(ws);
    const processed = path.join(evDir, 'processed');
    try {
      for (const n of fs.readdirSync(evDir)) {
        if (n.startsWith('.')) continue;
        const abs = path.join(evDir, n);
        try {
          const st = fs.lstatSync(abs);
          if (!st.isFile()) continue;
          moveFile(abs, processed, n);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* 目录不存在 */
    }
    cleanupTempRequests(requestsDir(ws));
    cleanupTempRequests(humanDir(ws));
  }

  // ---------------- 事件投影辅助 ----------------

  function currentStableBaseline(tools, name) {
    const t = tools[name];
    if (!t || !t.activeVersion) return null;
    const v = t.versions[t.activeVersion];
    if (!v || v.phase !== 'stable') return null;
    return { version: v.version, manifestSha256: v.manifestSha256, layer: 'workspace' };
  }

  function baselineEqual(a, b) {
    const norm = (x) => (x ? { version: x.version, manifestSha256: x.manifestSha256, layer: x.layer ?? 'workspace' } : null);
    const na = norm(a);
    const nb = norm(b);
    if (na === null && nb === null) return true;
    if (na === null || nb === null) return false;
    return na.version === nb.version && na.manifestSha256 === nb.manifestSha256 && na.layer === nb.layer;
  }

  // ---------------- 请求处理：intent/plan/claim/experience ----------------

  function reject(requestId, kind, reason, extra = {}) {
    const data = { requestId, kind, reason };
    if (Array.isArray(extra.errors) && extra.errors.length > 0) data.errors = extra.errors;
    if (extra.actionId !== undefined) data.actionId = extra.actionId;
    if (extra.fileSha256 !== undefined) data.fileSha256 = extra.fileSha256;
    return emit('submission.rejected', data);
  }

  function handleIntentSubmit(req) {
    const events = eventsNow();
    const payload = req.payload;
    const trig = validateIntentTrigger({
      events,
      ledgerPrefix: prefix,
      trigger: payload.trigger,
      originSessionId: typeof req.origin?.sessionId === 'string' ? req.origin.sessionId : '',
    });
    if (!trig.ok) {
      reject(req.requestId, req.kind, 'trigger_invalid', { errors: trig.errors });
      return;
    }
    const intentId = newId('intent', 'int', events);
    const data = {
      intentId,
      requestId: req.requestId,
      title: payload.title,
      ...(payload.statement !== undefined ? { statement: payload.statement } : {}),
      trigger: { type: payload.trigger.type, refs: [...payload.trigger.refs] },
      state: 'open',
      createdAt: new Date().toISOString(),
    };
    emit('intent.created', data, { actor: { kind: 'agent', id: 'main' } });
  }

  function handleVerificationPlan(req) {
    const events = eventsNow();
    const payload = req.payload;
    if (payload.mode === 'shadow') {
      reject(req.requestId, req.kind, 'shadow_unsupported');
      return;
    }
    if (!M1A_ID_RE.intent.test(payload.intentId) || payload.intentId.split('-')[1] !== prefix) {
      reject(req.requestId, req.kind, 'intent_invalid', { errors: ['intentId 必须是本账 intent ID'] });
      return;
    }
    const isPrompt = payload.prompt !== undefined;
    const isPlugin = payload.plugin !== undefined;
    if (isPlugin) {
      if (typeof payload.plugin !== 'string' || !/^[a-z][a-z0-9-]*$/.test(payload.plugin) || UI_PLUGIN_RESERVED.includes(payload.plugin)) {
        reject(req.requestId, req.kind, 'manifest_invalid', { errors: [`非法 UI 插件名：${payload.plugin}`] });
        return;
      }
    } else if (!isPrompt) {
      const nameErr = validateToolName(payload.tool);
      if (nameErr) {
        reject(req.requestId, req.kind, 'manifest_invalid', { errors: [nameErr] });
        return;
      }
    } else if (!isValidPatchSectionName(payload.prompt)) {
      reject(req.requestId, req.kind, 'invalid_section', { errors: [`非法 section：${payload.prompt}`] });
      return;
    }
    if (payload.mode === 'trial' && payload.suiteId !== undefined) {
      reject(req.requestId, req.kind, 'schema_invalid', { errors: ['mode:"trial" 时不允许 suiteId'] });
      return;
    }
    const intent = projectIntents(events).find((i) => i.intentId === payload.intentId);
    if (!intent) {
      reject(req.requestId, req.kind, 'intent_not_found');
      return;
    }
    if (intent.state !== 'open') {
      reject(req.requestId, req.kind, 'intent_not_open');
      return;
    }
    let oracle = null;
    let oracleSource = null;
    let requestOracle = null;
    if (payload.oracle !== undefined) {
      try {
        requestOracle = normalizeOracleSpec(payload.oracle, 'payload.oracle');
      } catch (err) {
        reject(req.requestId, req.kind, 'schema_invalid', { errors: [err.message] });
        return;
      }
      if (!payload.suiteId || requestOracle.suiteId !== payload.suiteId) {
        reject(req.requestId, req.kind, 'oracle_suite_mismatch', {
          errors: [`payload.oracle.suiteId（${requestOracle.suiteId}）必须等于 payload.suiteId（${payload.suiteId ?? '缺失'}）`],
        });
        return;
      }
    }
    if (payload.mode === 'oracle') {
      if (!payload.suiteId) {
        reject(req.requestId, req.kind, 'suite_required');
        return;
      }
      const cfgOracle = cfg.eval.oracles.find((o) => o.suiteId === payload.suiteId);
      // 人工配置优先；只有配置未注册同名 suiteId 时才使用请求自带的 oracle。
      const chosen = cfgOracle ?? requestOracle;
      if (!chosen) {
        reject(req.requestId, req.kind, 'suite_unknown', { errors: [`未注册的 oracle 套件：${payload.suiteId}`] });
        return;
      }
      oracleSource = cfgOracle ? 'config' : 'request';
      const oracleKind = chosen.kind ?? 'tool';
      const targetKind = isPrompt ? 'prompt' : isPlugin ? 'ui' : 'tool';
      if (oracleKind !== targetKind) {
        reject(req.requestId, req.kind, 'oracle_kind_mismatch', { errors: [`套件 ${payload.suiteId} 的 kind=${oracleKind} 与目标（${targetKind}）不匹配`] });
        return;
      }
      if (oracleSource === 'request') {
        const pathErrors = requestOracleWorkspaceErrors(ws, chosen);
        if (pathErrors.length > 0) {
          reject(req.requestId, req.kind, 'oracle_outside_workspace', { errors: pathErrors });
          return;
        }
      }
      const spec = resolveOracleSpec(ws, chosen);
      if (!spec.ok) {
        reject(req.requestId, req.kind, 'oracle_unavailable', { errors: spec.errors });
        return;
      }
      oracle = spec.oracle;
    }
    const plans = projectVerifications(events).filter((p) => p.intentId === payload.intentId);
    if (plans.length >= cfg.eval.maxVerificationsPerIntent) {
      reject(req.requestId, req.kind, 'plan_limit_intent');
      return;
    }
    let baseline;
    let target;
    let variable;
    if (isPrompt) {
      target = { kind: 'prompt', name: payload.prompt };
      variable = `prompt:${payload.prompt}`;
      const active = resolveActiveAddenda({ events, ws, activeModes: activeModesNow(events) }).filter((a) => a.section === payload.prompt);
      baseline = active.length
        ? { changeId: active[active.length - 1].changeId, sha256: active[active.length - 1].sha256, bytes: active[active.length - 1].bytes }
        : null;
    } else if (isPlugin) {
      target = { kind: 'ui', name: payload.plugin };
      variable = `plugin:ui:${payload.plugin}`;
      baseline = currentUiBaseline(payload.plugin, events);
    } else {
      target = { kind: 'tool', name: payload.tool };
      variable = `tool:${payload.tool}`;
      baseline = currentStableBaseline(projectTools(events), payload.tool);
    }
    const verificationId = newId('verification', 'ver', events);
    const changeId = newId('change', 'chg', events);
    emit('verification.plan', {
      verificationId,
      changeId,
      requestId: req.requestId,
      intentId: payload.intentId,
      target,
      variable,
      baseline,
      mode: payload.mode,
      oracle,
      ...(oracleSource ? { oracleSource } : {}),
      criteria: criteriaFromConfig(cfg),
      limits: limitsFromConfig(cfg),
      createdAt: new Date().toISOString(),
    });
  }

  function findEvidenceIdForVerification(events, verificationId) {
    const ev = events.find((e) => e.type === 'evidence.recorded' && e.data?.kind === 'verification' && e.data?.verificationId === verificationId);
    return ev?.data?.evidenceId ?? null;
  }

  function writeVerificationEvidence(verificationId, requestId, runData) {
    const events = eventsNow();
    const existing = findEvidenceIdForVerification(events, verificationId);
    if (existing) return existing;
    const blobBuf = Buffer.from(`${canonicalize(runData)}\n`, 'utf8');
    const { hex, file: blobFile } = writeBlobFsync(ws, blobBuf);
    const evidenceId = allocEvidenceId(events);
    emit('evidence.recorded', {
      evidenceId,
      actionId: null,
      kind: 'verification',
      label: `verification ${verificationId}`,
      sha256: `sha256:${hex}`,
      bytes: blobBuf.length,
      sourcePath: blobFile.replace(/\\/g, '/'),
      verificationId,
    });
    void requestId;
    return evidenceId;
  }

  function writeVerdict({ verificationId, changeId, verdict, reason, evidenceIds, requestId, criteriaResult }) {
    const events = eventsNow();
    const existing = events.find((e) => e.type === 'verification.verdict' && e.data?.verificationId === verificationId && e.data?.changeId === changeId);
    if (existing) return existing;
    const cr = criteriaResult ?? (verdict === 'met' ? { minPassRate: true, noRegression: true, perTaskNoRegression: true, negativeOk: true } : { minPassRate: false, noRegression: false, perTaskNoRegression: false, negativeOk: false });
    const data = {
      verificationId,
      changeId,
      verdict,
      matched: verdict === 'met',
      decidedBy: 'kernel-eval',
      criteriaResult: cr,
      evidenceIds: evidenceIds ?? [],
      requestId,
    };
    if (reason) data.reason = reason;
    return emit('verification.verdict', data);
  }

  function criteriaResultFromRun(runData, plan) {
    const c = runData?.aggregate ?? {};
    const rate = typeof c.passRate === 'number' ? c.passRate : 0;
    const minRate = plan?.criteria?.minPassRate ?? 1;
    const baseRate = typeof c.baselinePassRate === 'number' ? c.baselinePassRate : null;
    return {
      minPassRate: Boolean(c.valid) && c.reason === null && rate >= minRate,
      noRegression: Boolean(c.valid) && c.reason !== 'task_set_mismatch' && (baseRate === null || rate >= baseRate),
      perTaskNoRegression: Boolean(c.valid) && c.reason !== 'task_set_mismatch' && (c.taskRegressions ?? 0) === 0,
      negativeOk: Boolean(c.negativeOk),
    };
  }

  function checkIntentExhausted(intentId, refChangeId) {
    const events = eventsNow();
    const intent = projectIntents(events).find((i) => i.intentId === intentId);
    if (!intent || intent.state !== 'open') return;
    const changes = projectChanges(events).filter((c) => c.intentId === intentId);
    const inProgress = changes.some((c) => c.state === 'proposed' && c.proposedSeq != null);
    const candidatesUsed = changes.filter((c) => c.proposedSeq != null).length;
    const plansUsed = projectVerifications(events).filter((p) => p.intentId === intentId).length;
    if (inProgress) return;
    let reason = null;
    if (candidatesUsed >= cfg.eval.maxCandidatesPerIntent) reason = 'candidate_limit';
    else if (plansUsed >= cfg.eval.maxVerificationsPerIntent) reason = 'plan_limit';
    if (!reason) return;
    emit('intent.state', { intentId, from: 'open', to: 'exhausted', reason, refs: refChangeId ? [refChangeId] : [] });
  }

  function markIntentSatisfied(intentId, changeId) {
    const events = eventsNow();
    const intent = projectIntents(events).find((i) => i.intentId === intentId);
    if (!intent || intent.state !== 'open') return;
    emit('intent.state', { intentId, from: 'open', to: 'satisfied', reason: 'change_adopted', refs: [changeId] });
  }

  function autoExperienceData(ch) {
    const events = eventsNow();
    const existing = events.find((e) => e.type === 'experience.recorded' && e.data?.origin?.type === 'auto-change' && e.data?.origin?.changeId === ch.changeId);
    if (existing) return null;
    const evidenceId = findEvidenceIdForVerification(events, ch.verificationId);
    const experienceId = newId('experience', 'exp', events);
    const title = `工具 ${ch.tool}@${ch.version} 通过 oracle 验证`.slice(0, 200);
    const text = `工具 ${ch.tool} 的版本 ${ch.version} 经 oracle 套件验证通过并采纳；变更 ${ch.changeId}，验证 ${ch.verificationId}。本条由内核生成，仅索引，不作为注入经验。`.slice(0, 400);
    const refs = { tool: ch.tool, changeId: ch.changeId, intentId: ch.intentId, verificationIds: [ch.verificationId] };
    const base = {
      experienceId,
      title,
      text,
      kind: 'auto-change',
      tags: ['auto-change', ch.tool],
      layer: 'workspace',
      scope: 'workspace',
      modes: [],
      evidenceIds: evidenceId ? [evidenceId] : [],
      refs,
      claimIds: [],
      origin: { type: 'auto-change', changeId: ch.changeId, verificationId: ch.verificationId },
      evidenceScope: 'local',
      inject: 'index-only',
      supersedes: [],
      createdAt: new Date().toISOString(),
    };
    base.contentSha256 = experienceContentSha(base);
    return base;
  }

  /** 提示词补丁经 oracle 采纳后的自动经验（仅索引；幂等按 origin.changeId+kind）。 */
  function autoPromptExperienceData(ch, adopted, proposed) {
    const events = eventsNow();
    const existing = events.find(
      (e) =>
        e.type === 'experience.recorded' &&
        e.data?.origin?.type === 'auto-change' &&
        e.data?.origin?.changeId === ch.changeId &&
        e.data?.kind === 'auto-change',
    );
    if (existing) return null;
    const evidenceId = findEvidenceIdForVerification(events, ch.verificationId);
    const section = proposed?.data?.prompt?.section ?? proposed?.data?.target?.name ?? ch.section ?? '?';
    const experienceId = newId('experience', 'exp', events);
    const title = `提示词补丁 ${section} (${ch.changeId}) 通过 oracle 验证`.slice(0, 200);
    const text = `提示词 section ${section} 的补丁 ${ch.changeId} 经 oracle 套件验证通过并采纳为 stable；验证 ${ch.verificationId}。本条由内核生成，仅索引，不作为注入经验。`.slice(0, 400);
    const refs = { tool: null, changeId: ch.changeId, intentId: ch.intentId, verificationIds: [ch.verificationId] };
    const base = {
      experienceId,
      title,
      text,
      kind: 'auto-change',
      tags: ['auto-change', 'prompt', section],
      layer: 'workspace',
      scope: 'workspace',
      modes: Array.isArray(proposed?.data?.prompt?.modes) ? proposed.data.prompt.modes.slice() : [],
      evidenceIds: evidenceId ? [evidenceId] : [],
      refs,
      claimIds: [],
      origin: { type: 'auto-change', changeId: ch.changeId, verificationId: ch.verificationId },
      evidenceScope: 'local',
      inject: 'index-only',
      supersedes: [],
      createdAt: new Date().toISOString(),
    };
    base.contentSha256 = experienceContentSha(base);
    void adopted;
    return base;
  }

  /** 采纳后的固定顺序：intent.state → lifecycle（含淘汰） → 自动 experience。幂等。 */
  function finishAdoption(changeId) {
    let events = eventsNow();
    const changes = projectChanges(events);
    const ch = changes.find((c) => c.changeId === changeId);
    if (!ch) return;
    if (ch.kind === 'prompt') {
      finishPromptAdoption(changeId);
      return;
    }
    const tools = projectTools(events);
    const v = tools[ch.tool]?.versions?.[ch.version];
    const plan = projectVerifications(events).find((p) => p.verificationId === ch.verificationId);
    const proposed = events.find((e) => e.type === 'change.proposed' && e.data?.changeId === changeId);
    if (!proposed) return;
    markIntentSatisfied(ch.intentId, changeId);

    events = eventsNow();
    const tools2 = projectTools(events);
    const t2 = tools2[ch.tool];
    const lifetime = events.find(
      (e) => e.type === 'tool.lifecycle' && e.data?.tool === ch.tool && e.data?.version === ch.version && e.data?.to === 'trial',
    );
    if (!lifetime) {
      const cand = proposed.data?.candidate ?? {};
      const candModes = Array.isArray(cand.modes) ? cand.modes : v?.modes ?? [];
      const candBinding = typeof cand.modeBinding === 'string' ? cand.modeBinding : candModes.length ? [...candModes].sort().join(',') : '';
      const b2 = t2?.bindings?.[candBinding] ?? null;
      const activeVersion = b2?.activeVersion ?? (!b2 && !t2?.bindings ? t2?.activeVersion : null) ?? null;
      const prevStable = b2?.previousStable ?? null;
      if (activeVersion && activeVersion !== ch.version) {
        const av = t2.versions[activeVersion];
        if (av?.phase === 'trial') {
          emit('tool.lifecycle', {
            tool: ch.tool,
            version: activeVersion,
            from: 'trial',
            to: 'retired',
            reason: 'superseded',
            layer: 'workspace',
            ...(av.changeId ? { changeId: av.changeId } : {}),
            ...(av.verificationId ? { verificationId: av.verificationId } : {}),
            manifestSha256: av.manifestSha256,
            filesSha256: av.filesSha256,
            modes: av.modes ?? [],
            modeBinding: av.modeBinding ?? candBinding,
          });
        } else if (av?.phase === 'stable' && prevStable) {
          const pv = t2.versions[prevStable];
          emit('tool.lifecycle', {
            tool: ch.tool,
            version: prevStable,
            from: 'stable',
            to: 'retired',
            reason: 'superseded',
            layer: 'workspace',
            ...(pv?.changeId ? { changeId: pv?.changeId } : {}),
            ...(pv?.verificationId ? { verificationId: pv?.verificationId } : {}),
            manifestSha256: pv?.manifestSha256,
            filesSha256: pv?.filesSha256,
            modes: pv?.modes ?? [],
            modeBinding: pv?.modeBinding ?? candBinding,
          });
        }
      }
      emit('tool.lifecycle', {
        tool: ch.tool,
        version: ch.version,
        from: 'candidate',
        to: 'trial',
        reason: plan?.mode === 'oracle' ? 'verification_met' : 'trial_only',
        layer: 'workspace',
        changeId,
        verificationId: ch.verificationId,
        manifestSha256: cand.manifestSha256 ?? v?.manifestSha256,
        filesSha256: cand.filesSha256 ?? v?.filesSha256,
        modes: candModes.slice(),
        modeBinding: candBinding,
      });
      engine.pendingSwapReason = 'lifecycle';
      pendingMetadataForSwap({ tool: ch.tool, version: ch.version, changeId });
    }
    if (ch.state === 'adopted' && v?.oracleMet) {
      const chNow = projectChanges(eventsNow()).find((c) => c.changeId === changeId);
      if (chNow?.state === 'adopted') {
        const adopted = eventsNow().find((e) => e.type === 'change.adopted' && e.data?.changeId === changeId);
        if (adopted?.data?.oracleMet) {
          const exp = autoExperienceData(ch);
          if (exp) emit('experience.recorded', exp);
        }
      }
    }
  }

  function applyChangeOutcome(ch, verdict, reason, evidenceIds) {
    const events = eventsNow();
    const intentId = ch.intentId;
    if (verdict === 'met') {
      const existingAdopted = events.find((e) => e.type === 'change.adopted' && e.data?.changeId === ch.changeId);
      if (!existingAdopted) {
        emit('change.adopted', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId,
          requestId: ch.requestId,
          tool: ch.tool,
          version: ch.version,
          stage: 'trial',
          mode: 'oracle',
          oracleMet: true,
          evidenceIds: evidenceIds ?? [],
        });
      }
      finishAdoption(ch.changeId);
      engine.pendingSwapReason = 'lifecycle';
    } else {
      const existingRejected = events.find((e) => e.type === 'change.rejected' && e.data?.changeId === ch.changeId);
      if (!existingRejected) {
        emit('change.rejected', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId,
          requestId: ch.requestId,
          tool: ch.tool,
          version: ch.version,
          reason: 'verification_violated',
          verdict: 'violated',
          evidenceIds: evidenceIds ?? [],
        });
      }
      checkIntentExhausted(intentId, ch.changeId);
    }
    void reason;
  }

  // ---------------- 提示词补丁采纳 / 回滚 / 重启用 ----------------

  function latestPromptApplied(events, changeId) {
    let latest = null;
    for (const ev of events) {
      if (ev.type === 'prompt.applied' && ev.data?.changeId === changeId) latest = ev;
    }
    return latest;
  }

  function writeAddendumAtomic(ws, changeId, buf) {
    const dest = addendumAbsPath(ws, changeId);
    const dirCheck = ensureWorkspaceDir(ws, '.rsi/prompts/addenda');
    if (!dirCheck.ok) return { ok: false, reason: dirCheck.reason };
    const tmp = path.join(path.dirname(dest), `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, dest);
    return { ok: true };
  }

  function promptActiveEntry(changeId, section, sha, bytes, modes, state) {
    return {
      changeId,
      section,
      sha256: sha,
      bytes,
      modes: Array.isArray(modes) ? modes : [],
      state: state === 'stable' ? 'stable' : 'trial',
      addendumPath: addendumRelPath(changeId),
    };
  }

  /** 采纳后落盘 addendum 并写 prompt.applied（+ oracle 自动经验），幂等。 */
  function finishPromptAdoption(changeId) {
    const events0 = eventsNow();
    const ch = projectChanges(events0).find((c) => c.changeId === changeId);
    if (!ch || ch.kind !== 'prompt') return;
    const proposed = events0.find((e) => e.type === 'change.proposed' && e.data?.changeId === changeId);
    const adopted = events0.find((e) => e.type === 'change.adopted' && e.data?.changeId === changeId);
    if (!proposed || !adopted) return;
    const section = proposed.data?.prompt?.section ?? proposed.data?.target?.name ?? ch.section;
    if (!isValidPatchSectionName(section)) return;
    const candSha = proposed.data?.prompt?.sha256 ?? proposed.data?.candidate?.sha256;
    const candBytes = proposed.data?.prompt?.bytes ?? proposed.data?.candidate?.bytes ?? 0;
    const modes = Array.isArray(proposed.data?.prompt?.modes) ? proposed.data.prompt.modes : [];
    const latest = latestPromptApplied(eventsNow(), changeId);
    if (latest && latest.data?.action === 'rollback') {
      markIntentSatisfied(ch.intentId, changeId);
      return;
    }
    // 落盘（校验哈希；已存在且一致则跳过）
    const existingFile = readAddendumFile(ws, changeId);
    if (!(existingFile.ok && existingFile.sha256 === candSha)) {
      const stagingRelForRead = proposed.data?.stagingPath ?? `.rsi/staging/prompts/${changeId}/addendum.md`;
      let buf;
      try {
        const chk = checkWorkspacePath(ws, stagingRelForRead, { expect: 'file' });
        if (!chk.ok) throw new Error(chk.reason);
        buf = fs.readFileSync(chk.abs);
      } catch {
        emit('submission.rejected', { requestId: null, kind: 'prompt.adopt', reason: 'prompt_file_invalid', errors: ['staging addendum 缺失或非法'] });
        return;
      }
      if (sha256Tag(buf) !== candSha) {
        emit('submission.rejected', { requestId: null, kind: 'prompt.adopt', reason: 'prompt_file_invalid', errors: ['staging addendum 哈希不符'] });
        return;
      }
      try {
        const wr = writeAddendumAtomic(ws, changeId, buf);
        if (!wr.ok) throw new Error(wr.reason ?? 'write_failed');
      } catch (err) {
        emit('submission.rejected', { requestId: null, kind: 'prompt.adopt', reason: 'prompt_file_invalid', errors: [err?.message ?? String(err)] });
        return;
      }
    }
    if (!latest || (latest.data?.action !== 'apply' && latest.data?.action !== 'reapply')) {
      const events = eventsNow();
      const activeModes = activeModesNow(events);
      const state = adopted.data?.oracleMet ? 'stable' : 'trial';
      const pending = promptActiveEntry(changeId, section, candSha, candBytes, modes, state);
      pending.action = 'apply';
      const active = resolveActiveAddenda({ events, ws, activeModes, simulated: { changeId, applied: pending } });
      const promptSetSha = computePromptSetSha({ events, ws, activeModes, basePrompt: basePromptText(), activeAddenda: active });
      emit('prompt.applied', {
        changeId,
        verificationId: ch.verificationId,
        intentId: ch.intentId,
        section,
        addendumPath: addendumRelPath(changeId),
        addendumSha256: candSha,
        bytes: candBytes,
        modes,
        action: 'apply',
        state,
        promptSetSha,
        activeAddenda: active.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state })),
        evidenceIds: Array.isArray(adopted.data?.evidenceIds) ? adopted.data.evidenceIds : [],
        requestId: ch.requestId ?? proposed.data?.requestId ?? null,
      });
    }
    if (adopted.data?.oracleMet) {
      const exp = autoPromptExperienceData(ch, adopted, proposed);
      if (exp) emit('experience.recorded', exp);
    }
    markIntentSatisfied(ch.intentId, changeId);
  }

  function applyPromptOutcome(ch, verdict, reason, evidenceIds) {
    const events = eventsNow();
    const proposed = events.find((e) => e.type === 'change.proposed' && e.data?.changeId === ch.changeId);
    const section = proposed?.data?.prompt?.section ?? proposed?.data?.target?.name ?? ch.section;
    if (verdict === 'met') {
      const existingAdopted = events.find((e) => e.type === 'change.adopted' && e.data?.changeId === ch.changeId);
      if (!existingAdopted) {
        emit('change.adopted', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId: ch.intentId,
          requestId: ch.requestId ?? proposed?.data?.requestId ?? null,
          kind: 'prompt',
          section,
          target: { kind: 'prompt', name: section },
          stage: 'stable',
          mode: 'oracle',
          oracleMet: true,
          evidenceIds: evidenceIds ?? [],
        });
      }
      finishPromptAdoption(ch.changeId);
    } else {
      const existingRejected = events.find((e) => e.type === 'change.rejected' && e.data?.changeId === ch.changeId);
      if (!existingRejected) {
        emit('change.rejected', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId: ch.intentId,
          requestId: ch.requestId ?? proposed?.data?.requestId ?? null,
          kind: 'prompt',
          section,
          tool: null,
          version: null,
          reason: 'verification_violated',
          verdict: 'violated',
          evidenceIds: evidenceIds ?? [],
        });
      }
      checkIntentExhausted(ch.intentId, ch.changeId);
    }
    void reason;
  }

  function rollbackPromptChange(changeId, { reason = 'human_rollback', commandId = null, dryRun = false } = {}) {
    const events = eventsNow();
    const ch = projectChanges(events).find((c) => c.changeId === changeId);
    if (!ch || ch.kind !== 'prompt') return { ok: false, reason: 'change_not_found' };
    const latest = latestPromptApplied(events, changeId);
    if (!latest || (latest.data?.action !== 'apply' && latest.data?.action !== 'reapply')) return { ok: false, reason: 'not_active' };
    const d = latest.data;
    const activeModes = activeModesNow(events);
    const activeAfter = resolveActiveAddenda({ events, ws, activeModes, simulated: { changeId, applied: null } });
    if (dryRun) return { ok: true };
    const promptSetSha = computePromptSetSha({ events, ws, activeModes, basePrompt: basePromptText(), activeAddenda: activeAfter });
    emit('prompt.applied', {
      changeId,
      verificationId: ch.verificationId,
      intentId: ch.intentId,
      section: d.section,
      addendumPath: d.addendumPath ?? addendumRelPath(changeId),
      addendumSha256: d.addendumSha256,
      bytes: d.bytes,
      modes: Array.isArray(d.modes) ? d.modes : [],
      action: 'rollback',
      state: null,
      promptSetSha,
      activeAddenda: activeAfter.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state })),
      evidenceIds: [],
      reason,
      ...(commandId ? { commandId } : {}),
      requestId: d.requestId ?? null,
    });
    return { ok: true };
  }

  function reapplyPromptChange(changeId, { reason = 'human_apply', commandId = null, dryRun = false } = {}) {
    const events = eventsNow();
    const ch = projectChanges(events).find((c) => c.changeId === changeId);
    if (!ch || ch.kind !== 'prompt') return { ok: false, reason: 'change_not_found' };
    const adopted = events.find((e) => e.type === 'change.adopted' && e.data?.changeId === changeId);
    if (!adopted) return { ok: false, reason: 'not_adopted' };
    const latest = latestPromptApplied(events, changeId);
    if (latest && (latest.data?.action === 'apply' || latest.data?.action === 'reapply')) return { ok: false, reason: 'already_active' };
    const proposed = events.find((e) => e.type === 'change.proposed' && e.data?.changeId === changeId);
    const section = proposed?.data?.prompt?.section ?? proposed?.data?.target?.name ?? ch.section;
    const sha = proposed?.data?.prompt?.sha256 ?? proposed?.data?.candidate?.sha256;
    const file = readAddendumFile(ws, changeId);
    if (!file.ok || file.sha256 !== sha) return { ok: false, reason: 'addendum_missing' };
    const plan = projectVerifications(events).find((v) => v.verificationId === ch.verificationId);
    if (adopted.data?.oracleMet) {
      if (!plan?.oracle || !oracleFilesIntact(plan.oracle)) return { ok: false, reason: 'oracle_changed' };
    }
    const modes = Array.isArray(proposed?.data?.prompt?.modes) ? proposed.data.prompt.modes : [];
    const state = adopted.data?.oracleMet ? 'stable' : 'trial';
    const activeModes = activeModesNow(events);
    const pending = promptActiveEntry(changeId, section, sha, file.bytes, modes, state);
    pending.action = 'reapply';
    const active = resolveActiveAddenda({ events, ws, activeModes, simulated: { changeId, applied: pending } });
    const pCfg = civCfg().prompt ?? DEFAULT_CIVILIZATION.prompt;
    const activeBytes = active.reduce((n, a) => n + (Number.isInteger(a.bytes) ? a.bytes : 0), 0);
    if (file.bytes > pCfg.maxAddendumBytes || active.length > pCfg.maxActiveAddenda || activeBytes > pCfg.maxTotalAddendumBytes) {
      return { ok: false, reason: 'prompt_limit' };
    }
    if (dryRun) return { ok: true };
    const promptSetSha = computePromptSetSha({ events, ws, activeModes, basePrompt: basePromptText(), activeAddenda: active });
    emit('prompt.applied', {
      changeId,
      verificationId: ch.verificationId,
      intentId: ch.intentId,
      section,
      addendumPath: addendumRelPath(changeId),
      addendumSha256: sha,
      bytes: file.bytes,
      modes,
      action: 'reapply',
      state,
      promptSetSha,
      activeAddenda: active.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state })),
      evidenceIds: Array.isArray(adopted.data?.evidenceIds) ? adopted.data.evidenceIds : [],
      reason,
      ...(commandId ? { commandId } : {}),
      requestId: ch.requestId ?? proposed?.data?.requestId ?? null,
    });
    return { ok: true };
  }

  /** 提示词 change 链（trial/oracle）推进（幂等）。 */
  async function continuePromptChange(ch, plan, proposed, requestId) {
    const changeId = ch.changeId;
    const promptInfo = proposed.data?.prompt ?? {};
    const section = promptInfo.section ?? proposed.data?.target?.name ?? ch.section;
    const candSha = promptInfo.sha256 ?? proposed.data?.candidate?.sha256;
    const candBytes = promptInfo.bytes ?? proposed.data?.candidate?.bytes ?? 0;
    const stagingRel = proposed.data?.stagingPath ?? `.rsi/staging/prompts/${changeId}/addendum.md`;
    const target = { kind: 'prompt', name: section };
    if (plan.mode === 'trial') {
      const existingAd = eventsNow().find((e) => e.type === 'change.adopted' && e.data?.changeId === changeId);
      if (!existingAd) {
        emit('change.adopted', {
          changeId,
          verificationId: ch.verificationId,
          intentId: ch.intentId,
          requestId,
          kind: 'prompt',
          section,
          target,
          stage: 'trial',
          mode: 'trial',
          oracleMet: false,
          evidenceIds: [],
        });
      }
      finishPromptAdoption(changeId);
      return;
    }
    let events = eventsNow();
    const existingRun = events.find((e) => e.type === 'verification.run' && e.data?.verificationId === ch.verificationId && e.data?.changeId === changeId);
    if (existingRun) {
      const runData = existingRun.data;
      const evidenceId = writeVerificationEvidence(ch.verificationId, requestId, runData);
      const vr = verdictFromRun(runData);
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: vr.verdict, reason: vr.reason, evidenceIds: [evidenceId], requestId, criteriaResult: criteriaResultFromRun(runData, plan) });
      applyPromptOutcome(ch, vr.verdict, vr.reason, [evidenceId]);
      return;
    }
    const active = resolveActiveAddenda({ events, ws, activeModes: activeModesNow(events) }).filter((a) => a.section === section);
    const baselineNowSha = active.length ? active[active.length - 1].sha256 : null;
    const planBaselineSha = plan.baseline?.sha256 ?? null;
    if (baselineNowSha !== planBaselineSha) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
      applyPromptOutcome(ch, 'violated', 'baseline_changed', []);
      return;
    }
    if (!plan.oracle || !oracleFilesIntact(plan.oracle)) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'oracle_hash_changed', evidenceIds: [], requestId });
      applyPromptOutcome(ch, 'violated', 'oracle_hash_changed', []);
      return;
    }
    let candBuf;
    try {
      const chk = checkWorkspacePath(ws, stagingRel, { expect: 'file' });
      if (!chk.ok) throw new Error(chk.reason);
      candBuf = fs.readFileSync(chk.abs);
    } catch {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'candidate_tampered', evidenceIds: [], requestId });
      applyPromptOutcome(ch, 'violated', 'candidate_tampered', []);
      return;
    }
    if (sha256Tag(candBuf) !== candSha) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'candidate_tampered', evidenceIds: [], requestId });
      applyPromptOutcome(ch, 'violated', 'candidate_tampered', []);
      return;
    }
    let baselineInfo = null;
    if (plan.baseline) {
      const bPath = addendumAbsPath(ws, plan.baseline.changeId);
      const bRead = readAddendumFile(ws, plan.baseline.changeId);
      if (!bRead.ok) {
        writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
        applyPromptOutcome(ch, 'violated', 'baseline_changed', []);
        return;
      }
      if (bRead.sha256 !== plan.baseline.sha256) {
        writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
        applyPromptOutcome(ch, 'violated', 'baseline_changed', []);
        return;
      }
      baselineInfo = { changeId: plan.baseline.changeId, path: bPath, sha256: plan.baseline.sha256 };
    }
    const oracleResult = await executePromptOracleSuites({
      ws,
      dataDir,
      verificationId: ch.verificationId,
      section,
      candidate: { path: path.join(ws, stagingRel), sha256: candSha, bytes: candBuf.length },
      baseline: baselineInfo,
      oracle: plan.oracle,
      criteria: plan.criteria,
      limits: plan.limits,
      nodePath,
      installRoot,
      bashPath,
      mainConfig: mainCfg,
      expectedCandidateSha: candSha,
    });
    if (oracleResult.tampered) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: oracleResult.reason ?? 'verification_tampered', evidenceIds: [], requestId });
      applyPromptOutcome(ch, 'violated', oracleResult.reason ?? 'verification_tampered', []);
      return;
    }
    if (!oracleFilesIntact(plan.oracle)) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'oracle_hash_changed', evidenceIds: [], requestId });
      applyPromptOutcome(ch, 'violated', 'oracle_hash_changed', []);
      return;
    }
    const runData = finalizeRunData(oracleResult.runData, {
      verificationId: ch.verificationId,
      changeId,
      intentId: ch.intentId,
      requestId,
    });
    emit('verification.run', runData);
    const evidenceId = writeVerificationEvidence(ch.verificationId, requestId, runData);
    const vr = verdictFromRun(runData);
    writeVerdict({ verificationId: ch.verificationId, changeId, verdict: vr.verdict, reason: vr.reason, evidenceIds: [evidenceId], requestId, criteriaResult: criteriaResultFromRun(runData, plan) });
    applyPromptOutcome(ch, vr.verdict, vr.reason, [evidenceId]);
  }

  /** 续跑/完整推进一个 change 链（幂等）。 */
  async function continueChange(changeId) {
    let events = eventsNow();
    let ch = projectChanges(events).find((c) => c.changeId === changeId);
    if (!ch || ch.proposedSeq == null) return;
    if (ch.state === 'rejected') {
      checkIntentExhausted(ch.intentId, ch.changeId);
      return;
    }
    if (ch.state === 'adopted') {
      finishAdoption(changeId);
      return;
    }
    const plan = projectVerifications(events).find((p) => p.verificationId === ch.verificationId);
    const proposed = events.find((e) => e.type === 'change.proposed' && e.data?.changeId === changeId);
    if (!plan || !proposed) return;
    const requestId = ch.requestId ?? proposed.data?.requestId ?? null;
    const tool = ch.tool;
    const version = ch.version;

    if (ch.kind === 'prompt' || plan.planTarget?.kind === 'prompt') {
      await continuePromptChange(ch, plan, proposed, requestId);
      return;
    }
    if (ch.kind === 'ui' || plan.planTarget?.kind === 'ui') {
      await continueUiChange(ch, plan, proposed, requestId);
      return;
    }

    if (plan.mode === 'trial') {
      emit('change.adopted', {
        changeId,
        verificationId: ch.verificationId,
        intentId: ch.intentId,
        requestId,
        tool,
        version,
        stage: 'trial',
        mode: 'trial',
        oracleMet: false,
        evidenceIds: [],
      });
      finishAdoption(changeId);
      engine.pendingSwapReason = 'lifecycle';
      return;
    }

    events = eventsNow();
    const existingRun = events.find((e) => e.type === 'verification.run' && e.data?.verificationId === ch.verificationId && e.data?.changeId === changeId);
    if (existingRun) {
      const runData = existingRun.data;
      const evidenceId = writeVerificationEvidence(ch.verificationId, requestId, runData);
      const vr = verdictFromRun(runData);
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: vr.verdict, reason: vr.reason, evidenceIds: [evidenceId], requestId, criteriaResult: criteriaResultFromRun(runData, plan) });
      applyChangeOutcome(ch, vr.verdict, vr.reason, [evidenceId]);
      return;
    }

    const baselineNow = currentStableBaseline(projectTools(events), tool);
    if (!baselineEqual(baselineNow, plan.baseline)) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
      applyChangeOutcome(ch, 'violated', 'baseline_changed', []);
      return;
    }
    if (!plan.oracle || !oracleFilesIntact(plan.oracle)) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'oracle_hash_changed', evidenceIds: [], requestId });
      applyChangeOutcome(ch, 'violated', 'oracle_hash_changed', []);
      return;
    }
    const candIntegrity = verifyVersionDir({ ws, name: tool, version, checkDependencies: true });
    const candInfo = proposed.data?.candidate ?? {};
    if (!candIntegrity.ok || candIntegrity.manifestSha256 !== candInfo.manifestSha256 || candIntegrity.filesSha256 !== candInfo.filesSha256) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'candidate_tampered', evidenceIds: [], requestId });
      applyChangeOutcome(ch, 'violated', 'candidate_tampered', []);
      return;
    }
    let baselineInfo = null;
    if (plan.baseline) {
      const bv = plan.baseline.version;
      const bvd = verifyVersionDir({ ws, name: tool, version: bv, checkDependencies: true });
      if (!bvd.ok || bvd.manifestSha256 !== plan.baseline.manifestSha256) {
        writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
        applyChangeOutcome(ch, 'violated', 'baseline_changed', []);
        return;
      }
      baselineInfo = { version: bv, manifestSha256: bvd.manifestSha256, filesSha256: bvd.filesSha256, dir: versionDir(ws, tool, bv) };
    }
    const oracleResult = await executeOracleSuites({
      ws,
      dataDir,
      verificationId: ch.verificationId,
      tool,
      candidate: { version, manifestSha256: candInfo.manifestSha256, filesSha256: candInfo.filesSha256, dir: versionDir(ws, tool, version) },
      baseline: baselineInfo,
      oracle: plan.oracle,
      criteria: plan.criteria,
      limits: plan.limits,
      nodePath,
      installRoot,
      bashPath,
      mainConfig: mainCfg,
      expectedCandManifest: candInfo.manifestSha256,
      expectedCandFiles: candInfo.filesSha256,
      expectedBaselineManifest: plan.baseline?.manifestSha256 ?? null,
      expectedBaselineFiles: baselineInfo?.filesSha256 ?? null,
    });
    if (oracleResult.tampered) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: oracleResult.reason ?? 'verification_tampered', evidenceIds: [], requestId });
      applyChangeOutcome(ch, 'violated', oracleResult.reason ?? 'verification_tampered', []);
      return;
    }
    const rawRun = oracleResult.runData;
    if (!oracleFilesIntact(plan.oracle)) {
      writeVerdict({ verificationId: ch.verificationId, changeId, verdict: 'violated', reason: 'oracle_hash_changed', evidenceIds: [], requestId });
      applyChangeOutcome(ch, 'violated', 'oracle_hash_changed', []);
      return;
    }
    const runData = finalizeRunData(rawRun, {
      verificationId: ch.verificationId,
      changeId,
      intentId: ch.intentId,
      requestId,
    });
    emit('verification.run', runData);
    const evidenceId = writeVerificationEvidence(ch.verificationId, requestId, runData);
    const vr = verdictFromRun(runData);
    writeVerdict({ verificationId: ch.verificationId, changeId, verdict: vr.verdict, reason: vr.reason, evidenceIds: [evidenceId], requestId, criteriaResult: criteriaResultFromRun(runData, plan) });
    applyChangeOutcome(ch, vr.verdict, vr.reason, [evidenceId]);
  }

  function handleClaimRecord(req) {
    const events = eventsNow();
    const payload = req.payload;
    const cites = payload.cites ?? { actions: [], evidence: [] };
    if (payload.intentId !== undefined) {
      if (!M1A_ID_RE.intent.test(payload.intentId) || payload.intentId.split('-')[1] !== prefix) {
        reject(req.requestId, req.kind, 'claim_ref_invalid', { errors: [`intentId 不是本账 ID：${payload.intentId}`] });
        return;
      }
      if (!events.some((e) => e.type === 'intent.created' && e.data?.intentId === payload.intentId)) {
        reject(req.requestId, req.kind, 'claim_ref_invalid', { errors: [`intent 不存在：${payload.intentId}`] });
        return;
      }
    }
    const check = validateClaimRefs({ events, ws, ledgerPrefix: prefix, cites });
    if (!check.ok) {
      reject(req.requestId, req.kind, 'claim_ref_invalid', { errors: check.errors });
      return;
    }
    const claimId = newId('claim', 'clm', events);
    emit('claim.recorded', {
      claimId,
      requestId: req.requestId,
      text: payload.text,
      cites: { actions: check.actions, evidence: check.evidences },
      ...(payload.intentId !== undefined ? { intentId: payload.intentId } : {}),
      ...(payload.confidence !== undefined ? { confidence: payload.confidence } : {}),
      createdAt: new Date().toISOString(),
    }, { actor: { kind: 'agent', id: 'main' } });
  }

  /**
   * 记录经验（agent 请求 / human 终端 / fork-merge 共用入口）。
   * 普通工作区提交恒 local；fork merge/seed 的 external + 结构化 Ref 由 fork 路径走选项 allowExternal。
   * M1c 晋升资格：仅 fork 外部证据的经验不自动晋升，需要本地重新验证/本地证据。
   */
  function recordExperienceCore({ payload, actor, origin, requestId = null, commandId = null, requestKind = 'experience.submit', allowExternal = false }) {
    const events = eventsNow();
    const errors = [];
    const expCfg = { ...DEFAULT_CIVILIZATION.experience, ...(civCfg().experience ?? {}) };
    if (payload.layer !== undefined && payload.layer !== 'workspace') errors.push('普通工作区提交不允许 layer 非 workspace');
    if (payload.scope !== undefined && payload.scope !== 'workspace') errors.push('普通工作区提交不允许 scope 非 workspace');
    if (!allowExternal && payload.evidenceScope === 'external') errors.push('普通工作区提交不允许 evidenceScope:"external"（仅 fork merge/seed 可写）');
    if (payload.origin !== undefined && typeof payload.origin?.type === 'string' && payload.origin.type !== origin.type) {
      errors.push(`payload.origin.type 不允许：${payload.origin.type}`);
    }
    if (String(payload.title ?? '').length > expCfg.titleChars) errors.push(`title 超过 ${expCfg.titleChars} 字符`);
    if (String(payload.text ?? '').length > expCfg.textChars) errors.push(`text 超过 ${expCfg.textChars} 字符`);
    if ((payload.tags ?? []).length > expCfg.maxTags) errors.push(`tags 超过 ${expCfg.maxTags} 个`);
    if ((payload.tags ?? []).some((t) => t.length > expCfg.tagChars)) errors.push(`tag 超过 ${expCfg.tagChars} 字符`);
    if ((payload.modes ?? []).length > expCfg.maxModes) errors.push(`modes 超过 ${expCfg.maxModes} 个`);
    if ((payload.evidenceIds ?? []).length > expCfg.maxEvidence) errors.push(`evidenceIds 超过 ${expCfg.maxEvidence} 条`);
    if ((payload.supersedes ?? []).length > expCfg.maxSupersedes) errors.push(`supersedes 超过 ${expCfg.maxSupersedes} 条`);
    if (errors.length > 0) return { ok: false, reason: 'experience_invalid', errors };

    const normalized = {
      evidenceIds: payload.evidenceIds,
      claimIds: payload.claimIds ?? [],
      changeId: payload.changeId ?? null,
      intentId: payload.intentId ?? null,
      verificationIds: payload.verificationIds ?? [],
    };
    const check = validateExperienceRefs({
      events,
      ws,
      ledgerPrefix: prefix,
      payload: { ...normalized, evidenceScope: payload.evidenceScope },
      allowExternal,
      ledgerId: ledger.ledgerId,
    });
    if (!check.ok) return { ok: false, reason: 'experience_ref_invalid', errors: check.errors };

    const modes = [...(payload.modes ?? [])];
    const supersedes = [...(payload.supersedes ?? [])];
    const inject = payload.inject ?? 'normal';
    const refs = { tool: payload.tool ?? null, changeId: normalized.changeId, intentId: normalized.intentId, verificationIds: [...normalized.verificationIds] };
    if (payload.toolVersion !== undefined) refs.toolVersion = payload.toolVersion;
    const state = projectExperienceState(events, { ws });
    const activeIds = new Set(state.experiences.filter((e) => e.state === 'active').map((e) => e.experienceId));
    for (const target of supersedes) {
      if (!activeIds.has(target)) return { ok: false, reason: 'experience_ref_invalid', errors: [`supersedes 目标不是当前 active 经验：${target}`] };
    }
    const contentSha256 = experienceContentSha({
      title: payload.title,
      text: payload.text,
      kind: payload.kind,
      tags: payload.tags ?? [],
      evidenceIds: payload.evidenceIds,
      modes,
      refs,
    });
    const dup = state.experiences.find((e) => e.state === 'active' && e.contentSha256 === contentSha256);
    if (dup) return { ok: false, reason: 'experience_duplicate', errors: [dup.experienceId] };
    if (state.activeCount >= (civCfg().activeExperienceLimit ?? 500)) return { ok: false, reason: 'experience_limit' };

    const experienceId = newId('experience', 'exp', events);
    const data = {
      experienceId,
      title: payload.title,
      text: payload.text,
      kind: payload.kind,
      tags: payload.tags ?? [],
      layer: 'workspace',
      scope: 'workspace',
      modes,
      evidenceIds: [...payload.evidenceIds],
      refs,
      claimIds: [...normalized.claimIds],
      origin: { ...origin, ...(requestId ? { requestId } : {}), ...(commandId ? { commandId } : {}) },
      evidenceScope: allowExternal && payload.evidenceScope === 'external' ? 'external' : 'local',
      inject,
      supersedes,
      contentSha256,
      createdAt: new Date().toISOString(),
    };
    emit('experience.recorded', data, { actor });
    // P0-3：统一用 experience.retired{reason:"superseded"}，不写 experience.superseded。
    for (const target of supersedes) {
      emit('experience.retired', {
        experienceId: target,
        reason: 'superseded',
        supersededBy: experienceId,
        ...(requestId ? { requestId } : {}),
        ...(commandId ? { commandId } : {}),
      });
    }
    return { ok: true, experienceId };
  }

  function retireExperienceCore({ payload, actor, requestId = null, commandId = null }) {
    const events = eventsNow();
    const state = projectExperienceState(events, { ws });
    const target = state.experiences.find((e) => e.experienceId === payload.experienceId);
    if (!target) return { ok: false, reason: 'experience_not_found' };
    if (target.state === 'retired' || target.state === 'superseded') return { ok: true, noop: true };
    if (payload.supersededBy !== undefined && !state.experiences.some((e) => e.experienceId === payload.supersededBy)) {
      return { ok: false, reason: 'experience_ref_invalid', errors: [`supersededBy 不存在：${payload.supersededBy}`] };
    }
    emit('experience.retired', {
      experienceId: payload.experienceId,
      reason: payload.reason,
      ...(payload.supersededBy !== undefined ? { supersededBy: payload.supersededBy } : {}),
      ...(requestId ? { requestId } : {}),
      ...(commandId ? { commandId } : {}),
    }, { actor });
    return { ok: true };
  }

  function handleExperienceSubmit(req) {
    const res = recordExperienceCore({
      payload: req.payload,
      actor: { kind: 'agent', id: 'main' },
      origin: { type: 'agent' },
      requestId: req.requestId,
    });
    if (!res.ok) reject(req.requestId, req.kind, res.reason, { errors: res.errors });
  }

  function handleExperienceRetire(req) {
    const res = retireExperienceCore({
      payload: req.payload,
      actor: { kind: 'agent', id: 'main' },
      requestId: req.requestId,
    });
    if (!res.ok) reject(req.requestId, req.kind, res.reason, { errors: res.errors });
  }

  // ---------------- 请求处理：tool.publish / rollback / retire ----------------

  function findOldestUnusedPlan(events, intentId, name, kind = 'tool') {
    const used = new Set(
      projectChanges(events)
        .filter((c) => c.verificationId && c.proposedSeq != null)
        .map((c) => c.verificationId),
    );
    const plans = projectVerifications(events)
      .filter((p) => p.intentId === intentId && p.planTarget?.name === name && (p.planTarget?.kind ?? 'tool') === kind)
      .filter((p) => !used.has(p.verificationId))
      .sort((a, b) => (a.planSeq ?? 0) - (b.planSeq ?? 0));
    return plans[0] ?? null;
  }

  async function handleToolPublish(req) {
    const payload = req.payload;
    const nameErr = validateToolName(payload.name);
    if (nameErr) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: [nameErr] });
      return;
    }
    if (!isValidVersion(payload.version)) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: ['version 不合法'] });
      return;
    }
    const sDir = stagingDir(ws, payload.name, payload.version);
    let rawManifest;
    try {
      rawManifest = JSON.parse(fs.readFileSync(path.join(sDir, 'manifest.json'), 'utf8'));
    } catch (err) {
      reject(req.requestId, req.kind, err?.code === 'ENOENT' ? 'manifest_missing' : 'manifest_invalid', { errors: [err.message] });
      return;
    }
    const checked = validateManifest(rawManifest, { allowIntegrity: false, expectName: payload.name, expectVersion: payload.version });
    if (!checked.ok) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: checked.errors });
      return;
    }
    const manifest = checked.manifest;
    if (Array.isArray(manifest.modes) && manifest.modes.length > 0) {
      const catalog = resolveModeCatalog({ events: eventsNow(), globalLayer: globalLayerOption, fork: forkOption });
      const unknown = manifest.modes.filter((m) => !catalog.byName.has(m));
      if (unknown.length > 0) {
        reject(req.requestId, req.kind, 'unknown_mode', { errors: [`manifest.modes 引用了未知模式：${unknown.join(',')}`] });
        return;
      }
    }
    if (manifest.createdForIntent.split('-')[1] !== prefix) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: ['createdForIntent 的账本前缀与本工作区不一致'] });
      return;
    }
    const events = eventsNow();
    const intent = projectIntents(events).find((i) => i.intentId === manifest.createdForIntent);
    if (!intent) {
      reject(req.requestId, req.kind, 'intent_not_found', { errors: [`createdForIntent 不存在：${manifest.createdForIntent}`] });
      return;
    }
    const candidatesUsed = projectChanges(events).filter((c) => c.intentId === intent.intentId && c.proposedSeq != null).length;
    if (candidatesUsed >= cfg.eval.maxCandidatesPerIntent) {
      reject(req.requestId, req.kind, 'candidate_limit');
      return;
    }
    if (intent.state !== 'open') {
      reject(req.requestId, req.kind, 'intent_not_open');
      return;
    }
    const plan = findOldestUnusedPlan(events, intent.intentId, payload.name);
    if (!plan) {
      reject(req.requestId, req.kind, 'no_open_plan');
      return;
    }
    if (plan.mode === 'oracle') {
      const runsThisRun = events.filter((e) => e.type === 'verification.run' && e.runId === runId).length;
      if (runsThisRun >= cfg.eval.maxVerificationsPerRun) {
        reject(req.requestId, req.kind, 'run_limit');
        return;
      }
    }
    const snap = createSnapshot({ ws, name: payload.name, version: payload.version, ledgerPrefix: prefix });
    if (!snap.ok) {
      reject(req.requestId, req.kind, snap.reason ?? 'snapshot_failed', { errors: snap.errors ?? [] });
      return;
    }
    emit('change.proposed', {
      changeId: plan.changeId,
      verificationId: plan.verificationId,
      requestId: req.requestId,
      intentId: intent.intentId,
      kind: 'tool',
      target: { kind: 'tool', name: payload.name, version: payload.version },
      variable: `tool:${payload.name}`,
      stagingPath: `.rsi/staging/tools/${payload.name}/${payload.version}`,
      layer: 'workspace',
      candidate: {
        manifestSha256: snap.manifestSha256,
        filesSha256: snap.filesSha256,
        snapshotSha256: snap.snapshotSha256,
        fileCount: snap.fileCount,
        modes: Array.isArray(manifest.modes) ? manifest.modes.slice() : [],
        modeBinding: Array.isArray(manifest.modes) && manifest.modes.length ? manifest.modes.slice().sort().join(',') : '',
      },
    });
    await continueChange(plan.changeId);
  }

  async function handlePromptPublish(req) {
    const payload = req.payload;
    const events = eventsNow();
    const section = payload.section;
    if (isReservedSection(section)) {
      reject(req.requestId, req.kind, 'reserved_section', { errors: [`保留 section 不可被补丁修改：${section}`] });
      return;
    }
    if (!isValidPatchSectionName(section)) {
      reject(req.requestId, req.kind, 'invalid_section', { errors: [`非法 section 名：${section}`] });
      return;
    }
    // 普通文件、工作区内、非符号链接、UTF-8、无 NUL、大小限制
    const pCfg = civCfg().prompt ?? DEFAULT_CIVILIZATION.prompt;
    if (typeof payload.file !== 'string' || payload.file.trim() === '' || path.isAbsolute(payload.file)) {
      reject(req.requestId, req.kind, 'prompt_file_invalid', { errors: ['file 必须是工作区内相对路径'] });
      return;
    }
    const fileCheck = checkWorkspacePath(ws, payload.file, { expect: 'file' });
    if (!fileCheck.ok) {
      reject(req.requestId, req.kind, 'prompt_file_invalid', { errors: [`file 校验失败：${fileCheck.reason}`] });
      return;
    }
    const abs = fileCheck.abs;
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      reject(req.requestId, req.kind, 'prompt_file_invalid', { errors: ['file 读取失败'] });
      return;
    }
    if (buf.length > pCfg.maxAddendumBytes) {
      reject(req.requestId, req.kind, 'addendum_too_large', { errors: [`补丁超过 ${pCfg.maxAddendumBytes} 字节`] });
      return;
    }
    if (buf.includes(0)) {
      reject(req.requestId, req.kind, 'prompt_file_invalid', { errors: ['补丁不能含 NUL'] });
      return;
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      reject(req.requestId, req.kind, 'prompt_file_invalid', { errors: ['补丁不是合法 UTF-8'] });
      return;
    }
    void text;
    const modes = Array.isArray(payload.modes) ? payload.modes.map((m) => String(m).trim()).filter(Boolean) : [];
    if (modes.some((m) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(m))) {
      reject(req.requestId, req.kind, 'schema_invalid', { errors: ['modes 含非法名称'] });
      return;
    }
    const activeModes = activeModesNow(events);
    const active = resolveActiveAddenda({ events, ws, activeModes });
    const sameMode = active.filter((a) => modes.length === 0 || a.modes.length === 0 || a.modes.some((m) => modes.includes(m)));
    if (sameMode.length + 1 > pCfg.maxActiveAddenda) {
      reject(req.requestId, req.kind, 'prompt_limit', { errors: [`active 补丁数量超过 ${pCfg.maxActiveAddenda}`] });
      return;
    }
    const totalActiveBytes = active.reduce((n, a) => n + (Number.isFinite(a.bytes) ? a.bytes : 0), 0);
    if (totalActiveBytes + buf.length > pCfg.maxTotalAddendumBytes) {
      reject(req.requestId, req.kind, 'prompt_limit', { errors: [`active 补丁总字节超过 ${pCfg.maxTotalAddendumBytes}`] });
      return;
    }
    // 需要该 section 最老的未用 prompt plan（intent 仍 open）
    const used = new Set(
      projectChanges(events)
        .filter((c) => c.verificationId && c.proposedSeq != null)
        .map((c) => c.verificationId),
    );
    const openIntents = new Set(projectIntents(events).filter((i) => i.state === 'open').map((i) => i.intentId));
    const plan = projectVerifications(events)
      .filter((p) => !used.has(p.verificationId) && (p.planTarget?.kind ?? '') === 'prompt' && p.planTarget?.name === section && openIntents.has(p.intentId))
      .sort((a, b) => (a.planSeq ?? 0) - (b.planSeq ?? 0))[0];
    if (!plan) {
      reject(req.requestId, req.kind, 'no_open_plan');
      return;
    }
    const changeId = plan.changeId;
    const sha256 = sha256Tag(buf);
    const stagingRel = `.rsi/staging/prompts/${changeId}/addendum.md`;
    const stagingAbs = path.join(ws, stagingRel);
    try {
      const dirCheck = ensureWorkspaceDir(ws, `.rsi/staging/prompts/${changeId}`);
      if (!dirCheck.ok) throw new Error(`staging dir ${dirCheck.reason}`);
      const tmp = path.join(path.dirname(stagingAbs), `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeFileSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, stagingAbs);
    } catch (err) {
      reject(req.requestId, req.kind, 'prompt_file_invalid', { errors: [`写入 staging 失败：${err?.message ?? String(err)}`] });
      return;
    }
    emit('change.proposed', {
      changeId,
      verificationId: plan.verificationId,
      requestId: req.requestId,
      intentId: plan.intentId,
      kind: 'prompt',
      target: { kind: 'prompt', name: section },
      variable: `prompt:${section}`,
      stagingPath: stagingRel,
      layer: 'workspace',
      candidate: { sha256, bytes: buf.length },
      prompt: { section, addendumPath: stagingRel, sha256, bytes: buf.length, modes },
    });
    await continueChange(changeId);
  }

  function handleToolRollbackRequest(req) {
    const payload = req.payload;
    const nameErr = validateToolName(payload.name);
    if (nameErr) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: [nameErr] });
      return;
    }
    const events = eventsNow();
    const tools = projectTools(events);
    const t = tools[payload.name];
    if (!t) {
      reject(req.requestId, req.kind, 'no_active_version');
      return;
    }
    const activeB = Object.values(t.bindings ?? {}).filter((b) => b.activeVersion);
    const targetV = payload.toVersion ? t.versions[payload.toVersion] : null;
    const binding =
      typeof payload.modeSet === 'string'
        ? payload.modeSet
        : targetV
          ? targetV.modeBinding ?? ''
          : t.bindings?.['']?.activeVersion
            ? ''
            : activeB.length === 1
              ? activeB[0].modeBinding
              : '';
    const b = t.bindings?.[binding] ?? null;
    const active = b?.activeVersion ?? null;
    if (!active) {
      reject(req.requestId, req.kind, 'no_active_version');
      return;
    }
    const target = payload.toVersion ?? b?.previousStable;
    if (!target || target !== b?.previousStable || target === active) {
      reject(req.requestId, req.kind, 'rollback_target_invalid', { errors: ['回滚目标必须是当前 previousStable'] });
      return;
    }
    if (t.versions[target]?.quarantined) {
      reject(req.requestId, req.kind, 'rollback_target_invalid', { errors: ['回滚目标已被 quarantine'] });
      return;
    }
    const av = t.versions[active];
    emit('tool.rollback', {
      tool: payload.name,
      fromVersion: active,
      toVersion: target,
      reason: payload.reason ?? 'request',
      layer: 'workspace',
      modes: av?.modes ?? [],
      modeBinding: av?.modeBinding ?? binding,
      requestId: req.requestId,
    });
    engine.pendingSwapReason = 'lifecycle';
    pendingMetadataForSwap({ tool: payload.name, version: target });
  }

  function handleToolRetireRequest(req) {
    const payload = req.payload;
    const nameErr = validateToolName(payload.name);
    if (nameErr) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: [nameErr] });
      return;
    }
    const events = eventsNow();
    const tools = projectTools(events);
    const t = tools[payload.name];
    if (!t) {
      reject(req.requestId, req.kind, 'no_active_version');
      return;
    }
    const activeB = Object.values(t.bindings ?? {}).filter((b) => b.activeVersion);
    let binding;
    if (payload.version !== undefined) {
      const pv = t.versions[payload.version];
      if (!pv || !pv.active) {
        reject(req.requestId, req.kind, 'not_active', { errors: ['tool.retire 只能退休当前 active 版本'] });
        return;
      }
      binding = pv.modeBinding ?? '';
    } else if (typeof payload.modeSet === 'string') {
      binding = payload.modeSet;
    } else {
      binding = t.bindings?.['']?.activeVersion ? '' : activeB.length === 1 ? activeB[0].modeBinding : '';
    }
    const b = t.bindings?.[binding] ?? null;
    const active = b?.activeVersion ?? null;
    if (!active) {
      reject(req.requestId, req.kind, 'no_active_version');
      return;
    }
    if (payload.version !== undefined && payload.version !== active) {
      reject(req.requestId, req.kind, 'not_active', { errors: ['tool.retire 只能退休当前 active 版本'] });
      return;
    }
    const v = t.versions[active];
    emit('tool.lifecycle', {
      tool: payload.name,
      version: active,
      from: v.phase,
      to: 'retired',
      reason: payload.reason ?? 'request',
      layer: 'workspace',
      ...(v.changeId ? { changeId: v.changeId } : {}),
      ...(v.verificationId ? { verificationId: v.verificationId } : {}),
      manifestSha256: v.manifestSha256,
      filesSha256: v.filesSha256,
      modes: v.modes ?? [],
      modeBinding: v.modeBinding ?? binding,
      requestId: req.requestId,
    });
    engine.pendingSwapReason = 'lifecycle';
    pendingMetadataForSwap({ tool: payload.name, version: active, changeId: v.changeId ?? undefined });
  }

  // ---------------- 请求处理：tool.invoked ----------------

  function handleToolInvoked(req) {
    const events = eventsNow();
    const payload = req.payload;
    const actionId = req.origin?.actionId;
    const reg = typeof actionId === 'string' && actionId ? events.find((e) => e.type === 'action.registered' && e.data?.actionId === actionId) : null;
    if (!reg) {
      reject(req.requestId, req.kind, 'unknown_action', { errors: ['tool.invoked 缺少有效 origin.actionId'] });
      return;
    }
    const executed = events.find((e) => e.type === 'action.executed' && e.data?.actionId === actionId);
    const evaluated = [...events].reverse().find((e) => e.type === 'expectation.evaluated' && e.data?.actionId === actionId);
    if (!executed || !evaluated) {
      reject(req.requestId, req.kind, 'action_not_closed', { errors: ['tool.invoked 的 action 尚未闭合'] });
      return;
    }
    const before = events.filter((e) => e.seq <= reg.seq);
    const tools = projectTools(before);
    const t = tools[payload.tool];
    const tv = t?.versions?.[payload.version];
    let activeOk = Boolean(t && tv && tv.active && tv.phase === payload.stateAtInvoke);
    if (!activeOk && payload.layer === 'global') {
      const gt = (Array.isArray(globalLayerOption?.tools) ? globalLayerOption.tools : []).find(
        (x) => x && x.name === payload.tool && x.version === payload.version && x.state === payload.stateAtInvoke,
      );
      activeOk = Boolean(gt);
    }
    if (!activeOk) {
      reject(req.requestId, req.kind, 'tool_state_mismatch', { errors: [`action 开始时的 active 不是 ${payload.tool}@${payload.version} (${payload.stateAtInvoke})`] });
      return;
    }
    const lastSwap = [...before].reverse().find((e) => e.type === 'tool.registry.swapped');
    if (lastSwap && Number.isInteger(lastSwap.data?.registryRevision) && payload.registryRevision !== lastSwap.data.registryRevision) {
      reject(req.requestId, req.kind, 'registry_revision_mismatch', { errors: [`请求 registryRevision=${payload.registryRevision} 与解析快照 revision=${lastSwap.data.registryRevision} 不一致`] });
      return;
    }
    const priorCount = events.filter((e) => e.type === 'tool.invoked' && e.data?.actionId === actionId).length;
    emit('tool.invoked', {
      tool: payload.tool,
      version: payload.version,
      stateAtInvoke: payload.stateAtInvoke,
      actionId,
      actionSeq: reg.seq,
      callIndex: priorCount,
      requestId: req.requestId,
      exitCode: payload.exitCode,
      outcome: payload.outcome,
      durationMs: payload.durationMs,
      ...(payload.errorSig ? { errorSig: payload.errorSig } : {}),
      actionVerdict: evaluated.data?.verdict ?? null,
      layer: payload.layer === 'global' ? 'global' : 'workspace',
      scope: payload.layer === 'global' ? 'global' : 'workspace',
      registryRevision: payload.registryRevision,
      ...(payload.startupFailure ? { startupFailure: true } : {}),
    });
  }

  // ---------------- 请求消费 ----------------


  // ---------------- M1e：UI 插件发布 / oracle / trial 采纳链 ----------------

  function uiEnvInfo() {
    return {
      rsiHome: mainCfg?.rsiHome || process.env.RSI_HOME || path.join(os.homedir(), '.rsi'),
      installRoot: installRoot || '',
    };
  }

  /** 当前 UI 基线：active stable → previousStable → builtin（tui）；返回 plan.baseline 形状。 */
  function currentUiBaseline(name, events = eventsNow()) {
    const { rsiHome, installRoot } = uiEnvInfo();
    const discovered = discoverUiPlugins({ workspace: ws, rsiHome, installRoot });
    const markers = readUiQuarantineMarkers(ws);
    const resolved = resolveActiveUi({ events, discovered, quarantineMarkers: markers, pluginName: name })[name];
    if (!resolved) return null;
    let pick = null;
    if (resolved.active && resolved.active.state === 'stable') pick = { version: resolved.active.version, layer: resolved.active.layer };
    else if (resolved.previousStable) pick = { version: resolved.previousStable.version, layer: resolved.previousStable.layer };
    else if (name === BUILTIN_UI_NAME && discovered.builtin?.valid) pick = { version: discovered.builtin.version, layer: 'builtin' };
    if (!pick) return null;
    const v = discovered.versions.find((x) => x.valid && x.name === name && x.version === pick.version && x.layer === pick.layer);
    if (!v) return null;
    return { version: pick.version, layer: pick.layer, manifestSha256: v.integrity.manifestSha256, filesSha256: v.integrity.filesSha256 };
  }

  function sameUiBaseline(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.version === b.version && (a.layer ?? '') === (b.layer ?? '') && (a.manifestSha256 ?? null) === (b.manifestSha256 ?? null) && (a.filesSha256 ?? null) === (b.filesSha256 ?? null);
  }

  function findOldestUnusedUiPlan(events, name) {
    const used = new Set(projectChanges(events).filter((c) => c.verificationId && c.proposedSeq != null).map((c) => c.verificationId));
    const open = new Set(projectIntents(events).filter((i) => i.state === 'open').map((i) => i.intentId));
    const plans = projectVerifications(events)
      .filter((p) => p.planTarget?.kind === 'ui' && p.planTarget?.name === name && !used.has(p.verificationId) && open.has(p.intentId))
      .sort((a, b) => (a.planSeq ?? 0) - (b.planSeq ?? 0));
    return plans[0] ?? null;
  }

  /** 采纳 UI 候选：plugin.lifecycle(candidate→stable|trial) + plugin.enabled(workspace) + 注册表 swap；幂等。 */
  function emitUiAdoption(ch, decision, evidenceIds) {
    const name = ch.tool;
    const version = ch.version;
    const evs = eventsNow();
    const proposed = evs.find((e) => e.type === 'change.proposed' && e.data?.changeId === ch.changeId);
    const cand = proposed?.data?.candidate ?? {};
    const { rsiHome, installRoot } = uiEnvInfo();
    const discovered = discoverUiPlugins({ workspace: ws, rsiHome, installRoot });
    const markers = readUiQuarantineMarkers(ws);
    const resolved = resolveActiveUi({ events: evs, discovered, quarantineMarkers: markers, pluginName: name })[name];
    const prev = resolved?.active ?? null;
    const already = evs.some((e) => e.type === 'plugin.lifecycle' && e.data?.plugin === name && e.data?.version === version && e.data?.to === (decision === 'stable' ? 'stable' : 'trial'));
    markIntentSatisfied(ch.intentId, ch.changeId);
    if (already) return;
    const to = decision === 'stable' ? 'stable' : 'trial';
    emit(
      'plugin.lifecycle',
      {
        plugin: name,
        kind: 'ui',
        version,
        from: 'candidate',
        to,
        reason: decision === 'stable' ? 'oracle_met' : 'trial_only',
        layer: 'workspace',
        manifestSha256: cand.manifestSha256 ?? null,
        filesSha256: cand.filesSha256 ?? null,
        snapshotSha256: cand.snapshotSha256 ?? null,
        changeId: ch.changeId,
        verificationId: ch.verificationId,
        ...(Array.isArray(evidenceIds) && evidenceIds.length > 0 ? { evidenceIds } : {}),
        health: 'ok',
      },
      { actor: { kind: 'kernel', id: 'plugins' } },
    );
    let rev = 0;
    for (const e of eventsNow()) {
      if (e.type === 'plugin.registry.swapped' && Number.isInteger(e.data?.registryRevision)) rev = Math.max(rev, e.data.registryRevision);
    }
    emit(
      'plugin.enabled',
      {
        plugin: name,
        kind: 'ui',
        version,
        layer: 'workspace',
        reason: decision === 'stable' ? 'oracle_met' : 'trial_only',
        previous: prev ? { plugin: name, version: prev.version, layer: prev.layer } : null,
        refs: [ch.changeId, ch.verificationId, ch.intentId].filter(Boolean),
        registryRevision: rev + 1,
      },
      { actor: { kind: 'kernel', id: 'plugins' } },
    );
    try {
      rebuildUiRegistry({
        workspace: ws,
        rsiHome,
        installRoot,
        events: eventsNow(),
        append: (type, data, opts = {}) => emit(type, data, { ...opts, actor: opts.actor ?? { kind: 'kernel', id: 'plugins' } }),
        reason: 'lifecycle',
        env: process.env,
      });
    } catch {
      /* 注册表写失败不阻塞内核；坏版本仍由内存投影排除 */
    }
  }

  function applyUiChangeOutcome(ch, verdict, reason, evidenceIds) {
    const events = eventsNow();
    if (verdict === 'met') {
      if (!events.some((e) => e.type === 'change.adopted' && e.data?.changeId === ch.changeId)) {
        emit('change.adopted', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId: ch.intentId,
          requestId: ch.requestId,
          kind: 'ui',
          target: { kind: 'ui', name: ch.tool, version: ch.version },
          tool: ch.tool,
          version: ch.version,
          stage: 'stable',
          mode: 'oracle',
          oracleMet: true,
          evidenceIds: evidenceIds ?? [],
        });
      }
      emitUiAdoption(ch, 'stable', evidenceIds ?? []);
    } else {
      if (!events.some((e) => e.type === 'change.rejected' && e.data?.changeId === ch.changeId)) {
        emit('change.rejected', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId: ch.intentId,
          requestId: ch.requestId,
          kind: 'ui',
          target: { kind: 'ui', name: ch.tool, version: ch.version },
          tool: ch.tool,
          version: ch.version,
          reason: 'verification_violated',
          verdict: 'violated',
          evidenceIds: evidenceIds ?? [],
        });
      }
      checkIntentExhausted(ch.intentId, ch.changeId);
    }
    void reason;
  }

  async function continueUiChange(ch, plan, proposed, requestId) {
    const name = ch.tool;
    const version = ch.version;
    const { rsiHome, installRoot } = uiEnvInfo();
    if (plan.mode === 'trial') {
      emit('change.adopted', {
        changeId: ch.changeId,
        verificationId: ch.verificationId,
        intentId: ch.intentId,
        requestId,
        kind: 'ui',
        target: { kind: 'ui', name, version },
        tool: name,
        version,
        stage: 'trial',
        mode: 'trial',
        oracleMet: false,
        evidenceIds: [],
      });
      emitUiAdoption(ch, 'trial', []);
      return;
    }
    let events = eventsNow();
    const existingRun = events.find((e) => e.type === 'verification.run' && e.data?.verificationId === ch.verificationId && e.data?.changeId === ch.changeId);
    if (existingRun) {
      const runData = existingRun.data;
      const evidenceId = writeVerificationEvidence(ch.verificationId, requestId, runData);
      const vr = verdictFromRun(runData);
      writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: vr.verdict, reason: vr.reason, evidenceIds: [evidenceId], requestId, criteriaResult: criteriaResultFromRun(runData, plan) });
      applyUiChangeOutcome(ch, vr.verdict, vr.reason, [evidenceId]);
      return;
    }
    const baselineNow = currentUiBaseline(name, events);
    if (!sameUiBaseline(baselineNow, plan.baseline)) {
      writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
      applyUiChangeOutcome(ch, 'violated', 'baseline_changed', []);
      return;
    }
    if (!plan.oracle || !oracleFilesIntact(plan.oracle)) {
      writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason: 'oracle_hash_changed', evidenceIds: [], requestId });
      applyUiChangeOutcome(ch, 'violated', 'oracle_hash_changed', []);
      return;
    }
    const candInfo = proposed.data?.candidate ?? {};
    const candDir = uiVersionDirFor({ workspace: ws, rsiHome, installRoot, name, version, layer: 'workspace' });
    const candCheck = verifyUiVersionDir({ dir: candDir, name, version, layer: 'workspace' });
    if (!candCheck.ok || candCheck.integrity.manifestSha256 !== candInfo.manifestSha256 || candCheck.integrity.filesSha256 !== candInfo.filesSha256) {
      writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason: 'candidate_tampered', evidenceIds: [], requestId });
      applyUiChangeOutcome(ch, 'violated', 'candidate_tampered', []);
      return;
    }
    let baselineInfo = null;
    if (plan.baseline) {
      const bDir = uiVersionDirFor({ workspace: ws, rsiHome, installRoot, name, version: plan.baseline.version, layer: plan.baseline.layer ?? 'workspace' });
      if (!bDir) {
        writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
        applyUiChangeOutcome(ch, 'violated', 'baseline_changed', []);
        return;
      }
      const bCheck = verifyUiVersionDir({ dir: bDir, name, version: plan.baseline.version, layer: plan.baseline.layer ?? null });
      if (!bCheck.ok || bCheck.integrity.manifestSha256 !== plan.baseline.manifestSha256 || (plan.baseline.filesSha256 && bCheck.integrity.filesSha256 !== plan.baseline.filesSha256)) {
        writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason: 'baseline_changed', evidenceIds: [], requestId });
        applyUiChangeOutcome(ch, 'violated', 'baseline_changed', []);
        return;
      }
      baselineInfo = { version: plan.baseline.version, layer: plan.baseline.layer ?? 'workspace', manifestSha256: bCheck.integrity.manifestSha256, filesSha256: bCheck.integrity.filesSha256, dir: bDir };
    }
    const oracleResult = await executeUiOracleSuites({
      ws,
      dataDir,
      verificationId: ch.verificationId,
      name,
      candidate: { version, manifestSha256: candInfo.manifestSha256, filesSha256: candInfo.filesSha256, dir: candDir },
      baseline: baselineInfo,
      oracle: plan.oracle,
      criteria: plan.criteria,
      limits: plan.limits,
      nodePath,
      installRoot,
      bashPath,
      mainConfig: mainCfg,
      expectedCandManifest: candInfo.manifestSha256,
      expectedCandFiles: candInfo.filesSha256,
      expectedBaselineManifest: baselineInfo?.manifestSha256 ?? null,
      expectedBaselineFiles: baselineInfo?.filesSha256 ?? null,
    });
    if (oracleResult.tampered) {
      const reason = oracleResult.reason ?? 'verification_tampered';
      writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason, evidenceIds: [], requestId });
      applyUiChangeOutcome(ch, 'violated', reason, []);
      return;
    }
    if (!oracleFilesIntact(plan.oracle)) {
      writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: 'violated', reason: 'oracle_hash_changed', evidenceIds: [], requestId });
      applyUiChangeOutcome(ch, 'violated', 'oracle_hash_changed', []);
      return;
    }
    const runData = finalizeRunData(oracleResult.runData, { verificationId: ch.verificationId, changeId: ch.changeId, intentId: ch.intentId, requestId });
    emit('verification.run', runData);
    const evidenceId = writeVerificationEvidence(ch.verificationId, requestId, runData);
    const vr = verdictFromRun(runData);
    writeVerdict({ verificationId: ch.verificationId, changeId: ch.changeId, verdict: vr.verdict, reason: vr.reason, evidenceIds: [evidenceId], requestId, criteriaResult: criteriaResultFromRun(runData, plan) });
    applyUiChangeOutcome(ch, vr.verdict, vr.reason, [evidenceId]);
    events = eventsNow();
    void events;
  }

  async function handlePluginPublish(req) {
    const payload = req.payload;
    const name = payload.name;
    const version = payload.version;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name) || UI_PLUGIN_RESERVED.includes(name)) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: [`插件名不合法或为保留名：${String(name)}`] });
      return;
    }
    if (!isValidVersion(version)) {
      reject(req.requestId, req.kind, 'manifest_invalid', { errors: ['version 不合法'] });
      return;
    }
    const events = eventsNow();
    const plan = findOldestUnusedUiPlan(events, name);
    if (!plan) {
      reject(req.requestId, req.kind, 'no_open_plan');
      return;
    }
    const intent = projectIntents(events).find((i) => i.intentId === plan.intentId);
    if (!intent) {
      reject(req.requestId, req.kind, 'intent_not_found');
      return;
    }
    if (intent.state !== 'open') {
      reject(req.requestId, req.kind, 'intent_not_open');
      return;
    }
    const candidatesUsed = projectChanges(events).filter((c) => c.intentId === intent.intentId && c.proposedSeq != null).length;
    if (candidatesUsed >= cfg.eval.maxCandidatesPerIntent) {
      reject(req.requestId, req.kind, 'candidate_limit');
      return;
    }
    if (plan.mode === 'oracle') {
      const runsThisRun = events.filter((e) => e.type === 'verification.run' && e.runId === runId).length;
      if (runsThisRun >= cfg.eval.maxVerificationsPerRun) {
        reject(req.requestId, req.kind, 'run_limit');
        return;
      }
    }
    const snap = createUiSnapshot({ workspace: ws, name, version, env: process.env });
    if (!snap.ok) {
      reject(req.requestId, req.kind, snap.reason ?? 'snapshot_failed', { errors: snap.errors ?? [] });
      return;
    }
    emit('change.proposed', {
      changeId: plan.changeId,
      verificationId: plan.verificationId,
      requestId: req.requestId,
      intentId: intent.intentId,
      kind: 'ui',
      target: { kind: 'ui', name, version },
      variable: `plugin:ui:${name}`,
      stagingPath: `.rsi/staging/plugins/ui/${name}/${version}`,
      layer: 'workspace',
      candidate: {
        manifestSha256: snap.manifestSha256,
        filesSha256: snap.filesSha256,
        snapshotSha256: snap.snapshotSha256,
        fileCount: snap.fileCount,
      },
    });
    await continueChange(plan.changeId);
  }

  async function handleRequest(req) {
    switch (req.kind) {
      case 'intent.submit':
        handleIntentSubmit(req);
        return;
      case 'verification.plan':
        handleVerificationPlan(req);
        return;
      case 'tool.publish':
        await handleToolPublish(req);
        return;
      case 'tool.rollback':
        handleToolRollbackRequest(req);
        return;
      case 'tool.retire':
        handleToolRetireRequest(req);
        return;
      case 'claim.record':
        handleClaimRecord(req);
        return;
      case 'experience.submit':
        handleExperienceSubmit(req);
        return;
      case 'experience.retire':
        handleExperienceRetire(req);
        return;
      case 'prompt.publish':
        await handlePromptPublish(req);
        return;
      case 'plugin.publish':
        await handlePluginPublish(req);
        return;
      case 'tool.invoked':
        handleToolInvoked(req);
        return;
      case 'promotion.propose':
        await handlePromotionProposeRequest(req);
        return;
      case 'mode.propose':
        handleModeProposeRequest(req);
        return;
      case 'fork.create':
      case 'fork.cancel':
      case 'fork.pause':
      case 'fork.resume':
      case 'fork.archive':
      case 'fork.reconcile':
      case 'merge.propose':
      case 'fork.merge.propose': {
        if (typeof forkControl !== 'function') {
          reject(req.requestId, req.kind, 'unsupported_kind');
          return;
        }
        const res = await forkControl(req);
        if (res && res.ok === false) reject(req.requestId, req.kind, res.reason ?? 'rejected', { errors: res.errors ?? [] });
        return;
      }
      default:
        reject(req.requestId, req.kind, 'unsupported_kind');
    }
  }

  async function processRequestFile(fileName) {
    const dir = requestsDir(ws);
    const abs = path.join(dir, fileName);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return;
    }
    const m = /^req-\d{16}-[0-9a-f]{8}\.json$/.exec(fileName);
    const quarantine = (fileSha256, extraErrors) => {
      writeFileRejected({ kind: 'invalid', reason: 'invalid_file', fileSha256, errors: extraErrors });
      moveFile(abs, path.join(dir, 'quarantine'), fileName);
    };
    if (st.isSymbolicLink() || !st.isFile()) {
      quarantine(hashQueueFile(abs));
      return;
    }
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      quarantine(hashQueueFile(abs));
      return;
    }
    let obj;
    try {
      obj = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      quarantine(sha256Tag(buf), [`JSON 解析失败：${err.message}`]);
      return;
    }
    if (!isPlainObject(obj)) {
      quarantine(sha256Tag(buf), ['顶层不是 JSON 对象']);
      return;
    }
    if (!m || typeof obj.requestId !== 'string' || fileName !== `${obj.requestId}.json`) {
      quarantine(sha256Tag(buf), ['文件名必须严格等于 <requestId>.json']);
      return;
    }
    const checked = validateRequestObject(obj);
    if (!checked.ok) {
      reject(obj.requestId, typeof obj.kind === 'string' ? obj.kind : 'invalid', checked.reason, { errors: checked.errors });
      moveFile(abs, path.join(dir, 'processed'), fileName);
      return;
    }
    const events = eventsNow();
    if (hasRequestTerminal(events, obj.requestId)) {
      moveFile(abs, path.join(dir, 'processed'), fileName);
      return;
    }
    const actionId = obj.origin?.actionId;
    if (typeof actionId === 'string' && actionId.length > 0) {
      const actionExists = events.some((e) => e.type === 'action.registered' && e.data?.actionId === actionId);
      if (!actionExists) {
        reject(obj.requestId, obj.kind, 'unknown_action');
        moveFile(abs, path.join(dir, 'processed'), fileName);
        return;
      }
    }
    if (obj.kind === 'tool.publish' || obj.kind === 'prompt.publish') {
      const ch = projectChanges(events).find((c) => c.requestId === obj.requestId && c.proposedSeq != null);
      if (ch && ch.state === 'proposed') {
        try {
          await continueChange(ch.changeId);
        } catch (err) {
          if (err?.code === 'LEDGER_WRITE_FAILED') throw err;
          reject(obj.requestId, obj.kind, 'internal_error', { errors: [err?.message ?? String(err)] });
        }
        moveFile(abs, path.join(dir, 'processed'), fileName);
        return;
      }
    }
    try {
      await handleRequest(obj);
    } catch (err) {
      if (err?.code === 'LEDGER_WRITE_FAILED') throw err;
      reject(obj.requestId, obj.kind, 'internal_error', { errors: [err?.message ?? String(err)] });
    }
    moveFile(abs, path.join(dir, 'processed'), fileName);
  }

  async function consumeRequests() {
    for (let guard = 0; guard < 1000; guard += 1) {
      const dir = requestsDir(ws);
      const names = listQueueEntries(dir);
      if (names.length === 0) break;
      const entries = [];
      for (const n of names) {
        const abs = path.join(dir, n);
        let key = '';
        let rid = n;
        try {
          const obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
          if (isPlainObject(obj)) {
            key = typeof obj.createdAt === 'string' ? obj.createdAt : '';
            rid = typeof obj.requestId === 'string' ? obj.requestId : n;
          }
        } catch {
          /* 无法解析：用文件名排序 */
        }
        entries.push({ name: n, key, rid });
      }
      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.rid < b.rid ? -1 : a.rid > b.rid ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      let acted = false;
      for (const ent of entries) {
        if (!fs.existsSync(path.join(dir, ent.name))) continue;
        await processRequestFile(ent.name);
        acted = true;
      }
      if (!acted) break;
    }
  }

  // ---------------- 人类命令 ----------------

  function validateHumanFileForStop(abs, fileName) {
    const m = /^cmd-\d{16}-[0-9a-f]{8}\.json$/.exec(fileName);
    if (!m) return null;
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      const obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (!isPlainObject(obj)) return null;
      if (obj.commandId !== fileName.slice(0, -5)) return null;
      if (!validateHumanObject(obj).ok) return null;
      return obj;
    } catch {
      return null;
    }
  }

  function hasPendingStop() {
    for (const name of listQueueEntries(humanDir(ws))) {
      const obj = validateHumanFileForStop(path.join(humanDir(ws), name), name);
      if (obj && obj.kind === 'stop') return true;
    }
    return false;
  }

  function humanEffectApplied(events, kind, commandId, payload) {
    if (kind === 'stop') return events.some((e) => e.type === 'human.command' && e.data?.commandId === commandId);
    if (kind.startsWith('mode.') || kind === 'promotion.propose') {
      return events.some(
        (e) =>
          (e.type === 'mode.switched' || e.type === 'mode.retired' || e.type === 'mode.registered' || e.type === 'mode.proposed' || e.type === 'promotion.proposed') &&
          e.data?.commandId === commandId,
      );
    }
    if (kind === 'tool.rollback') return events.some((e) => e.type === 'tool.rollback' && e.data?.commandId === commandId);
    if (kind === 'tool.retire') return events.some((e) => e.type === 'tool.lifecycle' && e.data?.commandId === commandId);
    if (kind === 'veto') {
      const target = payload.target ?? {};
      const vetoEvent = events.find((e) => e.type === 'human.veto' && e.data?.commandId === commandId);
      if (!vetoEvent) return false;
      if (target.type === 'change') {
        const ch = projectChanges(events).find((c) => c.changeId === target.id);
        if (!ch) return true;
        if (ch.kind === 'prompt') {
          const latest = latestPromptApplied(events, ch.changeId);
          const active = Boolean(latest && (latest.data?.action === 'apply' || latest.data?.action === 'reapply'));
          if (!active) return true;
          return events.some((e) => e.type === 'prompt.applied' && e.data?.action === 'rollback' && e.data?.changeId === ch.changeId && e.data?.commandId === commandId);
        }
        return !(ch.state === 'proposed' && ch.proposedSeq != null);
      }
      if (target.type === 'intent') {
        const it = projectIntents(events).find((i) => i.intentId === target.id);
        if (!it) return true;
        return it.state !== 'open';
      }
      if (target.type === 'tool') {
        const t = projectTools(events)[target.name];
        if (!t) return true;
        const entries = activeBindingEntries(t).filter((e) => !target.version || e.version === target.version);
        return entries.length === 0;
      }
    }
    return false;
  }

  async function applyVetoEffect(vetoData, commandId) {
    const target = vetoData.target ?? {};
    if (target.type === 'merge') {
      const events = eventsNow();
      const prop = events.find((e) => e.type === 'merge.proposed' && e.data?.mergeId === target.id);
      if (!prop) return;
      if (events.some((e) => (e.type === 'merge.adopted' || e.type === 'merge.rejected') && e.data?.mergeId === target.id)) return;
      emit(
        'merge.rejected',
        {
          mergeId: target.id,
          forkId: prop.data.forkId ?? null,
          reason: vetoData.reason ?? 'human_veto',
          evidenceRefs: Array.isArray(prop.data.evidenceRefs) ? prop.data.evidenceRefs : [],
          decidedBy: 'human',
          commandId,
        },
        { actor: { kind: 'kernel', id: 'main' } },
      );
      // C8：人类 veto 使 merge 拒绝后，按默认策略归档子分支（与 kernel 拒绝一致）。
      try {
        const forkId = prop.data.forkId ?? null;
        const rec = forkId ? eventsNow().find((e) => e.type === 'fork.created' && e.data?.forkId === forkId) : null;
        if (rec && mainCfg?.fork?.merge?.archiveOnReject !== false) {
          const appendFork = (type, data, opts = {}) =>
            rawEmit(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'fork' }, sessionId: opts.sessionId ?? sessionId, runId: opts.runId ?? runId, fsync: true });
          await archiveFork(
            {
              workspace: ws,
              config: mainCfg ?? {},
              ledger,
              append: appendFork,
              actor: { kind: 'kernel', id: 'fork' },
              sessionId,
              runId,
              env: process.env,
              requestedBy: { kind: 'human', id: 'human', channel: 'file' },
            },
            forkId,
            { reason: 'merge_vetoed', mergeId: target.id },
          );
        }
      } catch {
        /* 归档失败不改变 merge.rejected 已入账 */
      }
      return;
    }
    if (target.type === 'fork') {
      // fork veto 的实际停止由内核/协调器在 fork 边界处理（fork.cancelled/archive）。
      return;
    }
    if (target.type === 'mode') {
      const state = modeStateNow();
      if (state.activeModes.includes(target.name)) {
        emit(
          'mode.switched',
          {
            modes: state.rawModes.filter((m) => m !== target.name).sort(),
            trigger: 'human',
            reason: 'mode_vetoed',
            commandId,
            createdAt: new Date().toISOString(),
          },
          { actor: { kind: 'kernel', id: 'main' } },
        );
      }
      return;
    }
    if (target.type === 'modeProposal') {
      const events = eventsNow();
      const proposal = events.find((e) => e.type === 'mode.proposed' && e.data?.proposalId === target.id);
      if (!proposal) return;
      if (proposal.data.action !== 'activate') return;
      const sw = [...events].reverse().find((e) => e.type === 'mode.switched' && e.data?.proposalId === target.id);
      if (!sw) return;
      const prev = Array.isArray(sw?.data?.previousModes) ? sw.data.previousModes.slice() : null;
      const state = modeStateNow();
      const restored = prev ?? state.rawModes.filter((m) => !(proposal.data.modes ?? []).includes(m));
      emit(
        'mode.switched',
        {
          modes: [...new Set(restored)].sort(),
          trigger: 'human',
          reason: 'mode_proposal_vetoed',
          vetoedProposalId: target.id,
          commandId,
          createdAt: new Date().toISOString(),
        },
        { actor: { kind: 'kernel', id: 'main' } },
      );
      return;
    }
    if (target.type === 'promotion' || target.type === 'experience' || target.type === 'verification') {
      // 仅作为晋升资格否决依据；已 adopted 的全局退休由人类全局命令/对账处理。
      return;
    }
    if (target.type === 'change') {
      const events = eventsNow();
      const ch = projectChanges(events).find((c) => c.changeId === target.id);
      if (ch && ch.kind === 'prompt') {
        if (ch.state === 'proposed' && ch.proposedSeq != null) {
          emit('change.rejected', {
            changeId: ch.changeId,
            verificationId: ch.verificationId,
            intentId: ch.intentId,
            requestId: ch.requestId,
            kind: 'prompt',
            section: ch.section ?? null,
            tool: null,
            version: null,
            reason: 'human_veto',
            evidenceIds: [],
            commandId,
          });
          checkIntentExhausted(ch.intentId, ch.changeId);
        }
        const latest = latestPromptApplied(eventsNow(), ch.changeId);
        if (latest && (latest.data?.action === 'apply' || latest.data?.action === 'reapply')) {
          rollbackPromptChange(ch.changeId, { reason: 'human_veto', commandId });
        }
        return;
      }
      if (ch && ch.state === 'proposed' && ch.proposedSeq != null) {
        emit('change.rejected', {
          changeId: ch.changeId,
          verificationId: ch.verificationId,
          intentId: ch.intentId,
          requestId: ch.requestId,
          tool: ch.tool,
          version: ch.version,
          reason: 'human_veto',
          evidenceIds: [],
        });
        checkIntentExhausted(ch.intentId, ch.changeId);
      }
      return;
    }
    if (target.type === 'intent') {
      const events = eventsNow();
      const it = projectIntents(events).find((i) => i.intentId === target.id);
      if (it && it.state === 'open') {
        emit('intent.state', { intentId: it.intentId, from: 'open', to: 'cancelled', reason: 'human_veto', refs: [commandId] });
      }
      return;
    }
    if (target.type === 'tool') {
      const events = eventsNow();
      const tools = projectTools(events);
      const t = tools[target.name];
      if (!t) return;
      const entries = activeBindingEntries(t).filter((e) => !target.version || e.version === target.version);
      for (const ent of entries) {
        const active = ent.version;
        const v = t.versions[active];
        if (ent.previousStable && !t.versions[ent.previousStable]?.quarantined) {
          emit('tool.rollback', {
            tool: target.name,
            fromVersion: active,
            toVersion: ent.previousStable,
            reason: 'human_veto',
            layer: 'workspace',
            modes: v.modes ?? [],
            modeBinding: v.modeBinding ?? ent.binding,
            commandId,
          });
          pendingMetadataForSwap({ tool: target.name, version: ent.previousStable });
        } else {
          emit('tool.lifecycle', {
            tool: target.name,
            version: active,
            from: v.phase,
            to: 'retired',
            reason: 'human_veto',
            layer: 'workspace',
            ...(v.changeId ? { changeId: v.changeId } : {}),
            ...(v.verificationId ? { verificationId: v.verificationId } : {}),
            manifestSha256: v.manifestSha256,
            filesSha256: v.filesSha256,
            modes: v.modes ?? [],
            modeBinding: v.modeBinding ?? ent.binding,
            commandId,
          });
          pendingMetadataForSwap({ tool: target.name, version: active });
        }
      }
      if (entries.length > 0) engine.pendingSwapReason = 'human_rollback';
      return;
    }
  }

  function humanRollbackCheck(events, payload) {
    const tools = projectTools(events);
    const t = tools[payload.name];
    if (!t) return { ok: false, reason: 'tool_unknown' };
    const all = activeBindingEntries(t);
    if (all.length === 0) return { ok: false, reason: 'no_active_version' };
    let binding;
    if (payload.toVersion !== undefined) {
      const tv0 = t.versions[payload.toVersion];
      if (!tv0) return { ok: false, reason: 'target_not_stable' };
      binding = tv0.modeBinding ?? '';
    } else if (payload.modeSet !== undefined) {
      binding = payload.modeSet;
    } else if (all.length === 1) {
      binding = all[0].binding;
    } else {
      return { ok: false, reason: 'ambiguous_binding' };
    }
    const ent = all.find((e) => e.binding === binding);
    if (!ent) return { ok: false, reason: 'no_active_version' };
    const active = ent.version;
    const prev = ent.previousStable;
    const target = payload.toVersion !== undefined ? payload.toVersion : prev;
    if (!target) return { ok: false, reason: 'no_target' };
    if (target === active) return { ok: false, reason: 'already_active' };
    const tv = t.versions[target];
    if (!tv || tv.phase !== 'stable' || tv.quarantined) return { ok: false, reason: 'target_not_stable' };
    if (!(target === active || target === prev)) return { ok: false, reason: 'target_not_stable' };
    return { ok: true, binding, active, target };
  }

  function humanRetireCheck(events, payload) {
    const tools = projectTools(events);
    const t = tools[payload.name];
    if (!t) return { ok: false, reason: 'no_active_version' };
    const all = activeBindingEntries(t);
    if (all.length === 0) return { ok: false, reason: 'no_active_version' };
    if (payload.version !== undefined && !all.some((e) => e.version === payload.version)) return { ok: false, reason: 'not_active' };
    if (payload.modeSet !== undefined && !all.some((e) => e.binding === payload.modeSet)) return { ok: false, reason: 'not_active' };
    return { ok: true };
  }

  function applyHumanRollback(commandId, payload) {
    const events = eventsNow();
    const tools = projectTools(events);
    const t = tools[payload.name];
    if (!t) return;
    const all = activeBindingEntries(t);
    let binding;
    if (payload.toVersion !== undefined) {
      const tv0 = t.versions[payload.toVersion];
      binding = tv0?.modeBinding ?? '';
    } else if (payload.modeSet !== undefined) binding = payload.modeSet;
    else if (all.length === 1) binding = all[0].binding;
    else return;
    const ent = all.find((e) => e.binding === binding);
    if (!ent) return;
    const active = ent.version;
    const prev = ent.previousStable;
    const target = payload.toVersion !== undefined ? payload.toVersion : prev;
    if (!target || target === active) return;
    const tv = t.versions[target];
    if (!tv || tv.phase !== 'stable' || tv.quarantined) return;
    if (!(target === active || target === prev)) return;
    const av = t.versions[active];
    emit('tool.rollback', {
      tool: payload.name,
      fromVersion: active ?? null,
      toVersion: target,
      reason: payload.reason ?? 'human_rollback',
      layer: 'workspace',
      modes: av?.modes ?? [],
      modeBinding: av?.modeBinding ?? binding,
      commandId,
    });
    engine.pendingSwapReason = 'human_rollback';
    pendingMetadataForSwap({ tool: payload.name, version: target });
  }

  function applyHumanRetire(commandId, payload) {
    const events = eventsNow();
    const tools = projectTools(events);
    const t = tools[payload.name];
    if (!t) return;
    const all = activeBindingEntries(t);
    const selected = all.filter((e) => {
      if (payload.version !== undefined && e.version !== payload.version) return false;
      if (payload.modeSet !== undefined && e.binding !== payload.modeSet) return false;
      return true;
    });
    for (const ent of selected) {
      const active = ent.version;
      const v = t.versions[active];
      emit('tool.lifecycle', {
        tool: payload.name,
        version: active,
        from: v.phase,
        to: 'retired',
        reason: payload.reason ?? 'human_retire',
        layer: 'workspace',
        ...(v.changeId ? { changeId: v.changeId } : {}),
        ...(v.verificationId ? { verificationId: v.verificationId } : {}),
        manifestSha256: v.manifestSha256,
        filesSha256: v.filesSha256,
        modes: v.modes ?? [],
        modeBinding: v.modeBinding ?? ent.binding,
        commandId,
      });
      pendingMetadataForSwap({ tool: payload.name, version: active });
    }
    if (selected.length > 0) engine.pendingSwapReason = 'lifecycle';
  }

  function promotionSourceExists(events, target) {
    if (target.kind === 'tool') {
      const t = projectTools(events)[target.name];
      return Boolean(t && t.versions && t.versions[target.version]);
    }
    if (target.kind === 'ui') {
      const state = projectPluginEvents(events, { quarantineMarkers: readUiQuarantineMarkers(ws) });
      const v = state.versions.get(`${target.name}@${target.version}`);
      return Boolean(v && v.layer !== 'global');
    }
    if (target.kind === 'experience') return events.some((e) => e.type === 'experience.recorded' && e.data?.experienceId === target.id);
    if (target.kind === 'mode') {
      const catalog = resolveModeCatalog({ events, globalLayer: globalLayerOption, fork: forkOption });
      return Boolean(catalog.byName.get(target.name));
    }
    return false;
  }

  function handleModeProposeRequest(req) {
    const res = applyModeProposal({
      eventsNow,
      emit,
      ws,
      ledgerPrefix: prefix,
      globalLayer: globalLayerOption,
      fork: forkOption,
      config: mainCfg ?? {},
      payload: req.payload,
      trigger: 'agent',
      requestId: req.requestId,
    });
    if (!res.ok) reject(req.requestId, req.kind, res.reason ?? 'mode_invalid', { errors: res.errors ?? [] });
  }

  async function handlePromotionProposeRequest(req) {
    const events = eventsNow();
    const gKind = events.find((e) => e.type === 'ledger.genesis')?.data?.kind ?? 'workspace';
    if (gKind === 'fork') {
      reject(req.requestId, req.kind, 'promotion_forbidden_in_fork', { errors: ['fork 子账本禁止晋升'] });
      return;
    }
    if (!globalLayerEnabled(mainCfg ?? {})) {
      reject(req.requestId, req.kind, 'global_disabled', { errors: ['全局层已禁用（civilization.global.enabled=false）'] });
      return;
    }
    const target = parsePromotionTarget(null, req.payload);
    if (!target || !['tool', 'ui', 'experience', 'mode'].includes(target.kind) || !promotionSourceExists(events, target)) {
      reject(req.requestId, req.kind, 'promotion_target_invalid', { errors: ['晋升目标不存在或格式不合法'] });
      return;
    }
    const res = await attemptPromotion({
      ws,
      ledger,
      emit,
      config: mainCfg ?? {},
      events: eventsNow,
      sourceTarget: target,
      reason: req.payload.reason ?? null,
      origin: { type: 'request', requestId: req.requestId },
      trigger: 'request',
      sessionId,
      runId,
      now: Date.now(),
      globalLayer: globalLayerOption,
    });
    if (res?.fork) reject(req.requestId, req.kind, 'promotion_forbidden_in_fork', { errors: ['fork 子账本禁止晋升'] });
  }

  async function applyHumanModeOrPromotion(obj, hChannel, hVerified, hasCommand) {
    const commandId = obj.commandId;
    if (obj.kind === 'promotion.propose') {
      const events = eventsNow();
      const gKind = events.find((e) => e.type === 'ledger.genesis')?.data?.kind ?? 'workspace';
      const gDisabled = !globalLayerEnabled(mainCfg ?? {});
      const target = parsePromotionTarget(null, obj.payload);
      const okTarget = Boolean(target) && ['tool', 'ui', 'experience', 'mode'].includes(target.kind) && promotionSourceExists(events, target);
      if (!hasCommand) {
        emit('human.command', {
          commandId,
          kind: obj.kind,
          payload: obj.payload,
          channel: hChannel,
          verified: hVerified,
          ...(gDisabled || gKind === 'fork' || !okTarget
            ? { result: 'rejected', reason: gDisabled ? 'global_disabled' : gKind === 'fork' ? 'promotion_forbidden_in_fork' : 'promotion_target_invalid' }
            : {}),
        }, { actor: { kind: 'human', id: 'human' } });
      }
      if (gDisabled) {
        emit('submission.rejected', { requestId: null, kind: 'human.promotion.propose', reason: 'global_disabled', commandId });
        return;
      }
      if (gKind === 'fork') {
        emit('submission.rejected', { requestId: null, kind: 'human.promotion.propose', reason: 'promotion_forbidden_in_fork', commandId });
        return;
      }
      if (!okTarget) {
        emit('submission.rejected', { requestId: null, kind: 'human.promotion.propose', reason: 'promotion_target_invalid', commandId });
        return;
      }
      await attemptPromotion({
        ws,
        ledger,
        emit,
        config: mainCfg ?? {},
        events: eventsNow,
        sourceTarget: target,
        reason: obj.payload.reason ?? null,
        origin: { type: 'human', commandId },
        trigger: 'human',
        sessionId,
        runId,
        now: Date.now(),
        globalLayer: globalLayerOption,
      });
      return;
    }
    if (obj.kind === 'mode.propose') {
      if (!hasCommand) {
        emit('human.command', { commandId, kind: obj.kind, payload: obj.payload, channel: hChannel, verified: hVerified }, { actor: { kind: 'human', id: 'human' } });
      }
      const res = applyModeProposal({
        eventsNow,
        emit,
        ws,
        ledgerPrefix: prefix,
        globalLayer: globalLayerOption,
        fork: forkOption,
        config: mainCfg ?? {},
        payload: obj.payload,
        trigger: 'human',
        commandId,
      });
      if (!res.ok) {
        emit('submission.rejected', { requestId: null, kind: 'human.mode.propose', reason: res.reason ?? 'mode_invalid', errors: res.errors ?? [], commandId });
      }
      return;
    }
    // mode.set / mode.enable / mode.disable / mode.retire / mode.register
    const pre = planModeCommand({
      events: eventsNow(),
      config: mainCfg ?? {},
      globalLayer: globalLayerOption,
      fork: forkOption,
      kind: obj.kind,
      payload: obj.payload,
    });
    if (!hasCommand) {
      emit('human.command', {
        commandId,
        kind: obj.kind,
        payload: obj.payload,
        channel: hChannel,
        verified: hVerified,
        ...(pre.ok ? {} : { result: 'rejected', reason: pre.reason }),
      }, { actor: { kind: 'human', id: 'human' } });
    }
    if (!pre.ok) {
      emit('submission.rejected', { requestId: null, kind: `human.${obj.kind}`, reason: pre.reason ?? 'mode_invalid', errors: pre.errors ?? [], commandId });
      return;
    }
    const already = eventsNow().some(
      (e) => (e.type === 'mode.switched' || e.type === 'mode.retired' || e.type === 'mode.registered') && e.data?.commandId === commandId,
    );
    if (!already) {
      applyModeCommand({
        plan: pre.plan,
        emit,
        ws,
        ledgerPrefix: prefix,
        globalLayer: globalLayerOption,
        fork: forkOption,
        config: mainCfg ?? {},
        kind: obj.kind,
        commandId,
        channel: hChannel,
        verified: hVerified,
        payload: obj.payload,
      });
    }
  }

  async function processHumanFile(fileName, { stopOnly = false, includeFollowup = false } = {}) {
    const dir = humanDir(ws);
    const abs = path.join(dir, fileName);
    const processedDir = path.join(dir, 'processed');
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      return { stop: false };
    }
    const m = /^cmd-\d{16}-[0-9a-f]{8}\.json$/.exec(fileName);
    if (st.isSymbolicLink() || !st.isFile() || !m) {
      writeFileRejected({ kind: 'invalid', reason: 'invalid_human_file', fileSha256: hashQueueFile(abs) });
      moveFile(abs, path.join(dir, 'quarantine'), fileName);
      return { stop: false };
    }
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      return { stop: false };
    }
    let obj;
    try {
      obj = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      writeFileRejected({ kind: 'invalid', reason: 'invalid_human_file', fileSha256: sha256Tag(buf), errors: [err.message] });
      moveFile(abs, path.join(dir, 'quarantine'), fileName);
      return { stop: false };
    }
    // P0-1：未知 kind / 宿主启动类保留 pending，不 quarantine（等对应里程碑/内核消费）。
    if (!isPlainObject(obj) || typeof obj.kind !== 'string' || !isKnownHumanKind(obj.kind) || !isConsumedHumanKind(obj.kind)) {
      return { stop: false, skipped: true, pending: true };
    }
    const checked = validateHumanObject(obj);
    if (!checked.ok || fileName !== `${obj.commandId}.json`) {
      writeFileRejected({ kind: 'invalid', reason: 'invalid_human_file', fileSha256: sha256Tag(buf), errors: checked.errors ?? ['文件名与 commandId 不符'] });
      moveFile(abs, path.join(dir, 'quarantine'), fileName);
      return { stop: false };
    }
    if (stopOnly && obj.kind !== 'stop') return { stop: false, skipped: true };
    // P0-1：只有交互 TTY CLI 直接入口是 cli/true；TUI 写 ui/false；文件/脚本/其他一律 file/false。
    const prov = provenanceOf(obj);
    const hChannel = prov.channel;
    const hVerified = prov.verified;
    const events = eventsNow();
    const hasVeto = events.find((e) => e.type === 'human.veto' && e.data?.commandId === obj.commandId);
    const hasCommand = events.find((e) => e.type === 'human.command' && e.data?.commandId === obj.commandId);
    if (obj.kind === 'stop') {
      if (!hasCommand) {
        emit('human.command', { commandId: obj.commandId, kind: 'stop', payload: {}, channel: hChannel, source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file'), verified: hVerified, result: 'applied' }, { actor: { kind: 'human', id: 'human' } });
      }
      moveFile(abs, processedDir, fileName);
      return { stop: true };
    }
    if (obj.kind === 'hint') {
      // steering / follow-up：内核写出 human.hint（不用 human.command）；delivery 由调用方在边界决定。
      const delivery = obj.payload.delivery ?? 'steer';
      // 常边界只消费 steer；follow-up 留在队列里，等模型本应 idle 且无待注入 steering/工具调用时才消费。
      if (delivery === 'followup' && !includeFollowup) return { stop: false, skipped: true, pending: true };
      if (!hasCommand) {
        emit(
          'human.hint',
          {
            kind: obj.payload.hintKind ?? 'directive',
            text: obj.payload.text,
            persistence: obj.payload.persistence ?? 'session',
            delivery,
            channel: hChannel,
            source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file'),
            verified: false,
            commandId: obj.commandId,
          },
          { actor: { kind: 'human', id: 'human' } },
        );
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false, hint: delivery };
    }
    if (obj.kind === 'run.pause') {
      if (!hasCommand) {
        emit(
          'human.command',
          {
            commandId: obj.commandId,
            kind: obj.kind,
            payload: obj.payload,
            channel: hChannel,
            source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file'),
            verified: hVerified,
            result: 'applied',
          },
          { actor: { kind: 'human', id: 'human' } },
        );
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false, pause: true };
    }
    if (obj.kind === 'session.close') {
      const target = obj.payload.sessionId ?? sessionId ?? null;
      if (target && sessionId && target !== sessionId) {
        if (!hasCommand) {
          emit(
            'human.command',
            {
              commandId: obj.commandId,
              kind: obj.kind,
              payload: obj.payload,
              channel: hChannel,
              source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file'),
              verified: hVerified,
              result: 'rejected',
              reason: 'session_not_active',
            },
            { actor: { kind: 'human', id: 'human' } },
          );
        }
        moveFile(abs, processedDir, fileName);
        return { stop: false };
      }
      if (!hasCommand) {
        emit(
          'human.command',
          {
            commandId: obj.commandId,
            kind: obj.kind,
            payload: obj.payload,
            channel: hChannel,
            source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file'),
            verified: hVerified,
            result: 'applied',
          },
          { actor: { kind: 'human', id: 'human' } },
        );
      }
      const alreadyClosed = eventsNow().some((e) => e.type === 'session.closed' && e.data?.sessionId === target && e.data?.commandId === obj.commandId);
      if (!alreadyClosed && target) {
        emit(
          'session.closed',
          {
            sessionId: target,
            reason: obj.payload.reason ?? 'human_close',
            channel: hChannel,
            source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file'),
            verified: hVerified,
            commandId: obj.commandId,
            closedAt: new Date().toISOString(),
          },
          { actor: { kind: 'human', id: 'human' } },
        );
      }
      moveFile(abs, processedDir, fileName);
      return { stop: true, closed: true };
    }
    if (obj.kind.startsWith('plugin.')) {
      if (typeof pluginControl !== 'function') return { stop: false, skipped: true, pending: true };
      const res = await pluginControl(obj, { channel: hChannel, verified: hVerified, source: obj.source ?? (hChannel === 'ui' ? 'ui' : 'file') });
      if (res && res.pending) return { stop: false, skipped: true, pending: true };
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    if (obj.kind === 'veto') {
      if (!hasVeto) {
        emit('human.veto', {
          commandId: obj.commandId,
          target: obj.payload.target,
          reason: obj.payload.reason,
          channel: hChannel,
          verified: hVerified,
        }, { actor: { kind: 'human', id: 'human' } });
      }
      if (!humanEffectApplied(eventsNow(), 'veto', obj.commandId, obj.payload)) {
        await applyVetoEffect(obj.payload, obj.commandId);
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    if (obj.kind === 'prompt.apply' || obj.kind === 'prompt.rollback') {
      const isApply = obj.kind === 'prompt.apply';
      const pre = isApply
        ? reapplyPromptChange(obj.payload.changeId, { reason: obj.payload.reason ?? 'human_apply', commandId: obj.commandId, dryRun: true })
        : rollbackPromptChange(obj.payload.changeId, { reason: obj.payload.reason ?? 'human_rollback', commandId: obj.commandId, dryRun: true });
      if (!hasCommand) {
        emit('human.command', {
          commandId: obj.commandId,
          kind: obj.kind,
          payload: obj.payload,
          channel: hChannel,
          verified: hVerified,
          ...(pre.ok ? {} : { result: 'rejected', reason: pre.reason }),
        }, { actor: { kind: 'human', id: 'human' } });
      }
      if (pre.ok) {
        const action = isApply ? 'reapply' : 'rollback';
        const already = eventsNow().some((e) => e.type === 'prompt.applied' && e.data?.action === action && e.data?.commandId === obj.commandId);
        if (!already) {
          if (isApply) reapplyPromptChange(obj.payload.changeId, { reason: obj.payload.reason ?? 'human_apply', commandId: obj.commandId });
          else rollbackPromptChange(obj.payload.changeId, { reason: obj.payload.reason ?? 'human_rollback', commandId: obj.commandId });
        }
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    if (obj.kind === 'memory.restore') {
      // 校验 memory.updated 事件与快照目录存在且文件哈希/字节一致。
      const events = eventsNow();
      const snap = events.find((e) => e.type === 'memory.updated' && e.data?.snapshotId === obj.payload.snapshotId);
      let pre;
      if (!snap) pre = { ok: false, reason: 'snapshot_not_found' };
      else pre = verifyMemorySnapshot(ws, obj.payload.snapshotId, snap.data?.files ?? []);
      if (!hasCommand) {
        emit('human.command', {
          commandId: obj.commandId,
          kind: obj.kind,
          payload: obj.payload,
          channel: hChannel,
          verified: hVerified,
          ...(pre.ok ? {} : { result: 'rejected', reason: pre.reason }),
        }, { actor: { kind: 'human', id: 'human' } });
      }
      if (!pre.ok) {
        emit('submission.rejected', { requestId: null, kind: 'human.memory.restore', reason: pre.reason, commandId: obj.commandId });
        moveFile(abs, processedDir, fileName);
        return { stop: false };
      }
      const applied = eventsNow().some((e) => e.type === 'memory.updated' && e.data?.reason === 'rollback' && e.data?.restoredFrom === obj.payload.snapshotId && e.data?.commandId === obj.commandId);
      if (!applied) {
        const files = snap.data?.files ?? [];
        const restored = restoreMemoryFiles(ws, obj.payload.snapshotId, files);
        if (!restored.ok) {
          emit('submission.rejected', { requestId: null, kind: 'human.memory.restore', reason: restored.reason ?? 'restore_failed', commandId: obj.commandId });
        } else {
          const syncRes = syncMemorySnapshot({
            ws,
            events: eventsNow(),
            ledgerPrefix: prefix,
            config: mainCfg ?? {},
            force: true,
            reason: 'rollback',
            restoredFrom: obj.payload.snapshotId,
          });
          const data = syncRes?.data ?? null;
          if (data) emit('memory.updated', { ...data, commandId: obj.commandId });
          else
            emit('submission.rejected', {
              requestId: null,
              kind: 'human.memory.restore',
              reason: 'snapshot_write_failed',
              ...(syncRes?.error ? { errors: [syncRes.error] } : {}),
              commandId: obj.commandId,
            });
        }
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    if (obj.kind.startsWith('mode.') || obj.kind === 'promotion.propose') {
      await applyHumanModeOrPromotion(obj, hChannel, hVerified, hasCommand);
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    if (obj.kind === 'experience.record') {
      const applied = eventsNow().some((e) => e.type === 'experience.recorded' && e.data?.origin?.commandId === obj.commandId);
      if (!hasCommand) {
        emit('human.command', { commandId: obj.commandId, kind: obj.kind, payload: obj.payload, channel: hChannel, verified: hVerified }, { actor: { kind: 'human', id: 'human' } });
      }
      if (!applied) {
        const res = recordExperienceCore({
          payload: obj.payload,
          actor: { kind: 'human', id: 'human' },
          origin: { type: 'human', commandId: obj.commandId },
          commandId: obj.commandId,
          requestKind: 'human.experience.record',
        });
        if (!res.ok) {
          emit('submission.rejected', { requestId: null, kind: 'human.experience.record', reason: res.reason, errors: res.errors ?? [], commandId: obj.commandId });
        }
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    if (obj.kind === 'experience.retire') {
      if (!hasCommand) {
        emit('human.command', { commandId: obj.commandId, kind: obj.kind, payload: obj.payload, channel: hChannel, verified: hVerified }, { actor: { kind: 'human', id: 'human' } });
      }
      const applied = eventsNow().some((e) => e.type === 'experience.retired' && e.data?.commandId === obj.commandId);
      if (!applied) {
        const res = retireExperienceCore({
          payload: obj.payload,
          actor: { kind: 'human', id: 'human' },
          commandId: obj.commandId,
        });
        if (!res.ok) {
          emit('submission.rejected', { requestId: null, kind: 'human.experience.retire', reason: res.reason, errors: res.errors ?? [], commandId: obj.commandId });
        }
      }
      moveFile(abs, processedDir, fileName);
      return { stop: false };
    }
    const check = obj.kind === 'tool.rollback' ? humanRollbackCheck(eventsNow(), obj.payload) : humanRetireCheck(eventsNow(), obj.payload);
    if (!hasCommand) {
      emit('human.command', {
        commandId: obj.commandId,
        kind: obj.kind,
        payload: obj.payload,
        channel: hChannel,
        verified: hVerified,
        ...(check.ok ? {} : { result: 'rejected', reason: check.reason }),
      }, { actor: { kind: 'human', id: 'human' } });
    }
    if (check.ok) {
      const applied = humanEffectApplied(eventsNow(), obj.kind, obj.commandId, obj.payload);
      if (!applied) {
        if (obj.kind === 'tool.rollback') applyHumanRollback(obj.commandId, obj.payload);
        else applyHumanRetire(obj.commandId, obj.payload);
      }
    }
    moveFile(abs, processedDir, fileName);
    return { stop: false };
  }

  async function consumeHuman({ stopOnly = false, includeFollowup = false } = {}) {
    const dir = humanDir(ws);
    // stop 优先于 pause：若队列里已有 stop，先处理 stop 并拒绝未执行的 run.pause。
    for (const n of listQueueEntries(dir)) {
      const obj = validateHumanFileForStop(path.join(dir, n), n);
      if (obj && obj.kind === 'stop') {
        const res = await processHumanFile(n, { stopOnly: false });
        if (res.stop) {
          await rejectPendingPauses();
          return { stop: true, ...(res.closed ? { closed: true } : {}) };
        }
      }
    }
    let sawHint = null;
    for (let guard = 0; guard < 1000; guard += 1) {
      const names = listQueueEntries(dir);
      if (names.length === 0) break;
      const entries = [];
      for (const n of names) {
        let key = '';
        let cid = n;
        try {
          const obj = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
          if (isPlainObject(obj)) {
            key = typeof obj.createdAt === 'string' ? obj.createdAt : '';
            cid = typeof obj.commandId === 'string' ? obj.commandId : n;
          }
        } catch {
          /* ignore */
        }
        entries.push({ name: n, key, cid });
      }
      entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      let acted = false;
      for (const ent of entries) {
        if (!fs.existsSync(path.join(dir, ent.name))) continue;
        const res = await processHumanFile(ent.name, { stopOnly, includeFollowup });
        if (res.skipped) continue;
        acted = true;
        if (res.hint) sawHint = res.hint;
        if (res.stop) {
          await rejectPendingPauses();
          return { stop: true, ...(res.closed ? { closed: true } : {}) };
        }
        if (res.pause) return { stop: false, pause: true };
      }
      if (!acted) break;
    }
    return { stop: false, ...(sawHint ? { hint: sawHint } : {}) };
  }

  /** stop 优先：run 已结束，队列里尚未消费的 run.pause 写 human.command{result:"rejected",reason:"run_ended"}。 */
  async function rejectPendingPauses() {
    const dir = humanDir(ws);
    const processedDir = path.join(dir, 'processed');
    for (const n of listQueueEntries(dir)) {
      const abs = path.join(dir, n);
      let obj = null;
      try {
        const st = fs.lstatSync(abs);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
      } catch {
        continue;
      }
      if (!isPlainObject(obj) || obj.kind !== 'run.pause' || !validateHumanObject(obj).ok) continue;
      const prov = provenanceOf(obj);
      const applied = eventsNow().some((e) => e.type === 'human.command' && e.data?.commandId === obj.commandId);
      if (!applied) {
        emit(
          'human.command',
          {
            commandId: obj.commandId,
            kind: obj.kind,
            payload: obj.payload,
            channel: prov.channel,
            source: obj.source ?? (prov.channel === 'ui' ? 'ui' : 'file'),
            verified: false,
            result: 'rejected',
            reason: 'run_ended',
          },
          { actor: { kind: 'human', id: 'human' } },
        );
      }
      moveFile(abs, processedDir, n);
    }
  }

  // ---------------- 生命周期规则 ----------------

  function activationSeqOf(v) {
    if (v.phase === 'stable') return v.stableSeq ?? v.trialActivatedSeq ?? -1;
    return v.trialActivatedSeq ?? -1;
  }

  function activeBindingEntries(t) {
    return Object.entries(t?.bindings ?? {})
      .filter(([, b]) => b && b.activeVersion)
      .map(([binding, b]) => ({
        binding,
        version: b.activeVersion,
        previousStable: b.previousStable,
      }));
  }

  function bindingOfActiveVersion(t, version) {
    for (const [binding, b] of Object.entries(t?.bindings ?? {})) {
      if (b && b.activeVersion === version) return { binding, previousStable: b.previousStable };
    }
    return null;
  }

  function invocationsFor(events, name, version, afterSeq) {
    return events.filter(
      (e) =>
        e.type === 'tool.invoked' &&
        e.data?.tool === name &&
        e.data?.version === version &&
        e.seq > afterSeq &&
        (e.data?.layer ?? 'workspace') !== 'global',
    );
  }

  function actionSessionOf(events, actionId) {
    const reg = events.find((e) => e.type === 'action.registered' && e.data?.actionId === actionId);
    return reg?.sessionId ?? null;
  }

  function isSuccessfulInvocation(ev) {
    return ev.data?.outcome === 'completed' && ev.data?.exitCode === 0 && ev.data?.actionVerdict !== 'violated';
  }

  // 工具自身故障（超时/非零）；世界否定（工具成功但模型预期不成立）不算工具故障。
  function isToolFaultInvocation(ev) {
    return !(ev.data?.outcome === 'completed' && ev.data?.exitCode === 0);
  }

  function penalizeActive(name, version, reason, health) {
    const events = eventsNow();
    const tools = projectTools(events);
    const t = tools[name];
    if (!t) return false;
    const be = bindingOfActiveVersion(t, version);
    if (!be) return false;
    const v = t.versions[version];
    if (!v || v.quarantined) return false;
    if (be.previousStable && !t.versions[be.previousStable]?.quarantined) {
      emit('tool.rollback', {
        tool: name,
        fromVersion: version,
        toVersion: be.previousStable,
        reason,
        ...(health ? { health } : {}),
        layer: 'workspace',
        modes: v.modes ?? [],
        modeBinding: v.modeBinding ?? be.binding,
      });
      pendingMetadataForSwap({ tool: name, version: be.previousStable });
    } else {
      emit('tool.lifecycle', {
        tool: name,
        version,
        from: v.phase,
        to: 'retired',
        reason,
        layer: 'workspace',
        ...(v.changeId ? { changeId: v.changeId } : {}),
        ...(v.verificationId ? { verificationId: v.verificationId } : {}),
        manifestSha256: v.manifestSha256 ?? null,
        filesSha256: v.filesSha256 ?? null,
        modes: v.modes ?? [],
        modeBinding: v.modeBinding ?? be.binding,
        ...(health ? { health } : {}),
      });
      pendingMetadataForSwap({ tool: name, version, changeId: v.changeId ?? undefined });
    }
    engine.pendingSwapReason = 'lifecycle';
    return true;
  }

  function quarantineActiveVersion({ name, version, phase, reason, actionId, exitCode, startupFailure, changeId, registryRevision }) {
    const events = eventsNow();
    const tools = projectTools(events);
    const v = tools[name]?.versions?.[version] ?? null;
    const qid = makeQuarantineId();
    const rev = Number.isInteger(registryRevision) ? registryRevision : engine.registry?.data?.revision ?? 0;
    const failedEvent = emit('tool.load.failed', {
      tool: name,
      version,
      phase,
      reason,
      ...(Number.isInteger(exitCode) ? { exitCode } : {}),
      ...(startupFailure ? { startupFailure: true } : {}),
      quarantined: true,
      quarantineId: qid,
      ...(actionId ? { actionId } : {}),
      ...(changeId ?? v?.changeId ? { changeId: changeId ?? v.changeId } : {}),
      registryRevision: rev,
    });
    try {
      writeQuarantineMarker(ws, name, version, {
        quarantineId: qid,
        reason,
        phase,
        failedEventId: failedEvent.id,
        actionId: actionId ?? null,
        createdAt: failedEvent.ts,
      });
    } catch {
      /* boot 会按事件补写标记 */
    }
    engine.pendingSwapReason = 'load_failed';
    pendingMetadataForSwap({ tool: name, version, changeId: changeId ?? v?.changeId ?? undefined });
    const events2 = eventsNow();
    const tools2 = projectTools(events2);
    const t2 = tools2[name];
    const be2 = t2 ? bindingOfActiveVersion(t2, version) : null;
    if (t2 && be2) {
      const v2 = t2.versions[version];
      if (be2.previousStable && !t2.versions[be2.previousStable]?.quarantined) {
        emit('tool.rollback', {
          tool: name,
          fromVersion: version,
          toVersion: be2.previousStable,
          reason: 'load_failed',
          layer: 'workspace',
          modes: v2.modes ?? [],
          modeBinding: v2.modeBinding ?? be2.binding,
        });
      } else {
        emit('tool.lifecycle', {
          tool: name,
          version,
          from: v2.phase,
          to: 'retired',
          reason: 'load_failed',
          layer: 'workspace',
          ...(v2.changeId ? { changeId: v2.changeId } : {}),
          ...(v2.verificationId ? { verificationId: v2.verificationId } : {}),
          manifestSha256: v2.manifestSha256,
          filesSha256: v2.filesSha256,
          modes: v2.modes ?? [],
          modeBinding: v2.modeBinding ?? be2.binding,
        });
      }
    }
  }

  function handleLoadFailuresFromInvocations() {
    for (let iter = 0; iter < 50; iter += 1) {
      const events = eventsNow();
      const tools = projectTools(events);
      let hit = null;
      for (const ev of events) {
        if (ev.type !== 'tool.invoked') continue;
        const d = ev.data ?? {};
        if ((d.layer ?? 'workspace') === 'global') continue;
        const t = tools[d.tool];
        if (!t || !bindingOfActiveVersion(t, d.version)) continue;
        const v = t.versions[d.version];
        if (!v || (v.phase !== 'trial' && v.phase !== 'stable') || v.quarantined) continue;
        const actSeq = activationSeqOf(v);
        const invs = invocationsFor(events, d.tool, d.version, actSeq);
        const isFirst = invs.length > 0 && invs[0].seq === ev.seq;
        let failure = null;
        if (d.outcome === 'tampered') {
          failure = { kind: 'tamper' };
        } else if (d.outcome === 'spawn_error') {
          failure = { phase: isFirst ? 'start' : 'runtime', reason: 'spawn_error' };
        } else if (d.startupFailure === true) {
          // 只有 entry 被信号终止（真实崩溃）归加载失败；普通非零/超时只记失败使用。
          failure = { phase: isFirst ? 'start' : 'runtime', reason: 'startup_failure' };
        }
        if (!failure) continue;
        hit = { ev, d, v, failure };
        break;
      }
      if (!hit) break;
      if (hit.failure.kind === 'tamper') {
        penalizeActive(hit.d.tool, hit.d.version, 'tampered', 'tampered');
        engine.pendingSwapReason = 'load_failed';
        pendingMetadataForSwap({ tool: hit.d.tool, version: hit.d.version });
      } else {
        quarantineActiveVersion({
          name: hit.d.tool,
          version: hit.d.version,
          phase: hit.failure.phase,
          reason: hit.failure.reason,
          actionId: hit.d.actionId,
          exitCode: hit.d.exitCode,
          startupFailure: hit.d.startupFailure === true,
          changeId: hit.v.changeId,
          registryRevision: hit.d.registryRevision,
        });
      }
    }
  }

  function handleConsecutiveFailures() {
    const threshold = Math.max(1, Number.isInteger(cfg.eval.quarantineAfterFailures) ? cfg.eval.quarantineAfterFailures : 3);
    for (let iter = 0; iter < 50; iter += 1) {
      const events = eventsNow();
      const tools = projectTools(events);
      let hit = null;
      for (const [name, t] of Object.entries(tools)) {
        for (const ent of activeBindingEntries(t)) {
          const v = t.versions[ent.version];
          if (!v || (v.phase !== 'trial' && v.phase !== 'stable') || v.quarantined) continue;
          const invs = invocationsFor(events, name, ent.version, activationSeqOf(v));
          let consecutive = 0;
          let lastFault = null;
          for (const inv of invs) {
            if (isToolFaultInvocation(inv)) {
              consecutive += 1;
              lastFault = inv;
            } else {
              consecutive = 0;
            }
          }
          if (consecutive >= threshold) {
            hit = { name, version: ent.version, v, lastFault };
            break;
          }
        }
        if (hit) break;
      }
      if (!hit) break;
      quarantineActiveVersion({
        name: hit.name,
        version: hit.version,
        phase: 'runtime',
        reason: 'consecutive_failures',
        actionId: hit.lastFault?.data?.actionId,
        exitCode: hit.lastFault?.data?.exitCode,
        changeId: hit.v.changeId,
        registryRevision: hit.lastFault?.data?.registryRevision ?? engine.registry?.data?.revision ?? 0,
      });
    }
  }

  function handleRepeatedErrorSignatures() {
    for (let iter = 0; iter < 50; iter += 1) {
      const events = eventsNow();
      const tools = projectTools(events);
      let penalized = false;
      for (const [name, t] of Object.entries(tools)) {
        for (const ent of activeBindingEntries(t)) {
          const v = t.versions[ent.version];
          if (!v || (v.phase !== 'trial' && v.phase !== 'stable') || v.quarantined) continue;
          const actSeq = activationSeqOf(v);
          const invs = invocationsFor(events, name, ent.version, actSeq);
          const counts = new Map();
          for (const inv of invs) {
            const sig = inv.data?.errorSig;
            if (typeof sig !== 'string' || sig.length === 0) continue;
            const sess = actionSessionOf(events, inv.data?.actionId);
            const key = `${sess ?? ''}\u0000${sig}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          for (const c of counts.values()) {
            if (c >= 2) {
              if (penalizeActive(name, ent.version, 'repeated_error_signature')) penalized = true;
              break;
            }
          }
          if (penalized) break;
        }
        if (penalized) break;
      }
      if (!penalized) break;
    }
  }

  function handleTrialRules(atRunEnd) {
    for (let iter = 0; iter < 50; iter += 1) {
      const events = eventsNow();
      const tools = projectTools(events);
      let changed = false;
      for (const [name, t] of Object.entries(tools)) {
        const activeEntries = Object.entries(t.bindings ?? {})
          .filter(([, b]) => b && b.activeVersion)
          .map(([binding, b]) => ({ binding, version: b.activeVersion, previousStable: b.previousStable }));
        for (const ent of activeEntries) {
        const version = ent.version;
        const prevStable = ent.previousStable;
        const v = t.versions[version];
        if (!v || v.phase !== 'trial' || v.quarantined) continue;
        const actSeq = activationSeqOf(v);
        const invs = invocationsFor(events, name, version, actSeq);
        let successful = 0;
        let consecutiveFaults = 0;
        for (const inv of invs) {
          if (isSuccessfulInvocation(inv)) successful += 1;
          if (isToolFaultInvocation(inv)) consecutiveFaults += 1;
          else consecutiveFaults = 0;
        }
        const plan = projectVerifications(events).find((p) => p.verificationId === v.verificationId);
        const planLimits = plan?.limits ?? null;
        const stableUses = planLimits?.trialStableUses ?? cfg.eval.trialStableUses;
        const maxTrialUses = planLimits?.maxTrialUses ?? cfg.eval.maxTrialUses;
        const maxTrialRuns = planLimits?.maxTrialRuns ?? cfg.eval.maxTrialRuns;
        // stable：oracle met、成功次数达阈值、最近没有工具自身故障（一次历史失败不再永久阻断稳定）。
        if (v.oracleMet && successful >= stableUses && consecutiveFaults === 0) {
          emit('tool.lifecycle', {
            tool: name,
            version,
            from: 'trial',
            to: 'stable',
            reason: 'trial_criteria_met',
            layer: 'workspace',
            ...(v.changeId ? { changeId: v.changeId } : {}),
            ...(v.verificationId ? { verificationId: v.verificationId } : {}),
            manifestSha256: v.manifestSha256,
            filesSha256: v.filesSha256,
            modes: v.modes ?? [],
            modeBinding: v.modeBinding ?? '',
            trialUses: successful,
          });
          engine.pendingSwapReason = 'lifecycle';
          pendingMetadataForSwap({ tool: name, version, changeId: v.changeId ?? undefined });
          changed = true;
          break;
        }
        const total = invs.length;
        let expire = total >= maxTrialUses;
        if (!expire && atRunEnd) {
          // 按“trial 存活期间发生的 run 数”计，零调用的 run 也计入（M9）。
          const runIds = new Set();
          if (v.trialActivatedRunId) runIds.add(v.trialActivatedRunId);
          for (const e of events) {
            if (e.type === 'run.started' && typeof e.runId === 'string' && e.seq > (actSeq ?? -1)) runIds.add(e.runId);
          }
          if (runIds.size >= maxTrialRuns) expire = true;
        }
        if (expire) {
          if (prevStable && !t.versions[prevStable]?.quarantined) {
            emit('tool.rollback', {
              tool: name,
              fromVersion: version,
              toVersion: prevStable,
              reason: 'trial_expired',
              layer: 'workspace',
              modes: v.modes ?? [],
              modeBinding: v.modeBinding ?? ent.binding,
            });
            pendingMetadataForSwap({ tool: name, version: prevStable });
          } else {
            emit('tool.lifecycle', {
              tool: name,
              version,
              from: 'trial',
              to: 'retired',
              reason: 'trial_expired',
              layer: 'workspace',
              ...(v.changeId ? { changeId: v.changeId } : {}),
              ...(v.verificationId ? { verificationId: v.verificationId } : {}),
              manifestSha256: v.manifestSha256,
              filesSha256: v.filesSha256,
              modes: v.modes ?? [],
              modeBinding: v.modeBinding ?? '',
            });
            pendingMetadataForSwap({ tool: name, version, changeId: v.changeId ?? undefined });
          }
          engine.pendingSwapReason = 'lifecycle';
          changed = true;
          break;
        }
        }
      }
      if (!changed) break;
    }
  }

  function healActiveIntegrity() {
    for (let iter = 0; iter < 50; iter += 1) {
      const events = eventsNow();
      const tools = projectTools(events);
      let hit = null;
      for (const [name, t] of Object.entries(tools)) {
        for (const b of Object.values(t.bindings ?? {})) {
          if (!b || !b.activeVersion) continue;
          const version = b.activeVersion;
          const v = t.versions[version];
          if (!v || (v.phase !== 'trial' && v.phase !== 'stable') || v.quarantined) continue;
          const vd = verifyVersionDir({
            ws,
            name,
            version,
            checkDependencies: true,
            expected: { manifestSha256: v.manifestSha256 ?? null, filesSha256: v.filesSha256 ?? null },
          });
          if (vd.ok) continue;
          const phaseMap = { missing: 'build', manifest: 'manifest', integrity: 'integrity', dependency: 'dependency' };
          hit = { name, version, phase: phaseMap[vd.reason] ?? 'build', reason: (vd.errors && vd.errors[0]) || vd.reason || 'build_failed', v };
          break;
        }
        if (hit) break;
      }
      if (!hit) break;
      quarantineActiveVersion({
        name: hit.name,
        version: hit.version,
        phase: hit.phase,
        reason: hit.reason,
        changeId: hit.v.changeId,
        registryRevision: engine.registry?.data?.revision ?? 0,
      });
    }
  }

  function applyLifecycleRules({ atRunEnd = false } = {}) {
    handleLoadFailuresFromInvocations();
    handleRepeatedErrorSignatures();
    handleConsecutiveFailures();
    handleTrialRules(atRunEnd);
  }

  // ---------------- 文件证据请求 ----------------

  function captureFileEvidence(actionId) {
    const dir = evidenceRequestsDir(ws);
    const file = path.join(dir, `${actionId}.json`);
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      return;
    }
    const result = { errors: [], actionId };
    engine.pendingEvidence.set(actionId, result);
    if (st.isSymbolicLink() || !st.isFile()) {
      result.errors.push('evidence request 不是普通文件');
      return;
    }
    let obj;
    try {
      obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      result.errors.push(`evidence request 不是合法 JSON：${err.message}`);
      return;
    }
    if (!isPlainObject(obj) || obj.schema !== 'rsi.evidence-request/1' || obj.actionId !== actionId || !Array.isArray(obj.files)) {
      result.errors.push('evidence request schema 不合法或 actionId 不符');
      return;
    }
    const allowedTop = ['schema', 'actionId', 'files'];
    for (const k of Object.keys(obj)) if (!allowedTop.includes(k)) result.errors.push(`evidence request 含未知字段：${k}`);
    const maxFiles = cfg.eval.maxFileEvidence;
    const maxBytes = cfg.eval.maxFileEvidenceBytes;
    if (obj.files.length > maxFiles) result.errors.push(`files 数量 ${obj.files.length} 超过 maxFileEvidence=${maxFiles}`);
    const realWs = (() => {
      try {
        return fs.realpathSync(ws);
      } catch {
        return ws;
      }
    })();
    for (let i = 0; i < obj.files.length && i < maxFiles; i += 1) {
      const item = obj.files[i];
      if (!isPlainObject(item)) {
        result.errors.push(`files[${i}] 必须是对象`);
        continue;
      }
      const extraKeys = Object.keys(item).filter((k) => k !== 'path' && k !== 'label');
      if (extraKeys.length > 0) {
        result.errors.push(`files[${i}] 含未知字段：${extraKeys.join(',')}`);
        continue;
      }
      if (typeof item.path !== 'string' || item.path.length === 0) {
        result.errors.push(`files[${i}].path 必须是非空字符串`);
        continue;
      }
      if (item.label !== undefined && (typeof item.label !== 'string' || item.label.length > 200)) {
        result.errors.push(`files[${i}].label 必须是不超过 200 字符的字符串`);
        continue;
      }
      const rel = item.path.replace(/\\/g, '/');
      if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..') || rel.split('/').includes('.')) {
        result.errors.push(`files[${i}].path 必须是工作区内相对路径且不含 ..：${item.path}`);
        continue;
      }
      const parts = rel.split('/').filter((p) => p.length > 0);
      let cur = ws;
      let bad = false;
      for (const part of parts) {
        cur = path.join(cur, part);
        let cst;
        try {
          cst = fs.lstatSync(cur);
        } catch {
          result.errors.push(`文件不存在：${item.path}`);
          bad = true;
          break;
        }
        if (cst.isSymbolicLink()) {
          result.errors.push(`不允许符号链接：${item.path}`);
          bad = true;
          break;
        }
      }
      if (bad) continue;
      let fst;
      try {
        fst = fs.lstatSync(cur);
      } catch {
        result.errors.push(`文件不存在：${item.path}`);
        continue;
      }
      if (!fst.isFile()) {
        result.errors.push(`不是普通文件：${item.path}`);
        continue;
      }
      const real = (() => {
        try {
          return fs.realpathSync(cur);
        } catch {
          return cur;
        }
      })();
      const relReal = path.relative(realWs, real);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        result.errors.push(`文件解析后越出工作区：${item.path}`);
        continue;
      }
      if (fst.size > maxBytes) {
        result.errors.push(`文件超过 maxFileEvidenceBytes：${item.path}`);
        continue;
      }
      let buf;
      try {
        buf = fs.readFileSync(cur);
      } catch (err) {
        result.errors.push(`文件读取失败：${item.path}（${err.message}）`);
        continue;
      }
      if (buf.length > maxBytes) {
        result.errors.push(`文件超过 maxFileEvidenceBytes：${item.path}`);
        continue;
      }
      let hex;
      try {
        hex = writeBlobFsync(ws, buf).hex;
      } catch (err) {
        result.errors.push(`blob 写入失败：${item.path}（${err.message}）`);
        continue;
      }
      const events = eventsNow();
      const evidenceId = allocEvidenceId(events);
      emit('evidence.recorded', {
        evidenceId,
        actionId,
        kind: 'file',
        ...(item.label !== undefined ? { label: item.label } : {}),
        sha256: `sha256:${hex}`,
        bytes: buf.length,
        sourcePath: rel,
      });
    }
  }

  function finishFileEvidence(actionId) {
    const result = engine.pendingEvidence.get(actionId);
    if (!result) return;
    engine.pendingEvidence.delete(actionId);
    if (result.errors.length > 0) {
      emit('submission.rejected', {
        requestId: null,
        kind: 'evidence-request',
        actionId,
        reason: 'invalid_entries',
        errors: result.errors,
      });
    }
    try {
      moveFile(path.join(evidenceRequestsDir(ws), `${actionId}.json`), path.join(evidenceRequestsDir(ws), 'processed'), `${actionId}.json`);
    } catch {
      /* 文件可能不存在（无请求） */
    }
  }

  // ---------------- 启动 / 边界 / 续跑 ----------------

  async function resumeIncompleteChanges() {
    const events = eventsNow();
    for (const ch of projectChanges(events)) {
      if (ch.proposedSeq == null) continue;
      if (ch.state === 'proposed') await continueChange(ch.changeId);
      else if (ch.state === 'adopted') finishAdoption(ch.changeId);
      else if (ch.state === 'rejected') checkIntentExhausted(ch.intentId, ch.changeId);
    }
  }

  function pgidFilesIn(dir) {
    try {
      return fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .map((n) => path.join(dir, n));
    } catch {
      return [];
    }
  }

  // C4：POSIX 工具子进程在新进程组里跑；动作结束/取消后由内核按登记表组杀整组并清理登记。
  async function cleanupActionToolProcesses(actionId) {
    if (process.platform === 'win32') return;
    const dir = path.join(dataDir, 'tmp', 'tool-pgids');
    for (const file of pgidFilesIn(dir)) {
      if (!path.basename(file).startsWith(`${actionId}-`)) continue;
      try {
        const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Number.isInteger(obj.pgid) && obj.pgid > 1) await killGroup(bashPath, String(obj.pgid), 300);
      } catch {
        /* 进程组可能已退出 */
      }
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
  }

  async function cleanupAllToolProcesses() {
    if (process.platform === 'win32') return;
    const dir = path.join(dataDir, 'tmp', 'tool-pgids');
    for (const file of pgidFilesIn(dir)) {
      try {
        const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Number.isInteger(obj.pgid) && obj.pgid > 1) await killGroup(bashPath, String(obj.pgid), 200);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(file);
      } catch {
        /* ignore */
      }
    }
    const verifyRoot = path.join(dataDir, 'tmp', 'verify');
    let ids = [];
    try {
      ids = fs.readdirSync(verifyRoot);
    } catch {
      ids = [];
    }
    for (const id of ids) {
      for (const file of pgidFilesIn(path.join(verifyRoot, id, 'tool-pgids'))) {
        try {
          const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (Number.isInteger(obj.pgid) && obj.pgid > 1) await killGroup(bashPath, String(obj.pgid), 200);
        } catch {
          /* ignore */
        }
        try {
          fs.unlinkSync(file);
        } catch {
          /* ignore */
        }
      }
    }
  }

  engine.boot = async function boot() {
    fs.mkdirSync(requestsDir(ws), { recursive: true });
    fs.mkdirSync(humanDir(ws), { recursive: true });
    fs.mkdirSync(evidenceRequestsDir(ws), { recursive: true });
    const events0 = eventsNow();
    ensureShimsAll(events0);
    await cleanupAllToolProcesses();
    cleanupResolveAndVerify();
    cleanUnreferencedSnapshots(events0);
    syncQuarantineMarkers();
    // M2：人类 stop/veto 先于崩溃续跑（change/verify）消费；stop 直接让本次 run 取消。
    const humanRes = await consumeHuman();
    if (humanRes.stop) {
      ensureShimsAll(eventsNow());
      return { stop: true, ...(humanRes.closed ? { closed: true } : {}) };
    }
    if (humanRes.pause) {
      ensureShimsAll(eventsNow());
      return { stop: false, pause: true };
    }
    await resumeIncompleteChanges();
    healActiveIntegrity();
    syncQuarantineMarkers();
    maybeSwapRegistry({ reason: 'boot_rebuild', atBoot: true });
    engine.pendingSwapReason = null;
    ensureShimsAll(eventsNow());
    return { stop: false };
  };

  engine.boundary = async function boundary({ atRunEnd = false } = {}) {
    const humanRes = await consumeHuman();
    if (humanRes.stop) return { stop: true, ...(humanRes.closed ? { closed: true } : {}) };
    if (humanRes.pause) return { stop: false, pause: true };
    await consumeRequests();
    // M2：oracle 等耗时验证结束后再收一次人类命令（尤其 stop），立即取消本次 run。
    const lateHuman = await consumeHuman();
    if (lateHuman.stop) return { stop: true, ...(lateHuman.closed ? { closed: true } : {}) };
    if (lateHuman.pause) return { stop: false, pause: true };
    healActiveIntegrity();
    applyLifecycleRules({ atRunEnd });
    healActiveIntegrity();
    if (engine.pendingSwapReason) {
      maybeSwapRegistry({ reason: engine.pendingSwapReason });
      engine.pendingSwapReason = null;
    } else if (engine.registry?.dirty) {
      retryDirtyRegistry();
    }
    ensureShimsAll(eventsNow());
    return { stop: false };
  };

  engine.stopOnlyBoundary = async function stopOnlyBoundary() {
    return await consumeHuman({ stopOnly: true });
  };

  engine.cancelBoundary = async function cancelBoundary() {
    healActiveIntegrity();
    applyLifecycleRules({ atRunEnd: true });
    healActiveIntegrity();
    if (engine.pendingSwapReason) {
      maybeSwapRegistry({ reason: engine.pendingSwapReason });
      engine.pendingSwapReason = null;
    } else if (engine.registry?.dirty) {
      retryDirtyRegistry();
    }
    ensureShimsAll(eventsNow());
  };

  engine.cleanupActionToolProcesses = cleanupActionToolProcesses;

  engine.writeResolve = function writeResolve({ actionId, sessionId: sid, runId: rid }) {
    const events = eventsNow();
    const activeModes = activeModesNow(events);
    const resolved = resolveToolCandidates({
      workspaceEvents: events,
      globalLayer: globalLayerOption,
      activeModes,
      ws,
      fork: forkOption,
    });
    const data = engine.registry?.data ?? null;
    const tools = {};
    for (const [name, t] of Object.entries(resolved.tools)) {
      tools[name] = {
        version: t.version,
        state: t.state,
        layer: t.layer,
        modes: Array.isArray(t.modes) ? t.modes : [],
        modeBinding: t.modeBinding ?? t.binding ?? '',
        manifestSha256: t.manifestSha256,
        filesSha256: t.filesSha256,
        snapshotSha256: t.snapshotSha256 ?? null,
        entry: t.entry ?? null,
        runtime: t.runtime ?? null,
        timeoutMs: t.timeoutMs ?? null,
        versionDir: t.versionDir ?? null,
        registryRevision: data?.revision ?? 0,
      };
    }
    const conflicts = {};
    for (const c of resolved.conflicts) {
      conflicts[c.name] = { code: c.code ?? 'TOOL_NAME_CONFLICT', exitCode: c.exitCode ?? 65, candidates: c.candidates };
    }
    const resolve = {
      schema: RESOLVE_SCHEMA,
      actionId,
      sessionId: sid,
      runId: rid,
      nodePath,
      bashPath,
      apiKeyEnv: mainCfg?.model?.apiKeyEnv ?? null,
      activeModes,
      globalHead: globalLayerOption?.head
        ? { ledgerId: globalLayerOption.head.ledgerId, seq: globalLayerOption.head.seq, hash: globalLayerOption.head.hash }
        : null,
      tools,
      conflicts,
      unavailable: resolved.unavailable,
      registryRevision: data?.revision ?? 0,
      registrySha256: data?.sha256 ?? null,
    };
    atomicWriteFile(path.join(dataDir, 'tmp', 'resolve', `${actionId}.json`), `${canonicalize(resolve)}\n`);
  };

  engine.hasPendingStop = hasPendingStop;
  engine.consumeHumanNow = async (opts = {}) => await consumeHuman(opts);
  engine.pendingRequests = () => listPendingRequests(ws);
  engine.captureFileEvidence = captureFileEvidence;
  engine.finishFileEvidence = finishFileEvidence;
  engine.eventsNow = eventsNow;
  engine.projectTools = () => projectTools(eventsNow());
  engine.lastRegistryRevision = () => lastRegistryRevision(eventsNow());
  engine.ensureShims = () => ensureShimsAll(eventsNow());
  // 测试/诊断钩子（非对外契约）：用于驱动内部边界逻辑与 in-flight 注册表测试。
  engine.testHooks = {
    maybeSwapRegistry,
    continueChange,
    consumeRequests,
    consumeHuman,
    applyLifecycleRules,
    healActiveIntegrity,
    quarantineActiveVersion,
  };

  return engine;
}

export { REQUEST_SCHEMA, HUMAN_SCHEMA, REQUEST_ID_RE, COMMAND_ID_RE, ALLOWED_REQUEST_KINDS };
