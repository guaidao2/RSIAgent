// M1f：fork 合并/采纳（merge propose → 父正常 change/verify/adopt 或 experience.recorded/mode.registered → merge.*）。
// 契约：docs/fork-contract.md §5。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Tag, inspectLedger } from './ledger.mjs';
import { projectTools, projectChanges, projectVerifications, validateManifest, versionDir, stagingDir } from './tools.mjs';
import { projectClaims, validateRefShape } from './claims.mjs';
import { projectExperienceState } from './civilization.mjs';
import { resolveModeCatalog, modeDefinitionSha } from './modes.mjs';
import { createM1aEngine, submitRequest } from './requests.mjs';
import { ledgerUsageTokens } from './retry.mjs';
import { normalizeM1aConfig } from './m1a-config.mjs';
import { loadGlobalLayer } from './layers.mjs';
import { loadConfigLayers, CONFIG_LOAD_META } from './config.mjs';
import { resolveBash } from './bash.mjs';
import {
  getForkRecord,
  forkRootFor,
  childWorkspaceOf,
  refOfEvent,
  forkRefOf,
  loadForkChildContext,
  readJsonFileOrNull,
  archiveFork,
  newLocalId,
  projectForks,
} from './fork.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function randomHex(n = 4) {
  return crypto.randomBytes(n).toString('hex');
}

function truncate(text, max = 1000) {
  const s = typeof text === 'string' ? text : '';
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

function parseTarget(target) {
  if (typeof target !== 'string') return null;
  const idx = target.indexOf(':');
  if (idx <= 0) return null;
  const kind = target.slice(0, idx);
  const id = target.slice(idx + 1);
  if (!['tool', 'experience', 'mode'].includes(kind) || !id) return null;
  return { kind, id };
}

function copyDirTree(srcDir, dstDir) {
  const walk = (rel) => {
    const src = rel ? path.join(srcDir, ...rel.split('/')) : srcDir;
    const dst = rel ? path.join(dstDir, ...rel.split('/')) : dstDir;
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true });
      for (const ent of fs.readdirSync(src).sort()) walk(rel ? `${rel}/${ent}` : ent);
      return;
    }
    if (!st.isFile()) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  };
  walk('');
}

function childEvidenceRef(childEvents, refInfo, raw) {
  if (typeof raw === 'string') {
    const ev = childEvents.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === raw);
    if (!ev) return null;
    return forkRefOf(ev, refInfo, typeof ev.data?.sha256 === 'string' ? { contentSha256: ev.data.sha256 } : {});
  }
  if (isPlainObject(raw) && validateRefShape(raw).ok) return raw;
  return null;
}

function buildCompletionRejectReason(ctx) {
  void ctx;
  return 'merge_rejected';
}

function forkMetricsFor(workspace, config, events, forkId) {
  const rec = getForkRecord(events, forkId);
  if (!rec || !rec.created) return null;
  const forkDir = path.join(forkRootFor(workspace, config), forkId);
  const childWs = childWorkspaceOf(forkDir, rec.createdData);
  const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
  const evs = ci.events ?? [];
  let turns = 0;
  let actions = 0;
  let passed = 0;
  let rejected = 0;
  let tokens = 0;
  for (const e of evs) {
    if (e.type === 'turn.started') turns += 1;
    else if (e.type === 'action.registered') actions += 1;
    else if (e.type === 'verification.verdict') {
      if (e.data?.verdict === 'met') passed += 1;
      else rejected += 1;
    }
  }
  try {
    tokens = ledgerUsageTokens(evs);
  } catch {
    tokens = 0;
  }
  let wall = 0;
  for (const runStart of evs.filter((e) => e.type === 'run.started')) {
    const end = [...evs].reverse().find((e) => e.type === 'run.ended' && e.runId === runStart.runId);
    if (end && Number.isFinite(end.data?.activeWallMs)) wall += Math.max(0, end.data.activeWallMs);
    else {
      const cps = evs.filter((e) => e.type === 'ledger.checkpoint' && e.runId === runStart.runId && Number.isFinite(e.data?.activeWallMs));
      if (cps.length) wall += Math.max(0, cps[cps.length - 1].data.activeWallMs);
    }
  }
  const lastEnd = [...evs].reverse().find((e) => e.type === 'run.ended');
  return {
    status: rec.state,
    childRunStatus: lastEnd?.data?.status ?? null,
    turns,
    actions,
    tokens,
    wallClockMs: Math.round(wall),
    verificationPassed: passed,
    verificationRejected: rejected,
    budgetMode: rec.createdData?.budget?.mode ?? null,
  };
}

/**
 * merge propose：父内核/协调器在父锁内调用。自动写 merge.proposed → 父正常采纳链 → merge.adopted/rejected。
 * 返回 {ok, mergeId, forkId, status:'adopted'|'rejected', adoptedRefs?, reason?}
 */
async function mergeProposeImpl(ctx, payload = {}, state = {}) {
  const ws = path.resolve(ctx.workspace);
  const config = ctx.config;
  const ledger = ctx.ledger;
  const prefix = ledger.ledgerPrefix;
  const append = ctx.append;
  const actor = { kind: 'kernel', id: 'fork' };
  const emit = (type, data, opts = {}) => {
    let payloadOut = data;
    if (type.startsWith('merge.') && (ctx.requestId || ctx.commandId)) {
      payloadOut = { ...data, ...(ctx.requestId ? { requestId: ctx.requestId } : {}), ...(ctx.commandId ? { commandId: ctx.commandId } : {}) };
    }
    if (type === 'merge.proposed') {
      state.proposed = true;
      state.mergeId = payloadOut.mergeId;
      state.forkId = payloadOut.forkId;
      state.childLedgerRef = payloadOut.childLedgerRef ?? null;
      state.snapshotSha = payloadOut.snapshotSha ?? null;
    }
    if (type === 'merge.adopted' || type === 'merge.rejected') state.emittedTerminal = true;
    return append(type, payloadOut, { actor: opts.actor ?? actor, sessionId: opts.sessionId !== undefined ? opts.sessionId : ctx.sessionId ?? null, runId: opts.runId !== undefined ? opts.runId : ctx.runId ?? null });
  };
  const forkId = payload?.forkId;
  const targetParsed = parseTarget(payload?.target);
  const mergeId = `mrg-${prefix}-${randomHex(4)}`;
  state.mergeId = mergeId;
  state.forkId = typeof forkId === 'string' ? forkId : null;
  const reject = async ({ reason, evidenceRefs = [], forkId: rf = forkId, childLedgerRef = null, snapshotSha = null, archive = true, extra = {} }) => {
    const record = getForkRecord(ledger.readAll(), rf);
    emit('merge.rejected', {
      mergeId,
      forkId: rf ?? null,
      reason,
      evidenceRefs,
      decidedBy: 'kernel',
      ...(childLedgerRef ? { childLedgerRef } : {}),
      ...(snapshotSha ? { snapshotSha } : {}),
      ...extra,
    });
    let archived = false;
    const archiveOnReject = config.fork?.merge?.archiveOnReject !== false;
    if (archive && archiveOnReject && record && !record.archived) {
      const res = await archiveFork(
        {
          workspace: ws,
          config,
          ledger,
          append,
          actor,
          sessionId: ctx.sessionId ?? null,
          runId: ctx.runId ?? null,
          env: ctx.env ?? process.env,
          requestedBy: ctx.requestedBy ?? { kind: 'agent', id: 'main' },
        },
        rf,
        { reason: 'merge_rejected', mergeId },
      );
      archived = Boolean(res?.archived);
    }
    return { ok: false, mergeId, forkId: rf, status: 'rejected', reason, archived, ...(Array.isArray(extra.errors) ? { errors: extra.errors } : {}) };
  };

  if (typeof forkId !== 'string' || !/^frk-[0-9a-f]{8}-[0-9a-f]{8}$/.test(forkId)) return await reject({ reason: 'fork_id_invalid', archive: false, extra: { errors: ['forkId 不合法'] } });
  if (!targetParsed) return reject({ reason: 'target_invalid', archive: false });
  if (targetParsed.kind !== 'tool' && targetParsed.kind !== 'experience' && targetParsed.kind !== 'mode') return reject({ reason: 'target_invalid', archive: false });
  const allowedKinds = config.fork?.merge?.allowedKinds ?? ['tool', 'experience', 'mode'];
  if (!allowedKinds.includes(targetParsed.kind)) return await reject({ reason: 'kind_not_allowed', archive: false, extra: { errors: [`merge.allowedKinds 不允许 ${targetParsed.kind}`] } });
  const record0 = getForkRecord(ledger.readAll(), forkId);
  if (!record0 || !record0.created) return await reject({ reason: 'fork_not_found', archive: false, extra: { errors: ['fork 不存在'] } });
  if (record0.archived) return await reject({ reason: 'fork_archived', archive: false, extra: { errors: ['fork 已归档'] } });
  if (['created', 'running'].includes(record0.state)) {
    return await reject({ reason: 'child_running', archive: false, extra: { errors: ['子分支仍在运行'] } });
  }
  const forkDir = path.join(forkRootFor(ws, config), forkId);
  if (!fs.existsSync(forkDir)) return await reject({ reason: 'fork_dir_missing', archive: false, extra: { errors: ['fork 目录缺失'] } });
  const childWs = childWorkspaceOf(forkDir, record0.createdData);
  const loaded = loadForkChildContext({ workspace: childWs, forkId, strict: false });
  if (!loaded.ok) {
    const childInfoBad = inspectLedger({ dir: path.join(childWs, '.rsi') });
    return reject({ reason: childInfoBad.errors?.length ? 'evidence_invalid' : 'snapshot_mismatch', evidenceRefs: [] });
  }
  if (loaded.manifest.snapshotSha !== record0.createdData?.snapshotSha) return reject({ reason: 'snapshot_mismatch' });
  const childInfo = inspectLedger({ dir: path.join(childWs, '.rsi') });
  if (childInfo.errors.length > 0) return reject({ reason: 'evidence_invalid' });
  const childEvents = childInfo.events;
  const refInfo = { ledgerId: childInfo.ledgerId, workspaceId: childInfo.workspaceId, forkId };
  const lastChild = childEvents.length ? childEvents[childEvents.length - 1] : null;
  if (!lastChild) return reject({ reason: 'evidence_invalid' });
  const childLedgerRef = forkRefOf(lastChild, refInfo);
  // C5：--ref 必须能在子账本解析为证据/候选事件，并合入 merge.proposed 的 Ref 列表。
  const extraEvidenceRefs = [];
  const extraCandidateRefs = [];
  for (const raw of Array.isArray(payload?.refs) ? payload.refs : []) {
    if (typeof raw !== 'string' || raw.length === 0) return reject({ reason: 'evidence_invalid', evidenceRefs: [], extra: { errors: ['--ref 必须是非空字符串'] } });
    const ev =
      childEvents.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === raw) ??
      childEvents.find((e) => e.id === raw) ??
      (Number.isInteger(Number(raw)) ? childEvents.find((e) => e.seq === Number(raw)) : null);
    if (!ev) return reject({ reason: 'evidence_invalid', evidenceRefs: [], extra: { errors: [`--ref 无法在子账本解析：${raw}`] } });
    const ref = forkRefOf(ev, refInfo, ev.type === 'evidence.recorded' && typeof ev.data?.sha256 === 'string' ? { contentSha256: ev.data.sha256 } : {});
    if (ev.type === 'evidence.recorded') extraEvidenceRefs.push(ref);
    else extraCandidateRefs.push(ref);
  }
  const snapshotSha = record0.createdData?.snapshotSha ?? null;
  const baselineForkId = payload?.baselineForkId ?? record0.createdData?.experiment?.baselineForkId ?? null;
  let comparison = isPlainObject(payload?.comparison) ? payload.comparison : null;
  if (!comparison && baselineForkId) {
    // 自动从父子账本计算可比指标（不用模型自述）
    const pEventsNow = ledger.readAll();
    const candidateM = forkMetricsFor(ws, config, pEventsNow, forkId);
    const baselineM = forkMetricsFor(ws, config, pEventsNow, baselineForkId);
    const warnings = [];
    if (!baselineM) warnings.push('baseline fork 不存在或不可读');
    const baseRec = getForkRecord(pEventsNow, baselineForkId);
    if (baseRec?.createdData && record0?.createdData) {
      const a = record0.createdData;
      const b = baseRec.createdData;
      if ((a.mission ?? '') !== (b.mission ?? '')) warnings.push('mission 不一致');
      if (JSON.stringify(a.budget ?? null) !== JSON.stringify(b.budget ?? null)) warnings.push('budget 不一致');
      if (JSON.stringify(a.globalHeadRef ?? null) !== JSON.stringify(b.globalHeadRef ?? null)) warnings.push('globalHeadRef 不一致');
      if ((a.config?.configSha ?? a.configSha ?? null) !== (b.config?.configSha ?? b.configSha ?? null)) warnings.push('configSha 不一致');
      if ((a.promptSetSha ?? null) !== (b.promptSetSha ?? null)) warnings.push('promptSetSha 不一致');
    }
    comparison = {
      baselineForkId,
      candidate: { forkId, ...(candidateM ?? {}) },
      baseline: baselineM ? { forkId: baselineForkId, ...baselineM } : null,
      warnings,
      computedAt: new Date().toISOString(),
    };
  }
  const proposedBy = ctx.createdBy
    ? { kind: ctx.createdBy.kind === 'human' ? 'human' : 'agent', id: ctx.createdBy.id ?? 'main', ...(ctx.createdBy.channel ? { channel: ctx.createdBy.channel } : ctx.createdBy.kind === 'agent' ? { channel: 'request' } : {}) }
    : { kind: 'agent', id: 'main', channel: 'request' };

  // -------------------------------------------------------------------------
  // 经验合并
  // -------------------------------------------------------------------------
  if (targetParsed.kind === 'experience') {
    const expId = targetParsed.id;
    const expEv = [...childEvents].reverse().find((e) => e.type === 'experience.recorded' && e.data?.experienceId === expId);
    if (!expEv) return reject({ reason: 'artifact_not_found', childLedgerRef, snapshotSha });
    const retired = childEvents.some((e) => e.type === 'experience.retired' && e.data?.experienceId === expId);
    const superseded = childEvents.some((e) => e.type === 'experience.recorded' && Array.isArray(e.data?.supersedes) && e.data.supersedes.includes(expId));
    if (retired || superseded) return reject({ reason: 'child_not_stable', childLedgerRef, snapshotSha });
    const d = expEv.data ?? {};
    const evRefs = [];
    for (const raw of Array.isArray(d.evidenceIds) ? d.evidenceIds : []) {
      const ref = childEvidenceRef(childEvents, refInfo, raw);
      if (!ref) return reject({ reason: 'evidence_invalid', childLedgerRef, snapshotSha });
      evRefs.push(ref);
    }
    if (evRefs.length === 0) return reject({ reason: 'evidence_invalid', childLedgerRef, snapshotSha });
    const parentEvents = ledger.readAll();
    const parentExpState = projectExperienceState(parentEvents, { ws, globalLayer: null, fork: null, ledgerId: ledger.ledgerId });
    const parentActive = parentExpState.experiences.filter((e) => e.layer === 'workspace' && e.state === 'active');
    const sameTitle = parentActive.filter((e) => e.title === d.title);
    const supersedeList = Array.isArray(payload?.supersede) ? payload.supersede.filter((x) => typeof x === 'string') : [];
    const conflicts = sameTitle.filter((e) => e.experienceId !== expId && (e.text !== d.text || JSON.stringify(e.evidenceIds) !== JSON.stringify(evRefs)));
    if (conflicts.length > 0) {
      const allCovered = conflicts.every((c) => supersedeList.includes(c.experienceId));
      if (!allCovered) return reject({ reason: 'experience_conflict', childLedgerRef, snapshotSha });
    }
    const sourceRef = forkRefOf(expEv, refInfo);
    const candidateRefs = [sourceRef, ...extraCandidateRefs];
    const verificationRefs = [];
    const evidenceRefsExp = [...evRefs, ...extraEvidenceRefs];
    emit('merge.proposed', {
      mergeId,
      forkId,
      childLedgerRef,
      snapshotSha,
      target: { kind: 'experience', id: expId },
      artifact: { kind: 'experience', experienceId: expId, title: d.title ?? '', contentSha256: sha256Tag(canonicalize({ title: d.title ?? '', text: d.text ?? '' })) },
      candidateRefs,
      verificationRefs,
      evidenceRefs: evidenceRefsExp,
      baselineForkId,
      comparison,
      reason: typeof payload?.reason === 'string' ? payload.reason : null,
      proposedBy,
      status: 'open',
    });
    const newExpId = newLocalId('exp', prefix);
    for (const c of conflicts) {
      if (!supersedeList.includes(c.experienceId)) continue;
      emit('experience.retired', {
        experienceId: c.experienceId,
        reason: 'superseded',
        supersededBy: newExpId,
        ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
      });
    }
    const originFork = { forkId, childLedgerRef, snapshotSha, mergeId };
    const recorded = emit('experience.recorded', {
      experienceId: newExpId,
      title: d.title ?? '',
      text: d.text ?? '',
      kind: d.kind ?? 'recipe',
      tags: Array.isArray(d.tags) ? d.tags.slice() : [],
      modes: Array.isArray(d.modes) ? d.modes.slice() : [],
      inject: d.inject ?? 'normal',
      evidenceIds: evidenceRefsExp,
      evidenceScope: 'external',
      ...(Array.isArray(d.claimIds) ? { claimIds: d.claimIds.slice() } : {}),
      ...(isPlainObject(d.refs) ? { refs: d.refs } : {}),
      origin: {
        type: 'fork',
        forkId,
        mergeId,
        workspaceId: childInfo.workspaceId,
        sourceLedgerId: childInfo.ledgerId,
        sourceRef,
        snapshotSha,
      },
      originFork,
      ...(supersedeList.length > 0 ? { supersedes: supersedeList } : {}),
      createdAt: new Date().toISOString(),
    });
    const adoptedRef = refOfEvent(recorded, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId });
    emit('merge.adopted', {
      mergeId,
      forkId,
      childLedgerRef,
      snapshotSha,
      evidenceRefs: evidenceRefsExp,
      adoptedRefs: [adoptedRef],
      decidedBy: 'kernel',
    });
    return { ok: true, mergeId, forkId, status: 'adopted', adoptedRefs: [adoptedRef] };
  }

  // -------------------------------------------------------------------------
  // 模式合并
  // -------------------------------------------------------------------------
  if (targetParsed.kind === 'mode') {
    const modeName = targetParsed.id;
    const regEv = [...childEvents].reverse().find((e) => e.type === 'mode.registered' && e.data?.name === modeName);
    if (!regEv) return reject({ reason: 'artifact_not_found', childLedgerRef, snapshotSha });
    const retired = childEvents.some((e) => e.type === 'mode.retired' && e.data?.name === modeName);
    if (retired) return reject({ reason: 'child_not_stable', childLedgerRef, snapshotSha });
    const d = regEv.data ?? {};
    const definition = { name: d.name, description: d.description ?? '', extends: Array.isArray(d.extends) ? d.extends.slice() : [], tags: Array.isArray(d.tags) ? d.tags.slice() : [] };
    // C7：父侧按 definition 内容重算哈希，不信任子事件自报的 definitionSha256。
    const defSha = modeDefinitionSha(definition);
    if (typeof d.definitionSha256 === 'string' && d.definitionSha256 !== defSha) {
      return reject({ reason: 'artifact_hash_mismatch', childLedgerRef, snapshotSha, extra: { errors: ['mode.definitionSha256 与 definition 内容不符'] } });
    }
    const evRefs = [];
    for (const raw of Array.isArray(d.evidenceIds) ? d.evidenceIds : []) {
      const ref = childEvidenceRef(childEvents, refInfo, raw);
      if (!ref) return reject({ reason: 'evidence_invalid', childLedgerRef, snapshotSha });
      evRefs.push(ref);
    }
    if (evRefs.length === 0) return reject({ reason: 'evidence_invalid', childLedgerRef, snapshotSha });
    const evidenceRefsMode = [...evRefs, ...extraEvidenceRefs];
    const parentEvents = ledger.readAll();
    const catalog = resolveModeCatalog({ events: parentEvents, globalLayer: ctx.globalLayer ?? null, fork: null });
    const existing = [...catalog.byName.values()].find((e) => e.name === modeName) ?? null;
    if (existing) {
      const same = existing.definitionSha256 === defSha || (existing.definitionSha ?? existing.definitionSha256) === defSha;
      if (!same) {
        return reject({ reason: 'mode_conflict', childLedgerRef, snapshotSha, evidenceRefs: evidenceRefsMode });
      }
      const regParent = [...parentEvents].reverse().find((e) => e.type === 'mode.registered' && e.data?.name === modeName);
      const adoptedRef = regParent ? refOfEvent(regParent, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId }) : null;
      emit('merge.proposed', {
        mergeId,
        forkId,
        childLedgerRef,
        snapshotSha,
        target: { kind: 'mode', id: modeName },
        artifact: { kind: 'mode', name: modeName, definitionSha: defSha },
        candidateRefs: [forkRefOf(regEv, refInfo), ...extraCandidateRefs],
        verificationRefs: [],
        evidenceRefs: evidenceRefsMode,
        baselineForkId,
        comparison,
        reason: typeof payload?.reason === 'string' ? payload.reason : null,
        proposedBy,
        status: 'open',
      });
      emit('merge.adopted', {
        mergeId,
        forkId,
        childLedgerRef,
        snapshotSha,
        evidenceRefs: evidenceRefsMode,
        adoptedRefs: adoptedRef ? [adoptedRef] : [],
        decidedBy: 'kernel',
        reason: 'already_registered',
      });
      return { ok: true, mergeId, forkId, status: 'adopted', adoptedRefs: adoptedRef ? [adoptedRef] : [] };
    }
    const candidateRefs = [forkRefOf(regEv, refInfo), ...extraCandidateRefs];
    emit('merge.proposed', {
      mergeId,
      forkId,
      childLedgerRef,
      snapshotSha,
      target: { kind: 'mode', id: modeName },
      artifact: { kind: 'mode', name: modeName, definitionSha: defSha },
      candidateRefs,
      verificationRefs: [],
      evidenceRefs: evidenceRefsMode,
      baselineForkId,
      comparison,
      reason: typeof payload?.reason === 'string' ? payload.reason : null,
      proposedBy,
      status: 'open',
    });
    const modeId = newLocalId('mod', prefix);
    const originFork = { forkId, childLedgerRef, snapshotSha, mergeId };
    const registered = emit('mode.registered', {
      modeId,
      name: modeName,
      description: definition.description,
      layer: 'workspace',
      extends: definition.extends,
      tags: definition.tags,
      definitionSha256: defSha,
      evidenceIds: evidenceRefsMode,
      originFork,
      origin: { type: 'fork', forkId, mergeId, workspaceId: childInfo.workspaceId, sourceLedgerId: childInfo.ledgerId, sourceRef: candidateRefs[0], snapshotSha },
      createdAt: new Date().toISOString(),
    });
    const adoptedRef = refOfEvent(registered, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId });
    emit('merge.adopted', { mergeId, forkId, childLedgerRef, snapshotSha, evidenceRefs: evidenceRefsMode, adoptedRefs: [adoptedRef], decidedBy: 'kernel' });
    return { ok: true, mergeId, forkId, status: 'adopted', adoptedRefs: [adoptedRef] };
  }

  // -------------------------------------------------------------------------
  // 工具合并（父侧正常 change/verify/adopt；reverifyInParent）
  // -------------------------------------------------------------------------
  const at = targetParsed.id.lastIndexOf('@');
  if (at <= 0) return reject({ reason: 'target_invalid', childLedgerRef, snapshotSha, archive: false });
  const toolName = targetParsed.id.slice(0, at);
  const toolVersion = targetParsed.id.slice(at + 1);
  const childTools = projectTools(childEvents);
  const childTool = childTools[toolName];
  const childV = childTool?.versions?.[toolVersion];
  if (!childTool || !childV) return reject({ reason: 'artifact_not_found', childLedgerRef, snapshotSha });
  if (config.fork?.merge?.requireStable !== false && childV.phase !== 'stable') return reject({ reason: 'child_not_stable', childLedgerRef, snapshotSha });
  const childDir = versionDir(childWs, toolName, toolVersion);
  if (!fs.existsSync(childDir)) return reject({ reason: 'artifact_not_found', childLedgerRef, snapshotSha });
  // 子验证/证据链
  const childProposed = [...childEvents].reverse().find((e) => e.type === 'change.proposed' && (e.data?.target?.name === toolName || e.data?.tool === toolName) && (e.data?.target?.version === toolVersion || e.data?.version === toolVersion));
  if (!childProposed) return reject({ reason: 'evidence_invalid', childLedgerRef, snapshotSha });
  const childChangeId = childProposed.data?.changeId;
  const childVerificationId = childProposed.data?.verificationId ?? projectChanges(childEvents).find((c) => c.changeId === childChangeId)?.verificationId;
  const childAdopted = [...childEvents].reverse().find((e) => e.type === 'change.adopted' && e.data?.changeId === childChangeId);
  const childVerdict = [...childEvents].reverse().find((e) => e.type === 'verification.verdict' && e.data?.verificationId === childVerificationId);
  const childEvidence = [...childEvents].reverse().find((e) => e.type === 'evidence.recorded' && e.data?.kind === 'verification' && e.data?.verificationId === childVerificationId);
  if (!childAdopted || !childAdopted.data?.oracleMet || !childVerdict || childVerdict.data?.verdict !== 'met' || !childEvidence) {
    return reject({ reason: 'evidence_invalid', childLedgerRef, snapshotSha });
  }
  const vdChild = (() => {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(childDir, 'manifest.json'), 'utf8'));
      const integrity = manifest.integrity ?? {};
      return { ok: true, manifest, manifestSha: integrity.manifestSha256, filesSha: integrity.filesSha256, snapshotSha: integrity.snapshotSha256 };
    } catch {
      return null;
    }
  })();
  if (!vdChild || (childV.manifestSha256 && vdChild.manifestSha !== childV.manifestSha256) || (childV.filesSha256 && vdChild.filesSha !== childV.filesSha256)) {
    return reject({ reason: 'artifact_hash_mismatch', childLedgerRef, snapshotSha });
  }
  const verificationRefs = [];
  const pushChildRef = (arr, ev) => {
    if (!ev) return;
    const ref = forkRefOf(ev, refInfo);
    if (!arr.some((r) => r.id === ref.id)) arr.push(ref);
  };
  pushChildRef(verificationRefs, childProposed);
  for (const e of childEvents) if (e.type === 'verification.plan' && e.data?.verificationId === childVerificationId) pushChildRef(verificationRefs, e);
  for (const e of childEvents) if (e.type === 'verification.run' && e.data?.verificationId === childVerificationId) pushChildRef(verificationRefs, e);
  pushChildRef(verificationRefs, childVerdict);
  const evidenceRefs = [forkRefOf(childEvidence, refInfo, typeof childEvidence.data?.sha256 === 'string' ? { contentSha256: childEvidence.data.sha256 } : {}), ...extraEvidenceRefs];
  const candidateRefs = [forkRefOf(childAdopted, refInfo), forkRefOf(childVerdict, refInfo), ...extraCandidateRefs];
  const artifact = {
    kind: 'tool',
    name: toolName,
    version: toolVersion,
    manifestSha: vdChild.manifestSha,
    filesSha: vdChild.filesSha,
    sha256: vdChild.snapshotSha ?? sha256Tag(canonicalize({ manifestSha: vdChild.manifestSha, filesSha: vdChild.filesSha })),
  };
  // 父已有同名同版本：幂等或冲突
  const parentEvents0 = ledger.readAll();
  const parentTools0 = projectTools(parentEvents0);
  const existingParentV = parentTools0[toolName]?.versions?.[toolVersion];
  if (existingParentV) {
    const same = existingParentV.manifestSha256 === artifact.manifestSha && existingParentV.filesSha256 === artifact.filesSha;
    if (!same) return reject({ reason: 'version_conflict', childLedgerRef, snapshotSha, evidenceRefs });
    const lifecycle = [...parentEvents0].reverse().find((e) => e.type === 'tool.lifecycle' && e.data?.tool === toolName && e.data?.version === toolVersion && ['trial', 'stable'].includes(e.data?.to));
    const adoptedRef = lifecycle ? refOfEvent(lifecycle, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId }) : null;
    emit('merge.proposed', {
      mergeId,
      forkId,
      childLedgerRef,
      snapshotSha,
      target: { kind: 'tool', id: `${toolName}@${toolVersion}` },
      artifact,
      candidateRefs,
      verificationRefs,
      evidenceRefs,
      baselineForkId,
      comparison,
      reason: typeof payload?.reason === 'string' ? payload.reason : null,
      proposedBy,
      status: 'open',
    });
    emit('merge.adopted', {
      mergeId,
      forkId,
      childLedgerRef,
      snapshotSha,
      evidenceRefs,
      adoptedRefs: adoptedRef ? [adoptedRef] : [],
      decidedBy: 'kernel',
      reason: 'already_present',
    });
    return { ok: true, mergeId, forkId, status: 'adopted', adoptedRefs: adoptedRef ? [adoptedRef] : [] };
  }

  // merge.proposed（先入账）
  emit('merge.proposed', {
    mergeId,
    forkId,
    childLedgerRef,
    snapshotSha,
    target: { kind: 'tool', id: `${toolName}@${toolVersion}` },
    artifact,
    candidateRefs,
    verificationRefs,
    evidenceRefs,
    baselineForkId,
    comparison,
    reason: typeof payload?.reason === 'string' ? payload.reason : null,
    proposedBy,
    status: 'open',
  });

  // 选父 oracle 套件
  const m1aCfg = normalizeM1aConfig(ctx.m1aConfig ?? config?.[CONFIG_LOAD_META]?.m1a ?? {});
  const childOracle = (() => {
    const plan = childEvents.find((e) => e.type === 'verification.plan' && e.data?.verificationId === childVerificationId);
    return plan?.data?.oracle?.suiteId ?? null;
  })();
  const oracles = (m1aCfg.eval?.oracles ?? []).filter((o) => (o.kind ?? 'tool') === 'tool');
  const chosenOracle = oracles.find((o) => o.suiteId === childOracle) ?? oracles[0] ?? null;
  if (!chosenOracle) {
    return reject({ reason: 'oracle_unavailable', childLedgerRef, snapshotSha, evidenceRefs });
  }
  // 父 intent（fork_merge trigger）
  const intentId = newLocalId('int', prefix);
  emit('intent.created', {
    intentId,
    requestId: null,
    title: `fork merge ${mergeId} ${toolName}@${toolVersion}`,
    statement: `fork ${forkId} 的 stable 工具候选 ${toolName}@${toolVersion} 在父工作区重新验证后采纳`,
    trigger: { type: 'fork_merge', refs: [mergeId] },
    state: 'open',
    createdAt: new Date().toISOString(),
  });
  // 候选复制到父 staging；manifest 去掉 integrity、改写 createdForIntent 为父 intent
  const sDir = stagingDir(ws, toolName, toolVersion);
  // C6：绝不删除父侧已有的同 name@version staging（可能是另一条未完成 intent）。
  if (fs.existsSync(sDir)) return reject({ reason: 'staging_conflict', childLedgerRef, snapshotSha, evidenceRefs, extra: { errors: [`父 staging 已存在：.rsi/staging/tools/${toolName}/${toolVersion}`] } });
  fs.mkdirSync(sDir, { recursive: true });
  copyDirTree(childDir, sDir);
  const rawManifest = JSON.parse(fs.readFileSync(path.join(childDir, 'manifest.json'), 'utf8'));
  const stagedManifest = { ...rawManifest, createdForIntent: intentId };
  delete stagedManifest.integrity;
  const checked = validateManifest(stagedManifest, { allowIntegrity: false, expectName: toolName, expectVersion: toolVersion });
  if (!checked.ok) return reject({ reason: 'artifact_hash_mismatch', childLedgerRef, snapshotSha, evidenceRefs, extra: { errors: checked.errors } });
  fs.writeFileSync(path.join(sDir, 'manifest.json'), `${canonicalize(checked.manifest)}\n`, 'utf8');
  // plan 与 publish 必须按顺序消费：两者在同一毫秒提交时，队列的 createdAt 可能相同，
  // 随机 requestId 会让 publish 抢到 plan 前面（no_open_plan）。先消费 plan，再提交 publish。
  let planReqId = null;
  let publishReqId = null;
  const engine = createM1aEngine({
    ws,
    dataDir: path.join(ws, '.rsi'),
    ledger,
    config: m1aCfg,
    bashPath: (await resolveBash(config))?.path ?? 'bash',
    installRoot: ctx.installRoot ?? INSTALL_ROOT,
    sessionId: ctx.sessionId ?? null,
    runId: ctx.runId ?? null,
    emit: (type, data, opts = {}) => emit(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'main' } }),
    nodePath: process.execPath,
    mainConfig: config,
    globalLayer: ctx.globalLayer ?? loadGlobalLayer({ rsiHome: config.rsiHome, config, readOnly: true }),
    originFork: { forkId, childLedgerRef, snapshotSha, mergeId },
  });
  try {
    planReqId = submitRequest(ws, {
      kind: 'verification.plan',
      payload: { intentId, tool: toolName, mode: 'oracle', suiteId: chosenOracle.suiteId },
      origin: { agentId: 'fork-merge' },
    });
    await engine.testHooks.consumeRequests();
    publishReqId = submitRequest(ws, {
      kind: 'tool.publish',
      payload: { name: toolName, version: toolVersion },
      origin: { agentId: 'fork-merge' },
    });
    await engine.testHooks.consumeRequests();
    if (engine.pendingSwapReason || engine.registry === null) {
      engine.testHooks.maybeSwapRegistry({ reason: 'fork_merge' });
      engine.ensureShims();
    }
  } catch (err) {
    return reject({ reason: 'oracle_failed', childLedgerRef, snapshotSha, evidenceRefs, extra: { errors: [truncate(err?.message ?? String(err), 500)] } });
  }
  // 读父链结果
  const after = ledger.readAll();
  const change = projectChanges(after).find((c) => c.intentId === intentId);
  const adoptedEv = change ? [...after].reverse().find((e) => e.type === 'change.adopted' && e.data?.changeId === change.changeId) : null;
  const rejectedEv = change ? [...after].reverse().find((e) => e.type === 'change.rejected' && e.data?.changeId === change.changeId) : null;
  if (adoptedEv) {
    const adoptedRefs = [refOfEvent(adoptedEv, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId })];
    const lifecycle = [...after].reverse().find((e) => e.type === 'tool.lifecycle' && e.data?.tool === toolName && e.data?.version === toolVersion && ['trial', 'stable'].includes(e.data?.to));
    if (lifecycle) adoptedRefs.push(refOfEvent(lifecycle, ledger.ledgerId, { ledger: 'workspace', workspaceId: ledger.workspaceId }));
    emit('merge.adopted', {
      mergeId,
      forkId,
      childLedgerRef,
      snapshotSha,
      evidenceRefs,
      adoptedRefs,
      decidedBy: 'kernel',
      ...(adoptedEv.data?.oracleMet ? { oracle: { suiteId: chosenOracle.suiteId, verdict: 'met' } } : {}),
    });
    return { ok: true, mergeId, forkId, status: 'adopted', adoptedRefs, changeId: change?.changeId ?? null };
  }
  if (rejectedEv) {
    return reject({ reason: rejectedEv.data?.reason === 'verification_violated' ? 'oracle_failed' : rejectedEv.data?.reason ?? 'oracle_failed', childLedgerRef, snapshotSha, evidenceRefs });
  }
  // 无结果（请求被拒等）
  const submissionRej = [...after].reverse().find((e) => e.type === 'submission.rejected' && (e.data?.requestId === planReqId || e.data?.requestId === publishReqId));
  return reject({
    reason: submissionRej?.data?.reason === 'suite_unknown' || submissionRej?.data?.reason === 'oracle_unavailable' ? 'oracle_unavailable' : 'oracle_failed',
    childLedgerRef,
    snapshotSha,
    evidenceRefs,
    extra: submissionRej ? { errors: [submissionRej.data.reason ?? 'rejected'] } : {},
  });
}

/**
 * 对外入口：requestId/commandId 幂等；任何中途异常都收敛为 merge.rejected（B8），不留永久 open。
 */
export async function mergePropose(ctx, payload = {}) {
  const ledger = ctx.ledger;
  const append = ctx.append;
  if (ctx.requestId || ctx.commandId) {
    const events = ledger.readAll();
    const existing = events.find(
      (e) =>
        e.type === 'merge.proposed' &&
        ((ctx.requestId && (e.data?.requestId === ctx.requestId || e.data?.commandId === ctx.requestId)) ||
          (ctx.commandId && (e.data?.commandId === ctx.commandId || e.data?.requestId === ctx.commandId))),
    );
    if (existing) {
      const mid = existing.data.mergeId;
      const term = events.find((e) => (e.type === 'merge.adopted' || e.type === 'merge.rejected') && e.data?.mergeId === mid);
      const status = term ? (term.type === 'merge.adopted' ? 'adopted' : 'rejected') : 'open';
      return {
        ok: status !== 'rejected',
        idempotent: true,
        pending: status === 'open',
        mergeId: mid,
        forkId: existing.data.forkId ?? null,
        status,
        reason: term?.data?.reason ?? null,
      };
    }
  }
  const state = { mergeId: null, forkId: payload?.forkId ?? null, proposed: false, emittedTerminal: false, childLedgerRef: null, snapshotSha: null };
  try {
    return await mergeProposeImpl(ctx, payload, state);
  } catch (err) {
    const message = String(err?.message ?? err).slice(0, 1000);
    if (state.proposed && !state.emittedTerminal) {
      try {
        append(
          'merge.rejected',
          {
            mergeId: state.mergeId,
            forkId: state.forkId ?? null,
            reason: 'merge_internal_error',
            evidenceRefs: [],
            decidedBy: 'kernel',
            errors: [message],
            ...(state.childLedgerRef ? { childLedgerRef: state.childLedgerRef } : {}),
            ...(state.snapshotSha ? { snapshotSha: state.snapshotSha } : {}),
            ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
            ...(ctx.commandId ? { commandId: ctx.commandId } : {}),
          },
          { actor: { kind: 'kernel', id: 'fork' }, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null },
        );
        state.emittedTerminal = true;
      } catch {
        /* ignore */
      }
      try {
        const record = state.forkId ? getForkRecord(ledger.readAll(), state.forkId) : null;
        if (record && !record.archived && ctx.config?.fork?.merge?.archiveOnReject !== false) {
          await archiveFork(
            { workspace: ctx.workspace, config: ctx.config, ledger, append, actor: { kind: 'kernel', id: 'fork' }, sessionId: ctx.sessionId ?? null, runId: ctx.runId ?? null, env: ctx.env ?? process.env, requestedBy: ctx.requestedBy ?? { kind: 'agent', id: 'main' } },
            state.forkId,
            { reason: 'merge_rejected', mergeId: state.mergeId },
          );
        }
      } catch {
        /* ignore */
      }
    }
    return { ok: false, mergeId: state.mergeId, forkId: state.forkId ?? null, status: 'rejected', reason: state.proposed ? 'merge_internal_error' : 'internal_error', errors: [message] };
  }
}

export { buildCompletionRejectReason };
