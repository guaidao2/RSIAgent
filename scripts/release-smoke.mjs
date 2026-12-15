#!/usr/bin/env node
// 发布冒烟：npm pack → 检查包内容 → 干净安装 → CLI 冒烟 → 内核/TUI 完整性探针 → rsi run 启动闸门。
// 用法：node scripts/release-smoke.mjs
// 只写入仓库 .tmp/ 下；不修改系统级安装、不发布、不访问外部模型端点（只连本机关闭端口）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const work = path.join(root, '.tmp', 'release-smoke');
const cache = path.join(root, '.tmp', 'npm-cache');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const isWin = process.platform === 'win32';

function fail(message, detail) {
  process.stderr.write(`release-smoke 失败：${message}${detail ? `\n${detail}` : ''}\n`);
  process.exit(1);
}

// Node 安装布局因平台/安装器而异：Windows 在 <nodeDir>/node_modules/npm，
// Linux 常见在 <nodeDir>/../lib/node_modules/npm。按候选路径查找，避免把 CI 布局写死。
function resolveNpmCli() {
  const nodeDir = path.dirname(process.execPath);
  const npmExec = process.env.npm_execpath && /(^|[\\/])npm-cli\.js$/.test(process.env.npm_execpath) ? process.env.npm_execpath : null;
  const candidates = [
    npmExec,
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  fail(`找不到 npm-cli.js；尝试过：\n${candidates.join('\n')}`);
}

const npmCli = resolveNpmCli();

function runNpm(args, opts = {}) {
  const r = spawnSync(process.execPath, [npmCli, ...args], { cwd: root, encoding: 'utf8', ...opts });
  if (r.error) fail(`npm ${args.join(' ')} 无法启动：${r.error.message}`);
  if (r.status !== 0) fail(`npm ${args.join(' ')} 退出 ${r.status}`, `${r.stdout ?? ''}\n${r.stderr ?? ''}`);
  return r;
}

function runNodeCli(entry, args, opts = {}) {
  const r = spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8', ...opts });
  if (r.error) fail(`node ${path.basename(entry)} 无法启动：${r.error.message}`);
  return r;
}

if (!fs.existsSync(npmCli)) fail(`找不到 npm-cli.js：${npmCli}`);
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(cache, { recursive: true });

// 1) npm pack
const packOut = runNpm(['pack', '--json', '--pack-destination', work]).stdout;
const packJsonStart = packOut.indexOf('[');
if (packJsonStart < 0) fail('npm pack --json 没有输出 JSON', packOut);
let packInfo;
try {
  packInfo = JSON.parse(packOut.slice(packJsonStart))[0];
} catch (err) {
  fail(`npm pack --json 解析失败：${err.message}`, packOut);
}
const tgz = path.join(work, packInfo.filename);
if (!fs.existsSync(tgz)) fail(`tarball 不存在：${tgz}`);
const packedPaths = packInfo.files.map((f) => f.path).sort();
const forbiddenPrefixes = ['docs/', 'tests/', '.refs/', '.tmp/', '.github/', 'node_modules/'];
const forbidden = packedPaths.filter(
  (p) => forbiddenPrefixes.some((pre) => p.startsWith(pre)) || p === 'package-lock.json' || p.endsWith('.tgz'),
);
if (forbidden.length > 0) fail(`tarball 含不该发布的文件：${forbidden.join(', ')}`);
const required = [
  'package.json',
  'manifest.json',
  'LICENSE',
  'README.md',
  'src/cli/rsi.mjs',
  'src/kernel/integrity.mjs',
  'prompts/base.md',
  'plugins/ui/tui/versions/1.0.0/manifest.json',
  'scripts/build-manifest.mjs',
  'scripts/build-plugin-manifests.mjs',
];
const missing = required.filter((p) => !packedPaths.includes(p));
if (missing.length > 0) fail(`tarball 缺少运行时文件：${missing.join(', ')}`);

// 2) 干净安装（--prefix，不动系统级全局安装）
const installDir = path.join(work, 'install');
fs.mkdirSync(installDir, { recursive: true });
runNpm(
  ['install', '--prefix', installDir, '--cache', cache, '--ignore-scripts', '--no-audit', '--no-fund', tgz],
  { cwd: work },
);
const installedPkg = path.join(installDir, 'node_modules', ...pkg.name.split('/'));
if (!fs.existsSync(installedPkg)) fail(`安装后找不到包目录：${installedPkg}`);
for (const dir of ['docs', 'tests', '.refs', '.tmp']) {
  if (fs.existsSync(path.join(installedPkg, dir))) fail(`安装后的包内出现 ${dir}/`);
}

// 安装内容必须是 LF（npm 安装不应改变换行；manifest 按字节哈希）
const crFiles = [];
const walk = (dir) => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs);
    else if (ent.isFile()) {
      const buf = fs.readFileSync(abs);
      if (buf.includes(0x0d)) crFiles.push(path.relative(installedPkg, abs).split(path.sep).join('/'));
    }
  }
};
walk(installedPkg);
if (crFiles.length > 0) fail(`安装后的包内含 CR 字节：${crFiles.join(', ')}`);

// 3) 完整性探针：直接调用安装包里的内核校验，确认不是靠 cwd/仓库工作树
const integrity = await import(pathToFileURL(path.join(installedPkg, 'src', 'kernel', 'integrity.mjs')).href);
const kernel = integrity.checkKernelIntegrity({ installRoot: installedPkg });
if (!kernel.ok) fail('安装后的内核清单校验失败', JSON.stringify(kernel.mismatches, null, 2));
const plugins = await import(pathToFileURL(path.join(installedPkg, 'src', 'kernel', 'plugins.mjs')).href);
const tuiVerdict = plugins.verifyUiVersionDir({
  dir: path.join(installedPkg, 'plugins', 'ui', 'tui', 'versions', '1.0.0'),
  name: 'tui',
  version: '1.0.0',
  layer: 'builtin',
});
if (!tuiVerdict.ok) fail('安装后的内置 TUI 插件清单校验失败', JSON.stringify(tuiVerdict.errors, null, 2));

// 4) CLI 冒烟：从任意 cwd 调用安装后的 bin，RSI_HOME/工作区都在本次 .tmp 内
const runCwd = path.join(work, 'run-cwd');
fs.mkdirSync(runCwd, { recursive: true });
const rsiHome = path.join(work, 'rsi-home');
const bin = path.join(installDir, 'node_modules', '.bin', isWin ? 'rsi.cmd' : 'rsi');
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('RSI_')) delete env[k];
Object.assign(env, {
  RSI_HOME: rsiHome,
  RSI_MODEL_KEY: 'dummy-release-smoke-key',
  RSI_MODEL: 'smoke-model',
  RSI_MODEL_BASE_URL: 'http://127.0.0.1:9/v1',
});
const cli = (args, { cwd = runCwd, allowFail = false } = {}) => {
  const r = spawnSync(bin, args, { cwd, env, encoding: 'utf8', shell: isWin, timeout: 180000 });
  if (r.error) fail(`rsi ${args.join(' ')} 无法启动：${r.error.message}`);
  if (!allowFail && r.status !== 0) fail(`rsi ${args.join(' ')} 退出 ${r.status}`, `${r.stdout}\n${r.stderr}`);
  return r;
};

const help = cli(['--help']);
const version = cli(['--version']);
if (version.stdout.trim() !== pkg.version) fail(`rsi --version=${version.stdout.trim()}，package.json=${pkg.version}`);
const setupHelp = cli(['setup', '--help']);
const doc = cli(['doc']);
const ws = path.join(work, 'status-ws');
fs.mkdirSync(ws, { recursive: true });
const status = cli(['status', '--workspace', ws, '--json']);
let statusJson;
try {
  statusJson = JSON.parse(status.stdout);
} catch (err) {
  fail(`rsi status --json 输出不是 JSON：${err.message}`, status.stdout);
}

// 5) 启动闸门：未加 --allow-kernel-drift 的 rsi run 必须通过 kernel.integrity 并写入 ok:true
const runWs = path.join(work, 'run-ws');
fs.mkdirSync(runWs, { recursive: true });
const run = cli(
  ['run', '--goal', 'release-smoke-integrity', '--workspace', runWs, '--model', 'smoke-model', '--base-url', 'http://127.0.0.1:9/v1', '--no-model-retry', '--max-turns', '1'],
  { allowFail: true },
);
const ledgerPath = path.join(runWs, '.rsi', 'ledger', 'events-000001.jsonl');
if (!fs.existsSync(ledgerPath)) fail('rsi run 没有写账本（启动闸门之前就失败了？）', `${run.stdout}\n${run.stderr}`);
const events = fs
  .readFileSync(ledgerPath, 'utf8')
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })
  .filter(Boolean);
const integrityEvents = events.filter((e) => e.type === 'kernel.integrity');
const gate = integrityEvents.at(-1);
if (!gate || gate.data?.ok !== true || gate.data?.override !== false) {
  fail('rsi run 没有写出 kernel.integrity ok:true 事件', JSON.stringify(integrityEvents, null, 2));
}
if (!events.some((e) => e.type === 'boot.digest')) {
  fail('rsi run 未越过完整性闸门走到 boot.digest（启动链路可能提前失败）', `${run.stdout}\n${run.stderr}`);
}

process.stdout.write(
  `${JSON.stringify(
    {
      ok: true,
      package: `${pkg.name}@${pkg.version}`,
      tarball: packInfo.filename,
      packedFiles: packedPaths.length,
      packedBytes: packInfo.size,
      unpackedBytes: packInfo.unpackedSize,
      installedFiles: packedPaths.length,
      kernelIntegrity: { ok: kernel.ok, manifestSha: kernel.manifestSha, files: kernel.manifest.files.length },
      tuiIntegrity: { ok: tuiVerdict.ok, manifestSha256: tuiVerdict.manifestSha256 },
      cli: {
        help: help.status,
        version: version.stdout.trim(),
        setupHelp: setupHelp.status,
        doc: doc.status,
        statusJson: status.status,
        statusKeys: Object.keys(statusJson).slice(0, 8),
      },
      runGate: { exitCode: run.status, kernelIntegrityOk: gate.data.ok, eventTypes: events.map((e) => e.type).slice(0, 8) },
      workDir: path.relative(root, work).split(path.sep).join('/'),
    },
    null,
    2,
  )}\n`,
);
