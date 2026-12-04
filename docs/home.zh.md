# MixCode Home

[English Documentation](home.md)

MixCode Home 是本 fork 的起始页面，由左上角固定位置的一组双徽标（`HOME` 与 `Agents (N)`）
切换两个视图：

- **Home**：居中启动页，带启动前工作目录、模型与 thinking 配置项以及 `[ Resume ]`。无初始消息、
  `--batch` 或已恢复对话的冷启动默认落在这里。
- **Agents**：总览名册，列出所有已打开的 agent 标签页，附带所选 agent 的对话预览以及
  `+ New session` / `[ Resume ]` 按钮。

两个视图共用标签页循环里的 `home` 伪标签页，本身不拥有会话，也没有 runtime。

## 如何进入

| 当前位置 | 操作 | 结果 |
| --- | --- | --- |
| agent 标签页 | 输入框为空时按 `left` | 进入 Agents，并选中刚才所在的 agent |
| Agents | 输入框为空时按 `left`，或点击 `[ ← Home ]` / `Home › AGENTS` | 返回 Home |
| Home | 点击 `[ Agents (N) ]` | 进入 Agents（无打开的 agent 时置灰） |
| 任意位置 | `tab` / `shift+tab` | 在 `[Home, ...agent 标签页]` 中循环，可回绕；但当前 agent 处于 [zen 专注模式](zen-mode.zh.md) 时不生效 |
| Agents 或任意 agent 标签页 | 点击 `MixCode Home` / `Home › AGENTS` 标签块 | 进入 Home；若已在 Home，同一下点击会打开 [标签页跳转](tabs.zh.md#标签页跳转) |

输入框中有内容时 `left` 不会切页：这时该键属于编辑器，光标移动照常工作。

## 页面

Home 在左上角显示 ` HOME ` 与 `[ Agents (N) ]`，正中依次放置 3 行块状 `MIXCODE` Logo、标题为
`New agent` 的输入卡片、可点击的启动前配置行（工作目录、模型、thinking）和 `[ Resume ]`。卡片宽度
不足 47 列、终端偏矮或内嵌选择器展开时，大 Logo 会退化为单行 `MixCode / HOME`；视口极矮时则隐藏
标题，优先保住输入框：

```text
   HOME   [ Agents (2) ]                                             MixCode v1.8.0

                █▄ ▄█  ▀█▀  ▀▄ ▄▀  ▄▀▀▀▄  ▄▀▀▀▄  █▀▀▀▄  █▀▀▀▀
                █ █ █   █     █    █      █   █  █   █  █▀▀▀
                █   █  ▄█▄  ▄▀ ▀▄  ▀▄▄▄▀  ▀▄▄▄▀  █▄▄▄▀  █▄▄▄▄
                               MixCode / HOME

      ╭──────────────────────────────────────────────────────────── New agent ─╮
      │ Ask MixCode to build, fix, or explain...  @ files  / commands          │
      ╰────────────────────────────────────────────────────────────────────────╯
            ~/project   provider/model   High
                               [ Resume ]
```

终端尺寸至少为 70×18 且当前没有浮层或选择器遮挡时，`MIXCODE` Logo 会定期扫过斜向高光，输入卡片
外围留白区也会显示稀疏的呼吸星点。切离 Home、打开弹窗或缩小终端后动画自动暂停，也可通过
`mixcode_settings.json` 中的 `ui.homeAnimation` 或 `/settings`（`MixCode` → `Home launch animation`）开关。

Agents 在左上角同一位置显示 `[ ← Home ]` 与 ` AGENTS (N) `，下方是名册与对话预览，底部为输入框：

```text
   [ ← Home ]  AGENTS (3)                                            MixCode v1.8.0
   ~/project                                                             1 working
   ──────────────────────────────────────────────────────────────────────────────
   Agents 3                                                     + New session  [ Resume ]
   ──────────────────────────────────────────────────────────────────────────────
   › ● Worker-01                                                        ⠹ [running]
     faux-1 · 21k/200k · running 1m 05s
     ⎿ Running the test suite
     ✓ Research                                                        [done]
     grok-4.6 · 8k/500k · 3m ago
     ⎿ Found the parser bug

   ←: Home  ↑/↓: select  →: attach  Enter: send  Tab: cycle tabs  Ctrl+F: non-idle
```

每张卡片占三行加一个空行：标题与状态标签、`模型 · 上下文 · 最近时间`、以及最新的一条 assistant（其次 system、user）文本。选中的卡片带选中背景。列表会围绕选中项开窗，并在隐藏的两侧标记 `↑ older above` / `↓ newer below`。

启动恢复期间，列表从第一帧就列出整个持久化布局。运行时尚不存在的标签页保留 spinner，状态标签改报所处阶段：`session`、`resources`（阶段未知时显示通用的 `loading`）。停在扩展对话框上的标签页改报 `[input]`，不显示阶段。

启动检查发现扩展包有更新时，Home 会在 `[ Resume ]` 下方、与输入卡片左对齐的位置列出
`Package Updates Available`、说明行 `Package updates are available. Run pi update --extensions`、
`Packages:` 标签及每个包一行。高度紧张时列表末尾截断为 `… more package updates · pi update --extensions`
以保持输入框居中不偏移，极矮视口则隐藏该提示。该提示只在 Home 出现：Agents、对话记录以及 pi 本身
都不显示版本更新提示。

Home 与 Agents 都不画坞区页脚：每个 agent 各自的上下文用量、扩展状态、扩展 widget 与工作指示器
在附着到 agent 之前都会隐藏（Home 在居中输入框下方绘制自己的工作目录、模型与 thinking 配置行）；
附着到 agent 后全部恢复。

当表格可用宽度至少 114 列、可用高度至少 18 行时（约等于 120 列的终端，且高度已扣掉 masthead 与标签栏）页面分栏：左侧列表，右侧所选 agent 的对话。窄于此时对话收成列表下方的预览面板；视口极矮时所有行都留给列表。

## 键位

| 按键 | 动作 id | 行为 |
| --- | --- | --- |
| `up` / `down` | `app.home.selectPrevious` / `app.home.selectNext` | Agents：在可见列表中移动选中项 |
| `right` | `app.home.attach` | Agents：附着到所选 agent（要求输入框为空；在 Home 上不生效） |
| `enter` | `app.home.send` | Home：启动 agent 或执行白名单 `/命令`；Agents：把输入框内容发给所选 agent 并留在 Agents |
| `ctrl+f` | `app.home.toggleNonIdle` | Agents：只显示正在工作、出错、已完成或未读的 agent |
| `left` | `app.home.returnHome` | 输入框为空时：从 agent 标签页进 Agents，从 Agents 回 Home |

这些绑定在不适用时会主动放弃该按键，因此在 agent 标签页上，`up`/`down`（历史）、`left`/`right`（光标）、`ctrl+f`（光标右移）与 `enter`（提交）仍由编辑器处理，在 Home 上方向键也留在编辑器。`@` / `/` 补全弹窗打开时，上述键同样会主动放弃，让弹窗独占这些按键；`ctrl+j` 在输入框里插入换行而不是发送。

## 在 Home 上发送

两个视图的输入框都是临时的：进入 Home 或 Agents 会清空它，其中的文本也不会变成标签页草稿。

- **在 Home**：空输入框提示 `Ask MixCode to build, fix, or explain...  @ files  / commands`，边框使用启动前 thinking 等级的颜色。点击工作目录、模型或 thinking 项（或执行 `/workdir`、`/model`、`/thinking`、`app.thinking.cycle`）只修改启动前配置，不改动后台标签页；`@` 文件补全也以该启动前工作目录为准。按 `enter` 发送提示词会按这套配置创建新 agent 标签页并附着过去（如果当前只有一个未动过的启动标签页且工作目录一致，则直接复用它）。Home 只允许执行白名单内的内置斜杠命令（`/workdir`、`/model`、`/thinking`、`/scoped-models`、`/resume`、`/resume-trash`、`/new-session`、`/batch`、`/jump`、`/tab`、`/settings`、`/login`、`/logout`、`/editor`、`/console-history`、`/palette`、`/quit`）；其他斜杠命令与 `!shell` 会弹出警告 toast 并拒绝执行。
- **在 Agents**：空输入框写出这条消息将发给谁（`Send to <agent>...  @ files  / commands`，名册为空时为 `Select an agent...`），边框保持中性 thinking 颜色。`enter` 发普通文本时直接提交到所选标签页的会话，Agents 保持焦点（发给正在工作的 agent 会作为 steer 处理）；`/命令` 与 `!shell` 作用于当前绑定的会话，会先附着到所选标签页再走正常分发。发送不会清除目标标签页的未读标记，只有附着才会。

`MPI_DISPLAY_WORKDIR` 会替换 masthead 与每张卡片上的工作目录，`MPI_DISPLAY_MODEL` 与
`MPI_DISPLAY_THINKING` 替换模型与 thinking 标签，便于录制时隐藏真实路径与提供方；默认均不设置。

## 动作按钮

在 Home 上，`[ Agents (N) ]` 切换到 Agents，`[ Resume ]` 执行 `/resume`。在 Agents 上，`[ ← Home ]`
返回 Home，`+ New session` 与 `[ Resume ]` 分别执行 `/new-session` 和 `/resume`。鼠标在按下的按钮上
抬起时才触发；拖出会取消，悬停只重绘，窗口尺寸变化或弹窗出现会重置捕获状态。

## 已知差异

凡是 mixcode-pi 的 Home 依赖、而本 fork 没有的机制，本 fork 都保留自己的做法：

- 没有 zen 模式；vim 模式是每个标签页的对话区状态，Home 与 Agents 既不进入它也不传递它；
- 空输入框的提示按各自界面来写：Home 提示输入新任务，Agents 写出目标 agent，agent 标签页是
  `Describe your next change...  @ files  / commands`，Vim 模式列出它的导航键位；
- 启动时若有持久化标签页，先打开 Home 并在后台恢复布局；没有持久化标签页、初始消息或
  `--continue`/`--resume` 的冷启动同样默认落在 Home；
- 扩展的终端输入处理器优先于 Home 与 Agents 的按键；`@` 文件补全在 Home 使用启动前工作目录，在 Agents
  使用当前绑定标签页的工作目录。
