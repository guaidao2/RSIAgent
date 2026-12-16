# RSIAgent 文档

RSIAgent 是一个自托管的通用 agent：模型在工作区里通过 `bash` 与只读的 `read_image` 完成任务，动作、证据与改进记录进入只追加账本；工具、经验、模式和跨工作区能力经证据链逐步积累。当前版本 0.1.1。

本文档目录面向使用者和想了解设计的人。更完整的安装、命令与排障说明在用户手册里。

## 建议的阅读顺序

1. 项目根目录的 [README](../README.md)：项目是什么、怎么装、能做什么、边界在哪。
2. 本页：文档地图与约定。
3. [用户手册（manual.md）](./manual.md)：安装、配置、命令、TUI、自写工具、模式、全局层、fork、插件、限制与排障。
4. [设计哲学（philosophy.md）](./philosophy.md)：为什么这样设计，哪些是当前保证，哪些只是后续计划。
5. [API 兼容性（api-compatibility.md）](./api-compatibility.md)：哪些接口稳定、如何版本化、兼容测试要求。
6. [公共只读信息 API（read-api.md）](./read-api.md)：UI 插件在自己的进程内读取 status/events/脱敏 config 的稳定只读接口。

## 文档一览

| 文档 | 内容 | 适合谁 |
| --- | --- | --- |
| [README.md](../README.md) | 项目简介、快速开始、功能概览、安全边界、许可 | 第一次接触项目的人 |
| [manual.md](./manual.md) | 安装与配置、全部常用命令、预算与可靠性、TUI、自写工具、模式、全局层、fork、插件、read_image、已知限制、故障排查 | 使用者、运维、需要写脚本或插件的人 |
| [philosophy.md](./philosophy.md) | 内核与可变层、账本与证据、证据与验证、自主改进闭环、人类监督、约束、安全定位、可靠性、兼容承诺、路线图 | 想理解设计取舍或评审的人 |
| [api-compatibility.md](./api-compatibility.md) | 稳定接口清单、账本/插件/配置 schema、版本与弃用规则、兼容测试要求 | 插件作者、集成方、维护者 |
| [read-api.md](./read-api.md) | 公共只读信息 API 入口与环境变量、导出函数/options/返回 schema、只读与脱敏保证、版本协商与 CLI 回退 | UI 插件作者、集成方、维护者 |

## 常用入口

```bash
rsi --help                  # 默认简明帮助：快速开始、常用命令与通用选项
rsi help --all              # 全部子命令（含内部/维护命令）
rsi <子命令> --help          # 某个子命令的完整参数
rsi help <子命令>            # 同上（也可用 rsi <子命令> -h）
rsi doc topics              # 内核内置的按需文档主题
rsi doc overview            # 概览
rsi status                  # 只读查看工作区状态
```

所有子命令和嵌套子命令都支持 `-h`/`--help` 与 `rsi help <子命令...>`（例如 `rsi help fork create`、`rsi fork create -h`、`rsi tui -h`）。帮助只读，不加载配置、不需要密钥、不写账本，也不会创建 `.rsi`。

源码运行时把 `rsi` 换成 `node <仓库目录>/src/cli/rsi.mjs`。

## 文档约定

- **以当前实现为准。** 命令、参数、默认值和字段都可以用 `rsi help --all`、`rsi <子命令> --help`、`rsi config show` 和 `rsi doc <topic>` 现场核对。
- **当前实现 vs 计划。** 文中“当前实现 / 已实现 / 0.1.1”表示现在可运行；“后续计划 / 尚未实现”表示方向，不构成已交付功能。
- **命令示例**默认在目标工作区根目录执行；`<...>` 是占位符，需要替换成真实值。
- **数据位置。** 工作区数据在 `<工作区>/.rsi/`，全局层在 `<RSI_HOME>/`（默认 `<用户主目录>/.rsi`）。密钥值不进账本、配置快照或日志；配置文件只保存环境变量名或内联密钥。
- **安全边界。** 同用户 `bash` 不是安全边界，账本哈希链是 tamper-evident（可发现普通改动）而不是 tamper-proof（防不住蓄意重算），插件独立进程也不等于操作系统沙箱。详见 [philosophy.md](./philosophy.md) 与 [manual.md](./manual.md) 的限制章节。

## 版本与许可

- npm 包：`@guaidao2/rsiagent`，当前版本 `0.1.1`，要求 Node.js `>= 22.20.0`。
- 许可：MIT。
- 仓库：`https://github.com/guaidao2/RSIAgent`。
