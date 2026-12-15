// CLI 子命令帮助覆盖：所有顶层/嵌套子命令的 -h、--help 与 rsi help <子命令> 都退出 0、只写 stdout、
// 不创建 .rsi、不写账本/human/request/history，且被帮助时不要求模型/key。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.mjs';
import { main } from '../src/cli/rsi.mjs';
import { HELP_PATHS } from '../src/cli/help.mjs';

const EXPECTED_PATHS = [
  'audit',
  'boot',
  'claim',
  'claim add',
  'claim list',
  'claim show',
  'config',
  'config get',
  'config set',
  'config show',
  'config unset',
  'doc',
  'events',
  'experience',
  'experience list',
  'experience record',
  'experience retire',
  'experience show',
  'experience submit',
  'fork',
  'fork archive',
  'fork cancel',
  'fork compare',
  'fork create',
  'fork list',
  'fork merge',
  'fork merge list',
  'fork merge propose',
  'fork pause',
  'fork reconcile',
  'fork resume',
  'fork show',
  'fork status',
  'fork watch',
  'global',
  'global constrain',
  'global constraints',
  'global experiences',
  'global modes',
  'global repair',
  'global rollback',
  'global status',
  'global tools',
  'global veto',
  'help',
  'intent',
  'intent create',
  'intent list',
  'intent show',
  'ledger',
  'ledger head',
  'memory',
  'memory list',
  'memory restore',
  'memory show',
  'mode',
  'mode conflicts',
  'mode disable',
  'mode enable',
  'mode list',
  'mode propose',
  'mode register',
  'mode retire',
  'mode set',
  'mode show',
  'plugin',
  'plugin disable',
  'plugin enable',
  'plugin list',
  'plugin pending',
  'plugin publish',
  'plugin retire',
  'plugin rollback',
  'plugin show',
  'plugin validate',
  'promote',
  'promote list',
  'promote propose',
  'promote rollback',
  'promote status',
  'prompt',
  'prompt add',
  'prompt apply',
  'prompt list',
  'prompt rollback',
  'prompt show',
  'recall',
  'run',
  'setup',
  'status',
  'stop',
  'submit',
  'submit claim',
  'submit experience',
  'submit intent',
  'tool',
  'tool list',
  'tool publish',
  'tool retire',
  'tool rollback',
  'tool show',
  'tools',
  'tui',
  'verify',
  'verify list',
  'verify plan',
  'verify show',
  'veto',
];

async function runMain(argv) {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  try {
    const code = await main(argv);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function listing(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

test('帮助注册表覆盖所有顶层与嵌套子命令（与显式清单一一对应）', () => {
  assert.deepEqual([...HELP_PATHS].sort(), [...EXPECTED_PATHS].sort());
  // 顶层分派命令都必须有帮助入口（help 本身也能被帮助）。
  for (const top of ['run', 'setup', 'tui', 'status', 'events', 'config', 'plugin', 'verify', 'ledger', 'tool', 'intent', 'claim', 'experience', 'recall', 'doc', 'boot', 'prompt', 'memory', 'audit', 'veto', 'stop', 'promote', 'global', 'mode', 'tools', 'fork', 'submit', 'help']) {
    assert.ok(EXPECTED_PATHS.includes(top), `缺少顶层帮助：${top}`);
  }
});

test('所有子命令：-h、--help、rsi help <子命令> 均退出 0、stdout 有用法/命令名、stderr 空，且不建 .rsi/不写账本', async () => {
  const root = makeTempDir('cli-help');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const prevCwd = process.cwd();
  const envKeys = ['RSI_HOME', 'RSI_MODEL', 'RSI_MODEL_KEY', 'RSI_MODEL_BASE_URL', 'RSI_CONFIG', 'RSI_ACTION_ID', 'RSI_WORKSPACE'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.chdir(ws);
  process.env.RSI_HOME = path.join(ws, '.rsi-home');
  for (const k of ['RSI_MODEL', 'RSI_MODEL_KEY', 'RSI_MODEL_BASE_URL', 'RSI_CONFIG', 'RSI_ACTION_ID', 'RSI_WORKSPACE']) delete process.env[k];
  try {
    for (const target of EXPECTED_PATHS) {
      const tokens = target.split(' ');
      for (const args of [[...tokens, '-h'], [...tokens, '--help'], ['help', ...tokens]]) {
        const r = await runMain(args);
        const label = args.join(' ');
        assert.equal(r.code, 0, `${label}: 退出码应为 0（stderr=${r.stderr}）`);
        assert.ok(r.stdout.length > 0, `${label}: stdout 应有帮助内容`);
        assert.ok(r.stdout.includes('用法:'), `${label}: 输出应含用法行`);
        assert.ok(r.stdout.includes(`rsi ${target}`), `${label}: 输出应含命令名 rsi ${target}`);
        assert.equal(r.stderr, '', `${label}: 帮助不得写 stderr`);
        assert.ok(!r.stdout.includes('错误:'), `${label}: 帮助不应报错`);
      }
    }
    assert.deepEqual(listing(ws), [], '帮助不得创建 .rsi 或任何文件');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi')), '不得创建 .rsi');
    assert.ok(!fs.existsSync(path.join(ws, '.rsi-home')), '不得创建 RSI_HOME');
  } finally {
    process.chdir(prevCwd);
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    removeTempDir(root);
  }
});

test('顶层 help/version 行为不回归：--help/-h/无参数/--version/-V；未知命令仍退出 2', async () => {
  const root = makeTempDir('cli-help-top');
  const prevCwd = process.cwd();
  process.chdir(root);
  try {
    for (const args of [[], ['--help'], ['-h']]) {
      const r = await runMain(args);
      assert.equal(r.code, 0, `${args.join(' ')} 应退出 0`);
      assert.ok(r.stdout.includes('rsi run'), '顶层帮助应列命令');
      assert.ok(r.stdout.includes('rsi help'), '顶层帮助应提到 rsi help');
      assert.equal(r.stderr, '');
    }
    for (const args of [['--version'], ['-V'], ['-v']]) {
      const r = await runMain(args);
      assert.equal(r.code, 0);
      assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+/, '版本输出');
      assert.equal(r.stderr, '');
    }
    const unknown = await runMain(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.ok(unknown.stderr.includes('未知命令'));
    assert.equal(unknown.stdout, '');
    // 未知顶层命令即使带 -h 也保持原错误行为（不是“子命令帮助”）
    const unknownHelp = await runMain(['frobnicate', '-h']);
    assert.equal(unknownHelp.code, 2);
    assert.ok(unknownHelp.stderr.includes('未知命令'));
    assert.deepEqual(listing(root), [], '帮助/版本/未知命令不得写文件');
  } finally {
    process.chdir(prevCwd);
    removeTempDir(root);
  }
});

test('参数错误保留原行为与错误信息；-h/--help 不再被未知选项检查抢先生效', async () => {
  const root = makeTempDir('cli-help-err');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const prevCwd = process.cwd();
  process.chdir(ws);
  try {
    const badOpt = await runMain(['status', '--bogus']);
    assert.equal(badOpt.code, 2);
    assert.match(badOpt.stderr, /未知选项：--bogus/);
    assert.equal(badOpt.stdout, '');
    const tuiBad = await runMain(['tui', '--bogus']);
    assert.equal(tuiBad.code, 2);
    assert.match(tuiBad.stderr, /未知选项：--bogus/);
    const publishMissing = await runMain(['tool', 'publish']);
    assert.equal(publishMissing.code, 2);
    assert.match(publishMissing.stderr, /tool publish 需要 <name> <version>/);
    const submitBad = await runMain(['submit', 'other']);
    assert.equal(submitBad.code, 2);
    assert.match(submitBad.stderr, /submit 只接受 claim\|intent\|experience/);
    const runNoGoal = await runMain(['run']);
    assert.equal(runNoGoal.code, 2);
    assert.match(runNoGoal.stderr, /缺少 --goal/);
    // tui -h 是帮助（修复用户实测“未知选项：-h”），非错误
    const tuiHelp = await runMain(['tui', '-h']);
    assert.equal(tuiHelp.code, 0);
    assert.ok(tuiHelp.stdout.includes('用法: rsi tui'));
    assert.equal(tuiHelp.stderr, '');
    assert.deepEqual(listing(ws), [], '参数错误/帮助不应创建 .rsi');
  } finally {
    process.chdir(prevCwd);
    removeTempDir(root);
  }
});

test('帮助在动作内（RSI_ACTION_ID 非空）也返回 0 且不触碰账本；覆盖 command 子命令（含嵌套）', async () => {
  const root = makeTempDir('cli-help-action');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const prevCwd = process.cwd();
  const prevAction = process.env.RSI_ACTION_ID;
  process.chdir(ws);
  process.env.RSI_ACTION_ID = 'act-00000000-00000001';
  try {
    for (const args of [['run', '-h'], ['run', '--help'], ['global', 'repair', '-h'], ['mode', 'propose', '--help'], ['fork', 'merge', 'propose', '-h']]) {
      const r = await runMain(args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`);
      assert.ok(r.stdout.includes('用法:'));
      assert.equal(r.stderr, '');
    }
    assert.deepEqual(listing(ws), [], '动作内帮助也不得写文件');
  } finally {
    process.chdir(prevCwd);
    if (prevAction === undefined) delete process.env.RSI_ACTION_ID;
    else process.env.RSI_ACTION_ID = prevAction;
    removeTempDir(root);
  }
});
