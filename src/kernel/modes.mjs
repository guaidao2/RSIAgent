// M1d 模式：定义校验、目录投影（工作区覆盖全局/seed 基线）、extends 闭包、activeModes 解析、veto 集。
// 契约：docs/m1cd-contract.md §8、§9。
import { sha256Tag, canonicalize } from './ledger.mjs';
import { compareCodePoints } from './tools.mjs';

export const MODE_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const RESERVED_MODE_NAMES = Object.freeze(['common', 'global', 'workspace', 'all', 'active', 'none']);
export const MODE_LIMITS = Object.freeze({ descriptionChars: 500, maxExtends: 8, maxTags: 16, tagChars: 32 });

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function validateModeName(name) {
  if (typeof name !== 'string' || !MODE_NAME_RE.test(name)) return '模式名必须匹配 ^[a-z][a-z0-9-]{1,31}$';
  if (RESERVED_MODE_NAMES.includes(name)) return `模式名是保留名：${name}`;
  return null;
}

/** 校验模式定义字段；返回 {ok, errors, definition}。 */
export function validateModeDefinition(raw) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['模式定义必须是对象'], definition: null };
  const nameErr = validateModeName(raw.name);
  if (nameErr) errors.push(nameErr);
  const description = raw.description === undefined ? '' : raw.description;
  if (typeof description !== 'string' || description.length > MODE_LIMITS.descriptionChars) errors.push(`description 必须是不超过 ${MODE_LIMITS.descriptionChars} 字符的字符串`);
  let extendsList = [];
  if (raw.extends !== undefined) {
    if (!Array.isArray(raw.extends) || raw.extends.some((x) => typeof x !== 'string')) errors.push('extends 必须是字符串数组');
    else {
      extendsList = [...new Set(raw.extends)];
      if (extendsList.length > MODE_LIMITS.maxExtends) errors.push(`extends 最多 ${MODE_LIMITS.maxExtends} 个`);
      for (const e of extendsList) {
        if (e === raw.name) errors.push('extends 不能包含自身');
        const eErr = validateModeName(e);
        if (eErr) errors.push(`extends 名字不合法：${e}`);
      }
    }
  }
  let tags = [];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.some((x) => typeof x !== 'string')) errors.push('tags 必须是字符串数组');
    else {
      if (raw.tags.length > MODE_LIMITS.maxTags) errors.push(`tags 最多 ${MODE_LIMITS.maxTags} 个`);
      for (const t of raw.tags) {
        if (t.length === 0 || t.length > MODE_LIMITS.tagChars) errors.push(`tag 必须是 1..${MODE_LIMITS.tagChars} 字符`);
      }
      tags = raw.tags.slice();
    }
  }
  if (errors.length > 0) return { ok: false, errors, definition: null };
  return {
    ok: true,
    errors: [],
    definition: { name: raw.name, description, extends: extendsList, tags },
  };
}

/** definitionSha256 = H({name, description, extends:排序, tags:排序})。 */
export function modeDefinitionSha(def) {
  return sha256Tag(
    canonicalize({
      name: def.name,
      description: def.description ?? '',
      extends: [...(def.extends ?? [])].sort(compareCodePoints),
      tags: [...(def.tags ?? [])].sort(compareCodePoints),
    }),
  );
}

function refOf(ev) {
  if (!ev || typeof ev !== 'object') return null;
  return ev.id ? { ledger: 'workspace', id: ev.id, seq: ev.seq, hash: ev.hash } : { seq: ev.seq, hash: ev.hash };
}

function makeEntry(src, { layer, state, eventRef, retiredBy = null }) {
  const d = src;
  const nested = isPlainObject(d.definition) ? d.definition : {};
  const pick = (k) => (d[k] !== undefined ? d[k] : nested[k]);
  const def = {
    name: pick('name'),
    description: typeof pick('description') === 'string' ? pick('description') : '',
    extends: Array.isArray(pick('extends')) ? pick('extends').filter((x) => typeof x === 'string') : [],
    tags: Array.isArray(pick('tags')) ? pick('tags').filter((x) => typeof x === 'string') : [],
  };
  let invalidReason = null;
  const nameErr = validateModeName(def.name);
  if (nameErr) invalidReason = nameErr;
  const declaredSha = d.definitionSha256 ?? d.definitionSha;
  if (declaredSha !== undefined && declaredSha !== null) {
    const want = modeDefinitionSha(def);
    if (declaredSha !== want) invalidReason = 'definition_sha_mismatch';
  }
  return {
    name: typeof def.name === 'string' ? def.name : null,
    layer,
    modeId: typeof d.modeId === 'string' ? d.modeId : typeof nested.modeId === 'string' ? nested.modeId : null,
    description: def.description,
    extends: def.extends,
    tags: def.tags,
    definitionSha256: modeDefinitionSha(def),
    registrationRef: d.registrationRef ?? eventRef ?? null,
    origin: d.origin ?? null,
    state,
    retiredBy,
    ...(invalidReason ? { invalid: true, invalidReason } : {}),
    _def: def,
  };
}

/**
 * 目录投影（契约 §8.1）。
 * 返回 {byName: Map<name, entry>, entries: [...], invalid: [...], retired: [...]}，entry 为生效定义。
 */
export function resolveModeCatalog({ events = [], globalLayer = null, fork = null } = {}) {
  const workspaceDefs = new Map(); // name -> entry
  const workspaceRetired = new Map(); // name -> entry
  const seedDefs = new Map();
  const seedRetired = new Map();
  const globalActive = new Map();
  const globalAll = new Map();

  // fork.seed 基线
  const seed = fork && isPlainObject(fork.seed) ? fork.seed : null;
  if (seed && Array.isArray(seed.modes)) {
    for (const m of seed.modes) {
      if (!isPlainObject(m) || typeof m.name !== 'string') continue;
      if (m.state === 'retired') continue;
      seedDefs.set(m.name, makeEntry(m, { layer: m.layer ?? 'fork', state: 'active', eventRef: m.originRef ?? m.registrationRef ?? null }));
    }
  }
  // global 层
  if (Array.isArray(globalLayer?.modes)) {
    for (const m of globalLayer.modes) {
      if (!isPlainObject(m) || typeof m.name !== 'string') continue;
      const entry = makeEntry(m, {
        layer: 'global',
        state: m.state === 'retired' ? 'retired' : 'active',
        eventRef: m.registrationRef ?? null,
        retiredBy: m.retiredBy ?? null,
      });
      globalAll.set(m.name, entry);
      if (entry.state === 'active' && !entry.invalid) globalActive.set(m.name, entry);
    }
  }

  // workspace 事件：按 seq 顺序
  const ordered = [...(Array.isArray(events) ? events : [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  for (const ev of ordered) {
    const d = ev.data ?? {};
    if (ev.type === 'mode.registered') {
      if (d.layer === 'global') continue;
      const entry = makeEntry(d, { layer: 'workspace', state: 'active', eventRef: refOf(ev) });
      if (entry.name) {
        workspaceDefs.set(entry.name, entry);
        workspaceRetired.delete(entry.name);
      }
    } else if (ev.type === 'mode.retired') {
      if (d.layer === 'global') continue;
      const name = d.name;
      if (typeof name !== 'string') continue;
      const cur = workspaceDefs.get(name);
      if (cur && (!d.modeId || cur.modeId === d.modeId || cur.modeId === null)) {
        workspaceDefs.delete(name);
        const retired = { ...cur, state: 'retired', retiredBy: { ledger: 'workspace', eventId: ev.id ?? null, seq: ev.seq, reason: d.reason ?? null } };
        workspaceRetired.set(name, retired);
        continue;
      }
      const seedCur = seedDefs.get(name);
      if (seedCur && (!d.modeId || seedCur.modeId === d.modeId || seedCur.modeId === null)) {
        seedDefs.delete(name);
        const retired = { ...seedCur, state: 'retired', retiredBy: { ledger: 'workspace', eventId: ev.id ?? null, seq: ev.seq, reason: d.reason ?? null } };
        seedRetired.set(name, retired);
      }
    }
  }

  // 生效定义：workspace > seed(fork) > global
  const names = new Set([...workspaceDefs.keys(), ...workspaceRetired.keys(), ...seedDefs.keys(), ...seedRetired.keys(), ...globalAll.keys()]);
  const effective = new Map();
  const history = new Map();
  for (const name of names) {
    const chosen =
      workspaceDefs.get(name) ??
      seedDefs.get(name) ??
      globalActive.get(name) ??
      workspaceRetired.get(name) ??
      seedRetired.get(name) ??
      globalAll.get(name) ??
      null;
    if (!chosen) continue;
    history.set(name, chosen);
    if (chosen.state === 'active' && !chosen.invalid) effective.set(name, chosen);
  }

  // extends 闭包校验（只按最终生效定义解析）。
  const invalid = new Map();
  const valid = new Map();
  const visit = (name, stack) => {
    if (valid.has(name)) return valid.get(name);
    if (invalid.has(name)) return null;
    const entry = effective.get(name);
    if (!entry) {
      invalid.set(name, { name, reason: 'extends_unresolved' });
      return null;
    }
    if (stack.includes(name)) {
      invalid.set(name, { name, reason: 'extends_cycle' });
      return null;
    }
    const closure = new Set([name]);
    for (const ext of entry.extends ?? []) {
      const r = visit(ext, [...stack, name]);
      if (!r) {
        invalid.set(name, { name, reason: invalid.get(ext)?.reason ?? 'extends_unresolved', missing: ext });
        return null;
      }
      for (const x of r.closure) closure.add(x);
    }
    const out = { count: closure.size, closure };
    valid.set(name, out);
    return out;
  };
  for (const name of effective.keys()) visit(name, []);

  const effectiveFinal = new Map();
  for (const [name, entry] of effective) {
    if (valid.has(name)) effectiveFinal.set(name, entry);
    else if (!invalid.has(name)) invalid.set(name, { name, reason: 'extends_unresolved' });
  }
  const byName = new Map();
  for (const [name, entry] of effectiveFinal) byName.set(name, entry);
  return {
    byName,
    entries: [...effectiveFinal.values()].sort((a, b) => compareCodePoints(a.name, b.name)),
    invalid: [...invalid.values()].sort((a, b) => compareCodePoints(a.name, b.name)),
    retired: [...history.values()].filter((x) => x.state === 'retired'),
    closureOf(name) {
      return valid.get(name)?.closure ?? null;
    },
  };
}

/** 解析 mode.switched / config / fork 初始集合（不展开，仅原始名字）。 */
export function resolveRawModes(events, config, { fork = null } = {}) {
  let modes = Array.isArray(config?.modes) ? config.modes.filter((x) => typeof x === 'string') : [];
  let fromSwitch = false;
  for (const ev of events ?? []) {
    if (ev.type !== 'mode.switched' && ev.type !== 'mode.set') continue;
    const d = ev.data ?? {};
    if (Array.isArray(d.modes)) {
      modes = d.modes.filter((x) => typeof x === 'string');
      fromSwitch = true;
    } else if (typeof d.mode === 'string') {
      modes = [d.mode];
      fromSwitch = true;
    }
  }
  if (!fromSwitch && fork) {
    // 契约 §8.2/Q12：fork.seed.activeModes 优先；seed 未带时才取 fork.created.activeModes。
    if (Array.isArray(fork.seed?.activeModes)) modes = fork.seed.activeModes.filter((x) => typeof x === 'string');
    else if (Array.isArray(fork.activeModes)) modes = fork.activeModes.filter((x) => typeof x === 'string');
  }
  const rawModes = [...new Set(modes)].sort(compareCodePoints);
  return { rawModes, fromSwitch };
}

/**
 * 完整模式状态：{rawModes, activeModes, catalog, packages, undefinedModes, retiredModes, invalidModes, definitions, vetoed, conflicts}
 */
export function resolveModeState(events, config, { fork = null, globalLayer = null, explicitActive = null } = {}) {
  const catalog = resolveModeCatalog({ events, globalLayer, fork });
  const rawInfo = resolveRawModes(events, config, { fork });
  let rawModes = rawInfo.rawModes;
  if (Array.isArray(explicitActive)) rawModes = [...new Set(explicitActive.filter((x) => typeof x === 'string'))].sort(compareCodePoints);

  const activeSet = new Set();
  const undefinedModes = [];
  const retiredModes = [];
  const invalidModes = [];
  for (const m of rawModes) {
    const entry = catalog.byName.get(m);
    if (entry) {
      const closure = catalog.closureOf(m);
      if (closure) for (const x of closure) activeSet.add(x);
      continue;
    }
    const hist = catalog.retired.find((r) => r.name === m);
    const inv = catalog.invalid.find((r) => r.name === m);
    if (inv) {
      invalidModes.push(m);
      continue;
    }
    if (hist) {
      retiredModes.push(m);
      continue;
    }
    // 未定义名字：保留为标签（M1b 兼容）
    undefinedModes.push(m);
    activeSet.add(m);
  }
  const activeModes = [...activeSet].sort(compareCodePoints);
  const packages = activeModes
    .filter((m) => catalog.byName.has(m))
    .map((name) => {
      const entry = catalog.byName.get(name);
      const closure = [...(catalog.closureOf(name) ?? new Set([name]))].sort(compareCodePoints);
      return {
        name,
        layer: entry.layer,
        definition: entry,
        closure,
        entryCounts: { tools: 0, prompts: 0, experiences: 0 },
      };
    });
  return {
    rawModes,
    activeModes,
    catalog,
    packages,
    undefinedModes: undefinedModes.sort(compareCodePoints),
    retiredModes: retiredModes.sort(compareCodePoints),
    invalidModes: invalidModes.sort(compareCodePoints),
    definitions: catalog.entries,
    invalid: catalog.invalid,
  };
}

/** M1b 兼容签名：返回 {rawModes, activeModes, undefinedModes, ...}。 */
export function resolveActiveModes(events, config, { fork = null, globalLayer = null, explicitActive = null } = {}) {
  const st = resolveModeState(events, config, { fork, globalLayer, explicitActive });
  return {
    rawModes: st.rawModes,
    activeModes: st.activeModes,
    undefinedModes: st.undefinedModes,
    retiredModes: st.retiredModes,
    invalidModes: st.invalidModes,
    catalog: st.catalog,
    definitions: st.definitions,
    packages: st.packages,
  };
}

/** 当前被 veto 的模式名集合（human.veto target.type=mode 或 modeName；mode.switched.clearsVeto 解除）。 */
export function vetoedModeNames(events) {
  const set = new Set();
  for (const ev of events ?? []) {
    if (ev.type === 'human.veto') {
      const t = ev.data?.target ?? {};
      if (t.type === 'mode' && typeof t.name === 'string') set.add(t.name);
      if (t.type === 'modeName' && typeof t.name === 'string') set.add(t.name);
    } else if (ev.type === 'mode.switched') {
      for (const n of Array.isArray(ev.data?.clearsVeto) ? ev.data.clearsVeto : []) set.delete(n);
    }
  }
  return set;
}

/** 被 human.veto{target.type:"modeProposal"} 否决的 create/extend/retire 提案所涉及的名字（阻止同名再次 agent 提议）。 */
export function vetoedModeProposalNames(events) {
  const names = new Set();
  const proposals = new Map();
  for (const ev of events ?? []) {
    if (ev.type === 'mode.proposed' && typeof ev.data?.proposalId === 'string') proposals.set(ev.data.proposalId, ev);
  }
  for (const ev of events ?? []) {
    if (ev.type !== 'human.veto') continue;
    const t = ev.data?.target ?? {};
    if (t.type !== 'modeProposal' || typeof t.id !== 'string') continue;
    const prop = proposals.get(t.id);
    if (!prop) continue;
    if (prop.data?.action === 'activate' || prop.data?.action === 'deactivate') continue;
    const name = prop.data?.definition?.name ?? (Array.isArray(prop.data?.modes) ? prop.data.modes[0] : null) ?? prop.data?.modeId;
    if (typeof name === 'string') names.add(name);
  }
  return names;
}

/** 模式提案/切换时检查 extends 闭包是否可解析（在合并目录上）。返回 {ok, errors, closure}。 */
export function checkExtendsResolvable({ events, globalLayer, fork, name, definition }) {
  const errors = [];
  const catalog = resolveModeCatalog({ events, globalLayer, fork });
  const effective = new Map(catalog.byName);
  // 模拟本次注册/覆盖：name -> provided definition
  const candidate = { name, description: definition.description ?? '', extends: definition.extends ?? [], tags: definition.tags ?? [], state: 'active', layer: 'workspace' };
  effective.set(name, candidate);
  const seen = new Set();
  const stack = [];
  const visit = (n) => {
    if (seen.has(n)) return true;
    if (stack.includes(n)) {
      errors.push(`extends 成环：${[...stack, n].join(' -> ')}`);
      return false;
    }
    const e = effective.get(n);
    if (!e) {
      errors.push(`extends 无法解析：${n}`);
      return false;
    }
    stack.push(n);
    for (const ext of e.extends ?? []) {
      if (!visit(ext)) return false;
    }
    stack.pop();
    seen.add(n);
    return true;
  };
  const ok = visit(name);
  return { ok, errors, closure: ok ? [...seen] : [] };
}

export { refOf as modeEventRef, modeDefinitionSha as definitionShaOf };
