// 受信控制事务（M1e）：短命内核模块。持工作区锁，按内核写者规则校验头 → 分配 seq →
// append+fsync → 关闭。host/启动器只能调用本模块，不能自己追加账本。
// 契约：docs/m1e-contract.md §3.4、§4.5、§6.2。
import fs from 'node:fs';
import path from 'node:path';
import { openLedger, acquireWorkspaceLock, ensureWorkspace, inspectLedger } from './ledger.mjs';
import { makeCommandId } from './requests.mjs';
import {
  applyPluginHumanCommand,
  applyPluginFailure,
  rebuildUiRegistry,
  ensureUiRegistryAtBoot,
  readUiRegistryCache,
  uiRegistryPath,
} from './plugins.mjs';
import { BUILTIN_UI_VERSION } from './plugins.mjs';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 执行受信控制事务。
 * command: 'session.close' | 'plugin.enable' | 'plugin.disable' | 'plugin.rollback' | 'plugin.retire' | 'plugin.registry.sync'
 * 返回 {ok, result, events, error?}；锁忙抛 LockHeldError（CLI 退出码 3）。
 */
export async function runControlTransaction({ workspace, command, args = {}, rsiHome = null, installRoot = null, env = process.env, commandId = null } = {}) {
  if (typeof workspace !== 'string' || workspace.trim() === '') throw new Error('runControlTransaction: workspace 必填');
  const ws = path.resolve(workspace);
  const dataDir = path.join(ws, '.rsi');
  const lock = acquireWorkspaceLock(ws);
  let ledger = null;
  const appended = [];
  try {
    const wsInfo = ensureWorkspace(ws);
    const ledgerExists = fs.existsSync(path.join(dataDir, 'ledger', 'events-000001.jsonl'));
    ledger = await openLedger({ dir: dataDir, workspace: ws, ...(ledgerExists ? {} : { workspaceId: wsInfo.workspaceId }) });
    const append = (type, data, opts = {}) => {
      const ev = ledger.append(
        { type, actor: opts.actor ?? { kind: 'kernel', id: 'main' }, data, sessionId: opts.sessionId ?? null, runId: opts.runId ?? null },
        { fsync: true },
      );
      appended.push(ev);
      return ev;
    };
    const events = () => ledger.readAll();

    if (command === 'session.close') {
      const cid = commandId ?? args.commandId ?? makeCommandId();
      const existing = events().find((e) => e.type === 'human.command' && e.data?.commandId === cid);
      const target = args.sessionId;
      if (typeof target !== 'string' || target === '') {
        return { ok: false, error: { code: 'session_id_required', message: 'session.close 需要 sessionId' }, result: { commandId: cid }, events: appended };
      }
      const evs = events();
      if (!evs.some((e) => e.type === 'session.started' && e.sessionId === target)) {
        return { ok: false, error: { code: 'session_not_found', message: `找不到会话：${target}` }, result: { commandId: cid }, events: appended };
      }
      const priorClosed = evs.find((e) => e.type === 'session.closed' && e.data?.sessionId === target);
      if (priorClosed && existing) {
        return { ok: true, result: { commandId: cid, sessionId: target, noop: true, closed: true }, events: appended };
      }
      const channel = args.channel ?? 'ui';
      const source = args.source ?? (channel === 'ui' ? 'ui' : 'file');
      const verified = args.verified === undefined ? false : Boolean(args.verified);
      if (!existing) {
        append('human.command', {
          commandId: cid,
          kind: 'session.close',
          payload: { sessionId: target, reason: args.reason ?? 'human_close' },
          channel,
          source,
          verified,
          result: 'applied',
        }, { actor: { kind: 'human', id: 'human' } });
      }
      if (!priorClosed) {
        append('session.closed', {
          sessionId: target,
          reason: args.reason ?? 'human_close',
          channel,
          source,
          verified,
          commandId: cid,
          closedAt: new Date().toISOString(),
        }, { actor: { kind: 'human', id: 'human' }, sessionId: target });
      }
      return { ok: true, result: { commandId: cid, sessionId: target, noop: Boolean(priorClosed), closed: true }, events: appended };
    }

    if (command.startsWith('plugin.')) {
      if (command === 'plugin.fail') {
        const res = applyPluginFailure({
          workspace: ws,
          rsiHome,
          installRoot,
          env,
          plugin: args.plugin ?? args.name ?? 'tui',
          version: args.version ?? BUILTIN_UI_VERSION,
          layer: args.layer ?? 'builtin',
          phase: args.phase ?? 'runtime',
          reason: args.reason ?? 'unknown',
          exitCode: Number.isInteger(args.exitCode) ? args.exitCode : null,
          threshold: Number.isInteger(args.threshold) ? args.threshold : 2,
          source: args.source ?? 'ui_supervisor',
          quarantineId: args.quarantineId ?? null,
          incidentId: args.incidentId ?? null,
          events: () => ledger.readAll(),
          append: (type, data, opts = {}) => append(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'plugins' } }),
        });
        return { ok: true, result: res, events: appended };
      }

      if (command === 'plugin.registry.sync') {
        const res = ensureUiRegistryAtBoot({
          workspace: ws,
          rsiHome,
          installRoot,
          events: events(),
          append: (type, data, opts = {}) => append(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'plugins' } }),
          env,
        });
        return { ok: true, result: { rebuilt: res.rebuilt, registry: res.registry ?? null }, events: appended };
      }
      if (!['plugin.enable', 'plugin.disable', 'plugin.rollback', 'plugin.retire'].includes(command)) {
        return { ok: false, error: { code: 'unsupported_command', message: `不支持的控制命令：${command}` }, result: {}, events: appended };
      }
      const cid = commandId ?? args.commandId ?? makeCommandId();
      const payload = { kind: 'ui', name: args.name, ...(args.version !== undefined ? { version: args.version } : {}), ...(args.toVersion !== undefined ? { toVersion: args.toVersion } : {}), ...(args.reason !== undefined ? { reason: args.reason } : {}) };
      const obj = { kind: command, commandId: cid, payload };
      const channel = args.channel ?? 'ui';
      const source = args.source ?? (channel === 'ui' ? 'ui' : 'file');
      const verified = args.verified === undefined ? false : Boolean(args.verified);
      const evs = events();
      const rev = (readUiRegistryCache(ws)?.revision ?? 0) + 1;
      const res = applyPluginHumanCommand({
        obj,
        channel,
        source,
        verified,
        events: evs,
        append: (type, data, opts = {}) => append(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'plugins' } }),
        workspace: ws,
        rsiHome,
        installRoot,
        env,
        registryRevision: rev,
      });
      if (!res.ok) {
        // 写 human.command{result:'rejected'}（若 apply 未写）；不改变注册表。
        const hasCmd = events().some((e) => e.type === 'human.command' && e.data?.commandId === cid);
        if (!hasCmd) {
          append('human.command', {
            commandId: cid,
            kind: command,
            payload,
            channel,
            source,
            verified,
            result: 'rejected',
            reason: res.reason ?? 'rejected',
          }, { actor: { kind: 'human', id: 'human' } });
        }
        return { ok: false, error: { code: res.reason ?? 'rejected', message: `插件命令被拒绝：${res.reason ?? 'rejected'}` }, result: { commandId: cid }, events: appended };
      }
      if (res.noop) {
        const existingRegistry = readUiRegistryCache(ws);
        return { ok: true, result: { commandId: cid, noop: true, registry: existingRegistry }, events: appended };
      }
      const reg = rebuildUiRegistry({
        workspace: ws,
        rsiHome,
        installRoot,
        events: events(),
        append: (type, data, opts = {}) => append(type, data, { actor: opts.actor ?? { kind: 'kernel', id: 'plugins' } }),
        reason: command === 'plugin.rollback' ? 'human_rollback' : 'lifecycle',
        env,
      });
      return { ok: true, result: { commandId: cid, registry: reg.registry, registryError: reg.error?.message ?? null }, events: appended };
    }

    return { ok: false, error: { code: 'unsupported_command', message: `不支持的控制命令：${command}` }, result: {}, events: appended };
  } finally {
    try {
      ledger?.close();
    } catch {
      /* ignore */
    }
    lock.release();
  }
}

/** 只读检测是否有活内核（不取锁、不创建目录）。 */
export function kernelLockActive(workspace) {
  const lockDir = path.join(path.resolve(workspace), '.rsi', 'locks', 'kernel.lock');
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    if (!Number.isInteger(owner.pid) || owner.pid <= 0) return false;
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  } catch {
    return false;
  }
}

export { BUILTIN_UI_VERSION, uiRegistryPath, inspectLedger, isPlainObject };
