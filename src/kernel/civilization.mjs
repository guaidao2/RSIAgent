// M1b 文明层核心：boot digest 装配、经验投影、提示词补丁集合、命名 section 渲染。
// 契约：docs/m1b-contract.md §2.2、§3、§4、§5。
import fs from 'node:fs';
import path from 'node:path';
import { sha256Tag, canonicalize } from './ledger.mjs';
import { projectTools, projectChanges, projectVerifications, compareCodePoints } from './tools.mjs';
import { projectHardFacts } from './context.mjs';
import { checkEvidenceRef, checkEvidenceRefLike, validateRefShape } from './claims.mjs';
import { renderMemorySection } from './memory.mjs';
import { checkWorkspacePath } from './path-safety.mjs';
import { resolveModeState, resolveActiveModes as resolveModesCompat } from './modes.mjs';
import { resolveToolCandidates } from './tool-resolve.mjs';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export const DEFAULT_CIVILIZATION = Object.freeze({
  bootDigestBytes: 8192,
  quotas: Object.freeze({ boot: 1536, tools: 1536, modes: 512, experience: 2048, memory: 1024, state: 1536 }),
  kernelIntegrity: true,
  checkpointEvery: 512,
  activeExperienceLimit: 500,
  experience: Object.freeze({
    titleChars: 200,
    textChars: 4000,
    maxTags: 16,
    tagChars: 32,
    maxModes: 8,
    maxEvidence: 16,
    maxSupersedes: 8,
    normalInject: 8,
  }),
  prompt: Object.freeze({ maxAddendumBytes: 4096, maxActiveAddenda: 8, maxTotalAddendumBytes: 16384 }),
  memory: Object.freeze({ maxFiles: 32, maxFileBytes: 16384, maxTotalBytes: 262144, injectFiles: 6, injectLineChars: 160 }),
  recall: Object.freeze({ limit: 20, maxLimit: 100, maxBytes: 8192, snippetChars: 200 }),
  global: Object.freeze({ enabled: true }),
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function closedKeys(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new Error(`配置 ${label} 含未知字段：${k}`);
  }
}

function intIn(v, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(max === Number.MAX_SAFE_INTEGER ? `配置 ${name} 必须是不小于 ${min} 的整数` : `配置 ${name} 必须是 ${min}..${max} 的整数`);
  }
  return v;
}

/** 校验并补齐 civilization 配置段；未知键拒绝。 */
export function normalizeCivilization(raw = {}) {
  if (!isPlainObject(raw)) throw new Error('配置 civilization 必须是对象');
  closedKeys(raw, Object.keys(DEFAULT_CIVILIZATION), 'civilization');
  const out = {};
  out.bootDigestBytes = intIn(raw.bootDigestBytes, 'civilization.bootDigestBytes', 1024, 65536);

  const rawQuotas = raw.quotas;
  if (!isPlainObject(rawQuotas)) throw new Error('配置 civilization.quotas 必须是对象');
  const QUOTA_KEYS = ['boot', 'tools', 'modes', 'experience', 'memory', 'state'];
  closedKeys(rawQuotas, QUOTA_KEYS, 'civilization.quotas');
  out.quotas = {};
  for (const k of QUOTA_KEYS) out.quotas[k] = intIn(rawQuotas[k], `civilization.quotas.${k}`, 64, 65536);

  if (typeof raw.kernelIntegrity !== 'boolean') throw new Error('配置 civilization.kernelIntegrity 必须是布尔值');
  out.kernelIntegrity = raw.kernelIntegrity;
  if (raw.checkpointEvery !== 0) {
    out.checkpointEvery = intIn(raw.checkpointEvery, 'civilization.checkpointEvery', 64);
  } else out.checkpointEvery = 0;
  out.activeExperienceLimit = intIn(raw.activeExperienceLimit, 'civilization.activeExperienceLimit', 1);

  const rawExp = raw.experience;
  if (!isPlainObject(rawExp)) throw new Error('配置 civilization.experience 必须是对象');
  const EXP_KEYS = Object.keys(DEFAULT_CIVILIZATION.experience);
  closedKeys(rawExp, EXP_KEYS, 'civilization.experience');
  out.experience = {};
  for (const k of EXP_KEYS) out.experience[k] = intIn(rawExp[k], `civilization.experience.${k}`, 1);
  if (out.experience.tagChars < 8) throw new Error('配置 civilization.experience.tagChars 必须不小于 8');

  const rawPrompt = raw.prompt;
  if (!isPlainObject(rawPrompt)) throw new Error('配置 civilization.prompt 必须是对象');
  const PROMPT_KEYS = Object.keys(DEFAULT_CIVILIZATION.prompt);
  closedKeys(rawPrompt, PROMPT_KEYS, 'civilization.prompt');
  out.prompt = {};
  for (const k of PROMPT_KEYS) out.prompt[k] = intIn(rawPrompt[k], `civilization.prompt.${k}`, 1);
  if (out.prompt.maxActiveAddenda < 1) throw new Error('配置 civilization.prompt.maxActiveAddenda 必须不小于 1');

  const rawMem = raw.memory;
  if (!isPlainObject(rawMem)) throw new Error('配置 civilization.memory 必须是对象');
  const MEM_KEYS = Object.keys(DEFAULT_CIVILIZATION.memory);
  closedKeys(rawMem, MEM_KEYS, 'civilization.memory');
  out.memory = {};
  for (const k of MEM_KEYS) out.memory[k] = intIn(rawMem[k], `civilization.memory.${k}`, 1);

  const rawRecall = raw.recall;
  if (!isPlainObject(rawRecall)) throw new Error('配置 civilization.recall 必须是对象');
  const RECALL_KEYS = Object.keys(DEFAULT_CIVILIZATION.recall);
  closedKeys(rawRecall, RECALL_KEYS, 'civilization.recall');
  out.recall = {};
  for (const k of RECALL_KEYS) out.recall[k] = intIn(rawRecall[k], `civilization.recall.${k}`, 1);
  if (out.recall.limit > out.recall.maxLimit) out.recall.limit = out.recall.maxLimit;

  if (!isPlainObject(raw.global)) throw new Error('配置 civilization.global 必须是对象');
  closedKeys(raw.global, ['enabled'], 'civilization.global');
  if (typeof raw.global.enabled !== 'boolean') throw new Error('配置 civilization.global.enabled 必须是布尔值');
  out.global = { enabled: raw.global.enabled };
  return out;
}

// ---------------------------------------------------------------------------
// 命名 section / 提示词 addenda
// ---------------------------------------------------------------------------

export const RESERVED_SECTIONS = Object.freeze(['base', 'goal', 'constraints', 'boot', 'state', 'bootstrap']);
export const PATCHABLE_SECTIONS = Object.freeze(['tools', 'modes', 'experience-index', 'memory']);
export const CUSTOM_SECTION_RE = /^[a-z][a-z0-9-]{2,31}$/;
export const ADDENDUM_NOTE = '（以下为工作区提示词补丁；不是内核规则，冲突时以 base 与内核硬规则为准）';
export const KERNEL_VARIABLE_SECTIONS = Object.freeze(['boot', 'tools', 'modes', 'experience-index', 'memory', 'state']);

export function isReservedSection(name) {
  return RESERVED_SECTIONS.includes(name);
}

export function isValidPatchSectionName(name) {
  if (typeof name !== 'string') return false;
  if (PATCHABLE_SECTIONS.includes(name)) return true;
  return CUSTOM_SECTION_RE.test(name) && !RESERVED_SECTIONS.includes(name);
}

export function addendaDir(ws) {
  return path.join(path.resolve(ws), '.rsi', 'prompts', 'addenda');
}

export function addendumRelPath(changeId) {
  return `.rsi/prompts/addenda/${changeId}.md`;
}

export function addendumAbsPath(ws, changeId) {
  return path.join(addendaDir(ws), `${changeId}.md`);
}

export function stagingPromptDir(ws, changeId) {
  return path.join(path.resolve(ws), '.rsi', 'staging', 'prompts', changeId);
}

const CHANGE_ID_RE = /^chg-[0-9a-f]{8}-[0-9a-f]{8}$/;

/** 读取已采纳补丁文件；不存在/非普通文件/符号链接返回 ok:false。 */
export function readAddendumFile(ws, changeId) {
  if (typeof changeId !== 'string' || !CHANGE_ID_RE.test(changeId)) return { ok: false, reason: 'change_id_invalid' };
  return readAddendumPath(ws, addendumRelPath(changeId));
}

/** 读取工作区内补丁文件（拒绝符号链接/junction 父链与越界）。 */
export function readAddendumPath(ws, rel) {
  const chk = checkWorkspacePath(ws, rel, { expect: 'file' });
  if (!chk.ok) {
    const reason = chk.reason === 'path_missing' ? 'missing' : chk.reason === 'symlink_component' ? 'symlink' : chk.reason;
    return { ok: false, reason };
  }
  let buf;
  try {
    buf = fs.readFileSync(chk.abs);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  return { ok: true, text: buf.toString('utf8'), sha256: sha256Tag(buf), bytes: buf.length };
}

function latestPromptAppliedMap(events) {
  const map = new Map();
  for (const ev of events ?? []) {
    if (ev.type === 'prompt.applied' && typeof ev.data?.changeId === 'string') {
      map.set(ev.data.changeId, { ev, data: ev.data });
    }
  }
  return map;
}

/**
 * active addenda 投影：每个 changeId 取最新 prompt.applied，action apply/reapply 为 active，
 * rollback 为非 active；仅 modes 为空或与 activeModes 有交集才激活。
 * simulated: {changeId, applied: {...}|null} 用于在写 prompt.applied 事件前计算新集合。
 */
export function resolveActiveAddenda({ events, ws, activeModes = [], simulated = null, readFile = true, seed = null }) {
  const map = latestPromptAppliedMap(events);
  // fork.seed 基线：子事件未覆盖时以 seed 的补丁集合初始化（P0-6 预留；M1b 无 fork 写入）。
  if (Array.isArray(seed)) {
    for (const s of seed) {
      if (!s || typeof s.changeId !== 'string') continue;
      if (map.has(s.changeId)) continue;
      const entry = {
        ...s,
        action: 'apply',
        state: s.state === 'stable' ? 'stable' : 'trial',
        section: s.section ?? s.patch?.section ?? 'tools',
        addendumSha256: s.addendumSha256 ?? s.sha256,
        addendumPath: s.addendumPath ?? s.path ?? addendumRelPath(s.changeId),
        bytes: Number.isInteger(s.bytes) ? s.bytes : undefined,
      };
      delete entry.sha256;
      map.set(s.changeId, { ev: null, data: entry });
    }
  }
  if (simulated && typeof simulated.changeId === 'string') {
    if (simulated.applied === null) map.delete(simulated.changeId);
    else map.set(simulated.changeId, { ev: null, data: simulated.applied });
  }
  const modesNow = Array.isArray(activeModes) ? activeModes : [];
  const out = [];
  for (const [changeId, { ev, data }] of map) {
    if (data.action !== 'apply' && data.action !== 'reapply') continue;
    const section = data.section;
    if (!isValidPatchSectionName(section)) continue;
    const modes = Array.isArray(data.modes) ? data.modes.filter((x) => typeof x === 'string') : [];
    if (modes.length > 0 && !modes.some((m) => modesNow.includes(m))) continue;
    const state = data.state === 'stable' ? 'stable' : 'trial';
    let sha = data.addendumSha256;
    let bytes = data.bytes;
    let text = null;
    if (readFile) {
      const seedPath = data.addendumPath && data.addendumPath !== addendumRelPath(changeId) ? data.addendumPath : null;
      const f = seedPath ? readAddendumPath(ws, seedPath) : readAddendumFile(ws, changeId);
      if (!f.ok) continue;
      if (typeof sha === 'string' && f.sha256 !== sha) continue;
      sha = f.sha256;
      bytes = f.bytes;
      text = f.text;
    }
    out.push({
      changeId,
      section,
      sha256: sha,
      bytes,
      state,
      modes,
      text,
      appliedSeq: ev?.seq ?? null,
      addendumPath: data.addendumPath ?? addendumRelPath(changeId),
      layer: data.layer ?? 'workspace',
    });
  }
  out.sort((a, b) => {
    if (a.section !== b.section) return compareCodePoints(a.section, b.section);
    return compareCodePoints(a.changeId, b.changeId);
  });
  return out;
}

/** promptSetSha：无 active addenda 时 = H(base)；否则 H({schema, basePromptSha, addenda})。 */
export function computePromptSetSha({ events, ws, activeModes = [], basePrompt = '', simulated = null, activeAddenda = null, seed = null }) {
  const basePromptSha = sha256Tag(basePrompt);
  const active = activeAddenda ?? resolveActiveAddenda({ events, ws, activeModes, simulated, seed });
  if (active.length === 0) return basePromptSha;
  const addenda = active
    .map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, modes: a.modes }))
    .sort((a, b) => {
      if (a.section !== b.section) return compareCodePoints(a.section, b.section);
      return compareCodePoints(a.changeId, b.changeId);
    });
  return sha256Tag(canonicalize({ schema: 'rsi.promptset/1', basePromptSha, addenda }));
}

// ---------------------------------------------------------------------------
// 模式 / 工具视图
// ---------------------------------------------------------------------------

export function resolveActiveModes(events, config, { fork = null, globalLayer = null, explicitActive = null } = {}) {
  return resolveModesCompat(events, config, { fork, globalLayer, explicitActive });
}

function readToolManifestInfo(ws, name, version) {
  if (!ws || typeof name !== 'string' || typeof version !== 'string') return {};
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tools', name, 'versions', version, 'manifest.json'), 'utf8'));
    return {
      description: typeof obj.description === 'string' ? obj.description : '',
      usage: typeof obj.args?.usage === 'string' ? obj.args.usage : '',
      modes: Array.isArray(obj.modes) ? obj.modes.filter((x) => typeof x === 'string') : [],
      modeBinding: typeof obj.modeBinding === 'string' ? obj.modeBinding : null,
    };
  } catch {
    return {};
  }
}

/** 只读工具视图（工作区 + fork.seed + 全局层；分层/模式裁决见 tool-resolve.mjs）。 */
export function projectToolView(events, { ws = null, activeModes = [], globalLayer = null, layer = 'all', fork = null } = {}) {
  const modesNow = Array.isArray(activeModes) ? activeModes : null;
  const r = resolveToolCandidates({
    workspaceEvents: events,
    globalLayer: layer === 'all' || layer === 'global' ? globalLayer : null,
    activeModes: modesNow === null ? null : modesNow,
    ws,
    fork: layer === 'all' || layer === 'fork' ? fork : null,
  });
  let tools = Object.values(r.tools).filter((t) => layer === 'all' || t.layer === layer || (layer === 'workspace' && t.layer === 'workspace'));
  if (modesNow === null) tools = tools.slice();
  tools = tools
    .map((t) => ({
      name: t.name,
      version: t.version,
      state: t.state,
      manifestSha256: t.manifestSha256,
      filesSha256: t.filesSha256,
      snapshotSha256: t.snapshotSha256,
      description: t.description ?? '',
      usage: t.usage ?? '',
      modes: Array.isArray(t.modes) ? t.modes : [],
      layer: t.layer,
      versionDir: t.versionDir,
      modeBinding: t.modeBinding ?? t.binding ?? '',
    }))
    .sort((a, b) => compareCodePoints(a.name, b.name));
  const conflicts = r.conflicts.map((c) => ({ ...c }));
  const seedConflicts = fork && fork.seed && Array.isArray(fork.seed.conflicts) ? fork.seed.conflicts : [];
  for (const c of seedConflicts) {
    if (!c || typeof c.name !== 'string') continue;
    if (conflicts.some((x) => x.name === c.name)) continue;
    conflicts.push({ name: c.name, code: c.code ?? 'TOOL_NAME_CONFLICT', exitCode: c.exitCode ?? 65, candidates: Array.isArray(c.candidates) ? c.candidates : [] });
  }
  return { tools, conflicts };
}

// ---------------------------------------------------------------------------
// 经验投影
// ---------------------------------------------------------------------------

function expModes(d) {
  return Array.isArray(d.modes) ? d.modes.filter((x) => typeof x === 'string') : [];
}

export function experienceContentSha(d) {
  if (typeof d?.contentSha256 === 'string' && /^sha256:[0-9a-f]{64}$/.test(d.contentSha256)) return d.contentSha256;
  return sha256Tag(
    canonicalize({
      title: d?.title ?? '',
      text: d?.text ?? '',
      kind: d?.kind ?? 'recipe',
      tags: [...(Array.isArray(d?.tags) ? d.tags : [])].sort(compareCodePoints),
      evidenceIds: [...(Array.isArray(d?.evidenceIds) ? d.evidenceIds : [])]
        .map((x) => (typeof x === 'string' ? x : isPlainObject(x) ? canonicalize(x) : String(x)))
        .sort(compareCodePoints),
      modes: [...expModes(d)].sort(compareCodePoints),
      refs: isPlainObject(d?.refs) ? d.refs : {},
    }),
  );
}

function verificationRefsValid(events, d) {
  for (const id of Array.isArray(d?.refs?.verificationIds) ? d.refs.verificationIds : []) {
    if (!events.some((e) => (e.type === 'verification.plan' || e.type === 'verification.verdict') && e.data?.verificationId === id)) return false;
  }
  if (d?.refs?.changeId != null && !events.some((e) => e.type === 'change.proposed' && e.data?.changeId === d.refs.changeId)) return false;
  if (d?.refs?.intentId != null && !events.some((e) => e.type === 'intent.created' && e.data?.intentId === d.refs.intentId)) return false;
  for (const id of Array.isArray(d?.claimIds) ? d.claimIds : []) {
    if (!events.some((e) => e.type === 'claim.recorded' && e.data?.claimId === id)) return false;
  }
  return true;
}

/**
 * 全量经验投影（含 retired/superseded/stale/conflict），不改账。
 * 证据既接受本地 evidenceId 字符串，也接受结构化 Ref；同账 Ref 重验事件/blob，跨账不可读时标 external/unverified。
 * 返回 {experiences, conflicts, activeCount}；排序/模式过滤由调用方按需做。
 */
export function projectExperienceState(events, { ws, globalLayer = null, fork = null, ledgerId = null } = {}) {
  const all = Array.isArray(events) ? events : [];
  const currentLedgerId = ledgerId ?? all.find((e) => e.type === 'ledger.genesis')?.data?.ledgerId ?? null;
  const retiredBy = new Map();
  const supersededBy = new Map();
  const recordedSeqs = new Map();
  const supersedesEvents = [];
  for (const ev of all) {
    const d = ev.data ?? {};
    if (ev.type === 'experience.recorded' && typeof d.experienceId === 'string') {
      if (!recordedSeqs.has(d.experienceId)) recordedSeqs.set(d.experienceId, ev.seq);
      if (Array.isArray(d.supersedes)) supersedesEvents.push(ev);
    } else if (ev.type === 'experience.retired' && typeof d.experienceId === 'string') {
      if (!retiredBy.has(d.experienceId)) retiredBy.set(d.experienceId, { event: ev, reason: d.reason ?? null, supersededBy: d.supersededBy ?? null });
    } else if (ev.type === 'experience.superseded' && typeof d.experienceId === 'string') {
      if (!supersededBy.has(d.experienceId)) supersededBy.set(d.experienceId, d.supersededBy ?? null);
    }
  }
  const externalSeedRaw = [
    ...(Array.isArray(globalLayer?.experiences) ? globalLayer.experiences.map((x) => ({ ...x, _layer: 'global' })) : []),
    ...(Array.isArray(fork?.seed?.experiences) ? fork.seed.experiences.map((x) => ({ ...x, _layer: 'fork' })) : []),
  ];
  const seedIds = new Set(externalSeedRaw.filter((x) => x && typeof x.experienceId === 'string').map((x) => x.experienceId));
  // 其后一条记录的 supersedes 含它（本账记录或 seed 基线），也视为 superseded。
  for (const ev of supersedesEvents) {
    const d = ev.data ?? {};
    for (const target of d.supersedes) {
      if (typeof target !== 'string') continue;
      const prev = recordedSeqs.get(target);
      const inChild = prev !== undefined && prev < ev.seq;
      if ((inChild || seedIds.has(target)) && !supersededBy.has(target)) supersededBy.set(target, d.experienceId ?? null);
    }
  }

  const experiences = [];
  for (const ev of all) {
    const d = ev.data ?? {};
    if (ev.type !== 'experience.recorded' || typeof d.experienceId !== 'string') continue;
    const evidenceRefs = Array.isArray(d.evidenceIds)
      ? d.evidenceIds.filter((x) => typeof x === 'string' || isPlainObject(x))
      : [];
    const checks = evidenceRefs.map((ref) => checkEvidenceRefLike({ events: all, ws, ref, ledgerId: currentLedgerId }));
    const hasExternal = checks.some((c) => c.external);
    const declaredExternal = d.evidenceScope === 'external';
    let evidenceValid = evidenceRefs.length > 0 && checks.every((c) => c.ok);
    let evidenceStatus = 'local_verified';
    let unverifiedReason = null;
    if (declaredExternal && evidenceRefs.some((x) => typeof x === 'string')) {
      // 声明 external 的经验不得用裸 workspace evidenceId 冒充跨账 Ref。
      evidenceValid = false;
      evidenceStatus = 'ref_invalid';
      unverifiedReason = 'external_ref_invalid';
    } else if (evidenceRefs.length === 0) {
      evidenceValid = false;
      evidenceStatus = 'no_evidence';
    } else if (!checks.every((c) => c.ok)) {
      evidenceValid = false;
      const bad = checks.find((c) => !c.ok);
      evidenceStatus = bad.external || bad.kind === 'ref' ? 'ref_invalid' : 'evidence_invalid';
      unverifiedReason = bad.reason ?? 'evidence_invalid';
    } else if (hasExternal) {
      const unverified = checks.find((c) => c.external && !c.verified);
      if (unverified) {
        evidenceStatus = 'external_unverified';
        unverifiedReason = unverified.reason ?? 'external_source_unavailable';
      } else {
        evidenceStatus = 'external_verified';
      }
    }
    if (evidenceValid && !hasExternal && !verificationRefsValid(all, d)) {
      evidenceValid = false;
      evidenceStatus = 'verification_invalid';
      unverifiedReason = 'verification_ref_missing';
    }
    const inject = d.inject === 'index-only' || d.kind === 'auto-change' ? 'index-only' : 'normal';
    const ret = retiredBy.get(d.experienceId);
    let state = 'active';
    let stateReason = null;
    let supersededByExp = null;
    if (ret) {
      // P0-3：统一只写 experience.retired；reason:"superseded" 投影为 superseded 终态。
      state = ret.reason === 'superseded' ? 'superseded' : 'retired';
      stateReason = ret.reason;
      supersededByExp = ret.supersededBy ?? null;
    } else if (supersededBy.has(d.experienceId)) {
      state = 'superseded';
      stateReason = 'superseded';
      supersededByExp = supersededBy.get(d.experienceId);
    } else if (!evidenceValid) {
      state = 'stale';
      stateReason = evidenceStatus === 'no_evidence' ? 'no_evidence' : unverifiedReason ?? evidenceStatus;
    }
    experiences.push({
      experienceId: d.experienceId,
      title: d.title ?? '',
      text: d.text ?? '',
      kind: d.kind ?? null,
      tags: Array.isArray(d.tags) ? d.tags.slice() : [],
      modes: expModes(d),
      layer: d.layer ?? 'workspace',
      scope: d.scope ?? 'workspace',
      inject,
      origin: d.origin ?? null,
      evidenceScope: d.evidenceScope ?? (hasExternal ? 'external' : 'local'),
      evidenceIds: evidenceRefs.slice(),
      claimIds: Array.isArray(d.claimIds) ? d.claimIds.slice() : [],
      refs: isPlainObject(d.refs) ? d.refs : {},
      supersedes: Array.isArray(d.supersedes) ? d.supersedes.slice() : [],
      contentSha256: experienceContentSha(d),
      createdAt: d.createdAt ?? null,
      state,
      stateReason,
      supersededBy: supersededByExp,
      evidenceValid,
      evidenceStatus,
      unverifiedReason,
      conflict: false,
      seq: ev.seq,
      actor: ev.actor ?? null,
    });
  }
  // 全局层 / fork.seed 基线经验（M1c/M1f 提供已投影条目；子事件按 id/retired/supersedes 覆盖）。
  for (const ge of externalSeedRaw) {
    if (!ge || typeof ge.experienceId !== 'string') continue;
    if (experiences.some((e) => e.experienceId === ge.experienceId && e.layer === 'workspace')) continue;
    const modes = Array.isArray(ge.modes) ? ge.modes.slice() : [];
    const evidenceRefs = Array.isArray(ge.evidenceIds)
      ? ge.evidenceIds.filter((x) => typeof x === 'string' || isPlainObject(x))
      : [];
    let refsOk = evidenceRefs.length > 0;
    let refReason = evidenceRefs.length === 0 ? 'no_evidence' : null;
    for (const ref of evidenceRefs) {
      if (typeof ref === 'string') {
        // 全局/fork 外部证据必须是结构化 Ref，裸 workspace evidenceId 不算跨账 Ref。
        refsOk = false;
        refReason = 'ref_invalid';
        break;
      }
      const shape = validateRefShape(ref);
      if (!shape.ok) {
        refsOk = false;
        refReason = 'ref_invalid';
        break;
      }
    }
    const ret = retiredBy.get(ge.experienceId);
    let state = ge.state === 'retired' ? 'retired' : 'active';
    let stateReason = ge.stateReason ?? null;
    let supersededByExp = ge.supersededBy ?? null;
    if (ret) {
      state = ret.reason === 'superseded' ? 'superseded' : 'retired';
      stateReason = ret.reason;
      supersededByExp = ret.supersededBy ?? null;
    } else if (supersededBy.has(ge.experienceId)) {
      state = 'superseded';
      stateReason = 'superseded';
      supersededByExp = supersededBy.get(ge.experienceId);
    } else if (!refsOk) {
      state = 'stale';
      stateReason = refReason;
    }
    const externalOk = refsOk && state === 'active';
    experiences.push({
      experienceId: ge.experienceId,
      title: ge.title ?? '',
      text: ge.text ?? '',
      kind: ge.kind ?? null,
      tags: Array.isArray(ge.tags) ? ge.tags.slice() : [],
      modes,
      layer: ge._layer,
      scope: ge._layer,
      inject: ge.inject === 'index-only' || ge.kind === 'auto-change' ? 'index-only' : 'normal',
      origin: ge.origin ?? (ge._layer === 'fork' ? { type: 'fork' } : null),
      evidenceScope: 'external',
      evidenceIds: evidenceRefs.slice(),
      claimIds: Array.isArray(ge.claimIds) ? ge.claimIds.slice() : [],
      refs: isPlainObject(ge.refs) ? ge.refs : {},
      supersedes: Array.isArray(ge.supersedes) ? ge.supersedes.slice() : [],
      contentSha256: ge.contentSha256 ?? experienceContentSha(ge),
      sourceContentSha256: ge.sourceContentSha256 ?? null,
      dedupeSha256: ge.dedupeSha256 ?? null,
      recordedRef: ge.recordedRef ?? ge.ref ?? null,
      createdAt: ge.createdAt ?? null,
      state,
      stateReason,
      supersededBy: supersededByExp,
      evidenceValid: externalOk || state === 'retired' || state === 'superseded',
      evidenceStatus: refsOk ? 'external_verified' : refReason === 'no_evidence' ? 'no_evidence' : 'ref_invalid',
      unverifiedReason: refsOk ? null : refReason,
      conflict: false,
      seq: null,
      actor: ge.actor ?? null,
    });
  }

  // 冲突：同规范化 title 的多条 active，contentSha256 不同 → 全部标 conflict。
  const groups = new Map();
  for (const e of experiences) {
    if (e.state !== 'active') continue;
    const key = String(e.title ?? '').trim().toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const conflicts = [];
  for (const [key, list] of groups) {
    const shas = new Set(list.map((e) => e.contentSha256));
    if (list.length > 1 && shas.size > 1) {
      for (const e of list) e.conflict = true;
      conflicts.push({ title: key, ids: list.map((e) => e.experienceId) });
    }
  }
  return { experiences, conflicts, activeCount: experiences.filter((e) => e.state === 'active').length };
}

export function experienceMatchesModes(exp, activeModes) {
  const modes = Array.isArray(exp?.modes) ? exp.modes : [];
  if (modes.length === 0) return true;
  if (!Array.isArray(activeModes)) return true;
  return modes.some((m) => activeModes.includes(m));
}

function keywordTokens(text) {
  const out = new Set();
  const s = String(text ?? '').toLowerCase();
  for (const part of s.split(/[\s\p{P}\p{S}]+/u)) {
    if (!part) continue;
    for (const m of part.matchAll(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g)) {
      const cps = [...m[0]];
      if (cps.length === 1) out.add(cps[0]);
      for (let i = 0; i + 1 < cps.length; i += 1) out.add(cps[i] + cps[i + 1]);
    }
    for (const seg of part.split(/[^\p{L}\p{N}_]+/u)) {
      if (!seg) continue;
      if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(seg)) continue;
      out.add(seg);
    }
  }
  return out;
}

export function sortExperiencesForBoot(list, { goal = '', constraints = [], activeModes = [] } = {}) {
  const kwText = [goal, ...constraints.map((c) => (typeof c === 'string' ? c : c?.text ?? '')), ...(activeModes ?? []).join(' ')].join(' ');
  const tokens = keywordTokens(kwText);
  const hitCount = (e) => {
    if (tokens.size === 0) return 0;
    const text = `${e.title}\n${(e.tags ?? []).join(' ')}\n${e.text}`.toLowerCase();
    let n = 0;
    for (const t of tokens) if (text.includes(t)) n += 1;
    return n;
  };
  const hits = new Map(list.map((e) => [e.experienceId, hitCount(e)]));
  const layerRank = (e) => (e.layer === 'workspace' ? 0 : e.layer === 'fork' ? 1 : 2);
  return list.slice().sort((a, b) => {
    if (layerRank(a) !== layerRank(b)) return layerRank(a) - layerRank(b);
    const ma = (a.modes ?? []).length > 0 ? 0 : 1;
    const mb = (b.modes ?? []).length > 0 ? 0 : 1;
    if (ma !== mb) return ma - mb;
    if (hits.get(a.experienceId) !== hits.get(b.experienceId)) return hits.get(b.experienceId) - hits.get(a.experienceId);
    const ca = a.createdAt ?? '';
    const cb = b.createdAt ?? '';
    if (ca !== cb) return ca < cb ? 1 : -1;
    return compareCodePoints(a.experienceId, b.experienceId);
  });
}

export function formatRefForLine(ref) {
  if (typeof ref === 'string') return ref;
  if (isPlainObject(ref)) {
    const ledgerId = ref.sourceLedgerId ?? ref.ledgerId ?? '?';
    const id = ref.id ?? (Number.isInteger(ref.seq) ? `seq:${ref.seq}` : '?');
    return `${ref.ledger ?? '?'}:${ledgerId}${ref.forkId ? `/${ref.forkId}` : ''}:${id}${ref.hash ? `#${String(ref.hash).slice(0, 19)}` : ''}`;
  }
  return String(ref);
}

function formatEvidenceList(ids) {
  const list = Array.isArray(ids) ? ids : [];
  return list.length ? list.map(formatRefForLine).join(',') : '（无）';
}

function experienceDisplayValue(e) {
  if (e.layer === 'workspace') return e.experienceId;
  if (e.recordedRef) return e.recordedRef;
  return { ledger: e.layer, id: e.experienceId };
}

function experienceDisplayText(e) {
  if (e.layer === 'workspace') return e.experienceId;
  return formatRefForLine(experienceDisplayValue(e));
}

/** boot experience-index 行与 injected 描述。 */
export function renderExperienceIndex({ experiences, activeModes, config, goal = '', constraints = [] }) {
  const expCfg = config?.civilization?.experience ?? DEFAULT_CIVILIZATION.experience;
  const normalInject = Number.isInteger(expCfg.normalInject) ? expCfg.normalInject : 8;
  const limit = Number.isInteger(config?.civilization?.activeExperienceLimit) ? config.civilization.activeExperienceLimit : 500;
  const active = experiences.filter((e) => e.state === 'active' && experienceMatchesModes(e, activeModes));
  const normalAll = sortExperiencesForBoot(
    active.filter((e) => e.inject === 'normal' && e.kind !== 'auto-change'),
    { goal, constraints, activeModes },
  );
  const normal = normalAll.slice(0, normalInject);
  const autoAll = active
    .filter((e) => e.inject === 'index-only' || e.kind === 'auto-change')
    .slice()
    .sort((a, b) => {
      const ca = a.createdAt ?? '';
      const cb = b.createdAt ?? '';
      if (ca !== cb) return ca < cb ? 1 : -1;
      return compareCodePoints(a.experienceId, b.experienceId);
    });
  const overLimit = active.length > limit;
  const lines = [];
  const entries = [];
  for (const e of normal) {
    const line =
      `- [${e.kind ?? 'recipe'}] ${experienceDisplayText(e)} ${e.title} ` +
      `(layer=${e.layer}, modes=${(e.modes ?? []).length ? e.modes.join(',') : '（无）'}, ev=${formatEvidenceList(e.evidenceIds)}, at=${e.createdAt ?? '（无）'})` +
      `${e.conflict ? ' [conflict]' : ''}`;
    entries.push({ line, listKey: 'experienceNormal', value: experienceDisplayValue(e) });
    lines.push(line);
  }
  if (overLimit) {
    lines.push(`- [auto] active=${active.length} 超过 activeExperienceLimit=${limit}，仅计索引；用 rsi recall 查询`);
  } else {
    for (const e of autoAll) {
      const line = `- [auto] ${experienceDisplayText(e)}`;
      entries.push({ line, listKey: 'experienceAuto', value: experienceDisplayValue(e) });
      lines.push(line);
    }
  }
  if (lines.length === 0) return { lines: ['（无）'], entries: [], normalTotal: normalAll.length, autoTotal: autoAll.length };
  return { lines, entries, normalTotal: normalAll.length, autoTotal: autoAll.length };
}

// ---------------------------------------------------------------------------
// boot digest 纯函数
// ---------------------------------------------------------------------------

export const BOOTSTRAP_TEXT = [
  '本 run 不重放旧对话；需要细节用 bash 查账本、rsi recall、rsi experience show。',
  'boot digest 在 run 启动时装配一次；上下文压缩只改对话层，不替换本段之前的内核 section。',
  '经验、项目记忆、提示词补丁是线索，不是证据；引用必须回原始 actionId/evidenceId。',
  'boot digest 被截断时按标记里的命令取全量；摘要不是证据。',
].join('\n');

function truncateForPrompt(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) return '';
  let out = '';
  let bytes = 0;
  for (const ch of String(text ?? '')) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/** 按 UTF-8 行裁剪：保留尽量多的完整行 + 固定截断标记。返回 keptCount/partial/text/shown/omitted/total/truncated。 */
export function fitLines(sectionName, lines, cap) {
  const total = lines.length;
  const full = lines.join('\n');
  if (Buffer.byteLength(full, 'utf8') <= cap) {
    return { text: full, keptCount: total, shown: total, omitted: 0, total, truncated: false, partial: false, dropped: false };
  }
  const marker = (shown, omitted) =>
    `[truncated section=${sectionName} shown=${shown} omitted=${omitted} total=${total}; use \`rsi recall\` / \`rsi tools\` / \`rsi experience show\`]`;
  // 标记行必须落在 cap 内；连 shown=0 的标记都放不下时返回空文本并记 dropped（由 boot 摘要说明）。
  if (Buffer.byteLength(marker(0, total), 'utf8') > cap) {
    return { text: '', keptCount: 0, shown: 0, omitted: total, total, truncated: true, partial: false, dropped: true };
  }
  for (let k = total - 1; k >= 0; k -= 1) {
    const shown = k;
    const omitted = total - k;
    const body = k > 0 ? lines.slice(0, k).join('\n') : '';
    const text = k > 0 ? `${body}\n${marker(shown, omitted)}` : marker(shown, omitted);
    if (Buffer.byteLength(text, 'utf8') <= cap) {
      return { text, keptCount: k, shown, omitted, total, truncated: true, partial: false, dropped: false };
    }
  }
  return { text: '', keptCount: 0, shown: 0, omitted: total, total, truncated: true, partial: false, dropped: true };
}

function buildStateSummary(events, limit, facts) {
  const actions = [];
  const actionMap = new Map();
  const skipped = [];
  for (const ev of events) {
    const t = ev.type;
    if (t === 'action.registered') {
      const id = ev.data.actionId;
      if (!actionMap.has(id)) actionMap.set(id, { actionId: id, registered: ev, executed: null, evaluated: null, evidence: [] });
    } else if (t === 'action.executed') {
      const a = actionMap.get(ev.data.actionId);
      if (a) a.executed = ev;
    } else if (t === 'expectation.evaluated') {
      const a = actionMap.get(ev.data.actionId);
      if (a) a.evaluated = ev;
    } else if (t === 'evidence.recorded') {
      const a = actionMap.get(ev.data.actionId);
      if (a) a.evidence.push(ev);
    } else if (t === 'action.skipped') {
      skipped.push({ runId: ev.runId, turn: ev.data.turn, callIndex: ev.data.callIndex, callId: ev.data.callId, reason: ev.data.reason });
    }
  }
  for (const a of actionMap.values()) actions.push(a);
  const lines = [];
  const last = events[events.length - 1];
  if (last) lines.push(`- 账本头: seq=${last.seq}, hash=${last.hash}`);
  lines.push(`- 最近动作（最多 ${limit} 条，旧→新）:`);
  const recent = actions.slice(-limit);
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
  const unknown = Array.isArray(facts?.unknownActions) ? facts.unknownActions : [];
  if (unknown.length > 0) {
    lines.push('- 结果未知的动作（executed outcome=unknown；不会自动重跑，不要假设它成功或没有副作用）:');
    for (const a of unknown) lines.push(`  - ${a.actionId} | command=\`${truncateForPrompt(a.command ?? '', 200)}\` | outcome=${a.outcome ?? 'unknown'}`);
  } else {
    lines.push('- 结果未知的动作: 无');
  }
  if (skipped.length > 0) {
    lines.push('- 因中断未执行的工具调用（action.skipped；不要假定已执行，需要时重新决定）:');
    for (const s of skipped.slice(-10)) lines.push(`  - run=${s.runId ?? '?'} turn=${s.turn} callIndex=${s.callIndex} callId=${s.callId} reason=${s.reason}`);
  }
  return lines.join('\n');
}

function applyAddendaToSection(sectionName, lines, entries, addenda) {
  const list = addenda.filter((a) => a.section === sectionName);
  if (list.length === 0) return { lines, entries };
  let out = lines.length === 1 && lines[0] === '（无）' ? [] : lines.slice();
  let outEntries = entries.slice();
  out.push(ADDENDUM_NOTE);
  for (const a of list) {
    const wrapperIdx = out.length;
    out.push(`<!-- rsi:addendum changeId=${a.changeId} section=${a.section} sha256=${a.sha256} state=${a.state} -->`);
    outEntries.push({
      lineIndex: wrapperIdx,
      listKey: 'addendum',
      value: { changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, layer: a.layer ?? 'workspace' },
    });
    const text = String(a.text ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    for (const ln of text.split('\n')) out.push(ln);
  }
  return { lines: out, entries: outEntries };
}

/**
 * 装配 boot digest 与系统 sections。纯函数（不读时钟/网络；读取工作区文件仅限 prompt/memory 快照/工具 manifest）。
 * ctx: {ws, events, config, basePrompt, goal, sessionId, runId, activeModes, globalLayer, resumed, ledgerHead, fixed}
 */
export function buildBootDigest(ctx = {}) {
  const cfg = ctx.config?.civilization ?? normalizeCivilization({});
  const events = Array.isArray(ctx.events) ? ctx.events : [];
  const ws = ctx.ws;
  const fixed = isPlainObject(ctx.fixed) ? ctx.fixed : {};
  const fork = isPlainObject(ctx.fork) ? ctx.fork : null;
  const seed = fork && isPlainObject(fork.seed) ? fork.seed : null;
  const globalLayerEarly = isPlainObject(ctx.globalLayer) ? ctx.globalLayer : null;
  const modesState = resolveModeState(events, ctx.config, { fork, globalLayer: globalLayerEarly });
  const rawModes = Array.isArray(ctx.rawModes) ? ctx.rawModes : modesState.rawModes;
  const undefinedModes = Array.isArray(ctx.undefinedModes) ? ctx.undefinedModes : modesState.undefinedModes;
  const retiredModes = Array.isArray(ctx.retiredModes) ? ctx.retiredModes : modesState.retiredModes;
  const activeModes = Array.isArray(ctx.activeModes) && ctx.activeModes.length > 0 ? ctx.activeModes : modesState.activeModes;
  const facts = projectHardFacts(events, { sessionId: ctx.sessionId, runId: ctx.runId });
  const goal = typeof ctx.goal === 'string' && ctx.goal !== '' ? ctx.goal : facts.goal || '';
  const basePrompt = typeof ctx.basePrompt === 'string' ? ctx.basePrompt : '';
  const basePromptSha = sha256Tag(basePrompt);
  const globalLayer = {
    status: 'empty',
    head: null,
    experiences: [],
    constraints: [],
    tools: [],
    modes: [],
    ...(isPlainObject(ctx.globalLayer) ? ctx.globalLayer : {}),
  };

  let seedPrompts = null;
  if (seed) {
    if (Array.isArray(seed.prompts)) seedPrompts = seed.prompts;
    else if (isPlainObject(seed.prompts) && Array.isArray(seed.prompts.patches)) seedPrompts = seed.prompts.patches;
    else if (Array.isArray(seed.addenda)) seedPrompts = seed.addenda;
  }
  const activeAddenda = resolveActiveAddenda({ events, ws, activeModes, seed: seedPrompts });
  const bootAddenda = activeAddenda.slice().sort((a, b) => {
    if (a.section !== b.section) return compareCodePoints(a.section, b.section);
    const sa = a.appliedSeq ?? Number.MAX_SAFE_INTEGER;
    const sb = b.appliedSeq ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return compareCodePoints(a.changeId, b.changeId);
  });
  const promptSetSha = computePromptSetSha({ events, ws, activeModes, basePrompt, activeAddenda });

  const ledgerHead = fixed.ledgerHead !== undefined ? fixed.ledgerHead : ctx.ledgerHead ?? null;
  const globalStatus = fixed.globalStatus !== undefined ? fixed.globalStatus : globalLayer.status ?? 'empty';
  const globalHead = fixed.globalHead !== undefined ? fixed.globalHead : globalStatus === 'ok' ? globalLayer.head : null;
  const resumed = fixed.resumed !== undefined ? fixed.resumed : ctx.resumed ?? null;

  const sectionLines = new Map();
  const sectionEntries = new Map();
  const setSection = (name, lines, entries = []) => {
    sectionLines.set(name, lines);
    sectionEntries.set(name, entries);
  };

  // ---- boot section ----
  {
    const lines = [];
    const entries = [];
    const push = (line) => lines.push(line);
    push('boot.digest schema=rsi.boot.digest/1');
    push(`ledgerHead: seq=${ledgerHead?.seq ?? 'null'}, hash=${ledgerHead?.hash ?? 'null'}`);
    push(`global: status=${globalStatus}${globalStatus === 'ok' && globalHead ? `, head=${globalHead.ledgerId}@${globalHead.seq} ${globalHead.hash}` : ''}`);
    push(`activeModes: ${activeModes.length ? activeModes.join(', ') : '（无）'}`);
    if (undefinedModes.length > 0) push(`undefinedModes: ${undefinedModes.join(', ')}`);
    push(`promptSetSha: ${promptSetSha}`);
    push(
      `resumed: ${
        resumed ? `sessionId=${resumed.sessionId} previousRunId=${resumed.previousRunId} endStatus=${resumed.endStatus} endedAt=${resumed.endedAt}` : 'null'
      }`,
    );
    let lastEnd = null;
    let lastRunStart = null;
    for (const ev of events) {
      if (ev.type === 'run.started') lastRunStart = ev;
      else if (ev.type === 'run.ended' && (!lastRunStart || ev.runId === lastRunStart.runId)) lastEnd = ev;
    }
    push(`上次 run 结束: ${lastEnd ? `status=${lastEnd.data?.status ?? 'unknown'}${lastEnd.data?.reason ? ` reason=${truncateForPrompt(lastEnd.data.reason, 160)}` : ''} endedAt=${lastEnd.ts}` : '（无）'}`);

    const openIntents = (facts.openIntents ?? []).slice().sort((a, b) => {
      const ca = aCreatedAt(events, a) ?? '';
      const cb = aCreatedAt(events, b) ?? '';
      if (ca !== cb) return ca < cb ? -1 : 1;
      return compareCodePoints(a.intentId, b.intentId);
    });
    push(`开放 intent: ${openIntents.length}`);
    for (const i of openIntents) {
      const line = `- ${i.intentId} [${i.state}] ${truncateForPrompt(i.title, 120)}`.trimEnd();
      const lineIndex = lines.length;
      lines.push(line);
      entries.push({ lineIndex, listKey: 'openIntentIds', value: i.intentId });
    }

    const changes = projectChanges(events)
      .filter((c) => c.state === 'proposed' && c.proposedSeq != null)
      .slice()
      .sort((a, b) => (a.proposedSeq ?? 0) - (b.proposedSeq ?? 0) || compareCodePoints(a.changeId, b.changeId));
    push(`开放 change: ${changes.length}`);
    for (const c of changes) {
      const desc = c.kind === 'prompt' ? `section=${c.section ?? ''}` : `tool=${c.tool ?? ''}@${c.version ?? ''}`;
      const line = `- ${c.changeId} state=proposed kind=${c.kind} ${desc} verification=${c.verificationId ?? '（无）'}`;
      const lineIndex = lines.length;
      lines.push(line);
      entries.push({ lineIndex, listKey: 'changeIds', value: c.changeId });
    }
    const verifications = projectVerifications(events)
      .filter((v) => !v.verdict)
      .slice()
      .sort((a, b) => (a.planSeq ?? 0) - (b.planSeq ?? 0) || compareCodePoints(a.verificationId, b.verificationId));
    push(`开放 verification: ${verifications.length}`);
    for (const v of verifications) {
      const line = `- ${v.verificationId} mode=${v.mode ?? '（无）'} target=${v.planTarget?.kind ?? '?'}:${v.planTarget?.name ?? '?'} change=${v.changeId ?? '（无）'}`;
      const lineIndex = lines.length;
      lines.push(line);
      entries.push({ lineIndex, listKey: 'verificationIds', value: v.verificationId });
    }

    const unknown = (facts.unknownActions ?? []).slice().sort((a, b) => compareCodePoints(a.actionId ?? '', b.actionId ?? ''));
    push(unknown.length === 0 ? '未知/未闭合动作（结果未知；不要假设成功或没有副作用）: 无' : '未知/未闭合动作（结果未知；不要假设成功或没有副作用）:');
    for (const u of unknown) {
      const line = `- ${u.actionId} outcome=${u.outcome ?? 'unknown'} command=\`${truncateForPrompt(u.command ?? '', 200)}\``;
      const lineIndex = lines.length;
      lines.push(line);
      entries.push({ lineIndex, listKey: 'unknownActionIds', value: u.actionId });
    }

    const recoveryEvents = events.filter(
      (e) =>
        (e.type === 'action.executed' && e.data?.recovered === true) ||
        typeof e.data?.recoveredByRunId === 'string' ||
        (e.type === 'run.ended' && typeof e.data?.recoveredByRunId === 'string'),
    );
    push(`恢复事件: ${recoveryEvents.length}`);
    for (const ev of recoveryEvents) {
      const line = `- ${ev.id} ${ev.type}${ev.data?.reason ? ` reason=${truncateForPrompt(ev.data.reason, 100)}` : ''}`;
      const lineIndex = lines.length;
      lines.push(line);
      entries.push({ lineIndex, listKey: 'recoveryEventIds', value: ev.id });
    }

    push(`提示词补丁: ${bootAddenda.length}`);
    for (const a of bootAddenda) {
      const line = `- ${a.changeId} section=${a.section} state=${a.state} sha=${a.sha256}`;
      const lineIndex = lines.length;
      lines.push(line);
      entries.push({ lineIndex, listKey: 'addendumBoot', value: { changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, layer: a.layer ?? 'workspace' } });
    }

    // M9：约束不重复进受配额 boot 段（完整原文只在 constraints，永不截断）；非约束 unverified hint 明确标未核验。
    const hintEvents = events.filter(
      (ev) =>
        ev.type === 'human.hint' &&
        ev.data?.kind !== 'constraint' &&
        (ctx.sessionId === undefined || ctx.sessionId === null || ev.sessionId === ctx.sessionId || ev.data?.persistence === 'workspace'),
    );
    if (hintEvents.length > 0) {
      push('最近关键 hint:');
      for (const ev of hintEvents.slice(-10)) {
        const kind = ev.data?.kind ?? 'directive';
        const text = truncateForPrompt(String(ev.data?.text ?? ''), 1000);
        const verified = ev.data?.verified !== false;
        const line = `- [${kind}]${verified ? '' : '[未核验]'} ${text}`;
        const lineIndex = lines.length;
        lines.push(line);
        entries.push({ lineIndex, listKey: 'hintId', value: ev.id });
      }
    }

    const vetoes = events.filter((ev) => ev.type === 'human.veto');
    if (vetoes.length > 0) {
      push('未处理/最近 veto:');
      for (const ev of vetoes.slice(-5)) {
        push(`- ${ev.data?.commandId ?? '?'} target=${JSON.stringify(ev.data?.target ?? {})} reason=${truncateForPrompt(ev.data?.reason ?? '', 120)}`);
      }
    }
    setSection('boot', lines, entries);
  }

  // ---- tools ----
  const toolResolve = resolveToolCandidates({ workspaceEvents: events, globalLayer, activeModes, ws, fork });
  const seedConflictList = seed && Array.isArray(seed.conflicts) ? seed.conflicts.filter((c) => c && typeof c.name === 'string') : [];
  const mergedConflicts = toolResolve.conflicts.slice();
  for (const c of seedConflictList) {
    if (!mergedConflicts.some((x) => x.name === c.name)) {
      mergedConflicts.push({ name: c.name, code: c.code ?? 'TOOL_NAME_CONFLICT', exitCode: c.exitCode ?? 65, candidates: Array.isArray(c.candidates) ? c.candidates : [] });
    }
  }
  const toolView = {
    tools: Object.values(toolResolve.tools)
      .map((t) => {
        const info = readToolManifestInfo(ws, t.name, t.version);
        let manifest = null;
        if (t.versionDir) {
          try {
            manifest = JSON.parse(fs.readFileSync(path.join(t.versionDir, 'manifest.json'), 'utf8'));
          } catch {
            manifest = null;
          }
        }
        return {
          name: t.name,
          version: t.version,
          state: t.state,
          manifestSha256: t.manifestSha256,
          filesSha256: t.filesSha256,
          description: manifest?.description ?? info.description ?? '',
          usage: manifest?.args?.usage ?? info.usage ?? '',
          modes: Array.isArray(t.modes) ? t.modes : [],
          layer: t.layer,
          modeBinding: t.modeBinding ?? '',
        };
      })
      .sort((a, b) => compareCodePoints(a.name, b.name)),
    conflicts: mergedConflicts,
  };
  const toolConflictNames = new Set(toolView.conflicts.map((c) => c.name));
  {
    let lines = [];
    let entries = [];
    const extraTools = [];
    const knownToolNames = new Set(toolView.tools.map((t) => t.name));
    for (const [name, t] of Object.entries(projectTools(events))) {
      if (t.activeVersion) knownToolNames.add(name);
    }
    for (const ft of facts.tools ?? []) {
      if (!ft?.name || String(ft.name).startsWith('mode:') || knownToolNames.has(ft.name) || toolConflictNames.has(ft.name)) continue;
      extraTools.push({ name: ft.name, version: ft.version ?? null, state: ft.state ?? 'active', description: '', usage: '', modes: [], layer: 'workspace' });
      knownToolNames.add(ft.name);
    }
    for (const t of toolView.tools) knownToolNames.add(t.name);
    const toolsForSection = toolView.tools
      .concat(extraTools)
      .filter((t) => !toolConflictNames.has(t.name))
      .sort((a, b) => compareCodePoints(a.name, b.name));
    if (toolsForSection.length === 0) lines.push('（无）');
    for (const t of toolsForSection) {
      const desc = truncateForPrompt(t.description ?? '', 160);
      const usage = t.usage ? `；用法：${truncateForPrompt(t.usage, 120)}` : '';
      const modes = Array.isArray(t.modes) && t.modes.length ? ` modes=${t.modes.join(',')}` : '';
      const line = `- ${t.name}@${t.version ?? '?'} state=${t.state} layer=${t.layer}${modes}${desc ? ` — ${desc}` : ''}${usage}`;
      entries.push({ lineIndex: lines.length, listKey: 'tool', value: { name: t.name, version: t.version ?? null, state: t.state, layer: t.layer, modes: Array.isArray(t.modes) ? t.modes : [] } });
      lines.push(line);
    }
    for (const c of toolView.conflicts) {
      lines.push(`- 同名冲突：${c.name}${c.code ? ` code=${c.code}` : ''} 候选=${c.candidates.map((x) => `${x.layer ?? '?'}@${x.version ?? '?'}(${x.state ?? '?'})`).join(', ')}`);
    }
    const applied = applyAddendaToSection('tools', lines, entries, bootAddenda);
    setSection('tools', applied.lines, applied.entries);
  }

  // ---- modes ----
  {
    let lines = [];
    const entries = [];
    const catalog = modesState.catalog;
    if (activeModes.length === 0) lines.push('（无）');
    for (const m of activeModes) {
      const def = catalog.byName.get(m);
      if (def) {
        const closure = catalog.closureOf(m) ?? new Set([m]);
        const ext = (def.extends ?? []).length ? ` extends=${def.extends.join(',')}` : '';
        const desc = truncateForPrompt(def.description ?? '', 180);
        lines.push(`- ${m} layer=${def.layer}${ext} closure=${[...closure].sort(compareCodePoints).join(',')}${desc ? ` — ${desc}` : ''}`);
      } else {
        lines.push(`- ${m} layer=undefined`);
      }
    }
    for (const inv of modesState.invalid ?? []) {
      lines.push(`- invalid mode ${inv.name}: ${inv.reason}`);
    }
    {
      const switches = events.filter((e) => e.type === 'mode.switched' && (ctx.runId === undefined || ctx.runId === null || e.runId === ctx.runId));
      if (switches.length > 0) {
        lines.push('- 本 run 最近模式切换:');
        for (const sw of switches.slice(-5)) {
          const d = sw.data ?? {};
          const prev = Array.isArray(d.previousModes) ? d.previousModes.join(',') || '-' : '-';
          const now = Array.isArray(d.modes) ? d.modes.join(',') || '-' : '-';
          lines.push(`  - seq=${sw.seq} trigger=${d.trigger ?? '?'} ${prev}→${now}${d.proposalId ? ` proposal=${d.proposalId}` : ''}${d.commandId ? ` command=${d.commandId}` : ''}`);
        }
      }
    }
    const applied = applyAddendaToSection('modes', lines, entries, bootAddenda);
    setSection('modes', applied.lines, applied.entries);
  }

  // ---- fork section（仅 ctx.fork）----
  let forkOut = null;
  if (fork) {
    const fl = [];
    fl.push(`fork.mission: ${truncateForPrompt(fork.mission ?? '', 600)}`);
    fl.push(`fork.seedSha: ${seed?.seedSha ?? fork.seedSha ?? '（无）'}`);
    fl.push(
      `fork.seed: bootDigestRef=${seed?.bootDigestRef ? JSON.stringify(seed.bootDigestRef) : '（无）'} ` +
        `tools=${Array.isArray(seed?.tools) ? seed.tools.length : 0} ` +
        `experiences=${Array.isArray(seed?.experiences) ? seed.experiences.length : 0} ` +
        `modes=${Array.isArray(seed?.modes) ? seed.modes.length : 0} ` +
        `prompts=${seedPrompts ? seedPrompts.length : 0} ` +
        `conflicts=${Array.isArray(seed?.conflicts) ? seed.conflicts.length : 0}`,
    );
    fl.push(`fork.activeModes: ${activeModes.length ? activeModes.join(', ') : '（无）'}`);
    fl.push(`fork.globalHeadRef: ${fork.globalHeadRef ? JSON.stringify(fork.globalHeadRef) : '（无）'}`);
    const candidates = Array.isArray(fork.candidates) ? fork.candidates : [];
    fl.push(`fork.candidates: ${candidates.length}`);
    for (const c of candidates.slice(0, 10)) fl.push(`- ${truncateForPrompt(typeof c === 'string' ? c : JSON.stringify(c), 200)}`);
    setSection('fork', fl, []);
  }

  // ---- experience-index ----
  {
    const expState = projectExperienceState(events, { ws, globalLayer, fork });
    const constraintsTextForSort = (facts.constraints ?? []).map((c) => c.text ?? '');
    const idx = renderExperienceIndex({ experiences: expState.experiences, activeModes, config: ctx.config, goal, constraints: constraintsTextForSort });
    const baseEntries = [];
    let cursor = 0;
    for (const ent of idx.entries) {
      let at = -1;
      for (let i = cursor; i < idx.lines.length; i += 1) {
        if (idx.lines[i] === ent.line) {
          at = i;
          break;
        }
      }
      if (at >= 0) {
        baseEntries.push({ lineIndex: at, listKey: ent.listKey, value: ent.value });
        cursor = at + 1;
      }
    }
    const applied = applyAddendaToSection('experience-index', idx.lines, baseEntries, bootAddenda);
    setSection('experience-index', applied.lines, applied.entries);
  }

  // ---- memory ----
  const memoryResult = renderMemorySection({ ws, events, config: ctx.config });
  {
    const baseEntries = [];
    let cursor = 0;
    for (const ent of memoryResult.entries ?? []) {
      let at = -1;
      for (let i = cursor; i < memoryResult.lines.length; i += 1) {
        if (memoryResult.lines[i] === ent.line) {
          at = i;
          break;
        }
      }
      if (at >= 0) {
        baseEntries.push({ lineIndex: at, listKey: 'memoryFile', value: ent.value });
        cursor = at + 1;
      }
    }
    const applied = applyAddendaToSection('memory', memoryResult.lines, baseEntries, bootAddenda);
    setSection('memory', applied.lines, applied.entries);
  }

  // ---- state ----
  setSection('state', buildStateSummary(events, 6, facts).split('\n'), []);

  // ---- custom sections（仅来自补丁，name 升序）----
  const fixedSectionNames = new Set(['boot', ...(fork ? ['fork'] : []), 'tools', 'modes', 'experience-index', 'memory', 'state']);
  const customNames = [...new Set(bootAddenda.map((a) => a.section))]
    .filter((n) => !fixedSectionNames.has(n))
    .sort(compareCodePoints);
  for (const name of customNames) {
    const applied = applyAddendaToSection(name, [], [], bootAddenda);
    setSection(name, applied.lines, applied.entries);
  }

  // ---- 配额、优先级与截断（硬不变量 bytes ≤ maxBytes；标记/摘要/头部全计入）----
  const quotas = cfg.quotas;
  const maxBytes = cfg.bootDigestBytes;
  const quotaOf = (name) => (name === 'experience-index' ? quotas.experience : name === 'fork' ? 1024 : quotas[name] ?? 256);
  const headerBytes = (name) => Buffer.byteLength(`## ${name}\n`, 'utf8');
  const linesOf = (name) => sectionLines.get(name) ?? ['（无）'];

  // 自定义 section 巨多时，section 头也可能装不下；装入 display 的段占预算，装不下的段记录为
  // droppedCustom（仍保留在 truncation[]/boot 摘要里，绝不静默当成未激活）。
  const droppedCustom = [];
  let includedCustom = customNames.slice();
  const makeDisplay = (custom) => ['boot', ...(fork ? ['fork'] : []), 'tools', 'modes', ...custom, 'experience-index', 'memory', 'state'];
  const overheadOf = (display) => display.reduce((n, name) => n + headerBytes(name), 0) + 2 * Math.max(0, display.length - 1);
  // 给 boot 的截断摘要（≤192 字节 + 换行）预留空间，否则自定义 section 头可能把 contentBudget 挤到 0，
  // 导致「被裁掉的 section」连摘要都写不出来。
  const summaryReserve = Math.min(193, maxBytes);
  let display = makeDisplay(includedCustom);
  while (overheadOf(display) + summaryReserve > maxBytes && includedCustom.length > 0) {
    droppedCustom.push(includedCustom.pop());
    display = makeDisplay(includedCustom);
  }
  const droppedCustomNames = droppedCustom.slice().sort(compareCodePoints);
  const overhead = overheadOf(display);
  const contentBudget = Math.max(0, maxBytes - overhead);
  const priority = ['boot', ...(fork ? ['fork'] : []), 'tools', 'state', 'experience-index', 'modes', 'memory', ...includedCustom];

  const pass1 = new Map();
  {
    let remaining = contentBudget;
    for (const name of priority) {
      const cap = Math.min(quotaOf(name), Math.max(0, remaining));
      const res = fitLines(name, linesOf(name), cap);
      pass1.set(name, res);
      remaining -= Buffer.byteLength(res.text, 'utf8');
    }
  }
  const S = new Set(priority.filter((name) => {
    const r = pass1.get(name);
    return r && (r.truncated || r.dropped);
  }));
  const finalOut = new Map(pass1);
  if (S.size > 0 || droppedCustomNames.length > 0) {
    const capBoot = Math.min(quotaOf('boot'), contentBudget);
    const fitOneLine = (text, cap) => {
      if (cap <= 0) return '';
      if (Buffer.byteLength(text, 'utf8') <= cap) return text;
      const ell = '…';
      const ellB = Buffer.byteLength(ell, 'utf8');
      let out = '';
      let bytes = 0;
      for (const ch of text) {
        const b = Buffer.byteLength(ch, 'utf8');
        if (bytes + b + ellB > cap) break;
        out += ch;
        bytes += b;
      }
      return out ? `${out}${ell}` : '';
    };
    const buildSummary = () => {
      const droppedDisplay = display.filter((name) => S.has(name) && finalOut.get(name)?.dropped).map((name) => `${name}=dropped`);
      const droppedNames = [...droppedCustomNames.map((name) => `${name}=dropped`), ...droppedDisplay];
      const truncatedItems = display
        .filter((name) => S.has(name) && !finalOut.get(name)?.dropped)
        .map((name) => {
          const r = finalOut.get(name);
          return `${name}=${r.shown}/${r.total}`;
        });
      const droppedCount = droppedCustomNames.length + droppedDisplay.length;
      const prefix = droppedCount > 0 ? `dropped=${droppedCount}; ` : '';
      return `[truncated sections: ${prefix}${[...droppedNames, ...truncatedItems].join(', ')}]`;
    };
    // 二次分配可能让更多 section 越界；摘要须覆盖最终全部 truncated/dropped（不动点迭代）。
    for (let iter = 0; iter < display.length + 4; iter += 1) {
      const summary = buildSummary();
      const summaryBudget = Math.min(Buffer.byteLength(summary, 'utf8'), 192, capBoot);
      const sumText = summaryBudget > 0 ? fitOneLine(summary, summaryBudget) : '';
      const bootCap = sumText ? Math.max(0, capBoot - Buffer.byteLength(sumText, 'utf8') - 1) : capBoot;
      const bootContent = fitLines('boot', linesOf('boot'), bootCap);
      const bootFinal = { ...bootContent };
      bootFinal.text = sumText ? (bootContent.text ? `${bootContent.text}\n${sumText}` : sumText) : bootContent.text;
      finalOut.set('boot', bootFinal);
      let remaining = contentBudget - Buffer.byteLength(bootFinal.text, 'utf8');
      for (const name of priority) {
        if (name === 'boot') continue;
        const cap = Math.min(quotaOf(name), Math.max(0, remaining));
        const res = fitLines(name, linesOf(name), cap);
        finalOut.set(name, res);
        remaining -= Buffer.byteLength(res.text, 'utf8');
      }
      const nextS = display.filter((name) => {
        const r = finalOut.get(name);
        return r && (r.truncated || r.dropped);
      });
      let grew = false;
      for (const name of nextS) {
        if (!S.has(name)) {
          S.add(name);
          grew = true;
        }
      }
      // 即使集合不再增长，摘要里 shown/total 与 dropped 的取值也可能随二次分配改变；直到摘要文本稳定。
      const nextSumText = (() => {
        const nextSummary = buildSummary();
        const nextSummaryBudget = Math.min(Buffer.byteLength(nextSummary, 'utf8'), 192, capBoot);
        return nextSummaryBudget > 0 ? fitOneLine(nextSummary, nextSummaryBudget) : '';
      })();
      if (!grew && nextSumText === sumText) break;
    }
  }

  const truncation = [];
  for (const name of display) {
    const r = finalOut.get(name);
    if (r && (r.truncated || r.dropped)) {
      truncation.push({
        section: name,
        name,
        shown: r.shown,
        omitted: r.omitted,
        total: r.total,
        ...(r.dropped ? { dropped: true, reason: 'section_budget' } : {}),
      });
    }
  }
  for (const name of droppedCustomNames) {
    const total = linesOf(name).length;
    truncation.push({
      section: name,
      name,
      shown: 0,
      omitted: total,
      total,
      dropped: true,
      reason: 'section_header_budget',
    });
  }
  const fitted = finalOut;
  const keptLines = (name) => fitted.get(name)?.keptCount ?? 0;
  const collect = (listKey) => {
    const out = [];
    for (const [name, entries] of sectionEntries) {
      if (!display.includes(name)) continue;
      const kept = keptLines(name);
      for (const e of entries) {
        if (e.listKey === listKey && e.lineIndex < kept) out.push(e.value);
      }
    }
    return out;
  };

  // injected
  const constraintEventIds = [];
  for (const c of facts.constraints ?? []) {
    const ev = events.find((e) => e.seq === c.seq);
    if (ev?.id) constraintEventIds.push(ev.id);
  }
  const hintEventIds = [...new Set([...constraintEventIds, ...collect('hintId')])];
  const memShown = collect('memoryFile');
  const globalConstraints = Array.isArray(globalLayer.constraints) ? globalLayer.constraints : [];
  const globalConstraintRefs = globalConstraints.map((c) => (isPlainObject(c) ? c.ref : null)).filter((x) => isPlainObject(x));
  if (fork) {
    forkOut = {
      mission: fork.mission ?? '',
      seedSha: seed?.seedSha ?? fork.seedSha ?? null,
      candidates: Array.isArray(fork.candidates) ? fork.candidates : [],
      activeModes,
      globalHeadRef: fork.globalHeadRef ?? null,
      conflictNames: [...new Set([...toolConflictNames, ...(Array.isArray(seed?.conflicts) ? seed.conflicts.map((c) => c?.name).filter(Boolean) : [])])],
    };
  }
  const injected = {
    constraintEventIds,
    hintEventIds,
    globalConstraintRefs,
    toolVersions: collect('tool'),
    addenda: collect('addendum'),
    experiences: { normal: collect('experienceNormal'), auto: collect('experienceAuto') },
    memorySnapshotId: memShown.length > 0 ? memoryResult.snapshotId : null,
    memoryFiles: memShown,
    openIntentIds: collect('openIntentIds'),
    changeIds: collect('changeIds'),
    verificationIds: collect('verificationIds'),
    unknownActionIds: collect('unknownActionIds'),
    recoveryEventIds: collect('recoveryEventIds'),
    ...(forkOut
      ? {
          fork: {
            mission: forkOut.mission,
            seedSha: forkOut.seedSha,
            candidates: forkOut.candidates.length,
            activeModes: forkOut.activeModes,
            globalHeadRef: forkOut.globalHeadRef,
            conflictNames: forkOut.conflictNames,
          },
        }
      : {}),
  };

  const variableText = display.map((name) => `## ${name}\n${fitted.get(name).text}`).join('\n\n');
  const goalText = goal || '（无）';
  const constraintLines = [];
  for (const gc of globalConstraints) {
    if (typeof gc?.text === 'string') constraintLines.push(`- [constraint] ${gc.text}`);
  }
  for (const sc of Array.isArray(seed?.constraints) ? seed.constraints : []) {
    if (typeof sc?.text === 'string') constraintLines.push(`- [constraint] ${sc.text}`);
  }
  for (const c of facts.constraints ?? []) constraintLines.push(`- [constraint] ${c.text ?? ''}`);
  const constraintsText = constraintLines.length ? constraintLines.join('\n') : '（无）';
  const systemSectionsBase = [
    { name: 'base', text: basePrompt, inDigest: false },
    { name: 'goal', text: goalText, inDigest: false },
    { name: 'constraints', text: constraintsText, inDigest: false },
    ...display.map((name) => ({
      name,
      text: fitted.get(name).text,
      inDigest: true,
      ...(fitted.get(name).truncated || fitted.get(name).dropped ? { truncated: true } : {}),
    })),
    { name: 'bootstrap', text: BOOTSTRAP_TEXT, inDigest: false },
  ];
  const system = systemSectionsBase.map((s) => `## ${s.name}\n${s.text}`).join('\n\n');
  const sections = systemSectionsBase.map((s) => ({
    name: s.name,
    sha256: sha256Tag(s.text),
    bytes: Buffer.byteLength(s.text, 'utf8'),
    inDigest: s.inDigest,
    ...(s.truncated ? { truncated: true } : {}),
  }));
  const systemSections = systemSectionsBase.map((s) => ({
    ...s,
    sha256: sha256Tag(s.text),
    bytes: Buffer.byteLength(s.text, 'utf8'),
  }));
  const digestSha256 = sha256Tag(variableText);
  const systemSha256 = sha256Tag(system);

  return {
    schema: 'rsi.boot.digest/1',
    text: variableText,
    system,
    systemSections,
    sections,
    injected,
    bytes: Buffer.byteLength(variableText, 'utf8'),
    maxBytes,
    truncated: truncation.length > 0,
    truncation,
    digestSha256,
    systemSha256,
    promptSetSha,
    basePromptSha,
    activeModes,
    rawModes,
    undefinedModes,
    retiredModes,
    ...(modesState.invalid?.length ? { invalidModes: modesState.invalid } : {}),
    ledgerHead,
    globalHead,
    globalStatus,
    resumed,
    ...(forkOut ? { fork: forkOut } : {}),
    activeAddenda: activeAddenda.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, layer: a.layer ?? 'workspace' })),
    facts,
    goal,
    constraintsText,
  };
}

function aCreatedAt(events, intent) {
  const ev = events.find((e) => e.type === 'intent.created' && e.data?.intentId === intent.intentId);
  return ev?.data?.createdAt ?? null;
}

/** 系统 sections 列表（固定顺序，含 base/goal/constraints/bootstrap）。 */
export function renderSystemSections(ctx = {}) {
  return buildBootDigest(ctx).systemSections;
}

/** 构造 boot.digest 事件 data（字段按契约 §3.4）。 */
export function bootDigestEventData(result) {
  return {
    schema: result.schema,
    activeModes: result.activeModes,
    ...(Array.isArray(result.rawModes) ? { rawModes: result.rawModes } : {}),
    ...(Array.isArray(result.undefinedModes) ? { undefinedModes: result.undefinedModes } : {}),
    ledgerHead: result.ledgerHead ? { seq: result.ledgerHead.seq, hash: result.ledgerHead.hash } : null,
    globalHead: result.globalStatus === 'ok' && result.globalHead ? result.globalHead : null,
    globalStatus: result.globalStatus,
    promptSetSha: result.promptSetSha,
    basePromptSha: result.basePromptSha,
    resumed: result.resumed,
    ...(result.fork ? { fork: result.fork } : {}),
    injected: result.injected,
    sections: result.sections,
    text: result.text,
    bytes: result.bytes,
    maxBytes: result.maxBytes,
    truncated: result.truncated,
    truncation: result.truncation,
    digestSha256: result.digestSha256,
    systemSha256: result.systemSha256,
  };
}

export { buildStateSummary };
