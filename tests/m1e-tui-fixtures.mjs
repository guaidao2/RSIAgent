// TUI 快照 golden 的确定性夹具：固定账本时间（openLedger now）、固定 ID、固定事件序列。
// 只落在测试临时目录；不访问真实终端/网络。
import fs from 'node:fs';
import path from 'node:path';
import { openLedger } from '../src/kernel/ledger.mjs';
import { writeUiPluginVersion } from './m1e-helpers.mjs';

export const FIXED_NOW = '2026-01-02T03:04:05.000Z';
export const SESSION_A = 'ses-0000abcd-00000001';
export const RUN_A = 'run-0000abcd-00000001';
export const RUN_B = 'run-0000abcd-00000002';

export function writeFixedHome(home, { unlimited = false } = {}) {
  fs.mkdirSync(home, { recursive: true });
  const cfg = {
    model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'gpt-4o', contextWindow: 1000000, maxOutputTokens: 64000, vision: true },
    ...(unlimited ? { budget: { mode: 'unlimited', maxTurns: 40, maxActions: 100, wallClockMs: 7200000 } } : { budget: { mode: 'limited', maxTurns: 40, maxActions: 100, wallClockMs: 7200000 } }),
  };
  const file = path.join(home, 'config.json');
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  // 与 rsi setup/config set 的落盘权限一致：Linux 上避免 config_permissions_too_open 告警
  // 改变快照标题的告警计数（golden 跨平台一致）。
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows 上 chmod 不保证生效；不需要 */
  }
}

const ev = (type, data, extra = {}) => ({ type, actor: extra.actor ?? { kind: 'kernel', id: 'main' }, data, sessionId: extra.sessionId ?? null, runId: extra.runId ?? null });

/** 会话 A：goal + 两条 hint + 开放 intent + 一条 met bash 动作 + boot.digest（固定 ID/时间）。 */
export async function seedRestoredSession(ws, { budgetMode = 'limited', withAction = true } = {}) {
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws, now: FIXED_NOW });
  const run = (type, data, extra = {}) => l.append(ev(type, data, extra), { fsync: true });
  run('session.started', { goal: '恢复目标：检查现有账本并补齐图片读取', createdBy: 'human', channel: 'cli' }, { actor: { kind: 'human', id: 'cli' }, sessionId: SESSION_A });
  run('human.hint', { kind: 'directive', text: '保持只读，不要改配置', persistence: 'session', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' }, sessionId: SESSION_A });
  run('human.hint', { kind: 'constraint', text: '只读检查', persistence: 'workspace', channel: 'cli', verified: true }, { actor: { kind: 'human', id: 'cli' }, sessionId: SESSION_A });
  run('run.started', { goal: '恢复目标：检查现有账本并补齐图片读取', parentRunId: null, previousRunId: null, resumed: false, workspace: ws.replace(/\\/g, '/'), workspaceId: l.workspaceId, platform: 'test', nodeVersion: 'v22.20.0', bashPath: 'bash', configSha: `sha256:${'1'.repeat(64)}`, promptSetSha: `sha256:${'2'.repeat(64)}`, model: 'gpt-4o', budget: { mode: budgetMode, maxTurns: 40, maxActions: 100, wallClockMs: 7200000, maxTokens: null }, activeModes: [], globalStatus: 'empty' }, { sessionId: SESSION_A, runId: budgetMode === 'unlimited' ? RUN_B : RUN_A });
  run('boot.digest', { digestSha256: `sha256:${'a'.repeat(64)}`, bytes: 1234, maxBytes: 4096, truncated: false, sections: [{ name: 'goal' }, { name: 'hints' }, { name: 'tools' }] }, { sessionId: SESSION_A, runId: budgetMode === 'unlimited' ? RUN_B : RUN_A });
  run('intent.created', { intentId: 'int-0000abcd-00000001', title: '补齐图片读取验收', trigger: 'human_hint', state: 'open' }, { sessionId: SESSION_A, runId: budgetMode === 'unlimited' ? RUN_B : RUN_A });
  if (withAction) {
    const rid = budgetMode === 'unlimited' ? RUN_B : RUN_A;
    run('turn.started', { turn: 1 }, { sessionId: SESSION_A, runId: rid });
    run('model.response', { turn: 1, finishReason: 'tool_calls', text: '先看目录', toolCalls: [{ callIndex: 0, callId: 'c1', name: 'bash', arguments: { command: 'echo hello && pwd', expect: { statement: '输出 hello', assertions: [{ type: 'stdout_contains', value: 'hello' }] } } }], usage: { input: 120, output: 30 } }, { sessionId: SESSION_A, runId: rid });
    run('action.registered', { actionId: 'act-0000abcd-00000001', turn: 1, callIndex: 0, callId: 'c1', tool: 'bash', args: { command: 'echo hello && pwd', expect: { statement: '输出 hello', assertions: [{ type: 'stdout_contains', value: 'hello' }] } }, cwd: '/work/ws', timeoutMs: 120000 }, { sessionId: SESSION_A, runId: rid });
    run('action.started', { actionId: 'act-0000abcd-00000001', pgid: 1234, pid: 1235, startedAt: FIXED_NOW }, { sessionId: SESSION_A, runId: rid });
    run('evidence.recorded', { evidenceId: 'ev-0000abcd-00000001', actionId: 'act-0000abcd-00000001', kind: 'stdout', label: 'stdout', sha256: `sha256:${'b'.repeat(64)}`, bytes: 6, sourcePath: '.rsi/blobs/bb/' + 'b'.repeat(64) + '.bin' }, { sessionId: SESSION_A, runId: rid });
    run('evidence.recorded', { evidenceId: 'ev-0000abcd-00000002', actionId: 'act-0000abcd-00000001', kind: 'stderr', label: 'stderr', sha256: `sha256:${'c'.repeat(64)}`, bytes: 0, sourcePath: '.rsi/blobs/cc/' + 'c'.repeat(64) + '.bin' }, { sessionId: SESSION_A, runId: rid });
    run('action.executed', { actionId: 'act-0000abcd-00000001', tool: 'bash', outcome: 'completed', exitCode: 0, signal: null, startedAt: FIXED_NOW, endedAt: FIXED_NOW, durationMs: 42, argv: ['bash', '--noprofile', '--norc', '-c', 'echo hello && pwd'], cwd: '/work/ws', stdout: { sha256: `sha256:${'b'.repeat(64)}`, bytes: 6 }, stderr: { sha256: `sha256:${'c'.repeat(64)}`, bytes: 0 }, evidenceIds: ['ev-0000abcd-00000001', 'ev-0000abcd-00000002'], preview: { stdoutHead: 'hello\n', stdoutTail: '', stderrHead: '', stderrTail: '', truncated: false, invalidUtf8: 0 }, kill: null }, { sessionId: SESSION_A, runId: rid });
    run('expectation.evaluated', { actionId: 'act-0000abcd-00000001', verdict: 'met', matched: [{ type: 'stdout_contains', value: 'hello' }], unmatched: [], evaluator: 'rsi-eval/0.1' }, { sessionId: SESSION_A, runId: rid });
  }
  run('run.ended', { status: 'idle', finalMessageSeq: null, activeWallMs: budgetMode === 'unlimited' ? 1234 : 321 }, { sessionId: SESSION_A, runId: budgetMode === 'unlimited' ? RUN_B : RUN_A });
  l.close();
}

/** 追加一个 unexecuted 动作（unknown/待恢复）+ 待处理人类命令与会话关闭前的 pending 请求。 */
export async function seedUnknownAndPending(ws) {
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
  l.append(ev('run.started', { goal: '恢复目标：检查现有账本并补齐图片读取', previousRunId: RUN_A, budget: { mode: 'limited', maxTurns: 40, maxActions: 100, wallClockMs: 7200000, maxTokens: null }, model: 'gpt-4o' }, { sessionId: SESSION_A, runId: 'run-0000abcd-00000003' }), { fsync: true });
  l.append(ev('action.registered', { actionId: 'act-0000abcd-00000002', turn: 2, callIndex: 0, callId: 'c2', tool: 'bash', args: { command: 'sleep 99', expect: { statement: '等待' } }, cwd: '/work/ws' }, { sessionId: SESSION_A, runId: 'run-0000abcd-00000003' }), { fsync: true });
  l.close();
  fs.mkdirSync(path.join(ws, '.rsi', 'human'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, '.rsi', 'human', 'cmd-1765693200123456-abcdef99.json'),
    JSON.stringify({ schema: 'rsi.human/1', commandId: 'cmd-1765693200123456-abcdef99', kind: 'session.close', createdAt: FIXED_NOW, origin: { kind: 'ui' }, channel: 'ui', source: 'ui', confirmed: true, payload: { reason: 'human_close' } }),
    'utf8',
  );
  fs.mkdirSync(path.join(ws, '.rsi', 'requests'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.rsi', 'requests', 'req-1765693200123456-abcdef01.json'), JSON.stringify({ schema: 'rsi.request/1', requestId: 'req-1765693200123456-abcdef01', kind: 'claim.record', createdAt: FIXED_NOW, origin: {}, payload: {} }), 'utf8');
}

/** 一个包含 read_image 动作的成功事件序列（手动固定 ID/元数据，不依赖真实图片）。 */
export async function seedReadImageAction(ws) {
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws, now: FIXED_NOW });
  const run = (type, data, extra = {}) => l.append(ev(type, data, extra), { fsync: true });
  run('session.started', { goal: '检查图片', createdBy: 'human', channel: 'cli' }, { actor: { kind: 'human', id: 'cli' }, sessionId: SESSION_A });
  run('run.started', { goal: '检查图片', previousRunId: null, budget: { mode: 'limited', maxTurns: 40, maxActions: 100, wallClockMs: 7200000, maxTokens: null }, model: 'gpt-4o' }, { sessionId: SESSION_A, runId: RUN_A });
  run('boot.digest', { digestSha256: `sha256:${'e'.repeat(64)}`, bytes: 900, maxBytes: 4096, truncated: false, sections: [{ name: 'goal' }, { name: 'tools' }] }, { sessionId: SESSION_A, runId: RUN_A });
  run('turn.started', { turn: 1 }, { sessionId: SESSION_A, runId: RUN_A });
  run('model.response', { turn: 1, finishReason: 'tool_calls', text: '', toolCalls: [{ callIndex: 0, callId: 'img1', name: 'read_image', arguments: { path: 'images/demo.png', maxWidth: 1024 } }], usage: { input: 130, output: 20 } }, { sessionId: SESSION_A, runId: RUN_A });
  const img = { path: 'images/demo.png', format: 'png', originalFormat: 'png', mimeType: 'image/png', width: 640, height: 480, originalWidth: 800, originalHeight: 600, originalBytes: 12345, returnedBytes: 4567, frames: 1, sha256: 'd'.repeat(64), resizedSha256: 'f'.repeat(64) };
  run('action.registered', { actionId: 'act-0000abcd-00000010', turn: 1, callIndex: 0, callId: 'img1', tool: 'read_image', args: { path: 'images/demo.png', maxWidth: 1024 }, cwd: '/work/ws' }, { sessionId: SESSION_A, runId: RUN_A });
  run('evidence.recorded', { evidenceId: 'ev-0000abcd-00000010', actionId: 'act-0000abcd-00000010', kind: 'image', label: 'image of act-0000abcd-00000010', sha256: `sha256:${'d'.repeat(64)}`, bytes: 12345, sourcePath: 'images/demo.png', image: { format: 'png', originalFormat: 'png', mimeType: 'image/png', width: 640, height: 480, originalWidth: 800, originalHeight: 600, originalBytes: 12345, returnedBytes: 4567, frames: 1, resizedSha256: 'f'.repeat(64) } }, { sessionId: SESSION_A, runId: RUN_A });
  run('action.executed', { actionId: 'act-0000abcd-00000010', tool: 'read_image', outcome: 'completed', exitCode: null, signal: null, startedAt: FIXED_NOW, endedAt: FIXED_NOW, durationMs: 88, cwd: '/work/ws', argv: null, stdout: null, stderr: null, evidenceIds: ['ev-0000abcd-00000010'], preview: null, kill: null, image: img }, { sessionId: SESSION_A, runId: RUN_A });
  run('expectation.evaluated', { actionId: 'act-0000abcd-00000010', verdict: 'unjudged', matched: [], unmatched: [], evaluator: 'rsi-eval/0.1', reason: 'read-only-tool' }, { sessionId: SESSION_A, runId: RUN_A });
  run('run.ended', { status: 'idle', activeWallMs: 456 }, { sessionId: SESSION_A, runId: RUN_A });
  l.close();
}

/** 追加 workspace UI 插件 trial 启用 + 一个 quarantine 标记（固定版本/内容）。 */
export async function seedTrialPlugin(ws) {
  const fake = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.0', source: "process.stdout.write('trial');\n" });
  const qdir = path.join(ws, '.rsi', 'plugins', 'ui', 'tui', 'quarantine');
  fs.mkdirSync(qdir, { recursive: true });
  fs.writeFileSync(path.join(qdir, '1.9.0.json'), `${JSON.stringify({ schema: 'rsi.quarantine/1', quarantineId: 'qtn-fixed-1', reason: 'exit_nonzero', phase: 'runtime', createdAt: FIXED_NOW })}\n`, 'utf8');
  const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
  l.append({ type: 'plugin.lifecycle', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', from: 'candidate', to: 'trial', reason: 'oracle_met', layer: 'workspace', manifestSha256: fake.manifest.integrity.manifestSha256, filesSha256: fake.manifest.integrity.filesSha256, snapshotSha256: fake.manifest.integrity.snapshotSha256 } }, { fsync: true });
  l.append({ type: 'plugin.enabled', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', layer: 'workspace', reason: 'human_enable', previous: null } }, { fsync: true });
  l.append({ type: 'plugin.registry.swapped', actor: { kind: 'kernel', id: 'plugins' }, data: { registryRevision: 1, registrySha256: `sha256:${'9'.repeat(64)}`, previousRegistrySha256: null, rebuiltFromSeq: 0, active: { plugin: 'tui', version: '2.0.0', layer: 'workspace', state: 'trial' }, previousStable: {}, quarantined: [], reason: 'lifecycle' } }, { fsync: true });
  l.close();
}
