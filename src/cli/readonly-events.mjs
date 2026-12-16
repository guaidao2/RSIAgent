// 只读投影：`rsi events --json` 的载荷构建。
// 仅做只读：inspectLedger 只读扫描、不取写锁、不修尾、不创建 .rsi；CLI 与 UI 插件共用同一份实现。
// 公共 API 的参数口径与 CLI 对齐：afterSeq 非负整数、limit 1..2000（默认 500）、tail 正整数（--tail 无上限）、
// types 为逗号分隔字符串/字符串数组/Set。非法参数（tail:0、负数、小数、非数字等）抛 RangeError，
// code = 'READ_API_INVALID_ARGUMENT'，绝不静默退化成“返回全部事件”。
import path from 'node:path';
import { inspectLedger } from '../kernel/ledger.mjs';

/** 公共只读 API 的参数错误（RangeError；code 稳定为 READ_API_INVALID_ARGUMENT）。 */
export function readApiInvalidArgument(message) {
  const err = new RangeError(message);
  err.code = 'READ_API_INVALID_ARGUMENT';
  return err;
}

function toIntegerValue(raw, name) {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  throw readApiInvalidArgument(`${name} 需要整数，收到 ${JSON.stringify(raw)}`);
}

/** afterSeq：null/undefined 表示不按序号过滤；否则必须是非负安全整数（或纯数字字符串）。 */
export function normalizeAfterSeq(raw, name = 'afterSeq') {
  if (raw === null || raw === undefined) return null;
  const n = toIntegerValue(raw, name);
  if (!Number.isSafeInteger(n) || n < 0) throw readApiInvalidArgument(`${name} 需要非负整数，收到 ${JSON.stringify(raw)}`);
  return n;
}

/** 正整数参数（tail / eventWindow / limit）；null/undefined 返回 fallback。 */
export function normalizePositiveInt(raw, name, { max = null, fallback = null } = {}) {
  if (raw === null || raw === undefined) return fallback;
  const n = toIntegerValue(raw, name);
  if (!Number.isSafeInteger(n) || n <= 0) throw readApiInvalidArgument(`${name} 需要正整数，收到 ${JSON.stringify(raw)}`);
  if (max !== null && n > max) throw readApiInvalidArgument(`${name} 上限为 ${max}（收到 ${n}）`);
  return n;
}

/** types：null/undefined → 不过滤；否则为逗号分隔字符串（CLI 口径）、字符串数组或 Set；空集合保持为空集（过滤后无事件，与 CLI --types '' 一致）。 */
export function normalizeTypes(raw, name = 'types') {
  if (raw === null || raw === undefined) return null;
  let list;
  if (typeof raw === 'string') list = raw.split(',');
  else if (Array.isArray(raw)) list = raw;
  else if (raw instanceof Set) list = [...raw];
  else throw readApiInvalidArgument(`${name} 需要逗号分隔字符串、字符串数组或 Set<string>，收到 ${JSON.stringify(raw)}`);
  const out = [];
  for (const t of list) {
    if (typeof t !== 'string') throw readApiInvalidArgument(`${name} 只能包含字符串，收到 ${JSON.stringify(t)}`);
    const s = t.trim();
    if (s) out.push(s);
  }
  return new Set(out);
}

function normalizeFilterString(raw, name) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw readApiInvalidArgument(`${name} 需要字符串，收到 ${JSON.stringify(raw)}`);
  return raw;
}

/**
 * 构建 `rsi events --json` 的载荷。
 * @param {object} opts
 * @param {string} [opts.workspace] 工作区（缺省 cwd）
 * @param {number|string|null} [opts.afterSeq] 仅返回 seq 严格大于该值的非负整数
 * @param {number|string} [opts.limit] 未指定 tail 时的条数上限（默认 500；正整数，上限 2000）
 * @param {number|string|null} [opts.tail] 只取最后 N 条（按 seq 升序；正整数，无上限）
 * @param {Set<string>|string[]|string|null} [opts.types] 事件类型过滤
 * @param {string|null} [opts.run] runId 过滤
 * @param {string|null} [opts.session] sessionId 过滤
 * @param {string} [opts.cwd]
 * @returns {{ payload: object, exitCode: number }}
 */
export function buildEventsPayload({ workspace, afterSeq = null, limit = 500, tail = null, types = null, run = null, session = null, cwd = process.cwd() } = {}) {
  // 参数先校验（与 `rsi events` 的 parseNonNegInt/parsePositiveInt/上限 2000 同口径），再读账本。
  const after = normalizeAfterSeq(afterSeq);
  const lim = normalizePositiveInt(limit, 'limit', { max: 2000, fallback: 500 });
  const tailN = normalizePositiveInt(tail, 'tail', { fallback: null });
  const typeSet = normalizeTypes(types);
  const runId = normalizeFilterString(run, 'run');
  const sessionId = normalizeFilterString(session, 'session');

  const ws = path.resolve(workspace ?? cwd);
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  const baseJson = {
    schema: 'rsi.events/1',
    workspace: ws,
    exists: info.exists,
    ledgerId: info.ledgerId,
    afterSeq: after ?? 0,
    events: [],
    nextAfterSeq: after ?? 0,
    more: false,
    partialTail: info.droppedBytes > 0,
    head: info.head ? { seq: info.head.seq, hash: info.head.hash } : null,
  };
  if (info.errors.length > 0) {
    return { payload: { ...baseJson, error: info.errors[0] }, exitCode: 1 };
  }
  if (!info.exists) return { payload: baseJson, exitCode: 0 };
  let events = info.events;
  if (after !== null) events = events.filter((e) => e.seq > after);
  if (typeSet) events = events.filter((e) => typeSet.has(e.type));
  if (runId !== null && runId !== '') events = events.filter((e) => e.runId === runId);
  if (sessionId !== null && sessionId !== '') events = events.filter((e) => e.sessionId === sessionId);
  let more = false;
  if (tailN !== null) {
    more = events.length > tailN;
    events = events.slice(-tailN);
  } else if (events.length > lim) {
    more = true;
    events = events.slice(0, lim);
  }
  events = [...events].sort((a, b) => a.seq - b.seq);
  const out = { ...baseJson, events, nextAfterSeq: events.length > 0 ? events[events.length - 1].seq : after ?? 0, more };
  return { payload: out, exitCode: 0 };
}
