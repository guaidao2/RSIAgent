// bash 执行壳：发现 bash、白名单环境、fd3/pgid 启动握手、流式落盘、预览与 invalidUtf8、
// 超时/取消/输出上限、进程组终止（MSYS / POSIX）。契约：docs/architecture-v1.md §5。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { processStartId } from './process-identity.mjs';

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const DEFAULT_ACTION_TIMEOUT_MS = 120000;
export const MAX_ACTION_TIMEOUT_MS = 600000;
export const DEFAULT_MAX_STREAM_BYTES = 64 * 1024 * 1024;
export const DEFAULT_PREVIEW_HEAD_BYTES = 4096;
export const DEFAULT_PREVIEW_TAIL_BYTES = 4096;
export const DEFAULT_KILL_GRACE_MS = 500;
const DEFAULT_DRAIN_MS = 200;
const WRAPPER =
  // 有些 Git Bash/MSYS 启动会重排 PATH；进 shell 后再把工作区工具目录放回最前。
  "export PATH=\"${RSI_WORKSPACE_POSIX}/.rsi/bin:${PATH}\"\n" +
  "printf '%s\\n' \"$$\" > \"$RSI_PIDFILE\"\n{ printf '%s\\n' \"$$\" >&3; } 2>/dev/null\n{ exec 3>&-; } 2>/dev/null\neval \"$RSI_CMD\"";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWin() {
  return process.platform === 'win32';
}

// ---------------------------------------------------------------------------
// bash 发现：resolveBash(config) -> {path, source, uname}
// ---------------------------------------------------------------------------

const bashCache = new Map();
let whereCache = null;

function whereAllWin(exe) {
  try {
    const r = spawnSync('where.exe', [exe], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.status !== 0 || !r.stdout) return [];
    return r.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function whichAllPosix(cmd) {
  const out = [];
  try {
    const r = spawnSync('which', ['-a', cmd], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.status === 0 && r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) if (line.trim()) out.push(line.trim());
    }
  } catch {
    /* ignore */
  }
  if (out.length === 0) {
    for (const p of ['/usr/bin', '/bin', '/usr/local/bin']) {
      const cand = path.join(p, cmd);
      try {
        if (fs.statSync(cand).isFile()) out.push(cand);
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function checkBashCandidate(candidate) {
  if (!candidate || typeof candidate !== 'string') return null;
  const abs = path.resolve(candidate);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const un = spawnSync(abs, ['--noprofile', '--norc', '-c', 'uname -s'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  if (un.error || un.status !== 0) return null;
  const uname = String(un.stdout || '').trim();
  if (isWin()) {
    if (!/^(MINGW|MSYS)/i.test(uname)) return null;
  } else if (uname !== 'Linux' && !process.platform.startsWith('linux')) {
    // 非 Linux 平台（如 macOS）不强制 Linux；部署目标 Debian 要求 uname=Linux。
    if (!uname) return null;
  } else if (uname !== 'Linux') {
    return null;
  }
  return { path: abs, uname };
}

function systemBashCandidates() {
  const out = [];
  if (isWin()) {
    if (!whereCache) {
      whereCache = { bash: whereAllWin('bash'), git: whereAllWin('git') };
    }
    for (const p of whereCache.bash) out.push({ path: p, source: 'where-bash' });
    for (const g of whereCache.git) {
      const abs = path.resolve(g);
      const dirs = [];
      let dir = path.dirname(abs);
      for (let i = 0; i < 5; i += 1) {
        dirs.push(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      for (const d of dirs) {
        out.push({ path: path.join(d, 'bin', 'bash.exe'), source: 'where-git' });
        out.push({ path: path.join(d, 'usr', 'bin', 'bash.exe'), source: 'where-git' });
      }
    }
  } else {
    for (const p of whichAllPosix('bash')) out.push({ path: p, source: 'where-bash' });
    out.push({ path: '/bin/bash', source: 'fallback' });
    out.push({ path: '/usr/bin/bash', source: 'fallback' });
  }
  return out;
}

/**
 * 解析可用的 bash 绝对路径（可选缓存）。
 * Windows：config.bash.path → where.exe bash → where.exe git 推候选 → 存在且 uname MINGW/MSYS。
 * Linux：config.bash.path → command -v bash → /bin/bash、/usr/bin/bash → 存在且 uname=Linux。
 */
export async function resolveBash(config = {}, { fresh = false } = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const configuredPath = cfg.bash && typeof cfg.bash.path === 'string' ? cfg.bash.path : cfg.bashPath;
  const cacheKey = `${process.platform}|${configuredPath || ''}`;
  if (!fresh && bashCache.has(cacheKey)) return { ...bashCache.get(cacheKey) };

  const candidates = [];
  if (typeof configuredPath === 'string' && configuredPath.trim() !== '') candidates.push({ path: configuredPath, source: 'config' });
  candidates.push(...systemBashCandidates());

  const seen = new Set();
  for (const c of candidates) {
    const key = isWin() ? path.resolve(c.path).toLowerCase() : path.resolve(c.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const ok = checkBashCandidate(c.path);
    if (ok) {
      const result = { path: ok.path, source: c.source, uname: ok.uname };
      bashCache.set(cacheKey, result);
      return { ...result };
    }
  }
  const guidance = isWin()
    ? '请安装 Git for Windows，或在配置 bash.path 指向 Git Bash 的绝对路径（例如 <Git安装目录>\\bin\\bash.exe 或 <Git安装目录>\\usr\\bin\\bash.exe）。'
    : '请安装 bash（Debian：apt-get install bash），或把 bash.path 指到 bash 绝对路径。';
  throw new Error(`找不到可用的 bash。${guidance}`);
}

// ---------------------------------------------------------------------------
// cwd 校验（realpath，拒绝符号链接/junction 逃逸）
// ---------------------------------------------------------------------------

export function resolveActionCwd(workspace, cwd) {
  const ws = path.resolve(workspace);
  let realWs;
  try {
    realWs = fs.realpathSync(ws);
  } catch {
    throw new Error(`工作区不存在：${workspace}`);
  }
  let resolved;
  if (cwd === undefined || cwd === null || cwd === '') {
    resolved = ws;
  } else {
    if (typeof cwd !== 'string') throw new Error('cwd 必须是字符串');
    resolved = path.resolve(ws, cwd);
  }
  const rel = path.relative(ws, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`cwd 越界：必须是工作区内的路径（收到 ${JSON.stringify(cwd)}）`);
  }
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`cwd 不存在：${cwd === undefined ? resolved : cwd}`);
  }
  if (!st.isDirectory()) throw new Error(`cwd 不是目录：${cwd}`);
  let realTarget;
  try {
    realTarget = fs.realpathSync(resolved);
  } catch (err) {
    throw new Error(`cwd 无法解析：${err.message}`);
  }
  const relReal = path.relative(realWs, realTarget);
  if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
    throw new Error(`cwd 越界：符号链接/junction 解析后落在工作区外（收到 ${JSON.stringify(cwd)}）`);
  }
  return realTarget;
}

// ---------------------------------------------------------------------------
// blob 工具
// ---------------------------------------------------------------------------

export function ensureBlob(workspace, buffer) {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const dir = path.join(path.resolve(workspace), '.rsi', 'blobs', sha256.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  const blobPath = path.join(dir, `${sha256}.bin`);
  if (!fs.existsSync(blobPath)) fs.writeFileSync(blobPath, buffer);
  return { sha256, bytes: buffer.length, path: blobPath };
}

export function ensureEmptyBlob(workspace) {
  return ensureBlob(workspace, Buffer.alloc(0));
}

/** 与 ensureEmptyBlob 同构，但走可注入的 io；失败时返回内存元数据而不是抛错。 */
function safeEmptyBlob(io, workspace) {
  try {
    const dir = path.join(path.resolve(workspace), '.rsi', 'blobs', EMPTY_SHA256.slice(0, 2));
    io.mkdirSync(dir, { recursive: true });
    const blobPath = path.join(dir, `${EMPTY_SHA256}.bin`);
    if (!io.existsSync(blobPath)) io.writeFileSync(blobPath, Buffer.alloc(0));
    return { sha256: EMPTY_SHA256, bytes: 0, path: blobPath, failed: false };
  } catch (err) {
    // 证据存储不可写（EACCES/EROFS/ENOSPC）时仍必须让 runAction resolve。
    return { sha256: EMPTY_SHA256, bytes: 0, path: null, failed: true, error: err };
  }
}

/** 取文本开头不超过 maxBytes 字节的完整码点前缀（不会切开 UTF-8 字符）。 */
function takeHeadBytes(text, maxBytes) {
  if (!text || maxBytes <= 0) return '';
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/** 取文本末尾不超过 maxBytes 字节的完整码点后缀（不会切开 UTF-8 字符）。 */
function takeTailBytes(text, maxBytes) {
  if (!text || maxBytes <= 0) return '';
  const chars = Array.from(text);
  let bytes = 0;
  const out = [];
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const b = Buffer.byteLength(chars[i], 'utf8');
    if (bytes + b > maxBytes) break;
    out.push(chars[i]);
    bytes += b;
  }
  out.reverse();
  return out.join('');
}

// 流式 UTF-8 解码并如实统计非法字节数（不依赖截断位置猜编码）。
class Utf8PreviewDecoder {
  constructor() {
    this.pending = Buffer.alloc(0);
    this.invalidBytes = 0;
  }

  write(chunk) {
    if (!chunk || chunk.length === 0) return '';
    const combined = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = Buffer.alloc(0);
    return this._decode(combined);
  }

  end() {
    let out = '';
    if (this.pending.length > 0) {
      this.invalidBytes += this.pending.length;
      out = '\uFFFD';
      this.pending = Buffer.alloc(0);
    }
    return out;
  }

  _decode(buf) {
    let out = '';
    let i = 0;
    const len = buf.length;
    while (i < len) {
      const b = buf[i];
      if (b < 0x80) {
        out += String.fromCharCode(b);
        i += 1;
        continue;
      }
      let need = 0;
      let cp = 0;
      let min = 0;
      if (b >= 0xc2 && b <= 0xdf) {
        need = 2;
        cp = b & 0x1f;
        min = 0x80;
      } else if (b >= 0xe0 && b <= 0xef) {
        need = 3;
        cp = b & 0x0f;
        min = 0x800;
      } else if (b >= 0xf0 && b <= 0xf4) {
        need = 4;
        cp = b & 0x07;
        min = 0x10000;
      } else {
        this.invalidBytes += 1;
        out += '\uFFFD';
        i += 1;
        continue;
      }
      if (i + need > len) {
        // 检查已有的续字节是否合法；若坏字节已出现，按最大子部消耗。
        let j = i + 1;
        while (j < len && (buf[j] & 0xc0) === 0x80) j += 1;
        if (j < len) {
          // 在到达 len 前遇到非续字节 → 当前子部非法
          const sub = Math.max(1, j - i);
          this.invalidBytes += sub;
          out += '\uFFFD';
          i += sub;
          continue;
        }
        this.pending = Buffer.from(buf.subarray(i));
        break;
      }
      let ok = true;
      for (let k = 1; k < need; k += 1) {
        if ((buf[i + k] & 0xc0) !== 0x80) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let k = 1; k < need; k += 1) cp = (cp << 6) | (buf[i + k] & 0x3f);
        if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) ok = false;
      }
      if (!ok) {
        let j = i + 1;
        while (j < len && j < i + need && (buf[j] & 0xc0) === 0x80) j += 1;
        const sub = Math.max(1, j - i);
        this.invalidBytes += sub;
        out += '\uFFFD';
        i += sub;
        continue;
      }
      out += String.fromCodePoint(cp);
      i += need;
    }
    return out;
  }
}

function createSink({ kind, tmpDir, baseName, previewHeadBytes, previewTailBytes, io = fs }) {
  const partPath = path.join(tmpDir, `${baseName}.${kind}.part`);
  const fd = io.openSync(partPath, 'w');
  const hash = crypto.createHash('sha256');
  const decoder = new Utf8PreviewDecoder();
  let bytes = 0;
  let head = '';
  let tail = '';
  let ended = false;
  let finalized = false;
  let result = null;
  let headFull = false;
  let syncError = null;

  const addText = (text) => {
    if (!text) return;
    if (!headFull) {
      head = takeHeadBytes(head + text, previewHeadBytes);
      if (Buffer.byteLength(head, 'utf8') >= previewHeadBytes) headFull = true;
    }
    tail += text;
    if (Buffer.byteLength(tail, 'utf8') > previewTailBytes * 4) {
      tail = takeTailBytes(tail, previewTailBytes * 2);
    }
  };

  const sink = {
    kind,
    partPath,
    write(buf) {
      if (ended || finalized) return;
      hash.update(buf);
      io.writeSync(fd, buf);
      bytes += buf.length;
      addText(decoder.write(buf));
    },
    end() {
      if (ended) return;
      ended = true;
      addText(decoder.end());
      try {
        io.fsyncSync(fd);
      } catch (err) {
        // M1g：sink fsync 失败不得被吞掉；由 finalize 归为 internal_error/unjudged。
        syncError = err;
      }
      try {
        io.closeSync(fd);
      } catch {
        /* ignore */
      }
    },
    finalize(blobsDir) {
      if (finalized) return result;
      if (!ended) sink.end();
      finalized = true;
      const sha256 = hash.digest('hex');
      const dir = path.join(blobsDir, sha256.slice(0, 2));
      const blobPath = path.join(dir, `${sha256}.bin`);
      io.mkdirSync(dir, { recursive: true });
      if (io.existsSync(blobPath)) io.unlinkSync(partPath);
      else io.renameSync(partPath, blobPath);
      const headOut = takeHeadBytes(head, previewHeadBytes);
      const tailOut = bytes > previewHeadBytes ? takeTailBytes(tail, previewTailBytes) : '';
      result = {
        sha256,
        bytes,
        path: blobPath,
        invalidBytes: decoder.invalidBytes,
        preview: { head: headOut, tail: tailOut },
      };
      return result;
    },
    get bytes() {
      return bytes;
    },
    get ended() {
      return ended;
    },
    get aborted() {
      return finalized;
    },
    get syncError() {
      return syncError;
    },
  };
  return sink;
}

// ---------------------------------------------------------------------------
// 进程组终止
// ---------------------------------------------------------------------------

function pgidValid(pgid) {
  // 进程组 0/1 有特殊语义（0 = 调用者自身进程组），绝不能作为恢复目标。
  return /^\d+$/.test(String(pgid ?? '')) && Number(pgid) > 1;
}

function sendSignal(bashPath, pgid, sig) {
  if (!pgidValid(pgid)) return;
  if (isWin()) {
    spawnSync(bashPath, ['--noprofile', '--norc', '-c', `kill -${sig} -${pgid} 2>/dev/null`], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10000,
    });
  } else {
    try {
      process.kill(-Number(pgid), sig === 'TERM' ? 'SIGTERM' : 'SIGKILL');
    } catch {
      /* ESRCH 等：忽略 */
    }
  }
}

function groupAlive(bashPath, pgid) {
  if (!pgidValid(pgid)) return false;
  if (isWin()) {
    const r = spawnSync(bashPath, ['--noprofile', '--norc', '-c', `kill -0 -${pgid} 2>/dev/null`], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 10000,
    });
    return r.status === 0;
  }
  try {
    process.kill(-Number(pgid), 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function platformMethod() {
  return isWin() ? 'msys-group' : 'posix-group';
}

/**
 * 终止进程组：TERM → 宽限 graceMs → KILL。返回 kill 记录；进程组不存在时 killAt/tookMs 仍如实。
 * 恢复逻辑只认 pgid 数值。
 */
export async function killGroup(bashPath, pgid, graceMs = DEFAULT_KILL_GRACE_MS) {
  if (!pgidValid(pgid)) throw new Error(`killGroup: pgid 必须是合法数字（收到 ${JSON.stringify(pgid)}）`);
  const method = platformMethod();
  const termAt = new Date().toISOString();
  const t0 = Date.now();
  if (!groupAlive(bashPath, pgid)) {
    return { method, pgid: String(pgid), termAt, killAt: null, tookMs: 0 };
  }
  sendSignal(bashPath, pgid, 'TERM');
  const deadline = Date.now() + Math.max(0, graceMs);
  while (groupAlive(bashPath, pgid) && Date.now() < deadline) await sleep(25);
  let killAt = null;
  if (groupAlive(bashPath, pgid)) {
    killAt = new Date().toISOString();
    sendSignal(bashPath, pgid, 'KILL');
    const end = Date.now() + 1000;
    while (groupAlive(bashPath, pgid) && Date.now() < end) await sleep(25);
  }
  return { method, pgid: String(pgid), termAt, killAt, tookMs: Date.now() - t0 };
}

// ---------------------------------------------------------------------------
// 白名单环境构造
// ---------------------------------------------------------------------------

export const BASELINE_WINDOWS = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'OS',
  'USERNAME',
  'USERDOMAIN',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'PROGRAMDATA',
  'SYSTEMDRIVE',
  'MSYSTEM',
  'TERM',
  'SHELL',
  'TZ',
];
export const BASELINE_POSIX = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TZ', 'TMPDIR'];

const SECRET_NAME_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

export function envLookup(env, name) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  if (isWin()) {
    const lower = name.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === lower) return env[k];
    }
  }
  return undefined;
}

function envNameEquals(a, b) {
  return isWin() ? String(a).toLowerCase() === String(b).toLowerCase() : String(a) === String(b);
}

export function isExcludedEnvName(name, apiKeyEnv) {
  if (SECRET_NAME_RE.test(name)) return true;
  if (typeof apiKeyEnv === 'string' && apiKeyEnv.length > 0 && envNameEquals(name, apiKeyEnv)) return true;
  return false;
}

function toPosixPath(p) {
  const abs = path.resolve(p);
  if (!isWin()) return abs;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(abs);
  if (!m) return abs.replace(/\\/g, '/');
  return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

export function pidFilePath(dataDir, actionId) {
  const safe = String(actionId ?? 'act').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(path.resolve(dataDir), 'tmp', 'pids', `${safe}.pid`);
}

function derivePathEntries(bashPath, workspace) {
  const entries = [];
  const installBin = path.join(INSTALL_ROOT, 'bin');
  try {
    if (fs.statSync(installBin).isDirectory()) entries.push(installBin);
  } catch {
    /* 没有则跳过 */
  }
  entries.push(path.join(path.resolve(workspace), '.rsi', 'bin'));
  const bashDir = path.dirname(path.resolve(bashPath));
  entries.push(bashDir);
  if (isWin()) {
    const candidates = new Set();
    const parts = [];
    let dir = bashDir;
    for (let i = 0; i < 4; i += 1) {
      parts.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    for (const d of parts) {
      candidates.add(path.join(d, 'usr', 'bin'));
      candidates.add(path.join(d, 'mingw64', 'bin'));
    }
    for (const c of candidates) {
      try {
        if (fs.statSync(c).isDirectory()) entries.push(c);
      } catch {
        /* ignore */
      }
    }
  }
  const inheritedPath = envLookup(process.env, 'PATH') ?? process.env.Path ?? '';
  if (inheritedPath) entries.push(...inheritedPath.split(path.delimiter).filter(Boolean));
  if (!isWin()) {
    for (const p of ['/usr/local/bin', '/usr/bin', '/bin']) if (!entries.includes(p)) entries.push(p);
  }
  // 去重（Windows 大小写不敏感）
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    const key = isWin() ? e.toLowerCase() : e;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

/**
 * 构造动作子环境：白名单（平台基线 + 配置 bash.envAllowlist + 注入的 RSI_*），显式排除
 * model.apiKeyEnv 指向的变量与密钥名。不修改父进程 process.env。
 */
export function buildActionEnv({
  workspace,
  command = '',
  sessionId = '',
  runId = '',
  actionId = '',
  pidFile = '',
  dataDir,
  bashPath = '',
  config = {},
  envExtra = {},
  rsiHome,
  rsiRoot,
  modes = [],
  globalHead = '',
  agentId = 'main',
  toolResolutionPath,
} = {}) {
  if (typeof workspace !== 'string' || workspace.length === 0) throw new Error('buildActionEnv: workspace 必填');
  const ws = path.resolve(workspace);
  const data = dataDir ? path.resolve(dataDir) : path.join(ws, '.rsi');
  const cfg = config && typeof config === 'object' ? config : {};
  const apiKeyEnv = cfg.model && typeof cfg.model.apiKeyEnv === 'string' ? cfg.model.apiKeyEnv : undefined;
  const env = {};
  const parentHas = (name) => envLookup(process.env, name) !== undefined;
  const copyIf = (name) => {
    if (isExcludedEnvName(name, apiKeyEnv)) return;
    const v = envLookup(process.env, name);
    if (v !== undefined) env[name] = v;
  };
  for (const name of isWin() ? BASELINE_WINDOWS : BASELINE_POSIX) copyIf(name);
  // Git Bash 需要 HOME；Windows 上没有 HOME 时用 USERPROFILE 兜底。
  if (isWin() && env.HOME === undefined) {
    const up = envLookup(process.env, 'USERPROFILE');
    if (typeof up === 'string') env.HOME = up;
  }
  const allow = Array.isArray(cfg.bash?.envAllowlist) ? cfg.bash.envAllowlist : [];
  for (const name of allow) {
    if (typeof name !== 'string' || !name) continue;
    if (isExcludedEnvName(name, apiKeyEnv)) continue;
    const v = envLookup(process.env, name);
    if (v !== undefined) env[name] = v;
  }
  // 动作级非秘密额外环境（仍排除密钥名与 apiKeyEnv）。
  for (const [k, v] of Object.entries(envExtra ?? {})) {
    if (typeof k !== 'string' || v === undefined) continue;
    if (isExcludedEnvName(k, apiKeyEnv)) continue;
    env[k] = String(v);
  }
  // PATH：<install>/bin（存在才放）: <ws>/.rsi/bin : <bash 目录> : (Windows Git 目录/Linux 常用目录) : 继承 PATH
  env.PATH = derivePathEntries(bashPath, ws).join(path.delimiter);
  if (isWin()) env.Path = env.PATH;
  env.LANG = 'C.UTF-8';
  env.LC_ALL = 'C.UTF-8';
  env.PYTHONUTF8 = '1';
  env.PYTHONIOENCODING = 'utf-8';

  const home = rsiHome || cfg.rsiHome || process.env.RSI_HOME || path.join(os.homedir(), '.rsi');
  const root = rsiRoot || INSTALL_ROOT;
  const pid = pidFile || path.join(data, 'tmp', 'pids', `${String(actionId || 'act').replace(/[^A-Za-z0-9._-]/g, '_')}.pid`);
  env.RSI_WORKSPACE = ws;
  env.RSI_WORKSPACE_POSIX = toPosixPath(ws);
  env.RSI_HOME = home;
  env.RSI_MODES = Array.isArray(modes) ? modes.join(',') : String(modes ?? '');
  env.RSI_GLOBAL_HEAD = globalHead ?? '';
  env.RSI_SESSION_ID = sessionId ?? '';
  env.RSI_RUN_ID = runId ?? '';
  env.RSI_ACTION_ID = actionId ?? '';
  env.RSI_AGENT_ID = agentId ?? 'main';
  env.RSI_DATA_DIR = data;
  env.RSI_ROOT = root;
  env.RSI_CMD = command ?? '';
  env.RSI_PIDFILE = isWin() ? String(pid).replace(/\\/g, '/') : String(pid);
  env.RSI_TOOL_RESOLUTION = toolResolutionPath || path.join(data, 'tmp', `tool-resolution-${String(actionId || 'act').replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  return env;
}

/** 环境白名单摘要（只记摘要，不记值）。 */
export function envDigest(env) {
  const keys = Object.keys(env).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));
  const pairs = keys.map((k) => [k, env[k]]);
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex')}`;
}

function readPidFile(pidFile) {
  try {
    const s = fs.readFileSync(pidFile, 'utf8').trim();
    return /^\d+$/.test(s) ? s : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// runAction
// ---------------------------------------------------------------------------

/**
 * 执行一条 bash 动作。
 * @param {object} options {actionId, command, cwd, timeoutMs, envExtra, workspace, bashPath, config, ...}
 * @param {{signal?:AbortSignal, onStarted?:Function}} hooks onStarted({pgid,pid,startedAt}) 在收到 pgid 后调用（写 action.started）
 */
export async function runAction(options = {}, hooks = {}) {
  const {
    bashPath,
    workspace,
    command,
    cwd,
    timeoutMs,
    actionId,
    sessionId,
    runId,
    envExtra,
    env: providedEnv,
    config = {},
    maxStreamBytes = config?.bash?.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES,
    previewHeadBytes = DEFAULT_PREVIEW_HEAD_BYTES,
    previewTailBytes = DEFAULT_PREVIEW_TAIL_BYTES,
    killGraceMs = config?.bash?.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    drainMs = DEFAULT_DRAIN_MS,
  } = options;
  const signal = hooks.signal ?? options.signal;
  const onStarted = hooks.onStarted ?? options.onStarted;
  // M1g 内部故障注入入口：默认真实 fs；测试可传 hooks.fsOps 覆盖单次操作。
  const io = hooks.fsOps ?? fs;

  if (typeof bashPath !== 'string' || !bashPath) throw new Error('runAction: bashPath 必填');
  if (typeof workspace !== 'string' || !workspace) throw new Error('runAction: workspace 必填');
  if (typeof command !== 'string' || command.trim() === '') throw new Error('runAction: command 必须是非空字符串');
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('runAction: timeoutMs 必须是正数');
  }
  if (!Number.isFinite(maxStreamBytes) || maxStreamBytes < 0) throw new Error('runAction: maxStreamBytes 必须是非负数');
  const maxTimeout = config?.bash?.maxTimeoutMs ?? MAX_ACTION_TIMEOUT_MS;
  const requested = timeoutMs === undefined ? config?.bash?.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS : Math.floor(timeoutMs);
  const effectiveTimeoutMs = Math.max(1, Math.min(requested, maxTimeout));

  const ws = path.resolve(workspace);
  const resolvedCwd = resolveActionCwd(ws, cwd);
  const dataDir = path.join(ws, '.rsi');
  const tmpDir = path.join(dataDir, 'tmp');
  const pidsDir = path.join(tmpDir, 'pids');
  const blobsDir = path.join(dataDir, 'blobs');
  const argv = [bashPath, '--noprofile', '--norc', '-c', WRAPPER];
  try {
    fs.mkdirSync(pidsDir, { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });
  } catch (err) {
    // 证据/临时目录都建不出来（EACCES/EROFS）时也要 resolve 一个可收口的观察。
    const empty = safeEmptyBlob(io, ws);
    const now = new Date().toISOString();
    return {
      outcome: 'internal_error',
      exitCode: null,
      signal: null,
      startedAt: now,
      endedAt: now,
      durationMs: 0,
      argv,
      cwd: resolvedCwd,
      stdout: { sha256: empty.sha256, bytes: 0, path: empty.path },
      stderr: { sha256: empty.sha256, bytes: 0, path: empty.path },
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0, binary: false },
      kill: null,
      timedOut: false,
      evidenceWriteFailed: true,
      error: `evidence_write_failed: ${err.message}`,
    };
  }

  if (signal?.aborted) {
    const empty = safeEmptyBlob(io, ws);
    return {
      outcome: 'cancelled',
      exitCode: null,
      signal: null,
      startedAt: null,
      endedAt: null,
      durationMs: 0,
      argv,
      cwd: resolvedCwd,
      stdout: { sha256: empty.sha256, bytes: 0, path: empty.path },
      stderr: { sha256: empty.sha256, bytes: 0, path: empty.path },
      preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0, binary: false },
      kill: null,
      timedOut: false,
      ...(empty.failed ? { evidenceWriteFailed: true, error: `evidence_write_failed: ${empty.error.message}` } : {}),
    };
  }

  const baseName = `${String(actionId || 'act').replace(/[^A-Za-z0-9._-]/g, '_')}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const pidFile = pidFilePath(dataDir, actionId);
  const toolResolutionPath = path.join(tmpDir, `tool-resolution-${String(actionId || 'act').replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
  const env =
    providedEnv ??
    buildActionEnv({
      workspace: ws,
      command,
      sessionId,
      runId,
      actionId,
      pidFile,
      dataDir,
      bashPath,
      config,
      envExtra,
      toolResolutionPath,
    });

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bashPath, argv.slice(1), {
        cwd: resolvedCwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        detached: !isWin(),
      });
    } catch (err) {
      const empty = safeEmptyBlob(io, ws);
      resolve({
        outcome: 'spawn_error',
        exitCode: null,
        signal: null,
        startedAt: null,
        endedAt: null,
        durationMs: 0,
        argv,
        cwd: resolvedCwd,
        stdout: { sha256: empty.sha256, bytes: 0, path: empty.path },
        stderr: { sha256: empty.sha256, bytes: 0, path: empty.path },
        preview: { stdoutHead: '', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0, binary: false },
        kill: null,
        timedOut: false,
        error: `bash 启动失败：${err.message}${empty.failed ? `；evidence_write_failed: ${empty.error.message}` : ''}`,
        ...(empty.failed ? { evidenceWriteFailed: true } : {}),
      });
      return;
    }

    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();
    const stdoutSink = createSink({ kind: 'stdout', tmpDir, baseName, previewHeadBytes, previewTailBytes, io });
    const stderrSink = createSink({ kind: 'stderr', tmpDir, baseName, previewHeadBytes, previewTailBytes, io });

    let exitInfo = null;
    let resolveExit;
    const exitPromise = new Promise((r) => {
      resolveExit = r;
    });
    let stdoutEnded = false;
    let stderrEnded = false;
    let terminating = false;
    let terminatePromise = null;
    let requestedOutcome = null;
    let naturalHandled = false;
    let finalized = false;
    let spawnError = null;
    let killInfo = null;
    let timer = null;
    let ioError = null;
    let evidenceWriteError = null;
    let fd3Buffer = '';
    let startedInfo = null;
    let startedResolved = false;
    let resolveStarted;
    const startedPromise = new Promise((r) => {
      resolveStarted = r;
    });

    const reportStarted = (rawPgid) => {
      if (startedInfo || startedResolved) return;
      if (!/^\d+$/.test(String(rawPgid ?? '')) || Number(rawPgid) <= 1) return;
      startedInfo = { pgid: String(rawPgid), pid: String(rawPgid), startedAt };
      startedResolved = true;
      try {
        if (typeof onStarted === 'function') {
          // Windows 的 MSYS pgid 不是 Windows PID；仅 POSIX 记录 startId 供身份校验。
          const startId = process.platform === 'win32' ? undefined : processStartId(Number(startedInfo.pid));
          onStarted({ pgid: startedInfo.pgid, pid: startedInfo.pid, startedAt, ...(startId ? { startId } : {}) });
        }
      } catch (err) {
        ioError = ioError || err;
      }
      resolveStarted();
    };
    const finishStartedWait = () => {
      if (startedResolved) return;
      startedResolved = true;
      resolveStarted();
    };

    const cleanupFiles = () => {
      for (const p of [pidFile, stdoutSink.partPath, stderrSink.partPath]) {
        try {
          fs.unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    };

    const waitExit = (ms) => {
      if (exitInfo !== null) return Promise.resolve(true);
      return Promise.race([exitPromise.then(() => true), sleep(ms).then(() => false)]);
    };

    const waitStarted = (ms) => Promise.race([startedPromise.then(() => true), sleep(ms).then(() => false)]);

    const drainAndFinalize = async () => {
      await waitStarted(300);
      const deadline = Date.now() + drainMs;
      while (!(stdoutEnded && stderrEnded) && Date.now() < deadline) await sleep(10);
      if (!(stdoutEnded && stderrEnded)) {
        try {
          child.stdout.destroy();
        } catch {
          /* ignore */
        }
        try {
          child.stderr.destroy();
        } catch {
          /* ignore */
        }
      }
      await sleep(0);
      finalize();
    };

    const finalize = () => {
      if (finalized) return;
      finalized = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abortListener);

      let outRes;
      let errRes;
      try {
        outRes = stdoutSink.finalize(blobsDir);
      } catch (err) {
        ioError = ioError || err;
        evidenceWriteError = evidenceWriteError || err;
        const fallback = safeEmptyBlob(io, ws);
        if (fallback.failed) {
          ioError = ioError || fallback.error;
          evidenceWriteError = evidenceWriteError || fallback.error;
        }
        outRes = { sha256: fallback.sha256, bytes: fallback.bytes, path: fallback.path, invalidBytes: 0, preview: { head: '', tail: '' } };
      }
      try {
        errRes = stderrSink.finalize(blobsDir);
      } catch (err) {
        ioError = ioError || err;
        evidenceWriteError = evidenceWriteError || err;
        const fallback = safeEmptyBlob(io, ws);
        if (fallback.failed) {
          ioError = ioError || fallback.error;
          evidenceWriteError = evidenceWriteError || fallback.error;
        }
        errRes = { sha256: fallback.sha256, bytes: fallback.bytes, path: fallback.path, invalidBytes: 0, preview: { head: '', tail: '' } };
      }
      const endedMs = Date.now();
      const durationMs = endedMs - startMs;
      if (stdoutSink.syncError) {
        ioError = ioError || stdoutSink.syncError;
        evidenceWriteError = evidenceWriteError || stdoutSink.syncError;
      }
      if (stderrSink.syncError) {
        ioError = ioError || stderrSink.syncError;
        evidenceWriteError = evidenceWriteError || stderrSink.syncError;
      }
      const outcome = spawnError ? 'spawn_error' : evidenceWriteError ? 'internal_error' : requestedOutcome ?? (ioError ? 'internal_error' : 'completed');
      const invalidUtf8 = (outRes.invalidBytes ?? 0) + (errRes.invalidBytes ?? 0);
      const result = {
        outcome,
        exitCode: exitInfo ? exitInfo.code : null,
        signal: exitInfo ? exitInfo.signal : null,
        startedAt,
        endedAt: new Date(endedMs).toISOString(),
        durationMs,
        argv,
        cwd: resolvedCwd,
        stdout: { sha256: outRes.sha256, bytes: outRes.bytes, path: outRes.path },
        stderr: { sha256: errRes.sha256, bytes: errRes.bytes, path: errRes.path },
        preview: {
          stdoutHead: outRes.preview.head,
          stdoutTail: outRes.preview.tail,
          stderrHead: errRes.preview.head,
          stderrTail: errRes.preview.tail,
          truncated:
            outcome === 'output_limit' ||
            outRes.bytes > previewHeadBytes + previewTailBytes ||
            errRes.bytes > previewHeadBytes + previewTailBytes,
          invalidUtf8,
          binary: invalidUtf8 > 0,
        },
        kill: killInfo
          ? { method: killInfo.method, pgid: killInfo.pgid, termAt: killInfo.termAt, killAt: killInfo.killAt, tookMs: killInfo.tookMs }
          : null,
        timedOut: outcome === 'timeout',
      };
      if (spawnError) result.error = `bash 启动失败：${spawnError.message}`;
      if (evidenceWriteError) {
        result.evidenceWriteFailed = true;
        result.error = `${result.error ? `${result.error}；` : ''}evidence_write_failed: ${evidenceWriteError.message}`;
      } else if (ioError) result.error = `${result.error ? `${result.error}；` : ''}${ioError.message}`;
      cleanupFiles();
      resolve(result);
    };

    const terminate = (outcome) => {
      if (finalized || terminatePromise) return terminatePromise ?? Promise.resolve();
      terminating = true;
      requestedOutcome = outcome;
      terminatePromise = (async () => {
        await waitStarted(500);
        let pgid = startedInfo?.pgid ?? readPidFile(pidFile);
        if (pgid && !pgidValid(pgid)) pgid = null;
        if (pgid) {
          try {
            killInfo = await killGroup(bashPath, pgid, killGraceMs);
          } catch {
            killInfo = null;
          }
          if (exitInfo === null) await waitExit(2000);
          if (exitInfo === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
            await waitExit(1000);
          }
        } else {
          // 极早窗口没有 pgid：只能直接终止子进程（kill 记录保持 null）。
          if (!isWin() && Number.isInteger(child.pid) && child.pid > 0) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              /* ignore */
            }
          }
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          await waitExit(2000);
        }
      })()
        .catch(() => {})
        .then(() => drainAndFinalize());
      return terminatePromise;
    };

    const cleanupAfterNaturalExit = async () => {
      await waitStarted(300);
      let pgid = startedInfo?.pgid ?? readPidFile(pidFile);
      if (pgid && !pgidValid(pgid)) pgid = null;
      if (!pgid) return;
      if (!groupAlive(bashPath, pgid)) return;
      try {
        killInfo = await killGroup(bashPath, pgid, killGraceMs);
      } catch {
        killInfo = null;
      }
    };

    const abortListener = () => {
      if (exitInfo === null && !finalized) void terminate('cancelled');
    };

    const onData = (sink) => (chunk) => {
      if (finalized) return;
      const remaining = maxStreamBytes - sink.bytes;
      const take = Math.max(0, Math.min(chunk.length, remaining));
      try {
        if (take > 0) sink.write(take === chunk.length ? chunk : chunk.subarray(0, take));
      } catch (err) {
        ioError = err;
        evidenceWriteError = evidenceWriteError || err;
        if (!terminating && exitInfo === null) void terminate('internal_error');
        return;
      }
      if (take < chunk.length) {
        if (!terminating && exitInfo === null) void terminate('output_limit');
      }
    };

    child.stdout.on('data', onData(stdoutSink));
    child.stderr.on('data', onData(stderrSink));
    child.stdout.on('end', () => {
      stdoutEnded = true;
      try {
        stdoutSink.end();
      } catch {
        /* ignore */
      }
    });
    child.stderr.on('end', () => {
      stderrEnded = true;
      try {
        stderrSink.end();
      } catch {
        /* ignore */
      }
    });

    // fd3：包装脚本写 $$ 的专用管道（优先于 pidfile）。
    const fd3 = child.stdio[3];
    if (fd3) {
      fd3.setEncoding('utf8');
      fd3.on('data', (chunk) => {
        if (startedInfo) return;
        fd3Buffer += chunk;
        const m = /(\d+)\s*\n/.exec(fd3Buffer);
        if (m) {
          reportStarted(m[1]);
          try {
            fd3.destroy();
          } catch {
            /* ignore */
          }
        }
      });
      fd3.on('error', () => {});
    }
    // pidfile 兜底轮询（启动早期）。
    const pidPoll = setInterval(() => {
      if (startedInfo || startedResolved || finalized) {
        clearInterval(pidPoll);
        return;
      }
      const p = readPidFile(pidFile);
      if (p) {
        reportStarted(p);
        clearInterval(pidPoll);
      }
    }, 15);
    if (typeof pidPoll.unref === 'function') pidPoll.unref();

    child.on('error', (err) => {
      if (child.pid !== undefined || spawnError || finalized) return;
      spawnError = err;
      clearInterval(pidPoll);
      finishStartedWait();
      setTimeout(() => {
        if (!finalized) void drainAndFinalize();
      }, 20);
    });

    child.on('exit', (code, sig) => {
      exitInfo = { code: code ?? null, signal: sig ?? null };
      resolveExit();
      if (!startedInfo && !startedResolved) {
        const p = readPidFile(pidFile);
        if (p) reportStarted(p);
      }
      if (terminating || finalized || naturalHandled) {
        finishStartedWait();
        return;
      }
      naturalHandled = true;
      cleanupAfterNaturalExit()
        .catch(() => {})
        .then(() => {
          clearInterval(pidPoll);
          finishStartedWait();
          return drainAndFinalize();
        });
    });

    if (signal) signal.addEventListener('abort', abortListener, { once: true });
    if (signal?.aborted) {
      if (exitInfo === null && !finalized) void terminate('cancelled');
    }

    timer = setTimeout(() => {
      if (exitInfo === null && !finalized) void terminate('timeout');
    }, effectiveTimeoutMs);
  });
}
