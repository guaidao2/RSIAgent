// 预期观测校验与判定（M0 评估器 rsi-eval/0.1）。
// 只根据 harness 观测（outcome / exitCode / 完整 stdout、stderr / 工作区文件）判定，
// 不调用模型，不采信 agent 的自述。契约：docs/architecture-v1.md §4.1、§6.1。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const EVALUATOR = 'rsi-eval/0.1';
export const DEFAULT_SCAN_LIMIT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_REGEX_TIMEOUT_MS = 1500;

export const ASSERTION_TYPES = Object.freeze([
  'exit_eq',
  'stdout_contains',
  'stdout_regex',
  'stderr_contains',
  'file_exists',
  'file_contains',
]);

const TOP_LEVEL_FIELDS = new Set(['statement', 'assertions', 'confidence']);
const ASSERTION_FIELDS = Object.freeze({
  exit_eq: { required: ['value'], optional: [] },
  stdout_contains: { required: ['value'], optional: [] },
  stdout_regex: { required: ['pattern'], optional: [] },
  stderr_contains: { required: ['value'], optional: [] },
  file_exists: { required: ['path'], optional: [] },
  file_contains: { required: ['path', 'value'], optional: [] },
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isEmptyString(v) {
  return typeof v !== 'string' || v.trim() === '';
}

function checkAssertionPath(p) {
  if (isEmptyString(p)) return 'path 必须是非空字符串';
  if (path.isAbsolute(p)) return 'path 必须是相对工作区根的路径，不能是绝对路径';
  if (/^[a-zA-Z]:/.test(p)) return 'path 不能带盘符';
  const normalized = p.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) return 'path 不能包含 ..（不允许离开工作区）';
  return null;
}

export function validateExpect(expect) {
  const errors = [];
  if (!isPlainObject(expect)) return { ok: false, errors: ['expect 必须是对象'] };
  for (const k of Object.keys(expect)) {
    if (!TOP_LEVEL_FIELDS.has(k)) errors.push(`expect 包含未知字段：${k}`);
  }
  if (isEmptyString(expect.statement)) errors.push('expect.statement 必须是非空字符串');
  if (expect.confidence !== undefined) {
    if (typeof expect.confidence !== 'number' || !Number.isFinite(expect.confidence) || expect.confidence < 0 || expect.confidence > 1) {
      errors.push('expect.confidence 必须是 0..1 的数字');
    }
  }
  if (expect.assertions !== undefined) {
    if (!Array.isArray(expect.assertions)) {
      errors.push('expect.assertions 必须是数组');
    } else {
      expect.assertions.forEach((a, i) => {
        const where = `assertions[${i}]`;
        if (!isPlainObject(a)) {
          errors.push(`${where} 必须是对象`);
          return;
        }
        if (typeof a.type !== 'string' || !Object.hasOwn(ASSERTION_FIELDS, a.type)) {
          errors.push(`${where}.type 未知：${JSON.stringify(a.type)}（允许：${ASSERTION_TYPES.join(', ')}）`);
          return;
        }
        const spec = ASSERTION_FIELDS[a.type];
        const allowed = new Set(['type', ...spec.required, ...spec.optional]);
        for (const k of Object.keys(a)) {
          if (!allowed.has(k)) errors.push(`${where}（${a.type}）包含未知字段：${k}`);
        }
        for (const req of spec.required) {
          if (a[req] === undefined) errors.push(`${where}（${a.type}）缺少字段：${req}`);
        }
        switch (a.type) {
          case 'exit_eq':
            if (a.value !== undefined && (typeof a.value !== 'number' || !Number.isInteger(a.value))) {
              errors.push(`${where}（exit_eq）的 value 必须是整数`);
            }
            break;
          case 'stdout_contains':
          case 'stderr_contains':
            if (a.value !== undefined && typeof a.value !== 'string') errors.push(`${where}（${a.type}）的 value 必须是字符串`);
            break;
          case 'stdout_regex':
            if (a.pattern !== undefined) {
              if (typeof a.pattern !== 'string' || a.pattern.length === 0) {
                errors.push(`${where}（stdout_regex）的 pattern 必须是非空字符串`);
              } else if (a.pattern.length > 2000) {
                errors.push(`${where}（stdout_regex）的 pattern 过长（上限 2000 字符）`);
              }
            }
            break;
          case 'file_exists':
            if (a.path !== undefined) {
              const perr = checkAssertionPath(a.path);
              if (perr) errors.push(`${where}（file_exists）${perr}`);
            }
            break;
          case 'file_contains':
            if (a.path !== undefined) {
              const perr = checkAssertionPath(a.path);
              if (perr) errors.push(`${where}（file_contains）${perr}`);
            }
            if (a.value !== undefined && typeof a.value !== 'string') {
              errors.push(`${where}（file_contains）的 value 必须是字符串`);
            }
            break;
          default:
            break;
        }
      });
    }
  }
  return { ok: errors.length === 0, errors };
}

function resolveInsideWorkspace(workspace, p) {
  const ws = path.resolve(workspace);
  const resolved = path.resolve(ws, p);
  const rel = path.relative(ws, resolved);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`文件断言越界：路径必须落在工作区内（${JSON.stringify(p)}）`);
  }
  try {
    const realWs = fs.realpathSync(ws);
    const realTarget = fs.realpathSync(resolved);
    const relReal = path.relative(realWs, realTarget);
    if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
      throw new Error(`文件断言越界：符号链接解析后落在工作区外（${JSON.stringify(p)}）`);
    }
  } catch (err) {
    if (!(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'))) throw err;
  }
  return resolved;
}

/** 读取文件至多 maxBytes 字节；返回 {content, truncated, exists, isFile}。 */
function readFileLimited(filePath, maxBytes) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { exists: false, isFile: false, content: null, truncated: false };
    throw err;
  }
  if (!st.isFile()) return { exists: true, isFile: false, content: null, truncated: false };
  const size = st.size;
  const want = Math.min(size, maxBytes);
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(filePath, 'r');
  try {
    let off = 0;
    while (off < want) {
      const n = fs.readSync(fd, buf, off, want - off, off);
      if (n <= 0) break;
      off += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    exists: true,
    isFile: true,
    content: safeUtf8Prefix(buf, 0, want),
    truncated: size > maxBytes,
    bytes: size,
  };
}

/** 把 Buffer 前缀按 UTF-8 安全边界解码（去掉末尾不完整序列，不计为 U+FFFD）。 */
function safeUtf8Prefix(buf, start, end) {
  if (end <= start) return '';
  // 找到末尾连续续字节之前的位置，再检查它前面的首字节是否构成完整序列。
  let e = end;
  while (e > start && (buf[e - 1] & 0xc0) === 0x80) e -= 1;
  const p = e - 1;
  let boundary = end;
  if (p < start) {
    boundary = start; // 全是续字节（非法），全部丢掉
  } else {
    const b = buf[p];
    let need = 1;
    if (b >= 0xc2 && b <= 0xdf) need = 2;
    else if (b >= 0xe0 && b <= 0xef) need = 3;
    else if (b >= 0xf0 && b <= 0xf4) need = 4;
    else if (b >= 0x80) need = 0; // 非法首字节
    if (need === 0) boundary = p;
    else if (p + need > end) boundary = p;
  }
  return buf.subarray(start, boundary).toString('utf8');
}

/**
 * 在受控子进程里跑正则，超时/回溯过长直接杀掉，避免卡死内核（§6.1、评审 M3）。
 */
function regexTestIsolated(pattern, text, timeoutMs) {
  const script =
    "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>{s+=d});process.stdin.on('end',()=>{" +
    "try{const o=JSON.parse(s);const re=new RegExp(o.pattern);process.stdout.write(JSON.stringify({ok:re.test(o.text)}));}" +
    "catch(e){process.stdout.write(JSON.stringify({error:String(e&&e.message||e)}));}});";
  const input = JSON.stringify({ pattern, text });
  const r = spawnSync(process.execPath, ['-e', script], {
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (r.error) {
    const timedOut = r.error.code === 'ETIMEDOUT' || r.signal;
    return { error: timedOut ? `正则求值超时（${timeoutMs}ms，可能存在灾难性回溯）` : `正则求值进程失败：${r.error.message}` };
  }
  if (r.status !== 0) return { error: `正则求值进程异常退出（status=${r.status}）` };
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    return { error: '正则求值进程返回了无法解析的结果' };
  }
  if (out.error) return { error: `正则编译/求值失败：${out.error}` };
  return { ok: Boolean(out.ok) };
}

/**
 * 判定一次动作的预期观测。
 * @param {object} expect 已通过 validateExpect 的预期
 * @param {object} obs runAction 的观测
 * @param {{readBlobText:Function, workspace:string, scanLimitBytes?:number, regexTimeoutMs?:number}} ctx
 */
export function evaluate(expect, obs, ctx = {}) {
  const { readBlobText, workspace } = ctx;
  const scanLimitBytes = Number.isFinite(ctx.scanLimitBytes) && ctx.scanLimitBytes > 0 ? Math.floor(ctx.scanLimitBytes) : DEFAULT_SCAN_LIMIT_BYTES;
  const regexTimeoutMs = Number.isFinite(ctx.regexTimeoutMs) && ctx.regexTimeoutMs > 0 ? Math.floor(ctx.regexTimeoutMs) : DEFAULT_REGEX_TIMEOUT_MS;
  const validation = validateExpect(expect);
  if (!validation.ok) {
    return { verdict: 'unjudged', matched: [], unmatched: [], reason: `expect 不合法：${validation.errors.join('；')}` };
  }
  if (!isPlainObject(obs)) return { verdict: 'unjudged', matched: [], unmatched: [], reason: '缺少动作观测' };
  const assertions = expect.assertions ?? [];
  if (assertions.length === 0) {
    return { verdict: 'unjudged', matched: [], unmatched: [], reason: '没有机器可判定的断言（只有 statement）' };
  }
  if (obs.outcome !== 'completed') {
    return { verdict: 'unjudged', matched: [], unmatched: [], reason: `动作未正常完成：outcome=${obs.outcome}` };
  }

  const stdoutSha = obs.stdout?.sha256;
  const stderrSha = obs.stderr?.sha256;
  const stdoutTruncated = typeof obs.stdout?.bytes === 'number' && obs.stdout.bytes > scanLimitBytes;
  const stderrTruncated = typeof obs.stderr?.bytes === 'number' && obs.stderr.bytes > scanLimitBytes;
  let stdoutText = null;
  let stderrText = null;
  const getStream = (which) => {
    if (which === 'stdout') {
      if (stdoutText === null) {
        if (typeof readBlobText !== 'function') throw new Error('缺少 readBlobText，无法读取 stdout blob');
        if (typeof stdoutSha !== 'string') throw new Error('观测缺少 stdout.sha256');
        const raw = String(readBlobText(stdoutSha, scanLimitBytes));
        stdoutText = stdoutTruncated ? safeUtf8Prefix(Buffer.from(raw, 'utf8'), 0, Math.min(Buffer.byteLength(raw, 'utf8'), scanLimitBytes)) : raw;
      }
      return stdoutText;
    }
    if (stderrText === null) {
      if (typeof readBlobText !== 'function') throw new Error('缺少 readBlobText，无法读取 stderr blob');
      if (typeof stderrSha !== 'string') throw new Error('观测缺少 stderr.sha256');
      const raw = String(readBlobText(stderrSha, scanLimitBytes));
      stderrText = stderrTruncated ? safeUtf8Prefix(Buffer.from(raw, 'utf8'), 0, Math.min(Buffer.byteLength(raw, 'utf8'), scanLimitBytes)) : raw;
    }
    return stderrText;
  };

  const matched = [];
  const unmatched = [];
  let hadFalse = false;
  let hadError = false;
  let firstErrorReason = null;
  const noteError = (reason) => {
    hadError = true;
    if (!firstErrorReason) firstErrorReason = reason;
  };

  for (const assertion of assertions) {
    const { type, ...params } = assertion;
    const baseEntry = { type, ...params };
    try {
      switch (type) {
        case 'exit_eq': {
          const ok = obs.exitCode === assertion.value;
          if (ok) matched.push({ ...baseEntry, ok: true });
          else {
            hadFalse = true;
            unmatched.push({ ...baseEntry, ok: false });
          }
          break;
        }
        case 'stdout_contains': {
          const ok = getStream('stdout').includes(assertion.value);
          if (ok) matched.push({ ...baseEntry, ok: true });
          else if (stdoutTruncated) {
            noteError(`stdout 超过扫描上限 ${scanLimitBytes} 字节且前缀未命中`);
            unmatched.push({ ...baseEntry, ok: false, error: `扫描上限未命中（stdout > ${scanLimitBytes} 字节）` });
          } else {
            hadFalse = true;
            unmatched.push({ ...baseEntry, ok: false });
          }
          break;
        }
        case 'stderr_contains': {
          const ok = getStream('stderr').includes(assertion.value);
          if (ok) matched.push({ ...baseEntry, ok: true });
          else if (stderrTruncated) {
            noteError(`stderr 超过扫描上限 ${scanLimitBytes} 字节且前缀未命中`);
            unmatched.push({ ...baseEntry, ok: false, error: `扫描上限未命中（stderr > ${scanLimitBytes} 字节）` });
          } else {
            hadFalse = true;
            unmatched.push({ ...baseEntry, ok: false });
          }
          break;
        }
        case 'stdout_regex': {
          const text = getStream('stdout');
          const res = regexTestIsolated(assertion.pattern, text, regexTimeoutMs);
          if (res.error) {
            noteError(res.error);
            unmatched.push({ ...baseEntry, ok: false, error: res.error });
          } else if (res.ok) {
            matched.push({ ...baseEntry, ok: true });
          } else if (stdoutTruncated) {
            noteError(`stdout 超过扫描上限 ${scanLimitBytes} 字节且前缀无匹配`);
            unmatched.push({ ...baseEntry, ok: false, error: `扫描上限未命中（stdout > ${scanLimitBytes} 字节）` });
          } else {
            hadFalse = true;
            unmatched.push({ ...baseEntry, ok: false });
          }
          break;
        }
        case 'file_exists': {
          if (isEmptyString(workspace)) throw new Error('缺少 workspace');
          const filePath = resolveInsideWorkspace(workspace, assertion.path);
          let isFile = false;
          try {
            isFile = fs.statSync(filePath).isFile();
          } catch (err) {
            if (!(err && (err.code === 'ENOENT' || err.code === 'ENOTDIR'))) throw err;
          }
          if (isFile) matched.push({ ...baseEntry, ok: true });
          else {
            hadFalse = true;
            unmatched.push({ ...baseEntry, ok: false });
          }
          break;
        }
        case 'file_contains': {
          if (isEmptyString(workspace)) throw new Error('缺少 workspace');
          const filePath = resolveInsideWorkspace(workspace, assertion.path);
          const file = readFileLimited(filePath, scanLimitBytes);
          const ok = file.isFile && file.content !== null && file.content.includes(assertion.value);
          if (ok) matched.push({ ...baseEntry, ok: true });
          else if (file.isFile && file.truncated) {
            noteError(`文件超过扫描上限 ${scanLimitBytes} 字节且前缀未命中：${assertion.path}`);
            unmatched.push({ ...baseEntry, ok: false, error: `扫描上限未命中（文件 > ${scanLimitBytes} 字节）` });
          } else {
            hadFalse = true;
            unmatched.push({ ...baseEntry, ok: false });
          }
          break;
        }
        default: {
          noteError(`未知断言类型：${type}`);
          unmatched.push({ ...baseEntry, ok: false, error: '未知断言类型' });
          break;
        }
      }
    } catch (err) {
      noteError(`断言求值异常（${type}）：${err.message}`);
      unmatched.push({ ...baseEntry, ok: false, error: err.message });
    }
  }
  if (hadFalse) return { verdict: 'violated', matched, unmatched };
  if (hadError) return { verdict: 'unjudged', matched, unmatched, reason: firstErrorReason };
  return { verdict: 'met', matched, unmatched: [] };
}
