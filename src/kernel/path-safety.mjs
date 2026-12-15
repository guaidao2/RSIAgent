// 工作区路径安全：拒绝符号链接/junction 父链与 realpath 越界（M1b M2）。
import fs from 'node:fs';
import path from 'node:path';

function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function samePath(a, b) {
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

/** 真实路径是否落在工作区真实路径内（大小写按平台宽松）。 */
export function realPathWithin(ws, absPath) {
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(path.resolve(ws));
  } catch {
    return false;
  }
  try {
    realTarget = fs.realpathSync(absPath);
  } catch {
    return false;
  }
  if (within(realRoot, realTarget)) return true;
  if (process.platform === 'win32') {
    const lr = realRoot.toLowerCase();
    const lt = realTarget.toLowerCase();
    return lt === lr || lt.startsWith(`${lr}${path.sep}`);
  }
  return false;
}

/**
 * 校验工作区内路径：词法在工作区内、父链与目标都不是符号链接/junction、真实路径不越界。
 * expect: 'file' | 'dir' | 'any'；allowMissing 仅允许目标本身缺失（父链仍须存在且安全）。
 * 返回 {ok, abs, exists, reason?}。
 */
export function checkWorkspacePath(ws, rel, { expect = 'any', allowMissing = false, maxBytes = null } = {}) {
  if (typeof rel !== 'string' || rel.trim() === '') return { ok: false, reason: 'path_empty' };
  if (path.isAbsolute(rel)) return { ok: false, reason: 'path_absolute' };
  const wsAbs = path.resolve(ws);
  const abs = path.resolve(wsAbs, rel);
  const relToWs = path.relative(wsAbs, abs);
  if (relToWs === '' || relToWs.startsWith('..') || path.isAbsolute(relToWs)) return { ok: false, reason: 'path_outside_workspace' };
  const parts = relToWs.split(path.sep).filter(Boolean);
  let cur = wsAbs;
  let exists = true;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      if (allowMissing && i === parts.length - 1) {
        exists = false;
        break;
      }
      return { ok: false, reason: 'path_missing' };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink_component' };
    if (i < parts.length - 1 && !st.isDirectory()) return { ok: false, reason: 'not_directory' };
    if (i === parts.length - 1) {
      if (expect === 'file' && !st.isFile()) return { ok: false, reason: 'not_regular_file' };
      if (expect === 'dir' && !st.isDirectory()) return { ok: false, reason: 'not_directory' };
      if (expect === 'file' && maxBytes !== null && st.size > maxBytes) return { ok: false, reason: 'too_large' };
    }
  }
  if (exists && !realPathWithin(wsAbs, abs)) return { ok: false, reason: 'realpath_outside_workspace' };
  return { ok: true, abs, exists };
}

/** 安全创建工作区内目录（逐段 lstat，拒绝符号链接/junction/越界；已存在必须是目录）。 */
export function ensureWorkspaceDir(ws, rel) {
  if (typeof rel !== 'string' || rel.trim() === '' || path.isAbsolute(rel)) return { ok: false, reason: 'path_invalid' };
  const wsAbs = path.resolve(ws);
  const absTarget = path.resolve(wsAbs, rel);
  const relToWs = path.relative(wsAbs, absTarget);
  if (relToWs === '' || relToWs.startsWith('..') || path.isAbsolute(relToWs)) return { ok: false, reason: 'path_outside_workspace' };
  let cur = wsAbs;
  for (const part of relToWs.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) return { ok: false, reason: 'symlink_component' };
      if (!st.isDirectory()) return { ok: false, reason: 'not_directory' };
      continue;
    }
    try {
      fs.mkdirSync(cur);
    } catch (err) {
      return { ok: false, reason: `mkdir_failed: ${err?.message ?? String(err)}` };
    }
  }
  if (!realPathWithin(wsAbs, cur)) return { ok: false, reason: 'realpath_outside_workspace' };
  return { ok: true, abs: cur };
}

export { samePath };
