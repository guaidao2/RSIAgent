#!/usr/bin/env node
// RSIAgent M0 命令行：rsi run / rsi status / rsi verify / rsi ledger head。
// 契约：docs/architecture-v1.md §4.1、§4.6。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectLedger, sha256Tag, canonicalize } from '../kernel/ledger.mjs';
import { createModel } from '../kernel/model.mjs';
import { ledgerUsageTokens } from '../kernel/retry.mjs';
import { submitRequest, submitHumanCommand, listPendingRequests, countProcessedRequests, listPendingHuman, countProcessedHuman } from '../kernel/requests.mjs';
import {
  projectTools,
  projectChanges,
  projectVerifications,
  quarantineFromEvents,
  verifyVersionDir,
} from '../kernel/tools.mjs';
import { projectIntents, projectClaims, projectExperiences, checkEvidenceRef, checkEvidenceRefLike } from '../kernel/claims.mjs';
import { loadM1aConfig, normalizeM1aConfig, readOracleRequestConfigFile } from '../kernel/m1a-config.mjs';
import {
  runAgent,
  mergeConfig,
  normalizeConfig,
  resolveModelCapabilities,
  MODEL_EXPLICIT_KEYS,
  MODEL_EXPLICIT_SOURCES,
  BASE_PROMPT_MAX_BYTES,
} from '../kernel/loop.mjs';
import {
  resolveActiveModes,
  resolveActiveAddenda,
  computePromptSetSha,
  buildBootDigest,
  bootDigestEventData,
  projectExperienceState,
  isValidPatchSectionName,
  isReservedSection,
  readAddendumFile,
  addendumRelPath,
  DEFAULT_CIVILIZATION,
} from '../kernel/civilization.mjs';
import { loadGlobalLayer, readGlobalLedger } from '../kernel/layers.mjs';
import { runGlobalControlTransaction } from '../kernel/global-control.mjs';
import { projectPromotions, parsePromotionTarget } from '../kernel/promotion.mjs';
import { resolveModeState, vetoedModeNames } from '../kernel/modes.mjs';
import { resolveToolCandidates } from '../kernel/tool-resolve.mjs';
import { runRecall, renderRecallText } from '../kernel/recall.mjs';
import { scanMemory, latestMemorySnapshot } from '../kernel/memory.mjs';
import { humanProvenance } from '../kernel/human-control.mjs';
import { checkWorkspacePath } from '../kernel/path-safety.mjs';
import { buildKernelManifest } from '../kernel/integrity.mjs';
import { getDoc, DOC_TOPICS } from '../kernel/doc.mjs';
import { StartupError } from '../kernel/errors.mjs';
import {
  loadConfigLayers,
  ConfigError,
  CONFIG_LOAD_META,
  maskConfig,
  maskSecret,
  applyConfigPatch,
  validateConfigObject,
  readConfigFile,
} from '../kernel/config.mjs';
import { cmdSetup } from './setup.mjs';
import { cmdConfig } from './config-cli.mjs';
import { cmdPlugin } from './plugin-cli.mjs';
import { cmdTui } from './tui.mjs';
import { cmdFork } from './fork.mjs';
import { resolveHelpByPath, resolveHelpForArgv } from './help.mjs';
import { projectForks, forkRootFor, childWorkspaceOf, loadForkChildContext, effectiveBudgetForRecord } from '../kernel/fork.mjs';
import { resolveRestore, projectSessions } from '../kernel/restore.mjs';
import { projectUiPlugins } from '../kernel/plugins.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = path.resolve(THIS_DIR, '..', '..', 'package.json');
const INSTALL_ROOT = path.resolve(THIS_DIR, '..', '..');

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const USAGE = `RSIAgent M1g + M1e — 单进程、单工作区（bash + requests + 文明层 + 配置/TUI/插件 + read_image）

用法:
  rsi run --goal "<目标>" [选项]
  rsi run --continue [--session <id>] [选项]
  rsi setup [--non-interactive ...]              配置向导（连接测试/diff 确认/原子写入 0600；不写账本）
  rsi config show|get|set|unset ...              共享配置层（--stdin-json 补丁；密钥仅 ***）
  rsi tui [--workspace <dir>] [--snapshot ...]   默认 TUI（只读视图 + human 队列；独立进程）
  rsi events [--json] [--after-seq N] [--tail N] 只读事件流
  rsi plugin list|show|validate|enable|disable|rollback|retire|pending [--json]
  rsi status [--workspace <dir>] [--json] [--boot]
  rsi verify [--workspace <dir>] [--full]
  rsi verify --write-manifest
  rsi ledger head [--workspace <dir>]
  rsi help [<子命令> ...] | rsi <子命令> -h|--help   查看子命令帮助（不写账本/不加载配置/不需 key）
  rsi --help | --version

通用选项:
  --workspace <dir>      工作区根目录（默认当前工作目录）
  --config <file>        配置文件（默认取 RSI_CONFIG；与 <RSI_HOME>/config.json 合并，后者优先级更低）
  --rsi-home <dir>       全局层目录（默认环境变量 RSI_HOME 或用户主目录下 .rsi）

run 选项:
  --goal <文本>          目标（新建会话必填）
  --continue             沿用最近会话（或 --session 指定会话）的 goal 与历史 hint
  --session <id>         指定会话 ID
  --hint <文本>          追加一条人类提示，可重复使用
  --kind <类型>          hint 类型：directive（默认）| constraint | correction | info
  --persistence <范围>   hint 持久化：session（默认）| workspace
  --provider <名称>      模型协议：openai-compatible（默认）| anthropic
  --model <名称>         模型名（默认取配置或环境变量 RSI_MODEL）
  --base-url <url>       接口基地址（默认取配置或环境变量 RSI_MODEL_BASE_URL）
  --api-key-env <VAR>    密钥所在环境变量名（默认 RSI_MODEL_KEY）
  --anthropic-version <版本>  Anthropic 协议版本（默认 2023-06-01）
  --max-turns <N>        最大模型回合数（默认 40）
  --max-actions <N>      最大动作数（默认 100）
  --wall-clock-ms <N>    墙钟上限毫秒（默认 7200000）
  --budget-mode <m>      预算模式：limited（默认）| unlimited | infinite（落盘归一为 unlimited）
  --model-stream on|off  模型流式调用（默认 on）
  --model-stream-fallback on|off  仅 stream_unsupported 时允许一次非流式回退
  --model-connect-timeout-ms <n>  连接/响应头超时（默认 30000）
  --model-idle-timeout-ms <n>     流响应体空闲超时（默认 60000；0=关闭）
  --model-total-timeout-ms <n>    单次尝试可选总超时（默认 0=关闭，含生成时间）
  --model-retry-max-attempts <n>  首次之外最大重试次数（默认 3；0=不重试）
  --no-model-retry       不重试（等价 maxAttempts=0）
  --model-fallback on|off 启用/关闭配置中的 provider fallback
  --context-window <N>   模型上下文窗口（默认取模型能力，未知模型 1,000,000；压缩按 70% 触发）
  --allow-kernel-drift   人工确认内核清单漂移后继续启动（写 kernel.integrity.override:true 留痕）
  --mode <名称>          显式启动模式集合（可重复；写 mode.switched{trigger:"startup"}；下一回合生效）

status 选项:
  --json                 输出机器可读 JSON（只读，不写账本、不创建 .rsi）
  --boot                 附带最近 boot digest 文本
  --session <id>         指定会话（只读）

退出码:
  0 正常；1 运行失败/校验失败；2 用法错误；3 已有内核锁

配置合并: 内置默认 < <RSI_HOME>/config.json < --config/RSI_CONFIG < 命令行标志。
密钥只通过环境变量名（model.apiKeyEnv）引用，不进账本与配置快照。
数据目录: <workspace>/.rsi（workspace 默认当前工作目录）。

M1a 工具闭环（请求类命令只写 <workspace>/.rsi/requests/ 并立即退出，结果在下一个边界落账）:
  rsi tool publish <name> <version>            发布 staging 草稿（manifest 决定 intent）
  rsi tool list | rsi tool show <name> [--version <v>]
  rsi tool rollback <name> [--to <ver>] [--reason <t>]    动作内=请求；终端=人类命令
  rsi tool retire <name> [--version <v>] [--reason <t>]
  rsi intent create --title <t> --trigger <expectation_violated|repeated_error|human_hint|human_veto> --ref <id>...
  rsi intent list | rsi intent show <intentId>
  rsi verify plan --intent <id> --tool <name> --mode <oracle|trial> [--suite <suiteId>] [--oracle-config <file>]
      （--oracle-config 可为工作区内文件：完整 m1a 配置/oracles 数组/单条 oracle；请求自带 oracle，人工配置同名优先；内核校验/冻结哈希并记录 oracleSource）
  rsi verify list | rsi verify show <verificationId>
  rsi claim add --text <t> [--evidence <evid>]... [--action <actid>]... [--intent <id>] [--confidence <0..1>]
  rsi claim list | rsi claim show <claimId>
  rsi experience submit --title <t> --text <t> --kind <recipe|pitfall> --evidence <evid>... [--claim <id>]... [--change <id>] [--intent <id>] [--verification <id>]...
  rsi experience list
  rsi submit claim|intent|experience ...        （等价于 claim add / intent create / experience submit）
  rsi audit <id> [--json]                       按账本顺序回溯 intent/change/verification/tool/claim/experience/requestId
  rsi veto (--change <id>|--tool <name>|--intent <id>) --reason <t>    人类命令（动作内拒绝）
  rsi stop                                      人类停止命令（动作内拒绝）
  rsi run [--m1a-config <file>] [--hint-kind <directive|constraint|info|correction>]
M1b 文明层（只读命令不写文件/不建 .rsi）:
  rsi doc [topic] [--json] [--max-bytes N]         按需文档（无 topic=index；全部 topic 见 rsi doc --help）
  rsi boot [--workspace <dir>] [--session <id>] [--json]        预演下一次 boot digest（不写事件）
  rsi recall [<关键词>...] [--kind ...] [--layer ...] [--mode <m>]... [--all-modes]
             [--tool <name>] [--error-sig <sig>] [--since <iso>] [--until <iso>]
             [--id <id>] [--limit N] [--json]
  rsi experience record|submit --title <t> --text <t> --kind <recipe|pitfall> --evidence <id>...
             [--tag <t>]... [--tool <n>] [--tool-version <v>] [--mode <m>]...
             [--supersedes <expId>]... [--inject normal|index-only] [--json]
  rsi experience list [--state active|superseded|retired|stale|all] [--mode <m>]... [--layer ...] [--json]
  rsi experience show <experienceId> [--json]
  rsi experience retire <experienceId> --reason <wrong|superseded|regression|stale> [--superseded-by <id>]
  rsi prompt add --section <name> --file <workspace 相对路径> [--modes m,m] [--json]
  rsi prompt list [--json] | rsi prompt show <changeId> [--json]
  rsi prompt apply|rollback <changeId> [--reason <t>]            仅终端人类命令（动作内退出 2）
  rsi memory list [--json] | rsi memory show <path> [--json]
  rsi memory restore <snapshotId> [--json]                       仅终端人类命令（动作内退出 2）
  rsi verify plan --intent <id> --prompt <section> --mode <oracle|trial> [--suite <suiteId>] [--oracle-config <file>]
  rsi verify plan --intent <id> --plugin <name> --mode <oracle|trial> [--suite <suiteId>] [--oracle-config <file>]   （UI 插件 oracle/trial）

M1c 全局层与晋升 / M1d 模式（只读命令不写账本/不建 .rsi；同步全局写命令经受信控制事务持全局锁）:
  rsi promote propose <tool:name@version|ui:name@version|experience:expId|mode:name> [--reason <t>] [--json]
  rsi promote status [<promotionId>] [--json] | promote list [--state <s>] [--kind <k>] [--json]
  rsi promote rollback <promotionId> [--reason <t>]      仅终端人类（全局锁；锁忙退出 3）
  rsi global status|tools|experiences|modes|constraints [--json]
  rsi global constrain --text <t> | veto <expId|tool:name[@version]|mode:name> --reason <t>
  rsi global rollback <target> [--reason <t>] | repair [--retire-tampered]     仅终端人类
  rsi mode list|show <name>|conflicts [--json]
  rsi mode propose --action <activate|deactivate|create|extend|retire> [--modes a,b] [--name ...] --evidence <id>...
  rsi mode register --name <n> --description <d> [--extends a,b] [--tags t] [--evidence <id>]...
  rsi mode set --modes <a,b> | enable <m>... | disable <m>... | retire <name>       仅终端（动作内退出 2）
  rsi tools [--json] [--mode <m>]... [--layer workspace|global] [--at-seq <n>]
  rsi veto 扩展：--promotion <prm-id> | --experience <exp-id> | --mode <name> | --mode-proposal <mpr-id>
状态/审计命令只读账本；工具经 <workspace>/.rsi/bin 的 shim 由 tool-run 执行，模型工具 schema 仍只有 bash。

M1e 配置/插件/TUI/read_image:
  rsi setup 交互流程：provider → baseUrl → model → 密钥来源（env 推荐/inline 写配置 0600）→
    contextWindow（默认 1,000,000）→ maxOutputTokens（默认 64,000）→ 可选 budget.mode → 连接测试 → diff 确认。
  rsi config set --stdin-json [--dry-run] [--test-connection] --json   补丁可含 model.apiKey（仅 stdin）。
  --config 只读覆盖文件；setup/config 默认写 <RSI_HOME>/config.json；YAML 可读（需可选依赖 yaml），写入需先迁移为 JSON。
  rsi tui 默认恢复最近未关闭、非 fork 会话（不自动启动 run）；Enter 运行中=steering，空闲=run.resume/session.new；
    Ctrl-C 运行中停止当前 run（不退出 TUI），空闲有输入清空、空输入双击退出；/exit 只退界面。
  UI 插件：<install>/plugins/ui、<RSI_HOME>/plugins/ui、<workspace>/.rsi/plugins/ui；独立进程 + fd3 ready/heartbeat；
    失败回退 previousStable→builtin→纯文本；人类控制锁空闲走受信控制事务，锁忙入 .rsi/human 队列。
  read_image：所有模型每回合都暴露（path + 可选 maxWidth/maxHeight）；只读工作区图片；证据 blob 由内核在证据阶段写入。
    当前模型明确不支持视觉（model.vision=false）时调用会得到明确失败文本，不发送图像块；依赖缺失时调用返回明确错误。

M1f fork（分支实验快照、监督、失败恢复与合并；模型工具仍只有 bash + read_image）:
  rsi fork create --mission <文本> [--mode <m>]... [--candidate <changeId|staging相对路径>]...
      [--workspace-policy copy|new] [--budget-mode limited|unlimited] [--unlimited]
      [--budget-turns N] [--budget-actions N] [--budget-wall-ms N] [--timeout-ms N]
      [--supervisor parent|human|both] [--purpose ...] [--baseline] [--no-start] [--json]
  rsi fork list|status <id>|watch <id>|show <id> [--full]|compare <a> <b>      只读
  rsi fork cancel|pause|resume|archive <id> [--reason <t>] [--budget-*]        写（动作内=请求队列）
  rsi fork reconcile [<id>] [--all]                                            写（对账/自动恢复一次/孤儿清理）
  rsi fork merge propose <id> --target <kind>:<id> [--ref ...]... [--supersede ...]... [--comparison ...]
  rsi fork merge list [--fork <id>]                                            只读
  子分支：独立工作区/账本/进程/锁，固定 globalHeadRef、禁止晋升，父后续变化不影响已建 fork；
  观察/取消/归档/合并/恢复的事件与 Ref 见 docs/fork-contract.md。
`;

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parsePositiveInt(raw, flag) {
  if (!/^\d+$/.test(String(raw))) throw new UsageError(`${flag} 需要正整数值，收到 ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new UsageError(`${flag} 需要正整数值，收到 ${JSON.stringify(raw)}`);
  return n;
}

function parseNonNegInt(raw, flag) {
  if (!/^\d+$/.test(String(raw))) throw new UsageError(`${flag} 需要非负整数值，收到 ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new UsageError(`${flag} 需要非负整数值，收到 ${JSON.stringify(raw)}`);
  return n;
}

function parseOnOff(raw, flag) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'on' || s === 'true' || s === '1') return true;
  if (s === 'off' || s === 'false' || s === '0') return false;
  throw new UsageError(`${flag} 需要 on|off，收到 ${JSON.stringify(raw)}`);
}

function parseBudgetMode(raw, flag) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'limited') return 'limited';
  if (s === 'unlimited' || s === 'infinite') return 'unlimited';
  throw new UsageError(`${flag} 需要 limited|unlimited|infinite，收到 ${JSON.stringify(raw)}`);
}

/** 通用参数解析：valueFlags 需要参数；multiFlags 可重复；boolFlags 为开关。 */
function parseArgs(args, { value = [], multi = [], bool = [] } = {}) {
  const valueSet = new Set([...value, ...multi]);
  const multiSet = new Set(multi);
  const boolSet = new Set(bool);
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    let a = args[i];
    let inline;
    if (a.startsWith('--') && a.includes('=')) {
      const idx = a.indexOf('=');
      inline = a.slice(idx + 1);
      a = a.slice(0, idx);
    }
    if (a === '--help' || a === '-h') {
      out.help = true;
      continue;
    }
    if (boolSet.has(a)) {
      if (inline !== undefined) {
        if (inline === 'true') out[toCamel(a)] = true;
        else if (inline === 'false') out[toCamel(a)] = false;
        else throw new UsageError(`选项 ${a} 不接受参数`);
      } else out[toCamel(a)] = true;
      continue;
    }
    if (valueSet.has(a)) {
      let v;
      if (inline !== undefined) v = inline;
      else {
        if (i + 1 >= args.length) throw new UsageError(`选项 ${a} 缺少参数`);
        v = args[i + 1];
        i += 1;
      }
      const key = toCamel(a);
      if (multiSet.has(a)) {
        if (!Array.isArray(out[key])) out[key] = [];
        out[key].push(v);
      } else out[key] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') throw new UsageError(`未知选项：${a}`);
    out._.push(a);
  }
  return out;
}

function toCamel(flag) {
  return flag.replace(/^--/, '').replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}

function firstLine(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function readBasePromptCli() {
  const file = path.join(INSTALL_ROOT, 'prompts', 'base.md');
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    throw new StartupError(`无法读取系统提示词 ${file}：${err.message}`, 'BASE_PROMPT_INVALID');
  }
  if (buf.length > BASE_PROMPT_MAX_BYTES) {
    throw new StartupError(`系统提示词超过 ${BASE_PROMPT_MAX_BYTES} UTF-8 字节上限（实际 ${buf.length} 字节）：${file}`, 'BASE_PROMPT_TOO_LARGE');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new StartupError(`系统提示词不是合法 UTF-8：${file}`, 'BASE_PROMPT_INVALID');
  }
}

function sha256TagOf(text) {
  return sha256Tag(text);
}

function readJsonFile(file, label, { required = false } = {}) {
  if (!fs.existsSync(file)) {
    if (required) throw new UsageError(`${label} 不存在：${file}`);
    return null;
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`${label} 读取失败：${err.message}`);
  }
  if (raw.trim() === '') return null;
  try {
    const obj = JSON.parse(raw);
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('顶层必须是 JSON 对象');
    return obj;
  } catch (err) {
    throw new UsageError(`${label} 不是合法 JSON 对象：${err.message}`);
  }
}

/** 合并配置（M1e）：统一走 src/kernel/config.mjs 的 loadConfigLayers（内置默认 < RSI_HOME < --config < 环境层 < flags）。 */
async function loadConfig(flags, workspace = null) {
  let res;
  try {
    res = await loadConfigLayers({
      cwd: process.cwd(),
      rsiHome: flags.rsiHome,
      configPath: flags.config,
      flags,
      env: process.env,
      installRoot: INSTALL_ROOT,
      workspace,
    });
  } catch (err) {
    if (err instanceof ConfigError) throw new UsageError(err.message);
    throw err;
  }
  for (const w of res.warnings ?? []) {
    if (w && w.code) process.stderr.write(`配置告警[${w.code}]${w.field ? ` ${w.field}` : ''}: ${w.message}\n`);
  }
  return res.config;
}

/** 配置加载元数据（secret/m1a/files/missing/sources），非枚举挂在 config 上。 */
function configMeta(cfg) {
  return (
    cfg?.[CONFIG_LOAD_META] ?? {
      secret: { found: false, apiKeyEnv: cfg?.model?.apiKeyEnv ?? 'RSI_MODEL_KEY' },
      m1a: normalizeM1aConfig({}),
      files: [],
      missing: [],
      sources: {},
    }
  );
}

/** 缺配置/缺 key 的可执行诊断（不打印堆栈）。 */
function missingConfigLines(meta, cfg) {
  const lines = [];
  if (!cfg.model.model) lines.push('缺少 model.model：用 --model、配置 model.model 或环境变量 RSI_MODEL 指定模型名');
  if (!cfg.model.baseUrl) lines.push('缺少 model.baseUrl：用 --base-url、配置 model.baseUrl 或环境变量 RSI_MODEL_BASE_URL 指定接口地址');
  if (!meta.secret?.found) {
    lines.push(`缺少 API key：设置环境变量 ${cfg.model.apiKeyEnv}，或在配置文件中以 model.apiKey 保存（推荐环境变量）`);
  }
  const searched = (meta.files ?? []).filter((f) => f.exists).map((f) => f.path);
  if (searched.length > 0) lines.push(`已查文件：${searched.join('、')}`);
  else lines.push(`已查文件：（无；${meta.files?.[0]?.path ?? '<RSI_HOME>/config.json'} 不存在）`);
  lines.push('下一步：运行 rsi setup（或 rsi setup --non-interactive --provider ... --base-url ... --model ... --api-key-env ...），或直接传 --base-url/--model 并设置 RSI_MODEL_KEY');
  return lines;
}

function progressPrinter() {
  return ({ type, data }) => {
    switch (type) {
      case 'turn.started':
        process.stdout.write(`\n[turn ${data.turn}]\n`);
        break;
      case 'model.response':
        if (Array.isArray(data.toolCalls) && data.toolCalls.length > 0) process.stdout.write(`  模型请求 ${data.toolCalls.length} 个工具调用\n`);
        break;
      case 'model.call.failed':
        process.stdout.write(`  模型调用失败: ${firstLine(data.message, 200)}\n`);
        break;
      case 'action.registered':
        process.stdout.write(`  -> ${data.actionId} bash: ${firstLine(data.args?.command, 100)}\n`);
        break;
      case 'action.rejected':
        process.stdout.write(`  x 拒绝 (callIndex=${data.callIndex}): ${firstLine(data.reason)}\n`);
        break;
      case 'action.executed':
        process.stdout.write(`  <- ${data.actionId} outcome=${data.outcome} exitCode=${data.exitCode} (${data.durationMs}ms)\n`);
        break;
      case 'expectation.evaluated':
        process.stdout.write(`    预期判定: ${data.verdict}${data.reason ? ` — ${firstLine(data.reason)}` : ''}\n`);
        break;
      case 'action.skipped':
        process.stdout.write(`  . 跳过 (turn=${data.turn} callIndex=${data.callIndex} callId=${data.callId}): ${data.reason}\n`);
        break;
      case 'budget.exhausted':
        process.stdout.write(`  预算耗尽: ${data.kind} limit=${data.limit} used=${data.used}\n`);
        break;
      case 'context.compacted':
        process.stdout.write(
          `  上下文压缩: method=${data.method} seq=${data.coveredFromSeq}..${data.coveredToSeq} keep=${data.keepRecentActions} ` +
            `tokens=${data.tokensBefore}→${data.tokensAfter}${data.failureKind ? ` failureKind=${data.failureKind}` : ''}\n`,
        );
        break;
      case 'run.ended':
        process.stdout.write(`  run.ended: ${data.status}${data.reason ? ` — ${firstLine(data.reason)}` : ''}\n`);
        break;
      case 'run.started':
        process.stdout.write(`run ${data.runId ?? ''} 开始（模型 ${data.model}）\n`);
        break;
      default:
        break;
    }
  };
}

async function cmdRun(args) {
  if (inAction()) throw new UsageError('动作内禁止 rsi run（RSI_ACTION_ID 非空）；防止产生第二个账本写者');
  const flags = parseArgs(args, {
    value: [
      '--goal',
      '--workspace',
      '--config',
      '--rsi-home',
      '--session',
      '--kind',
      '--persistence',
      '--model',
      '--base-url',
      '--api-key-env',
      '--provider',
      '--anthropic-version',
      '--max-turns',
      '--max-actions',
      '--wall-clock-ms',
      '--budget-mode',
      '--model-stream',
      '--model-stream-fallback',
      '--model-connect-timeout-ms',
      '--model-idle-timeout-ms',
      '--model-total-timeout-ms',
      '--model-retry-max-attempts',
      '--model-fallback',
      '--context-window',
      '--m1a-config',
      '--hint-kind',
      '--fork-child',
    ],
    multi: ['--hint', '--mode'],
    bool: ['--continue', '--allow-kernel-drift', '--no-model-retry'],
  });
  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (flags._.length > 0) throw new UsageError(`run 不接受位置参数：${flags._.join(' ')}`);
  if (flags.continue && flags.goal !== undefined) throw new UsageError('--goal 与 --continue 不能同时使用（续跑沿用会话 goal）');
  const kind = flags.hintKind ?? flags.kind ?? 'directive';
  if (!['directive', 'constraint', 'correction', 'info'].includes(kind)) throw new UsageError(`--kind 不支持：${JSON.stringify(kind)}`);
  const persistence = flags.persistence ?? 'session';
  if (persistence !== 'session' && persistence !== 'workspace') throw new UsageError(`--persistence 不支持：${JSON.stringify(persistence)}`);
  if (!flags.continue && (typeof flags.goal !== 'string' || flags.goal.trim() === '')) {
    throw new UsageError('缺少 --goal（或使用 --continue 继续最近的会话）');
  }
  if (flags.goal !== undefined && flags.goal.trim() === '') throw new UsageError('--goal 不能为空');
  if (flags.provider !== undefined && !['openai-compatible', 'anthropic'].includes(flags.provider)) {
    throw new UsageError(`--provider 不支持：${JSON.stringify(flags.provider)}（支持 openai-compatible、anthropic）`);
  }

  const ws = path.resolve(flags.workspace ?? process.cwd());
  const forkChildMode = typeof flags.forkChild === 'string' && flags.forkChild.length > 0 ? flags.forkChild : null;
  const cfg = await loadConfig(flags, ws);
  const meta = configMeta(cfg);
  const dataDir = path.join(ws, '.rsi');
  const m1aCfg = meta.m1a;

  // M1e：--continue 与 TUI/status 共用 resolveRestore 投影（跳过已关闭与 fork 会话，显式指定已关闭会话则拒绝）。
  let resolvedSessionId = flags.session;
  if (flags.continue && !forkChildMode) {
    const proj = resolveRestore({ workspace: ws, sessionId: flags.session ?? null });
    if (proj.mode === 'error') throw new UsageError(proj.error?.message ?? '恢复失败');
    if (proj.mode === 'none' || proj.mode === 'new' || !proj.sessionId) throw new UsageError('没有可继续的会话：账本里还没有未关闭的 session.started');
    resolvedSessionId = proj.sessionId;
  }

  if (typeof cfg.model.model !== 'string' || cfg.model.model.trim() === '' || typeof cfg.model.baseUrl !== 'string' || cfg.model.baseUrl.trim() === '' || !meta.secret?.found) {
    const lines = missingConfigLines(meta, cfg);
    throw new UsageError(`${lines[0]}\n${lines.slice(1).join('\n')}`);
  }

  let model;
  try {
    model = createModel({ ...cfg.model, apiKey: meta.secret.apiKey });
  } catch (err) {
    throw new UsageError(`模型配置不合法：${err.message}`);
  }

  // 可选独立摘要模型（compaction.summaryModel）：同一 provider/baseUrl/apiKeyEnv，单独的低输出预算与超时。
  let summaryModel = null;
  if (cfg.compaction.summaryModel) {
    try {
      const summaryCaps = resolveModelCapabilities(
        { ...cfg.model, model: cfg.compaction.summaryModel },
        cfg[MODEL_EXPLICIT_KEYS] ?? [],
        cfg[MODEL_EXPLICIT_SOURCES] ?? {},
      );
      summaryModel = createModel({
        ...summaryCaps,
        model: cfg.compaction.summaryModel,
        maxOutputTokens: cfg.compaction.maxSummaryOutputTokens,
        apiKey: meta.secret.apiKey,
      });
    } catch (err) {
      throw new UsageError(`摘要模型配置不合法：${err.message}`);
    }
  }

  const hints = (flags.hint ?? []).map((text) => ({ kind, text, persistence }));

  const ac = new AbortController();
  let interrupts = 0;
  const onSignal = (signalName) => {
    interrupts += 1;
    if (interrupts === 1) {
      process.stderr.write(`\n收到中断信号 ${signalName}，正在优雅取消…（再按一次强制退出）\n`);
      ac.abort();
    } else {
      process.stderr.write('\n强制退出\n');
      process.exit(130);
    }
  };
  const signalHandlers = [];
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) {
    try {
      const handler = () => onSignal(name);
      process.on(name, handler);
      signalHandlers.push([name, handler]);
    } catch {
      /* 平台不支持该信号时忽略 */
    }
  }
  const budgetExplicit = Boolean(
    flags.budgetMode !== undefined ||
      flags.maxTurns !== undefined ||
      flags.maxActions !== undefined ||
      flags.wallClockMs !== undefined ||
      process.env.RSI_BUDGET_MODE !== undefined,
  );
  try {
    const result = await runAgent({
      workspace: ws,
      config: cfg,
      model,
      summaryModel,
      goal: flags.goal,
      sessionId: resolvedSessionId,
      continue: Boolean(flags.continue),
      ...(forkChildMode ? { forkChild: forkChildMode } : {}),
      budgetExplicit,
      hints,
      channel: 'cli',
      m1aConfig: m1aCfg,
      apiKey: meta.secret.apiKey,
      allowKernelDrift: Boolean(flags.allowKernelDrift),
      ...(Array.isArray(flags.mode) && flags.mode.length > 0 ? { modes: flags.mode } : {}),
      signal: ac.signal,
      onEvent: progressPrinter(),
    });
    process.stdout.write(
      `\nrun=${result.runId} session=${result.sessionId} status=${result.status} budget=${result.budgetMode ?? 'limited'} tokens=${result.tokens ?? 0} turns=${result.turns} actions=${result.actions} head.seq=${result.ledgerHead.seq}\n`,
    );
    if (result.reason) process.stdout.write(`原因: ${result.reason}\n`);
    if (result.finalText) process.stdout.write(`\n最终消息:\n${result.finalText}\n`);
    if (result.status === 'idle' || result.status === 'budget') return 0;
    return 1;
  } finally {
    for (const [name, handler] of signalHandlers) process.removeListener(name, handler);
  }
}

function collectStatus(events) {
  const sessions = [];
  const runs = [];
  const runById = new Map();
  const actions = new Map();
  const hints = [];
  const skipped = [];
  const budgets = [];
  const compactions = [];
  for (const ev of events) {
    switch (ev.type) {
      case 'session.started':
        sessions.push({
          sessionId: ev.sessionId ?? null,
          goal: ev.data?.goal ?? '',
          createdBy: ev.data?.createdBy ?? null,
          channel: ev.data?.channel ?? null,
          createdAt: ev.ts,
          seq: ev.seq,
        });
        break;
      case 'run.started': {
        const run = {
          runId: ev.runId,
          sessionId: ev.sessionId,
          goal: ev.data?.goal ?? '',
          model: ev.data?.model ?? null,
          previousRunId: ev.data?.previousRunId ?? null,
          resumed: Boolean(ev.data?.resumed),
          budget: ev.data?.budget ?? null,
          startedSeq: ev.seq,
          startedAt: ev.ts,
          status: 'open',
          reason: null,
          endedSeq: null,
          endedAt: null,
        };
        runs.push(run);
        runById.set(ev.runId, run);
        break;
      }
      case 'run.ended': {
        const run = runById.get(ev.runId);
        if (run) {
          run.status = ev.data?.status ?? 'unknown';
          run.reason = ev.data?.reason ?? null;
          run.endedSeq = ev.seq;
          run.endedAt = ev.ts;
          if (Number.isFinite(ev.data?.activeWallMs)) run.activeWallMs = ev.data.activeWallMs;
        }
        break;
      }
      case 'human.hint':
        hints.push({
          kind: ev.data?.kind ?? 'directive',
          text: ev.data?.text ?? '',
          persistence: ev.data?.persistence ?? null,
          channel: ev.data?.channel ?? null,
          verified: ev.data?.verified ?? null,
          sessionId: ev.sessionId ?? null,
          seq: ev.seq,
          ts: ev.ts,
        });
        break;
      case 'action.registered': {
        const id = ev.data.actionId;
        if (!actions.has(id)) {
          actions.set(id, {
            actionId: id,
            turn: ev.data.turn ?? null,
            callIndex: ev.data.callIndex ?? null,
            callId: ev.data.callId ?? null,
            command: ev.data.args?.command ?? '',
            cwd: ev.data.cwd ?? null,
            registeredSeq: ev.seq,
            executedSeq: null,
            evaluatedSeq: null,
            outcome: null,
            exitCode: null,
            verdict: null,
            evidenceIds: [],
            unmatched: [],
          });
        }
        break;
      }
      case 'action.executed': {
        const a = actions.get(ev.data.actionId);
        if (a) {
          a.executedSeq = ev.seq;
          a.outcome = ev.data.outcome ?? null;
          a.exitCode = ev.data.exitCode ?? null;
          a.evidenceIds = Array.isArray(ev.data.evidenceIds) ? ev.data.evidenceIds : [];
        }
        break;
      }
      case 'expectation.evaluated': {
        const a = actions.get(ev.data.actionId);
        if (a) {
          a.evaluatedSeq = ev.seq;
          a.verdict = ev.data.verdict ?? null;
          a.unmatched = Array.isArray(ev.data.unmatched) ? ev.data.unmatched : [];
        }
        break;
      }
      case 'action.skipped':
        skipped.push({
          runId: ev.runId ?? null,
          turn: ev.data?.turn ?? null,
          callIndex: ev.data?.callIndex ?? null,
          callId: ev.data?.callId ?? null,
          reason: ev.data?.reason ?? null,
          recoveredByRunId: ev.data?.recoveredByRunId ?? null,
        });
        break;
      case 'budget.exhausted':
        budgets.push({ limit: ev.data?.limit, used: ev.data?.used, kind: ev.data?.kind, seq: ev.seq });
        break;
      case 'context.compacted':
        compactions.push({
          seq: ev.seq,
          runId: ev.runId ?? null,
          method: ev.data?.method ?? null,
          failureKind: ev.data?.failureKind ?? null,
          coveredFromSeq: ev.data?.coveredFromSeq ?? null,
          coveredToSeq: ev.data?.coveredToSeq ?? null,
          firstKeptSeq: ev.data?.firstKeptSeq ?? null,
          keepRecentActions: ev.data?.keepRecentActions ?? null,
          tokensBefore: ev.data?.tokensBefore ?? null,
          tokensAfter: ev.data?.tokensAfter ?? null,
          chainDepth: ev.data?.chainDepth ?? null,
        });
        break;
      default:
        break;
    }
  }
  const actionList = [...actions.values()];
  const unknownActions = actionList
    .filter((a) => a.outcome === 'unknown' || a.executedSeq === null)
    .map((a) => ({ ...a, unknownReason: a.executedSeq === null ? 'no-executed' : 'interrupted' }));
  for (const run of runs) {
    const runEvents = events.filter((e) => e.runId === run.runId);
    run.tokens = ledgerUsageTokens(runEvents);
    const failures = runEvents.filter((e) => e.type === 'model.call.failed' && e.data?.purpose !== 'summary');
    const mainFailures = failures.filter((e) => e.data?.phase !== 'wait' && e.data?.notSent !== true);
    const fallbacks = runEvents
      .filter((e) => e.type === 'model.provider.fallback' && e.data?.switched !== false)
      .map((e) => ({ from: e.data?.fromProfile ?? null, to: e.data?.toProfile ?? null, atSeq: e.seq }));
    const last = failures.length ? failures[failures.length - 1] : null;
    let state = 'none';
    if (last) {
      const recoveredAfter = runEvents.some((e) => e.seq > last.seq && e.type === 'model.response');
      const lastKind = last.data?.errorKind;
      if (last.data?.final === true) {
        state = run.status === 'cancelled' || lastKind === 'cancelled' || lastKind === 'human_stop' ? 'cancelled' : 'failed';
      } else if (run.status === 'open') {
        state = 'retrying';
      } else if (recoveredAfter || run.status === 'idle' || run.status === 'budget') {
        state = 'recovered';
      } else if (run.status === 'cancelled') {
        state = 'cancelled';
      } else {
        state = 'failed';
      }
    }
    run.retry = {
      attempts: mainFailures.length,
      retries: failures.filter((e) => e.data?.willRetry === true).length,
      fallbacks,
      lastFailure: last
        ? {
            seq: last.seq,
            attempt: last.data?.attempt ?? null,
            errorKind: last.data?.errorKind ?? null,
            ...(Number.isInteger(last.data?.httpStatus) ? { httpStatus: last.data.httpStatus } : {}),
            retryable: Boolean(last.data?.retryable),
            final: Boolean(last.data?.final),
            willRetry: Boolean(last.data?.willRetry),
            waitMs: last.data?.waitMs ?? 0,
            message: last.data?.message ?? '',
            ...(last.data?.profile ? { profile: last.data.profile } : {}),
          }
        : null,
      state,
    };
  }
  return {
    sessions,
    runs,
    lastRun: runs.length ? runs[runs.length - 1] : null,
    actions: actionList,
    unknownActions,
    hints,
    skippedActions: skipped,
    budgets,
    compactions,
  };
}

function emitStatus(payload, info, st, ws, json) {
  const code = info.errors.length > 0 ? 1 : 0;
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return code;
  }
  const lines = [];
  lines.push(`工作区: ${ws}`);
  if (!info.exists) {
    lines.push('尚无账本：该工作区还没有运行记录。');
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }
  lines.push(`账本: ${info.filePath}`);
  lines.push(`事件数: ${info.events.length}  head.seq=${info.head?.seq ?? '无'}  head.hash=${info.head?.hash ?? '无'}`);
  if (info.errors.length > 0) lines.push(`账本链: 损坏（${firstLine(info.errors[0], 300)}）`);
  else if (info.droppedBytes > 0) lines.push(`账本链: 降级（全链有效，但末尾有 ${info.droppedBytes} 字节未完成残行）`);
  else lines.push('账本链: 正常（全链校验通过）');
  if (info.droppedBytes > 0) {
    lines.push(`注意: 账本末尾有 ${info.droppedBytes} 字节未完成残行（${info.tailReason ?? '未知原因'}）；下次 rsi run 启动时会截掉并追加 ledger.repaired。`);
  }
  lines.push('');
  lines.push('会话:');
  if (st.sessions.length === 0) lines.push('  （无）');
  for (const s of st.sessions) {
    lines.push(`  - ${s.sessionId} | goal: ${firstLine(s.goal, 200)} | 创建于 ${s.createdAt ?? '?'} | channel=${s.channel ?? '?'} | seq=${s.seq}`);
  }
  lines.push('');
  if (st.lastRun) {
    const r = st.lastRun;
    lines.push(`最近 run: ${r.runId} | status=${r.status}${r.status === 'open' ? '（未闭合）' : ''} | session=${r.sessionId} | 模型=${r.model ?? '?'} | seq=${r.startedSeq}..${r.endedSeq ?? '?'}`);
    if (r.goal) lines.push(`  goal: ${firstLine(r.goal, 300)}`);
    if (r.reason) lines.push(`  reason: ${firstLine(r.reason, 300)}`);
    if (r.budget) {
      const infinite = r.budget.mode === 'unlimited';
      lines.push(
        `  budget: mode=${r.budget.mode ?? 'limited'} turns=${infinite ? '∞' : r.budget.maxTurns} actions=${infinite ? '∞' : r.budget.maxActions} ` +
          `wallClockMs=${infinite ? '∞' : r.budget.wallClockMs} maxTokens=${infinite ? '∞' : r.budget.maxTokens ?? '∞'} tokens=${r.tokens ?? 0}`,
      );
      if (r.budget.carried) {
        lines.push(
          `  budget.carried: turns=${r.budget.carried.turns ?? 0} actions=${r.budget.carried.actions ?? 0} wallClockMs=${r.budget.carried.wallClockMs ?? 0} tokens=${r.budget.carried.tokens ?? 0}`,
        );
      }
    }
    if (r.retry && r.retry.state !== 'none') {
      const lf = r.retry.lastFailure;
      lines.push(
        `  retry: state=${r.retry.state} attempts=${r.retry.attempts} retries=${r.retry.retries}` +
          (lf ? ` lastFailure=${lf.errorKind} attempt=${lf.attempt} final=${lf.final}` : ''),
      );
    }
  } else {
    lines.push('最近 run: （无）');
  }
  lines.push('');
  lines.push('最近动作（最多 5 条，旧→新）:');
  const recent = st.actions.slice(-5);
  if (recent.length === 0) lines.push('  （无）');
  for (const a of recent) {
    const outcome = a.executedSeq === null ? 'no-executed' : a.outcome ?? '?';
    lines.push(
      `  - ${a.actionId} | turn=${a.turn ?? '?'} | \`${firstLine(a.command, 120)}\` | outcome=${outcome} exit=${a.exitCode ?? 'null'} | verdict=${a.verdict ?? 'none'}`,
    );
    if (a.unmatched.length > 0) lines.push(`      unmatched: ${firstLine(JSON.stringify(a.unmatched), 200)}`);
  }
  lines.push('');
  if (st.unknownActions.length === 0) lines.push('未知/未闭合动作: 无');
  else {
    lines.push('未知/未闭合动作:');
    for (const a of st.unknownActions) lines.push(`  - ${a.actionId} | \`${firstLine(a.command, 120)}\` | ${a.unknownReason}`);
  }
  if (st.skippedActions.length > 0) {
    lines.push('');
    lines.push('因中断未执行的调用（action.skipped）:');
    for (const s of st.skippedActions) lines.push(`  - run=${s.runId ?? '?'} turn=${s.turn} callIndex=${s.callIndex} callId=${s.callId} reason=${s.reason}`);
  }
  if (st.budgets.length > 0) {
    lines.push('');
    lines.push('预算耗尽记录:');
    for (const b of st.budgets.slice(-5)) lines.push(`  - kind=${b.kind} limit=${b.limit} used=${b.used} seq=${b.seq}`);
  }
  if ((payload.forks ?? []).length > 0) {
    lines.push('');
    lines.push('fork 树:');
    for (const f of payload.forks) {
      const bud = f.budget ? (f.budget.mode === 'unlimited' ? 'unlimited(∞)' : `limited turns<=${f.budget.maxTurns} actions<=${f.budget.maxActions}`) : '-';
      lines.push(
        `  - ${f.forkId} [${f.status}${f.recoverable === true ? '(recoverable)' : f.recoverable === false ? '(non-recoverable)' : ''}] depth=${f.depth ?? '?'} budget=${bud} resumeCount=${f.resumeCount ?? 0}${f.lastResumeReason ? ` lastResume=${f.lastResumeReason}` : ''} mission=${String(f.mission ?? '').slice(0, 60)}`,
      );
    }
  }
  if ((payload.mergeProposals ?? []).some((m) => m.status === 'open')) {
    lines.push('');
    lines.push('待决 merge:');
    for (const m of payload.mergeProposals.filter((x) => x.status === 'open')) lines.push(`  - ${m.mergeId} fork=${m.forkId} target=${JSON.stringify(m.target)}`);
  }
  if (st.compactions.length > 0) {
    const last = st.compactions[st.compactions.length - 1];
    lines.push('');
    lines.push(
      `上下文压缩: 次数=${st.compactions.length} 最后 method=${last.method} seq=${last.coveredFromSeq}..${last.coveredToSeq} ` +
        `tokens=${last.tokensBefore}→${last.tokensAfter} chainDepth=${last.chainDepth}`,
    );
    for (const c of st.compactions.slice(-5)) {
      lines.push(
        `  - seq=${c.seq} method=${c.method} keep=${c.keepRecentActions} covered=${c.coveredFromSeq}..${c.coveredToSeq} ` +
          `firstKeptSeq=${c.firstKeptSeq} tokens=${c.tokensBefore}→${c.tokensAfter}${c.failureKind ? ` failureKind=${c.failureKind}` : ''}`,
      );
    }
  }
  lines.push('');
  lines.push(`人类提示 (human.hint): ${st.hints.length === 0 ? '无' : ''}`);
  for (const h of st.hints.slice(-10)) {
    lines.push(`  - [${h.kind}/${h.persistence ?? '?'}/${h.channel ?? '?'} verified=${h.verified}] ${firstLine(h.text, 200)}`);
  }
  if ((payload.tools ?? []).length > 0 || (payload.intents ?? []).length > 0 || (payload.registry?.revision ?? 0) > 0) {
    lines.push('');
    lines.push(`M1a 工具/注册表: registryRevision=${payload.registry?.revision ?? '无'}`);
    for (const t of payload.tools ?? []) {
      lines.push(`  - ${t.name} active=${t.activeVersion ?? '（无）'} state=${t.activeState ?? '（无）'} previousStable=${t.previousStable ?? '（无）'}`);
    }
    if ((payload.intents ?? []).length > 0) {
      lines.push('intent:');
      for (const i of payload.intents) lines.push(`  - ${i.intentId} state=${i.state} | ${firstLine(i.title, 100)}`);
    }
    if ((payload.changes ?? []).length > 0) {
      lines.push('changes:');
      for (const c of payload.changes) lines.push(`  - ${c.changeId} ${c.tool}@${c.version} state=${c.state} intent=${c.intentId}`);
    }
    if ((payload.verifications ?? []).length > 0) {
      lines.push('verifications:');
      for (const v of payload.verifications) lines.push(`  - ${v.verificationId} mode=${v.mode} verdict=${v.verdict ?? '（无）'}${v.reason ? ` reason=${v.reason}` : ''}`);
    }
    if ((payload.requests?.pending ?? []).length > 0) {
      lines.push(`待消费请求: ${payload.requests.pending.length}`);
      for (const r of payload.requests.pending) lines.push(`  - ${r.file} kind=${r.kind ?? '?'}`);
    }
  }
  if (payload.boot?.lastDigestSeq != null) {
    lines.push('');
    lines.push(
      `boot digest: seq=${payload.boot.lastDigestSeq} bytes=${payload.boot.bytes}/${payload.boot.maxBytes} truncated=${payload.boot.truncated} sha=${String(payload.boot.digestSha256 ?? '').slice(0, 23)}`,
    );
    if (payload.boot.text) lines.push(payload.boot.text);
  }
  if ((payload.human?.pending ?? []).length > 0) {
    lines.push('');
    lines.push('待消费人类命令:');
    for (const h of payload.human.pending) lines.push(`  - ${h.file} kind=${h.kind ?? '?'} supported=${h.supported}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return code;
}

async function cmdStatus(args) {
  const flags = parseArgs(args, { value: ['--workspace', '--config', '--rsi-home', '--session'], bool: ['--json', '--boot'] });
  if (flags.help) {
    process.stdout.write('用法: rsi status [--workspace <dir>] [--config <file>] [--rsi-home <dir>] [--session <id>] [--json] [--boot]\n只读查看工作区账本摘要；不获取写锁、不修复残行、不创建 .rsi；账本链损坏时退出 1。\n');
    return 0;
  }
  if (flags._.length > 0) throw new UsageError(`status 不接受位置参数：${flags._.join(' ')}`);
  const ws = path.resolve(flags.workspace ?? process.cwd());
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  const st = collectStatus(info.events);
  const latestSession = flags.session
    ? st.sessions.find((s) => s.sessionId === flags.session) ?? null
    : st.sessions.length
      ? st.sessions[st.sessions.length - 1]
      : null;
  const m1a = collectM1aStatus(ws, info.events);
  const cfg = m1aConfigForStatus();
  const basePrompt = readBasePromptCli();
  let cfgStatus;
  try {
    cfgStatus = await loadConfig(flags);
  } catch {
    cfgStatus = normalizeConfig({});
  }
  let globalLayerForStatus;
  try {
    globalLayerForStatus = loadGlobalLayer({
      rsiHome: cfgStatus.rsiHome ?? rsiHomeForRead(flags),
      config: cfgStatus,
      readOnly: true,
      readWaitMs: cfgStatus.promotion?.readWaitMs ?? 3000,
    });
  } catch (err) {
    // 全局损坏 → status exit 1（不伪造空层）
    if (err instanceof StartupError) throw err;
    throw err;
  }
  const modeStateFull = resolveModeState(info.events, cfgStatus, { globalLayer: globalLayerForStatus });
  const modeState = {
    activeModes: modeStateFull.activeModes,
    rawModes: modeStateFull.rawModes,
    undefinedModes: modeStateFull.undefinedModes,
    retiredModes: modeStateFull.retiredModes,
    invalidModes: modeStateFull.invalidModes,
    definitions: modeStateFull.definitions,
    vetoed: [...vetoedModeNames(info.events)],
  };
  const activeModes = modeState.activeModes;
  const toolResolveForStatus = resolveToolCandidates({ workspaceEvents: info.events, globalLayer: globalLayerForStatus, activeModes, ws });
  const promosForStatus = projectPromotions(info.events);
  const activeAddenda = resolveActiveAddenda({ events: info.events, ws, activeModes });
  const memLatest = latestMemorySnapshot(info.events);
  const memCfg = cfgStatus.civilization.memory;
  const memScan = scanMemory(ws, memCfg, { withText: false });
  const bootEvs = info.events.filter((e) => e.type === 'boot.digest');
  const lastBoot = bootEvs.length ? bootEvs[bootEvs.length - 1] : null;
  const bootSummary = lastBoot
    ? {
        lastDigestSeq: lastBoot.seq,
        digestSha256: lastBoot.data?.digestSha256 ?? null,
        bytes: lastBoot.data?.bytes ?? null,
        maxBytes: lastBoot.data?.maxBytes ?? null,
        truncated: Boolean(lastBoot.data?.truncated),
        sections: lastBoot.data?.sections ?? [],
        ...(flags.boot
          ? { text: lastBoot.data?.text ?? '', injected: lastBoot.data?.injected ?? {}, systemSha256: lastBoot.data?.systemSha256 ?? null, promptSetSha: lastBoot.data?.promptSetSha ?? null }
          : {}),
      }
    : { lastDigestSeq: null, digestSha256: null, bytes: null, maxBytes: null, truncated: false, sections: [], ...(flags.boot ? { text: '' } : {}) };
  const restoreProjection = resolveRestore({ workspace: ws, sessionId: flags.session ?? null });
  let pluginsProjection;
  try {
    pluginsProjection = projectUiPlugins({ workspace: ws, rsiHome: cfgStatus.rsiHome ?? rsiHomeForRead(flags), installRoot: INSTALL_ROOT, events: info.events });
  } catch {
    pluginsProjection = { ui: { active: null, previousStable: null, builtin: { name: 'tui', version: '1.0.0' }, fallbackChain: [], quarantined: [], registry: { revision: 0, sha256: null } }, list: [] };
  }
  let uiHost = null;
  try {
    const hostStateFile = path.join(dataDir, 'ui', 'host-state.json');
    const hostStat = fs.lstatSync(hostStateFile);
    if (hostStat.isFile() && !hostStat.isSymbolicLink() && hostStat.size <= 8192) {
      const parsed = JSON.parse(fs.readFileSync(hostStateFile, 'utf8'));
      if (parsed && parsed.schema === 'rsi.ui-host/1') uiHost = parsed;
    }
  } catch {
    uiHost = null;
  }
  const runEventSlice = st.lastRun ? info.events.filter((e) => e.runId === st.lastRun.runId) : [];
  const runWallCandidates = runEventSlice.filter((e) => e.type === 'ledger.checkpoint' && Number.isFinite(e.data?.activeWallMs)).map((e) => e.data.activeWallMs);
  const liveRunWall =
    st.lastRun && (st.lastRun.status === 'open' || st.lastRun.status === 'running') && st.lastRun.startedAt && Number.isFinite(Date.parse(st.lastRun.startedAt))
      ? Math.max(0, Date.now() - Date.parse(st.lastRun.startedAt))
      : 0;
  const budgetProjection = st.lastRun?.budget
    ? {
        ...st.lastRun.budget,
        used: {
          turns: runEventSlice.filter((e) => e.type === 'turn.started').length,
          actions: runEventSlice.filter((e) => e.type === 'action.registered').length,
          wallClockMs: Math.max(
            Number.isFinite(st.lastRun.activeWallMs) ? st.lastRun.activeWallMs : runWallCandidates.length ? runWallCandidates[runWallCandidates.length - 1] : 0,
            liveRunWall,
          ),
          tokens: ledgerUsageTokens(runEventSlice),
        },
      }
    : null;
  const forkRecordsForStatus = projectForks(info.events);
  const forksForStatus = forkRecordsForStatus.map((f) => ({
    forkId: f.forkId,
    status: f.state,
    mission: f.mission,
    depth: f.depth,
    baseline: Boolean(f.createdData?.baseline),
    purpose: f.createdData?.purpose ?? null,
    budget: effectiveBudgetForRecord(f) ?? null,
    recoverable: f.recoverable,
    resumeCount: f.resumeCount,
    lastResumeId: f.lastResumeId,
    lastResumeReason: f.lastResumeReason,
    childRunId: f.resumed.at(-1)?.data?.resumedByRunId ?? f.started?.data?.child?.runId ?? null,
    childHead: f.completed?.data?.childHead ?? f.cancelled?.data?.childHead ?? null,
    ...(f.archived ? { archived: true } : {}),
  }));
  const mergeMapForStatus = new Map();
  for (const e of info.events) {
    if (!['merge.proposed', 'merge.adopted', 'merge.rejected'].includes(e.type)) continue;
    const mid = e.data?.mergeId;
    if (typeof mid !== 'string') continue;
    if (!mergeMapForStatus.has(mid)) mergeMapForStatus.set(mid, { mergeId: mid, forkId: e.data?.forkId ?? null, status: 'open', target: null, reason: null });
    const cur = mergeMapForStatus.get(mid);
    if (e.type === 'merge.proposed') cur.target = e.data?.target ?? null;
    else if (e.type === 'merge.adopted') cur.status = 'adopted';
    else {
      cur.status = 'rejected';
      cur.reason = e.data?.reason ?? null;
    }
  }
  const mergeProposalsForStatus = [...mergeMapForStatus.values()];
  const payload = {
    schema: 'rsi.status/1',
    workspace: ws,
    exists: info.exists,
    ledger: {
      file: info.filePath,
      events: info.events.length,
      head: info.head,
      ledgerId: info.ledgerId,
      ledgerPrefix: info.ledgerPrefix,
      workspaceId: info.workspaceId,
      chainOk: info.errors.length === 0 && info.droppedBytes === 0,
      errors: info.errors,
      tailDroppedBytes: info.droppedBytes,
      tailReason: info.tailReason,
    },
    sessions: projectSessions(info.events).sessions.map((s) => ({
      sessionId: s.sessionId,
      goal: s.goal,
      createdAt: s.createdAt,
      createdBy: s.createdBy,
      ...(s.originFork ? { originFork: s.originFork } : {}),
      lastRunId: s.lastRunId,
      lastRunStatus: s.lastRunStatus,
      paused: s.paused,
      closed: s.closed,
      ...(s.closedAt ? { closedAt: s.closedAt } : {}),
    })),
    latestSession,
    runs: st.runs,
    lastRun: st.lastRun,
    retry: st.lastRun?.retry ?? null,
    recentActions: st.actions.slice(-5),
    unknownActions: st.unknownActions,
    skippedActions: st.skippedActions,
    hints: st.hints,
    budgets: st.budgets,
    compactions: st.compactions,
    tools: m1a.tools,
    toolResolve: { tools: toolResolveForStatus.tools, conflicts: toolResolveForStatus.conflicts, unavailable: toolResolveForStatus.unavailable },
    modes: {
      activeModes: modeState.activeModes,
      rawModes: modeState.rawModes,
      undefinedModes: modeState.undefinedModes,
      retiredModes: modeState.retiredModes,
      definitions: modeState.definitions,
      vetoed: modeState.vetoed,
      conflicts: toolResolveForStatus.conflicts,
    },
    promotions: {
      counts: {
        proposed: promosForStatus.filter((p) => p.state === 'proposed').length,
        accepted: promosForStatus.filter((p) => p.state === 'accepted').length,
        failed: promosForStatus.filter((p) => p.state === 'failed').length,
        rejected: promosForStatus.filter((p) => p.state === 'rejected').length,
        adopted: promosForStatus.filter((p) => p.state === 'adopted').length,
      },
      latest: promosForStatus.slice(-10).map((p) => ({ promotionId: p.promotionId, kind: p.kind, state: p.state, globalRef: p.globalRef })),
      pendingReconcile: promosForStatus.filter((p) => p.state === 'proposed' || p.state === 'accepted' || p.state === 'failed').length,
    },
    global: {
      status: globalLayerForStatus.status,
      head: globalLayerForStatus.head,
      headRef: globalLayerForStatus.headRef,
      ...(globalLayerForStatus.pendingTail ? { pendingTail: globalLayerForStatus.pendingTail } : {}),
    },
    requests: {
      pending: listPendingRequests(ws),
      processedCount: countProcessedRequests(ws),
    },
    human: { pending: listPendingHuman(ws), processedCount: countProcessedHuman(ws) },
    uiHost,
    intents: m1a.intents,
    claims: m1a.claims,
    changes: m1a.changes,
    verifications: m1a.verifications,
    experiences: m1a.experiences,
    prompts: {
      active: activeAddenda.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, modes: a.modes })),
      promptSetSha: computePromptSetSha({ events: info.events, ws, activeModes, basePrompt, activeAddenda }),
      basePromptSha: sha256TagOf(basePrompt),
    },
    memory: memLatest
      ? {
          snapshotId: memLatest.data?.snapshotId ?? null,
          files: memLatest.data?.files ?? [],
          totalBytes: memLatest.data?.totalBytes ?? 0,
          skipped: memLatest.data?.skipped ?? [],
        }
      : {
          snapshotId: null,
          files: memScan.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })),
          totalBytes: memScan.totalBytes,
          skipped: memScan.skipped,
        },
    boot: bootSummary,
    oracles: cfg.oracles,
    limits: cfg.limits,
    registry: m1a.registry,
    restore: restoreProjection,
    plugins: { ui: pluginsProjection.ui, list: pluginsProjection.list },
    budget: budgetProjection,
    forks: forksForStatus,
    mergeProposals: mergeProposalsForStatus,
  };
  return emitStatus(payload, info, st, ws, flags.json);
}

async function cmdVerify(args) {
  if (args.includes('--write-manifest')) {
    const flags = parseArgs(args, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--write-manifest', '--full'] });
    if (flags._.length > 0) throw new UsageError('verify --write-manifest 不接受位置参数');
    if (inAction()) throw new UsageError('verify --write-manifest 只能在终端运行（动作内退出 2）');
    const man = buildKernelManifest(INSTALL_ROOT);
    const dest = path.join(INSTALL_ROOT, 'manifest.json');
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(man, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, dest);
    process.stdout.write(`${JSON.stringify({ ok: true, manifestSha: man.manifestSha, files: man.files.length })}\n`);
    return 0;
  }
  if (args[0] === 'plan' || args[0] === 'list' || args[0] === 'show') {
    return await cmdVerifyM1a(args);
  }
  const flags = parseArgs(args, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--full'] });
  if (flags.help) {
    process.stdout.write('用法: rsi verify [--workspace <dir>] [--full]\n     rsi verify --write-manifest    （终端）按仓库当前文件重算 manifest.json\n全链校验账本（hash/prevHash/seq/id/信封契约），失败退出码 1；不修复、不写文件。\n');
    return 0;
  }
  if (flags._.length > 0) throw new UsageError(`verify 不接受位置参数：${flags._.join(' ')}`);
  const ws = path.resolve(flags.workspace ?? process.cwd());
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  if (!info.exists) {
    process.stdout.write(`无账本：${info.filePath}（尚未初始化）\n`);
    return 0;
  }
  if (info.errors.length > 0) {
    process.stderr.write(`校验失败：${info.errors[0]}\n`);
    return 1;
  }
  if (info.events.length === 0) {
    process.stderr.write('校验失败：账本为空或缺少 genesis\n');
    return 1;
  }
  if (info.droppedBytes > 0) {
    process.stderr.write(`校验失败：账本末尾有 ${info.droppedBytes} 字节残行（${info.tailReason ?? '未知原因'}）；运行 rsi run 会在启动时截尾并写入 ledger.repaired\n`);
    return 1;
  }
  process.stdout.write(
    `校验通过：events=${info.events.length} ledgerId=${info.ledgerId} ledgerPrefix=${info.ledgerPrefix} workspaceId=${info.workspaceId} head.seq=${info.head?.seq} head.hash=${info.head?.hash}\n`,
  );
  return 0;
}

async function cmdLedger(args) {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write('用法: rsi ledger head [--workspace <dir>]\n');
    return args.length === 0 ? 2 : 0;
  }
  const sub = args[0];
  if (sub !== 'head') throw new UsageError(`未知 ledger 子命令：${JSON.stringify(sub)}（目前只有 head）`);
  const flags = parseArgs(args.slice(1), { value: ['--workspace', '--config', '--rsi-home'] });
  if (flags.help) {
    process.stdout.write('用法: rsi ledger head [--workspace <dir>]\n');
    return 0;
  }
  if (flags._.length > 0) throw new UsageError(`ledger head 不接受位置参数：${flags._.join(' ')}`);
  const ws = path.resolve(flags.workspace ?? process.cwd());
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  if (!info.exists || !info.head) {
    process.stderr.write(`没有账本头：${info.filePath}\n`);
    return 1;
  }
  if (info.errors.length > 0) {
    process.stderr.write(`账本损坏：${info.errors[0]}\n`);
    return 1;
  }
  process.stdout.write(
    `${JSON.stringify({ workspace: ws, file: info.filePath, ledgerId: info.ledgerId, ledgerPrefix: info.ledgerPrefix, workspaceId: info.workspaceId, events: info.events.length, head: info.head, tailDroppedBytes: info.droppedBytes }, null, 2)}\n`,
  );
  return 0;
}

// ---------------------------------------------------------------------------
// M1a 子命令与只读视图
// ---------------------------------------------------------------------------

function inAction() {
  return typeof process.env.RSI_ACTION_ID === 'string' && process.env.RSI_ACTION_ID.length > 0;
}

function cliWorkspace(flags) {
  return path.resolve(flags.workspace ?? process.env.RSI_WORKSPACE ?? process.cwd());
}

function requestOrigin() {
  const o = {};
  if (process.env.RSI_SESSION_ID) o.sessionId = process.env.RSI_SESSION_ID;
  if (process.env.RSI_RUN_ID) o.runId = process.env.RSI_RUN_ID;
  if (process.env.RSI_ACTION_ID) o.actionId = process.env.RSI_ACTION_ID;
  o.agentId = process.env.RSI_AGENT_ID || 'main';
  return o;
}

function readInfoStrict(ws) {
  const info = inspectLedger({ dir: path.join(ws, '.rsi') });
  if (info.errors.length > 0) throw new Error(`账本损坏：${info.errors[0]}`);
  if (info.droppedBytes > 0) throw new Error(`账本链不完整：末尾存在 ${info.droppedBytes} 字节未修复残行（请先运行 rsi run 修复）`);
  return info;
}

function submitAgentRequest(ws, kind, payload, { json = false } = {}) {
  const requestId = submitRequest(ws, { kind, payload, origin: requestOrigin() });
  if (json) process.stdout.write(`${JSON.stringify({ requestId, kind })}\n`);
  else process.stdout.write(`${requestId}\n`);
  return 0;
}

function submitHuman(ws, kind, payload, { json = false } = {}) {
  if (inAction()) throw new UsageError('人类命令不能在动作内提交（RSI_ACTION_ID 非空）');
  // M3：任何 .rsi/human/*.json 一律 file/false；cli/true 只留给未来持锁控制事务直接写事件的路径。
  const commandId = submitHumanCommand(ws, { kind, payload, ...humanProvenance() });
  if (json) process.stdout.write(`${JSON.stringify({ commandId, kind })}\n`);
  else process.stdout.write(`${commandId}\n`);
  return 0;
}

function manifestOf(ws, name, version) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'tools', name, 'versions', version, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

function collectM1aStatus(ws, events) {
  const toolsProj = projectTools(events);
  const tools = Object.entries(toolsProj).map(([name, t]) => ({
    name,
    activeVersion: t.activeVersion,
    activeState: t.activeState,
    previousStable: t.previousStable,
    bindings: Object.entries(t.bindings ?? {}).map(([binding, b]) => ({
      modeBinding: binding,
      modes: Array.isArray(b.modes) ? b.modes : [],
      activeVersion: b.activeVersion ?? null,
      activeState: b.activeVersion ? t.versions[b.activeVersion]?.phase ?? null : null,
      previousStable: b.previousStable ?? null,
    })),
    versions: t.versionOrder.map((ver) => {
      const v = t.versions[ver];
      const m = manifestOf(ws, name, ver);
      return {
        version: ver,
        phase: v.phase,
        active: v.active,
        previousStable: v.previousStable,
        rejected: v.rejected,
        health: v.quarantined ? 'quarantined' : v.health ?? 'ok',
        candidateChangeId: v.candidateChangeId ?? null,
        manifestSha256: v.manifestSha256 ?? null,
        description: m?.description ?? null,
        quarantined: Boolean(v.quarantined),
        ...(v.quarantineReason ? { quarantineReason: v.quarantineReason } : {}),
        ...(v.quarantinePhase ? { quarantinePhase: v.quarantinePhase } : {}),
        ...(v.quarantineId ? { quarantineId: v.quarantineId } : {}),
        ...(v.quarantineFailedEventId ? { quarantineFailedEventId: v.quarantineFailedEventId, failedEventId: v.quarantineFailedEventId } : {}),
      };
    }),
  }));
  const intents = projectIntents(events).map((i) => ({
    intentId: i.intentId,
    title: i.title,
    state: i.state,
    trigger: i.trigger,
    candidatesUsed: i.candidatesUsed,
    verificationsUsed: i.verificationsUsed,
  }));
  const claims = projectClaims(events, { ws }).map((c) => ({
    claimId: c.claimId,
    text: c.text,
    state: c.state,
    evidenceIds: c.evidenceIds,
  }));
  const changes = projectChanges(events).map((c) => ({
    changeId: c.changeId,
    intentId: c.intentId,
    verificationId: c.verificationId,
    tool: c.tool,
    version: c.version,
    state: c.state,
  }));
  const verifications = projectVerifications(events).map((v) => ({
    verificationId: v.verificationId,
    changeId: v.changeId,
    mode: v.mode,
    ...(v.verdict ? { verdict: v.verdict } : {}),
    ...(v.reason ? { reason: v.reason } : {}),
  }));
  const expState = projectExperienceState(events, { ws });
  const experiences = expState.experiences.map((e) => ({
    experienceId: e.experienceId,
    title: e.title,
    kind: e.kind,
    evidenceIds: e.evidenceIds,
    valid: e.evidenceValid,
    state: e.state,
    inject: e.inject,
    modes: e.modes,
    evidenceValid: e.evidenceValid,
    conflict: e.conflict,
    layer: e.layer,
  }));
  const swaps = events.filter((e) => e.type === 'tool.registry.swapped');
  const lastSwap = swaps.length ? swaps[swaps.length - 1] : null;
  const qev = quarantineFromEvents(events);
  const quarantined = {};
  for (const [name, vers] of Object.entries(qev)) {
    quarantined[name] = Object.entries(vers)
      .map(([version, info]) => ({
        version,
        reason: info.reason ?? null,
        phase: info.phase ?? null,
        quarantineId: info.quarantineId ?? null,
        failedEventId: info.failedEventId ?? null,
      }))
      .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
  }
  const registry = {
    revision: lastSwap?.data?.registryRevision ?? 0,
    sha256: lastSwap?.data?.registrySha256 ?? null,
    rebuiltFromSeq: lastSwap?.data?.rebuiltFromSeq ?? null,
    lastKnownGood: lastSwap?.data?.lastKnownGood ?? {},
    entries: lastSwap?.data?.entries ?? {},
    quarantined,
  };
  return { tools, intents, claims, changes, verifications, experiences, registry };
}

function m1aConfigForStatus() {
  try {
    const { config } = loadM1aConfig({ env: process.env, installRoot: INSTALL_ROOT });
    const { oracles, ...limits } = config.eval;
    return { oracles: { configured: oracles.map((o) => ({ suiteId: o.suiteId })) }, limits };
  } catch (err) {
    const { oracles: _o, ...limits } = normalizeM1aConfig({}).eval;
    void _o;
    return { oracles: { configured: [], error: err.message }, limits };
  }
}

function cmdTool(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(
      '用法: rsi tool publish <name> <version> | list [--json] | show <name> [--version <v>] [--json] | rollback <name> [--to <ver>] [--reason <t>] | retire <name> [--version <v>] [--reason <t>]\n',
    );
    return args.length ? 0 : 2;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'publish') {
    const flags = parseArgs(rest, { value: ['--workspace'] });
    if (flags.help) {
      process.stdout.write('用法: rsi tool publish <name> <version>\n扫描 .rsi/staging/tools/<name>/<version>/ 并提交发布请求（不等 ack）。\n');
      return 0;
    }
    if (flags._.length !== 2) throw new UsageError('tool publish 需要 <name> <version>');
    return submitAgentRequest(cliWorkspace(flags), 'tool.publish', { name: flags._[0], version: flags._[1] });
  }
  if (sub === 'list') {
    const flags = parseArgs(rest, { value: ['--workspace'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi tool list [--workspace <dir>] [--json]\n只读列出版本/active/previousStable/quarantine 状态。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('tool list 不接受位置参数');
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    const st = collectM1aStatus(ws, info.events);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ workspace: ws, tools: st.tools, registry: st.registry }, null, 2)}\n`);
      return 0;
    }
    if (st.tools.length === 0) {
      process.stdout.write('（无已发布工具）\n');
      return 0;
    }
    for (const t of st.tools) {
      process.stdout.write(`${t.name}: active=${t.activeVersion ?? '（无）'} state=${t.activeState ?? '（无）'} previousStable=${t.previousStable ?? '（无）'}\n`);
      for (const b of t.bindings ?? []) {
        process.stdout.write(`  binding=${b.modeBinding || '（共性）'} active=${b.activeVersion ?? '（无）'} state=${b.activeState ?? '（无）'} previousStable=${b.previousStable ?? '（无）'}\n`);
      }
      for (const v of t.versions) {
        const marks = [v.phase, v.active ? 'active' : null, v.previousStable ? 'previousStable' : null, v.rejected ? 'rejected' : null, v.health !== 'ok' ? `health=${v.health}` : null]
          .filter(Boolean)
          .join(' ');
        process.stdout.write(`  - ${v.version} ${marks}${v.quarantined && v.quarantineReason ? ` reason=${v.quarantineReason}` : ''}\n`);
      }
    }
    return 0;
  }
  if (sub === 'show') {
    const flags = parseArgs(rest, { value: ['--workspace', '--version'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi tool show <name> [--version <v>] [--json]\n显示 description/args/exitCodes、版本状态、previousStable、health/quarantine。\n');
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError('tool show 需要 <name>');
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    const st = collectM1aStatus(ws, info.events);
    const name = flags._[0];
    const t = st.tools.find((x) => x.name === name);
    if (!t) {
      process.stderr.write(`找不到工具：${name}\n`);
      return 1;
    }
    const version = flags.version ?? t.activeVersion ?? (t.versions.length ? t.versions[t.versions.length - 1].version : null);
    const v = t.versions.find((x) => x.version === version);
    if (!v) {
      process.stderr.write(`找不到版本：${name}@${version}\n`);
      return 1;
    }
    const man = manifestOf(ws, name, version);
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            name,
            activeVersion: t.activeVersion,
            activeState: t.activeState,
            previousStable: t.previousStable,
            bindings: t.bindings,
            version: v,
            versions: t.versions,
            manifest: man
              ? {
                  description: man.description,
                  runtime: man.runtime,
                  entry: man.entry,
                  args: man.args,
                  exitCodes: man.exitCodes,
                  timeoutMs: man.timeoutMs,
                  requires: man.requires,
                }
              : null,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    const lines = [];
    lines.push(`工具 ${name}: active=${t.activeVersion ?? '（无）'} state=${t.activeState ?? '（无）'} previousStable=${t.previousStable ?? '（无）'}`);
    lines.push(`版本 ${version}: phase=${v.phase} active=${v.active} previousStable=${v.previousStable} rejected=${v.rejected} health=${v.health}`);
    if (v.quarantined) lines.push(`quarantined: true reason=${v.quarantineReason ?? '?'} phase=${v.quarantinePhase ?? '?'} failedEventId=${v.quarantineFailedEventId ?? '?'} quarantineId=${v.quarantineId ?? '?'}`);
    if (man) {
      lines.push(`description: ${String(man.description ?? '').replace(/\s+/g, ' ').slice(0, 300)}`);
      if (man.args?.usage) lines.push(`usage: ${man.args.usage}`);
      lines.push(`runtime=${man.runtime} entry=${man.entry} timeoutMs=${man.timeoutMs}`);
      lines.push(`exitCodes: ${JSON.stringify(man.exitCodes ?? {})}`);
      if (man.args?.options?.length) {
        for (const o of man.args.options) lines.push(`  option ${o.name} (${o.type}${o.required ? ', required' : ''}): ${o.description}`);
      }
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }
  if (sub === 'rollback' || sub === 'retire') {
    const flags = parseArgs(rest, { value: ['--workspace', '--to', '--version', '--reason', '--mode-set'] });
    if (flags.help) {
      process.stdout.write(`用法: rsi tool ${sub} <name> ...\n动作内提交请求；终端调用写人类命令（.rsi/human/）。\n`);
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError(`tool ${sub} 需要 <name>`);
    const ws = cliWorkspace(flags);
    if (sub === 'rollback') {
      const payload = { name: flags._[0] };
      if (flags.to !== undefined) payload.toVersion = flags.to;
      if (flags.modeSet !== undefined) payload.modeSet = flags.modeSet;
      if (flags.reason !== undefined) payload.reason = flags.reason;
      if (!inAction()) {
        const info = inspectLedger({ dir: path.join(ws, '.rsi') });
        const tproj = projectTools(info.events)[flags._[0]];
        const activeCount = Object.values(tproj?.bindings ?? {}).filter((b) => b && b.activeVersion).length;
        if (activeCount > 1 && flags.to === undefined && flags.modeSet === undefined) {
          throw new UsageError('tool rollback 存在多个 active 绑定：需要 --to 或 --mode-set 消歧');
        }
      }
      if (inAction()) return submitAgentRequest(ws, 'tool.rollback', payload);
      return submitHuman(ws, 'tool.rollback', payload);
    }
    const payload = { name: flags._[0] };
    if (flags.version !== undefined) payload.version = flags.version;
    if (flags.modeSet !== undefined) payload.modeSet = flags.modeSet;
    if (flags.reason !== undefined) payload.reason = flags.reason;
    if (inAction()) return submitAgentRequest(ws, 'tool.retire', payload);
    return submitHuman(ws, 'tool.retire', payload);
  }
  throw new UsageError(`未知 tool 子命令：${JSON.stringify(sub)}`);
}

function cmdIntent(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(
      '用法: rsi intent create --title <t> --trigger <expectation_violated|repeated_error|human_hint|human_veto> --ref <id>... [--statement <s>] | list [--json] | show <intentId> [--json]\n',
    );
    return args.length ? 0 : 2;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'create') {
    const flags = parseArgs(rest, { value: ['--workspace', '--title', '--trigger', '--statement'], multi: ['--ref'] });
    if (flags.help) {
      process.stdout.write('用法: rsi intent create --title <t> --trigger <type> --ref <id>... [--statement <s>]\n触发源必须由账本内已有事件满足；只写请求。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('intent create 不接受位置参数');
    if (typeof flags.title !== 'string' || flags.title === '') throw new UsageError('intent create 需要 --title');
    if (!['expectation_violated', 'repeated_error', 'human_hint', 'human_veto'].includes(flags.trigger)) {
      throw new UsageError('intent create 需要 --trigger expectation_violated|repeated_error|human_hint|human_veto');
    }
    const refs = flags.ref ?? [];
    if (refs.length === 0) throw new UsageError('intent create 至少需要一个 --ref');
    const payload = { title: flags.title, trigger: { type: flags.trigger, refs } };
    if (flags.statement !== undefined) payload.statement = flags.statement;
    return submitAgentRequest(cliWorkspace(flags), 'intent.submit', payload);
  }
  const flags = parseArgs(rest, { value: ['--workspace'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write(`用法: rsi intent ${sub} ...\n只读查看 intent。\n`);
    return 0;
  }
  const ws = cliWorkspace(flags);
  const info = readInfoStrict(ws);
  const intents = projectIntents(info.events);
  if (sub === 'list') {
    if (flags._.length > 0) throw new UsageError('intent list 不接受位置参数');
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ intents }, null, 2)}\n`);
      return 0;
    }
    if (intents.length === 0) process.stdout.write('（无 intent）\n');
    for (const i of intents) process.stdout.write(`${i.intentId} state=${i.state} candidates=${i.candidatesUsed} plans=${i.verificationsUsed} | ${firstLine(i.title, 120)}\n`);
    return 0;
  }
  if (sub === 'show') {
    if (flags._.length !== 1) throw new UsageError('intent show 需要 <intentId>');
    const it = intents.find((i) => i.intentId === flags._[0]);
    if (!it) {
      process.stderr.write(`找不到 intent：${flags._[0]}\n`);
      return 1;
    }
    if (flags.json) process.stdout.write(`${JSON.stringify(it, null, 2)}\n`);
    else process.stdout.write(`${it.intentId} state=${it.state} title=${firstLine(it.title, 200)} trigger=${JSON.stringify(it.trigger)} candidates=${it.candidatesUsed} plans=${it.verificationsUsed}\n`);
    return 0;
  }
  throw new UsageError(`未知 intent 子命令：${JSON.stringify(sub)}`);
}

function cmdClaim(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(
      '用法: rsi claim add --text <t> [--evidence <evidenceId>]... [--action <actionId>]... [--intent <id>] [--confidence <0..1>] | list [--json] | show <claimId> [--json]\n',
    );
    return args.length ? 0 : 2;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'add') {
    const flags = parseArgs(rest, { value: ['--workspace', '--text', '--intent', '--confidence'], multi: ['--evidence', '--action'] });
    if (flags.help) {
      process.stdout.write('用法: rsi claim add --text <t> [--evidence <id>]... [--action <id>]... [--intent <id>] [--confidence <0..1>]\n证据/动作引用必须有效；只写请求。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('claim add 不接受位置参数');
    if (typeof flags.text !== 'string' || flags.text === '') throw new UsageError('claim add 需要 --text');
    const payload = { text: flags.text, cites: { actions: flags.action ?? [], evidence: flags.evidence ?? [] } };
    if (flags.intent !== undefined) payload.intentId = flags.intent;
    if (flags.confidence !== undefined) {
      const c = Number(flags.confidence);
      if (!Number.isFinite(c) || c < 0 || c > 1) throw new UsageError('--confidence 必须是 0..1 的数');
      payload.confidence = c;
    }
    return submitAgentRequest(cliWorkspace(flags), 'claim.record', payload);
  }
  const flags = parseArgs(rest, { value: ['--workspace'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write(`用法: rsi claim ${sub} ...\n只读查看 claim。\n`);
    return 0;
  }
  const ws = cliWorkspace(flags);
  const info = readInfoStrict(ws);
  const claims = projectClaims(info.events, { ws });
  if (sub === 'list') {
    if (flags._.length > 0) throw new UsageError('claim list 不接受位置参数');
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ claims }, null, 2)}\n`);
      return 0;
    }
    if (claims.length === 0) process.stdout.write('（无 claim）\n');
    for (const c of claims) process.stdout.write(`${c.claimId} state=${c.state} evidence=${c.evidenceIds.join(',') || '（无）'} | ${firstLine(c.text, 160)}\n`);
    return 0;
  }
  if (sub === 'show') {
    if (flags._.length !== 1) throw new UsageError('claim show 需要 <claimId>');
    const c = claims.find((x) => x.claimId === flags._[0]);
    if (!c) {
      process.stderr.write(`找不到 claim：${flags._[0]}\n`);
      return 1;
    }
    if (flags.json) process.stdout.write(`${JSON.stringify(c, null, 2)}\n`);
    else process.stdout.write(`${c.claimId} state=${c.state} evidence=${c.evidenceIds.join(',') || '（无）'} | ${firstLine(c.text, 300)}\n`);
    return 0;
  }
  throw new UsageError(`未知 claim 子命令：${JSON.stringify(sub)}`);
}

function rsiHomeForRead(flags) {
  return flags.rsiHome ?? process.env.RSI_HOME ?? path.join(os.homedir(), '.rsi');
}

function loadGlobalForRead(flags) {
  return loadGlobalLayer({ rsiHome: rsiHomeForRead(flags), config: {}, readOnly: true });
}

function cmdExperience(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(
      '用法: rsi experience record|submit --title <t> --text <t> --kind <recipe|pitfall> --evidence <evidenceId>... [--tag <t>]... [--tool <n>] [--tool-version <v>] [--change <id>] [--intent <id>] [--verification <id>]... [--mode <m>]... [--supersedes <expId>]... [--inject normal|index-only]\n' +
        '     rsi experience list [--state active|superseded|retired|stale|all] [--mode <m>]... [--layer workspace|global|all] [--json]\n' +
        '     rsi experience show <experienceId> [--json]\n' +
        '     rsi experience retire <experienceId> --reason <wrong|superseded|regression|stale> [--superseded-by <expId>] [--json]\n',
    );
    return args.length ? 0 : 2;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'submit' || sub === 'record') {
    const flags = parseArgs(rest, {
      value: ['--workspace', '--title', '--text', '--kind', '--tool', '--tool-version', '--change', '--intent', '--inject', '--config', '--rsi-home'],
      multi: ['--evidence', '--claim', '--verification', '--tag', '--mode', '--supersedes'],
      bool: ['--json'],
    });
    if (flags.help) {
      process.stdout.write('用法: rsi experience record --title <t> --text <t> --kind <recipe|pitfall> --evidence <evidenceId>... [其它引用]\n至少需要一条有效证据；动作内写请求，终端写人类命令。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError(`experience ${sub} 不接受位置参数`);
    if (typeof flags.title !== 'string' || flags.title === '') throw new UsageError(`experience ${sub} 需要 --title`);
    if (typeof flags.text !== 'string' || flags.text === '') throw new UsageError(`experience ${sub} 需要 --text`);
    if (!['recipe', 'pitfall'].includes(flags.kind)) throw new UsageError(`experience ${sub} 需要 --kind recipe|pitfall`);
    const evidenceIds = flags.evidence ?? [];
    if (evidenceIds.length === 0) throw new UsageError(`experience ${sub} 至少需要一个 --evidence`);
    if (flags.inject !== undefined && !['normal', 'index-only'].includes(flags.inject)) throw new UsageError('--inject 必须是 normal|index-only');
    const payload = { title: flags.title, text: flags.text, kind: flags.kind, evidenceIds };
    if (flags.tag) payload.tags = flags.tag;
    if (flags.claim) payload.claimIds = flags.claim;
    if (flags.change !== undefined) payload.changeId = flags.change;
    if (flags.intent !== undefined) payload.intentId = flags.intent;
    if (flags.verification) payload.verificationIds = flags.verification;
    if (flags.mode) payload.modes = flags.mode;
    if (flags.supersedes) payload.supersedes = flags.supersedes;
    if (flags.inject !== undefined) payload.inject = flags.inject;
    if (flags.tool !== undefined) payload.tool = flags.tool;
    if (flags.toolVersion !== undefined) payload.toolVersion = flags.toolVersion;
    const ws = cliWorkspace(flags);
    // 兼容 M1a：submit 别名保持“只写请求”的旧行为；record 走 M1b 动作内请求 / 终端人类命令。
    if (sub === 'submit' || inAction()) return submitAgentRequest(ws, 'experience.submit', payload, { json: Boolean(flags.json) });
    return submitHuman(ws, 'experience.record', payload, { json: Boolean(flags.json) });
  }
  if (sub === 'list') {
    const flags = parseArgs(rest, {
      value: ['--workspace', '--state', '--layer', '--config', '--rsi-home'],
      multi: ['--mode'],
      bool: ['--json'],
    });
    if (flags.help) {
      process.stdout.write('用法: rsi experience list [--state <state|all>] [--mode <m>]... [--layer workspace|global|all] [--json]\n只读查看经验投影（含 stale/retired/superseded/conflict）。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('experience list 不接受位置参数');
    const state = flags.state ?? 'all';
    if (!['active', 'superseded', 'retired', 'stale', 'all'].includes(state)) throw new UsageError('--state 不支持');
    const layer = flags.layer ?? 'all';
    if (!['workspace', 'global', 'all'].includes(layer)) throw new UsageError('--layer 不支持');
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    const globalLayer = layer === 'workspace' ? null : loadGlobalForRead(flags);
    const all = projectExperienceState(info.events, { ws, globalLayer }).experiences;
    const modes = flags.mode ?? [];
    const exps = all.filter((e) => {
      if (state !== 'all' && e.state !== state) return false;
      if (layer !== 'all' && e.layer !== layer) return false;
      if (modes.length > 0 && e.modes.length > 0 && !e.modes.some((m) => modes.includes(m))) return false;
      return true;
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ experiences: exps }, null, 2)}\n`);
      return 0;
    }
    if (exps.length === 0) process.stdout.write('（无 experience）\n');
    for (const e of exps) {
      process.stdout.write(
        `${e.experienceId} state=${e.state}${e.conflict ? ' conflict' : ''} kind=${e.kind} layer=${e.layer} inject=${e.inject} valid=${e.evidenceValid} modes=${e.modes.join(',') || '（无）'} | ${firstLine(e.title, 140)}\n`,
      );
    }
    return 0;
  }
  if (sub === 'show') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi experience show <experienceId> [--json]\n显示全文、证据状态、refs、取代链与状态。\n');
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError('experience show 需要 <experienceId>');
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    let globalLayer = null;
    try {
      globalLayer = loadGlobalForRead(flags);
    } catch (err) {
      if (err?.name === 'StartupError') {
        process.stderr.write(`全局层损坏：${err.message}（${err.code ?? ''}）\n`);
        return 1;
      }
      throw err;
    }
    const state = projectExperienceState(info.events, { ws, globalLayer, ledgerId: info.ledgerId ?? null });
    const e = state.experiences.find((x) => x.experienceId === flags._[0]);
    if (!e) {
      process.stderr.write(`找不到 experience：${flags._[0]}\n`);
      return 1;
    }
    const evidence = [];
    for (const ref of e.evidenceIds) {
      const c = checkEvidenceRefLike({ events: info.events, ws, ref, ledgerId: info.ledgerId ?? null });
      const item = typeof ref === 'string' ? { id: ref } : { Ref: ref };
      item.ok = c.ok;
      item.valid = c.ok;
      item.external = Boolean(c.external);
      item.verified = Boolean(c.verified);
      if (c.external && !c.verified) item.unverified = true;
      if (!c.ok) {
        item.invalid = true;
        item.reason = c.reason ?? 'invalid';
        if (Array.isArray(c.errors)) item.errors = c.errors;
      } else {
        item.sha256 = c.sha256 ?? null;
        item.bytes = c.bytes ?? null;
        if (typeof ref === 'string') {
          const ev = info.events.find((x) => x.type === 'evidence.recorded' && x.data?.evidenceId === ref);
          const hex = String(ev?.data?.sha256 ?? '').replace(/^sha256:/, '');
          item.blob = hex ? `.rsi/blobs/${hex.slice(0, 2)}/${hex}.bin` : null;
        }
      }
      if (c.reason) item.reason = c.reason;
      evidence.push(item);
    }
    const out = { ...e, evidence, supersedeChain: { supersedes: e.supersedes, supersededBy: e.supersededBy } };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    const lines = [];
    lines.push(`${e.experienceId} state=${e.state}${e.stateReason ? ` reason=${e.stateReason}` : ''}${e.conflict ? ' conflict' : ''}`);
    lines.push(`title: ${e.title}`);
    lines.push(`kind=${e.kind} layer=${e.layer} inject=${e.inject} modes=${e.modes.join(',') || '（无）'} tags=${e.tags.join(',') || '（无）'}`);
    lines.push(`createdAt=${e.createdAt ?? '（无）'} contentSha256=${e.contentSha256}`);
    lines.push('text:');
    lines.push(e.text);
    lines.push('evidence:');
    if (evidence.length === 0) lines.push('  （无）');
    for (const ev of evidence) {
      if (ev.Ref) {
        lines.push(`  - Ref=${JSON.stringify(ev.Ref)} ok=${ev.ok} external=${ev.external} unverified=${Boolean(ev.unverified)}${ev.reason ? ` reason=${ev.reason}` : ''}`);
      } else {
        lines.push(`  - ${ev.id} ok=${ev.ok} verified=${ev.verified} sha256=${ev.sha256} bytes=${ev.bytes} blob=${ev.blob}${ev.reason ? ` reason=${ev.reason}` : ''}`);
      }
    }
    lines.push(`refs: ${JSON.stringify(e.refs)}`);
    lines.push(`supersedes: ${e.supersedes.join(',') || '（无）'}`);
    lines.push(`supersededBy: ${e.supersededBy ?? '（无）'}`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }
  if (sub === 'retire') {
    const flags = parseArgs(rest, { value: ['--workspace', '--reason', '--superseded-by', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi experience retire <experienceId> --reason <wrong|superseded|regression|stale> [--superseded-by <expId>]\n动作内写请求；终端写人类命令。\n');
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError('experience retire 需要 <experienceId>');
    if (!['wrong', 'superseded', 'regression', 'stale'].includes(flags.reason)) throw new UsageError('experience retire 需要 --reason wrong|superseded|regression|stale');
    const payload = { experienceId: flags._[0], reason: flags.reason };
    if (flags.supersededBy !== undefined) payload.supersededBy = flags.supersededBy;
    const ws = cliWorkspace(flags);
    if (inAction()) return submitAgentRequest(ws, 'experience.retire', payload, { json: Boolean(flags.json) });
    return submitHuman(ws, 'experience.retire', payload, { json: Boolean(flags.json) });
  }
  throw new UsageError(`未知 experience 子命令：${JSON.stringify(sub)}`);
}

function cmdVerifyM1a(args) {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'plan') {
    const flags = parseArgs(rest, { value: ['--workspace', '--intent', '--tool', '--prompt', '--plugin', '--mode', '--suite', '--oracle-config'] });
    if (flags.help) {
      process.stdout.write('用法: rsi verify plan --intent <id> (--tool <name>|--prompt <section>|--plugin <name>) --mode <oracle|trial> [--suite <suiteId>] [--oracle-config <file>]\n预登记验证计划（suite 哈希/基线/判据/上限由内核冻结）；只写请求。\n--oracle-config 可携带工作区内的 oracle 定义（完整 m1a 配置/oracles 数组/单条 oracle），由内核校验并冻结哈希；人工配置同名优先。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('verify plan 不接受位置参数');
    if (typeof flags.intent !== 'string' || flags.intent === '') throw new UsageError('verify plan 需要 --intent');
    const targetCount = [flags.tool, flags.prompt, flags.plugin].filter((x) => x !== undefined).length;
    if (targetCount !== 1) throw new UsageError('verify plan 需要且只能指定 --tool、--prompt 或 --plugin 之一');
    if (flags.tool !== undefined && flags.tool === '') throw new UsageError('verify plan 需要 --tool');
    if (flags.prompt !== undefined && !isValidPatchSectionName(flags.prompt)) throw new UsageError(`--prompt 不是合法 section：${flags.prompt}`);
    if (flags.plugin !== undefined && !/^[a-z][a-z0-9-]*$/.test(flags.plugin)) throw new UsageError(`--plugin 不是合法 UI 插件名：${flags.plugin}`);
    if (!['oracle', 'trial'].includes(flags.mode)) throw new UsageError('verify plan 需要 --mode oracle|trial（M1a 不实现 shadow）');
    if (flags.oracleConfig !== undefined && flags.mode !== 'oracle') throw new UsageError('--oracle-config 仅可用于 --mode oracle');
    if (flags.oracleConfig !== undefined && (typeof flags.oracleConfig !== 'string' || flags.oracleConfig.trim() === '')) throw new UsageError('--oracle-config 需要文件路径');
    const payload =
      flags.prompt !== undefined
        ? { intentId: flags.intent, prompt: flags.prompt, mode: flags.mode }
        : flags.plugin !== undefined
          ? { intentId: flags.intent, plugin: flags.plugin, mode: flags.mode }
          : { intentId: flags.intent, tool: flags.tool, mode: flags.mode };
    if (flags.oracleConfig !== undefined) {
      let oracles;
      try {
        oracles = readOracleRequestConfigFile(path.resolve(process.cwd(), flags.oracleConfig));
      } catch (err) {
        throw new UsageError(err.message);
      }
      let chosen;
      if (flags.suite !== undefined) {
        chosen = oracles.find((o) => o.suiteId === flags.suite);
        if (!chosen) throw new UsageError(`--oracle-config 中找不到 suiteId=${flags.suite}`);
      } else if (oracles.length === 1) {
        chosen = oracles[0];
      } else if (oracles.length === 0) {
        throw new UsageError('--oracle-config 中没有任何 oracle 套件');
      } else {
        throw new UsageError('--oracle-config 含多个套件，需要 --suite <suiteId> 选择');
      }
      const targetKind = flags.prompt !== undefined ? 'prompt' : flags.plugin !== undefined ? 'ui' : 'tool';
      if ((chosen.kind ?? 'tool') !== targetKind) {
        throw new UsageError(`oracle 套件 ${chosen.suiteId} 的 kind=${chosen.kind ?? 'tool'} 与目标（${targetKind}）不匹配`);
      }
      payload.suiteId = chosen.suiteId;
      payload.oracle = chosen;
    } else if (flags.suite !== undefined) {
      payload.suiteId = flags.suite;
    }
    return submitAgentRequest(cliWorkspace(flags), 'verification.plan', payload);
  }
  const flags = parseArgs(rest, { value: ['--workspace'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write(`用法: rsi verify ${sub} ...\n只读查看验证 plan/run/verdict 聚合。\n`);
    return 0;
  }
  const ws = cliWorkspace(flags);
  const info = readInfoStrict(ws);
  const verses = projectVerifications(info.events);
  if (sub === 'list') {
    if (flags._.length > 0) throw new UsageError('verify list 不接受位置参数');
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ verifications: verses }, null, 2)}\n`);
      return 0;
    }
    if (verses.length === 0) process.stdout.write('（无 verification）\n');
    for (const v of verses) process.stdout.write(`${v.verificationId} change=${v.changeId} mode=${v.mode} verdict=${v.verdict ?? '（无）'}${v.reason ? ` reason=${v.reason}` : ''} suite=${v.suiteId ?? '（无）'}\n`);
    return 0;
  }
  if (sub === 'show') {
    if (flags._.length !== 1) throw new UsageError('verify show 需要 <verificationId>');
    const v = verses.find((x) => x.verificationId === flags._[0]);
    if (!v) {
      process.stderr.write(`找不到 verification：${flags._[0]}\n`);
      return 1;
    }
    if (flags.json) process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
    else process.stdout.write(`${v.verificationId} change=${v.changeId} mode=${v.mode} verdict=${v.verdict ?? '（无）'}${v.reason ? ` reason=${v.reason}` : ''} suite=${v.suiteId ?? '（无）'}\n`);
    return 0;
  }
  throw new UsageError(`未知 verify 子命令：${JSON.stringify(sub)}`);
}

function auditSummary(e) {
  const d = e.data ?? {};
  switch (e.type) {
    case 'action.registered':
      return `bash: ${firstLine(d.args?.command ?? '', 100)}`;
    case 'action.executed':
      return `outcome=${d.outcome} exitCode=${d.exitCode}`;
    case 'expectation.evaluated':
      return `verdict=${d.verdict}${d.reason ? ` reason=${firstLine(d.reason, 120)}` : ''}`;
    case 'intent.created':
      return `${d.intentId} title=${firstLine(d.title, 100)} trigger=${d.trigger?.type}`;
    case 'intent.state':
      return `${d.intentId} ${d.from}→${d.to} reason=${d.reason ?? ''}`;
    case 'verification.plan':
      return `${d.verificationId} change=${d.changeId} mode=${d.mode} suite=${d.oracle?.suiteId ?? '（无）'}`;
    case 'verification.run':
      return `${d.verificationId} valid=${d.aggregate?.valid} passed=${d.candidateResult?.passed}/${d.candidateResult?.total} reason=${d.aggregate?.reason ?? 'null'}`;
    case 'verification.verdict':
      return `${d.verificationId} verdict=${d.verdict}${d.reason ? ` reason=${d.reason}` : ''}`;
    case 'change.proposed':
      return `${d.changeId} ${d.target?.name}@${d.target?.version} verification=${d.verificationId}`;
    case 'change.adopted':
      return `${d.changeId} ${d.tool}@${d.version} stage=${d.stage} oracleMet=${d.oracleMet}`;
    case 'change.rejected':
      return `${d.changeId} ${d.tool}@${d.version} reason=${d.reason}`;
    case 'tool.lifecycle':
      return `${d.tool}@${d.version} ${d.from}→${d.to} reason=${d.reason}${d.health ? ` health=${d.health}` : ''}`;
    case 'tool.rollback':
      return `${d.tool} ${d.fromVersion ?? '（无）'}→${d.toVersion ?? '（无）'} reason=${d.reason}`;
    case 'tool.invoked':
      return `${d.tool}@${d.version} outcome=${d.outcome} exit=${d.exitCode} verdict=${d.actionVerdict} rev=${d.registryRevision ?? '?'}`;
    case 'tool.registry.swapped':
      return `rev=${d.registryRevision} sha=${String(d.registrySha256 ?? '').slice(0, 23)} reason=${d.reason}`;
    case 'tool.load.failed':
      return `${d.tool}@${d.version} phase=${d.phase} reason=${firstLine(d.reason, 100)} quarantined=${d.quarantined}`;
    case 'submission.rejected':
      return `request=${d.requestId ?? 'null'} kind=${d.kind} reason=${d.reason}`;
    case 'claim.recorded':
      return `${d.claimId} | ${firstLine(d.text, 100)}`;
    case 'experience.recorded':
      return `${d.experienceId} kind=${d.kind} inject=${d.inject}`;
    case 'human.veto':
      return `${d.commandId} target=${JSON.stringify(d.target)} reason=${firstLine(d.reason, 80)}`;
    case 'human.command':
      return `${d.commandId} kind=${d.kind}`;
    case 'evidence.recorded':
      return `${d.evidenceId} kind=${d.kind}${d.label ? ` label=${firstLine(d.label, 60)}` : ''} sha=${String(d.sha256 ?? '').slice(0, 23)}`;
    default:
      return e.type;
  }
}

function collectAuditEvents(events, id) {
  const selected = new Set();
  const add = (pred) => {
    for (const e of events) if (pred(e)) selected.add(e.seq);
  };
  const addChange = (ch) => {
    add((e) => e.data?.changeId === ch.changeId);
    if (ch.verificationId) add((e) => e.data?.verificationId === ch.verificationId);
    if (ch.tool && ch.version) add((e) => e.data?.tool === ch.tool && e.data?.version === ch.version && ['tool.lifecycle', 'tool.rollback', 'tool.invoked', 'tool.load.failed'].includes(e.type));
    if (ch.requestId) add((e) => e.data?.requestId === ch.requestId || e.data?.origin?.requestId === ch.requestId);
    add((e) => e.type === 'human.veto' && e.data?.target?.type === 'change' && e.data?.target?.id === ch.changeId);
    add((e) => e.type === 'tool.registry.swapped' && (e.data?.changeId === ch.changeId || e.data?.tool === ch.tool));
  };
  const changes = projectChanges(events);
  const versions = projectVerifications(events);
  const intents = projectIntents(events);
  if (/^req-/.test(id)) {
    add((e) => e.data?.requestId === id || e.data?.origin?.requestId === id);
    for (const c of changes) if (c.requestId === id) addChange(c);
  } else if (/^cmd-/.test(id)) {
    add((e) => e.data?.commandId === id);
    const veto = events.find((e) => e.type === 'human.veto' && e.data?.commandId === id);
    if (veto) {
      const t = veto.data.target ?? {};
      if (t.type === 'change') {
        const c = changes.find((x) => x.changeId === t.id);
        if (c) addChange(c);
      } else if (t.type === 'intent') {
        add((e) => e.data?.intentId === t.id);
        for (const c of changes) if (c.intentId === t.id) addChange(c);
      } else if (t.type === 'tool') {
        add((e) => e.data?.tool === t.name);
        add((e) => e.type === 'change.proposed' && e.data?.target?.name === t.name);
      }
    }
  } else if (/^int-/.test(id)) {
    add((e) => e.data?.intentId === id);
    const it = intents.find((x) => x.intentId === id);
    const created = events.find((e) => e.type === 'intent.created' && e.data?.intentId === id);
    if (created) {
      for (const ref of created.data.trigger?.refs ?? []) {
        add((e) => e.id === ref || e.data?.actionId === ref);
      }
      if (created.data.requestId) add((e) => e.data?.requestId === created.data.requestId);
    }
    for (const c of changes) if (c.intentId === id) addChange(c);
    add((e) => e.type === 'human.veto' && e.data?.target?.type === 'intent' && e.data?.target?.id === id);
    void it;
  } else if (/^prm-/.test(id)) {
    add((e) => e.data?.promotionId === id);
    const prop = events.find((e) => e.type === 'promotion.proposed' && e.data?.promotionId === id);
    if (prop) {
      const src = prop.data.source ?? {};
      if (src.ref && Number.isInteger(src.ref.seq)) add((e) => e.seq === src.ref.seq);
      add((e) => e.type === 'human.veto' && e.data?.target?.type === 'promotion' && e.data.target.id === id);
      for (const ref of Array.isArray(prop.data.evidenceIds) ? prop.data.evidenceIds : []) {
        if (ref && Number.isInteger(ref.seq)) add((e) => e.seq === ref.seq);
      }
    }
  } else if (/^mpr-/.test(id)) {
    add((e) => e.data?.proposalId === id || e.data?.vetoedProposalId === id);
    const prop = events.find((e) => e.type === 'mode.proposed' && e.data?.proposalId === id);
    if (prop) {
      if (prop.data.requestId) add((e) => e.data?.requestId === prop.data.requestId);
      if (prop.data.commandId) add((e) => e.data?.commandId === prop.data.commandId);
      for (const evid of prop.data.evidenceIds ?? []) add((e) => e.data?.actionId === evid || e.data?.evidenceId === evid || e.data?.verificationId === evid || e.id === evid);
    }
    add((e) => e.type === 'human.veto' && e.data?.target?.type === 'modeProposal' && e.data?.target?.id === id);
  } else if (/^mod-/.test(id)) {
    add((e) => e.data?.modeId === id);
    const reg = events.find((e) => e.type === 'mode.registered' && e.data?.modeId === id);
    if (reg) {
      if (reg.data.proposalId) add((e) => e.data?.proposalId === reg.data.proposalId);
      add((e) => e.type.startsWith('mode.') && e.data?.name === reg.data.name);
      add((e) => e.type === 'human.veto' && e.data?.target?.type === 'mode' && e.data?.target?.name === reg.data.name);
    }
  } else if (/^chg-/.test(id)) {
    const c = changes.find((x) => x.changeId === id);
    if (c) addChange(c);
    else add((e) => e.data?.changeId === id);
  } else if (/^ver-/.test(id)) {
    const v = versions.find((x) => x.verificationId === id);
    if (v) {
      add((e) => e.data?.verificationId === id);
      const c = changes.find((x) => x.changeId === v.changeId);
      if (c) addChange(c);
      if (v.intentId) {
        const created = events.find((e) => e.type === 'intent.created' && e.data?.intentId === v.intentId);
        if (created) {
          add((e) => e.data?.intentId === v.intentId);
          for (const ref of created.data.trigger?.refs ?? []) add((e) => e.id === ref || e.data?.actionId === ref);
        }
      }
    } else add((e) => e.data?.verificationId === id);
  } else if (/^clm-/.test(id)) {
    const ev = events.find((e) => e.type === 'claim.recorded' && e.data?.claimId === id);
    add((e) => e.data?.claimId === id);
    if (ev) {
      for (const evid of ev.data.cites?.evidence ?? []) add((e) => e.data?.evidenceId === evid);
      for (const act of ev.data.cites?.actions ?? []) add((e) => e.data?.actionId === act);
    }
  } else if (/^exp-/.test(id)) {
    const ev = events.find((e) => e.type === 'experience.recorded' && e.data?.experienceId === id);
    add((e) => e.data?.experienceId === id);
    if (ev) {
      for (const evid of ev.data.evidenceIds ?? []) add((e) => e.data?.evidenceId === evid);
      const refs = ev.data.refs ?? {};
      if (refs.changeId) {
        const c = changes.find((x) => x.changeId === refs.changeId);
        if (c) addChange(c);
      }
      if (refs.intentId) add((e) => e.data?.intentId === refs.intentId);
      for (const vid of refs.verificationIds ?? []) add((e) => e.data?.verificationId === vid);
    }
  } else if (/^frk-/.test(id)) {
    add((e) => e.data?.forkId === id || e.data?.originFork?.forkId === id);
    add((e) => e.type === 'human.veto' && e.data?.target?.type === 'fork' && e.data?.target?.id === id);
    for (const e of events) if (e.type === 'merge.proposed' && e.data?.forkId === id) add((x) => x.data?.mergeId === e.data.mergeId);
  } else if (/^mrg-/.test(id)) {
    add((e) => e.data?.mergeId === id || e.data?.originFork?.mergeId === id);
    add((e) => e.type === 'human.veto' && e.data?.target?.type === 'merge' && e.data?.target?.id === id);
    const prop = events.find((e) => e.type === 'merge.proposed' && e.data?.mergeId === id);
    const adopted = events.find((e) => e.type === 'merge.adopted' && e.data?.mergeId === id);
    for (const ref of [...(prop?.data?.candidateRefs ?? []), ...(prop?.data?.evidenceRefs ?? []), ...(prop?.data?.verificationRefs ?? []), ...(adopted?.data?.adoptedRefs ?? [])]) {
      if (ref && typeof ref === 'object' && (ref.ledger === 'workspace' || ref.ledger === 'global')) {
        add((e) => (ref.id && e.id === ref.id) || (Number.isInteger(ref.seq) && e.seq === ref.seq));
      }
    }
  } else {
    const modeReg = events.find((e) => e.type === 'mode.registered' && e.data?.name === id);
    if (modeReg) {
      add((e) => e.type.startsWith('mode.') && (e.data?.name === id || (Array.isArray(e.data?.modes) && e.data.modes.includes(id))));
      add((e) => e.type === 'human.veto' && e.data?.target?.type === 'mode' && e.data?.target?.name === id);
      if (selected.size > 0) return events.filter((e) => selected.has(e.seq)).sort((a, b) => a.seq - b.seq);
    }
    // 工具名
    const isTool = events.some(
      (e) =>
        e.data?.tool === id ||
        e.data?.target?.name === id ||
        (e.type === 'tool.registry.swapped' && e.data?.entries && Object.prototype.hasOwnProperty.call(e.data.entries, id)) ||
        (e.type === 'tool.registry.swapped' && e.data?.lastKnownGood && Object.prototype.hasOwnProperty.call(e.data.lastKnownGood, id)),
    );
    if (!isTool) return null;
    add((e) => e.data?.tool === id || e.data?.target?.name === id);
    add((e) => e.type === 'tool.registry.swapped' && ((e.data?.entries && Object.prototype.hasOwnProperty.call(e.data.entries, id)) || (e.data?.lastKnownGood && Object.prototype.hasOwnProperty.call(e.data.lastKnownGood, id)) || e.data?.tool === id));
    for (const c of changes) if (c.tool === id) addChange(c);
    for (const v of versions) if (v.planTarget?.name === id) add((e) => e.data?.verificationId === v.verificationId);
    add((e) => e.type === 'human.veto' && e.data?.target?.type === 'tool' && e.data?.target?.name === id);
    add((e) => e.type === 'human.command' && e.data?.payload?.name === id);
  }
  if (selected.size === 0) return null;
  return events.filter((e) => selected.has(e.seq)).sort((a, b) => a.seq - b.seq);
}

async function cmdAudit(args) {
  const flags = parseArgs(args, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write('用法: rsi audit <intent|change|verification|tool|claim|experience id 或 requestId> [--workspace <dir>] [--json]\n按账本顺序输出关联事件与因果摘要；找不到/歧义/坏链退出 1。\n');
    return 0;
  }
  if (flags._.length !== 1) throw new UsageError('audit 需要且只接受一个 id');
  const ws = cliWorkspace(flags);
  const info = readInfoStrict(ws);
  const auditId = flags._[0];
  const selected = collectAuditEvents(info.events, auditId);
  const chain = selected
    ? selected.map((e) => ({
        seq: e.seq,
        eventId: e.id,
        type: e.type,
        ts: e.ts,
        actor: e.actor,
        summary: auditSummary(e),
        data: e.data,
      }))
    : [];
  // 全局对象/事件审计：prm-/mod-<glp>/全局 evt-/exp-/工具名/模式名/commandId 同时读取全局账本。
  {
    const cfgA = await loadConfig(flags);
    if (cfgA.civilization?.global?.enabled !== false) {
      const gRead = readGlobalLedger({ rsiHome: cfgA.rsiHome ?? rsiHomeForRead(flags), readWaitMs: cfgA.promotion?.readWaitMs ?? 3000 });
      const idKnown = /^(prm-|mod-|evt-|exp-|req-|cmd-|int-|chg-|ver-|clm-|act-|ev-|mpr-|frk-|mrg-)/.test(auditId);
      for (const ge of gRead.events ?? []) {
        const d = ge.data ?? {};
        const match =
          (/^prm-/.test(auditId) && (d.origin?.promotionId ?? d.promotionId) === auditId) ||
          (/^mod-/.test(auditId) && d.modeId === auditId) ||
          (/^evt-/.test(auditId) && ge.id === auditId) ||
          (/^exp-/.test(auditId) && d.experienceId === auditId) ||
          (/^cmd-/.test(auditId) && (d.commandId === auditId || d.origin?.commandId === auditId)) ||
          (!idKnown && (d.tool === auditId || d.name === auditId || d.modeId === auditId));
        if (match) chain.push({ ledger: 'global', seq: ge.seq, eventId: ge.id, type: ge.type, ts: ge.ts, actor: ge.actor, summary: 'global ' + ge.type, data: ge.data });
      }
    }
  }
  if (chain.length === 0) {
    process.stderr.write(`找不到可审计对象：${auditId}\n`);
    return 1;
  }
  if (/^frk-/.test(flags._[0]) || /^mrg-/.test(flags._[0])) {
    const aid = flags._[0];
    const forkIds = new Set();
    const childRefs = [];
    for (const e of info.events) {
      const d = e.data ?? {};
      const matches = d.forkId === aid || d.mergeId === aid || d.originFork?.forkId === aid || d.originFork?.mergeId === aid || (e.type === 'human.veto' && d.target?.id === aid);
      if (!matches) continue;
      if (typeof d.forkId === 'string') forkIds.add(d.forkId);
      if (e.type === 'fork.created' && typeof d.forkId === 'string') forkIds.add(d.forkId);
      for (const r of [...(d.evidenceRefs ?? []), ...(d.verificationRefs ?? []), ...(d.candidateRefs ?? []), ...(d.adoptedRefs ?? [])]) {
        if (r && typeof r === 'object' && r.ledger === 'fork') childRefs.push(r);
      }
    }
    for (const e of info.events) {
      if (e.type === 'merge.proposed' && (e.data?.forkId === aid || e.data?.mergeId === aid)) {
        if (typeof e.data.forkId === 'string') forkIds.add(e.data.forkId);
        for (const r of [...(e.data.evidenceRefs ?? []), ...(e.data.verificationRefs ?? []), ...(e.data.candidateRefs ?? [])]) {
          if (r && typeof r === 'object' && r.ledger === 'fork') childRefs.push(r);
        }
      }
    }
    for (const fid of forkIds) {
      const created = info.events.find((e) => e.type === 'fork.created' && e.data?.forkId === fid);
      if (!created) continue;
      const cfgAudit = await loadConfig(flags).catch(() => null);
      const forkDir = path.join(forkRootFor(ws, cfgAudit ?? {}), fid);
      const childWs = childWorkspaceOf(forkDir, created.data);
      // C4：复核子 manifest/seed/origin 哈希与 workspace 索引（允许归档 fork 也参与审计）。
      const childCtx = loadForkChildContext({ workspace: childWs, forkId: fid, strict: false, allowArchived: true });
      if (!childCtx.ok) {
        process.stderr.write(`子 fork 快照/种子校验失败（${fid}）：${childCtx.reason}\n`);
        return 1;
      }
      try {
        const wsJsonPath = path.join(forkDir, 'snapshot', 'workspace.json');
        const wsJson = JSON.parse(fs.readFileSync(wsJsonPath, 'utf8'));
        const wsManifest = childCtx.manifest.workspace;
        if (!wsManifest || sha256Tag(canonicalize(wsJson)) !== wsManifest.manifestSha || sha256Tag(canonicalize(wsJson.files ?? [])) !== wsManifest.filesSha) {
          process.stderr.write(`子 workspace 快照索引校验失败（${fid}）\n`);
          return 1;
        }
        for (const t of childCtx.manifest.tools ?? []) {
          if (!t?.dir || !['trial', 'stable'].includes(t.state)) continue;
          const vd = verifyVersionDir({ ws: childWs, name: t.name, version: t.version, checkDependencies: false });
          if (!vd.ok || (t.manifestSha && vd.manifestSha256 !== t.manifestSha) || (t.filesSha && vd.filesSha256 !== t.filesSha)) {
            process.stderr.write(`子工具版本哈希校验失败（${fid}：${t.name}@${t.version}）\n`);
            return 1;
          }
        }
      } catch (err) {
        process.stderr.write(`子快照文件审计失败（${fid}）：${err?.message ?? err}\n`);
        return 1;
      }
      const ci = inspectLedger({ dir: path.join(childWs, '.rsi') });
      if (ci.errors.length > 0) {
        process.stderr.write(`子账本损坏（${fid}）：${ci.errors[0]}\n`);
        return 1;
      }
      const refsForFork = childRefs.filter((r) => r.forkId === fid);
      const wantedIds = new Set(refsForFork.map((r) => r.id).filter(Boolean));
      const wantedSeqs = new Set(refsForFork.map((r) => r.seq).filter((x) => Number.isInteger(x)));
      const selectedChild = refsForFork.length > 0 ? ci.events.filter((e) => wantedIds.has(e.id) || wantedSeqs.has(e.seq)) : ci.events;
      for (const ev of selectedChild) {
        chain.push({ ledger: 'fork', forkId: fid, seq: ev.seq, eventId: ev.id, type: ev.type, ts: ev.ts, actor: ev.actor, summary: auditSummary(ev), data: ev.data });
      }
    }
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ id: flags._[0], workspace: ws, events: chain }, null, 2)}\n`);
    return 0;
  }
  for (const c of chain) process.stdout.write(`${String(c.seq).padStart(5)} ${c.eventId} ${c.type} | ${c.summary}\n`);
  return 0;
}

function cmdVeto(args) {
  const flags = parseArgs(args, {
    value: ['--workspace', '--change', '--tool', '--intent', '--reason', '--promotion', '--experience', '--mode', '--mode-proposal', '--fork', '--merge'],
  });
  if (flags.help) {
    process.stdout.write(
      '用法: rsi veto (--change <id>|--tool <name>|--intent <id>|--promotion <prm-id>|--experience <exp-id>|--mode <name>|--mode-proposal <mpr-id>) --reason <t>\n写人类命令 .rsi/human/，下一个边界生效；动作内拒绝。\n',
    );
    return 0;
  }
  if (flags._.length > 0) throw new UsageError('veto 不接受位置参数');
  const picked = ['change', 'tool', 'intent', 'promotion', 'experience', 'mode', 'modeProposal', 'fork', 'merge'].filter((k) => flags[k] !== undefined);
  if (picked.length !== 1) throw new UsageError('veto 需要且只能指定 --change、--tool、--intent、--promotion、--experience、--mode、--mode-proposal、--fork、--merge 之一');
  if (typeof flags.reason !== 'string' || flags.reason === '') throw new UsageError('veto 需要 --reason');
  const ws = cliWorkspace(flags);
  const target = { type: picked[0] };
  if (picked[0] === 'tool' || picked[0] === 'mode') target.name = flags[picked[0] === 'tool' ? 'tool' : 'mode'];
  else if (picked[0] === 'modeProposal') target.id = flags.modeProposal;
  else if (picked[0] === 'fork' || picked[0] === 'merge') target.id = flags[picked[0]];
  else target.id = flags[picked[0]];
  return submitHuman(ws, 'veto', { target, reason: flags.reason });
}

function cmdStop(args) {
  const flags = parseArgs(args, { value: ['--workspace'] });
  if (flags.help) {
    process.stdout.write('用法: rsi stop\n写人类 stop 命令；动作执行中约 250ms 内中止当前动作，否则下一个边界生效；动作内拒绝。\n');
    return 0;
  }
  if (flags._.length > 0) throw new UsageError('stop 不接受位置参数');
  const ws = cliWorkspace(flags);
  return submitHuman(ws, 'stop', {});
}

async function cmdRecall(args) {
  const flags = parseArgs(args, {
    value: ['--workspace', '--kind', '--layer', '--tool', '--error-sig', '--since', '--until', '--id', '--limit', '--config', '--rsi-home'],
    multi: ['--mode'],
    bool: ['--all-modes', '--json'],
  });
  if (flags.help) {
    process.stdout.write(
      '用法: rsi recall [<关键词>...] [--kind experience|claim|tool|memory|event|action|all] [--layer workspace|global|all]\n' +
        '       [--mode <m>]... [--all-modes] [--tool <name>] [--error-sig <sig>] [--since <iso>] [--until <iso>] [--id <id>] [--limit N] [--json]\n' +
        '只读、有界、确定性；无向量库。空结果退出 0 并打印 无结果。\n',
    );
    return 0;
  }
  const ws = cliWorkspace(flags);
  const info = readInfoStrict(ws);
  let cfg;
  try {
    cfg = await loadConfig(flags);
  } catch {
    cfg = undefined;
  }
  let globalLayer;
  try {
    globalLayer = loadGlobalForRead(flags);
  } catch (err) {
    process.stderr.write(`错误: ${err?.message ?? String(err)}\n`);
    return 1;
  }
  const activeModes = resolveModeState(info.events, cfg ?? {}, { globalLayer }).activeModes;
  let limit;
  if (flags.limit !== undefined) {
    if (!/^\d+$/.test(String(flags.limit))) throw new UsageError('--limit 必须是正整数');
    limit = Number(flags.limit);
    if (limit <= 0) throw new UsageError('--limit 必须是正整数');
  }
  const argsObj = {
    query: flags._.join(' '),
    kind: flags.kind,
    layer: flags.layer,
    modes: flags.mode ?? [],
    allModes: Boolean(flags.allModes),
    tool: flags.tool,
    errorSig: flags.errorSig,
    since: flags.since,
    until: flags.until,
    id: flags.id,
    limit,
  };
  let result;
  try {
    result = runRecall({ ws, events: info.events, config: cfg, activeModes, globalLayer, args: argsObj });
  } catch (err) {
    if (err?.code === 'USAGE') throw new UsageError(err.message);
    throw err;
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result.payload, null, 2)}\n`);
    return 0;
  }
  const maxBytes = cfg?.civilization?.recall?.maxBytes ?? DEFAULT_CIVILIZATION.recall.maxBytes;
  const text = renderRecallText(result.payload, maxBytes);
  process.stdout.write(text.text);
  return 0;
}

async function cmdBoot(args) {
  const flags = parseArgs(args, { value: ['--workspace', '--session', '--config', '--rsi-home'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write('用法: rsi boot [--workspace <dir>] [--session <id>] [--json]\n只读预演下一次 boot digest；不写任何事件、不创建 .rsi。\n');
    return 0;
  }
  if (flags._.length > 0) throw new UsageError(`boot 不接受位置参数：${flags._.join(' ')}`);
  const ws = path.resolve(flags.workspace ?? process.cwd());
  const info = inspectLedger({ dir: path.join(ws, '.rsi') });
  if (info.errors.length > 0) {
    process.stderr.write(`账本损坏：${info.errors[0]}\n`);
    return 1;
  }
  if (!info.exists || info.events.length === 0) {
    if (flags.session) throw new UsageError(`未知会话：${flags.session}`);
    if (flags.json) process.stdout.write(`${JSON.stringify({ workspace: ws, exists: false, schema: 'rsi.boot.digest/1', note: '尚无账本' }, null, 2)}\n`);
    else process.stdout.write(`尚无账本：${info.filePath}（未初始化，预演为空）\n`);
    return 0;
  }
  const cfg = await loadConfig(flags);
  const basePrompt = readBasePromptCli();
  let globalLayer;
  try {
    globalLayer = loadGlobalLayer({ rsiHome: cfg.rsiHome, config: cfg, readOnly: true });
  } catch (err) {
    process.stderr.write(`错误: ${err?.message ?? String(err)}（${err?.code ?? ''}）\n`);
    return 1;
  }
  const events = info.events;
  const sessions = events.filter((e) => e.type === 'session.started' && typeof e.sessionId === 'string');
  const sessionId = flags.session ?? (sessions.length ? sessions[sessions.length - 1].sessionId : null);
  const sessionEv = sessions.find((s) => s.sessionId === sessionId) ?? null;
  if (flags.session && !sessionEv) throw new UsageError(`未知会话：${flags.session}`);
  const lastRun = [...events].reverse().find((e) => e.type === 'run.started') ?? null;
  const goal = sessionEv?.data?.goal ?? lastRun?.data?.goal ?? '';
  const modeState = resolveModeState(events, cfg, { globalLayer });
  const activeModes = modeState.activeModes;
  let resumed = null;
  if (flags.session) {
    const runs = events.filter((e) => e.type === 'run.started' && e.sessionId === sessionId);
    if (runs.length > 0) {
      const prev = runs[runs.length - 1].runId;
      const end = [...events].reverse().find((e) => e.type === 'run.ended' && e.runId === prev);
      resumed = { sessionId, previousRunId: prev, endStatus: end?.data?.status ?? 'unknown', endedAt: end?.ts ?? null };
    }
  }
  const result = buildBootDigest({
    ws,
    events,
    config: cfg,
    basePrompt,
    goal,
    sessionId,
    runId: null,
    activeModes,
    rawModes: modeState.rawModes,
    undefinedModes: modeState.undefinedModes,
    globalLayer,
    ledgerHead: info.head,
    resumed,
  });
  const data = bootDigestEventData(result);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ ...data, workspace: ws, preview: true, sessionId }, null, 2)}\n`);
    return 0;
  }
  const lines = [
    `boot digest 预演: digestSha256=${data.digestSha256} bytes=${data.bytes}/${data.maxBytes} truncated=${data.truncated}`,
    `systemSha256=${data.systemSha256} promptSetSha=${data.promptSetSha} activeModes=${activeModes.join(',') || '（无）'}`,
    'sections:',
    ...data.sections.map((s) => `  - ${s.name} bytes=${s.bytes}${s.truncated ? ' truncated' : ''} sha=${String(s.sha256).slice(0, 23)}`),
    '',
    data.text,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function validatePromptFileForCli(ws, rel, maxBytes) {
  if (typeof rel !== 'string' || rel.trim() === '' || path.isAbsolute(rel)) return 'file 必须是工作区内相对路径';
  const chk = checkWorkspacePath(ws, rel, { expect: 'file' });
  if (!chk.ok) return `file 校验失败：${chk.reason}`;
  if (chk.exists && fs.statSync(chk.abs).size > maxBytes) return `补丁超过 ${maxBytes} 字节`;
  let buf;
  try {
    buf = fs.readFileSync(chk.abs);
  } catch {
    return 'file 读取失败';
  }
  if (buf.length > maxBytes) return `补丁超过 ${maxBytes} 字节`;
  if (buf.includes(0)) return '补丁不能含 NUL';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return '补丁不是合法 UTF-8';
  }
  return null;
}

async function cmdPrompt(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(
      '用法: rsi prompt add --section <name> --file <workspace 相对路径> [--modes <m,m>] [--json]\n' +
        '     rsi prompt list [--json] | rsi prompt show <changeId> [--json]\n' +
        '     rsi prompt apply <changeId> [--reason <t>] | rsi prompt rollback <changeId> [--reason <t>]\n',
    );
    return args.length ? 0 : 2;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'add') {
    const flags = parseArgs(rest, { value: ['--workspace', '--section', '--file', '--modes', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi prompt add --section <name> --file <workspace 相对路径> [--modes <m,m>]\n提交提示词补丁候选（prompt.publish 请求）；只写请求，不等 ack。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('prompt add 不接受位置参数');
    if (typeof flags.section !== 'string' || flags.section === '') throw new UsageError('prompt add 需要 --section');
    if (!isReservedSection(flags.section) && !isValidPatchSectionName(flags.section)) throw new UsageError(`非法 section 名：${flags.section}`);
    if (typeof flags.file !== 'string' || flags.file === '') throw new UsageError('prompt add 需要 --file');
    let cfg;
    try {
      cfg = await loadConfig(flags);
    } catch {
      cfg = normalizeConfig({});
    }
    const maxBytes = cfg.civilization.prompt.maxAddendumBytes;
    const ws = cliWorkspace(flags);
    const fileErr = validatePromptFileForCli(ws, flags.file, maxBytes);
    if (fileErr) throw new UsageError(fileErr);
    const payload = { section: flags.section, file: flags.file };
    if (flags.modes !== undefined) {
      const modes = String(flags.modes).split(',').map((m) => m.trim()).filter(Boolean);
      if (modes.length === 0) throw new UsageError('--modes 不能为空');
      payload.modes = modes;
    }
    return submitAgentRequest(ws, 'prompt.publish', payload, { json: Boolean(flags.json) });
  }
  if (sub === 'list') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi prompt list [--json]\n只读列出 active 补丁与提示词 change。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('prompt list 不接受位置参数');
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    const basePrompt = readBasePromptCli();
    let cfgList;
    try {
      cfgList = await loadConfig(flags);
    } catch {
      cfgList = normalizeConfig({});
    }
    let glForPrompt = null;
    try {
      glForPrompt = loadGlobalForRead(flags);
    } catch {
      glForPrompt = null;
    }
    const activeModes = resolveModeState(info.events, cfgList, { globalLayer: glForPrompt }).activeModes;
    const active = resolveActiveAddenda({ events: info.events, ws, activeModes });
    const changes = projectChanges(info.events).filter((c) => c.kind === 'prompt');
    const payload = {
      active: active.map((a) => ({ changeId: a.changeId, section: a.section, sha256: a.sha256, state: a.state, modes: a.modes, bytes: a.bytes })),
      promptSetSha: computePromptSetSha({ events: info.events, ws, activeModes, basePrompt, activeAddenda: active }),
      basePromptSha: sha256Tag(basePrompt),
      changes,
    };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    if (active.length === 0) process.stdout.write('（无 active 提示词补丁）\n');
    for (const a of active) process.stdout.write(`active ${a.changeId} section=${a.section} state=${a.state} sha=${String(a.sha256).slice(0, 23)} modes=${a.modes.join(',') || '（无）'}\n`);
    if (changes.length > 0) {
      process.stdout.write('changes:\n');
      for (const c of changes) process.stdout.write(`  ${c.changeId} section=${c.section ?? '?'} state=${c.state} verification=${c.verificationId ?? '?'}\n`);
    }
    return 0;
  }
  if (sub === 'show') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi prompt show <changeId> [--json]\n显示提示词 change 的提案/采纳/回滚记录与补丁正文。\n');
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError('prompt show 需要 <changeId>');
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    const changeId = flags._[0];
    const change = projectChanges(info.events).find((c) => c.changeId === changeId) ?? null;
    const history = info.events.filter((e) => e.type === 'prompt.applied' && e.data?.changeId === changeId).map((e) => e.data);
    const proposed = info.events.find((e) => e.type === 'change.proposed' && e.data?.changeId === changeId) ?? null;
    if (!change && history.length === 0 && !proposed) {
      process.stderr.write(`找不到提示词 change：${changeId}\n`);
      return 1;
    }
    const file = readAddendumFile(ws, changeId);
    const stagingPath = proposed?.data?.stagingPath ? path.join(ws, proposed.data.stagingPath) : null;
    let stagingText = null;
    if (!file.ok && stagingPath) {
      try {
        stagingText = fs.readFileSync(stagingPath, 'utf8');
      } catch {
        stagingText = null;
      }
    }
    const out = {
      changeId,
      change,
      proposed: proposed?.data ?? null,
      appliedHistory: history,
      addendum: file.ok ? { path: addendumRelPath(changeId), sha256: file.sha256, bytes: file.bytes, text: file.text } : null,
      staging: stagingText !== null ? { text: stagingText } : null,
    };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    const lines = [];
    lines.push(`change ${changeId} state=${change?.state ?? '?'} section=${change?.section ?? proposed?.data?.prompt?.section ?? '?'}`);
    lines.push(`appliedHistory: ${history.length === 0 ? '（无）' : history.map((h) => `${h.action}/${h.state ?? 'null'}${h.reason ? `:${h.reason}` : ''}`).join(' → ')}`);
    if (file.ok) {
      lines.push(`addendum: ${addendumRelPath(changeId)} sha256=${file.sha256} bytes=${file.bytes}`);
      lines.push(file.text);
    } else if (stagingText !== null) {
      lines.push(`staging: ${proposed?.data?.stagingPath}`);
      lines.push(stagingText);
    } else lines.push('addendum: （无）');
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }
  if (sub === 'apply' || sub === 'rollback') {
    const flags = parseArgs(rest, { value: ['--workspace', '--reason', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write(`用法: rsi prompt ${sub} <changeId> [--reason <t>]\n仅终端人类命令；动作内退出 2；下一个维护边界生效。\n`);
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError(`prompt ${sub} 需要 <changeId>`);
    if (flags.reason !== undefined && String(flags.reason).length > 500) throw new UsageError('--reason 不超过 500 字符');
    const payload = { changeId: flags._[0] };
    if (flags.reason !== undefined) payload.reason = flags.reason;
    return submitHuman(cliWorkspace(flags), sub === 'apply' ? 'prompt.apply' : 'prompt.rollback', payload, { json: Boolean(flags.json) });
  }
  throw new UsageError(`未知 prompt 子命令：${JSON.stringify(sub)}`);
}

async function cmdMemory(args) {
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write('用法: rsi memory list [--json] | rsi memory show <path> [--json] | rsi memory restore <snapshotId> [--json]\n');
    return args.length ? 0 : 2;
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'list') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi memory list [--json]\n只读列出当前记忆文件与最近快照。\n');
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('memory list 不接受位置参数');
    const ws = cliWorkspace(flags);
    const info = inspectLedger({ dir: path.join(ws, '.rsi') });
    if (info.errors.length > 0) {
      process.stderr.write(`账本损坏：${info.errors[0]}\n`);
      return 1;
    }
    let cfg;
    try {
      cfg = await loadConfig(flags);
    } catch {
      cfg = normalizeConfig({});
    }
    const scan = scanMemory(ws, cfg.civilization.memory, { withText: false });
    const latest = latestMemorySnapshot(info.events);
    const payload = {
      snapshotId: latest?.data?.snapshotId ?? null,
      previousSnapshotId: latest?.data?.previousSnapshotId ?? null,
      totalBytes: latest?.data?.totalBytes ?? scan.totalBytes,
      files: scan.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })),
      skipped: scan.skipped,
      snapshotFiles: latest?.data?.files ?? [],
    };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`memory snapshot=${payload.snapshotId ?? '（无）'} files=${payload.files.length} totalBytes=${payload.totalBytes}\n`);
    for (const f of payload.files) process.stdout.write(`  - ${f.path} [${f.sha256.slice(7, 15)}] bytes=${f.bytes}\n`);
    if (payload.skipped.length) process.stdout.write(`skipped: ${payload.skipped.map((s) => `${s.path}(${s.reason})`).join(', ')}\n`);
    return 0;
  }
  if (sub === 'show') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi memory show <path> [--json]\n显示当前 .rsi/memory/<path> 正文。\n');
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError('memory show 需要 <path>');
    const ws = cliWorkspace(flags);
    const rel = flags._[0];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(rel)) throw new UsageError('memory show 的 path 必须是顶层 *.md 文件名');
    const chk = checkWorkspacePath(ws, `.rsi/memory/${rel}`, { expect: 'file' });
    if (!chk.ok) {
      process.stderr.write(chk.reason === 'path_missing' ? `找不到记忆文件：${rel}\n` : `记忆文件不安全（${chk.reason}）：${rel}\n`);
      return 1;
    }
    const buf = fs.readFileSync(chk.abs);
    const out = { path: rel, sha256: sha256Tag(buf), bytes: buf.length, text: buf.toString('utf8') };
    if (flags.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else process.stdout.write(out.text);
    return 0;
  }
  if (sub === 'restore') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) {
      process.stdout.write('用法: rsi memory restore <snapshotId> [--json]\n仅终端人类命令；把 .rsi/memory 顶层 *.md 恢复为该快照；动作内退出 2。\n');
      return 0;
    }
    if (flags._.length !== 1) throw new UsageError('memory restore 需要 <snapshotId>');
    if (!/^mem-[0-9a-f]{8}-[0-9a-f]{8}$/.test(flags._[0])) throw new UsageError('snapshotId 格式不合法');
    return submitHuman(cliWorkspace(flags), 'memory.restore', { snapshotId: flags._[0] }, { json: Boolean(flags.json) });
  }
  throw new UsageError(`未知 memory 子命令：${JSON.stringify(sub)}`);
}

function cmdDoc(args) {
  const flags = parseArgs(args, { value: ['--max-bytes'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write(
      `用法: rsi doc [topic] [--json] [--max-bytes N]\n只读按需文档；不写账本、不进自动上下文、不读 docs/；无 topic 返回 index（全部 topic 与一行摘要）。\n主题：${Object.keys(DOC_TOPICS).join(', ')}（rsi doc topics 同）。\n`,
    );
    return 0;
  }
  if (flags._.length > 1) throw new UsageError(`doc 最多一个 topic：${flags._.join(' ')}`);
  const topic = flags._.length === 1 ? flags._[0] : 'index';
  let maxBytes = 8192;
  if (flags.maxBytes !== undefined) {
    if (!/^\d+$/.test(String(flags.maxBytes)) || Number(flags.maxBytes) <= 0) throw new UsageError('--max-bytes 必须是正整数');
    maxBytes = Number(flags.maxBytes);
  }
  const doc = getDoc(topic, { maxBytes, installRoot: INSTALL_ROOT });
  if (!doc) throw new UsageError(`未知 doc topic：${topic}（可用：${Object.keys(DOC_TOPICS).join(', ')}, topics）`);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(doc.text);
  return 0;
}


// ---------------------------------------------------------------------------
// M1c/M1d：promote / global / mode / tools 子命令（只读命令不写账本/不建目录）
// ---------------------------------------------------------------------------

function globalTargetArg(str) {
  if (typeof str !== 'string' || str === '') return null;
  if (/^exp-/.test(str)) return { kind: 'experience', id: str };
  if (str.startsWith('tool:')) {
    const rest = str.slice(5);
    const at = rest.lastIndexOf('@');
    if (at > 0) return { kind: 'tool', name: rest.slice(0, at), version: rest.slice(at + 1) };
    return { kind: 'tool', name: rest };
  }
  if (str.startsWith('mode:')) return { kind: 'mode', name: str.slice(5) };
  return null;
}

async function readGlobalForCli(flags) {
  const cfg = await loadConfig(flags);
  const layer = loadGlobalLayer({
    rsiHome: cfg.rsiHome ?? rsiHomeForRead(flags),
    config: cfg,
    readOnly: true,
    readWaitMs: cfg.promotion?.readWaitMs ?? 3000,
  });
  return { cfg, layer };
}

async function cmdGlobal(args) {
  const sub = args[0];
  const rest = args.slice(1);
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(
      '用法:\n  rsi global status [--json]\n  rsi global tools|experiences|modes|constraints [--json]\n  rsi global constrain --text <t> [--json]\n  rsi global veto <expId|tool:name[@version]|mode:name> --reason <t> [--json]\n  rsi global rollback <expId|tool:name[@version]|mode:name> [--reason <t>] [--json]\n  rsi global repair [--retire-tampered] [--json]\n只读：全局层投影；写命令仅终端人类（经全局受信控制事务持全局锁；动作内退出 2；锁忙退出 3）。\n',
    );
    return 0;
  }
  if (['status', 'tools', 'experiences', 'modes', 'constraints'].includes(sub)) {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) return 0;
    if (flags._.length > 0) throw new UsageError('global 读命令不接受位置参数');
    const { layer } = await readGlobalForCli(flags);
    let out;
    if (sub === 'status') {
      out = {
        status: layer.status,
        schema: layer.schema,
        head: layer.head,
        headRef: layer.headRef,
        pinnedHead: layer.pinnedHead,
        genesis: layer.genesis,
        pendingTail: layer.pendingTail,
        counts: {
          tools: layer.tools.length,
          experiences: layer.experiences.length,
          modes: layer.modes.filter((m) => m.state !== 'retired').length,
          constraints: layer.constraints.length,
        },
        tools: layer.tools,
        experiences: layer.experiences,
        modes: layer.modes,
        constraints: layer.constraints,
        plugins: layer.plugins,
        diagnostics: layer.diagnostics,
        lock: layer.lock,
      };
    } else {
      out = { status: layer.status, head: layer.head, [sub]: layer[sub] };
    }
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }
    process.stdout.write(`global status=${out.status} head=${layer.head ? `${layer.head.ledgerId}@${layer.head.seq}` : 'null'}\n`);
    if (sub === 'status') {
      process.stdout.write(
        `tools=${layer.tools.length} experiences=${layer.experiences.length} modes=${layer.modes.filter((m) => m.state !== 'retired').length} constraints=${layer.constraints.length}\n`,
      );
    } else {
      for (const item of layer[sub] ?? []) process.stdout.write(`- ${JSON.stringify(item)}\n`);
    }
    return 0;
  }
  if (sub === 'constrain') {
    if (inAction()) throw new UsageError('动作内禁止 rsi global constrain（仅终端人类）');
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--text'], bool: ['--json'] });
    if (flags.help) return 0;
    if (flags._.length > 0) throw new UsageError('global constrain 不接受位置参数');
    if (typeof flags.text !== 'string' || flags.text.trim() === '') throw new UsageError('global constrain 需要 --text');
    if (flags.text.length > 4000) throw new UsageError('约束文本超过 4000 字符');
    const cfgW = await loadConfig(flags);
    if (cfgW.civilization?.global?.enabled === false) {
      process.stderr.write('全局层已禁用（civilization.global.enabled=false），拒绝写入\n');
      return 1;
    }
    const rsiHome = flags.rsiHome ?? process.env.RSI_HOME ?? path.join(os.homedir(), '.rsi');
    const res = runGlobalControlTransaction({ rsiHome, command: 'constrain', args: { text: flags.text }, config: cfgW });
    if (!res.ok) {
      process.stderr.write(`global constrain 失败：${res.message ?? res.error}\n`);
      return 1;
    }
    if (flags.json) process.stdout.write(`${JSON.stringify(res.result)}\n`);
    else process.stdout.write(`${res.result.eventId} ${res.result.commandId}\n`);
    return 0;
  }
  if (sub === 'veto' || sub === 'rollback') {
    if (inAction()) throw new UsageError(`动作内禁止 rsi global ${sub}（仅终端人类）`);
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--reason'], bool: ['--json'] });
    if (flags.help) return 0;
    if (flags._.length !== 1) throw new UsageError(`global ${sub} 需要且只接受一个目标`);
    const target = globalTargetArg(flags._[0]);
    if (!target) throw new UsageError(`无法解析全局目标：${flags._[0]}（exp-... / tool:name[@version] / mode:name）`);
    const cfgW = await loadConfig(flags);
    if (cfgW.civilization?.global?.enabled === false) {
      process.stderr.write(`全局层已禁用（civilization.global.enabled=false），拒绝 global ${sub}\n`);
      return 1;
    }
    const rsiHome = flags.rsiHome ?? process.env.RSI_HOME ?? path.join(os.homedir(), '.rsi');
    const res = runGlobalControlTransaction({
      rsiHome,
      command: sub,
      config: cfgW,
      args: { target, reason: flags.reason ?? (sub === 'rollback' ? 'rollback' : 'human-veto'), workspaceId: flags.workspace ? readWorkspaceIdQuiet(path.resolve(flags.workspace)) : readWorkspaceIdQuiet(process.cwd()) },
    });
    if (!res.ok) {
      process.stderr.write(`global ${sub} 失败：${res.error ?? 'unknown'}\n`);
      return 1;
    }
    if (flags.json) process.stdout.write(`${JSON.stringify(res.result)}\n`);
    else process.stdout.write(`${res.result.noop ? 'noop' : res.result.eventId ?? 'ok'} ${res.result.commandId}\n`);
    return 0;
  }
  if (sub === 'repair') {
    if (inAction()) throw new UsageError('动作内禁止 rsi global repair（仅终端人类）');
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json', '--retire-tampered'] });
    if (flags.help) return 0;
    if (flags._.length > 0) throw new UsageError('global repair 不接受位置参数');
    const cfgW = await loadConfig(flags);
    if (cfgW.civilization?.global?.enabled === false) {
      process.stderr.write('全局层已禁用（civilization.global.enabled=false），拒绝 global repair\n');
      return 1;
    }
    const rsiHome = flags.rsiHome ?? process.env.RSI_HOME ?? path.join(os.homedir(), '.rsi');
    const res = runGlobalControlTransaction({ rsiHome, command: 'repair', args: { retireTampered: Boolean(flags.retireTampered) }, config: cfgW });
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: res.ok, ...(res.result ?? {}), ...(res.error ? { error: res.error } : {}) })}\n`);
    else if (res.ok) process.stdout.write(`global repair 完成：repairedTail=${res.result.repairedTail} retired=${res.result.retired.length} orphans=${res.result.movedOrphans.length}\n`);
    else process.stderr.write(`global repair 未完全修复：${res.error ?? 'tampered versions remain'}\n`);
    return res.ok ? 0 : 1;
  }
  throw new UsageError(`未知 global 子命令：${sub}`);
}

function readWorkspaceIdQuiet(ws) {
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(ws, '.rsi', 'workspace.json'), 'utf8'));
    return typeof obj.workspaceId === 'string' ? obj.workspaceId : null;
  } catch {
    return null;
  }
}

async function promotionGlobalInfo(flags, promotionId) {
  let read;
  try {
    const cfg = await loadConfig(flags);
    if (cfg.civilization?.global?.enabled === false) return { exists: false, state: null, active: false, disabled: true };
    read = readGlobalLedger({ rsiHome: cfg.rsiHome ?? rsiHomeForRead(flags), readWaitMs: cfg.promotion?.readWaitMs ?? 3000 });
  } catch (err) {
    if (err instanceof StartupError) throw err;
    throw err;
  }
  if (read.status === 'empty') return { exists: false, state: null, active: false };
  const hits = read.events.filter((e) => (e.data?.origin?.promotionId ?? e.data?.promotionId) === promotionId);
  if (hits.length === 0) return { exists: false, state: null, active: false };
  const primary = hits.find((e) => e.type === 'tool.lifecycle' || e.type === 'experience.recorded' || e.type === 'mode.registered' || e.type === 'plugin.lifecycle') ?? hits[0];
  let active = false;
  let state = 'present';
  if (primary.type === 'tool.lifecycle') {
    const retired = read.events.some((e) => e.type === 'tool.lifecycle' && e.data?.layer === 'global' && e.data?.tool === primary.data.tool && e.data?.version === primary.data.version && e.data?.to === 'retired') ||
      read.events.some((e) => e.type === 'tool.rollback' && e.data?.layer === 'global' && e.data?.tool === primary.data.tool && e.data?.fromVersion === primary.data.version);
    active = !retired;
    state = retired ? 'retired' : 'stable';
  } else if (primary.type === 'experience.recorded') {
    const retired = read.events.some((e) => e.type === 'experience.retired' && e.data?.experienceId === primary.data.experienceId);
    active = !retired;
    state = retired ? 'retired' : 'active';
  } else if (primary.type === 'mode.registered') {
    const retired = read.events.some((e) => e.type === 'mode.retired' && e.data?.layer === 'global' && e.data?.name === primary.data.name);
    active = !retired;
    state = retired ? 'retired' : 'active';
  } else if (primary.type === 'plugin.lifecycle') {
    const retired =
      read.events.some((e) => e.type === 'plugin.lifecycle' && e.data?.kind === 'ui' && e.data?.layer === 'global' && e.data?.plugin === primary.data.plugin && e.data?.version === primary.data.version && e.data?.to === 'retired') ||
      read.events.some((e) => e.type === 'plugin.disabled' && e.data?.kind === 'ui' && e.data?.layer === 'global' && e.data?.plugin === primary.data.plugin && e.data?.version === primary.data.version);
    active = !retired;
    state = retired ? 'disabled' : 'stable';
  }
  return { exists: true, state, active, eventType: primary.type, seq: primary.seq, ref: { ledger: 'global', ledgerId: read.ledgerId, id: primary.id, seq: primary.seq, hash: primary.hash } };
}

async function cmdPromote(args) {
  const sub = args[0];
  const rest = args.slice(1);
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(
      '用法:\n  rsi promote propose <tool:name@version|ui:name@version|experience:expId|mode:name> [--reason <t>] [--json]\n  rsi promote status [<promotionId>] [--json]\n  rsi promote list [--state <s>] [--kind <k>] [--json]\n  rsi promote rollback <promotionId> [--reason <t>] [--json]\n晋升默认自主；动作内仅 propose 写请求；rollback 仅终端人类（全局锁）。\n',
    );
    return 0;
  }
  if (sub === 'propose') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--reason'], bool: ['--json'] });
    if (flags.help) return 0;
    if (flags._.length !== 1) throw new UsageError('promote propose 需要且只接受一个目标');
    const parsed = parsePromotionTarget(flags._[0]);
    if (!parsed) throw new UsageError(`无法解析晋升目标：${flags._[0]}`);
    const payload = { kind: parsed.kind, ...(parsed.id ? { id: parsed.id } : {}), ...(parsed.name ? { name: parsed.name } : {}), ...(parsed.version ? { version: parsed.version } : {}), ...(flags.reason ? { reason: flags.reason } : {}) };
    const ws = cliWorkspace(flags);
    const cfgW = await loadConfig(flags);
    if (cfgW.civilization?.global?.enabled === false) {
      process.stderr.write('全局层已禁用（civilization.global.enabled=false），拒绝晋升提议\n');
      return 1;
    }
    if (inAction()) return submitAgentRequest(ws, 'promotion.propose', payload, { json: flags.json });
    return submitHuman(ws, 'promotion.propose', payload, { json: flags.json });
  }
  if (sub === 'status' || sub === 'list') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--state', '--kind'], bool: ['--json'] });
    if (flags.help) return 0;
    const ws = cliWorkspace(flags);
    const info = inspectLedger({ dir: path.join(ws, '.rsi') });
    if (info.errors.length > 0) throw new Error(`账本损坏：${info.errors[0]}`);
    const promos = projectPromotions(info.events);
    if (sub === 'status') {
      const id = flags._[0] ?? null;
      if (flags._.length > 1) throw new UsageError('promote status 最多接受一个 promotionId');
      let list = promos;
      if (id) list = promos.filter((p) => p.promotionId === id);
      if (id && list.length === 0) {
        process.stderr.write(`找不到 promotion：${id}\n`);
        return 1;
      }
      const enriched = await Promise.all(list.map(async (p) => ({ ...p, global: await promotionGlobalInfo(flags, p.promotionId) })));
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(id ? enriched[0] : enriched, null, 2)}\n`);
      } else {
        for (const p of enriched) process.stdout.write(`${p.promotionId} kind=${p.kind} state=${p.state} global=${p.global.exists ? p.global.state : '-'} refs=${p.events.map((e) => e.type).join(',')}\n`);
      }
      return 0;
    }
    let list = promos;
    if (flags.state) list = list.filter((p) => p.state === flags.state);
    if (flags.kind) list = list.filter((p) => p.kind === flags.kind);
    if (flags.json) process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
    else for (const p of list) process.stdout.write(`${p.promotionId} ${p.kind} ${p.state}\n`);
    return 0;
  }
  if (sub === 'rollback') {
    if (inAction()) throw new UsageError('动作内禁止 rsi promote rollback（仅终端人类）');
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--reason'], bool: ['--json'] });
    if (flags.help) return 0;
    if (flags._.length !== 1) throw new UsageError('promote rollback 需要且只接受一个 promotionId');
    const cfgW = await loadConfig(flags);
    if (cfgW.civilization?.global?.enabled === false) {
      process.stderr.write('全局层已禁用（civilization.global.enabled=false），拒绝 promote rollback\n');
      return 1;
    }
    const rsiHome = flags.rsiHome ?? process.env.RSI_HOME ?? path.join(os.homedir(), '.rsi');
    const res = runGlobalControlTransaction({
      rsiHome,
      command: 'promote-rollback',
      config: cfgW,
      args: { promotionId: flags._[0], reason: flags.reason ?? 'rollback', workspaceId: flags.workspace ? readWorkspaceIdQuiet(path.resolve(flags.workspace)) : readWorkspaceIdQuiet(process.cwd()) },
    });
    if (!res.ok) {
      process.stderr.write(`promote rollback 失败：${res.error ?? 'unknown'}\n`);
      return 1;
    }
    if (flags.json) process.stdout.write(`${JSON.stringify(res.result)}\n`);
    else process.stdout.write(`${res.result.noop ? 'noop' : res.result.eventId ?? 'ok'} ${res.result.commandId}\n`);
    return 0;
  }
  throw new UsageError(`未知 promote 子命令：${sub}`);
}

function parseCsvList(values) {
  const out = [];
  for (const v of Array.isArray(values) ? values : values === undefined ? [] : [values]) {
    for (const part of String(v).split(',')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return out;
}

async function cmdMode(args) {
  const sub = args[0];
  const rest = args.slice(1);
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(
      '用法:\n  rsi mode list|show <name>|conflicts [--json]\n  rsi mode propose --action <activate|deactivate|create|extend|retire> [--modes a,b] [--name n --description d --extends a,b --tags t] --evidence <id>... [--reason t] [--json]\n  rsi mode register --name n --description d [--extends a,b] [--tags t] [--evidence id]... [--json]\n  rsi mode set --modes <a,b> | enable <m>... | disable <m>... | retire <name> [--reason t] [--json]\n仅终端：set/enable/disable（动作内退出 2）；模式默认自主，下一回合生效。\n',
    );
    return 0;
  }
  if (sub === 'list' || sub === 'show' || sub === 'conflicts') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home'], bool: ['--json'] });
    if (flags.help) return 0;
    const ws = cliWorkspace(flags);
    const info = readInfoStrict(ws);
    const { cfg, layer } = await readGlobalForCli(flags);
    const state = resolveModeState(info.events, cfg, { globalLayer: layer });
    const vetoed = [...vetoedModeNames(info.events)].sort();
    if (sub === 'conflicts') {
      const resolver = resolveToolCandidates({ workspaceEvents: info.events, globalLayer: layer, activeModes: state.activeModes, ws });
      const out = { activeModes: state.activeModes, conflicts: resolver.conflicts, unavailable: resolver.unavailable };
      if (flags.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      else if (resolver.conflicts.length === 0) process.stdout.write('无同名工具冲突\n');
      else for (const c of resolver.conflicts) process.stdout.write(`TOOL_NAME_CONFLICT name=${c.name} candidates=${c.candidates.map((x) => `${x.layer}@${x.version}`).join(',')}\n`);
      return 0;
    }
    if (sub === 'show') {
      if (flags._.length !== 1) throw new UsageError('mode show 需要且只接受一个模式名');
      const name = flags._[0];
      const def = state.catalog.byName.get(name);
      const hist = state.catalog.retired.find((r) => r.name === name);
      if (!def && !hist) {
        process.stderr.write(`找不到模式：${name}\n`);
        return 1;
      }
      const closure = state.catalog.closureOf(name);
      const out = {
        name,
        active: state.activeModes.includes(name),
        vetoed: vetoed.includes(name),
        definition: def ?? null,
        retired: hist ?? null,
        closure: closure ? [...closure] : null,
        packages: state.packages.filter((p) => p.name === name),
      };
      if (flags.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      else process.stdout.write(`${name} layer=${def?.layer ?? 'retired'} active=${out.active} vetoed=${out.vetoed} closure=${(out.closure ?? []).join(',')}\n`);
      return 0;
    }
    if (flags._.length > 0) throw new UsageError('mode list 不接受位置参数');
    const out = {
      activeModes: state.activeModes,
      rawModes: state.rawModes,
      undefinedModes: state.undefinedModes,
      retiredModes: state.retiredModes,
      vetoed,
      modes: state.definitions.map((d) => ({
        name: d.name,
        layer: d.layer,
        modeId: d.modeId,
        description: d.description,
        extends: d.extends,
        tags: d.tags,
        definitionSha256: d.definitionSha256,
        active: state.activeModes.includes(d.name),
        vetoed: vetoed.includes(d.name),
        closure: [...(state.catalog.closureOf(d.name) ?? new Set([d.name]))],
      })),
    };
    if (flags.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else {
      process.stdout.write(`activeModes=${out.activeModes.join(',') || '（无）'}\n`);
      for (const m of out.modes) process.stdout.write(`- ${m.name} layer=${m.layer} active=${m.active}${m.vetoed ? ' vetoed' : ''} closure=${m.closure.join(',')}\n`);
    }
    return 0;
  }
  if (sub === 'propose') {
    const flags = parseArgs(rest, {
      value: ['--workspace', '--config', '--rsi-home', '--action', '--name', '--description', '--reason', '--mode-id'],
      multi: ['--modes', '--extends', '--tags', '--evidence'],
      bool: ['--json'],
    });
    if (flags.help) return 0;
    if (flags._.length > 0) throw new UsageError('mode propose 不接受位置参数');
    const action = flags.action;
    if (!['activate', 'deactivate', 'create', 'extend', 'retire'].includes(action)) throw new UsageError('mode propose 需要 --action activate|deactivate|create|extend|retire');
    const modes = parseCsvList(flags.modes);
    const definition = flags.name !== undefined || flags.description !== undefined || flags.extends !== undefined || flags.tags !== undefined
      ? { name: flags.name, description: flags.description ?? '', extends: parseCsvList(flags.extends), tags: parseCsvList(flags.tags), layer: 'workspace' }
      : null;
    const payload = {
      action,
      modes,
      definition,
      modeId: flags.modeId ?? null,
      evidenceIds: Array.isArray(flags.evidence) ? flags.evidence : [],
      reason: flags.reason ?? null,
    };
    const ws = cliWorkspace(flags);
    if (inAction()) return submitAgentRequest(ws, 'mode.propose', payload, { json: flags.json });
    return submitHuman(ws, 'mode.propose', payload, { json: flags.json });
  }
  if (sub === 'register') {
    const flags = parseArgs(rest, {
      value: ['--workspace', '--config', '--rsi-home', '--name', '--description', '--reason'],
      multi: ['--extends', '--tags', '--evidence'],
      bool: ['--json'],
    });
    if (flags.help) return 0;
    if (flags._.length > 0) throw new UsageError('mode register 不接受位置参数');
    if (typeof flags.name !== 'string' || flags.name === '') throw new UsageError('mode register 需要 --name');
    if (typeof flags.description !== 'string') throw new UsageError('mode register 需要 --description');
    const extendsList = parseCsvList(flags.extends);
    const tags = parseCsvList(flags.tags);
    const ws = cliWorkspace(flags);
    if (inAction()) {
      return submitAgentRequest(ws, 'mode.propose', {
        action: 'create',
        modes: [],
        definition: { name: flags.name, description: flags.description, extends: extendsList, tags, layer: 'workspace' },
        modeId: null,
        evidenceIds: Array.isArray(flags.evidence) ? flags.evidence : [],
        reason: flags.reason ?? null,
      }, { json: flags.json });
    }
    return submitHuman(ws, 'mode.register', { name: flags.name, description: flags.description, extends: extendsList, tags, ...(flags.reason ? { reason: flags.reason } : {}) }, { json: flags.json });
  }
  if (sub === 'set' || sub === 'enable' || sub === 'disable') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--modes'], bool: ['--json'] });
    if (flags.help) return 0;
    let modes;
    if (sub === 'set') {
      if (flags._.length > 0) throw new UsageError('mode set 不接受位置参数');
      if (flags.modes === undefined) throw new UsageError('mode set 需要 --modes');
      modes = parseCsvList(flags.modes);
    } else {
      modes = [...parseCsvList(flags.modes), ...flags._];
      if (modes.length === 0) throw new UsageError(`mode ${sub} 需要至少一个模式名`);
    }
    const ws = cliWorkspace(flags);
    return submitHuman(ws, `mode.${sub}`, { modes }, { json: flags.json });
  }
  if (sub === 'retire') {
    const flags = parseArgs(rest, { value: ['--workspace', '--config', '--rsi-home', '--name', '--reason'], bool: ['--json'] });
    if (flags.help) return 0;
    const name = flags._[0] ?? flags.name;
    if (typeof name !== 'string' || name === '') throw new UsageError('mode retire 需要一个模式名');
    const ws = cliWorkspace(flags);
    if (inAction()) {
      return submitAgentRequest(ws, 'mode.propose', {
        action: 'retire',
        modes: [name],
        definition: { name },
        modeId: null,
        evidenceIds: [],
        reason: flags.reason ?? null,
      }, { json: flags.json });
    }
    return submitHuman(ws, 'mode.retire', { name, ...(flags.reason ? { reason: flags.reason } : {}) }, { json: flags.json });
  }
  throw new UsageError(`未知 mode 子命令：${sub}`);
}

async function cmdTools(args) {
  const flags = parseArgs(args, { value: ['--workspace', '--config', '--rsi-home', '--layer', '--at-seq'], multi: ['--mode'], bool: ['--json'] });
  if (flags.help) {
    process.stdout.write('用法: rsi tools [--json] [--mode <m>]... [--layer workspace|global] [--at-seq <n>]\n只读：按 activeModes/固定 globalLayer 解析工具（含 resolved/conflicts/unavailable）。\n');
    return 0;
  }
  if (flags._.length > 0) throw new UsageError('tools 不接受位置参数');
  const ws = cliWorkspace(flags);
  const info = readInfoStrict(ws);
  let { cfg, layer } = await readGlobalForCli(flags);
  let seqLimit = null;
  if (flags.atSeq !== undefined) {
    if (!/^\d+$/.test(String(flags.atSeq))) throw new UsageError('--at-seq 必须是非负整数');
    seqLimit = Number(flags.atSeq);
  }
  let events = info.events;
  if (seqLimit !== null) events = events.filter((e) => e.seq <= seqLimit);
  if (seqLimit !== null) {
    // 历史重算绑定该 run 启动时固定的 globalHead（pinHead），而不是当前全局头。
    const runEv = [...events].reverse().find((e) => e.type === 'run.started' && e.data?.globalHead);
    if (runEv?.data?.globalHead) {
      layer = loadGlobalLayer({
        rsiHome: cfg.rsiHome ?? rsiHomeForRead(flags),
        config: cfg,
        readOnly: true,
        pinHead: runEv.data.globalHead,
        readWaitMs: cfg.promotion?.readWaitMs ?? 3000,
      });
    }
  }
  const requestedModes = Array.isArray(flags.mode) && flags.mode.length > 0 ? parseCsvList(flags.mode) : null;
  const state = resolveModeState(events, cfg, { globalLayer: layer, ...(requestedModes ? { explicitActive: requestedModes } : {}) });
  const resolved = resolveToolCandidates({ workspaceEvents: events, globalLayer: layer, activeModes: state.activeModes, ws });
  let toolsOut = Object.values(resolved.tools);
  let conflicts = resolved.conflicts;
  if (flags.layer) {
    toolsOut = toolsOut.filter((t) => t.layer === flags.layer);
    conflicts = conflicts.filter((c) => c.candidates.some((x) => x.layer === flags.layer));
  }
  const out = {
    schema: 'rsi.tools/1',
    activeModes: state.activeModes,
    globalHead: layer.head,
    atSeq: seqLimit,
    tools: toolsOut,
    resolved: toolsOut,
    conflicts,
    unavailable: resolved.unavailable,
    candidates: resolved.candidates,
  };
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  for (const t of toolsOut) process.stdout.write(`${t.name}@${t.version} layer=${t.layer} modes=${(t.modes ?? []).join(',') || '-'}\n`);
  for (const c of conflicts) process.stdout.write(`TOOL_NAME_CONFLICT name=${c.name} candidates=${c.candidates.map((x) => `${x.layer}@${x.version}`).join(',')}\n`);
  return 0;
}

function eventBrief(ev) {
  const d = ev.data ?? {};
  switch (ev.type) {
    case 'session.started':
      return `goal=${firstLine(d.goal, 80)}`;
    case 'run.started':
      return `run=${ev.runId ?? '?'} model=${d.model ?? '?'} budget=${d.budget?.mode ?? 'limited'}`;
    case 'run.ended':
      return `status=${d.status}${d.reason ? ` reason=${firstLine(d.reason, 80)}` : ''}`;
    case 'model.response':
      return `turn=${d.turn ?? '?'} calls=${(d.toolCalls ?? []).map((c) => c.name).join(',') || '-'}`;
    case 'action.registered':
      return `tool=${d.tool ?? 'bash'} ${firstLine(d.args?.command ?? JSON.stringify(d.args ?? {}), 80)}`;
    case 'action.executed':
      return `tool=${d.tool ?? 'bash'} outcome=${d.outcome}${d.errorKind ? ` errorKind=${d.errorKind}` : ''}`;
    case 'action.rejected':
      return `reason=${firstLine(d.reason, 100)}`;
    case 'action.skipped':
      return `reason=${firstLine(d.reason, 100)}`;
    case 'expectation.evaluated':
      return `verdict=${d.verdict}`;
    case 'evidence.recorded':
      return `kind=${d.kind ?? '?'} ${firstLine(d.sourcePath ?? d.label ?? '', 80)}`;
    case 'human.hint':
      return `kind=${d.kind ?? '?'}${d.delivery ? ` delivery=${d.delivery}` : ''} ${firstLine(d.text, 80)}`;
    case 'human.command':
      return `kind=${d.kind ?? '?'}${d.result ? ` result=${d.result}` : ''}`;
    case 'session.closed':
      return `session=${d.sessionId ?? '?'} reason=${d.reason ?? ''}`;
    case 'plugin.enabled':
    case 'plugin.disabled':
    case 'plugin.rollback':
    case 'plugin.failed':
      return `plugin=${d.plugin ?? '?'} version=${d.version ?? d.toVersion ?? '?'}${d.reason ? ` reason=${d.reason}` : ''}`;
    case 'boot.digest':
      return `sha=${String(d.digestSha256 ?? '').slice(0, 23)}`;
    default:
      return '';
  }
}

async function cmdEvents(args) {
  const flags = parseArgs(args, {
    value: ['--workspace', '--config', '--rsi-home', '--after-seq', '--limit', '--tail', '--types', '--run', '--session'],
    bool: ['--json'],
  });
  if (flags.help) {
    process.stdout.write(
      '用法: rsi events [--workspace <dir>] [--json] [--after-seq N] [--limit N] [--tail N] [--types a,b] [--run <runId>] [--session <sessionId>]\n' +
        '只读事件流：不取锁、不创建 .rsi、不修尾；默认 limit 500（上限 2000）；--after-seq 严格大于 N；--tail N 取最后 N 条并按 seq 升序。\n',
    );
    return 0;
  }
  if (flags._.length > 0) throw new UsageError(`events 不接受位置参数：${flags._.join(' ')}`);
  const ws = path.resolve(flags.workspace ?? process.cwd());
  const dataDir = path.join(ws, '.rsi');
  const info = inspectLedger({ dir: dataDir });
  const afterSeq = flags.afterSeq !== undefined ? parseNonNegInt(flags.afterSeq, '--after-seq') : null;
  if (flags.limit !== undefined && parsePositiveInt(flags.limit, '--limit') > 2000) throw new UsageError('--limit 上限为 2000');
  const limit = flags.limit !== undefined ? parsePositiveInt(flags.limit, '--limit') : 500;
  const tail = flags.tail !== undefined ? parsePositiveInt(flags.tail, '--tail') : null;
  const types = typeof flags.types === 'string' ? new Set(flags.types.split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const baseJson = {
    schema: 'rsi.events/1',
    workspace: ws,
    exists: info.exists,
    ledgerId: info.ledgerId,
    afterSeq: afterSeq ?? 0,
    events: [],
    nextAfterSeq: afterSeq ?? 0,
    more: false,
    partialTail: info.droppedBytes > 0,
    head: info.head ? { seq: info.head.seq, hash: info.head.hash } : null,
  };
  if (info.errors.length > 0) {
    if (flags.json) process.stdout.write(`${JSON.stringify({ ...baseJson, error: info.errors[0] }, null, 2)}\n`);
    else process.stderr.write(`账本损坏：${info.errors[0]}\n`);
    return 1;
  }
  if (!info.exists) {
    if (flags.json) process.stdout.write(`${JSON.stringify(baseJson, null, 2)}\n`);
    else process.stdout.write('尚无账本\n');
    return 0;
  }
  let events = info.events;
  if (afterSeq !== null) events = events.filter((e) => e.seq > afterSeq);
  if (types) events = events.filter((e) => types.has(e.type));
  if (flags.run) events = events.filter((e) => e.runId === flags.run);
  if (flags.session) events = events.filter((e) => e.sessionId === flags.session);
  let more = false;
  if (tail !== null) {
    more = events.length > tail;
    events = events.slice(-tail);
  } else if (events.length > limit) {
    more = true;
    events = events.slice(0, limit);
  }
  events = [...events].sort((a, b) => a.seq - b.seq);
  const out = { ...baseJson, events, nextAfterSeq: events.length > 0 ? events[events.length - 1].seq : afterSeq ?? 0, more };
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  for (const ev of events) {
    const brief = eventBrief(ev);
    process.stdout.write(`${ev.seq} ${ev.type} ${ev.ts}${brief ? ` ${brief}` : ''}\n`);
  }
  return 0;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === '--help' || cmd === '-h') {
      process.stdout.write(USAGE);
      return 0;
    }
    if (cmd === '--version' || cmd === '-v' || cmd === '-V') {
      process.stdout.write(`${readVersion()}\n`);
      return 0;
    }
    // 帮助拦截放在 dispatch 之前：`rsi <子命令...> -h|--help` 与 `rsi help <子命令...>` 统一走同一份
    // 只读帮助注册表；不触发配置加载、连接测试、锁或任何账本/请求副作用。
    if (cmd === 'help') {
      const text = resolveHelpByPath(argv.slice(1));
      process.stdout.write(text ?? USAGE);
      return 0;
    }
    const helpText = resolveHelpForArgv(argv);
    if (helpText) {
      process.stdout.write(helpText);
      return 0;
    }
    if (cmd === 'run') return await cmdRun(rest);
    if (cmd === 'status') return await cmdStatus(rest);
    if (cmd === 'verify') return await cmdVerify(rest);
    if (cmd === 'ledger') return await cmdLedger(rest);
    if (cmd === 'tool') return await cmdTool(rest);
    if (cmd === 'intent') return await cmdIntent(rest);
    if (cmd === 'claim') return await cmdClaim(rest);
    if (cmd === 'experience') return await cmdExperience(rest);
    if (cmd === 'recall') return await cmdRecall(rest);
    if (cmd === 'doc') return await cmdDoc(rest);
    if (cmd === 'boot') return await cmdBoot(rest);
    if (cmd === 'prompt') return await cmdPrompt(rest);
    if (cmd === 'memory') return await cmdMemory(rest);
    if (cmd === 'audit') return await cmdAudit(rest);
    if (cmd === 'veto') return await cmdVeto(rest);
    if (cmd === 'stop') return await cmdStop(rest);
    if (cmd === 'promote') return await cmdPromote(rest);
    if (cmd === 'global') return await cmdGlobal(rest);
    if (cmd === 'mode') return await cmdMode(rest);
    if (cmd === 'tools') return await cmdTools(rest);
    if (cmd === 'setup') return await cmdSetup(rest);
    if (cmd === 'config') return await cmdConfig(rest);
    if (cmd === 'events') return await cmdEvents(rest);
    if (cmd === 'plugin') return await cmdPlugin(rest);
    if (cmd === 'tui') return await cmdTui(rest);
    if (cmd === 'fork') return await cmdFork(rest, { loadConfig });
    if (cmd === 'submit') {
      const kind = rest[0];
      const tail = rest.slice(1);
      if (kind === 'claim') return cmdClaim(['add', ...tail]);
      if (kind === 'intent') return cmdIntent(['create', ...tail]);
      if (kind === 'experience') return cmdExperience(['submit', ...tail]);
      throw new UsageError('submit 只接受 claim|intent|experience');
    }
    process.stderr.write(`错误: 未知命令 ${JSON.stringify(cmd)}\n\n${USAGE}`);
    return 2;
  } catch (err) {
    if (typeof err?.exitCode === 'number') {
      process.stderr.write(`错误: ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof UsageError || err?.code === 'USAGE') {
      process.stderr.write(`用法错误: ${err.message}\n`);
      return 2;
    }
    if (err?.code === 'LOCK_HELD' || err?.name === 'LockHeldError') {
      process.stderr.write(`错误: ${err.message}\n`);
      return 3;
    }
    if (err?.code === 'GLOBAL_LOCK_BUSY' || err?.name === 'GlobalLockBusyError') {
      process.stderr.write(`全局锁忙，请稍后重试：${err.message}\n`);
      return 3;
    }
    process.stderr.write(`错误: ${err?.message ?? String(err)}\n`);
    return 1;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return entry === self;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}

export { cmdRun, cmdStatus, cmdVerify, cmdLedger, collectStatus, loadConfig };
