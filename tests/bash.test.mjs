import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  resolveBash,
  runAction,
  resolveActionCwd,
  buildActionEnv,
  envDigest,
  pidFilePath,
  EMPTY_SHA256,
} from '../src/kernel/bash.mjs';
import { makeTempDir, removeTempDir, sleep, setEnv, REPO_ROOT } from './helpers.mjs';

let root;
let ws;
let bashPath;
const PLATFORM_METHOD = process.platform === 'win32' ? 'msys-group' : 'posix-group';

before(async () => {
  root = makeTempDir('bash');
  ws = fs.mkdtempSync(path.join(root, 'ws-'));
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  const info = await resolveBash({});
  bashPath = info.path;
});
after(() => removeTempDir(root));

function run(opts = {}, hooks = {}) {
  return runAction({ bashPath, workspace: ws, ...opts }, hooks);
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function countProcesses(marker) {
  const r = await run({ command: `ps -ef | grep '[s]leep ${marker}' | grep -v grep | wc -l` });
  assert.equal(r.outcome, 'completed');
  return Number(fs.readFileSync(r.stdout.path, 'utf8').trim());
}

async function waitUntilNoProcesses(marker, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let n = await countProcesses(marker);
  while (n !== 0 && Date.now() < deadline) {
    await sleep(100);
    n = await countProcesses(marker);
  }
  return n;
}

test('resolveBash：异步返回 {path,source,uname}；绝对路径存在；缓存；uname 符合平台', async () => {
  const info = await resolveBash({});
  assert.equal(typeof info.path, 'string');
  assert.ok(path.isAbsolute(info.path));
  assert.ok(fs.existsSync(info.path));
  assert.ok(['config', 'where-bash', 'where-git', 'fallback'].includes(info.source));
  assert.equal(typeof info.uname, 'string');
  if (process.platform === 'win32') assert.match(info.uname, /^(MINGW|MSYS)/);
  if (process.platform === 'linux') assert.equal(info.uname, 'Linux');
  assert.deepEqual(await resolveBash({}), info, '默认调用应命中缓存返回同一结果');

  // 配置指向不存在的 bash 时回退到系统发现（不静默返回无效路径）
  const fallback = await resolveBash({ bash: { path: path.join(root, 'no-such-bash') } });
  assert.ok(fs.existsSync(fallback.path));
  assert.notEqual(fallback.source, 'config');
});

test('echo：完整 Observation 字段、argv 形状、onStarted pgid、空 stderr 也落 blob、pidfile 清理', async () => {
  const started = [];
  const r = await run(
    { command: 'echo hello', actionId: 'act-test-echo', sessionId: 'ses', runId: 'run' },
    { onStarted: (info) => started.push(info) },
  );
  assert.equal(r.outcome, 'completed');
  assert.equal(r.exitCode, 0);
  assert.equal(r.signal, null);
  assert.equal(typeof r.durationMs, 'number');
  assert.match(r.startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(r.endedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(r.argv.length, 5);
  assert.equal(r.argv[0], bashPath);
  assert.deepEqual(r.argv.slice(1, 4), ['--noprofile', '--norc', '-c']);
  assert.equal(r.cwd, fs.realpathSync(ws));
  assert.equal(r.stdout.bytes, 6);
  assert.equal(r.stdout.sha256, sha256Buf(Buffer.from('hello\n')));
  assert.equal(fs.readFileSync(r.stdout.path, 'utf8'), 'hello\n');
  assert.equal(r.stderr.bytes, 0);
  assert.equal(r.stderr.sha256, EMPTY_SHA256);
  assert.ok(fs.existsSync(r.stderr.path));
  assert.equal(fs.readFileSync(r.stderr.path).length, 0);
  assert.equal(r.preview.stdoutHead, 'hello\n');
  assert.equal(r.preview.stderrHead, '');
  assert.equal(r.preview.stderrTail, '');
  assert.equal(r.preview.truncated, false);
  assert.equal(r.preview.invalidUtf8, 0);
  assert.equal(r.kill, null);
  assert.equal(r.timedOut, false);

  assert.equal(started.length, 1, 'onStarted 应在命令启动后调用一次');
  assert.match(started[0].pgid, /^\d+$/);
  assert.match(started[0].pid, /^\d+$/);
  assert.match(started[0].startedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(!fs.existsSync(pidFilePath(path.join(ws, '.rsi'), 'act-test-echo')), '动作结束后 pidfile 应清理');
});

test('exit 7 / exit 127：outcome 仍是 completed，退出码原样记录', async () => {
  const r7 = await run({ command: 'exit 7', actionId: 'act-test-exit7' });
  assert.equal(r7.outcome, 'completed');
  assert.equal(r7.exitCode, 7);
  const r127 = await run({ command: 'exit 127', actionId: 'act-test-exit127' });
  assert.equal(r127.outcome, 'completed');
  assert.equal(r127.exitCode, 127);
  assert.equal(r127.stdout.bytes, 0);
  assert.equal(r127.stdout.sha256, EMPTY_SHA256);
});

test('stdout/stderr 分流；非零退出不改变 completed', async () => {
  const r = await run({ command: 'echo out; echo err >&2; exit 3' });
  assert.equal(r.outcome, 'completed');
  assert.equal(r.exitCode, 3);
  assert.equal(fs.readFileSync(r.stdout.path, 'utf8'), 'out\n');
  assert.equal(fs.readFileSync(r.stderr.path, 'utf8'), 'err\n');
  assert.equal(r.preview.stdoutHead, 'out\n');
  assert.equal(r.preview.stderrHead, 'err\n');
});

test('被信号退出（kill -TERM/-KILL $$）仍是 completed，不按退出码/信号推断超时', async () => {
  for (const sig of ['TERM', 'KILL']) {
    const r = await run({ command: `kill -${sig} $$`, actionId: `act-test-self-${sig}` });
    assert.equal(r.outcome, 'completed', `kill -${sig} 不应被判成 timeout`);
    assert.equal(r.timedOut, false);
    assert.ok(r.exitCode !== null || r.signal !== null, '退出码或 signal 至少一个应被记录');
  }
});

test('超时：outcome=timeout，平台对应的组杀 method，整个进程组消失', async () => {
  const marker = '61.37';
  const t0 = Date.now();
  const r = await run({ command: `sleep ${marker} & wait`, timeoutMs: 1000, actionId: 'act-test-timeout' });
  const elapsed = Date.now() - t0;
  assert.equal(r.outcome, 'timeout');
  assert.equal(r.timedOut, true);
  assert.ok(elapsed < 9000, `超时动作应尽快返回（实际 ${elapsed}ms）`);
  assert.ok(r.kill, '应记录组杀信息');
  assert.equal(r.kill.method, PLATFORM_METHOD);
  assert.match(String(r.kill.pgid), /^\d+$/);
  assert.match(r.kill.termAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(await waitUntilNoProcesses(marker), 0, '超时后 sleep 不应存活');
});

test('正常退出后的后台孤儿被组杀清理', async () => {
  const marker = '61.38';
  const t0 = Date.now();
  const r = await run({ command: `sleep ${marker} & exit 0`, timeoutMs: 5000, actionId: 'act-test-orphan' });
  const elapsed = Date.now() - t0;
  assert.equal(r.outcome, 'completed');
  assert.equal(r.exitCode, 0);
  assert.ok(elapsed < 6000, `不应等后台 sleep 结束（实际 ${elapsed}ms）`);
  assert.ok(r.kill, '正常退出后清理孤儿也应记录 kill');
  assert.equal(r.kill.method, PLATFORM_METHOD);
  assert.equal(await waitUntilNoProcesses(marker), 0, '后台 sleep 不应存活');
});

test('对 TERM 免疫的进程用 KILL 兜底', async () => {
  const marker = '61.40';
  const r = await run({ command: `trap '' TERM; sleep ${marker} & wait`, timeoutMs: 800, actionId: 'act-test-kill' });
  assert.equal(r.outcome, 'timeout');
  assert.ok(r.kill);
  assert.ok(r.kill.killAt, '应走过 KILL 兜底');
  assert.equal(await waitUntilNoProcesses(marker), 0, 'trap TERM 的 sleep 也不应存活');
});

test('runAction 内强制 timeoutMs 上限（配置 maxTimeoutMs）', async () => {
  const t0 = Date.now();
  const r = await run({ command: 'sleep 60', timeoutMs: 999999999, actionId: 'act-test-clamp', config: { bash: { maxTimeoutMs: 600, killGraceMs: 200 } } });
  assert.equal(r.outcome, 'timeout');
  assert.ok(Date.now() - t0 < 5000);
});

test('10MB 中文输出：blob 哈希/字节数正确，预览每流 head/tail <= 4KiB、无 U+FFFD、invalidUtf8=0', async () => {
  const n = 3500000;
  const expectedBytes = n * 3;
  const r = await run({
    command: `node -e "process.stdout.write('中'.repeat(${n}))"`,
    actionId: 'act-test-big',
    timeoutMs: 60000,
  });
  assert.equal(r.outcome, 'completed');
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout.bytes, expectedBytes);
  assert.equal(r.stderr.bytes, 0);
  const blob = fs.readFileSync(r.stdout.path);
  assert.equal(blob.length, expectedBytes);
  assert.equal(sha256Buf(blob), r.stdout.sha256);
  assert.equal(blob.toString('utf8'), '中'.repeat(n));
  for (const s of [r.preview.stdoutHead, r.preview.stdoutTail]) {
    assert.ok(!s.includes('\uFFFD'), '预览不得出现因字节截断产生的 U+FFFD');
    assert.ok(s.length > 0);
    assert.ok(s.endsWith('中'));
    assert.ok(Buffer.byteLength(s, 'utf8') <= 4096);
  }
  assert.equal(r.preview.truncated, true);
  assert.equal(r.preview.invalidUtf8, 0);
});

test('非法 UTF-8：invalidUtf8 如实计数、原始字节进 blob、预览不当成真实字符', async () => {
  const r = await run({ command: `node -e "process.stdout.write(Buffer.from([65,255,254,66]))"`, actionId: 'act-test-badutf8' });
  assert.equal(r.outcome, 'completed');
  assert.equal(r.stdout.bytes, 4);
  assert.equal(sha256Buf(fs.readFileSync(r.stdout.path)), r.stdout.sha256);
  assert.equal(r.preview.invalidUtf8, 2, '两个非法字节 [255,254] 应计数为 2');
  assert.match(r.preview.stdoutHead, /^A/);
  assert.ok(r.preview.stdoutHead.includes('\uFFFD'));
  assert.ok(r.preview.stdoutHead.endsWith('B'));
});

test('输出上限按单个流计：每流各 600 字节、上限 1000 不触发；单流超限则 output_limit 并组杀', async () => {
  const both = await run({
    command: `node -e "process.stdout.write('a'.repeat(600)); process.stderr.write('b'.repeat(600))"`,
    maxStreamBytes: 1000,
    actionId: 'act-test-perstream',
  });
  assert.equal(both.outcome, 'completed');
  assert.equal(both.stdout.bytes, 600);
  assert.equal(both.stderr.bytes, 600);

  const marker = '61.42';
  const r = await run({
    command: `sleep ${marker} & node -e "process.stdout.write('a'.repeat(5000))"`,
    maxStreamBytes: 1000,
    actionId: 'act-test-limit',
  });
  assert.equal(r.outcome, 'output_limit');
  assert.equal(r.stdout.bytes, 1000);
  assert.equal(fs.readFileSync(r.stdout.path).length, 1000);
  assert.equal(sha256Buf(fs.readFileSync(r.stdout.path)), r.stdout.sha256);
  assert.equal(r.preview.truncated, true);
  assert.equal(await waitUntilNoProcesses(marker), 0, '输出超限后整个进程组应被终止');
});

test('取消：AbortSignal 触发后终止当前 bash；已取消则不启动进程', async () => {
  const marker = '61.39';
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 300);
  const t0 = Date.now();
  try {
    const r = await run({ command: `sleep ${marker} & wait`, timeoutMs: 30000, actionId: 'act-test-cancel', signal: ac.signal });
    assert.equal(r.outcome, 'cancelled');
    assert.ok(Date.now() - t0 < 8000);
    assert.ok(r.kill);
    assert.equal(r.kill.method, PLATFORM_METHOD);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(await waitUntilNoProcesses(marker), 0, '取消后 sleep 不应存活');

  const ac2 = new AbortController();
  ac2.abort();
  const r2 = await run({ command: 'echo never', signal: ac2.signal, actionId: 'act-test-precancel' });
  assert.equal(r2.outcome, 'cancelled');
  assert.equal(r2.stdout.bytes, 0);
  assert.equal(fs.existsSync(r2.stdout.path), true);
  assert.equal(r2.kill, null);
});

test('环境白名单：密钥/自定义 apiKeyEnv 名称和值不出现；允许项与注入变量正确；PATH 顺序；不改父进程 env', async () => {
  const secret1 = 'unit-test-secret-value-abc123';
  const secret2 = 'unit-test-token-value-xyz789';
  const secret3 = 'unit-test-custom-auth-value-777';
  const beforeParent = JSON.stringify(process.env);
  const restore1 = setEnv('RSI_MODEL_KEY', secret1);
  const restore2 = setEnv('MY_TEST_API_TOKEN', secret2);
  const restore3 = setEnv('MODEL_AUTH', secret3);
  const restore4 = setEnv('KEEP_ME_ALLOWED', 'allowed-value-1');
  const restore5 = setEnv('RSI_SESSION_ID', 'parent-value-should-not-leak');
  const config = {
    rsiHome: path.join(root, 'env-home'),
    model: { apiKeyEnv: 'MODEL_AUTH' },
    bash: { envAllowlist: ['KEEP_ME_ALLOWED', 'MODEL_AUTH'] },
  };
  try {
    const r = await run({ command: 'env', actionId: 'act-env-check', sessionId: 'ses-env', runId: 'run-env', config });
    const out = fs.readFileSync(r.stdout.path, 'utf8');
    for (const name of ['RSI_MODEL_KEY', 'MY_TEST_API_TOKEN', 'MODEL_AUTH']) {
      assert.ok(!out.includes(name), `子进程环境不应出现 ${name}`);
    }
    for (const val of [secret1, secret2, secret3, 'parent-value-should-not-leak']) {
      assert.ok(!out.includes(val), `子进程环境不应出现密钥/父值 ${val}`);
    }
    assert.ok(out.includes('KEEP_ME_ALLOWED=allowed-value-1'), '配置 bash.envAllowlist 显式加入的变量应出现');
    assert.ok(out.includes('RSI_WORKSPACE='), '应注入 RSI_WORKSPACE');
    assert.ok(out.includes('RSI_HOME=' + config.rsiHome), '应注入 RSI_HOME');
    assert.ok(out.includes('RSI_ROOT=' + REPO_ROOT), '应注入 RSI_ROOT');

    const v = await run({
      command:
        'printf "%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s\\n%s" "$RSI_WORKSPACE" "$RSI_WORKSPACE_POSIX" "$RSI_HOME" "$RSI_SESSION_ID" "$RSI_RUN_ID" "$RSI_ACTION_ID" "$RSI_DATA_DIR" "$LANG" "$LC_ALL" "${PATH%%:*}" "$RSI_TOOL_RESOLUTION"',
      actionId: 'act-env-vars',
      sessionId: 'ses-env',
      runId: 'run-env',
      config,
    });
    const [w, wposix, home, s, ru, a, d, lang, lcall, firstPath, toolRes] = fs.readFileSync(v.stdout.path, 'utf8').split('\n');
    assert.equal(w, ws);
    assert.ok(wposix.length > 0);
    if (process.platform === 'win32') {
      assert.ok(wposix.startsWith('/') && !wposix.includes(':'), 'Windows 的 RSI_WORKSPACE_POSIX 应是 POSIX 形式');
    }
    assert.equal(home, config.rsiHome);
    assert.equal(s, 'ses-env');
    assert.equal(ru, 'run-env');
    assert.equal(a, 'act-env-vars');
    assert.equal(d, path.join(ws, '.rsi'));
    assert.equal(lang, 'C.UTF-8');
    assert.equal(lcall, 'C.UTF-8');
    assert.ok(firstPath.replace(/\\/g, '/').endsWith('/.rsi/bin'), `PATH 首项应为 <workspace>/.rsi/bin，实际 ${firstPath}`);
    assert.ok(toolRes.includes('tool-resolution-act-env-vars.json'));
  } finally {
    restore1();
    restore2();
    restore3();
    restore4();
    restore5();
  }
  assert.equal(JSON.stringify(process.env), beforeParent, '构建/执行动作不得修改父进程 process.env');
});

test('envDigest：sha256 前缀、只摘要可复现、随环境变量值变化', () => {
  const base = {
    workspace: ws,
    command: 'true',
    actionId: 'act-digest',
    bashPath,
    config: { rsiHome: path.join(root, 'digest-home'), model: { apiKeyEnv: 'NOPE' }, bash: { envAllowlist: [] } },
  };
  const env1 = buildActionEnv({ ...base });
  const env2 = buildActionEnv({ ...base });
  assert.deepEqual(env1, env2);
  assert.match(envDigest(env1), /^sha256:[0-9a-f]{64}$/);
  assert.equal(envDigest(env1), envDigest(env2));
  const env3 = buildActionEnv({ ...base, command: 'false' });
  assert.notEqual(envDigest(env1), envDigest(env3));
  assert.equal('RSI_CMD' in env1, true);
});

test('cwd：工作区内相对路径可执行并记录 realpath；越界/不存在/非目录/符号链接逃逸被拒绝', async () => {
  assert.equal(resolveActionCwd(ws, 'sub'), fs.realpathSync(path.join(ws, 'sub')));
  assert.equal(resolveActionCwd(ws, undefined), fs.realpathSync(ws));
  assert.throws(() => resolveActionCwd(ws, '..'), /越界/);
  assert.throws(() => resolveActionCwd(ws, 'sub/../..'), /越界/);
  assert.throws(() => resolveActionCwd(ws, path.dirname(ws)), /越界/);
  assert.throws(() => resolveActionCwd(ws, 'missing-dir'), /不存在/);
  const f = path.join(ws, 'a-file.txt');
  fs.writeFileSync(f, 'x');
  assert.throws(() => resolveActionCwd(ws, 'a-file.txt'), /不是目录/);

  const r = await run({ command: 'basename "$PWD"; printf "%s" "$RSI_ACTION_ID"', cwd: 'sub', actionId: 'act-cwd' });
  assert.equal(r.outcome, 'completed');
  assert.equal(r.cwd, fs.realpathSync(path.join(ws, 'sub')));
  const text = fs.readFileSync(r.stdout.path, 'utf8');
  assert.equal(text, 'sub\nact-cwd');
  await assert.rejects(run({ command: 'pwd', cwd: '..' }), /越界/);
  await assert.rejects(run({ command: 'pwd', cwd: 'missing-dir' }), /不存在/);

  // 符号链接/junction 指向工作区外：realpath 校验必须拒绝
  const outside = path.join(root, 'outside-dir');
  fs.mkdirSync(outside, { recursive: true });
  const link = path.join(ws, 'link-out');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.throws(() => resolveActionCwd(ws, 'link-out'), /越界|符号链接|junction/);
    await assert.rejects(run({ command: 'pwd', cwd: 'link-out' }), /越界|符号链接|junction/);
  } finally {
    try {
      fs.unlinkSync(link);
    } catch {
      /* ignore */
    }
  }
});

test('spawn 失败：onStarted 不调用，outcome=spawn_error，空 blob 仍存在', async () => {
  const r = await runAction(
    { bashPath: path.join(root, 'no-such-bash'), workspace: ws, command: 'echo hi', actionId: 'act-spawn-error' },
    { onStarted: () => assert.fail('spawn 失败不应调用 onStarted') },
  );
  assert.equal(r.outcome, 'spawn_error');
  assert.ok(r.error);
  assert.equal(r.stdout.bytes, 0);
  assert.ok(fs.existsSync(r.stdout.path));
});

test('进程组工具：killGroup 对不存在的 pgid 返回记录而不抛错', async () => {
  const { killGroup } = await import('../src/kernel/bash.mjs');
  const r = await killGroup(bashPath, '99999999', 100);
  assert.equal(r.method, PLATFORM_METHOD);
  assert.equal(r.pgid, '99999999');
  assert.ok(r.termAt);
  await assert.rejects(() => killGroup(bashPath, 'not-a-number', 100), /pgid/);
});

// 避免未使用导入告警
void spawnSync;
