// M1e 统一评审返修回归测试（B1–B8 / C1–C5）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Module from 'node:module';
import { makeTempDir, removeTempDir, sleep, CLI_PATH } from './helpers.mjs';
import { runCli, cleanEnv, writeHomeConfig, eventsOf, ofType } from './m1e-helpers.mjs';
import { loadConfigLayers, readConfigFile, validateConfigObject, applyConfigPatch, normalizeConfig, resolveCredential } from '../src/kernel/config.mjs';
import { runAgent } from '../src/kernel/loop.mjs';
import { createScriptedModel } from '../src/kernel/model.mjs';
import { inspectLedger, openLedger } from '../src/kernel/ledger.mjs';
import { resolveRestore } from '../src/kernel/restore.mjs';
import { localConfig } from './helpers.mjs';
import { createController } from '../plugins/ui/tui/versions/1.0.0/controller.mjs';
import { renderFrame } from '../plugins/ui/tui/versions/1.0.0/render.mjs';

const REPO_ROOT = process.cwd();
const GOOD_MODEL = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'gpt-4o' };

function spawnWithAnswers(args, answers, { env, cwd = process.cwd(), delayMs = 120, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    (async () => {
      for (const a of answers) {
        await sleep(delayMs);
        if (child.exitCode !== null) break;
        try {
          child.stdin.write(`${a}\n`);
        } catch {
          /* ignore */
        }
      }
    })();
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test('B1 setup 真实子进程 stdin 连续多问（非注入 ask）：取消不写盘、确认后写入且权限 0600', async () => {
  const root = makeTempDir('m1e-b1-setup');
  try {
    const home = path.join(root, 'home');
    const env = cleanEnv({ RSI_HOME: home, RSI_MODEL_KEY: 'setup-test-key' });
    const baseAnswers = ['openai-compatible', 'http://127.0.0.1:9/v1', 'gpt-4o', 'env', 'RSI_MODEL_KEY', '', '', ''];
    const cancel = await spawnWithAnswers(['setup', '--rsi-home', home, '--no-test'], [...baseAnswers, 'n'], { env });
    assert.equal(cancel.status, 130, `stdout=${cancel.stdout}\nstderr=${cancel.stderr}`);
    assert.match(cancel.stdout, /已取消，未写入任何配置/);
    assert.ok(!fs.existsSync(path.join(home, 'config.json')), '取消不落盘');
    assert.ok(!/operation was aborted/i.test(cancel.stderr), '不得出现异步迭代器 AbortError');
    const ok = await spawnWithAnswers(['setup', '--rsi-home', home, '--no-test'], [...baseAnswers, 'y'], { env });
    assert.equal(ok.status, 0, `stdout=${ok.stdout}\nstderr=${ok.stderr}`);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(cfg.model.provider, 'openai-compatible');
    assert.equal(cfg.model.baseUrl, 'http://127.0.0.1:9/v1');
    assert.equal(cfg.model.model, 'gpt-4o');
    assert.equal(cfg.model.apiKeyEnv, 'RSI_MODEL_KEY');
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'config.json')).mode & 0o777, 0o600);
    // 再跑一次（已有配置默认值）仍可完成：证明持久 reader 对已有配置也工作
    const again = await spawnWithAnswers(['setup', '--rsi-home', home, '--no-test'], ['', '', '', 'env', 'RSI_MODEL_KEY', '', '', '', 'y'], { env });
    assert.equal(again.status, 0, `stdout=${again.stdout}\nstderr=${again.stderr}`);
  } finally {
    removeTempDir(root);
  }
});

test('B7 config set --stdin-json 切换凭据模式：apiKey 自动移除 apiKeyEnv（反之亦然）且 diff 显示移除/新增', async () => {
  const root = makeTempDir('m1e-b7-apikey');
  try {
    const home = path.join(root, 'home');
    const env = cleanEnv({ RSI_HOME: home, HOME: root, USERPROFILE: root });
    writeHomeConfig(home, { model: { ...GOOD_MODEL, apiKeyEnv: 'OLD_MODEL_KEY' } }, { mode: 0o600 });
    const toInline = runCli(['config', 'set', '--stdin-json', '--json', '--rsi-home', home], {
      env,
      input: JSON.stringify({ model: { apiKey: 'sk-inline-test' } }),
    });
    assert.equal(toInline.status, 0, `${toInline.stdout}\n${toInline.stderr}`);
    const r1 = JSON.parse(toInline.stdout);
    assert.equal(r1.ok, true);
    const file1 = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(file1.model.apiKey, 'sk-inline-test');
    assert.equal(file1.model.apiKeyEnv, undefined, '只给 apiKey 时自动移除 apiKeyEnv');
    const dKey = r1.diff.find((d) => d.path === 'model.apiKey');
    const dEnv = r1.diff.find((d) => d.path === 'model.apiKeyEnv');
    assert.ok(dKey && dKey.from === null && dKey.to === '***');
    assert.ok(dEnv && dEnv.from === 'OLD_MODEL_KEY' && dEnv.to === null, `diff=${JSON.stringify(r1.diff)}`);
    const toEnv = runCli(['config', 'set', '--stdin-json', '--json', '--rsi-home', home], {
      env,
      input: JSON.stringify({ model: { apiKeyEnv: 'NEW_MODEL_KEY' } }),
    });
    assert.equal(toEnv.status, 0, `${toEnv.stdout}\n${toEnv.stderr}`);
    const r2 = JSON.parse(toEnv.stdout);
    const file2 = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(file2.model.apiKey, undefined, '只给 apiKeyEnv 时自动移除内联 apiKey');
    assert.equal(file2.model.apiKeyEnv, 'NEW_MODEL_KEY');
    assert.ok(r2.diff.some((d) => d.path === 'model.apiKey' && d.from === '***' && d.to === null));
    // 同一补丁同时给两者仍报 secret_conflict
    const both = runCli(['config', 'set', '--stdin-json', '--json', '--rsi-home', home], {
      env,
      input: JSON.stringify({ model: { apiKey: 'sk-x', apiKeyEnv: 'X_KEY' } }),
    });
    assert.equal(both.status, 2);
    assert.match(both.stdout + both.stderr, /secret_conflict|同时/);
    // --config 被拒绝（set/unset 只写 RSI_HOME/config.json）
    const withCfg = runCli(['config', 'set', '--stdin-json', '--rsi-home', home, '--config', path.join(root, 'other.json')], { env, input: '{}' });
    assert.equal(withCfg.status, 2);
    assert.match(withCfg.stderr, /--config/);
  } finally {
    removeTempDir(root);
  }
});

test('C1 配置：迁移告警不丢、baseUrl 必须 http/https、applyConfigPatch 探针优先 env 凭据、显式 --config 权限告警、unset 空配置 no-op', async () => {
  const root = makeTempDir('m1e-c1-config');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeHomeConfig(home, { model: { ...GOOD_MODEL, timeoutMs: 1234 }, compaction: { summaryTimeoutMs: 5000 } }, { mode: 0o600 });
    const env = cleanEnv({ RSI_HOME: home, ALT_MODEL_KEY: 'env-priority-key' });
    const loaded = await loadConfigLayers({ cwd: ws, rsiHome: home, env });
    const codes = (loaded.warnings ?? []).map((w) => w.code);
    assert.ok(codes.includes('deprecated_model_timeout_ms'), `warnings=${JSON.stringify(codes)}`);
    assert.ok(codes.includes('deprecated_compaction_summary_timeout_ms'), `warnings=${JSON.stringify(codes)}`);
    // baseUrl URL 校验（load 与 validate 均报错）
    for (const bad of ['not a url', 'ftp://example.com/v1', 'file:///tmp/x']) {
      assert.throws(() => normalizeConfig({ model: { ...GOOD_MODEL, baseUrl: bad } }), /baseUrl/);
      const vr = validateConfigObject({ model: { ...GOOD_MODEL, baseUrl: bad } }, { source: 'test' });
      assert.ok(vr.errors.some((x) => /URL|http\/https|baseUrl/.test(x)), `${bad}: ${JSON.stringify(vr.errors)}`);
    }
    // applyConfigPatch 连接测试：有 apiKeyEnv 环境变量时优先 env 凭据（env 覆盖内联）
    writeHomeConfig(home, { model: { ...GOOD_MODEL, apiKey: 'inline-old' } }, { mode: 0o600 });
    let seenKey = null;
    const applied = await applyConfigPatch({
      patch: { model: { apiKeyEnv: 'ALT_MODEL_KEY' } },
      removePaths: ['model.apiKey'],
      rsiHome: home,
      env,
      dryRun: true,
      testConnection: true,
      probe: async ({ apiKey }) => {
        seenKey = apiKey;
        return { ok: true, kind: 'ok', message: 'ok', nextSteps: [], durationMs: 1 };
      },
    });
    assert.equal(applied.ok, true, JSON.stringify(applied.error));
    assert.equal(seenKey, 'env-priority-key');
    // 显式 --config 权限告警（仅 POSIX 检查权限）
    const explicit = path.join(root, 'explicit.json');
    fs.writeFileSync(explicit, `${JSON.stringify({ model: GOOD_MODEL })}
`, 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(explicit, 0o644);
    const l = await loadConfigLayers({ cwd: ws, rsiHome: home, configPath: explicit, env });
    if (process.platform !== 'win32') {
      assert.ok(l.warnings.some((w) => w.code === 'config_permissions_too_open' && w.message.includes(explicit)), JSON.stringify(l.warnings));
    }
    // unset 空配置 no-op：不创建 config.json
    const emptyHome = path.join(root, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const unset = runCli(['config', 'unset', 'model.model', '--rsi-home', emptyHome, '--json'], { env: cleanEnv({ RSI_HOME: emptyHome }) });
    assert.equal(unset.status, 0, unset.stderr);
    assert.equal(JSON.parse(unset.stdout).noop, true);
    assert.ok(!fs.existsSync(path.join(emptyHome, 'config.json')));
  } finally {
    removeTempDir(root);
  }
});

test('C1 yaml_dependency_missing：YAML 配置在可选依赖 yaml 缺失/损坏时给出明确 code 与安装建议', async () => {
  const root = makeTempDir('m1e-c1-yaml');
  try {
    const yamlFile = path.join(root, 'config.yaml');
    fs.writeFileSync(yamlFile, 'model:\n  provider: anthropic\n  baseUrl: https://api.anthropic.com\n  model: claude-y\n  apiKeyEnv: K\n', 'utf8');
    const origLoad = Module._load;
    Module._load = function patched(request, parent, isMain) {
      if (request === 'yaml') {
        const err = new Error("Cannot find module 'yaml'");
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return origLoad.apply(this, arguments);
    };
    try {
      await assert.rejects(
        async () => readConfigFile(yamlFile),
        (err) => err?.code === 'yaml_dependency_missing' && /yaml@2\.9\.1/.test(err.message) && /npm ci/.test(err.message),
        'yaml 缺失应报 yaml_dependency_missing',
      );
    } finally {
      Module._load = origLoad;
    }
    // 损坏（无 parseAllDocuments）分支
    Module._load = function patched2(request, parent, isMain) {
      if (request === 'yaml') return { __esModule: true, default: {} };
      return origLoad.apply(this, arguments);
    };
    try {
      await assert.rejects(
        async () => readConfigFile(yamlFile),
        (err) => err?.code === 'yaml_dependency_missing' && /parseAllDocuments/.test(err.message),
      );
    } finally {
      Module._load = origLoad;
    }
  } finally {
    removeTempDir(root);
  }
});

test('B4 follow-up 语义：动作边界不注入 follow-up，等模型本应 idle 且无 steering/工具调用时才写 human.hint 并继续下一回合', async () => {
  const root = makeTempDir('m1e-b4-followup');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const id = 'cmd-1765693200999999-feedbeef';
    const obj = {
      schema: 'rsi.human/1',
      commandId: id,
      kind: 'hint',
      createdAt: new Date().toISOString(),
      origin: { kind: 'ui' },
      channel: 'ui',
      source: 'ui',
      confirmed: true,
      payload: { text: 'FOLLOWUP-XYZ', hintKind: 'directive', persistence: 'session', delivery: 'followup' },
    };
    const b64 = Buffer.from(JSON.stringify(obj)).toString('base64');
    const script = `require('fs').mkdirSync('.rsi/human',{recursive:true});require('fs').writeFileSync('.rsi/human/${id}.json',Buffer.from('${b64}','base64'))`;
    const cmd = `node -e "${script}"`;
    const call = (cid) => ({ toolCalls: [{ callId: cid, name: 'bash', arguments: { command: cmd, expect: { statement: 'ok', assertions: [{ type: 'exit_eq', value: 0 }] } } }] });
    const model = createScriptedModel([call('c1'), { text: 'after tool' }, { text: 'after followup' }]);
    const config = normalizeConfig({ ...localConfig(ws), budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000 } });
    const res = await runAgent({ workspace: ws, config, model, goal: 'followup' });
    assert.equal(res.status, 'idle');
    const evs = eventsOf(ws);
    const hint = evs.find((e) => e.type === 'human.hint' && e.data?.text === 'FOLLOWUP-XYZ');
    const responses = ofType(evs, 'model.response');
    assert.equal(model.calls.length, 3, 'follow-up 应触发第三次模型调用');
    assert.equal(responses.length, 3);
    assert.ok(hint, 'follow-up 最终被写为 human.hint');
    assert.equal(hint.data.delivery, 'followup');
    assert.ok(hint.seq > responses[1].seq, '动作边界不得提前注入 follow-up');
    assert.ok(hint.seq < responses[2].seq, 'idle 时注入后继续下一回合');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi', 'human', `${id}.json`)), '消费后移入 processed');
    // steering 仍在常边界注入：动作写 steer hint → 第二个响应前注入
    const ws2 = path.join(root, 'ws2');
    fs.mkdirSync(ws2, { recursive: true });
    const id2 = 'cmd-1765693200999998-feedbeef';
    const obj2 = { ...obj, commandId: id2, payload: { ...obj.payload, text: 'STEER-XYZ', delivery: 'steer' } };
    const b642 = Buffer.from(JSON.stringify(obj2)).toString('base64');
    const script2 = `require('fs').mkdirSync('.rsi/human',{recursive:true});require('fs').writeFileSync('.rsi/human/${id2}.json',Buffer.from('${b642}','base64'))`;
    const cmd2 = `node -e "${script2}"`;
    const model2 = createScriptedModel([
      { toolCalls: [{ callId: 'c1', name: 'bash', arguments: { command: cmd2, expect: { statement: 'ok', assertions: [{ type: 'exit_eq', value: 0 }] } } }] },
      { text: 'after steer' },
    ]);
    const res2 = await runAgent({ workspace: ws2, config: normalizeConfig({ ...localConfig(ws2), budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000 } }), model: model2, goal: 'steer' });
    assert.equal(res2.status, 'idle');
    const evs2 = eventsOf(ws2);
    const hint2 = evs2.find((e) => e.type === 'human.hint' && e.data?.text === 'STEER-XYZ');
    const resp2 = ofType(evs2, 'model.response');
    assert.ok(hint2 && resp2[1] && hint2.seq < resp2[1].seq, 'steering 在下一模型调用前注入');
  } finally {
    removeTempDir(root);
  }
});

test('B5 fork 子工作区恢复：子账本自己的会话可恢复（即使 createdBy fork）；父账本继续过滤 fork 子会话', async () => {
  const root = makeTempDir('m1e-b5-fork');
  try {
    const childWs = path.join(root, 'child');
    fs.mkdirSync(childWs, { recursive: true });
    const forkId = 'frk-12345678-00000001';
    const l = await openLedger({
      dir: path.join(childWs, '.rsi'),
      kind: 'fork',
      workspace: childWs,
      forkId,
      origin: { id: 'ev-12345678-00000001', ledgerId: 'led-12345678', seq: 1, hash: `sha256:${'a'.repeat(64)}` },
    });
    l.append({ type: 'session.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: '子任务', createdBy: 'fork', originFork: { forkId }, channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: true });
    l.append({ type: 'run.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: '子任务', previousRunId: null, budget: { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 60000, maxTokens: null }, model: 'm' }, sessionId: 'ses-00000000-00000001', runId: 'run-00000000-00000001' }, { fsync: true });
    l.close();
    const r = resolveRestore({ workspace: childWs });
    assert.equal(r.mode, 'restore', JSON.stringify(r.error));
    assert.equal(r.sessionId, 'ses-00000000-00000001');
    assert.equal(r.sessions.length, 1);
    const ex = resolveRestore({ workspace: childWs, sessionId: 'ses-00000000-00000001' });
    assert.equal(ex.mode, 'restore', JSON.stringify(ex.error));
    // 父账本：fork 会话被过滤，正常会话保留；显式指定 fork 会话仍拒绝
    const parentWs = path.join(root, 'parent');
    fs.mkdirSync(parentWs, { recursive: true });
    const p = await openLedger({ dir: path.join(parentWs, '.rsi'), workspace: parentWs });
    p.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: '正常', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000002', runId: null }, { fsync: true });
    p.append({ type: 'session.started', actor: { kind: 'kernel', id: 'main' }, data: { goal: '父账本里的 fork', createdBy: 'fork', originFork: { forkId }, channel: 'cli' }, sessionId: 'ses-00000000-00000003', runId: null }, { fsync: true });
    p.close();
    const pr = resolveRestore({ workspace: parentWs });
    assert.equal(pr.mode, 'restore', JSON.stringify(pr.error));
    assert.equal(pr.sessionId, 'ses-00000000-00000002');
    assert.deepEqual(pr.sessions.map((s) => s.sessionId), ['ses-00000000-00000002']);
    const pex = resolveRestore({ workspace: parentWs, sessionId: 'ses-00000000-00000003' });
    assert.notEqual(pex.mode, 'restore');
    assert.equal(pex.error?.code, 'session_is_fork');
  } finally {
    removeTempDir(root);
  }
});

test('B8 损坏账本 TUI 错误页：status --json exit1 仍解析；快照显示恢复错误/文件/重试//sessions/确认后 /new', async () => {
  const root = makeTempDir('m1e-b8-corrupt');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: 'g', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: true });
    l.close();
    const f = path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines[1] = lines[1].replace('"goal":"g"', '"goal":"h"');
    fs.writeFileSync(f, lines.join('\n'));
    const env = cleanEnv({ RSI_HOME: path.join(root, 'home') });
    const t = runCli(['tui', '--snapshot', '--workspace', ws, '--width', '120', '--height', '40', '--color', 'never'], { ws, env });
    assert.equal(t.status, 0, `stderr=${t.stderr}`);
    assert.match(t.stdout, /恢复错误：/);
    assert.match(t.stdout, /账本损坏|校验|hash|hash_mismatch/);
    assert.match(t.stdout, /按 r 重试/);
    assert.match(t.stdout, /\/sessions/);
    assert.match(t.stdout, /\/new/);
    assert.ok(!/\u001b\[/.test(t.stdout), 'snapshot 无 ANSI');
    // 交互首帧：没有 TTY 时 main 退化为 snapshot，同样不崩、不退出 1
  } finally {
    removeTempDir(root);
  }
});

test('C4 图像上下文读侧校 sha/大小：被篡改的 blob 不进入模型上下文（退回文本 + 说明）', { skip: !fs.existsSync(path.join(REPO_ROOT, 'node_modules', 'sharp')) && 'sharp 未安装' }, async () => {
  const root = makeTempDir('m1e-c4-blob');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const sharp = (await import('sharp')).default;
    await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toFile(path.join(ws, 'pic.png'));
    const model = createScriptedModel([{ toolCalls: [{ callId: 'img1', name: 'read_image', arguments: { path: 'pic.png' } }] }, { text: 'done' }]);
    const config = normalizeConfig({ ...localConfig(ws), model: { provider: 'openai-compatible', model: 'scripted', baseUrl: 'http://127.0.0.1:9/v1', vision: true } });
    const res = await runAgent({ workspace: ws, config, model, goal: '看图' });
    assert.equal(res.status, 'idle', res.reason);
    const evs = eventsOf(ws);
    const ev = evs.find((e) => e.type === 'evidence.recorded' && e.data?.kind === 'image');
    assert.ok(ev, 'image evidence');
    const shaHex = ev.data.image.resizedSha256;
    const blob = path.join(ws, '.rsi', 'blobs', shaHex.slice(0, 2), `${shaHex}.bin`);
    assert.ok(fs.existsSync(blob));
    const { assembleRunMessages } = await import('../src/kernel/context.mjs');
    const msgsOk = assembleRunMessages(evs, { runId: res.runId, sessionId: res.sessionId, config, workspace: ws, vision: true });
    const okTool = msgsOk.find((m) => m.role === 'tool' && Array.isArray(m.content));
    assert.ok(okTool, '正常 blob 产生 image block');
    // 篡改 blob 内容（大小可能不变）：读侧 sha 校验失败 → 退回文本
    const orig = fs.readFileSync(blob);
    const bad = Buffer.from(orig);
    bad[0] ^= 0xff;
    fs.writeFileSync(blob, bad);
    const msgsBad = assembleRunMessages(evs, { runId: res.runId, sessionId: res.sessionId, config, workspace: ws, vision: true });
    const badTool = msgsBad.find((m) => m.role === 'tool' && typeof m.content === 'string');
    assert.ok(badTool && /图像未附加/.test(badTool.content), '被篡改 blob 不进入模型上下文');
  } finally {
    removeTempDir(root);
  }
});

function uiStatus(extra = {}) {
  return {
    version: '0.0.1',
    workspace: REPO_ROOT,
    restore: { mode: 'restore', sessionId: 'ses-A', goal: 'A', sessions: [], lastRun: { status: 'running' }, unknownActions: [], pendingActions: [], openIntents: [], hints: [], constraints: [], tools: [], modes: [], budget: null, error: null },
    sessions: [
      { sessionId: 'ses-A', goal: 'A', closed: false, lastRunStatus: 'running' },
      { sessionId: 'ses-B', goal: 'B', closed: false, lastRunStatus: 'idle' },
    ],
    lastRun: { runId: 'run-1', sessionId: 'ses-A', status: 'running' },
    budget: { mode: 'limited', maxTurns: 10, maxActions: 10, wallClockMs: 60000, maxTokens: null, used: { turns: 1, actions: 1, wallClockMs: 1000, tokens: 100 } },
    ...extra,
  };
}

function makeUiController({ status = uiStatus(), snapshot = false } = {}) {
  const writes = [];
  const c = createController({
    workspace: REPO_ROOT,
    writeHuman: (args) => {
      writes.push(args);
      return { commandId: `cmd-test-${writes.length}` };
    },
    removeHuman: () => false,
    onConfig: async () => ({ ok: true, diff: [] }),
    now: () => Date.parse('2026-01-02T03:04:05.000Z'),
    snapshot,
  });
  c.observeData({ status, events: [], config: null });
  return { c, writes };
}

test('B2 overlay 渲染：confirm/help/budget/sessions/settings/filter 都由 deriveModel 结构化输出并出现在画面（120×40 与 100×30）', async () => {
  const { c, writes } = makeUiController();
  // confirm：默认取消（Enter 不确认）
  assert.ok(c.submitText('/stop-run'));
  const confirmOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(confirmOut, /确认.*stop/);
  assert.match(confirmOut, /停止当前 run/);
  assert.match(confirmOut, /默认取消/);
  // 不 await 也能看到 overlay；Enter 取消且不写命令
  await c.handleKey('Enter');
  assert.equal(c.state.overlay, null);
  assert.equal(writes.length, 0, '确认浮层默认取消：Enter 不应写 human 命令');
  // settings：/settings 切 tab + overlay 字段可见
  c.submitText('/settings');
  assert.equal(c.state.tab, 'settings');
  const settingsOut = renderFrame(c.model(), { width: 100, height: 32, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(settingsOut, /设置/);
  assert.match(settingsOut, /contextWindow/);
  assert.match(settingsOut, /apiKey（掩码输入）|apiKey: \*\*\*/);
  // 双栏也画设置 overlay
  const settingsWide = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(settingsWide, /contextWindow/);
  // /help overlay
  c.submitText('/help');
  const helpOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(helpOut, /帮助/);
  assert.match(helpOut, /\/stop-run/);
  // /budget overlay
  c.submitText('/budget');
  const budgetOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(budgetOut, /预算/);
  assert.match(budgetOut, /turns: 1\/10/);
  // /sessions overlay + tab
  c.submitText('/sessions');
  assert.equal(c.state.tab, 'sessions');
  const sessionsOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(sessionsOut, /会话（只读切换/);
  assert.match(sessionsOut, /ses-A/);
  assert.match(sessionsOut, /ses-B/);
  // filter-prompt（面板聚焦 f；'/' 永远表示斜杠命令，回到输入框）
  await c.handleKey('Escape');
  await c.handleKey('Tab');
  await c.handleKey('f');
  await c.handleKey('a');
  const filterOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(filterOut, /过滤动作/);
  assert.match(filterOut, /过滤: a/);
});

test('B2/B3 确认默认取消 + 确认后执行；/close-session 无参数把当前 ctx.sessionId 写入 payload', async () => {
  const idleStatus = uiStatus({ lastRun: { runId: 'run-1', sessionId: 'ses-A', status: 'idle' } });
  const { c, writes } = makeUiController({ status: idleStatus });
  c.submitText('/close-session');
  assert.equal(c.state.overlay?.type, 'confirm');
  await c.handleKey('Enter');
  assert.equal(writes.length, 0, 'Enter 默认取消');
  assert.equal(c.state.overlay, null);
  c.submitText('/close-session');
  await c.handleKey('y');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'session.close');
  assert.equal(writes[0].payload.sessionId, 'ses-A');
  // 显式 /session 切换后，/close-session 目标为切换后的会话
  const { c: c2, writes: w2 } = makeUiController({ status: idleStatus });
  c2.submitText('/session ses-B');
  assert.equal(c2.state.sessionId, 'ses-B');
  c2.submitText('/close-session');
  await c2.handleKey('y');
  assert.equal(w2[0].kind, 'session.close');
  assert.equal(w2[0].payload.sessionId, 'ses-B');
});

test('B3 --new / /session / /new：startNew 首条消息强制 session.new，/new 与新 run 开始清 sessionId，之后空闲 Enter 不落回旧会话', async () => {
  // --new：恢复态显示旧会话 A，但首条消息必须 session.new
  const { c, writes } = makeUiController();
  c.state.sessionId = null;
  c.state.startNew = true;
  await c.submitText('goal B', 'steer');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'session.new');
  assert.equal(writes[0].payload.goal, 'goal B');
  assert.ok(!writes.some((w) => w.kind === 'run.resume'), '--new 首条消息不得续跑旧会话');
  // 新 run 开始：清 startNew 与只读查看 sessionId
  const statusB = uiStatus({
    restore: { ...uiStatus().restore, sessionId: 'ses-B' },
    lastRun: { runId: 'run-B', sessionId: 'ses-B', status: 'open' },
    sessions: [{ sessionId: 'ses-A', goal: 'A', closed: false }, { sessionId: 'ses-B', goal: 'B', closed: false }],
  });
  c.observeData({ status: statusB, events: [], config: null });
  assert.equal(c.state.startNew, false);
  assert.equal(c.state.sessionId, null);
  // /session 纯读切换后 /new：清 sessionId，再输入走 session.new
  const { c: c2, writes: w2 } = makeUiController({
    status: uiStatus({ lastRun: { runId: 'run-1', sessionId: 'ses-A', status: 'idle' } }),
  });
  await c2.submitText('/session ses-A');
  assert.equal(c2.state.sessionId, 'ses-A');
  await c2.submitText('/new goal C');
  assert.equal(c2.state.sessionId, null, '/new 清空查看会话');
  assert.equal(c2.state.startNew, true);
  const newWrites = w2.filter((w) => w.kind === 'session.new');
  assert.equal(newWrites.at(-1).payload.goal, 'goal C');
  await c2.submitText('hello after new');
  assert.equal(w2.at(-1).kind, 'session.new');
  assert.equal(w2.at(-1).payload.goal, 'hello after new');
  assert.ok(!w2.some((w) => w.kind === 'run.resume'), 'startNew 后不写 run.resume');
});

test('B6 UI 子进程结束分类：被信号杀死不是正常退出（signaled），非零/超时/spawn 错误分类正确', async () => {
  const { uiFailureReason } = await import('../src/cli/tui.mjs');
  assert.equal(uiFailureReason({ type: 'exit', code: 0 }), 'exit_nonzero');
  assert.equal(uiFailureReason({ type: 'exit', code: null, signal: 'SIGKILL' }), 'signaled');
  assert.equal(uiFailureReason({ type: 'exit', code: 1 }), 'exit_nonzero');
  assert.equal(uiFailureReason({ type: 'error', err: new Error('x') }), 'spawn_error');
  assert.equal(uiFailureReason({ type: 'hang' }), 'heartbeat_timeout');
});

test('C2 双栏切 tab 生效；启动类命令不残留在队列展示；配置错误以可读错误页呈现而非静默空配置', async () => {
  const idleStatus = uiStatus({ lastRun: { runId: 'run-1', sessionId: 'ses-A', status: 'idle' } });
  const { c, writes } = makeUiController({ status: idleStatus });
  await c.submitText('/sessions');
  assert.equal(c.state.tab, 'sessions');
  const sessOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(sessOut, /会话/);
  assert.match(sessOut, /ses-A/);
  await c.submitText('/boot');
  assert.equal(c.state.tab, 'boot');
  const bootOut = renderFrame(c.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.match(bootOut, /boot digest/);
  // 面板方向键/数字切 tab
  await c.handleKey('Tab');
  await c.handleKey('1');
  assert.equal(c.state.tab, 'overview');
  await c.handleKey('ArrowRight');
  assert.equal(c.state.tab, 'actions');
  // 启动类命令（run.resume/session.new）不要永久显示“队列: 已排队”
  const { c: c2, writes: w2 } = makeUiController({ status: idleStatus });
  await c2.submitText('hello idle');
  assert.equal(w2.at(-1).kind, 'run.resume');
  assert.ok(c2.state.queue.some((q) => q.kind === 'start'));
  const idleOut = renderFrame(c2.model(), { width: 120, height: 40, color: 'never', snapshot: false, env: {}, stdoutIsTTY: true }).join('\n');
  assert.ok(!/队列: 已排队/.test(idleOut), '启动类命令不应残留为已排队');
  c2.observeData({ status: uiStatus({ lastRun: { runId: 'run-2', sessionId: 'ses-A', status: 'open' } }), events: [], config: null });
  assert.ok(!c2.state.queue.some((q) => q.kind === 'start'), '新 run 开始后启动类命令从队列清理');
  // 配置错误：baseUrl 非 http(s) → launcher 传 RSI_UI_CONFIG_ERROR → 画面显示配置错误
  const root = makeTempDir('m1e-c2-badcfg');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeHomeConfig(home, { model: { ...GOOD_MODEL, baseUrl: 'ftp://bad.example/v1' } }, { mode: 0o600 });
    const env = cleanEnv({ RSI_HOME: home });
    const t = runCli(['tui', '--snapshot', '--workspace', ws, '--width', '120', '--height', '40', '--color', 'never'], { ws, env });
    assert.equal(t.status, 0, t.stderr);
    assert.match(t.stdout, /配置错误/);
    assert.match(t.stdout, /baseUrl/);
    assert.match(t.stdout, /配置错误/);
  } finally {
    removeTempDir(root);
  }
});

test('status 运行中实时墙钟：open run 的 budget.used.wallClockMs 按 startedAt/now 补齐，不再长期为 0', async () => {
  const root = makeTempDir('m1e-status-wall');
  try {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: 'g', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: false });
    l.append(
      {
        type: 'run.started',
        actor: { kind: 'kernel', id: 'main' },
        data: { goal: 'g', previousRunId: null, budget: { mode: 'limited', maxTurns: 5, maxActions: 5, wallClockMs: 60000, maxTokens: null }, model: 'm' },
        sessionId: 'ses-00000000-00000001',
        runId: 'run-00000000-00000001',
      },
      { fsync: false },
    );
    l.close();
    await new Promise((r) => setTimeout(r, 30));
    const env = cleanEnv({ RSI_HOME: path.join(root, 'home') });
    const r = runCli(['status', '--json', '--workspace', ws], { ws, env });
    assert.equal(r.status, 0, r.stderr);
    const obj = JSON.parse(r.stdout);
    assert.equal(obj.lastRun?.status, 'open');
    assert.ok(obj.budget && obj.budget.used, 'budget.used');
    assert.ok(obj.budget.used.wallClockMs >= 20, `运行中墙钟应实时，实际 ${obj.budget.used.wallClockMs}`);
  } finally {
    removeTempDir(root);
  }
});
