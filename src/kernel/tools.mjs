// M1a 工具包：manifest 校验、快照发布、完整性哈希、投影、shim、注册表。
// 契约：docs/m1a-contract.md §3、§6、§8、§13。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalize, sha256Tag, sha256Hex } from './ledger.mjs';

export const TOOL_MANIFEST_SCHEMA = 'rsi.tool/1';
export const REGISTRY_SCHEMA = 'rsi.registry/1';
export const RESOLVE_SCHEMA = 'rsi.resolve/1';

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const RESERVED_NAMES = new Set(['rsi', 'tool-run', 'bash', 'sh', 'env', 'node', 'npm', 'npx', 'git']);
const WINDOWS_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const INTENT_ID_RE = /^int-[0-9a-f]{8}-[0-9a-f]{8}$/;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

/** 按 Unicode 码点比较（与 canonicalize 一致）。 */
export function compareCodePoints(a, b) {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done && y.done) return 0;
    if (x.done) return -1;
    if (y.done) return 1;
    const cx = x.value.codePointAt(0);
    const cy = y.value.codePointAt(0);
    if (cx !== cy) return cx < cy ? -1 : 1;
  }
}

export function validateToolName(name, extraReserved = []) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    return 'name 必须匹配 ^[a-z][a-z0-9-]{0,31}$，且不含点';
  }
  if (RESERVED_NAMES.has(name) || WINDOWS_DEVICE_RE.test(name)) return `name 是保留名：${name}`;
  if (extraReserved.includes(name)) return `name 是保留名：${name}`;
  return null;
}

export function isValidVersion(version) {
  return typeof version === 'string' && version.length <= 128 && SEMVER_RE.test(version) && !version.includes('..') && !version.includes('/') && !version.includes('\\');
}

/** 规范化版本目录内的 POSIX 相对路径；非法（绝对、..、反斜杠、空段）返回 null。 */
export function normalizeRelativePosix(p) {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0') || p.includes('\\')) return null;
  if (p.startsWith('/')) return null;
  const parts = p.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') return null;
  }
  return parts.join('/');
}

function validateDescription(s) {
  if (typeof s !== 'string' || s.length < 1 || s.length > 1000) return 'description 必须是 1..1000 字符';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (ch === '\n') continue;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return 'description 只允许可打印字符与换行';
  }
  return null;
}

function validateRequires(req) {
  if (!isPlainObject(req)) return { error: 'requires 必须是对象' };
  for (const k of Object.keys(req)) {
    if (k !== 'node' && k !== 'commands') return { error: `requires 含未知字段：${k}` };
  }
  let node;
  if (req.node !== undefined) {
    if (typeof req.node !== 'string' || !/^(?:>=\d+(?:\.\d+){0,2}|\d+\.\d+\.\d+)$/.test(req.node)) {
      return { error: 'requires.node 只支持 >=X、>=X.Y、>=X.Y.Z、X.Y.Z' };
    }
    node = req.node;
  }
  let commands = [];
  if (req.commands !== undefined) {
    if (!Array.isArray(req.commands) || req.commands.length > 16) return { error: 'requires.commands 必须是最多 16 项的数组' };
    for (const c of req.commands) {
      if (typeof c !== 'string' || c.length === 0 || !/^[A-Za-z0-9_.+-]+$/.test(c)) {
        return { error: `requires.commands 项不合法：${JSON.stringify(c)}` };
      }
    }
    commands = [...req.commands];
  }
  const out = { commands };
  if (node !== undefined) out.node = node;
  return { value: out };
}

/**
 * 校验 manifest（staging 或快照）。unknown 字段一律拒绝。
 * @returns {{ok:boolean, errors:string[], manifest?:object}}
 */
export function validateManifest(raw, { allowIntegrity = false, expectName = null, expectVersion = null, requireIntegrity = false } = {}) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['manifest 必须是 JSON 对象'] };
  const allowedTop = [
    'schema',
    'name',
    'version',
    'kind',
    'description',
    'runtime',
    'entry',
    'args',
    'exitCodes',
    'timeoutMs',
    'requires',
    'createdForIntent',
    'integrity',
    'modes',
    'modeBinding',
  ];
  for (const k of Object.keys(raw)) {
    if (!allowedTop.includes(k)) errors.push(`manifest 含未知顶层字段：${k}`);
  }
  if (raw.schema !== TOOL_MANIFEST_SCHEMA) errors.push(`schema 必须是 ${TOOL_MANIFEST_SCHEMA}`);
  const nameErr = validateToolName(raw.name);
  if (nameErr) errors.push(nameErr);
  if (isValidVersion(raw.version) === false) errors.push('version 必须是合法 semver（且不含 /、\\、..）');
  if (expectName !== null && raw.name !== expectName) errors.push(`manifest.name (${raw.name}) 与请求 name (${expectName}) 不一致`);
  if (expectVersion !== null && raw.version !== expectVersion) errors.push(`manifest.version (${raw.version}) 与请求 version (${expectVersion}) 不一致`);
  if (raw.kind !== undefined && raw.kind !== 'tool') errors.push('kind 若出现必须为 "tool"');
  if (raw.modes !== undefined) {
    if (!Array.isArray(raw.modes) || raw.modes.length > 8 || raw.modes.some((m) => typeof m !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(m))) {
      errors.push('modes 若出现必须是最多 8 个合法模式名字符串');
    }
  }
  if (raw.modeBinding !== undefined && (typeof raw.modeBinding !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.modeBinding))) {
    errors.push('modeBinding 若出现必须是合法模式名字符串');
  }
  const descErr = validateDescription(raw.description);
  if (descErr) errors.push(descErr);
  if (raw.runtime !== 'node' && raw.runtime !== 'bash') errors.push('runtime 必须是 "node" 或 "bash"');

  let entry = null;
  const normEntry = normalizeRelativePosix(raw.entry);
  if (!normEntry) errors.push('entry 必须是版本目录内的相对 POSIX 路径（禁止 ..、绝对路径、反斜杠）');
  else if (normEntry === 'manifest.json') errors.push('entry 不能是 manifest.json');
  else entry = normEntry;

  let args = null;
  if (!isPlainObject(raw.args)) errors.push('args 必须是对象');
  else {
    for (const k of Object.keys(raw.args)) {
      if (k !== 'usage' && k !== 'options') errors.push(`args 含未知字段：${k}`);
    }
    if (typeof raw.args.usage !== 'string' || raw.args.usage.length < 1 || raw.args.usage.length > 300) {
      errors.push('args.usage 必须是 1..300 字符的字符串');
    }
    let options = [];
    if (raw.args.options !== undefined) {
      if (!Array.isArray(raw.args.options) || raw.args.options.length > 32) errors.push('args.options 必须是最多 32 项的数组');
      else {
        const names = new Set();
        for (let i = 0; i < raw.args.options.length; i += 1) {
          const o = raw.args.options[i];
          if (!isPlainObject(o)) {
            errors.push(`args.options[${i}] 必须是对象`);
            continue;
          }
          for (const k of Object.keys(o)) {
            if (!['name', 'type', 'required', 'description'].includes(k)) errors.push(`args.options[${i}] 含未知字段：${k}`);
          }
          if (typeof o.name !== 'string' || !/^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(o.name)) errors.push(`args.options[${i}].name 不合法`);
          else if (names.has(o.name)) errors.push(`args.options name 重复：${o.name}`);
          else names.add(o.name);
          if (!['boolean', 'string', 'number'].includes(o.type)) errors.push(`args.options[${i}].type 必须是 boolean|string|number`);
          if (o.required !== undefined && typeof o.required !== 'boolean') errors.push(`args.options[${i}].required 必须是布尔值`);
          if (typeof o.description !== 'string' || o.description.length < 1 || o.description.length > 200) errors.push(`args.options[${i}].description 必须是 1..200 字符`);
          options.push({
            name: o.name,
            type: o.type,
            ...(o.required !== undefined ? { required: o.required } : {}),
            description: o.description,
          });
        }
      }
    }
    if (isPlainObject(raw.args) && typeof raw.args.usage === 'string') args = { usage: raw.args.usage, options };
  }

  let exitCodes = null;
  if (!isPlainObject(raw.exitCodes)) errors.push('exitCodes 必须是对象');
  else {
    const keys = Object.keys(raw.exitCodes);
    let hasZero = false;
    for (const [k, v] of Object.entries(raw.exitCodes)) {
      if (!/^[0-9]{1,3}$/.test(k)) errors.push(`exitCodes 键不合法：${k}`);
      if (k === '0') hasZero = true;
      if (typeof v !== 'string' || v.length < 1 || v.length > 200) errors.push(`exitCodes[${k}] 必须是 1..200 字符字符串`);
    }
    if (!hasZero) errors.push('exitCodes 必须含 "0"');
    exitCodes = { ...raw.exitCodes };
  }

  if (typeof raw.timeoutMs !== 'number' || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 100 || raw.timeoutMs > 600000) {
    errors.push('timeoutMs 必须是 100..600000 的整数');
  }

  let requires = { commands: [] };
  if (raw.requires !== undefined) {
    const r = validateRequires(raw.requires);
    if (r.error) errors.push(r.error);
    else requires = r.value;
  }

  if (typeof raw.createdForIntent !== 'string' || !INTENT_ID_RE.test(raw.createdForIntent)) {
    errors.push('createdForIntent 必须是带账前缀的 int-<lp>-<8hex>');
  }

  if (raw.integrity !== undefined) {
    if (!allowIntegrity) errors.push('staging 中不允许出现 integrity');
    else {
      const integ = raw.integrity;
      if (!isPlainObject(integ)) errors.push('integrity 必须是对象');
      else {
        for (const k of Object.keys(integ)) {
          if (!['manifestSha256', 'filesSha256', 'files', 'generatedAt'].includes(k)) errors.push(`integrity 含未知字段：${k}`);
        }
        if (requireIntegrity) {
          if (typeof integ.manifestSha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(integ.manifestSha256)) errors.push('integrity.manifestSha256 必须是 sha256:<64hex>');
          if (typeof integ.filesSha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(integ.filesSha256)) errors.push('integrity.filesSha256 必须是 sha256:<64hex>');
          if (typeof integ.generatedAt !== 'string' || Number.isNaN(Date.parse(integ.generatedAt))) errors.push('integrity.generatedAt 必须是 ISO 时间');
          if (!isPlainObject(integ.files)) errors.push('integrity.files 必须是对象');
          else {
            for (const [rel, meta] of Object.entries(integ.files)) {
              if (!normalizeRelativePosix(rel) || rel === 'manifest.json') errors.push(`integrity.files 键不合法：${rel}`);
              if (!isPlainObject(meta) || typeof meta.sha256 !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(meta.sha256) || !Number.isInteger(meta.bytes) || meta.bytes < 0) {
                errors.push(`integrity.files[${rel}] 不合法`);
              }
            }
          }
        }
      }
    }
  } else if (requireIntegrity) {
    errors.push('缺少 integrity');
  }

  if (errors.length > 0) return { ok: false, errors };
  const manifest = {
    schema: TOOL_MANIFEST_SCHEMA,
    name: raw.name,
    version: raw.version,
    kind: 'tool',
    description: raw.description,
    runtime: raw.runtime,
    entry,
    args,
    exitCodes,
    timeoutMs: raw.timeoutMs,
    requires,
    createdForIntent: raw.createdForIntent,
  };
  if (raw.modes !== undefined) manifest.modes = raw.modes;
  if (raw.modeBinding !== undefined) manifest.modeBinding = raw.modeBinding;
  if (allowIntegrity && raw.integrity !== undefined) manifest.integrity = raw.integrity;
  return { ok: true, errors: [], manifest };
}

// ---------------------------------------------------------------------------
// 路径与文件系统辅助
// ---------------------------------------------------------------------------

export function toolDir(ws, name) {
  return path.join(path.resolve(ws), '.rsi', 'tools', name);
}

export function versionDir(ws, name, version) {
  return path.join(toolDir(ws, name), 'versions', version);
}

export function stagingDir(ws, name, version) {
  return path.join(path.resolve(ws), '.rsi', 'staging', 'tools', name, version);
}

export function registryPath(ws) {
  return path.join(path.resolve(ws), '.rsi', 'tools', 'registry.json');
}

export function quarantineDir(ws, name) {
  return path.join(toolDir(ws, name), 'quarantine');
}

export function quarantineMarkerPath(ws, name, version) {
  return path.join(quarantineDir(ws, name), `${version}.json`);
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** 递归收集目录内普通文件（相对 POSIX 路径 → 绝对路径）。拒绝符号链接/特殊文件/大小写冲突。 */
export function scanToolDirectory(rootDir, { skipRootManifest = true } = {}) {
  const errors = [];
  const files = new Map();
  const lowerSeen = new Map();
  const rootStat = lstatOrNull(rootDir);
  if (!rootStat) return { ok: false, errors: [`目录不存在：${rootDir}`], files };
  if (rootStat.isSymbolicLink()) return { ok: false, errors: ['目录是符号链接'], files };
  if (!rootStat.isDirectory()) return { ok: false, errors: ['路径不是目录'], files };
  const walk = (absDir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      errors.push(`读取目录失败：${relDir || '.'}（${err.message}）`);
      return;
    }
    for (const ent of entries) {
      const abs = path.join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const st = lstatOrNull(abs);
      if (!st) {
        errors.push(`无法读取条目：${rel}`);
        continue;
      }
      if (st.isSymbolicLink()) {
        errors.push(`不允许符号链接：${rel}`);
        continue;
      }
      if (st.isDirectory()) {
        const low = rel.toLowerCase();
        if (lowerSeen.has(low)) errors.push(`大小写冲突路径：${rel} 与 ${lowerSeen.get(low)}`);
        else lowerSeen.set(low, rel);
        walk(abs, rel);
        continue;
      }
      if (!st.isFile()) {
        errors.push(`只允许普通文件与目录：${rel}`);
        continue;
      }
      if (relDir === '' && ent.name === 'manifest.json' && skipRootManifest) continue;
      const low = rel.toLowerCase();
      if (lowerSeen.has(low)) {
        errors.push(`大小写冲突路径：${rel} 与 ${lowerSeen.get(low)}`);
        continue;
      }
      lowerSeen.set(low, rel);
      files.set(rel, abs);
    }
  };
  walk(rootDir, '');
  return { ok: errors.length === 0, errors, files };
}

function writeFileFsync(file, data) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function tryFsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* Windows/部分文件系统不支持目录 fsync */
  }
}

/** 原子写普通文件（同目录 tmp + fsync + rename）。 */
export function atomicWriteFile(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  writeFileFsync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

export function readJsonFileOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 依赖检查（node 版本 / 命令在 PATH 中）
// ---------------------------------------------------------------------------

function verParts(s) {
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(s));
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

export function nodeSatisfies(requirement, current = process.versions.node) {
  if (!requirement) return true;
  const cur = verParts(current);
  if (!cur) return false;
  if (requirement.startsWith('>=')) {
    const want = verParts(requirement.slice(2));
    if (!want) return false;
    const parts = requirement.slice(2).split('.').length;
    if (parts === 1) return cur[0] >= want[0];
    if (parts === 2) return cur[0] > want[0] || (cur[0] === want[0] && cur[1] >= want[1]);
    return cur[0] > want[0] || (cur[0] === want[0] && (cur[1] > want[1] || (cur[1] === want[1] && cur[2] >= want[2])));
  }
  const want = verParts(requirement);
  if (!want) return false;
  return cur[0] === want[0] && cur[1] === want[1] && cur[2] === want[2];
}

export function findCommandOnPath(command, env = process.env) {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? '';
  const dirs = String(pathValue).split(path.delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? (env.PATHEXT ? env.PATHEXT.split(';').filter(Boolean) : ['.COM', '.EXE', '.BAT', '.CMD'])
    : [''];
  for (const dir of dirs) {
    if (!isWin) {
      const candidate = path.join(dir, command);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) {
          fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        /* next */
      }
    } else {
      for (const ext of ['', ...exts]) {
        const candidate = path.join(dir, command + ext);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          /* next */
        }
      }
    }
  }
  return null;
}

/** 检查 requires（返回缺失列表）。 */
export function checkRequires(manifest, { env = process.env, nodeVersion = process.versions.node } = {}) {
  const missing = [];
  const req = manifest?.requires ?? { commands: [] };
  if (req.node && !nodeSatisfies(req.node, nodeVersion)) missing.push(`node ${req.node}（当前 ${nodeVersion}）`);
  for (const cmd of req.commands ?? []) {
    if (!findCommandOnPath(cmd, env)) missing.push(`command ${cmd}`);
  }
  return missing;
}

// ---------------------------------------------------------------------------
// 快照发布
// ---------------------------------------------------------------------------

function sortObjectByCodePoints(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort(compareCodePoints)) out[k] = obj[k];
  return out;
}

export function manifestHashOf(finalManifest) {
  const copy = structuredClone(finalManifest);
  if (isPlainObject(copy.integrity)) {
    delete copy.integrity.manifestSha256;
    // UI 插件 manifest 的 integrity 额外记录 snapshotSha256（由 manifestSha256+filesSha256 派生），
    // 不参与 manifest 自身哈希；M1a 工具 manifest 无该字段，行为不变。
    delete copy.integrity.snapshotSha256;
  }
  return sha256Tag(canonicalize(copy));
}

export function snapshotShaOf({ manifestSha256, filesSha256 }) {
  return sha256Tag(canonicalize({ manifestSha256, filesSha256 }));
}

/**
 * 从 staging 创建不可变版本快照。校验 manifest + 文件（无符号链接等）+ 依赖。
 * @returns {{ok:boolean, reason?:string, errors?:string[], versionDir?:string, manifestSha256?:string, filesSha256?:string, snapshotSha256?:string, fileCount?:number}}
 */
export function createSnapshot({ ws, name, version, ledgerPrefix = null, env = process.env }) {
  const sDir = stagingDir(ws, name, version);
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
  const checked = validateManifest(raw, { allowIntegrity: false, expectName: name, expectVersion: version });
  if (!checked.ok) return { ok: false, reason: 'manifest_invalid', errors: checked.errors };
  const manifest = checked.manifest;
  if (ledgerPrefix && manifest.createdForIntent.split('-')[1] !== ledgerPrefix) {
    return { ok: false, reason: 'manifest_invalid', errors: ['createdForIntent 的账本前缀与本工作区不一致'] };
  }
  const scan = scanToolDirectory(sDir);
  if (!scan.ok) return { ok: false, reason: 'staging_invalid', errors: scan.errors };
  if (!scan.files.has(manifest.entry)) {
    return { ok: false, reason: 'entry_missing', errors: [`entry 不在 staging 文件中：${manifest.entry}`] };
  }
  const missing = checkRequires(manifest, { env });
  if (missing.length > 0) return { ok: false, reason: 'dependency_missing', errors: missing };

  const target = versionDir(ws, name, version);
  if (fs.existsSync(target)) return { ok: false, reason: 'version_exists', errors: [`版本目录已存在：${version}`] };
  const versionsRoot = path.dirname(target);
  fs.mkdirSync(versionsRoot, { recursive: true });
  const tmpDir = path.join(versionsRoot, `.tmp-${version}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let committed = false;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const files = {};
    for (const [rel, abs] of [...scan.files.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
      const buf = fs.readFileSync(abs);
      const dest = path.join(tmpDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      writeFileFsync(dest, buf);
      files[rel] = { sha256: sha256Tag(buf), bytes: buf.length };
    }
    const sortedFiles = sortObjectByCodePoints(files);
    const filesSha256 = sha256Tag(canonicalize(sortedFiles));
    const generatedAt = new Date().toISOString();
    const withoutManifestHash = { ...manifest, integrity: { filesSha256, files: sortedFiles, generatedAt } };
    const manifestSha256 = sha256Tag(canonicalize(withoutManifestHash));
    const finalManifest = { ...manifest, integrity: { manifestSha256, filesSha256, files: sortedFiles, generatedAt } };
    writeFileFsync(path.join(tmpDir, 'manifest.json'), `${canonicalize(finalManifest)}\n`);
    tryFsyncDir(tmpDir);
    try {
      fs.renameSync(tmpDir, target);
    } catch (err) {
      if (fs.existsSync(target)) return { ok: false, reason: 'version_exists', errors: [`版本目录已存在：${version}`] };
      throw err;
    }
    committed = true;
    tryFsyncDir(versionsRoot);
    return {
      ok: true,
      versionDir: target,
      manifestSha256,
      filesSha256,
      snapshotSha256: snapshotShaOf({ manifestSha256, filesSha256 }),
      fileCount: Object.keys(sortedFiles).length,
      manifest: finalManifest,
    };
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
 * 完整性校验（runner/注册表用）：manifest 结构 + 双向文件集合 + 哈希 + entry + 依赖。
 * @returns {{ok:boolean, errors:string[], manifest?:object, snapshotSha256?:string, entryPath?:string, reason?:string}}
 */
export function verifyVersionDir({ ws, name, version, dir = null, checkDependencies = true, env = process.env, nodeVersion = process.versions.node, expected = null }) {
  const vDir = dir ?? versionDir(ws, name, version);
  const errors = [];
  const st = lstatOrNull(vDir);
  if (!st) return { ok: false, errors: [`版本目录不存在：${vDir}`], reason: 'missing' };
  if (st.isSymbolicLink()) return { ok: false, errors: ['版本目录是符号链接'], reason: 'manifest' };
  if (!st.isDirectory()) return { ok: false, errors: ['版本路径不是目录'], reason: 'manifest' };
  const mStat = lstatOrNull(path.join(vDir, 'manifest.json'));
  if (!mStat || !mStat.isFile() || mStat.isSymbolicLink()) return { ok: false, errors: ['缺少普通文件 manifest.json'], reason: 'manifest' };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(vDir, 'manifest.json'), 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`manifest.json 解析失败：${err.message}`], reason: 'manifest' };
  }
  const checked = validateManifest(raw, { allowIntegrity: true, requireIntegrity: true, expectName: name, expectVersion: version });
  if (!checked.ok) return { ok: false, errors: checked.errors, reason: 'manifest' };
  const manifest = checked.manifest;
  const scan = scanToolDirectory(vDir);
  if (!scan.ok) return { ok: false, errors: scan.errors, reason: 'integrity' };
  const declared = manifest.integrity.files;
  const declaredKeys = Object.keys(declared).sort(compareCodePoints);
  const actualKeys = [...scan.files.keys()].sort(compareCodePoints);
  if (declaredKeys.length !== actualKeys.length || declaredKeys.some((k, i) => k !== actualKeys[i])) {
    return { ok: false, errors: ['文件集合与 manifest.integrity.files 不一致（缺失或多出）'], reason: 'integrity' };
  }
  const computed = {};
  for (const rel of actualKeys) {
    let buf;
    try {
      buf = fs.readFileSync(scan.files.get(rel));
    } catch (err) {
      return { ok: false, errors: [`读取文件失败：${rel}（${err.message}）`], reason: 'integrity' };
    }
    const sha = sha256Tag(buf);
    if (declared[rel].sha256 !== sha || declared[rel].bytes !== buf.length) {
      return { ok: false, errors: [`文件哈希/字节数不符：${rel}`], reason: 'integrity' };
    }
    computed[rel] = { sha256: sha, bytes: buf.length };
  }
  const sortedComputed = sortObjectByCodePoints(computed);
  if (sha256Tag(canonicalize(sortedComputed)) !== manifest.integrity.filesSha256) {
    return { ok: false, errors: ['integrity.filesSha256 不符'], reason: 'integrity' };
  }
  if (manifestHashOf(manifest) !== manifest.integrity.manifestSha256) {
    return { ok: false, errors: ['integrity.manifestSha256 不符'], reason: 'integrity' };
  }
  if (!scan.files.has(manifest.entry)) {
    return { ok: false, errors: ['entry 不在版本文件中'], reason: 'integrity' };
  }
  if (checkDependencies) {
    const missing = checkRequires(manifest, { env, nodeVersion });
    if (missing.length > 0) return { ok: false, errors: missing, reason: 'dependency' };
  }
  // C1：执行/注册表校验必须绑定账本或解析表里的期望哈希，不能只验 manifest 自洽。
  if (expected) {
    if (expected.manifestSha256 && manifest.integrity.manifestSha256 !== expected.manifestSha256) {
      return { ok: false, errors: ['manifestSha256 与期望（账本/解析表）不一致'], reason: 'integrity' };
    }
    if (expected.filesSha256 && manifest.integrity.filesSha256 !== expected.filesSha256) {
      return { ok: false, errors: ['filesSha256 与期望（账本/解析表）不一致'], reason: 'integrity' };
    }
  }
  return {
    ok: true,
    errors: [],
    manifest,
    entryPath: path.join(vDir, ...manifest.entry.split('/')),
    manifestSha256: manifest.integrity.manifestSha256,
    filesSha256: manifest.integrity.filesSha256,
    snapshotSha256: snapshotShaOf({ manifestSha256: manifest.integrity.manifestSha256, filesSha256: manifest.integrity.filesSha256 }),
  };
}

// ---------------------------------------------------------------------------
// 事件投影：工具版本、change、verification
// ---------------------------------------------------------------------------

/** 投影所有工具版本状态。previousStable 由「非 active 的 stable」派生。 */
export function projectTools(events) {
  const names = new Map();
  const ensureName = (name) => {
    if (!names.has(name)) {
      names.set(name, { name, bindings: new Map(), versions: new Map(), versionOrder: [] });
    }
    return names.get(name);
  };
  const ensureBinding = (t, binding) => {
    if (!t.bindings.has(binding)) {
      t.bindings.set(binding, { modeBinding: binding, modes: binding ? binding.split(',') : [], activeVersion: null, previousStable: null });
    }
    return t.bindings.get(binding);
  };
  const ensureVersion = (name, version) => {
    const t = ensureName(name);
    if (!t.versions.has(version)) {
      t.versions.set(version, {
        version,
        phase: 'candidate',
        rejected: false,
        adopted: false,
        oracleMet: false,
        changeId: null,
        verificationId: null,
        intentId: null,
        manifestSha256: null,
        filesSha256: null,
        snapshotSha256: null,
        candidateChangeId: null,
        trialActivatedSeq: null,
        trialActivatedRunId: null,
        stableSeq: null,
        seq: null,
        health: 'ok',
        quarantined: false,
        quarantineReason: null,
        quarantinePhase: null,
        quarantineFailedEventId: null,
        quarantineId: null,
        modes: [],
        modeBinding: '',
      });
      t.versionOrder.push(version);
    }
    return t.versions.get(version);
  };
  const bindingFromData = (d, v) => {
    if (typeof d.modeBinding === 'string') return d.modeBinding;
    const modes = Array.isArray(d.modes) ? d.modes.filter((x) => typeof x === 'string') : null;
    if (modes) return modes.length ? [...modes].sort(compareCodePoints).join(',') : '';
    if (v && v.modeBinding) return v.modeBinding;
    if (v && Array.isArray(v.modes) && v.modes.length) return [...v.modes].sort(compareCodePoints).join(',');
    return '';
  };
  const applyModes = (v, d) => {
    if (Array.isArray(d.modes)) v.modes = d.modes.filter((x) => typeof x === 'string');
    if (typeof d.modeBinding === 'string') v.modeBinding = d.modeBinding;
  };
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'change.proposed') {
      const name = d.target?.name ?? d.tool;
      const version = d.target?.version ?? d.version;
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      const v = ensureVersion(name, version);
      v.changeId = d.changeId;
      v.candidateChangeId = d.changeId;
      v.verificationId = d.verificationId;
      v.intentId = d.intentId;
      v.manifestSha256 = d.candidate?.manifestSha256 ?? v.manifestSha256;
      v.filesSha256 = d.candidate?.filesSha256 ?? v.filesSha256;
      v.snapshotSha256 = d.candidate?.snapshotSha256 ?? v.snapshotSha256;
      if (Array.isArray(d.candidate?.modes)) v.modes = d.candidate.modes.filter((x) => typeof x === 'string');
      if (typeof d.candidate?.modeBinding === 'string') v.modeBinding = d.candidate.modeBinding;
      v.seq = ev.seq;
    } else if (ev.type === 'change.adopted') {
      const name = d.tool ?? d.target?.name;
      const version = d.version ?? d.target?.version;
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      const v = ensureVersion(name, version);
      v.adopted = true;
      v.oracleMet = Boolean(d.oracleMet);
      v.changeId = d.changeId ?? v.changeId;
    } else if (ev.type === 'change.rejected') {
      const name = d.tool ?? d.target?.name;
      const version = d.version ?? d.target?.version;
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      const v = ensureVersion(name, version);
      v.rejected = true;
      v.rejectedReason = d.reason ?? null;
    } else if (ev.type === 'tool.lifecycle') {
      const name = d.tool;
      const version = d.version;
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      const t = ensureName(name);
      const v = ensureVersion(name, version);
      applyModes(v, d);
      const to = d.to;
      if (to === 'trial' || to === 'stable') {
        const binding = bindingFromData(d, v);
        v.modeBinding = binding;
        if (!v.modes.length && binding) v.modes = binding.split(',').filter(Boolean);
        const b = ensureBinding(t, binding);
        const oldActive = b.activeVersion;
        if (oldActive && oldActive !== version) {
          const oldV = t.versions.get(oldActive);
          if (oldV) {
            if (oldV.phase === 'trial') oldV.phase = 'retired';
            else if (oldV.phase === 'stable') {
              if (b.previousStable && b.previousStable !== oldActive) {
                const pp = t.versions.get(b.previousStable);
                if (pp) pp.phase = 'retired';
              }
              b.previousStable = oldActive;
            }
          }
        }
        v.phase = to;
        if (to === 'trial') {
          v.trialActivatedSeq = ev.seq;
          v.trialActivatedRunId = ev.runId ?? null;
        } else {
          v.stableSeq = ev.seq;
          v.trialActivatedRunId = ev.runId ?? null;
        }
        b.activeVersion = version;
      } else if (to === 'retired') {
        const binding = bindingFromData(d, v);
        v.phase = 'retired';
        const b = t.bindings.get(binding);
        if (b && b.activeVersion === version) b.activeVersion = null;
        if (b && b.previousStable === version) b.previousStable = null;
        for (const bb of t.bindings.values()) {
          if (bb.activeVersion === version) bb.activeVersion = null;
          if (bb.previousStable === version) bb.previousStable = null;
        }
      }
    } else if (ev.type === 'tool.rollback') {
      const name = d.tool;
      if (typeof name !== 'string') continue;
      const t = ensureName(name);
      let binding = typeof d.modeBinding === 'string' ? d.modeBinding : Array.isArray(d.modes) ? (d.modes.length ? [...d.modes].sort(compareCodePoints).join(',') : '') : null;
      const fromV = typeof d.fromVersion === 'string' && d.fromVersion ? t.versions.get(d.fromVersion) : null;
      const toV = typeof d.toVersion === 'string' && d.toVersion ? t.versions.get(d.toVersion) : null;
      if (binding === null) binding = fromV?.modeBinding || toV?.modeBinding || '';
      if (fromV) fromV.phase = 'retired';
      if (toV) {
        if (toV.phase !== 'stable') toV.phase = 'stable';
        if (!toV.modeBinding) toV.modeBinding = binding;
        toV.stableSeq = ev.seq;
        toV.trialActivatedRunId = ev.runId ?? null;
      }
      if (typeof d.toVersion === 'string' && d.toVersion) {
        const b = ensureBinding(t, binding);
        b.activeVersion = d.toVersion;
        b.previousStable = null;
      } else if (d.toVersion === null) {
        for (const bb of t.bindings.values()) {
          if (bb.activeVersion === d.fromVersion || !d.fromVersion) bb.activeVersion = null;
        }
      }
    } else if (ev.type === 'tool.load.failed') {
      const name = d.tool;
      const version = d.version;
      if (typeof name !== 'string' || typeof version !== 'string') continue;
      const v = ensureVersion(name, version);
      v.quarantined = true;
      v.health = 'quarantined';
      v.quarantineReason = d.reason ?? null;
      v.quarantinePhase = d.phase ?? null;
      v.quarantineFailedEventId = ev.id ?? null;
      v.quarantineId = d.quarantineId ?? null;
    }
  }
  const tools = {};
  for (const [name, t] of names) {
    const versions = {};
    const bindingsOut = {};
    for (const [binding, b] of t.bindings) {
      bindingsOut[binding] = {
        modeBinding: binding,
        modes: b.modes,
        activeVersion: b.activeVersion,
        activeState: b.activeVersion ? (t.versions.get(b.activeVersion)?.phase ?? null) : null,
        previousStable: b.previousStable,
      };
    }
    for (const ver of t.versionOrder) {
      const v = t.versions.get(ver);
      const b = t.bindings.get(v.modeBinding ?? '');
      const active = Boolean(b && b.activeVersion === ver);
      versions[ver] = { ...v, active, previousStable: Boolean(b && b.previousStable === ver) };
    }
    const activeBindings = Object.values(bindingsOut).filter((b) => b.activeVersion);
    const defaultBinding = bindingsOut[''];
    let activeVersion = defaultBinding?.activeVersion ?? null;
    let activeState = defaultBinding?.activeState ?? null;
    let previousStable = defaultBinding?.previousStable ?? null;
    if (!defaultBinding && activeBindings.length === 1) {
      activeVersion = activeBindings[0].activeVersion;
      activeState = activeBindings[0].activeState;
      previousStable = activeBindings[0].previousStable;
    }
    tools[name] = {
      name,
      activeVersion: activeVersion ?? null,
      activeState: activeState ?? null,
      previousStable: previousStable ?? null,
      bindings: bindingsOut,
      versions,
      versionOrder: [...t.versionOrder],
    };
  }
  return tools;
}

/** 校验目标 version 在投影中是否为 active 的 trial/stable。 */
export function activeEntryOf(tools, name) {
  const t = tools[name];
  if (!t || !t.activeVersion) return null;
  const v = t.versions[t.activeVersion];
  if (!v || (v.phase !== 'trial' && v.phase !== 'stable')) return null;
  return { tool: name, version: t.activeVersion, state: v.phase, ...v };
}

export function projectChanges(events) {
  const byId = new Map();
  const order = [];
  const ensure = (id) => {
    if (!byId.has(id)) {
      byId.set(id, {
        changeId: id,
        verificationId: null,
        intentId: null,
        requestId: null,
        kind: 'tool',
        section: null,
        tool: null,
        version: null,
        state: 'proposed',
        reason: null,
        proposedSeq: null,
        terminalSeq: null,
        adoptedSeq: null,
        rejectedSeq: null,
      });
      order.push(id);
    }
    return byId.get(id);
  };
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'change.proposed' && typeof d.changeId === 'string') {
      const c = ensure(d.changeId);
      c.verificationId = d.verificationId ?? null;
      c.intentId = d.intentId ?? null;
      c.requestId = d.requestId ?? null;
      c.kind = d.kind ?? (d.target?.kind === 'prompt' ? 'prompt' : 'tool');
      if (c.kind === 'prompt' || d.target?.kind === 'prompt') {
        c.kind = 'prompt';
        c.section = d.target?.name ?? d.prompt?.section ?? null;
        c.tool = null;
        c.version = null;
      } else {
        c.section = null;
        c.tool = d.target?.name ?? d.tool ?? null;
        c.version = d.target?.version ?? d.version ?? null;
      }
      c.proposedSeq = ev.seq;
    } else if (ev.type === 'change.adopted' && typeof d.changeId === 'string') {
      const c = ensure(d.changeId);
      c.state = 'adopted';
      c.adoptedSeq = ev.seq;
      c.terminalSeq = ev.seq;
      c.reason = null;
    } else if (ev.type === 'change.rejected' && typeof d.changeId === 'string') {
      const c = ensure(d.changeId);
      c.state = 'rejected';
      c.rejectedSeq = ev.seq;
      c.terminalSeq = ev.seq;
      c.reason = d.reason ?? null;
    }
  }
  return order.map((id) => byId.get(id));
}

export function projectVerifications(events) {
  const byId = new Map();
  const order = [];
  const ensure = (id) => {
    if (!byId.has(id)) {
      byId.set(id, { verificationId: id, changeId: null, intentId: null, requestId: null, intentTool: null, mode: null, planSeq: null, runSeq: null, verdict: null, reason: null, verdictSeq: null, suiteId: null, suiteSha256: null, oracleSource: null, baseline: null, createdAt: null, criteria: null, limits: null });
      order.push(id);
    }
    return byId.get(id);
  };
  for (const ev of events) {
    const d = ev.data ?? {};
    if (ev.type === 'verification.plan' && typeof d.verificationId === 'string') {
      const p = ensure(d.verificationId);
      p.changeId = d.changeId ?? null;
      p.intentId = d.intentId ?? null;
      p.requestId = d.requestId ?? null;
      p.intentTool = d.target?.name ?? null;
      p.variable = d.variable ?? null;
      p.mode = d.mode ?? null;
      p.planSeq = ev.seq;
      p.suiteId = d.oracle?.suiteId ?? null;
      p.suiteSha256 = d.oracle?.suiteSha256 ?? null;
      p.oracleSource = d.oracleSource ?? null;
      p.oracle = d.oracle ?? null;
      p.baseline = d.baseline ?? null;
      p.createdAt = d.createdAt ?? null;
      p.criteria = d.criteria ?? null;
      p.limits = d.limits ?? null;
      p.planTarget = d.target ?? null;
    } else if (ev.type === 'verification.run' && typeof d.verificationId === 'string') {
      const p = ensure(d.verificationId);
      p.runSeq = ev.seq;
      p.runData = d;
    } else if (ev.type === 'verification.verdict' && typeof d.verificationId === 'string') {
      const p = ensure(d.verificationId);
      p.verdict = d.verdict ?? null;
      p.reason = d.reason ?? null;
      p.verdictSeq = ev.seq;
      p.matched = d.matched;
    }
  }
  return order.map((id) => byId.get(id));
}

// ---------------------------------------------------------------------------
// 注册表 / quarantine 标记 / shim
// ---------------------------------------------------------------------------

export function registryShaOf(registry) {
  const copy = { ...registry };
  delete copy.sha256;
  return sha256Tag(canonicalize(copy));
}

/** 读 registry.json 缓存；损坏返回 null。 */
export function readRegistryCache(ws) {
  const raw = readJsonFileOrNull(registryPath(ws));
  if (!isPlainObject(raw) || raw.schema !== REGISTRY_SCHEMA) return null;
  if (!isPlainObject(raw.entries) || !isPlainObject(raw.lastKnownGood) || !isPlainObject(raw.quarantined)) return null;
  if (!Number.isInteger(raw.revision) || raw.revision < 1) return null;
  if (typeof raw.sha256 !== 'string') return null;
  try {
    if (registryShaOf(raw) !== raw.sha256) return null;
  } catch {
    return null;
  }
  return raw;
}

export function writeRegistryCache(ws, registry) {
  atomicWriteFile(registryPath(ws), `${canonicalize(registry)}\n`);
}

/** 从账本事件推出 quarantine 记录（name → version → info）。 */
export function quarantineFromEvents(events) {
  const out = {};
  for (const ev of events) {
    if (ev.type !== 'tool.load.failed') continue;
    const d = ev.data ?? {};
    if (typeof d.tool !== 'string' || typeof d.version !== 'string') continue;
    if (d.quarantined !== true) continue;
    if (!out[d.tool]) out[d.tool] = {};
    out[d.tool][d.version] = {
      quarantineId: d.quarantineId ?? null,
      reason: d.reason ?? null,
      phase: d.phase ?? null,
      failedEventId: ev.id ?? null,
      actionId: d.actionId ?? null,
      createdAt: ev.ts ?? null,
    };
  }
  return out;
}

export function readQuarantineMarkers(ws) {
  const out = {};
  const toolsRoot = path.join(path.resolve(ws), '.rsi', 'tools');
  let names = [];
  try {
    names = fs.readdirSync(toolsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return out;
  }
  for (const name of names) {
    const dir = quarantineDir(ws, name);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      const version = f.slice(0, -5);
      const obj = readJsonFileOrNull(path.join(dir, f));
      if (!out[name]) out[name] = {};
      out[name][version] = obj ?? { reason: 'corrupt_marker' };
    }
  }
  return out;
}

export function writeQuarantineMarker(ws, name, version, info) {
  const marker = {
    schema: 'rsi.quarantine/1',
    ...info,
  };
  atomicWriteFile(quarantineMarkerPath(ws, name, version), `${canonicalize(marker)}\n`);
}

export function removeQuarantineMarker(ws, name, version) {
  try {
    fs.unlinkSync(quarantineMarkerPath(ws, name, version));
  } catch {
    /* ignore */
  }
}

function shQuote(s) {
  return `'${String(s).replace(/'/g, `'"'"'`)}'`;
}

/** 给 shim 用的可执行路径（Windows 下转成 Git Bash 可识别的 /c/... 形式）。 */
export function shimPath(p) {
  const abs = path.resolve(p);
  if (process.platform !== 'win32') return abs;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(abs);
  if (!m) return abs.replace(/\\/g, '/');
  return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

export function ensureRsiShim({ ws, nodePath = process.execPath, installRoot }) {
  const file = path.join(path.resolve(ws), '.rsi', 'bin', 'rsi');
  const content = `#!/bin/sh\nexec ${shQuote(shimPath(nodePath))} ${shQuote(shimPath(path.join(installRoot, 'src', 'cli', 'rsi.mjs')))} "$@"\n`;
  writeShimIfChanged(file, content);
  if (process.platform === 'win32') {
    const cmd = `@echo off\r\nchcp 65001 >nul\r\n"${path.resolve(nodePath)}" "${path.join(installRoot, 'src', 'cli', 'rsi.mjs')}" %*\r\n`;
    writeShimIfChanged(`${file}.cmd`, cmd);
  }
}

export function ensureToolShim({ ws, name, nodePath = process.execPath, installRoot }) {
  const file = path.join(path.resolve(ws), '.rsi', 'bin', name);
  const content = `#!/bin/sh\nexec ${shQuote(shimPath(nodePath))} ${shQuote(shimPath(path.join(installRoot, 'src', 'cli', 'tool-run.mjs')))} --tool ${shQuote(name)} "$@"\n`;
  writeShimIfChanged(file, content);
  if (process.platform === 'win32') {
    const cmd = `@echo off\r\nchcp 65001 >nul\r\n"${path.resolve(nodePath)}" "${path.join(installRoot, 'src', 'cli', 'tool-run.mjs')}" --tool "${name}" %*\r\n`;
    writeShimIfChanged(`${file}.cmd`, cmd);
  }
}

function writeShimIfChanged(file, content) {
  try {
    if (fs.existsSync(file)) {
      const cur = fs.readFileSync(file, 'utf8');
      if (cur === content) {
        tryChmod(file);
        return;
      }
    }
  } catch {
    /* 继续重写 */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  tryChmod(file);
}

function tryChmod(file) {
  try {
    fs.chmodSync(file, 0o755);
  } catch {
    /* Windows 上无操作 */
  }
}

/** 列出需要生成 shim 的名字（曾发布过的版本，含 retired/rejected）。 */
export function shimNamesFromEvents(events) {
  const names = new Set();
  for (const ev of events) {
    if (['change.proposed', 'tool.lifecycle', 'tool.rollback'].includes(ev.type)) {
      const name = ev.data?.target?.name ?? ev.data?.tool;
      if (typeof name === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(name) && !RESERVED_NAMES.has(name) && !WINDOWS_DEVICE_RE.test(name)) names.add(name);
    }
  }
  return [...names];
}
