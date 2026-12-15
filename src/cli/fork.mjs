// M1f：`rsi fork` 子命令（协调器入口、只读观察、--json）。契约：docs/fork-contract.md §7。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectLedger } from '../kernel/ledger.mjs';
import { submitRequest, submitHumanCommand, makeCommandId } from '../kernel/requests.mjs';
import { kernelLockActive } from '../kernel/control-transaction.mjs';
import {
  projectForks,
  getForkRecord,
  forkRootFor,
  forkStatusView,
  readChildState,
  childWorkspaceOf,
  runForkTransaction,
  loadForkConfig,
  ForkError,
} from '../kernel/fork.mjs';
import { ledgerUsageTokens } from '../kernel/retry.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'USAGE';
  }
}

const FORK_USAGE = `rsi fork — 分支实验快照、监督、恢复与合并（M1f）
  create --mission <文本> [--mode <m>]... [--candidate <changeId|staging相对路径>]...
         [--workspace-policy copy|new] [--budget-mode limited|unlimited] [--unlimited]
         [--budget-turns N] [--budget-actions N] [--budget-wall-ms N] [--timeout-ms N]
         [--supervisor parent|human|both] [--purpose baseline|candidate|pre-improve|subagent-pack|domain-incubation]
         [--baseline] [--experiment <id> --role baseline|candidate --baseline <frk-id>] [--no-start] [--json]
  list [--json]                                  # 只读；fork 树
  status <forkId> [--json] [--events N]          # 只读，有界
  watch <forkId> [--interval 1000] [--json]      # 只读轮询；Ctrl-C 退出 130
  show <forkId> [--full] [--json]                # 只读；--full 显式深查
  cancel <forkId> [--reason <t>]                 # 写；停当前 run，保留分支（可显式 resume）
  pause <forkId> [--reason <t>]                  # 写
  resume <forkId> [--reason <t>] [--budget-mode ...] [--budget-turns N] [--budget-actions N] [--budget-wall-ms N]
  archive <forkId> [--reason <t>]                # 写；终态
  reconcile [<forkId>] [--all]                   # 写；观察/对账/自动恢复一次/清理孤儿
  merge propose <forkId> --target <kind>:<id> [--ref <id>]... [--supersede <experienceId>]...
        [--baseline-fork <frk-id>] [--comparison <file|json>] [--reason <t>]
  merge list [--fork <id>] [--json]              # 只读
  compare <forkA> <forkB> [--json]               # 只读
通用：[--workspace <dir>] [--config <file>] [--rsi-home <dir>]
动作内 agent 写命令只写请求队列；终端人类持锁由协调器执行，锁忙则写人类队列。`;

function parseArgs(args, { value = [], multi = [], bool = [] } = {}) {
  const valueSet = new Set([...value, ...multi]);
  const multiSet = new Set(multi);
  const boolSet = new Set(bool);
  const out = { _: [] };
  const camel = (flag) => flag.replace(/^--/, '').replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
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
      if (inline !== undefined) {
        if (inline === 'true') out[camel(a)] = true;
        else if (inline === 'false') out[camel(a)] = false;
        else throw new UsageError(`选项 ${a} 不接受参数`);
      } else out[camel(a)] = true;
      continue;
    }
    if (valueSet.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        if (i + 1 >= args.length) throw new UsageError(`选项 ${a} 缺少参数`);
        v = args[i + 1];
        i += 1;
      }
      const key = camel(a);
      if (multiSet.has(a)) {
        if (!Array.isArray(out[key])) out[key] = [];
        out[key].push(v);
      } else out[key] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') throw new UsageError(`未知选项：${a}`);
    out._.push(a);
  }
  return out;
}

function posInt(raw, flag) {
  if (!/^\d+$/.test(String(raw))) throw new UsageError(`${flag} 需要正整数值，收到 ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new UsageError(`${flag} 需要正整数（0/负数不是无限；无限用 --budget-mode unlimited），收到 ${JSON.stringify(raw)}`);
  return n;
}

function parseMode(raw, flag) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'limited') return 'limited';
  if (s === 'unlimited' || s === 'infinite') return 'unlimited';
  throw new UsageError(`${flag} 需要 limited|unlimited|infinite，收到 ${JSON.stringify(raw)}`);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function inAction() {
  return typeof process.env.RSI_ACTION_ID === 'string' && process.env.RSI_ACTION_ID.length > 0;
}

function readWorkspaceInfo(ws) {
  const info = inspectLedger({ dir: path.join(ws, '.rsi') });
  if (!info.exists || info.events.length === 0) throw new Error(`工作区不存在或尚无账本：${ws}`);
  if (info.errors.length > 0) throw new Error(`账本损坏：${info.errors[0]}`);
  return info;
}

function budgetText(budget, usage) {
  if (!budget) return '-';
  if (budget.mode === 'unlimited') {
    const u = usage ? ` turns=${usage.turns} actions=${usage.actions} wallClockMs=${usage.wallClockMs}` : '';
    return `unlimited(∞)${u}`;
  }
  const u = usage ? ` turns=${usage.turns}/${budget.maxTurns} actions=${usage.actions}/${budget.maxActions}` : '';
  return `limited${u || ` turns<=${budget.maxTurns} actions<=${budget.maxActions}`}`;
}

function forkView(ws, config, record, events, { eventsLimit = 20 } = {}) {
  const forkDir = path.join(forkRootFor(ws, config), record.forkId);
  const child = readChildState(forkDir, record.createdData);
  return forkStatusView(record, child.childInfo, child.status, { eventsLimit });
}

function renderStatusLine(v) {
  const b = budgetText(v.budget, v.usage);
  const parts = [
    `${v.forkId}`,
    `[${v.status}${v.recoverable === true ? '(recoverable)' : v.recoverable === false ? '(non-recoverable)' : ''}]`,
    `depth=${v.depth ?? '?'}`,
    `budget=${b}`,
    `childRun=${v.childRunId ?? '-'}`,
    `childStatus=${v.childRunStatus ?? '-'}`,
    `head=${v.childHead ? `${v.childHead.seq}:${String(v.childHead.hash).slice(0, 19)}` : '-'}`,
    `resumeCount=${v.resumeCount ?? 0}`,
    ...(v.lastResumeId ? [`lastResumeId=${v.lastResumeId}`] : []),
    ...(v.lastResumeReason ? [`lastResumeReason=${v.lastResumeReason}`] : []),
    ...(v.statusReason ? [`reason=${v.statusReason}`] : []),
  ];
  return parts.join(' ');
}

function childMetrics(ws, config, record) {
  const forkDir = path.join(forkRootFor(ws, config), record.forkId);
  const child = readChildState(forkDir, record.createdData);
  const evs = child.childInfo.events ?? [];
  let turns = 0;
  let actions = 0;
  let tokens = 0;
  let wall = 0;
  let passed = 0;
  let rejected = 0;
  for (const e of evs) {
    if (e.type === 'turn.started') turns += 1;
    else if (e.type === 'action.registered') actions += 1;
    else if (e.type === 'verification.verdict') {
      if (e.data?.verdict === 'met') passed += 1;
      else rejected += 1;
    }
  }
  try {
    tokens = ledgerUsageTokens(evs);
  } catch {
    tokens = 0;
  }
  const runIds = evs.filter((e) => e.type === 'run.started').map((e) => e.runId);
  for (const rid of runIds) {
    const end = [...evs].reverse().find((e) => e.type === 'run.ended' && e.runId === rid);
    if (end && Number.isFinite(end.data?.activeWallMs)) wall += Math.max(0, end.data.activeWallMs);
    else {
      const cps = evs.filter((e) => e.type === 'ledger.checkpoint' && e.runId === rid && Number.isFinite(e.data?.activeWallMs));
      if (cps.length) wall += Math.max(0, cps[cps.length - 1].data.activeWallMs);
    }
  }
  const lastEnd = [...evs].reverse().find((e) => e.type === 'run.ended');
  const lastResult = [...evs].reverse().find((e) => e.type === 'fork.result' && e.runId);
  return {
    status: record.state,
    childRunStatus: lastEnd?.data?.status ?? null,
    turns,
    actions,
    tokens,
    wallClockMs: Math.round(wall),
    verificationPassed: passed,
    verificationRejected: rejected,
    resultSummary: lastResult?.data?.summary ?? null,
    budgetMode: record.createdData?.budget?.mode ?? null,
  };
}

function mergeEvents(events) {
  const m = new Map();
  for (const ev of events) {
    const d = ev.data ?? {};
    if (!['merge.proposed', 'merge.adopted', 'merge.rejected'].includes(ev.type)) continue;
    const id = d.mergeId;
    if (typeof id !== 'string') continue;
    if (!m.has(id)) m.set(id, { mergeId: id, forkId: d.forkId ?? null, proposed: null, adopted: null, rejected: null, proposedSeq: ev.seq });
    const cur = m.get(id);
    if (ev.type === 'merge.proposed') cur.proposed = ev;
    else if (ev.type === 'merge.adopted') cur.adopted = ev;
    else cur.rejected = ev;
  }
  return [...m.values()];
}

function readComparison(raw) {
  if (raw === undefined) return null;
  const s = String(raw);
  if (s.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(s);
      if (isPlainObject(obj)) return obj;
    } catch {
      /* 落到文件读取 */
    }
  }
  try {
    const obj = JSON.parse(fs.readFileSync(s, 'utf8'));
    if (isPlainObject(obj)) return obj;
    throw new Error('comparison 不是 JSON 对象');
  } catch (err) {
    throw new UsageError(`--comparison 无法读取：${err.message}`);
  }
}

export async function cmdFork(args, { loadConfig = null, env = process.env } = {}) {
  const argv = [...args];
  let sub = argv.shift();
  if (sub === '--help' || sub === '-h' || sub === 'help' || sub === undefined) {
    process.stdout.write(`${FORK_USAGE}\n`);
    return 0;
  }
  const common = ['--workspace', '--config', '--rsi-home'];
  const commonBool = ['--json'];
  let flags;
  let rest = [];
  if (sub === 'merge') {
    const action = argv.shift();
    if (!action || action === '--help' || action === '-h') {
      process.stdout.write(`${FORK_USAGE}\n`);
      return 0;
    }
    if (action === 'propose') {
      flags = parseArgs(argv, {
        value: [...common, '--target', '--reason', '--baseline-fork', '--comparison', '--fork'],
        multi: ['--ref', '--supersede'],
        bool: commonBool,
      });
      sub = 'merge.propose';
    } else if (action === 'list') {
      flags = parseArgs(argv, { value: [...common, '--fork'], bool: commonBool });
      sub = 'merge.list';
    } else {
      throw new UsageError(`merge 子命令不支持：${action}（支持 propose|list）`);
    }
  } else if (sub === 'create') {
    flags = parseArgs(argv, {
      value: [...common, '--mission', '--workspace-policy', '--budget-mode', '--budget-turns', '--budget-actions', '--budget-wall-ms', '--timeout-ms', '--supervisor', '--purpose', '--experiment', '--role', '--baseline-fork', '--reason', '--mode'],
      multi: ['--mode', '--candidate'],
      bool: [...commonBool, '--baseline', '--unlimited', '--no-start'],
    });
  } else if (['status', 'show'].includes(sub)) {
    flags = parseArgs(argv, { value: [...common, '--events'], bool: [...commonBool, '--full'] });
  } else if (sub === 'watch') {
    flags = parseArgs(argv, { value: [...common, '--interval'], bool: commonBool });
  } else if (['cancel', 'pause', 'archive'].includes(sub)) {
    flags = parseArgs(argv, { value: [...common, '--reason'], bool: commonBool });
  } else if (sub === 'resume') {
    flags = parseArgs(argv, {
      value: [...common, '--reason', '--budget-mode', '--budget-turns', '--budget-actions', '--budget-wall-ms'],
      bool: [...commonBool, '--unlimited'],
    });
  } else if (sub === 'reconcile') {
    flags = parseArgs(argv, { value: [...common, '--fork'], bool: [...commonBool, '--all'] });
  } else if (sub === 'compare') {
    flags = parseArgs(argv, { value: common, bool: commonBool });
  } else if (sub === 'list') {
    flags = parseArgs(argv, { value: common, bool: commonBool });
  } else {
    throw new UsageError(`未知子命令：${sub}\n\n${FORK_USAGE}`);
  }
  if (flags.help) {
    process.stdout.write(`${FORK_USAGE}\n`);
    return 0;
  }
  const ws = path.resolve(flags.workspace ?? env.RSI_WORKSPACE ?? process.cwd());
  const json = Boolean(flags.json);

  // 子守卫：子内写命令的 --workspace 必须落在子工作区内
  const writeOps = new Set(['create', 'cancel', 'pause', 'resume', 'archive', 'reconcile', 'merge.propose']);
  if (env.RSI_FORK_ID && writeOps.has(sub)) {
    const root = path.resolve(env.RSI_FORK_ROOT ?? env.RSI_WORKSPACE ?? process.cwd());
    const rel = path.relative(root, ws);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new UsageError(`子分支只能在子工作区内操作（RSI_FORK_ID=${env.RSI_FORK_ID}，--workspace 越界）`);
    }
  }

  const loadCfg = async () => {
    if (loadConfig) return await loadConfig(flags, ws);
    return await loadForkConfig({ workspace: ws, env, rsiHome: flags.rsiHome ?? null, installRoot: INSTALL_ROOT, configPath: flags.config ?? null });
  };

  const originOf = () => {
    const o = { agentId: env.RSI_AGENT_ID || 'main' };
    if (env.RSI_SESSION_ID) o.sessionId = env.RSI_SESSION_ID;
    if (env.RSI_RUN_ID) o.runId = env.RSI_RUN_ID;
    if (env.RSI_ACTION_ID) o.actionId = env.RSI_ACTION_ID;
    return o;
  };

  const enqueueHuman = (kind, payload) => {
    if (inAction()) throw new UsageError('动作内不能写人类队列（RSI_ACTION_ID 非空）');
    const commandId = submitHumanCommand(ws, { kind, payload, origin: 'file', channel: 'file', source: 'file', confirmed: false });
    if (json) process.stdout.write(`${JSON.stringify({ commandId, kind, queued: true })}\n`);
    else process.stdout.write(`${commandId}\n`);
    return 0;
  };

  const submitActionRequest = (kind, payload) => {
    const requestId = submitRequest(ws, { kind, payload, origin: originOf() });
    if (json) process.stdout.write(`${JSON.stringify({ requestId, kind, queued: true })}\n`);
    else process.stdout.write(`${requestId}\n`);
    return 0;
  };

  const runWrite = async (kind, payload, { requestKind = kind } = {}) => {
    if (inAction()) {
      if (sub === 'reconcile') throw new UsageError('动作内禁止 rsi fork reconcile（由内核/协调器执行）');
      return submitActionRequest(requestKind, payload);
    }
    const config = await loadCfg();
    if (kernelLockActive(ws)) return enqueueHuman(kind, payload);
    const tty = Boolean(process.stdout.isTTY);
    const commandId = makeCommandId();
    try {
      const res = await runForkTransaction({
        workspace: ws,
        op: kind,
        payload,
        config,
        env,
        rsiHome: flags.rsiHome ?? null,
        installRoot: INSTALL_ROOT,
        human: { commandId, kind, channel: tty ? 'cli' : 'file', source: tty ? 'cli' : 'file', verified: tty },
      });
      if (!res.ok) {
        process.stderr.write(`fork ${sub} 被拒绝：${res.reason ?? 'rejected'}${res.errors?.length ? `（${res.errors.join('；')}）` : ''}\n`);
        return 1;
      }
      if (json) process.stdout.write(`${JSON.stringify({ ok: true, ...res, commandId, events: undefined })}\n`);
      else process.stdout.write(formatWriteResult(kind, res));
      return 0;
    } catch (err) {
      if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') return enqueueHuman(kind, payload);
      throw err;
    }
  };

  const formatWriteResult = (kind, res) => {
    if (kind === 'fork.create') return `forkId=${res.forkId} snapshotSha=${res.snapshotSha ?? '-'} pid=${res.pid ?? '-'}\n`;
    if (kind === 'fork.resume') return `forkId=${res.forkId} resumed=${Boolean(res.resumed)} runId=${res.resumedByRunId ?? '-'} resumeId=${res.resumeId ?? '-'}\n`;
    if (kind === 'fork.reconcile') return `reconciled changed=${res.changed ?? 0} forks=${res.forks?.length ?? 0}\n`;
    if (kind === 'merge.propose') return `mergeId=${res.mergeId ?? '-'} forkId=${res.forkId ?? '-'} status=${res.status ?? '-'}${res.reason ? ` reason=${res.reason}` : ''}\n`;
    return `forkId=${res.forkId ?? '-'} ok=true${res.pending ? ' pending=true' : ''}\n`;
  };

  if (sub === 'create') {
    if (flags._.length > 0) throw new UsageError('fork create 不接受位置参数');
    if (typeof flags.mission !== 'string' || flags.mission.trim() === '') throw new UsageError('fork create 需要 --mission <文本>');
    const policy = flags.workspacePolicy ?? 'copy';
    if (!['copy', 'new'].includes(policy)) throw new UsageError(`--workspace-policy 不支持：${policy}（v0.1 只支持 copy|new；shared-ro 不支持）`);
    if (flags.baseline && Array.isArray(flags.candidate) && flags.candidate.length > 0) throw new UsageError('--baseline 不允许 --candidate');
    const budget = {};
    if (flags.budgetMode !== undefined) budget.mode = parseMode(flags.budgetMode, '--budget-mode');
    if (flags.unlimited) {
      if (budget.mode !== undefined && budget.mode !== 'unlimited') throw new UsageError('--unlimited 与 --budget-mode limited 冲突');
      budget.mode = 'unlimited';
    }
    if (flags.budgetTurns !== undefined) budget.maxTurns = posInt(flags.budgetTurns, '--budget-turns');
    if (flags.budgetActions !== undefined) budget.maxActions = posInt(flags.budgetActions, '--budget-actions');
    if (flags.budgetWallMs !== undefined) budget.wallClockMs = posInt(flags.budgetWallMs, '--budget-wall-ms');
    const payload = {
      mission: flags.mission,
      ...(Array.isArray(flags.mode) && flags.mode.length > 0 ? { modes: flags.mode } : {}),
      ...(Array.isArray(flags.candidate) && flags.candidate.length > 0 ? { candidates: flags.candidate } : {}),
      workspacePolicy: policy,
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
      ...(flags.timeoutMs !== undefined ? { timeoutMs: posInt(flags.timeoutMs, '--timeout-ms') } : {}),
      ...(flags.supervisor !== undefined ? { supervisor: flags.supervisor } : {}),
      ...(flags.purpose !== undefined ? { purpose: flags.purpose } : {}),
      ...(flags.baseline ? { baseline: true, purpose: 'baseline' } : {}),
      ...(flags.noStart ? { start: false } : {}),
      ...(flags.experiment !== undefined
        ? { experiment: { id: flags.experiment, role: flags.role ?? null, baselineForkId: flags.baselineFork ?? null } }
        : flags.role !== undefined || flags.baselineFork !== undefined
          ? { experiment: { id: null, role: flags.role ?? null, baselineForkId: flags.baselineFork ?? null } }
          : {}),
      ...(flags.reason !== undefined ? { reason: flags.reason } : {}),
    };
    if (flags.purpose !== undefined && !['baseline', 'candidate', 'pre-improve', 'subagent-pack', 'domain-incubation'].includes(flags.purpose)) {
      throw new UsageError(`--purpose 不支持：${flags.purpose}`);
    }
    if (flags.supervisor !== undefined && !['parent', 'human', 'both'].includes(flags.supervisor)) throw new UsageError(`--supervisor 不支持：${flags.supervisor}`);
    if (budget.mode === 'unlimited') {
      const cfg0 = await loadCfg();
      if (cfg0.fork?.allowUnlimited === false) throw new UsageError('fork.allowUnlimited=false，禁止创建 unlimited 预算的子分支');
    }
    return await runWrite('fork.create', payload);
  }

  if (sub === 'cancel' || sub === 'pause' || sub === 'archive') {
    if (flags._.length !== 1) throw new UsageError(`fork ${sub} 需要且只接受一个 forkId`);
    const forkId = flags._[0];
    return await runWrite(`fork.${sub}`, { forkId, ...(flags.reason !== undefined ? { reason: flags.reason } : {}) });
  }

  if (sub === 'resume') {
    if (flags._.length !== 1) throw new UsageError('fork resume 需要且只接受一个 forkId');
    const budget = {};
    if (flags.budgetMode !== undefined) budget.mode = parseMode(flags.budgetMode, '--budget-mode');
    if (flags.unlimited) {
      if (budget.mode !== undefined && budget.mode !== 'unlimited') throw new UsageError('--unlimited 与 --budget-mode limited 冲突');
      budget.mode = 'unlimited';
    }
    if (flags.budgetTurns !== undefined) budget.maxTurns = posInt(flags.budgetTurns, '--budget-turns');
    if (flags.budgetActions !== undefined) budget.maxActions = posInt(flags.budgetActions, '--budget-actions');
    if (flags.budgetWallMs !== undefined) budget.wallClockMs = posInt(flags.budgetWallMs, '--budget-wall-ms');
    if (budget.mode === 'unlimited') {
      const cfg0 = await loadCfg();
      if (cfg0.fork?.allowUnlimited === false) throw new UsageError('fork.allowUnlimited=false，禁止恢复为 unlimited 预算');
    }
    return await runWrite('fork.resume', {
      forkId: flags._[0],
      ...(flags.reason !== undefined ? { reason: flags.reason } : {}),
      ...(Object.keys(budget).length > 0 ? { budget } : {}),
    });
  }

  if (sub === 'reconcile') {
    if (flags._.length > 1) throw new UsageError('fork reconcile 最多接受一个 forkId');
    if (flags._.length === 0 && !flags.all) throw new UsageError('fork reconcile 需要 <forkId> 或 --all');
    return await runWrite('fork.reconcile', { ...(flags._[0] ? { forkId: flags._[0] } : {}) });
  }

  if (sub === 'merge.propose') {
    if (flags._.length !== 1) throw new UsageError('fork merge propose 需要且只接受一个 forkId');
    if (typeof flags.target !== 'string' || !flags.target.includes(':')) throw new UsageError('需要 --target <kind>:<id>');
    const [kind, ...idParts] = flags.target.split(':');
    const id = idParts.join(':');
    if (!['tool', 'experience', 'mode'].includes(kind)) throw new UsageError('--target kind 必须是 tool|experience|mode');
    if (!id) throw new UsageError('--target 缺少 id');
    const payload = {
      forkId: flags._[0],
      target: flags.target,
      ...(Array.isArray(flags.ref) && flags.ref.length > 0 ? { refs: flags.ref } : {}),
      ...(Array.isArray(flags.supersede) && flags.supersede.length > 0 ? { supersede: flags.supersede } : {}),
      ...(flags.reason !== undefined ? { reason: flags.reason } : {}),
      ...(flags.baselineFork !== undefined ? { baselineForkId: flags.baselineFork } : {}),
      ...(flags.comparison !== undefined ? { comparison: readComparison(flags.comparison) } : {}),
    };
    return await runWrite('merge.propose', payload, { requestKind: 'merge.propose' });
  }

  // ---------------- 只读 ----------------
  const config = await loadCfg();
  if (sub === 'list') {
    if (flags._.length > 0) throw new UsageError('fork list 不接受位置参数');
    const info = readWorkspaceInfo(ws);
    const records = projectForks(info.events);
    const views = records.map((r) => forkView(ws, config, r, info.events));
    if (json) {
      process.stdout.write(`${JSON.stringify({ workspace: ws, forks: views.map((v) => ({ ...v, budgetLine: budgetText(v.budget, v.usage) })) }, null, 2)}\n`);
    } else {
      if (views.length === 0) process.stdout.write('（无 fork）\n');
      for (const v of views) process.stdout.write(`${renderStatusLine(v)} mission=${(v.mission ?? '').slice(0, 60)}\n`);
    }
    return 0;
  }
  if (sub === 'status') {
    if (flags._.length !== 1) throw new UsageError('fork status 需要且只接受一个 forkId');
    const info = readWorkspaceInfo(ws);
    const record = getForkRecord(info.events, flags._[0]);
    if (!record || !record.created) {
      process.stderr.write(`找不到 fork：${flags._[0]}\n`);
      return 1;
    }
    let eventsLimit = 20;
    if (flags.events !== undefined) {
      eventsLimit = posInt(flags.events, '--events');
      if (eventsLimit > 100) eventsLimit = 100;
    }
    const view = forkView(ws, config, record, info.events, { eventsLimit });
    if (json) process.stdout.write(`${JSON.stringify({ ...view, budgetLine: budgetText(view.budget, view.usage), eventsLimit }, null, 2)}\n`);
    else {
      process.stdout.write(`${renderStatusLine(view)}\n`);
      if (view.resultSummary) process.stdout.write(`result: ${String(view.resultSummary).split('\n').slice(0, 3).join(' ')}\n`);
      if (view.recentEvents && Object.keys(view.recentEvents).length) process.stdout.write(`recent: ${JSON.stringify(view.recentEvents)}\n`);
    }
    return 0;
  }
  if (sub === 'watch') {
    if (flags._.length !== 1) throw new UsageError('fork watch 需要且只接受一个 forkId');
    const interval = flags.interval !== undefined ? posInt(flags.interval, '--interval') : 1000;
    const info = readWorkspaceInfo(ws);
    if (!getForkRecord(info.events, flags._[0])) {
      process.stderr.write(`找不到 fork：${flags._[0]}\n`);
      return 1;
    }
    let interrupted = false;
    const onSig = () => {
      interrupted = true;
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    try {
      for (;;) {
        if (interrupted) return 130;
        const inf = inspectLedger({ dir: path.join(ws, '.rsi') });
        if (inf.errors.length > 0) {
          process.stderr.write(`账本损坏：${inf.errors[0]}\n`);
          return 1;
        }
        const rec = getForkRecord(inf.events, flags._[0]);
        if (!rec) {
          process.stderr.write(`找不到 fork：${flags._[0]}\n`);
          return 1;
        }
        const view = forkView(ws, config, rec, inf.events, { eventsLimit: 5 });
        if (json) process.stdout.write(`${JSON.stringify({ ...view, budgetLine: budgetText(view.budget, view.usage) })}\n`);
        else process.stdout.write(`${new Date().toISOString()} ${renderStatusLine(view)}\n`);
        await new Promise((r) => setTimeout(r, interval));
      }
    } finally {
      process.removeListener('SIGINT', onSig);
      process.removeListener('SIGTERM', onSig);
    }
  }
  if (sub === 'show') {
    if (flags._.length !== 1) throw new UsageError('fork show 需要且只接受一个 forkId');
    const info = readWorkspaceInfo(ws);
    const record = getForkRecord(info.events, flags._[0]);
    if (!record || !record.created) {
      process.stderr.write(`找不到 fork：${flags._[0]}\n`);
      return 1;
    }
    const forkDir = path.join(forkRootFor(ws, config), record.forkId);
    const child = readChildState(forkDir, record.createdData);
    const view = forkStatusView(record, child.childInfo, child.status, { eventsLimit: 20 });
    const parentEvents = info.events.filter((e) => e.data?.forkId === record.forkId || e.data?.mergeId && false);
    const out = {
      fork: view,
      budgetLine: budgetText(view.budget, view.usage),
      parentEvents: parentEvents.map((e) => ({ seq: e.seq, id: e.id, type: e.type, ts: e.ts, data: flags.full ? e.data : undefined })),
      ...(flags.full
        ? {
            child: {
              workspacePath: child.childWs,
              ledgerId: child.childInfo.ledgerId ?? null,
              workspaceId: child.childInfo.workspaceId ?? null,
              head: child.childInfo.head,
              errors: child.childInfo.errors,
              events: (child.childInfo.events ?? []).map((e) => ({ seq: e.seq, id: e.id, type: e.type, ts: e.ts, summary: e.type, runId: e.runId, sessionId: e.sessionId })),
            },
            manifest: (() => {
              try {
                return JSON.parse(fs.readFileSync(path.join(forkDir, 'snapshot', 'manifest.json'), 'utf8'));
              } catch {
                return null;
              }
            })(),
          }
        : {}),
    };
    if (json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else {
      process.stdout.write(`${renderStatusLine(view)}\n`);
      if (view.resultSummary) process.stdout.write(`result: ${String(view.resultSummary).split('\n').slice(0, 5).join(' ')}\n`);
      process.stdout.write(`parentEvents=${parentEvents.length} childEvents=${child.childInfo.events?.length ?? 0}\n`);
    }
    return 0;
  }
  if (sub === 'merge.list') {
    const info = readWorkspaceInfo(ws);
    let merges = mergeEvents(info.events);
    if (flags.fork) merges = merges.filter((m) => m.forkId === flags.fork);
    if (json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            merges: merges.map((m) => ({
              mergeId: m.mergeId,
              forkId: m.forkId,
              status: m.adopted ? 'adopted' : m.rejected ? 'rejected' : 'open',
              target: m.proposed?.data?.target ?? null,
              reason: m.rejected?.data?.reason ?? null,
              adoptedRefs: m.adopted?.data?.adoptedRefs ?? [],
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      if (merges.length === 0) process.stdout.write('（无 merge）\n');
      for (const m of merges) {
        const status = m.adopted ? 'adopted' : m.rejected ? `rejected(${m.rejected.data?.reason ?? ''})` : 'open';
        process.stdout.write(`${m.mergeId} fork=${m.forkId} status=${status} target=${JSON.stringify(m.proposed?.data?.target ?? null)}\n`);
      }
    }
    return 0;
  }
  if (sub === 'compare') {
    if (flags._.length !== 2) throw new UsageError('fork compare 需要两个 forkId');
    const info = readWorkspaceInfo(ws);
    const [aId, bId] = flags._;
    const recA = getForkRecord(info.events, aId);
    const recB = getForkRecord(info.events, bId);
    if (!recA || !recA.created || !recB || !recB.created) {
      process.stderr.write(`找不到 fork：${!recA?.created ? aId : bId}\n`);
      return 1;
    }
    const warnings = [];
    if ((recA.createdData?.mission ?? '') !== (recB.createdData?.mission ?? '')) warnings.push('mission 不一致');
    const ba = recA.createdData?.budget ?? {};
    const bb = recB.createdData?.budget ?? {};
    if (JSON.stringify(ba) !== JSON.stringify(bb)) warnings.push('budget 不一致');
    if (JSON.stringify(recA.createdData?.globalHeadRef ?? null) !== JSON.stringify(recB.createdData?.globalHeadRef ?? null)) warnings.push('globalHeadRef 不一致');
    const ca = recA.createdData?.config?.configSha ?? recA.createdData?.configSha ?? null;
    const cb = recB.createdData?.config?.configSha ?? recB.createdData?.configSha ?? null;
    if (ca !== cb) warnings.push('configSha 不一致');
    if ((recA.createdData?.promptSetSha ?? null) !== (recB.createdData?.promptSetSha ?? null)) warnings.push('promptSetSha 不一致');
    const ma = childMetrics(ws, config, recA);
    const mb = childMetrics(ws, config, recB);
    const comparison = {
      baselineForkId: recA.createdData?.baseline ? aId : recB.createdData?.baseline ? bId : recA.createdData?.experiment?.role === 'baseline' ? aId : null,
      a: { forkId: aId, ...ma },
      b: { forkId: bId, ...mb },
      warnings,
    };
    if (json) process.stdout.write(`${JSON.stringify(comparison, null, 2)}\n`);
    else {
      process.stdout.write(`A ${aId}: status=${ma.status} childRun=${ma.childRunStatus} turns=${ma.turns} actions=${ma.actions} tokens=${ma.tokens} wallClockMs=${ma.wallClockMs} verify=${ma.verificationPassed}/${ma.verificationRejected}\n`);
      process.stdout.write(`B ${bId}: status=${mb.status} childRun=${mb.childRunStatus} turns=${mb.turns} actions=${mb.actions} tokens=${mb.tokens} wallClockMs=${mb.wallClockMs} verify=${mb.verificationPassed}/${mb.verificationRejected}\n`);
      if (warnings.length) process.stdout.write(`告警：${warnings.join('；')}\n`);
    }
    return 0;
  }
  throw new UsageError(`未知子命令：${sub}`);
}

export { FORK_USAGE };
