// 帮助 UX 回归：默认 `rsi -h/--help/help` 是给人类看的简明入口；完整内部命令索引在 `rsi help --all`。
// 只读、无需配置/key、不写文件；所有既有子命令帮助仍可解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, removeTempDir } from './helpers.mjs';
import { main } from '../src/cli/rsi.mjs';
import { HELP_PATHS } from '../src/cli/help.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;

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

function withIsolatedCwd(fn) {
  return async () => {
    const root = makeTempDir('m1e-help-ux');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const prevCwd = process.cwd();
    const envKeys = ['RSI_HOME', 'RSI_MODEL', 'RSI_MODEL_KEY', 'RSI_MODEL_BASE_URL', 'RSI_CONFIG', 'RSI_ACTION_ID', 'RSI_WORKSPACE'];
    const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.chdir(ws);
    process.env.RSI_HOME = path.join(ws, '.rsi-home');
    for (const k of ['RSI_MODEL', 'RSI_MODEL_KEY', 'RSI_MODEL_BASE_URL', 'RSI_CONFIG', 'RSI_ACTION_ID', 'RSI_WORKSPACE']) delete process.env[k];
    try {
      await fn(ws);
      assert.deepEqual(listing(ws), [], '帮助不得创建 .rsi 或任何文件');
      assert.ok(!fs.existsSync(path.join(ws, '.rsi')), '帮助不得创建 .rsi');
      assert.ok(!fs.existsSync(path.join(ws, '.rsi-home')), '帮助不得创建 RSI_HOME');
    } finally {
      process.chdir(prevCwd);
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
      removeTempDir(root);
    }
  };
}

test(
  '默认帮助是给人类看的简明入口：-h、--help、help、无参数输出一致，不含内部命令大段',
  withIsolatedCwd(async () => {
    const outputs = [];
    for (const args of [[], ['-h'], ['--help'], ['help']]) {
      const r = await runMain(args);
      const label = args.join(' ') || '(无参数)';
      assert.equal(r.code, 0, `${label} 应退出 0`);
      assert.equal(r.stderr, '', `${label} 不得写 stderr`);
      const text = r.stdout;
      assert.ok(text.length > 0, `${label} 应有输出`);
      assert.ok(text.length < 4000, `${label} 应足够简短（实际 ${text.length} 字符）`);
      const lineCount = text.trimEnd().split('\n').length;
      assert.ok(lineCount <= 40, `${label} 应足够简短（实际 ${lineCount} 行）`);
      for (const expected of [
        'RSIAgent',
        'rsi setup',
        'rsi tui',
        'rsi run --goal',
        'rsi run --continue',
        'rsi status',
        'rsi events',
        'rsi config show|get|set|unset',
        '--workspace <dir>',
        '--config <file>',
        '--rsi-home <dir>',
        '-h, --help',
        '-V, --version',
        '退出码',
        'README.md',
        'doc/',
        'rsi doc',
        'rsi <命令> -h',
        'rsi help --all',
      ]) {
        assert.ok(text.includes(expected), `${label} 缺少人类入口/说明：${expected}`);
      }
      for (const internal of [
        'M1a 工具闭环',
        'M1b 文明层',
        'M1c 全局层',
        'M1d 模式',
        'M1e 配置',
        'M1f fork',
        'M1g + M1e',
        'rsi tool publish',
        'rsi intent create',
        'rsi experience record',
        'rsi prompt add',
        'rsi memory list',
        'rsi promote propose',
        'rsi global status',
        'rsi mode propose',
        'rsi fork create',
        '--anthropic-version',
        '--persistence',
        '--model-stream',
      ]) {
        assert.ok(!text.includes(internal), `${label} 不应包含内部命令/选项：${internal}`);
      }
      outputs.push(text);
    }
    for (const t of outputs.slice(1)) assert.equal(t, outputs[0], '-h/--help/help/无参数应输出同一份简明帮助');
  }),
);

test(
  'rsi help --all 与 help all 输出完整内部命令索引（信息不丢），且不需要配置/key',
  withIsolatedCwd(async () => {
    const all = await runMain(['help', '--all']);
    const alias = await runMain(['help', 'all']);
    assert.equal(all.code, 0, all.stderr);
    assert.equal(alias.code, 0, alias.stderr);
    assert.equal(all.stderr, '');
    assert.equal(alias.stderr, '');
    assert.equal(alias.stdout, all.stdout, 'help all 是 help --all 的别名');
    assert.equal(all.stdout, (await runMain(['help', '--all'])).stdout, 'help --all 输出确定性');
    for (const expected of [
      'M1a 工具闭环',
      'M1b 文明层',
      'M1c 全局层与晋升',
      'M1d 模式',
      'M1e 配置',
      'M1f fork',
      'rsi tool publish',
      'rsi intent create',
      'rsi verify plan',
      'rsi claim add',
      'rsi experience record',
      'rsi prompt add',
      'rsi memory list',
      'rsi promote propose',
      'rsi global status',
      'rsi mode propose',
      'rsi fork create',
      'rsi --help | --version',
    ]) {
      assert.ok(all.stdout.includes(expected), `help --all 缺少完整条目：${expected}`);
    }
    assert.ok(all.stdout.length > 8000, 'help --all 应保留完整详细索引');
  }),
);

test(
  '子命令帮助保持可用：rsi <cmd> -h、rsi help <cmd> 与既有全部帮助路径仍解析；版本/未知命令语义不变',
  withIsolatedCwd(async () => {
    // 既有帮助注册表未被删减；每个路径仍可通过 rsi help <path> 解析。
    assert.ok(HELP_PATHS.length >= 108, `HELP_PATHS 数量异常：${HELP_PATHS.length}`);
    for (const target of HELP_PATHS) {
      const tokens = target.split(' ');
      const r = await runMain(['help', ...tokens]);
      assert.equal(r.code, 0, `rsi help ${target}: ${r.stderr}`);
      assert.ok(r.stdout.includes('用法:'), `rsi help ${target} 应有用法行`);
      assert.equal(r.stderr, '', `rsi help ${target} 不得写 stderr`);
    }
    for (const [args, expected] of [
      [['run', '-h'], '--goal'],
      [['run', '--help'], '--max-turns'],
      [['tool', 'publish', '-h'], 'rsi tool publish'],
      [['fork', 'merge', 'propose', '-h'], '--target'],
      [['tui', '-h'], 'rsi tui'],
    ]) {
      const r = await runMain(args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`);
      assert.ok(r.stdout.includes('用法:'), `${args.join(' ')} 应有用法行`);
      assert.ok(r.stdout.includes(expected), `${args.join(' ')} 缺少 ${expected}`);
      assert.equal(r.stderr, '');
    }
    const toolListByHelp = await runMain(['help', 'tool', 'list']);
    const toolListByFlag = await runMain(['tool', 'list', '-h']);
    assert.equal(toolListByHelp.stdout, toolListByFlag.stdout, 'rsi help tool list 等价于 rsi tool list -h');

    // 版本与未知命令语义不回归。
    for (const args of [['--version'], ['-V'], ['-v']]) {
      const r = await runMain(args);
      assert.equal(r.code, 0);
      assert.equal(r.stdout.trim(), PACKAGE_VERSION);
      assert.equal(r.stderr, '');
    }
    const unknown = await runMain(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.ok(unknown.stderr.includes('未知命令'));
    assert.equal(unknown.stdout, '');
    assert.ok(!unknown.stderr.includes('M1a 工具闭环'), '未知命令不再把内部命令大段倒给用户');
  }),
);
