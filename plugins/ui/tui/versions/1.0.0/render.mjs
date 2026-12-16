// 纯渲染器（M1e TUI）：按键/数据/刷新与绘制分离；所有边框/截断/颜色集中在这里。
// 输出行均为 LF、行尾无空格、显示宽度 ≤ width；snapshot/--color never 时无任何 ANSI。
import { createTheme } from './theme.mjs';
import { padToWidth, truncateToWidth, truncateAnsiToWidth, stringWidth, wrapToWidth, sanitizeText } from './width.mjs';
import { formatBudgetLine, formatDuration } from './views.mjs';

const TABS = [
  ['overview', '总面板'],
  ['actions', '动作'],
  ['events', '事件'],
  ['sessions', '会话'],
  ['civilization', '文明'],
  ['tools', '工具'],
  ['boot', 'boot'],
  ['fork', 'Fork'],
  ['plugins', '插件'],
  ['settings', '设置'],
];

function borderGlyphs(unicode) {
  return unicode
    ? { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' }
    : { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|' };
}

/** 画一个面板；返回恰好 width 宽度的文本行数组。 */
export function box({ title = '', lines = [], width, theme, unicode = false }) {
  const g = borderGlyphs(unicode);
  const w = Math.max(4, width);
  const inner = w - 2;
  let out = [];
  const titleText = truncateToWidth(` ${title} `, Math.max(0, inner - 2));
  const titleW = stringWidth(titleText);
  const label = theme.enabled && title ? theme.accent(titleText) : titleText;
  const fill = Math.max(0, inner - titleW - 1);
  const top = `${g.tl}${g.h}${label}${g.h.repeat(fill)}${theme.enabled ? theme.border(g.tr) : g.tr}`;
  out.push(top);
  for (const raw of lines) {
    const text = padToWidth(truncateToWidth(raw, inner - 2), inner - 2);
    const left = theme.enabled ? theme.border(g.v) : g.v;
    const right = theme.enabled ? theme.border(g.v) : g.v;
    out.push(`${left} ${text} ${right}`);
  }
  const bottom = `${g.bl}${g.h.repeat(inner)}${g.br}`;
  out.push(theme.enabled ? theme.border(bottom) : bottom);
  return out;
}

function statusLines(model, width) {
  const m = model.model;
  const modelText = m ? `${m.provider}/${m.model} (ctx ${m.contextWindow ?? '?'} / out ${m.maxOutputTokens ?? '?'}${m.vision ? ' / vision' : ''})` : '（无模型配置）';
  const line1 = `${model.product} v${model.version} · ${model.workspaceName} · ${modelText} · ${model.nowText}`;
  let line2;
  if (!model.configured) {
    line2 = '尚未配置模型 · 按 s 设置（或 /settings）';
  } else {
    const parts = [];
    const r = model.run;
    if (r) parts.push(`run ${r.status}${r.reason ? `(${r.reason})` : ''}`);
    else parts.push('空闲');
    const b = model.budget;
    if (b) {
      if (b.infinite) parts.push(`预算 ∞(unlimited) turns用 ${b.used.turns} actions用 ${b.used.actions} 墙钟 ${formatDuration(b.used.wallClockMs)} tokens ${b.used.tokens}`);
      else parts.push(`预算 ${b.mode} turns ${b.used.turns}/${b.maxTurns} actions ${b.used.actions}/${b.maxActions} 墙钟 ${formatDuration(b.used.wallClockMs)}/${formatDuration(b.wallClockMs)} tokens ${b.used.tokens}`);
    }
    const pu = model.plugins?.active;
    const activeUiLabel = pu ? `${pu.plugin}@${pu.version} ${pu.layer}/${pu.state}` : `tui@${model.plugins?.builtin?.version ?? '1.0.0'} builtin/stable`;
    const selfUiLabel = model.ui?.selfLabel || activeUiLabel;
    parts.push(model.ui?.fallbackFrom ? `UI 回退自 ${model.ui.fallbackFrom}` : `UI ${activeUiLabel}`);
    if (model.configWarnings.length > 0) parts.push(`配置告警 ${model.configWarnings.length}`);
    if (model.configMissing.length > 0) parts.push(`缺失 ${model.configMissing.join(',')}`);
    line2 = parts.join(' · ');
  }
  return [line1, line2];
}

function recoveryLine(model) {
  const r = model.restore;
  if (model.pendingSessionNew) return '新会话 · 输入目标后 Enter 创建（session.new）';
  if (!r) return null;
  if (r.mode === 'error' && r.error) return `恢复错误：${r.error.message}`;
  if (r.mode === 'restore' && r.sessionId) {
    const last = r.lastRun;
    const time = last?.reason || (typeof last?.endedAt === 'string' ? `${last.endedAt.slice(11, 19)}Z` : '?');
    const bootSrc = r.bootDigest?.source === 'boot.digest' ? `boot.digest(seq ${r.bootDigest.seq ?? '?'})` : '旧账本摘要（无 boot digest）';
    const b = r.budget;
    const btxt = b ? (b.mode === 'unlimited' ? '预算∞' : '预算有限') : '预算-';
    return `已恢复 ${r.sessionId}·上次 run ${last?.status ?? '?'}/${time}·unknown ${r.unknownActions.length}·开放 intent ${r.openIntents.length}·工具 ${r.tools.length}·${btxt}·${bootSrc}${r.closed ? '·已关闭（只读）' : ''}`;
  }
  if (r.mode === 'new') return '新会话 · 输入消息后 Enter 开始（session.new）';
  return null;
}

function recoveryHint(model) {
  const r = model.restore;
  if (r && r.mode === 'error' && r.error) return '下一步：按 r 重试 / 用 /sessions 选择会话 / 确认后 /new 新建（不写账本）';
  return null;
}

function actionSymbol(a) {
  if (a.unknown) return '○';
  if (a.outcome === 'cancelled') return '×';
  if (a.outcome === 'completed' && (a.verdict === 'met' || a.verdict === 'unjudged' || a.verdict === null)) return a.verdict === 'unjudged' ? '◐' : '✓';
  if (a.outcome === 'internal_error' || a.outcome === 'failed' || a.outcome === 'timeout') return '!';
  return '×';
}

function actionLine(a) {
  const bits = [];
  if (a.unknown) bits.push('待恢复');
  if (a.outcome) bits.push(`${a.outcome}${a.exitCode !== null && a.exitCode !== undefined ? `/${a.exitCode}` : ''}`);
  if (a.verdict) bits.push(a.verdict);
  if (Number.isFinite(a.durationMs)) bits.push(`${a.durationMs}ms`);
  if (a.errorKind) bits.push(a.errorKind);
  const suffix = bits.length > 0 ? ` [${bits.join(' ')}]` : '';
  const turn = Number.isInteger(a.turn) ? `t${a.turn} ` : '';
  return `${actionSymbol(a)} ${turn}${a.label}${suffix}`;
}

function actionsLines(model, limit) {
  const list = model.actions.slice(-limit);
  if (list.length === 0) return ['无动作 · 运行 rsi run --goal … 或输入 /new <goal>'];
  return list.map(actionLine);
}

function evidenceLines(model, limit = 6) {
  const evs = model.evidence.slice(-limit);
  if (evs.length === 0) return ['（无）'];
  return evs.map((e) => {
    const sha = String(e.sha256 ?? '').replace(/^sha256:/, '').slice(0, 10);
    const img = e.image ? ` ${e.image.format} ${e.image.width}×${e.image.height}` : '';
    return `${e.evidenceId} ${e.kind ?? '?'} ${sha} ${e.bytes ?? 0}B${img}${e.sourcePath ? ` ${e.sourcePath}` : ''}`;
  });
}

function toolsLines(model) {
  // 用户明确要求：read_image 对所有模型都暴露，不再按 vision 隐藏；非视觉调用会得到明确失败文本。
  const out = ['bash · builtin', 'read_image · 内置（所有模型暴露）'];
  for (const t of model.tools) out.push(`${t.name}@${t.version ?? '?'} · ${t.state ?? '?'}`);
  return out;
}

function civLines(model) {
  const out = [];
  out.push(`模式: ${model.modes.length > 0 ? model.modes.join(',') : '（无）'}`);
  const exp = model.experiences.slice(-3);
  out.push(`经验: ${model.experiences.length > 0 ? exp.map((e) => `${e.title ?? e.experienceId ?? '?'}${e.state ? `(${e.state})` : ''}`).join('; ') : '（无）'}`);
  const cons = model.constraints.slice(-2);
  out.push(`约束: ${cons.length > 0 ? cons.map((h) => h.text).join('; ') : '（无）'}`);
  out.push(`开放 intent: ${model.intents.length > 0 ? model.intents.map((i) => `${i.intentId} ${i.title ?? ''}`).join('; ') : '（无）'}`);
  return out;
}

function pendingLines(model) {
  const out = [];
  if (model.pendingRequests.length === 0 && model.pendingHuman.length === 0 && model.unknownActions.length === 0) return ['（无）'];
  for (const p of model.pendingRequests) out.push(`请求 ${p.file} kind=${p.kind ?? '?'}`);
  for (const h of model.pendingHuman) out.push(`人类 ${h.kind ?? '?'} ${h.channel ?? '?'} ${h.source ?? ''} ${h.file}`);
  for (const u of model.unknownActions) out.push(`unknown ${u.actionId} ${u.label}`);
  return out;
}

function forkLines(model) {
  if (model.forks.length === 0) return ['（无 fork）'];
  const lines = model.forks.map((f) => {
    const b = f.budget ? (f.budget.mode === 'unlimited' ? '∞' : `limited ${f.budget.maxTurns ?? '?'}/${f.budget.maxActions ?? '?'}`) : '-';
    const extra = [];
    if (f.recoverable === true) extra.push('recoverable');
    if (f.recoverable === false) extra.push('non-recoverable');
    if (f.resumeCount > 0) extra.push(`resumeCount=${f.resumeCount}`);
    if (f.lastResumeReason) extra.push(`resume=${f.lastResumeReason}`);
    if (f.reason && f.status !== 'completed') extra.push(`reason=${f.reason}`);
    return `${f.forkId} [${f.status}${extra.length ? `(${extra.join(',')})` : ''}] 预算 ${b} · ${truncateToWidth(f.mission, 40)}`;
  });
  const pending = (model.merges ?? []).filter((m) => m.status === 'open');
  for (const m of pending.slice(0, 5)) lines.push(`merge ${m.mergeId} fork=${m.forkId} [open]`);
  return lines;
}

function pluginLines(model) {
  const p = model.plugins;
  if (!p) return ['（无）'];
  const out = [];
  out.push(`active: ${p.active ? `${p.active.plugin}@${p.active.version} ${p.active.layer}/${p.active.state}` : '（无）'}`);
  if (p.previousStable) out.push(`previousStable: ${p.previousStable.plugin}@${p.previousStable.version}`);
  out.push(`builtin: ${p.builtin.name}@${p.builtin.version}`);
  out.push(`注册表 revision=${p.registry.revision} sha=${String(p.registry.sha256 ?? '').slice(0, 12) || '-'}`);
  for (const q of p.quarantined) out.push(`quarantined: ${q.plugin}@${q.version} ${q.reason}`);
  return out;
}

function queueLines(model) {
  const q = model.queue.filter((x) => x && x.text && x.kind !== 'start');
  if (q.length === 0) return [];
  return q.slice(-3).map((x) => `${x.status === 'injected' ? '已注入' : '已排队'} · ${x.delivery === 'followup' ? 'follow-up' : 'steering'} · ${truncateToWidth(x.text, 80)}`);
}

function inputLines(model, width, snapshot) {
  const lines = [];
  for (const ql of queueLines(model)) lines.push(truncateToWidth(`队列: ${ql}`, width));
  if (model.flash?.text) lines.push(truncateToWidth(`${model.flash.kind === 'error' ? '! ' : '» '}${model.flash.text}`, width));
  let draft = '';
  if (model.input) {
    draft = typeof model.input === 'string' ? model.input : model.input.text ?? '';
  }
  const prompt = snapshot ? '> （只读快照）' : '> ';
  const text = snapshot ? prompt : prompt + draft;
  const wrapped = wrapToWidth(text, Math.max(4, width - 2)).slice(0, 3);
  if (snapshot) lines.push(...wrapped.map((l) => truncateToWidth(l, width)));
  else {
    const pad = ' '.repeat(2);
    for (const l of wrapped) lines.push(truncateToWidth(`${pad}${l}`, width));
  }
  if (model.ui.focused === 'panel') lines.push(truncateToWidth('焦点: 面板（Tab/Esc 返回输入框 · j/k PgUp/PgDn · f 过滤 · / 斜杠命令 · ? 帮助）', width));
  else lines.push(truncateToWidth('Enter steering · Alt+Enter follow-up · Ctrl-C 停止 run/清空/退出 · Tab 总面板 · ? 帮助', width));
  return lines;
}

/** 顶部面板标签条：每个标签与关闭按钮都带点击区域（x0/w 为显示列，0 基）。 */
function tabBar(model) {
  let text = '';
  const hits = [];
  for (const [id, label] of TABS) {
    const token = id === model.ui.tab ? `[${label}]` : ` ${label} `;
    hits.push({ x0: stringWidth(text), w: stringWidth(token), action: `tab:${id}` });
    text += token;
    text += ' ';
  }
  const close = '[✕ 关闭]';
  hits.push({ x0: stringWidth(text), w: stringWidth(close), action: 'close-panel' });
  text += close;
  return { text, hits };
}

function eventsLines(model, limit) {
  const evs = (model.events ?? []).slice(-limit);
  if (evs.length === 0) return ['（无事件）'];
  return evs.map((e) => `${e.seq} ${e.type}${e.data?.tool ? ` ${e.data.tool}` : e.data?.kind ? ` ${e.data.kind}` : ''}`);
}

function sessionLines(model) {
  if (model.sessionList.length === 0) return ['（无会话）'];
  return model.sessionList
    .slice()
    .reverse()
    .map((s) => `${s.sessionId === model.sessionId ? '●' : '○'} ${s.sessionId} ${s.closed ? '[closed]' : ''}${s.paused ? '[paused]' : ''} last=${s.lastRunStatus ?? '-'} · ${truncateToWidth(s.goal, 60)}`);
}

function settingsLines(model) {
  const s = model.settings;
  const out = [];
  if (!s) {
    out.push('设置（按 s 或输入 /settings 打开）');
    out.push(`当前：provider=${model.model?.provider ?? '-'} model=${model.model?.model ?? '-'} contextWindow=${model.model?.contextWindow ?? '-'} maxOutputTokens=${model.model?.maxOutputTokens ?? '-'}`);
    out.push(`预算：${model.budget ? (model.budget.infinite ? '∞ unlimited' : `limited ${model.budget.maxTurns}/${model.budget.maxActions}`) : '-'}`);
    out.push(model.ui.settingsReadOnly ? '快照/只读模式：设置页只读，禁用保存' : '打开后经 rsi config show/set --stdin-json 读写；密钥只走 stdin 且掩码');
    return out;
  }
  out.push(`provider: ${s.provider ?? '-'}  model: ${s.model ?? '-'}  baseUrl: ${s.baseUrl ?? '-'}`);
  out.push(`contextWindow: ${s.contextWindow ?? '-'}  maxOutputTokens: ${s.maxOutputTokens ?? '-'}`);
  out.push(`凭据: ${s.credential ?? '-'}  apiKey: ***`);
  out.push(`budget.mode: ${s.budgetMode ?? '-'}（修改只影响新 session/新 run）`);
  out.push(model.ui.settingsReadOnly ? '快照/只读模式：设置页只读，禁用保存' : 'Enter 编辑 · Esc 取消 · 保存前展示脱敏 diff 并需确认');
  return out;
}

function budgetPanelLines(model) {
  const b = model.budget;
  if (!b) return ['预算未配置', '配置 budget.mode=limited|unlimited'];
  const out = [];
  out.push(`模式: ${b.mode}${b.infinite ? '（∞ unlimited；只解除循环上限）' : ''}`);
  out.push(
    `turns: ${b.used.turns}/${b.maxTurns ?? '∞'} actions: ${b.used.actions}/${b.maxActions ?? '∞'} 墙钟: ${formatDuration(b.used.wallClockMs)}/${formatDuration(b.wallClockMs ?? 0)} tokens: ${b.used.tokens}${b.maxTokens != null ? `/${b.maxTokens}` : ''}`,
  );
  out.push('/budget limited|unlimited|infinite 修改（写入配置需确认；只影响新 session / 新 run）');
  return out;
}

/** 结构化 overlay（确认/帮助/预算/会话/设置/过滤）→ 面板。由 deriveModel 产出、render 在顶层/底部渲染。 */
function overlayPanel(model, width, theme, unicode) {
  const o = model.overlay;
  if (!o) return [];
  const inner = Math.max(12, width - 6);
  const wrap = (text) => String(text ?? '').split('\n').flatMap((line) => wrapToWidth(line, inner));
  let title = '';
  let body = [];
  if (o.type === 'confirm') {
    title = /^确认/.test(String(o.title ?? '')) ? String(o.title) : `确认：${o.title}`;
    body = [...wrap(o.text), '', '按 y 确认 · Enter/Esc/n 取消（默认取消）'];
  } else if (o.type === 'help') {
    title = '帮助';
    body = wrap(o.text);
  } else if (o.type === 'budget') {
    title = '预算';
    body = [...budgetPanelLines(model), '按 Esc/Enter 关闭'];
  } else if (o.type === 'sessions') {
    title = '会话（只读切换：/session <id>）';
    const list = Array.isArray(o.sessions) ? o.sessions : model.sessionList;
    if (!list || list.length === 0) body = ['（无会话）'];
    else
      body = list
        .slice()
        .reverse()
        .map(
          (s) =>
            `${s.sessionId === model.sessionId ? '●' : '○'} ${s.sessionId} ${s.closed ? '[closed]' : ''}${s.paused ? '[paused]' : ''} last=${s.lastRunStatus ?? '-'} · ${truncateToWidth(s.goal ?? '', Math.max(10, inner - 50))}`,
        );
  } else if (o.type === 'settings') {
    title = '设置（↑/↓ 选择 · Enter 编辑 · Esc 关闭；密钥只显示掩码）';
    const fields = Array.isArray(o.fields) ? o.fields : [];
    if (fields.length === 0) body = ['（无字段）'];
    else {
      for (let i = 0; i < fields.length; i += 1) {
        const f = fields[i];
        const mark = i === o.index ? '›' : ' ';
        if (o.editing && o.editing.field === f.key) body.push(`${mark} ${f.label}: ${o.editing.buffer}▏`);
        else body.push(`${mark} ${f.label}: ${f.secret ? '***' : f.value}`);
      }
      body.push(model.ui.settingsReadOnly ? '快照/只读模式：设置页只读，禁用保存' : 'Enter 编辑 · Esc 取消 · 保存前展示脱敏 diff 并需确认');
    }
  } else if (o.type === 'filter-prompt') {
    title = '过滤动作';
    body = [`过滤: ${o.buffer}▏`, 'Enter 应用 · Esc 取消（清空过滤）'];
  } else {
    return [];
  }
  return box({ title, lines: body, width, theme, unicode });
}

/** 单个 tab 的面板内容（单栏与双栏非总览共用；双栏切 tab 也可视）。 */
function tabBoxes(model, tab, bodyMax) {
  const out = [];
  const add = (title, ls, max) => out.push({ title, lines: ls.slice(0, Math.max(1, max)) });
  if (tab === 'overview') {
    add('总览 · 动作', actionsLines(model, Math.max(2, bodyMax - 4)), Math.max(2, bodyMax - 4));
    add('证据索引', evidenceLines(model, 6), 8);
    add('工具', toolsLines(model), 6);
    add('经验/模式/约束', civLines(model), 6);
    add('待处理请求/人类队列/未知动作', pendingLines(model), 6);
    add('Fork 树（只读）', forkLines(model), 6);
    add('UI 插件', pluginLines(model), 6);
  } else if (tab === 'actions') {
    add('动作', actionsLines(model, Math.max(2, bodyMax - 6)), Math.max(2, bodyMax - 4));
  } else if (tab === 'events') {
    add('事件', eventsLines(model, Math.max(2, bodyMax - 6)), Math.max(2, bodyMax - 4));
  } else if (tab === 'sessions') {
    add('会话', sessionLines(model), Math.max(2, bodyMax - 4));
  } else if (tab === 'civilization') {
    add('文明层', [...civLines(model), ...pendingLines(model)], Math.max(2, bodyMax - 4));
  } else if (tab === 'tools') {
    add('工具与插件', [...toolsLines(model), ...pluginLines(model)], Math.max(2, bodyMax - 4));
  } else if (tab === 'boot') {
    add('boot digest', bootLines(model), Math.max(2, bodyMax - 4));
  } else if (tab === 'fork') {
    add('Fork（只读）', forkLines(model), Math.max(2, bodyMax - 4));
  } else if (tab === 'plugins') {
    add('UI 插件', pluginLines(model), Math.max(2, bodyMax - 4));
  } else if (tab === 'settings') {
    add('设置', settingsLines(model), Math.max(2, bodyMax - 4));
  } else {
    add('总览 · 动作', actionsLines(model, Math.max(2, bodyMax - 6)), Math.max(2, bodyMax - 4));
  }
  return out;
}

/**
 * 渲染一帧。返回行数组（不含行尾换行）。行数 ≤ height。
 * opts: {width, height, color, snapshot, env, stdoutIsTTY, unicode?}
 */
// ---------------------------------------------------------------------------
// M1e TUI 视觉改版：会话优先 + 底部固定圆角输入框 + 按需面板（保留全部 tab/overlay）。
// 颜色永不承载唯一信息；--color never 也只是无颜色，边框始终 Unicode 圆角。
// ---------------------------------------------------------------------------

function headerLines(model, width) {
  const m = model.model;
  const modelText = m ? `${m.provider}/${m.model}` : '未配置模型';
  const runText = runStatusShort(model);
  const l1 = `${model.product} v${model.version} · ${model.workspaceName} · ${modelText} · ${runText}`;
  return [truncateToWidth(l1, width)];
}

/** 底部状态行（模型/模式/预算/context/∞/UI/告警）：放在输入框与快捷键提示下方。 */
function statusLine(model, width) {
  const m = model.model;
  const b = model.budget;
  let budgetText = '';
  if (b) {
    budgetText = b.infinite
      ? `预算 ∞(unlimited) turns用 ${b.used.turns} actions用 ${b.used.actions} tokens ${b.used.tokens}`
      : `预算 ${b.mode} ${b.used.turns}/${b.maxTurns} 动作 ${b.used.actions}/${b.maxActions} tokens ${b.used.tokens}`;
  }
  const pu = model.plugins?.active;
  const ui = model.plugins
    ? `UI ${pu ? `${pu.plugin}@${pu.version} ${pu.layer}/${pu.state}` : `${model.plugins.builtin?.name ?? 'tui'}@${model.plugins.builtin?.version ?? '1.0.0'} builtin/stable`}`
    : '';
  const q = (model.plugins?.quarantined ?? []).map((x) => `quarantined: ${x.plugin}@${x.version}`).join(' · ');
  const warnings = model.configWarnings.length > 0 ? `配置告警 ${model.configWarnings.length}` : '';
  const missing = model.configMissing.length > 0 ? `缺失 ${model.configMissing.join(',')}` : '';
  const modeText = `模式 ${Array.isArray(model.modes) && model.modes.length > 0 ? model.modes.join(',') : '默认'}`;
  const ctxText = m ? `ctx ${m.contextWindow ?? '?'}/${m.maxOutputTokens ?? '?'}` : '';
  const parts = [];
  if (!model.configured) parts.push('尚未配置模型 · 按 s 设置（或 /settings）');
  if (modeText) parts.push(modeText);
  if (ctxText) parts.push(ctxText);
  if (budgetText) parts.push(budgetText);
  if (ui) parts.push(ui);
  if (q) parts.push(q);
  if (warnings) parts.push(warnings);
  if (missing) parts.push(missing);
  let line = parts.join(' · ');
  if (stringWidth(line) > width) {
    // 先去掉低优先级（mode/ctx/missing），再按需缩预算；保留状态/∞/UI/隔离/告警等关键信息。
    const essential = [];
    if (!model.configured) essential.push('尚未配置模型 · 按 s 设置（或 /settings）');
    if (budgetText) essential.push(budgetText);
    if (ui) essential.push(ui);
    if (q) essential.push(q);
    if (warnings) essential.push(warnings);
    line = essential.join(' · ');
    if (stringWidth(line) > width && b) {
      const shortBudget = b.infinite
        ? `预算 ∞(unlimited) turns用 ${b.used.turns} tokens ${b.used.tokens}`
        : `预算 ${b.used.turns}/${b.maxTurns} tokens ${b.used.tokens}`;
      line = essential.map((x) => (x === budgetText ? shortBudget : x)).join(' · ');
    }
  }
  return truncateToWidth(line, width);
}

function welcomeBoxLines(model, width, theme) {
  const lines = [];
  lines.push(`工作区 · ${model.workspaceName}`);
  lines.push('会话优先：输入目标后 Enter 新建会话；输入 /help 查看命令。');
  lines.push('Tab 打开总面板（全部区域一屏）；鼠标可点击标签/分区/关闭/输入框；/new /sessions 等在输入框输入。');
  if (!model.configured) lines.push('尚未配置模型 · 按 s 设置（或 /settings）');
  lines.push('↑/↓ 历史 · ←/→ 光标 · 滚轮滚动 · Shift+拖拽选择复制');
  void theme;
  return box({ title: `${model.product} v${model.version}`, lines, width, theme, unicode: true });
}

function inputHintLine(model) {
  const o = model.overlay;
  if (o) {
    if (o.type === 'confirm') return '确认：y 确认 · Enter/Esc/n 取消（默认取消）';
    if (o.type === 'settings') return '设置：↑/↓ 选择 · Enter 编辑 · Esc 关闭 · 密钥只显示掩码';
    if (o.type === 'sessions') return '会话：↑/↓/PgUp/PgDn/滚轮滚动 · Enter/Esc/q 关闭 · /session <id> 切换（只读）';
    if (o.type === 'budget') return '预算：↑/↓/PgUp/PgDn/滚轮滚动 · Enter/Esc/q 关闭 · /budget limited|unlimited 修改（需确认）';
    if (o.type === 'help') return '帮助：↑/↓/PgUp/PgDn/滚轮滚动 · Enter/Esc/q 关闭';
    if (o.type === 'filter-prompt') return '过滤：输入关键字 · Enter 应用 · Esc 退出（保留当前过滤）';
    return '';
  }
  if (model.ui.focused === 'panel') return '面板：←/→ 切 tab · ↑/↓/PgUp/PgDn/滚轮滚动 · Tab/Esc 返回输入 · / 斜杠命令 · f 过滤 · ? 帮助（Shift+拖拽选择复制）';
  return 'Enter 发送 · Alt+Enter follow-up · ↑/↓ 历史/行移动 · ←/→ Ctrl+←/→ 光标/词 · Tab 总面板 · 滚轮滚动 · ? 帮助（Shift+拖拽选择复制）';
}

/** 按显示宽度把文本和光标位置折成多行（宽字符/中文/多行/粘贴）。光标为 Array.from(text) 下标。 */
export function layoutInputText(text = '', cursor = null, maxWidth = 40) {
  const chars = Array.from(String(text ?? ''));
  const cur = Number.isInteger(cursor) ? Math.max(0, Math.min(chars.length, cursor)) : chars.length;
  const mw = Math.max(1, maxWidth);
  const rows = [{ text: '', width: 0 }];
  let cursorRow = 0;
  let cursorCol = 0;
  let seen = false;
  for (let i = 0; i <= chars.length; i += 1) {
    let row = rows[rows.length - 1];
    if (!seen && i === cur) {
      cursorRow = rows.length - 1;
      cursorCol = row.width;
      seen = true;
    }
    if (i === chars.length) break;
    const ch = chars[i];
    if (ch === '\n') {
      rows.push({ text: '', width: 0 });
      continue;
    }
    const w = stringWidth(ch);
    if (row.width + w > mw && row.width > 0) {
      rows.push({ text: '', width: 0 });
      row = rows[rows.length - 1];
      if (!seen && i === cur) {
        cursorRow = rows.length - 1;
        cursorCol = 0;
        seen = true;
      }
    }
    row.text += ch;
    row.width += w;
  }
  return { rows: rows.map((r) => r.text), cursorRow, cursorCol };
}

function buildInputBox(model, width, snapshot, theme, maxRows) {
  const draft = model.input ? (typeof model.input === 'string' ? model.input : model.input.text ?? '') : '';
  const cursor = model.input && Number.isInteger(model.input.cursor) ? model.input.cursor : Array.from(draft).length;
  const maxTextWidth = Math.max(1, width - 6);
  const lay = layoutInputText(draft, cursor, maxTextWidth);
  let rows = lay.rows.slice();
  let cursorRow = lay.cursorRow;
  let cursorCol = lay.cursorCol;
  if (snapshot && draft === '') {
    rows = ['（只读快照）'];
    cursorRow = 0;
    cursorCol = 0;
  }
  if (rows.length > maxRows) {
    let start = 0;
    if (cursorRow >= maxRows) start = cursorRow - maxRows + 1;
    rows = rows.slice(start, start + maxRows);
    cursorRow -= start;
  }
  const content = (rows.length > 0 ? rows : ['']).map((r, i) => `${i === 0 ? '› ' : '  '}${r}`);
  const boxLines = box({ title: '输入', lines: content, width, theme, unicode: true });
  return { boxLines, contentRows: content.length, cursorRow, cursorCol };
}

function panelContent(model, tab) {
  const boxes = tabBoxes(model, tab, 500);
  const out = [];
  for (let i = 0; i < boxes.length; i += 1) {
    if (i > 0) out.push('');
    out.push(`〔${boxes[i].title}〕`);
    out.push(...boxes[i].lines);
  }
  return out;
}

function sessionSummaryLines(model) {
  const s = model.session;
  const out = [];
  out.push(`当前会话: ${model.sessionId ?? '（无）'}${s?.closed ? ' [closed]' : ''}${s?.paused ? ' [paused]' : ''}`);
  out.push(`目标: ${truncateToWidth(String(model.goal ?? '（无）'), 100)}`);
  const r = model.run;
  out.push(`当前 run: ${r ? `${r.runId ?? '?'} ${r.status ?? '?'}${r.reason ? `（${r.reason}）` : ''}` : '（无）'} · 状态: ${runStatusShort(model)}`);
  if (model.pendingSessionNew) out.push('新会话待开始（session.new）');
  if (model.pendingLaunch) out.push(`等待启动: ${model.pendingLaunch.kind}（查看 rsi status / 诊断，可重新 Enter 重试）`);
  return out;
}

/**
 * 总面板（Tab 全览）内容：会话/运行状态与目标、最近动作/时间线、工具、证据、文明层、待处理、
 * Fork 树、UI 插件与设置入口一次显示。返回 { lines, hitRows }：hitRows 与 lines 逐行对齐，
 * 每项为 { x0, w, action }（x0/w 为行内显示列；分区标题与设置入口可点击）。
 */
function dashboardContent(model) {
  const lines = [];
  const hitRows = [];
  const addLine = (text, hits = []) => {
    lines.push(text);
    hitRows.push(hits);
  };
  const addSection = (title, tab, body) => {
    const titleText = `〔${title}〕`;
    addLine(titleText, tab ? [{ x0: 0, w: stringWidth(titleText), action: `tab:${tab}` }] : []);
    for (const l of body) addLine(l, []);
  };
  // 总览默认控制在 120×40 一屏内：每区展示摘要，完整列表走对应单面板（点击分区标题或标签）。
  addSection('会话 / 运行', 'sessions', sessionSummaryLines(model).slice(0, 3));
  addSection('最近动作', 'actions', actionsLines(model, 2));
  addSection('时间线', 'events', eventsLines(model, 2));
  addSection('工具', 'tools', toolsLines(model).slice(0, 2));
  addSection('证据索引', 'actions', evidenceLines(model, 2));
  addSection('经验 / 模式 / 约束 / 开放 intent', 'civilization', civLines(model).slice(0, 4));
  addSection('待处理请求 / human 队列 / unknown', 'events', pendingLines(model).slice(0, 1));
  addSection('Fork 树', 'fork', forkLines(model).slice(0, 1));
  const pluginTitle = '〔UI 插件 / 设置入口〕';
  addLine(pluginTitle, [{ x0: 0, w: stringWidth(pluginTitle), action: 'tab:plugins' }]);
  for (const l of pluginLines(model).slice(0, 3)) addLine(l, []);
  const settingsLabel = '设置入口';
  const settingsRest = '按 s 或 /settings 打开（点击此行）';
  const settingsText = `${settingsLabel}: ${settingsRest}`;
  addLine(settingsText, [{ x0: stringWidth(`${settingsLabel}: `), w: stringWidth(settingsRest), action: 'open-settings' }]);
  return { lines, hitRows };
}

function overlaySpec(model, width) {
  const o = model.overlay;
  const inner = Math.max(8, width - 6);
  const wrap = (text) => String(text ?? '').split('\n').flatMap((line) => wrapToWidth(line, inner));
  if (o.type === 'confirm') {
    const title = /^确认/.test(String(o.title ?? '')) ? String(o.title) : `确认：${o.title}`;
    return { title, lines: [...wrap(o.text), '', '按 y 确认 · Enter/Esc/n 取消（默认取消）', '[ 确认 (y) ]   [ 取消 (Esc/n) ]'] };
  }
  if (o.type === 'help') return { title: '帮助', lines: [...wrap(o.text), '', '[ 关闭 (Esc) ]'] };
  if (o.type === 'budget') return { title: '预算', lines: [...budgetPanelLines(model), '按 Esc/Enter 关闭'] };
  if (o.type === 'sessions') {
    const list = Array.isArray(o.sessions) ? o.sessions : model.sessionList;
    const lines =
      !list || list.length === 0
        ? ['（无会话）']
        : list
            .slice()
            .reverse()
            .map(
              (s) =>
                `${s.sessionId === model.sessionId ? '●' : '○'} ${s.sessionId} ${s.closed ? '[closed]' : ''}${s.paused ? '[paused]' : ''} last=${s.lastRunStatus ?? '-'} · ${truncateToWidth(s.goal ?? '', Math.max(10, inner - 50))}`,
            );
    return { title: '会话（只读切换：/session <id>）', lines };
  }
  if (o.type === 'settings') {
    const fields = Array.isArray(o.fields) ? o.fields : [];
    const lines = [];
    if (fields.length === 0) lines.push('（无字段）');
    else {
      for (let i = 0; i < fields.length; i += 1) {
        const f = fields[i];
        const mark = i === o.index ? '›' : ' ';
        if (o.editing && o.editing.field === f.key) lines.push(`${mark} ${f.label}: ${o.editing.buffer}▏`);
        else lines.push(`${mark} ${f.label}: ${f.secret ? '***' : f.value}`);
      }
      lines.push(model.ui.settingsReadOnly ? '快照/只读模式：设置页只读，禁用保存' : 'Enter 编辑 · Esc 取消 · 保存前展示脱敏 diff 并需确认');
    }
    return { title: '设置（↑/↓ 选择 · Enter 编辑 · Esc 关闭；密钥只显示掩码）', lines };
  }
  if (o.type === 'filter-prompt') {
    return { title: '过滤动作（f 打开）', lines: [`过滤: ${o.buffer}▏`, 'Enter 应用 · Esc 退出过滤（保留当前过滤）'] };
  }
  return { title: '', lines: [] };
}

function runStatusShort(model) {
  const run = model.run;
  if (!run) return '空闲';
  const map = { open: '运行中', running: '运行中', idle: '已停止', completed: '已完成', failed: '失败', cancelled: '已取消', paused: '已暂停', budget: '预算耗尽', unknown: '未知' };
  return map[run.status] ?? String(run.status ?? '空闲');
}

function runStatusLine(model) {
  const run = model.run;
  if (!run) return null;
  const b = model.budget;
  const st = String(run.status ?? '');
  const running = st === 'open' || st === 'running';
  const turns = b?.used?.turns ?? 0;
  const actions = b?.used?.actions ?? 0;
  const wall = b?.used?.wallClockMs ?? 0;
  const budgetBits = b
    ? `轮次 ${turns}/${b.infinite ? '∞' : b.maxTurns} · 动作 ${actions}/${b.infinite ? '∞' : b.maxActions} · 墙钟 ${formatDuration(wall)}${b.infinite ? '（∞）' : `/${formatDuration(b.wallClockMs)}`}`
    : '';
  if (running) {
    const spinners = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    const spin = spinners[Math.floor((model.now?.getTime?.() ?? 0) / 100) % spinners.length];
    return `${spin} 运行中${run.reason ? `（${run.reason}）` : ''} · run ${run.runId ?? '?'} · ${budgetBits || `动作 ${actions} · 已用 ${formatDuration(wall)}`}`;
  }
  const labels = { idle: '已停止（idle）', completed: '已完成', failed: '失败', cancelled: '已取消', paused: '已暂停', budget: '预算耗尽' };
  return `⏹ ${labels[st] ?? st}${run.reason ? `（${run.reason}）` : ''} · run ${run.runId ?? '?'} · ${budgetBits || `动作 ${actions}`}`;
}

/** Claude Code 风格的工具/动作流：⏺ 调用 +  ⎿ 结果（紧凑分组），证据 id 作为结果下的树形细节。 */
function actionEntryLines(a, width) {
  const label = String(a.label ?? '');
  let head = label;
  if (a.tool === 'bash') head = label.startsWith('bash: ') ? `Bash(${label.slice(6)})` : `Bash(${label})`;
  const out = [];
  const headWrapped = wrapToWidth(`⏺ ${head}`, Math.max(10, width));
  for (let i = 0; i < headWrapped.length; i += 1) out.push(i === 0 ? headWrapped[i] : `  ${headWrapped[i]}`);
  const bits = [];
  if (a.unknown) bits.push('待恢复');
  if (a.outcome) bits.push(`${a.outcome}${a.exitCode !== null && a.exitCode !== undefined ? `/${a.exitCode}` : ''}`);
  if (a.verdict) bits.push(a.verdict);
  if (Number.isFinite(a.durationMs)) bits.push(`${a.durationMs}ms`);
  if (a.errorKind) bits.push(a.errorKind);
  if (bits.length > 0) out.push(`  ⎿  ${bits.join(' ')}`);
  for (const e of (a.evidence ?? []).slice(-2)) out.push(`     ${e.evidenceId ?? 'ev?'} ${e.kind ?? '?'}`);
  return out;
}

function assistantEntryLines(text, width) {
  const raw = String(text ?? '').trimEnd();
  if (!raw) return [];
  const out = [];
  for (const line of raw.split('\n')) {
    const wrapped = wrapToWidth(line, Math.max(10, width - 2));
    if (wrapped.length === 0) {
      out.push('');
      continue;
    }
    for (let i = 0; i < wrapped.length; i += 1) out.push(i === 0 ? `⏺ ${wrapped[i]}` : `  ${wrapped[i]}`);
  }
  return out;
}

function conversationLines(model, width, limit = 500) {
  const items = Array.isArray(model.conversation) && model.conversation.length > 0 ? model.conversation : (model.actions ?? []).map((a) => ({ kind: 'action', action: a }));
  const out = [];
  for (const it of items.slice(-limit)) {
    if (it.kind === 'assistant') out.push(...assistantEntryLines(it.text, width));
    else out.push(...actionEntryLines(it.action, width));
  }
  return out;
}

function sessionFlowLines(model, width) {
  const out = [];
  if (model.ui?.fallbackFrom) {
    const selfUi = model.ui.selfLabel || `tui@${model.plugins?.builtin?.version ?? '1.0.0'} builtin/stable`;
    out.push(`UI 回退：活动插件 ${model.ui.fallbackFrom} 启动失败，当前运行 ${selfUi}（回退自 ${model.ui.fallbackFrom}）；详见 rsi status / rsi plugin list`);
  }
  const rec = recoveryLine(model);
  if (rec) out.push(rec);
  const hint = recoveryHint(model);
  if (hint) out.push(hint);
  if (model.pendingSessionNew && !rec) out.push('新会话 · 输入目标后 Enter 创建（session.new）');
  if (model.configError) out.push(`配置错误：${model.configError}`);
  const r = model.restore;
  if (model.goal && (r?.mode === 'restore' || r?.mode === 'new')) out.push(`目标 · ${model.goal}`);
  if (model.pendingLaunch && !model.run) {
    out.push(`⏳ 已提交 ${model.pendingLaunch.kind}，等待 host/内核启动新 run…（若长时间未启动请查看 rsi status / 诊断，可重新 Enter 重试）`);
  }
  const statusLine = runStatusLine(model);
  if (statusLine) out.push(statusLine);
  const running = Boolean(model.run && (model.run.status === 'open' || model.run.status === 'running'));
  const hasSession = Boolean(r && r.mode && r.mode !== 'none');
  const items = Array.isArray(model.conversation) && model.conversation.length > 0 ? model.conversation : (model.actions ?? []).map((a) => ({ kind: 'action', action: a }));
  if (items.length > 0) {
    out.push('');
    out.push(...conversationLines(model, Math.max(20, width - 2)));
  } else if (hasSession) {
    out.push('');
    out.push('（还没有动作 · 运行 rsi run --goal … 或输入 /new <goal>）');
  }
  if (!running && hasSession) {
    const ended = model.run ? String(model.run.status ?? '') : '';
    out.push('');
    if (!model.lastAssistant && (ended === 'failed' || ended === 'budget' || ended === 'cancelled')) {
      out.push(`上次 run 没有文本回复（${ended}${model.run.reason ? `：${model.run.reason}` : ''}）；检查错误后 Enter 续跑或 /new 新会话。`);
    } else {
      out.push('下一步：直接输入消息 Enter 续跑（run.resume）· /new 新会话 · /sessions 切换 · Tab 总面板 · /help 命令');
    }
  }
  const pendingCount = (model.pendingRequests?.length ?? 0) + (model.pendingHuman?.length ?? 0) + (model.unknownActions?.length ?? 0);
  if (pendingCount > 0) {
    out.push('');
    out.push('待处理');
    out.push(...pendingLines(model).map((l) => `⏺ ${l}`));
  }
  if (model.ui.filter) {
    out.push('');
    out.push(`过滤: ${model.ui.filter}`);
  }
  return out;
}

function buildFrame(model, opts = {}) {
  const width = Math.max(20, opts.width ?? 120);
  const height = Math.max(6, opts.height ?? 40);
  const snapshot = Boolean(opts.snapshot);
  const color = opts.color ?? 'never';
  const theme = opts.theme ?? createTheme({ color: snapshot ? 'never' : color, env: opts.env ?? process.env, stdoutIsTTY: Boolean(opts.stdoutIsTTY) });
  const header = headerLines(model, width).map((l) => truncateToWidth(l, width));
  const statusLines = [statusLine(model, width)].filter(Boolean);
  // 面板模式：overlay > 单面板（--tab/数字键/左右键）> 总面板（输入框聚焦时 Tab 打开的全览）。
  const focusedPanel = (model.ui?.focused ?? 'input') === 'panel';
  let bodyKind = 'flow';
  if (model.overlay) bodyKind = 'box';
  else if (model.ui.tab && model.ui.tab !== 'overview') bodyKind = 'box';
  else if (focusedPanel) bodyKind = 'dashboard';
  const barInfo = bodyKind === 'flow' ? null : tabBar(model);
  const barLines = barInfo ? [truncateToWidth(barInfo.text, width)] : [];

  const queue = queueLines(model).slice(-2).map((ql) => `队列: ${ql}`);
  const flash = model.flash?.text ? [`${model.flash.kind === 'error' ? '! ' : '» '}${model.flash.text}`] : [];
  let maxRows = Math.max(1, Math.min(5, height - header.length - 5));
  let input = buildInputBox(model, width, snapshot, theme, maxRows);
  let hintLines = [inputHintLine(model)].filter(Boolean);
  // 极端小高度：先压缩输入框行数，再丢队列/提示，保证输入框与状态行可见。
  while (header.length + barLines.length + queue.length + flash.length + input.boxLines.length + hintLines.length + statusLines.length > height && maxRows > 1) {
    maxRows -= 1;
    input = buildInputBox(model, width, snapshot, theme, maxRows);
  }
  const qLines = queue.slice();
  const fLines = flash.slice();
  while (header.length + barLines.length + qLines.length + fLines.length + input.boxLines.length + hintLines.length + statusLines.length > height) {
    if (qLines.length > 0) qLines.pop();
    else if (fLines.length > 0) fLines.pop();
    else if (hintLines.length > 0) hintLines = [];
    else break;
  }
  const footerCount = qLines.length + fLines.length + input.boxLines.length + hintLines.length + statusLines.length;
  const bodyAvail = Math.max(0, height - header.length - barLines.length - footerCount);

  let bodyTitle = '';
  let rawLines = [];
  let rawHits = [];
  // 仅空态欢迎框是内部已着色行（box() 产出 SGR）；会话流/面板内容是可含账本/模型文本的普通行，必须继续走 sanitize。
  let rawTrustedAnsi = false;
  if (model.overlay) {
    const spec = overlaySpec(model, width);
    bodyTitle = spec.title;
    rawLines = spec.lines;
    rawHits = rawLines.map(() => []);
    const markers =
      model.overlay.type === 'confirm'
        ? [
            ['[ 确认 (y) ]', 'overlay-confirm'],
            ['[ 取消 (Esc/n) ]', 'overlay-cancel'],
          ]
        : model.overlay.type === 'help'
          ? [['[ 关闭 (Esc) ]', 'close-overlay']]
          : [];
    for (let i = 0; i < rawLines.length; i += 1) {
      for (const [marker, action] of markers) {
        const idx = String(rawLines[i]).indexOf(marker);
        if (idx >= 0) rawHits[i].push({ x0: stringWidth(rawLines[i].slice(0, idx)), w: stringWidth(marker), action });
      }
    }
  } else if (model.ui.tab && model.ui.tab !== 'overview') {
    const t = TABS.find(([id]) => id === model.ui.tab);
    bodyTitle = `面板 · ${t ? t[1] : model.ui.tab}`;
    rawLines = panelContent(model, model.ui.tab);
    rawHits = rawLines.map(() => []);
  } else if (bodyKind === 'dashboard') {
    bodyTitle = '总面板 · 全览（点击标签/分区 · Esc/Tab 返回 · 点击空白关闭 · f 过滤）';
    const dash = dashboardContent(model);
    rawLines = dash.lines;
    rawHits = dash.hitRows;
  } else {
    const r0 = model.restore;
    const noSession = !r0 || !r0.mode || r0.mode === 'none';
    const isEmpty = noSession && !model.run && (model.actions ?? []).length === 0 && !model.pendingSessionNew && !model.configError && !model.ui?.fallbackFrom;
    rawTrustedAnsi = isEmpty;
    rawLines = isEmpty ? welcomeBoxLines(model, width, theme) : sessionFlowLines(model, width);
    rawHits = rawLines.map(() => []);
  }
  const maxContent = bodyKind === 'flow' ? bodyAvail : Math.max(0, bodyAvail - 2);
  const maxScroll = Math.max(0, rawLines.length - maxContent);
  const scroll = Math.min(Math.max(0, Number(model.ui.scrollFromBottom) || 0), maxScroll);
  const end = Math.max(0, rawLines.length - scroll);
  const start = Math.max(0, end - maxContent);
  const visible = rawLines.slice(start, end);

  // 已着色行按可见宽度截断并保留 SGR（不能 sanitizeText，否则 ESC 被删会留下字面量 `[38;2;…m`）。
  const fitBodyLine = (l) => (rawTrustedAnsi ? truncateAnsiToWidth(l, width) : truncateToWidth(l, width));
  let bodyLines = [];
  if (bodyKind === 'flow') {
    bodyLines = visible.map(fitBodyLine);
  } else if (bodyAvail >= 3) {
    bodyLines = box({ title: bodyTitle, lines: visible, width, theme, unicode: true });
  } else {
    bodyLines = visible.slice(0, bodyAvail).map(fitBodyLine);
  }
  const gap = Math.max(0, bodyAvail - bodyLines.length);

  // 点击区域（0 基显示列/行）：标签条、面板/总面板内容、overlay 按钮、底部输入框。
  const hits = [];
  if (barInfo) {
    for (const h of barInfo.hits) hits.push({ x0: h.x0, y: header.length, w: h.w, h: 1, action: h.action });
  }
  if (bodyKind !== 'flow' && bodyAvail >= 3) {
    const boxTopRow = header.length + barLines.length;
    for (let vi = 0; vi < visible.length; vi += 1) {
      const specs = rawHits[start + vi] ?? [];
      for (const spec of specs) hits.push({ x0: 2 + spec.x0, y: boxTopRow + 1 + vi, w: spec.w, h: 1, action: spec.action });
    }
  }
  if (!snapshot) {
    const inputTop = header.length + barLines.length + bodyLines.length + gap + qLines.length + fLines.length;
    hits.push({ x0: 0, y: inputTop, w: width, h: input.boxLines.length, action: 'focus-input' });
  }

  const cursorFocused = !snapshot && Boolean(model.input) && !model.overlay && (model.ui?.focused ?? 'input') === 'input';
  let cursor;
  if (cursorFocused) {
    const row = header.length + barLines.length + bodyLines.length + gap + qLines.length + fLines.length + 1 + input.cursorRow;
    const col = 4 + input.cursorCol;
    cursor = { visible: true, row, col };
  } else {
    cursor = { visible: false, row: 0, col: 0 };
  }

  const lines = [
    ...header,
    ...barLines,
    ...bodyLines,
    ...Array(gap).fill(''),
    ...qLines.map((l) => truncateToWidth(l, width)),
    ...fLines.map((l) => truncateToWidth(l, width)),
    ...input.boxLines,
    ...hintLines.map((l) => truncateToWidth(l, width)),
    ...statusLines.map((l) => truncateToWidth(l, width)),
  ];
  const scrollIndicator = scroll > 0 && maxScroll > 0 ? `（已上滚 ${scroll}/${maxScroll} 行，End/G 回到底部）` : '';
  if (scrollIndicator && lines.length > 0) {
    // 滚动时在底部提示行后面追加（不占额外行，仅当空间允许时改写最后一行）
    const last = lines[lines.length - 1];
    // 最后一行可能是已着色的输入框底边（如 overlay 无 hint 时），保留其 SGR；普通文本结果与 truncateToWidth 一致。
    lines[lines.length - 1] = truncateAnsiToWidth(`${last} ${scrollIndicator}`, width);
  }
  return { lines, cursor, scroll: { fromBottom: scroll, max: maxScroll }, hits };
}

/**
 * 渲染一帧并返回光标定位（M1e 改版）：lines 为屏幕行；cursor {row,col,visible} 为 0 基
 * 行/显示列（输入框聚焦且无 overlay 时可见；overlay 或面板聚焦或快照时隐藏）。
 */
export function renderFrameWithCursor(model, opts = {}) {
  return buildFrame(model, opts);
}

/** 渲染一帧。返回行数组（不含行尾换行）。行数 ≤ height。 */
export function renderFrame(model, opts = {}) {
  return buildFrame(model, opts).lines;
}

/** 交互重绘序列：隐藏光标 → 清屏归位 → 帧内容 → 定位并显示光标（overlay/面板焦点/快照隐藏）。 */
export function frameSequence({ lines = [], cursor = null } = {}) {
  const hide = '\u001b[?25l';
  const home = '\u001b[2J\u001b[H';
  const body = lines.join('\n');
  const show = cursor && cursor.visible ? `\u001b[${cursor.row + 1};${cursor.col + 1}H\u001b[?25h` : '';
  return `${hide}${home}${body}${show}`;
}

/** 退出（含信号）时的终端恢复：关闭括号粘贴、复位 SGR、显示光标、换行。 */
export function finishSequence() {
  return '\u001b[?2004l\u001b[0m\u001b[?25h\n';
}

function bootLines(model) {
  const b = model.boot;
  const out = [b.label];
  const d = b.digest;
  if (d?.source === 'boot.digest') {
    out.push(`seq=${d.seq ?? '?'} sha=${String(d.data?.digestSha256 ?? '').slice(0, 23) || '-'} bytes=${d.data?.bytes ?? '?'}/${d.data?.maxBytes ?? '?'}`);
    if (Array.isArray(d.data?.sections)) out.push(`sections: ${d.data.sections.map((s) => s.name ?? s).join(', ')}`);
  } else if (d?.summary) {
    const s = d.summary;
    out.push(`goal=${truncateToWidth(s.goal ?? '', 60)} hints=${s.hints ?? 0} openIntents=${s.openIntents ?? 0} unknown=${s.unknownActions ?? 0}`);
    out.push(`tools=${(s.tools ?? []).join(',') || '-'} modes=${(s.modes ?? []).join(',') || '-'}`);
  }
  if (b.summary?.lastDigestSeq != null) out.push(`最近 boot.digest seq=${b.summary.lastDigestSeq} sha=${String(b.summary.digestSha256 ?? '').slice(0, 23)}`);
  return out;
}

function fitLines(lines, width, height) {
  const out = [];
  for (const raw of lines) {
    const s = sanitizeText(raw).replace(/\n/g, ' ');
    // 已含 ANSI 的行不再截断（截断会破坏序列）；长度预算由调用方按可见宽度构造。
    out.push(/\u001b\[/.test(s) ? s : truncateToWidth(s, width).replace(/\s+$/g, ''));
  }
  if (out.length > height) {
    const kept = out.slice(0, height);
    if (height >= 1) kept[height - 1] = truncateToWidth(`… 还有 ${out.length - height + 1} 行（扩大终端查看）`, width);
    return kept;
  }
  return out;
}

export { TABS, formatBudgetLine, formatDuration };
