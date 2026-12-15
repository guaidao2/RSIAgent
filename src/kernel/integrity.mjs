// 内核完整性（M1b）：manifest.json 漂移自检。清单是漂移检测，不是安全边界。
import fs from 'node:fs';
import path from 'node:path';
import { canonicalize, sha256Tag } from './ledger.mjs';

export const KERNEL_MANIFEST_SCHEMA = 'rsi.kernel.manifest/1';
export const MANIFEST_FILE = 'manifest.json';

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listMjs(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return names.filter((d) => d.isFile() && d.name.endsWith('.mjs')).map((d) => d.name).sort(cmp);
}

/** 当前安装根的受保护文件集合（相对 posix 路径）。 */
export function kernelFilePaths(installRoot) {
  const root = path.resolve(installRoot);
  const paths = [];
  for (const n of listMjs(path.join(root, 'src', 'kernel'))) paths.push(`src/kernel/${n}`);
  for (const n of listMjs(path.join(root, 'src', 'cli'))) paths.push(`src/cli/${n}`);
  if (fs.existsSync(path.join(root, 'prompts', 'base.md'))) paths.push('prompts/base.md');
  return paths.sort(cmp);
}

export function manifestShaOf(manifest) {
  const copy = { ...manifest };
  delete copy.manifestSha;
  return sha256Tag(canonicalize(copy));
}

/** 生成当前安装根的清单对象（不写盘）。 */
export function buildKernelManifest(installRoot) {
  const root = path.resolve(installRoot);
  let version = '0.0.0';
  try {
    version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    /* ignore */
  }
  const files = [];
  for (const rel of kernelFilePaths(root)) {
    const abs = path.join(root, ...rel.split('/'));
    files.push({ path: rel, sha256: sha256Tag(fs.readFileSync(abs)) });
  }
  const manifest = { schema: KERNEL_MANIFEST_SCHEMA, version, files };
  manifest.manifestSha = manifestShaOf(manifest);
  return manifest;
}

/** 校验安装根。返回 {ok, mismatches:[{path,expected,actual}], manifestSha, manifest?}。 */
export function checkKernelIntegrity({ installRoot } = {}) {
  const root = path.resolve(installRoot);
  const manifestPath = path.join(root, MANIFEST_FILE);
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    return { ok: false, mismatches: [{ path: MANIFEST_FILE, expected: null, actual: null, reason: `manifest_missing: ${err.message}` }], manifestSha: null, manifest: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (err) {
    return { ok: false, mismatches: [{ path: MANIFEST_FILE, expected: null, actual: null, reason: `manifest_invalid: ${err.message}` }], manifestSha: null, manifest: null };
  }
  if (!manifest || manifest.schema !== KERNEL_MANIFEST_SCHEMA || !Array.isArray(manifest.files)) {
    return { ok: false, mismatches: [{ path: MANIFEST_FILE, expected: null, actual: null, reason: 'manifest_schema_invalid' }], manifestSha: null, manifest: null };
  }
  const manifestSha = manifestShaOf(manifest);
  if (manifest.manifestSha !== undefined && manifest.manifestSha !== manifestSha) {
    return { ok: false, mismatches: [{ path: MANIFEST_FILE, expected: manifest.manifestSha, actual: manifestSha }], manifestSha, manifest };
  }
  const mismatches = [];
  const listed = new Map();
  for (const f of manifest.files) {
    if (!f || typeof f.path !== 'string') continue;
    listed.set(f.path, f.sha256);
    let actual = null;
    try {
      actual = sha256Tag(fs.readFileSync(path.join(root, ...f.path.split('/'))));
    } catch {
      actual = null;
    }
    if (actual !== f.sha256) mismatches.push({ path: f.path, expected: f.sha256 ?? null, actual });
  }
  for (const rel of kernelFilePaths(root)) {
    if (listed.has(rel)) continue;
    let actual = null;
    try {
      actual = sha256Tag(fs.readFileSync(path.join(root, ...rel.split('/'))));
    } catch {
      actual = null;
    }
    mismatches.push({ path: rel, expected: null, actual });
  }
  mismatches.sort((a, b) => cmp(a.path, b.path));
  return { ok: mismatches.length === 0, mismatches, manifestSha, manifest };
}
