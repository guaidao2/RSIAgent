// 人类命令队列共享 schema（M1b 起统一，P0-1）。
// 顶层并集：schema/commandId/kind/createdAt/origin/channel/source/confirmed/payload；
// kind 取各里程碑并集，payload 逐 kind 封闭校验；未知 kind/宿主启动类保留 pending，不 quarantine。
export const HUMAN_SCHEMA = 'rsi.human/1';
export const COMMAND_ID_RE = /^cmd-\d{16}-[0-9a-f]{8}$/;

export const HUMAN_TOP_KEYS = ['schema', 'commandId', 'kind', 'createdAt', 'origin', 'channel', 'source', 'confirmed', 'payload'];

/** 本内核（M1b）实际消费的 kind。 */
export const HUMAN_CONSUMED_KINDS = Object.freeze([
  'veto',
  'stop',
  'tool.rollback',
  'tool.retire',
  'hint',
  'run.pause',
  'session.close',
  'experience.record',
  'experience.retire',
  'prompt.apply',
  'prompt.rollback',
  'memory.restore',
  'mode.set',
  'mode.enable',
  'mode.disable',
  'mode.retire',
  'mode.register',
  'mode.propose',
  'promotion.propose',
]);

/** 其它里程碑/宿主启动类 kind：保留 pending，当前内核不消费。 */
export const HUMAN_HOST_KINDS = Object.freeze([
  'run.resume',
  'session.new',
  'fork.create',
  'fork.cancel',
  'fork.pause',
  'fork.resume',
  'fork.archive',
  'fork.merge.propose',
  'merge.propose',
]);

const PLUGIN_CONSUMED = new Set(['plugin.enable', 'plugin.disable', 'plugin.rollback', 'plugin.retire']);

const CONSUMED_SET = new Set(HUMAN_CONSUMED_KINDS);
const HOST_SET = new Set(HUMAN_HOST_KINDS);

export function isPluginHumanKind(kind) {
  return typeof kind === 'string' && /^plugin\.[a-z][a-z0-9.-]*$/.test(kind);
}

export function isKnownHumanKind(kind) {
  return CONSUMED_SET.has(kind) || HOST_SET.has(kind) || isPluginHumanKind(kind);
}

export function isConsumedHumanKind(kind) {
  return CONSUMED_SET.has(kind) || PLUGIN_CONSUMED.has(kind);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function closedKeys(obj, allowed, label, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${label} 含未知字段：${k}`);
  }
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

function strArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** experience.submit / experience.record 共用的封闭 payload 校验。 */
export function validateExperiencePayload(payload) {
  const errors = [];
  if (!isPlainObject(payload)) return { ok: false, errors: ['payload 必须是对象'] };
  closedKeys(
    payload,
    [
      'title',
      'text',
      'kind',
      'tags',
      'evidenceIds',
      'claimIds',
      'changeId',
      'intentId',
      'verificationIds',
      'modes',
      'supersedes',
      'inject',
      'tool',
      'toolVersion',
      'layer',
      'scope',
      'evidenceScope',
      'origin',
    ],
    'payload',
    errors,
  );
  if (!isNonEmptyString(payload.title) || payload.title.length > 500) errors.push('payload.title 必须是 1..500 字符字符串');
  if (!isNonEmptyString(payload.text) || payload.text.length > 10000) errors.push('payload.text 必须是 1..10000 字符字符串');
  if (!['recipe', 'pitfall'].includes(payload.kind)) errors.push('payload.kind 必须是 recipe|pitfall');
  if (payload.tags !== undefined) {
    if (!strArray(payload.tags) || payload.tags.length > 32 || payload.tags.some((t) => t.length === 0 || t.length > 64)) {
      errors.push('payload.tags 必须是最多 32 个 1..64 字符字符串');
    }
  }
  if (
    !Array.isArray(payload.evidenceIds) ||
    payload.evidenceIds.some((x) => typeof x !== 'string' && !(x !== null && typeof x === 'object' && !Array.isArray(x)))
  ) {
    errors.push('payload.evidenceIds 必须是 evidenceId 字符串或结构化 Ref 数组');
  }
  for (const f of ['claimIds', 'verificationIds', 'modes', 'supersedes']) {
    if (payload[f] !== undefined && !strArray(payload[f])) errors.push(`payload.${f} 必须是字符串数组`);
  }
  for (const f of ['changeId', 'intentId', 'tool', 'toolVersion', 'layer', 'scope', 'evidenceScope']) {
    if (payload[f] !== undefined && typeof payload[f] !== 'string') errors.push(`payload.${f} 必须是字符串`);
  }
  if (payload.inject !== undefined && !['normal', 'index-only'].includes(payload.inject)) errors.push('payload.inject 必须是 normal|index-only');
  if (payload.origin !== undefined && !isPlainObject(payload.origin)) errors.push('payload.origin 必须是对象');
  return { ok: errors.length === 0, errors };
}

export function validateExperienceRetirePayload(payload) {
  const errors = [];
  closedKeys(payload, ['experienceId', 'reason', 'supersededBy'], 'payload', errors);
  if (!isNonEmptyString(payload.experienceId)) errors.push('payload.experienceId 必须是非空字符串');
  if (!['wrong', 'superseded', 'regression', 'stale'].includes(payload.reason)) errors.push('payload.reason 必须是 wrong|superseded|regression|stale');
  if (payload.supersededBy !== undefined && !isNonEmptyString(payload.supersededBy)) errors.push('payload.supersededBy 必须是非空字符串');
  return { ok: errors.length === 0, errors };
}

function validateVetoPayload(p, errors) {
  closedKeys(p, ['target', 'reason'], 'veto payload', errors);
  if (!isPlainObject(p.target)) {
    errors.push('payload.target 必须是对象');
  } else {
    closedKeys(p.target, ['type', 'id', 'name', 'version'], 'payload.target', errors);
    if (!['change', 'tool', 'intent', 'promotion', 'experience', 'mode', 'modeProposal', 'verification', 'fork', 'merge'].includes(p.target.type)) {
      errors.push('payload.target.type 必须是 change|tool|intent|promotion|experience|mode|modeProposal|verification|fork|merge');
    }
    for (const f of ['id', 'name', 'version']) {
      if (p.target[f] !== undefined && !isNonEmptyString(p.target[f])) errors.push(`payload.target.${f} 必须是非空字符串`);
    }
    if (['change', 'intent', 'promotion', 'experience', 'modeProposal', 'verification', 'fork', 'merge'].includes(p.target.type) && !isNonEmptyString(p.target.id)) {
      errors.push('payload.target 需要 id');
    }
    if ((p.target.type === 'tool' || p.target.type === 'mode') && !isNonEmptyString(p.target.name)) errors.push('payload.target 需要 name');
  }
  if (!isNonEmptyString(p.reason) || p.reason.length > 1000) errors.push('veto payload.reason 必须是 1..1000 字符字符串');
}

function validateToolPayload(kind, p, errors) {
  if (kind === 'tool.rollback') closedKeys(p, ['name', 'toVersion', 'reason', 'modeSet'], 'tool.rollback payload', errors);
  else closedKeys(p, ['name', 'version', 'reason', 'modeSet'], 'tool.retire payload', errors);
  if (!isNonEmptyString(p.name)) errors.push('payload.name 必须是非空字符串');
  for (const f of ['toVersion', 'version', 'reason']) {
    if (p[f] !== undefined && (!isNonEmptyString(p[f]) || p[f].length > 500)) errors.push(`payload.${f} 必须是不超过 500 字符的非空字符串`);
  }
  if (p.modeSet !== undefined && typeof p.modeSet !== 'string' && p.modeSet !== '') errors.push('payload.modeSet 必须是字符串');
}

function validatePromptPayload(kind, p, errors) {
  closedKeys(p, ['changeId', 'reason'], `${kind} payload`, errors);
  if (!isNonEmptyString(p.changeId)) errors.push('payload.changeId 必须是非空字符串');
  if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 500)) errors.push('payload.reason 必须是不超过 500 字符的字符串');
}

/** mode.propose / 人类 mode 命令 / promotion.propose 共用的封闭 payload 校验（M1d/M1c）。 */
export function validateModePayload(kind, p, errors) {
  if (kind === 'mode.set') {
    closedKeys(p, ['modes', 'reason'], 'mode.set payload', errors);
    if (!strArray(p.modes)) errors.push('payload.modes 必须是字符串数组');
    if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 500)) errors.push('payload.reason 必须是不超过 500 字符的字符串');
    return;
  }
  if (kind === 'mode.enable' || kind === 'mode.disable') {
    closedKeys(p, ['modes'], `${kind} payload`, errors);
    if (!strArray(p.modes) || p.modes.length === 0) errors.push('payload.modes 必须是非空字符串数组');
    return;
  }
  if (kind === 'mode.retire') {
    closedKeys(p, ['name', 'reason'], 'mode.retire payload', errors);
    if (!isNonEmptyString(p.name)) errors.push('payload.name 必须是非空字符串');
    if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 500)) errors.push('payload.reason 必须不超过 500 字符');
    return;
  }
  if (kind === 'mode.register') {
    closedKeys(p, ['name', 'description', 'extends', 'tags', 'modeId', 'reason'], 'mode.register payload', errors);
    if (!isNonEmptyString(p.name)) errors.push('payload.name 必须是非空字符串');
    if (p.description !== undefined && typeof p.description !== 'string') errors.push('payload.description 必须是字符串');
    for (const f of ['extends', 'tags']) if (p[f] !== undefined && !strArray(p[f])) errors.push(`payload.${f} 必须是字符串数组`);
    return;
  }
  if (kind === 'mode.propose') {
    closedKeys(p, ['action', 'modes', 'definition', 'modeId', 'evidenceIds', 'reason'], 'mode.propose payload', errors);
    if (!['activate', 'deactivate', 'create', 'extend', 'retire'].includes(p.action)) errors.push('payload.action 必须是 activate|deactivate|create|extend|retire');
    if (p.modes !== undefined && !strArray(p.modes)) errors.push('payload.modes 必须是字符串数组');
    if (p.definition !== undefined && p.definition !== null && !isPlainObject(p.definition)) errors.push('payload.definition 必须是对象或 null');
    if (p.evidenceIds !== undefined && !strArray(p.evidenceIds)) errors.push('payload.evidenceIds 必须是字符串数组');
    if (p.modeId !== undefined && p.modeId !== null && typeof p.modeId !== 'string') errors.push('payload.modeId 必须是字符串或 null');
    if (p.reason !== undefined && p.reason !== null && typeof p.reason !== 'string') errors.push('payload.reason 必须是字符串或 null');
    return;
  }
  if (kind === 'promotion.propose') {
    closedKeys(p, ['kind', 'id', 'name', 'version', 'reason'], 'promotion.propose payload', errors);
    if (!['tool', 'ui', 'experience', 'mode'].includes(p.kind)) errors.push('payload.kind 必须是 tool|ui|experience|mode');
    for (const f of ['id', 'name', 'version', 'reason']) if (p[f] !== undefined && p[f] !== null && typeof p[f] !== 'string') errors.push(`payload.${f} 必须是字符串`);
  }
}

/**
 * 校验人类命令对象。返回 {ok, errors, kind, supported}。
 * 未知 kind 返回 ok:false 且 unsupported:true（调用方应保留而不是 quarantine）。
 */
export function validateHumanObject(obj) {
  const errors = [];
  if (!isPlainObject(obj)) return { ok: false, errors: ['人类命令必须是 JSON 对象'], kind: null, supported: false };
  const kind = typeof obj.kind === 'string' ? obj.kind : null;
  if (!kind || !isKnownHumanKind(kind)) {
    return { ok: false, errors: [`kind 不支持：${JSON.stringify(kind)}`], kind, unsupported: true, supported: false };
  }
  closedKeys(obj, HUMAN_TOP_KEYS, '人类命令', errors);
  if (obj.schema !== HUMAN_SCHEMA) errors.push(`schema 必须是 ${HUMAN_SCHEMA}`);
  if (typeof obj.commandId !== 'string' || !COMMAND_ID_RE.test(obj.commandId)) errors.push('commandId 不合法');
  if (typeof obj.createdAt !== 'string' || Number.isNaN(Date.parse(obj.createdAt))) errors.push('createdAt 必须可解析为 ISO 时间');
  // origin：兼容旧字符串与 M1e 审计对象 {kind, runId?, sessionId?, actionId?, version?, pid?}。
  if (obj.origin !== undefined) {
    if (isPlainObject(obj.origin)) {
      closedKeys(obj.origin, ['kind', 'runId', 'sessionId', 'actionId', 'version', 'pid'], 'origin', errors);
      if (!['cli', 'file', 'ui', 'inbox'].includes(obj.origin.kind)) errors.push('origin.kind 必须是 cli|file|ui|inbox');
      for (const f of ['runId', 'sessionId', 'actionId', 'version']) {
        if (obj.origin[f] !== undefined && typeof obj.origin[f] !== 'string') errors.push(`origin.${f} 必须是字符串`);
      }
      if (obj.origin.pid !== undefined && (!Number.isInteger(obj.origin.pid) || obj.origin.pid < 1)) errors.push('origin.pid 必须是正整数');
    } else if (!['cli', 'file', 'ui', 'inbox'].includes(obj.origin)) {
      errors.push('origin 必须是对象或 cli|file|ui|inbox');
    }
  }
  if (obj.channel !== undefined && !['cli', 'ui', 'file', 'inbox'].includes(obj.channel)) errors.push('channel 必须是 cli|ui|file|inbox');
  if (obj.source !== undefined && typeof obj.source !== 'string') errors.push('source 必须是字符串');
  if (obj.confirmed !== undefined && typeof obj.confirmed !== 'boolean') errors.push('confirmed 必须是布尔值');
  if (!isPlainObject(obj.payload)) {
    errors.push('payload 必须是对象');
    return { ok: false, errors, kind, supported: isConsumedHumanKind(kind) };
  }
  const p = obj.payload;
  if (isConsumedHumanKind(kind)) {
    if (kind === 'stop') closedKeys(p, [], 'stop payload', errors);
    else if (kind === 'hint') {
      closedKeys(p, ['text', 'hintKind', 'persistence', 'delivery'], 'hint payload', errors);
      if (!isNonEmptyString(p.text) || p.text.length > 20000) errors.push('payload.text 必须是 1..20000 字符字符串');
      if (p.hintKind !== undefined && !['directive', 'constraint', 'correction', 'info'].includes(p.hintKind)) {
        errors.push('payload.hintKind 必须是 directive|constraint|correction|info');
      }
      if (p.persistence !== undefined && !['session', 'workspace'].includes(p.persistence)) errors.push('payload.persistence 必须是 session|workspace');
      if (p.delivery !== undefined && !['steer', 'followup'].includes(p.delivery)) errors.push('payload.delivery 必须是 steer|followup');
    } else if (kind === 'run.pause') {
      closedKeys(p, [], 'run.pause payload', errors);
    } else if (kind === 'session.close') {
      closedKeys(p, ['sessionId', 'reason'], 'session.close payload', errors);
      if (p.sessionId !== undefined && !isNonEmptyString(p.sessionId)) errors.push('payload.sessionId 必须是非空字符串');
      if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 500)) errors.push('payload.reason 必须是不超过 500 字符的字符串');
    } else if (PLUGIN_CONSUMED.has(kind)) {
      closedKeys(p, ['kind', 'name', 'version', 'toVersion', 'reason'], `${kind} payload`, errors);
      if (p.kind !== 'ui') errors.push('payload.kind 必须是 ui');
      if (!isNonEmptyString(p.name) || !/^[a-z][a-z0-9-]*$/.test(p.name)) errors.push('payload.name 必须匹配 ^[a-z][a-z0-9-]*$');
      for (const f of ['version', 'toVersion']) if (p[f] !== undefined && !isNonEmptyString(p[f])) errors.push(`payload.${f} 必须是非空字符串`);
      if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 500)) errors.push('payload.reason 必须是不超过 500 字符的字符串');
    }
    else if (kind === 'veto') validateVetoPayload(p, errors);
    else if (kind === 'tool.rollback' || kind === 'tool.retire') validateToolPayload(kind, p, errors);
    else if (kind === 'experience.record') {
      const r = validateExperiencePayload(p);
      if (!r.ok) errors.push(...r.errors);
    } else if (kind === 'experience.retire') {
      const r = validateExperienceRetirePayload(p);
      if (!r.ok) errors.push(...r.errors);
    } else if (kind === 'prompt.apply' || kind === 'prompt.rollback') validatePromptPayload(kind, p, errors);
    else if (kind === 'memory.restore') {
      closedKeys(p, ['snapshotId'], 'memory.restore payload', errors);
      if (!isNonEmptyString(p.snapshotId)) errors.push('payload.snapshotId 必须是非空字符串');
    }
    else if (kind.startsWith('mode.') || kind === 'promotion.propose') validateModePayload(kind, p, errors);
  }
  // 宿主启动类（session.new/run.resume）：boot/host 消费前要求封闭 payload。
  if (kind === 'session.new') {
    closedKeys(p, ['goal'], 'session.new payload', errors);
    if (!isNonEmptyString(p.goal) || p.goal.length > 20000) errors.push('payload.goal 必须是 1..20000 字符字符串');
  } else if (kind === 'run.resume') {
    closedKeys(p, ['sessionId', 'hint', 'budget'], 'run.resume payload', errors);
    if (p.sessionId !== undefined && !isNonEmptyString(p.sessionId)) errors.push('payload.sessionId 必须是非空字符串');
    if (p.hint !== undefined) {
      if (!isPlainObject(p.hint)) errors.push('payload.hint 必须是对象');
      else {
        closedKeys(p.hint, ['text', 'hintKind', 'persistence', 'delivery'], 'run.resume.hint', errors);
        if (!isNonEmptyString(p.hint.text)) errors.push('payload.hint.text 必须是非空字符串');
      }
    }
    if (p.budget !== undefined) {
      if (!isPlainObject(p.budget)) errors.push('payload.budget 必须是对象');
      else {
        closedKeys(p.budget, ['mode', 'maxTurns', 'maxActions', 'wallClockMs', 'maxTokens'], 'run.resume.budget', errors);
        if (p.budget.mode !== undefined && !['limited', 'unlimited', 'infinite'].includes(String(p.budget.mode).toLowerCase())) {
          errors.push('payload.budget.mode 必须是 limited|unlimited|infinite');
        }
        for (const f of ['maxTurns', 'maxActions']) {
          if (p.budget[f] !== undefined && (!Number.isInteger(p.budget[f]) || p.budget[f] < 1)) errors.push(`payload.budget.${f} 必须是正整数`);
        }
        if (p.budget.wallClockMs !== undefined && (!Number.isInteger(p.budget.wallClockMs) || p.budget.wallClockMs < 1)) errors.push('payload.budget.wallClockMs 必须是正整数');
        if (p.budget.maxTokens !== undefined && p.budget.maxTokens !== null && (!Number.isInteger(p.budget.maxTokens) || p.budget.maxTokens < 1)) errors.push('payload.budget.maxTokens 必须是正整数或 null');
      }
    }
  }
  // fork / merge 人类命令（M1f）
  if (kind === 'fork.create') {
    closedKeys(p, ['mission', 'modes', 'mode', 'candidates', 'workspacePolicy', 'budget', 'budgetMode', 'timeoutMs', 'supervisor', 'purpose', 'baseline', 'experiment', 'baselineForkId', 'start', 'noStart', 'reason'], 'fork.create payload', errors);
    if (!isNonEmptyString(p.mission) || p.mission.length > 20000) errors.push('payload.mission 必须是 1..20000 字符字符串');
    if (p.workspacePolicy !== undefined && !['copy', 'new'].includes(p.workspacePolicy)) errors.push('payload.workspacePolicy 必须是 copy|new');
    if (p.candidates !== undefined && !strArray(p.candidates)) errors.push('payload.candidates 必须是字符串数组');
    if (p.modes !== undefined && !strArray(p.modes)) errors.push('payload.modes 必须是字符串数组');
    if (p.budget !== undefined && !isPlainObject(p.budget)) errors.push('payload.budget 必须是对象');
    if (p.timeoutMs !== undefined && (!Number.isInteger(p.timeoutMs) || p.timeoutMs <= 0)) errors.push('payload.timeoutMs 必须是正整数');
    if (p.supervisor !== undefined && !['parent', 'human', 'both'].includes(p.supervisor)) errors.push('payload.supervisor 必须是 parent|human|both');
  } else if (['fork.cancel', 'fork.pause', 'fork.archive'].includes(kind)) {
    closedKeys(p, ['forkId', 'reason'], `${kind} payload`, errors);
    if (!isNonEmptyString(p.forkId)) errors.push('payload.forkId 必须是非空字符串');
    if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 1000)) errors.push('payload.reason 必须是不超过 1000 字符的字符串');
  } else if (kind === 'fork.resume') {
    closedKeys(p, ['forkId', 'reason', 'budget'], 'fork.resume payload', errors);
    if (!isNonEmptyString(p.forkId)) errors.push('payload.forkId 必须是非空字符串');
    if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 1000)) errors.push('payload.reason 必须是不超过 1000 字符的字符串');
    if (p.budget !== undefined) {
      if (!isPlainObject(p.budget)) errors.push('payload.budget 必须是对象');
      else {
        closedKeys(p.budget, ['mode', 'maxTurns', 'maxActions', 'wallClockMs', 'maxTokens'], 'fork.resume.budget', errors);
        if (p.budget.mode !== undefined && !['limited', 'unlimited', 'infinite'].includes(String(p.budget.mode).toLowerCase())) errors.push('payload.budget.mode 必须是 limited|unlimited');
        for (const f of ['maxTurns', 'maxActions', 'wallClockMs']) {
          if (p.budget[f] !== undefined && (!Number.isInteger(p.budget[f]) || p.budget[f] < 1)) errors.push(`payload.budget.${f} 必须是正整数`);
        }
      }
    }
  } else if (kind === 'merge.propose' || kind === 'fork.merge.propose') {
    closedKeys(p, ['forkId', 'target', 'refs', 'supersede', 'reason', 'baselineForkId', 'comparison'], `${kind} payload`, errors);
    if (!isNonEmptyString(p.forkId)) errors.push('payload.forkId 必须是非空字符串');
    if (!isNonEmptyString(p.target) || !/^(tool|experience|mode):.+/.test(p.target)) errors.push('payload.target 必须是 <tool|experience|mode>:<id>');
    for (const f of ['refs', 'supersede']) if (p[f] !== undefined && !strArray(p[f])) errors.push(`payload.${f} 必须是字符串数组`);
    if (p.reason !== undefined && (typeof p.reason !== 'string' || p.reason.length > 1000)) errors.push('payload.reason 必须是不超过 1000 字符的字符串');
    if (p.comparison !== undefined && p.comparison !== null && !isPlainObject(p.comparison)) errors.push('payload.comparison 必须是对象或 null');
  }
  // 其它宿主/fork 类：payload 结构留给对应里程碑，当前只要求是对象。
  return { ok: errors.length === 0, errors, kind, supported: isConsumedHumanKind(kind) };
}

/**
 * M1b 口径（lead M3）：所有 .rsi/human/*.json 文件一律 file/false，忽略文件内自称 cli/true；
 * TUI 写的文件项目标 channel/ui → ui/false；直接交互 TTY CLI 的 cli/true 只留给未来
 * “持锁控制事务直接写事件”的路径（M1e），M1b 不产生。
 */
export function humanProvenance() {
  return { origin: 'file', channel: 'file', source: 'file', confirmed: false };
}

export function provenanceOf(obj) {
  if (obj?.channel === 'ui' || obj?.origin === 'ui' || obj?.source === 'ui' || obj?.origin?.kind === 'ui') return { channel: 'ui', verified: false };
  return { channel: 'file', verified: false };
}

export { validateTriggerShape };
