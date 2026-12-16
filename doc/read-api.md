# 公共只读信息 API（read-api）

本文定义 UI 插件读取 RSIAgent 工作区信息的公共只读接口。它类似操作系统里的 `procfs`/只读系统调用：内核（以及围绕内核的只读投影实现）提供稳定、只读的信息面，用户态软件（TUI 及其他 UI 插件）各自读取需要的信息，不把界面状态拼装塞进内核，也不需要每轮 `spawn` CLI 子进程。

当前接口版本：`READ_API_VERSION = "1"`（随 0.1.1 提供）。当前版本号 `0.1.1`。

## 1. 设计约定

- **所有 UI 插件同一入口。** 内置 TUI 只是默认安装的 UI 插件，与工作区/全局层的第三方 UI 插件地位相同，没有内置特权、不做特判、不依赖包内私有相对 import。
- **插件进程内直读。** 插件通过启动器注入的 `RSI_READ_API` 动态加载本模块，在自己的进程里调用下列只读函数；不需要 `rsi status/events/config` 子进程，也不需要启动器每轮喂数据。
- **只读。** API 不写账本、不取写锁、不修尾、不创建 `.rsi`、不写配置，也不暴露账本句柄、锁、配置写入或 provider 密钥。
- **稳定面是模块入口与下面列出的导出函数/返回 schema。** 它内部复用的 `src/kernel/*` 投影实现、`src/cli/readonly-*.mjs` 辅助模块、对象字段的枚举顺序等不是独立契约；直接耦合这些内部模块不在兼容承诺内。
- **契约/进程级隔离，不是 OS 沙箱。** 插件以同一 OS 用户运行，技术上仍可直接用 `node:fs` 等写文件；`readOnly` 与只读 API 是契约与校验项，不是权限边界。不要把它当作安全沙箱。

## 2. 入口与环境变量

- **稳定入口**：`<安装根>/src/cli/read-api.mjs`（ESM，随发布包分发，受内核清单 `manifest.json` 完整性覆盖）。
- **`rsi tui` 启动器对每一个 UI 插件进程统一注入**（内置、workspace、global 层及 `--plugin` 预览一致，不区分名称/层级）：
  - `RSI_READ_API`：入口模块的绝对路径；
  - `RSI_READ_API_VERSION`：启动器声明的接口版本，当前为 `"1"`。
- 启动器同时保留 `RSI_WORKSPACE`、`RSI_HOME`、`RSI_CLI`（内核 CLI 路径）、`RSI_CONFIG` 等既有环境变量；**不会**注入 provider 密钥变量或内联密钥。
- 未注入 `RSI_READ_API` 时（例如脱离启动器独立运行插件），按文档化的稳定位置解析：`<dirname(RSI_CLI)>/read-api.mjs`（`RSI_CLI` 未设时回退到安装目录的内置 CLI 路径）。除此之外不应依赖任何插件目录私有的相对路径。

推荐加载方式：

```js
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = process.env.RSI_READ_API || path.join(path.dirname(process.env.RSI_CLI), 'read-api.mjs');
const api = await import(pathToFileURL(entry).href);
const { status, events, config } = await api.readSnapshot({
  workspace: process.env.RSI_WORKSPACE,
  env: process.env,
});
```

### 版本协商

入口导出：

- `READ_API_VERSION`：字符串，当前 `"1"`；
- `READ_API_SCHEMA`：`"rsi.read-api/1"`（入口元信息 schema）；
- `READ_API_FUNCTIONS`：冻结数组，列出当前只读函数名。

协商规则：

1. 启动器声明的 `RSI_READ_API_VERSION`（未设置视为 `"1"`）和入口自报的 `READ_API_VERSION` 必须都是插件支持的版本。
2. 内置 TUI 目前只支持 `"1"`：任一方不是 `"1"`、入口不存在、加载失败、缺少所需函数或 `RSI_UI_DIRECT_READ=0` 时，视为 API 不可用并**回退到 CLI 只读命令**，不去猜测不兼容的对象形状。
3. 未来不兼容的变更会递增主版本（例如 `"2"`）。支持新版本的插件可按版本分支；旧插件遇到不认识的版本应回退 CLI，不应崩溃。增加新的只读函数/可选字段/可选 schema 字段属于向后兼容的加法，不改变 `READ_API_VERSION` 的既有含义。

## 3. 导出函数

`read-api.mjs` 只导出以下只读函数与元信息，刻意不导出任何内核模块、账本句柄、锁、配置写函数或密钥解析函数：

| 导出 | 类型 | 说明 |
| --- | --- | --- |
| `READ_API_VERSION` | `"1"` | 接口版本 |
| `READ_API_SCHEMA` | `"rsi.read-api/1"` | 入口元信息 schema |
| `READ_API_FUNCTIONS` | `string[]`（冻结） | `["readStatus","readEvents","readConfigShow","readSnapshot"]` |
| `readStatus(opts)` | `Promise<object>` | 与 `rsi status --json` 同语义的状态投影（`rsi.status/1`） |
| `readEvents(opts)` | `object`（同步） | 与 `rsi events --json` 同语义的事件投影（`rsi.events/1`） |
| `readConfigShow(opts)` | `Promise<object>` | 与 `rsi config show --json` 同语义的脱敏配置投影（`rsi.config/1`） |
| `readSnapshot(opts)` | `Promise<object>` | status/events/config 的组合只读读取（`rsi.tui-data/1`），适合首帧与增量刷新 |

所有函数都不会打印到 stdout/stderr，也不会写文件。返回的是调用时读到的**内存对象快照**（未冻结、非深拷贝），调用方应只读使用、不要修改后回传。

### 3.1 公共选项

各函数按需接受以下选项（未列出的选项被忽略）：

| 选项 | 类型 | 默认 | 含义 |
| --- | --- | --- | --- |
| `workspace` | `string` | `cwd`（默认 `process.cwd()`） | 工作区根目录；相对路径按当前进程 cwd 解析 |
| `env` | `object` | `process.env` | 配置/凭据投影使用的环境（`RSI_HOME`、`RSI_CREDENTIAL_AVAILABLE` 等）；仅用于只读解析，不返回密钥值 |
| `cwd` | `string` | `process.cwd()` | 解析相对 `workspace`/`configPath`/m1a 配置的基准目录。CLI 等价命令用 `process.cwd()`；TUI 插件进程由启动器以 `cwd = workspace` 启动，因此与旧 CLI 子进程行为一致 |
| `rsiHome` | `string` | 同 CLI 规则（`env.RSI_HOME` 或 `<home>/.rsi`） | 全局层/配置目录（只读） |
| `configPath` | `string` | 同 CLI 规则（`--config`/`RSI_CONFIG`） | 只读覆盖配置文件 |
| `installRoot` | `string` | 安装根（按模块位置推导）；`readConfigShow` 默认 `null`（与 CLI `config show` 一致） | 读取内置配置/提示词等只读资源的位置；测试或嵌入时可显式指定 |
| `onWarning` | `(w)=>void` | `null` | `readStatus`/`readSnapshot` 中配置告警的回调（CLI 等价命令写 stderr；API 不直接打印） |

### 3.2 `readStatus(options)` → `rsi.status/1`

与 `rsi status --json --workspace <ws> [--session <id>] [--boot]` 同语义（同一份投影实现，逐字段一致）。

选项：公共选项 + `session`（默认 `null`，指定会话 ID，仅影响 `latestSession` 与 `restore` 的会话选择）、`boot`（默认 `false`，为 `true` 时 `boot` 字段附带最近 `boot.digest` 文本详情）。

返回顶层字段（与 CLI 相同，例如）：`schema:"rsi.status/1"`、`workspace`、`exists`、`ledger{file,events,head,ledgerId,ledgerPrefix,workspaceId,chainOk,errors,tailDroppedBytes,tailReason}`、`sessions`、`latestSession`、`runs`、`lastRun`、`retry`、`recentActions`、`unknownActions`、`skippedActions`、`hints`、`budgets`、`compactions`、`tools`、`toolResolve`、`modes`、`promotions`、`global`、`requests`、`human`、`uiHost`、`intents`、`claims`、`changes`、`verifications`、`experiences`、`prompts`、`memory`、`boot`、`oracles`、`limits`、`registry`、`restore`、`plugins`、`budget`、`forks`、`mergeProposals`。

错误语义与 CLI 一致：

- 工作区账本链损坏：**不抛错**，仍返回可渲染载荷，`ledger.errors` 非空、`ledger.chainOk=false`、`ledger.events` 为已校验通过的前缀；不得把它当空账本（`exists` 等字段如实）。
- 全局层损坏/不兼容、系统提示词不可读等 `rsi status` 会直接失败（stdout 无 JSON、退出 1）的情况：`readStatus` 抛出异常，由调用方处理（`readSnapshot` 会捕获并返回 `error`）。
- 配置加载失败时与 CLI 相同地退回内置默认配置（并可能经 `onWarning` 给出告警）。

### 3.3 `readEvents(options)` → `rsi.events/1`

同步返回与 `rsi events --json [--after-seq N] [--limit N] [--tail N] [--types a,b] [--run <id>] [--session <id>] --workspace <ws>` 同结构的载荷。

选项：

| 选项 | 类型 | 默认 | 校验（与 CLI 同口径） |
| --- | --- | --- | --- |
| `workspace` | `string` | cwd | 同公共选项 |
| `afterSeq` | 非负整数（或纯数字字符串）/`null` | `null` | 负数、小数、非数字抛 `RangeError` |
| `limit` | 正整数（或纯数字字符串） | `500` | `1..2000`；超出上限或 `<=0` 抛 `RangeError` |
| `tail` | 正整数（或纯数字字符串）/`null` | `null` | 必须 `>=1`；`tail:0`、负数、小数、非数字抛 `RangeError`（**不会**退化为返回全部事件）；`--tail` 无上限 |
| `types` | 逗号分隔字符串 / 字符串数组 / `Set<string>` / `null` | `null` | 元素必须是字符串；空字符串/空集合是空集（过滤后没有事件，与 CLI `--types ''` 一致） |
| `run` | 字符串/`null` | `null` | 非字符串抛 `RangeError`；空字符串不启用过滤 |
| `session` | 字符串/`null` | `null` | 同上 |
| `cwd` | `string` | `process.cwd()` | `workspace` 缺省值 |
| `env` | 任意 | — | 忽略（事件投影不读配置/凭据） |

参数校验发生在读取账本之前；非法参数抛 `RangeError`，其 `code` 为 `READ_API_INVALID_ARGUMENT`，消息说明参数名与收到值。CLI 对同一组非法值以用法错误退出码 `2` 拒绝。

语义与返回字段：

- 与 CLI 一致：`afterSeq` 只保留 `seq` 严格大于它的；`types`/`run`/`session` 过滤；指定 `tail` 时取最后 N 条（`tail` 优先于 `limit`），否则最多 `limit` 条；结果按 `seq` 升序；`nextAfterSeq` 为最后一条的 `seq`（空结果时回退为 `afterSeq ?? 0`），`more` 表示是否还有更多；`partialTail`、`head`、`ledgerId`、`exists` 等字段同 CLI。
- 损坏账本：返回 `{schema:"rsi.events/1", ..., events:[], error:"<首个校验错误>"}`（等价 CLI `events --json` 的 stdout 且退出 1）；**不伪造事件，也不把损坏账本当空账本**。
- 空工作区：`exists:false`、`events:[]`，不创建 `.rsi`。

### 3.4 `readConfigShow(options)` → `rsi.config/1`

与 `rsi config show --json` 同语义、同一脱敏实现。

选项：`env`、`cwd`、`rsiHome`、`configPath`、`installRoot`。

返回字段同 CLI：`schema:"rsi.config/1"`、`ok:true`、`rsiHome`、`config`（已脱敏的生效配置）、`sources`、`warnings`、`missing`、`files`、`m1aSource`、`credential{found,mode,apiKeyEnv,apiKeySet}`。

脱敏保证：`config` 中任何 `apiKey` 字段只以 `"***"` 出现；`credential` 只描述是否找到凭据、模式（`env`/`inline`/`none`）、环境变量名与是否内联设置，**不包含密钥值**。即使调用方传入含有真实 provider 密钥的 `env`，返回对象序列化后也不包含该值。

只读：不创建/修改任何配置文件，不写入 `<RSI_HOME>`。配置写入仍属于 CLI 确认路径（如 `rsi config set --stdin-json --json`），不属于本 API。

### 3.5 `readSnapshot(options)` → `rsi.tui-data/1`

一次调用组合读取 status、events、config（供 UI 首帧与周期刷新使用；与旧 TUI 通过 CLI 子进程读取的字段/容错语义一致）。

选项：公共选项 + `sessionId`（默认 `null`，传给 `readStatus` 的 `session`）、`eventWindow`（默认 `500`，首帧取最后 `eventWindow` 条事件）、`afterSeq`（默认 `null`）。

返回：

```json
{
  "schema": "rsi.tui-data/1",
  "status": { "schema": "rsi.status/1", "...": "同 readStatus" },
  "events": [ { "seq": 1, "type": "session.started", "...": "..." } ],
  "eventsMore": false,
  "nextAfterSeq": 16,
  "config": { "schema": "rsi.config/1", "...": "同 readConfigShow" },
  "statusExit": 0
}
```

- **首帧**（`afterSeq: null`）：`events` 为最后 `eventWindow` 条事件（等价 `--tail eventWindow`）。
- **增量**（`afterSeq: N`，非负整数）：`events` 只含 `seq > N` 的事件，等价 `--after-seq N --limit 2000`。若 `eventsMore` 为 `true`，可用 `nextAfterSeq` 再调用一次继续追平。`readSnapshot` 不提供 `tail`/`types`/`run`/`session` 事件过滤选项；需要自定义过滤/上限时直接用 `readEvents`。
- **参数校验**：`eventWindow` 必须为正整数、`afterSeq` 必须为非负整数（或 `null`）；非法值抛 `RangeError`（`code:"READ_API_INVALID_ARGUMENT"`），不会静默夹取或退化为返回全部事件（`afterSeq:0` 是合法的增量起点，只返回 `seq>0` 的事件）。
- **容错**：
  - 工作区账本损坏：`status` 仍返回（含 `ledger.errors`、`chainOk:false`），`events` 为空，`statusExit:1`，顶层**不设** `error`（UI 仍可渲染损坏状态页，和旧行为一致）。
  - `status` 构建抛错（例如全局层损坏）：`status:null`、`statusExit:1`，顶层增加 `error:"status 读取失败：…"`；`events`/`config` 仍尝试独立读取。
  - `config` 读取失败：`config:null`（不抛错）。
- 只读：与上面各函数相同，不创建 `.rsi`、不取锁、不写配置。

## 4. 只读边界、脱敏与返回值等价性

- **只读**：上述函数只调用只读投影：账本用只读扫描（不取写锁、不修尾、不截尾、不追加），不创建 `.rsi` 或任何目录/锁文件；配置只读加载；全局层只读读取。测试对调用前后的工作区文件树（大小/mtime）与账本事件数做不变断言。
- **不暴露写能力**：入口不导出也不返回内核模块、账本 handle、锁、`applyConfigPatch`、`maskSecret` 等；即使传入 `detail` 之类的内部选项也会被忽略。写入类操作仍走既有路径：人类命令写 `<工作区>/.rsi/human/` 队列文件；用户确认后的配置写入走 `rsi config set --stdin-json` CLI。
- **不泄露密钥**：`config` 投影一律脱敏；`status` 不包含配置密钥；启动器也不会向 UI 插件进程注入 provider 密钥变量。插件不应尝试从 `env` 读取或打印密钥。
- **内存对象与 JSON 等价性**：API 直接返回内存对象（不经过 `JSON.stringify`）。与 CLI `--json` 输出相比：
  - 序列化后（`JSON.parse(JSON.stringify(x))`）与 CLI stdout JSON **逐字段相等**；
  - 内存对象中某些可选字段可能以 `undefined` 作为自有属性存在（例如 `restore.sessions[].closedAt`、`restore.sessions[].originFork`）；`JSON.stringify` 会像 CLI 输出一样省略它们。按 JSON 形状比较或直接判空时应考虑这一点（用 `== null` 或值判断，不要依赖 `'closedAt' in session`）。
- **并发/时点**：每次调用读取调用时刻的磁盘状态；`readSnapshot` 的三部分不是跨文件原子快照（与旧的三次 CLI 读取一致），写入并发时可能出现状态/事件来自相邻时刻的情况。
- **不打印**：API 不写 stdout/stderr；配置告警通过 `onWarning` 回调交给调用方。

## 5. 回退与兼容

- 以下任一情况，内置 TUI 及遵循本契约的插件回退到旧的 CLI 只读命令（经 `RSI_CLI` spawn `status --json`/`events --json`/`config show --json`）：
  1. `RSI_UI_DIRECT_READ=0`（启动器会从自身环境把该变量转发进 UI 插件进程的白名单环境）；
  2. `RSI_READ_API` 未注入且 `<dirname(RSI_CLI)>/read-api.mjs` 不存在；
  3. 入口无法加载、缺少 `readSnapshot` 等必要导出；
  4. `RSI_READ_API_VERSION` 或入口自报的 `READ_API_VERSION` 不是插件支持的版本。
- 未采用本 API 的既有/第三方 UI 插件无需修改：它们继续按 `RSI_CLI` 调只读 CLI 命令即可工作。
- `RSI_READ_API`、`RSI_READ_API_VERSION` 属于 UI 插件进程接口（见 [api-compatibility.md](./api-compatibility.md) §4.3）：只做加法；破坏性调整需要递增 API 版本并提供回退路径。

## 6. 相关文档

- [api-compatibility.md](./api-compatibility.md)：稳定面、版本策略、UI 插件接口与兼容测试要求。
- [manual.md](./manual.md)：安装、命令、TUI 使用与排障。
