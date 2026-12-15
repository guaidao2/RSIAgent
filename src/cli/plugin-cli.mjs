// rsi plugin（M1e）：只读发现/校验 + 人类控制（锁空闲经受信控制事务；锁忙写 human 队列）。
// 契约：docs/m1e-contract.md §3、§6.2。动作内（RSI_ACTION_ID 非空）控制命令退出 2。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { inspectLedger } from '../kernel/ledger.mjs';
import {
  discoverUiPlugins,
  projectUiPlugins,
  resolveActiveUi,
  readUiQuarantineMarkers,
  verifyUiVersionDir,
  uiPluginsDir,
  BUILTIN_UI_NAME,
  BUILTIN_UI_VERSION,
} from '../kernel/plugins.mjs';
import { runControlTransaction, kernelLockActive } from '../kernel/control-transaction.mjs';
import { submitHumanCommand, listPendingHuman, submitRequest } from '../kernel/requests.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');

export class PluginCliUsageError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = 'PluginCliUsageError';
    this.exitCode = code;
  }
}

function parseArgs(args, { value = [], bool = [] } = {}) {
  const valueSet = new Set(value);
  const boolSet = new Set(bool);
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    let a = args[i];
    let inline;
    if (a.startsWith('--') && a.includes('=')) {
      const idx = a.indexOf('=');
      inline = a.slice(idx + 1);
      a = a.slice(0, idx);
    }
    if (a === '--help' || a === '-h') {
      out.help = true;
      continue;
    }
    if (boolSet.has(a)) {
      if (inline !== undefined && inline !== 'true' && inline !== 'false') throw new PluginCliUsageError(`选项 ${a} 不接受参数`);
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = inline === undefined ? true : inline === 'true';
      continue;
    }
    if (valueSet.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        if (i + 1 >= args.length) throw new PluginCliUsageError(`选项 ${a} 缺少参数`);
        v = args[i + 1];
        i += 1;
      }
      out[a.slice(2).replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') throw new PluginCliUsageError(`未知选项：${a}`);
    out._.push(a);
  }
  return out;
}

function homeOf(flags, env = process.env) {
  return path.resolve(flags.rsiHome ?? env.RSI_HOME ?? path.join(os.homedir(), '.rsi'));
}

function inAction() {
  return typeof process.env.RSI_ACTION_ID === 'string' && process.env.RSI_ACTION_ID.length > 0;
}

function pluginUsage() {
  return `用法:
  rsi plugin publish <name> <version>                                    从 .rsi/staging/plugins/ui/<name>/<version> 提交 plugin.publish 请求
  rsi plugin list [--json] [--workspace <dir>] [--rsi-home <dir>]        只读扫描三层 UI 插件（不写事件、不创建 .rsi）
  rsi plugin show <name> [--version <v>] [--json]                        只读查看版本/active/回退链/quarantine
  rsi plugin validate <versionDir> [--json]                              只读校验一个 UI 版本目录的 manifest/integrity
  rsi plugin enable <name> [--version <v>] [--reason <t>]                启用 trial/stable 版本（终端人类命令）
  rsi plugin disable <name> [--version <v>] [--reason <t>]               禁用版本
  rsi plugin rollback <name> [--to <v>] [--reason <t>]                   回滚到曾为 stable 的版本（默认 previousStable→builtin）
  rsi plugin retire <name> [--version <v>] [--reason <t>]                退休版本
  rsi plugin pending [--json] [--workspace <dir>]                        只读列出待消费人类命令（含插件控制）
控制命令：锁空闲 -> 受信控制事务（持工作区锁落账 plugin.* + human.command）；锁被占用 -> 写 .rsi/human 队列。
动作内（RSI_ACTION_ID 非空）控制命令退出 2。状态只读不写盘。
`;
}

async function readState(ws, rsiHome, env) {
  const info = inspectLedger({ dir: path.join(ws, '.rsi') });
  const events = info.errors.length > 0 ? [] : info.events;
  const proj = projectUiPlugins({ workspace: ws, rsiHome, installRoot: INSTALL_ROOT, events, env });
  return { info, events, proj };
}

async function cmdList(flags, ws, rsiHome, env) {
  const { info, proj } = await readState(ws, rsiHome, env);
  const out = { schema: 'rsi.plugins/1', workspace: ws, active: proj.ui.active, versions: proj.list, quarantined: proj.ui.quarantined, registry: proj.ui.registry };
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`UI 插件（active: ${proj.ui.active ? `${proj.ui.active.plugin}@${proj.ui.active.version} layer=${proj.ui.active.layer} state=${proj.ui.active.state}` : '（无，回退内置 TUI/纯文本）'}）\n`);
  for (const v of proj.list) {
    process.stdout.write(`  ${v.name}@${v.version} layer=${v.layer} state=${v.state}${v.valid ? '' : ` INVALID(${v.reason})`}\n`);
  }
  if (proj.list.length === 0) process.stdout.write('  （无）\n');
  for (const q of proj.ui.quarantined) process.stdout.write(`  quarantined: ${q.plugin}@${q.version} reason=${q.reason}\n`);
  void info;
  return 0;
}

async function cmdShow(flags, ws, rsiHome, env) {
  const name = flags._[0];
  if (!name) throw new PluginCliUsageError('plugin show 需要 <name>');
  const { proj } = await readState(ws, rsiHome, env);
  const versions = proj.list.filter((v) => v.name === name && (flags.version === undefined || v.version === flags.version));
  if (versions.length === 0) {
    process.stderr.write(`找不到插件：${name}${flags.version ? `@${flags.version}` : ''}\n`);
    return 1;
  }
  const resolved = resolveActiveUi({ events: (await readState(ws, rsiHome, env)).events, discovered: proj.discovered, quarantineMarkers: readUiQuarantineMarkers(ws), pluginName: name })[name] ?? null;
  const out = { schema: 'rsi.plugins/1', name, versions, active: resolved?.active ?? null, previousStable: resolved?.previousStable ?? null, fallbackChain: resolved?.fallbackChain ?? [], quarantined: resolved?.quarantined ?? [] };
  if (flags.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  else {
    process.stdout.write(`${name}: ${versions.map((v) => `${v.version}@${v.layer}(${v.state}${v.valid ? '' : ',invalid'})`).join(' ')}\n`);
    process.stdout.write(`active: ${out.active ? `${out.active.version}/${out.active.layer}/${out.active.state}` : '（无）'}\n`);
    process.stdout.write(`fallback: ${out.fallbackChain.map((x) => `${x.version}@${x.layer}`).join(' → ') || '（无）'}\n`);
  }
  return 0;
}

async function cmdValidate(flags, ws, rsiHome, env) {
  const dir = flags._[0];
  if (!dir) throw new PluginCliUsageError('plugin validate 需要 <versionDir>');
  const abs = path.resolve(process.cwd(), dir);
  const version = path.basename(abs);
  const name = path.basename(path.dirname(path.dirname(abs)));
  const res = verifyUiVersionDir({ dir: abs, name, version, env });
  const out = { schema: 'rsi.plugins/1', ok: res.ok, dir: abs, name, version, errors: res.errors, ...(res.ok ? { manifestSha256: res.integrity.manifestSha256, filesSha256: res.integrity.filesSha256, snapshotSha256: res.integrity.snapshotSha256 } : { reason: res.reason }) };
  if (flags.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  else if (res.ok) process.stdout.write(`校验通过：${name}@${version}\n`);
  else process.stdout.write(`校验失败：${name}@${version}（${res.reason}）\n  ${res.errors.join('\n  ')}\n`);
  void ws;
  void rsiHome;
  return res.ok ? 0 : 1;
}

async function cmdControl(sub, flags, ws, rsiHome, env) {
  if (inAction()) throw new PluginCliUsageError('动作内禁止 rsi plugin enable|disable|rollback|retire（RSI_ACTION_ID 非空）', 2);
  const name = flags._[0];
  if (!name) throw new PluginCliUsageError(`plugin ${sub} 需要 <name>`);
  const args = { name, ...(flags.version !== undefined ? { version: flags.version } : {}), ...(flags.to !== undefined ? { toVersion: flags.to } : {}), ...(flags.reason !== undefined ? { reason: flags.reason } : {}) };
  const kind = `plugin.${sub}`;
  const busy = kernelLockActive(ws);
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (busy) {
    const commandId = submitHumanCommand(ws, { kind, payload: { kind: 'ui', ...args }, origin: { kind: 'cli' }, channel: tty ? 'cli' : 'file', source: 'cli', confirmed: false });
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, queued: true, commandId, kind, lockBusy: true })}\n`);
    else process.stdout.write(`内核正在运行：命令已写入 human 队列（${commandId}），将在下一个边界被消费\n`);
    return 0;
  }
  let res;
  try {
    res = await runControlTransaction({
      workspace: ws,
      command: kind,
      args: { ...args, channel: tty ? 'cli' : 'file', source: 'cli', verified: tty },
      rsiHome,
      installRoot: INSTALL_ROOT,
      env,
    });
  } catch (err) {
    if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') {
      const commandId = submitHumanCommand(ws, { kind, payload: { kind: 'ui', ...args }, origin: { kind: 'cli' }, channel: 'file', source: 'cli', confirmed: false });
      if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, queued: true, commandId, kind, lockBusy: true })}\n`);
      else process.stdout.write(`内核正在运行：命令已写入 human 队列（${commandId}）\n`);
      return 0;
    }
    throw err;
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ ok: res.ok, kind, result: res.result, error: res.error ?? null, events: (res.events ?? []).map((e) => ({ seq: e.seq, type: e.type })) })}\n`);
  } else if (res.ok) {
    process.stdout.write(`${kind} 已应用（commandId=${res.result?.commandId ?? '?'}${res.result?.noop ? ', noop' : ''}）\n`);
  } else {
    process.stderr.write(`${kind} 被拒绝：${res.error?.message ?? 'unknown'}\n`);
  }
  return res.ok ? 0 : 1;
}

async function cmdPending(flags, ws) {
  const pending = listPendingHuman(ws);
  if (flags.json) process.stdout.write(`${JSON.stringify({ schema: 'rsi.plugins/1', pending }, null, 2)}\n`);
  else {
    if (pending.length === 0) process.stdout.write('（无待消费人类命令）\n');
    for (const p of pending) process.stdout.write(`${p.file} kind=${p.kind} channel=${p.channel ?? '?'} supported=${p.supported}\n`);
  }
  return 0;
}

export async function cmdPlugin(args, deps = {}) {
  const [sub, ...rest] = args;
  const env = deps.env ?? process.env;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    process.stdout.write(pluginUsage());
    return 0;
  }
  const value = ['--workspace', '--rsi-home', '--version', '--to', '--reason', '--config'];
  const bool = ['--json'];
  if (sub === 'enable' || sub === 'disable' || sub === 'rollback' || sub === 'retire') {
    const flags = parseArgs(rest, { value, bool });
    if (flags.help) {
      process.stdout.write(pluginUsage());
      return 0;
    }
    const ws = path.resolve(flags.workspace ?? process.cwd());
    const home = homeOf(flags, env);
    return await cmdControl(sub, flags, ws, home, env);
  }
  const flags = parseArgs(rest, { value, bool });
  if (flags.help) {
    process.stdout.write(pluginUsage());
    return 0;
  }
  const ws = path.resolve(flags.workspace ?? process.cwd());
  const home = homeOf(flags, env);
  if (sub === 'publish') {
    if (flags._.length !== 2) throw new PluginCliUsageError('plugin publish 需要 <name> <version>');
    const requestId = submitRequest(ws, { kind: 'plugin.publish', payload: { name: flags._[0], version: flags._[1] }, origin: {} });
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, requestId, kind: 'plugin.publish', name: flags._[0], version: flags._[1] })}\n`);
    else process.stdout.write(`${requestId}\n`);
    return 0;
  }
  if (sub === 'list') return await cmdList(flags, ws, home, env);
  if (sub === 'show') return await cmdShow(flags, ws, home, env);
  if (sub === 'validate') return await cmdValidate(flags, ws, home, env);
  if (sub === 'pending') return await cmdPending(flags, ws);
  throw new PluginCliUsageError(`未知 plugin 子命令：${sub}（支持 publish|list|show|validate|enable|disable|rollback|retire|pending）`);
}

export { BUILTIN_UI_NAME, BUILTIN_UI_VERSION, uiPluginsDir };
