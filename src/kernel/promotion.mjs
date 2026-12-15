// M1c 晋升：资格评估、敏感扫描（fail-closed）、promotion.* 写序、全局复制/幂等/对账/自动扫描。
// 契约：docs/m1cd-contract.md §3、§4。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalize, sha256Tag } from './ledger.mjs';
import {
  projectTools,
  projectChanges,
  projectVerifications,
  validateToolName,
  isValidVersion,
  scanToolDirectory,
  verifyVersionDir,
  snapshotShaOf,
  compareCodePoints,
} from './tools.mjs';
import { checkEvidenceRef, validateRefShape } from './claims.mjs';
import { projectExperienceState, experienceContentSha } from './civilization.mjs';
import { resolveModeState, validateModeDefinition, vetoedModeNames } from './modes.mjs';
import { validModeEvidence } from './mode-control.mjs';
import {
  projectPluginEvents,
  readUiQuarantineMarkers,
  verifyUiVersionDir,
  uiVersionDirFor,
} from './plugins.mjs';
import {
  withGlobalWriter,
  loadGlobalLayer,
  globalToolVersionDir,
  openGlobalLedgerLocked,
  GlobalLockBusyError,
  GlobalLockLostError,
} from './global.mjs';
import { acquireGlobalLock, assertSafeGlobalSubpath, GlobalPathUnsafeError } from './global-lock.mjs';
import { StartupError } from './errors.mjs';

export const SCAN_RULE_VERSION = 'rsi.scan/1';

/** 全局层是否启用（civilization.global.enabled=false 时不读不校验不写，晋升自动扫描关闭）。 */
export function globalLayerEnabled(config) {
  return config?.civilization?.global?.enabled !== false;
}

export const DEFAULT_PROMOTION = Object.freeze({
  auto: true,
  minRealUses: 3,
  minSessions: 2,
  maxAttempts: 3,
  lockWaitMs: 2000,
  lockLeaseMs: 10000,
  readWaitMs: 3000,
  scan: Object.freeze({ maxBytes: 4194304, maxFiles: 512 }),
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function intIn(v, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`配置 ${name} 必须是 ${min}..${max} 的整数`);
  return v;
}

/** 校验并补齐 promotion 配置段；未知键拒绝。 */
export function normalizePromotionConfig(raw = {}) {
  if (!isPlainObject(raw)) throw new Error('配置 promotion 必须是对象');
  for (const k of Object.keys(raw)) if (!Object.keys(DEFAULT_PROMOTION).includes(k)) throw new Error(`配置 promotion 含未知字段：${k}`);
  const out = {
    auto: raw.auto === undefined ? DEFAULT_PROMOTION.auto : raw.auto,
    minRealUses: intIn(raw.minRealUses ?? DEFAULT_PROMOTION.minRealUses, 'promotion.minRealUses', 1),
    minSessions: intIn(raw.minSessions ?? DEFAULT_PROMOTION.minSessions, 'promotion.minSessions', 1),
    maxAttempts: intIn(raw.maxAttempts ?? DEFAULT_PROMOTION.maxAttempts, 'promotion.maxAttempts', 1),
    lockWaitMs: intIn(raw.lockWaitMs ?? DEFAULT_PROMOTION.lockWaitMs, 'promotion.lockWaitMs', 0, 60000),
    lockLeaseMs: intIn(raw.lockLeaseMs ?? DEFAULT_PROMOTION.lockLeaseMs, 'promotion.lockLeaseMs', 100, 600000),
    readWaitMs: intIn(raw.readWaitMs ?? DEFAULT_PROMOTION.readWaitMs, 'promotion.readWaitMs', 0, 60000),
    scan: { ...DEFAULT_PROMOTION.scan },
  };
  if (typeof out.auto !== 'boolean') throw new Error('配置 promotion.auto 必须是布尔值');
  const rawScan = raw.scan;
  if (rawScan !== undefined) {
    if (!isPlainObject(rawScan)) throw new Error('配置 promotion.scan 必须是对象');
    for (const k of Object.keys(rawScan)) if (!['maxBytes', 'maxFiles'].includes(k)) throw new Error(`配置 promotion.scan 含未知字段：${k}`);
    out.scan.maxBytes = intIn(rawScan.maxBytes ?? DEFAULT_PROMOTION.scan.maxBytes, 'promotion.scan.maxBytes', 1);
    out.scan.maxFiles = intIn(rawScan.maxFiles ?? DEFAULT_PROMOTION.scan.maxFiles, 'promotion.scan.maxFiles', 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 敏感扫描（fail-closed）
// ---------------------------------------------------------------------------

const SCAN_RULES = [
  { rule: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { rule: 'private_key', re: /\bssh-(?:rsa|ed25519|dss) [A-Za-z0-9+/=]{20,}/ },
  { rule: 'token_prefix', re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { rule: 'token_prefix', re: /\bghp_[A-Za-z0-9]{20,}/ },
  { rule: 'token_prefix', re: /\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { rule: 'token_prefix', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { rule: 'token_prefix', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { rule: 'token_prefix', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { rule: 'secret_assignment', re: /(api[_-]?key|token|secret|password|passwd|authorization|bearer)[ \t]*[:=][ \t]*["']?[A-Za-z0-9_\-./+=]{16,}["']?/i },
  { rule: 'url_credentials', re: /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i },
  { rule: 'private_path', re: /\/home\/[A-Za-z0-9._-]+\// },
  { rule: 'private_path', re: /[A-Za-z]:\\Users\\[^\\\s]+\\/i },
  { rule: 'private_path', re: /\/root\// },
  { rule: 'private_path', re: /\.ssh\// },
  { rule: 'private_path', re: /\.aws\/credentials/ },
  { rule: 'private_path', re: /(?:^|[\\/])\.env(?:\b|$)/ },
];

const MAX_FINDINGS = 200;

function scanText(text, { path: filePath = null, field = null } = {}, findings) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const r of SCAN_RULES) {
      if (findings.length >= MAX_FINDINGS) return true;
      const m = r.re.exec(lines[i]);
      if (!m) continue;
      findings.push({
        rule: r.rule,
        ...(filePath ? { path: filePath } : {}),
        ...(field ? { field } : {}),
        line: i + 1,
        offset: m.index,
        redacted: true,
      });
    }
  }
  return findings.length >= MAX_FINDINGS;
}

function scanResult(findings, { scannedBytes, files, truncated }) {
  const hashable = findings;
  return {
    ok: findings.length === 0,
    ruleVersion: SCAN_RULE_VERSION,
    scannedBytes,
    files,
    findings: hashable,
    findingsTruncated: Boolean(truncated),
    findingsHash: sha256Tag(canonicalize(hashable)),
  };
}

/** 扫描经验/模式字段对象（同样受 promotion.scan.maxBytes/maxFiles 上限约束，超限 fail-closed）。 */
export function scanFields(kind, fields, { maxBytes = DEFAULT_PROMOTION.scan.maxBytes, maxFiles = DEFAULT_PROMOTION.scan.maxFiles } = {}) {
  const findings = [];
  let truncated = false;
  let bytes = 0;
  if (maxFiles < 1) return { limitExceeded: true, reason: 'maxFiles', scan: scanResult([], { scannedBytes: 0, files: 1, truncated: false }) };
  for (const [field, value] of Object.entries(fields)) {
    let text;
    if (typeof value === 'string') text = value;
    else if (value === undefined || value === null) continue;
    else text = JSON.stringify(value);
    bytes += Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      return { limitExceeded: true, reason: 'maxBytes', scan: scanResult(findings, { scannedBytes: bytes, files: 1, truncated: false }) };
    }
    if (!truncated) truncated = scanText(text, { field }, findings);
  }
  return scanResult(findings, { scannedBytes: bytes, files: 1, truncated });
}

/** 扫描工具版本目录（全部普通文件，含 manifest；不跟随符号链接）。 */
export function scanToolDir(dir, { maxBytes = DEFAULT_PROMOTION.scan.maxBytes, maxFiles = DEFAULT_PROMOTION.scan.maxFiles } = {}) {
  const scan = scanToolDirectory(dir, { skipRootManifest: false });
  if (!scan.ok) {
    return { limitExceeded: false, scanError: scan.errors.join('；') };
  }
  const entries = [...scan.files.entries()].sort((a, b) => compareCodePoints(a[0], b[0]));
  if (entries.length > maxFiles) return { limitExceeded: true, reason: 'maxFiles', scan: scanResult([], { scannedBytes: 0, files: entries.length, truncated: false }) };
  let total = 0;
  for (const [, abs] of entries) {
    let st;
    try {
      st = fs.statSync(abs);
    } catch (err) {
      return { limitExceeded: false, scanError: `无法读取文件：${err.message}` };
    }
    total += st.size;
    if (total > maxBytes) return { limitExceeded: true, reason: 'maxBytes', scan: scanResult([], { scannedBytes: total, files: entries.length, truncated: false }) };
  }
  const findings = [];
  let truncated = false;
  let scannedBytes = 0;
  for (const [rel, abs] of entries) {
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (err) {
      return { limitExceeded: false, scanError: `无法读取文件 ${rel}：${err.message}` };
    }
    scannedBytes += buf.length;
    if (!truncated) truncated = scanText(buf.toString('latin1'), { path: rel }, findings);
  }
  return { limitExceeded: false, scan: scanResult(findings, { scannedBytes, files: entries.length, truncated }) };
}

// ---------------------------------------------------------------------------
// 事件/Ref 辅助
// ---------------------------------------------------------------------------

function wsRef(ev, ledgerId, workspaceId) {
  return {
    ledger: 'workspace',
    ledgerId,
    workspaceId,
    id: ev.id,
    seq: ev.seq,
    hash: ev.hash,
  };
}

function evidenceRefFromEvent(ev, ledgerId, workspaceId) {
  const d = ev.data ?? {};
  const ref = {
    ledger: 'workspace',
    ledgerId,
    workspaceId,
    id: d.evidenceId ?? ev.id,
    seq: ev.seq,
    hash: ev.hash,
  };
  if (typeof d.sha256 === 'string') ref.contentSha256 = d.sha256;
  return ref;
}

function genesisInfo(events) {
  const g = events.find((e) => e.type === 'ledger.genesis');
  return {
    kind: g?.data?.kind ?? 'workspace',
    ledgerId: g?.data?.ledgerId ?? null,
    workspaceId: g?.data?.workspaceId ?? null,
    ledgerPrefix: g?.data?.ledgerId ? g.data.ledgerId.slice(4) : null,
  };
}

function ledgerRefBase(events) {
  const g = events.find((e) => e.type === 'ledger.genesis');
  return { ledgerId: g?.data?.ledgerId ?? null, workspaceId: g?.data?.workspaceId ?? null };
}

function eventRefFor(ev, { ledgerId, workspaceId }) {
  return { ledger: 'workspace', ledgerId, workspaceId, id: ev.id, seq: ev.seq, hash: ev.hash };
}

function dedupeOfExperience(d) {
  return sha256Tag(
    canonicalize({
      title: d.title ?? '',
      text: d.text ?? '',
      kind: d.kind ?? 'recipe',
      tags: [...(Array.isArray(d.tags) ? d.tags : [])].sort(compareCodePoints),
      modes: [...(Array.isArray(d.modes) ? d.modes : [])].sort(compareCodePoints),
      refs: isPlainObject(d.refs) ? d.refs : {},
    }),
  );
}

function vetoHit(events, { kind, id, name, version, modeId, promotionId, changeId, verificationId }) {
  for (const ev of events) {
    if (ev.type !== 'human.veto') continue;
    const t = ev.data?.target ?? {};
    if (t.type === 'promotion' && promotionId && t.id === promotionId) return true;
    if (kind === 'experience' && t.type === 'experience' && t.id === id) return true;
    if (kind === 'experience' && t.type === 'promotion' && promotionId && t.id === promotionId) return true;
    if (kind === 'mode' && t.type === 'mode' && t.name === name) return true;
    if (kind === 'mode' && t.type === 'modeProposal' && modeId && t.id === modeId) return true;
    if (kind === 'tool' && t.type === 'tool' && t.name === name) {
      if (!t.version || t.version === version) return true;
    }
    if ((kind === 'tool' || kind === 'ui') && t.type === 'promotion' && promotionId && t.id === promotionId) return true;
    if (changeId && t.type === 'change' && t.id === changeId) return true;
    if (t.type === 'verification' && verificationId && t.id === verificationId) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 资格评估
// ---------------------------------------------------------------------------

function successfulToolInvoked(events, { tool, version = null, afterSeq = -1 }) {
  const outcomes = new Map();
  for (const ev of events) {
    if (ev.type === 'expectation.evaluated') outcomes.set(ev.data?.actionId, ev.data?.verdict);
  }
  const out = [];
  for (const ev of events) {
    if (ev.type !== 'tool.invoked') continue;
    if (ev.seq <= afterSeq) continue;
    const d = ev.data ?? {};
    if (d.tool !== tool) continue;
    if (version && d.version !== version) continue;
    // P1-7：本地生命周期/本地晋升计数不含全局层调用（缺 layer 的旧事件视为 workspace）。
    if ((d.layer ?? 'workspace') === 'global') continue;
    if (d.outcome !== 'completed' || d.exitCode !== 0) continue;
    const verdict = d.actionVerdict ?? outcomes.get(d.actionId);
    if (verdict === 'violated') continue;
    out.push(ev);
  }
  return out;
}

function evidenceLocalRefs(events, srcData, ledgerId) {
  const refs = [];
  const ids = Array.isArray(srcData.evidenceIds) ? srcData.evidenceIds : [];
  for (const raw of ids) {
    if (typeof raw === 'string') {
      const ev = events.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === raw);
      if (ev) refs.push({ kind: 'local', id: raw, sessionId: ev.sessionId ?? null, seq: ev.seq });
    } else if (isPlainObject(raw)) {
      const shape = validateRefShape(raw);
      if (!shape.ok) continue;
      const refLedgerId = raw.sourceLedgerId ?? raw.ledgerId;
      if (raw.ledger === 'workspace' && ledgerId && refLedgerId === ledgerId) {
        const ev =
          events.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === raw.id) ??
          events.find((e) => e.id === raw.id) ??
          (Number.isInteger(raw.seq) ? events.find((e) => e.seq === raw.seq) : null);
        if (!ev) continue;
        const c = checkEvidenceRefLikeLocal(events, ev);
        if (!c.ok) continue;
        refs.push({ kind: 'local', id: ev.data?.evidenceId ?? raw.id, sessionId: ev.sessionId ?? null, seq: ev.seq });
      }
    }
  }
  const seen = new Set();
  return refs.filter((r) => {
    const key = r.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function checkEvidenceRefLikeLocal(events, ev) {
  if (ev.type === 'evidence.recorded') return { ok: true };
  return { ok: false };
}

/**
 * 评估候选资格。返回 {ok, reason, eligibility, source, details, scanInput}。
 */
export function evaluateCandidate({ kind, target, events, globalLayer = null, config, ws = null, fork = null }) {
  const promotionCfg = normalizePromotionConfig(config?.promotion ?? {});
  const g = genesisInfo(events);
  const baseEligibility = {
    oracle: false,
    stable: false,
    uses: 0,
    sessions: 0,
    workspaces: 1,
    vetoed: false,
    minRealUses: promotionCfg.minRealUses,
    minSessions: promotionCfg.minSessions,
  };
  const fail = (reason, extra = {}) => ({ ok: false, reason, eligibility: { ...baseEligibility, ...(extra.eligibility ?? {}) }, ...extra });

  if (kind === 'tool') {
    const name = target.name;
    const version = target.version;
    const nameErr = validateToolName(name);
    if (nameErr) return fail('invalid_target', { details: [nameErr] });
    if (!isValidVersion(version)) return fail('invalid_target', { details: ['version 不合法'] });
    const tools = projectTools(events);
    const t = tools[name];
    const v = t?.versions?.[version];
    if (!t || !v) return fail('source_missing');
    const stableEv = [...events].reverse().find((e) => e.type === 'tool.lifecycle' && e.data?.tool === name && e.data?.version === version && e.data?.to === 'stable' && e.data?.layer !== 'global');
    const source = {
      layer: 'workspace',
      id: `tool:${name}@${version}`,
      sha256: v.snapshotSha256 ?? (v.manifestSha256 && v.filesSha256 ? snapshotShaOf({ manifestSha256: v.manifestSha256, filesSha256: v.filesSha256 }) : null),
      ledgerId: g.ledgerId,
      workspaceId: g.workspaceId,
      ref: stableEv ? eventRefFor(stableEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId }) : null,
    };
    if (!stableEv) return fail('not_stable', { eligibility: { ...baseEligibility, stable: false }, source });
    const active = Boolean(v.active) && v.phase === 'stable';
    if (!active) return fail('not_stable', { eligibility: { ...baseEligibility, stable: false }, source });
    const changes = projectChanges(events);
    const adopted = [...events].reverse().find((e) => e.type === 'change.adopted' && e.data?.tool === name && e.data?.version === version && e.data?.oracleMet === true && e.data?.mode === 'oracle');
    const verds = projectVerifications(events);
    const verdictEv = adopted
      ? [...events]
          .reverse()
          .find((e) => e.type === 'verification.verdict' && e.data?.verificationId === adopted.data.verificationId && e.data?.verdict === 'met' && (e.data?.changeId === undefined || e.data.changeId === adopted.data.changeId))
      : null;
    const eligible1 = { ...baseEligibility, stable: true };
    if (adopted) eligible1.oracle = true;
    if (v.quarantined || v.health === 'tampered' || v.health === 'quarantined') {
      return fail('not_stable', { eligibility: { ...eligible1, stable: false }, source });
    }
    const used = successfulToolInvoked(events, { tool: name, version });
    const sessions = new Set(used.map((e) => e.sessionId).filter((s) => typeof s === 'string'));
    eligible1.uses = used.length;
    eligible1.sessions = sessions.size;
    const vetoed = vetoHit(events, {
      kind: 'tool',
      name,
      version,
      changeId: adopted?.data?.changeId,
      verificationId: adopted?.data?.verificationId,
    });
    eligible1.vetoed = vetoed;
    if (vetoed) return fail('human_vetoed', { eligibility: eligible1, source });
    if (!v.changeId || !adopted || !verdictEv) return fail('oracle_required', { eligibility: eligible1, source });
    if (used.length < promotionCfg.minRealUses) return fail('insufficient_real_uses', { eligibility: eligible1, source });
    if (sessions.size < promotionCfg.minSessions) return fail('insufficient_sessions', { eligibility: eligible1, source });
    const plan = events.find((e) => e.type === 'verification.plan' && e.data?.verificationId === adopted.data.verificationId);
    const verdictEvidenceRef = null;
    const verification = {
      verificationId: adopted.data.verificationId,
      changeId: adopted.data.changeId,
      mode: 'oracle',
      verdict: 'met',
      suiteId: plan?.data?.oracle?.suiteId ?? null,
      suiteSha256: plan?.data?.oracle?.suiteSha256 ?? null,
      passRate: 1,
      evidenceRef: eventRefFor(verdictEv, ledgerRefBase(events)),
    };
    return {
      ok: true,
      eligibility: eligible1,
      source,
      details: {
        tool: name,
        version,
        stableEvent: stableEv,
        changeId: adopted.data.changeId,
        verificationId: adopted.data.verificationId,
        verification,
        manifestSha256: v.manifestSha256,
        filesSha256: v.filesSha256,
        snapshotSha256: v.snapshotSha256,
        uses: used.length,
        sessions: sessions.size,
        evidenceIds: [eventRefFor(stableEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId }), verification.evidenceRef],
        target: { layer: 'global', scope: (v.modes?.length ?? 0) ? 'mode' : 'global', modes: [...(v.modes ?? [])].sort(compareCodePoints) },
      },
    };
  }

  if (kind === 'ui') {
    const name = target.name;
    const version = target.version;
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name) || !isValidVersion(version)) {
      return fail('invalid_target', { details: ['ui 插件名或版本不合法'] });
    }
    const markers = ws ? readUiQuarantineMarkers(ws) : {};
    const state = projectPluginEvents(events, { quarantineMarkers: markers });
    const v = state.versions.get(`${name}@${version}`);
    const stableEv = [...events].reverse().find(
      (e) => e.type === 'plugin.lifecycle' && e.data?.kind === 'ui' && e.data?.plugin === name && e.data?.version === version && e.data?.to === 'stable' && e.data?.layer !== 'global',
    );
    const enabledEv = [...events].reverse().find(
      (e) => e.type === 'plugin.enabled' && e.data?.kind === 'ui' && e.data?.plugin === name && e.data?.version === version && e.data?.layer !== 'global',
    );
    if (!v || !stableEv) {
      const source = v
        ? { layer: 'workspace', id: `ui:${name}@${version}`, sha256: v.snapshotSha256 ?? null, ledgerId: g.ledgerId, workspaceId: g.workspaceId, ref: null }
        : null;
      return fail('source_missing', { eligibility: { ...baseEligibility, stable: false }, ...(source ? { source } : {}) });
    }
    const source = {
      layer: 'workspace',
      id: `ui:${name}@${version}`,
      sha256: v.snapshotSha256 ?? null,
      ledgerId: g.ledgerId,
      workspaceId: g.workspaceId,
      ref: eventRefFor(stableEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId }),
    };
    if (v.lifecycle !== 'stable' || !v.enabled || !enabledEv) {
      return fail('not_stable', { eligibility: { ...baseEligibility, stable: false }, source });
    }
    const adopted = [...events].reverse().find(
      (e) =>
        e.type === 'change.adopted' &&
        (e.data?.kind === 'ui' || e.data?.target?.kind === 'ui') &&
        (e.data?.tool === name || e.data?.target?.name === name) &&
        (e.data?.version === version || e.data?.target?.version === version) &&
        e.data?.oracleMet === true &&
        e.data?.mode === 'oracle',
    );
    const verdictEv = adopted
      ? [...events]
          .reverse()
          .find((e) => e.type === 'verification.verdict' && e.data?.verificationId === adopted.data.verificationId && e.data?.verdict === 'met' && (e.data?.changeId === undefined || e.data.changeId === adopted.data.changeId))
      : null;
    const eligible = { ...baseEligibility, stable: true };
    if (adopted) eligible.oracle = true;
    if (v.quarantined || v.lifecycle === 'quarantined') {
      return fail('not_stable', { eligibility: { ...eligible, stable: false }, source });
    }
    // UI 插件的真实使用：版本 stable 且 enabled 之后发起的 run（每个 run 都实际加载了该工作区 UI）。
    const usedRuns = events.filter((e) => e.type === 'run.started' && e.seq > enabledEv.seq);
    const sessions = new Set(usedRuns.map((e) => e.sessionId).filter((s) => typeof s === 'string'));
    eligible.uses = usedRuns.length;
    eligible.sessions = sessions.size;
    const vetoed = vetoHit(events, {
      kind: 'ui',
      name,
      version,
      changeId: adopted?.data?.changeId,
      verificationId: adopted?.data?.verificationId,
    });
    eligible.vetoed = vetoed;
    if (vetoed) return fail('human_vetoed', { eligibility: eligible, source });
    if (!adopted || !verdictEv) return fail('oracle_required', { eligibility: eligible, source });
    if (usedRuns.length < promotionCfg.minRealUses) return fail('insufficient_real_uses', { eligibility: eligible, source });
    if (sessions.size < promotionCfg.minSessions) return fail('insufficient_sessions', { eligibility: eligible, source });
    const plan = events.find((e) => e.type === 'verification.plan' && e.data?.verificationId === adopted.data.verificationId);
    const verification = {
      verificationId: adopted.data.verificationId,
      changeId: adopted.data.changeId,
      mode: 'oracle',
      verdict: 'met',
      suiteId: plan?.data?.oracle?.suiteId ?? null,
      suiteSha256: plan?.data?.oracle?.suiteSha256 ?? null,
      passRate: 1,
      evidenceRef: eventRefFor(verdictEv, ledgerRefBase(events)),
    };
    return {
      ok: true,
      eligibility: eligible,
      source,
      details: {
        plugin: name,
        version,
        stableEvent: stableEv,
        enabledEvent: enabledEv,
        changeId: adopted.data.changeId,
        verificationId: adopted.data.verificationId,
        verification,
        manifestSha256: v.manifestSha256,
        filesSha256: v.filesSha256,
        snapshotSha256: v.snapshotSha256,
        uses: usedRuns.length,
        sessions: sessions.size,
        evidenceIds: [eventRefFor(stableEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId }), verification.evidenceRef],
        target: { layer: 'global', scope: 'global', modes: [] },
      },
    };
  }

  if (kind === 'experience') {
    const expId = target.id;
    const state = projectExperienceState(events, { ws, globalLayer, ledgerId: g.ledgerId });
    const exp = state.experiences.find((e) => e.experienceId === expId && e.layer === 'workspace');
    if (!exp) return fail('source_missing');
    if (exp.state !== 'active') return fail('no_valid_evidence', { eligibility: { ...baseEligibility, vetoed: false } });
    const recEv = events.find((e) => e.type === 'experience.recorded' && e.data?.experienceId === expId);
    if (!recEv) return fail('source_missing');
    const d = recEv.data ?? {};
    const source = {
      layer: 'workspace',
      id: expId,
      sha256: exp.contentSha256 ?? d.contentSha256 ?? null,
      ledgerId: g.ledgerId,
      workspaceId: g.workspaceId,
      ref: eventRefFor(recEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId }),
    };
    const modes = Array.isArray(d.modes) ? d.modes.slice() : [];
    const targetModes = [...new Set(modes)].sort(compareCodePoints);
    const targetDesc = { layer: 'global', scope: targetModes.length ? 'mode' : 'global', modes: targetModes };
    const eligible2 = { ...baseEligibility };
    const vetoed = vetoHit(events, { kind: 'experience', id: expId });
    eligible2.vetoed = vetoed;
    if (vetoed) return fail('human_vetoed', { eligibility: eligible2, source });
    if (d.layer === 'global') return fail('already_promoted', { eligibility: eligible2, source });
    const localRefs = evidenceLocalRefs(events, d, g.ledgerId);
    const declaredExternal = d.evidenceScope === 'external';
    const hasForkRef = Array.isArray(d.evidenceIds) && d.evidenceIds.some((r) => isPlainObject(r) && r.ledger === 'fork');
    let uses;
    let sessions;
    if (d.kind === 'auto-change' && d.refs?.tool) {
      const used = successfulToolInvoked(events, { tool: d.refs.tool, version: d.refs.toolVersion ?? null, afterSeq: recEv.seq });
      uses = used.length;
      sessions = new Set(used.map((e) => e.sessionId).filter((s) => typeof s === 'string')).size;
    } else {
      uses = localRefs.length;
      sessions = new Set(localRefs.map((r) => r.sessionId).filter((s) => typeof s === 'string')).size;
    }
    eligible2.uses = uses;
    eligible2.sessions = sessions;
    eligible2.stable = true;
    if ((declaredExternal || hasForkRef) && localRefs.length === 0) return fail('no_valid_evidence', { eligibility: eligible2, source });
    if (!exp.evidenceValid || localRefs.length === 0) return fail('no_valid_evidence', { eligibility: eligible2, source });
    if (uses < promotionCfg.minRealUses) return fail('insufficient_real_uses', { eligibility: eligible2, source });
    if (sessions < promotionCfg.minSessions) return fail('insufficient_sessions', { eligibility: eligible2, source });
    const sourceRef = eventRefFor(recEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId });
    const evidenceIds = [];
    for (const raw of Array.isArray(d.evidenceIds) ? d.evidenceIds : []) {
      if (typeof raw === 'string') {
        const ev = events.find((e) => e.type === 'evidence.recorded' && e.data?.evidenceId === raw);
        if (ev) evidenceIds.push(evidenceRefFromEvent(ev, g.ledgerId, g.workspaceId));
      } else if (isPlainObject(raw)) evidenceIds.push(raw);
    }
    return {
      ok: true,
      eligibility: eligible2,
      source,
      details: {
        experienceId: expId,
        recordEvent: recEv,
        sourceContentSha256: d.contentSha256 ?? exp.contentSha256,
        contentSha256: exp.contentSha256,
        dedupeSha256: dedupeOfExperience(d),
        evidenceIds,
        evidenceRefs: evidenceIds,
        uses,
        sessions,
        target: targetDesc,
        modes,
      },
    };
  }

  if (kind === 'mode') {
    const name = target.name;
    const modeState = resolveModeState(events, config, { globalLayer, fork });
    const def = modeState.catalog.byName.get(name);
    if (!def || def.layer !== 'workspace') {
      if (def && def.layer === 'global') return fail('already_promoted');
      return fail('source_missing');
    }
    const regEv = [...events].reverse().find((e) => e.type === 'mode.registered' && e.data?.name === name && e.data?.layer !== 'global');
    if (!regEv) return fail('source_missing');
    const source = {
      layer: 'workspace',
      id: def.modeId ?? name,
      sha256: def.definitionSha256,
      ledgerId: g.ledgerId,
      workspaceId: g.workspaceId,
      ref: eventRefFor(regEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId }),
    };
    const eligible3 = { ...baseEligibility, stable: true };
    const vetoed = vetoHit(events, { kind: 'mode', name });
    eligible3.vetoed = vetoed;
    if (vetoed) return fail('human_vetoed', { eligibility: eligible3, source });
    const evIds = Array.isArray(regEv.data?.evidenceIds) ? regEv.data.evidenceIds : [];
    let evidenceOk = false;
    for (const id of evIds) {
      if (typeof id !== 'string') continue;
      if (validModeEvidence(events, ws, id)) {
        evidenceOk = true;
        break;
      }
    }
    if (!evidenceOk) return fail('no_valid_evidence', { eligibility: eligible3, source });
    // extends 必须在全局目录可解析（全局已注册名字）
    const globalNames = new Set((globalLayer?.modes ?? []).filter((m) => m && m.state !== 'retired').map((m) => m.name));
    for (const ext of def.extends ?? []) {
      if (!globalNames.has(ext)) return fail('extends_unresolved', { eligibility: eligible3, details: [ext], source });
    }
    // 使用区间统计：包含该模式的 mode.switched → 下一次 mode.switched / run 末
    const switches = events.filter((e) => e.type === 'mode.switched' || e.type === 'mode.set');
    const intervals = [];
    for (let i = 0; i < switches.length; i += 1) {
      const sw = switches[i];
      const modes = Array.isArray(sw.data?.modes) ? sw.data.modes : typeof sw.data?.mode === 'string' ? [sw.data.mode] : [];
      // 生效区间按 effective（extends 闭包）判定：父模式在子模式激活区间内也算生效。
      const effAtSwitch = new Set();
      for (const m of modes) {
        const entry = modeState.catalog.byName.get(m);
        if (entry) {
          const cl = modeState.catalog.closureOf(m);
          if (cl) for (const x of cl) effAtSwitch.add(x);
          else effAtSwitch.add(m);
        } else {
          effAtSwitch.add(m);
        }
      }
      if (!effAtSwitch.has(name)) continue;
      const start = sw.seq;
      const next = switches[i + 1];
      const end = next ? next.seq : Number.MAX_SAFE_INTEGER;
      intervals.push([start, end]);
    }
    const verdicts = new Map();
    for (const ev of events) if (ev.type === 'expectation.evaluated') verdicts.set(ev.data?.actionId, ev.data?.verdict);
    const actions = [];
    for (const ev of events) {
      if (ev.type !== 'action.executed') continue;
      const v = verdicts.get(ev.data?.actionId);
      if (v === 'violated') continue;
      if (!intervals.some(([a, b]) => ev.seq > a && ev.seq < b)) continue;
      actions.push(ev);
    }
    const sessions = new Set(actions.map((e) => e.sessionId).filter((s) => typeof s === 'string'));
    eligible3.uses = actions.length;
    eligible3.sessions = sessions.size;
    if (actions.length < promotionCfg.minRealUses) return fail('insufficient_real_uses', { eligibility: eligible3, source });
    if (sessions.size < promotionCfg.minSessions) return fail('insufficient_sessions', { eligibility: eligible3, source });
    const sourceRef = eventRefFor(regEv, { ledgerId: g.ledgerId, workspaceId: g.workspaceId });
    return {
      ok: true,
      eligibility: eligible3,
      source,
      details: {
        name,
        definition: def,
        registrationEvent: regEv,
        uses: actions.length,
        sessions: sessions.size,
        target: { layer: 'global', scope: 'mode', modes: [name] },
        evidenceIds: [sourceRef],
      },
    };
  }

  return fail('invalid_target', { details: [`不支持的晋升 kind：${kind}`] });
}

function attemptKeyOf(kind, source, eligibility, target) {
  return sha256Tag(
    canonicalize({
      kind,
      'source.id': source.id,
      'source.sha256': source.sha256,
      eligibility: { oracle: eligibility.oracle, stable: eligibility.stable, uses: eligibility.uses, sessions: eligibility.sessions, workspaces: eligibility.workspaces, vetoed: eligibility.vetoed },
      target,
    }),
  );
}

// ---------------------------------------------------------------------------
// promotion 投影
// ---------------------------------------------------------------------------

export function projectPromotions(events) {
  const map = new Map();
  for (const ev of events) {
    const d = ev.data ?? {};
    if (typeof d.promotionId !== 'string') continue;
    if (!ev.type.startsWith('promotion.')) continue;
    if (!map.has(d.promotionId)) map.set(d.promotionId, { promotionId: d.promotionId, events: [], byType: {} });
    const p = map.get(d.promotionId);
    p.events.push({ seq: ev.seq, type: ev.type, event: ev });
    if (ev.type === 'promotion.failed') {
      p.byType.failed = ev;
      p.failedAttempts = (p.failedAttempts ?? 0) + 1;
    } else if (!p.byType[ev.type]) {
      p.byType[ev.type] = ev;
    }
  }
  const out = [];
  for (const p of map.values()) {
    const proposed = p.byType['promotion.proposed'];
    const accepted = p.byType['promotion.accepted'];
    const rejected = p.byType['promotion.rejected'];
    const adopted = p.byType['promotion.adopted'];
    const failed = p.byType['promotion.failed'];
    let state = 'proposed';
    if (adopted) state = 'adopted';
    else if (rejected) state = 'rejected';
    else if (failed) state = 'failed';
    else if (accepted) state = 'accepted';
    const d = proposed?.data ?? {};
    out.push({
      promotionId: p.promotionId,
      kind: d.kind ?? accepted?.data?.target?.kind ?? null,
      state,
      source: d.source ?? null,
      target: accepted?.data?.target ?? d.target ?? null,
      eligibility: accepted?.data?.eligibility ?? d.eligibility ?? null,
      scan: accepted?.data?.scan ?? rejected?.data?.scan ?? null,
      events: p.events.map((e) => ({ seq: e.seq, type: e.type })),
      globalRef: adopted?.data?.globalRef ?? null,
      globalRefs: adopted?.data?.globalRefs ?? null,
      attempts: p.failedAttempts ?? 0,
      vetoed: Boolean(d.eligibility?.vetoed),
      rejectedReason: rejected?.data?.reason ?? null,
      failedReason: failed?.data?.reason ?? null,
      proposedSeq: proposed?.seq ?? null,
      adoptedAt: adopted?.data?.adoptedAt ?? null,
      attemptKey: d.attemptKey ?? null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 晋升执行
// ---------------------------------------------------------------------------

function nowIso(now) {
  return nowIsoAt(now);
}
function nowIsoAt(now) {
  const v = typeof now === 'function' ? now() : now ?? Date.now();
  return new Date(v).toISOString();
}

function targetKindForRequest(kind) {
  return kind;
}

/** 解析 promote propose 的 target 串：tool:name@version | ui:... | experience:expId | mode:name。 */
export function parsePromotionTarget(str, payload = null) {
  if (isPlainObject(payload) && typeof payload.kind === 'string') {
    return { kind: payload.kind, ...(payload.id ? { id: payload.id } : {}), ...(payload.name ? { name: payload.name } : {}), ...(payload.version ? { version: payload.version } : {}) };
  }
  if (typeof str !== 'string') return null;
  const m = /^(tool|ui|experience|mode):(.+)$/.exec(str);
  if (!m) return null;
  const kind = m[1];
  const rest = m[2];
  if (kind === 'experience') return { kind, id: rest };
  if (kind === 'mode') return { kind, name: rest };
  const at = rest.lastIndexOf('@');
  if (at <= 0) return null;
  return { kind, name: rest.slice(0, at), version: rest.slice(at + 1) };
}

function targetFromCandidate(kind, details, target) {
  if (kind === 'tool' || kind === 'ui') return { kind, name: target.name, version: target.version };
  if (kind === 'experience') return { kind, id: target.id };
  if (kind === 'mode') return { kind, name: target.name };
  return target;
}

/** 全局实体写入（锁内），返回 {globalRef, globalRefs}。 */
function writeGlobalEntity({ writer, kind, evalResult, promotionId, scan, config, now, workspaceId, sourceLedgerId, originRunId }) {
  const g = { ledgerId: writer.ledgerId };
  const scanBrief = { ok: true, ruleVersion: scan.ruleVersion, findingsHash: scan.findingsHash };
  const originBase = {
    type: 'promotion',
    promotionId,
    workspaceId,
    sourceLedgerId,
    originRunId: originRunId ?? null,
  };
  const details = evalResult.details;
  const source = evalResult.source;
  if (kind === 'tool') {
    const { tool, version, verification } = details;
    const origin = {
      ...originBase,
      sourceId: source.id,
      sourceHash: source.sha256,
      sourceRef: source.ref,
      verification,
      scan: scanBrief,
    };
    const modes = [...(details.target.modes ?? [])];
    const data = {
      tool,
      version,
      from: null,
      to: 'stable',
      reason: 'promotion',
      layer: 'global',
      scope: details.target.scope,
      modes,
      modeBinding: modes.length ? modes.slice().sort(compareCodePoints).join(',') : '',
      manifestSha256: details.manifestSha256,
      filesSha256: details.filesSha256,
      snapshotSha256: details.snapshotSha256,
      changeId: null,
      verificationId: null,
      origin,
    };
    const ev = writer.appendGlobal('tool.lifecycle', data, { kind: 'kernel', id: 'global' });
    return { globalRef: { ledger: 'global', ledgerId: writer.ledgerId, id: ev.id, seq: ev.seq, hash: ev.hash } };
  }
  if (kind === 'ui') {
    const { plugin, version, verification } = details;
    const origin = {
      ...originBase,
      sourceId: source.id,
      sourceHash: source.sha256,
      sourceRef: source.ref,
      verification,
      scan: scanBrief,
    };
    const refOf = (ev) => ({ ledger: 'global', ledgerId: writer.ledgerId, id: ev.id, seq: ev.seq, hash: ev.hash });
    const existing = writer.findByPromotionId(promotionId);
    const findRole = (role) => existing.find((x) => x.role === role)?.event ?? null;
    let lifeEv = findRole('lifecycle');
    let enEv = findRole('enabled');
    if (!lifeEv) {
      lifeEv = writer.appendGlobal(
        'plugin.lifecycle',
        {
          plugin,
          kind: 'ui',
          version,
          from: null,
          to: 'stable',
          reason: 'promotion',
          layer: 'global',
          manifestSha256: details.manifestSha256,
          filesSha256: details.filesSha256,
          snapshotSha256: details.snapshotSha256,
          changeId: null,
          verificationId: null,
          origin,
        },
        { kind: 'kernel', id: 'plugins' },
      );
    }
    if (!enEv) {
      enEv = writer.appendGlobal(
        'plugin.enabled',
        { plugin, kind: 'ui', version, layer: 'global', reason: 'promotion', origin },
        { kind: 'kernel', id: 'plugins' },
      );
    }
    return { globalRef: refOf(lifeEv), globalRefs: [refOf(lifeEv), refOf(enEv)] };
  }
  if (kind === 'experience') {
    const d = details.recordEvent.data;
    const origin = {
      ...originBase,
      sourceId: source.id,
      sourceHash: source.sha256,
      sourceRef: source.ref,
      evidenceRefs: details.evidenceRefs,
      scan: scanBrief,
    };
    const expId = `exp-${writer.ledgerPrefix}-${crypto.randomBytes(4).toString('hex')}`;
    const contentBase = {
      title: d.title ?? '',
      text: d.text ?? '',
      kind: d.kind ?? 'recipe',
      tags: [...(Array.isArray(d.tags) ? d.tags : [])],
      evidenceIds: details.evidenceIds,
      modes: [...(Array.isArray(d.modes) ? d.modes : [])],
      refs: isPlainObject(d.refs) ? d.refs : {},
    };
    const contentSha = sha256Tag(canonicalize({ title: contentBase.title, text: contentBase.text, kind: contentBase.kind, tags: [...contentBase.tags].sort(compareCodePoints), evidenceIds: [...contentBase.evidenceIds].map(canonicalize).sort(compareCodePoints), modes: [...contentBase.modes].sort(compareCodePoints), refs: contentBase.refs }));
    const data = {
      experienceId: expId,
      title: contentBase.title,
      text: contentBase.text,
      kind: contentBase.kind,
      tags: contentBase.tags,
      modes: contentBase.modes,
      layer: 'global',
      scope: 'global',
      inject: d.inject === 'index-only' || d.kind === 'auto-change' ? 'index-only' : 'normal',
      refs: contentBase.refs,
      evidenceIds: contentBase.evidenceIds,
      evidenceScope: 'external',
      sourceContentSha256: details.sourceContentSha256,
      dedupeSha256: details.dedupeSha256,
      contentSha256: contentSha,
      origin,
      createdAt: nowIso(now),
    };
    const ev = writer.appendGlobal('experience.recorded', data, { kind: 'kernel', id: 'global' });
    return { globalRef: { ledger: 'global', ledgerId: writer.ledgerId, id: ev.id, seq: ev.seq, hash: ev.hash } };
  }
  if (kind === 'mode') {
    const def = details.definition;
    const origin = {
      ...originBase,
      sourceId: source.id,
      sourceHash: source.sha256,
      sourceRef: source.ref,
      scan: scanBrief,
    };
    const modeId = `mod-${writer.ledgerPrefix}-${crypto.randomBytes(4).toString('hex')}`;
    const data = {
      modeId,
      name: def.name,
      description: def.description ?? '',
      layer: 'global',
      extends: [...(def.extends ?? [])],
      tags: [...(def.tags ?? [])],
      definitionSha256: def.definitionSha256 ?? source.sha256,
      origin,
      createdAt: nowIso(now),
    };
    const ev = writer.appendGlobal('mode.registered', data, { kind: 'kernel', id: 'global' });
    return { globalRef: { ledger: 'global', ledgerId: writer.ledgerId, id: ev.id, seq: ev.seq, hash: ev.hash } };
  }
  throw new StartupError(`不支持的全局实体类型：${kind}`, 'PROMOTION_INVALID');
}

function cleanupTempToolDirs(rsiHome, promotionId) {
  try {
    const toolsDir = assertSafeGlobalSubpath(rsiHome, 'tools');
    let toolsStat = null;
    try {
      toolsStat = fs.lstatSync(toolsDir);
    } catch (err) {
      if (err?.code !== 'ENOENT') return;
    }
    if (!toolsStat || !toolsStat.isDirectory()) return;
    for (const ent of fs.readdirSync(toolsDir, { withFileTypes: true })) {
      const name = ent.name;
      const nameAbs = path.join(toolsDir, name);
      let nst;
      try {
        nst = fs.lstatSync(nameAbs);
      } catch {
        continue;
      }
      if (nst.isSymbolicLink() || !nst.isDirectory()) continue;
      const versions = path.join(toolsDir, name, 'versions');
      let vst;
      try {
        vst = fs.lstatSync(versions);
      } catch {
        continue;
      }
      if (vst.isSymbolicLink() || !vst.isDirectory()) continue;
      for (const child of fs.readdirSync(versions, { withFileTypes: true })) {
        const d = child.name;
        if (!d.startsWith(`.tmp-${promotionId}-`)) continue;
        const abs = path.join(versions, d);
        try {
          const cst = fs.lstatSync(abs);
          if (cst.isSymbolicLink() || !cst.isDirectory()) continue;
          try {
            fs.rmSync(abs, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/** 工具版本文件复制（临时目录 + 校验 + rename；失败清理）。 */
function materializeGlobalTool({ rsiHome, sourceDir, name, version, promotionId, expected, renew = null }) {
  const targetDir = globalToolVersionDir(rsiHome, name, version);
  const versionsRoot = path.dirname(targetDir);
  // 逐级检查 RSI_HOME/tools/<name>/versions 已存在组件，拒绝符号链接/junction 越界。
  assertSafeGlobalSubpath(rsiHome, 'tools', name, 'versions');
  fs.mkdirSync(versionsRoot, { recursive: true });
  const scan = scanToolDirectory(sourceDir, { skipRootManifest: false });
  if (!scan.ok) throw Object.assign(new Error(`源工具目录不合法：${scan.errors.join('；')}`), { code: 'GLOBAL_WRITE_FAILED' });
  const tmpDir = path.join(versionsRoot, `.tmp-${promotionId}-${crypto.randomBytes(4).toString('hex')}`);
  const keepLease = () => {
    if (typeof renew !== 'function') return;
    if (renew() === false) throw Object.assign(new Error('全局锁租约在复制期间丢失'), { code: 'GLOBAL_LOCK_LOST' });
  };
  let committed = false;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const [rel, abs] of [...scan.files.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
      const buf = fs.readFileSync(abs);
      const dest = path.join(tmpDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const fd = fs.openSync(dest, 'w');
      try {
        fs.writeFileSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      keepLease();
    }
    keepLease();
    // 复制后按 manifest 重算哈希，必须与源快照一致
    const vd = verifyVersionDir({ ws: path.dirname(path.dirname(path.dirname(tmpDir))), name, version, dir: tmpDir, checkDependencies: false, expected: { manifestSha256: expected.manifestSha256, filesSha256: expected.filesSha256 } });
    if (!vd.ok) {
      throw Object.assign(new Error(`复制后的工具哈希校验失败：${vd.errors?.join('；') ?? vd.reason}`), { code: 'GLOBAL_WRITE_FAILED' });
    }
    if (fs.existsSync(targetDir)) {
      const tst = fs.lstatSync(targetDir);
      if (tst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局版本目标是符号链接：${targetDir}`);
      const existing = verifyVersionDir({ ws: rsiHome, name, version, dir: targetDir, checkDependencies: false });
      if (!existing.ok || existing.manifestSha256 !== expected.manifestSha256 || existing.filesSha256 !== expected.filesSha256) {
        throw Object.assign(new Error(`全局版本目录已存在且内容不同：${name}@${version}`), { code: 'GLOBAL_VERSION_CONFLICT' });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      committed = true;
      return { targetDir, reused: true };
    }
    fs.renameSync(tmpDir, targetDir);
    committed = true;
    try {
      const fd = fs.openSync(versionsRoot, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* 目录 fsync 不支持 */
    }
    return { targetDir, reused: false };
  } finally {
    if (!committed) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/** UI 插件版本文件复制（临时目录 + verifyUiVersionDir + rename；失败清理）。 */
function materializeGlobalUi({ rsiHome, sourceDir, name, version, promotionId, expected, renew = null }) {
  const targetDir = uiVersionDirFor({ rsiHome, name, version, layer: 'global' });
  const versionsRoot = path.dirname(targetDir);
  assertSafeGlobalSubpath(rsiHome, 'plugins', 'ui', name, 'versions');
  fs.mkdirSync(versionsRoot, { recursive: true });
  const scan = scanToolDirectory(sourceDir, { skipRootManifest: false });
  if (!scan.ok) throw Object.assign(new Error(`源 UI 插件目录不合法：${scan.errors.join('；')}`), { code: 'GLOBAL_WRITE_FAILED' });
  const tmpDir = path.join(versionsRoot, `.tmp-${promotionId}-${crypto.randomBytes(4).toString('hex')}`);
  const keepLease = () => {
    if (typeof renew !== 'function') return;
    if (renew() === false) throw Object.assign(new Error('全局锁租约在复制期间丢失'), { code: 'GLOBAL_LOCK_LOST' });
  };
  let committed = false;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const [rel, abs] of [...scan.files.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
      const buf = fs.readFileSync(abs);
      const dest = path.join(tmpDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const fd = fs.openSync(dest, 'w');
      try {
        fs.writeFileSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      keepLease();
    }
    keepLease();
    const vd = verifyUiVersionDir({ dir: tmpDir, name, version, layer: 'global' });
    if (!vd.ok) {
      throw Object.assign(new Error(`复制后的 UI 插件哈希校验失败：${vd.errors?.join('；') ?? vd.reason}`), { code: 'GLOBAL_WRITE_FAILED' });
    }
    if (
      vd.integrity.manifestSha256 !== expected.manifestSha256 ||
      vd.integrity.filesSha256 !== expected.filesSha256 ||
      (expected.snapshotSha256 && vd.integrity.snapshotSha256 !== expected.snapshotSha256)
    ) {
      throw Object.assign(new Error(`复制后的 UI 插件哈希与源快照不一致：${name}@${version}`), { code: 'GLOBAL_WRITE_FAILED' });
    }
    if (fs.existsSync(targetDir)) {
      const tst = fs.lstatSync(targetDir);
      if (tst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局版本目标是符号链接：${targetDir}`);
      const existing = verifyUiVersionDir({ dir: targetDir, name, version, layer: 'global' });
      if (
        !existing.ok ||
        existing.integrity.manifestSha256 !== expected.manifestSha256 ||
        existing.integrity.filesSha256 !== expected.filesSha256
      ) {
        throw Object.assign(new Error(`全局 UI 插件版本目录已存在且内容不同：${name}@${version}`), { code: 'GLOBAL_VERSION_CONFLICT' });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      committed = true;
      return { targetDir, reused: true };
    }
    fs.renameSync(tmpDir, targetDir);
    committed = true;
    try {
      const fd = fs.openSync(versionsRoot, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* 目录 fsync 不支持 */
    }
    return { targetDir, reused: false };
  } finally {
    if (!committed) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 执行一次晋升（写 proposed → 评估/扫描 → 持全局锁冲突检查/接受/写全局 → 释放 → adopted）。
 * context: {ws, ledger, emit, events: ()=>events, config, globalLayer, sourceTarget, reason, origin, trigger, now, sessionId, runId, existingPromotionId}
 */
export async function attemptPromotion(ctx) {
  const { ws, emit, config, sourceTarget, reason, origin, trigger, now } = ctx;
  if (!globalLayerEnabled(config)) return { ok: false, reason: 'global_disabled' };
  const eventsNow = typeof ctx.events === 'function' ? ctx.events : () => ctx.ledger.readAll();
  const events = eventsNow();
  const g = genesisInfo(events);
  if (g.kind === 'fork') return { ok: false, reason: 'promotion_forbidden_in_fork', fork: true };
  if (g.kind !== 'workspace') return { ok: false, reason: 'promotion_forbidden_in_fork' };
  const promotionCfg = normalizePromotionConfig(config?.promotion ?? {});
  const rsiHome = config?.rsiHome;
  const target = sourceTarget;
  const kind = target.kind;
  const nowIsoStr = nowIso(now);
  const emitPromo = (type, data) => emit(type, data, { sessionId: ctx.sessionId, runId: ctx.runId, fsync: true, actor: { kind: 'kernel', id: 'main' } });

  // 解析源
  let evalRes;
  try {
    evalRes = evaluateCandidate({ kind, target, events, globalLayer: ctx.globalLayer ?? null, config, ws });
  } catch (err) {
    evalRes = { ok: false, reason: 'invalid_target', eligibility: null, details: [err.message] };
  }
  const proposedData = (pid) => {
    const fallbackSource = {
      layer: 'workspace',
      id: kind === 'experience' ? target.id : kind === 'mode' ? target.name : `${kind}:${target.name}@${target.version}`,
      sha256: null,
      ledgerId: g.ledgerId,
      workspaceId: g.workspaceId,
      ref: null,
    };
    const source = evalRes.source ?? fallbackSource;
    const el = evalRes.eligibility ?? { oracle: false, stable: false, uses: 0, sessions: 0, workspaces: 1, vetoed: false };
    const targetDesc = evalRes.details?.target ?? { layer: 'global', scope: kind === 'mode' ? 'mode' : 'global', modes: kind === 'mode' ? [target.name] : [] };
    const attemptKey = attemptKeyOf(kind, source, el, targetDesc);
    return {
      promotionId: pid,
      kind,
      source,
      target: targetDesc,
      eligibility: el,
      evidenceIds: evalRes.details?.evidenceIds ?? [],
      reason: reason ?? origin?.reason ?? null,
      origin: origin ?? { type: trigger ?? 'auto' },
      attemptKey,
      createdAt: nowIsoStr,
    };
  };

  let promotionId = ctx.existingPromotionId ?? null;
  if (!promotionId) {
    // 同一源条目已有 adopted 则跳过；仍在 proposed/accepted 的复用
    const promos = projectPromotions(events);
    const fallbackSourceId = kind === 'experience' ? target.id : kind === 'mode' ? target.name : `${kind}:${target.name}@${target.version}`;
    const sourceSha = evalRes.source?.sha256 ?? null;
    const adoptedSame = promos.find(
      (p) =>
        p.state === 'adopted' &&
        p.kind === kind &&
        (p.source?.id === fallbackSourceId || p.source?.id === evalRes.source?.id || (kind === 'experience' && p.source?.id === target.id)) &&
        (!sourceSha || p.source?.sha256 === sourceSha),
    );
    if (adoptedSame) {
      // 已有全局引用：不写任何新事件
      return { ok: true, alreadyPromoted: true, promotionId: adoptedSame.promotionId, globalRef: adoptedSame.globalRef, state: 'adopted' };
    }
    const proposedDraft = proposedData('tmp');
    const pending = promos.find(
      (p) => (p.state === 'proposed' || p.state === 'accepted' || p.state === 'failed') && p.kind === kind && p.source?.id === proposedDraft.source.id && p.source?.sha256 === proposedDraft.source.sha256,
    );
    if (pending) {
      // 复用未决/failed 的同一 promotionId（failed 只由对账/同 id 重试，不新建 id 绕过 maxAttempts）
      promotionId = pending.promotionId;
      return await resumePromotion({ ...ctx, promotionId, evalRes });
    }
    for (let i = 0; i < 100; i += 1) {
      const candidate = `prm-${g.ledgerPrefix}-${crypto.randomBytes(4).toString('hex')}`;
      if (!events.some((e) => e.data?.promotionId === candidate)) {
        promotionId = candidate;
        break;
      }
    }
    emitPromo('promotion.proposed', proposedData(promotionId));
  }

  return await resumePromotion({ ...ctx, promotionId, evalRes });
}

/**
 * proposed 之后：评估（已评估则复用）→ 扫描 → 持全局锁 → accepted → 全局写 → adopted。
 * 幂等：始终先查全局 origin.promotionId 与工作区已有事件。
 */
export async function resumePromotion(ctx) {
  const { ws, emit, config, promotionId } = ctx;
  if (!globalLayerEnabled(config)) return { ok: false, promotionId, reason: 'global_disabled' };
  const eventsNow = typeof ctx.events === 'function' ? ctx.events : () => ctx.ledger.readAll();
  const promotionCfg = normalizePromotionConfig(config?.promotion ?? {});
  const rsiHome = config?.rsiHome;
  const nowIsoStr = nowIso(ctx.now);
  const emitPromo = (type, data) => emit(type, data, { sessionId: ctx.sessionId, runId: ctx.runId, fsync: true, actor: { kind: 'kernel', id: 'main' } });
  let events = eventsNow();
  const g = genesisInfo(events);
  if (g.kind !== 'workspace') return { ok: false, reason: 'promotion_forbidden_in_fork' };
  const proposed = [...events].reverse().find((e) => e.type === 'promotion.proposed' && e.data?.promotionId === promotionId);
  if (!proposed) return { ok: false, reason: 'not_found' };
  const accepted = events.find((e) => e.type === 'promotion.accepted' && e.data?.promotionId === promotionId);
  const adopted = events.find((e) => e.type === 'promotion.adopted' && e.data?.promotionId === promotionId);
  const rejected = events.find((e) => e.type === 'promotion.rejected' && e.data?.promotionId === promotionId);
  if (adopted) return { ok: true, promotionId, globalRef: adopted.data.globalRef, state: 'adopted' };
  if (rejected) return { ok: false, promotionId, reason: rejected.data.reason, state: 'rejected' };
  if (!isPlainObject(ctx.evalRes)) {
    const s = proposed.data?.source ?? {};
    const kind = proposed.data?.kind;
    const target =
      kind === 'experience'
        ? { kind, id: s.id }
        : kind === 'mode'
          ? { kind, name: proposed.data?.target?.modes?.[0] ?? s.id }
          : kind === 'tool' || kind === 'ui'
            ? { kind, name: String(s.id).replace(/^[^:]+:/, '').replace(/@[^@]+$/, ''), version: String(s.id).split('@').pop() }
            : {};
    ctx = { ...ctx, evalRes: evaluateCandidate({ kind, target, events, globalLayer: ctx.globalLayer ?? null, config, ws }) };
  }
  const evalRes = ctx.evalRes;
  const kind = proposed.data.kind;
  const source = evalRes.source ?? proposed.data.source;
  const targetDesc = evalRes.details?.target ?? proposed.data.target;
  if (!evalRes.ok) {
    // 终态：proposed 后评估失败，或 accepted 后对账发现源已失效（契约 §4.1/§4.9 例外），
    // 都必须写 promotion.rejected 收口，不能永久停在 accepted。
    emitPromo('promotion.rejected', {
      promotionId,
      reason: evalRes.reason,
      decidedBy: 'kernel',
      createdAt: nowIsoStr,
      ...(evalRes.details ? { details: evalRes.details } : {}),
      ...(evalRes.eligibility ? { eligibility: evalRes.eligibility } : {}),
      ...(accepted ? { phase: 'reconcile' } : {}),
    });
    return { ok: false, promotionId, reason: evalRes.reason, state: 'rejected' };
  }

  // 敏感扫描（在写 accepted 前）
  let scan;
  try {
    if (kind === 'tool' || kind === 'ui') {
      const srcDir =
        kind === 'tool'
          ? path.join(path.resolve(ws), '.rsi', 'tools', evalRes.details.tool, 'versions', evalRes.details.version)
          : path.join(path.resolve(ws), '.rsi', 'plugins', 'ui', evalRes.details.plugin, 'versions', evalRes.details.version);
      const r = scanToolDir(srcDir, promotionCfg.scan);
      if (r.scanError) throw new Error(r.scanError);
      if (r.limitExceeded) {
        emitPromo('promotion.rejected', { promotionId, reason: 'scan_limit_exceeded', details: { reason: r.reason }, scan: r.scan, decidedBy: 'kernel', createdAt: nowIsoStr });
        return { ok: false, promotionId, reason: 'scan_limit_exceeded', state: 'rejected' };
      }
      scan = r.scan;
    } else if (kind === 'experience') {
      const d = evalRes.details.recordEvent.data;
      const r = scanFields('experience', { title: d.title ?? '', text: d.text ?? '', kind: d.kind ?? '', tags: d.tags ?? [], refs: d.refs ?? {} }, promotionCfg.scan);
      if (r.limitExceeded) {
        emitPromo('promotion.rejected', { promotionId, reason: 'scan_limit_exceeded', details: { reason: r.reason }, scan: r.scan, decidedBy: 'kernel', createdAt: nowIsoStr });
        return { ok: false, promotionId, reason: 'scan_limit_exceeded', state: 'rejected' };
      }
      scan = r;
    } else if (kind === 'mode') {
      const d = evalRes.details.definition;
      const r = scanFields('mode', { name: d.name, description: d.description ?? '', tags: d.tags ?? [], extends: d.extends ?? [] }, promotionCfg.scan);
      if (r.limitExceeded) {
        emitPromo('promotion.rejected', { promotionId, reason: 'scan_limit_exceeded', details: { reason: r.reason }, scan: r.scan, decidedBy: 'kernel', createdAt: nowIsoStr });
        return { ok: false, promotionId, reason: 'scan_limit_exceeded', state: 'rejected' };
      }
      scan = r;
    } else {
      emitPromo('promotion.rejected', { promotionId, reason: 'invalid_target', scan: { ok: false, ruleVersion: SCAN_RULE_VERSION, scannedBytes: 0, files: 0, findings: [], findingsTruncated: false, findingsHash: sha256Tag(canonicalize([])) }, decidedBy: 'kernel', createdAt: nowIsoStr });
      return { ok: false, promotionId, reason: 'invalid_target', state: 'rejected' };
    }
  } catch (err) {
    emitPromo('promotion.rejected', { promotionId, reason: 'scan_limit_exceeded', details: { error: err.message }, decidedBy: 'kernel', createdAt: nowIsoStr });
    return { ok: false, promotionId, reason: 'scan_limit_exceeded', state: 'rejected' };
  }
  if (!scan.ok) {
    emitPromo('promotion.rejected', { promotionId, reason: 'sensitive_scan_hit', scan, decidedBy: 'kernel', createdAt: nowIsoStr });
    return { ok: false, promotionId, reason: 'sensitive_scan_hit', state: 'rejected' };
  }

  // 全局阶段：锁内冲突检查 → accepted → 全局写
  let lock;
  try {
    lock = acquireGlobalLock({ rsiHome, leaseMs: promotionCfg.lockLeaseMs, waitMs: promotionCfg.lockWaitMs });
  } catch (err) {
    if (err instanceof GlobalLockBusyError) {
      // 不写终态；保留 proposed 供对账重试
      return { ok: false, promotionId, reason: 'global_lock_busy', pending: true, state: accepted ? 'accepted' : 'proposed' };
    }
    emitPromo('promotion.failed', { promotionId, reason: err?.code === 'GLOBAL_LOCK_LOST' ? 'global_lock_lost' : 'global_write_failed', phase: 'global_write', attempt: 1, retryable: true, detail: err.message, failedAt: nowIsoStr });
    return { ok: false, promotionId, reason: 'global_write_failed', state: 'failed' };
  }
  let globalResult = null;
  let phase = 'lock';
  let acceptedWritten = Boolean(accepted);
  try {
    const writer = openGlobalLedgerLocked({ rsiHome, lock, now: ctx.now });
    const existing = writer.findByPromotionId(promotionId);
    if (existing.length > 0) {
      // 幂等：不重复写全局；补 accepted（极端恢复）与 adopted
      if (!accepted) emitPromo('promotion.accepted', { promotionId, sourceHash: source.sha256, eligibility: evalRes.eligibility, scan, decidedBy: 'kernel', target: targetDesc, createdAt: nowIsoStr });
      acceptedWritten = true;
      if (kind === 'ui') {
        // 两步事件按 (promotionId, role) 幂等补写：崩溃在 lifecycle/enabled 之间也能补齐。
        globalResult = writeGlobalEntity({
          writer,
          kind,
          evalResult: evalRes,
          promotionId,
          scan,
          config,
          now: ctx.now,
          workspaceId: g.workspaceId,
          sourceLedgerId: g.ledgerId,
          originRunId: proposed.data?.origin?.originRunId ?? null,
        });
      } else {
        const primary = existing.find((x) => x.role === 'primary') ?? existing[0];
        globalResult = {
          globalRef: { ledger: 'global', ledgerId: writer.ledgerId, id: primary.event.id, seq: primary.event.seq, hash: primary.event.hash },
          globalRefs: existing.length > 1 ? existing.map((x) => ({ ledger: 'global', ledgerId: writer.ledgerId, id: x.event.id, seq: x.event.seq, hash: x.event.hash })) : null,
        };
      }
      phase = 'global_done';
    } else {
      // 冲突检查
      let conflict = null;
      if (kind === 'tool' || kind === 'ui') {
        const hit = writer.lookupEntity({
          kind,
          name: kind === 'tool' ? evalRes.details.tool : evalRes.details.plugin,
          version: evalRes.details.version,
        });
        if (hit.exists) {
          const same = hit.item.snapshotSha256 && hit.item.snapshotSha256 === evalRes.source.sha256;
          conflict = { reason: same ? 'already_promoted' : 'global_version_conflict', existingRef: hit.ref ?? null };
        }
      } else if (kind === 'experience') {
        const hit = writer.lookupEntity({ kind: 'experience', dedupeSha256: evalRes.details.dedupeSha256 });
        if (hit.exists) conflict = { reason: 'duplicate_content', existingRef: hit.ref ?? null };
      } else if (kind === 'mode') {
        const hit = writer.lookupEntity({ kind: 'mode', name: evalRes.details.name });
        if (hit.exists && hit.active) {
          const same = hit.item.definitionSha256 && hit.item.definitionSha256 === evalRes.source.sha256;
          conflict = { reason: same ? 'already_promoted' : 'global_mode_exists', existingRef: hit.ref ?? null };
        }
      }
      if (conflict) {
        lock.release();
        lock = null;
        emitPromo('promotion.rejected', { promotionId, reason: conflict.reason, ...(conflict.existingRef ? { existingRef: conflict.existingRef } : {}), decidedBy: 'kernel', createdAt: nowIsoStr });
        return { ok: false, promotionId, reason: conflict.reason, state: 'rejected' };
      }
      if (!accepted) {
        emitPromo('promotion.accepted', { promotionId, sourceHash: source.sha256, eligibility: evalRes.eligibility, scan, decidedBy: 'kernel', target: targetDesc, createdAt: nowIsoStr });
        acceptedWritten = true;
      }
      phase = 'global_write';
      if (kind === 'tool') {
        materializeGlobalTool({
          rsiHome,
          sourceDir: path.join(path.resolve(ws), '.rsi', 'tools', evalRes.details.tool, 'versions', evalRes.details.version),
          name: evalRes.details.tool,
          version: evalRes.details.version,
          promotionId,
          expected: { manifestSha256: evalRes.details.manifestSha256, filesSha256: evalRes.details.filesSha256 },
          renew: () => lock.renew(),
        });
      } else if (kind === 'ui') {
        materializeGlobalUi({
          rsiHome,
          sourceDir: path.join(path.resolve(ws), '.rsi', 'plugins', 'ui', evalRes.details.plugin, 'versions', evalRes.details.version),
          name: evalRes.details.plugin,
          version: evalRes.details.version,
          promotionId,
          expected: {
            manifestSha256: evalRes.details.manifestSha256,
            filesSha256: evalRes.details.filesSha256,
            snapshotSha256: evalRes.details.snapshotSha256,
          },
          renew: () => lock.renew(),
        });
      }
      const written = writeGlobalEntity({
        writer,
        kind,
        evalResult: evalRes,
        promotionId,
        scan,
        config,
        now: ctx.now,
        workspaceId: g.workspaceId,
        sourceLedgerId: g.ledgerId,
        originRunId: proposed.data?.origin?.originRunId ?? null,
      });
      globalResult = written;
      phase = 'global_done';
    }
  } catch (err) {
    try {
      if (lock) lock.release();
    } catch {
      /* ignore */
    }
    lock = null;
    cleanupTempToolDirs(rsiHome, promotionId);
    if (phase === 'global_done') return { ok: false, promotionId, reason: 'global_write_failed', detail: err.message };
    const code = err?.code;
    if (acceptedWritten) {
      const maxAttempts = promotionCfg.maxAttempts;
      const failedCount = events.filter((e) => e.type === 'promotion.failed' && e.data?.promotionId === promotionId).length;
      const attempt = failedCount + 1;
      const reason =
        code === 'GLOBAL_LOCK_LOST'
          ? 'global_lock_lost'
          : code === 'GLOBAL_STORE_CORRUPT'
            ? 'global_store_corrupt'
            : code === 'GLOBAL_VERSION_CONFLICT'
              ? 'global_version_conflict'
              : code === 'GLOBAL_PATH_UNSAFE'
                ? 'global_path_unsafe'
                : 'global_write_failed';
      emitPromo('promotion.failed', { promotionId, reason, phase: 'global_write', attempt, retryable: attempt < maxAttempts, detail: err?.message ?? String(err), failedAt: nowIsoStr });
      if (attempt >= maxAttempts) emitPromo('promotion.rejected', { promotionId, reason, decidedBy: 'kernel', createdAt: nowIsoStr });
      return { ok: false, promotionId, reason, state: 'failed' };
    }
    // accepted 未写：保留 proposed 状态（可对账）
    return { ok: false, promotionId, reason: code === 'GLOBAL_LOCK_BUSY' ? 'global_lock_busy' : 'global_write_failed', pending: true, detail: err?.message };
  }
  if (lock) {
    try {
      lock.release();
    } catch {
      /* ignore */
    }
  }
  cleanupTempToolDirs(rsiHome, promotionId);
  const adoptedData = {
    promotionId,
    globalRef: globalResult.globalRef,
    ...(globalResult.globalRefs ? { globalRefs: globalResult.globalRefs } : {}),
    scan: { ok: true, ruleVersion: scan.ruleVersion, findingsHash: scan.findingsHash },
    eligibility: evalRes.eligibility,
    adoptedAt: nowIsoStr,
  };
  emitPromo('promotion.adopted', adoptedData);
  return { ok: true, promotionId, globalRef: globalResult.globalRef, state: 'adopted' };
}

/**
 * 启动对账 + 自动扫描（契约 §4.8/§4.9）。仅 workspace 账本；返回统计。
 */
export async function runPromotionMaintenance(ctx) {
  const { ledger, emit, config } = ctx;
  if (!globalLayerEnabled(config)) return { skipped: 'disabled', adopted: 0, retried: 0, scanned: 0 };
  const eventsNow = typeof ctx.events === 'function' ? ctx.events : () => ledger.readAll();
  let events = eventsNow();
  const g = genesisInfo(events);
  if (g.kind !== 'workspace') return { skipped: 'fork', adopted: 0, retried: 0, scanned: 0 };
  const cfg = normalizePromotionConfig(config?.promotion ?? {});
  let stats = { adopted: 0, retried: 0, scanned: 0 };
  const emitPromo = (type, data) => emit(type, data, { sessionId: ctx.sessionId, runId: ctx.runId, fsync: true, actor: { kind: 'kernel', id: 'main' } });

  // ---- 对账 ----
  const promos = projectPromotions(events);
  for (const p of promos) {
    if (p.state === 'adopted' || p.state === 'rejected') continue;
    const proposed = events.find((e) => e.type === 'promotion.proposed' && e.data?.promotionId === p.promotionId);
    const acceptedEv = events.find((e) => e.type === 'promotion.accepted' && e.data?.promotionId === p.promotionId);
    const failedEvs = events.filter((e) => e.type === 'promotion.failed' && e.data?.promotionId === p.promotionId);
    const lastFailed = failedEvs[failedEvs.length - 1] ?? null;
    const kind = proposed?.data?.kind;
    const src = proposed?.data?.source ?? {};
    const target =
      kind === 'experience'
        ? { kind, id: src.id }
        : kind === 'mode'
          ? { kind, name: proposed?.data?.target?.modes?.[0] ?? src.id }
          : kind === 'tool' || kind === 'ui'
            ? { kind, name: String(src.id).replace(/^[^:]+:/, '').replace(/@[^@]+$/, ''), version: String(src.id).split('@').pop() }
            : {};
    const vetoed = vetoHit(events, {
      kind,
      id: src.id,
      name: target.name,
      version: target.version,
      promotionId: p.promotionId,
    });
    if (lastFailed && lastFailed.data?.retryable === false) {
      emitPromo('promotion.rejected', { promotionId: p.promotionId, reason: lastFailed.data.reason ?? 'global_write_failed', decidedBy: 'kernel', createdAt: nowIso(ctx.now) });
      continue;
    }
    if (lastFailed && (lastFailed.data?.attempt ?? 0) >= cfg.maxAttempts) {
      emitPromo('promotion.rejected', { promotionId: p.promotionId, reason: lastFailed.data.reason ?? 'global_write_failed', decidedBy: 'kernel', createdAt: nowIso(ctx.now) });
      continue;
    }
    if (vetoed) {
      if (!acceptedEv) emitPromo('promotion.rejected', { promotionId: p.promotionId, reason: 'human_vetoed', decidedBy: 'kernel', createdAt: nowIso(ctx.now) });
      else {
        // 已 accepted 未写全局：取消
        emitPromo('promotion.rejected', { promotionId: p.promotionId, reason: 'human_vetoed', decidedBy: 'kernel', createdAt: nowIso(ctx.now) });
      }
      continue;
    }
    if (p.state === 'proposed' || p.state === 'failed') {
      // 重试：先查全局是否已写
      const res = await retryReconcile({ ...ctx, promotionId: p.promotionId, target, proposed, acceptedEv, lastFailed });
      if (res.adopted) stats.adopted += 1;
      else stats.retried += 1;
    } else if (p.state === 'accepted') {
      const res = await retryReconcile({ ...ctx, promotionId: p.promotionId, target, proposed, acceptedEv, lastFailed });
      if (res.adopted) stats.adopted += 1;
      else stats.retried += 1;
    }
    events = eventsNow();
  }

  // ---- 已 adopted 的工作区 veto → 在全局层写退休/回滚（幂等；P1-12 / 契约 §4.7）----
  {
    events = eventsNow();
    const vetoEvents = events.filter((e) => e.type === 'human.veto');
    for (const p of projectPromotions(events)) {
      if (p.state !== 'adopted' || !p.source) continue;
      const matched = [...vetoEvents].reverse().find((v) => {
        const t = v.data?.target ?? {};
        if (t.type === 'promotion' && t.id === p.promotionId) return true;
        if (p.kind === 'tool' && t.type === 'tool') {
          const m = /^tool:(.+)@([^@]+)$/.exec(String(p.source.id ?? ''));
          if (!m) return false;
          return t.name === m[1] && (!t.version || t.version === m[2]);
        }
        if (p.kind === 'experience' && t.type === 'experience' && t.id === p.source.id) return true;
        if (p.kind === 'mode' && t.type === 'mode') {
          return t.name === (p.target?.modes?.[0] ?? p.source.id);
        }
        return false;
      });
      if (!matched) continue;
      const commandId = matched.data?.commandId ?? null;
      let target = null;
      if (p.kind === 'tool') {
        const m = /^tool:(.+)@([^@]+)$/.exec(String(p.source.id ?? ''));
        if (m) target = { name: m[1], version: m[2] };
      } else if (p.kind === 'experience') {
        target = { id: p.source.id };
      } else if (p.kind === 'mode') {
        target = { name: p.target?.modes?.[0] ?? p.source.id };
      }
      if (!target || !config?.rsiHome) continue;
      try {
        withGlobalWriter({
          rsiHome: config.rsiHome,
          waitMs: cfg.lockWaitMs,
          leaseMs: cfg.lockLeaseMs,
          mutate: (writer) =>
            globalRetireTarget({
              writer,
              kind: p.kind,
              target,
              reason: 'human-veto',
              commandId,
              workspaceId: g.workspaceId,
              actor: { kind: 'human', id: 'cli' },
            }),
        });
      } catch {
        /* 锁忙/全局不可用：留待下一个维护边界 */
      }
    }
  }

  // ---- 自动扫描 ----
  if (cfg.auto) {
    events = eventsNow();
    const promos2 = projectPromotions(events);
    const proposedKeys = new Set(promos2.map((p) => p.attemptKey).filter(Boolean));
    const adoptedSources = new Set(promos2.filter((p) => p.state === 'adopted').map((p) => `${p.kind}\u0000${p.source?.id}\u0000${p.source?.sha256}`));
    const candidates = [];
    // tools: name asc, version asc (workspace active stable)
    const tools = projectTools(events);
    for (const name of Object.keys(tools).sort(compareCodePoints)) {
      const t = tools[name];
      const vers = [...new Set(Object.values(t.bindings ?? {}).map((b) => b.activeVersion).filter(Boolean))].sort(compareCodePoints);
      for (const version of vers) {
        const v = t.versions[version];
        if (!v || v.phase !== 'stable') continue;
        candidates.push({ kind: 'tool', name, version });
      }
    }
    // ui plugins: workspace stable + enabled（全局晋升身份 ui:<name>@<version>）
    const uiState = projectPluginEvents(events, { quarantineMarkers: ctx.ws ? readUiQuarantineMarkers(ctx.ws) : {} });
    for (const v of [...uiState.versions.values()]
      .filter((x) => x.layer !== 'global' && x.lifecycle === 'stable' && x.enabled && !x.quarantined)
      .sort((a, b) => compareCodePoints(a.name, b.name) || compareCodePoints(String(a.version), String(b.version)))) {
      candidates.push({ kind: 'ui', name: v.name, version: v.version });
    }
    // experiences: createdAt asc, id asc (active workspace)
    const expState = projectExperienceState(events, { ws: ctx.ws, globalLayer: ctx.globalLayer ?? null, ledgerId: g.ledgerId });
    const exps = expState.experiences
      .filter((e) => e.layer === 'workspace' && e.state === 'active')
      .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || compareCodePoints(a.experienceId, b.experienceId));
    for (const e of exps) candidates.push({ kind: 'experience', id: e.experienceId });
    // modes: name asc (workspace active)
    const modeState = resolveModeState(events, config, { globalLayer: ctx.globalLayer ?? null });
    for (const m of modeState.catalog.entries.filter((x) => x.layer === 'workspace').sort((a, b) => compareCodePoints(a.name, b.name))) {
      candidates.push({ kind: 'mode', name: m.name });
    }
    for (const c of candidates) {
      events = eventsNow();
      try {
        const ev = evaluateCandidate({ kind: c.kind, target: c, events, globalLayer: ctx.globalLayer ?? null, config, ws: ctx.ws });
        const sourceId =
          ev.source?.id ??
          (c.kind === 'experience'
            ? c.id
            : c.kind === 'mode'
              ? c.name
              : c.kind === 'ui'
                ? `ui:${c.name}@${c.version}`
                : `tool:${c.name}@${c.version}`);
        const sourceSha = ev.source?.sha256 ?? null;
        if (adoptedSources.has(`${c.kind}\u0000${sourceId}\u0000${sourceSha}`)) continue;
        const el = ev.eligibility ?? { oracle: false, stable: false, uses: 0, sessions: 0, workspaces: 1, vetoed: false };
        const targetDesc = ev.details?.target ?? { layer: 'global', scope: c.kind === 'mode' ? 'mode' : 'global', modes: c.kind === 'mode' ? [c.name] : [] };
        const attemptKey = attemptKeyOf(c.kind, ev.source ?? { id: sourceId, sha256: sourceSha }, el, targetDesc);
        if (proposedKeys.has(attemptKey)) continue;
        // 同一源已 proposed/accepted 中不重复
        if (promos2.some((p) => p.state !== 'adopted' && p.state !== 'rejected' && p.kind === c.kind && p.source?.id === sourceId)) continue;
        stats.scanned += 1;
        await attemptPromotion({ ...ctx, sourceTarget: c, reason: null, origin: { type: 'auto' }, trigger: 'auto' });
        proposedKeys.add(attemptKey);
      } catch {
        /* 单个候选失败不影响其他候选与主循环 */
      }
    }
  }
  return stats;
}

async function retryReconcile(ctx) {
  const { promotionId, config, eventsWithoutPromotionId } = ctx;
  void eventsWithoutPromotionId;
  const eventsNow = typeof ctx.events === 'function' ? ctx.events : () => ctx.ledger.readAll();
  const events = eventsNow();
  const cfg = normalizePromotionConfig(config?.promotion ?? {});
  const emitPromo = (type, data) => ctx.emit(type, data, { sessionId: ctx.sessionId, runId: ctx.runId, fsync: true, actor: { kind: 'kernel', id: 'main' } });
  const nowIsoStr = nowIso(ctx.now);
  let lastFailed = ctx.lastFailed ?? null;
  try {
    // 先查全局是否已有该 promotionId
    let exists = null;
    try {
      const layer = loadGlobalLayer({ rsiHome: config?.rsiHome, config, readOnly: true });
      if (layer.status === 'ok') {
        const lr = loadGlobalLayerWithWriterFind({ rsiHome: config?.rsiHome, promotionId });
        exists = lr;
      }
    } catch {
      exists = null;
    }
    if (!exists) {
      // 重新尝试（不重写 proposed；accepted 不重复写）
      const evalTarget = ctx.target;
      const ev = evaluateCandidate({ kind: evalTarget.kind, target: evalTarget, events, globalLayer: ctx.globalLayer ?? null, config, ws: ctx.ws });
      const res = await resumePromotion({ ...ctx, evalRes: ev, promotionId });
      if (res.ok) return { adopted: true };
      if (res.reason === 'global_lock_busy') return { adopted: false };
      return { adopted: false };
    }
    // 全局已写：补 adopted
    const origin = exists.origin ?? null;
    const acceptedScan = ctx.acceptedEv?.data?.scan ?? null;
    const scanBrief = acceptedScan
      ? { ok: Boolean(acceptedScan.ok), ruleVersion: acceptedScan.ruleVersion ?? SCAN_RULE_VERSION, ...(acceptedScan.findingsHash ? { findingsHash: acceptedScan.findingsHash } : {}) }
      : origin?.scan
        ? { ok: Boolean(origin.scan.ok), ruleVersion: origin.scan.ruleVersion ?? SCAN_RULE_VERSION, ...(origin.scan.findingsHash ? { findingsHash: origin.scan.findingsHash } : {}) }
        : { ok: true, ruleVersion: SCAN_RULE_VERSION };
    if (!ctx.acceptedEv) {
      // accepted 缺失（极端恢复）：从全局 origin.scan 还原（缺失则明确标记，不伪造 findingsHash）
      emitPromo('promotion.accepted', {
        promotionId,
        sourceHash: origin?.sourceHash ?? ctx.proposed?.data?.source?.sha256 ?? null,
        eligibility: ctx.proposed?.data?.eligibility ?? null,
        scan: { ...scanBrief, ...(scanBrief.findingsHash ? {} : { note: 'recovered_without_scan' }) },
        decidedBy: 'kernel',
        target: ctx.proposed?.data?.target ?? null,
        createdAt: nowIsoStr,
      });
    }
    emitPromo('promotion.adopted', {
      promotionId,
      globalRef: exists.globalRef,
      ...(exists.globalRefs ? { globalRefs: exists.globalRefs } : {}),
      scan: { ...scanBrief, ...(scanBrief.findingsHash ? {} : { note: 'recovered_without_scan' }) },
      eligibility: ctx.proposed?.data?.eligibility ?? null,
      adoptedAt: nowIsoStr,
    });
    return { adopted: true };
  } catch (err) {
    const failedCount = events.filter((e) => e.type === 'promotion.failed' && e.data?.promotionId === promotionId).length;
    const attempt = failedCount + 1;
    const reason = err?.code === 'GLOBAL_LOCK_BUSY' ? 'global_lock_busy' : err?.code === 'GLOBAL_LOCK_LOST' ? 'global_lock_lost' : 'global_write_failed';
    emitPromo('promotion.failed', { promotionId, reason, phase: 'reconcile', attempt, retryable: attempt < cfg.maxAttempts, detail: err?.message ?? String(err), failedAt: nowIsoStr });
    if (attempt >= cfg.maxAttempts) emitPromo('promotion.rejected', { promotionId, reason, decidedBy: 'kernel', createdAt: nowIsoStr });
    void lastFailed;
    return { adopted: false };
  }
}

function loadGlobalLayerWithWriterFind({ rsiHome, promotionId }) {
  const lock = acquireGlobalLock({ rsiHome, waitMs: 50, leaseMs: 2000 });
  try {
    const writer = openGlobalLedgerLocked({ rsiHome, lock });
    const found = writer.findByPromotionId(promotionId);
    if (found.length === 0) return null;
    const primary = found.find((x) => x.role === 'primary') ?? found[0];
    return {
      globalRef: { ledger: 'global', ledgerId: writer.ledgerId, id: primary.event.id, seq: primary.event.seq, hash: primary.event.hash },
      globalRefs: found.length > 1 ? found.map((x) => ({ ledger: 'global', ledgerId: writer.ledgerId, id: x.event.id, seq: x.event.seq, hash: x.event.hash })) : null,
      origin: primary.event.data?.origin ?? null,
    };
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// 全局退休/回滚（人类命令用，持全局锁）
// ---------------------------------------------------------------------------

export function globalRetireTarget({ writer, kind, target, reason, commandId, workspaceId, actor }) {
  const command = commandId ?? null;
  if (kind === 'experience') {
    const expEv = [...writer.readAll()].reverse().find((e) => e.type === 'experience.recorded' && e.data?.experienceId === target.id && e.data?.layer === 'global');
    const exp = Boolean(expEv);
    if (!exp) return { ok: false, error: 'not_found' };
    const already = writer.readAll().some((e) => e.type === 'experience.retired' && e.data?.experienceId === target.id);
    if (already) return { ok: true, noop: true };
    const ev = writer.appendGlobal(
      'experience.retired',
      { experienceId: target.id, reason: reason ?? 'human-veto', origin: { type: reason === 'rollback' ? 'human-command' : 'human-veto', commandId: command, workspaceId: workspaceId ?? null, ...(expEv.data?.origin?.promotionId ? { promotionId: expEv.data.origin.promotionId } : {}) } },
      actor,
    );
    return { ok: true, event: ev };
  }
  if (kind === 'mode') {
    // 以投影的“当前 active 定义”为准：退休后重新注册同名全局模式时，旧 retired 事件不再使本次 noop（P1-1）。
    const hit = writer.lookupEntity({ kind: 'mode', name: target.name });
    if (!hit.exists) return { ok: false, error: 'not_found' };
    if (!hit.active) return { ok: true, noop: true };
    const cur = [...writer.readAll()].reverse().find((e) => e.type === 'mode.registered' && e.data?.name === target.name && e.data?.layer === 'global' && (!hit.item.modeId || e.data?.modeId === hit.item.modeId));
    if (!cur) return { ok: false, error: 'not_found' };
    const ev = writer.appendGlobal(
      'mode.retired',
      { modeId: cur.data.modeId, name: target.name, layer: 'global', reason: reason ?? 'human-veto', commandId: command ?? undefined, origin: { type: reason === 'rollback' ? 'human-command' : 'human-veto', commandId: command, workspaceId: workspaceId ?? null, ...(cur.data?.origin?.promotionId ? { promotionId: cur.data.origin.promotionId } : {}) } },
      actor,
    );
    return { ok: true, event: ev };
  }
  if (kind === 'tool') {
    const history = writer.readAll();
    const namesakes = history.filter((e) => e.type === 'tool.lifecycle' && e.data?.layer === 'global' && e.data?.tool === target.name);
    if (namesakes.length === 0) return { ok: false, error: 'not_found' };
    const versions = namesakes.map((e) => e.data.version);
    const versionsSet = new Set(versions);
    const activeEv = [...writer.readAll()].reverse().find((e) => e.type === 'tool.lifecycle' && e.data?.layer === 'global' && e.data?.tool === target.name && e.data?.to === 'stable' && (!target.version || e.data.version === target.version));
    const proj = writer.readAll();
    // 已退休/回滚过同目标？用投影判断 active
    const layerProj = projectGlobalEventsForRollback(proj);
    const activeOnes = layerProj.tools.filter((t) => t.name === target.name && (!target.version || t.version === target.version));
    if (activeOnes.length === 0) return { ok: true, noop: true };
    for (const act of activeOnes) {
      const hasPrev = layerProj.toolHistory.some((h) => h.name === act.name && h.previousStable && h.modeBinding === act.modeBinding);
      const prev = layerProj.toolHistory.find((h) => h.name === act.name && h.previousStable && h.modeBinding === act.modeBinding);
      if (prev) {
        writer.appendGlobal(
          'tool.rollback',
          { tool: act.name, fromVersion: act.version, toVersion: prev.version, reason: reason ?? 'human-veto', layer: 'global', scope: act.scope, modes: act.modes, modeBinding: act.modeBinding, commandId: command ?? undefined, origin: { type: reason === 'rollback' ? 'human-command' : 'human-veto', commandId: command, workspaceId: workspaceId ?? null, ...(act.origin?.promotionId ? { promotionId: act.origin.promotionId } : {}) } },
          actor,
        );
      } else {
        writer.appendGlobal(
          'tool.lifecycle',
          { tool: act.name, version: act.version, from: 'stable', to: 'retired', reason: reason ?? 'human-veto', layer: 'global', scope: act.scope, modes: act.modes, modeBinding: act.modeBinding, manifestSha256: act.manifestSha256, filesSha256: act.filesSha256, snapshotSha256: act.snapshotSha256, origin: { type: reason === 'rollback' ? 'human-command' : 'human-veto', commandId: command, workspaceId: workspaceId ?? null, ...(act.origin?.promotionId ? { promotionId: act.origin.promotionId } : {}) } },
          actor,
        );
      }
    }
    void versions; void versionsSet; void activeEv;
    return { ok: true };
  }
  if (kind === 'ui') {
    const namesakes = writer.readAll().filter((e) => e.type === 'plugin.lifecycle' && e.data?.kind === 'ui' && e.data?.layer === 'global' && e.data?.plugin === target.name);
    if (namesakes.length === 0) return { ok: false, error: 'not_found' };
    const hit = writer.lookupEntity({ kind: 'ui', name: target.name, version: target.version });
    if (!hit.exists) return { ok: false, error: 'not_found' };
    if (!hit.item.active && !hit.item.enabled) return { ok: true, noop: true };
    const lifeEv = [...writer.readAll()].reverse().find(
      (e) => e.type === 'plugin.lifecycle' && e.data?.kind === 'ui' && e.data?.layer === 'global' && e.data?.plugin === target.name && e.data?.version === target.version && e.data?.to === 'stable',
    );
    const ev = writer.appendGlobal(
      'plugin.disabled',
      {
        plugin: target.name,
        kind: 'ui',
        version: target.version,
        layer: 'global',
        reason: reason ?? 'human-veto',
        commandId: command ?? undefined,
        origin: { type: reason === 'rollback' ? 'human-command' : 'human-veto', commandId: command, workspaceId: workspaceId ?? null, ...(lifeEv?.data?.origin?.promotionId ? { promotionId: lifeEv.data.origin.promotionId } : {}) },
      },
      actor,
    );
    return { ok: true, event: ev };
  }
  return { ok: false, error: 'invalid_target' };
}

function projectGlobalEventsForRollback(events) {
  // 轻量投影：只算工具（避免循环导入 civilization）
  const tools = [];
  const history = [];
  const byKey = new Map();
  const ensure = (name, version, modes) => {
    const binding = Array.isArray(modes) && modes.length ? [...modes].sort(compareCodePoints).join(',') : '';
    const key = `${name}\u0000${binding}`;
    let b = byKey.get(key);
    if (!b) {
      b = { name, binding, active: null, prev: null, versions: new Map() };
      byKey.set(key, b);
    }
    if (!b.versions.has(version)) b.versions.set(version, { version, state: 'retired', modes: modes ?? [], origin: null });
    return b;
  };
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'tool.lifecycle' && d.layer === 'global') {
      const b = ensure(d.tool, d.version, d.modes);
      const v = b.versions.get(d.version);
      if (d.to === 'stable') {
        if (b.active && b.active !== d.version) b.prev = b.active;
        b.active = d.version;
        v.state = 'stable';
        if (d.origin) v.origin = d.origin;
      } else if (d.to === 'retired') {
        v.state = 'retired';
        if (b.active === d.version) b.active = null;
        if (b.prev === d.version) b.prev = null;
      }
    } else if (ev.type === 'tool.rollback' && d.layer === 'global') {
      const binding = Array.isArray(d.modes) && d.modes.length ? [...d.modes].sort(compareCodePoints).join(',') : '';
      const key = `${d.tool}\u0000${binding}`;
      const b = byKey.get(key);
      if (!b) continue;
      if (d.fromVersion) {
        const fv = b.versions.get(d.fromVersion);
        if (fv) fv.state = 'retired';
        if (b.active === d.fromVersion) b.active = null;
      }
      if (d.toVersion) {
        b.active = d.toVersion;
        b.prev = null;
        const tv = b.versions.get(d.toVersion) ?? { version: d.toVersion, state: 'stable', modes: d.modes ?? [], origin: null };
        tv.state = 'stable';
        if (d.origin) tv.origin = d.origin;
        b.versions.set(d.toVersion, tv);
      }
    }
  }
  for (const [key, b] of byKey) {
    const [name, binding] = key.split('\u0000');
    for (const [ver, v] of b.versions) {
      if (v.state === 'retired') continue;
      const active = b.active === ver;
      tools.push({ name, version: ver, state: 'stable', active, previousStable: b.prev === ver, modes: v.modes, modeBinding: binding, scope: (v.modes ?? []).length ? 'mode' : 'global', manifestSha256: null, filesSha256: null, snapshotSha256: null, origin: v.origin ?? null });
      history.push({ name, version: ver, active, previousStable: b.prev === ver, modes: v.modes, modeBinding: binding });
    }
  }
  return { tools, toolHistory: history };
}

export { targetKindForRequest, targetFromCandidate, nowIsoAt };
