// M1d 同名工具裁决：分层 + 模式绑定 + 显式冲突（v0.1 不静默选边、不生成限定名 shim）。
// 契约：docs/m1cd-contract.md §10。
import fs from 'node:fs';
import path from 'node:path';
import { projectTools, compareCodePoints, snapshotShaOf, checkRequires } from './tools.mjs';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function modeBindingOf(modes) {
  return Array.isArray(modes) && modes.length > 0 ? modes.slice().sort(compareCodePoints).join(',') : '';
}

function readManifest(ws, name, version) {
  if (!ws) return null;
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tools', name, 'versions', version, 'manifest.json'), 'utf8'));
    return isPlainObject(obj) ? obj : null;
  } catch {
    return null;
  }
}

function modesOfBinding(binding) {
  if (!binding) return [];
  return binding.split(',').filter(Boolean);
}

/** 按 semver 数值比较（1.10.0 > 1.9.0）；非 semver 回退字符串比较。 */
function compareVersionDesc(a, b) {
  const pa = /^(\d+)\.(\d+)\.(\d+)/.exec(String(a ?? ''));
  const pb = /^(\d+)\.(\d+)\.(\d+)/.exec(String(b ?? ''));
  if (pa && pb) {
    for (let i = 1; i <= 3; i += 1) {
      const x = Number(pa[i]);
      const y = Number(pb[i]);
      if (x !== y) return y - x;
    }
    const ra = String(a).slice(pa[0].length);
    const rb = String(b).slice(pb[0].length);
    return compareCodePoints(rb, ra);
  }
  return compareCodePoints(String(b ?? ''), String(a ?? ''));
}

function candidateFromWorkspace(ws, name, binding, ver, v, layer = 'workspace') {
  const manifest = readManifest(ws, name, ver);
  const modes = Array.isArray(v.modes) && v.modes.length ? v.modes : manifest && Array.isArray(manifest.modes) && manifest.modes.length ? manifest.modes : modesOfBinding(binding);
  const requiresMissing = manifest ? checkRequires(manifest) : [];
  const healthy = !v.quarantined && v.health !== 'tampered';
  return {
    name,
    version: ver,
    state: v.phase,
    layer,
    modes,
    modeBinding: binding,
    manifestSha256: v.manifestSha256 ?? manifest?.integrity?.manifestSha256 ?? null,
    filesSha256: v.filesSha256 ?? manifest?.integrity?.filesSha256 ?? null,
    snapshotSha256:
      v.snapshotSha256 ??
      (manifest?.integrity?.manifestSha256 && manifest?.integrity?.filesSha256
        ? snapshotShaOf({ manifestSha256: manifest.integrity.manifestSha256, filesSha256: manifest.integrity.filesSha256 })
        : null),
    versionDir: path.join(path.resolve(ws), '.rsi', 'tools', name, 'versions', ver),
    entry: manifest?.entry ?? null,
    runtime: manifest?.runtime ?? null,
    timeoutMs: manifest?.timeoutMs ?? null,
    healthy,
    requiresOk: requiresMissing.length === 0,
    quarantined: Boolean(v.quarantined),
    _manifest: manifest,
  };
}

function candidateFromSeed(ws, st) {
  const modes = Array.isArray(st.modes) ? st.modes.filter((x) => typeof x === 'string') : [];
  const binding = typeof st.modeBinding === 'string' ? st.modeBinding : modeBindingOf(modes);
  const manifest = ws && st.version ? readManifest(ws, st.name, st.version) : null;
  const seedRequiresMissing = manifest ? checkRequires(manifest) : [];
  const dir =
    typeof st.versionDir === 'string'
      ? st.versionDir
      : ws && st.version
        ? path.join(path.resolve(ws), '.rsi', 'tools', st.name, 'versions', st.version)
        : null;
  return {
    name: st.name,
    version: st.version ?? null,
    state: st.state ?? 'stable',
    layer: st.layer ?? 'fork',
    modes,
    modeBinding: binding,
    manifestSha256: st.manifestSha256 ?? st.manifestSha ?? manifest?.integrity?.manifestSha256 ?? null,
    filesSha256: st.filesSha256 ?? st.filesSha ?? manifest?.integrity?.filesSha256 ?? null,
    snapshotSha256: st.snapshotSha256 ?? st.snapshotSha ?? null,
    versionDir: dir,
    entry: st.entry ?? manifest?.entry ?? null,
    runtime: st.runtime ?? manifest?.runtime ?? null,
    timeoutMs: st.timeoutMs ?? manifest?.timeoutMs ?? null,
    healthy: st.healthy !== false && !st.quarantined,
    requiresOk: seedRequiresMissing.length === 0,
    quarantined: Boolean(st.quarantined),
    _manifest: manifest,
  };
}

function candidateFromGlobal(t) {
  const modes = Array.isArray(t.modes) ? t.modes.filter((x) => typeof x === 'string') : [];
  const binding = typeof t.modeBinding === 'string' ? t.modeBinding : modeBindingOf(modes);
  return {
    name: t.name,
    version: t.version,
    state: t.state ?? 'stable',
    layer: 'global',
    modes,
    modeBinding: binding,
    manifestSha256: t.manifestSha256 ?? null,
    filesSha256: t.filesSha256 ?? null,
    snapshotSha256: t.snapshotSha256 ?? null,
    versionDir: t.versionDir ?? null,
    entry: t.entry ?? null,
    runtime: t.runtime ?? null,
    timeoutMs: t.timeoutMs ?? null,
    healthy: t.integrity !== 'corrupt',
    quarantined: false,
    _manifest: null,
  };
}

/**
 * 解析工具候选（纯函数 + 读工作区 manifest 取 entry/runtime）。契约 §10.2。
 */
export function resolveToolCandidates({ workspaceEvents = [], globalLayer = null, activeModes = [], name = null, ws = null, fork = null } = {}) {
  const modesNow = Array.isArray(activeModes) ? activeModes : null;
  const all = [];
  const tools = projectTools(workspaceEvents);
  for (const [toolName, t] of Object.entries(tools)) {
    for (const [binding, b] of Object.entries(t.bindings ?? {})) {
      if (!b || !b.activeVersion) continue;
      const v = t.versions[b.activeVersion];
      if (!v || (v.phase !== 'trial' && v.phase !== 'stable')) continue;
      all.push(candidateFromWorkspace(ws, toolName, binding, b.activeVersion, v));
    }
  }
  if (fork && isPlainObject(fork.seed) && Array.isArray(fork.seed.tools)) {
    const workspaceNames = new Set(Object.keys(tools));
    for (const st of fork.seed.tools) {
      if (!isPlainObject(st) || typeof st.name !== 'string') continue;
      if (workspaceNames.has(st.name)) continue;
      all.push(candidateFromSeed(ws, st));
    }
  }
  if (globalLayer && Array.isArray(globalLayer.tools)) {
    for (const gt of globalLayer.tools) {
      if (!isPlainObject(gt) || typeof gt.name !== 'string' || gt.active === false) continue;
      all.push(candidateFromGlobal(gt));
    }
  }
  if (typeof name === 'string') {
    for (let i = all.length - 1; i >= 0; i -= 1) if (all[i].name !== name) all.splice(i, 1);
  }

  const byName = new Map();
  for (const c of all) {
    if (!byName.has(c.name)) byName.set(c.name, []);
    byName.get(c.name).push(c);
  }

  const layerRank = (l) => (l === 'workspace' ? 0 : l === 'fork' ? 1 : 2);
  const outTools = {};
  const conflicts = [];
  const unavailable = [];
  const candidatesOut = {};

  for (const [toolName, list] of [...byName.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
    // 去重 (layer, version)
    const seen = new Set();
    let uniq = [];
    for (const c of list) {
      const key = `${c.layer}\u0000${c.version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push(c);
    }
    candidatesOut[toolName] = uniq.map((c) => ({
      layer: c.layer,
      version: c.version,
      modes: c.modes,
      modeBinding: c.modeBinding,
      state: c.state,
      manifestSha256: c.manifestSha256,
      snapshotSha256: c.snapshotSha256,
      healthy: c.healthy,
    }));
    // 模式过滤
    const modeMatched = uniq.filter((c) => {
      if (modesNow === null) return true;
      const modes = c.modes ?? [];
      return modes.length === 0 || modes.some((m) => modesNow.includes(m));
    });
    if (modeMatched.length === 0) {
      unavailable.push({ name: toolName, reason: 'not_in_active_modes' });
      continue;
    }
    // 候选集要求：requires 不满足/不健康/隔离的版本先排除（诊断），不参与层选择；因此不健康的
    // 工作区版本不会压过健康的全局版本。
    let healthyAll = modeMatched.filter((c) => c.healthy && !c.quarantined);
    if (healthyAll.length === 0) {
      unavailable.push({ name: toolName, reason: modeMatched.some((c) => c.quarantined) ? 'quarantined' : 'unhealthy' });
      continue;
    }
    // requires 不满足的本地候选：若存在可用的全局候选则不压过全局（P1-16）；同层无替代时保留给 runner 报告加载失败（M1a 语义）。
    if (healthyAll.some((c) => c.layer === 'global')) {
      const filtered = healthyAll.filter((c) => c.layer === 'global' || c.requiresOk !== false);
      if (filtered.length > 0) healthyAll = filtered;
    }
    // 层优先
    const minRank = Math.min(...healthyAll.map((c) => layerRank(c.layer)));
    const layerGroup = healthyAll.filter((c) => layerRank(c.layer) === minRank);
    // 同层内：模式绑定优先于共性
    const binding = layerGroup.filter((c) => (c.modes ?? []).length > 0);
    let group = binding.length > 0 ? binding : layerGroup.filter((c) => (c.modes ?? []).length === 0);
    if (group.length === 0) group = layerGroup;
    const healthy = group;
    // 同哈希折叠
    const bySnap = new Map();
    for (const c of healthy) {
      const key = c.snapshotSha256 ?? `${c.manifestSha256 ?? ''}|${c.filesSha256 ?? ''}`;
      if (!bySnap.has(key)) bySnap.set(key, []);
      bySnap.get(key).push(c);
    }
    if (bySnap.size > 1) {
      const cands = healthy.slice().sort((a, b) => {
        const vc = compareVersionDesc(a.version, b.version);
        if (vc !== 0) return vc;
        return compareCodePoints(String(a.manifestSha256 ?? ''), String(b.manifestSha256 ?? ''));
      });
      conflicts.push({
        name: toolName,
        code: 'TOOL_NAME_CONFLICT',
        exitCode: 65,
        candidates: cands.map((c) => ({
          layer: c.layer,
          version: c.version,
          modes: c.modes,
          manifestSha256: c.manifestSha256,
          snapshotSha256: c.snapshotSha256,
          healthy: c.healthy,
        })),
      });
      continue;
    }
    const pick = [...bySnap.values()][0][0];
    outTools[toolName] = {
      status: 'resolved',
      name: toolName,
      layer: pick.layer,
      version: pick.version,
      state: pick.state,
      binding: pick.modeBinding,
      modeBinding: pick.modeBinding,
      modes: pick.modes,
      manifestSha256: pick.manifestSha256,
      filesSha256: pick.filesSha256,
      snapshotSha256: pick.snapshotSha256,
      versionDir: pick.versionDir,
      entry: pick.entry,
      runtime: pick.runtime,
      timeoutMs: pick.timeoutMs,
    };
  }

  return { tools: outTools, conflicts, unavailable, candidates: candidatesOut };
}

export { resolveToolCandidates as resolveTools };
