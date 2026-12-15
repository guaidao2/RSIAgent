// UI 插件层（M1e）：manifest/完整性/发现/注册表/active 解析/quarantine 投影。
// 契约：docs/m1e-contract.md §3。本模块不承载账本写入——事件由内核/受信控制事务通过传入的 emit 落账。
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {
  scanToolDirectory,
  manifestHashOf,
  snapshotShaOf,
  normalizeRelativePosix,
  isValidVersion,
  atomicWriteFile,
  readJsonFileOrNull,
  nodeSatisfies,
  findCommandOnPath,
  compareCodePoints,
} from './tools.mjs';
import { canonicalize, sha256Tag } from './ledger.mjs';

export const UI_PLUGIN_SCHEMA = 'rsi.plugin/1';
export const PLUGIN_REGISTRY_SCHEMA = 'rsi.plugins.registry/1';
export const UI_PLUGIN_RESERVED = Object.freeze(['rsi', 'bash', 'read_image', 'write_file', 'apply_patch', 'read_file']);
export const BUILTIN_UI_NAME = 'tui';
export const BUILTIN_UI_VERSION = '1.0.0';
export const PLUGIN_KIND_UI = 'ui';

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

export function uiPluginsDir(workspace) {
  return path.join(path.resolve(workspace), '.rsi', 'plugins');
}
export function uiRegistryPath(workspace) {
  return path.join(uiPluginsDir(workspace), 'registry.json');
}
export function uiQuarantineDir(workspace, name) {
  return path.join(uiPluginsDir(workspace), 'ui', name, 'quarantine');
}
export function uiQuarantineMarkerPath(workspace, name, version) {
  return path.join(uiQuarantineDir(workspace, name), `${version}.json`);
}
export function uiStagingDir(workspace, name, version) {
  return path.join(path.resolve(workspace), '.rsi', 'staging', 'plugins', 'ui', name, version);
}
export function uiIncidentDir(workspace) {
  return path.join(path.resolve(workspace), '.rsi', 'ui', 'incidents');
}

/** 发现根：workspace > global > builtin（只需传入存在的根）。 */
export function uiPluginRoots({ workspace, rsiHome, installRoot }) {
  const roots = [];
  if (workspace) roots.push({ layer: 'workspace', root: path.join(path.resolve(workspace), '.rsi', 'plugins', 'ui') });
  if (rsiHome) roots.push({ layer: 'global', root: path.join(path.resolve(rsiHome), 'plugins', 'ui') });
  if (installRoot) roots.push({ layer: 'builtin', root: path.join(path.resolve(installRoot), 'plugins', 'ui') });
  return roots;
}

export function validateUiManifest(raw, { allowIntegrity = false, expectName = null, expectVersion = null, requireIntegrity = false } = {}) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['manifest 必须是 JSON 对象'] };
  const allowed = ['schema', 'name', 'version', 'kind', 'entry', 'runtime', 'requires', 'ui', 'description', 'createdAt'];
  if (allowIntegrity || requireIntegrity) allowed.push('integrity');
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) errors.push(`manifest 含未知字段：${k}`);
  if (raw.schema !== UI_PLUGIN_SCHEMA) errors.push(`schema 必须是 ${UI_PLUGIN_SCHEMA}`);
  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name) || raw.name.length > 32) errors.push('name 必须匹配 ^[a-z][a-z0-9-]*$（≤32）');
  else if (UI_PLUGIN_RESERVED.includes(raw.name)) errors.push(`name 是保留名：${raw.name}`);
  if (typeof raw.version !== 'string' || !isValidVersion(raw.version)) errors.push('version 必须是 semver');
  if (raw.kind !== PLUGIN_KIND_UI) errors.push('kind 必须是 "ui"');
  if (raw.runtime !== 'node') errors.push('runtime 仅支持 "node"');
  const entry = normalizeRelativePosix(raw.entry);
  if (entry === null || entry === 'manifest.json') errors.push('entry 必须是版本目录内的相对 POSIX 路径（非 manifest.json）');
  if (typeof raw.description !== 'undefined' && (typeof raw.description !== 'string' || raw.description.length > 1000)) errors.push('description 必须是 ≤1000 字符字符串');
  if (typeof raw.createdAt !== 'undefined' && typeof raw.createdAt !== 'string') errors.push('createdAt 必须是字符串');
  // requires
  if (!isPlainObject(raw.requires)) errors.push('requires 必须是对象');
  else {
    for (const k of Object.keys(raw.requires)) if (!['node', 'commands'].includes(k)) errors.push(`requires 含未知字段：${k}`);
    if (raw.requires.node !== undefined && (typeof raw.requires.node !== 'string' || !/^(?:>=\d+(?:\.\d+){0,2}|\d+\.\d+\.\d+)$/.test(raw.requires.node))) {
      errors.push('requires.node 只支持 >=X、>=X.Y、>=X.Y.Z、X.Y.Z');
    }
    if (raw.requires.commands !== undefined) {
      if (!Array.isArray(raw.requires.commands) || raw.requires.commands.length > 16) errors.push('requires.commands 必须是最多 16 项的数组');
      else {
        for (const c of raw.requires.commands) {
          if (typeof c !== 'string' || c.length === 0 || !/^[A-Za-z0-9_.+-]+$/.test(c)) errors.push(`requires.commands 项不合法：${JSON.stringify(c)}`);
        }
      }
    }
  }
  // ui
  if (!isPlainObject(raw.ui)) errors.push('ui 必须是对象');
  else {
    const allowedUi = ['title', 'terminal', 'minWidth', 'minHeight', 'refreshMs', 'color', 'readOnly', 'snapshot'];
    for (const k of Object.keys(raw.ui)) if (!allowedUi.includes(k)) errors.push(`ui 含未知字段：${k}`);
    if (typeof raw.ui.title !== 'string' || raw.ui.title.length === 0 || raw.ui.title.length > 100) errors.push('ui.title 必须是 1..100 字符');
    if (raw.ui.terminal !== true) errors.push('ui.terminal 必须是 true');
    if (!Number.isInteger(raw.ui.minWidth) || raw.ui.minWidth < 60 || raw.ui.minWidth > 200) errors.push('ui.minWidth 必须是 60–200 的整数');
    if (!Number.isInteger(raw.ui.minHeight) || raw.ui.minHeight < 16 || raw.ui.minHeight > 80) errors.push('ui.minHeight 必须是 16–80 的整数');
    if (!Number.isInteger(raw.ui.refreshMs) || raw.ui.refreshMs < 100 || raw.ui.refreshMs > 5000) errors.push('ui.refreshMs 必须是 ≥100 的整数（≤5000）');
    if (!['auto', 'never', 'always'].includes(raw.ui.color)) errors.push('ui.color 必须是 auto|never|always');
    if (raw.ui.readOnly !== true) errors.push('ui.readOnly 必须是 true');
    if (raw.ui.snapshot !== true) errors.push('ui.snapshot 必须是 true');
  }
  if (expectName && raw.name !== expectName) errors.push(`name 必须等于目录名（${expectName}）`);
  if (expectVersion && raw.version !== expectVersion) errors.push(`version 必须等于目录名（${expectVersion}）`);
  // integrity
  if (raw.integrity !== undefined) {
    if (!allowIntegrity && !requireIntegrity) errors.push('manifest.integrity 只能由内核快照补齐，不允许自带');
    else if (!isPlainObject(raw.integrity)) errors.push('integrity 必须是对象');
    else {
      for (const k of ['manifestSha256', 'filesSha256', 'snapshotSha256', 'files']) if (raw.integrity[k] === undefined) errors.push(`integrity.${k} 缺失`);
      if (!Array.isArray(raw.integrity.files)) errors.push('integrity.files 必须是数组');
      else {
        const seen = new Set();
        for (const f of raw.integrity.files) {
          if (!isPlainObject(f) || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || !Number.isInteger(f.bytes)) {
            errors.push('integrity.files 项必须是 {path,sha256,bytes}');
            continue;
          }
          if (seen.has(f.path)) errors.push(`integrity.files 重复：${f.path}`);
          seen.add(f.path);
        }
        if (entry && !seen.has(entry)) errors.push(`entry ${entry} 必须被 integrity.files 收录`);
      }
    }
  } else if (requireIntegrity) errors.push('缺少 integrity');
  return errors.length === 0 ? { ok: true, manifest: raw } : { ok: false, errors };
}

/** 校验一个 UI 版本目录（加载前逐文件哈希校验；不含任何写操作）。 */
export function verifyUiVersionDir({ dir, name, version, layer = null, env = process.env, nodeVersion = process.versions.node } = {}) {
  const errors = [];
  const fail = (reason) => ({ ok: false, errors, reason, dir, name, version, layer });
  const st = lstatOrNull(dir);
  if (!st) return fail('missing');
  if (st.isSymbolicLink() || !st.isDirectory()) {
    errors.push('版本目录不是普通目录（符号链接/非目录）');
    return fail('manifest');
  }
  const mPath = path.join(dir, 'manifest.json');
  const mStat = lstatOrNull(mPath);
  if (!mStat || !mStat.isFile() || mStat.isSymbolicLink()) {
    errors.push('缺少普通文件 manifest.json');
    return fail('manifest');
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  } catch (err) {
    errors.push(`manifest.json 解析失败：${err.message}`);
    return fail('manifest');
  }
  const checked = validateUiManifest(raw, { allowIntegrity: true, requireIntegrity: true, expectName: name, expectVersion: version });
  if (!checked.ok) {
    errors.push(...checked.errors);
    return fail('manifest');
  }
  const manifest = checked.manifest;
  // entry 规范化后不得越出版本目录
  const entryNorm = normalizeRelativePosix(manifest.entry);
  if (!entryNorm || entryNorm.startsWith('..')) {
    errors.push('entry 越出版本目录');
    return fail('manifest');
  }
  const scan = scanToolDirectory(dir);
  if (!scan.ok) {
    errors.push(...scan.errors);
    return fail('integrity');
  }
  const declared = manifest.integrity.files;
  const declaredKeys = declared.map((f) => f.path).sort(compareCodePoints);
  const actualKeys = [...scan.files.keys()].sort(compareCodePoints);
  if (declaredKeys.length !== actualKeys.length || declaredKeys.some((k, i) => k !== actualKeys[i])) {
    errors.push('文件集合与 manifest.integrity.files 不一致（缺失或多出）');
    return fail('integrity');
  }
  for (const f of declared) {
    const abs = scan.files.get(f.path);
    if (!abs) {
      errors.push(`文件缺失：${f.path}`);
      return fail('integrity');
    }
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (err) {
      errors.push(`文件不可读：${f.path}（${err.message}）`);
      return fail('integrity');
    }
    if (sha256Tag(buf) !== f.sha256) {
      errors.push(`文件哈希不符：${f.path}`);
      return fail('integrity');
    }
    if (buf.length !== f.bytes) {
      errors.push(`文件字节数不符：${f.path}`);
      return fail('integrity');
    }
  }
  if (!scan.files.has(entryNorm)) {
    errors.push(`entry 不存在或未被收录：${entryNorm}`);
    return fail('manifest');
  }
  // manifestSha256 / filesSha256 / snapshotSha256 重算
  const wantManifestSha = manifestHashOf(manifest);
  if (manifest.integrity.manifestSha256 !== wantManifestSha) {
    errors.push('integrity.manifestSha256 与重算不符');
    return fail('integrity');
  }
  const filesMap = {};
  for (const f of declared) filesMap[f.path] = f.sha256;
  const wantFilesSha = sha256Tag(canonicalize(filesMap));
  if (manifest.integrity.filesSha256 !== wantFilesSha) {
    errors.push('integrity.filesSha256 与重算不符');
    return fail('integrity');
  }
  const wantSnap = snapshotShaOf({ manifestSha256: wantManifestSha, filesSha256: wantFilesSha });
  if (manifest.integrity.snapshotSha256 !== wantSnap) {
    errors.push('integrity.snapshotSha256 与重算不符');
    return fail('integrity');
  }
  // requires
  if (manifest.requires.node && !nodeSatisfies(manifest.requires.node, nodeVersion)) {
    errors.push(`requires.node 不满足：${manifest.requires.node}（当前 ${nodeVersion}）`);
    return fail('requires');
  }
  for (const c of manifest.requires.commands ?? []) {
    if (!findCommandOnPath(c, env)) {
      errors.push(`requires.commands 缺少命令：${c}`);
      return fail('requires');
    }
  }
  return {
    ok: true,
    errors: [],
    manifest,
    entry: path.join(dir, entryNorm),
    entryRel: entryNorm,
    integrity: manifest.integrity,
    dir,
    name,
    version,
    layer,
  };
}

/** 扫描三层 UI 根目录（不执行代码、不写文件）。坏 manifest 的版本单独列出 valid:false。 */
export function discoverUiPlugins({ workspace, rsiHome, installRoot, env = process.env, nodeVersion = process.versions.node } = {}) {
  const versions = [];
  for (const { layer, root } of uiPluginRoots({ workspace, rsiHome, installRoot })) {
    let names = [];
    try {
      names = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink())
        .map((e) => e.name)
        .sort(compareCodePoints);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!NAME_RE.test(name) || UI_PLUGIN_RESERVED.includes(name)) continue;
      const versionsDir = path.join(root, name, 'versions');
      let vers = [];
      try {
        vers = fs
          .readdirSync(versionsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.isSymbolicLink())
          .map((e) => e.name)
          .sort(compareCodePoints);
      } catch {
        continue;
      }
      for (const version of vers) {
        const dir = path.join(versionsDir, version);
        const res = verifyUiVersionDir({ dir, name, version, layer, env, nodeVersion });
        versions.push({
          layer,
          name,
          version,
          dir,
          valid: res.ok,
          ...(res.ok
            ? {
                manifest: res.manifest,
                entry: res.entry,
                entryRel: res.entryRel,
                integrity: res.integrity,
                title: res.manifest.ui.title,
                minWidth: res.manifest.ui.minWidth,
                minHeight: res.manifest.ui.minHeight,
                refreshMs: res.manifest.ui.refreshMs,
              }
            : { reason: res.reason, errors: res.errors }),
        });
      }
    }
  }
  const builtin = versions.find((v) => v.layer === 'builtin' && v.name === BUILTIN_UI_NAME && v.version === BUILTIN_UI_VERSION);
  return { versions, builtin: builtin ?? null };
}

const LAYER_ORDER = { workspace: 0, global: 1, builtin: 2 };

export function readUiQuarantineMarkers(workspace) {
  const out = {};
  const root = path.join(path.resolve(workspace), '.rsi', 'plugins', 'ui');
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return out;
  }
  for (const name of names) {
    let files = [];
    try {
      files = fs.readdirSync(uiQuarantineDir(workspace, name)).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      const version = f.slice(0, -5);
      if (!out[name]) out[name] = {};
      out[name][version] = readJsonFileOrNull(path.join(uiQuarantineDir(workspace, name), f)) ?? { reason: 'corrupt_marker' };
    }
  }
  return out;
}

/**
 * 从 plugin.* 事件投影 UI 插件状态（不信任注册表缓存）。
 * 返回 {versions: Map<key, state>, eventsActive, previousStable, quarantined, failures}。
 */
export function projectPluginEvents(events, { quarantineMarkers = {} } = {}) {
  const versions = new Map();
  const keyOf = (name, version) => `${name}@${version}`;
  const ensure = (name, version, layer = null) => {
    const k = keyOf(name, version);
    if (!versions.has(k)) {
      versions.set(k, { name, version, layer: layer ?? null, lifecycle: 'candidate', enabled: false, enabledSeq: -1, stableSeq: -1, trialSeq: -1, failures: 0, quarantined: false, quarantineId: null, quarantineReason: null, manifestSha256: null, filesSha256: null, snapshotSha256: null });
    }
    const v = versions.get(k);
    if (layer && !v.layer) v.layer = layer;
    return v;
  };
  let lastEnabledSeq = 0;
  const rollbacks = [];
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'plugin.lifecycle' && d.kind === 'ui') {
      if (typeof d.plugin !== 'string' || typeof d.version !== 'string') continue;
      const v = ensure(d.plugin, d.version, d.layer ?? null);
      if (d.layer) v.layer = d.layer;
      v.lifecycle = d.to;
      if (d.manifestSha256) v.manifestSha256 = d.manifestSha256;
      if (d.filesSha256) v.filesSha256 = d.filesSha256;
      if (d.snapshotSha256) v.snapshotSha256 = d.snapshotSha256;
      if (d.to === 'trial') v.trialSeq = ev.seq;
      if (d.to === 'stable') v.stableSeq = ev.seq;
      if (d.to === 'retired' || d.to === 'quarantined') v.enabled = false;
      if (d.to === 'quarantined') {
        v.quarantined = true;
        v.quarantineReason = d.reason ?? null;
      }
    } else if (ev.type === 'plugin.enabled' && d.kind === 'ui') {
      if (typeof d.plugin !== 'string' || typeof d.version !== 'string') continue;
      const v = ensure(d.plugin, d.version, d.layer ?? null);
      v.enabled = true;
      v.enabledSeq = ev.seq;
      lastEnabledSeq = Math.max(lastEnabledSeq, ev.seq);
    } else if (ev.type === 'plugin.disabled' && d.kind === 'ui') {
      if (typeof d.plugin !== 'string') continue;
      if (typeof d.version === 'string') {
        const v = ensure(d.plugin, d.version, d.layer ?? null);
        v.enabled = false;
      } else {
        for (const v of versions.values()) if (v.name === d.plugin && (d.layer ? v.layer === d.layer : true)) v.enabled = false;
      }
    } else if (ev.type === 'plugin.rollback' && d.kind === 'ui') {
      if (typeof d.plugin !== 'string') continue;
      if (typeof d.fromVersion === 'string') {
        const from = ensure(d.plugin, d.fromVersion, d.fromLayer ?? null);
        from.enabled = false;
      }
      if (typeof d.toVersion === 'string') {
        const to = ensure(d.plugin, d.toVersion, d.toLayer ?? null);
        if (to.lifecycle !== 'quarantined' && to.lifecycle !== 'retired') {
          to.enabled = true;
          to.enabledSeq = ev.seq;
        }
      }
      rollbacks.push({ plugin: d.plugin, fromVersion: d.fromVersion, toVersion: d.toVersion, fromLayer: d.fromLayer, toLayer: d.toLayer, seq: ev.seq });
    } else if (ev.type === 'plugin.failed' && d.kind === 'ui') {
      if (typeof d.plugin !== 'string' || typeof d.version !== 'string') continue;
      const v = ensure(d.plugin, d.version, d.layer ?? null);
      v.failures += 1;
      if (d.quarantined === true) {
        v.quarantined = true;
        v.quarantineReason = d.reason ?? v.quarantineReason;
        v.quarantineId = d.quarantineId ?? v.quarantineId;
        v.enabled = false;
      }
    }
  }
  // quarantine 标记也参与投影（标记是派生持久化；以事件/标记并集为准）。
  for (const [name, vers] of Object.entries(quarantineMarkers ?? {})) {
    for (const [version, info] of Object.entries(vers)) {
      const v = ensure(name, version, null);
      v.quarantined = true;
      v.quarantineReason = info?.reason ?? v.quarantineReason;
      v.quarantineId = info?.quarantineId ?? v.quarantineId;
      v.enabled = false;
      if (v.lifecycle === 'candidate' || v.lifecycle === 'trial' || v.lifecycle === 'stable') v.lifecycle = 'quarantined';
    }
  }
  void lastEnabledSeq;
  return { versions, rollbacks };
}

/**
 * 解析 active 与回退链。discovered = discoverUiPlugins 的结果。
 * 返回 {active, previousStable, fallbackChain, quarantined, state, list}。
 */
export function resolveActiveUi({ events, discovered, quarantineMarkers = {}, pluginName = null }) {
  const { versions } = projectPluginEvents(events, { quarantineMarkers });
  const validByKey = new Map();
  for (const v of discovered?.versions ?? []) if (v.valid) validByKey.set(`${v.name}@${v.version}@${v.layer}`, v);
  const isValid = (name, version, layer) => validByKey.has(`${name}@${version}@${layer}`);
  const names = new Set();
  for (const v of versions.values()) names.add(v.name);
  for (const v of discovered?.versions ?? []) names.add(v.name);
  const targetNames = pluginName ? [pluginName] : [...names].sort(compareCodePoints);
  const result = {};
  for (const name of targetNames) {
    const states = [...versions.values()].filter((v) => v.name === name);
    const eligible = (v) => (v.lifecycle === 'trial' || v.lifecycle === 'stable') && v.enabled && !v.quarantined && isValid(name, v.version, v.layer);
    // active：按层 workspace > global > builtin；同层取最后 plugin.enabled。
    const byLayer = (layer) => states.filter((v) => v.layer === layer && eligible(v)).sort((a, b) => b.enabledSeq - a.enabledSeq);
    let active = null;
    for (const layer of ['workspace', 'global', 'builtin']) {
      const list = byLayer(layer);
      if (list.length > 0) {
        active = list[0];
        break;
      }
    }
    if (!active && name === BUILTIN_UI_NAME && discovered?.builtin?.valid) {
      // builtin 不需要账本里的 plugin.enabled。
      const b = discovered.builtin;
      active = { name, version: b.version, layer: 'builtin', lifecycle: 'stable', enabled: true, enabledSeq: -1, trialSeq: -1, stableSeq: -1, failures: 0, quarantined: false, manifestSha256: b.integrity.manifestSha256, filesSha256: b.integrity.filesSha256, snapshotSha256: b.integrity.snapshotSha256 };
    }
    // previousStable：最近一次曾为 stable 且未 retired/quarantined、且不是当前 active 的版本（优先同层）。
    const stableCands = states
      .filter((v) => v.lifecycle === 'stable' && !v.quarantined && isValid(name, v.version, v.layer) && (!active || v.version !== active.version || v.layer !== active.layer))
      .sort((a, b) => b.stableSeq - a.stableSeq);
    const sameLayer = active ? stableCands.filter((v) => v.layer === active.layer) : [];
    const previousStable = sameLayer[0] ?? stableCands[0] ?? null;
    // 回退链：active → previousStable → 同层其余启用 stable（按最近启用倒序）→ 同层启用 trial → 其它层 → builtin。
    const chain = [];
    const seen = new Set();
    const push = (v) => {
      if (!v) return;
      const k = `${v.name}@${v.version}@${v.layer}`;
      if (seen.has(k)) return;
      seen.add(k);
      chain.push(v);
    };
    push(active);
    push(previousStable);
    const layers = ['workspace', 'global', 'builtin'];
    if (active) {
      const ai = layers.indexOf(active.layer);
      const ordered = [...layers.slice(ai), ...layers.slice(0, ai)];
      for (const layer of ordered) {
        const list = states
          .filter((v) => v.layer === layer && eligible(v) && v.lifecycle === 'stable')
          .sort((a, b) => b.enabledSeq - a.enabledSeq);
        for (const v of list) push(v);
        const trials = states.filter((v) => v.layer === layer && eligible(v) && v.lifecycle === 'trial').sort((a, b) => b.enabledSeq - a.enabledSeq);
        for (const v of trials) push(v);
      }
    } else {
      for (const layer of layers) {
        for (const v of states.filter((x) => x.layer === layer && eligible(x)).sort((a, b) => b.enabledSeq - a.enabledSeq)) push(v);
      }
    }
    if (name === BUILTIN_UI_NAME && discovered?.builtin?.valid) {
      const b = discovered.builtin;
      push({ name, version: b.version, layer: 'builtin', lifecycle: 'stable', enabled: true, manifestSha256: b.integrity.manifestSha256, filesSha256: b.integrity.filesSha256, snapshotSha256: b.integrity.snapshotSha256 });
    }
    const quarantined = states
      .filter((v) => v.quarantined)
      .map((v) => ({ plugin: name, version: v.version, layer: v.layer, reason: v.quarantineReason ?? 'quarantined' }));
    result[name] = {
      name,
      active: active ? { plugin: name, version: active.version, layer: active.layer, state: active.lifecycle, manifestSha256: active.manifestSha256, filesSha256: active.filesSha256, snapshotSha256: active.snapshotSha256 } : null,
      previousStable: previousStable ? { plugin: name, version: previousStable.version, layer: previousStable.layer } : null,
      fallbackChain: chain.map((v) => ({ plugin: name, version: v.version, layer: v.layer, state: v.lifecycle ?? 'stable' })),
      quarantined,
      _states: states,
    };
  }
  return result;
}

/** 面向 status/TUI 的 UI 插件投影。 */
export function projectUiPlugins({ workspace, rsiHome, installRoot, events, env = process.env }) {
  const discovered = discoverUiPlugins({ workspace, rsiHome, installRoot, env });
  const markers = readUiQuarantineMarkers(workspace);
  const resolved = resolveActiveUi({ events, discovered, quarantineMarkers: markers, pluginName: BUILTIN_UI_NAME });
  const r = resolved[BUILTIN_UI_NAME] ?? { active: null, previousStable: null, fallbackChain: [], quarantined: [] };
  const builtin = discovered.builtin
    ? { name: BUILTIN_UI_NAME, version: discovered.builtin.version, valid: discovered.builtin.valid, ...(discovered.builtin.integrity ? { manifestSha256: discovered.builtin.integrity.manifestSha256 } : {}) }
    : { name: BUILTIN_UI_NAME, version: BUILTIN_UI_VERSION, valid: false };
  const registry = readUiRegistryCache(workspace);
  const list = discovered.versions.map((v) => ({
    name: v.name,
    version: v.version,
    layer: v.layer,
    valid: v.valid,
    ...(v.valid ? { title: v.title, manifestSha256: v.integrity.manifestSha256 } : { reason: v.reason, errors: v.errors?.slice(0, 5) }),
    state: r._states?.find((s) => s.name === v.name && s.version === v.version && s.layer === v.layer)?.lifecycle ?? (v.layer === 'builtin' ? 'stable' : 'candidate'),
  }));
  return {
    ui: {
      active: r.active,
      previousStable: r.previousStable,
      builtin: { name: builtin.name, version: builtin.version },
      fallbackChain: r.fallbackChain,
      quarantined: r.quarantined,
      registry: { revision: registry?.revision ?? 0, sha256: registry?.sha256 ?? null },
    },
    list,
    discovered,
    resolved: r,
  };
}

// ---------------------------------------------------------------------------
// 注册表（可删可重建）
// ---------------------------------------------------------------------------

export function uiRegistryShaOf(registry) {
  const copy = { ...registry };
  delete copy.sha256;
  return sha256Tag(canonicalize(copy));
}

export function readUiRegistryCache(workspace) {
  const raw = readJsonFileOrNull(uiRegistryPath(workspace));
  if (!isPlainObject(raw) || raw.schema !== PLUGIN_REGISTRY_SCHEMA) return null;
  if (!Number.isInteger(raw.revision) || raw.revision < 1) return null;
  if (typeof raw.sha256 !== 'string') return null;
  try {
    if (uiRegistryShaOf(raw) !== raw.sha256) return null;
  } catch {
    return null;
  }
  return raw;
}

function lastRegistryRevision(events) {
  let rev = 0;
  for (const ev of events) {
    if (ev.type === 'plugin.registry.swapped' && Number.isInteger(ev.data?.registryRevision)) rev = Math.max(rev, ev.data.registryRevision);
  }
  return rev;
}

/**
 * 从事件+版本目录重建 workspace 注册表并原子写入；随后调用 appendPluginEvent 写 plugin.registry.swapped。
 * 返回 {registry, swapped?, error?}。写注册表失败不抛（坏版本仍从内存排除）。
 */
export function rebuildUiRegistry({ workspace, rsiHome, installRoot, events, append = null, reason = 'lifecycle', env = process.env }) {
  const discovered = discoverUiPlugins({ workspace, rsiHome, installRoot, env });
  const markers = readUiQuarantineMarkers(workspace);
  const resolved = resolveActiveUi({ events, discovered, quarantineMarkers: markers, pluginName: BUILTIN_UI_NAME });
  const r = resolved[BUILTIN_UI_NAME] ?? { active: null, previousStable: null, fallbackChain: [], quarantined: [], _states: [] };
  const prevCache = readUiRegistryCache(workspace);
  const revision = lastRegistryRevision(events) + 1;
  const entries = {};
  for (const v of discovered.versions) {
    if (v.name !== BUILTIN_UI_NAME) continue;
    entries[`${v.name}@${v.version}`] = {
      name: v.name,
      version: v.version,
      layer: v.layer,
      valid: v.valid,
      manifestSha256: v.valid ? v.integrity.manifestSha256 : null,
      filesSha256: v.valid ? v.integrity.filesSha256 : null,
      snapshotSha256: v.valid ? v.integrity.snapshotSha256 : null,
    };
  }
  const quarantined = {};
  for (const q of r.quarantined) {
    if (!quarantined[q.plugin]) quarantined[q.plugin] = {};
    quarantined[q.plugin][q.version] = { reason: q.reason };
  }
  const lastSeq = events.length > 0 ? events[events.length - 1].seq : -1;
  const registry = {
    schema: PLUGIN_REGISTRY_SCHEMA,
    revision,
    rebuiltFromSeq: lastSeq,
    entries,
    previousStable: r.previousStable ? { [r.previousStable.plugin]: r.previousStable.version } : {},
    quarantined,
    active: r.active ? { plugin: r.active.plugin, version: r.active.version, layer: r.active.layer, state: r.active.state } : null,
  };
  registry.sha256 = uiRegistryShaOf(registry);
  let writeError = null;
  try {
    atomicWriteFile(uiRegistryPath(workspace), `${canonicalize(registry)}\n`);
  } catch (err) {
    writeError = err;
  }
  const swapped = {
    registryRevision: revision,
    registrySha256: registry.sha256,
    previousRegistrySha256: prevCache?.sha256 ?? null,
    rebuiltFromSeq: lastSeq,
    active: registry.active,
    previousStable: registry.previousStable,
    quarantined: r.quarantined.map((q) => ({ plugin: q.plugin, version: q.version, reason: q.reason })),
    reason,
  };
  if (append && !writeError) append('plugin.registry.swapped', swapped, { actor: { kind: 'kernel', id: 'plugins' } });
  return { registry, swapped, error: writeError };
}

/** 事件里最后一次 plugin.enabled 的 version（同层）。 */
export function lastEnabledVersion(events, name, layer, version = null) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev.type === 'plugin.enabled' && ev.data?.kind === 'ui' && ev.data?.plugin === name && (!layer || ev.data?.layer === layer) && (!version || ev.data?.version === version)) {
      return ev.data.version;
    }
  }
  return null;
}

function eventAlready(events, type, commandId) {
  return events.some((e) => e.type === type && e.data?.commandId === commandId);
}

/**
 * 应用人类 plugin.* 命令（内核边界/受信控制事务共用）。append(type,data,opts) 负责持锁落账。
 * 返回 {ok, result?, reason?, events?}；未知/非法不抛。
 */
export function applyPluginHumanCommand({ obj, channel = 'file', source = null, verified = false, events, append, workspace, rsiHome, installRoot, env = process.env, registryRevision = null }) {
  const payload = obj.payload ?? {};
  const kind = obj.kind;
  const name = payload.name;
  const commandId = obj.commandId;
  const safeSource = source ?? (channel === 'ui' ? 'ui' : 'file');
  const actor = { kind: 'kernel', id: 'plugins' };
  const humanCmd = (result, extra = {}) =>
    append(
      'human.command',
      { commandId, kind, payload, channel, source: safeSource, verified, result, ...extra },
      { actor: { kind: 'human', id: 'human' } },
    );
  if (eventAlready(events, 'human.command', commandId)) return { ok: true, noop: true, events: [] };
  if (!['plugin.enable', 'plugin.disable', 'plugin.rollback', 'plugin.retire'].includes(kind)) return { ok: false, reason: 'unsupported_kind' };
  if (!['ui'].includes(payload.kind)) return { ok: false, reason: 'unsupported_plugin_kind' };
  const discovered = discoverUiPlugins({ workspace, rsiHome, installRoot, env });
  const markers = readUiQuarantineMarkers(workspace);
  const { versions } = projectPluginEvents(events, { quarantineMarkers: markers });
  const stateOf = (name_, version) => [...versions.values()].find((v) => v.name === name_ && v.version === version) ?? null;
  const validOf = (name_, version, layer) => discovered.versions.find((v) => v.valid && v.name === name_ && v.version === version && (!layer || v.layer === layer));
  const resolved = resolveActiveUi({ events, discovered, quarantineMarkers: markers, pluginName: name })[name];
  const active = resolved?.active ?? null;
  const emitted = [];
  const emit = (type, data, opts = {}) => {
    const ev = append(type, data, { ...opts, actor: opts.actor ?? actor });
    emitted.push(ev);
    return ev;
  };
  const finish = (result, extra) => {
    humanCmd(result, extra);
    return { ok: result !== 'rejected', result, events: emitted };
  };
  if (kind === 'plugin.enable') {
    const version = payload.version ?? lastEnabledVersion(events, name, 'workspace') ?? diskLatestVersion(discovered, name);
    if (!version) return { ok: false, reason: 'version_not_found' };
    const st = stateOf(name, version);
    const disk = validOf(name, version, null);
    if (!disk && !(name === BUILTIN_UI_NAME && version === BUILTIN_UI_VERSION && discovered.builtin?.valid)) return { ok: false, reason: 'version_not_found' };
    if (st?.quarantined || st?.lifecycle === 'retired') return { ok: false, reason: st?.quarantined ? 'version_quarantined' : 'version_retired' };
    const isBuiltinSelf = name === BUILTIN_UI_NAME && version === (discovered.builtin?.version ?? BUILTIN_UI_VERSION) && disk?.layer === 'builtin';
    if (st?.lifecycle === 'candidate' || (!st && !isBuiltinSelf)) return { ok: false, reason: 'candidate_not_enabled' };
    if (active && active.version === version && active.layer === disk.layer) return { ok: true, noop: true, ...finish('noop') };
    const layer = disk.layer;
    emit('plugin.enabled', { plugin: name, kind: 'ui', version, layer, reason: payload.reason ?? 'human_enable', previous: active ? { plugin: name, version: active.version, layer: active.layer } : null, commandId, channel, ...(layer === 'workspace' ? { registryRevision } : {}) });
    return { ...finish('applied'), events: emitted };
  }
  if (kind === 'plugin.disable') {
    const version = payload.version ?? active?.version;
    if (!version) return { ok: false, reason: 'no_active_version' };
    const st = stateOf(name, version);
    const layer = payload.layer ?? st?.layer ?? validOf(name, version, null)?.layer ?? 'workspace';
    emit('plugin.disabled', { plugin: name, kind: 'ui', version, layer, reason: payload.reason ?? 'human_disable', commandId, channel, ...(layer === 'workspace' ? { registryRevision } : {}) });
    return { ...finish('applied'), events: emitted };
  }
  if (kind === 'plugin.rollback') {
    const fromVersion = active?.version ?? payload.version ?? null;
    let toVersion = payload.toVersion ?? resolved?.previousStable?.version ?? null;
    const toLayer = payload.toVersion ? validOf(name, toVersion, null)?.layer ?? resolved?.previousStable?.layer ?? 'workspace' : resolved?.previousStable?.layer ?? 'workspace';
    if (!toVersion && name === BUILTIN_UI_NAME) {
      toVersion = BUILTIN_UI_VERSION;
      toVersion = discovered.builtin?.version ?? BUILTIN_UI_VERSION;
    }
    if (!fromVersion || !toVersion) return { ok: false, reason: 'rollback_target_unavailable' };
    if (fromVersion === toVersion) return { ok: false, reason: 'already_at_version' };
    const st = stateOf(name, toVersion);
    if (st?.quarantined) return { ok: false, reason: 'target_quarantined' };
    const disk = validOf(name, toVersion, null) ?? (toVersion === BUILTIN_UI_VERSION && discovered.builtin?.valid ? discovered.builtin : null);
    if (!disk) return { ok: false, reason: 'target_not_found' };
    if (st && !['stable', 'trial'].includes(st.lifecycle)) return { ok: false, reason: 'target_not_stable' };
    emit('plugin.rollback', { plugin: name, kind: 'ui', fromVersion, toVersion, fromLayer: active?.layer ?? 'workspace', toLayer: disk.layer ?? toLayer, layer: disk.layer ?? toLayer, reason: payload.reason ?? 'human_rollback', evidenceIds: [], commandId, channel, ...(disk.layer === 'workspace' ? { registryRevision } : {}) });
    return { ...finish('applied'), events: emitted };
  }
  if (kind === 'plugin.retire') {
    const version = payload.version ?? active?.version;
    if (!version) return { ok: false, reason: 'version_required' };
    const st = stateOf(name, version);
    const disk = validOf(name, version, null);
    const layer = st?.layer ?? disk?.layer ?? 'workspace';
    emit('plugin.lifecycle', { plugin: name, kind: 'ui', version, from: st?.lifecycle ?? 'stable', to: 'retired', reason: payload.reason ?? 'human_retire', layer, manifestSha256: disk?.integrity?.manifestSha256 ?? st?.manifestSha256 ?? null, filesSha256: disk?.integrity?.filesSha256 ?? st?.filesSha256 ?? null, snapshotSha256: disk?.integrity?.snapshotSha256 ?? st?.snapshotSha256 ?? null, commandId });
    return { ...finish('applied'), events: emitted };
  }
  return { ok: false, reason: 'unsupported_kind' };
}

function diskLatestVersion(discovered, name) {
  const list = (discovered?.versions ?? []).filter((v) => v.valid && v.name === name).sort((a, b) => compareCodePoints(b.version, a.version));
  return list[0]?.version ?? null;
}

/** 写 UI quarantine 标记（.rsi/plugins/ui/<name>/quarantine/<version>.json）。 */
export function writeUiQuarantineMarker(workspace, name, version, info) {
  atomicWriteFile(uiQuarantineMarkerPath(workspace, name, version), `${canonicalize({ schema: 'rsi.quarantine/1', ...info })}\n`);
}

/** 启动时注册表一致性：缺失/损坏/revision 落后 → 重建并写 boot_rebuild。返回 {rebuilt, error?}。 */
export function ensureUiRegistryAtBoot({ workspace, rsiHome, installRoot, events, append, env = process.env }) {
  const cache = readUiRegistryCache(workspace);
  const wantRev = lastRegistryRevision(events);
  if (cache && cache.revision === wantRev) return { rebuilt: false, registry: cache };
  const res = rebuildUiRegistry({ workspace, rsiHome, installRoot, events, append, reason: 'boot_rebuild', env });
  return { rebuilt: true, registry: res.registry, error: res.error };
}

// ---------------------------------------------------------------------------
// 发布（staging → 不可变版本快照）与失败处理（控制事务/incident 共用）
// ---------------------------------------------------------------------------

function writeFileFsync(file, buf) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** UI 版本目录（layer: workspace|global|builtin）。 */
export function uiVersionDirFor({ workspace, rsiHome, installRoot, name, version, layer = 'workspace' } = {}) {
  if (layer === 'workspace') return path.join(uiPluginsDir(workspace), 'ui', name, 'versions', version);
  if (layer === 'global') return path.join(path.resolve(rsiHome), 'plugins', 'ui', name, 'versions', version);
  if (layer === 'builtin') return path.join(path.resolve(installRoot), 'plugins', 'ui', name, 'versions', version);
  return null;
}

/**
 * 从 `.rsi/staging/plugins/ui/<name>/<version>/` 创建不可变 UI 版本快照（补 integrity）。
 * 返回 {ok, reason?, errors?, versionDir?, manifestSha256?, filesSha256?, snapshotSha256?, fileCount?, manifest?}。
 */
export function createUiSnapshot({ workspace, name, version, env = process.env } = {}) {
  const sDir = uiStagingDir(workspace, name, version);
  const mPath = path.join(sDir, 'manifest.json');
  const mStat = lstatOrNull(mPath);
  if (!mStat || !mStat.isFile() || mStat.isSymbolicLink()) {
    return { ok: false, reason: 'manifest_missing', errors: ['staging 缺少普通文件 manifest.json'] };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  } catch (err) {
    return { ok: false, reason: 'manifest_invalid', errors: [`manifest.json 不是合法 JSON：${err.message}`] };
  }
  const checked = validateUiManifest(raw, { allowIntegrity: false, expectName: name, expectVersion: version });
  if (!checked.ok) return { ok: false, reason: 'manifest_invalid', errors: checked.errors };
  const manifest = checked.manifest;
  const scan = scanToolDirectory(sDir);
  if (!scan.ok) return { ok: false, reason: 'staging_invalid', errors: scan.errors };
  if (!scan.files.has(manifest.entry)) {
    return { ok: false, reason: 'entry_missing', errors: [`entry 不在 staging 文件中：${manifest.entry}`] };
  }
  if (manifest.requires.node && !nodeSatisfies(manifest.requires.node, process.versions.node)) {
    return { ok: false, reason: 'dependency_missing', errors: [`requires.node 不满足：${manifest.requires.node}`] };
  }
  for (const c of manifest.requires.commands ?? []) {
    if (!findCommandOnPath(c, env)) return { ok: false, reason: 'dependency_missing', errors: [`requires.commands 缺少命令：${c}`] };
  }
  const target = uiVersionDirFor({ workspace, name, version, layer: 'workspace' });
  if (fs.existsSync(target)) return { ok: false, reason: 'version_exists', errors: [`版本目录已存在：${version}（不可覆盖）`] };
  const versionsRoot = path.dirname(target);
  fs.mkdirSync(versionsRoot, { recursive: true });
  const tmpDir = path.join(versionsRoot, `.tmp-${version}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let committed = false;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const files = [];
    for (const [rel, abs] of [...scan.files.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
      const buf = fs.readFileSync(abs);
      const dest = path.join(tmpDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      writeFileFsync(dest, buf);
      files.push({ path: rel, sha256: sha256Tag(buf), bytes: buf.length });
    }
    const filesMap = Object.fromEntries(files.map((f) => [f.path, f.sha256]));
    const filesSha256 = sha256Tag(canonicalize(filesMap));
    const core = { ...manifest, integrity: { manifestSha256: '', filesSha256, snapshotSha256: '', files } };
    const manifestSha256 = manifestHashOf(core);
    const snapshotSha256 = snapshotShaOf({ manifestSha256, filesSha256 });
    const finalManifest = { ...manifest, integrity: { manifestSha256, filesSha256, snapshotSha256, files } };
    writeFileFsync(path.join(tmpDir, 'manifest.json'), Buffer.from(`${canonicalize(finalManifest)}\n`, 'utf8'));
    try {
      fs.renameSync(tmpDir, target);
    } catch (err) {
      if (fs.existsSync(target)) return { ok: false, reason: 'version_exists', errors: [`版本目录已存在：${version}（不可覆盖）`] };
      throw err;
    }
    committed = true;
    return { ok: true, versionDir: target, manifestSha256, filesSha256, snapshotSha256, fileCount: files.length, manifest: finalManifest };
  } catch (err) {
    return { ok: false, reason: 'snapshot_failed', errors: [err.message] };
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
 * 应用一次 UI 插件失败（plugin.failed + quarantine/rollback + 注册表重建）。
 * 内核维护边界与受信控制事务共用；append(type,data,opts) 负责按内核规则落账。
 * 返回 {failureCount, quarantined, quarantineId, rollbackTo, registry}。
 */
export function applyPluginFailure({
  workspace,
  rsiHome,
  installRoot,
  env = process.env,
  plugin: name = BUILTIN_UI_NAME,
  version = BUILTIN_UI_VERSION,
  layer = 'builtin',
  phase = 'runtime',
  reason = 'unknown',
  exitCode = null,
  threshold = 2,
  source = 'ui_supervisor',
  quarantineId = null,
  incidentId = null,
  events,
  append,
} = {}) {
  const evFn = typeof events === 'function' ? events : () => events;
  // incidentId 幂等入口：直接调用方（控制事务/内核维护边界）传同一 incidentId 不会重复落 plugin.failed。
  if (incidentId) {
    const prior = evFn().find((e) => e.type === 'plugin.failed' && e.data?.incidentId === incidentId);
    if (prior) {
      return { duplicate: true, failureCount: prior.data?.attempt ?? 0, quarantined: Boolean(prior.data?.quarantined), quarantineId: prior.data?.quarantineId ?? null, rollbackTo: null, registry: null };
    }
  }
  const discovered = discoverUiPlugins({ workspace, rsiHome, installRoot, env });
  const markers = readUiQuarantineMarkers(workspace);
  const before = projectPluginEvents(evFn(), { quarantineMarkers: markers });
  const stateOf = (v) => [...before.versions.values()].find((x) => x.name === name && x.version === v) ?? null;
  const st = stateOf(version);
  const disk = discovered.versions.find((v) => v.name === name && v.version === version && v.layer === layer) ?? discovered.versions.find((v) => v.name === name && v.version === version && v.valid) ?? null;
  const qid = quarantineId ?? `qtn-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const nextFailures = (st?.failures ?? 0) + 1;
  const willQuarantine = layer !== 'builtin' && nextFailures >= threshold;
  // 必须在写 plugin.failed/quarantined 之前确定“当前 active”，否则 quarantine 后解析出的 active 已是回退目标。
  const resolvedBefore = resolveActiveUi({ events: evFn(), discovered, quarantineMarkers: markers, pluginName: name })[name];
  const activeBefore = resolvedBefore?.active ?? null;
  const failEv = append('plugin.failed', {
    plugin: name,
    kind: 'ui',
    version,
    phase,
    reason,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
    layer,
    source,
    attempt: nextFailures,
    ...(willQuarantine ? { quarantined: true, quarantineId: qid } : {}),
    ...(incidentId ? { incidentId } : {}),
  }, { actor: { kind: 'kernel', id: 'plugins' } });
  let target = null;
  const resolved = resolvedBefore;
  const active = activeBefore;
  if (willQuarantine) {
    if (st && st.lifecycle !== 'quarantined' && st.lifecycle !== 'retired') {
      append('plugin.lifecycle', {
        plugin: name,
        kind: 'ui',
        version,
        from: st.lifecycle,
        to: 'quarantined',
        reason,
        layer,
        manifestSha256: disk?.integrity?.manifestSha256 ?? st.manifestSha256 ?? null,
        filesSha256: disk?.integrity?.filesSha256 ?? st.filesSha256 ?? null,
        snapshotSha256: disk?.integrity?.snapshotSha256 ?? st.snapshotSha256 ?? null,
        quarantineId: qid,
        ...(incidentId ? { incidentId } : {}),
      }, { actor: { kind: 'kernel', id: 'plugins' } });
    }
    try {
      writeUiQuarantineMarker(workspace, name, version, { quarantineId: qid, reason, phase, failedEventId: failEv.id, createdAt: failEv.ts });
    } catch {
      /* 标记写失败不阻塞 */
    }
  }
  if (layer !== 'builtin' && active && active.version === version) {
    const prev = resolved?.previousStable ?? null;
    const builtin = discovered.builtin ?? null;
    if (prev && !(prev.version === version && prev.layer === active.layer)) {
      target = { plugin: name, version: prev.version, layer: prev.layer };
    } else if (builtin && builtin.valid && !(builtin.version === version && builtin.layer === active.layer)) {
      target = { plugin: name, version: builtin.version, layer: 'builtin' };
    }
    if (target) {
      append('plugin.rollback', {
        plugin: name,
        kind: 'ui',
        fromVersion: version,
        toVersion: target.version,
        fromLayer: active.layer,
        toLayer: target.layer,
        reason: willQuarantine ? 'quarantined' : reason,
        layer: target.layer,
        evidenceIds: [],
        channel: 'ui',
        ...(incidentId ? { incidentId } : {}),
      }, { actor: { kind: 'kernel', id: 'plugins' } });
    } else {
      append('plugin.lifecycle', {
        plugin: name,
        kind: 'ui',
        version,
        from: st?.lifecycle ?? 'stable',
        to: 'retired',
        reason,
        layer: active.layer,
        manifestSha256: disk?.integrity?.manifestSha256 ?? st?.manifestSha256 ?? null,
        filesSha256: disk?.integrity?.filesSha256 ?? st?.filesSha256 ?? null,
        snapshotSha256: disk?.integrity?.snapshotSha256 ?? st?.snapshotSha256 ?? null,
      }, { actor: { kind: 'kernel', id: 'plugins' } });
    }
  }
  const reg = rebuildUiRegistry({
    workspace,
    rsiHome,
    installRoot,
    events: evFn(),
    append: (type, data, opts = {}) => append(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'plugins' } }),
    reason: 'load_failed',
    env,
  });
  return { failureCount: nextFailures, quarantined: willQuarantine, quarantineId: willQuarantine ? qid : null, rollbackTo: target, registry: reg.registry };
}

/**
 * 维护边界消费 `.rsi/ui/incidents/*.json`：持锁内核把 supervisor 故障写成 plugin.failed 等事件，
 * 以 incidentId 幂等；处理后移入 `.rsi/ui/incidents/processed/`。
 */
export function consumeUiIncidents({ workspace, rsiHome, installRoot, env = process.env, threshold = 2, events, append } = {}) {
  const dir = uiIncidentDir(workspace);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort(compareCodePoints);
  } catch {
    return { consumed: [], skipped: [], errors: [] };
  }
  const evFn = typeof events === 'function' ? events : () => events;
  const consumed = [];
  const skipped = [];
  const errors = [];
  const processedDir = path.join(dir, 'processed');
  for (const n of names) {
    const abs = path.join(dir, n);
    let obj;
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      obj = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      errors.push(`${n}: ${err?.message ?? err}`);
      continue;
    }
    if (!isPlainObject(obj) || obj.schema !== 'rsi.incident/1' || typeof obj.incidentId !== 'string' || typeof obj.plugin !== 'string' || typeof obj.version !== 'string') {
      errors.push(`${n}: incident schema 不合法`);
      continue;
    }
    const existing = evFn().find((e) => e.type === 'plugin.failed' && e.data?.incidentId === obj.incidentId);
    try {
      if (!existing) {
        applyPluginFailure({
          workspace,
          rsiHome,
          installRoot,
          env,
          plugin: obj.plugin,
          version: obj.version,
          layer: obj.layer ?? 'builtin',
          phase: obj.phase ?? 'runtime',
          reason: obj.reason ?? 'unknown',
          exitCode: Number.isInteger(obj.exitCode) ? obj.exitCode : null,
          threshold: obj.layer === 'builtin' ? 999 : threshold,
          source: obj.source ?? 'ui_supervisor',
          incidentId: obj.incidentId,
          events: evFn,
          append,
        });
        consumed.push({ incidentId: obj.incidentId, file: n });
      } else {
        skipped.push({ incidentId: obj.incidentId, file: n, reason: 'duplicate' });
      }
      fs.mkdirSync(processedDir, { recursive: true });
      fs.renameSync(abs, path.join(processedDir, n));
    } catch (err) {
      errors.push(`${n}: ${err?.message ?? err}`);
    }
  }
  return { consumed, skipped, errors };
}
