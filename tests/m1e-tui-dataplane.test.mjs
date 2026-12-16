// M1e 数据面：公共只读信息 API（对内置/外部 UI 插件同一入口）+ TUI 插件进程内直读（交互稳态 0 个 CLI 子进程）。
// 只写测试临时目录（.tmp/）；不访问网络，不读真实密钥。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeTempDir, removeTempDir, sleep } from './helpers.mjs';
import { cleanEnv, runCli, writeUiPluginVersion, eventsOf } from './m1e-helpers.mjs';
import { writeFixedHome, seedRestoredSession } from './m1e-tui-fixtures.mjs';
import { openLedger } from '../src/kernel/ledger.mjs';
import { uiEnv } from '../src/cli/tui.mjs';
import { createTuiDataReader, loadReadApi, readApiPath } from '../plugins/ui/tui/versions/1.0.0/supervisor-client.mjs';

const ROOT = process.cwd();
const API_PATH = path.join(ROOT, 'src', 'cli', 'read-api.mjs');
const API_URL = pathToFileURL(API_PATH).href;
const TUI_MAIN = path.join(ROOT, 'plugins', 'ui', 'tui', 'versions', '1.0.0', 'main.mjs');
// API 返回内存对象（可能带值为 undefined 的可选字段），与 CLI 的 stdout JSON 比较前归一化为 JSON 形状。
const plain = (v) => JSON.parse(JSON.stringify(v));

function ledgerFileOf(ws) {
  return path.join(ws, '.rsi', 'ledger', 'events-000001.jsonl');
}

function listTree(dir) {
  const out = [];
  const walk = (d) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const abs = path.join(d, e.name);
      const st = fs.statSync(abs);
      out.push(`${path.relative(dir, abs)}|${st.isDirectory() ? 'd' : `${st.size}:${st.mtimeMs}`}`);
      if (e.isDirectory()) walk(abs);
    }
  };
  walk(dir);
  return out;
}

test('公共只读 API：readStatus/readEvents/readConfigShow/readSnapshot 与 CLI --json 逐字段一致（含尾部/增量）', async () => {
  const root = makeTempDir('m1e-readapi-parity');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const env = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws });
    const api = await import(pathToFileURL(API_PATH).href);
    assert.equal(api.READ_API_VERSION, '1');

    const apiStatus = await api.readStatus({ workspace: ws, env });
    const cliStatus = runCli(['status', '--json', '--workspace', ws], { ws, env });
    assert.equal(cliStatus.status, 0, cliStatus.stderr);
    assert.deepEqual(plain(apiStatus), JSON.parse(cliStatus.stdout), 'readStatus 必须与 rsi status --json 完全一致');

    const apiEvents = api.readEvents({ workspace: ws, env });
    const cliEvents = runCli(['events', '--json', '--workspace', ws], { ws, env });
    assert.equal(cliEvents.status, 0, cliEvents.stderr);
    assert.deepEqual(plain(apiEvents), JSON.parse(cliEvents.stdout), 'readEvents 必须与 rsi events --json 完全一致');
    assert.ok(apiEvents.events.length > 0);

    const lastSeq = apiEvents.events[apiEvents.events.length - 1].seq;
    const midSeq = apiEvents.events[0].seq;
    const apiDelta = api.readEvents({ workspace: ws, env, afterSeq: midSeq, limit: 2000 });
    const cliDelta = runCli(['events', '--json', '--after-seq', String(midSeq), '--limit', '2000', '--workspace', ws], { ws, env });
    assert.deepEqual(plain(apiDelta), JSON.parse(cliDelta.stdout), '增量事件投影一致');
    assert.ok(apiDelta.events.every((e) => e.seq > midSeq));
    const apiTail = api.readEvents({ workspace: ws, env, tail: 3 });
    const cliTail = runCli(['events', '--json', '--tail', '3', '--workspace', ws], { ws, env });
    assert.deepEqual(plain(apiTail), JSON.parse(cliTail.stdout), 'tail 事件投影一致');
    assert.equal(apiTail.events.length, 3);

    const apiConfig = await api.readConfigShow({ env, cwd: ws, rsiHome: home });
    const cliConfig = runCli(['config', 'show', '--json'], { ws, env });
    assert.equal(cliConfig.status, 0, cliConfig.stderr);
    assert.deepEqual(plain(apiConfig), JSON.parse(cliConfig.stdout), 'readConfigShow 必须与 rsi config show --json 完全一致');

    const snap = await api.readSnapshot({ workspace: ws, env, cwd: ws, eventWindow: 500 });
    assert.deepEqual(plain(snap.status), plain(apiStatus));
    assert.deepEqual(plain(snap.events), plain(apiEvents.events));
    assert.deepEqual(plain(snap.config), plain(apiConfig));
    assert.equal(snap.eventsMore, false);
    assert.equal(snap.nextAfterSeq, lastSeq);
    const snapDelta = await api.readSnapshot({ workspace: ws, sessionId: null, env, cwd: ws, afterSeq: midSeq });
    assert.deepEqual(plain(snapDelta.events), plain(apiDelta.events), 'readSnapshot(afterSeq) 为增量事件');
    assert.deepEqual(plain(snapDelta.status), plain(apiStatus));
  } finally {
    removeTempDir(root);
  }
});

test('公共只读 API：只导出只读函数（无写账本/锁/配置写/密钥句柄）；调用不创建 .rsi、不改账本与锁', async () => {
  const root = makeTempDir('m1e-readapi-readonly');
  try {
    const api = await import(pathToFileURL(API_PATH).href);
    assert.deepEqual(Object.keys(api).sort(), ['READ_API_FUNCTIONS', 'READ_API_SCHEMA', 'READ_API_VERSION', 'readConfigShow', 'readEvents', 'readSnapshot', 'readStatus'], '公共 API 只暴露只读函数与元信息');
    assert.deepEqual([...api.READ_API_FUNCTIONS], ['readStatus', 'readEvents', 'readConfigShow', 'readSnapshot']);
    for (const banned of ['writeLedger', 'openLedger', 'applyConfigPatch', 'loadConfigLayers', 'maskConfig', 'maskSecret', 'runControlTransaction', 'acquireLock', 'resolveCredential']) {
      assert.equal(banned in api, false, `不得导出 ${banned}`);
    }

    // 空工作区：全部只读调用后不得创建 .rsi（也不得创建锁文件）。
    const emptyWs = path.join(root, 'empty');
    fs.mkdirSync(emptyWs, { recursive: true });
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const env = cleanEnv({ RSI_HOME: home });
    const s0 = await api.readStatus({ workspace: emptyWs, env });
    assert.equal(s0.exists, false);
    assert.equal(s0.ledger.events, 0);
    const e0 = api.readEvents({ workspace: emptyWs, env });
    assert.equal(e0.exists, false);
    assert.deepEqual(e0.events, []);
    const c0 = await api.readConfigShow({ env, cwd: emptyWs });
    assert.equal(c0.schema, 'rsi.config/1');
    const snap0 = await api.readSnapshot({ workspace: emptyWs, env, cwd: emptyWs });
    assert.equal(snap0.status.exists, false);
    assert.equal(snap0.error, undefined);
    assert.equal(fs.existsSync(path.join(emptyWs, '.rsi')), false, '只读 API 不得创建 .rsi');
    assert.equal(fs.existsSync(path.join(home, 'plugins')), false, '只读 API 不得写全局目录');

    // 有账本工作区：调用前后文件树（大小/mtime）逐项不变，不产生锁/新文件/事件。
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const beforeTree = listTree(ws);
    const beforeEvents = eventsOf(ws).length;
    const env2 = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws });
    for (let i = 0; i < 3; i += 1) {
      await api.readStatus({ workspace: ws, env: env2 });
      api.readEvents({ workspace: ws, env: env2 });
      await api.readConfigShow({ env: env2, cwd: ws });
      await api.readSnapshot({ workspace: ws, env: env2, cwd: ws });
    }
    assert.deepEqual(listTree(ws), beforeTree, '只读 API 调用不得改动工作区任何文件（账本/锁/新文件）');
    assert.equal(eventsOf(ws).length, beforeEvents);
  } finally {
    removeTempDir(root);
  }
});

test('公共只读 API：损坏账本如实返回错误（不伪造空层）；配置投影只返回脱敏值，不泄露密钥', async () => {
  const root = makeTempDir('m1e-readapi-corrupt');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    const SECRET = 'EXT-SECRET-SHOULD-NOT-LEAK';
    const cfgFile = path.join(home, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    cfg.model.apiKey = SECRET;
    fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'session.started', actor: { kind: 'human', id: 'cli' }, data: { goal: 'g', createdBy: 'human', channel: 'cli' }, sessionId: 'ses-00000000-00000001', runId: null }, { fsync: true });
    l.close();
    // 篡改事件内容使账本链校验失败（与 corrupt-ledger golden 同法）。
    const f = ledgerFileOf(ws);
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines[1] = lines[1].replace('"goal":"g"', '"goal":"h"');
    fs.writeFileSync(f, lines.join('\n'));

    const env = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws });
    const api = await import(pathToFileURL(API_PATH).href);
    const status = await api.readStatus({ workspace: ws, env });
    assert.equal(status.schema, 'rsi.status/1');
    assert.ok(status.ledger.errors.length > 0, '损坏账本必须在 ledger.errors 中呈现');
    assert.equal(status.ledger.chainOk, false);
    const cliStatus = runCli(['status', '--json', '--workspace', ws], { ws, env });
    assert.equal(cliStatus.status, 1, 'CLI status 损坏账本退出 1');
    assert.deepEqual(plain(status), JSON.parse(cliStatus.stdout), '损坏账本时 API 与 CLI status 语义一致');
    const events = api.readEvents({ workspace: ws, env });
    assert.ok(events.error, '损坏账本时 events 投影带 error');
    assert.deepEqual(events.events, [], '不得伪造空层/事件');
    const cliEvents = runCli(['events', '--json', '--workspace', ws], { ws, env });
    assert.equal(cliEvents.status, 1);
    assert.deepEqual(plain(events), JSON.parse(cliEvents.stdout));
    const snap = await api.readSnapshot({ workspace: ws, env, cwd: ws });
    assert.equal(snap.status.ledger.chainOk, false);
    assert.ok(snap.status.ledger.errors.length > 0);
    assert.equal(snap.statusExit, 1);
    assert.equal(snap.error, undefined, 'status 仍可渲染（与旧 TUI 一致），不整体失败');

    // 配置脱敏：内联 apiKey 仅 ***，投影 JSON 中不出现真实值。
    const config = await api.readConfigShow({ env, cwd: ws });
    assert.equal(config.config.model.apiKey, '***');
    assert.equal(JSON.stringify(config).includes(SECRET), false, 'config 投影不得包含真实 apiKey');
    assert.equal(config.credential.apiKeySet, true);
    const cliConfig = runCli(['config', 'show', '--json'], { ws, env });
    assert.deepEqual(plain(config), JSON.parse(cliConfig.stdout));
    assert.equal(cliConfig.stdout.includes(SECRET), false, 'CLI config show 也不得输出真实 apiKey');
  } finally {
    removeTempDir(root);
  }
});

test('公共只读 API：第三方/外部 UI 插件经 RSI_READ_API 加载同一入口（无内置特判、无私有相对 import）', async () => {
  const root = makeTempDir('m1e-readapi-extplugin');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    const SECRET = 'EXT-SECRET-SHOULD-NOT-LEAK';
    const cfgFile = path.join(home, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    cfg.model.apiKey = SECRET;
    fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    await seedRestoredSession(ws);
    const evCount = eventsOf(ws).length;
    // 外部 UI 插件（workspace 层）：只通过环境变量注入的 RSI_READ_API 动态加载公共只读 API。
    const source = [
      "import fs from 'node:fs';",
      "import { pathToFileURL } from 'node:url';",
      "const entry = process.env.RSI_READ_API;",
      "if (!entry) { process.stderr.write('missing RSI_READ_API\\n'); process.exit(2); }",
      "const api = await import(pathToFileURL(entry).href);",
      "const workspace = process.env.RSI_WORKSPACE;",
      "const status = await api.readStatus({ workspace, env: process.env });",
      "const events = api.readEvents({ workspace, env: process.env });",
      "const config = await api.readConfigShow({ env: process.env, cwd: process.cwd() });",
      "const snap = await api.readSnapshot({ workspace, env: process.env, eventWindow: 500, cwd: process.cwd() });",
      "process.stdout.write(JSON.stringify({",
      "  ok: true, entry, version: api.READ_API_VERSION, exports: Object.keys(api).sort(),",
      "  statusSchema: status.schema, statusEvents: status.ledger.events, sessions: status.sessions.length,",
      "  eventsSchema: events.schema, eventsCount: events.events.length,",
      "  configSchema: config.schema, configMasked: config.config?.model?.apiKey === '***',",
      "  configHasSecret: JSON.stringify(config).includes('EXT-SECRET-SHOULD-NOT-LEAK'),",
      "  snapStatus: snap.status?.schema, snapEvents: snap.events.length, spawnedCli: false,",
      "}) + '\\n');",
    ].join('\n');
    const fake = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.0', source });
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append(
      { type: 'plugin.lifecycle', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', from: 'candidate', to: 'stable', reason: 'oracle_met', layer: 'workspace', manifestSha256: fake.manifest.integrity.manifestSha256, filesSha256: fake.manifest.integrity.filesSha256, snapshotSha256: fake.manifest.integrity.snapshotSha256 } },
      { fsync: true },
    );
    l.append({ type: 'plugin.enabled', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', layer: 'workspace', reason: 'oracle_met', previous: null } }, { fsync: true });
    l.close();
    const env = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws });
    const r = runCli(['tui', '--workspace', ws, '--snapshot', '--width', '120', '--height', '40', '--color', 'never', '--plugin', 'tui@2.0.0'], { ws, env });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), '外部插件输出/错误不得包含密钥');
    const line = r.stdout.trim().split('\n').filter(Boolean).pop();
    const out = JSON.parse(line);
    assert.equal(out.ok, true);
    assert.equal(path.resolve(out.entry), API_PATH, 'launcher 注入的 RSI_READ_API 指向公共入口');
    assert.equal(out.version, '1');
    assert.deepEqual(out.exports, ['READ_API_FUNCTIONS', 'READ_API_SCHEMA', 'READ_API_VERSION', 'readConfigShow', 'readEvents', 'readSnapshot', 'readStatus']);
    assert.equal(out.statusSchema, 'rsi.status/1');
    assert.equal(out.statusEvents, evCount + 2, 'ledger 事件数 = 夹具事件 + 两条插件启用事件');
    assert.ok(out.sessions >= 1);
    assert.equal(out.eventsSchema, 'rsi.events/1');
    assert.equal(out.snapStatus, 'rsi.status/1');
    assert.ok(out.snapEvents > 0);
    assert.equal(out.configSchema, 'rsi.config/1');
    assert.equal(out.configMasked, true);
    assert.equal(out.configHasSecret, false);
  } finally {
    removeTempDir(root);
  }
});

test('TUI 插件交互刷新路径：进程内直读公共 API，周期刷新 0 个 CLI 子进程（哨兵 CLI 从未被执行）', async () => {
  const root = makeTempDir('m1e-tui-direct-reader');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const spawnMarker = path.join(root, 'cli-spawned.marker');
    const sentinelCli = path.join(root, 'sentinel-cli.mjs');
    fs.writeFileSync(sentinelCli, "import fs from 'node:fs';\nfs.appendFileSync(process.env.RSI_TEST_SPAWN_MARKER, 'cli-spawned\\n');\nprocess.stdout.write('SENTINEL-CLI\\n');\nprocess.exit(1);\n", 'utf8');
    const env = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws, RSI_READ_API: API_PATH, RSI_CLI: sentinelCli, RSI_TEST_SPAWN_MARKER: spawnMarker });
    delete env.RSI_UI_DIRECT_READ;

    const reader = await createTuiDataReader(env);
    assert.equal(reader.mode, 'direct', '有 RSI_READ_API 时必须走进程内只读 API');
    const initial = await reader.fetchSnapshotData({ workspace: ws, sessionId: null, eventWindow: 500, env });
    assert.equal(initial.error, undefined);
    assert.equal(initial.status.schema, 'rsi.status/1');
    assert.ok(initial.events.length > 0);
    assert.equal(initial.config.schema, 'rsi.config/1');

    // 模拟交互循环每轮刷新（原每 500ms 一次）：既有 afterSeq 增量，也有新增事件后的追平。
    let lastSeq = initial.events.reduce((m, e) => Math.max(m, Number.isFinite(e?.seq) ? e.seq : 0), 0);
    for (let i = 0; i < 6; i += 1) {
      const d = await reader.fetchDataAsync({ workspace: ws, sessionId: null, eventWindow: 500, env, afterSeq: lastSeq });
      assert.equal(d.status.schema, 'rsi.status/1');
      assert.ok(Array.isArray(d.events));
      for (const e of d.events) lastSeq = Math.max(lastSeq, e.seq);
    }
    // 账本追加新事件后，同一 reader 的下一轮刷新应能读到（不是缓存/伪造数据）。
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append({ type: 'human.hint', actor: { kind: 'human', id: 'cli' }, data: { kind: 'directive', text: '直读刷新验证', persistence: 'session', channel: 'cli', verified: true }, sessionId: 'ses-0000abcd-00000001', runId: null }, { fsync: true });
    l.close();
    const after = await reader.fetchDataAsync({ workspace: ws, sessionId: null, eventWindow: 500, env, afterSeq: lastSeq });
    assert.ok(after.events.some((e) => e.type === 'human.hint' && e.data?.text === '直读刷新验证'), '直读刷新必须看到新事件');
    assert.equal(fs.existsSync(spawnMarker), false, '直读路径下哨兵 CLI 一次都不得被执行（0 子进程）');

    // 兼容回退：API 显式禁用/不可用时回到旧 CLI 子进程路径（哨兵 CLI 被执行）。
    const cliReader = await createTuiDataReader({ ...env, RSI_UI_DIRECT_READ: '0' });
    assert.equal(cliReader.mode, 'cli');
    const fallback = await cliReader.fetchSnapshotData({ workspace: ws, sessionId: null, eventWindow: 500, env });
    assert.ok(fallback.error, '哨兵 CLI 退出 1 且无 JSON，应返回 error');
    await sleep(20);
    assert.equal(fs.existsSync(spawnMarker), true, '回退路径才会 spawn CLI');
    // 缺少 RSI_READ_API 且 RSI_CLI 旁无 read-api.mjs → 回退；注入的入口不存在 → 回退。
    assert.equal(await loadReadApi({ ...env, RSI_READ_API: path.join(root, 'missing-read-api.mjs') }), null);
    assert.equal(await loadReadApi({ RSI_CLI: sentinelCli }), null);
    // 版本协商：启动器声明版本或入口自报版本不是 '1' → 视为不可用并回退 CLI（不猜测不兼容的 API 形状）。
    assert.equal(await loadReadApi({ ...env, RSI_READ_API_VERSION: '2' }), null, 'RSI_READ_API_VERSION 不匹配必须回退');
    assert.ok(await loadReadApi({ ...env, RSI_READ_API_VERSION: '1' }), '版本 1 协商通过');
    const versionMismatchReader = await createTuiDataReader({ ...env, RSI_UI_DIRECT_READ: '', RSI_READ_API_VERSION: '2' });
    assert.equal(versionMismatchReader.mode, 'cli', '不支持声明的 API 版本时走 CLI 回退');
    assert.equal(readApiPath({ ...env, RSI_READ_API: API_PATH }), API_PATH);
    assert.equal(readApiPath({ RSI_CLI: sentinelCli }), path.join(root, 'read-api.mjs'));
  } finally {
    removeTempDir(root);
  }
});

test('内置 TUI 与外部插件同一入口：快照经注入的 RSI_READ_API 读取（spy 被调用、哨兵 CLI 0 次执行）', async () => {
  const root = makeTempDir('m1e-tui-builtin-entry');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const spyMarker = path.join(root, 'api-spy.marker');
    const spawnMarker = path.join(root, 'cli-spawned.marker');
    const sentinelCli = path.join(root, 'sentinel-cli.mjs');
    fs.writeFileSync(sentinelCli, "import fs from 'node:fs';\nfs.appendFileSync(process.env.RSI_TEST_SPAWN_MARKER, 'cli-spawned\\n');\nprocess.stdout.write('SENTINEL-CLI\\n');\nprocess.exit(1);\n", 'utf8');
    const spyApi = path.join(root, 'spy-read-api.mjs');
    fs.writeFileSync(
      spyApi,
      ["import fs from 'node:fs';", `export * from '${API_URL}';`, "fs.appendFileSync(process.env.RSI_API_SPY_MARKER, 'api-called\\n');", ''].join('\n'),
      'utf8',
    );
    const env = cleanEnv({
      RSI_HOME: home,
      RSI_WORKSPACE: ws,
      RSI_CLI: sentinelCli,
      RSI_READ_API: spyApi,
      RSI_READ_API_VERSION: '1',
      RSI_API_SPY_MARKER: spyMarker,
      RSI_TEST_SPAWN_MARKER: spawnMarker,
      RSI_VERSION: '0.1.1-test',
      TERM: 'xterm-256color',
      NO_COLOR: '1',
    });
    const r = spawnSync(process.execPath, [TUI_MAIN, '--workspace', ws, '--snapshot', '--width', '120', '--height', '40', '--color', 'never'], {
      cwd: ws,
      env,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
    assert.match(r.stdout, /RSIAgent v/, '内置插件快照正常渲染');
    assert.equal(fs.existsSync(spyMarker), true, '内置 TUI 必须走注入的公共 RSI_READ_API 入口（与外部插件同一 API）');
    assert.equal(fs.existsSync(spawnMarker), false, '内置 TUI 直读路径不得执行 RSI_CLI 子进程');
    // 内置插件源码不得包含对 src/cli/read-api 或内核模块的私有相对 import。
    const pluginDir = path.join(ROOT, 'plugins', 'ui', 'tui', 'versions', '1.0.0');
    for (const name of fs.readdirSync(pluginDir).filter((n) => n.endsWith('.mjs'))) {
      const src = fs.readFileSync(path.join(pluginDir, name), 'utf8');
      assert.ok(!/from\s+['"][^'"]*(read-api|readonly-|src\/kernel|\.\.\/\.\.\/\.\.\/\.\.\/\.\.\/src)/.test(src), `${name} 不得私有 import 内核/只读 API（必须经 RSI_READ_API）`);
    }
  } finally {
    removeTempDir(root);
  }
});

test('launcher 注入公共只读 API 环境变量给所有 UI 插件（不携带 provider 密钥）；入口缺失时由插件回退 CLI', async () => {
  const root = makeTempDir('m1e-tui-uienv-api');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const fakeEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, RSI_MODEL_KEY: 'sk-synthetic-should-not-pass', OPENAI_API_KEY: 'sk-synthetic-2', RSI_UI_DIRECT_READ: '0', TERM: 'xterm-256color' };
    const out = uiEnv({ workspace: ws, rsiHome: home, color: 'never', pluginConfig: null, flags: {}, env: fakeEnv });
    assert.equal(path.resolve(out.RSI_READ_API), API_PATH);
    assert.equal(out.RSI_READ_API_VERSION, '1');
    assert.equal(out.RSI_CLI, path.join(ROOT, 'src', 'cli', 'rsi.mjs'));
    assert.equal('RSI_MODEL_KEY' in out, false, 'UI 子进程环境不得携带 provider 密钥变量');
    assert.equal('OPENAI_API_KEY' in out, false);
    assert.equal(JSON.stringify(out).includes('sk-synthetic'), false, '注入环境（含 API 入口）不得内联任何密钥');
    assert.equal(fs.existsSync(out.RSI_READ_API), true);
    // 兼容开关必须随白名单转发（spawnUi 用 env 整体替换，不继承 process.env）。
    assert.equal(out.RSI_UI_DIRECT_READ, '0', 'uiEnv 必须转发 RSI_UI_DIRECT_READ 给 UI 插件进程');
    const outDefault = uiEnv({ workspace: ws, rsiHome: home, color: 'never', pluginConfig: null, flags: {}, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.equal('RSI_UI_DIRECT_READ' in outDefault, false, '未设置 RSI_UI_DIRECT_READ 时不注入该变量（默认直读）');
    // 同一个 uiEnv 会同时用于内置与外部候选插件（spawnUi 只按候选 entry 区分，不按名称特判）。
    const tuiSrc = fs.readFileSync(path.join(ROOT, 'src', 'cli', 'tui.mjs'), 'utf8');
    assert.ok(tuiSrc.includes("const READ_API_PATH = path.join(THIS_DIR, 'read-api.mjs')"));
    assert.ok(!/candidate\.layer\s*===\s*'builtin'[\s\S]{0,80}RSI_READ_API/.test(tuiSrc), 'RSI_READ_API 注入不得按 builtin 层特判');
  } finally {
    removeTempDir(root);
  }
});

test('公共只读 API 参数校验与 CLI 同口径：tail:0/负数/小数/超限/types 非法显式抛错，不静默返回全部事件', async () => {
  const root = makeTempDir('m1e-readapi-args');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const env = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws });
    const api = await import(pathToFileURL(API_PATH).href);
    const total = api.readEvents({ workspace: ws, env }).events.length;
    assert.ok(total > 2, '夹具应有足够事件');

    const badEvents = [
      { tail: 0 },
      { tail: -3 },
      { tail: 1.5 },
      { tail: 'abc' },
      { tail: '0' },
      { tail: '' },
      { afterSeq: -1 },
      { afterSeq: 'x' },
      { afterSeq: 1.5 },
      { limit: 0 },
      { limit: 2001 },
      { limit: -5 },
      { limit: 'x' },
      { types: 123 },
      { types: [1] },
      { run: 1 },
      { session: [] },
    ];
    for (const opts of badEvents) {
      assert.throws(
        () => api.readEvents({ workspace: ws, env, ...opts }),
        (err) => err instanceof RangeError && err.code === 'READ_API_INVALID_ARGUMENT',
        `readEvents 应拒绝 ${JSON.stringify(opts)}（不能静默返回全部事件）`,
      );
    }
    // readSnapshot：eventWindow / afterSeq 同样校验，非法参数抛 RangeError（同步校验，不吞掉）。
    for (const opts of [{ eventWindow: 0 }, { eventWindow: -1 }, { eventWindow: 'x' }, { eventWindow: 1.5 }, { afterSeq: -1 }, { afterSeq: 1.5 }, { afterSeq: 'x' }, { afterSeq: '' }]) {
      await assert.rejects(
        () => api.readSnapshot({ workspace: ws, env, cwd: ws, ...opts }),
        (err) => err instanceof RangeError && err.code === 'READ_API_INVALID_ARGUMENT',
        `readSnapshot 应拒绝 ${JSON.stringify(opts)}`,
      );
    }

    // 合法边界：tail 正整数（数字或纯数字字符串等价）、limit 1..2000、tail 优先于 limit（CLI 同口径）。
    const one = api.readEvents({ workspace: ws, env, tail: 1 });
    assert.equal(one.events.length, 1);
    assert.deepEqual(plain(api.readEvents({ workspace: ws, env, tail: '1' })), plain(one));
    const two = api.readEvents({ workspace: ws, env, tail: 2 });
    assert.equal(two.events.length, 2);
    assert.equal(two.more, true);
    const lim3 = api.readEvents({ workspace: ws, env, limit: 3 });
    assert.equal(lim3.events.length, 3);
    assert.equal(lim3.more, true);
    const limMax = api.readEvents({ workspace: ws, env, limit: 2000 });
    assert.equal(limMax.events.length, total);
    const tailWins = api.readEvents({ workspace: ws, env, tail: 2, limit: 5 });
    assert.equal(tailWins.events.length, 2, 'tail 指定时取最后 N 条（与 CLI 一致）');
    const cliTail = runCli(['events', '--json', '--tail', '2', '--limit', '5', '--workspace', ws], { ws, env });
    assert.equal(cliTail.status, 0, cliTail.stderr);
    assert.deepEqual(plain(tailWins), JSON.parse(cliTail.stdout), 'tail 与 CLI 输出一致');

    // types：逗号字符串/数组/Set 等价，且与 CLI --types 输出一致。
    const byArr = api.readEvents({ workspace: ws, env, types: ['session.started', 'human.hint'] });
    const byStr = api.readEvents({ workspace: ws, env, types: 'session.started,human.hint' });
    const bySet = api.readEvents({ workspace: ws, env, types: new Set(['human.hint', 'session.started']) });
    assert.deepEqual(byArr.events.map((e) => e.type).sort(), ['human.hint', 'human.hint', 'session.started']);
    assert.deepEqual(plain(byStr), plain(byArr));
    assert.deepEqual(plain(bySet), plain(byArr));
    const cliTypes = runCli(['events', '--json', '--types', 'session.started,human.hint', '--tail', '2', '--workspace', ws], { ws, env });
    assert.equal(cliTypes.status, 0, cliTypes.stderr);
    assert.deepEqual(plain(api.readEvents({ workspace: ws, env, types: 'session.started,human.hint', tail: 2 })), JSON.parse(cliTypes.stdout));
    // 空 types 字符串/空数组 = 空集合（过滤后无事件），与 CLI --types ',' 同口径（CLI 里空 Set 仍参与过滤）。
    assert.equal(api.readEvents({ workspace: ws, env, types: '' }).events.length, 0);
    assert.equal(api.readEvents({ workspace: ws, env, types: [] }).events.length, 0);
    assert.equal(api.readEvents({ workspace: ws, env, types: ',' }).events.length, 0);
    const cliEmptyTypes = runCli(['events', '--json', '--types', ',', '--workspace', ws], { ws, env });
    assert.equal(cliEmptyTypes.status, 0, cliEmptyTypes.stderr);
    assert.deepEqual(plain(api.readEvents({ workspace: ws, env, types: ',' })), JSON.parse(cliEmptyTypes.stdout), '空类型集合与 CLI --types 输出一致');

    // readSnapshot：eventWindow 正整数，首帧 tail=eventWindow；afterSeq 非负整数，=0 视为增量（seq>0）。
    const snap1 = await api.readSnapshot({ workspace: ws, env, cwd: ws, eventWindow: 1 });
    assert.equal(snap1.events.length, 1);
    const snapDefault = await api.readSnapshot({ workspace: ws, env, cwd: ws });
    assert.equal(snapDefault.events.length, total);
    // 账本 genesis 的 seq 为 0；其余事件 seq 为正整数。
    for (const e of snapDefault.events) assert.ok(Number.isInteger(e.seq) && e.seq >= 0);
    const zeroSeqCount = snapDefault.events.filter((e) => e.seq === 0).length;
    assert.equal(zeroSeqCount, 1, '只有 ledger.genesis 的 seq 为 0');
    const snapZero = await api.readSnapshot({ workspace: ws, env, cwd: ws, afterSeq: 0 });
    assert.equal(snapZero.events.length, total - zeroSeqCount, 'afterSeq=0 返回全部 seq>0 的事件（增量模式）');
    assert.ok(snapZero.events.every((e) => e.seq > 0));
    const mid = snapDefault.events[Math.floor(total / 2)].seq;
    const snapDelta = await api.readSnapshot({ workspace: ws, env, cwd: ws, afterSeq: mid });
    assert.ok(snapDelta.events.length > 0 && snapDelta.events.every((e) => e.seq > mid));

    // CLI 自身也拒绝 --tail 0 / 负数（退出 2），与 API 校验口径一致（只是错误载体不同）。
    const cliBadTail = runCli(['events', '--json', '--tail', '0', '--workspace', ws], { ws, env });
    assert.equal(cliBadTail.status, 2);
    const cliBadLimit = runCli(['events', '--json', '--limit', '2001', '--workspace', ws], { ws, env });
    assert.equal(cliBadLimit.status, 2);
  } finally {
    removeTempDir(root);
  }
});

test('启动器级回退：RSI_UI_DIRECT_READ=0 经 rsi tui 转发给 UI 插件并真的走旧 CLI spawn；默认直读 0 子进程', async () => {
  const root = makeTempDir('m1e-tui-launcher-fallback');
  try {
    const ws = path.join(root, 'ws');
    const home = path.join(root, 'home');
    fs.mkdirSync(ws, { recursive: true });
    writeFixedHome(home);
    await seedRestoredSession(ws);
    const marker = path.join(root, 'sentinel-spawned.marker');
    const sentinelCli = path.join(root, 'sentinel-cli.mjs');
    const sentinelSrc = ["import fs from 'node:fs';", `fs.writeFileSync(${JSON.stringify(marker)}, 'spawned');`, 'process.exit(1);', ''].join('\n');
    fs.writeFileSync(sentinelCli, sentinelSrc, 'utf8');
    // workspace UI 插件复用真实的 supervisor-client.mjs：模式由启动器注入的 env 决定，随后把 RSI_CLI 指向哨兵以观测回退是否真的 spawn。
    const supervisorSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'ui', 'tui', 'versions', '1.0.0', 'supervisor-client.mjs'), 'utf8');
    const source = [
      "import { createTuiDataReader } from './supervisor-client.mjs';",
      "const reader = await createTuiDataReader(process.env);",
      `process.env.RSI_CLI = ${JSON.stringify(sentinelCli)};`,
      "let data = { status: null, error: null };",
      "try { data = await reader.fetchSnapshotData({ workspace: process.env.RSI_WORKSPACE, sessionId: null, eventWindow: 500, env: process.env }); } catch (err) { data = { status: null, error: String(err?.message ?? err) }; }",
      "process.stdout.write(JSON.stringify({ mode: reader.mode, forwarded: process.env.RSI_UI_DIRECT_READ ?? null, apiEntry: process.env.RSI_READ_API ?? null, hasStatus: Boolean(data.status), hasError: Boolean(data.error) }) + '\\n');",
      'process.exit(0);',
      '',
    ].join('\n');
    const fake = writeUiPluginVersion({ workspace: ws, layer: 'workspace', name: 'tui', version: '2.0.0', source, extraFiles: { 'supervisor-client.mjs': supervisorSrc } });
    const l = await openLedger({ dir: path.join(ws, '.rsi'), workspace: ws });
    l.append(
      { type: 'plugin.lifecycle', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', from: 'candidate', to: 'stable', reason: 'oracle_met', layer: 'workspace', manifestSha256: fake.manifest.integrity.manifestSha256, filesSha256: fake.manifest.integrity.filesSha256, snapshotSha256: fake.manifest.integrity.snapshotSha256 } },
      { fsync: true },
    );
    l.append({ type: 'plugin.enabled', actor: { kind: 'kernel', id: 'plugins' }, data: { plugin: 'tui', kind: 'ui', version: '2.0.0', layer: 'workspace', reason: 'oracle_met', previous: null } }, { fsync: true });
    l.close();
    const baseEnv = cleanEnv({ RSI_HOME: home, RSI_WORKSPACE: ws });
    for (const k of ['RSI_UI_DIRECT_READ', 'RSI_READ_API', 'RSI_READ_API_VERSION', 'RSI_CLI']) delete baseEnv[k];
    const runLauncherSnapshot = (extraEnv) => {
      // 走完整 rsi tui 启动器（cmdTui → uiEnv → spawnUi），不是直接调用插件或 reader。
      const env = { ...baseEnv, ...extraEnv };
      const r = runCli(['tui', '--workspace', ws, '--snapshot', '--width', '120', '--height', '40', '--color', 'never', '--plugin', 'tui@2.0.0'], { ws, env });
      assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
      return JSON.parse(r.stdout.trim().split('\n').filter(Boolean).pop());
    };

    // 默认：启动器注入 RSI_READ_API → 插件直读（无 CLI 子进程，哨兵未执行）。
    const direct = runLauncherSnapshot({});
    assert.equal(direct.mode, 'direct');
    assert.equal(direct.forwarded, null);
    assert.equal(path.resolve(direct.apiEntry), API_PATH);
    assert.equal(direct.hasStatus, true);
    assert.equal(direct.hasError, false);
    assert.equal(fs.existsSync(marker), false, '默认直读模式不得 spawn CLI');

    // RSI_UI_DIRECT_READ=0：必须经 uiEnv 白名单转发到插件 env，插件回退旧 CLI spawn（哨兵被真实执行）。
    const fallback = runLauncherSnapshot({ RSI_UI_DIRECT_READ: '0' });
    assert.equal(fallback.forwarded, '0', 'uiEnv 必须把 RSI_UI_DIRECT_READ 转发给 UI 插件进程');
    assert.equal(fallback.mode, 'cli', '插件看到 RSI_UI_DIRECT_READ=0 后必须切到 CLI 回退读取器');
    assert.equal(fallback.hasStatus, false, '回退路径经哨兵 CLI（退出 1、无 JSON）应得到错误而非状态');
    assert.equal(fallback.hasError, true);
    assert.equal(fs.existsSync(marker), true, 'RSI_UI_DIRECT_READ=0 rsi tui 必须真的执行 CLI 子进程（哨兵被 spawn）');
  } finally {
    removeTempDir(root);
  }
});
