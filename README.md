# RSIAgent

**一个会自己写工具、按证据进化自己的通用 agent。**

RSIAgent 不把“智能”押在一次对话里。它把动作、原始输出、验证结果、经验、模式和工具版本写进一条只追加的账本；需要什么能力就现场写什么工具，工具经过验证后进入 `trial` / `stable`，再按使用与证据晋升到全局层。换个工作区、开个会话，它仍然记得自己验证过什么。

> 当前版本 **0.1.1** · Node.js `>= 22.20.0` · MIT
>
> 先给一句话：**普通 agent 每次重新开始；RSIAgent 把每次做成的改进留下来。**

---

## 它和普通 agent 不一样在哪

大多数 agent 的“记忆”是上下文，工具是写死的，工作流靠提示词维持。RSIAgent 把这几层拆开：

- **内核很小，而且不可自改。** 主循环、bash 执行壳、账本、评估器、预算与完整性校验是承重墙；工具、提示词、经验、模式、UI 都可以在墙外生长。
- **账本是唯一事实源。** 事件只追加、带哈希链；当前上下文只是投影，可以重建，原文不删。模型说“我做到了”不算证据，原始输出和文件事实才算。
- **自写工具是常态。** 模型用 bash 现场写工具或插件，工具可以是任何语言：C、Python、Go、Rust、二进制，Node 只负责做宿主和协议。
- **改进要走验证。** 工具、提示词、UI 插件有候选 → 预登记验证 → oracle → `trial` / `stable` 的生命周期；没有 oracle 只能停在 trial。oracle 可以由 agent 随验证请求自己带进来，不要求人类预先放行。
- **默认自主，人类可随时否决。** 不需要逐步审批；人类保留可选的 stop、veto、hint、constraint、rollback。约束不绑定模式，模式只是能力包。
- **进步可以跨会话、跨工作区。** 经验、模式、工具、UI 插件达到证据门槛后可晋升到 `<RSI_HOME>` 全局层；fork 用来做基线对照，不污染父线。
- **界面是插件，不是内核。** 默认 TUI 是独立进程，崩了内核照常跑、自动回退 CLI；UI 插件同样能晋升、回退、全局共享。

一句话概括设计取舍：**less is more。** 模型面前只有一个通用执行工具 `bash` 和一个只读 `read_image`；不再要求每一步写预期，协议只在真正需要验证的关卡出现。

---

## 架构

```mermaid
flowchart LR
    U[人] --> UI[TUI / WebUI 插件]
    UI --> Q[宿主 · 控制队列]
    Q --> K[内核<br/>loop · budget · eval · integrity]
    K <--> M[模型 provider]
    K <--> B[bash · read_image]
    K --> L[(append-only<br/>hash-chained ledger)]
    L --> V[派生视图<br/>boot · recall · status]
    K --> T[自写工具 · 模式<br/>经验 · 提示词补丁]
    K --> G[(全局层<br/>RSI_HOME)]
    K --> F[fork 工作区]
    T --> B
    V --> U
```

几个关键约束：

- 账本、事件、配置、CLI/JSON、插件 manifest 与 UI 进程协议属于**稳定面**；新增只做加法，旧数据可读。
- 内核实现也是尽量稳定而不是随意重构；但“插件直接 import 内核源码”不是 API。插件走 CLI、JSON、账本、manifest、队列交互。
- 同用户 bash 下不是安全边界：账本防手滑、防漂移、tamper-evident，不防同权限恶意重算。需要隔离就上独立账户、容器或 VM。

---

## 自我改进闭环

```text
真实任务 ──▶ 发现缺口 ──▶ 写工具 / 补丁 / 模式
                              │
                              ▼
                    预登记验证计划（可选 oracle）
                              │
                     ┌────────┴────────┐
                     ▼                 ▼
                   met              violated
                     │                 │
                trial / stable    记录失败，调整或回退
                     │
                使用次数 + 会话 + 证据
                     │
                     ▼
             工作区层 ──▶ 全局层（RSI_HOME）
                     │
                fork 对照 / 合并
```

- **经验**：必须引用有效证据；没有证据只能写项目记忆。
- **工具**：`candidate → trial → stable`；`trial` 可以用，但受次数/运行限制；回归、连续失败会被回滚、退休或隔离。
- **提示词**：按 section 增量应用与回滚；改版会改变提示词集合哈希。
- **模式**：coding / security / research 等能力包，可同时启用；约束永不绑定模式。
- **fork**：独立工作区、账本、进程和预算；用于实验、对照、子军团，合并要经过父级验证。
- **全局层**：跨工作区延续，阈值与证据由内核验证，不是人类审批。

---

## TUI

`rsi tui` 是 Claude Code 风格的单列会话流：

- 顶部只有一行：版本、工作区、模型、运行状态与实时墙钟。
- 中间是会话：助手最终回复、`⏺` 工具调用、`⎿` 结果按时间向下排列；工具动作与文本按事件顺序落位。
- 底部固定圆角输入框：多行编辑、中文宽度、光标定位、粘贴、历史、方向键与快捷键。
- **Tab 打开总面板**：会话/运行、目标、动作、时间线、工具、证据、文明层、待处理、fork、UI 插件与设置入口一屏可见；再按 Tab 或 Esc 回会话流。
- 鼠标滚轮滚动；左键可点标签、分区、关闭、确认/取消、输入框或空白处关闭。
- `/` 永远是斜杠命令：`/help`、`/new`、`/sessions`、`/mode`、`/budget`、`/settings`、`/fork`；面板里按 `f` 做过滤。
- 运行中 Ctrl-C 只停当前 run，不退出；空闲时清空输入，空输入再按一次才退出。
- 所有子命令与嵌套子命令支持 `-h/--help`；`rsi help <子命令...>` 也能查。

界面完全由 UI 插件提供；默认 TUI 在内置目录里，插件崩溃时有进程级回退。当前版本还不渲染流式 token；流式输出和工具调用间的推理展示是下一阶段观感层的重点，会作为通用只读实时接口同时服务 TUI 与 WebUI。

---

## 快速开始

### 安装

需要 Node.js `>= 22.20.0`、Git 和一个可用 bash（Windows 用 Git Bash）。最省事是从 npm 装：

```bash
npm install -g @guaidao2/rsiagent
rsi setup
```

不想走 npm，或需要 Git 镜像时，可以用 GitHub 一键安装：

```bash
curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash
rsi setup
```

安装脚本会选一个 Release tag，克隆仓库后执行 `npm install -g` 写入 `rsi` 命令；npm 在这里只负责装依赖和创建全局入口，不需要登录。交互运行时会询问 Git 源；也可以直接指定：

```bash
# 使用 Git 镜像前缀（脚本会拼接 /guaidao2/RSIAgent.git）
curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- \
  --mirror https://ghproxy.net/https://github.com

# 完整仓库地址 / 指定版本 / 用户级全局前缀
curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- \
  --repo-url https://example.com/guaidao2/RSIAgent.git --version v0.1.1 --prefix "$HOME/.local"
```

`bash scripts/install.sh --help` 可看全部选项；安装不会改 `~/.rsi` 或已有工作区。

如果已经 `git clone` 了仓库，可以直接用当前源码安装，不需要再克隆：

```bash
bash scripts/install.sh --local
```

`--local` 会打包 `scripts/` 上一级的这份源码并安装，仍可用 `--prefix` 指定位置。也可以直接从源码运行：

```bash
npm ci
node src/cli/rsi.mjs --version
node src/cli/rsi.mjs setup
```

### 第一次使用

```bash
rsi setup
# 交互配置 provider、baseUrl、model、密钥、上下文窗口，并测试连接

rsi run --goal "在这个工作区写一个 C 的 SUID 扫描器，自己验证它"
rsi status
rsi events --tail 20
rsi tui
```

密钥也可以走环境变量，不必写进配置文件：

```bash
export RSI_MODEL_BASE_URL="https://api.example.com/v1"
export RSI_MODEL="your-model"
export RSI_MODEL_KEY="..."
```

配置、模型能力、预算、全部子命令见[用户手册](doc/manual.md)。

---

## 能力一览

- **执行与证据**：`bash` 只要求 `command`，可选 `cwd`、`timeoutMs`；原始 stdout/stderr 与文件内容作为证据入账；`expect` 可选，兼容旧调用。
- **自写工具**：任意语言，经 `.rsi/bin` shim 暴露；可回滚、退休、全局晋升。
- **经验 / 模式 / 提示词**：带证据的经验、可叠加的模式标签、按 section 生效的提示词补丁。
- **全局层**：`RSI_HOME` 下的工具、经验、模式、UI 插件版本；跨工作区继承。
- **fork**：独立账本/工作区/进程/预算，支持观察、暂停、恢复、归档、对账与合并。
- **插件**：工具与 UI 插件都有 manifest、完整性校验、quarantine、回退；UI 插件支持任意语言与独立进程。
- **模型**：OpenAI-compatible 与 Anthropic；流式接收、超时、有界重试、Retry-After、可选 failover。
- **读图**：所有模型都暴露 `read_image`；不支持的模型调用时会明确说“当前模型/厂商不支持读图”，不会静默隐藏。
- **可靠运行**：预算、上下文压缩、崩溃恢复、工具进程组清理、Windows/Git Bash 与 Linux 支持。
- **TUI / CLI**：单列会话流、总面板、鼠标、斜杠命令、全量帮助；无 TTY 时纯文本命令照常可用。

更细的行为、字段、配置与错误码都在[用户手册](doc/manual.md)里，这里不堆成说明书。

---

## 文档

- [用户手册](doc/manual.md) — 安装、配置、命令、TUI、自写工具、模式、全局层、fork、插件、限制与排障
- [设计哲学](doc/philosophy.md) — 为什么是账本、证据、fork、全局层，以及哪些事情刻意不做
- [API 兼容承诺](doc/api-compatibility.md) — 稳定面、版本规则、旧账本/旧插件/旧配置的兼容方式
- [公共只读信息 API](doc/read-api.md) — UI 插件进程内直读 status/events/脱敏 config 的稳定只读入口、版本协商与 CLI 回退
- [文档索引](doc/README.md)

---

## 安全边界

RSIAgent 不是安全沙箱。`bash` 以你的 OS 用户身份运行，能访问该用户可访问的一切；账本、manifest 和哈希链用于发现意外损坏、漂移和普通篡改（tamper-evident），**不能阻止同用户改文件后重算哈希**（不是 tamper-proof）。UI 插件、工具子进程的隔离是进程级回退，不是操作系统沙箱。

默认自主不等于无限制：人类随时可以 stop / veto / hint / constraint / rollback；但不要把它当成隔离不可信任务的方案——那需要独立账户、只读挂载、容器或虚拟机。完整边界见[用户手册的限制章节](doc/manual.md#15-已知限制与安全边界)。

---

## 路线图

- **TUI**：流式 token、工具调用间的推理/可见思考、更好的会话回放与布局。
- **WebUI 插件**：独立进程的浏览器界面，与 TUI 共用同一账本与只读实时接口。
- **pack**：外围插件，从工作区挑选 stable 工件、脱敏、验收并生成可携带包。
- **插件生态**：领域模式包、工具包、可热插拔的 UI 与运行策略。
- **兼容性**：更多旧版本 fixture、迁移测试与稳定面承诺的自动检查。

---

## 开发

```bash
npm ci
node --test
```

仓库结构大致是：

```text
src/kernel/     主循环、账本、评估器、模型、工具、验证、晋升、fork
src/cli/        rsi CLI、TUI 启动器、工具运行器
src/providers/  OpenAI-compatible / Anthropic 适配
plugins/ui/     内置 TUI 与 UI 插件生命周期
prompts/        基础提示词
doc/            公开文档
scripts/        manifest、release smoke、安装脚本
tests/          单测与子进程/PTY 集成测试
```

改动内核、账本格式、插件 manifest、配置 schema 或提示词时，请同时更新兼容性说明和回归测试；改动内核源码后需要重算 `manifest.json`（`node scripts/build-manifest.mjs`），UI 插件改动需要重算插件 manifest。提交前跑一次全量；日常迭代只跑相关测试即可。

---

## 贡献

欢迎 Issue 和 PR。比起“再加一个功能”，更欢迎这些方向的贡献：

- 让内核更小、更稳、更可理解（删除无效抽象比新增协议更有价值）；
- 旧账本、旧插件、旧配置的兼容 fixture 与迁移测试；
- 新的领域模式、工具、UI 插件；
- 真实的长期任务记录：它到底有没有越用越顺手。

涉及行为、权限、自动化程度的取舍，请先开 Issue 说明动机与代价，不要直接把规则塞进内核。

---

## License

MIT © 2026 guaidao2

- 仓库：<https://github.com/guaidao2/RSIAgent>
- 文档：[doc/README.md](doc/README.md)
