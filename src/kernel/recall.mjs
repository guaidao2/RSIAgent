// M1b 召回：无向量库的确定性关键词/标签/工具/错误签名/模式/层检索，有界输出。
// 契约：docs/m1b-contract.md §7。
import fs from 'node:fs';
import path from 'node:path';
import { sha256Tag } from './ledger.mjs';
import { projectExperienceState, projectToolView, experienceMatchesModes } from './civilization.mjs';
import { projectClaims } from './claims.mjs';
import { scanMemory, latestMemorySnapshot } from './memory.mjs';
import { normalizeErrorLine, errorSigFor } from './signature.mjs';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function usageError(message) {
  const err = new Error(message);
  err.name = 'UsageError';
  err.code = 'USAGE';
  return err;
}

function truncateChars(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : s;
}

function firstLine(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .find((l) => l.trim() !== '')
    ?.trim() ?? '';
}

const INDEXED_EVENT_TYPES = new Set([
  'action.registered',
  'action.executed',
  'tool.invoked',
  'verification.verdict',
  'change.proposed',
  'change.adopted',
  'change.rejected',
  'human.hint',
  'human.veto',
  'prompt.applied',
  'memory.updated',
  'boot.digest',
]);

function eventText(ev, ctx) {
  const d = ev.data ?? {};
  switch (ev.type) {
    case 'action.registered': {
      const cmd = String(d.args?.command ?? '');
      return { title: `${d.actionId ?? '?'} bash`, body: `command: ${cmd}`, command: cmd, toolName: null };
    }
    case 'action.executed': {
      const reg = ctx.registeredByAction.get(d.actionId);
      const cmd = String(reg?.data?.args?.command ?? '');
      const parts = [
        `actionId ${d.actionId ?? '?'}`,
        `outcome=${d.outcome ?? ''}`,
        `exitCode=${d.exitCode ?? 'null'}`,
        cmd ? `command: ${cmd}` : '',
        d.error ? `error: ${d.error}` : '',
        d.preview?.stderrHead ? `stderr: ${firstLine(d.preview.stderrHead)}` : '',
        d.preview?.stdoutHead ? `stdout: ${firstLine(d.preview.stdoutHead)}` : '',
      ];
      return {
        title: `${d.actionId ?? '?'} outcome=${d.outcome ?? '?'}`,
        body: parts.filter(Boolean).join('\n'),
        command: cmd,
        toolName: null,
        errorSig: d.errorSig ?? null,
        errorContext: { tool: 'bash', outcome: d.outcome ?? 'completed', exitCode: d.exitCode ?? null },
      };
    }
    case 'tool.invoked':
      return {
        title: `${d.tool ?? '?'}@${d.version ?? '?'} outcome=${d.outcome ?? '?'}`,
        body: `tool: ${d.tool ?? ''} version=${d.version ?? ''} outcome=${d.outcome ?? ''} exitCode=${d.exitCode ?? 'null'} verdict=${d.actionVerdict ?? 'null'}`,
        toolName: d.tool ?? null,
        errorSig: d.errorSig ?? null,
        errorContext: { tool: d.tool ?? 'tool', outcome: d.outcome ?? 'completed', exitCode: d.exitCode ?? null },
      };
    case 'verification.verdict':
      return { title: `${d.verificationId ?? '?'} verdict=${d.verdict ?? '?'}`, body: `verdict=${d.verdict ?? ''}${d.reason ? ` reason=${d.reason}` : ''}`, toolName: null };
    case 'change.proposed':
      return { title: `change.proposed ${d.changeId ?? '?'}`, body: `change ${d.changeId ?? ''} target=${JSON.stringify(d.target ?? {})} kind=${d.kind ?? ''}`, toolName: d.target?.kind === 'tool' ? d.target?.name ?? null : null };
    case 'change.adopted':
      return { title: `change.adopted ${d.changeId ?? '?'}`, body: `change ${d.changeId ?? ''} tool=${d.tool ?? ''} version=${d.version ?? ''} stage=${d.stage ?? ''} oracleMet=${d.oracleMet}`, toolName: d.tool ?? null };
    case 'change.rejected':
      return { title: `change.rejected ${d.changeId ?? '?'}`, body: `change ${d.changeId ?? ''} reason=${d.reason ?? ''}`, toolName: d.tool ?? null };
    case 'human.hint':
      return { title: `human.hint [${d.kind ?? 'directive'}]`, body: String(d.text ?? ''), toolName: null };
    case 'human.veto':
      return { title: `human.veto ${d.commandId ?? '?'}`, body: `target=${JSON.stringify(d.target ?? {})} reason=${d.reason ?? ''}`, toolName: null };
    case 'prompt.applied':
      return { title: `prompt.applied ${d.action ?? ''} ${d.section ?? ''} ${d.changeId ?? ''}`, body: `change ${d.changeId ?? ''} section=${d.section ?? ''} action=${d.action ?? ''} state=${d.state ?? 'null'}`, toolName: null };
    case 'memory.updated':
      return {
        title: `memory.updated ${d.snapshotId ?? '?'}`,
        body: `snapshot ${d.snapshotId ?? ''} files=${Array.isArray(d.files) ? d.files.map((f) => f.path).join(',') : ''} reason=${d.reason ?? ''}`,
        toolName: null,
      };
    case 'boot.digest':
      return {
        title: `boot.digest ledgerHead=${d.ledgerHead?.seq ?? '?'} global=${d.globalStatus ?? '?'}`,
        body: `schema=${d.schema ?? ''} ledgerHead=${JSON.stringify(d.ledgerHead ?? null)} globalHead=${JSON.stringify(d.globalHead ?? null)} promptSetSha=${d.promptSetSha ?? ''} bytes=${d.bytes ?? ''} truncated=${d.truncated ?? false}`,
        toolName: null,
      };
    default:
      return { title: ev.type, body: '', toolName: null };
  }
}

/** 解析查询串：空白/标点切词，连续 CJK 串 2-gram，去重。 */
export function parseQuery(query) {
  const terms = new Set();
  const s = String(query ?? '').toLowerCase().trim();
  if (!s) return [];
  for (const part of s.split(/[\s\p{P}\p{S}]+/u)) {
    if (!part) continue;
    for (const m of part.matchAll(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g)) {
      const cps = [...m[0]];
      if (cps.length === 1) terms.add(cps[0]);
      for (let i = 0; i + 1 < cps.length; i += 1) terms.add(cps[i] + cps[i + 1]);
    }
    for (const seg of part.split(/[^\p{L}\p{N}_]+/u)) {
      if (!seg) continue;
      if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(seg)) continue;
      terms.add(seg);
    }
  }
  return [...terms];
}

function buildCorpus({ ws, events, config, activeModes, globalLayer }) {
  const items = [];
  const expState = projectExperienceState(events, { ws, globalLayer });
  for (const e of expState.experiences) {
    items.push({
      kind: 'experience',
      id: e.experienceId,
      layer: e.layer,
      title: e.title,
      text: e.text,
      snippetText: e.text,
      tags: e.tags,
      modes: e.modes,
      createdAt: e.createdAt,
      evidenceIds: e.evidenceIds,
      refs: e.refs,
      state: e.state,
      toolName: e.refs?.tool ?? null,
      raw: e,
    });
  }
  for (const c of projectClaims(events, { ws })) {
    items.push({
      kind: 'claim',
      id: c.claimId,
      layer: 'workspace',
      title: c.text,
      text: c.text,
      snippetText: c.text,
      tags: [],
      modes: undefined,
      createdAt: c.createdAt ?? null,
      evidenceIds: c.evidenceIds,
      refs: { intentId: c.intentId ?? null, actions: c.actionIds, ...(c.refs ?? {}) },
      state: c.state,
      toolName: c.refs?.tool ?? null,
    });
  }
  const toolView = projectToolView(events, { ws, activeModes, globalLayer });
  for (const t of toolView.tools) {
    items.push({
      kind: 'tool',
      id: t.name,
      layer: t.layer,
      title: `${t.name}@${t.version ?? '?'} state=${t.state}`,
      text: `${t.description ?? ''}\n${t.usage ?? ''}`.trim(),
      snippetText: `${t.description ?? ''} ${t.usage ?? ''}`.trim(),
      tags: [t.name],
      modes: t.modes,
      createdAt: null,
      evidenceIds: [],
      refs: { tool: t.name, version: t.version, state: t.state },
      state: t.state,
      toolName: t.name,
    });
  }
  // 项目记忆当前文件
  const memCfg = config?.civilization?.memory ?? {};
  const memScan = scanMemory(ws, memCfg, { withText: true });
  const latestMem = latestMemorySnapshot(events);
  for (const f of memScan.files) {
    items.push({
      kind: 'memory',
      id: f.path,
      layer: 'workspace',
      title: f.path,
      text: f.text,
      snippetText: firstLine(f.text) || f.text,
      tags: [f.path],
      modes: undefined,
      createdAt: latestMem?.ts ?? null,
      evidenceIds: [],
      refs: { memory: f.path, sha256: f.sha256 },
      state: 'unverified',
    });
  }
  // 事件切片
  const registeredByAction = new Map();
  for (const ev of events) {
    if (ev.type === 'action.registered' && !registeredByAction.has(ev.data?.actionId)) registeredByAction.set(ev.data?.actionId, ev);
  }
  for (const ev of events) {
    if (!INDEXED_EVENT_TYPES.has(ev.type)) continue;
    const tx = eventText(ev, { registeredByAction });
    const kind = ev.type === 'action.registered' || ev.type === 'action.executed' ? 'action' : 'event';
    items.push({
      kind,
      eventType: ev.type,
      id: ev.id,
      layer: 'workspace',
      title: tx.title,
      text: tx.body,
      snippetText: tx.body,
      tags: [],
      modes: undefined,
      createdAt: ev.ts,
      evidenceIds: [],
      refs: {},
      state: 'event',
      toolName: tx.toolName ?? null,
      command: tx.command ?? null,
      errorSig: tx.errorSig ?? null,
      errorContext: tx.errorContext ?? null,
      raw: ev,
    });
  }
  return items;
}

function itemSearchFields(item) {
  return {
    title: String(item.title ?? '').toLowerCase(),
    tags: (Array.isArray(item.tags) ? item.tags : []).join(' ').toLowerCase(),
    toolName: String(item.toolName ?? '').toLowerCase(),
    refs: JSON.stringify(item.refs ?? {}).toLowerCase(),
    body: String(item.text ?? '').toLowerCase(),
  };
}

function scoreItem(item, terms, fields) {
  let score = 0;
  for (const t of terms) {
    let hit = 0;
    if (fields.title.includes(t)) hit += 5;
    if (fields.tags.includes(t)) hit += 4;
    if (fields.toolName && fields.toolName.includes(t)) hit += 4;
    if (fields.refs.includes(t)) hit += 3;
    if (fields.body.includes(t)) hit += 1;
    if (hit === 0) return null;
    score += hit;
  }
  return score;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function commandContainsTool(command, tool) {
  if (typeof command !== 'string' || !command) return false;
  return new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegex(tool)}([^A-Za-z0-9_-]|$)`).test(command);
}

function hitFromItem(item, { snippetChars, score, full = false }) {
  const hit = {
    kind: item.kind,
    id: item.id,
    layer: item.layer,
    title: String(item.title ?? ''),
    snippet: truncateChars(item.snippetText ?? item.text ?? '', snippetChars),
    score,
    createdAt: item.createdAt ?? null,
    modes: item.modes ?? null,
    tags: Array.isArray(item.tags) ? item.tags : [],
    evidenceIds: Array.isArray(item.evidenceIds) ? item.evidenceIds : [],
    refs: item.refs ?? {},
    state: item.state ?? null,
  };
  if (item.errorSig) hit.errorSig = item.errorSig;
  if (full && item.kind === 'experience' && item.raw) {
    hit.text = item.raw.text;
    hit.evidenceIds = item.raw.evidenceIds;
    hit.refs = item.raw.refs;
    hit.modes = item.raw.modes;
  }
  if (full && (item.kind === 'event' || item.kind === 'action') && item.raw) {
    hit.eventType = item.eventType;
    hit.data = item.raw.data;
  }
  if (full && item.kind === 'memory') hit.text = item.text;
  return hit;
}

/**
 * 执行召回。args: {query, kind, layer, modes[], allModes, tool, errorSig, since, until, id, limit}
 * 返回 {payload, hits}；不写文件。无效参数抛 code=USAGE。
 */
export function runRecall({ ws, events, config, activeModes, globalLayer, args = {} }) {
  const recallCfg = config?.civilization?.recall ?? { limit: 20, maxLimit: 100, maxBytes: 8192, snippetChars: 200 };
  const snippetChars = recallCfg.snippetChars;
  const maxLimit = recallCfg.maxLimit;
  let limit = args.limit === undefined ? recallCfg.limit : args.limit;
  if (!Number.isInteger(limit) || limit < 1) throw usageError('--limit 必须是正整数');
  if (limit > maxLimit) limit = maxLimit;

  const sinceMs = args.since !== undefined ? Date.parse(args.since) : null;
  const untilMs = args.until !== undefined ? Date.parse(args.until) : null;
  if (args.since !== undefined && Number.isNaN(sinceMs)) throw usageError(`--since 不是合法时间：${args.since}`);
  if (args.until !== undefined && Number.isNaN(untilMs)) throw usageError(`--until 不是合法时间：${args.until}`);

  const kind = args.kind ?? 'all';
  if (!['experience', 'claim', 'tool', 'memory', 'event', 'action', 'all'].includes(kind)) throw usageError(`--kind 不支持：${kind}`);
  const layer = args.layer ?? 'all';
  if (!['workspace', 'global', 'all'].includes(layer)) throw usageError(`--layer 不支持：${layer}`);

  const terms = args.id ? [] : parseQuery(args.query ?? '');
  const filters = {
    kind,
    layer,
    tool: args.tool ?? null,
    errorSig: args.errorSig ?? null,
    since: args.since ?? null,
    until: args.until ?? null,
    id: args.id ?? null,
    mode: Array.isArray(args.modes) && args.modes.length > 0 ? args.modes : null,
    allModes: Boolean(args.allModes),
  };

  // 模式过滤集合
  let filterModes = Array.isArray(activeModes) ? activeModes : [];
  if (filters.mode) filterModes = filters.mode;
  const allModes = filters.allModes;

  // 错误签名目标
  let sigHash = null;
  let sigNormalized = null;
  if (filters.errorSig !== null) {
    if (/^sha256:[0-9a-f]{64}$/.test(filters.errorSig)) sigHash = filters.errorSig;
    else sigNormalized = normalizeErrorLine(filters.errorSig, { workspace: ws });
  }

  // --mode 覆盖 / --all-modes 需在构建语料（工具视图）前生效，否则工具项会按启动模式被提前过滤。
  const corpusModes = allModes ? null : filters.mode ?? (Array.isArray(activeModes) ? activeModes : []);
  let items = buildCorpus({ ws, events, config, activeModes: corpusModes, globalLayer });

  const passFilters = (item) => {
    if (filters.kind !== 'all') {
      if (filters.kind === 'event') {
        if (item.kind !== 'event' && item.kind !== 'action') return false;
      } else if (item.kind !== filters.kind) return false;
    }
    if (filters.layer !== 'all' && item.layer !== filters.layer) return false;
    if (!allModes && Array.isArray(item.modes) && item.modes.length > 0) {
      if (!item.modes.some((m) => filterModes.includes(m))) return false;
    }
    if (filters.tool !== null) {
      if (item.kind === 'tool' || item.kind === 'experience' || item.kind === 'claim') {
        if (item.toolName !== filters.tool) return false;
      } else if (item.kind === 'action') {
        if (!commandContainsTool(item.command, filters.tool)) return false;
      } else if (item.kind === 'event' && item.eventType === 'tool.invoked') {
        if (item.toolName !== filters.tool) return false;
      } else return false;
    }
    if (filters.errorSig !== null) {
      if (!item.errorSig) return false;
      let ok = sigHash !== null && item.errorSig === sigHash;
      if (!ok && sigNormalized !== null && item.errorContext) {
        const computed = errorSigFor({ ...item.errorContext, normalized: sigNormalized });
        if (computed === item.errorSig) ok = true;
      }
      if (!ok) return false;
    }
    if (sinceMs !== null || untilMs !== null) {
      const t = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
      if (Number.isNaN(t)) return false;
      if (sinceMs !== null && !(t >= sinceMs)) return false;
      if (untilMs !== null && !(t < untilMs)) return false;
    }
    return true;
  };

  // --id：单条完整记录，不按关键词过滤
  if (args.id) {
    const item = items.find((x) => x.id === args.id);
    const hits = [];
    if (item && passFilters(item)) {
      const hit = hitFromItem(item, { snippetChars: Math.max(snippetChars, 100000), score: 0, full: true });
      if (item.kind === 'event' && item.raw) hit._rawSize = JSON.stringify(item.raw.data ?? {}).length;
      hits.push(hit);
    }
    const payload = {
      query: '',
      filters,
      activeModes: Array.isArray(activeModes) ? activeModes : [],
      layerStatus: globalLayer?.status ?? 'empty',
      total: hits.length,
      returned: hits.length,
      truncated: false,
      hits,
    };
    return boundRecallPayload(payload, recallCfg.maxBytes);
  }

  const filtered = items.filter(passFilters);

  const layerRank = (l) => (l === 'workspace' ? 0 : l === 'fork' ? 1 : 2);
  const scored = [];
  for (const item of filtered) {
    let score = 0;
    if (terms.length > 0) {
      const s = scoreItem(item, terms, itemSearchFields(item));
      if (s === null) continue;
      score = s;
    }
    scored.push({ item, score });
  }
  scored.sort((a, b) => {
    if (terms.length > 0 && a.score !== b.score) return b.score - a.score;
    if (layerRank(a.item.layer) !== layerRank(b.item.layer)) return layerRank(a.item.layer) - layerRank(b.item.layer);
    const ca = a.item.createdAt ?? '';
    const cb = b.item.createdAt ?? '';
    if (ca !== cb) return ca < cb ? 1 : -1;
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  });
  const total = scored.length;
  const selected = scored.slice(0, limit);
  const hits = selected.map(({ item, score }) => hitFromItem(item, { snippetChars, score }));
  const payload = {
    query: String(args.query ?? ''),
    filters,
    activeModes: Array.isArray(activeModes) ? activeModes : [],
    layerStatus: globalLayer?.status ?? 'empty',
    total,
    returned: hits.length,
    truncated: false,
    hits,
  };
  return boundRecallPayload(payload, recallCfg.maxBytes);
}

/** 按 maxBytes 收紧 hits（保证 JSON 输出有界）；total 保持全量计数。 */
export function boundRecallPayload(payload, maxBytes) {
  const original = payload.hits.slice();
  let returned = original.length;
  for (;;) {
    payload.hits = original.slice(0, returned);
    payload.returned = returned;
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= maxBytes) break;
    if (returned === 0) {
      // 单条都超限：保留第一条但把 snippet 再收紧
      if (original.length > 0) {
        payload.hits = [original[0]];
        payload.returned = 1;
        payload.truncated = true;
        const hit = { ...original[0] };
        if (typeof hit.data !== 'undefined') {
          const raw = JSON.stringify(hit.data);
          if (raw.length > 200) {
            hit.data = `${raw.slice(0, 200)}…[truncated]`;
            payload.hits = [hit];
          }
        }
        if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= maxBytes) break;
        hit.snippet = truncateChars(hit.snippet ?? '', 40);
        payload.hits = [hit];
        if (Buffer.byteLength(JSON.stringify(payload), 'utf8') <= maxBytes) break;
        payload.hits = [];
        payload.returned = 0;
      }
      payload.truncated = true;
      break;
    }
    returned -= 1;
    payload.truncated = true;
  }
  return { payload, hits: payload.hits };
}

/** 文本输出（有界）。返回 {text, truncated, returned}。 */
export function renderRecallText(payload, maxBytes) {
  const header = `recall total=${payload.total} returned=${payload.returned} truncated=${payload.truncated} layerStatus=${payload.layerStatus}`;
  if (payload.total === 0) return { text: `${header}\n无结果\n`, truncated: false, returned: 0 };
  const allLines = [header];
  for (const h of payload.hits) {
    let line = `[${h.kind}] ${h.id} layer=${h.layer} | ${h.title}`;
    if (h.snippet) line += ` | ${h.snippet}`;
    if (h.state) line += ` | state=${h.state}`;
    allLines.push(line);
  }
  let text = `${allLines.join('\n')}\n`;
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: payload.truncated, returned: payload.hits.length };
  let rows = allLines.slice(0, 1);
  for (let i = 1; i < allLines.length; i += 1) {
    const candidate = `${[...rows, allLines[i]].join('\n')}\n[truncated ...]\n`;
    if (Buffer.byteLength(candidate, 'utf8') > maxBytes) break;
    rows.push(allLines[i]);
  }
  text = `${rows.join('\n')}\n[truncated ...]\n`;
  return { text, truncated: true, returned: rows.length - 1 };
}

export { sha256Tag, fs, path, isPlainObject, experienceMatchesModes };
