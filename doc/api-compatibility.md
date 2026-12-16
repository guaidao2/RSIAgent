# API 与兼容性

本文说明 RSIAgent 0.1.1 对外承诺哪些接口、如何版本化、哪些东西可以随实现变化，以及发布前应满足的兼容测试要求。

当前版本 `0.1.1`。适合阅读的人：插件/工具作者、集成方、维护者。

## 1. 版本策略

- 版本号遵循语义化版本（SemVer）。`package.json`、`manifest.json`（内核清单）、发布包与发布 tag 使用同一版本号。
- **对外兼容面**以本文第 2 节列出的项目为准。对已发布版本，默认只做加法：新增子命令、可选标志、可选 JSON 字段、可选配置项、新事件类型和新 schema。
- **破坏性变更**（改名或删除命令/标志/字段/事件、改变既有字段含义、改变退出码、改变配置文件语义、改变账本可读性）只在大版本（major）进行，并附带迁移步骤与兼容测试。0.1.0 是首个公开版本，本文描述的是它的基线。
- 弃用先于移除：一个接口先标记为 deprecated（文档、帮助文本或运行告警），至少保留一个次版本的读取/兼容路径，再在下一个大版本移除。当前已有的迁移告警包括 `deprecated_model_timeout_ms`、`deprecated_compaction_summary_timeout_ms` 等。
- **向后读**是承诺：新版本必须能读旧版本产生的账本、配置、工具 manifest 与 UI 插件版本目录。**向前读**不是承诺：旧版本可能拒绝或无法理解新版本写入的数据（例如全局账本对事件类型有封闭白名单，新全局事件在旧版本上会报不兼容）。
- 新增 manifest 字段同样要遵守封闭 schema：旧内核会拒绝未知字段，因此面向旧内核的插件不能携带新字段；新内核会继续接受旧 schema 的 manifest。

## 2. 稳定边界

### 2.1 对外稳定面

| 类别 | 稳定内容 |
| --- | --- |
| CLI | 已文档化的子命令与标志、退出码（0/1/2/3）、人类命令与动作内命令的区别、`--json` 模式下 stdout 的机器可读性 |
| 账本格式 | JSONL、信封字段、canonical 哈希规则、ID 格式、链式校验、`ledger.genesis` / `ledger.repaired` / `ledger.checkpoint`、全局账本 `rsi.global.ledger/1` |
| 事件 | 事件 `type` 名称与既有 `data` 字段的含义；新增事件和可选字段允许，旧事件不改义 |
| 模型工具 | `bash` 模型 schema 为 `command`（必填）、`cwd`、`timeoutMs`，不含 `expect`（旧式 `expect` 调用仍兼容）；`bash` 与 `read_image` 每回合都暴露（不按视觉能力或依赖隐藏）；`read_image` 参数 schema 固定；不可读图或依赖缺失通过 `action.rejected.reason` 的 `vision_unsupported：` / `image_dependency_missing：` 前缀报告 |
| 配置 | `rsi.config/1` 的顶层键、已文档化字段与默认值的含义、合并优先级、严格未知键与迁移告警 |
| 工具 manifest | `rsi.tool/1` 的字段集合与生命周期语义 |
| UI 插件 manifest | `rsi.plugin/1` 的字段集合、发现层级与完整性校验 |
| UI 插件进程接口 | entry 的启动参数、环境变量、fd3 ready/heartbeat 握手、只读契约 |
| UI 插件只读信息 API | 公共入口 `src/cli/read-api.mjs`（经 `RSI_READ_API`/`RSI_READ_API_VERSION` 注入）；导出 `readStatus`/`readEvents`/`readConfigShow`/`readSnapshot` 的签名、参数校验与返回 schema；只读/脱敏保证。详见 [read-api.md](./read-api.md) |
| 队列与来源 | `.rsi/requests/*.json`（`rsi.request/1`）、`.rsi/human/*.json`（`rsi.human/1`）的顶层字段与消费规则 |
| 数据布局 | `.rsi/` 与 `<RSI_HOME>/` 中承载事实的目录/文件名（见第 9 节） |
| JSON 输出 | `schema` 标识（如 `rsi.status/1`）出现时，既有顶层字段保持含义；只允许新增字段 |

### 2.2 内核实现细节（源码公开，尽量保持相对稳定，但不作为硬性接口承诺）

“源码是否公开”和“接口是否承诺稳定”是两件事。RSIAgent 的源码在 GitHub 上公开，并按 MIT 许可授权：任何人都可以按 MIT 使用、复制、修改、合并、发布、分发、再许可和/或销售副本，条件是保留版权与许可声明；软件按“现状”提供，不附带担保。这回答的是可见性与许可证。兼容性政策则是另一条线：本文（尤其是 2.1 与第 3–9 节）定义哪些对外可观察语义在跨版本时按 semver 保持兼容。MIT 不保证任何 API 稳定；反过来，稳定承诺也不限制任何人按 MIT 阅读、修改或 fork 源码。

在这个区分下再看内核：**内核的对外语义是稳定承诺，不是“内核不需要稳定”**。账本/事件与哈希/证据格式、预算与超时语义、配置与迁移规则、CLI/JSON 输出、插件与队列契约都必须向下兼容；内核实现可以重构，但不得改变这些可观察契约。本节列出的是内核实现层面的细节：它们不承诺逐字段、逐文件冻结，但我们会尽量保持模块路径、导出函数和内部结构稳定，避免无谓重构和破坏性变更；确需调整时，优先保留兼容路径、说明原因，并走版本与迁移流程。源码本身按 MIT 公开，可读、可改、可 fork；这些实现细节不作为硬性对外 API 契约。

- 源码模块路径、导出函数名与内部数据结构（例如 `src/kernel/*.mjs`、`src/providers/*.mjs`）；
- TUI 的逐帧渲染、颜色、布局细节、golden 文件；
- 日志/诊断文案的完整措辞（`errorKind`、`reason` 等稳定枚举值除外；具体消息可能变化）；
- `prompts/base.md` 与 `rsi doc` 的正文措辞（可随提示词版本优化；其哈希会改变 `promptSetSha`）；
- `.rsi/tmp/`、`.rsi/locks/`、注册表缓存、`status.json`、`host-state.json`、`ui/` 下的状态文件；
- 测试文件、fixture 与维护资料（不作为接口；发布包只包含 `package.json` 的 `files` 列表中的文件）。

插件和外部工具应通过 CLI、JSON、账本/事件、manifest、队列文件等稳定面与 RSIAgent 交互，不应依赖直接 import 内核源码；直接耦合源码模块布局不在硬性兼容承诺内。UI 插件读取工作区信息的受支持 JS 入口是公共只读信息 API（`src/cli/read-api.mjs`，经环境变量 `RSI_READ_API` 注入，见 [read-api.md](./read-api.md)）；它只暴露只读投影，属于稳定面。除此之外若未来提供通用 JS SDK，会另立稳定的入口与版本化约定。

稳定面里的“字段语义不变”不等于“字节级输出不变”：JSON 可以增加字段，文本输出可以调整排版。集成方应解析 JSON 或检查 `schema`，不要依赖整段终端文本。

## 3. 账本

### 3.1 工作区账本

- 文件：`<工作区>/.rsi/ledger/events-000001.jsonl`，每行一个 UTF-8 JSON 对象，行尾 `\n`，无 BOM。
- 信封：`{v, seq, id, ts, sessionId, runId, actor, type, data, prevHash, hash}`，目前 `v = 1`。`actor` 为 `{kind, id}`，`kind` 取 `kernel` / `agent` / `human`。
- `hash = sha256:<hex>`，其中 hex 为 `sha256(UTF-8(canonical(事件去掉 hash)))`；canonical 对对象键按 Unicode 码点排序，数组保持顺序，拒绝 NaN/Infinity/undefined/函数/symbol/bigint/非普通对象。
- `id` 目前为 `evt-<账本前缀>-<seq 8 位零填充>`；`ledgerId = led-<8hex>`，`workspaceId = ws-<8hex>`。其他对象 ID 带账本前缀：`ses-`、`run-`、`act-`、`ev-`、`chg-`、`ver-`、`int-`、`clm-`、`exp-` 等后接 `<前缀>-<8hex>`；请求/命令使用 `req-<16位时间>-<8hex>`、`cmd-<16位时间>-<8hex>`。
- 链校验以 genesis 为锚：`seq` 连续、`prevHash` 衔接、`id` 与序号一致、哈希可重算。末尾不完整行可以在启动时截尾并写 `ledger.repaired`；中间损坏拒绝启动。checkpoint 允许快启，但 `rsi verify --full` 始终从 genesis 全链校验。

事件族（名字稳定；这里不列完整字段表，字段以当前代码和账本为准）：

- 账本与恢复：`ledger.genesis`、`ledger.repaired`、`ledger.checkpoint`
- 会话与人类：`session.started`、`session.closed`、`human.hint`、`human.command`、`human.veto`
- 运行循环：`run.started`、`turn.started`、`system.assembled`、`model.response`、`model.call.failed`、`model.provider.fallback`、`action.registered`、`action.started`、`action.rejected`、`action.skipped`、`evidence.recorded`、`action.executed`、`expectation.evaluated`、`budget.exhausted`、`context.compacted`、`run.ended`
- 工具与验证：`intent.created`、`intent.state`、`change.proposed`、`change.adopted`、`change.rejected`、`verification.plan`、`verification.run`、`verification.verdict`、`tool.lifecycle`、`tool.invoked`、`tool.load.failed`、`tool.rollback`、`tool.registry.swapped`、`claim.recorded`、`experience.recorded`、`experience.retired`、`submission.rejected`、`kernel.integrity`
- 文明层：`boot.digest`、`prompt.applied`、`memory.updated`
- 全局与晋升：`promotion.proposed`、`promotion.accepted`、`promotion.rejected`、`promotion.adopted`、`promotion.failed`（写入工作区账本；具体实体写入全局账本）
- 模式：`mode.registered`、`mode.proposed`、`mode.switched`、`mode.retired`
- fork 与合并：`fork.created`、`fork.started`、`fork.status`、`fork.resumed`、`fork.paused`、`fork.completed`、`fork.cancelled`、`fork.failed`、`fork.archived`、`merge.proposed`、`merge.adopted`、`merge.rejected`
- 插件：`plugin.publish`（请求）、`plugin.enabled`、`plugin.disabled`、`plugin.lifecycle`、`plugin.rollback`、`plugin.failed`、`plugin.registry.swapped`

工作区账本的事件信封校验是通用信封校验，不按类型做封闭白名单；这给新增事件留了空间，但**不意味着旧版本理解新事件**。依赖新语义的集成方应使用写入该数据的版本。

兼容性说明（新增可选字段）：`verification.plan` 的 `data.oracle`（可选；请求自带时冻结的 oracle 规格与哈希）与 `data.oracleSource`（可选；`config` 或 `request`）是新增字段；没有这些字段的旧 plan 事件仍然有效。`verification.plan` 请求的 `payload.oracle` 同样可选，仅 `mode:"oracle"` 时允许；人工配置 `m1a.eval.oracles` 中同名 `suiteId` 优先。

兼容性说明（`expect` 可选）：`bash` 的模型 schema 已不包含 `expect`；不传时动作照常执行、证据照常记录，并写 `expectation.evaluated{verdict:"unjudged", reason:"no-expectation"}`。旧式调用带 `expect` 仍被接受，按原规则校验并判定 `met` / `violated` / `unjudged`。`action.registered.data.args` 在没有 `expect` 时不含该字段；旧账本里带 `expect` 的事件保持可读，`expectation.evaluated` 事件名与字段不变。`read_image` 仍写 `expectation.evaluated{verdict:"unjudged", reason:"read-only-tool"}`。

### 3.2 全局账本

- 文件：`<RSI_HOME>/ledger/events-000001.jsonl`，schema `rsi.global.ledger/1`；genesis 的 `data.schema` 必须是该值，`sessionId`/`runId` 恒为 null，`actor.kind` 只允许 `kernel`/`human`。
- 事件类型白名单：`ledger.genesis`、`ledger.repaired`、`ledger.checkpoint`、`experience.recorded`、`experience.retired`、`tool.lifecycle`、`tool.rollback`、`mode.registered`、`mode.retired`、`human.hint`、`plugin.lifecycle`、`plugin.enabled`、`plugin.disabled`、`plugin.rollback`。新全局事件必须进入白名单，旧版本遇到未知全局事件会报不兼容。
- 全局读方不写账本、不创建目录；缺失或 0 字节视为合法空层。损坏/不兼容/存储损坏分别以明确错误码失败。
- `<RSI_HOME>/tools/<name>/versions/<version>/` 是晋升后的不可变工具版本；目录内容与账本引用不一致会报存储损坏或标 tampered。晋升后的文件复制与哈希复验是稳定行为。
- 全局层还保存晋升后的 UI 插件版本（`<RSI_HOME>/plugins/ui/<name>/versions/<version>/`）；全局晋升写 `plugin.lifecycle` 与 `plugin.enabled`，全局退休写 `plugin.disabled`。

## 4. 插件 manifest 与 UI 插件接口

### 4.1 工具 manifest：`rsi.tool/1`

允许的顶层字段（封闭集合）：`schema`、`name`、`version`、`kind`、`description`、`runtime`、`entry`、`args`、`exitCodes`、`timeoutMs`、`requires`、`createdForIntent`、`integrity`、`modes`、`modeBinding`。

- `name` 匹配 `^[a-z][a-z0-9-]{0,31}$`，保留名不可用；`version` 为合法 semver；`runtime` 为 `node` 或 `bash`。
- `entry` 为版本目录内相对 POSIX 路径，不能是 `manifest.json`，必须出现在 `integrity.files` 中。
- `args.usage` 必填（1..300 字符）；`args.options` 最多 32 项，每项 `{name,type,required?,description}`。
- `exitCodes` 必须含 `"0"`，其余键为 0..999 的字符串码；`timeoutMs` 为 100..600000 的整数。
- staging 草稿禁止携带 `integrity`；内核在发布/采纳时生成并校验快照。`integrity` 字段为 `{manifestSha256, filesSha256, files, generatedAt?}`；UI 快照另含 `snapshotSha256`。
- `createdForIntent` 必须是本工作区账本前缀对应的 intent ID。

### 4.2 UI 插件 manifest：`rsi.plugin/1`

允许的顶层字段：`schema`、`name`、`version`、`kind`、`entry`、`runtime`、`requires`、`ui`、`description`、`createdAt`；`integrity` 只由内核写入。字段要求：

- `name`：`^[a-z][a-z0-9-]*$`，≤32，非保留名，且等于目录名；`version`：合法 semver，且等于目录名；`kind` 必须是 `ui`；`runtime` 必须是 `node`。
- `entry`：版本目录内相对 POSIX 路径，非 `manifest.json`，且被 `integrity.files` 收录。
- `requires`：只允许 `node`（`>=X[.Y[.Z]]` 或精确版本）和 `commands`（最多 16 项）。
- `ui`：`title`（1..100）、`terminal: true`、`minWidth`（60..200）、`minHeight`（16..80）、`refreshMs`（100..5000）、`color`（`auto|never|always`）、`readOnly: true`、`snapshot: true`。
- 版本目录完整性：`integrity.files` 与目录内全部普通文件双向一致（排除根 manifest.json）；`manifestSha256`、`filesSha256`、`snapshotSha256` 可重算。文件集合或哈希不符即拒绝加载。

### 4.3 UI 插件进程接口

UI 插件由 `rsi tui` 启动器以独立进程运行，当前协议版本由环境变量 `RSI_UI_PROTOCOL=1` 标识。接口：

- 启动命令：`node <entry>`；参数包含 `--workspace <绝对路径>`、`--color auto|never|always`、`--plugin <name>@<version>`，以及可选的 `--session <id>`、`--new`、`--tab <tab>`、`--filter <text>`。快照/预览与 oracle 套件会使用 `--snapshot --width <N> --height <N> --color never`，并可选 `--now <ISO>`、`--after-seq <N>`；插件必须支持这种单帧、无 ANSI、不写文件的输出模式。
- 环境变量：`RSI_WORKSPACE`、`RSI_HOME`、`RSI_CLI`（内核 CLI 路径）、`RSI_UI_PROTOCOL`、`RSI_UI_COLOR`、`RSI_VERSION`、`RSI_READ_API`（公共只读信息 API 入口的绝对路径）、`RSI_READ_API_VERSION`（当前 `"1"`）；可选 `RSI_CONFIG`、`RSI_REFRESH_MS`、`RSI_HEARTBEAT_MS`、`RSI_EVENT_WINDOW`、`RSI_ACTION_WINDOW`、`RSI_UI_SELF`、`RSI_UI_FALLBACK_FROM`、`RSI_UI_DIRECT_READ`（`"0"` 时禁用 API、强制走 CLI 回退；启动器从自身环境转发）。provider 密钥不会传入。
- 握手：插件通过 fd 3 写 JSON 行。`{"type":"ready"}` 表示已就绪；`{"type":"heartbeat"}` 表示存活。启动器按 ready 超时、heartbeat 超时与实际退出判断失败。
- 数据访问：**首选**公共只读信息 API——插件在自己进程内 `await import(pathToFileURL(process.env.RSI_READ_API).href)`，调用 `readStatus`/`readEvents`/`readConfigShow`/`readSnapshot` 直读与 CLI `--json` 同语义的投影（不 spawn CLI、不依赖启动器喂数据）；所有 UI 插件（内置与外部）使用同一入口，无内置特判。API 不可用（未注入、加载失败、版本不符）或显式设置 `RSI_UI_DIRECT_READ=0` 时，插件回退为通过 `RSI_CLI` 调只读命令（`status --json`、`events --json`、`config show --json`）。完整契约（options/返回 schema/参数校验/脱敏/undefined 字段的 JSON 等价性/版本协商/回退）见 [read-api.md](./read-api.md)。人类命令写 `<工作区>/.rsi/human/`；插件不应直接写账本或配置，API 也不暴露任何写句柄/锁/密钥。`readOnly` 与 `snapshot` 是契约与校验项，不是 OS 沙箱：插件以同一 OS 用户运行，技术上仍可直接访问文件系统。
- 预览：`rsi tui --plugin <name>@<version> --snapshot` 可用于验证 stable/trial/builtin 版本（不接受 candidate）。`rsi plugin validate <versionDir>` 校验 manifest 与完整性。

UI 插件接口属于对外兼容面：新增参数/环境变量时保留既有项；破坏性调整需要新的协议版本与迁移期。`0.1.1` 的实际行为以内置 `plugins/ui/tui/versions/1.0.0` 与 `src/cli/tui.mjs` 为准。

### 4.4 队列文件

- `.rsi/requests/<requestId>.json` 与 `.rsi/human/<commandId>.json` 使用各自的封闭 schema（`rsi.request/1`、`rsi.human/1`）；顶层并集为 `schema`、`commandId`、`kind`、`createdAt`、`origin`、`channel`、`source`、`confirmed`、`payload`。
- 任何 `.rsi/human/*.json` 文件来源都记为 `channel:"file", verified:false`；TUI 队列记 `ui`/`false`。`cli/true` 只由受信控制事务直接追加事件时产生。来源字段用于审计，不是授权。
- 未知 kind 与宿主启动类命令保留为 pending；畸形/越权字段按队列校验拒绝。动作内调用仅限人类的命令退出 2。
- `verification.plan` 请求的 `payload.oracle` 是可选字段（对象，仅 `mode:"oracle"`）；不提供时仍走原有的 `suiteId` + 配置路径。请求自带 oracle 的 `cwd`/`files` 必须位于工作区内，内核校验字段、`kind`、`suiteId` 并冻结文件哈希；人工配置同名 `suiteId` 优先。旧请求/旧 plan 不含该字段仍然有效。

## 5. 配置

- 配置 schema `rsi.config/1`；顶层键封闭：`model`、`budget`、`bash`、`eval`、`compaction`、`rsiHome`、`modes`、`civilization`、`promotion`、`fork`、`image`、`ui`、`m1a`（`m1a` 也常由外部文件提供，是可选的人类预置 oracle/评估阈值；oracle 也可随验证请求自带）。
- 合并顺序：内置默认 < `<RSI_HOME>/config.json`（或唯一 YAML）< `--config`/`RSI_CONFIG` < 环境标量层与 `RSI_MODEL`/`RSI_MODEL_BASE_URL` 兜底 < 命令行标志。
- 密钥：`model.apiKeyEnv` 是环境变量名，`model.apiKey` 是只能经 `--stdin-json` 或 `rsi setup --api-key-stdin` 写入的内联值。生效时环境变量优先；同一文件同时写两者报 `secret_conflict`。密钥不进入账本、`config.effective.json`、日志、模型上下文或 UI 渲染。
- 旧配置兼容：旧字段被保留读取；被忽略的字段必须给出告警（如 `model.timeoutMs`、`compaction.summaryTimeoutMs`）；`budget.mode` 的输入别名 `infinite` 归一为 `unlimited`。新配置字段应有安全默认值，缺失时沿用旧行为。
- `setup` / `config set` 只写 `<RSI_HOME>/config.json`（0600，POSIX；Windows 尝试 icacls）；只有 YAML 时拒绝写入并提示迁移。写入使用 temp + fsync + rename，且先校验（可选连接测试）再落盘。
- 新增配置项不能改变既有配置的含义；改变默认值属于行为变更，需要在发布说明中单列，并在影响既有行为时提供显式迁移项。

## 6. CLI 与 JSON 输出

### 6.1 CLI

- 子命令与已文档化的标志属于稳定面；新增标志不得让旧调用改变行为。`rsi help --all`（完整命令索引）与子命令 help（`rsi <cmd> --help` / `rsi help <cmd>`）是权威的参数说明。
- 退出码：`0` 成功；`1` 运行/校验失败或数据损坏；`2` 用法/配置错误、未知会话、动作内调用仅限人类的命令；`3` 工作区锁或全局锁被占用。新增错误场景应尽量归入现有分类，需要新码时必须在大版本。
- `rsi verify plan --oracle-config <file>`：文件解析失败、套件缺失/多套件未给 `--suite`、`kind` 不匹配、与 `--mode trial` 同用等本地参数错误退出 2 且不写请求；请求携带的 oracle 再由内核做工作区路径、类型、`suiteId` 与文件可用性校验。
- `--json` 模式的正常输出是 stdout 上的一行/一个 JSON 文档；诊断信息写 stderr。账本损坏等情况下，某些命令仍会先输出可读 JSON 再以非零码退出（如 `status --json`），集成方应同时检查退出码与输出。

### 6.2 JSON schema 标识

当前出现的稳定 `schema` 值：

| 输出/文件 | schema |
| --- | --- |
| `rsi status --json` | `rsi.status/1` |
| `rsi events --json` | `rsi.events/1` |
| `rsi config show/get/set --json` | `rsi.config/1` |
| `rsi boot --json`、`boot.digest` 事件 | `rsi.boot.digest/1` |
| `rsi tools --json` | `rsi.tools/1` |
| `rsi plugin list/show/validate/pending --json` | `rsi.plugins/1` |
| 插件注册表文件 | `rsi.plugins.registry/1` |
| 工具注册表 / 解析快照 | `rsi.registry/1` / `rsi.resolve/1` |
| TUI host 状态 | `rsi.ui-host/1` |
| 工具 manifest / UI manifest | `rsi.tool/1` / `rsi.plugin/1` |
| 内核清单 | `rsi.kernel.manifest/1` |
| 全局账本 / 全局层 / 全局头 | `rsi.global.ledger/1` / `rsi.global.layer/1` / `rsi.global.head/1` |
| 请求 / 人类命令 | `rsi.request/1` / `rsi.human/1` |
| 公共只读 API 聚合返回（`readSnapshot`） | `rsi.tui-data/1`（内部字段 `status` 为 `rsi.status/1`、`config` 为 `rsi.config/1`、`events` 项与 `rsi.events/1` 相同） |
| fork 快照 / seed / origin / control / workspace | `rsi.fork.snapshot/1`、`rsi.fork.seed/1`、`rsi.fork.origin/1`、`rsi.fork.control/1`、`rsi.fork.workspace/1` |
| m1a 配置 / oracle 结果 | `rsi.m1a.config/1` / `rsi.oracle-result/1` |
| prompt set / quarantine 标记 | `rsi.promptset/1` / `rsi.quarantine/1` |

`setup --json` 成功时输出 `{type:"setup.result", ...}`（无密钥）。并非每条命令都带 `schema`；集成方应以实际 JSON 顶层字段为准，并容忍新增字段。已有顶层字段不得改名或改变类型。

## 7. 数据布局承诺

承载事实、属于兼容面的位置：

- `<工作区>/.rsi/workspace.json`
- `<工作区>/.rsi/ledger/`
- `<工作区>/.rsi/blobs/`
- `<工作区>/.rsi/memory/`（含 `.snapshots/`）
- `<工作区>/.rsi/prompts/addenda/`
- `<工作区>/.rsi/tools/<name>/versions/<version>/`、`<工作区>/.rsi/staging/tools/`、`<工作区>/.rsi/bin/`
- `<工作区>/.rsi/plugins/ui/<name>/versions/<version>/`、`.rsi/staging/plugins/ui/`、`.rsi/plugins/registry.json`
- `<工作区>/.rsi/requests/`、`.rsi/human/`、`.rsi/evidence-requests/`（含 `processed/`、`quarantine/`）
- `<工作区>/.rsi/forks/<forkId>/`（快照、seed、子工作区、控制）
- `<RSI_HOME>/ledger/`、`<RSI_HOME>/tools/`、`<RSI_HOME>/plugins/ui/`、`<RSI_HOME>/config.json`
- `<RSI_HOME>/locks/` 中的锁格式与位置

运行时/派生文件（可重建、不作为事实源）：`.rsi/tmp/`、`.rsi/locks/`、`tools/registry.json`、`fork/status.json`、`ui/`、`.rsi/config.effective.json`（是快照，可重算，但字段语义按配置 schema 读）。不要把这些文件当成唯一可恢复的数据。

## 8. 弃用流程

1. 在文档、`--help`、配置告警或 `rsi doc` 中标注 deprecated，写清替代项；能给出自动迁移的尽量给出。
2. 旧行为继续可用，至少覆盖一个次版本（配置字段则可跨更久）；出现告警但不能失败。
3. 只有在大版本中移除；移除时给出迁移说明与兼容测试结论。
4. 破坏性变更需要迁移脚本/步骤时，随发布说明一起提供；迁移不得要求用户手工编辑账本。

## 9. 兼容测试要求

以下测试是发布前必须满足的兼容门禁（按当前实现整理，具体测试文件可以随仓库演进）：

1. **旧账本回放。** 准备每个已发布版本的账本 fixture（至少一个工作区账本、一个全局账本，覆盖该版本的核心事件）。新版本必须能通过 `rsi verify --full`，并能正常执行 `rsi status --json`、`rsi events`、`rsi boot`、`rsi recall`、`rsi tools`、`rsi experience list`、`rsi plugin list`。只读命令不得改写旧账本、不得创建 `.rsi`。
2. **旧配置加载。** 每个已发布版本的 JSON 与 YAML 配置 fixture 在 `rsi config show --json` 与启动路径上必须可加载；缺失的新字段使用默认值；已废弃字段按约定告警且仍生效；`budget.mode:"infinite"` 等既有别名保持兼容。严格 loader 仍拒绝未知字段。
3. **旧工具 manifest。** 旧版本 `rsi.tool/1` 版本目录在发布校验、解析与加载中仍有效；旧 manifest 不含新字段时按默认语义处理；完整性重算规则不变或有迁移说明。
4. **旧 UI 插件。** 旧版本 `rsi.plugin/1` 版本目录通过 `rsi plugin validate`；启动器能按旧 manifest 拉起并完成 ready/heartbeat；回退链（active → previousStable → builtin）行为不变。
5. **事件与投影。** 旧账本上的工具/经验/模式/claim/intent/fork/插件投影与上一版本一致（允许新增字段，不允许既有字段变义）；缺少 `oracle` / `oracleSource` 的旧 `verification.plan` 事件仍可投影与执行；带或不带 `expect` 的动作事件都可投影；`rsi audit <id>` 仍能追溯旧对象。
6. **JSON 输出。** 对带 `schema` 的输出做“既有字段为超集”检查（类型与含义不变），不要求整段字节一致；`schema` 只在破坏性变更时升级。
7. **CLI 契约。** 文档化命令/标志的退出码与人类/动作内限制不变；`rsi help --all` 与子命令 help 覆盖稳定参数；新增标志不改变旧调用结果。
8. **fixture 管理。** fixture 存放在仓库测试目录（不随发布包分发），不依赖本机临时路径、真实密钥或外网；测试使用假服务或密封的静态数据。至少保留上一发布主版本与每个次版本的 fixture；主版本迁移期保留上一主版本，或提供可复现的迁移测试。
9. **公共只读信息 API。** 内置与外部 UI 插件使用同一入口（`RSI_READ_API`）；API 输出与对应 CLI `--json` 逐字段一致；只读调用不创建 `.rsi`、不改账本/配置/锁；损坏账本与配置脱敏语义不回退；非法事件参数（如 `tail:0`、`limit>2000`）显式失败；`RSI_UI_DIRECT_READ=0` 经启动器转发后确实回退到 CLI spawn（见 `tests/m1e-tui-dataplane.test.mjs`）。

不满足上述要求的新版本不应发布，除非该版本就是一次明确标注的大版本破坏性变更，并同时更新本文的兼容矩阵与迁移说明。

## 10. 当前实现、承诺与计划

| 项目 | 0.1.1 当前实现 | 对外承诺 | 计划中 |
| --- | --- | --- | --- |
| 内核对外语义（账本/事件/证据、预算/超时、配置/迁移、CLI/JSON、插件/队列） | 已实现 | 稳定承诺，必须向下兼容；实现可重构但不得改变可观察契约 | 只增不改 |
| 账本信封与哈希链 | 已实现，`v:1` | 旧账本可由新版本校验与读取 | 新事件类型只增不改 |
| 全局账本 schema | `rsi.global.ledger/1`，事件白名单 | 旧全局账本可读；不承诺旧版本读新全局事件 | 新全局事件需升版本/迁移 |
| 工具/UI manifest | `rsi.tool/1`、`rsi.plugin/1`，封闭 schema | 新版本读旧 manifest；旧版本读新字段不承诺 | 新字段需 schema 版本策略 |
| UI 插件协议 | 独立进程、fd3 ready/heartbeat、`RSI_UI_PROTOCOL=1` | 保留既有参数/环境变量/握手 | 协议升级需新版本标识 |
| 公共只读信息 API（UI 插件） | `RSI_READ_API` 注入 `src/cli/read-api.mjs`，`RSI_READ_API_VERSION=1`；导出 `readStatus`/`readEvents`/`readConfigShow`/`readSnapshot`；内置 TUI 与外部插件共用；`RSI_UI_DIRECT_READ=0` 回退 CLI | 只读/脱敏/参数校验/返回 schema 稳定，只做加法；不暴露写句柄或密钥；详见 [read-api.md](./read-api.md) | 新只读能力以新增导出/可选字段加入；破坏性变更递增 `READ_API_VERSION` 并保留 CLI 回退 |
| 配置 schema | `rsi.config/1`，严格未知键，迁移告警 | 旧配置可读；默认值与优先级稳定 | 新增字段带默认值 |
| CLI JSON | 上表的 `schema` 前缀 | 现有字段只增不改，`schema` 不随小版本变化 | 新增 schema 值允许 |
| 旧版本读新数据 | 不保证；全局事件白名单会拒绝未知类型 | 向后读是承诺，向前读不是 | 若需向前兼容，另立 schema 版本 |
| 兼容 fixture | 由测试目录维护 | 每次发布按第 9 节执行兼容测试 | 覆盖更多历史版本 |
| 请求自带 oracle（`payload.oracle` / `oracleSource`） | 已实现：`payload.oracle` 可选，plan 冻结哈希并记录来源；人工配置同名优先 | 只增不改；不含 `oracle` 的旧请求与旧 plan 仍兼容 | 扩展套件种类需新 schema/版本 |
| bash 的 `expect` | 模型 schema 不含 `expect`；无 `expect` 时正常执行并写 `unjudged`（`no-expectation`）；旧式 `expect` 仍兼容 | 旧事件/旧调用可读可用；事件名与字段只增不改 | — |
| read_image 可见性 | 所有模型每回合暴露；非视觉/缺依赖调用明确失败；`deepseek-flash` 为已知视觉模型（1M/64k） | 不按模型或依赖隐藏工具；失败通过 `action.rejected` 报告 | — |
| 源码模块布局/导出函数/内部数据结构与 TUI 渲染细节 | 源码公开，尽量保持 | 尽量保持相对稳定，但不构成硬性对外 API 契约；调整时优先兼容、说明原因并走版本与迁移 | — |
| 外围 pack 插件/Web UI | 未实现 | — | 属于后续计划，接口未定 |
| 全局 UI 插件晋升 | 已实现：工作区 UI 版本 stable+enabled、oracle `met`/`verdict`、真实 run 使用 ≥ `promotion.minRealUses`（默认 3）次且覆盖 ≥ `promotion.minSessions`（默认 2）个会话、未被 veto，且 `civilization.global.enabled` 允许写入；写全局 `plugin.lifecycle` + `plugin.enabled` 并复制到 `<RSI_HOME>/plugins/ui`，全局退休写 `plugin.disabled` | 按证据与阈值自动判定，无前置人工审批；人类保留可选 stop/veto/hint/constraint 等监督 | 更多全局插件控制入口 |

如果你在写插件或集成，建议：只依赖本文列出的稳定面；读取账本时用当前版本的 `rsi verify`/`rsi status --json` 等投影而不是手写解析全部事件；对 JSON 做超集断言；在升级前用旧账本/旧配置 fixture 回归。
