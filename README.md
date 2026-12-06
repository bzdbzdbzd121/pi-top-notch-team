# pi-top-notch-team

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/bzdbzdbzd121/pi-top-notch-team/actions/workflows/ci.yml/badge.svg)](https://github.com/bzdbzdbzd121/pi-top-notch-team/actions/workflows/ci.yml)

[pi](https://pi.dev) 的多智能体团队协作扩展。让你定义由多个专业角色组成的 Agent 团队，协作完成复杂的长时间任务。

团队会话启动后，你当前的 pi 会话会变成 **Team Lead（TL）**，负责编排各个 **Member** Agent——每个 Member 都是独立的 `pi --mode rpc` 子进程，拥有自己的上下文和记忆，通过 TL 路由的实时消息通道相互通信。

## 功能特性

- **🤖 多智能体协作** — TL 澄清需求、拆解任务、拉起 Member 并监控进度
- **🧠 独立上下文** — 每个 Member 运行自己的 pi 会话，记忆持久化
- **📨 实时消息通道** — Agent 之间通过内置消息总线通信（无需外部基础设施），成员互发可一键收紧为「仅限回复 TL」
- **📋 共享上下文** — TL 维护一份 Markdown 文档，记录项目目标、术语、进展与协作规则
- **💥 崩溃通知** — 成员崩溃时通知 TL（不会自动重启）；重启默认**尝试**续接上下文（实际是否续接以启动结果为准），需要干净上下文时用 `fresh`
- **💤 闲置自动休眠** — 成员空闲超过阈值（默认 30 分钟）且没有任何在途工作时结束其进程（每成员约释放 60–220 MB），派发任务时自动拉起并续接原会话；失败会明确通知，绝不静默丢任务。`/team setting → 闲置成员释放` 可调阈值或关闭（关闭后与升级前完全一致）
- **👥 自定义团队** — 通过 `/team create` 用自然语言定义团队
- **☁️ 云同步** — 团队定义与自建私有 git 仓库双向同步（多机一致 / 云备份），冲突逐个决策、被放弃的一侧留档
- **🌈 流动的渐变边框** — 团队会话期间输入框上下边框是一条缓慢流动的主题色光带（主题色环经 OKLCH 排序去重后线性插值，48 字符一圈、约 4.8 秒）；滚动提示文字保持强调色；输入 `!` 进入 shell 模式时交回 pi 的单色提示；`TOP_NOTCH_TEAM_BORDER_ANIMATION=0` 可关闭动效（保留静态渐变）

## 设计理念

**1. 成员的上下文是有价值的**

每个团队成员都是一个独立的 `pi --mode rpc` 会话。只要团队流程还没结束，成员的上下文就不会被清空——它对任务的理解、做过的判断、踩过的坑都保留在自己的会话里。这种连续性让成员在多轮任务协作中保持行为的统一性，而不是每次派发都从零开始"重新认识世界"。配合自动压缩（上下文超阈值先压缩再派发）与会话恢复（`/team resume`），成员的记忆可以贯穿整个长任务周期。

**2. 团队和工作流程应该是可复用的**

团队定义（成员角色、提示词、模型配置）和配套的工作流程（workflow）都会落盘保存到 `~/.pi/top-notch-team/teams/<名称>.yaml`——一次定义，多次复用。同一个团队可以在不同项目、不同会话中反复启动，行为可预期，并且能随使用不断迭代打磨。

## 快速开始

```bash
# 从 GitHub 安装
pi install git:github.com/bzdbzdbzd121/pi-top-notch-team

# 或从本地克隆安装
pi install ./pi-top-notch-team

# 或不安装直接试用
pi -e ./index.ts

# 创建团队
/team create
# → TL 会通过对话引导你完成团队定义

# 使用预定义团队启动会话
/team start <team-name>

# 或使用动态模式（TL 现场设计团队）
/team dynamic
# → TL 会围绕目标对你追问（grilling）、拆解任务、
#   设计带质量加固的工作流（交叉验证、对抗辩论、评审循环），
#   给出完整计划书，经你确认后才启动任何成员

# 结束后停止
/team stop
```

## 提示词前缀缓存：固定的 `team` 工具入口（默认开启）

不需要修改模型服务端。扩展只向 Pi 注册一个固定的 `team` 工具，团队操作通过 `team({"action":"操作名","args":{...}})` 执行（操作名与参数定义随状态快照列出）。进入/退出团队会话、注册成员、改名、阶段切换都只追加状态快照消息，不改写工具定义与系统提示词——模型服务端的提示词前缀缓存因此不会在模式切换时失效。`/team` 命令的用法不变。

实测（真实 pi AgentSession，一次完整自主团队会话：进入 → 注册成员 → 改名 → 退出）：默认直连形态断 6 次前缀，固定入口形态 0 次。

局限性：依赖独立团队工具名的第三方扩展或工具白名单可能不兼容（它们只会看到 `team`）；实际缓存命中仍取决于模型服务端。需要退回直连工具名时，用 `TOP_NOTCH_TEAM_TEAM_GATEWAY=0 pi` 启动；团队操作在扩展内部仍按原名登记，行为与提示词一致。

> 旧变量 `TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE` 仍兼容：`1` 强制开启、`0` 关闭；两个变量同时存在时 `TOP_NOTCH_TEAM_TEAM_GATEWAY` 优先。

## 使用指南

### 创建团队（/team create）

```
/team create
```

进入创建模式后，直接用自然语言描述你想要的团队，例如「我需要一个三人团队：一个代码分析员、一个负责改代码的开发员、一个验证改动的测试员」。TL 会通过对话收集每个成员的名称、显示名、角色提示词（systemPrompt）和可选的模型配置，确认后保存为团队定义文件 `~/.pi/top-notch-team/teams/<名称>.yaml`。

- 创建过程中可随时补充/修改成员描述，满意后 TL 会调用工具写入磁盘
- `/team list` 查看所有已定义团队，`/team show <名称>` 查看某个团队的完整定义
- `/team done`（或 `/team cancel`）退出创建模式

团队定义示例：

```yaml
name: "refactoring"
description: "负责大型代码重构任务"
defaults:
  model: "anthropic/claude-sonnet-4"   # 可选：团队默认模型
members:
  - name: "analyzer"                    # 成员标识符（英文）
    label: "代码分析员"                  # 显示名（中文）
    systemPrompt: "你是一个代码分析专家..."
    # model: "..."                     # 可选：覆盖团队默认模型
```

### 编辑团队（/team edit）

```
/team edit <名称>
```

进入编辑模式后，用自然语言描述修改即可，例如「把 verifier 的提示词改成…」「再加一个文档员」「把默认模型换成 xxx」。支持的操作：

- **修改成员**：改 label、systemPrompt、model
- **新增成员**：直接描述新成员的角色
- **删除成员**：说明要移除哪个成员
- **修改团队级配置**：描述、默认模型、workflow

未提及的成员保持原样（合并且非覆盖）。编辑模式下编辑器上方会显示 `✏️ EDIT MODE` 标记，完成后 `/team done` 退出。

### 启动团队会话（/team start）

```
/team start <名称>
```

用预定义团队启动会话。启动后：

1. 编辑器上方出现**团队状态栏**，实时显示各成员状态与上下文占用
2. TL 获得团队认知与全部会话工具（`start_member`、`team_send_and_wait` 等，会话结束自动停用）
3. 你直接说任务就行——TL 会先写共享上下文（目标、术语、分工、协作规则），再启动成员、拆解并派发任务、监控进度、汇总结果

会话期间你可以随时：用 `/team status` 看状态、用 `alt+t` 打开成员检视浮窗（见下文）、直接发新消息补充需求。结束会话用 `/team stop`——会话目录会保留，之后可用 `/team resume` 恢复。

### 动态团队会话（/team dynamic）

```
/team dynamic
```

适合一次性的复杂任务：不需要预先定义团队，TL 在会话中现场设计。分两个阶段：

**设计阶段**（进入后自动开始）：
1. **需求对齐**——TL 逐个追问：目标、范围、验收标准、约束、非目标
2. **任务拆分**——按交付物分解，画出依赖图（并行/串行/汇合点）
3. **工作流设计**——针对高风险环节加质量加固（交叉验证、对抗辩论、开发-审核循环等）
4. **计划确认门**——TL 给出完整计划书（目标、任务 DAG、工作流、团队名册、风险），**你明确确认后**才会进入执行

**执行阶段**（确认后自动进入）：TL 注册成员、写共享上下文、启动成员并按工作流派发。之后的使用与 `/team start` 完全相同。

**团队命名**：动态会话默认显示为「未命名团队」（内部是系统兜底名）。你可以直接把想要的团队名告诉 TL，它会在设计阶段用 `set_team_name` 改名（会话目录随之一并迁移）；**一旦启动成员，名字就冻结**（成员的 `TEAM_NAME`、会话目录与共享上下文路径在启动时已固化），之后只能结束会话重开。命名是建议，不是开工条件；`/team dynamic` 本身不接受名字参数。

### Agent 自主团队会话

TL 还能自主开会：当它判断某个任务适合整队委派时（例如「帮我重构这个模块」），可直接调用 `start_team_session` 现场组建动态团队，全程自主——设计团队、派发任务、汇总结果，收尾用 `stop_team_session` 结束（会话目录同样保留，可 `/team resume` 恢复）。

与 `/team dynamic` 的区别是不做需求追问、不设计划确认门，直接开工；也因此不受团队会话的写入守卫限制，可自由读写文件。状态栏会以 🤖 标记这类会话。不想要这种行为时，在 `/team setting` 把「Agent 自主团队会话」设为「禁止」（运行中的会话不受影响）。

### 监控与成员检视浮窗

**状态栏**：会话期间常驻编辑器上方，固定单行显示团队名称、成员状态与上下文占用百分比，不显示总人数或状态人数统计。异常成员优先，其次运行中（含压缩中），再其次空闲/停止；同类成员保持原顺序。宽度不足时显示「… 另 N 人」，不换行、不轮播；长名称截短，终端缩放时自动重排。按 `alt+t` 查看完整名单与详情。

**成员检视浮窗**：按 `alt+t` 打开全屏浮窗，直观看到每个成员的实时对话：

| 按键 | 作用 |
|------|------|
| `←` / `→` | 切换成员标签页；输入框打开时改为移动光标（按一个可见字符，中文/emoji/组合字符都算一个字） |
| `Home` / `End` | 输入框打开时：光标一步跳到输入内容开头 / 末尾；输入框关闭时 `End` 仍跳到底部（`Home` 无绑定） |
| `↑` / `↓` | 滚动对话 |
| `e` | 展开/收起工具调用详情（全局开关，对所有成员生效） |
| `t` | 显示/隐藏 thinking 内容（全局开关） |
| `Enter` | 向当前成员发送输入框消息（空闲立即执行，忙则排队） |
| `Ctrl+Enter` | 以 steer 方式发送（插队，立即打断当前工作） |
| `Ctrl+A` | 中断当前成员 |
| `Ctrl+B` | 中断**全部**执行中的成员 |
| `Ctrl+O` | 手动压缩当前成员上下文 |
| `Esc` | 关闭浮窗 |

输入框中直接给成员发消息时，成员侧会看到 `[用户直接指令（非 TL）]` 前缀，能区分消息来源；以 `/` 开头的内容会原样作为 pi 命令发送。你的直接干预不会镜像到 TL 会话——TL 只通过成员回复间接感知。

输入框内支持中段编辑：左右键移动光标，`Home`/`End` 一步跳到内容开头/末尾，新字符插入到光标处，退格删除光标前一个字符；输入较长时显示窗口随光标滚动，光标符号 `▌` 始终可见（长输入不再被截断省略号顶掉）。Mac 键盘若无独立 Home/End 键，可用 `Fn+←` / `Fn+→`。

### 会话恢复（/team resume）

`/team stop` 或意外中断（断电、关终端）后，会话不会丢失：成员的会话上下文持久化在磁盘上。

```
/team resume                    # 列出当前目录可恢复的会话，选择恢复
/team resume --all              # 列出所有目录的会话（附目录标注）
/team resume <名称或sessionId前缀>  # 直接恢复指定会话
```

恢复时会以 `--continue` 重启各成员进程，上下文完整接续。注意：**中断瞬间正在进行中的任务不会自动重放**，TL 会先确认各成员状态，再重建任务编排。

### 中断行为（Esc）

会话期间按 `Esc` 只会取消 TL 的当前回合，**成员进程继续在后台运行**（不丢工作）。此时状态栏会出现提醒：`N 个成员仍在运行 — 使用 /team stop 结束会话`。你可以：发新消息让 TL 继续派发、`/team stop` 结束整个会话，或者放着不管。

### 团队设置（/team setting）

```
/team setting
```

交互式设置菜单（会话内外均可使用），两种作用域：

- **仅当前会话（临时，默认）**——不写全局 `settings.yaml`；设置随本团队会话存快照，`/team resume` 时自动还原（无法获取会话标识时回退全局）
- **全局**——写入 `~/.pi/top-notch-team/settings.yaml`，对所有新会话生效

| 设置 | 说明 |
|------|------|
| 成员默认模型 | `跟随 TL 当前模型` 或 `固定为某个已登录模型`；优先级：成员 YAML > 团队 YAML 默认 > 此处。只影响之后启动的成员 |
| 成员思考强度 | `默认` / `跟随 TL` / `指定级别`；模型不支持该级别时保持默认。只影响之后启动的成员 |
| 自动压缩 | 成员空闲且即将收到新任务时，上下文超阈值（百分比和/或绝对 token 数）先压缩再派发；可配置开关、阈值与压缩超时（默认 10 分钟） |
| 等待上限 | `team_send_and_wait` 的「全员停下」门控与批屏障共用（默认 15 分钟，`0` = 永不超时）。门控在全员停下时立即结束，预算只是兜底 |
| 闲置成员释放 | 成员空闲超过阈值（默认 **30 分钟**，可设 1–1440）且无在途工作时自动休眠；派发任务时自动唤醒并续接。开关 / 空闲阈值 / 恢复默认（保留开关状态）；关闭后不探测、不发消息，行为与升级前一致。休眠成员显示 💤（状态栏、`/team status`、`list_members`、浮窗总览） |
| 消息合并 | 成员积压消息在接收方回合结束时合并为单条派发，减少回合碎片（开关 / 条数 / 字符上限） |
| TL 亲自分析限制 | `开启` / `关闭` + 每回合允许次数（整数 ≥ 2，默认 3；**要关闭请用开关**，`0`/`1` 不接受）。开关**同时**覆盖执行阶段的派发前拦截与设计阶段的 read 频率提醒；次数**只作用于执行阶段**（设计阶段节奏固定每 4 次）。修改后**下一回合生效**，当前回合仍按旧值 |
| 成员互发消息 | `允许` / `仅限回复 TL`；拦截即时生效，成员侧工具面与提示词只影响之后启动的成员 |
| Agent 自主团队会话 | `允许` / `禁止` agent 用 `start_team_session` 自主开会；下一回合边界生效，运行中的会话不受影响 |

临时作用域改动的项会标注 `[临时]`，菜单另有一键**清除全部临时设置**（恢复全局生效）。

「TL 亲自分析限制」子菜单三项：`开关（● 当前）` / `每回合允许次数` / `恢复默认次数（3 次）`；关闭态顶层只显示「关闭」、不显示次数（避免「关闭 · 每回合 N 次」这种自相矛盾标签）。

「闲置成员释放」子菜单三项：`开关` / `空闲阈值（1–1440 分钟）` / `恢复默认（30 分钟，保留开关状态）`。阈值 `0` 与小数不接受（要关闭请用开关）。

## 云同步（团队定义多机一致 / 云备份）

把你的团队定义（`teams/*.yaml`）与一个**你自建的私有 git 仓库**双向同步：换机器不用重建，误删可从历史找回。设计原则是「**不自动合并**」——两边都改了同一个团队时，由你来判断哪一版可用。

> ⚠️ **仓库必须是私有的**。团队定义里包含每个成员的 `systemPrompt`，推到公开仓库等于把这些内容公开发布。插件**不会**替你建仓库，也不会检测仓库是否公开——请自己确认。推送历史同样会保留这些内容，删除远端文件也不等于从历史里抹掉。

> 📌 **备份强度 = 你执行 `/team sync` 的频率**。插件不自动推送、不轮询、也不在启动时提醒「本机还有改动没备份」；本机未备份的情况只在 `/team sync status` 里显示。

### 首次接入

1. **建私有仓库**：在 GitHub / GitLab / Gitee / 自建服务器上建一个**空**的私有仓库（不要勾选 README/初始化文件也行，插件能处理空仓库）。
2. **配好凭据**：
   - SSH：先在终端执行一次 `ssh -T git@<主机>` 确认主机指纹已信任、免密可用（插件禁止交互式提示，凭据不可用时会直接失败并给出修法）。
   - HTTPS：用系统凭据助手（`git config --global credential.helper`）预存 token——**不要在地址里内嵌用户名/密码**（插件一律拒绝内嵌密码的地址，因为那会把凭据写进配置文件）。
3. **配地址**：`/team setting` → 「云同步（机器级）」→ 填仓库地址（也支持 `file://` 与本地路径，用于自建/测试）。
4. **同步**：`/team sync`。首次运行会展示完整计划（上传哪些、下载哪些、删除哪些）并让你确认；确认后创建首个提交与分支并推送。
5. 其它机器同样配置地址后 `/team sync` 即可拉取；之后每台机器改完都执行一次 `/team sync`。

> ⏳ **进行中反馈**：执行 `/team sync`（含 `/team sync status`）期间，底部状态栏显示当前阶段与已用秒数；等待你确认或决策时显示等待态；结束时自动清除。

**分支**：默认自动探测（配置的分支 → 远端 `HEAD` 指向 → 唯一分支 → `main`）；远端有多个分支且无法判断时会明确报错，请在「云同步（机器级）」里显式指定分支。**不要**在多台机器上手动 `git push` 到别的分支来「绕过」插件，那会造成两边都不认识的差异。

### 冲突怎么处理

`/team sync` 检测到冲突时会逐个询问，TUI 下提供**可滚动的差异视图**（一冲突一屏，`↑↓`/`PgUp`/`PgDn` 滚动，`←→` 或数字选动作，`Enter` 确认，`Esc` 取消整个同步）。三种选择：

| 选择 | 结果 |
|---|---|
| 保留本地 | 本机版本继续作为该团队并上传；云端版本留档 |
| 采用远端 | 云端版本成为该团队；本机版本留档 |
| 两边都留 | 本机版本继续；云端版本**导入为一个新团队**（名字形如 `refactoring-remote-20261017`） |

「一边删除、一边修改」的两类冲突只有两个选项（恢复云端 / 保持删除、保留本机 / 接受删除）。被放弃的一侧会留档到 `~/.pi/top-notch-team/sync-conflicts/`（不在 `teams/` 内，不参与同步、不出现在 `/team list`），确认无用后可自行删除。RPC / 无界面模式下会给出两侧信息与可在另一个终端执行的人工命令；无交互界面时直接拒绝写操作，不会静默什么都不做。

**通用规则**：`teams/` 里不是团队 YAML 的文件（`README.md` 等）按「**云端为准**」处理——本机改动不上传，会被云端版本覆盖，但**覆盖前一定会留档**并在摘要里提示。

### 恢复演练（建议定期做一次）

```bash
# 1. 先看远端有什么（不推送、不改团队文件与工作区；读取云端并更新 .git 内对象，不写 FETCH_HEAD）
/team sync status

# 2. 故意删掉本机团队目录（或先备份到别处），再从云端恢复
rm -rf ~/.pi/top-notch-team/teams
/team sync          # → 全量下载，恢复所有团队
```

`/team sync status` 会显示远端领先/落后、本机未提交改动、未推送提交、异常 YAML、归档数量与仓库是否需处理（`index.lock`），是排查「为什么没同步」的第一入口。

### 找回历史版本（团队被删/被覆盖时）

同步提交保留了完整历史，找回命令（`<名字>` 不含 `.yaml`）：

```bash
# 看某个团队的历史
git --git-dir ~/.pi/top-notch-team/teams/.git log --oneline -- <名字>.yaml

# 看某个历史版本的内容（把 <提交> 换成上一步的短 sha）
git --git-dir ~/.pi/top-notch-team/teams/.git show <提交>:<名字>.yaml
```

> 注意：工作区就是 `teams/` 目录本身，所以历史路径**不带** `teams/` 前缀；上面的命令是 POSIX shell 写法（Windows 请在 Git Bash / WSL 中执行）。

### 平台与限制

- **Linux（git 2.53）已完成机制验证**；**Windows / macOS 未实测**——按其行为做了防御性设计（行尾交给 git 语义、大小写不敏感名字归一、Windows 保留设备名规避、路径安全化），但请以实际结果为准。
- Windows 行尾建议：`git config --global core.autocrlf input`（插件按 git 语义比较内容，不会因为行尾过滤产生假冲突；但混用不同 `autocrlf` 设置会让同一个文件反复「变更」）。
- 不支持多远端/多分支/多人协作：所有冲突模型假设「两边都是你自己改的」。
- 机器级配置存在 `~/.pi/top-notch-team/sync.yaml`，**不随 `/team resume` 恢复、不进临时设置**；换机器需要重新配置一次。
- 同步过程不需要交互式授权：插件禁止凭据提示，凭据不可用时直接失败并给出修法。

## 命令一览

| 命令 | 说明 |
|------|------|
| `/team create` | 通过自然语言对话创建团队 |
| `/team dynamic` | 动态团队模式——TL 根据需求现场设计团队 |
| `/team edit <name>` | 通过自然语言对话修改已有团队 |
| `/team start <name>` | 使用预定义 YAML 团队启动会话 |
| `/team resume [标识\|--all]` | 恢复中断或已停止的团队会话 |
| `/team stop` | 结束当前团队会话 |
| `/team list` | 列出所有团队定义 |
| `/team show <name>` | 查看团队定义详情 |
| `/team done` / `/team cancel` | 结束并退出当前创建/编辑模式 |
| `/team delete <name>` | 删除团队定义（带确认） |
| `/team clean [name]` | 清理成员重启归档（`fresh` 归档）：只删 `.member-resets`，不影响团队定义、会话历史与共享上下文；先预览、再确认；会话中也可用 |
| `/team status` | 查看会话与成员状态 |
| `/team sync` | 与云端私有仓库双向同步团队定义（冲突逐个决策，被放弃的一侧留档） |
| `/team sync status` | 查看云同步状态（不推送、不改团队文件与工作区；读取云端并更新 `.git` 内对象/远端跟踪引用，不写 `FETCH_HEAD`） |
| `/team setting` | 团队设置（临时/全局）——模型、思考强度、自动压缩、等待上限、消息合并、**TL 亲自分析限制**、成员互发、agent 自主会话 |
| `/team help` | 显示使用帮助 |

`/team start`、`/team show`、`/team delete`、`/team edit` 支持团队名 Tab 补全。

## 工作原理

```
你的 pi 会话（TL 扩展）
  ├── /team 命令（15 个子命令：含 done/cancel、resume、sync、setting）
  ├── TL tools：load-time `start_team_session`；9 个 session-scoped 工具首次会话按需注册、
  │   会话期间激活（teardown 后 registry 保留，会话外从 activeTools 移除）；agent session 激活
  │   `stop_team_session`，dynamic mode 提供 `add_dynamic_member`
  ├── 消息通道（event-handler → queue → router → response-waiter）
  └── Member 进程管理器
        ├── Member A（pi --mode rpc）
        ├── Member B（pi --mode rpc）
        └── Member C（pi --mode rpc）
```

### 流程

1. **定义团队** — 用 `/team create` 描述你想要的团队，TL 收集细节后把 YAML 定义保存到 `~/.pi/top-notch-team/teams/`；或用 `/team dynamic` 跳过预定义，让 TL 在运行时现场设计团队。

2. **启动会话** — `/team start <name>` 或 `/team dynamic` 会按需注册并激活会话工具（`start_member`、`stop_member`、`list_members`、`get_member_log`、`wait_and_get_member_status`、`team_send_and_wait`、`write_shared_context`、`set_goal`、`finish_goal`，动态模式另有 `add_dynamic_member`），并向 TL 的系统提示词注入团队认知。pi 不提供 unregister API，因此首次注册后工具会保留在 registry；会话之外仅从 active tools 移除，不可见且不可调用。

3. **TL 与你协作** — TL 澄清需求、撰写共享上下文文档，并通过 `start_member` 拉起 Member。

4. **Member 并行工作** — 每个 Member 以 `pi --mode rpc` 运行，保持自己的会话；Member 之间、Member 与 TL 之间通过 `team_send_message` 通信（成员回复 TL 的单条消息上限 600 字符：超长内容写入文件后只回路径与摘要——600 汉字约 1.8 KB，单人回复可直接看到全文，多人批量超预算时内联头尾 + 完整内容归档）。

5. **监控与收尾** — TL 通过 `list_members` 和 `get_member_log` 跟踪进度；完成后运行 `/team stop`。

## 架构

完整架构规范见 [DESIGN.md](DESIGN.md)，决策记录见 [docs/adr/](docs/adr/)。

**TL** — 用户的 pi 会话，扩展加载时注册 `/team` 命令与 load-time `start_team_session`；9 个 session-scoped tools 在会话启动时按需注册、会话结束时从 activeTools 移除（registry 保留）。

**Member** — 独立的 `pi --mode rpc` 子进程，各自保持上下文。

**消息通道** — TL 通过 RPC 事件流在 Agent 之间路由消息，无需外部基础设施。

**角色注入** — Member 启动时通过环境变量（`TEAM_ROLE`、`TEAM_NAME` 等）注入角色与配置。

### TL 工具

> 默认形态下（决策 #54，`team` 网关）下表就是 **action 名与 args 名**：`team_send_and_wait({tasks})` 实际调用为 `team({"action":"team_send_and_wait","args":{"tasks":[...]}})`。`TOP_NOTCH_TEAM_TEAM_GATEWAY=0` 时这些直接作为工具名出现。

| 工具 | 说明 |
|------|------|
| `write_shared_context(content)` | 写入团队共享上下文 `.shared-context.md`。**必须在首次 `start_member` 之前调用**（硬门控）。 |
| `start_member(name, fresh?)` | 启动 Member 的 pi RPC 进程。**重启默认尝试续接**该成员已有的会话（实际是否续接以启动结果的会话附注为准，不承诺上下文已保留）；`fresh: true` 丢弃该成员的对话上下文（旧会话文件归档到 `.member-resets`，可恢复、可用 `/team clean` 清理），**不回滚**它已改写的文件、不动共享上下文。对已运行的成员重复调用会被拒绝（不会起第二个进程） |
| `stop_member(name)` | 优雅终止 Member 进程。该成员确有会话文件时，结果会提示「会话已保留、再次启动会尝试续接（实际是否续接见启动结果）」与 `fresh` 用法 |
| `list_members()` | 查看所有成员状态 |
| `get_member_log(name, lines?, maxContentLength?)` | 通过 RPC 获取 Member 近期会话。`maxContentLength` 截断每条消息（默认 200 字符）。 |
| `wait_and_get_member_status()` | 等待全员停下后查看运行状态：idle/working/compacting/crashed/stopped。有 Member 在工作或尚未收尾则阻塞（已交回答后的阈值压缩算已停）；全员停下后立即返回。无参数。 |
| `add_dynamic_member(name, label, systemPrompt, model?)` | 在 /team dynamic 模式下注册成员（name=标识符，label=中文显示名） |
| `set_team_name(name)` | 给动态/自主团队起一个可读名字（设计阶段、启动成员前；改名会迁移会话目录并同步清单/状态栏/临时设置绑定）。模式工具，不属于上述 9 个 session-scoped tools；启动成员后名称冻结 |
| `team_send_and_wait({tasks: [{to, content}], nextSteps})` | 向一个或多个成员发送消息并等待全员停下（含回合收尾；已交回答后的阈值压缩算已停），全员真正停下后立即返回。tasks 数组支持向不同成员并发派发以并行执行；部分成员失败时返回部分结果。nextSteps 在 wait 结束后随结果返回。**目标已停止/崩溃 → 立即返回「当前未在运行，请先 start_member」**（不入队、不注册等待，不会再等到 15 分钟预算耗尽）。**同一 corrId 的多次回报都算回复**（先发确认、后发结果也算回复）；未调用回复工具时取用最后一段文本（`[name reply]`）；结果过大时（宿主会把超阈值的工具结果换成指针）内联只保留头尾、`nextSteps` 也参与裁剪，完整回复写入 `<会话目录>/replies/` 并在结果里给路径（归档失败则不裁剪、保留全文并标 `replyArchiveFailed`） |
| `set_goal(text, criteria)` | 设定带可验证完成标准的会话目标；仅在 TL 一次运行完全结算（不会再自动重试、自动压缩或处理排队续跑）且目标未完成时提醒继续，`agent_end` 不会单独触发提醒。 |
| `finish_goal()` | 标记当前目标完成，停止提醒系统。 |

上述 9 个 session-scoped tools 在 fresh pi 进程中尚未注册；首次启动团队会话时按需注册并在会话期间激活。由于 pi 不提供 unregister API，teardown 后仍保留在 registry；会话外仅从 activeTools 移除，因此不可见且不可调用。`add_dynamic_member` 不属于上述 9 个 session-scoped tools，仅在 dynamic mode bootstrap 时按需注册，预定义 `/team start` 不会注册它。`set_team_name` 与 `add_dynamic_member` 同属模式工具：仅在动态/自主会话注册并激活（`/team resume` 会重新注册），不改变上述 9 个会话工具的数量。

此外 `start_team_session(task)` 是 agent 自主开会的入口（扩展加载时即可用，不依赖团队会话）；`stop_team_session()` 仅在自主会话中可用。

## 安装

### 从 GitHub 安装

```bash
pi install git:github.com/bzdbzdbzd121/pi-top-notch-team
```

### 从本地路径安装

```bash
git clone https://github.com/bzdbzdbzd121/pi-top-notch-team.git
pi install ./pi-top-notch-team
```

### 不安装直接试用

```bash
pi -e ./index.ts
```

## 更新

### 从 GitHub 安装的

```bash
# 只更新本扩展
pi update git:github.com/bzdbzdbzd121/pi-top-notch-team

# 或更新全部扩展包
pi update --extensions
```

### 从本地路径安装的

```bash
cd pi-top-notch-team
git pull
pi install ./pi-top-notch-team   # 重新安装以生效
```

> **升级后请重启 `pi` 进程**（`/reload` 是否重新加载改动的扩展代码未经验证）。成员进程在团队会话期间由扩展派生，重启用的是新代码；「闲置成员释放」的默认值（开启 + 30 分钟）也只对重启后新开的团队会话生效。

## 开发

```bash
cd pi-top-notch-team
npm install
npm test           # 运行全部测试
npm run test:watch # Watch 模式
npm run check:goal-reminder   # 发布检查（Goal 生命周期 + 文档措辞/计数守卫）
```

### 端到端冒烟（云同步，可复跑）

```bash
node scripts/run-cloud-sync-smoke.mjs          # ① 四类流程冒烟 ② 真实 pi 加载冒烟
node scripts/run-cloud-sync-smoke.mjs --flow   # 只跑流程冒烟
node scripts/run-cloud-sync-smoke.mjs --load   # 只跑真实 pi 加载冒烟
```

真实 git + 本地裸仓库做「云端」+ 临时数据目录，**零网络**；流程本体是 `src/sync/smoke.cloud-sync.test.ts`（默认跳过，仅 `SYNC_SMOKE=1` 时运行，也可直接用 `SYNC_SMOKE=1 npx vitest run src/sync/smoke.cloud-sync.test.ts`）。记录写入 `/tmp/sync-stage5-smoke.log` 与 `/tmp/sync-stage5-pi-load.log`（含执行命令与 EXIT 码）。

完整源码地图与 DI 模式文档见 [AGENTS.md](AGENTS.md)。

## License

[MIT](LICENSE)
