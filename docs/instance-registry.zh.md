# 实例注册表、`status` 与 `ctl`

[English Documentation](instance-registry.md)

每个交互式 MixCode 进程都会在本机写入实例快照，并监听一个 Unix Domain Socket。外部脚本或其他标签页里的 agent 可以用 `mpi status` 查活跃实例，用 `mpi ctl` 在不打断当前界面的前提下读写指定标签页。

## 磁盘布局

文件放在 `<agentDir>/mixcode-pi/instances/<hostname>/` 下：

- `<pid>.json`：每 5 秒原子更新一次的快照（`version: 1`），记录 `pid`、`workdir`、`activeTabId`（当前激活标签页的 `sessionId`，Home 为 `"home"`）、固定的启动时间 `createdAt`、心跳时间 `updatedAt` 与各标签页状态（`status`、`unreadDone`、`waitingForInputCount`）。仍在绑定扩展的标签页状态为 `"Not Ready"`。
  每个标签页还可记录 `lastTool`（仅工具名）、`tokensTotal`（累计 token 数）、`cost`（费用）和 `contextPercent`（上下文占用百分比）。
- `<pid>.sock`：权限为 `0600` 的 Unix Domain Socket，按行收发 JSON 请求与响应。

按主机名分目录可以避免多台机器共用 NFS 家目录时的 PID 冲突。心跳超过 15 秒或 `kill(pid, 0)` 不可达的实例会被忽略，并在新实例启动时异步清理残留 `.json`、`.sock` 和 `.tmp`。若 `<pid>.sock` 意外丢失或绑定出错，后续心跳会尝试自愈，且每次断线只警告一次。

## `mpi status`

```text
mpi status [--json] [--workdir <path>]
```

- 列出本机所有活跃实例与标签页。
- `LAST` / `lastActivity` 仅在运行 `mpi status` 时按需读取 session transcript 文件的 mtime；`mpi ctl` 不会触发这项 I/O。
- 焦点字段明确区分 Home（`focus: home` / `"focus": "home"`）与标题恰好叫 `home` 的普通标签页（`*` 标记 / `"focus": "tab"`）。

## `mpi ctl`

```text
mpi ctl [--pid <n> | --workdir <path>] [--tab <title> | --session <id>] [--focus] [--json] <command>
```

目标选择规则：
- 实例优先级：显式 `--pid` / `--workdir` > 环境变量 `MIXCODE_PID`（标签页内 `bash` 子进程自动继承） > 当前工作目录。
- 标签页选择：`--tab <title>` 与 `--session <id>`（`home` 表示 Home）互斥，**默认不切换 UI 焦点**；只有在同时传入 `--focus` 时才先把 UI 焦点切到目标再执行。两者都不传则作用于当前 UI 焦点。

支持的命令：
- `last-message --role <user|u|assistant|a>`（`--role` 必填）、`last-tool`（可选 `--from <n> --to <m>`，从最新一条起 1-based 计数）
- `wait [--timeout <sec>]`（默认 60 秒；`0` 表示只检查一次）
- `dump-screen [--ansi] [--width <n>]`（隐式焦点或 `--focus` 渲染实时 TUI 视口；后台目标离屏渲染该标签页的对话记录与挂件，或 Home 视图，浮层宽度默认下限 100 列）
- `send-keys [-l|--literal] [key...]`（支持 tmux 风格键名；未传 `--focus` 时可驱动该标签页等待中的弹窗，或追加草稿并用 Enter 提交）
- `send-prompt [--expect-response] [text...]`（省略文本或传 `-` 时从 stdin 读取；非 `/`、`!` 文本在存在 `MIXCODE_TAB_TITLE` 时自动附带来源说明；当目标为发送方自身或处于运行中时，直接拒绝 `/compact` 以免中止当前轮次且无法续跑）
- `compact [provider/modelId] [instructions] [--continue <prompt>]`（按 `/compact` 语法支持可选的 `provider/modelId`（可用 `mpi --list-models` 查询）与压缩说明，不抢占焦点；空闲时立即开始压缩，运行或压缩中时立刻返回 `queued: true`，待本轮结束后自动压缩并触发可选的 `--continue` 续跑提示）
- `load-extension <path...> [--continue <prompt>]`（仅向目标标签页临时追加本地文件或目录扩展并重载，不修改 `settings.json` 且不抢占焦点；若目标标签页正在运行或压缩，则立即返回 `queued: true`，待本轮结束后自动完成重载并触发可选的 `--continue` 续跑提示；加载失败时自动回滚新增路径）
- `create-tab [title] [--title <title>] [--cwd <path>] [--after-session <id>]`（默认后台新建标签页，传 `--focus` 时切过去；支持独立工作目录和按 `--after-session` 紧邻定位）
- `close-tab`（需指定 `--tab` 或 `--session`；后台关闭目标标签页且不抢焦点，拒绝关闭最后一个或运行中的标签页）
- `clone-tab [title] [--title <title>] [--cwd <path>] [--after-session <id>]`（把目标标签页的对话克隆到新标签页，默认后台创建，传 `--focus` 时切换焦点）
- `set-color <color|clear>`：设置标签页颜色，传 `clear` 清除颜色。
- `rename-tab <title>`：重命名标签页，也可用 `--title` 指定名称。
- `abort-tab`：中止目标标签页当前这轮运行。

这三个命令都不切换焦点，即使传了 `--focus`。

输出格式：
- 纯文本模式（默认）：`last-*` 与 `dump-screen` 输出超过 8192 字节时，标准输出保留末尾 4096 字节（不截断 UTF-8 字符），完整内容写入 `/tmp/mpi-ctl-<pid>-<command>-<ms>.txt`（权限 `0600`）。
- JSON 模式（`--json`）：所有 `ctl` 命令都支持。标准输出直接返回完整 JSON，不做 8KB 截断：`last-message` 带 `role` 与 `messages[]`，`last-tool` 带 `tools[]`，`wait` 带 `status`、`timeout`、`timedOut`，`dump-screen` 带 `width`、`text`，`compact` 带 `status`、`queued`、`continued`（及可选 `modelRef`），`load-extension` 带 `status`、`paths`、`queued`、`continued`，`create-tab`/`close-tab`/`clone-tab`/`set-color`/`rename-tab` 带 `workdir`（`close-tab` 另带 `closed`），`abort-tab` 只返回确认信息。命令失败时在标准输出返回 `{ ok: false, ..., error }`，退出码为 `1`。

`send-prompt` 未指定发送方标题时，以及用 `--continue` 续发普通消息时，提示词的第一行是 ``This prompt came via `mpi ctl`, not from the human user.``。以 `/` 或 `!` 开头的命令不加这行声明。

## 标签页级 Bash 环境变量

Agent 执行 `bash` 工具（内置或扩展覆写版本）时，子进程会看到 `MIXCODE_PID`、`MIXCODE_TAB_TITLE` 与 `MIXCODE_FOCUSED_TAB_TITLE`（焦点在 Home 时省略）。两个标题变量通过同步 bracket 注入，不会泄漏给用户的 `!` 命令或并发执行的其他标签页。
