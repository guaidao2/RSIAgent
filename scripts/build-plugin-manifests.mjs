#!/usr/bin/env node
// 重算内置 UI 插件（plugins/ui/<name>/versions/<version>/manifest.json）的 integrity：
//   node scripts/build-plugin-manifests.mjs
// 算法与 src/kernel/plugins.mjs 的 createUiSnapshot / verifyUiVersionDir 一致：
// files 为除根 manifest.json 外的全部普通文件（按码点排序），
// filesSha256 = sha256(canonical(filesMap))，
// manifestSha256 = sha256(canonical(manifest 去掉 integrity.manifestSha256/snapshotSha256))，
// snapshotSha256 = sha256(canonical({manifestSha256, filesSha256}))。
// 与内核清单一样按字节哈希，因此必须先完成 LF 归一化再运行。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scanToolDirectory, manifestHashOf, snapshotShaOf, compareCodePoints } from '../src/kernel/tools.mjs';
import { canonicalize, sha256Tag } from '../src/kernel/ledger.mjs';
import { verifyUiVersionDir } from '../src/kernel/plugins.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const uiRoot = path.join(root, 'plugins', 'ui');

function listDirs(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return names.filter((d) => d.isDirectory()).map((d) => d.name).sort(compareCodePoints);
}

function rebuildVersionDir(dir, name, version) {
  const manifestPath = path.join(dir, 'manifest.json');
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (raw.name !== name || raw.version !== version) {
    throw new Error(`${manifestPath}: name/version 与目录不一致（${raw.name}@${raw.version}）`);
  }
  const scan = scanToolDirectory(dir);
  if (!scan.ok) throw new Error(`${manifestPath}: 目录扫描失败：${scan.errors.join('; ')}`);
  const files = [];
  for (const rel of [...scan.files.keys()].sort(compareCodePoints)) {
    const buf = fs.readFileSync(scan.files.get(rel));
    files.push({ path: rel, sha256: sha256Tag(buf), bytes: buf.length });
  }
  const filesMap = Object.fromEntries(files.map((f) => [f.path, f.sha256]));
  const filesSha256 = sha256Tag(canonicalize(filesMap));
  const { integrity: _old, ...base } = raw;
  const core = { ...base, integrity: { manifestSha256: '', filesSha256, snapshotSha256: '', files } };
  const manifestSha256 = manifestHashOf(core);
  const snapshotSha256 = snapshotShaOf({ manifestSha256, filesSha256 });
  const finalManifest = { ...base, integrity: { manifestSha256, filesSha256, snapshotSha256, files } };
  const tmp = `${manifestPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(finalManifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, manifestPath);
  const verdict = verifyUiVersionDir({ dir, name, version, layer: 'builtin' });
  if (!verdict.ok) {
    throw new Error(`${manifestPath}: 重算后校验失败：${verdict.reason} ${(verdict.errors ?? []).join('; ')}`);
  }
  return { path: path.relative(root, manifestPath).split(path.sep).join('/'), manifestSha256, snapshotSha256, files: files.length };
}

const results = [];
for (const name of listDirs(uiRoot)) {
  const versionsRoot = path.join(uiRoot, name, 'versions');
  for (const version of listDirs(versionsRoot)) {
    const dir = path.join(versionsRoot, version);
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) continue;
    results.push(rebuildVersionDir(dir, name, version));
  }
}
if (results.length === 0) {
  process.stderr.write('未发现内置 UI 插件版本目录（plugins/ui/<name>/versions/<version>）\n');
  process.exit(1);
}
for (const r of results) process.stdout.write(`${JSON.stringify({ ok: true, ...r })}\n`);
