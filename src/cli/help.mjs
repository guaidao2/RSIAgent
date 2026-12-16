// CLI 子命令帮助注册表：`rsi <子命令...> -h|--help` 与 `rsi help <子命令...>` 的统一入口。
// 只做纯文本查找与格式化，不读账本、不加载配置、不触发连接测试；由 rsi.mjs 在 dispatch 前统一拦截。
// 选项必须与各命令 parseArgs 的实际接收一致，不要在这里编造未实现的 flag。
import { DOC_TOPICS } from '../kernel/doc.mjs';

const WS = ['--workspace <dir>', '工作区根目录（默认当前工作目录或 RSI_WORKSPACE）'];
const CFG = ['--config <file>', '配置文件（默认取 RSI_CONFIG；与 <RSI_HOME>/config.json 合并）'];
const HOME = ['--rsi-home <dir>', '全局层/配置目录（默认 RSI_HOME 或用户主目录下 .rsi）'];
const JSON_OPT = ['--json', '输出机器可读 JSON'];
const HELP_OPT = ['-h, --help', '显示本帮助并退出（退出码 0；不写账本、不创建 .rsi）'];

/** 注册表：key 为空格分隔的命令路径（如 "tool list"）。 */
const HELP = new Map();

function add(path, def) {
  HELP.set(path, def);
}

function formatHelp(def) {
  if (def.aliasOf) {
    const target = HELP.get(def.aliasOf);
    if (target) {
      const base = formatHelp(target);
      const extra = [`别名: ${def.aliasOf === 'claim add' ? 'rsi submit claim = rsi claim add' : def.aliasOf === 'intent create' ? 'rsi submit intent = rsi intent create' : def.aliasOf === 'experience submit' ? 'rsi submit experience = rsi experience submit' : `等价于 rsi ${def.aliasOf}`}`];
      if (def.note) extra.push(def.note);
      return `${base}\n${extra.join('\n')}\n`;
    }
  }
  const lines = [];
  for (const u of [].concat(def.usage ?? [])) lines.push(`用法: ${u}`);
  if (def.summary) lines.push(`说明: ${def.summary}`);
  if (Array.isArray(def.subcommands) && def.subcommands.length > 0) {
    lines.push('子命令:');
    const w = Math.max(...def.subcommands.map(([n]) => String(n).length));
    for (const [n, d] of def.subcommands) lines.push(`  ${String(n).padEnd(w)}  ${d}`);
  }
  if (Array.isArray(def.args) && def.args.length > 0) {
    lines.push('参数:');
    const w = Math.max(...def.args.map(([n]) => String(n).length));
    for (const [n, d] of def.args) lines.push(`  ${String(n).padEnd(w)}  ${d}`);
  }
  if (Array.isArray(def.options) && def.options.length > 0) {
    lines.push('选项:');
    const w = Math.min(40, Math.max(20, ...def.options.map(([f]) => String(f).length)));
    for (const [flag, desc] of def.options) {
      const f = String(flag);
      if (f.length + 2 <= w) lines.push(`  ${f.padEnd(w)}  ${desc}`);
      else {
        lines.push(`  ${f}`);
        lines.push(`${' '.repeat(w + 2)}  ${desc}`);
      }
    }
  }
  if (Array.isArray(def.notes) && def.notes.length > 0) {
    lines.push('说明补充:');
    for (const n of def.notes) lines.push(`  - ${n}`);
  }
  if (Array.isArray(def.examples) && def.examples.length > 0) {
    lines.push('示例:');
    for (const e of def.examples) lines.push(`  ${e}`);
  }
  if (def.exitCodes) lines.push(`退出码: ${def.exitCodes}`);
  return `${lines.join('\n')}\n`;
}

function treeHasPrefix(prefix) {
  if (prefix.length === 0) return true;
  for (const key of HELP.keys()) {
    const parts = key.split(' ');
    if (prefix.length <= parts.length && prefix.every((p, i) => parts[i] === p)) return true;
  }
  return false;
}

function prefixHelp(prefix) {
  if (prefix.length === 0) return null;
  const key = prefix.join(' ');
  const direct = new Map();
  for (const k of HELP.keys()) {
    if (!k.startsWith(`${key} `)) continue;
    const rest = k.slice(key.length + 1).split(' ');
    if (!direct.has(rest[0])) direct.set(rest[0], rest.length === 1 ? '' : rest.slice(1).join(' '));
  }
  if (direct.size === 0) return null;
  const subs = [...direct.entries()].map(([name, tail]) => [name, tail ? `（含 ${tail}）` : '']);
  return formatHelp({
    usage: `rsi ${key} <子命令> [选项]`,
    summary: '该命令带有子命令；使用 -h|--help 查看具体子命令帮助。',
    subcommands: subs,
    options: [WS, CFG, HOME, JSON_OPT, HELP_OPT],
  });
}

/** 根据命令路径 token（如 ["tool","list"]）解析帮助文本；无法识别返回 null。 */
export function resolveHelpByPath(tokens) {
  let path = [];
  for (const tok of tokens ?? []) {
    if (typeof tok !== 'string' || tok.startsWith('-')) break;
    const cand = [...path, tok];
    if (!treeHasPrefix(cand)) break;
    path = cand;
  }
  if (path.length === 0) return null;
  const key = path.join(' ');
  if (HELP.has(key)) return formatHelp(HELP.get(key));
  return prefixHelp(path);
}

function hasHelpFlag(argv) {
  return (argv ?? []).some((a) => typeof a === 'string' && (a === '-h' || a === '--help' || a.startsWith('--help=')));
}

/** 对完整 argv（含命令）做帮助拦截：仅当存在 -h/--help 且能识别命令路径时返回帮助文本。 */
export function resolveHelpForArgv(argv) {
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) return null;
  if (!hasHelpFlag(list)) return null;
  const first = list[0];
  if (typeof first !== 'string' || first.startsWith('-')) return null;
  const pathTokens = [first];
  for (const tok of list.slice(1)) {
    if (typeof tok !== 'string' || tok.startsWith('-')) break;
    pathTokens.push(tok);
  }
  return resolveHelpByPath(pathTokens);
}

// ---------------------------------------------------------------------------
// 顶层命令
// ---------------------------------------------------------------------------

const RUN_OPTIONS = [
  ['--goal <文本>', '目标（新建会话必填）'],
  ['--continue', '沿用最近会话（或 --session 指定会话）的 goal 与历史 hint'],
  ['--session <id>', '指定会话 ID'],
  ['--hint <文本>', '追加一条人类提示，可重复使用'],
  ['--kind <类型>', 'hint 类型：directive（默认）| constraint | correction | info（--hint-kind 的旧写法）'],
  ['--hint-kind <类型>', 'hint 类型：directive | constraint | correction | info（优先于 --kind）'],
  ['--persistence <范围>', 'hint 持久化：session（默认）| workspace'],
  ['--provider <名称>', '模型协议：openai-compatible（默认）| anthropic'],
  ['--model <名称>', '模型名（默认取配置或环境变量 RSI_MODEL）'],
  ['--base-url <url>', '接口基地址（默认取配置或环境变量 RSI_MODEL_BASE_URL）'],
  ['--api-key-env <VAR>', '密钥所在环境变量名（默认 RSI_MODEL_KEY）'],
  ['--anthropic-version <版本>', 'Anthropic 协议版本（默认 2023-06-01）'],
  ['--max-turns <N>', '最大模型回合数（默认 40）'],
  ['--max-actions <N>', '最大动作数（默认 100）'],
  ['--wall-clock-ms <N>', '墙钟上限毫秒（默认 7200000）'],
  ['--budget-mode <m>', '预算模式：limited（默认）| unlimited | infinite（落盘归一为 unlimited）'],
  ['--model-stream <on|off>', '模型流式调用（默认 on）'],
  ['--model-stream-fallback <on|off>', '仅 stream_unsupported 时允许一次非流式回退'],
  ['--model-connect-timeout-ms <n>', '连接/响应头超时（默认 30000）'],
  ['--model-idle-timeout-ms <n>', '流响应体空闲超时（默认 60000；0=关闭）'],
  ['--model-total-timeout-ms <n>', '单次尝试可选总超时（默认 0=关闭，含生成时间）'],
  ['--model-retry-max-attempts <n>', '首次之外最大重试次数（默认 3；0=不重试）'],
  ['--no-model-retry', '不重试（等价 maxAttempts=0）'],
  ['--model-fallback <on|off>', '启用/关闭配置中的 provider fallback'],
  ['--context-window <N>', '模型上下文窗口（默认取模型能力，未知模型 1,000,000）'],
  ['--allow-kernel-drift', '人工确认内核清单漂移后继续启动（写 kernel.integrity.override:true 留痕）'],
  ['--mode <名称>', '显式启动模式集合（可重复；下一回合生效）'],
  ['--m1a-config <file>', 'M1a 工具闭环配置覆盖文件'],
  [WS[0], WS[1]],
  [CFG[0], CFG[1]],
  [HOME[0], HOME[1]],
  ['--fork-child <id>', '内部使用：由 fork 协调器注入的子运行标识'],
  HELP_OPT,
];

add('run', {
  usage: ['rsi run --goal "<目标>" [选项]', 'rsi run --continue [--session <id>] [选项]'],
  summary: '启动或续跑一次 agent run。模型、预算、提示与启动模式可由配置与命令行共同决定；命令行优先级最高。',
  options: RUN_OPTIONS,
  notes: ['被帮助时不需要模型/key，也不会创建 .rsi。', '动作内（RSI_ACTION_ID 非空）禁止调用 run，避免第二个账本写者。'],
  examples: ['rsi run --goal "修复测试" --model gpt-4o', 'rsi run --continue --session ses-... --hint "继续"'],
  exitCodes: '0 正常；1 运行失败/校验失败；2 用法错误/缺配置/缺 key；3 已有内核锁。',
});

add('setup', {
  usage: 'rsi setup [选项]',
  summary: '交互式配置向导；非交互模式按参数校验配置、做连接测试并原子写入 <RSI_HOME>/config.json（0600），绝不写账本。',
  options: [
    ['--non-interactive', '不提问；缺少必填项报错'],
    ['--provider <p>', 'openai-compatible（默认）| anthropic'],
    ['--base-url <url>', '接口 baseUrl'],
    ['--model <name>', '模型名'],
    ['--api-key-env <NAME>', '只写环境变量名（要求当前进程该变量非空）'],
    ['--api-key-stdin', '从 stdin 读一行密钥写入配置文件（与 --api-key-env 互斥）'],
    ['--context-window <N>', '默认 1,000,000（未给也显式落盘）'],
    ['--max-output-tokens <N>', '默认 64,000（未给也显式落盘）'],
    ['--budget-mode <m>', 'limited|unlimited|infinite（infinite 归一 unlimited）；未给不写 budget.mode'],
    ['--test-connection', '非交互默认执行连接测试'],
    ['--no-test', '跳过连接测试（不绕过凭据可用性检查）'],
    [HOME[0], '写入 <RSI_HOME>/config.json（RSI_HOME 环境变量）'],
    ['--json', '成功时输出一行 setup.result（无密钥）'],
    HELP_OPT,
  ],
  notes: ['交互模式支持行编辑/历史（←/→、Home/End、Backspace/Delete、Ctrl+A/E/U/W）；Ctrl-C 取消退出 130。'],
  examples: ['rsi setup', 'rsi setup --non-interactive --provider openai-compatible --model gpt-4o --base-url https://api.example.com/v1 --api-key-env RSI_MODEL_KEY'],
  exitCodes: '0 成功；1 连接测试失败；2 参数/配置/缺凭据；130 取消。',
});

add('tui', {
  usage: 'rsi tui [--workspace <dir>] [--color auto|never|always] [--snapshot] [--width N] [--height N]',
  summary: '打开终端 UI（会话优先视图 + 底部输入框）。默认恢复最近未关闭、非 fork 会话；Tab 打开“总面板”（会话/动作/工具/证据/文明层/待处理/Fork/插件一屏全览），再按 Tab 或 Esc 回会话流。',
  options: [
    ['--snapshot', '只渲染一帧后退出（无 ANSI、不写 human 命令、不写账本）；--width/--height 默认 120×40'],
    ['--color <auto|never|always>', '颜色模式（默认 auto）'],
    ['--width <N>', '快照/覆盖终端列数'],
    ['--height <N>', '快照/覆盖终端行数'],
    ['--after-seq <N>', '从指定 seq 之后增量读取事件'],
    ['--now <ISO>', '固定当前时间（快照可复现）'],
    ['--plugin <name>@<version>', '预览指定 stable/trial/builtin UI 版本（不写账本；不接受 candidate）'],
    ['--session <id>', '显式恢复指定未关闭会话；--new 跳过默认恢复'],
    ['--new', '忽略默认恢复，从新会话开始'],
    ['--no-host', '不启动受信控制 host（仅界面；启动类 human 命令保持 pending）'],
    ['--tab <overview|actions|events|sessions|civilization|tools|boot|fork|plugins|settings>', '直接打开单一面板（overview 为总面板）；交互中数字键 1-0 同样切换'],
    ['--filter <文本>', '按动作文本预过滤'],
    ['--workspace <dir>', '工作区根目录（默认 RSI_WORKSPACE 或当前目录）'],
    ['--rsi-home <dir>', '全局层目录（默认 RSI_HOME 或用户主目录下 .rsi）'],
    ['--config <file>', '配置文件（默认 RSI_CONFIG）'],
    HELP_OPT,
  ],
  notes: [
    '鼠标：左键点击 tab 标签/分区标题/关闭按钮/输入框/确认按钮；滚轮滚动；Shift+拖拽交给终端选择复制。',
    '面板聚焦时按 / 回到输入框并预填 “/”，直接输入斜杠命令（/new、/sessions、/budget、/help 等）；过滤改用 f。',
    'Ctrl-C 运行中停止当前 run（不退出 TUI），空闲有输入清空、空闲空输入双击退出；/exit 只退界面。',
  ],
  examples: ['rsi tui', 'rsi tui --workspace . --snapshot --width 120 --height 40 --color never'],
  exitCodes: '0 正常退出；1 读取/启动失败；75 重载 UI（内部）；130 取消/中断。',
});

add('status', {
  usage: 'rsi status [--workspace <dir>] [--config <file>] [--rsi-home <dir>] [--session <id>] [--json] [--boot]',
  summary: '只读查看工作区账本摘要；不获取写锁、不修复残行、不创建 .rsi；账本链损坏时退出 1。',
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--session <id>', '指定会话（只读）；不存在时 latestSession 为 null'],
    ['--json', '输出机器可读 JSON（只读，不写账本、不创建 .rsi）'],
    ['--boot', '附带最近 boot digest 文本'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 账本损坏/读取失败；2 用法错误。',
});

add('events', {
  usage: 'rsi events [--workspace <dir>] [--json] [--after-seq N] [--limit N] [--tail N] [--types a,b] [--run <runId>] [--session <sessionId>]',
  summary: '只读事件流：不取锁、不创建 .rsi、不修尾。默认 limit 500（上限 2000）；--after-seq 严格大于 N；--tail N 取最后 N 条并按 seq 升序。',
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    ['--after-seq <N>', '只取 seq 严格大于 N 的事件'],
    ['--limit <N>', '最多返回 N 条（默认 500，上限 2000）'],
    ['--tail <N>', '取最后 N 条（按 seq 升序返回）'],
    ['--types <a,b>', '按逗号分隔的事件类型过滤'],
    ['--run <runId>', '只取指定 run'],
    ['--session <sessionId>', '只取指定会话'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 账本损坏；2 用法错误。',
});

add('recall', {
  usage: [
    'rsi recall [<关键词>...] [--kind experience|claim|tool|memory|event|action|all] [--layer workspace|global|all]',
    '           [--mode <m>]... [--all-modes] [--tool <name>] [--error-sig <sig>] [--since <iso>] [--until <iso>] [--id <id>] [--limit N] [--json]',
  ],
  summary: '只读、有界、确定性的记忆/经验/事件召回；无向量库。空结果退出 0 并打印“无结果”。',
  options: [
    [WS[0], WS[1]],
    ['--kind <类型>', 'experience|claim|tool|memory|event|action|all'],
    ['--layer <层>', 'workspace|global|all'],
    ['--mode <m>', '按模式过滤，可重复'],
    ['--all-modes', '忽略当前 activeModes 过滤'],
    ['--tool <name>', '按工具名过滤'],
    ['--error-sig <sig>', '按错误签名过滤'],
    ['--since <iso>', '时间下界（ISO）'],
    ['--until <iso>', '时间上界（ISO）'],
    ['--id <id>', '按对象 id 精确查找'],
    ['--limit <N>', '返回条数上限（正整数）'],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常（含空结果）；1 账本/全局层读取失败；2 用法错误。',
});

const DOC_TOPIC_LIST = Object.keys(DOC_TOPICS).join(', ');

add('doc', {
  usage: 'rsi doc [topic] [--json] [--max-bytes N]',
  summary: '只读按需文档；不写账本、不进自动上下文、不读 docs/；无 topic 返回 index（全部 topic 与一行摘要）。',
  args: [['[topic]', `主题（可选）：${DOC_TOPIC_LIST}, topics`]],
  options: [
    ['--json', '输出机器可读 JSON'],
    ['--max-bytes <N>', '正文最大字节数（默认 8192，需为正整数）'],
    HELP_OPT,
  ],
  examples: ['rsi doc', 'rsi doc bash --json --max-bytes 2048'],
  exitCodes: '0 正常；2 用法错误/未知 topic。',
});

add('boot', {
  usage: 'rsi boot [--workspace <dir>] [--session <id>] [--json]',
  summary: '只读预演下一次 boot digest；不写任何事件、不创建 .rsi。',
  options: [
    [WS[0], WS[1]],
    ['--session <id>', '指定会话；不存在退出 2'],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 账本/全局层损坏；2 用法错误/未知会话。',
});

add('audit', {
  usage: 'rsi audit <intent|change|verification|tool|claim|experience id 或 requestId 或 fork/merge id> [--workspace <dir>] [--json]',
  summary: '按账本顺序输出关联事件与因果摘要；找不到/歧义/坏链退出 1。只读。',
  args: [['<id>', '要回溯的对象 id（如 int-...、chg-...、cl-...、exp-...、req-...、frk-...、mrg-...、工具名/模式名）']],
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 找不到/读取失败；2 用法错误。',
});

add('veto', {
  usage: 'rsi veto (--change <id>|--tool <name>|--intent <id>|--promotion <prm-id>|--experience <exp-id>|--mode <name>|--mode-proposal <mpr-id>|--fork <id>|--merge <id>) --reason <t>',
  summary: '写人类 veto 命令到 .rsi/human/，下一个边界生效；动作内拒绝。',
  options: [
    [WS[0], WS[1]],
    ['--change <id>', '否决一个 change'],
    ['--tool <name>', '否决一个工具'],
    ['--intent <id>', '否决一个 intent'],
    ['--promotion <prm-id>', '否决一次晋升'],
    ['--experience <exp-id>', '否决一条经验'],
    ['--mode <name>', '否决一个模式'],
    ['--mode-proposal <mpr-id>', '否决一个模式提案'],
    ['--fork <id>', '否决一个 fork'],
    ['--merge <id>', '否决一次合并'],
    ['--reason <t>', '原因（必填）'],
    HELP_OPT,
  ],
  notes: ['目标选项必须且只能指定一个。'],
  exitCodes: '0 已写 queue 命令；1 写入失败；2 用法错误。',
});

add('stop', {
  usage: 'rsi stop [--workspace <dir>]',
  summary: '写人类 stop 命令；动作执行中约 250ms 内中止当前动作，否则下一个边界生效；动作内拒绝。',
  options: [[WS[0], WS[1]], HELP_OPT],
  exitCodes: '0 已写 queue 命令；1 写入失败；2 用法错误。',
});

add('tools', {
  usage: 'rsi tools [--json] [--mode <m>]... [--layer workspace|global] [--at-seq <n>]',
  summary: '只读：按 activeModes/固定 globalLayer 解析工具（含 resolved/conflicts/unavailable）。',
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    ['--mode <m>', '以显式模式集合解析（可重复，也接受逗号分隔）'],
    ['--layer <workspace|global>', '只显示指定层的工具/冲突'],
    ['--at-seq <n>', '按历史 seq 时点重算（固定该时点的 globalHead）'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 账本读取失败；2 用法错误。',
});

// ---------------------------------------------------------------------------
// verify / ledger
// ---------------------------------------------------------------------------

add('verify', {
  usage: [
    'rsi verify [--workspace <dir>] [--full]',
    'rsi verify --write-manifest    （仅终端）按仓库当前文件重算 manifest.json',
    'rsi verify plan ... | rsi verify list | rsi verify show <verificationId>',
  ],
  summary: '全链校验账本（hash/prevHash/seq/id/信封契约），失败退出 1；不修复、不写文件。',
  subcommands: [
    ['plan', '预登记验证计划'],
    ['list', '只读列出验证 plan/run/verdict 聚合'],
    ['show', '只读查看单个验证'],
  ],
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--full', '输出更完整的校验信息'],
    ['--write-manifest', '按仓库当前文件重算 manifest.json（仅终端；动作内退出 2）'],
    HELP_OPT,
  ],
  exitCodes: '0 校验通过；1 校验失败；2 用法错误。',
});

add('verify plan', {
  usage: 'rsi verify plan --intent <id> (--tool <name>|--prompt <section>|--plugin <name>) --mode <oracle|trial> [--suite <suiteId>] [--oracle-config <file>]',
  summary: '预登记验证计划（suite 哈希/基线/判据/上限由内核冻结）；只写请求。',
  options: [
    ['--workspace <dir>', WS[1]],
    ['--intent <id>', 'intent id（必填）'],
    ['--tool <name>', '验证目标：工具'],
    ['--prompt <section>', '验证目标：提示词 section'],
    ['--plugin <name>', '验证目标：UI 插件'],
    ['--mode <oracle|trial>', '验证模式（必填）'],
    ['--suite <suiteId>', '验证套件 id'],
    ['--oracle-config <file>', '携带 oracle 定义（工作区内文件：完整 m1a 配置/oracles 数组/单条 oracle），内核校验并冻结哈希；人工配置同名优先'],
    HELP_OPT,
  ],
  notes: [
    '--tool、--prompt、--plugin 必须且只能指定一个。',
    '--oracle-config 可让 agent 自助登记 oracle，无需人工写 RSI_M1A_CONFIG；套件 kind 必须与目标一致（tool/prompt/ui）。',
    '未指定 --suite 时，--oracle-config 文件必须只含一个套件（或多套件用 --suite 选择）；人工配置同名 suiteId 优先于请求自带。',
  ],
  exitCodes: '0 已写请求；2 用法错误。',
});

for (const sub of ['list', 'show']) {
  add(`verify ${sub}`, {
    usage: sub === 'list' ? 'rsi verify list [--workspace <dir>] [--json]' : 'rsi verify show <verificationId> [--workspace <dir>] [--json]',
    summary: sub === 'list' ? '只读列出验证 plan/run/verdict 聚合。' : '只读查看单个验证计划/运行/裁决。',
    args: sub === 'show' ? [['<verificationId>', '验证 id']] : undefined,
    options: [['--workspace <dir>', WS[1]], ['--json', '机器可读 JSON'], HELP_OPT],
    exitCodes: '0 正常；1 找不到/读取失败；2 用法错误。',
  });
}

add('ledger', {
  usage: 'rsi ledger head [--workspace <dir>]',
  summary: '只读查看账本头（head.seq/hash、ledgerId、事件数、残尾字节）。',
  subcommands: [['head', '显示账本头与摘要']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], HELP_OPT],
  exitCodes: '0 正常；1 无账本头/账本损坏；2 用法错误。',
});

add('ledger head', {
  usage: 'rsi ledger head [--workspace <dir>] [--config <file>] [--rsi-home <dir>]',
  summary: '只读显示当前账本头；不修复、不写文件。',
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], HELP_OPT],
  exitCodes: '0 正常；1 无账本头/账本损坏；2 用法错误。',
});

// ---------------------------------------------------------------------------
// tool / intent / claim / experience / prompt / memory
// ---------------------------------------------------------------------------

add('tool', {
  usage: 'rsi tool <publish|list|show|rollback|retire> ...',
  summary: 'M1a 工具闭环：staging 发布、只读状态、回滚/退休（动作内写请求，终端写人类命令）。',
  subcommands: [
    ['publish', '发布 staging 草稿（manifest 决定 intent）'],
    ['list', '只读列出工具版本/状态'],
    ['show', '查看某个工具的版本、manifest 与健康状态'],
    ['rollback', '回滚到指定/上一稳定版本'],
    ['retire', '退休某个工具版本'],
  ],
  options: [['--workspace <dir>', WS[1]], ['--json', '部分只读子命令支持'], HELP_OPT],
  notes: ['具体选项见 rsi tool <子命令> --help。'],
});

add('tool publish', {
  usage: 'rsi tool publish <name> <version>',
  summary: '扫描 .rsi/staging/tools/<name>/<version>/ 并提交发布请求（不等 ack）。',
  args: [['<name>', '工具名'], ['<version>', '版本号']],
  options: [['--workspace <dir>', WS[1]], HELP_OPT],
  exitCodes: '0 已写请求；2 用法错误。',
});

add('tool list', {
  usage: 'rsi tool list [--workspace <dir>] [--json]',
  summary: '只读列出版本/active/previousStable/quarantine 状态。',
  options: [['--workspace <dir>', WS[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；1 账本读取失败；2 用法错误。',
});

add('tool show', {
  usage: 'rsi tool show <name> [--version <v>] [--json]',
  summary: '显示 description/args/exitCodes、版本状态、previousStable、health/quarantine。',
  args: [['<name>', '工具名']],
  options: [['--workspace <dir>', WS[1]], ['--version <v>', '指定版本；默认 active 或最新版本'], ['--json', '机器可读 JSON（含 manifest）'], HELP_OPT],
  exitCodes: '0 正常；1 找不到工具/版本；2 用法错误。',
});

for (const sub of ['rollback', 'retire']) {
  add(`tool ${sub}`, {
    usage: `rsi tool ${sub} <name> [选项]`,
    summary: sub === 'rollback' ? '请求/写入回滚人类命令；动作内提交请求，终端写 .rsi/human/。' : '请求/写入退休人类命令；动作内提交请求，终端写 .rsi/human/。',
    args: [['<name>', '工具名']],
    options: [
      ['--workspace <dir>', WS[1]],
      ...(sub === 'rollback' ? [['--to <ver>', '目标版本（默认 previousStable）']] : [['--version <v>', '要退休的版本']]),
      ['--reason <t>', '原因'],
      ['--mode-set', 'M1d：模式绑定消歧/指定模式集'],
      HELP_OPT,
    ],
    notes: ['--mode-set 与 --to/--version 的语义以当前实现为准（rollback 需 --to 或 --mode-set 消歧多个 active 绑定）。'],
    exitCodes: '0 已写请求/命令；1 写入失败；2 用法错误。',
  });
}

add('intent', {
  usage: 'rsi intent <create|list|show> ...',
  summary: 'M1a intent：创建/查看意图（只写请求或只读）。',
  subcommands: [
    ['create', '基于已有事件/人类提示创建 intent 请求'],
    ['list', '只读列出 intent'],
    ['show', '只读查看单个 intent'],
  ],
  options: [['--workspace <dir>', WS[1]], ['--json', '只读子命令输出 JSON'], HELP_OPT],
});

add('intent create', {
  usage: 'rsi intent create --title <t> --trigger <expectation_violated|repeated_error|human_hint|human_veto> --ref <id>... [--statement <s>]',
  summary: '触发源必须由账本内已有事件满足；只写请求。',
  options: [
    ['--workspace <dir>', WS[1]],
    ['--title <t>', '意图标题（必填）'],
    ['--trigger <类型>', 'expectation_violated|repeated_error|human_hint|human_veto（必填）'],
    ['--ref <id>', '触发源引用事件 id，至少一个，可重复'],
    ['--statement <s>', '意图陈述'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求；2 用法错误。',
});

for (const sub of ['list', 'show']) {
  add(`intent ${sub}`, {
    usage: sub === 'list' ? 'rsi intent list [--workspace <dir>] [--json]' : 'rsi intent show <intentId> [--workspace <dir>] [--json]',
    summary: sub === 'list' ? '只读列出 intent。' : '只读查看单个 intent。',
    args: sub === 'show' ? [['<intentId>', 'intent id']] : undefined,
    options: [['--workspace <dir>', WS[1]], ['--json', '机器可读 JSON'], HELP_OPT],
    exitCodes: '0 正常；1 找不到；2 用法错误。',
  });
}

add('claim', {
  usage: 'rsi claim <add|list|show> ...',
  summary: 'M1a claim：记录/查看声明（引用证据与动作）。',
  subcommands: [
    ['add', '提交 claim 请求'],
    ['list', '只读列出 claim'],
    ['show', '只读查看单个 claim'],
  ],
  options: [['--workspace <dir>', WS[1]], ['--json', '只读子命令输出 JSON'], HELP_OPT],
});

add('claim add', {
  usage: 'rsi claim add --text <t> [--evidence <evidenceId>]... [--action <actionId>]... [--intent <id>] [--confidence <0..1>]',
  summary: '证据/动作引用必须有效；只写请求。',
  options: [
    ['--workspace <dir>', WS[1]],
    ['--text <t>', '声明文本（必填）'],
    ['--evidence <id>', '证据 id，可重复'],
    ['--action <id>', '动作 id，可重复'],
    ['--intent <id>', '关联 intent'],
    ['--confidence <0..1>', '置信度（0..1）'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求；2 用法错误。',
});

for (const sub of ['list', 'show']) {
  add(`claim ${sub}`, {
    usage: sub === 'list' ? 'rsi claim list [--workspace <dir>] [--json]' : 'rsi claim show <claimId> [--workspace <dir>] [--json]',
    summary: sub === 'list' ? '只读列出 claim。' : '只读查看单个 claim。',
    args: sub === 'show' ? [['<claimId>', 'claim id']] : undefined,
    options: [['--workspace <dir>', WS[1]], ['--json', '机器可读 JSON'], HELP_OPT],
    exitCodes: '0 正常；1 找不到；2 用法错误。',
  });
}

add('experience', {
  usage: 'rsi experience <record|submit|list|show|retire> ...',
  summary: '经验记录与检索（M1a/M1b 共用入口；record 与 submit 输出形式略有差异）。',
  subcommands: [
    ['record', '记录经验（动作内请求/终端人类命令）'],
    ['submit', '兼容 M1a 的别名：只写 experience.submit 请求'],
    ['list', '只读列出经验状态投影'],
    ['show', '只读查看经验正文/证据/取代链'],
    ['retire', '退休/标记经验（动作内请求/终端人类命令）'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], JSON_OPT, HELP_OPT],
});

const EXPERIENCE_RECORD_OPTIONS = [
  ['--workspace <dir>', WS[1]],
  ['--title <t>', '标题（必填）'],
  ['--text <t>', '正文（必填）'],
  ['--kind <recipe|pitfall>', '经验类型（必填）'],
  ['--evidence <id>', '证据引用，至少一个，可重复'],
  ['--claim <id>', '关联 claim，可重复'],
  ['--change <id>', '关联 change'],
  ['--intent <id>', '关联 intent'],
  ['--verification <id>', '关联 verification，可重复'],
  ['--tag <t>', '标签，可重复'],
  ['--mode <m>', '适用模式，可重复'],
  ['--supersedes <expId>', '取代的旧经验，可重复'],
  ['--inject <normal|index-only>', '注入方式'],
  ['--tool <n>', '关联工具名'],
  ['--tool-version <v>', '关联工具版本'],
  [CFG[0], CFG[1]],
  [HOME[0], HOME[1]],
  ['--json', '机器可读 JSON'],
  HELP_OPT,
];

add('experience record', {
  usage: 'rsi experience record --title <t> --text <t> --kind <recipe|pitfall> --evidence <id>... [其它引用]',
  summary: '至少需要一条有效证据；动作内写请求，终端写人类命令。',
  options: EXPERIENCE_RECORD_OPTIONS,
  exitCodes: '0 已写请求/命令；2 用法错误。',
});

add('experience submit', {
  usage: 'rsi experience submit --title <t> --text <t> --kind <recipe|pitfall> --evidence <id>... [其它引用]',
  summary: '兼容 M1a 的别名：无论是否动作内都只写 experience.submit 请求（旧行为）。',
  options: EXPERIENCE_RECORD_OPTIONS,
  notes: ['等价于 rsi experience record 的 M1a 旧语义；新代码建议用 record。'],
  exitCodes: '0 已写请求；2 用法错误。',
});

add('experience list', {
  usage: 'rsi experience list [--state <state|all>] [--mode <m>]... [--layer workspace|global|all] [--json]',
  summary: '只读查看经验投影（含 stale/retired/superseded/conflict）。',
  options: [
    [WS[0], WS[1]],
    ['--state <active|superseded|retired|stale|all>', '状态过滤（默认 all）'],
    ['--mode <m>', '模式过滤，可重复'],
    ['--layer <workspace|global|all>', '层过滤（默认 all）'],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 读取失败；2 用法错误。',
});

add('experience show', {
  usage: 'rsi experience show <experienceId> [--workspace <dir>] [--json]',
  summary: '显示全文、证据状态、refs、取代链与状态。',
  args: [['<experienceId>', '经验 id']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；1 找不到/全局层损坏；2 用法错误。',
});

add('experience retire', {
  usage: 'rsi experience retire <experienceId> --reason <wrong|superseded|regression|stale> [--superseded-by <expId>]',
  summary: '动作内写请求；终端写人类命令。',
  args: [['<experienceId>', '经验 id']],
  options: [
    ['--workspace <dir>', WS[1]],
    ['--reason <wrong|superseded|regression|stale>', '退休原因（必填）'],
    ['--superseded-by <expId>', '取代者经验 id'],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求/命令；2 用法错误。',
});

add('prompt', {
  usage: 'rsi prompt <add|list|show|apply|rollback> ...',
  summary: '提示词补丁：发布候选取（add）、只读列表/详情、终端人类 apply/rollback。',
  subcommands: [
    ['add', '提交提示词补丁候选（prompt.publish 请求）'],
    ['list', '只读列出激活补丁与 change'],
    ['show', '查看提示词 change 详情与补丁正文'],
    ['apply', '仅终端人类：应用提示词 change'],
    ['rollback', '仅终端人类：回滚提示词 change'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], JSON_OPT, HELP_OPT],
});

add('prompt add', {
  usage: 'rsi prompt add --section <name> --file <workspace 相对路径> [--modes <m,m>] [--json]',
  summary: '提交提示词补丁候选（prompt.publish 请求）；只写请求，不等 ack。',
  options: [
    ['--workspace <dir>', WS[1]],
    ['--section <name>', '提示词 section 名（必填）'],
    ['--file <相对路径>', '工作区内补丁文件（必填）'],
    ['--modes <m,m>', '适用模式（逗号分隔）'],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求；2 用法错误。',
});

add('prompt list', {
  usage: 'rsi prompt list [--json]',
  summary: '只读列出 active 补丁与提示词 change。',
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；1 读取失败；2 用法错误。',
});

add('prompt show', {
  usage: 'rsi prompt show <changeId> [--json]',
  summary: '显示提示词 change 的提案/采纳/回滚记录与补丁正文。',
  args: [['<changeId>', '提示词 change id']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；1 找不到；2 用法错误。',
});

for (const sub of ['apply', 'rollback']) {
  add(`prompt ${sub}`, {
    usage: `rsi prompt ${sub} <changeId> [--reason <t>]`,
    summary: '仅终端人类命令；动作内退出 2；下一个维护边界生效。',
    args: [['<changeId>', '提示词 change id']],
    options: [
      ['--workspace <dir>', WS[1]],
      ['--reason <t>', '原因（不超过 500 字符）'],
      [CFG[0], CFG[1]],
      [HOME[0], HOME[1]],
      ['--json', '机器可读 JSON'],
      HELP_OPT,
    ],
    exitCodes: '0 已写人类命令；1 失败；2 用法错误/动作内禁用。',
  });
}

add('memory', {
  usage: 'rsi memory <list|show|restore> ...',
  summary: '记忆文件只读查看与快照恢复（restore 仅终端人类）。',
  subcommands: [
    ['list', '只读列出当前记忆文件与最近快照'],
    ['show', '显示 .rsi/memory/<path> 正文'],
    ['restore', '仅终端人类：恢复记忆文件快照（动作内退出 2）'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], JSON_OPT, HELP_OPT],
});

add('memory list', {
  usage: 'rsi memory list [--json]',
  summary: '只读列出当前记忆文件与最近快照。',
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；1 账本损坏；2 用法错误。',
});

add('memory show', {
  usage: 'rsi memory show <path> [--json]',
  summary: '显示当前 .rsi/memory/<path> 正文（path 必须是顶层 *.md 文件名）。',
  args: [['<path>', '顶层记忆文件名，如 notes.md']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；1 找不到/不安全路径；2 用法错误。',
});

add('memory restore', {
  usage: 'rsi memory restore <snapshotId> [--json]',
  summary: '仅终端人类命令；把 .rsi/memory 顶层 *.md 恢复为该快照；动作内退出 2。',
  args: [['<snapshotId>', '快照 id（mem-xxxxxxxx-xxxxxxxx）']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 已写人类命令；1 失败；2 用法错误/动作内禁用。',
});

// ---------------------------------------------------------------------------
// promote / global / mode
// ---------------------------------------------------------------------------

add('promote', {
  usage: 'rsi promote <propose|status|list|rollback> ...',
  summary: 'M1c 晋升：propose/status/list/rollback；全局写入经全局受信控制事务。',
  subcommands: [
    ['propose', '提出晋升（动作内写请求；终端人类命令）'],
    ['status', '只读查看晋升（可指定 promotionId）'],
    ['list', '只读列出晋升'],
    ['rollback', '仅终端人类：回滚晋升（全局锁；锁忙退出 3）'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], JSON_OPT, HELP_OPT],
});

add('promote propose', {
  usage: 'rsi promote propose <tool:name@version|ui:name@version|experience:expId|mode:name> [--reason <t>] [--json]',
  summary: '提出晋升；动作内仅写请求，终端写人类命令。工具/UI 插件/经验/模式均可晋升，默认无人类审批。',
  args: [['<target>', 'tool:name@version | ui:name@version | experience:expId | mode:name']],
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--reason <t>', '原因'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求/命令；1 全局层禁用等失败；2 用法错误。',
});

add('promote status', {
  usage: 'rsi promote status [<promotionId>] [--json]',
  summary: '只读查看晋升状态（可附带全局层投影）。',
  args: [['[promotionId]', '可选：只查看某个晋升']],
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--state <s>', '（与 list 共用 parseArgs，status 不使用）'],
    ['--kind <k>', '（与 list 共用 parseArgs，status 不使用）'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 找不到/读取失败；2 用法错误。',
});

add('promote list', {
  usage: 'rsi promote list [--state <s>] [--kind <k>] [--json]',
  summary: '只读列出晋升，可按 state/kind 过滤。',
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--state <s>', '按状态过滤'],
    ['--kind <k>', '按类型过滤'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 读取失败；2 用法错误。',
});

add('promote rollback', {
  usage: 'rsi promote rollback <promotionId> [--reason <t>] [--json]',
  summary: '仅终端人类（全局锁；锁忙退出 3）；动作内退出 2。',
  args: [['<promotionId>', '晋升 id']],
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--reason <t>', '原因'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 成功；1 失败；2 用法错误/动作内禁用；3 全局锁忙。',
});

add('global', {
  usage: 'rsi global <status|tools|experiences|modes|constraints|constrain|veto|rollback|repair> ...',
  summary: 'M1c 全局层：只读视图；写命令仅终端人类（经全局受信控制事务持全局锁；动作内退出 2；锁忙退出 3）。',
  subcommands: [
    ['status', '只读全局层状态'],
    ['tools', '只读全局工具'],
    ['experiences', '只读全局经验'],
    ['modes', '只读全局模式'],
    ['constraints', '只读全局约束'],
    ['constrain', '仅终端人类：新增全局约束'],
    ['veto', '仅终端人类：否决全局目标'],
    ['rollback', '仅终端人类：回滚全局目标'],
    ['repair', '仅终端人类：修复全局尾/篡改'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], JSON_OPT, HELP_OPT],
});

for (const sub of ['status', 'tools', 'experiences', 'modes', 'constraints']) {
  add(`global ${sub}`, {
    usage: `rsi global ${sub} [--json]`,
    summary: sub === 'status' ? '只读全局层状态摘要（含计数与诊断）。' : `只读全局层 ${sub}。`,
    options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
    exitCodes: '0 正常；1 读取失败；2 用法错误。',
  });
}

add('global constrain', {
  usage: 'rsi global constrain --text <t> [--json]',
  summary: '仅终端人类：新增一条全局约束（动作内退出 2；锁忙退出 3）。',
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--text <t>', '约束文本（必填，不超过 4000 字符）'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 成功；1 全局层禁用/失败；2 用法错误/动作内禁用；3 全局锁忙。',
});

for (const sub of ['veto', 'rollback']) {
  add(`global ${sub}`, {
    usage: `rsi global ${sub} <expId|tool:name[@version]|mode:name> [--reason <t>] [--json]`,
    summary: '仅终端人类（动作内退出 2；锁忙退出 3）。',
    args: [['<target>', 'exp-... | tool:name[@version] | mode:name']],
    options: [
      ['--workspace <dir>', WS[1]],
      [CFG[0], CFG[1]],
      [HOME[0], HOME[1]],
      ['--reason <t>', '原因（veto 写入全局账本；rollback 默认 rollback）'],
      ['--json', '机器可读 JSON'],
      HELP_OPT,
    ],
    exitCodes: '0 成功；1 目标解析/写入失败；2 用法错误/动作内禁用；3 全局锁忙。',
  });
}

add('global repair', {
  usage: 'rsi global repair [--retire-tampered] [--json]',
  summary: '仅终端人类：修复全局账本残尾/隔离孤立快照（动作内退出 2；锁忙退出 3）。',
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--retire-tampered', '把无法修复的篡改版本退休'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 成功；1 未完全修复；2 用法错误/动作内禁用；3 全局锁忙。',
});

add('mode', {
  usage: 'rsi mode <list|show|conflicts|propose|register|set|enable|disable|retire> ...',
  summary: 'M1d 模式：只读视图；propose/register 为提案；set/enable/disable/retire 仅终端人类；模式默认自主，下一回合生效。',
  subcommands: [
    ['list', '只读列出模式与 active/closure'],
    ['show', '只读查看单个模式'],
    ['conflicts', '只读查看同名工具冲突'],
    ['propose', '提出模式动作（activate/deactivate/create/extend/retire）'],
    ['register', '注册模式（动作内转 propose，终端人类命令）'],
    ['set', '仅终端：设置 activeModes 集合'],
    ['enable', '仅终端：启用模式（位置参数或 --modes）'],
    ['disable', '仅终端：停用模式（位置参数或 --modes）'],
    ['retire', '退休模式'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], JSON_OPT, HELP_OPT],
});

for (const sub of ['list', 'show', 'conflicts']) {
  add(`mode ${sub}`, {
    usage: sub === 'show' ? 'rsi mode show <name> [--json]' : `rsi mode ${sub} [--json]`,
    summary: sub === 'conflicts' ? '只读查看同名工具冲突。' : `只读查看模式${sub === 'show' ? '定义' : '列表'}。`,
    args: sub === 'show' ? [['<name>', '模式名']] : undefined,
    options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
    exitCodes: '0 正常；1 找不到/读取失败；2 用法错误。',
  });
}

add('mode propose', {
  usage: 'rsi mode propose --action <activate|deactivate|create|extend|retire> [--modes a,b] [--name n --description d --extends a,b --tags t] --evidence <id>... [--reason t] [--json]',
  summary: '提出模式动作；动作内写请求，终端写人类命令。',
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--action <activate|deactivate|create|extend|retire>', '动作类型（必填）'],
    ['--modes <a,b>', '目标模式（可重复，可逗号分隔）'],
    ['--name <n>', '模式名（create/extend 定义）'],
    ['--description <d>', '模式描述'],
    ['--extends <a,b>', '继承模式（可重复）'],
    ['--tags <t>', '标签（可重复）'],
    ['--mode-id <id>', '既有模式 id'],
    ['--evidence <id>', '证据引用（可重复）'],
    ['--reason <t>', '原因'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求/命令；2 用法错误。',
});

add('mode register', {
  usage: 'rsi mode register --name <n> --description <d> [--extends a,b] [--tags t] [--evidence <id>]... [--reason <t>] [--json]',
  summary: '注册模式；动作内转为 mode.propose{action:create} 请求，终端写人类命令。',
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--name <n>', '模式名（必填）'],
    ['--description <d>', '模式描述（必填）'],
    ['--extends <a,b>', '继承模式（可重复）'],
    ['--tags <t>', '标签（可重复）'],
    ['--evidence <id>', '证据引用（可重复）'],
    ['--reason <t>', '原因'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求/命令；2 用法错误。',
});

for (const sub of ['set', 'enable', 'disable']) {
  add(`mode ${sub}`, {
    usage: sub === 'set' ? 'rsi mode set --modes <a,b> [--json]' : `rsi mode ${sub} <m>... [--modes a,b] [--json]`,
    summary: '仅终端人类命令（动作内退出 2）；下一回合生效。',
    args: sub === 'set' ? undefined : [['<m>...', '模式名（可多个，也可用 --modes 逗号分隔）']],
    options: [
      ['--workspace <dir>', WS[1]],
      [CFG[0], CFG[1]],
      [HOME[0], HOME[1]],
      ...(sub === 'set' ? [['--modes <a,b>', '目标 activeModes 集合（必填）']] : [['--modes <a,b>', '模式名（逗号分隔，可与位置参数并用）']]),
      ['--json', '机器可读 JSON'],
      HELP_OPT,
    ],
    exitCodes: '0 已写人类命令；1 失败；2 用法错误/动作内禁用。',
  });
}

add('mode retire', {
  usage: 'rsi mode retire <name> [--name <n>] [--reason <t>] [--json]',
  summary: '退休模式；动作内转为 mode.propose{action:retire}，终端写人类命令。',
  args: [['<name>', '模式名（也可用 --name）']],
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--name <n>', '模式名'],
    ['--reason <t>', '原因'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求/命令；2 用法错误。',
});

// ---------------------------------------------------------------------------
// config / plugin
// ---------------------------------------------------------------------------

add('config', {
  usage: 'rsi config <show|get|set|unset> ...',
  summary: '共享配置层：读取生效配置、按点路径读写、stdin JSON 补丁；密钥仅以 *** 出现，写入 <RSI_HOME>/config.json（0600）。',
  subcommands: [
    ['show', '生效配置 + 来源 + 告警 + 文件（只读）'],
    ['get', '读取单个字段'],
    ['set', '设置字段或应用 --stdin-json 补丁（可 dry-run/连接测试）'],
    ['unset', '移除字段'],
  ],
  options: [
    ['--rsi-home <dir>', '配置目录（默认 RSI_HOME 或用户主目录下 .rsi）'],
    ['--config <file>', '只读覆盖文件（show/get 支持；set/unset 拒绝）'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  notes: ['密钥只接受 --stdin-json（stdin）或 rsi setup，不能作为位置参数。'],
});

add('config show', {
  usage: 'rsi config show [--json] [--rsi-home <dir>] [--config <file>]',
  summary: '输出生效配置 + 来源 + 告警 + 文件（密钥仅 ***，只读）。',
  options: [['--rsi-home <dir>', HOME[1]], [CFG[0], CFG[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；2 配置/用法错误。',
});

add('config get', {
  usage: 'rsi config get <dotted.path> [--json] [--rsi-home <dir>] [--config <file>]',
  summary: '读取单个字段（密钥路径输出 ***）。',
  args: [['<dotted.path>', '配置点路径，如 model.model']],
  options: [['--rsi-home <dir>', HOME[1]], [CFG[0], CFG[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；2 配置/用法错误。',
});

add('config set', {
  usage: [
    'rsi config set <dotted.path> <value> [--dry-run] [--test-connection] [--json] [--rsi-home <dir>]',
    'rsi config set --stdin-json [--dry-run] [--test-connection] [--json] [--rsi-home <dir>]',
  ],
  summary: '校验/连接测试/diff 后原子写入 <RSI_HOME>/config.json。--stdin-json 从 stdin 读整份补丁（可含 model.apiKey）。',
  args: [['<dotted.path> <value>', '点路径与值（非 --stdin-json 时必填）；model.apiKey 不允许作为位置参数']],
  options: [
    ['--stdin-json', '从 stdin 读取 JSON 补丁（可含密钥）'],
    ['--dry-run', '只展示 diff，不写入'],
    ['--test-connection', '写入前执行连接测试'],
    ['--json', '机器可读 JSON'],
    ['--rsi-home <dir>', HOME[1]],
    HELP_OPT,
  ],
  notes: ['config set 只写 <RSI_HOME>/config.json，不接受 --config（用 --rsi-home 指定目录）。'],
  exitCodes: '0 成功；1 连接测试失败；2 参数/配置错误。',
});

add('config unset', {
  usage: 'rsi config unset <dotted.path> [--dry-run] [--json] [--rsi-home <dir>]',
  summary: '移除字段并原子写回；配置不存在时为 no-op（不创建文件）。',
  args: [['<dotted.path>', '配置点路径']],
  options: [['--dry-run', '只展示 diff，不写入'], ['--json', '机器可读 JSON'], ['--rsi-home <dir>', HOME[1]], HELP_OPT],
  notes: ['config unset 只写 <RSI_HOME>/config.json，不接受 --config。'],
  exitCodes: '0 成功；2 参数/配置错误。',
});

add('plugin', {
  usage: 'rsi plugin <publish|list|show|validate|enable|disable|rollback|retire|pending> ...',
  summary: 'UI 插件：staging 发布、只读发现/校验、终端人类控制（锁空闲经受信控制事务；锁忙写 human 队列）。',
  subcommands: [
    ['publish', '从 .rsi/staging/plugins/ui/<name>/<version> 提交 plugin.publish 请求'],
    ['list', '只读扫描三层 UI 插件'],
    ['show', '只读查看某插件版本/active/回退链/quarantine'],
    ['validate', '只读校验一个 UI 版本目录'],
    ['enable', '启用 trial/stable 版本（终端人类命令）'],
    ['disable', '禁用版本（终端人类命令）'],
    ['rollback', '回滚到曾为 stable 的版本'],
    ['retire', '退休版本'],
    ['pending', '只读列出待消费人类命令'],
  ],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  notes: ['动作内（RSI_ACTION_ID 非空）控制命令退出 2。'],
});

add('plugin publish', {
  usage: 'rsi plugin publish <name> <version>',
  summary: '从 staging 审阅后的版本目录提交 plugin.publish 请求（不等 ack）。',
  args: [['<name>', '插件名'], ['<version>', '版本号']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 已写请求；2 用法错误。',
});

add('plugin list', {
  usage: 'rsi plugin list [--json] [--workspace <dir>] [--rsi-home <dir>]',
  summary: '只读扫描三层 UI 插件（不写事件、不创建 .rsi）。',
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；2 用法错误。',
});

add('plugin show', {
  usage: 'rsi plugin show <name> [--version <v>] [--json]',
  summary: '只读查看版本/active/回退链/quarantine。',
  args: [['<name>', '插件名']],
  options: [
    ['--workspace <dir>', WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--version <v>', '指定版本'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 找不到；2 用法错误。',
});

add('plugin validate', {
  usage: 'rsi plugin validate <versionDir> [--json]',
  summary: '只读校验一个 UI 版本目录的 manifest/integrity。',
  args: [['<versionDir>', '版本目录（如 plugins/ui/tui/versions/1.0.0）']],
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 校验通过；1 校验失败；2 用法错误。',
});

for (const sub of ['enable', 'disable', 'rollback', 'retire']) {
  add(`plugin ${sub}`, {
    usage: `rsi plugin ${sub} <name> [--version <v>]${sub === 'rollback' ? ' [--to <v>]' : ''} [--reason <t>] [--json]`,
    summary: '终端人类控制命令：锁空闲经受信控制事务落账，锁忙写 .rsi/human 队列；动作内退出 2。',
    args: [['<name>', '插件名']],
    options: [
      ['--workspace <dir>', WS[1]],
      [CFG[0], CFG[1]],
      [HOME[0], HOME[1]],
      ['--version <v>', '指定版本'],
      ...(sub === 'rollback' ? [['--to <v>', '目标版本（默认 previousStable→builtin）']] : []),
      ['--reason <t>', '原因'],
      ['--json', '机器可读 JSON'],
      HELP_OPT,
    ],
    exitCodes: '0 已应用/已排队；1 被拒绝/失败；2 用法错误/动作内禁用。',
  });
}

add('plugin pending', {
  usage: 'rsi plugin pending [--json] [--workspace <dir>]',
  summary: '只读列出待消费人类命令（含插件控制）。',
  options: [['--workspace <dir>', WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
  exitCodes: '0 正常；2 用法错误。',
});

// ---------------------------------------------------------------------------
// fork
// ---------------------------------------------------------------------------

add('fork', {
  usage: 'rsi fork <create|list|status|watch|show|compare|cancel|pause|resume|archive|reconcile|merge> ...',
  summary: 'M1f：分支实验快照、监督、失败恢复与合并。只读观察用 list/status/watch/show/compare/merge list；写命令动作内只写请求队列。',
  subcommands: [
    ['create', '创建 fork（快照/子工作区/预算/监督/基线）'],
    ['list', '只读列出 fork 树'],
    ['status', '只读查看 fork 状态（有界）'],
    ['watch', '只读轮询 fork 状态'],
    ['show', '只读查看 fork 详情（--full 深查）'],
    ['compare', '只读比较两个 fork'],
    ['cancel', '写：停止当前 run，保留分支'],
    ['pause', '写：暂停'],
    ['resume', '写：继续'],
    ['archive', '写：归档（终态）'],
    ['reconcile', '写：对账/自动恢复一次/清理孤儿'],
    ['merge propose', '提出合并'],
    ['merge list', '只读列出合并'],
  ],
  options: [[WS[0], WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '部分子命令支持'], HELP_OPT],
  notes: ['子分支：独立工作区/账本/进程/锁，固定 globalHeadRef、禁止晋升。契约见 docs/fork-contract.md。'],
});

add('fork create', {
  usage: [
    'rsi fork create --mission <文本> [--mode <m>]... [--candidate <changeId|staging相对路径>]...',
    '                 [--workspace-policy copy|new] [--budget-mode limited|unlimited] [--unlimited]',
    '                 [--budget-turns N] [--budget-actions N] [--budget-wall-ms N] [--timeout-ms N]',
    '                 [--supervisor parent|human|both] [--purpose ...] [--baseline] [--no-start] [--json]',
  ],
  summary: '创建 fork 快照/子工作区，可选启动子 run。',
  options: [
    ['--mission <文本>', '子分支任务（必填）'],
    ['--mode <m>', '子分支模式（可重复）'],
    ['--candidate <changeId|相对路径>', '候选改动（可重复）'],
    ['--workspace-policy <copy|new>', '子工作区策略'],
    ['--budget-mode <limited|unlimited>', '预算模式（infinite 归一 unlimited）'],
    ['--unlimited', '等价 budget-mode unlimited'],
    ['--budget-turns <N>', '最大回合数'],
    ['--budget-actions <N>', '最大动作数'],
    ['--budget-wall-ms <N>', '墙钟上限毫秒'],
    ['--timeout-ms <N>', '超时毫秒'],
    ['--supervisor <parent|human|both>', '监督者'],
    ['--purpose <...>', 'baseline|candidate|pre-improve|subagent-pack|domain-incubation'],
    ['--baseline', '作为 baseline 分支'],
    ['--experiment <id>', '关联实验 id'],
    ['--role <baseline|candidate>', '实验角色'],
    ['--baseline-fork <frk-id>', '基线 fork'],
    ['--reason <t>', '原因'],
    ['--no-start', '只建快照，不启动子 run'],
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 成功/已写请求；1 失败；2 用法错误；3 锁忙/父分支限制（视契约）。',
});

for (const [sub, usage, summary] of [
  ['list', 'rsi fork list [--json]', '只读列出 fork 树。'],
  ['status', 'rsi fork status <forkId> [--json] [--events N]', '只读查看 fork 状态（有界）。'],
  ['watch', 'rsi fork watch <forkId> [--interval 1000] [--json]', '只读轮询 fork 状态；Ctrl-C 退出 130。'],
  ['show', 'rsi fork show <forkId> [--full] [--json]', '只读查看 fork 详情；--full 显式深查。'],
  ['compare', 'rsi fork compare <forkA> <forkB> [--json]', '只读比较两个 fork。'],
]) {
  const args = sub === 'list' ? undefined : sub === 'compare' ? [['<forkA> <forkB>', '两个 fork id']] : [['<forkId>', 'fork id']];
  const options = [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--json', '机器可读 JSON'],
  ];
  if (sub === 'status' || sub === 'show') options.push(['--events <N>', '附带/限制事件条数']);
  if (sub === 'show') options.push(['--full', '显式深查摘要/差异']);
  if (sub === 'watch') options.push(['--interval <ms>', '轮询间隔毫秒（默认 1000）']);
  options.push(HELP_OPT);
  add(`fork ${sub}`, { usage, summary, args, options, exitCodes: '0 正常；1 找不到/读取失败；2 用法错误。' });
}

for (const sub of ['cancel', 'pause', 'archive']) {
  add(`fork ${sub}`, {
    usage: `rsi fork ${sub} <forkId> [--reason <t>] [--json]`,
    summary: sub === 'archive' ? '写：归档 fork（终态）。' : `写：${sub === 'cancel' ? '停止当前 run，保留分支（可显式 resume）' : '暂停'}。`,
    args: [['<forkId>', 'fork id']],
    options: [
      [WS[0], WS[1]],
      [CFG[0], CFG[1]],
      [HOME[0], HOME[1]],
      ['--reason <t>', '原因'],
      ['--json', '机器可读 JSON'],
      HELP_OPT,
    ],
    exitCodes: '0 成功/已写请求；1 失败；2 用法错误。',
  });
}

add('fork resume', {
  usage: 'rsi fork resume <forkId> [--reason <t>] [--budget-mode <limited|unlimited>] [--budget-turns N] [--budget-actions N] [--budget-wall-ms N] [--unlimited] [--json]',
  summary: '写：恢复 fork（可覆盖预算）。',
  args: [['<forkId>', 'fork id']],
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--reason <t>', '原因'],
    ['--budget-mode <limited|unlimited>', '预算模式覆盖'],
    ['--budget-turns <N>', '最大回合数覆盖'],
    ['--budget-actions <N>', '最大动作数覆盖'],
    ['--budget-wall-ms <N>', '墙钟上限覆盖'],
    ['--unlimited', '等价 budget-mode unlimited'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 成功/已写请求；1 失败；2 用法错误。',
});

add('fork reconcile', {
  usage: 'rsi fork reconcile [<forkId>] [--all] [--json]',
  summary: '写：观察/对账/自动恢复一次/清理孤儿。',
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--fork <id>', '指定 fork（也可用位置参数）'],
    ['--all', '对账全部 fork'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 成功/已写请求；1 失败；2 用法错误。',
});

add('fork merge', {
  usage: 'rsi fork merge <propose|list> ...',
  summary: 'fork 合并提案与列表。',
  subcommands: [
    ['propose', '提出合并（写）'],
    ['list', '只读列出合并'],
  ],
  options: [[WS[0], WS[1]], [CFG[0], CFG[1]], [HOME[0], HOME[1]], ['--json', '机器可读 JSON'], HELP_OPT],
});

add('fork merge propose', {
  usage: 'rsi fork merge propose <forkId> --target <kind>:<id> [--ref <id>]... [--supersede <experienceId>]... [--baseline-fork <frk-id>] [--comparison <file|json>] [--reason <t>] [--json]',
  summary: '提出合并；动作内只写请求，终端人类持锁由协调器执行。',
  args: [['<forkId>', 'fork id']],
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--target <kind>:<id>', '合并目标（必填）'],
    ['--ref <id>', '引用 id，可重复'],
    ['--supersede <experienceId>', '取代的经验 id，可重复'],
    ['--baseline-fork <frk-id>', '基线 fork'],
    ['--comparison <file|json>', '比较结果（JSON 字符串或文件路径）'],
    ['--reason <t>', '原因'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 已写请求；1 失败；2 用法错误。',
});

add('fork merge list', {
  usage: 'rsi fork merge list [--fork <id>] [--json]',
  summary: '只读列出合并。',
  options: [
    [WS[0], WS[1]],
    [CFG[0], CFG[1]],
    [HOME[0], HOME[1]],
    ['--fork <id>', '只列某个 fork 的合并'],
    ['--json', '机器可读 JSON'],
    HELP_OPT,
  ],
  exitCodes: '0 正常；1 读取失败；2 用法错误。',
});

// ---------------------------------------------------------------------------
// submit 别名与 help 自身
// ---------------------------------------------------------------------------

add('submit', {
  usage: 'rsi submit <claim|intent|experience> [参数...]',
  summary: 'M1a 兼容别名：等价于 claim add / intent create / experience submit（旧语义只写请求）。',
  subcommands: [
    ['claim', '等价于 rsi claim add'],
    ['intent', '等价于 rsi intent create'],
    ['experience', '等价于 rsi experience submit'],
  ],
  options: [HELP_OPT],
  notes: ['别名保持旧行为：experience submit 始终只写请求；新代码建议直接用 rsi experience record。'],
});

add('submit claim', { usage: 'rsi submit claim --text <t> ...', summary: '等价于 rsi claim add。', aliasOf: 'claim add' });
add('submit intent', { usage: 'rsi submit intent --title <t> ...', summary: '等价于 rsi intent create。', aliasOf: 'intent create' });
add('submit experience', { usage: 'rsi submit experience --title <t> ...', summary: '等价于 rsi experience submit。', aliasOf: 'experience submit' });

add('help', {
  usage: ['rsi help [<子命令> ...]', 'rsi help --all'],
  summary: '显示子命令帮助；等价于 rsi <子命令...> -h|--help。无参数时显示人类简明帮助；--all（或 all）显示完整内部命令索引。',
  args: [['[<子命令> ...]', '如 tool list、fork merge propose、config set；未识别时回退简明帮助'], ['--all, all', '输出完整命令索引（含内部/维护/自动改进命令）']],
  options: [HELP_OPT],
  notes: ['帮助输出只写 stdout，退出码 0；不写账本、human/request，不加载配置或做连接测试。', '默认 rsi -h/--help 为人类简明帮助；全部命令请用 rsi help --all。'],
  exitCodes: '0（帮助总是成功）；未知顶层命令仍按原行为退出 2。',
});

export { formatHelp };

/** 所有已注册的帮助路径（分组与叶子）。测试用来断言覆盖。 */
export const HELP_PATHS = Object.freeze([...HELP.keys()].sort());
