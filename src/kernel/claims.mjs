// M1a intent 触发门、claim/experience 校验与投影（docs/m1a-contract.md §5.4、§5.5）。
import fs from 'node:fs';
import path from 'node:path';
import { sha256Tag, blobPathFor } from './ledger.mjs';

const ID_RE = {
  action: /^act-[0-9a-f]{8}-[0-9a-f]{8}$/,
  intent: /^int-[0-9a-f]{8}-[0-9a-f]{8}$/,
  evidence: /^ev-[0-9a-f]{8}-[0-9a-f]{8}$/,
  claim: /^clm-[0-9a-f]{8}-[0-9a-f]{8}$/,
  change: /^chg-[0-9a-f]{8}-[0-9a-f]{8}$/,
  verification: /^ver-[0-9a-f]{8}-[0-9a-f]{8}$/,
  experience: /^exp-[0-9a-f]{8}-[0-9a-f]{8}$/,
  event: /^evt-[0-9a-f]{8}-[0-9]{8}$/,
};

export const M1A_ID_PATTERNS = ID_RE;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasPrefix(id, pattern, ledgerPrefix) {
  if (typeof id !== 'string' || !pattern.test(id)) return false;
  return id.split('-')[1] === ledgerPrefix;
}

/** 事件 id 前缀是否与账本一致。 */
function eventIdMatches(id, ledgerPrefix, seq) {
  if (typeof id !== 'string') return false;
  const m = /^evt-([0-9a-f]{8})-(\d{8})$/.exec(id);
  if (!m) return false;
  return m[1] === ledgerPrefix && (seq === undefined || Number(m[2]) === seq);
}

// ---------------------------------------------------------------------------
// intent 触发门
// ---------------------------------------------------------------------------

export function validateIntentTrigger({ events, ledgerPrefix, trigger, originSessionId = '' }) {
  const errors = [];
  if (!isPlainObject(trigger)) return { ok: false, errors: ['trigger 必须是对象'] };
  if (Object.keys(trigger).some((k) => k !== 'type' && k !== 'refs')) return { ok: false, errors: ['trigger 含未知字段'] };
  const type = trigger.type;
  const refs = trigger.refs;
  if (!Array.isArray(refs) || refs.length === 0 || refs.some((r) => typeof r !== 'string')) {
    return { ok: false, errors: ['trigger.refs 必须是非空字符串数组'] };
  }
  const eventsById = new Map(events.map((e) => [e.id, e]));
  const byType = (t) => events.filter((e) => e.type === t);
  const actionSession = (actionId) => {
    const reg = events.find((e) => e.type === 'action.registered' && e.data?.actionId === actionId);
    return reg?.sessionId ?? null;
  };
  if (type === 'expectation_violated') {
    for (const ref of refs) {
      if (!hasPrefix(ref, ID_RE.action, ledgerPrefix)) {
        errors.push(`ref 不是本账 actionId：${ref}`);
        continue;
      }
      const evs = byType('expectation.evaluated').filter((e) => e.data?.actionId === ref);
      const last = evs[evs.length - 1];
      if (!last || last.data?.verdict !== 'violated') errors.push(`action 预期未判 violated：${ref}`);
    }
  } else if (type === 'repeated_error') {
    if (refs.length < 2) errors.push('repeated_error 需要至少 2 个 actionId');
    if (new Set(refs).size !== refs.length) errors.push('repeated_error refs 不能重复');
    const sessions = new Set();
    const sigs = new Set();
    for (const ref of refs) {
      if (!hasPrefix(ref, ID_RE.action, ledgerPrefix)) {
        errors.push(`ref 不是本账 actionId：${ref}`);
        continue;
      }
      const sess = actionSession(ref);
      if (!sess) {
        errors.push(`action 不存在：${ref}`);
        continue;
      }
      sessions.add(sess);
      const executed = events.find((e) => e.type === 'action.executed' && e.data?.actionId === ref);
      const sig = executed?.data?.errorSig;
      if (typeof sig !== 'string' || sig.length === 0) errors.push(`action 缺少 errorSig：${ref}`);
      else sigs.add(sig);
    }
    if (sessions.size > 1) errors.push('repeated_error 的 action 不属于同一 session');
    if (originSessionId && sessions.size === 1 && !sessions.has(originSessionId)) errors.push('repeated_error 的 action session 与请求 origin.sessionId 不一致');
    if (sigs.size > 1) errors.push('repeated_error 的 errorSig 不完全相同');
  } else if (type === 'human_hint') {
    for (const ref of refs) {
      const ev = eventsById.get(ref);
      if (!ev || !eventIdMatches(ref, ledgerPrefix, ev.seq)) {
        errors.push(`ref 不是本账事件 id：${ref}`);
        continue;
      }
      if (ev.type !== 'human.hint') {
        errors.push(`ref 不是 human.hint：${ref}`);
        continue;
      }
      if (ev.actor?.kind !== 'human') errors.push(`human.hint actor 不是 human：${ref}`);
      if (!['correction', 'constraint'].includes(ev.data?.kind)) errors.push(`human.hint.kind 不是 correction/constraint：${ref}`);
      let verified;
      if (typeof ev.data?.verified === 'boolean') verified = ev.data.verified;
      else verified = ev.actor?.kind === 'human' && ev.data?.channel !== 'inbox';
      if (!verified) errors.push(`human.hint 未 verified：${ref}`);
    }
  } else if (type === 'human_veto') {
    for (const ref of refs) {
      const ev = eventsById.get(ref);
      if (!ev || !eventIdMatches(ref, ledgerPrefix, ev.seq)) {
        errors.push(`ref 不是本账事件 id：${ref}`);
        continue;
      }
      if (ev.type !== 'human.veto') errors.push(`ref 不是 human.veto：${ref}`);
    }
  } else if (type === 'fork_merge') {
    const mergeIdRe = /^mrg-[0-9a-f]{8}-[0-9a-f]{8}$/;
    for (const ref of refs) {
      if (!mergeIdRe.test(ref) || ref.split('-')[1] !== ledgerPrefix) {
        errors.push(`ref 不是本账 mergeId：${ref}`);
        continue;
      }
      const proposed = events.find((e) => e.type === 'merge.proposed' && e.data?.mergeId === ref);
      if (!proposed) {
        errors.push(`merge.proposed 不存在：${ref}`);
        continue;
      }
      const closed = events.some((e) => (e.type === 'merge.adopted' || e.type === 'merge.rejected') && e.data?.mergeId === ref);
      if (closed) errors.push(`merge 已关闭：${ref}`);
    }
  } else {
    errors.push(`trigger.type 不支持：${JSON.stringify(type)}`);
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// 投影
// ---------------------------------------------------------------------------

export function projectIntents(events) {
  const byId = new Map();
  const order = [];
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'intent.created' && typeof d.intentId === 'string') {
      if (!byId.has(d.intentId)) {
        byId.set(d.intentId, {
          intentId: d.intentId,
          requestId: d.requestId ?? null,
          title: d.title ?? '',
          statement: d.statement ?? null,
          trigger: d.trigger ?? null,
          state: d.state ?? 'open',
          createdAt: d.createdAt ?? null,
          createdSeq: ev.seq,
          stateSeq: null,
          stateReason: null,
          candidatesUsed: 0,
          verificationsUsed: 0,
        });
        order.push(d.intentId);
      }
    } else if (ev.type === 'intent.state' && typeof d.intentId === 'string') {
      if (!byId.has(d.intentId)) {
        byId.set(d.intentId, { intentId: d.intentId, requestId: null, title: '', statement: null, trigger: null, state: 'open', createdAt: null, createdSeq: null, stateSeq: null, stateReason: null, candidatesUsed: 0, verificationsUsed: 0 });
        order.push(d.intentId);
      }
      const it = byId.get(d.intentId);
      it.state = d.to ?? 'open';
      it.stateSeq = ev.seq;
      it.stateReason = d.reason ?? null;
    }
  }
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'verification.plan' && typeof d.intentId === 'string' && byId.has(d.intentId)) {
      byId.get(d.intentId).verificationsUsed += 1;
    } else if (ev.type === 'change.proposed' && typeof d.intentId === 'string' && byId.has(d.intentId)) {
      byId.get(d.intentId).candidatesUsed += 1;
    }
  }
  return order.map((id) => byId.get(id));
}

/** 校验一条 claim 的引用是否仍有效（blob 存在/字节数/哈希匹配；action 存在）。 */
export function checkEvidenceRef(events, ws, evidenceId) {
  const ev = events.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === evidenceId);
  if (!ev) return { ok: false, error: `evidence 不存在：${evidenceId}` };
  const sha = String(ev.data?.sha256 ?? '');
  if (!/^sha256:[0-9a-f]{64}$/.test(sha)) return { ok: false, error: `evidence sha256 不合法：${evidenceId}` };
  const file = blobPathFor(ws, sha);
  let buf;
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) return { ok: false, error: `blob 不是普通文件：${evidenceId}` };
    buf = fs.readFileSync(file);
  } catch {
    return { ok: false, error: `blob 丢失：${evidenceId}` };
  }
  if (buf.length !== ev.data?.bytes) return { ok: false, error: `blob 字节数不符：${evidenceId}` };
  if (sha256Tag(buf) !== sha) return { ok: false, error: `blob 哈希不符：${evidenceId}` };
  return { ok: true, event: ev, sha256: sha, bytes: buf.length };
}

export function validateClaimRefs({ events, ws, ledgerPrefix, cites }) {
  const errors = [];
  const actions = [];
  const evidences = [];
  if (!isPlainObject(cites)) return { ok: false, errors: ['cites 必须是对象'], actions, evidences };
  for (const k of Object.keys(cites)) {
    if (k !== 'actions' && k !== 'evidence') errors.push(`cites 含未知字段：${k}`);
  }
  for (const field of ['actions', 'evidence']) {
    const arr = cites[field];
    if (arr === undefined) continue;
    if (!Array.isArray(arr)) {
      errors.push(`cites.${field} 必须是数组`);
      continue;
    }
    for (const ref of arr) {
      if (!isPlainObject(ref) && typeof ref === 'string') {
        if (field === 'actions') {
          if (!hasPrefix(ref, ID_RE.action, ledgerPrefix)) errors.push(`actionId 不是本账 ID：${ref}`);
          else if (!events.some((e) => e.type === 'action.registered' && e.data?.actionId === ref)) errors.push(`action 不存在：${ref}`);
          else actions.push(ref);
        } else {
          if (!hasPrefix(ref, ID_RE.evidence, ledgerPrefix)) errors.push(`evidenceId 不是本账 ID：${ref}`);
          else {
            const c = checkEvidenceRef(events, ws, ref);
            if (!c.ok) errors.push(c.error);
            else evidences.push(ref);
          }
        }
      } else if (isPlainObject(ref)) {
        // TODO(M1b/M1c): 按契约 §5 接受并校验跨账结构化 Ref（ledger/ledgerId/workspaceId/id/seq/hash/contentSha256/evidenceScope）。
        // M1a 只读写工作区账，因此这里保守拒绝对象 Ref；接口预留，后续里程碑先扩校验器。
        errors.push(`跨账引用必须使用结构化 Ref，M1a 不支持跨账引用：${JSON.stringify(ref).slice(0, 120)}`);
      } else {
        errors.push(`cites.${field} 项必须是字符串 ID`);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors, actions, evidences };
  return { ok: true, errors: [], actions, evidences };
}

export function projectClaims(events, { ws }) {
  const out = [];
  for (const ev of events) {
    if (ev.type !== 'claim.recorded') continue;
    const d = ev.data ?? {};
    const citeEv = Array.isArray(d.cites?.evidence) ? d.cites.evidence : [];
    const citeAct = Array.isArray(d.cites?.actions) ? d.cites.actions : [];
    let state;
    if (citeEv.length === 0) state = citeAct.length === 0 ? 'unsupported' : 'unsupported';
    else state = 'evidenced';
    if (state === 'evidenced') {
      let ok = true;
      for (const id of citeEv) {
        if (!checkEvidenceRef(events, ws, id).ok) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (const id of citeAct) {
          if (!events.some((e) => e.type === 'action.registered' && e.data?.actionId === id)) {
            ok = false;
            break;
          }
        }
      }
      if (!ok) state = 'stale';
    }
    out.push({
      claimId: d.claimId,
      requestId: d.requestId ?? null,
      text: d.text ?? '',
      confidence: d.confidence ?? null,
      intentId: d.intentId ?? null,
      cites: d.cites ?? { actions: [], evidence: [] },
      evidenceIds: citeEv.slice(),
      actionIds: citeAct.slice(),
      state,
      seq: ev.seq,
      createdAt: d.createdAt ?? null,
    });
  }
  return out;
}

export function projectExperiences(events, { ws }) {
  const out = [];
  for (const ev of events) {
    if (ev.type !== 'experience.recorded') continue;
    const d = ev.data ?? {};
    const evidenceIds = Array.isArray(d.evidenceIds) ? d.evidenceIds : [];
    const valid = evidenceIds.length > 0 && evidenceIds.every((id) => checkEvidenceRef(events, ws, id).ok);
    out.push({
      experienceId: d.experienceId,
      title: d.title ?? '',
      kind: d.kind ?? null,
      text: d.text ?? '',
      tags: d.tags ?? [],
      evidenceIds: evidenceIds.slice(),
      claimIds: d.claimIds ?? [],
      refs: d.refs ?? {},
      origin: d.origin ?? null,
      layer: d.layer ?? 'workspace',
      scope: d.scope ?? 'workspace',
      inject: d.inject ?? 'normal',
      valid,
      seq: ev.seq,
    });
  }
  return out;
}

const REF_LEDGERS = new Set(['workspace', 'global', 'fork']);
const REF_KEYS = ['ledger', 'ledgerId', 'sourceLedgerId', 'workspaceId', 'forkId', 'id', 'seq', 'hash', 'evidenceScope', 'contentSha256'];

/**
 * 通用跨账 Ref 校验（P0-7/P1-12）：以架构 §3.3 为准，统一 sourceLedgerId，不带 schema 字段。
 * 返回 {ok, errors}；不允许额外未知键。
 */
export function validateRefShape(ref) {
  const errors = [];
  if (!isPlainObject(ref)) return { ok: false, errors: ['Ref 必须是对象'] };
  for (const k of Object.keys(ref)) {
    if (!REF_KEYS.includes(k)) errors.push(`Ref 含未知字段：${k}`);
  }
  if (ref.schema !== undefined) errors.push('Ref 不带 schema 字段（以架构 §3.3 为准）');
  if (!REF_LEDGERS.has(ref.ledger)) errors.push('Ref.ledger 必须是 workspace|global|fork');
  const ledgerId = ref.sourceLedgerId ?? ref.ledgerId;
  if (typeof ledgerId !== 'string' || !/^led-[0-9a-f]{8}$/.test(ledgerId)) errors.push('Ref 需要 sourceLedgerId/ledgerId（led-<8hex>）');
  if (ref.workspaceId !== undefined && (typeof ref.workspaceId !== 'string' || !/^ws-[0-9a-f]{8}$/.test(ref.workspaceId))) errors.push('Ref.workspaceId 必须是 ws-<8hex>');
  if (ref.forkId !== undefined && (typeof ref.forkId !== 'string' || !/^frk-[0-9a-f]{8}-[0-9a-f]{8}$/.test(ref.forkId))) errors.push('Ref.forkId 必须是 frk-<lp>-<8hex>');
  if (ref.ledger === 'fork' && typeof ref.forkId !== 'string') errors.push('fork Ref 必须带 forkId');
  if (ref.id !== undefined && typeof ref.id !== 'string') errors.push('Ref.id 必须是字符串');
  if (ref.seq !== undefined && (!Number.isInteger(ref.seq) || ref.seq < 0)) errors.push('Ref.seq 必须是非负整数');
  if (ref.hash !== undefined && (typeof ref.hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(ref.hash))) errors.push('Ref.hash 必须是 sha256:<64hex>');
  if (ref.evidenceScope !== undefined && !['local', 'external'].includes(ref.evidenceScope)) errors.push('Ref.evidenceScope 必须是 local|external');
  if (ref.contentSha256 !== undefined && (typeof ref.contentSha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(ref.contentSha256))) errors.push('Ref.contentSha256 必须是 sha256:<64hex>');
  if (ref.id === undefined && ref.seq === undefined) errors.push('Ref 需要 id 或 seq');
  return { ok: errors.length === 0, errors };
}

/**
 * 解析/校验一条证据（本地 ID 或结构化 Ref）。
 * 返回 {ok, kind:'local'|'local_ref'|'external_ref', verified, external, reason?, event?, sha256?, bytes?, errors?}。
 * 同账 Ref（ledger workspace 且 ledgerId 等于当前账本）重验事件/hash/blob；跨账不可读时只验形状并标 external/unverified。
 */
export function checkEvidenceRefLike({ events, ws, ref, ledgerId = null }) {
  if (typeof ref === 'string') {
    const c = checkEvidenceRef(events, ws, ref);
    if (!c.ok) return { ok: false, kind: 'local', verified: false, external: false, reason: 'evidence_invalid', errors: [c.error] };
    return { ok: true, kind: 'local', verified: true, external: false, event: c.event, sha256: c.sha256, bytes: c.bytes };
  }
  if (!isPlainObject(ref)) return { ok: false, kind: 'ref', verified: false, external: false, reason: 'ref_invalid', errors: ['证据必须是本地 evidenceId 或结构化 Ref'] };
  const shape = validateRefShape(ref);
  if (!shape.ok) return { ok: false, kind: 'ref', verified: false, external: true, reason: 'ref_invalid', errors: shape.errors };
  const refLedgerId = ref.sourceLedgerId ?? ref.ledgerId;
  const local = ref.ledger === 'workspace' && ledgerId !== null && refLedgerId === ledgerId;
  if (!local) {
    const reason = ref.ledger === 'fork' ? 'external_source_unavailable' : 'source_ledger_unavailable';
    return { ok: true, kind: 'external_ref', verified: false, external: true, reason };
  }
  // 同账结构化 Ref：按 id 或 seq 定位事件并校验 hash（若给出），再校验 evidence blob。
  let event = null;
  if (typeof ref.id === 'string' && ref.id.startsWith('evt-')) {
    event = events.find((e) => e.id === ref.id) ?? null;
  }
  if (!event && Number.isInteger(ref.seq)) event = events.find((e) => e.seq === ref.seq) ?? null;
  let evidenceEvent = null;
  if (event && event.type === 'evidence.recorded') evidenceEvent = event;
  if (!event && typeof ref.id === 'string' && ID_RE.evidence.test(ref.id)) {
    evidenceEvent = events.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === ref.id) ?? null;
    event = evidenceEvent;
  }
  if (!event) return { ok: false, kind: 'local_ref', verified: false, external: false, reason: 'ref_event_missing', errors: [`Ref 指向的事件不存在：${ref.id ?? ref.seq}`] };
  if (Number.isInteger(ref.seq) && event.seq !== ref.seq) {
    return { ok: false, kind: 'local_ref', verified: false, external: false, reason: 'ref_seq_mismatch', errors: [`Ref.seq=${ref.seq} 与被引用事件 seq=${event.seq} 不符`] };
  }
  if (typeof ref.hash === 'string' && event.hash !== ref.hash) {
    return { ok: false, kind: 'local_ref', verified: false, external: false, reason: 'ref_hash_mismatch', errors: ['Ref.hash 与被引用事件 hash 不符'] };
  }
  if (!evidenceEvent) {
    return { ok: false, kind: 'local_ref', verified: false, external: false, reason: 'ref_not_evidence', errors: ['Ref 未指向 evidence.recorded'] };
  }
  const c = checkEvidenceRef(events, ws, evidenceEvent.data.evidenceId);
  if (!c.ok) return { ok: false, kind: 'local_ref', verified: false, external: false, reason: 'evidence_invalid', errors: [c.error] };
  return { ok: true, kind: 'local_ref', verified: true, external: false, event: c.event, sha256: c.sha256, bytes: c.bytes };
}

/**
 * experience 引用校验（request 提交时）。
 * 普通工作区提交（allowExternal=false）evidenceIds 必须是本账 evidenceId；
 * fork merge/seed（allowExternal=true）允许 evidenceScope:"external" + 结构化 Ref。
 */
export function validateExperienceRefs({ events, ws, ledgerPrefix, payload, allowExternal = false, ledgerId = null }) {
  const errors = [];
  if (!Array.isArray(payload.evidenceIds) || payload.evidenceIds.length === 0) {
    return { ok: false, errors: ['evidenceIds 必须至少有一条'] };
  }
  const external = payload.evidenceScope === 'external';
  for (const id of payload.evidenceIds) {
    if (isPlainObject(id)) {
      const r = validateRefShape(id);
      if (!r.ok) {
        errors.push(...r.errors.map((e) => `${e}（${JSON.stringify(id).slice(0, 80)}）`));
        continue;
      }
      if (id.ledger !== 'workspace' && !allowExternal) {
        errors.push(`跨账 Ref（ledger=${id.ledger}）仅在 fork/global external 路径允许：${JSON.stringify(id).slice(0, 120)}`);
        continue;
      }
      if (id.ledger === 'workspace' && !allowExternal && typeof ledgerId === 'string' && (id.sourceLedgerId ?? id.ledgerId) !== ledgerId) {
        errors.push(`跨工作区 Ref（sourceLedgerId=${id.sourceLedgerId ?? id.ledgerId}）仅在 fork/global external 路径允许`);
        continue;
      }
      if (external && !allowExternal) {
        errors.push('evidenceScope:"external" 仅在 fork merge/seed 路径允许');
        continue;
      }
      const c = checkEvidenceRefLike({ events, ws, ref: id, ledgerId });
      if (!c.ok) errors.push(...(c.errors ?? [c.reason]));
    } else if (external && typeof id === 'string') {
      // external 经验应使用结构化 Ref；字符串仅在本账本地证据时接受。
      errors.push(`external 经验的证据必须是结构化 Ref：${id}`);
    } else {
      if (!hasPrefix(id, ID_RE.evidence, ledgerPrefix)) errors.push(`evidenceId 不是本账 ID：${id}`);
      else {
        const c = checkEvidenceRef(events, ws, id);
        if (!c.ok) errors.push(c.error);
      }
    }
  }
  const claimIds = payload.claimIds ?? [];
  for (const id of claimIds) {
    if (!events.some((e) => e.type === 'claim.recorded' && e.data?.claimId === id)) errors.push(`claim 不存在：${id}`);
  }
  if (payload.changeId != null && !events.some((e) => e.type === 'change.proposed' && e.data?.changeId === payload.changeId)) {
    errors.push(`change 不存在：${payload.changeId}`);
  }
  if (payload.intentId != null && !events.some((e) => e.type === 'intent.created' && e.data?.intentId === payload.intentId)) {
    errors.push(`intent 不存在：${payload.intentId}`);
  }
  for (const id of payload.verificationIds ?? []) {
    if (!events.some((e) => e.type === 'verification.plan' && e.data?.verificationId === id)) errors.push(`verification 不存在：${id}`);
  }
  return { ok: errors.length === 0, errors };
}

export function evidenceExists(events, ledgerPrefix, id) {
  return hasPrefix(id, ID_RE.evidence, ledgerPrefix) && events.some((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === id);
}

export { ID_RE as M1A_ID_RE };

// 供测试/CLI 使用：读取证据 blob 文本（只读）
export function readEvidenceText(events, ws, evidenceId) {
  const c = checkEvidenceRef(events, ws, evidenceId);
  if (!c.ok) return null;
  return fs.readFileSync(blobPathFor(ws, c.sha256), 'utf8');
}

void path;
