// M1d 模式控制：mode.propose / 人类 mode 命令的校验与效果事件（内核主循环边界调用）。
// 契约：docs/m1cd-contract.md §8.3、§8.4。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Tag } from './ledger.mjs';
import {
  resolveModeState,
  resolveModeCatalog,
  validateModeDefinition,
  validateModeName,
  checkExtendsResolvable,
  vetoedModeNames,
  vetoedModeProposalNames,
  modeDefinitionSha,
} from './modes.mjs';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nowIso() {
  return new Date().toISOString();
}

function newModeId(prefix) {
  return `mod-${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

function newProposalId(prefix) {
  return `mpr-${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

/** 校验一条模式提案证据：act-/ev-/ver-/evt-（human hint/veto）或事件 id。 */
export function validModeEvidence(events, ws, id) {
  if (typeof id !== 'string' || id.length === 0) return false;
  if (id.startsWith('act-')) return events.some((e) => e.type === 'action.registered' && e.data?.actionId === id);
  if (id.startsWith('ev-')) {
    const ev = events.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === id);
    if (!ev) return false;
    // 校验 blob 存在且哈希匹配（普通文件）
    try {
      const sha = String(ev.data?.sha256 ?? '').replace(/^sha256:/, '');
      if (!sha) return false;
      const file = path.join(path.resolve(ws), '.rsi', 'blobs', sha.slice(0, 2), `${sha}.bin`);
      if (!fs.existsSync(file)) return false;
      const buf = fs.readFileSync(file);
      return sha256Tag(buf) === `sha256:${sha}`;
    } catch {
      return false;
    }
  }
  if (id.startsWith('ver-')) return events.some((e) => (e.type === 'verification.plan' || e.type === 'verification.verdict') && e.data?.verificationId === id);
  const ev = events.find((e) => e.id === id);
  if (ev && (ev.type === 'human.hint' || ev.type === 'human.veto') && ev.actor?.kind === 'human') return true;
  if (id.startsWith('evt-')) return Boolean(ev);
  return false;
}

function definitionFromPayload(payload) {
  if (isPlainObject(payload.definition)) return payload.definition;
  if (typeof payload.name === 'string') {
    return {
      name: payload.name,
      description: typeof payload.description === 'string' ? payload.description : '',
      extends: Array.isArray(payload.extends) ? payload.extends : [],
      tags: Array.isArray(payload.tags) ? payload.tags : [],
    };
  }
  return null;
}

function existingWorkspaceDef(state, name) {
  const def = state.catalog.byName.get(name);
  if (def && def.layer === 'workspace') return def;
  return null;
}

function activeModesFor(events, config, globalLayer, fork) {
  return resolveModeState(events, config, { globalLayer, fork });
}

/**
 * 校验并应用 mode.propose（请求/人类提案）。返回 {ok, reason, errors, proposalId, effect?}。
 */
export function applyModeProposal({ eventsNow, emit, ws, ledgerPrefix, globalLayer = null, fork = null, config = {}, payload, trigger = 'agent', requestId = null, commandId = null }) {
  const events = eventsNow();
  const state = resolveModeState(events, config, { globalLayer, fork });
  const action = payload.action;
  const modes = Array.isArray(payload.modes) ? payload.modes.filter((x) => typeof x === 'string') : [];
  const evidenceIds = Array.isArray(payload.evidenceIds) ? payload.evidenceIds.filter((x) => typeof x === 'string') : [];
  const requireEvidence = trigger === 'agent' && ['create', 'extend', 'activate'].includes(action);
  if (requireEvidence) {
    if (evidenceIds.length === 0) return { ok: false, reason: 'mode_evidence_invalid', errors: ['agent 的 create/extend/activate 需要至少一条有效证据'] };
    for (const id of evidenceIds) {
      if (!validModeEvidence(events, ws, id)) return { ok: false, reason: 'mode_evidence_invalid', errors: [`证据无效：${id}`] };
    }
  } else {
    for (const id of evidenceIds) {
      if (!validModeEvidence(events, ws, id) && trigger === 'human' && !requireEvidence) {
        // 人类提供的证据若无效则拒绝（人类可空）
        return { ok: false, reason: 'mode_evidence_invalid', errors: [`证据无效：${id}`] };
      }
    }
  }
  const vetoed = vetoedModeNames(events);
  const blockedNames = vetoedModeProposalNames(events);
  let definition = null;
  let modeId = null;
  let newName = null;
  if (action === 'create') {
    definition = definitionFromPayload(payload);
    const vr = validateModeDefinition(definition);
    if (!vr.ok) return { ok: false, reason: 'mode_definition_invalid', errors: vr.errors };
    definition = vr.definition;
    newName = definition.name;
    if (existingWorkspaceDef(state, newName)) return { ok: false, reason: 'mode_exists', errors: [`工作区已存在模式定义：${newName}`] };
    if (trigger === 'agent' && (vetoed.has(newName) || blockedNames.has(newName))) return { ok: false, reason: 'mode_vetoed', errors: [`模式名被人类 veto：${newName}`] };
    const ext = checkExtendsResolvable({ events, globalLayer, fork, name: newName, definition });
    if (!ext.ok) return { ok: false, reason: 'mode_extends_invalid', errors: ext.errors };
  } else if (action === 'extend') {
    definition = definitionFromPayload(payload);
    if (!definition || typeof definition.name !== 'string') return { ok: false, reason: 'mode_definition_invalid', errors: ['extend 需要 definition.name'] };
    const cur = existingWorkspaceDef(state, definition.name);
    if (!cur) return { ok: false, reason: 'mode_not_found', errors: [`工作区层没有可扩展的定义：${definition.name}`] };
    const merged = {
      name: cur.name,
      description: definition.description !== undefined && definition.description !== '' ? definition.description : cur.description,
      extends: Array.isArray(definition.extends) ? definition.extends : cur.extends,
      tags: Array.isArray(definition.tags) ? definition.tags : cur.tags,
    };
    const vr = validateModeDefinition(merged);
    if (!vr.ok) return { ok: false, reason: 'mode_definition_invalid', errors: vr.errors };
    definition = vr.definition;
    newName = definition.name;
    if (trigger === 'agent' && (vetoed.has(newName) || blockedNames.has(newName))) return { ok: false, reason: 'mode_vetoed', errors: [`模式名被人类 veto：${newName}`] };
    modeId = cur.modeId;
    const ext = checkExtendsResolvable({ events, globalLayer, fork, name: newName, definition });
    if (!ext.ok) return { ok: false, reason: 'mode_extends_invalid', errors: ext.errors };
  } else if (action === 'activate') {
    if (modes.length === 0) return { ok: false, reason: 'mode_unknown', errors: ['activate 需要 --modes'] };
    for (const m of modes) {
      const def = state.catalog.byName.get(m);
      if (!def) return { ok: false, reason: 'mode_unknown', errors: [`模式未定义或已退休：${m}`] };
      if (vetoed.has(m) && trigger === 'agent') return { ok: false, reason: 'mode_vetoed', errors: [`模式被人类 veto：${m}`] };
    }
  } else if (action === 'deactivate') {
    if (modes.length === 0) return { ok: false, reason: 'mode_not_active', errors: ['deactivate 需要 --modes'] };
    for (const m of modes) {
      if (!state.activeModes.includes(m)) return { ok: false, reason: 'mode_not_active', errors: [`模式未启用：${m}`] };
    }
  } else if (action === 'retire') {
    const name = payload.definition?.name ?? modes[0] ?? payload.name ?? null;
    if (typeof name !== 'string') return { ok: false, reason: 'mode_not_found', errors: ['retire 需要模式名'] };
    const cur = existingWorkspaceDef(state, name);
    if (!cur) return { ok: false, reason: 'mode_not_found', errors: [`工作区层没有可退休的定义：${name}`] };
    if (payload.modeId && cur.modeId && payload.modeId !== cur.modeId) return { ok: false, reason: 'mode_not_found', errors: ['modeId 不匹配当前定义'] };
    newName = name;
    modeId = cur.modeId;
    if (trigger === 'agent' && blockedNames.has(name)) return { ok: false, reason: 'mode_vetoed', errors: [`模式名被人类 veto：${name}`] };
  } else {
    return { ok: false, reason: 'mode_action_invalid', errors: [`未知 action：${action}`] };
  }

  const proposalId = newProposalId(ledgerPrefix);
  const actor = trigger === 'human' ? { kind: 'human', id: 'human' } : { kind: 'agent', id: 'main' };
  const createdAt = nowIso();
  emit(
    'mode.proposed',
    {
      proposalId,
      action,
      modes: modes.slice().sort(),
      definition,
      modeId: modeId ?? null,
      evidenceIds,
      reason: payload.reason ?? null,
      ...(requestId ? { requestId } : {}),
      ...(commandId ? { commandId } : {}),
      createdAt,
    },
    { actor },
  );
  const kernel = { actor: { kind: 'kernel', id: 'main' } };
  if (action === 'create' || action === 'extend') {
    const id = newModeId(ledgerPrefix);
    emit(
      'mode.registered',
      {
        modeId: id,
        name: definition.name,
        description: definition.description ?? '',
        layer: 'workspace',
        extends: [...(definition.extends ?? [])],
        tags: [...(definition.tags ?? [])],
        definitionSha256: modeDefinitionSha(definition),
        proposalId,
        evidenceIds,
        createdAt,
      },
      kernel,
    );
    return { ok: true, proposalId, action, modeId: id, modeRegistered: true };
  }
  if (action === 'activate') {
    const raw = [...new Set([...state.rawModes, ...modes])].sort();
    emit(
      'mode.switched',
      {
        modes: raw,
        trigger: trigger === 'human' ? 'human' : 'agent',
        proposalId,
        evidenceIds,
        reason: payload.reason ?? null,
        previousModes: state.rawModes.slice(),
        createdAt,
      },
      kernel,
    );
    return { ok: true, proposalId, action, switched: true };
  }
  if (action === 'deactivate') {
    // mode.switched.modes 是原始名字集合；必须从 rawModes 移除，不能把 extends 闭包回写为 raw。
    const raw = state.rawModes.filter((m) => !modes.includes(m)).sort();
    emit(
      'mode.switched',
      {
        modes: raw,
        trigger: trigger === 'human' ? 'human' : 'agent',
        proposalId,
        evidenceIds,
        reason: payload.reason ?? null,
        previousModes: state.rawModes.slice(),
        createdAt,
      },
      kernel,
    );
    return { ok: true, proposalId, action, switched: true };
  }
  if (action === 'retire') {
    emit(
      'mode.retired',
      { modeId: modeId ?? null, name: newName, layer: 'workspace', reason: payload.reason ?? 'retired', proposalId, createdAt },
      kernel,
    );
    if (state.activeModes.includes(newName)) {
      emit(
        'mode.switched',
        {
          modes: state.rawModes.filter((m) => m !== newName).sort(),
          trigger: trigger === 'human' ? 'human' : 'agent',
          proposalId,
          reason: 'mode_retired',
          previousModes: state.rawModes.slice(),
          createdAt,
        },
        kernel,
      );
    }
    return { ok: true, proposalId, action, retired: true };
  }
  return { ok: false, reason: 'mode_action_invalid' };
}

function validateSetNames(state, modes) {
  for (const m of modes) {
    const def = state.catalog.byName.get(m);
    const undef = state.undefinedModes.includes(m);
    if (!def && !undef) return { ok: false, reason: 'mode_unknown', errors: [`模式未定义或已退休：${m}`] };
  }
  return { ok: true };
}

/** 人类 mode 命令的预校验（不写事件）。 */
export function planModeCommand({ events, config = {}, globalLayer = null, fork = null, kind, payload }) {
  const state = resolveModeState(events, config, { globalLayer, fork });
  const vetoed = vetoedModeNames(events);
  if (kind === 'mode.set') {
    const modes = [...new Set(payload.modes)].sort();
    const names = validateSetNames(state, modes);
    if (!names.ok) return names;
    const clears = modes.filter((m) => vetoed.has(m));
    return { ok: true, plan: { type: 'switch', modes, clearsVeto: clears, reason: 'human_set' } };
  }
  if (kind === 'mode.enable') {
    const modes = [...new Set(payload.modes)].sort();
    const names = validateSetNames(state, modes);
    if (!names.ok) return names;
    const merged = [...new Set([...state.rawModes, ...modes])].sort();
    const clears = modes.filter((m) => vetoed.has(m));
    return { ok: true, plan: { type: 'switch', modes: merged, clearsVeto: clears, reason: 'human_enable' } };
  }
  if (kind === 'mode.disable') {
    for (const m of payload.modes) {
      if (!state.activeModes.includes(m)) return { ok: false, reason: 'mode_not_active', errors: [`模式未启用：${m}`] };
    }
    // 从 rawModes 移除；纯靠 extends 继承生效的父模式不在 raw 中，disable 它不会回写闭包。
    const remaining = state.rawModes.filter((m) => !payload.modes.includes(m)).sort();
    return { ok: true, plan: { type: 'switch', modes: remaining, clearsVeto: [], reason: 'human_disable' } };
  }
  if (kind === 'mode.retire') {
    const cur = existingWorkspaceDef(state, payload.name);
    if (!cur) return { ok: false, reason: 'mode_not_found', errors: [`工作区层没有可退休的定义：${payload.name}`] };
    return {
      ok: true,
      plan: {
        type: 'retire',
        name: payload.name,
        modeId: cur.modeId,
        removeFromActive: state.activeModes.includes(payload.name),
        activeModes: state.rawModes.slice(),
      },
    };
  }
  if (kind === 'mode.register') {
    if (existingWorkspaceDef(state, payload.name)) return { ok: false, reason: 'mode_exists', errors: [`工作区已存在模式定义：${payload.name}`] };
    const definition = {
      name: payload.name,
      description: typeof payload.description === 'string' ? payload.description : '',
      extends: Array.isArray(payload.extends) ? payload.extends : [],
      tags: Array.isArray(payload.tags) ? payload.tags : [],
    };
    const vr = validateModeDefinition(definition);
    if (!vr.ok) return { ok: false, reason: 'mode_definition_invalid', errors: vr.errors };
    const ext = checkExtendsResolvable({ events, globalLayer, fork, name: definition.name, definition: vr.definition });
    if (!ext.ok) return { ok: false, reason: 'mode_extends_invalid', errors: ext.errors };
    return { ok: true, plan: { type: 'register', definition: vr.definition } };
  }
  return { ok: false, reason: 'mode_action_invalid', errors: [`不支持的 mode 命令：${kind}`] };
}

/** 应用人类 mode 命令（human.command 之后调用）。返回 {ok, reason}。 */
export function applyModeCommand({ plan, emit, ws, ledgerPrefix, globalLayer = null, fork = null, config = {}, kind, commandId, channel, verified, payload }) {
  const events = [];
  const createdAt = nowIso();
  const kernel = { actor: { kind: 'kernel', id: 'main' } };
  if (plan.type === 'switch') {
    emit(
      'mode.switched',
      {
        modes: plan.modes,
        trigger: 'human',
        commandId,
        reason: plan.reason,
        ...(plan.clearsVeto && plan.clearsVeto.length ? { clearsVeto: plan.clearsVeto } : {}),
        createdAt,
      },
      kernel,
    );
    return { ok: true };
  }
  if (plan.type === 'retire') {
    emit(
      'mode.retired',
      { modeId: plan.modeId, name: plan.name, layer: 'workspace', reason: payload.reason ?? 'human_retire', commandId, createdAt },
      kernel,
    );
    if (plan.removeFromActive) {
      emit(
        'mode.switched',
        { modes: plan.activeModes.filter((m) => m !== plan.name).sort(), trigger: 'human', commandId, reason: 'mode_retired', createdAt },
        kernel,
      );
    }
    return { ok: true };
  }
  if (plan.type === 'register') {
    const id = newModeId(ledgerPrefix);
    emit(
      'mode.registered',
      {
        modeId: id,
        name: plan.definition.name,
        description: plan.definition.description ?? '',
        layer: 'workspace',
        extends: [...(plan.definition.extends ?? [])],
        tags: [...(plan.definition.tags ?? [])],
        definitionSha256: modeDefinitionSha(plan.definition),
        evidenceIds: [],
        commandId,
        createdAt,
      },
      kernel,
    );
    return { ok: true };
  }
  void events; void ws; void globalLayer; void fork; void config; void kind; void channel; void verified;
  return { ok: false, reason: 'mode_action_invalid' };
}

export { newModeId as makeModeId, newProposalId as makeModeProposalId };
