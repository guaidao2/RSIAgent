// TUI 斜杠命令解析（M1e）：纯函数，不写文件。返回动作描述，由 controller 落地为 human 命令/配置写入/视图。
// 契约：docs/m1e-contract.md §4.3、§4.5、§6.2。
const HINT_KINDS = ['directive', 'constraint', 'correction', 'info'];

function budgetMode(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'limited') return 'limited';
  if (s === 'unlimited' || s === 'infinite') return 'unlimited';
  return null;
}

/**
 * 解析一行输入（以 / 开头）。
 * ctx: {running, hasSession, sessionId, closed}
 * 返回 {ok:true, action} 或 {ok:false, error}
 */
export function parseCommand(line, ctx = {}) {
  const raw = String(line ?? '').trim();
  if (!raw.startsWith('/')) return { ok: false, error: '不是命令' };
  const m = /^\/([A-Za-z][A-Za-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(raw);
  if (!m) return { ok: false, error: `命令格式不合法：${raw.split(/\s/)[0]}（输入 /help 查看命令）` };
  const cmd = m[1].toLowerCase();
  const arg = (m[2] ?? '').trim();
  const running = Boolean(ctx.running);
  const hasSession = Boolean(ctx.hasSession);

  const help = {
    type: 'help',
    text: [
      '/stop-run | /end 停止当前 run（需确认） · /pause 回合边界暂停 · /resume [sessionId] 续跑',
      '/new <goal> 新会话 · /sessions 列表 · /session <id> 只读切换 · /close-session 关闭会话（需确认）',
      '/mode <a,b> 切换模式 · /budget [limited|unlimited|infinite] 预算与 ∞ · /fork create|cancel|archive|pause|resume',
      '/tools /experience /boot /settings /plugins /reload-ui /followup <text> /help /exit',
      'Enter 发送（运行中=steering，空闲=续跑/新会话）· Alt+Enter follow-up · Ctrl-C 停止 run / 清空 / 双击退出',
      '↑/↓ 输入历史/行移动 · ←/→ Home/End 光标 · 滚轮滚动 · Tab 打开总面板（再按 Tab 或 Esc 关闭回会话流）',
      '面板聚焦：←/→ 或数字键切单面板 · / 回到输入框输入斜杠命令 · f 过滤 · ? 帮助',
      '鼠标：左键点击标签/分区/关闭按钮/确认取消/输入框，滚轮滚动（SGR 1000/1006，退出关闭）；Shift+拖拽仍由终端选择复制',
    ].join('\n'),
  };

  switch (cmd) {
    case 'help':
      return { ok: true, action: help };
    case 'exit':
      return { ok: true, action: { type: 'exit' } };
    case 'reload-ui':
      return { ok: true, action: { type: 'reload' } };
    case 'stop-run':
    case 'end':
      return {
        ok: true,
        action: {
          type: 'human',
          kind: 'stop',
          payload: {},
          confirm: { text: '停止当前 run？目标：当前正在执行的 run（动作会收口为 cancelled/unknown，会话保留、之后可续跑）' },
        },
      };
    case 'pause':
      return { ok: true, action: { type: 'human', kind: 'run.pause', payload: {} } };
    case 'resume': {
      if (running) return { ok: false, error: 'run 正在运行：/resume 只在空闲时使用（运行中要停止请 Ctrl-C 或 /stop-run）' };
      if (!arg && ctx.closed) return { ok: false, error: '会话已关闭（只读）：不能 /resume，请用 /sessions 选择其它会话或 /new 新建' };
      const payload = {};
      if (arg) payload.sessionId = arg;
      else if (ctx.sessionId) payload.sessionId = ctx.sessionId;
      return { ok: true, action: { type: 'human', kind: 'run.resume', payload } };
    }
    case 'new': {
      if (!arg) return { ok: false, error: '/new 需要目标文本（/new <goal>）' };
      if (running) {
        return {
          ok: true,
          action: {
            type: 'human',
            kind: 'session.new',
            payload: { goal: arg },
            confirm: { text: `当前 run 运行中：先停止当前 run，再新建会话并启动新 run（goal: ${arg.slice(0, 80)}）？` },
            stopFirst: true,
          },
        };
      }
      return { ok: true, action: { type: 'human', kind: 'session.new', payload: { goal: arg } } };
    }
    case 'sessions':
      return { ok: true, action: { type: 'view', view: 'sessions' } };
    case 'session': {
      if (!arg) return { ok: false, error: '/session 需要会话 ID（/sessions 查看）' };
      return { ok: true, action: { type: 'select-session', sessionId: arg } };
    }
    case 'close-session': {
      const payload = { reason: 'human_close' };
      // 无参数时把当前查看/活动会话写入 payload：host 只以 payload 为目标，不能由 host 猜恢复目标。
      if (arg) payload.sessionId = arg;
      else if (ctx.sessionId) payload.sessionId = ctx.sessionId;
      return {
        ok: true,
        action: {
          type: 'human',
          kind: 'session.close',
          payload,
          confirm: { text: `关闭会话 ${arg || ctx.sessionId || '（当前）'}？关闭后只读、历史/账本/证据保留，不能 /resume；运行中会先停止当前 run。` },
          stopFirst: running,
        },
      };
    }
    case 'mode': {
      const modes = arg ? arg.split(',').map((s) => s.trim()).filter(Boolean) : [];
      return { ok: true, action: { type: 'human', kind: 'mode.set', payload: { modes, reason: 'human_mode_set' } } };
    }
    case 'budget': {
      if (!arg) return { ok: true, action: { type: 'view', view: 'budget' } };
      const mode = budgetMode(arg);
      if (!mode) return { ok: false, error: `/budget 只接受 limited|unlimited|infinite（收到 ${arg}）` };
      return {
        ok: true,
        action: {
          type: 'config',
          patch: { budget: { mode } },
          confirm: {
            text:
              mode === 'unlimited'
                ? '把预算模式设为 unlimited（∞）？无限只解除 turns/actions/wallClock 循环上限，其它硬限制与停止能力保留；修改写入配置，只影响新 session/新 run。当前暂停/停止的会话续跑将用显式预算覆盖（状态栏会标注）。'
                : '把预算模式设为 limited？使用配置中的 turns/actions/wallClock 上限；只影响新 session/新 run（暂停/停止的会话续跑将用显式预算覆盖）。',
          },
          applyToResume: { mode },
        },
      };
    }
    case 'fork': {
      const parts = arg.split(/\s+/).filter(Boolean);
      const sub = parts[0];
      if (!sub) return { ok: false, error: '/fork 需要 create|cancel|archive|pause|resume' };
      if (sub === 'create') {
        const missionParts = [];
        let baseline = false;
        for (const p of parts.slice(1)) {
          if (p === '--baseline') baseline = true;
          else missionParts.push(p);
        }
        const mission = missionParts.join(' ').trim();
        if (!mission) return { ok: false, error: '/fork create 需要 <mission> [--baseline]' };
        return { ok: true, action: { type: 'human', kind: 'fork.create', payload: { mission, ...(baseline ? { baseline: true } : {}) } } };
      }
      if (['cancel', 'archive', 'pause', 'resume'].includes(sub)) {
        const forkId = parts[1];
        if (!forkId) return { ok: false, error: `/fork ${sub} 需要 <forkId>` };
        const payload = { forkId };
        if (sub === 'cancel') payload.reason = 'human_cancel';
        if (sub === 'archive') payload.reason = 'human_archive';
        const needConfirm = sub === 'cancel' || sub === 'archive';
        return {
          ok: true,
          action: {
            type: 'human',
            kind: `fork.${sub}`,
            payload,
            ...(needConfirm ? { confirm: { text: sub === 'cancel' ? `取消 fork ${forkId}？子分支停止但不删除子账本。` : `归档 fork ${forkId}？子分支停止、保留账本与证据，之后不再自动恢复。` } } : {}),
          },
        };
      }
      return { ok: false, error: `/fork 子命令不支持：${sub}（支持 create|cancel|archive|pause|resume）` };
    }
    case 'tools':
      return { ok: true, action: { type: 'view', view: 'tools' } };
    case 'experience':
      return { ok: true, action: { type: 'view', view: 'civilization' } };
    case 'boot':
      return { ok: true, action: { type: 'view', view: 'boot' } };
    case 'settings':
      return { ok: true, action: { type: 'settings' } };
    case 'plugins':
      return { ok: true, action: { type: 'view', view: 'plugins' } };
    case 'followup': {
      if (!arg) return { ok: false, error: '/followup 需要文本' };
      return { ok: true, action: { type: 'queue', delivery: 'followup', text: arg } };
    }
    default:
      return { ok: false, error: `未知命令 /${cmd}（输入 /help 查看命令）` };
  }
}

export { HINT_KINDS, budgetMode };
