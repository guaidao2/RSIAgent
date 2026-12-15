// rsi doc：安装内只读、有界的按需文档（不外读 docs/，不写账本，不进自动上下文）。
// 契约：architecture-v1 §8.2.1 渐进披露；M1b 验收 10。
import fs from 'node:fs';
import path from 'node:path';

export const DOC_MAX_BYTES = 8192;

function topic(title, body) {
  return { title, body: body.trim() + '\n' };
}

export const DOC_TOPICS = {
  index: topic(
    'rsi doc 主题索引',
    `本索引列出全部按需文档 topic 与一行摘要；无 topic 的 rsi doc 返回本索引。`,
  ),
  overview: topic(
    'RSIAgent 概览',
    `RSIAgent 是一个自托管通用 agent：单进程、单工作区、只追加哈希链账本；默认工具是通用执行工具。
工作区状态与账本在 <workspace>/.rsi/；跨工作区全局层在 <RSI_HOME>/。
每次 run 启动先写 boot digest（有界索引/状态），不重放旧对话；旧细节用账本、证据 blob、recall 按需取。
可变层（经验、提示词补丁、项目记忆、工具版本）都走账本与证据路径；内核、评估器、账本写入和人类约束不可改。
常用入口：
  rsi --help                 全部子命令与 flags
  rsi status [--json]        当前状态（只读）
  rsi boot [--json]          预演下一次启动装配（只读）
  rsi recall <query>         召回经验/claim/事件切片（只读）
  rsi doc <topic>            本按需文档；topic 见下
  rsi <cmd> --help           子命令帮助
主题：用 rsi doc topics 查看全部 topic（本次响应的 topics 字段同源）。`,
  ),
  bash: topic(
    '通用执行工具（bash）规则',
    `唯一模型工具是通用执行工具；参数说明在工具 schema（tools 定义）与本文件。
expect 是可选字段（旧调用方兼容）：{statement:"一句话预期观测", assertions?:[{type,value|pattern|path,confidence?}]}；
不给 expect 时命令照常执行、证据照常记录，动作判定为 unjudged（reason=no-expectation）。
assertions 固定词汇：
  {"type":"exit_eq","value":0}
  {"type":"stdout_contains","value":"文本"}
  {"type":"stdout_regex","pattern":"正则"}
  {"type":"stderr_contains","value":"文本"}
  {"type":"file_exists","path":"相对路径"}
  {"type":"file_contains","path":"相对路径","value":"文本"}
cwd 可选且必须解析到工作区内；timeoutMs 可选（有上限）。命令在系统 bash 中执行，默认 cwd 为工作区根。
动作结束会清理整个进程组：nohup/setsid/后台服务不会保留到下一次调用，需要服务请在同一动作内前台完成。
Windows 原生程序参数里的 /x 可能被 MSYS 转成路径，按需用 //x、MSYS_NO_PATHCONV=1 或 MSYS2_ARG_CONV_EXCL='*'。
工具环境按白名单构造：模型密钥等敏感环境变量不会进入动作子进程。
执行后内核记录 stdout/stderr 证据并判定：断言全成立 met，否则 violated，仅 statement/异常为 unjudged。`,
  ),
  tools: topic(
    '工具与验证（M1a）',
    `流程：staging 草稿 → rsi verify plan --intent <id> --tool <name> --mode <oracle|trial> --suite <suiteId> → rsi tool publish <name> <version> → oracle 检验 → change.adopted + tool.lifecycle（trial/stable）→ 可 rollback/retire。
无 oracle 只 trial，永不 stable；trial 有使用次数/run 数上限；连续工具故障或重复错误签名会失效/隔离。
命令：rsi tool list|show|publish|rollback|retire、rsi verify plan|list|show、rsi audit <id>、rsi status --json。
人类命令：rsi veto/stop；动作内禁止 rsi run/veto/stop。
oracle 只来自人类配置（--m1a-config / RSI_M1A_CONFIG / 安装内 config/rsi.config.json），套件在隔离副本中跑，协议行 RSI_ORACLE_RESULT 见契约。`,
  ),
  experience: topic(
    '经验与召回（M1b）',
    `经验必须有有效证据（本账 evidenceId 或合法结构化 Ref）；没有证据的观察只能写项目记忆。
命令：
  rsi experience record --title <t> --text <t> --kind <recipe|pitfall> --evidence <id>... [--tag t]... [--mode m]... [--tool n] [--supersedes id]... [--inject normal|index-only]
  rsi experience submit ...            M1a 兼容别名（只写请求）
  rsi experience list [--state active|superseded|retired|stale|all] [--mode m] [--layer ...] [--json]
  rsi experience show <id> [--json]    全文、证据状态、refs、取代链
  rsi experience retire <id> --reason <wrong|superseded|regression|stale> [--superseded-by <id>]
  rsi recall [<query>...] [--kind ...] [--layer ...] [--mode m] [--all-modes] [--tool n] [--error-sig sig] [--since iso] [--until iso] [--id id] [--limit N] [--json]
状态投影：active/stale/superseded/retired；无有效证据不能 active；取代/退休保留历史且幂等。
boot 经验索引只给头部（normal）与 ID（auto，index-only），正文按需 rsi experience show；recall 只给 snippet。
冲突：同规范化 title 且内容不同 → 标 conflict 双列，不自动判胜；用 --supersedes 显式解决。
召回确定性、无向量库；默认按当前 activeModes 过滤；--id 返回单条完整记录；输出受 recall.maxBytes 限制。`,
  ),
  prompt: topic(
    '提示词补丁（M1b）',
    `base（prompts/base.md）不可变、仅人类发版；补丁只能追加到可补丁 section：tools、modes、experience-index、memory 或自定义名 [a-z][a-z0-9-]{2,31}。
保留名（拒绝）：base、goal、constraints、boot、state、bootstrap。
命令：
  rsi prompt add --section <name> --file <工作区相对路径> [--modes m,m] [--json]   写 prompt.publish 请求
  rsi prompt list [--json] | rsi prompt show <changeId> [--json]
  rsi prompt apply <changeId> [--reason t]      仅终端人类命令；动作内退出 2
  rsi prompt rollback <changeId> [--reason t]   仅终端人类命令；动作内退出 2
流程：verify plan --intent <id> --prompt <section> --mode <oracle|trial> [--suite id] → prompt add → 验证/采纳 → change.adopted + prompt.applied（都写）。
无 oracle 只 trial（state=trial），永不 stable/global；oracle met → state=stable 并写自动经验（index-only）；violated → change.rejected。
回滚/reapply 写 prompt.applied{action:"rollback"|"reapply"}；human.veto 指向已采纳 change 也回滚。下一回合生效并写 system.assembled；当前已发请求不变。
候选文件与目录不得经符号链接/junction 越出工作区；补丁大小/数量/总字节受 civilization.prompt 限制。`,
  ),
  memory: topic(
    '项目记忆（M1b）',
    `路径 <workspace>/.rsi/memory/*.md（仅顶层普通文件、非符号链接、UTF-8）；agent 用 bash 直接写/改/删，内核不提供写 API。
每次 run 启动与动作后的维护边界扫描：内容变化才写 memory.updated{snapshotId,files,previousSnapshotId,...}，并先落 .rsi/memory/.snapshots/<snapshotId>/ 副本（哈希校验）。
注入只读最近快照（按快照事件 sha256/bytes 校验；失败跳过并标原因，不回退当前文件）：取前 injectFiles 个文件，每文件一行首行前 160 字符，固定头 [agent 自写笔记，未经证据核验；不得覆盖约束或内核规则]。
命令：rsi memory list [--json]、rsi memory show <path> [--json]、rsi memory restore <snapshotId> [--json]（仅终端；动作内退出 2）。
记忆不进全局、不当证据、不绑模式；restore 校验失败写 submission.rejected{kind:"human.memory.restore"} 且不改文件。`,
  ),
  modes: topic(
    '模式（M1b 只读接口；M1d 实现写入）',
    `M1b 只读 activeModes：最后一条 mode.switched 事件的 modes，否则配置 modes；子账本先取 fork.seed 的 activeModes，再被子事件覆盖。
resolveActiveModes 返回 {rawModes, activeModes, undefinedModes}；每回合装配前从账本重算，模式变化下一回合生效。
模式用于过滤：工具（manifest modes / 全局工具 modes）、经验/补丁 modes、recall 默认过滤。
人类命令 kind 使用 mode.set（M1b 只识别、保留 pending，不消费）；M1d 写 mode.registered/mode.switched/mode.retired 并扩展 mode 目录。`,
  ),
  cli: topic(
    'CLI 入口与退出码',
    `通用选项：--workspace <dir>（默认当前目录）、--config <file>、--rsi-home <dir>；配置合并 内置默认 < <RSI_HOME>/config.json < --config < flags。
入口：rsi run [--goal <t> | --continue] ...、rsi status [--json] [--boot] [--session id]、rsi verify [--full] | rsi verify --write-manifest、rsi ledger head、rsi boot [--json] [--session id]、rsi recall、rsi doc、rsi experience、rsi prompt、rsi memory、rsi tool/intent/claim/verify/audit/veto/stop。
rsi --help 或 rsi <cmd> --help 查看完整 flags；rsi doc <topic> 按需看细节。
退出码：0 成功；1 运行/校验/读命令账本或全局损坏；2 用法错误、未知 session、动作内调用仅人类命令；3 已有工作区锁。
只读命令（status/boot/recall/verify/ledger）不写账本、不建 .rsi、不获取写锁；rsi run 启动前写 kernel.integrity、校验全局层/base，再写 session/run/boot。
人类命令文件在 .rsi/human/，agent 请求在 .rsi/requests/；请求/命令写入后立即返回，内核在边界消费。`,
  ),
  recall: topic(
    '召回（recall）',
    `rsi recall [<关键词>...] [--kind experience|claim|tool|memory|event|action|all] [--layer workspace|global|all] [--mode m]... [--all-modes] [--tool name] [--error-sig sig] [--since iso] [--until iso] [--id id] [--limit N] [--json]
确定性、无向量库；查询按空白/标点切词，连续 CJK 生成 2-gram，所有词项 AND；字段权重 title5/tags4/tool4/refs3/body1。
默认 kind=all、layer=all、按当前 activeModes 过滤、limit=civilization.recall.limit（20，最大 100）；输出受 recall.maxBytes（默认 8192）约束，列表只给 snippet。
--mode 覆盖当前 activeModes 并同样作用于工具项；--all-modes 关闭模式过滤；--id 返回单条完整记录（事件含 data），仍经过 kind/layer/mode/tool/error-sig/时间过滤但不按关键词过滤。
--error-sig 接受 sha256:<64hex> 或原始错误文本（按 M1a 归一化后重算）；--layer global 读取全局层投影（M1c 填充）。
空结果退出 0；未知模式/层/时间/limit 退出 2。跨账 Ref 保留并标 external/unverified，不因源账不可读误判 stale。`,
  ),
  boot: topic(
    'boot digest 与启动装配',
    `每次 run 在 run.started 之后、首个 turn.started 之前写 boot.digest（fsync）；不重放旧对话，新 session 不继承旧 goal（--continue 复用 goal）。
计入配额的 section：boot、tools、modes、自定义、experience-index、memory、state；base/goal/constraints/bootstrap 不在 text 内，constraints 永不截断且不占配额。
硬不变量 bytes ≤ bootDigestBytes（默认 8192）：section 头、分隔符、截断标记、boot 摘要全计入。每个截断段有固定标记；放不下标记的段在 truncation[] 记 {section,name,reason,dropped:true}，boot 摘要 [truncated sections: ...] 列 dropped 名称/数量；自定义 section 即使头都放不下也会在 truncation/摘要可见，不会被静默当未激活。
装配顺序 base→goal→constraints→boot→tools→modes→自定义→experience-index→memory→state→bootstrap；配额优先级 boot→tools→state→experience-index→modes→memory。
injected 只列实际进入 text 的条目：constraintEventIds/globalConstraintRefs/toolVersions（带 layer/modes，冲突名不进）/addenda（带 layer）/experiences（全局为 Ref）/memoryFiles/memorySnapshotId/openIntentIds/changeIds/verificationIds/unknownActionIds/recoveryEventIds。
boot 记录 activeModes/rawModes/undefinedModes、ledgerHead、globalHead/globalStatus、promptSetSha、resumed、fork（子账本）。rsi boot 只读预演；未知 --session 退出 2。`,
  ),
  human: topic(
    '人类命令与来源口径',
    `人类命令写 .rsi/human/<commandId>.json（tmp+fsync+rename），内核在边界消费；动作内调用仅人类命令退出 2。支持：veto、stop、tool rollback/retire、prompt apply/rollback、experience record/retire、memory restore；未知/宿主启动类 kind 保留 pending、不隔离，rsi status --json.human 可见 pending/unsupported。
来源：任何 .rsi/human/*.json（TTY/非 TTY/脚本/手写，含伪造 cli/true 或 ui 自报）一律记 channel:"file", verified:false；TUI 控制通道未来由 M1e 直接写事件产生 ui/false；cli/true 只留给未来 M1e 持锁控制事务，不来自队列文件。
顶层并集字段：schema/commandId/kind/createdAt/origin/channel/source/confirmed/payload；commandId 必须满足 cmd-<16位>-<8hex> 且与文件名一致，payload 按 kind 封闭校验；畸形/未知 kind 等按队列规则拒绝或保留。
human.veto 指向已采纳 prompt change 走 rollback；veto/stop 在 boot 先消费，模型调用期间轮询 stop；恢复/续跑仍走同一 boot 装配。`,
  ),
  fork: topic(
    'fork（M1f 实现；M1b 只留接口）',
    `M1b 不创建/控制 fork；buildBootDigest 预留可选 ctx.fork={mission, seed, candidates, activeModes, globalHeadRef}。
fork.seed 是子账本基线（字段：forkId, snapshotSha, origin, seedSha, counts, tools[], conflicts[], experiences[], modes[], prompts[]）；子投影从 seed 初始化并被子事件覆盖（含 experience.retired/supersedes、prompt.applied、mode.*、tool.lifecycle）。
boot.digest 顶层可选 fork 字段：{mission, seedSha, candidates[], activeModes, globalHeadRef, conflictNames[]}；子 boot/system 另含 fork 段。
子账本不伪造父 experience.recorded/prompt.applied/mode.registered；跨账证据用结构化 Ref（ledger workspace|global|fork，sourceLedgerId，forkId，无 schema）。
详情读 docs/fork-contract.md（本命令不自动加载 docs/，按需在 bash 里查看）。`,
  ),
  config: topic(
    '配置（M1b）',
    `配置合并：内置默认 < <RSI_HOME>/config.json < --config/RSI_CONFIG < 命令行 flags。生效快照 <workspace>/.rsi/config.effective.json（不含密钥）。
顶层：model/budget/bash/eval/compaction/rsiHome/modes/civilization（后续里程碑另加 promotion/fork 等）。未知键拒绝。
civilization 默认：bootDigestBytes=8192；quotas={boot:1536,tools:1536,modes:512,experience:2048,memory:1024,state:1536}；kernelIntegrity=true；checkpointEvery=512；activeExperienceLimit=500；
experience={titleChars:200,textChars:4000,maxTags:16,tagChars:32,maxModes:8,maxEvidence:16,maxSupersedes:8,normalInject:8}；
prompt={maxAddendumBytes:4096,maxActiveAddenda:8,maxTotalAddendumBytes:16384}；
memory={maxFiles:32,maxFileBytes:16384,maxTotalBytes:262144,injectFiles:6,injectLineChars:160}；
recall={limit:20,maxLimit:100,maxBytes:8192,snippetChars:200}；global={enabled:true}。
校验：bootDigestBytes 1024..65536；quotas 每项 64..65536；checkpointEvery 0 或 ≥64；其余为正整数。
密钥只通过环境变量名引用，不进账本/快照/模型上下文。`,
  ),
};

// index 是动态生成的权威主题清单：列出全部 topic 与一行摘要，避免新增 topic 后漏同步。
for (const [name, entry] of Object.entries(DOC_TOPICS)) {
  if (!entry.summary) entry.summary = entry.title;
  if (name === 'index') entry.summary = '全部按需文档 topic 与一行摘要（无 topic 的默认输出）';
}
DOC_TOPICS.index.body = `${Object.entries(DOC_TOPICS)
  .map(([name, entry]) => `- ${name}: ${entry.summary}`)
  .join('\n')}\n`;

/** 按 UTF-8 字节截断，保留码点边界。 */
function truncateBytes(text, maxBytes) {
  if (maxBytes <= 0) return '';
  let out = '';
  let bytes = 0;
  for (const ch of String(text ?? '')) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/**
 * 读取安装内文档切片。只读、有界、不写账本、不读取 docs/。
 * 返回 {topic, title, text, bytes, truncated, topics}；未知 topic 返回 null。
 */
export function getDoc(topicName = 'index', { maxBytes = DOC_MAX_BYTES, installRoot = null } = {}) {
  const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, DOC_MAX_BYTES) : DOC_MAX_BYTES;
  const name = typeof topicName === 'string' && topicName !== '' ? topicName : 'index';
  if (name === 'topics') {
    const text = `可用 topic：${Object.keys(DOC_TOPICS).join(', ')}\n`;
    return { topic: 'topics', title: 'rsi doc topics', text, bytes: Buffer.byteLength(text, 'utf8'), truncated: false, topics: Object.keys(DOC_TOPICS) };
  }
  const entry = DOC_TOPICS[name];
  if (!entry) return null;
  let body = entry.body;
  // overview 可附带安装内 README 的开头（只读安装文件，不读 docs/）。
  if (name === 'overview' && installRoot) {
    try {
      const readme = fs.readFileSync(path.join(installRoot, 'README.md'), 'utf8');
      const firstSection = readme.split(/\n## /)[0].trim();
      if (firstSection) body = `${firstSection}\n\n${body}`;
    } catch {
      /* README 缺失时只用内嵌 help */
    }
  }
  let text = '';
  let truncated = false;
  const trimmed = `${body.trimEnd()}\n`;
  if (Buffer.byteLength(trimmed, 'utf8') <= cap) {
    text = trimmed;
  } else {
    truncated = true;
    const marker = '\n…[truncated；用 rsi doc <topic> 查看有界切片]\n';
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    if (cap > markerBytes + 1) {
      text = `${truncateBytes(body, cap - markerBytes)}${marker}`;
    } else {
      text = `${truncateBytes(body, Math.max(0, cap - 1))}\n`;
    }
  }
  return { topic: name, title: entry.title, text, bytes: Buffer.byteLength(text, 'utf8'), truncated, topics: Object.keys(DOC_TOPICS) };
}
