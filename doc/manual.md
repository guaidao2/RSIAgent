# 用户手册

本手册对应 RSIAgent 0.1.1。命令和默认值以当前实现为准；完整参数以 `rsi help --all`（完整命令索引）、`rsi <子命令> --help`（或 `rsi help <子命令>`）为准，所有子命令和嵌套子命令都支持这些写法（例如 `rsi help fork create`、`rsi fork create -h`）；帮助只读，不加载配置、不需要密钥、不写账本。配置默认值可用 `rsi config show --json` 查看。

## 目录

- [1. 环境要求](#1-环境要求)
- [2. 安装](#2-安装)
- [3. 开箱配置：rsi setup](#3-开箱配置rsi-setup)
- [4. 配置层](#4-配置层)
- [5. 运行：run、会话与预算](#5-运行run会话与预算)
- [6. 模型传输、超时、重试与压缩](#6-模型传输超时重试与压缩)
- [7. TUI 使用说明](#7-tui-使用说明)
- [8. 自写工具](#8-自写工具)
- [9. 模式](#9-模式)
- [10. 全局层与晋升](#10-全局层与晋升)
- [11. fork](#11-fork)
- [12. 插件](#12-插件)
- [13. read_image](#13-read_image)
- [14. 数据布局](#14-数据布局)
- [15. 已知限制与安全边界](#15-已知限制与安全边界)
- [16. 故障排查](#16-故障排查)
- [17. 速查：退出码、环境变量与默认值](#17-速查退出码环境变量与默认值)

---

## 1. 环境要求

- Node.js **>= 22.20.0**。
- 一个可用的 bash：
  - Windows 使用 Git Bash（需要 `uname -s` 为 `MINGW*` 或 `MSYS*`）。
  - Linux/POSIX 使用系统 bash（需要 `uname -s` 为 `Linux`）。
- 可选依赖：`sharp` 与 `file-type`（`read_image` 读图需要）；`yaml`（读取 YAML 配置需要）。它们装在 `optionalDependencies` 里；前两者缺失时 `read_image` 的 schema 仍会暴露，但调用会返回明确的 `image_dependency_missing`（不会读图或写入图像证据），读取 `.yaml/.yml` 配置会报 `yaml_dependency_missing`，JSON 配置和 `rsi setup` 不受影响。

工作区默认是当前工作目录，数据放在 `<工作区>/.rsi/`。全局层在 `<RSI_HOME>/`，默认是 `<用户主目录>/.rsi`。

## 2. 安装

### 2.1 GitHub 一键安装

需要 Git、Node.js `>= 22.20.0` 和 npm。Linux / macOS / WSL / Git Bash 里：

```bash
curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash
rsi setup
```

脚本默认取最新 Release tag，克隆后执行 `npm install -g` 写入全局 `rsi` 命令；npm 只用于安装依赖，不需要登录。交互运行时会询问 Git 源，也可显式指定：

```bash
curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- \
  --mirror https://ghproxy.net/https://github.com

curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- \
  --repo-url https://example.com/guaidao2/RSIAgent.git --version v0.1.1 --prefix "$HOME/.local"
```

`--mirror` 是 Git 镜像前缀（脚本会拼接 `/guaidao2/RSIAgent.git`）；`--repo-url` 是完整仓库地址；`--prefix` 是 npm 全局安装前缀；`bash scripts/install.sh --help` 查看全部选项。默认 npm 全局前缀不可写时会回退到 `$HOME/.local`，需要把对应 bin 目录加入 PATH。安装过程不会改 `~/.rsi` 配置或已有工作区。

已经克隆到本地时，在仓库根目录运行：

```bash
bash scripts/install.sh --local
```

脚本会直接打包当前检出的源码并安装，不再访问 GitHub，也不需要 `git`；`--version`、`--mirror`、`--repo-url` 在 `--local` 下会被忽略，`--prefix` 仍然有效。

### 2.2 npm 安装

```bash
npm install -g @guaidao2/rsiagent
rsi --version
rsi setup
```

需要 Node.js `>= 22.20.0`，安装时只装运行依赖，不需要 npm 登录。

### 2.3 从源码运行

不想全局安装，或想直接看源码时：

```bash
npm ci
node src/cli/rsi.mjs --version
node src/cli/rsi.mjs --help
```

也可以 `npm link` 后直接用 `rsi`。源码运行与全局安装行为一致；下文示例中的 `rsi` 都可以替换成 `node <仓库目录>/src/cli/rsi.mjs`。

## 3. 开箱配置：rsi setup

首次使用建议先跑一次配置向导：

```bash
rsi setup
```

交互流程会依次询问 provider、baseUrl、model、密钥来源、contextWindow、maxOutputTokens、可选的 budget.mode，然后执行连接测试、展示配置 diff，确认后原子写入 `<RSI_HOME>/config.json`（权限 0600）。整个过程不写账本，取消不会落盘（Ctrl-C 退出码 130）。

- provider：`openai-compatible`（默认）或 `anthropic`。
- 密钥来源：`env`（只记录环境变量名，推荐）或 `inline`（直接输入并写入配置文件，输入不回显）。默认变量 `RSI_MODEL_KEY` 为空或未设置时，向导不会直接失败，而是在当前流程内让你选择直接输入、换一个环境变量名或取消；已填写的 provider/baseUrl/model 保留。
- contextWindow 默认 `1,000,000`，maxOutputTokens 默认 `64,000`，即使没改也会显式写入配置。
- 连接测试默认执行；失败会给出分类与下一步。非交互模式下测试失败不写配置，退出码 1。

非交互示例（密钥走环境变量）：

```bash
export RSI_MODEL_KEY="..."
rsi setup --non-interactive \
  --provider openai-compatible \
  --base-url https://api.example.com/v1 \
  --model my-model \
  --api-key-env RSI_MODEL_KEY \
  --context-window 1000000 \
  --max-output-tokens 64000
```

内联写入配置（密钥从 stdin 读一行，不显示、不写进账本和快照）：

```bash
printf '%s\n' "$RSI_MODEL_KEY" | rsi setup --non-interactive \
  --base-url https://api.example.com/v1 \
  --model my-model \
  --api-key-stdin
```

离线只写配置、跳过连接测试时加 `--no-test`。`--json` 成功时输出一行 `setup.result`（不含密钥）；`--rsi-home <dir>` 可指定写入目录。退出码：0 成功，1 连接测试失败，2 参数/配置/缺凭据，130 取消。

> 密钥安全：密钥只通过环境变量名（`model.apiKeyEnv`）或 0600 配置文件里的内联字段保存。生效时优先使用环境变量，其次才是内联密钥；同一文件同时写两者会报 `secret_conflict`。密钥值不写入账本、不写入 `config.effective.json`、不写入日志、不进入 TUI 渲染；`rsi config show` 只显示 `***`。bash 动作的环境按白名单构造，密钥变量不会传给它。

## 4. 配置层

### 4.1 优先级与文件

配置合并顺序（从低到高）：

1. 内置默认值；
2. `<RSI_HOME>/config.json`（或唯一存在的 `config.yaml` / `config.yml`；三者并存会报歧义）；
3. `--config <file>` 或环境变量 `RSI_CONFIG` 指定的文件；
4. 环境变量标量层（如 `RSI_MODEL_STREAM`、`RSI_MODEL_CONNECT_TIMEOUT_MS`、`RSI_BUDGET_MODE` 等），以及未显式配置时的 `RSI_MODEL` / `RSI_MODEL_BASE_URL` 兜底；
5. 命令行标志。

`<RSI_HOME>` 由 `--rsi-home`、环境变量 `RSI_HOME`，或默认 `<用户主目录>/.rsi` 决定。配置写入命令（`setup`、`config set/unset`）只写 `<RSI_HOME>/config.json`，不接受 `--config`。

未知顶层字段会被拒绝并给出“是否想写 X”的建议，不会静默忽略。配置文件是封闭 schema。顶层段包括 `model`、`budget`、`bash`、`eval`、`compaction`、`rsiHome`、`modes`、`civilization`、`promotion`、`fork`、`image`、`ui`、`m1a`。

YAML 配置可以读取（需要可选依赖 `yaml`），但 `setup` / `config set` 在只有 YAML 时会拒绝写入并提示先迁移为 JSON，以免产生 JSON 与 YAML 并存的歧义。

### 4.2 查看和修改

```bash
rsi config show                            # 生效配置、来源、告警、文件（密钥 ***）
rsi config show --json
rsi config get model.contextWindow
rsi config set budget.mode unlimited --json
rsi config unset model.maxTokens --json

# 补丁从 stdin 读；可含 model.apiKey（只接受这种写法）
echo '{"model":{"contextWindow":200000,"maxOutputTokens":16000}}' \
  | rsi config set --stdin-json --dry-run --json
```

`config set <path> <value>` 不能把 `model.apiKey` 当位置参数传入；密钥只接受 `--stdin-json` 或 `rsi setup --api-key-stdin`。写入前会校验、可选连接测试（`--test-connection`），并以临时文件 + fsync + 0600 + rename 落盘；Windows 上会尝试用 icacls 收紧权限，失败会发出告警。POSIX 上如果配置文件或 `--config` 文件对 group/other 可读，会发出 `config_permissions_too_open` 告警。

### 4.3 常见配置项

- `model`：`provider`、`model`、`baseUrl`、`apiKeyEnv`、`contextWindow`、`maxOutputTokens`、`maxTokens`、`stream`、`streamFallback`、`connectTimeoutMs`、`idleTimeoutMs`、`totalTimeoutMs`、`maxStreamBytes`、`streamIncludeUsage`、`retry.*`、`fallback.*`、`anthropicVersion`、`vision`、`reasoning`，以及仅经 stdin 写入的 `apiKey`。
- `budget`：`mode`、`maxTurns`、`maxActions`、`wallClockMs`、`maxTokens`。默认 `limited` / 40 / 100 / 7200000 / null。
- `bash`：`path`、`envAllowlist`、`timeoutMs`（默认 120000）、`maxTimeoutMs`（600000）、`maxStreamBytes`（64 MiB）、`killGraceMs`（500）。
- `eval`：`maxScanBytes`（8 MiB）、`regexTimeoutMs`（1500）。
- `compaction`：`enabled`、`thresholdRatio`（0.70）、`reserveTokens`、`keepRecentActions`（6）、`maxPerRun`、摘要相关上限、`summaryModel`、`maxContextOverflowRetries`（2）。
- `civilization`：`bootDigestBytes`（8192）、`quotas`、`kernelIntegrity`、`checkpointEvery`（512）、`activeExperienceLimit`（500）、`experience.*`、`prompt.*`、`memory.*`、`recall.*`、`global.enabled`。
- `promotion`：`auto`（true）、`minRealUses`（3）、`minSessions`（2）、`maxAttempts`（3）、`lockWaitMs`、`lockLeaseMs`、`readWaitMs`、`scan.maxBytes`、`scan.maxFiles`。
- `fork`：`root`、`maxDepth`（2）、`maxActiveChildrenPerParent`（2）、`maxChildrenPerParent`（4）、`maxTotalPerTree`（8）、`maxWorkspaceCopyBytes`、`defaultBudget`、`maxBudget`、`maxWallClockMs`、`recover.*`、`allowUnlimited`、`merge.*`、`allowGlobalPromotion`（false）。
- `image`：`maxOriginalBytes`（20 MiB）、`maxPixels`（40,000,000）、`maxLongEdge`（2048）、`maxOutputBytes`（3 MiB）。
- `ui`：`color`、`refreshMs`、`minWidth`、`minHeight`、`startTimeoutMs`、`heartbeatMs`、`hangMs`、`quarantineAfterFailures`、`eventWindow`、`actionWindow`。
- `m1a`：可选的 oracle 注册表与评估阈值（`maxCandidatesPerIntent`、`maxVerificationsPerIntent`、`trialStableUses` 等）。可以把 m1a 配置放在工作区之外的文件里，用 `--m1a-config <file>`、环境变量 `RSI_M1A_CONFIG`，或安装目录下的 `config/rsi.config.json` 提供；优先级为：内置默认 < 安装目录兜底 < 主配置的 `m1a` 段 < `RSI_M1A_CONFIG` < `--m1a-config`。人类 m1a 文件不能位于工作区内；agent 的 `--oracle-config` 文件可在工作区内，但其引用的 `cwd`/`files` 必须在工作区内（见 8.3）。oracle 不是人类前置条件：agent 可在 `rsi verify plan` 用 `--oracle-config <file>` 随请求自带；人工配置同名 `suiteId` 优先。

### 4.4 迁移告警与校验

- 旧字段 `model.timeoutMs`、`compaction.summaryTimeoutMs` 仍可读取，但会被忽略并产生 `deprecated_model_timeout_ms` / `deprecated_compaction_summary_timeout_ms` 告警；请改用 `model.totalTimeoutMs` 或流式超时。
- `budget.mode` 接受 `limited`、`unlimited`，输入别名 `infinite` 归一为 `unlimited`。`maxTurns/maxActions/wallClockMs` 为 0 或负数仍然非法（0 不表示无限）。
- 模型能力未知时会看到 `capability_unknown` 告警，此时使用内置默认 `contextWindow=1000000`、`maxOutputTokens=64000`。已知模型的能力会被保守推断；显式配置优先，超过已知能力时配置保留原值、生效值夹取并给出告警。
- `rsi config show --json` 里的 `missing` 会列出缺失的必填项（通常是 `model.model`、`model.baseUrl` 或 `credential`）。

## 5. 运行：run、会话与预算

### 5.1 基本用法

```bash
rsi run --goal "在 hello.txt 写入 hello，并验证文件内容包含 hello"
rsi run --continue
rsi run --continue --session <session-id>
rsi run --goal "..." --hint "只修改 src/ 下的文件" --kind constraint --persistence workspace
```

- `--goal` 新建会话必填。
- `--continue` 沿用最近会话（或 `--session` 指定会话）的 goal 与历史 hint。
- `--session <id>` 指定会话；`--hint` 可重复，`--kind` 为 `directive`（默认）/`constraint`/`correction`/`info`，`--persistence` 为 `session`（默认）/`workspace`。
- 常用运行限制：`--max-turns`（40）、`--max-actions`（100）、`--wall-clock-ms`（7200000）；模型相关：`--provider`、`--model`、`--base-url`、`--api-key-env`、`--anthropic-version`。
- `rsi status [--json] [--boot]` 只读查看账本摘要；`rsi status` 不会获取写锁、修复残行或创建 `.rsi`。
- `rsi events [--json] [--after-seq N] [--tail N] [--types a,b] [--run <runId>] [--session <id>]` 只读事件流，默认最多 500 条，上限 2000。

`rsi run` 是单写入者模型：同一工作区同一时刻只允许一个内核进程，第二个 `rsi run` 会因工作区锁退出 3。一次 run 结束时是模型不再调用工具，或预算/取消/失败；RSI 不自动判定“用户目标已经达成”。

### 5.2 会话与续跑

- 新会话从当前工作区的账本装配：约束、生效工具、经验、模式、提示词补丁、记忆、开放 intent、未知动作；不重放旧对话。
- `--continue` 从最近未关闭、非 fork 会话恢复（也可以用 `--session` 显式指定）。关闭的会话默认跳过；fork 子会话不会出现在父工作区的默认恢复中。
- `rsi tui` 默认恢复最近一次未关闭、非 fork 的会话；`--new` 跳过默认恢复，`--session <id>` 显式指定。
- 人类提示会作为 `human.hint` 写入账本，`--kind constraint` 的提示每次装配都会带上，且不受模式影响。

### 5.3 预算：limited 与 unlimited

默认 `budget.mode=limited`，上限为 40 回合、100 个动作、7,200,000 ms；`maxTokens` 默认 `null`。达到上限时写 `budget.exhausted`，run 以 `budget` 状态结束。

`unlimited`（输入 `infinite` 归一）解除的是强制停止：不再因为 turns/actions/wallClock 或 run 级 token 上限而停；仍会保留并记录数值上限，网络连接/流空闲超时、工具超时、重试次数与等待上限、压缩/验证成本上限、输出与磁盘上限以及人类 stop 都继续生效，用量照常逐次记账。`status` 与 TUI 对 unlimited 显示 `∞`。

```bash
rsi run --goal "..." --budget-mode unlimited
rsi run --continue --budget-mode limited --max-actions 50
```

`--continue` 若没有显式给预算覆盖，会继承上一 run 的 mode/limits 与已用计数（carried）；一旦显式给 `--budget-mode`、`--max-turns`、`--max-actions`、`--wall-clock-ms` 或 `RSI_BUDGET_MODE`，carried 会重置。只修改配置文件不会改变已有 run 的续跑预算。

### 5.4 退出码

- `0`：正常（idle、budget 或只读命令成功）。
- `1`：运行失败、校验失败、账本/全局层损坏。
- `2`：用法或配置错误、未知会话、动作内调用仅限人类的命令。
- `3`：工作区锁或全局锁已被占用。

### 5.5 崩溃恢复与锁

动作按固定顺序落盘：先写 `action.registered`（登记动作），启动后写 `action.started`，执行后写 `evidence.recorded`，再写 `action.executed` 与 `expectation.evaluated`。如果内核崩溃或被强杀，下次启动会扫描“有注册、无执行”的动作：

- 按登记的进程组终止遗留命令（终止前验证身份，避免误杀复用 PID 的无关进程）；
- 记录 `action.executed{outcome:"unknown", recovered:true}` 与 `expectation.evaluated{unjudged}`；
- 未闭合的 run 补 `run.ended{status:"failed", reason:"interrupted"}`；
- 未登记的多余 tool call 写 `action.skipped`；
- **绝不重跑已经执行过的命令。**

账本末尾临时写了一半的行会在启动时截尾并写 `ledger.repaired`；中间某行的哈希/链关系不对则拒绝启动。工作区锁在 `<工作区>/.rsi/locks/kernel.lock/`，锁的 owner 记录 pid/hostname/时间/token；只有 owner 可解析且进程已死的陈旧锁才会被自动接管。确认没有内核在跑后，也可以手工删除该锁目录（这是同用户操作，不是安全边界）。

### 5.6 bash 动作、证据与可选的 expect

`bash` 的模型面 schema 只有 `command`（必填）、`cwd`、`timeoutMs`，没有 `expect`；提示词也不再要求每步预登记预期。一次动作的落盘顺序是：

1. `action.registered`（登记动作）；
2. 启动后 `action.started`；
3. 执行；
4. `evidence.recorded`（stdout/stderr 各一条）；
5. `action.executed`；
6. `expectation.evaluated`。

不传 `expect` 时命令照常执行、证据照常记录，最后收口为 `expectation.evaluated{verdict:"unjudged", reason:"no-expectation"}`。旧式调用方仍可带 `expect`（`{statement, assertions?, confidence?}`），内核照旧校验；带断言时全部成立为 `met`、任一不成立为 `violated`、仅有 statement 或无法判定为 `unjudged`。但 `expect` 不是每次调用的前置条件，模型不应被要求每步填写。`rsi doc bash` 也写明 `expect` 是可选字段。

自我改进协议里的验证计划/oracle 依然存在：新工具、提示词补丁、UI 插件等候选变更在动手前用 `rsi verify plan` 预登记判据（见第 8 节）；这与每一步 bash 调用是否需要预期无关。

### 5.7 内核完整性

`run` 启动前会校验安装目录的 `manifest.json`（内核源码与 `prompts/base.md` 的哈希）。清单漂移会写 `kernel.integrity{ok:false}` 并拒绝启动；人工确认这是预期改动后，可用 `--allow-kernel-drift` 继续启动，事件里会留下 `override:true`。维护者修改内核源码后应在终端重算清单：

```bash
rsi verify --write-manifest
# 或
node scripts/build-manifest.mjs
```

`verify --write-manifest` 只允许终端人类调用。清单是漂移检测，不是安全边界。

## 6. 模型传输、超时、重试与压缩

### 6.1 协议与流式

`--provider openai-compatible`（默认）使用 OpenAI 兼容 `/chat/completions`；`--provider anthropic` 使用 Anthropic `/v1/messages`，默认 `anthropic-version: 2023-06-01`。baseUrl 约定：OpenAI 兼容接口填到 `/v1`，Anthropic 接口填到根地址或 `/v1`（适配器会处理常见写法）。

两个协议默认流式（`model.stream=true`）。只有明确的 `stream_unsupported` 才会在 `model.streamFallback=true` 时尝试一次同配置的非流式调用。没有完成标记的流结束记为 `stream_interrupted`，空响应记为 `empty_response`，都不会被当作正常 idle。`model.maxStreamBytes` 默认 16 MiB，超限以 `bad_response` 终止。

### 6.2 超时与重试

- `model.connectTimeoutMs` 默认 30000，覆盖到响应头。
- `model.idleTimeoutMs` 默认 60000，覆盖响应体连续无任何字节的空闲；设为 0 显式关闭并告警。
- `model.totalTimeoutMs` 默认 0（关闭），仅显式大于 0 时限制单次尝试的总墙钟。
- 健康的长流只要持续有数据，不会被默认 idle 或预算中途杀死。需要硬性生成时限请设置 `totalTimeoutMs`。
- `model.retry` 默认：`maxAttempts=3`、`maxTotalAttempts=6`、`baseDelayMs=1000`、`maxDelayMs=30000`、`jitter=full`、`respectRetryAfter=true`、`maxRetryAfterMs=120000`、`totalWaitMs=120000`、`maxEmptyAttempts=2`。
- 只重试可重试失败（连接/空闲/流中断/超时/网络/限流/5xx 等）；401/403/400/404、上下文超限、配额、格式/配置错误不做普通重试。重试退避按指数加抖动，等待可被取消，不占回合/动作计数。
- `Retry-After`（秒或 HTTP-date）会被解析并受 `maxRetryAfterMs` 与剩余 `totalWaitMs` 限制；超过上限就不等待。
- 失败会写 `model.call.failed`（含 `attempt`、`errorKind`、`retryable`、`willRetry`、`final`、`phase` 等字段，消息脱敏），最终失败写 `run.ended{status:"failed"}`。
- 可选 failover：`model.fallback.enabled`（默认 false）开启后，当前 profile 普通重试耗尽时按 `profiles` 顺序切换；可用 `--model-fallback on|off` 覆盖。成功 profile 默认 sticky 到本 run 结束，下一 run 回到主 profile。密钥始终通过 `apiKeyEnv` 引用。

CLI 覆盖示例：

```bash
rsi run --goal "..." --model-stream on --model-connect-timeout-ms 15000 \
  --model-idle-timeout-ms 30000 --model-retry-max-attempts 2
rsi run --goal "..." --no-model-retry
```

相关环境变量：`RSI_MODEL_STREAM`、`RSI_MODEL_CONNECT_TIMEOUT_MS`、`RSI_MODEL_IDLE_TIMEOUT_MS`、`RSI_MODEL_TOTAL_TIMEOUT_MS`、`RSI_MODEL_RETRY_MAX_ATTEMPTS`、`RSI_MODEL_FALLBACK`、`RSI_BUDGET_MODE`。它们位于环境标量层，高于配置文件、低于 CLI 标志。

### 6.3 上下文窗口与压缩

默认 `model.contextWindow=1,000,000`、`model.maxOutputTokens=64,000`（未知模型）；已知模型按能力表推断，显式配置优先。`deepseek-flash` 已列入已知视觉模型（1,000,000 上下文、64,000 输出、`vision=true`）。压缩在估算 token 达到窗口约 70%（`compaction.thresholdRatio`）时触发，保留最近 `keepRecentActions`（默认 6）个动作原文，更早的内容由主模型或摘要模型生成一条 `context.compacted` 摘要；摘要失败、超时或超成本时降级为确定性摘要。

压缩只替换对话投影，不删除原始事件与证据 blob。goal、约束、生效工具/模式、开放 intent、未知动作每轮从账本重建，不受压缩影响。`--context-window N` 可覆盖窗口以便小窗口调试。摘要不是证据，claim 必须回原始 `actionId`/`evidenceId`。

## 7. TUI 使用说明

```bash
rsi tui
rsi tui --workspace <工作区>
rsi tui --session <session-id>
rsi tui --new
rsi tui --snapshot --width 120 --height 40   # 只输出一帧，无 ANSI，不写文件
rsi tui --plugin tui@1.0.0                  # 预览指定 stable/trial/builtin UI 版本
rsi tui --no-host                           # 只启动界面；需要内核的启动类命令保持 pending
rsi tui --tab actions                       # 直接打开单面板（overview 为总面板）
rsi tui --filter "关键字"                    # 按动作文本预过滤
```

查看 TUI 的完整选项：`rsi help tui`（或 `rsi tui -h`）。帮助不写账本、不需要密钥。

TUI 是 Claude Code 风格的**单列会话流**：

- 顶部是极简状态（版本、工作区、模型、run 状态）。
- 会话、动作、工具调用与结果按时间顺序向下排列；工具调用以 `⏺` 开头，结果以 `  ⎿` 开头，证据 id 作为树形细节。
- 底部固定一个圆角输入框（`›` 提示符），支持多行、粘贴、宽字符/中文光标定位。
- 没有常驻侧栏。按 **Tab** 打开**总面板**，一屏查看会话/运行状态与目标、最近动作、时间线、工具、证据索引、文明层（经验/模式/约束/开放 intent）、待处理请求/human 队列/unknown、Fork 树、UI 插件与设置入口；再按 Tab 或 Esc 回到会话流。工具区显示 `bash · builtin` 与 `read_image · 内置（所有模型暴露）`。完整列表可用顶部标签、数字键、`←/→` 或启动参数 `--tab` 打开为单面板；帮助、预算、会话、确认、设置、过滤等按需以浮层出现。
- 默认不自动启动 run；启动后墙钟按 `run.startedAt` 实时计算，最终回复显示在会话流中。`session.new` / `run.resume` 这类启动命令以账本里的 `run.started` 与 host 状态为准；启动失败或超时会显示原因并退回草稿，方便重试。

### 7.1 输入与按键

- **Enter**：运行中 = steering（在下一个安全边界注入）；空闲时若有当前会话则续跑（run.resume），`/new <目标>` 或 `--new` 下的首条消息新建会话（session.new）。
- **Alt+Enter** 或 `/followup <文本>`：follow-up（只在模型本应空闲且没有待注入 steering 时注入）。
- **Ctrl-C**：运行中立即写 stop 停止当前 run，不退出 TUI、不清空会话和草稿；空闲且输入框有内容时清空输入；空闲且输入为空时，2 秒内按两次退出。`/exit` 只退出界面。
- **Esc**：先处理当前浮层（确认框等于取消，帮助等于关闭，过滤编辑退出但保留当前已应用的过滤）。没有浮层时：面板里若已有过滤先清空过滤，再按一次才关闭面板回会话流；输入框里若已有过滤先清空，否则运行中等价于停止 run、空闲时取消当前编辑。点击总面板或帮助浮层的空白处也可关闭。
- **↑/↓**：多行输入时先移动行；单行或边界处翻历史（保留当前草稿）。
- **←/→、Home/End、Backspace/Delete、Ctrl+A/E/U/W**：行编辑。
- **Tab / Shift+Tab**：输入框聚焦时按 Tab（或 Shift+Tab）打开总面板（`overview` 全览）；面板聚焦时再按 Tab 或 Shift+Tab 返回会话流。
- **数字键 1–0、`←/→` 或 `--tab`**：在面板聚焦时用数字键 1–0 或 `←/→` 打开/切换单面板（1=总面板，2=动作，3=事件，4=会话，5=文明，6=工具，7=boot，8=Fork，9=插件，0=设置）；启动时可用 `--tab <id>` 直接打开。单面板仍是整宽视图。面板内用 ↑/↓、PgUp/PgDn、Home/End、g/G 滚动；`s` 打开设置，`p` 打开插件，`R` 重载 UI，`r` 刷新，空格暂停自动刷新，`?` 打开帮助。
- **`/`**：始终表示斜杠命令。输入框里以 `/` 开头就是命令；面板聚焦时按 `/` 会回到输入框并补上 `/`，接着输入 `new <目标>`、`sessions` 等即可。
- **`f`**：面板聚焦时打开过滤（按动作标签/结果文本匹配，提示条显示当前过滤词）。Enter 应用；Esc 退出过滤编辑并保留当前已应用的过滤。过滤输入里的 `/` 只是普通字符，不会触发斜杠命令。
- **鼠标**：支持滚轮滚动与左键点击。左键可点顶部标签、总面板的分区标题、关闭按钮、确认/取消按钮、设置入口和输入框（点输入框聚焦）；点击总面板或帮助浮层的空白处关闭；Shift+拖拽仍由终端本地选择复制。鼠标 SGR 序列由 TUI 解析，不会作为文字进入输入框；右键等其它鼠标事件不处理。
- 退出 TUI 不会删除账本或会话历史；之后可再用 `rsi tui`、`rsi status`、`rsi events` 查看。

### 7.2 斜杠命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 显示快捷键与命令帮助 |
| `/new <goal>` | 新建会话并启动 run；运行中会先确认停止当前 run |
| `/sessions` | 会话列表 |
| `/session <id>` | 只读切换查看某个会话 |
| `/close-session` | 关闭当前会话（需确认；之后只能只读查看） |
| `/resume [sessionId]` | 空闲时续跑；不传参数则续跑当前会话 |
| `/stop-run`、`/end` | 停止当前 run（需确认） |
| `/pause` | 在回合边界暂停 |
| `/mode <a,b>` | 切换模式集合（下一回合生效） |
| `/budget [limited\|unlimited\|infinite]` | 查看或设置预算模式（`∞` 显示 unlimited 与用量） |
| `/tools`、`/experience`、`/boot` | 打开对应面板/查看信息 |
| `/settings` | 打开设置页 |
| `/plugins` | 打开插件页 |
| `/reload-ui` | 重新加载 UI 插件 |
| `/fork create\|cancel\|archive\|pause\|resume` | fork 控制（写人类命令，需要时二次确认） |
| `/followup <text>` | 发送 follow-up |
| `/exit` | 只退出界面 |

设置页的修改走共享配置层：先 `--dry-run` 显示 diff，确认后再写（带连接测试）；`--snapshot` 模式下只读，不能保存。密钥不会以明文显示。

### 7.3 默认恢复与 fork 隔离

`rsi tui` 默认恢复最近一次未关闭、非 fork 的会话；关闭的会话默认跳过；fork 子会话不会出现在父工作区的会话列表中。在 fork 子工作区内，可以恢复子账本自己的会话。`rsi run --continue` 与 `rsi status --session` 使用同一套恢复选择逻辑。

### 7.4 Host、回退与诊断

TUI 是 UI 插件，运行在独立进程里，与内核分离开：UI 崩溃或退出不会直接破坏账本。启动器按 active → previousStable → 同层其余 → builtin 的顺序尝试 UI 版本，用 fd3 的 ready/heartbeat 握手判断存活；启动超时、心跳超时、非零退出等会被记为 `plugin.failed`，并按 `ui.quarantineAfterFailures` 触发隔离与回退。回退时标题区会显示当前 UI 已回退。UI 失败也可能被写入 `.rsi/ui/incidents/`，由持锁内核在边界处理。

UI 插件读取状态/事件/配置的公共入口是只读信息 API：启动器向每个 UI 插件（内置与外部同等）注入 `RSI_READ_API`（`src/cli/read-api.mjs`），插件在自己的进程内调用 `readStatus`/`readEvents`/`readConfigShow`/`readSnapshot`，不必再每轮 spawn `rsi status/events/config` 子进程。API 只返回只读投影与脱敏配置（apiKey 仅 `***`），不写账本、不取锁、不创建 `.rsi`。接口不可用或设置 `RSI_UI_DIRECT_READ=0` 时，插件回退到经 `RSI_CLI` 调用只读 CLI 命令；旧插件无需修改即可继续工作。完整契约见 [read-api.md](./read-api.md)。

- 启动器状态：`rsi status --json` 的 `uiHost` 字段。
- TUI 与 host 诊断：`.rsi/ui/diagnostics/`。
- host 状态：`.rsi/ui/host-state.json`。
- 如果 TUI 起不来：使用 `rsi status`、`rsi events`、`rsi run` 等纯文本 CLI；UI 插件缺失/损坏时内核本身不受影响。
- 没有终端交互时，TUI 退化为快照/纯文本输出。

## 8. 自写工具

模型每回合都能看到 `bash` 与只读内置的 `read_image`；`read_image` 是否真正能读图取决于模型视觉能力与可选依赖（见[第 13 节](#13-read_image)）。除此之外，新能力是写成受版本管理的命令，经 `.rsi/bin/<name>` shim 由 `bash` 调用。

### 8.1 工具形态

- 名称：`^[a-z][a-z0-9-]{0,31}$`，不能是 `rsi`、`tool-run`、`bash`、`sh`、`env`、`node`、`npm`、`npx`、`git` 等保留名。
- 版本：合法 semver，目录名与 manifest 一致；版本目录发布后不可覆盖。
- 草稿目录：`.rsi/staging/tools/<name>/<version>/`。
- manifest schema：`rsi.tool/1`。允许的顶层字段包括 `schema`、`name`、`version`、`kind`、`description`、`runtime`（node 或 bash）、`entry`（版本目录内相对 POSIX 路径，不能是 manifest.json）、`args.usage`（必填）与 `args.options`、`exitCodes`（必须含 `"0"`）、`timeoutMs`（100..600000）、`requires.node`/`requires.commands`、`createdForIntent`、可选的 `modes`、`modeBinding`；`integrity` 只由内核在发布时补齐，staging 中不允许带。
- `createdForIntent` 必须是本工作区账本中真实 intent 的 ID（形如 `int-<账本前缀>-<8hex>`）。用 `rsi intent create ...` 创建，或通过 `rsi intent list --json` 查看已有 intent。

一个草稿 manifest 的字段骨架：

```json
{
  "schema": "rsi.tool/1",
  "name": "my-check",
  "version": "0.1.0",
  "kind": "tool",
  "description": "检查某个文件是否存在",
  "runtime": "node",
  "entry": "main.mjs",
  "args": { "usage": "my-check <path>" },
  "exitCodes": { "0": "检查通过", "1": "检查不通过" },
  "timeoutMs": 30000,
  "requires": { "node": ">=22.20.0", "commands": [] },
  "createdForIntent": "int-<账本前缀>-<8hex>"
}
```

其中 `createdForIntent` 需要替换成真实值；`args.usage`、`exitCodes`、`timeoutMs` 必须存在。

### 8.2 生命周期

```text
staging 草稿
  → rsi verify plan（预登记 oracle / trial 判据与基线）
  → rsi tool publish <name> <version>
  → 内核校验、快照不可变、写 change.proposed
  → 验证（oracle met → stable；无 oracle 只能 trial）
  → tool.lifecycle（trial / stable / rollback / retired / quarantined）
```

常用命令：

```bash
rsi verify plan --intent <intent-id> --tool my-check --mode oracle --suite my-suite \
  --oracle-config oracle/my-check.json
# 或没有 oracle 时：
rsi verify plan --intent <intent-id> --tool my-check --mode trial

rsi tool publish my-check 0.1.0
rsi tool list --json
rsi tool show my-check --version 0.1.0 --json
rsi tool rollback my-check --to 0.1.0 --reason "回归"
rsi tool retire my-check --reason "不再需要"
rsi tools --json
```

- `publish` 只写请求文件并立即返回，结果在下一个边界落账；`verify plan`、`intent`、`claim`、`experience submit` 等也是请求队列语义。
- trial 版本通过 `.rsi/bin/<name>` 调用，stderr 第一行带 `[trial]`；每次动作开始前，内核写入一份解析快照，动作内所有 shim 固定使用同一版本，下一次动作才看到新版本。
- stable 需要 oracle 验证 `met`、成功真实使用达到 `trialStableUses`（默认 3），且最近没有连续的工具自身故障。没有 oracle 的 trial 永远不会 stable；trial 达到 `maxTrialUses`（默认 30）或 `maxTrialRuns`（默认 3）会自动退休/回滚到 previousStable。
- 连续工具自身故障达到 `quarantineAfterFailures`（默认 3）或同一会话同工具出现重复错误签名会触发回滚/退休；加载失败、清单/完整性错误会记录 `tool.load.failed` 并隔离，尽量回滚到上一 stable。tamper 同样会失效并标记 health。
- oracle 可以由人类预先配置（工作区外的 m1a 文件、`--m1a-config`、`RSI_M1A_CONFIG`、安装目录兜底或主配置的 `m1a` 段），也可以由 agent 随 `rsi verify plan` 请求用 `--oracle-config` 自带；内核会校验套件路径与 `kind`、冻结文件哈希，并在 plan 中记录 `oracleSource`（`config` / `request`）。同名 `suiteId` 以人工配置为准，agent 不能修改已有的配置或已冻结的 oracle。详见 8.3。
- 上限默认值：`maxCandidatesPerIntent=2`、`maxVerificationsPerIntent=3`、`maxVerificationsPerRun=10`、`maxOracleTasks=50`、`maxVerificationWallMs=600000`、`trialStableUses=3`、`maxTrialUses=30`、`maxTrialRuns=3`、`quarantineAfterFailures=3`。
- `rsi tool rollback/retire` 在终端是立即生效的人类命令；在动作内只写请求。

工具是实验性改动，`rsi verify plan --tool` 的 oracle/trial 结果、tool.lifecycle 与 `rsi audit <tool|change|verification>` 串联起来可追溯。

### 8.3 oracle 自助与自动化边界

`rsi verify plan` 的 `--oracle-config <file>` 让 agent 把 oracle 套件随验证请求带进来，不再要求人类在运行前写 m1a 配置或设置 `RSI_M1A_CONFIG`。`--tool`、`--prompt`、`--plugin` 三种目标都适用；`--oracle-config` 只能与 `--mode oracle` 一起用。

文件是 JSON（通常放在工作区内，CLI 按当前目录解析路径），支持四种形态：

- 完整 m1a 配置：`{"schema":"rsi.m1a.config/1","eval":{"oracles":[...]}}`；
- 只含 oracle 列表：`{"oracles":[...]}`；
- oracle 数组：`[...]`；
- 单条 oracle：`{...}`。

单条 oracle 的字段：`suiteId`、`kind`（`tool` / `prompt` / `ui`，默认 `tool`）、`argv`（非空字符串数组）、`cwd`（相对工作区）、`files`（相对 `cwd` 的非空数组）、`timeoutMs`（可选，≥100，默认 120000）。`kind` 必须与 `--tool` / `--prompt` / `--plugin` 对应；用 `--suite <suiteId>` 选择套件，文件只有一个套件时可省略，多套件必须指定。`--oracle-config` 的路径相对当前目录解析。

```bash
# 目标可以是工具、提示词 section 或 UI 插件
rsi verify plan --intent <intent-id> --plugin myui --mode oracle \
  --suite ui-suite --oracle-config oracle/ui-suite.json

# 只有 trial 时不需要 oracle
rsi verify plan --intent <intent-id> --tool my-check --mode trial
```

内核与自动化边界：

- 请求自带 oracle 的 `cwd` 与 `files` 必须位于工作区内（同时检查词法路径与 realpath，拒绝 `..` 与符号链接/联接点逃逸），否则拒绝为 `oracle_outside_workspace`；
- 内核校验字段、`kind`、`suiteId` 匹配与文件可用性；非法字段、`kind` 不匹配、`suiteId` 不匹配、文件缺失分别会以 `schema_invalid`、`oracle_kind_mismatch`、`oracle_suite_mismatch`、`oracle_unavailable` 等拒绝，不会写 plan；
- `verification.plan.data.oracle` 冻结套件定义与文件哈希，`data.oracleSource` 记录来源（`config` 或 `request`）；运行前后复核哈希，事后改动会被发现；
- 人工配置 `m1a.eval.oracles` 中已有同名 `suiteId` 时人工配置优先（来源记为 `config`）；请求自带的 oracle 不会覆盖人工配置；
- 这不需要人工审批：oracle 是证据判据，agent 自带 oracle 仍要经过内核的路径、类型与哈希校验，也不跳过候选数、验证次数、成本与时间上限。

人工配置仍是可选的额外环境事实来源；`--oracle-config` 解决的是“agent 自己把判据带进来”，不改变验证只依据预登记判据与内核/环境观测的原则。

## 9. 模式

模式是能力包/标签层，不是固定角色。可以同时启用多个模式，也可以自主提议开关。

### 9.1 定义与规则

- 模式名匹配 `^[a-z][a-z0-9-]{1,31}$`，保留名（`common`、`global`、`workspace`、`all`、`active`、`none` 等）禁止。
- 定义字段：`name`、`description`、`extends`、`tags`。`extends` 形成传递闭包；注册/提议时未知或成环会被拒绝。工作区定义覆盖全局同名定义；工作区定义退休后回落到全局定义。
- 当前生效模式每回合从账本解析：最后一条 `mode.switched` → fork seed/manifest → 配置 `modes`；展开 `extends`；退休名字被剔除；未定义的名字保留为标签并进入 `undefinedModes`。
- 模式切换在下一回合生效（写 `system.assembled` 与 `[mode-change]` 消息尾部），当前已发出的请求与已登记的动作不变。
- 模式影响工具、经验、提示词补丁和 recall 的可见性。**约束永不绑模式**：带 `modes` 的约束会被拒绝，切换模式不改变 constraints 段。这是硬规则。

### 9.2 命令

agent 或终端可提议（提议需要有效证据，写请求，边界消费）：

```bash
rsi mode propose --action activate --modes coding --evidence <ev-id>
rsi mode propose --action deactivate --modes coding --evidence <ev-id>
rsi mode propose --action create --name security --description "安全研究任务" --evidence <ev-id>
rsi mode propose --action extend --name coding --extends security --evidence <ev-id>
rsi mode propose --action retire --name security --evidence <ev-id>
```

只读：

```bash
rsi mode list --json
rsi mode show coding --json
rsi mode conflicts --json
```

仅终端人类命令（动作内退出 2）：

```bash
rsi mode register --name coding --description "编码任务" --extends security --tags dev --evidence <ev-id>
rsi mode set --modes coding,security
rsi mode enable coding
rsi mode disable coding
rsi mode retire security --reason "不再使用"
```

`rsi run --mode <名称>` 可显式启动模式集合并写 `mode.switched{trigger:"startup"}`；`--mode` 可重复。人类切换也可用 `rsi mode set`，写 `mode.switched{trigger:"human"}`。`rsi veto --mode <name>` 或 `--mode-proposal <mpr-id>` 可以撤下并阻止再次激活；人类显式 `enable`/`set` 会清除对应 veto。

### 9.3 同名工具裁决

工具 manifest 可以声明 `modes[]`，把同一工具的多个版本绑定到不同模式。解析顺序是：

1. 先按层：工作区工具压过全局同名工具；
2. 同层内：与当前生效模式有交集的模式绑定版本优先，其次是通用版本；
3. 组内出现多个不同快照的候选时，解析为 `TOOL_NAME_CONFLICT`（exit 65），列出并列候选，不执行、不写 `tool.invoked`，不静默选边。

v0.1 不生成限定名 shim。冲突时 `tool-run` 以固定格式报错退出 65；未启用/未发布退出 127。`rsi tools [--mode m] [--layer workspace|global] [--at-seq n]` 和 `rsi mode conflicts` 可用于诊断。

### 9.4 从工作区模式到全局模式

模式在工作区注册和使用，满足晋升资格后可进入全局层：至少 `promotion.minRealUses`（默认 3）次成功使用、覆盖至少 `promotion.minSessions`（默认 2）个会话、有有效证据，并且 `extends` 引用的父模式在全局可解析。这些阈值是当前的资格规则，不承诺固定耗时——是否达到取决于任务量和使用情况。急用时直接用工作区模式即可（`rsi mode register` 是终端命令；agent 则用 `rsi mode propose`），不必等全局晋升。

## 10. 全局层与晋升

### 10.1 全局层

`<RSI_HOME>/`（默认 `<用户主目录>/.rsi`）是跨工作区共享的层：

- `config.json`（或 YAML）——共享配置；
- `ledger/events-000001.jsonl`、`ledger/head.json`——全局账本与派生头；
- `tools/<name>/versions/<version>/`、`tools/.orphans/`——晋升后的不可变工具版本与无引用残留；
- `locks/global.lock/owner.json`——全局锁租约（`token`、`pid`、`hostname`、`acquiredAt`、`leaseUntil`、`fence`）。

全局账本 schema 为 `rsi.global.ledger/1`；它只接受全局事件子集，`sessionId`/`runId` 恒为 null。读方不创建目录、不修复；缺失/空账本视为合法空层。全局层损坏或不兼容时，启动/命令会以明确错误（如 `GLOBAL_LEDGER_CORRUPT`、`GLOBAL_LEDGER_INCOMPATIBLE`、`GLOBAL_STORE_CORRUPT`）失败，而不是静默忽略。

全局层当前收：人类全局约束、经验、工具版本、模式定义与 UI 插件版本。提示词补丁只留在工作区。手工的全局控制命令（`global constrain/veto/rollback/repair`、`promote rollback` 等）只允许终端人类经全局锁执行；自动晋升由内核按证据与资格写入全局层，同样经过全局锁。读命令不会创建目录或写账本。

### 10.2 晋升

默认 `promotion.auto=true`，没有必须等待人类的审批。晋升事件链为 `promotion.proposed → accepted/rejected → adopted/failed`。资格由账本、验证记录和当前配置（promotion 阈值、`civilization.global.enabled` 等）重算，agent 改请求文件或状态文件无效；这些是证据/配置前提，不是人工审批：

- 工具：已 stable、oracle 验证 `met`、成功真实使用次数达到 `promotion.minRealUses`（默认 3）、覆盖至少 `promotion.minSessions`（默认 2）个会话、有有效本地证据、未被 veto。
- 经验：至少一条有效本地证据（fork 的外部证据不算），并使用次数/会话数满足阈值；写入前做敏感信息扫描。
- 模式：注册与有效证据、使用区间统计满足阈值、无 veto。
- UI 插件：工作区版本已 stable 且 enabled、oracle 验证 `met`（存在对应的 `verification.verdict`）、在 stable+enabled 之后发起的真实 run 达到 `promotion.minRealUses`（默认 3）次并覆盖至少 `promotion.minSessions`（默认 2）个会话、未被 veto。
- 全局晋升的源必须是工作区账本；fork 子账本禁止晋升（`promotion_forbidden_in_fork`）。

敏感扫描（schema `rsi.scan/1`）是 fail-closed：私钥、常见 token 前缀、通用赋值、URL 凭据、私密路径等会被拒绝，且 findings 不落命中文本。扫描有 `promotion.scan.maxBytes` / `maxFiles` 上限。

```bash
rsi promote propose tool:my-check@0.1.0 --reason "已被多个项目使用"
rsi promote propose ui:tui@2.0.0 --json
rsi promote propose experience:<exp-id> --json
rsi promote propose mode:coding --json
rsi promote status <promotionId> --json
rsi promote list --json
rsi promote rollback <promotionId> --reason "确认回归"
```

`promote rollback` 仅终端人类可用，需要全局锁。UI 插件晋升后，全局账本会写 `plugin.lifecycle` 与 `plugin.enabled`，版本文件复制到 `<RSI_HOME>/plugins/ui/<name>/versions/<version>/`；全局版本支持退休（写 `plugin.disabled`）。这些步骤按证据与阈值自动推进，不需要前置人工审批；人类保留可选的 stop、veto、hint、constraint 等监督手段。

### 10.3 人类全局控制

```bash
rsi global status --json
rsi global tools --json
rsi global experiences --json
rsi global modes --json
rsi global constraints --json
rsi global constrain --text "禁止访问生产数据库"
rsi global veto <exp-id|tool:name@version|mode:name> --reason "不安全"
rsi global rollback <target> --reason "确认回归"
rsi global repair --retire-tampered
```

这些写命令仅终端人类可用；动作内调用退出 2，锁忙退出 3。`rsi global repair` 用于对账、清理无引用残留、修复可修复的一致性问题；`--retire-tampered` 会把被判定为篡改的版本退休而不是保留为可用。工作区侧的 `rsi veto` 还能指向 `--promotion`、`--experience`、`--mode`、`--mode-proposal`，对已采纳的对象会在下一个维护边界触发全局回滚/退休。

## 11. fork

fork 从当前工作区的文明状态打一个快照，在独立工作区、账本、进程和锁里运行子任务，父级可以观察、暂停、取消、恢复、归档和合并。

```bash
rsi fork create --mission "尝试优化检查工具" \
  --workspace-policy copy \
  --budget-mode limited --budget-turns 20 --budget-actions 60 \
  --supervisor parent \
  --purpose candidate --json
```

常用子命令：

```bash
rsi fork list --json
rsi fork status <forkId> --json
rsi fork watch <forkId> --interval 1000
rsi fork show <forkId> --full --json
rsi fork pause <forkId> --reason "先停一下"
rsi fork resume <forkId>
rsi fork cancel <forkId> --reason "方向不对"
rsi fork archive <forkId>
rsi fork reconcile <forkId> --json
rsi fork reconcile --all

rsi fork merge propose <forkId> \
  --target experience:<exp-id> \
  --ref <evidence-id> \
  --reason "子分支已验证" --json
rsi fork merge list --json
rsi fork compare <forkA> <forkB> --json
```

- **隔离**：子分支有独立工作区（`<父工作区>/.rsi/forks/<forkId>/workspace`，或 `fork.root` 下的位置）、独立账本/进程/锁，创建时固定 `globalHeadRef`，父后续变化不影响已建 fork。子分支不继承父完整对话，而是从基线 seed 初始化。
- **工作区策略**：`copy` 复制普通文件（跳过符号链接/联接点，排除 `.rsi`、`.tmp`，有 `fork.maxWorkspaceCopyBytes` 上限）；`new` 为空工作区；`shared-ro` 仅保留枚举并退出 2。
- **预算**：不指定时用 `fork.defaultBudget`（默认 limited：20 回合 / 60 动作 / 1800000 ms）；`--budget-mode unlimited`（或 `--unlimited`）受 `fork.allowUnlimited` 与 `fork.maxBudget`/`maxWallClockMs` 约束；`unlimited` 不解除并发、深度、总数、allotment 和单次超时。默认上限：深度 2、每父活跃子 2、每父总子 4、每树总 8。
- **监督与观察**：`--supervisor parent|human|both`；子分支持续写心跳，父级只读观察。`pause` 在边界以 paused 收口，`resume` 继续同一 fork；`cancel` 停当前 run 但保留分支；`archive` 是终态（保留账本与证据，不再可 resume）。`watch` 是轮询实现，Ctrl-C 退出 130。
- **失败恢复**：运行期失败/超时/心跳失联会写对应 `fork.completed`/`fork.failed`；`reconcile` 校验子账本链、清理无主进程组、按同一 fork 恢复（不重放已经执行的动作）。预算耗尽不自动恢复；自动恢复默认最多 1 次（`fork.recover.maxAutoResumes`），之后需要手工 `rsi fork resume`。父进程崩溃不会杀死存活的子进程，重启后接管。
- **合并**：`merge propose` 只接受子分支已经 stable/active 的 tool/experience/mode 产物，并校验子证据与验证链、快照未变化。工具候选会复制到父级 staging，在父级重新走验证与采纳；经验和模式以外部证据 Ref 形式写入，再由父级写记录事件。没有 `merge accept`。校验失败会写 `merge.rejected`，默认归档子分支。经验同名冲突用 `--supersede` 显式解决。`--baseline-fork` / `--comparison` 可带入基线对照。
- **子分支禁止晋升**：子账本不能写全局晋升；`fork.allowGlobalPromotion` 默认 false。
- 在动作内，`fork.*` 写命令只写请求队列；终端人类命令持父锁由协调器执行。模型不新增 fork 工具，仍通过 `bash` 调用子命令。
- 当前限制：`shared-ro` 不支持；提示词补丁、trial 工具、经验候选的合并不在 v0.1；merge 成功后不会自动归档子分支（仅 reject 默认归档）。

## 12. 插件

### 12.1 UI 插件

UI 插件从三层发现：工作区 `.rsi/plugins/ui/<name>/versions/<version>/`、全局 `<RSI_HOME>/plugins/ui/...`、内置 `<安装目录>/plugins/ui/...`。内置 TUI 插件是 `tui@1.0.0`；没有可用插件时回退到纯文本 CLI。

manifest schema 为 `rsi.plugin/1`，封闭字段：`schema`、`name`、`version`、`kind`（必须是 `ui`）、`entry`、`runtime`（必须是 `node`）、`requires`、`ui`、`description`、`createdAt`；`integrity` 只由内核快照写入。约束包括：

- `name` 匹配 `^[a-z][a-z0-9-]*$`（≤32，保留名除外），等于目录名；`version` 是合法 semver，等于目录名；
- `entry` 是版本目录内相对 POSIX 路径（不能是 manifest.json），且必须被 `integrity.files` 收录；
- `ui` 字段：`title`、`terminal`（必须 true）、`minWidth`（60–200）、`minHeight`（16–80）、`refreshMs`、`color`（auto|never|always）、`readOnly`（必须 true）、`snapshot`（必须 true）；
- 需要可选命令时写入 `requires.commands`。

插件是独立进程。启动器提供 `--workspace`、`--color` 等参数，插件通过 fd3 发送 JSON 行 `{"type":"ready"}` 与 `{"type":"heartbeat"}` 与启动器握手。UI 插件只读账本视图，并写人类命令队列（`.rsi/human/`），不能直接改账本。

发布/启用流程：

```bash
# 1. 把候选放到工作区 staging（不带 integrity）：
#    .rsi/staging/plugins/ui/<name>/<version>/
# 2. 先预登记验证（oracle 可随请求带套件；trial 不需要 oracle）：
rsi verify plan --intent <intent-id> --plugin <name> --mode oracle \
  --suite ui-suite --oracle-config oracle/ui-suite.json
#    或没有 oracle 时：rsi verify plan --intent <intent-id> --plugin <name> --mode trial
# 3. 发布（写请求，边界消费）：
rsi plugin publish <name> <version>
# 4. 查看与控制：
rsi plugin list --json
rsi plugin show <name> --json
rsi plugin validate .rsi/plugins/ui/<name>/versions/<version> --json
rsi plugin enable <name> --version <version>
rsi plugin disable <name> --version <version>
rsi plugin rollback <name> [--to <version>]
rsi plugin retire <name> --version <version>
rsi plugin pending --json
```

- 有 oracle 的 UI 插件验证 `met` 后可进入 stable；无 oracle 只能 trial，永不自动 stable。
- 工作区版本已 stable 且 enabled 后，可像工具一样晋升到全局层：满足 oracle `met` 与 `verdict`、stable+enabled 之后的真实 run 达到 `promotion.minRealUses`（默认 3）次并覆盖至少 `promotion.minSessions`（默认 2）个会话、未被 veto，且 `civilization.global.enabled` 允许写入。晋升后在全局账本写 `plugin.lifecycle` 与 `plugin.enabled`，并把版本文件复制到 `<RSI_HOME>/plugins/ui/<name>/versions/<version>/`；整个过程没有前置人工审批。全局版本支持退休（写 `plugin.disabled`）。
- `plugin enable/disable/rollback/retire` 在终端人类会话中经受信控制事务写入账本；工作区锁被占用时写 `.rsi/human/` 队列交给活跃内核处理；动作内调用退出 2。
- `plugin rollback` 默认回退到 previousStable，再回退到 builtin。
- 每次启动都会检查注册表缓存；缺失、损坏或 revision 落后时重建（`boot_rebuild`）。UI 启动失败、心跳超时、非零退出会触发 `plugin.failed`；达到阈值后隔离（quarantine 标记 + `plugin.lifecycle`），并回退到 previousStable 或 builtin。内置 UI 失败只记 `plugin.failed{layer:"builtin"}`。
- UI 插件不是安全边界：它与内核同用户运行，能读该用户可读的文件；`readOnly: true` 是插件契约，不是 OS 权限限制。

### 12.2 工具插件（工具生命周期）

工具不放在 `plugins/` 下，而是走 `.rsi/tools` 与 `<RSI_HOME>/tools` 的版本库；形态与生命周期见[第 8 节](#8-自写工具)。`rsi tool publish/list/show/rollback/retire` 与 `rsi verify plan --tool`、`rsi audit` 是工具侧的插件管理入口。`rsi tools` 显示解析后的工具、冲突与不可用项。

### 12.3 其他插件类型

当前公开的插件类型只有 `ui`（以及走工具版本库的 tool）。外围 pack 插件等属于后续计划，0.1.1 未实现。

## 13. read_image

`read_image` 是内核内置的只读图像工具。**所有模型每回合都会在工具列表中看到它**，不再按视觉能力或依赖隐藏。与当前 `bash` 一致，模型不需要先写预期；它的 schema 只有 `path`、`maxWidth`、`maxHeight`（不接受 `expect`），读取动作收口为 `expectation.evaluated{verdict:"unjudged", reason:"read-only-tool"}`。

调用时的行为：

- 当前模型被配置或推断为不支持视觉（`model.vision=false`）：写 `action.rejected`，`reason` 以 `vision_unsupported：` 开头，内容明确为“当前模型/厂商不支持读图（model.vision=false）；可换支持视觉的模型或显式开启 model.vision”；不读图、不写 evidence，也不发送图像块。
- 可选依赖 `sharp` / `file-type` 缺失：同样写 `action.rejected`，`reason` 以 `image_dependency_missing：` 开头；schema 仍然暴露，安装可选依赖后重试。
- 视觉模型且依赖可用：正常读取，写入 `evidence.recorded{kind:"image"}` 与 `action.executed`（见下）。

`deepseek-flash` 已列入已知视觉模型（contextWindow 1,000,000、maxOutputTokens 64,000、vision=true）；其他模型按能力表或显式 `model.vision` 判断，未知模型默认 `vision=false`，但 `read_image` 工具仍会暴露。TUI 总面板的工具区显示 `read_image · 内置（所有模型暴露）`。

参数只有 `path`（必填，工作区内路径）和可选的 `maxWidth` / `maxHeight`（≥64 且 ≤ `image.maxLongEdge`）。限制：

- 路径必须解析在工作区内，拒绝目录、非普通文件、NUL、符号链接逃逸；路径和文件在同一个 fd 上做 `fstat` 后读取；
- `image.maxOriginalBytes` 默认 20 MiB；`image.maxPixels` 默认 40,000,000；`image.maxLongEdge` 默认 2048；`image.maxOutputBytes` 默认 3 MiB；
- 按文件内容嗅探格式（png / jpeg / gif / webp / bmp），不信任扩展名；GIF/WebP 取首帧，按 EXIF 旋转，缩放不放大；输出压缩仍超限报 `too_large_after_compression`；
- 成功返回文本元数据加图像块；内核在证据阶段写入原始与返回图像的 blob，记录 `evidence.recorded{kind:"image"}` 与 `action.executed`；失败只返回文本 `read_image 失败（<errorKind>）：…`，不伪造图像。
- 只有视觉模型且 blob 可读时，后续上下文才重建图像块；blob 缺失时退化为文本并说明。token 估算使用 `max(256, ceil(w*h/750))`。

## 14. 数据布局

### 14.1 工作区

```text
<工作区>/.rsi/
  workspace.json                工作区 ID
  config.effective.json         本次生效配置快照（不含密钥）
  ledger/events-000001.jsonl    只追加 JSONL 账本（唯一事实源）
  blobs/<2hex>/<sha256>.bin     内容寻址证据与图像 blob
  locks/kernel.lock/owner.json  工作区内核锁
  bin/                          受管工具 shim（PATH 前置）
  tools/<name>/versions/<ver>/  不可变工具版本、registry.json
  staging/tools/<name>/<ver>/   工具草稿
  staging/plugins/ui/<name>/<ver>/  UI 插件草稿
  plugins/ui/<name>/versions/<ver>/ 工作区 UI 插件
  plugins/registry.json         UI 插件注册表
  requests/                     agent 请求队列（含 processed/、quarantine/）
  evidence-requests/            图像等证据请求队列（含 processed/）
  human/<commandId>.json        人类命令队列（含 processed/、quarantine/）
  memory/*.md                   项目记忆（顶层普通文件）
  memory/.snapshots/<id>/       记忆快照
  prompts/addenda/<changeId>.md 提示词补丁正文
  forks/<forkId>/               fork 目录（子工作区、快照、控制、状态）
  fork/status.json、archived.json  fork 子工作区状态文件
  ui/host-state.json            TUI host 状态
  ui/diagnostics/               TUI/UI 插件诊断输出
  ui/incidents/                 待内核处理的 UI 故障（含 processed/）
  tmp/                          临时文件与解析快照
```

`blobs/`、`ledger/`、`memory/`、`prompts/addenda/`、`tools/`、fork 目录和人类/请求文件承载状态；`tmp/`、`locks/`、`*.registry.json`、`fork/` 状态文件、`ui/` 多为派生或运行时文件，可以按内核规则重建/清理，不要手工当成事实源编辑。

项目记忆由 agent 用 bash 直接写入 `memory/*.md`（顶层普通文件、UTF-8、非符号链接）；内核只在维护边界扫描变化并落 `memory.updated` 快照，不提供写入 API。记忆不会进全局层、不能当证据、不按模式过滤；`rsi memory restore` 是终端人类命令。

### 14.2 全局层

```text
<RSI_HOME>/
  config.json（或 config.yaml / config.yml）
  ledger/events-000001.jsonl
  ledger/head.json
  tools/<name>/versions/<version>/
  tools/.orphans/
  plugins/ui/<name>/versions/<version>/  全局晋升的不可变 UI 插件版本
  locks/global.lock/owner.json
```

安装目录（只读参考）：`manifest.json`、`prompts/base.md`、`plugins/ui/tui/versions/1.0.0/`，可选 `config/rsi.config.json`（m1a 兜底）。

### 14.3 账本信封

每行是 `canonical(事件)` 加换行，UTF-8、无 BOM。事件信封字段：

```json
{
  "v": 1,
  "seq": 0,
  "id": "evt-7f3a9c21-00000000",
  "ts": "2026-12-14T09:00:00.000Z",
  "sessionId": null,
  "runId": null,
  "actor": { "kind": "kernel", "id": "init" },
  "type": "ledger.genesis",
  "data": { "ledgerId": "led-7f3a9c21", "kind": "workspace", "workspaceId": "ws-2b7e4d10" },
  "prevHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "hash": "sha256:<64hex>"
}
```

ID 例子：`ses-<前缀>-<8hex>`、`run-<前缀>-<8hex>`、`act-<前缀>-<8hex>`、`ev-<前缀>-<8hex>`、`chg-<前缀>-<8hex>`、`int-<前缀>-<8hex>`。`hash = sha256(canonical(事件去掉 hash))`，对象键按 Unicode 码点排序；所有哈希字段使用 `sha256:<64hex>` 形式。哈希链、索引与事件字段的稳定承诺见 [api-compatibility.md](./api-compatibility.md)。

## 15. 已知限制与安全边界

- **不是安全沙箱。** `bash` 以当前 OS 用户运行，可以读写该用户能访问的整个磁盘；`cwd` 与路径校验只防误操作和符号链接逃逸。要隔离不可信任务，请用独立 OS 账户、容器或虚拟机。
- **tamper-evident 而非 tamper-proof。** 哈希链、checkpoint、manifest 与注册表校验能发现常见损坏和未重算哈希的改动；同用户仍可改写文件并重算哈希，替换 blob，或修改内核。启动完整性校验是漂移检测，不是信任根。
- **插件隔离不是 OS 沙箱。** 独立进程避免插件崩溃直接拖垮内核，并支持回退；插件仍以当前用户运行。
- **单写入者。** 同一工作区同一时刻只允许一个内核进程；第二个 `rsi run` 退出 3。全局账本同一时刻只允许一个持锁写者。
- **平台差异。** Windows 依赖 Git Bash/MSYS 的进程组；原生程序参数中的 `/x` 可能被 MSYS 路径转换，必要时用 `//x`、`MSYS_NO_PATHCONV=1` 或 `MSYS2_ARG_CONV_EXCL='*'`。Windows 上工具子进程的动作级清理并不覆盖所有情况（工具自身 timeout/tree-kill 与 bash runner 的机制仍在）；POSIX 下按进程组清理更完整。Windows 还会生成同名 `.cmd` shim。命令中主动 `setsid` 的守护进程或脱离进程组的原生服务可能逃出清理。
- **不支持跨动作常驻进程。** 一次动作是一次短命令，结束（包括正常退出）后会清理进程组；`nohup`、后台服务、watch 构建不会保留到下一次调用。需要服务时只能在同一动作内前台完成。
- **不自动判定任务完成。** run 结束是模型停止调用工具，或预算/取消/失败；目标是否达成由人类或任务侧判定。
- **没有向量检索。** `recall` 是确定性的词项/中英文切词检索，不依赖 embedding 或图数据库。
- **提示词补丁范围有限。** 只能追加到 `tools`、`modes`、`experience-index`、`memory` 或自定义 section；`base`、`goal`、`constraints`、`boot`、`state`、`bootstrap` 保留不可补丁。补丁不覆盖内核规则、预算、评估器、账本写入与约束。
- **trial 与 stable。** 无 oracle 的工具、UI 插件、提示词补丁只有 trial，不会自动 stable 或进全局层；oracle 可由人类预置，也可由 agent 随验证请求自带（见 8.3）。stable 的周期性重验尚未实现；当前依靠真实使用中的失败、错误签名、tamper 与人类 veto/rollback 触发回退。
- **全局层限制。** 全局层不保存提示词补丁；fork 子账本禁止晋升；全局层写入受 `civilization.global.enabled` 开关约束。全局敏感扫描是 fail-closed，但扫描有大小/文件数上限，超限会拒绝而不是部分放行。
- **fork 限制。** `shared-ro` 不支持；提示词补丁、trial 工具、经验候选的合并不在 v0.1；`watch` 是轮询；merge 后不自动归档子分支；当前没有模型层的 fork 工具。
- **计划中、尚未实现。** 外围 pack 插件、Web UI、稳定版本的周期重验、子代理等仍属后续方向；不要按已实现依赖它们。
- **模型层限制。** 只有 OpenAI-compatible 与 Anthropic 两种协议；能力表只覆盖少量常见模型族，未知模型回退到保守默认；推理内容解析、多 profile 并发竞速与 provider 特有扩展不在范围。上下文压缩与 token 估算使用启发式并用本 run 的 usage 校准，不保证与真实 token 完全一致。
- **密钥边界。** 密钥不写入账本/快照/日志/模型上下文，bash 动作环境按白名单排除；配置文件 0600（POSIX）。同用户仍可读该用户的文件与环境。上游回显的其他敏感信息无法被通用脱敏完全覆盖。
- **TUI 限制。** 鼠标支持滚轮与左键点击（右键等其它事件不处理，Shift+拖拽交给终端选择复制）；无终端交互时退化为快照/纯文本；UI 插件支持工作区发布/采纳与全局晋升（全局退休写 `plugin.disabled`）。

## 16. 故障排查

先看一眼现状：

```bash
rsi config show --json       # 生效配置、来源、告警、missing
rsi status --json            # 账本、会话、预算、工具、插件、human 队列
rsi verify                   # 全链校验
rsi events --tail 20         # 最近事件
```

### 16.1 配置与凭据

- **`missing: ["model.model", "model.baseUrl", "credential"]`**：分别补模型名、baseUrl 和密钥。可以重跑 `rsi setup`；密钥环境变量为空时，向导会提供直接输入（inline，0600）或换变量名。
- **`config_permissions_too_open`**：POSIX 上配置文件对 group/other 可读，执行 `chmod 600 <文件>`。
- **`yaml_dependency_missing`**：安装可选依赖（`npm ci` 会带上 `yaml`），或把配置改为 JSON。
- **`config_ambiguous`**：同一目录同时有 `config.json` 与 YAML（或两个 YAML），只保留一个。写入命令不会自动制造并存。
- **`deprecated_model_timeout_ms` / `deprecated_compaction_summary_timeout_ms`**：旧字段被忽略，改用 `model.totalTimeoutMs` 或流式超时配置。
- **`unknown_config_key`**：配置里有未知字段，按建议修正；严格 loader 不会忽略它。
- **`secret_conflict`**：同一文件同时写了 `model.apiKey` 与 `model.apiKeyEnv`，保留一种来源。
- **连接测试 `auth` / `not_found` / `network` / `timeout`**：检查密钥、baseUrl 路径（OpenAI 兼容通常含 `/v1`）、网络代理与模型名；然后重新运行 `rsi setup` 或 `rsi config set ... --test-connection`。

### 16.2 已有锁（退出码 3）

工作区锁在 `.rsi/locks/kernel.lock/`，全局锁在 `<RSI_HOME>/locks/global.lock/`。先确认是否真有内核或控制进程在跑；陈旧锁在 owner 可解析且进程已死时会被自动接管。确认无进程后可以手工删除该锁目录——这是同用户操作，不是安全措施。

### 16.3 账本损坏

- 运行中写了一半的末尾行：下次 `rsi run` 启动会截尾并写 `ledger.repaired`。
- `rsi verify` 或 `rsi status` 报中间损坏/链不一致：不要手工改账本，先保留副本；从备份恢复；`rsi verify --full` 从 genesis 全链校验（`openLedger` 的快启只依赖 checkpoint，不能代替 full）。
- `rsi status --json` 在链损坏时可能先输出可读报告再以 1 退出；TUI 会显示错误页并给恢复提示。
- 证据 blob 被删只会让依赖它的经验显示 `stale`，不会改写账本；需要恢复证据时从备份取回对应内容寻址文件。

### 16.4 TUI 或 UI 插件起不来

- 先用 `rsi status`、`rsi events`、`rsi run` 确认内核与账本正常。
- `rsi tui --snapshot` 输出一帧，确认是 UI 问题还是终端问题。
- 看到“UI 回退”或 `plugin.failed`：查看 `.rsi/ui/diagnostics/` 与 `.rsi/ui/incidents/`；可用 `rsi plugin list --json`、`rsi plugin show tui --json` 看版本/回退链/quarantine。需要时 `rsi plugin rollback tui`。
- 启动类命令一直 pending：可能用了 `--no-host`，或 host 启动失败。查看 `.rsi/ui/host-state.json` 与诊断文件，重试或用 CLI 执行。
- 可以在 `.rsi/plugins/ui` 中移除或修复有问题的插件目录；内置 `tui@1.0.0` 始终是最后回退。

### 16.5 内核清单漂移

启动被 `kernel.integrity` 拒绝：如果你确实升级/修改了安装目录里的内核文件，人工核对后用 `rsi verify --write-manifest` 重算清单；临时确认可加 `--allow-kernel-drift`，事件会记下 override。不要把它当作安全机制绕过。

### 16.6 全局层错误

`GLOBAL_LEDGER_CORRUPT` / `GLOBAL_LEDGER_INCOMPATIBLE` / `GLOBAL_STORE_CORRUPT`：先停止其他会写全局层的进程，备份 `<RSI_HOME>/`，再运行 `rsi global repair`（必要时加 `--retire-tampered`）。读命令不会创建或修复全局层。如果是不兼容的新版本数据，请使用写入它的新版本，而不要降级后强行读取。

### 16.7 模型调用失败

看 `rsi events --types model.call.failed --tail 5`：关注 `errorKind`、`httpStatus`、`retryable`、`final`、`phase`。常见处理：

- 网络/超时：检查代理或提高 `connectTimeoutMs`/`idleTimeoutMs`，必要时设置 `totalTimeoutMs`；
- 上下文超限：降低输入长度、换更大窗口或调低 `--max-turns`；内核会按 `maxContextOverflowRetries` 强制压缩重试；
- 持续 429/5xx：等待或降低并发，启用/调整 `model.fallback`；
- 鉴权/模型名错误：重跑 `rsi setup` 并做连接测试。
如果密钥被误配在错误的环境变量名上，`rsi config show --json` 的 `credential` 与 `missing` 会显示实际检查的变量名。

### 16.8 read_image 调用失败

`read_image` 在所有模型中都会出现在工具列表里。常见失败：

- `vision_unsupported：...`：当前模型不支持视觉（`model.vision=false`）。换支持视觉的模型，或在该端点确实支持图像输入时显式设置 `model.vision: true`。
- `image_dependency_missing：...`：可选依赖 `sharp` / `file-type` 未安装，运行 `npm ci` 后重试。
- `too_large`、`too_many_pixels`、`path_outside_workspace`、`unsupported_media_type` 等：检查图片是否在工作区内、大小与像素是否超 `image.*` 限额，以及文件是否为支持的图片格式。

`rsi config show --json` 的 `model.vision` 与 `capability` 可以确认当前模型的能力判断。非视觉模型看不到该工具不是预期行为：schema 始终暴露，失败会在调用时通过 `action.rejected` 和工具文本明确报告。

### 16.9 其他

- `rsi run` 报找不到 bash：安装 Git Bash（Windows），或通过 `bash.path` 指定；用 `uname -s` 确认平台匹配。
- Node 版本低于 22.20.0：升级 Node。
- 没有 `rsi` 命令：确认 npm 全局安装路径在 PATH 中；或直接运行 `node src/cli/rsi.mjs`。
- 诊断与运行日志的边界：`.rsi/ui/diagnostics/` 是 UI/宿主诊断；`.rsi/requests/`、`.rsi/human/` 是队列；`.rsi/tmp/` 是临时文件。不要把诊断文件当作模型上下文或证据。

## 17. 速查：退出码、环境变量与默认值

### 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（含 idle、budget、只读命令） |
| 1 | 运行失败、校验失败、账本/全局层损坏 |
| 2 | 用法/配置错误、未知会话、动作内调用仅限人类的命令 |
| 3 | 工作区锁或全局锁被占用 |

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `RSI_HOME` | 全局层目录（默认 `<用户主目录>/.rsi`） |
| `RSI_CONFIG` | 等价于 `--config` 的显式配置文件 |
| `RSI_MODEL` | 配置未给出时的模型名兜底 |
| `RSI_MODEL_BASE_URL` | 配置未给出时的 baseUrl 兜底 |
| `RSI_MODEL_KEY` | 默认密钥环境变量名（可通过 `--api-key-env`/`model.apiKeyEnv` 改） |
| `RSI_MODEL_STREAM` | 流式开关 |
| `RSI_MODEL_CONNECT_TIMEOUT_MS` | 连接超时 |
| `RSI_MODEL_IDLE_TIMEOUT_MS` | 流空闲超时 |
| `RSI_MODEL_TOTAL_TIMEOUT_MS` | 单次尝试总超时 |
| `RSI_MODEL_RETRY_MAX_ATTEMPTS` | 首次之外最大重试次数 |
| `RSI_MODEL_FALLBACK` | 开启/关闭 provider fallback |
| `RSI_BUDGET_MODE` | 预算模式 |
| `RSI_M1A_CONFIG` | 可选的 m1a（oracle/eval）配置文件路径；oracle 也可由 `verify plan --oracle-config` 随请求自带 |

### 默认值速查

- 模型：OpenAI-compatible；contextWindow 1,000,000；maxOutputTokens 64,000；流式开；connect 30s；idle 60s；total 0；重试 3 次（最多 6 次尝试）；fallback 关。
- 预算：limited，40 回合，100 动作，7,200,000 ms，maxTokens 未设。
- 工具：`bash` 默认超时 120s（上限 600s），单流 64 MiB；`expect` 可选（缺省记 `unjudged`，reason 为 `no-expectation`）；trial→stable 需 3 次成功使用；trial 上限 30 次/3 个 run；连续故障隔离阈值 3。
- 晋升：自动；真实使用 ≥3 次；不同会话 ≥2 个；失败重试最多 3 次。
- 压缩：70% 触发，保留最近 6 个动作，最多 4 次模型摘要/run。
- fork：默认 20 回合/60 动作/30 分钟；最大 200 回合/500 动作；墙钟 24h；深度 2。
- UI：心跳 2s，启动超时 5s，hang 10s，隔离阈值 2。
