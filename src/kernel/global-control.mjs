// M1c 受信控制事务：CLI 唯一入口（constrain/veto/rollback/repair/promote rollback）。
// 契约：docs/m1cd-contract.md §2.4、§2.5、§4.7、§6。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalize } from './ledger.mjs';
import {
  acquireGlobalLock,
  openGlobalLedgerLocked,
  globalPaths,
  globalToolVersionDir,
  projectGlobalEvents,
  GlobalLockBusyError,
  GlobalLockLostError,
} from './global.mjs';
import { GlobalPathUnsafeError, assertSafeGlobalSubpath } from './global-lock.mjs';
import { loadConfigLayers } from './config.mjs';
import { globalRetireTarget } from './promotion.mjs';
import { verifyVersionDir, scanToolDirectory } from './tools.mjs';

function makeCommandId() {
  const us = `${Date.now()}${String(process.hrtime.bigint() % 1000000n).padStart(6, '0')}`.slice(0, 16).padStart(16, '0');
  return `cmd-${us}-${crypto.randomBytes(4).toString('hex')}`;
}

function targetFromGlobalEvents(events, promotionId) {
  const found = [];
  for (const ev of events) {
    const d = ev.data ?? {};
    if ((d.origin?.promotionId ?? d.promotionId) !== promotionId) continue;
    found.push(ev);
    if (ev.type === 'tool.lifecycle' && d.layer === 'global') {
      return { kind: 'tool', target: { name: d.tool, version: d.version }, primary: ev };
    }
    if (ev.type === 'experience.recorded' && d.layer === 'global') {
      return { kind: 'experience', target: { id: d.experienceId }, primary: ev };
    }
    if (ev.type === 'mode.registered' && d.layer === 'global') {
      return { kind: 'mode', target: { name: d.name }, primary: ev };
    }
  }
  void found;
  return null;
}

/**
 * 全局人类命令（同步、持全局锁）。返回 {ok, result, error?}；锁忙抛 GlobalLockBusyError。
 * command: 'constrain' | 'veto' | 'rollback' | 'promote-rollback' | 'repair'
 */
export function runGlobalControlTransaction({ rsiHome, command, args = {}, now = () => Date.now(), config = null } = {}) {
  let cfg = config;
  if (!cfg) {
    try {
      cfg = loadConfigLayers({ cwd: process.cwd(), rsiHome, env: process.env }).config;
    } catch (err) {
      return { ok: false, error: 'config_invalid', message: `配置读取失败：${err?.message ?? String(err)}` };
    }
  }
  if (cfg?.civilization?.global?.enabled === false) {
    return { ok: false, error: 'global_disabled', message: '全局层已禁用（civilization.global.enabled=false），拒绝写入' };
  }
  const commandId = args.commandId ?? makeCommandId();
  const lock = acquireGlobalLock({ rsiHome, leaseMs: 10000, waitMs: args.waitMs ?? 3000, now });
  try {
    // 预读文件尾以判断是否发生尾修复（open 会截尾并写 ledger.repaired）
    const p = globalPaths(rsiHome);
    let hadTail = false;
    try {
      const buf = fs.readFileSync(p.ledgerFile);
      if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) hadTail = true;
    } catch {
      /* 空账本 */
    }
    const writer = openGlobalLedgerLocked({ rsiHome, lock, now });
    const actor = { kind: 'human', id: 'cli' };
    const events = () => writer.readAll();

    if (command === 'constrain') {
      const text = args.text;
      if (typeof text !== 'string' || text.trim() === '' || text.length > 4000) {
        return { ok: false, error: 'usage', message: '约束文本必须是 1..4000 字符' };
      }
      const existing = events().find((e) => e.type === 'human.hint' && e.data?.commandId === commandId);
      if (existing) {
        return { ok: true, result: { commandId, eventId: existing.id, seq: existing.seq, noop: true }, events: [existing] };
      }
      const ev = writer.appendGlobal(
        'human.hint',
        { kind: 'constraint', text, persistence: 'global', channel: 'cli', verified: true, commandId },
        actor,
      );
      return { ok: true, result: { commandId, eventId: ev.id, seq: ev.seq, kind: 'constraint' }, events: [ev] };
    }

    if (command === 'veto' || command === 'rollback') {
      const target = args.target;
      if (!target || typeof target !== 'object') return { ok: false, error: 'usage', message: '缺少目标' };
      const reason = args.reason ?? (command === 'rollback' ? 'rollback' : 'human-veto');
      const existing = events().find(
        (e) =>
          ((e.type === 'experience.retired' && e.data?.origin?.commandId === commandId) ||
            (e.type === 'tool.rollback' && e.data?.commandId === commandId) ||
            (e.type === 'tool.lifecycle' && e.data?.commandId === commandId) ||
            (e.type === 'mode.retired' && e.data?.commandId === commandId)),
      );
      if (existing) return { ok: true, result: { commandId, noop: true, eventId: existing.id, seq: existing.seq }, events: [existing] };
      const res = globalRetireTarget({ writer, kind: target.kind, target, reason, commandId, workspaceId: args.workspaceId ?? null, actor });
      if (!res.ok) return { ok: false, error: res.error ?? 'not_found', result: { commandId } };
      return { ok: true, result: { commandId, noop: Boolean(res.noop), eventId: res.event?.id ?? null, seq: res.event?.seq ?? null }, events: res.event ? [res.event] : [] };
    }

    if (command === 'promote-rollback') {
      const promotionId = args.promotionId;
      if (typeof promotionId !== 'string' || promotionId === '') return { ok: false, error: 'usage', message: '缺少 promotionId' };
      const resolved = targetFromGlobalEvents(events(), promotionId);
      if (!resolved) return { ok: false, error: 'not_found', message: `全局账本没有 promotion ${promotionId} 的实体事件` };
      const existing = events().find(
        (e) =>
          ((e.type === 'experience.retired' && e.data?.origin?.commandId === commandId) ||
            (e.type === 'tool.rollback' && e.data?.commandId === commandId) ||
            (e.type === 'tool.lifecycle' && e.data?.commandId === commandId) ||
            (e.type === 'mode.retired' && e.data?.commandId === commandId)),
      );
      if (existing) return { ok: true, result: { commandId, noop: true, eventId: existing.id, seq: existing.seq }, events: [existing] };
      const res = globalRetireTarget({
        writer,
        kind: resolved.kind,
        target: resolved.target,
        reason: args.reason ?? 'rollback',
        commandId,
        workspaceId: args.workspaceId ?? null,
        actor,
      });
      if (!res.ok) return { ok: false, error: res.error ?? 'not_found', result: { commandId } };
      return { ok: true, result: { commandId, noop: Boolean(res.noop), kind: resolved.kind, eventId: res.event?.id ?? null, seq: res.event?.seq ?? null }, events: res.event ? [res.event] : [] };
    }

    if (command === 'repair') {
      const retireTampered = Boolean(args.retireTampered);
      const proj = projectGlobalEvents(events(), { ledgerId: writer.ledgerId });
      const referenced = new Set(proj.toolHistory.map((t) => `${t.name}\u0000${t.version}`));
      const home = path.resolve(rsiHome);
      const toolsDir = assertSafeGlobalSubpath(home, 'tools');
      const orphans = assertSafeGlobalSubpath(home, 'tools', '.orphans');
      const removedTemps = [];
      const movedOrphans = [];
      let toolsStat = null;
      try {
        toolsStat = fs.lstatSync(toolsDir);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (toolsStat && toolsStat.isDirectory()) {
        for (const ent of fs.readdirSync(toolsDir, { withFileTypes: true })) {
          const name = ent.name;
          const nameAbs = path.join(toolsDir, name);
          const nst = fs.lstatSync(nameAbs);
          if (nst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局工具目录含符号链接：${nameAbs}`);
          if (name === '.orphans') continue;
          if (!nst.isDirectory()) continue;
          const versionsRoot = path.join(nameAbs, 'versions');
          let vst = null;
          try {
            vst = fs.lstatSync(versionsRoot);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
          if (!vst) continue;
          if (vst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局工具 versions 目录是符号链接：${versionsRoot}`);
          if (!vst.isDirectory()) continue;
          for (const childEnt of fs.readdirSync(versionsRoot, { withFileTypes: true })) {
            const child = childEnt.name;
            const abs = path.join(versionsRoot, child);
            const cst = fs.lstatSync(abs);
            if (cst.isSymbolicLink()) throw new GlobalPathUnsafeError(`全局工具版本目录含符号链接：${abs}`);
            if (!cst.isDirectory()) continue;
            if (child.startsWith('.tmp-')) {
              try {
                fs.rmSync(abs, { recursive: true, force: true });
                removedTemps.push(`${name}/${child}`);
              } catch {
                /* ignore */
              }
              continue;
            }
            if (!referenced.has(`${name}\u0000${child}`)) {
              try {
                const orphansSafe = assertSafeGlobalSubpath(home, 'tools', '.orphans');
                fs.mkdirSync(orphansSafe, { recursive: true });
                fs.renameSync(abs, path.join(orphansSafe, `${name}-${child}-${crypto.randomBytes(4).toString('hex')}`));
                movedOrphans.push(`${name}/${child}`);
              } catch {
                /* ignore */
              }
            }
          }
        }
      }
      const tampered = [];
      for (const t of proj.tools) {
        try {
          assertSafeGlobalSubpath(home, 'tools', t.name, 'versions', t.version);
        } catch (err) {
          if (err instanceof GlobalPathUnsafeError) throw err;
          throw err;
        }
        const dir = globalToolVersionDir(rsiHome, t.name, t.version);
        const scan = scanToolDirectory(dir, { skipRootManifest: false });
        const vd = scan.ok ? verifyVersionDir({ ws: home, name: t.name, version: t.version, dir, checkDependencies: false }) : { ok: false, errors: scan.errors };
        if (!vd.ok || (t.manifestSha256 && vd.manifestSha256 !== t.manifestSha256) || (t.filesSha256 && vd.filesSha256 !== t.filesSha256)) {
          tampered.push({ name: t.name, version: t.version, modes: t.modes ?? [], modeBinding: t.modeBinding ?? '', scope: t.scope ?? 'global', manifestSha256: t.manifestSha256, filesSha256: t.filesSha256, snapshotSha256: t.snapshotSha256, errors: vd.errors ?? [] });
        }
      }
      const retired = [];
      if (retireTampered) {
        for (const t of tampered) {
          const ev = writer.appendGlobal(
            'tool.lifecycle',
            {
              tool: t.name,
              version: t.version,
              from: 'stable',
              to: 'retired',
              reason: 'tampered',
              layer: 'global',
              scope: t.scope,
              modes: t.modes,
              modeBinding: t.modeBinding,
              manifestSha256: t.manifestSha256,
              filesSha256: t.filesSha256,
              snapshotSha256: t.snapshotSha256,
              commandId,
              origin: { type: 'human-command', commandId, reason: 'repair_retire_tampered' },
            },
            actor,
          );
          retired.push({ name: t.name, version: t.version, eventId: ev.id, seq: ev.seq });
        }
      }
      const last = events().at(-1);
      const repairedTail = Boolean(hadTail) || (last?.type === 'ledger.repaired');
      return {
        ok: retired.length > 0 || tampered.length === 0,
        result: {
          commandId,
          repairedTail,
          removedTemps,
          movedOrphans,
          tampered: tampered.map((t) => ({ name: t.name, version: t.version, errors: t.errors })),
          retired,
          head: writer.head(),
        },
        events: [],
      };
    }

    return { ok: false, error: 'usage', message: `未知全局控制命令：${command}` };
  } finally {
    lock.release();
  }
}

export { makeCommandId };
