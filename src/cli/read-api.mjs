// RSIAgent 公共只读信息 API（类似 procfs/syscall 的用户态读取面）。
//
// 面向所有 UI 插件（内置 TUI 与第三方/外部 UI 一视同仁，没有内置特权）：
//   - `rsi tui` 启动器通过环境变量 RSI_READ_API 注入本模块的绝对路径（RSI_READ_API_VERSION='1'）；
//   - 插件在自己进程内 `await import(pathToFileURL(process.env.RSI_READ_API).href)` 后调用下列函数；
//   - 不需要 spawn `rsi status/events/config` 子进程，也不依赖宿主每轮喂数据。
// 稳定入口：<安装根>/src/cli/read-api.mjs（未注入环境变量时，插件可用 RSI_CLI 的 dirname 推导同一路径）。
//
// 本模块只暴露只读投影，不暴露账本写入、不取写锁、不创建 .rsi、不提供配置写入或密钥：
//   readStatus(opts)      → 与 `rsi status --json` 同语义的只读状态投影（rsi.status/1）
//   readEvents(opts)      → 与 `rsi events --json` 同语义的只读事件投影（rsi.events/1）
//   readConfigShow(opts)  → 与 `rsi config show --json` 同语义的脱敏配置投影（rsi.config/1，apiKey 仅 ***）
//   readSnapshot(opts)    → 一次读取 status/events/config 的组合便利函数（首帧与增量刷新均可）
// 写入类操作（human 命令、配置写入）不属于本 API：仍由 UI 走既有文件队列 / CLI 确认路径。
import path from 'node:path';
import { buildStatusPayload } from './readonly-status.mjs';
import { buildEventsPayload, normalizeAfterSeq, normalizePositiveInt } from './readonly-events.mjs';
import { buildConfigShowProjection } from './readonly-config.mjs';

export const READ_API_VERSION = '1';
export const READ_API_SCHEMA = 'rsi.read-api/1';

/** 只读状态投影：返回与 `rsi status --json` 相同结构的载荷（损坏账本时 ledger.errors 如实呈现）。 */
export async function readStatus(opts = {}) {
  const { env = process.env, cwd = process.cwd(), installRoot = undefined, onWarning = null, detail: _detail, ...rest } = opts;
  void _detail;
  return await buildStatusPayload({ ...rest, env, cwd, installRoot, onWarning });
}

/**
 * 只读事件投影：返回与 `rsi events --json` 相同结构的载荷（损坏账本时带 error 字段、events 为空）。
 * options 与 CLI 同口径校验：afterSeq 非负整数；limit 正整数且 <=2000（默认 500）；tail 正整数（无上限）；
 * types 为逗号分隔字符串/字符串数组/Set（空集合表示过滤后无事件，与 CLI --types '' 一致）；run/session 为字符串。
 * 非法参数抛 RangeError（code=READ_API_INVALID_ARGUMENT）。
 */
export function readEvents(opts = {}) {
  const { env: _env, cwd = process.cwd(), ...rest } = opts;
  void _env;
  return buildEventsPayload({ ...rest, workspace: rest.workspace ?? cwd }).payload;
}

/** 只读配置投影（脱敏）：返回与 `rsi config show --json` 相同结构的载荷；任何 apiKey 只以 *** 出现。 */
export async function readConfigShow(opts = {}) {
  const { env = process.env, cwd = process.cwd(), installRoot = null, ...rest } = opts;
  return await buildConfigShowProjection({ env, cwd, installRoot, ...rest });
}

/**
 * 组合只读读取：status + events + config（并行/容错语义与旧 TUI 的 spawn 版本一致）。
 * - 首帧：afterSeq=null → events 取最后 eventWindow 条（--tail eventWindow，eventWindow 必须为正整数）。
 * - 增量：afterSeq=N（N 为非负整数）→ events 取 seq>N（--after-seq N --limit 2000；不提供 tail/types 过滤器）。
 * - 损坏账本：status 仍需可渲染（含 ledger.errors），events 为空；status 读取彻底失败时返回 { error }。
 * - 参数非法（afterSeq 负数/小数、eventWindow<=0 等）抛 RangeError（code=READ_API_INVALID_ARGUMENT），不静默退化。
 */
export async function readSnapshot({
  workspace,
  sessionId = null,
  eventWindow = 500,
  afterSeq = null,
  env = process.env,
  cwd = process.cwd(),
  rsiHome = undefined,
  configPath = undefined,
  installRoot = undefined,
  onWarning = null,
} = {}) {
  // 与 CLI 同口径的参数校验先于任何读取；非法参数必须显式失败，不能静默返回全部事件。
  const after = normalizeAfterSeq(afterSeq);
  const window = normalizePositiveInt(eventWindow, 'eventWindow', { fallback: 500 });
  const ws = path.resolve(workspace ?? cwd);
  let status = null;
  let statusError = null;
  try {
    status = await buildStatusPayload({ workspace: ws, session: sessionId, boot: false, rsiHome, configPath, env, cwd, installRoot, onWarning });
  } catch (err) {
    statusError = String(err?.message ?? err);
  }
  let events = [];
  let eventsMore = false;
  let nextAfterSeq = after ?? 0;
  try {
    const useDelta = after !== null;
    const ev = buildEventsPayload(useDelta ? { workspace: ws, afterSeq: after, limit: 2000 } : { workspace: ws, tail: window });
    events = Array.isArray(ev.payload?.events) ? ev.payload.events : [];
    eventsMore = Boolean(ev.payload?.more);
    nextAfterSeq = ev.payload?.nextAfterSeq ?? nextAfterSeq;
  } catch {
    events = [];
  }
  let config = null;
  try {
    config = await buildConfigShowProjection({ env, rsiHome, configPath, cwd, installRoot });
  } catch {
    config = null;
  }
  const out = {
    schema: 'rsi.tui-data/1',
    status,
    events,
    eventsMore,
    nextAfterSeq,
    config,
    statusExit: status ? (Array.isArray(status.ledger?.errors) && status.ledger.errors.length > 0 ? 1 : 0) : 1,
  };
  if (!status) out.error = `status 读取失败：${String(statusError ?? '无输出').trim().slice(0, 300)}`;
  return out;
}

// 仅暴露只读函数与元信息；刻意不导出任何内核模块/句柄/写路径。
export const READ_API_FUNCTIONS = Object.freeze(['readStatus', 'readEvents', 'readConfigShow', 'readSnapshot']);
