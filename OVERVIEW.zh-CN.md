# Antigravity Pro

Antigravity Pro 将 Paseo 直接连接到官方 Antigravity CLI（`agy`），提供按轮次对话与文件回滚、运行中实时插话、结构化工具卡片、本地 Artifacts 与 Subagents 侧边栏面板、上下文水位统计以及带限流保护的只读额度监控。

## 工作原理

本插件注册了 `Antigravity Pro` Provider（ID：`antigravity-pro`），直接对接官方 `agy acp` JSON-RPC stdio 服务，避免通用 ACP 适配层丢弃厂商扩展字段。插件保留了 Antigravity 的步骤级分叉标识、回合中实时纠偏、修改前文件快照还原、每轮 Token 消耗及 1M 上下文窗口水位信息。

额度监控仅在 Paseo 活跃查询额度或对话轮次完成且超过冷却窗口时，调用官方只读命令 `agy -p /usage --output-format json`，并通过单飞锁、随机抖动冷却、失败退避和磁盘缓存防止重复触发。

## 配置说明

支持 macOS、Linux 与 Windows，要求 Paseo 0.18.1 及以上版本，并已在本机安装且登录 Antigravity CLI（`agy`）1.5.1 及以上版本（推荐 1.5.28 及以上以完整支持按轮次对话分叉）。

可在「设置 > 插件 > Antigravity Pro」中配置自定义 `agy` 路径、默认沙箱模式、Eager MCP 开关以及额度查询冷却间隔。

如果此前启用了其他 Antigravity 额度插件，请先停用它们以避免 Paseo 同时发起重复的额度查询。

## 能力、数据访问与限制

- 支持仅回滚对话、仅回滚文件与同时回滚三档 Rewind：对话基于 `session/fork`（`_meta.jetbrains.air.fork`），文件基于本机修改前快照还原。
- 支持回合运行中实时插话（`prompt.steer`），并在输入框提供 `--sandbox` 与 Eager MCP 开关。
- 将 `edit_file`、`write_file`、`update_steps`、`invoke_subagent`、`ask_question` 及计划审阅元数据映射为 Paseo 原生 Diff、Todo 清单、Subagent 卡片与表单交互。
- 展示单轮输入/输出 Token、上下文窗口占用率及订阅等级。
- 提供 `AGY Artifacts`（支持评审回复与一键 `Approve & Proceed`）、`AGY Subagents` 侧边栏面板和 `/artifact` 斜杠命令，以纯本地只读方式读取 `~/.gemini/antigravity-cli/brain/`，同时兼容 `antigravity-pro` 与内置 `antigravity` 会话。
- 数据流向与网络访问：会话提示词、图片附件、工作区上下文及工具执行结果会通过本机 `agy acp` 进程发送至你所登录的 Google Antigravity 服务；额度查询通过同一 CLI 执行 `agy -p /usage --output-format json`。插件不直接读取 OAuth 凭证文件，也不直连任何未公开 Google 接口。
- 本机磁盘读写：只读读取 `~/.paseo/config.json`（用于继承 `agy` 命令与环境变量）及 `~/.gemini/antigravity-cli/brain/`（用于面板展示）；仅在 Paseo 插件数据目录（`~/.paseo/plugin-data/paseo-antigravity-pro/`）下写入限流额度缓存（`0600` 权限）。用于文件回滚的修改前快照仅保存在当前会话内存中，且严格限定在会话工作区目录内。
- 软件更新：仅当用户在 Paseo 中主动点击更新操作时才会执行 `agy update`，插件不会在激活、连接检测或后台自动下载更新。
