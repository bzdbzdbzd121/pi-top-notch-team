# pi-top-notch-team — Agent Guide

Multi-agent team collaboration extension for [pi](https://pi.dev). Enables users to define teams of specialized agent roles that work together on complex, long-running tasks.

## Quick Start

```bash
# Install locally
pi install ./pi-top-notch-team

# Create a team definition
/team create

# Start a team session with pre-defined team
/team start <team-name>

# Start a dynamic team session (TL designs team on the fly)
/team dynamic

# End the session
/team stop
```

## Architecture

```
User's pi session (TL extension)
  ├── 15 subcommands (/team create, dynamic, edit, done, cancel, start, stop, resume, list, show, delete, status, sync, setting, help)
  ├── TL tools：load-time `start_team_session`；9 个 session-scoped 工具首次会话按需注册、会话期间激活（teardown 后 registry 保留，会话外从 activeTools 移除）；agent session 激活 `stop_team_session`，dynamic mode 提供 `add_dynamic_member`

Batch send: team_send_and_wait now supports tasks array for concurrent dispatch to multiple members. Previously single-target to/content/nextSteps; now unified tasks:[{to, content}] + nextSteps. **Batch when tasks are independent (parallel execution); sequential when task B depends on task A's output. See TL Tools table for decision rules.**
  ├── Message channel (queue → router → responseWaiter)
  │     └── router 单点拦截 peer-messaging（决策 #41）：禁互发时成员→成员/→all
  │         消息在此被拦（TL 派发 from="tl" 豁免；覆盖工具+标签双进队路径）
  ├── Activity display layer (activity-tracker: 纯函数细粒度阶段状态，与 memberOpsStates 并行不互写；onMemberActivity 多播 → Inspector + tracker + widget)
  ├── Member run lifecycle (member-run-tracker: 纯状态「已停」信号 → quiescence-gate 等待门控；
  │    在主事件处理器之后追加第二个观察者，控制面状态机零改动)
  ├── Member Process Manager
  │     ├── Member A (pi --mode rpc, member.ts)
  │     ├── Member B (pi --mode rpc, member.ts)
  │     └── Member C (pi --mode rpc, member.ts)
  └── Team mode UI widget (live member status + context usage %, above editor)
      └── 事件驱动刷新：N1 双层渲染去重（签名过滤 + styled 行闸门）→ 合并节流 120ms+自适应退避
```

**Key files:**

| File | Role |
|------|------|
| `index.ts` (~1570 lines) | TL extension composition root: registers `/team` and `pi.on` order, wires DI/lifecycle from `src/setup/*` (gateway, member runtime, overview, session lifecycle, tool-call guard), `before_agent_start` injection, widget lifecycle, autocomplete provider, `agent_settled` interrupt status handler; prompt templates live in `src/prompts/definition-mode.ts`, history trace detection in `src/session/team-traces.ts`. |
| `member.ts` | Member extension entry point. Registers `team_send_message` tool, injects team awareness via env vars. Uses `JSON.parse` for TEAM_MEMBERS (no longer comma-delimited). |
| `package.json` | pi package manifest with `pi.extensions` pointing to `["./index.ts", "./member.ts"]`; scripts include `typecheck`, `check:goal-reminder` and `test` |
| `scripts/check-goal-reminder.mjs` | Static guard (stage 3, generalized in stage 6/7): scans `goal-tools.ts` + `goal-pure.ts` and index/prompt/doc paths for settled-boundary, first-user marker correlation, API-only cooldown, legacy wording, finish_goal-first decision structure, and closing-protocol injection across all three prompt variants |

## Source Map

```
src/
├── commands/
│   ├── team.ts       ← Dispatcher: ~150 lines, registers /team command, delegates to handlers
│   ├── save-team-definition.ts  ← Pure function: team merge & persist logic
│   ├── status.ts     ← StatusProvider type for getMemberStatuses
│   ├── handlers/     ← 12 extracted subcommand handlers (< 120 lines each)
│   │   ├── create-handler.ts
│   │   ├── dynamic-handler.ts
│   │   ├── edit-handler.ts
│   │   ├── start-handler.ts
│   │   ├── stop-handler.ts
│   │   ├── list-handler.ts
│   │   ├── show-handler.ts
│   │   ├── delete-handler.ts
│   │   ├── status-handler.ts
│   │   ├── setting-handler.ts   ← /team setting 交互式设置菜单（成员默认模型 / 思考强度 / 自动压缩 / 等待上限 / 消息合并 / **TL 亲自分析限制** / 成员互发 / 自主会话 / 云同步；临时 vs 全局作用域 + 字段级 pin）
│   │   │   （菜单测试块：`setting-handler.test.ts` 的「TL 亲自分析限制 (阶段 4)」describe——顶层三态与位置、子菜单结构与标题、全局开关两向、临时单字段 pin、次数合法/非法矩阵含 1e30 上界、恢复默认保留开关、两处 Esc）
│   │   ├── done-handler.ts
│   │   ├── clean-handler.ts  ← `/team clean [团队名]`（阶段 3）：只读扫描 → 预览 → 确认 → 逐条删除 → 汇总；无归档不弹确认；rootDir/scan/remove 可注入
│   │   └── help-handler.ts
│   ├── shared/        ← Shared schemas, tool helpers, and extracted pure functions
│   │   ├── workflow-schema.ts     ← workflowStageSchema + workflowSchema
│   │   ├── register-definition-tool.ts  ← Unified registerTeamDefinitionTool (mode: create|update)
│   │   └── ensure-tool.ts         ← ensureToolRegistered(): dedup getAllTools pattern（兼容再导出；实现叶子位于 src/tools/ensure-tool.ts）
│   ├── team.test.ts
│   ├── save-team-definition.test.ts  ← saveTeamDefinition merge logic tests
│   └── team-dynamic.test.ts  ← /team dynamic tests
├── channel/          ← Real-time message channel
│   ├── types.ts      ← TeamMessage interface
│   ├── message-queue.ts  ← Serial FIFO queue (event-driven drain, no polling)
│   ├── router.ts     ← Routes to member / tl / all / self-skip
│   ├── response-waiter.ts  ← team_send_and_wait correlation matching + response buffer
│   ├── tl-wait-gate.ts     ← S3 等待期缓冲门控（决策 #39）：team_send_and_wait 在飞时 member→TL 非回复消息入缓冲，门控打开后并入工具结果一并返回（纯状态）
│   ├── auto-compact.ts    ← Shared Auto-Compaction runtime (primitives + pending/flush)
│   ├── message-coalescer.ts ← S1 合并运行时（决策 #37）：per-receiver 桶 + 前缀上限 + flusher 钩子（纯状态，派发由 createSendToMember 注入）
│   ├── message-coalescer.test.ts ← 前缀选择/上限降级/drain/flusher 生命周期（14 例）
│   ├── member-run-tracker.ts ← 成员运行生命周期纯状态（决策 #57）：agent_start/agent_end/agent_settled、
│   │                            阈值压缩豁免（postAnswerCompaction）、isQuiescent；零 import / 零 IO / 不读时钟 /
│   │                            事件路径 O(1) 零分配；仅「已停」翻转时通知（嵌套通知补发一轮）
│   ├── member-run-tracker.test.ts ← 映射矩阵（漏收 agent_start / 回合内压缩 / overflow / manual）、
│   │                            清理、订阅翻转与提错隔离、stats 原型安全、纯模块纪律（27 例）
│   ├── quiescence-gate.ts ← 「全员停下」等待原语（决策 #57）：立即判定 + 订阅翻转 + 1s 兜底复查 +
│   │                        5s 探针；单总预算剩余消费 + immediateOnly；定时器 unref、settle 退订；
│   │                        探针三条件判定 decideProbeStopped（与 idle-release 同口径）
│   ├── quiescence-gate.test.ts ← 停判定 / 压缩豁免 / 预算诊断 / 探针四态与作废 / 定时器与订阅生命周期 /
│   │                        三条件矩阵 / immediateOnly（18 例）
│   ├── activity-tracker.ts  ← 细粒度活动状态纯函数层（阶段 1 + v2 简化）：ActivityPhase/MemberActivity、applyActivityEvent()/derivePhase()/createActivityTracker()；N5 硬性 O(1) 纪律（零 import、零字符串构建）+ v2 删 toolName/phaseSince（仅 icon+label+百分比）
│   ├── activity-tracker.test.ts ← 转换表全映射/多流优先级/陈旧判定边界/agent_end 丢弃门/N5 纪律静态锁定（44 例）
│   ├── dedup.ts             ← 阶段 6 拆分：RPC 消息去重窗口（markDedupProcessed/wasDedupProcessed）
│   ├── team-message-tag.ts  ← `<team-message>` 标签解析（parseTeamMessageTag）
│   ├── auto-reply.ts        ← 代回复文本提取/调度/取消（shouldScheduleAutoReply 等）
│   ├── prompt-dispatch.ts   ← 成员 prompt 派发、未运行拦截与失败通知（dispatchPromptToMember/TextToMember）
│   ├── compaction-cleanup.ts ← 压缩收口、拒收状态纠正与退出清理（compaction_end/process_exit/process_error 共用）
│   ├── send-to-member.ts    ← createSendToMember：派发层压缩 pending/合并桶/休眠唤醒编排
│   └── event-handler.ts    ← Member RPC event handler 门面（createMemberEventHandler；状态机/dedup/routing；N4 隔离；S1 接线）；阶段 6 拆出的辅助均保留再导出
├── process/          ← Member process lifecycle
│   ├── member-process.ts  ← pi --mode rpc spawn wrapper (write queue, size guard)
│   ├── types.ts       ← 进程句柄/状态叶子类型（MemberProcessHandle/MemberState/StopOutcome，member-process 再导出兼容）
│   ├── rpc-types.ts   ← RPC 事件/响应类型模型与 isMemberRpcEvent 守卫（阶段 4）
│   ├── duplicate-start.ts ← 重复启动判定纯逻辑（setup/member-lifecycle 与 tl-tools 共用）
│   ├── member-session.ts  ← 成员会话文件（阶段 2/3）：递归枚举（hasSessionFiles 与归档共用）、同步归档到 .member-resets、累计统计、probeResumedSession（get_state，阶段 4 消费）、RuntimeProbe + queryMemberRuntimeState（isStreaming/isCompacting/pendingMessageCount，字段缺失=无法确认）、归档扫描/删除/纯函数格式化（/team clean）
│   ├── member-session.test.ts ← 枚举一致性/归档各形态/失败注入/累计/probe 六态/运行时探测矩阵/扫描（符号链接·只读·团队过滤）/删除（空父目录·单条失败·越界）/预览与结果文案
│   ├── member-sleep.ts  ← 休眠登记（纯状态，决策 #53）：disposition 五态（running/released/releasing/waking/dead，running 优先并清理残留）、空闲计时、释放 promise（clearAll 结算为 session-ended）、单飞唤醒、失败计数（MAX_WAKE_FAILURES=2）、outbox（FIFO / to 改写 / 上限 100 溢出回调）
│   ├── member-sleep.test.ts ← disposition 矩阵/计时/释放登记/契约（已结算 promise、clearAll 结算）/单飞/outbox
│   ├── idle-release.ts  ← 空闲释放扫描器（决策 #53）：60s unref 扫描、11 条前置条件、权威探测 + 探测后复检、句柄 stop() 与退出确认、崩溃分流、事件驱动空闲计时（onMemberEvent）、epoch 中止
│   ├── idle-release.test.ts ← 判定/探测矩阵/复检/释放执行/定时器生命周期/事件驱动计时回归
│   ├── idle-release-debug.ts ← `TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG=1` 时每次释放/唤醒决策一行到 stderr（零行为影响）
│   ├── member-wake.ts   ← 唤醒服务（决策 #53）：单飞、配置重建、`--session` 续接、就绪/续接校验、20s 预算 + 迟到回收 + 收养账本、outbox 提交时同步重放、失败通知冷却与人工恢复（manual 跳过耗尽守卫）
│   ├── member-wake.test.ts ← 单飞/成功/失败/超时/会话边界/收养/耗尽人工恢复/提交顺序/多目标并发
│   ├── idle-wake-stress.test.ts ← 验收 7 压测：50 次「释放→唤醒」+ 并发「派发 + start_member」，存活句柄恒为 1
│   └── manager.ts    ← Multi-member lifecycle + operational state + auto-restart
├── tools/
│   ├── tl-tools.ts   ← 工具注册/DI 门面 + 6 TL process management tools（旧导出保留）；参数解析、启动附注、回复预算、send-and-wait/批屏障已拆至下列模块
│   ├── start-annotations.ts ← 启动/重启结果附注与会话事实格式化
│   ├── task-args.ts  ← tasks 参数解析/salvage/分类与显式目标去重（parseTasks 等）
│   ├── reply-budget.ts ← 回复字节预算裁剪与归档（RESULT_INLINE_BYTE_BUDGET/applyReplyBudget）
│   ├── send-and-wait.ts ← 等待门控/结果装配/代回复与 execute 编排（含 SendAndWaitCtx 类型）
│   ├── batch-compaction.ts ← 批对齐压缩屏障（planBatchCompaction/runBatchCompactionBarrier）
│   ├── goal-tools.ts  ← Goal system：set_goal/finish_goal + settled-boundary reminder delivery；15+ 模块级状态与定时器单一所有者
│   ├── goal-pure.ts   ← 无状态 Goal 提醒纯函数（文案/prompt/marker/messageText/失败措辞/候选匹配/宿主 Promise 探测）
│   ├── goal-tools.test.ts  ← Lifecycle, rollover, abort, cooldown, failure, and marker unit tests
│   ├── goal-tools.agent-session.test.ts  ← Real pi 0.83.0 AgentSession lifecycle/void-wrapper integration tests
│   ├── agent-session-tools.ts ← start_team_session（加载时注册，ADR-0003 例外）+ stop_team_session（会话作用域，仅自主会话激活）；阶段② L2 execute 门控：getSettings 注入 + 首步策略检查（禁用→拒绝零副作用，决策 #42）；描述契约（2026-12-08）：单成员团队在需要独立上下文时合法（独立复核）+ 长报告写文件回路径（成员回复有 600 字符上限）
│   ├── team-gateway.ts ← **默认开启的固定 `team` 入口**（决策 #54）：唯一真实注册的工具；其余团队工具在扩展内部登记为虚拟工具（Proxy），模式切换只追加状态快照消息（`TEAM_MODE_SNAPSHOT`/`team-mode-snapshot`），不改写工具定义与系统提示词；index.ts 在压缩后的可见历史中查重，缺失才补存（DESIGN.md §34.6）；工具描述（静态、模式无关）点名承载 `start_team_session`，防「子 agent 能力只剩消息快照里有」的可发现性回退（`team-gateway.test.ts` 锁两种授权态文本逐字节相同）
│   ├── team-gateway-mode.ts ← 网关开关解析（叶子模块，零依赖）：`isTeamGatewayEnabled(env)` 默认开启，`TOP_NOTCH_TEAM_TEAM_GATEWAY=0|false|off` 关闭，旧变量 `TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE` 兼容（1 开 / 0 关，新变量优先）
│   ├── team-gateway-names.ts ← 名称常量叶子：TEAM_GATEWAY / TEAM_MODE_SNAPSHOT（team-gateway.ts 再导出，session 层不再依赖实现模块）
│   ├── tool-names.ts ← 工具名常量叶子（GOAL_TOOL_NAMES/SHARED_CONTEXT_TOOL_NAME 等；session 层可安全引用）
│   ├── tool-types.ts ← 工具结果/输入 schema 契约类型
│   ├── ensure-tool.ts ← ensureToolRegistered 实现（commands/shared/ensure-tool.ts 兼容再导出）
│   ├── team-gateway.test.ts ← 网关自身的状态快照预算契约：紧凑操作表（只给参数名）/ 放得下拼完整快照并记完整哈希 / 放不下只拼紧凑状态行并记 teamModeCompactHash（决策 #55）
│   ├── result-budget.ts ← 工具结果内联预算叶子模块（决策 #55）：RESULT_INLINE_BYTE_BUDGET = 3600 + utf8Bytes；只约束工具结果（消息不受限），成员回复与网关快照共用
│   ├── team-gateway-mode.test.ts ← 开关矩阵（缺省/显式关/显式开/旧变量/优先级/大小写与空白）
│   ├── agent-session-tool-names.ts ← 工具名常量（叶子模块，防循环依赖）
│   ├── session-tool-visibility.ts ← 会话工具可见性强制（纯函数）：9 个团队会话工具首次会话按需注册、会话期间激活，teardown 后 registry 保留、会话外从 activeTools 移除；before_agent_start 回合边界强制执行；AGENT_SESSION_TOOL_NAMES 按 origin 条件激活；阶段③ L1 策略门控：startTeamSessionVisible 统一不变式（决策 #42/D3，与会话状态无关），补回/移除只经 setActiveTools
│   ├── shared-context-tool.ts ← write_shared_context 工具：唯一合法的共享上下文写入入口，成功后标记会话状态（start_member 门控依赖）
│   ├── team-name-tool.ts ← set_team_name 模式工具（动态/自主会话；薄封装，事务在 rename-team.ts）；team-name-tool-names.ts ← 工具名常量（叶子模块）
│   ├── tl-tools-reply.test.ts  ← team_send_and_wait 回复投递契约（决策 #55）：同 corrId 后续消息归入 reply 段 / 超预算裁剪 + 完整原文归档 / 归档失败不裁剪 / 多成员批量均分预算 / UTF-8 字节裁剪原语（含代理对）
│   └── tl-tools-add-dynamic.test.ts  ← add_dynamic_member tool tests
├── team/
│   ├── definition.ts ← TeamDefinition / TeamMember types
│   ├── schema.ts     ← YAML field validation
│   ├── team-name.ts  ← 命名规则（纯逻辑）：normalizeTeamName（NFC→trim→空白折 - →白名单→首尾字符→20 显示列→Windows 保留名）、isSyntheticTeamName、describeTeamNameRules、TEAM_NAME_MAX_WIDTH、UNNAMED_TEAM_DISPLAY；不做 NFKC
│   ├── team-name.test.ts ← 合法/拒绝矩阵、归一化回显、列宽边界、保留名、合成名不变量
│   └── store.ts      ← Read/write/delete team YAML files
├── session/
│   ├── state.ts      ← TeamSessionState (structuredClone deep copy), addMemberToSession(), renameTeamInSession(), SessionOrigin
│   ├── rename-team.ts ← 改名事务（阶段 4）：窗口判据（活跃∧动态∧design∧无 running 成员）→幂等→撞名→搬目录→内存改名→清单失败回滚→onRenamed 钩子→stub 条件重写；拒绝码 inactive/not-dynamic/phase-execution/member-running/invalid/taken/io/partial
│   ├── rename-team.test.ts ← 成功/幂等/拒绝矩阵零副作用/失败注入回滚/partial 重绑
│   ├── manifest.ts   ← 会话清单（syncActiveManifest 返回 boolean；目录名权威自愈的磁盘锚点）
│   ├── teardown.ts   ← 共享会话终结逻辑（/team stop 与 stop_team_session 复用）+ sessionEndedNotice 一次性置位
│   ├── teardown.test.ts ← sessionEndedNotice 置位/空转不置位测试
│   ├── shared-context.ts ← Shared context path 单一来源 + ensureSharedContextFile() 自愈创建（缺 stub 则自动生成）
│   ├── state.test.ts ← addMemberToSession tests
│   ├── tl-read-guard.ts  ← TL 亲自分析的运行时软纠偏（turn 内未派发且除 .md 读取外的非管理工具调用超阀值 → 持续拦截直到派发；`configure()` 按回合边界注入开关/次数；设计阶段软提醒 `createDesignReadGuard` 节奏固定 4 次、只随开关启停）+ 豁免名单不变式（协议依赖工具永不计数）
│   ├── tl-read-guard.test.ts ← read guard 单元测试（可配置/关闭不计数/关→开复位对称/fail-safe/豁免文案双向不变式）
│   ├── team-traces.ts ← 阶段 6 从 index 拆出的团队痕迹检测（TEAM_TRACE_TOOL_NAMES/CUSTOM_TYPES/historyHasTeamTraces）
│   ├── session-ui.ts ← SessionUI/主题窄接口与 toSessionUI 守卫（阶段 4）
│   ├── team-link.ts  ← 会话内团队指针（恢复提示阶段 2）：appendTeamSessionLink（pi.appendEntry，空 sessionId no-op、fail-open）+ findTeamSessionPointers（认 `type:"custom"`+`data(v===1)` 与 `team-session-notice`/`kind:"session-entry"` 兜底；按 sessionId 去重取最新 teamName；最近 5 条、**最新在前**；纯函数零 IO）
│   ├── team-link.test.ts ← 真实 SessionManager.appendCustomEntry 往返（持久化形状）/fail-open/读取器矩阵/上限/版本校验
│   ├── interrupted-hint.ts ← 中断团队会话提示（恢复提示阶段 3，纯函数 + DI）：decideInterrupted 判定表、resolvePointerManifest（主路径 1 次直读；改名回退 ≤32 目录且命中即停）、countLiveMemberPids、formatTimestamp（非有限→「未知」）、byRecencyDesc（导出给文案层复用）、formatHintEntryText（单条=命令；多条列 3 + 「另有 N 个」，N=候选−3 仅覆盖读取窗口）、buildFooterText、hintSignature、detectInterruptedHints（读上限 MAX_HINT_POINTERS_READ=5；无指针零读取）、maybeShowInterruptedHint（mode/reason/无活跃会话守卫 + buildContextEntries 去重 + onDetected 旁路回调）
│   ├── interrupted-hint.test.ts ← 判定表/指针解析（含 32 目录上界与跳过不占配额）/文案与禁词/去重/读上限/接线判定/性能护栏
│   ├── context.ts    ← TeamContext shared mutable state interface (incl. isDynamicSession / sessionEndedNotice / interruptedNoticePending)
│   └── state-machine.ts  ← Pure function state machine: MemberOperationalState transitions
├── prompts/
│   ├── definition-mode.ts ← 阶段 6 从 index 拆出的 create/edit 团队提示词模板（buildCreateTeamPrompt/buildEditTeamPrompt）
│   ├── dynamic-mode.ts  ← TL system prompt template for /team dynamic mode (design/execution phases)
│   ├── interrupted-notice.ts ← 中断团队会话的模型侧一次性提示（恢复提示阶段 4）：`team-session-interrupt-notice`、display:false、未加入 TEAM_TRACE_CUSTOM_TYPES；来源声明 + 事实 + 可执行命令（单条给会话号，多条 `--all`）
│   ├── interrupted-notice.test.ts ← 文案纪律（来源首行/命令/多候选按活跃时间取「最近的是」/禁词）
│   ├── agent-initiated-mode.ts ← agent 自主会话提示词（ADR-0003）：使命锚定、无 grilling/确认门/第一动作协议
│   ├── tl-first-action.ts ← 共享「第一动作协议」提示词片段，注入两种模式 TL 提示词顶部（决策 #47：一条有序链 write_shared_context → start_member → team_send_and_wait）。阶段 3 起改为 `buildFirstActionProtocolPrompt({enabled, threshold})`（参数必填）：开启态写真实上限与「除 .md 文档读取外的非管理工具」，关闭态整段不输出（不写「已关闭」），三态保留行为规则/1-2 文件例外/start_member 硬门控
│   ├── tl-first-action.test.ts ← 第一动作协议：三态 × 结构断言（唯一「第一个工具调用」/三步顺序/例外/硬门控）+ 运行时段（3 / 7 / 关闭）+ 首尾换行对称
│   ├── session-transition-notice.ts ← 会话切换提示单一来源（决策 #47）：buildTeamStateDeclaration 三变体（predefined/execution 逐字节同文、design 含确认门）+ buildSessionEntryNotice（dispatch/design 通知文案 + 锚点常量）+ decideEntryNotice（inject/stop/none 纯判定）+ MAX_TURNS 常量；DESIGN.md §34
│   ├── session-transition-notice.test.ts ← 三变体内容与互斥、历史断言范围（仅进入前 + 冲突）、合成团队名不渲染、Record 穷尽派发；通知判定表、两份文案硬要求与纪律矩阵、锚点前缀、窗口数字与常量联动
│   ├── goal-closing-protocol.ts ← 共享「强制 Goal 关闭协议」提示词片段（预定义/dynamic/agent-initiated 三模式复用防漂移）
│   ├── task-dispatch-protocol.ts ← 共享任务派发协议（决策 #43）：目标/非目标/修改范围/验收标准，三模式及 team_send_and_wait promptGuidelines 同源
│   ├── member-restart-guidance.ts ← 成员进程与重启的共享提示词块（决策 #49）：三类重启理由 + 默认尝试续接（实际以结果附注为准）+ fresh 的代价与边界；预定义与 dynamic 执行阶段逐字节注入同一常量
│   ├── member-restart-guidance.test.ts ← 内容矩阵（三类理由/默认续接/fresh 边界/旧口径已移除）+ dynamic 执行阶段注入与设计阶段不注入 + agent 自主会话不注入（D9）
│   ├── task-dispatch-protocol.test.ts ← 协议语义与 dynamic/agent 两阶段注入测试
│   ├── workflow-prompt.ts ← 预定义团队的工作流提示词构建（纯函数）：激活横幅 + 操作型执行协议，替代旧内联描述性注入
│   ├── workflow-prompt.test.ts ← 工作流提示词测试
│   ├── member-collab-rules.ts ← 成员协作规则/工具面两态（决策 #41）：buildMemberCollabRules 规则行 + 工具描述/to 描述/拒绝文案四纯函数，单一事实来源防漂移；两态共用任务边界与报告路径约束（决策 #43，golden 锁）；**MEMBER_REPLY_MAX_CHARS = 600 回复长度硬上限 + buildReplyTooLongText（决策 #55，TL 工具结果预算）**
│   ├── member-collab-rules.test.ts ← 两态矩阵 + 协作规则逐行对照 + 任务边界/扩围/停止语义 + 长度上限行（同一常量插值）
│   ├── orchestration-playbook.md  ← TL 编排方法论：需求对齐(grilling)/任务拆分/质量加固模式库/确认门，注入设计阶段提示词
│   ├── agent-initiated-mode.test.ts ← agent 自主会话提示词测试；含回归锁「旁路来源不含运行时检测/持续拦截/超过 N 次」（防止误注入第一动作协议）
│   └── dynamic-mode.test.ts  ← 动态模式提示词测试（含两阶段 × 开关两态的节奏/威慑断言）
├── setup/            ← Modular extracted setup modules
│   ├── member-lifecycle.ts  ← createAndRegisterMember, buildMemberConfig, getMemberLog
│   ├── message-channel.ts   ← createMessageChannel factory (queue+router+waiter wiring)；sendToTl 以 deliverAs:"nextTurn" 注入成员→TL 消息（S2 阶段 1，决策 #36；S3 修正：team_send_and_wait 等待期间改入 tlWaitGate 缓冲、门控打开后并入工具结果返回，决策 #39）；创建共享 coalescer 实例（S1 阶段 2，决策 #37）
│   ├── dynamic-session-bootstrap.ts ← 动态会话共享 bootstrap（/team dynamic 与 start_team_session 复用）+ ensureAddDynamicMemberTool
│   ├── tool-call-guard.ts ← 阶段 6 工具调用守卫纯函数：路径提取、.shared-context.md 重定向、两阶段白名单与 .md 写限制
│   ├── gateway-wiring.ts ← 阶段 6 网关/授权/状态快照接线与 session_compact/agent_settled/context 处理器
│   ├── overview-wiring.ts ← 阶段 6 总览采集控制器（overview store 会话状态单一持有）
│   ├── member-runtime-wiring.ts ← 阶段 6 tracker/sleep/wake/idle-release 运行时装配
│   └── session-lifecycle.ts ← 阶段 6 session_start/session_shutdown/agent_settled 生命周期处理器装配
├── shared/           ← 阶段 3 抽出的零业务依赖辅助模块
│   ├── atomic-file.ts ← 共享原子写实现（带白名单例外；team/store、sync/config、sync/apply 复用）
│   ├── env.ts        ← 环境变量归一化（normalizeEnvValue）
│   ├── errors.ts / fail-open.ts / type-guards.ts ← 错误措辞/fail-open 包装/通用类型守卫
│   ├── limits.ts     ← MAX_COMMAND_SIZE 常量叶子
│   ├── timers.ts     ← unrefTimer 等定时器辅助
│   └── utf8.ts       ← UTF-8 字节计量/裁剪辅助
├── sync/             ← 团队定义云同步（ADR-0008；阶段 1–5 已交付 + 进行中反馈，行为规范见 DESIGN.md §33）
│   ├── config.ts     ← sync.yaml 机器级配置（独立于 settings.yaml 与临时设置）：地址白名单校验、
│   │                   读取时非法值清空 + warn-once、未知键保留、原子写 0600、maskRemoteUrl 脱敏
│   ├── git-runner.ts ← 统一 git 执行器（生产代码唯一允许 spawn git 的模块）：环境硬化（LC_ALL=C／
│   │                   禁交互／清除 GIT_* 注入）、硬超时 + SIGKILL、输出上限、-z 解析、
│   │                   结构化结果（spawn 抛错不 reject）、classifyGitError 失败分类（纯函数）
│   ├── lock.ts       ← 进程级同步锁 <rootDir>/sync.lock：候选文件 + linkSync 原子创建、
│   │                   陈旧夺取后复验身份（绝不删他人活锁）、pid+token 身份校验的释放
│   ├── classify.ts   ← 三方比较真值表（纯函数，零 IO）：§7.C 全 13 行；冲突选项集按真值表顺序
│   ├── plan.ts       ← 仓库/远端预检、分支发现与对齐、fetch、计划与快照（含 TOCTOU 指纹）、
│   │                   残留清理、isSafeRepoPath 危险路径过滤、listInvalidTeamFiles
│   ├── apply.ts      ← 应用段：TOCTOU 复核、原子落盘 + 内存回滚日志、冲突决策落地（归档/导入）、
│   │                   临时索引构造提交（read-tree 云端树 → 精确增删 → write-tree → commit-tree 双父）、
│   │                   快进推送 --no-verify、留档目录 sync-conflicts（archiveFileName/uniqueArchivePath 导出）
│   ├── decide.ts     ← 冲突决策模型（形态/选项集/生效动作/被放弃侧）、导入唯一名与 YAML 改写校验、
│   │                   差异生成（系统临时目录 + git diff --no-index）、RPC/无 UI 降级文案
│   ├── detect.ts     ← 启动检测（进程级一次 latch、fire-and-forget 自捕获 + 硬超时、失败分类静默/提示一次）
│   ├── progress.ts   ← 进行中反馈（决策 #45 配套）：状态栏键 cloud-sync 的阶段/等待态纯函数文案 + 秒数
│   │                   （时间戳差值）+ 生命周期（1s unref 计时器、幂等 end()、UI 与 timer 全 fail-open）；
│   │                   唯一反馈通道，零 notify（模块内无任何聊天区输出）
│   ├── command.ts    ← /team sync 与 /team sync status 编排（三段式：先算 → 再问 → 最后改）+
│   │                   格式化为纯函数（计划摘要/结果摘要/状态/失败/冲突概览）+ 进度挂点接线
│   ├── progress.test.ts ← 进行中反馈单测：阶段/等待态文案矩阵、秒数格式化、生命周期（幂等 end/定时器
│   │                   纪律/unref）、fail-open、零 notify 静态断言
│   ├── classify.test.ts ← 真值表 13 行全覆盖（含 add/add、delete/modify 两向）+ 行号防漏守卫 + 首次接入退化
│   ├── config.test.ts ← 地址校验矩阵 / 往返 / 损坏 fail-open / 未知键保留 / 读取与写入校验 / 脱敏（含路径 @）/ 原子写与 0600
│   ├── git-runner.test.ts ← 环境硬化 / 超时 kill / maxBuffer / 同步 spawn 异常不 reject / 真实 git 集成 / 失败分类表（含 spawn 码分流）
│   ├── lock.test.ts  ← 获取/释放/陈旧夺取/空锁保守持有/link 原子性插桩（并发窗口回归）/token 身份
│   ├── plan.test.ts / apply.test.ts ← 计划与快照纯函数/危险路径过滤；应用段（提交树构造、回滚、归档命名）
│   ├── decide.test.ts / detect.test.ts ← 冲突形态与选项集、导入唯一名与改写校验；启动检测判定层与降级
│   ├── command.test.ts / command.integration.test.ts ← 编排文案单测；真实 git 集成（裸仓库做云端，零网络；含进行中反馈阶段 2/3 用例）
│   └── smoke.cloud-sync.test.ts ← 端到端冒烟（默认 describe.skipIf，SYNC_SMOKE=1 运行；
│                                 scripts/run-cloud-sync-smoke.mjs）
├── settings/         ← Global settings (/team setting)
│   ├── settings.ts        ← TeamSettings 类型再导出 + <rootDir>/settings.yaml read/write
│   ├── types.ts           ← TeamSettings 及子设置类型叶子（settings.ts 再导出）
│   ├── validate-fields.ts ← 字段级设置校验共享纯函数（全局回默认/快照丢弃策略由调用方保留）
│   ├── message-coalescing-defaults.ts ← 消息合并默认值常量叶子
│   ├── idle-release-constants.ts ← 闲置释放常量叶子
│   ├── session-settings.ts ← 临时设置数据层（决策 #40）：进程内 overlay + 深合并入口 loadEffectiveSettings + 快照原语（save/load/getPath/clearBinding）+ 生命周期（reconcile/clearSessionSettingsMemory/activeSessionDir/binding）+ isSnapshotRestored 恢复标记
│   ├── session-settings.test.ts ← 临时设置数据层测试（merge 深字段级/clone 隔离/生命周期原语/快照/审查回归；决策 #48 的 tlSelfWorkGuard 快照登记 + 字段级 merge 用例在此）
│   ├── resolve-model.ts   ← Pure function: member model precedence resolution
│   ├── resolve-thinking.ts ← 纯函数：成员思考强度解析（对象两态 {mode:follow|fixed, level?}；支持集复刻 pi-ai getSupportedThinkingLevels + 旧字符串迁移解析 parseMemberThinkingSetting + resolveMemberThinking(requested, tlLevel, supportedLevels) 支持→传 --thinking / 不支持或未知→fail-open 不传）
│   ├── resolve-auto-compact.ts ← Pure functions: auto-compaction resolution + threshold check + menu label
│   ├── resolve-message-coalescing.ts ← 纯函数：消息合并设置解析（enabled + 上限回退默认）与菜单标签
│   ├── resolve-wait-timeout.ts ← Pure functions: 顶层通用等待预算 waitTimeoutMinutes（wait 工具 all-idle deadline + 批屏障共享，独立于自动压缩）
│   ├── resolve-idle-release.ts ← 闲置成员释放解析（决策 #53）：IDLE_RELEASE_AVAILABLE 阶段闸门、默认 enabled=true / idleMinutes=30、区间 [1,1440]、异常→关闭、菜单文案；resolve-idle-release.test.ts 覆盖闸门/默认/边界/异常矩阵
│   ├── resolve-peer-messaging.ts ← 纯函数：成员互发策略解析（决策 #41：===false→tl-only，fail-open 异常→allowed）+ PeerMessagingMode 共享词汇 + 菜单标签；DEFAULT 显式 true
│   ├── resolve-peer-messaging.test.ts ← resolver fail-open 矩阵（undefined/true/false/异常/null settings）+ 菜单标签用例
│   ├── resolve-agent-session.ts ← 纯函数：agent 自主会话开关解析（决策 #42：===false→禁止，fail-open 异常→允许；不对称论证入注释）+ 菜单标签；DEFAULT 显式 true；late-evaluation 纪律（消费点 per-call 求值）
│   ├── resolve-agent-session.test.ts ← resolver fail-open 矩阵（undefined/true/false/异常/null settings）+ describe 两态用例
│   ├── resolve-tl-self-work-guard.ts ← 纯函数：TL 亲自分析限制解析（决策 #48：===false→关闭，阈值 [2, Number.MAX_SAFE_INTEGER]；**异常方向为保持约束**（回默认 开启+3），与 allowPeerMessaging/allowAgentInitiatedSessions 的 fail-open 相反）+ 菜单标签（关闭态不输出次数）；常量改为从 constants 文件 re-export
│   ├── resolve-tl-self-work-guard.test.ts ← resolver 矩阵（缺省/空对象/关闭/自定义/越界/异常 getter/null settings）+ describe 两态
│   └── tl-self-work-guard-constants.ts ← 零依赖常量：DEFAULT_TL_SELF_WORK_GUARD_THRESHOLD=3 / MIN_TL_SELF_WORK_GUARD_THRESHOLD=2 / DESIGN_READ_GUARD_THRESHOLD=4（守卫与提示词共同插值，防硬编码漂移）
├── ui/               ← TUI components for team mode
│   ├── team-status-widget.ts  ← 单行自适应 widget（无外框/总人数，异常→运行中→空闲/停止稳定排序，溢出「… 另 N 人」，render(width) 缩放重排）：live member status + context %；阶段 2 实时化 + v2 简化：细粒度阶段渲染（💭×2/🔧×2/✏/✅——working 与 thinking 同 💭 靠颜色区分（默认 vs accent），无耗时无工具名）+ N1 双层渲染去重（调度侧签名 logical|phase + 渲染侧 styled 行比较闸门）+ N2 轮询完成保留 refresh + N3 轮询并行化 + 合并节流（120ms + nextStreamFlushDelay 自适应退避，上限 1s）
│   ├── team-status-widget.test.ts ← widget 单测：单行/来源徽标/overlay 优先级/N1 双闸门（颜色盲区 B1）/S1 进程死亡强制调度/定时器清理
│   ├── team-status-widget.layout.test.ts ← 真实终端列宽测试：稳定优先排序/精确溢出计数/resize 重排/隐藏成员崩溃提升/长名称/CJK+emoji+ANSI/零宽与窄屏
│   ├── team-status-widget.integration.test.ts ← 集成测试：mock 成员 RPC 事件注入断言 setWidget 内容；N2 轮询闭环/N3 并行化/N6 风暴护栏 + P3 + 单帧成本实测留档
│   ├── edit-mode-widget.ts   ← Bordered widget: ✏ EDIT MODE — <team name>
│   ├── create-mode-widget.ts ← Bordered widget: 🆕 CREATE MODE
│   ├── scroll-select.ts      ← Scrollable + filterable select dialog (ctx.ui.custom, maxVisible window + fuzzy search)
│   ├── sync-diff-view.ts     ← 冲突差异视图（阶段 4）：纯状态（行规范化/增删统计/包装/滚动/选项/文案）
│   │                           + 组件（render(width) 重排、↑↓/PgUp/Dn、←→/数字选动作、Enter/Esc）
│   │                           + showSyncDiffView（ctx.ui.custom overlay，一冲突一屏）
│   ├── interrupted-hint-entry.ts ← 中断团队会话提示的条目渲染器（阶段 3）：warning 色多行文本；数据不合规返回 undefined；**必须在扩展工厂加载期注册**（session_start 里注册会错过启动历史回放）
│   ├── interrupted-hint-entry.test.ts ← 渲染器（形状/窄屏/非法数据/存活告警）
│   ├── member-inspector.ts   ← Member Inspector overlay (alt+t): 默认总览、成员会话、输入框、两行提示（不再汇总成员状态）；stats 立即查询 + 5s 轮询，最多四路并发
│   ├── member-inspector-state.ts  ← Inspector 状态类 MemberInspectorState + 公共类型/输入行构建；阶段 6 拆出的算法从此再导出兼容
│   ├── text-wrap.ts / live-message.ts / session-chain.ts / body-builder.ts ← 阶段 6 从 member-inspector-state 拆出的纯算法：grapheme 换行/增量缓存、流式消息拼接、会话主链过滤、正文行构建
│   ├── stream-flush.ts / widget-types.ts ← 流式刷新退避参数叶子与 widget 轻量类型
│   ├── member-overview-store.ts / .test.ts ← 会话级语义记录 + 时间轴证据（P1）：每成员64条环形缓冲、`at`/`endedAt`（点事件 `endedAt===at`）、全局单调钳制、`getTimelineInfo`（knownFrom/truncated/回合上限16/openTurnStart）、`getLastActivityAt`、死亡后迟到 agent_start 不复活、关闭浮窗仍采集、有界关联索引
│   ├── member-overview-state.ts / .test.ts ← 总览表头窗口 + 时间轴复用的辅助（marker/名称列/上下文栏/名称清洗）；旧图标轨迹已删除
│   ├── member-overview-timeline.ts / .test.ts ← 总览时间轴纯函数（决策 #52）：档位 {1,2,3,5}s + 180s 目标窗口、锚点/空闲冻结（frozenAt）、cell↔时刻、单遍落格 + §3.4 优先级（候选排序 + 先到先占 + 占满即停）、字形（█/▓/▒/!/-/·/▁/░/空格）、同色合并 + 行尾 `\x1b[39m`、刻度行（右端「现在」/冻结时刻，10 列一份标签）、`?` 图例（9 类，右侧先删）、D 级色块兜底（无轴、无 `(N)`、零 emoji）、`timelineCapacity`/`timelineStepFor`/`timelineSignature`/`buildFrozenNotice`、未来戳不画（回拨守卫）
│   ├── member-overview-badge.ts / .test.ts ← 12 状态 × 2 档词表（3 字/6 列、2 字/4 列，单一事实来源）、左对齐补齐、档位判定（lane 20/14）、状态词判定（休眠优先 → 控制面优先 → 阶段 → 等待中/工作中）、状态词 → 颜色类（休眠复用 idle 中性色）
│   ├── member-overview-palette.ts / .test.ts ← 语义 → ANSI 三层回退（主题 token → 固定 RGB 真彩/256 → 基础 16 色 → 无色）：`OpClass` 13 类（含 `failed`/`idle`）、`mode:"none"` 不发色、逐语义 fail-open
│   ├── member-inspector.overview.test.ts ← 总览集成：默认时间轴/轴在首正文行/容量12、推进计数与冻结文案、`?` 图例（含 kitty `47;2:1u` 与 release 负例）、回拨不爆发、斜纹水位、零 emoji、页面导航、stats 并发与陈旧值、风暴、小高度、关闭清理回归
│   ├── pi-key-decode.ts      ← decodePrintableKey 本地实现（decodeKittyPrintable 主入口导入 + modifyOtherKeys 回退按上游 keys.js 复刻；不能深导入 pi-tui/dist/keys.js——loader jiti alias 前缀替换会拼坏子路径，见 DESIGN.md §17）+ `decodeCommandChar`（命令键：接受 kitty `:<event>` 后缀、拒绝 release、Shift+基础符号 `/`→`?` 归一，两协议同一假设）
│   ├── pi-key-decode.test.ts ← 本地解码器单元测试（kitty CSI-u / modifyOtherKeys / legacy 三协议 + 修饰拒绝 + Caps Lock 掩码）
│   ├── team-mode-editor.ts   ← 团队会话输入框边框着色（决策 #51）：render() 后处理上下两条横线；逐列上色（破折号取渐变、其余字符取 accent）→ 同色合并 → 行尾 `\x1b[39m`；上边框恒着色、下边框用「仅边框字符且含 ≥1 个 `─`」向上扫（自动补全行在边框之后）；bash 模式（`isBashModeText`，等价 `text.trimStart().startsWith("!")`）直接交回 pi 的单色提示；着色段 fail-open（先算后写，抛错保留基类渲染）；`setTeamMode` 同步心跳（`active && 未禁用`）；构造时 `animator.attachTui(tui)`
│   ├── team-mode-editor.test.ts ← 真实 `visibleWidth` 宽度矩阵 / 真实 pi-tui 0.83 滚动提示形状（保真性用例对撞真实 `Editor` 输出）/ 48 字符空间周期（列 0 = 列 48、列 24 不同）/ 宽度无关（宽 40 与 200 的前两周期逐字节相同）/ 相邻无宽色块（真彩 run 全为 1；256 色允许量化合并但限上界）/ 每列字节格式上界 / 自动补全保持 / bash 边界 / 非团队态逐字节相同 / fail-open / 心跳与看门狗接线 / 环境变量关闭
│   ├── border-gradient.ts    ← 渐变颜色数学（纯函数、零 IO）：`parseAnsiFg`（`38;2` / `38;5`，xterm 16..255）、`rgbToAnsi256`（逐行复刻 pi-tui `colors.js`：6×6×6 立方 + 24 级灰阶 + 加权距离 + 仅极差 <10 才用灰阶）、`ansiAtCyclePosition`（锚点环线性插值：色相单调不回折、越界/负相位绕环、非有限值取起点）、`rgbToOklch` / `oklchToRgb`（Ottosson 矩阵，与 pi-tui `oklab.js` 同源；越界只降彩度、保 L 与色相）、`prepareAnchors`（按 OKLCH 色相排序 + OKLab ΔE < `MIN_ANCHOR_DELTA_E = 0.02` 去重并保留高彩度者 + 接缝同规则 + 少于 `MIN_RING_ANCHORS = 3` 时回退到 6 枚等间距色相环）、`createBorderPainter` / `paintBorderLine`（**每字符一色**：列 `c` 的循环位置 = `(c / CYCLE_CHARS + phase) % 1`，`CYCLE_CHARS = 48` 固定空间周期、与终端宽度无关；OKLCH 线性插值、色相单调不回折；按列号余数缓存颜色（两行共用 ⇒ 每帧 48 次取色）、gamut 越界 4 步二分；同色相邻合并 + 行尾复位）
│   ├── border-gradient.test.ts ← 锚点还原（≤2/通道）/ **手算 OKLCH 字面量锁排序**（6 枚色相；ΔE 0.031 的 `success` 保留）/ **ΔE 去重**（暗红+亮红都活；同色保留高彩度；跨 0°/360° **接缝**去重）/ **退化回退**（<3 枚 ⇒ 6 枚等间距环，含空输入）/ 线性插值（非 smoothstep，t = 0.125 期望色相）/ 色相单调不回折（两圈 ≈720°）/ 单列 ΔE 上界（≤0.06）/ 空间周期 48 与相位绕环 / 宽度无关 / 真彩每列一色、256 色合并上界 / 每列字节格式上界 / gamut clamp 保 L 与色相 / 真彩与 256 互斥 / 量化几何锁（16..255 全索引往返、立方体↔灰阶交接区间、tie 取低档）
│   ├── border-animator.ts    ← 边框心跳（决策 #51）：进程级单例 `sharedBorderAnimator` + 看门狗；`createBorderAnimator({ now, setInterval, clearInterval, frameMs=100, staleMs=1000 })` 提供 `attachTui` / `setActive`（幂等）/ `noteRendered` / `dispose` / `now` / `active`；每 tick 至多 1 次 `requestRender`（异常 fail-open）；`> staleMs` 未渲染只跳过请求不销毁定时器；定时器 `unref`；常量 `CHARS_PER_SECOND=10`（取自 pi 1.5.x `provider-brand.js`）/ `CYCLE_MS = CYCLE_CHARS / CHARS_PER_SECOND × 1000 = 4800`（4.8 s/圈）/ `FRAME_MS=100`（10 fps，每帧 1 字符）/ `STALE_MS=1000` / `BORDER_ANIMATION_ENV`
│   └── border-animator.test.ts ← 环境变量矩阵 / 恰 1 个定时器与幂等 / 每 tick 恰 1 次 requestRender / unref / 看门狗暂停恢复与窗口边界 / 抛错 fail-open / 单例与 attachTui 目标切换 / dispose 归零
├── config.ts         ← getRootDir() via env var or ~/.pi/top-notch-team
├── config.test.ts    ← getRootDir() env var tests
├── static-scan.test.ts ← 阶段 5 防退化守卫（R4）：静态扫描全仓 loadSettings( 调用点，除白名单（src/settings/settings.ts / src/settings/session-settings.ts / src/commands/handlers/setting-handler.ts）外必须经合并层；负例 fixture 锁定「人为新增绕过 → 测试红」。决策 #47 起另扫绝对化历史断言：范围 index.ts（退场横幅）+ src/prompts/*.ts，三种模式（进入前断言 / 前置量词 / 后置量词），排除 *.test.ts，零文件级豁免
├── index-session-entry.agent-session.test.ts ← 会话切换请求级断言（决策 #47）：真实 pi AgentSession 夹具——通知在出站请求中位于用户消息之后、系统提示含团队块、持久化为 custom_message、/team start 零模型请求
├── index-guard-fallback.test.ts ← 决策 #48 回归：`vi.mock` 注入设置读取抛错 → agent_start 不抛（无 Extension failed）且回落「开启 + 默认次数」；再下一回合恢复文件配置（回落非粘性）
├── index-editor-wiring.test.ts ← 边框心跳接线（决策 #51，`TeamModeEditor` 整模块替身）：`/team start` 后的编辑器被 `setTeamMode(true)`；`/team stop` 先 `setTeamMode(false)` 再 `setEditorComponent(undefined)`（顺序断言）；`session_shutdown`（含 `/reload`）停表；普通 `session_start` 不动编辑器
├── index-resume-hint.test.ts ← 中断团队会话提示的接线（决策 #56）：startup/resume 提示、new/fork/reload/-p/已开会/stopped/所有权不匹配零提示、无指针时 `readManifestFile`+`listSessionManifests` 均 0 次调用、同签名只写一条/压缩挤掉后补写、抛错不影响启动、五处清底栏（会话开始/结束/shutdown/无候选残留/首回合消费）、呈现抛错仍置位且清除抛错下回合重试、性能护栏
├── index-resume-hint.agent-session.test.ts ← 请求级（真实 AgentSession）：恢复中断会话 0 次模型请求、提示条目不进出站 messages；阶段 4 首回合一 次注入、次回合不新增；真实 runner 下用户回合后底栏被摘除（含与一次性通知同回合共存）
├── index-interrupted-notice.test.ts ← 模型侧一次性提示接线（决策 #56）：注入一次/次回合不注入、先 /team resume 不注入且清标记、与退场横幅互斥（两标记并存只注退场横幅）、无痕迹不注入、三处清点、痕迹集合未扩项
├── static-scan-child-process.test.ts ← 阶段 5 静态守卫：child_process 白名单（sync/git-runner.ts、process/member-process.ts、setup/member-lifecycle.ts、tools/tl-tools.ts），同步模块绕过统一 git 执行器 → 测试红；含 `src/sync/` 目录专项检查
├── static-scan-boundary.test.ts ← 阶段 7 架构守卫：AST 依赖图运行时环=0/全图 SCC=0、禁止边清单（含 teardown→goal-tools resetGoal 精确例外）、叶子模块无 fs/child_process（白名单除外）+ 负例夹具
├── type-debt.test.ts ← 阶段 7 类型债棘轮：生产 any 仅 TypeBox 3 处白名单（AST AnyKeyword）、as unknown as/catch any/@ts 指令=0；负例夹具证明新增即红
└── test/fixtures/    ← Test YAML files + mock-extension-api.ts
```

## Key Design Decisions

1. **Members as independent `pi --mode rpc` processes** — each Member has its own session context. TL communicates via stdin/stdout JSONL. See ADR-0001.

2. **TL as central message router** — Member messages detected via `tool_execution_end` RPC events, enqueued in serial FIFO queue, routed via `router.ts`. See ADR-0002.

3. **Environment variables for Member awareness** — `TEAM_ROLE`, `TEAM_NAME`, `TEAM_MEMBERS`, `TEAM_MEMBER_DESCRIPTION` are set on spawn. No YAML file reading in member.ts. `TEAM_MEMBERS` uses `JSON.stringify`/`JSON.parse` (not comma-delimited) for member names that may contain special characters.

4. **Two separate extensions** — `index.ts` (TL) and `member.ts` (Member) are both declared in `pi.extensions`. Mode detection: `index.ts` returns early if `TEAM_ROLE` is set (to avoid tool name conflicts with `member.ts`); `member.ts` checks `process.env.TEAM_ROLE`.

5. **Dependency Injection for testability** — five DI interfaces (`TlToolsDeps`, `MemberLifecycleDeps`, `MessageChannelDeps`, `EventHandlerDeps`, `SendToMemberDeps`) explicitly document each module's dependencies, enabling isolated testing with mocked dependencies. See the Dependency Injection Pattern section below.

6. **Pure function state machine** — `src/session/state-machine.ts` implements `transitionState(current, event)` as a pure function with no side effects. Member operational states (`idle`/`working`/`compacting`/`crashed`/`stopped`) are derived deterministically from events (`task_started`/`task_completed`/`compaction_started`/`compaction_completed`/`process_exit`/`started`/`stopped`).

7. **Modular extraction** — `index.ts` is ~1570 lines and remains the TL composition root (registers `pi.on` order and wires extracted modules); extracted pieces include:
   - `setup/member-lifecycle.ts` — member creation, config building, log querying
   - `setup/message-channel.ts` — message channel wiring (queue+router+waiter)
   - `setup/{tool-call-guard,gateway-wiring,overview-wiring,member-runtime-wiring,session-lifecycle}.ts` — guards and lifecycle/runtime wiring (stage 6)
   - `prompts/definition-mode.ts` / `session/team-traces.ts` — create/edit prompt templates and history traces (stage 6)
   - `channel/event-handler.ts` + `channel/{dedup,team-message-tag,auto-reply,prompt-dispatch,compaction-cleanup,send-to-member}.ts` — member RPC event processing with dedup (facade re-exports preserved)
   - `channel/response-waiter.ts` — correlation matching with response buffering
   - `session/state-machine.ts` — pure state transitions

8. **Dynamic team mode (`/team dynamic`)** — A free-form mode where the TL designs the team at runtime. No YAML is written to disk. The TL enters a session with 0 members, discusses requirements with the user, uses `add_dynamic_member` to register member roles, then starts and dispatches them via the standard tool chain. The session guard blocks code file writes from the moment `/team dynamic` is entered. Session data lives under `sessions/<team-name>/<sessionId>/`; the team starts with the fallback name `_dynamic_<ts>` (that is the *unnamed* state, not the only naming form) and the TL may name it during the design phase via `set_team_name` — the name freezes once the first `start_member` succeeds (decision #50). Session data is retained after stop so it can be resumed; `/team delete` only takes YAML team definitions as its entry point and does not clean dynamic session directories.

9. **Session isolation via sessionId** — Each team session generates a unique `sessionId` in `TeamSessionState`. `buildMemberConfig` uses this ID to nest session data under `sessions/<team-name>/<sessionId>/` instead of the flat `sessions/<team-name>/`. This prevents conflicts when the same pre-defined team is used across multiple sessions. `/team stop` and `session_shutdown` preserve the session directory and mark its manifest stopped/interrupted for `/team resume`. Dynamic mode sessions get the same isolation and resume semantics; their team name is the system fallback `_dynamic_<ts>` until the TL names the team during the design phase (`set_team_name`, decision #50), and `/team resume` treats the directory name as authoritative (a lost rename-manifest write self-heals).

10. **Goal system for TL autonomy** — `src/tools/goal-tools.ts` registers `set_goal` and `finish_goal` tools plus lifecycle handlers. A low-level `agent_end` only records the current run's candidate; `agent_settled` is the sole reminder delivery boundary, and its one-shot `setTimeout(0)` is only a listener re-entry barrier. Run state carries a stable `runId`, signal set, session ID/epoch, goal generation, abort state, settled state, first-user-prompt association, candidate, and one-shot suppression for a confirmed reminder continuation. A team session activated **mid-run** by `start_team_session` (the origin run's identity snapshot predates the session) records `sessionActivatedMidRun`/`activatedSessionId`/`activatedSessionEpoch` in `currentSessionIdentity()`, so the run that created the session can still produce a candidate at `agent_end`; switches between already-active sessions never set this (rollover protection preserved). Retry, compaction, and queued continuations reuse the outer run until settlement. The dispatch timer revalidates session/goal identity, completion, abort state, settled state, and `ctx.isIdle()`; busy contexts retain the candidate and never receive a queued reminder.
   - **Cooldown** is anchored exactly once immediately before `pi.sendUserMessage`; matching ACKs never refresh `lastReminder.at`.
   - **Fire-and-forget correlation** uses the complete hidden HTML marker in `before_agent_start`; `agent_start` without a prompt is never an ACK. A void/no-ACK watchdog only reports uncertainty and never retries; observable sync/Promise failures restore the candidate.
   - **Rollover isolation** captures live markers across session or goal-generation changes. The exact marker map is keyed by marker ID, capped at 64 unresolved entries, and stores only numeric identity metadata. A captured marker is stale only after its own `before_agent_start` is observed; `message_start` then examines only the first `role === "user"` prompt. Assistant/tool-result text, later user messages, consumed historical IDs, and unrelated markers cannot suppress or abort a fresh run.
   - A confirmed reminder continuation is suppressed once so it cannot generate a second candidate. `finish_goal`, reset/teardown, abort, and session changes invalidate candidates; `session_shutdown` clears timers, submissions, and rollover quarantine. The marker protocol is confirmation/de-duplication protection, not an independent retry watchdog.
   - **提醒正文决策结构与强制关闭协议**：`buildReminderText` 不再断言实际工作「尚未完成」——仅说明「Goal 仍处于激活状态（尚未调用 `finish_goal`）」，并要求以完成条件逐条核对后「执行下列唯一匹配的分支」。决策分支：① 全部完成条件已满足 → 调用 `finish_goal`、不要再派发；② 不可解决阻塞 → 调用 `finish_goal` 并告知用户；③ 需用户提供关键信息或做决策才能继续 → 提出一个具体问题并等待、不要调用 `finish_goal`；④ 仅当确有未满足条件且可继续时才 `team_send_and_wait` 派发下一轮。三模式 TL 提示词（预定义 index / dynamic design+execution / agent-initiated）统一注入共享的 `GOAL_CLOSING_PROTOCOL_PROMPT`（`src/prompts/goal-closing-protocol.ts`，单一事实来源防漂移，调用处直接注入不重复前缀）；**收尾顺序统一为「汇总并验证（不结束回合）→ 立即 finish_goal → 向用户最终汇报」**（finish_goal 置于最终汇报之前，防弱模型汇报后直接结束回合）；dynamic 工具列表补齐 `set_goal`/`finish_goal`。`finish_goal` 的 promptSnippet 与 promptGuidelines 区分于 `set_goal`（Finish 语义 + 仅当条件未满足且仍可推进时不得调用 + 仅口头宣称不算关闭）。生命周期通知措辞统一为「Goal 仍处于激活状态（尚未关闭）」，避免「未完成」认知偏置。
   **会话工具注册与可见性（turn-boundary enforcement）**：全部 9 个团队会话工具（`start_member`/`stop_member`/`list_members`/`get_member_log`/`team_send_and_wait`/`wait_and_get_member_status`/`write_shared_context`/`set_goal`/`finish_goal`）**只在团队会话（`/team start` 或 `/team dynamic`）期间注册**——扩展加载时不注册任何团队工具（见决策 #21）。由于 pi 没有 unregisterTool API，首次会话后工具会永久留在注册表中——活跃工具集是唯一可见性闸门，因此 `src/session/session-tool-visibility.ts` 的 `enforceSessionToolVisibility()`（纯函数 + DI，`SESSION_TOOL_NAMES` 与 `teamCtx.tlToolNames` 同源）在每个 `before_agent_start` 回合边界强制该不变式：会话活跃 → 确保注册（幂等）+ 激活；会话不活跃 → 从活跃集移除（绝不注册）。防止扩展重载/其他扩展 setActiveTools/plan-mode 切换等产生陈旧活跃列表导致工具泄漏到会话外。

11. **Defensive parsing for `tasks` parameter** — `src/tools/tl-tools.ts` includes a `parseTasks()` function that handles four formats for the `tasks` parameter:
    - Raw array (correct): `tasks: [{to: "a", content: "..."}]` (invalid entries missing string `to`/`content` are dropped with a warning)
    - String-encoded array (LLM double-encoding): auto-`JSON.parse` recovery
    - Single object (another LLM hallucination): auto-wraps as single-element array
    - **Broken string salvage**: when strict `JSON.parse` fails (truncated LLM output, raw newlines/control chars inside `content`), a brace-matching scanner extracts complete `{...}` objects, parses each (with a regex field-extraction fallback that tolerates raw control chars), dispatches the recovered tasks, and drops the incomplete tail. The result is prefixed with a recovery note ("已尽力恢复 N 个任务，丢弃 M 个不完整条目") so the TL knows to verify. The hard-failure error message includes the `JSON.parse` failure reason to aid debugging.
    This prevents `"tasks: must be array"` validation failures caused by LLMs incorrectly double-encoding JSON-in-JSON, and salvages as much work as possible when the double-encoded string is itself malformed.

12. **Two-phase dynamic mode** — `/team dynamic` is split into a **design phase** and an **execution phase**:
   - **Design phase** (entered on `/team dynamic`): TL is blocked from using `bash`/`code_search`/`fetch_content`/`edit` entirely. `read` is allowed but **soft-limited** (every 4th non-`.md` read is intercepted once with a "do you really need to read?" reminder — retrying the read passes it, single-shot not sticky; `.md` reads never count), `write` is restricted to `.md` files only. This forces TL to focus on discussing requirements and designing the team rather than exploring or modifying code. The only tools available are `add_dynamic_member`, team management tools, `read` (soft-limited), and `.md` writes.
   - **Execution phase** (entered when the first `start_member` succeeds): TL regains access to all tools for monitoring and coordination. The standard team session guard still blocks code file writes.
   - Phase transition is automatic: `start_member` tool calls `onDynamicPhaseTransition`, which flips `teamCtx.dynamicPhase` from `"design"` to `"execution"`. The `before_agent_start` handler injects different prompts depending on the current phase.

13. **Orchestration playbook for the design phase** — `src/prompts/orchestration-playbook.md` is a methodology document injected into the design-phase TL prompt (loaded at runtime relative to `dynamic-mode.ts`, cached, with an inline fallback summary). It turns the design phase from free-form improvisation into a guided six-stage process:
   - **A. 需求对齐（Grilling）**: one question at a time with recommended answers; walks a question tree (goal → scope → acceptance criteria → constraints → non-goals); facts vs decisions separated.
   - **B. 任务拆分**: decompose by deliverables, draw the dependency graph (parallel/sequential/join points), annotate each task with role/input/output/acceptance criteria. Large workloads (many similar subtasks) must be designed as multi-round batches — batch partitioning, pilot batch first, inter-batch verification and adjustment.
   - **C. 工作流编排与质量加固**: assumes agents make mistakes by default; maps risk signals to reinforcement patterns — parallel redundancy + cross-validation, adversarial debate (proposer/opposer/judge), develop-review loop (with exit condition + max rounds), spike-first scouting, human checkpoints for irreversible operations. Only high-risk stages get reinforced (cost-awareness).
   - **D. 团队设计**: roles derived from the workflow, not the reverse.
   - **E. 方案确认门 (hard gate)**: TL must present a full plan document (goal, task DAG, workflow with reinforcement rationale, team roster, risks) and is forbidden from calling `add_dynamic_member`/`start_member` until the user explicitly confirms. Enforced by prompt (not the tool_call guard).
   - **F. 落地执行**: register members, write structured shared-context (including workflow definition with stages/dependencies/failure fallback), then `start_member`.

14. **Member Inspector (成员检视浮窗)** — During an active Team Session, the user can press `alt+t` to open a full-keyboard overlay (`ctx.ui.custom` with `overlay: true`, 90%×85%) opening on an overview tab by default, with each member's current state + context % + recent action icons on one row. Left/right switches between overview and member conversations. The footer retains two hint/input lines; the former all-member status row is removed. The external team-status widget remains unchanged. See decision #46. Refresh is event-driven: `EventHandlerDeps.onMemberActivity` passes the **full member RPC event** (`memberName, event`) and a throttled (500ms) RPC `get_messages` refetch rebuilds display lines. **Streaming (thinking/text/toolcall) has a dedicated local path**: RPC-mode `message_update` events carry deltas only (cumulative `partial` stripped on the wire) and `get_messages` excludes the in-progress message — so `MemberInspectorState` assembles a live partial assistant message from `message_start`/`message_update` deltas (`applyAssistantDelta`, contentIndex-keyed, toolcall raw JSON finalized at `toolcall_end`) and `flushStreaming` rebuilds the live tail locally at an adaptive cadence (100ms baseline, backs off to 1s under heavy rebuild cost via `nextStreamFlushDelay` hysteresis; zero RPC traffic per delta; incremental-cache streaming-tail fast path). **P2 streaming-tail perf**: with `t` on, thinking content is huge and grows by appends — the tail rebuild uses `wrapAppendOnly` (WeakMap per block object, wraps only the new delta, byte-identical to `wrapText` incl. grapheme clusters split across deltas), so a flush is O(Δ) instead of re-wrapping the whole block (was O(T) per flush → O(T²) per stream, the thinking-toggle CPU spike); and only the ACTIVE tab's tail is rebuilt per flush (N concurrently streaming members don't multiply the cost — inactive tabs catch up on tab switch or via the refetch path). `message_end` moves the authoritative message into per-tab `pendingCompletions` (rendered after fetched history — no end-of-message flicker) until the refetch confirms it via `reconcilePending` (content equality, tolerates interleaved toolResult messages). `agent_end` clears the live tail. Rendering: user/assistant text in full, tool calls/results as one-line summaries with an `e` expansion toggle, thinking blocks hidden by default with a `t` visibility toggle (with `t` on, thinking streams line-by-line), virtual scroll. **`e`/`t` are GLOBAL view-mode toggles** (not per-member): one keypress flips ALL member tabs — running tabs rebuild via the RPC refetch, stopped/crashed tabs with a history cache rebuild locally with zero RPC (`rebuildTabFromCache`), and members added later (dynamic mode) structurally inherit the current global values (single source of truth on `MemberInspectorState`, no per-tab fields). The user can message a Member directly (input box: Enter = `prompt`/`follow_up`, `Ctrl+Enter`/`Alt+Enter` = `steer` — **Ctrl+Enter 依赖终端协议**（kitty CSI-u / modifyOtherKeys），legacy 终端两者同字节无法区分，**Alt+Enter 是协议无关的 steer 路径**；`/...` sent raw for member-side command resolution) and run control commands (`ctrl+a` abort active member, `ctrl+b`/`ctrl+shift+a` abort ALL executing members in one shot — `ctrl+shift+a` needs Kitty keyboard protocol, `ctrl+b` works on all terminals; `ctrl+o` compact — NOT ctrl+m, which is indistinguishable from Enter in terminals). Direct messages are prefixed `[用户直接指令（非 TL）]:` so the Member can distinguish the source. **User interventions are NOT mirrored into the TL session** — the TL only learns about them indirectly (via member replies or `get_member_log`). `/team stop` auto-closes the overlay. See DESIGN.md §17. **输入键位协议纪律（场景 K/L 双根因，详见 DESIGN.md §17）**：字符插入路径必须经 `decodePrintableKey`（与 pi 主输入框 editor.js 一致；**本地实现 `src/ui/pi-key-decode.ts`**——主 index 仅 re-export `decodeKittyPrintable`，且深导入 `@earendil-works/pi-tui/dist/keys.js` 会被扩展加载器（loader.js）的 jiti alias 前缀替换拼坏（→ `dist/index.js/dist/keys.js`，扩展整体加载失败，2025 实测根因，见 DESIGN.md §17）——故 modifyOtherKeys 回退按上游 keys.js 原样复刻本地，0.83.0/0.84.2 diff 验证一致）——kitty 协议激活时所有按键均为 CSI-u，不解码则文字进不去、Ctrl+Enter 空发送静默关闭；Ctrl+Enter 在 legacy 终端与 Enter 同字节 `\r`，任何回退都会误触发 steer（原理不可能），故双绑定 Alt+Enter 作为协议无关路径；Enter 判断含字面 `\n` 兜底（kitty 激活后 pi-tui 不再将 `\n` 识别为 enter，LF 混合终端吞键），必须位于任何未来 ctrl+j 分支之后；已知失效窗口（macOS Option 未设 Meta / Windows 系统级 Alt+Enter / kitty 激活 alt 走 legacy 前缀）均 fail-safe——Enter 永远可发送；空文本与无成员发送均显式 notice（「输入为空」/「✗ 无成员可发送」）不再静默。**输入框光标编辑（阶段 2）**：`←`/`→` 在输入模式下按可见字符移动光标（传统 `\x1b[D/C`、应用光标模式 `\x1bOD/C`、kitty `\x1b[1;1D/C` 与 `\x1b[57417u/57418u` 均识别，含连发；输入模式不切成员标签，导航模式左/右切标签不变），字符插入到光标处、退格删除光标前一个 grapheme（open/close/clear 归零；插入/删除跨簇合并时向前吸附保持边界不变量，状态层阶段 1 已交付）；输入行改由纯函数 `buildInputBoxLine(buffer, cursor, width, cursorMarker = "")` 组装（`> ` + 光标前文字 + `▌` + 光标后文字，居中/贴边横向窗口，只取完整 grapheme，输出可见宽度精确等于 width）——外层兜底截断/补齐永不介入，同时修复既有缺陷（旧实现宽度预算多 1 列，长输入 ≥ inner-6 列时兜底省略号顶掉 `▌`）；`INPUT_HINTS` 增加「←→ 移动光标」。测试：真实宽度文件 `member-inspector-state.inputline.test.ts`（宽度契约/头中尾窗口/不切字/防御钳制）+ `member-inspector.test.ts` 场景 M（四种编码/连发/端到端 abXcd/中段退格/负例/渲染回归/长输入光标可见）；行宽与 K/L 既有用例全绿。**阶段 3（输入法硬件光标）**：组件层把 pi-tui `CURSOR_MARKER`（零宽 APC）作为 `cursorMarker` 传入 `buildInputBoxLine`——TUI 渲染时提取并剥除，将硬件光标移到该列，输入法候选框因此锚定真实光标位置；块状 `▌` 保留、仅输入框打开时发射；真机（至少一种输入法）验证延后到最终用户验收，若不理想移除该参数即回退（阶段 1–2 不受影响）。**Home/End（输入框跳转，阶段 1/2）**：状态层 `moveInputCursorTo("start" | "end")`（置 0 / 内容长度，天然簇边界、端点幂等）；组件输入模式在 ←/→ 之后、清空/字符兜底之前显式匹配 `Key.home` / `Key.end`（六类终端编码含 kitty `;1` 变体均生效；Shift/Alt/Ctrl 组合无操作；导航模式 `End` 跳底部不变、`Home` 仍无绑定——双模式结构性隔离）；`INPUT_HINTS` 前段插入「Home/End 首尾」（保留「←→ 移动光标」子串；新片段结尾列 27 ≤ 80 列终端生产预算 68；80 列生产宽度下实测可见集合 = 「←→ 移动光标  Home/End 首尾  Enter 发送/排队  ctrl+Enter/alt+Enter …」；尾部既有截断不修）。另：xterm modifyOtherKeys 键码 72/70 **不是** Home/End（level 2 对可打印键按结果字符编码：`\x1b[27;2;72~` = Shift+H），该键形必须继续走 `decodePrintableKey` 既有路径、**不得拦截消费**（plain/shift 插入 H/F；alt/ctrl 变体由 decoder 既有逻辑拒绝）——曾误拦截导致 Shift+H/F 丢字符，已回退。测试：状态层 6 例 + 组件场景 O（编码矩阵/连发幂等/修饰 no-op/端到端 XabcdY/End+退格/双模式隔离/长输入跳转渲染/导航 End 回归/modifyOtherKeys 72/70 = 普通 H/F 回归）+ 场景 P（68 列预算可见性 + 渲染含新片段 + 140 列宽终端完整提示行）。

15. **Global settings + model resolution** — `/team setting` opens an interactive `ctx.ui.select` menu for global team settings, persisted to `<rootDir>/settings.yaml`. The first setting, **member default model**, supports `follow` (member spawned later uses the TL's current model, tracked via `session_start`/`model_select`) or `fixed` (one of `ctx.modelRegistry.getAvailable()` logged-in models). Resolution precedence in `src/settings/resolve-model.ts`: member YAML `model` > team YAML `defaults.model` > global fixed > global follow > no override. The resolved model is passed as `--model provider/id` at member spawn — this also wires up the previously inert team-YAML model fields. Only subsequently started members are affected. The model picker uses `src/ui/scroll-select.ts` (a custom `ctx.ui.custom` component with a `maxVisible` scroll window, scroll indicator, and fuzzy-search input) because pi's built-in `ctx.ui.select` renders all options without scrolling — unusable for 100+ models.

16. **Auto-Compaction (自动压缩)** — When a member is `idle` and about to receive a new prompt via the message channel (`createSendToMember`), the TL first queries `get_session_stats` (3s timeout). If usage exceeds the configured threshold (percent and/or absolute tokens, OR semantics, resolved in `src/settings/resolve-auto-compact.ts`), the member enters the new **`compacting`** operational state and a `compact` RPC is awaited (configurable timeout, default 10 min) before the prompt is delivered. Design properties:
   - **Fail-open everywhere**: stats query failure, compaction failure, or timeout all end with the prompt dispatched anyway. The TL is only notified when a configured compaction did *not* happen — success is silent.
   - **At most one compaction per dispatch**, no re-check loop afterwards.
   - **`compacting` state shield**: the compaction turn's own RPC `agent_start`/`agent_end` events do not transition the state machine (`task_started`/`task_completed` on `compacting` are no-ops), so all-idle wait logic (`wait_and_get_member_status`, `team_send_and_wait`) naturally treats compacting as busy with zero changes to the wait code.
   - **Race-free dispatch**: the `compaction_started` transition happens synchronously before any await; messages arriving mid-compaction are queued and flushed after it ends.
   - Configured globally via `/team setting` (no team-YAML override): `autoCompact: { enabled, thresholdPercent?, thresholdTokens?, timeoutMinutes }`. Enabled-but-no-thresholds falls back to 80% and the menu surfaces this fallback explicitly.
   - Member Inspector direct messages bypass auto-compaction (user can compact manually via `ctrl+o`).
   - **共享压缩运行时（阶段 1）**: `src/channel/auto-compact.ts` 的 `AutoCompactRuntime` 拥有全部压缩原语（queryStats/shouldCompact/beginCompaction/compactNow/endCompaction/queueDuringCompaction/flushPending）与 per-member pending 队列。内联派发路径（`createSendToMember`）与批屏障（tl-tools）共享**同一实例**（`createMessageChannel` 创建并注入），压缩期间到达的消息（Inspector 直发等）统一进 pending、`flushPending` FIFO 释放——预检路径与内联路径共享同一 pending/flush，孤儿消息结构性不可能（D2）。接口为 discriminated union `{ ok: true, stats? } | { ok: false, error }`，错误携带真实 RPC 原因供通知。
   - **skipAutoCompact 标记（阶段 2）**: `TeamMessage.skipAutoCompact?: boolean`——"本批压缩决策已由预检做出"的唯一信号（正确性机制非优化）。带标记消息在 `createSendToMember` 中跳过内联检查直接派发（防 E12：压缩后 usage 仍超阈值时的二次压缩；同时保证 at most one per dispatch）。非屏障路径（单任务/成员互发/Inspector 直发）永不产生带标记消息。
   - **批屏障（阶段 3）**: `sendAndWaitExecute` 在 enqueue 之前运行批预检（tasks.length > 1 且 autoCompact 启用才启用）。【不变式 E1】整个屏障（WAIT + stats + 串行压缩）在 corrId 注册与 enqueue **之前**完成——屏障期不存在任何 wait 检测，all-idle 误释放不可能（顺序硬编码 + 测试锁定：压缩完成前 messageQueue 长度为 0）。流程：`planBatchCompaction`（纯函数：idle→查 stats / compacting→待等集合，不重复发 compact / 其他→跳过）→ 并行 stats（本地 RPC）→ 需压缩集合 **串行** compact（同一时刻至多一个 compact RPC，无 PD 分离下并发压缩=并发 prefill）→ per-member fail-open（失败者带 skip 随批派发、其余继续）→ maxWait 批预算（顶层 `waitTimeoutMinutes`，默认 15 分钟，0=不限，与 wait 工具兜底 deadline 共享）超预算停止**未开始的**压缩整批派发（在飞 compact RPC 跑满自身 timeout 后才停，属预期） → COMMIT 注册全部 corrId 并 enqueue，`skipAutoCompact: true` **仅加给实际执行过压缩尝试的成员**（成功或失败均算）。可见性：屏障对 TL **完全静默**（[批屏障] 通知已移除）——TL 只感知更长的等待时间，不感知屏障内部过程（压缩等待/开始/失败/超预算均不通知；失败与超预算由内联路径的既有通知兜底）。单任务/关闭路径完全原路径零预检（E9）。待等集合的释放条件为"非 compacting"（idle/crashed/stopped 均放行——toWait 成员崩溃或 /team stop 后压缩已无意义，不得挂起到超时）。

17. **First-action protocol + TL read guard（双防亲自分析）** — TL 收到任务型诉求后亲自埋头分析（而不派发）是最常见的角色偏离。纯提示词约束不可靠（基座 coding-assistant 提示词驱动模型自己动手，且提示词中"能用代码验证的不要去问用户"曾与之矛盾、给了模型合规借口）。修复分两层：
   - **提示词层**：`src/prompts/tl-first-action.ts` 的「第一动作协议」（共享片段，防漂移）注入两种模式 TL 提示词的**顶部**——收到任务型诉求时按**一条有序链**执行：`write_shared_context`（未写入前 start_member 被拦截）→ `start_member`（`/team start` 不启动进程）→ `team_send_and_wait` 派发；派发前禁止 read/bash 代码文件。决策 #47 收掉了旧版同一条内两个互相矛盾的「第一个工具调用」并补上漏掉的 `start_member`（成员未启动时直接派发会命中「目标成员不存在或未启动」）；同时保留「需求对齐阶段允许读取 1-2 个文件查证」以消除与派发的矛盾。
   - **运行时层**：`src/session/tl-read-guard.ts`——`agent_start` 重置 turn 计数；turn 内未发生 `team_send_and_wait` 派发时，**除 `.md` 读取外的非管理工具**（read/bash/web_search/ctx_execute 等，不只 `read`——否则可用 bash grep/rg 绕过）超过阈值即进入**持续拦截模式**（**可配置（决策 #48）**：`/team setting →「TL 亲自分析限制」` 可把阈值改成整数 ≥ 2，或整体关闭——关闭后不计数、不拦截、不弹通知、不留状态栏；总开关同时停用设计阶段 read 软提醒，**次数只作用于执行阶段**（设计阶段节奏固定 4 次）；配置在回合边界注入（`configure()`），下一回合生效）：派发前每次非管理工具调用都被 block，reason 含纠偏指引，首次拦截带 `firstBlock` 标记触发用户可见的通知与状态栏警示；`team_send_and_wait` 派发后立即解锁。管理工具（含 `write_shared_context`、write/edit 与派发通道）永不拦截，解锁通道永远畅通。`write_shared_context` 必须在豁免清单内（决策 #47）：它是协议第 1 步，且 `start_member` 在共享上下文写入前被硬拦截——若它也被计数，粘滞态下协议的三个步骤会互相锁死。fail-open。
   - **设计阶段 read 软限制（`createDesignReadGuard`，同文件）**：动态模式设计阶段没有可派发的 Member，上述 sticky 守卫不适用；但 read 仍需节流——非 `.md` read 每 `threshold` 次（默认 4）拦截**一次**并提醒「是否真的需要 read」，随后下一次 read 无条件放行（确需读取可再次调用，不持续拦截）；`.md` read 不计数；首次拦截触发通知 + 状态栏警示；`agent_start` 重置。

18. **Shared context 自愈创建**——`.shared-context.md` 过去完全依赖 TL（LLM）在 `start_member` 前用 `write` 写入，LLM 不可靠遵守顺序，导致 `buildMemberConfig` 只能打警告且 member 带着悬空路径启动。现在 `src/session/shared-context.ts` 的 `ensureSharedContextFile()` 保证文件恒存在：会话启动时（`/team start` / `/team dynamic`）创建最小 stub（团队名册 + 占位章节），`buildMemberConfig` 内也防御性调用；已存在则绝不覆盖，fs 失败 fail-open。TL 仍负责后续用真实内容覆盖。

19. **操作型工作流注入（workflow-prompt.ts）**——预定义团队 YAML 的 `workflow` 过去以内联描述性文本注入（"尽可能遵循步骤顺序"、执行者标在行尾括号里），无激活规则、无执行协议，TL 收到"根据团队流程进行 xxx 分析"仍自由发挥、自己分析。修复：抽为纯函数 `buildWorkflowPrompt()`，注入内容改为操作型——激活条件（用户提「团队流程/按流程」或任务与流程描述匹配）、逐 stage 用 `team_send_and_wait` 派给「执行者」（stage 执行者为 `tl` 的除外）、串行等待产出传递、独立 stage 批量并行、onFailure/loops 处理、逐 stage 进度汇报；每个 stage 以 `→ 执行者：\`member\`` 醒目标注；团队有 workflow 时另在第一动作协议下方注入 `WORKFLOW_ACTIVATION_BANNER` 横幅指针防稀释。Reference 模式措辞从"尽可能遵循"改为"默认按序执行、偏离须向用户说明理由"。

20. **Shared-context gate（write_shared_context 工具 + start_member 硬门控）** — 过去共享上下文完全依赖 TL 用 `write` 工具按顺序写入，LLM 不遵守顺序导致 member 经常在 TL 写入前启动（只有 stub）。修复：
   - 新增专用工具 `write_shared_context(content)`（`src/tools/shared-context-tool.ts`），只写会话的 `.shared-context.md`，成功后调用 `markSharedContextWritten()` 置位会话状态 `sharedContextWritten`（`src/session/state.ts`）；fs 失败则 fail-open 且**不置位**。
   - `start_member` 工具执行前检查 `getSessionState().sharedContextWritten`，未置位则拒绝启动并提示先调用 `write_shared_context`（硬门控，无逃生口——工具本身很轻量，TL 只需先写一次）。
   - tool_call 守卫拦截 `write`/`edit` 直接写 `.shared-context.md` 的调用，重定向到 `write_shared_context`，保证标记与文件内容一致。
   - 工具与其他会话工具一样**只在会话期间注册**（`onSessionStart` → `ensureSessionToolsRegistered`），随 `tlToolNames` 在会话期间激活/停用。`.shared-context.md` 的 stub 自愈（`ensureSharedContextFile`）保留为兜底（member 启动后仍能读到文件），但不再替代 TL 的显式写入。

21. **会话工具只在会话期间注册（session-scoped registration）** — 全部 9 个团队会话工具（6 个 TL 进程管理工具 + `write_shared_context` + `set_goal`/`finish_goal`）**不在扩展加载时注册**，而是由 `index.ts` 的 `ensureSessionToolsRegistered()`（内部用 `ensureToolRegistered` 幂等去重）在 `onSessionStart`（`/team start` 与 `/team dynamic` 共用，置于 widget 守卫之前）按需注册；`before_agent_start` 回合边界经 `enforceSessionToolVisibility()`（`src/session/session-tool-visibility.ts`，纯函数 + DI，`SESSION_TOOL_NAMES` 与 `teamCtx.tlToolNames` 同源）强制注册+激活/停用不变式。效果：**fresh pi 初始 registry 为空；已有进程在会话外 registry 仍保留，但 `activeTools` 不含这些工具（因此不可见/不可调用）**；`dynamic-handler` 先 `onSessionStart` 注册再 `setActiveTools` 激活（不依赖 pi 的 registerTool 自动激活行为）。模式工具（`create_team_definition`/`update_team_definition`/`add_dynamic_member`）维持各自的按需注册生命周期，不在本强制范围内。**唯一刻意例外**：`start_team_session` 在加载时注册（见决策 #22）。

22. **Agent 自主会话（agent-initiated team sessions，ADR-0003）** — `start_team_session(task)` 在**扩展加载时注册**（决策 #21 的唯一例外），agent 可随时自主进入动态团队会话委派复杂任务。核心设计哲学：**会话来源（`origin: "user" | "agent"`，`TeamSessionState.origin`）决定守卫强度**——手动会话 = 用户期望「以团队方式做事」，全守卫；自主会话 = agent 自己的手段选择，用户只要结果，故移除派发管制（tl-read-guard、设计 read 软限制、第一动作协议）**与写入管制（ADR-0003 修订，见 docs/adr/0003）**：设计+执行两阶段工具面与普通模式一致（write/edit 任意扩展名、bash、ctx_execute 等全部放行，早退分支在阶段/白名单解析之前生效），仅保留 `.shared-context.md` 必须经 `write_shared_context` 写入的机制契约（start_member 硬门控依赖其置位标记）。放开理由（三路论据）：写守卫是策略而非硬不变量（成员-成员并发写从未被管制）；守卫从未消除覆盖风险、只缩小重叠面；守卫在 agent 会话已被 bash 旁路事实绕过——放开是收敛回正规工具、更可观测。残余风险（低-中）由提示词写纪律（编辑前确认无成员处理同一文件 + 修改后通知重读重验）+ git 可恢复 + TL 回合挂起语义缓解。完全自主：无 Playbook grilling、无确认门；`task` 必填并自动置 Goal + 注入自主版提示词（`src/prompts/agent-initiated-mode.ts`）。生命周期对称：`stop_team_session` 由 agent 自主终结会话——仅在自主会话按需注册并激活（`AGENT_SESSION_TOOL_NAMES` 条件可见性），与 `/team stop` 共享 `src/session/teardown.ts`。嵌套结构性不可能（`TEAM_ROLE` 早退）；重入返回错误。可见性：启动 notify（🤖 + task 摘要）+ widget 持久来源标记（🤖/👤）。预定义团队支持明确推迟（dynamic-only 先行）。

23. **团队会话恢复（/team resume，ADR-0004）** — 四层设计：(a) **member 会话落盘**：移除 spawn 参数中的 `--no-session false`（pi 的 `--no-session` 是裸布尔 flag，该写法曾使 member 纯内存运行、上下文从不落盘——根因 bug）；pi session 增量 append，崩溃仅丢最后半条。(b) **重启即续接**：`MemberProcessConfig.resume` + `buildMemberConfig` 自动探测（session 目录有 `.jsonl` 则 `--continue`）+ 进程内 `startedOnce`（崩溃 auto-restart 自动续接）；`hasSessionFiles` 守卫空目录。(c) **会话清单**：`sessions/<team>/<sessionId>/session.json` 持久化名册（动态团队唯一磁盘副本）/origin/phase/Goal/sharedContextWritten/startedMembers/memberPids，所有状态变更点合并写（tmp+rename 原子，fail-open）。(d) **停止即保留**：`/team stop`/`session_shutdown` 不再 rmSync，manifest 标记 `stopped` 或保留 `active`（中断语义）；「再次打开这个 pi 会话时怎么发现还能恢复」由决策 #56 提供（底栏 + 记录条目 + 模型侧一次性通知，实现见 `src/session/interrupted-hint.ts`）。`/team resume` 以原 sessionId 重建状态、`--continue` 重启成员（上下文完整恢复）、/proc 校验后清理孤儿进程；中断时进行中的任务不重放，由 TL 确认状态后重建编排。会话列表按 **cwd 项目作用域**过滤（对齐 `pi --resume`：manifest 记录创建时的 cwd，默认只列当前目录会话，`--all` 显示全部并附目录标注）。多会话选择器用 `src/ui/scroll-select.ts`（maxVisible 滚动窗口 + 模糊筛选）——内置 `ctx.ui.select` 全量渲染不滚动，会话多时溢出屏幕（与模型选择器同因）。**会话目录保留与清理的事实口径**：`/team stop` 与 `session_shutdown` 只标记清单状态、保留会话目录以支持 `/team resume`；`/team delete` 以 YAML 团队定义为入口（本方案不改变其行为），不负责清理动态会话目录。恢复时以**目录名为权威团队名**（清单 `teamName` 与目录名不一致时打警告并按目录名恢复，恢复后清单就地修正）。

24. **会话结束一次性提醒（session-ended banner）** — 用户 `/team stop`（或 agent 调 `stop_team_session`）后，TL 的对话历史仍含 Team Lead 系统提示词与团队工具使用模式，且会话工具已停用（决策 #21），TL 下一轮仍可能以 Team Lead 自居、尝试调用已停用的团队工具——而 pi 对非活跃工具的报错是晦涩的 `Tool xxx not found`（agent-loop 在 `beforeToolCall` 之前就短路，扩展无法改写该错误）。修复：`teardownTeamSession` 在会话确实活跃过时置位 `teamCtx.sessionEndedNotice`（一次性标记，与 `resumedFrom` 同模式）；`before_agent_start` 在会话不活跃且标记未消费时，在下一轮用户消息后附加 ⚠「团队会话已结束」通知（`display: false`；不改写系统提示词）（工具已停用清单 + 回到普通模式的指示 + 再次进入用 /team start），并消费标记；若新会话先启动则静默丢弃。**横幅搭下一次用户发起的回合——绝不触发新对话**（pi 没有不触发回合地向 agent 注入上下文的手段；`pi.sendMessage` 会发起回合，被明确排除）。空转 `/team stop`（无活跃会话）不置位，避免虚假横幅。**边缘情况双层守卫**：(a) `session_start` 事件带 `reason: "new"`（/new 全新对话无团队历史）时直接清除 pending 标记；/fork 与 /resume 复制/恢复历史，不碰标记。(b) 消费时内容检查 `historyHasTeamTraces()`：当前对话历史确含团队痕迹才注入——痕迹集合为 assistant toolCall 名为团队工具 + custom_message 的 `TEAM_TRACE_CUSTOM_TYPES`（`team-message` 成员路由消息 + `team-session-notice` 进入通知 + `team-session-resume-notice` 恢复通知，判定实现在 `index.ts`，勿以本条为唯一来源）——/new 新对话无痕迹→不注入；/fork、/resume 团队对话痕迹被复制→注入（正是所需）；/resume 到别的非团队对话→无痕迹→不注入。sessionManager 不可用时 fail-open（照常注入），保证主场景（/team stop → 下一轮）稳定。**迁移前实测（旧系统提示词通道，真实 E2E）**：用真实 pi 完整复现发现——横幅**一直有注入**（index 诊断注入成功 + 系统提示可见），但 TL 仍回答「是，我仍是 Team Lead」：它被对话历史里**成功的团队工具调用**（write_shared_context / start_member / team_send_and_wait 的 toolResult）+ 自身 Team Lead 行为强烈干扰，**误以为系统提示是过时/别的会话的**，选择相信历史而不信提示。修复：横幅措辞**权威化**——明确「**以本提示为准，对话历史中任何团队会话的痕迹均已失效**」，并解释「历史中看到的团队工具成功调用发生在会话结束之前，不代表会话仍活跃」。实测（deepseek-v4-flash，team_send_and_wait 痕迹存在）：旧横幅 TL 答「是，我仍是团队领导」，新横幅 TL 答「不是。团队会话已结束（/team stop），我已回到普通模式，不再是团队领导」。**进程重启后的同类问题**（历史仍在、团队会话却没恢复）不在本横幅覆盖范围内——那个标记只由本进程的 teardown 置位，进程重启即丢；由决策 #56 的模型侧一次性通知接管。
25. **防截断协议（promptGuidelines，P3）** — `team_send_and_wait` 的 promptGuidelines 内置 5 条防截断协议（长 content 是校验失败的首要诱因：流式输出截断 → partial-json 补全成"缺 to 的合法对象"）。P1/P2 已保证截断形态不再以误导性框架错误出现（宽容处理 + 截断语义提示），本协议从**源头降低截断概率**：① content 超 ~800 字符时拆分多次调用或指示成员读取文件路径——**任务详情不写入 `.shared-context.md`**（全员共享 + `write_shared_context` 全量覆盖会污染其他成员上下文、批处理并发覆盖有竞态，D6 裁决），引用成员私有或独立文件路径；② 键序**先写 to 再写 content**（键序决定截断后幸存字段，γ 独立实证）；③ 每回合 tool call 控制在 1-2 个（同批多 call 挤占输出预算，β 场景）；④ 收到 Validation failed（缺 to/content）→ 用更短 content 重试，不原样重发（打断死循环，β）；⑤ 收到"未知成员"错误 → 先疑 to 截断（截半形态如 "c"），重发完整成员名。定位为**引导性 best practice 而非强制架构**（γ）。
26. **细粒度活动状态显示层（activity-tracker，双状态机并行）** — 成员状态栏实时化：新增独立于 `memberOpsStates`（控制面）的**显示面**（`src/channel/activity-tracker.ts` 纯函数 + per-member Map，互不写入——控制面被 wait/all-idle/批屏障/auto-compact 强依赖，红线不动）。`onMemberActivity` 单播改**多播**（Inspector + tracker + widget；N4 每消费者独立 try/catch，event-handler 调用点再兜底——observer 抛错绝不中断状态机更新）。事件→流活跃标志→优先级推导（executing > tool-calling > output > thinking）；agent_start 置 thinking（D1）、message_end 清全部流落 working 绝不落 idle（D4，回合内多消息间隙不误报空闲）、agent_end 权威归零 idle（D9）；**防卡死三层兜底**：message_end 清流 → agent_end 归零 → 30s 陈旧判定（豁免 executing，惰性化于渲染时 derivePhase(state, now)）；agent_end 后旧 delta 丢弃门（`ended` 标记，未启动成员不受门控）；**P3**：process_exit/process_error 时 `tracker.delete(memberName)`（executing 豁免 stale 下崩溃成员必须清条目，auto-restart 后 agent_start 重建）+ 进程死亡**强制调度**渲染（S1：idle 成员崩溃签名不变时不再等 30s 轮询）。显示优先级：`compacting > crashed/stopped > 细粒度 phase > working 兜底 > idle`（进程级与压缩态以逻辑层为权威）；widget 渲染时 overlay，tracker 生命周期随 widget install/uninstall（防泄漏）。
27. **事件驱动渲染的性能纪律（N1-N6）** — 阶段 2 性能验收项全部落实：**N1 双层渲染去重**（收益最大）：调度侧 per-member 显示签名（logical+phase，未变不调度）+ 渲染侧 **styled 行比较闸门**（未变跳过 setWidget——setWidget 是上游全量重建+无条件 requestRender 的最大成本项；比较必须含颜色：raw 比较有颜色盲区（B1），styled 内嵌 raw 是稳健超集）。**N2**：轮询完成保留 refresh()（原方案"轮询不再承担刷新职责"表述修正——否则长无事件期百分比冻结、30s 陈旧判定无执行窗口）；渲染闸门把关使轮询 refresh 零额外成本。**N3**：轮询 `Promise.allSettled` 并行化（串行 for-await + 3s 超时最坏 3N s → ≤3s）+ abort 后不重排（修复 uninstall 期间定时器泄漏）。**N5**：tracker 事件路径硬性 O(1)（零 import、零字符串构建（v2 删 D10 截断后彻底为零）、被忽略事件返回同引用零分配，静态扫描测试锁定）。**N6**：性能护栏测试（8 成员 × 500 事件风暴：setWidget 有界 ≤100 且非零、tracker <50ms、uninstall 零定时器、单帧成本实测留档）。伪优化排除清单（P1-P13）与可选优化（O1-O4）定位见 DESIGN.md §20。
28. **v2 最终简化（用户确认，纯减法）** — 状态栏只保留 `图标 + label + 百分比`：working 兜底 💭（默认色，与 thinking 同 💭 靠颜色区分——默认 vs accent，styled 闸门捕获该颜色切换）、tool-calling 与 executing 均 🔧（warning，阶段保持结构区分、视觉不区分——tool-calling↔executing 切换 styled 相同被渲染闸门正确去重）、output ✏（success）、thinking 💭（accent）、idle ✅、🗜💥⏹ overlay 不变、上下文百分比保留（D1 消解）。删：tracker `toolName`/`toolNameTruncated`/`phaseSince` 字段 + D10 截断 + P1/P2/A1 逻辑 + start/update 分支合并（无名字逻辑后同构）；widget `formatDuration`/时长/工具名渲染 + 签名简化为 `logical|phase`（事件路径不再读时钟）。节流/渲染闸门/轮询/防卡死/N6 护栏全部保留。**浮窗同步**：inspector 曾以 `stateIcon()` 同步 working → 💭（旧文档误称其为 footer 消费点；该函数无调用，阶段 1 已删除）；toolCall 摘要行 🔧 与 💭 标签语义一致不改。**list_members 文本输出 working → 💦**（D5 用户裁决，独立保持不改）。**v2.1 图标微调**：output ✍→💬、working 🧱→💦。**v2.2 图标微调（用户三次确认）**：working 兜底 💦→💭（默认色，与 thinking 💭 同图标——颜色是唯一区分，渲染闸门 styled 含颜色故正确捕获 working→thinking 双向切换）、output 💬→✏（U+270F，去 VS16，success 不变）；浮窗 stateIcon（后删除）同步 💭；list_members 保持 💦（未点名）。废弃：bugfix 方案（耗时/工具名显示修复、sticky）未实施零回滚，仅文档记录决策演变（见 DESIGN.md §20 修订变更摘要）；增强 A（时长微文案）与 D10 展示用途随 v2 废除；R1 次生症状（快速工具 <120ms 窗口吞没 executing）在 v2 下信息损失降为零（executing 与 tool-calling 视觉相同）。
29. **自动压缩超时事件驱动出口（Phase 1 止血）** — 修复「压缩超时→成员永久 working→wait 工具卡死」根因链的止血层（根治见 Phase 2 方案，未实施）：
    - **1.1 compaction_end 消费分支**（`src/channel/event-handler.ts`）：成员端 `compaction_end` 事件（无论成败必发，F7 盲区）是压缩生命周期的**权威心跳**——TL 端 `timeoutMinutes` 只是「停止主动等待」的租约，到期 ≠ 压缩失败。收到事件 → `autoCompact.endCompaction`（compacting→idle）→ `flushPending` 派发积压消息（→working→agent_end→idle 全链路）；此前发生过 compactNow 超时的场景通知 TL「压缩已于 N 分钟后结束，积压消息已自动补发」（正常路径静默）。超时痕迹由 runtime 新原语 `markCompactionTimeout`/`takeCompactionTimeout`（per-member Map，`compactNow` 在本地租约超时错误（`timed out`）时记录，非超时失败不记录——成员端已结算）承接，消费一次即清。**审查修订（重要）——在飞租约守卫**：成员端先 emit `compaction_end`、后写 compact 响应（agent-session.js → rpc-mode.js），故每次租约内成功的压缩，事件都会在 compactNow 响应前到达。runtime 新增在飞租约跟踪（`hasInFlightCompaction`/`markCompactionEndDuringLease`，compactNow 登记、settle 后清除），分支开头 `if (hasInFlightCompaction) return`——在飞期间由持有流程（内联 finally / 批屏障）负责退出与**按序**补发（当前消息 A 先、pending FIFO 后），杜绝顺序反转（B 先于 A）与双重压缩窗口（提前复位 idle 后亚毫秒窗口重派发→第二个 compact）。仅「无在飞租约」（超时后心跳）才执行 endCompaction+flush+通知。**near-miss 陈旧 mark 抑制（建议 1）**：心跳在租约在飞期间到达（压缩实际已完成、响应延迟过租约）→ 超时 catch 不记录 mark（`compactionEndDuringLease` 按租约起始时间戳校验），防止残留 mark 误报下一次压缩的「压缩已于 N 分钟后结束」。
    - **1.2 拒收分支状态纠正（get_state 判定，beta 形态）**：prompt 拒收分支（`success===false && id===undefined`）在 resolve+通知后追加 `get_state` 查询（3s 超时 fail-open，runtime 新原语 `queryCompactionState`，复用 queryStats 模式）——`isCompacting===true` → 置 `compacting`（状态机新事件 `compaction_confirmed`：working→compacting 纠正黑洞状态；出口由 1.1 提供；新消息经 sendToMember 的 compacting 分支自动入 pending → **双重压缩循环结构上消灭**）；`false` → 置 `idle`（`task_completed` 事件，纯函数纪律）；查询失败 → `idle`+通知（保守）。通知文案诚实化：删除「已直接派发任务」假陈述，改为「消息未送达（已丢失，请稍后重试）…已按实际状态恢复」。**审查修订（建议 2）——陈旧答案不覆盖新状态**：查询窗口（≤3s）内若真实回合开始（agent_start/agent_end）或进程退出（process_exit/process_error），handler 内 per-member `stateGeneration` 递增；纠正应用前校验「状态仍为拒收快照 + 代际未变」，否则跳过（陈旧 isCompacting=false 覆盖 running turn 为假 idle、或陈旧 true 覆盖新 prompt 为假 compacting 均被杜绝；查询失败路径同守）。`compaction_end` 刻意不计入代际：单管道 FIFO 下 **true 答案恒先于事件到达**（成员查询时仍在压缩 → 响应先于 compaction_end 写出），而 false 答案可能后至（查询时压缩已结束）——计入代际会误杀后至 false 的正常闭合路径，且会让已结算租约的心跳流程（endCompaction 对 working 是 no-op）困死在 working。
    - **1.3 waitForAllIdle deadline（防御纵深最后一道）**：`waitForAllIdle` 增加 deadline（默认 15 分钟，复用顶层 `waitTimeoutMinutes` 预算语义，0=不限保持现状；`resolveWaitIdleDeadlineMs` 解析）；到期返回**诊断结果**（`timedOut` + 疑似卡死成员清单 + 建议 stop_member / `/team stop` 后 `/team resume`）而非无限挂起——`wait_and_get_member_status` 与 `team_send_and_wait` 的 all-idle 等待门控（决策 #38）同时受益（后者 partial 结果追加诊断）；`setInterval` 加 `unref`（与批屏障 `waitForMembersIdle` 一致，Esc 中断后无轮询泄漏）；wait 结束后状态重读（输出反映 post-wait 现实，不再用 pre-wait 快照）。
    - **DI/接线**：`EventHandlerDeps` 新增 `autoCompact?`（共享 runtime）与 `memberHandles?`（get_state 查询 + flush 派发）；`MemberLifecycleDeps` 同步新增并转发；`index.ts` 注入。共享派发提取为模块级 `dispatchPromptToMember`（PromptDispatchDeps），内联路径与 compaction_end flush 路径同一套发送语义（working 标记 + followUp）。
    - **测试（37 个新用例，含审查修订 7 个）**：拒收分支状态恢复断言（compacting/idle/查询失败/无接线四态）、诚实文案、compaction_end 分支（正常静默/超时通知/无 runtime no-op/working 不动）、双重压缩防护（compacting 成员新消息入 pending→compaction_end flush，期间零 RPC）、状态机 `compaction_confirmed` 转换表、runtime 新原语、wait deadline 诊断/0=不限/unref 存在性、压缩超时→拒收→纠正→wait 正常返回回归；审查修订：在飞租约守卫集成用例（compaction_end 先于 compact 响应→A→B→C 顺序 + 窗口零二次压缩）、租约生命周期、near-miss 陈旧 mark 抑制、陈旧答案不覆盖（agent_start 窗口 skip×2）。
30. **自动压缩超时根治（Phase 2：事件驱动派发，三出口闭合）** — 依赖 Phase 1（#29）；根治「超时后仍派发必被拒收 → 消息丢失」：
    - **2.1 内联超时语义重定义**（`runAutoCompactAndDispatch`）：`CompactResult` 增加 `timedOut` 判别——租约超时 → **不再派发**，保持 `compacting`，消息经 `queueDuringStuckCompaction` 入 pending（心跳 flush）；非超时失败（成员端已结算）→ endCompaction+直接派发；成功路径时序不变。入队竞态闭合（alpha）：入队前状态已非 compacting → 直接派发。通知：`压缩超过 N 分钟未完成，任务已排队，将在压缩结束后自动派发`。
    - **2.2 轮询兜底 + 二次超时（三出口之②）**：runtime 原语 `waitCompactionIdle(name, handle, budgetMs)`（30s 轮询 get_state.isCompacting，3s 单次超时 fail-open 按已结束，预算 = timeoutMinutes 一租约周期，unref）；兜底 watcher（`startFallbackWatcher`，per-channel dedupe）仅对**无在飞租约**的 compacting 启动（内联超时分支 + sendToMember compacting 分支）——释放 → `closeCompactionAndFlush`（共享于心跳分支与兜底：消费 mark+endCompaction+flush+超时通知，幂等）；预算耗尽 → `abandonPendingMessages`（清空 pending+resolve 各 corrId [已放弃]+通知人工干预）；新租约守卫（结算时在飞 → 不 close/abandon，新周期持有流程接管）。四场景闭合：心跳/事件丢失/进程退出/永不结束。
    - **2.3 进程退出清 pending（三出口之③）**：process_exit/process_error/主动停止统一 `drainPendingOnProcessExit`——清 pending+resolve corrId（[消息未送达]）+静默消费超时 mark+通知概要（重启后重派）。
    - **2.4 批屏障接线 + attempted 语义修正（alpha P2）**：屏障超时 → 保持 compacting、不 endCompaction、**不计 attempt**（批消息 commit 后经 compacting 分支入 pending + 自动启动 watcher，等待计入 `waitTimeoutMinutes` 预算）；`skipAutoCompact` 仅绑定「压缩已结清」——compact 响应（成功/非超时失败）或 compaction_end（runtime 心跳计数 `markCompactionEnd`/`getCompactionEndCount`，屏障按等待期/循环期增量判定，toWait 成员同规则）→ 打标；超时未结清 → 不打标（等待流程接管，不再跳过压缩检查）。事件结清打标同时闭合 E12 竞态（屏障期间事件到达的成员被打标，杜绝 commit 后第二个压缩）。
    - **测试（17 新用例，全量 1108 通过）**：F11 全链（超时→心跳→flush→派发不被拒，全程 1 个 compact RPC=E12）、事件丢失→轮询补发、二次超时→放弃+resolve+通知、进程退出×3（崩溃/主动停止/process_error）清 pending、批屏障超时（不打标+状态保持+E1 顺序）/屏障期事件结清（打标）/toWait 事件结清（打标）、waitCompactionIdle 全形态、心跳计数。E1/E12/E15 核对（§22 清单）；既有「超时→fail-open→派发」用例按新语义更新。
    - **文档精度修正（审查遗留）**：「FIFO 保证查询答案先于事件写出」措辞精确化——true 恒先于事件（查询时仍在压缩 → 响应先写出）、false 可后至（查询时已结束，后至 false 恰为正常闭合路径）；`compaction_end` 不计入代际的理由以此为准。
31. **Phase 3（ADR-0006）+ 审查建议三修** — 上游 `abort_compaction` RPC 提案以 ADR 交付（无本地代码），顺带落地审查员 3 个建议级修复（含 TDD 测试）：\n
    - **ADR-0006（Phase 3 交付物）**：`docs/adr/0006-pi-upstream-abort-compaction-rpc.md`——pi 0.84.2 dist 实读证据：`agent-session.abortCompaction()` 方法已存在（~1488 行，abort `_compactionAbortController`+`_autoCompactionAbortController`）、在飞压缩确实响应 abort（~1429 行抛 "Compaction cancelled"）、`abort` RPC 命令只调 `session.abort()` 不碰压缩 controller（rpc-mode.js ~329）、`compact`/`get_state` 命令入口已存在（~416/~349）。成本 ~3 行接线；abort 后 compaction_end 照常发出，扩展侧心跳分支零改动消费。**不依赖上游**：Phase 2 三出口已兜住场景，ADR 仅提供「取消」升级路径。

    - **建议 1（waitCompactionIdle 重排 unref）**：`pollOnce` 内重排定时器提取 `schedulePoll()` 辅助（初始 + 每次重排统一 unref）——Esc 中断后卡死压缩的轮询不再持有事件循环至预算耗尽。测试：fake-clock 包装 setTimeout 断言 3 次调度（初始+两次重排）全部 unref。

    - **建议 2（超时路径消息顺序反转）**：`queueDuringCompaction(name, msg, front?)` 增加 front 参数（unshift）；内联超时分支的**触发消息 A** 经 `queueDuringStuckCompaction(..., front=true)` 入队头部——B/C 压缩期间先到者保持 FIFO 在 A 后，flush 顺序与成功路径一致（A 先、pending FIFO 后）；压缩期间新到达消息走默认尾部（FIFO 不反转）。测试：runtime 级 front/false 两用例 + 全链路（B/C 先到→A 超时插头→compaction_end→sendCommand 顺序 A/B/C）。

    - **建议 3（near-miss ~30s 有界延迟）**：`CompactResult` 增加 `settledByHeartbeat?: boolean`（仅 timedOut 分支、仅近失时置位）——租约内心跳已到 + 超时 settle = 压缩**已结清**（响应只是延迟）：内联路径落入静默 settled 路径（不 notify、不入队、不启 watcher）直接 endCompaction+派发；批屏障 in-loop 同步闭合（`ok || !timedOut || settledByHeartbeat` → endCompaction+打标，commit 时成员已 idle 直接派发，零 watcher 轮询）。取消「近失需等首轮轮询才 close+flush」的 ~30s 延迟。

    - **测试（6 新用例 + 2 更新，全量 1114 通过）**：settledByHeartbeat 置位（near-miss 用例更新断言）/缺位（新）、queue front/false 两向（新）、重排 unref 计数（新）、内联近失全链——零 notify/零 pending/直接派发（新）、stuck 顺序全链 A/B/C（新）；批屏障近失用例更新（状态 compacting→idle）。
32. **压缩后 get_session_stats 的 percent:null 语义分流（问题二 Phase 1）** — 「压缩完成后查不到上下文用量」不是故障：pi 上游 `getContextUsage()`（0.83.x/0.84.x dist 实测，agent-session.js ~2542 行）在「最新压缩条目之后无有效 assistant 回复」时刻意返回 `{tokens:null, contextWindow, percent:null}`（上游注释："context token count is unknown until the next LLM response"）——压缩前 usage 不可信、宁缺毋滥。扩展层 `queryStats` 曾用 `typeof percent !== "number"` 把合法「未知」与真失败混为一谈 → 误导性「无法查询成员上下文用量」通知。修复 = 语义三分：\n
    - **null（合法未知）→ `{ok:true, stats:{percent:0, tokens:0}}`**：语义化为「已知低」静默跳过压缩检查（压缩刚完成上下文 = summary+保留窗口+待派发任务，必远低于阈值；与现状「跳过+通知」的压缩行为完全一致，仅去噪音）；批屏障共享 runtime 自动受益（预检 ok:true → needs=false → 内联再查一次 → 仍静默，双查询保留但零噪音）。percent:0 是语义化猜测而非事实——防御性注释写明上游契约/版本/字段粒度（勿锁死「同时 null」假设，混合形态需字段级判别）。\n
    - **undefined（模型无 contextWindow/配置缺失）与 RPC 失败 → 保留 fail-open 通知**：仅放宽 `=== null`，其他形态测试锁定不放宽。\n
    - **通知文案诚实化**：stats 失败分支改为「（原因：<RPC 原因或成员未返回上下文用量数据>）」如实带原因。\n
    - **测试矩阵 7 条**：null→ok:true/percent:0+shouldCompact false；contextUsage undefined→仍 ok:false；percent 其他异常形态→仍 ok:false（锁定）；端到端压缩后窗口零通知+正常派发（仅一次 stats 查询、无 compact RPC）；窗口闭合回归（成员处理任务后 percent 正常→超阈值仍触发压缩）；resume 场景（--continue 恢复会话最新条目为压缩边界→首笔任务零通知）；既有 percent 非 number 用例锁定。\n
    - 不做（未采纳）：冷却标记跳过查询（省本地管道 RPC，复杂度/收益倒挂）、重试（数据源恒 null）、tokens 历史累计（含压缩前严重高估）、批屏障双查询优化（零噪音后无意义）。显示层 0% 修复与 ADR-0007 属 Phase 2，不在本阶段。
33. **显示层 percent null 判空 + ADR-0007（问题二 Phase 2）** — 与 Phase 1 同根的第二用户可见症状（gamma 发现）+ 上游提案：\n
    - **显示层判空**：`Math.round(null) === 0` 把压缩后合法「未知」渲染成误导性 "0%"——widget（team-status-widget.ts）与 inspector footer（member-inspector-state.ts buildFooterStatusLine）两处渲染点改为 `percent === null ? "?" : Math.round(percent)%`；`MemberContextInfo.percent` 类型放宽为 `number | null`（两处定义同步，注释写明上游契约）。测试：widget 集成（percent null → "?" + 无 "0%"）、inspector-state 纯函数（footer 行 "💭 分析员 ?" + 无 "0%"）；既有数值渲染用例锁定。\n
    - **ADR-0007**（`docs/adr/0007-pi-upstream-context-usage-reason.md`）：上游 `getContextUsage()` null 分支返回结构化 `reason: "post-compaction"`（主推，一行成本，全体消费者通用，不依赖下游对实现细节的推测）；备选：null 分支改用 `estimateContextTokens` 估算值（可行性已验证——无 usage 时退化逐条估算，compaction.js:131；但与上游「only trust usage」保守注释原则冲突）。两者非互斥、均非阻塞。\n
    - 上游合入后的演进空间：queryStats 改判 reason 字段（不再依赖 `percent === null` 隐含知识）或恢复单分支（估算值形态）——均为可选适配，非本阶段范围。
34. **等待预算提升为顶层通用设置（waitTimeoutMinutes）** — 用户裁决：批等待上限本与自动压缩无关（wait 工具永不超时的原始设计被 1.3 的防御性 deadline 修正后，该 deadline 只是**借用**了自动压缩设置组的 `batchMaxWaitMinutes` 槽位），故提升为 `TeamSettings` 顶层字段 `waitTimeoutMinutes?`（默认 15 分钟，0=不限）并改名：
    - **新位置/新名字**：`src/settings/resolve-wait-timeout.ts`（`DEFAULT_WAIT_TIMEOUT_MINUTES`/`resolveWaitTimeoutMinutes`/`describeWaitTimeoutSetting`）；旧 `resolve-auto-compact.ts` 的 `DEFAULT_BATCH_MAX_WAIT_MINUTES` 与 `ResolvedAutoCompact.batchMaxWaitMinutes` 删除，`describeAutoCompactSetting` 不再含「批等待」。
    - **消费点**：`resolveWaitIdleDeadlineMs(getSettings?)`（wait 工具 all-idle 兜底 deadline）与批屏障 maxWait 预算（`runBatchCompactionBarrier`，0→Infinity 转换在调用点保留）共用同一预算；`TlToolsDeps`/`SendAndWaitCtx` 新增 `getSettings?`（index.ts 两处接线注入 `() => loadSettings(getRootDir())`），inline 派发路径（message-channel）不需要，不注入。
    - **迁移**：`loadSettings` 读旧 `autoCompact.batchMaxWaitMinutes` 一次性搬移到顶层（守卫用**原始 YAML 值**判断新键缺省——settings 克隆恒带默认 15，用克隆值判断会永不迁移）；已保存文件下次写入即为新形态。
    - **UI**：`/team setting` 顶层菜单新增「等待上限（当前：15 分钟/不限）」，自动压缩子菜单移除「设置批等待上限」；菜单标签 `等待上限`，提示语明示「0 = 永不超时（恢复原始语义）」。
    - **测试**：settings 解析/往返/迁移（3 例）、新 resolver 单测（5 例）、tl-tools deadline 配置化与 0=不限（1 例）、批屏障 budgetMinutes 接线（2 例改），全量 1155 通过。
35. **成员思考强度配置（memberThinkingLevel）** — `/team setting` 顶层项「成员思考强度」。**设置形态对象化两态**（与 memberModel 同构）：`memberThinkingLevel?: {mode:"follow"|"fixed", level?}`（键名保留；`mode:"fixed"` 缺 level 或键缺失 = 默认/不指定）。成员启动时：fixed → 生效模型支持该级别则传 `--thinking <level>`；follow → 取 TL 当前思考强度快照（spawn 时），模型支持则传、否则**不传 flag 保持 pi 默认思考级别**（用户裁决：不支持时保持现状，不做就近 clamp——pi 自身的 `setThinkingLevel` 会 clamp 到最近支持级别，语义不符；且成员侧 pi 也会 clamp，预检 fail-open 保证「传了什么、生效什么」完全可预测）。**仅影响之后启动的成员**。
    - **支持集语义**（`src/settings/resolve-thinking.ts`，逐字复刻 pi-ai `getSupportedThinkingLevels` 并版本锚定；不 import pi-ai——非本包依赖且 jiti 深导入有拼坏前科）：非 reasoning 模型仅 `off`；reasoning 模型 off/minimal/low/medium/high 默认支持（thinkingLevelMap 映射为 null 者除外），xhigh/max 仅当 thinkingLevelMap 有对应条目。`isMemberThinkingLevel` 校验**保持严格不变**——`follow` 是模式不是级别，绝不混入级别值域。
    - **跟随语义（快照）**：`{mode:"follow"}` = 成员 spawn 时取 TL **实际生效级别**（`agent.state.thinkingLevel`，经 setThinkingLevel clamp 后）而非用户偏好；已启动成员不受后续切换影响。**信号源完备**（D4）：`session_start` 事件 `ctx.thinkingLevel`（ExtensionContext 顶层字段）初始化 + `thinking_level_select` 单监听增量更新（仅实际变化时 emit；模型切换联动走 setThinkingLevel 路径）——`index.ts` 模块级 `tlThinkingLevel` 与 `tlCurrentModel` 逐行同构，buildMemberConfig 两调用点传参。`getThinkingLevel()` 仅命令 ctx 可用，不作设计依赖。**实时跟随（向运行中成员广播 `set_thinking_level` RPC）为文档化未来增强**——rpc-mode.js 已存在命令、`get_state` 已返回 thinkingLevel，未来排期有底。
    - **接线**：`loadSettings` 新增顶层 `memberThinkingLevel?`（`parseMemberThinkingSetting` 纯函数：旧字符串形态 → `{mode:"fixed", level}`、`"follow"` 字符串 → `{mode:"follow"}`、新对象幂等、非法丢弃；**守卫用原始 YAML 值**——settings 克隆恒带新形态缺省，用克隆值判断永不迁移，决策 #34 教训；快照 sanitize 同守卫，R3 旧快照兼容）；`buildMemberConfig` 新增 `lookupSupportedThinkingLevels?` 选项 + `tlThinkingLevel?`（与 tlCurrentModel 对称，运行时 `isMemberThinkingLevel` 防御）——index.ts 在 `session_start` 缓存 `ctx.modelRegistry`，lookup 按 `provider/modelId` 在 `getAvailable()` 里查模型（查不到/注册表不可用均 fail-open 不传 flag）；两个 buildMemberConfig 调用点（start_member 工具 + /team resume 的 startResumedMember）均传入。崩溃 auto-restart 复用已存 config，flag 自然保留。
    - **菜单（三段式，R8：首项必须保留「默认」）**：① 默认（不指定）② 跟随 TL（当前：<ctx.thinkingLevel 实时值>；未知时显示「TL 级别未知」）③ 指定级别…（二级进 7 级别选择，当前 fixed 级别 ● 标记）。顶层菜单「当前：」经 `describeMemberThinkingSetting(setting, tlLevel)` 显示 merge 后生效值（follow 带当前级别）。保存后 settings.yaml / overlay 为新对象形态。
    - **边界**：无生效模型覆盖（source=none）时不检测不传 flag；团队 YAML `model` 写 `provider/id:high` 后缀的逃生口不受影响（`splitModelRef` 的 id 含后缀匹配不到注册表 → fail-open）。仅影响之后启动的成员。
    - **可观测性**：start_member 结果附注三态（`describeSpawnThinkingAnnotation` 纯函数）——跟随成功「思考强度：<level>（跟随 TL，模型支持该级别）」/ 跟随降级「思考强度：跟随 TL，但模型不支持该级别，保持默认」/ TL 级别未知「思考强度：跟随 TL（TL 级别未知，保持默认）」；非 follow 保持既有格式「思考强度：<level|默认>」。
    - **测试**：resolve-thinking 单测（支持集语义表 + parse 迁移矩阵 + resolve 全形态 follow×支持/不支持/无 TL 级别/无支持集 + describe 两参文案）、settings 往返/迁移（负例：克隆值守卫永不迁移→红）/非法丢弃、session-settings 旧快照迁移 + 新形态往返、setting-handler 三段式菜单（全局落盘/临时 pin/● 标记/Esc/顶层当前值）、member-lifecycle follow 分支、tl-tools 三态附注、index 事件链路集成（session_start 快照 + thinking_level_select 更新 → spawn 参数与附注）。
36. **S2：member→TL 消息以 nextTurn 注入（消息合并阶段 1）** — 用户诉求「消息合并」三阶段计划之阶段 1：成员→TL 消息（`sendToTl` 的 team-message）不再逐条即时注入，改为 `pi.sendMessage(msg, { deliverAs: "nextTurn" })`——消息进 pi 的 `_pendingNextTurnMessages`，**下一次任意回合开始时与用户消息统一注入 context**，消灭 TL streaming 期间逐条 steer 打断，idle 时也不触发新回合。
    - **版本验证（0.83.0 实读，peerDep 实际解析版本）**：dist/core/agent-session.js `sendCustomMessage` 的 `options.deliverAs === "nextTurn"` 分支直接 `_pendingNextTurnMessages.push(appMessage)`（1075-1077 行，不 steer 不 followUp 零打断）；`prompt()` 构建 messages 时注入全部 pending 消息并清空（876-880 行）；扩展 API `SendMessageHandler` 类型含 `"nextTurn"`（dist/core/extensions/types.d.ts）；runner 绑定 `sendMessage: (message, options) => this.sendCustomMessage(message, options)` 原样透传（1846 行）。**支持存在，主路径成立**——回退方案 D（debounce 合并）不启用。
    - **wait 回复零影响**：`resolveIfWaiting` 前置分支不变——corrId 被 wait 消费的消息根本到不了 sendMessage；迟到回复（corrId 存在但 waiter 未等待）也走 nextTurn（下回合可见）。
    - **范围**：仅 `src/setup/message-channel.ts` 的 `sendToTl` team-message 路径。event-handler 的系统通知（崩溃/拒收/压缩/清理）与 `onUnknownTarget` 的 team-route 错误消息**保持即时**（操作通知需立刻可见，测试锁定）。
    - **语义变化（方案接受）**：idle 时成员消息不再即时显示，滞留到下一回合——正是「不逐条触发会话」诉求（未采纳 gamma Phase 3 滞留兜底）；nextTurn 注入前消息不进 TUI 历史（不 emit message_start/end）。
    - **测试**：sendToTl 无 corrId→nextTurn、带未匹配 corrId→仍 nextTurn、resolve 分支零影响（既有）、team-route 无 options（既有），共 3 新例；既有 2 例断言更新（参数精确匹配），全量 1250 通过。
37. **S1：member→member 派发层回合边界合流（消息合并阶段 2，本需求主体）** — 无等待链消息（无 corrId ∧ 非 `to:"all"` ∧ 非 Inspector 直发（直发不经通道天然绕过））在接收方 working 或桶非空时入 per-receiver 桶（`src/channel/message-coalescer.ts`，纯状态 + flusher 钩子，跨 sender 合并、来源逐条标注）；**flush 点 = 接收方 `agent_end`（主）+ corrId 消息到达且桶非空（先 flush 合并包再派发 corrId，FIFO 保序）+ `compaction_end` 后（防御性钩子）+ 进程退出/teardown（drain + 通知条数，复用 `drainPendingOnProcessExit` 模式）**。合并包经完整派发路径（`dispatchWithAutoCompact`：compacting 分支 + 一次压缩检查 + flushPending + dispatch）——合并 = 一次 working 周期，状态机/等待工具/显示层零改动。
    - **合并格式**：`[消息通道 - 来自 <sender>]（合并包：共 N 条未处理消息，请在一个回合内全部处理）\n【消息 i/N｜来自 <sender>】<content>…\n处理要求：逐条处理；如需分别回复，请在回复中注明对应消息编号（如「回复 2：…」）。`（subject 保留在来源标注行内）。
    - **上限与降级**：flush 取「满足上限的最长前缀」——≤`maxBatchSize`（默认 5）条且总长 ≤`maxBatchChars`（默认 4000）；剩余留桶等下一 flush 点；单条超限单独派发（不合并）；字符预算封顶于硬守卫 `MAX_COMMAND_SIZE`（1MB）之下（`takePrefixForFlush` 纯函数）。
    - **corrId 红线（结构性保证）**：带 corrId 消息在任何阶段都不入桶——wait 链消息绝不合并（防死锁）；`skipAutoCompact` 标记消息恒带 corrId，天然绕过。
    - **设置**：`TeamSettings.messageCoalescing { enabled?, maxBatchSize?, maxBatchChars? }`（默认 enabled:true），`/team setting` 新增「消息合并」子菜单（开关/条数/字符），关闭时完全走原逐条路径（fail-open，场景 I）。
    - **与既有机制交互**：压缩 pending 桶与合并桶**双桶正交**——compacting 期间消息走既有 `queueDuringCompaction`/`flushPending`（逐条、在飞租约/超时 mark/flush 顺序测试零触碰）；合并包触发压缩时作为单条消息入压缩 pending，压缩后整体派发（至多一次压缩检查，省 RPC）；settlement 窗口（agent_end 后 idle、pi 仍 streaming）内到达消息按「idle+桶空」立即派发（followUp 保序，方案接受）；flush 失败（拒收）→ 复用既有拒收分支（状态纠正 + 通知），通知注明合并包条数，**清桶不重试**（无等待链消息无重试契约，同时消除 idle+桶非空停滞态）。
    - **DI/接线**：`createMessageChannel` 创建共享 coalescer 实例（返回 `MessageChannel.coalescer`），`createSendToMember` 注册 flusher（合并包构建 + `dispatchWithAutoCompact`）；`EventHandlerDeps`/`MemberLifecycleDeps` 转发（agent_end flush / compaction_end 后 flush / process_exit·process_error drain）；`getCoalescing` per-dispatch 解析（设置即时生效）。
    - **测试（35 新例）**：coalescer 模块 14（前缀/上限/单条超限/原子取出/flusher 生命周期/drain）；settings 5 + resolve 6；event-handler 场景 A（忙时 3→1 回合）/B（idle 突发 2 回合）/D（corrId 保序）/E（旁路）/F（5+1 分批留桶）/G（退出 drain 通知）/I（开关）+ subject 保留 + 合并包触发一次压缩检查（9 新 + 2 更新），全量 1285 通过；压缩全链既有测试零改动。
38. **team_send_and_wait 强制 all-idle 门控（与 wait_and_get_member_status 一致）** — 用户需求：旧语义是「全员回复 OR 全员空闲」的竞速（`Promise.race([allDone, allIdle])`），目标成员全部回复即立即返回——但回复到达时该 member 可能仍在收尾回合（settlement window），非目标 member 也可能仍在处理先前派发，TL 过早继续会与仍在运行的 member 状态错位。修复：`waitWithAllIdleCheck` 重写——
    - **唯一返回条件 = 「全员停下」门控**（决策 #57 起：状态表不忙 **且** 运行生命周期已停；旧实现是 4 次连续 3s 去抖轮询）；回复仅经 fire-and-forget 的 `waitForResponse().then()` 收集进 `results`，不再参与竞速。全员回复 + 全员空闲 → 完整结果（`details: {nextSteps}`）；否则 partial（`{allIdle, partial, nextSteps}`）+ ⚠ 标记；deadline（`waitTimeoutMinutes`，默认 15 分钟，0=不限）到期 → partial + 卡死成员诊断（两分支统一由门控结果驱动）。
    - **corrId 清理统一**：门控结束后已回复者清 `lastPendingCorrId`、未回复者 `cancelByCorrId`（微任务语义保证结果收集先于同步清理，与旧 all-idle 分支一致）。
    - **防御性宽容**：`Promise.resolve(waitForResponse(...))` 包裹——容忍返回裸值的 mock（waitForResponse 契约恒为 Promise，纯测试兼容）。
    - **成本特性（决策 #57 已消除）**：旧实现是 4×3s 轮询去抖——最后一名 member 空闲后仍需 ~12s 才返回，且只是概率正确（退避空隙落在采样相位就提前返回）。决策 #57 改为事件驱动的「已停」门控：立即判定 + 订阅翻转 + 1s 兜底复查 + 5s 探针，全员真正停下后毫秒级返回；已交回答后的阈值压缩算已停（不产生新回答）；门控前后各排空一次消息队列，门控打开时取用未回复成员的代回复（`[name reply]`），pre/post drain 与门控共享同一 `waitTimeoutMinutes` 总预算。详见决策 #57 与 DESIGN.md §40。
    - **测试**：新增核心语义用例（回复已到但非目标 member 仍 working → 推过整个去抖窗口等待不结束；转 idle 后放行）+ deadline 用例措辞更新；两处测试文件以 `runWithSettledAllIdle` / `settleAllIdleGate`（fake timers 推去抖窗口）改造成功路径用例（避免每个用例真实等待 ~12s）；压缩租约超时用例改推 15 分钟 deadline（成员保持 compacting 时门控无法去抖）。全量 1302 通过。
39. **S3：等待期 member→TL 消息缓冲 + all-idle 即时注入（消息合并阶段 3，依决策 #38）** — S2（决策 #36）的遗留盲区：`team_send_and_wait` 等待期间到达的**非回复** member→TL 消息（无 corrId / corrId 不匹配）进 pi 的 `_pendingNextTurnMessages`，要等 TL 回合结束才可见——而 TL 正阻塞在工具调用里，工具结果返回后继续当前回合时这些消息仍不可见，TL 只能下回合才看到，与 #38 的「全员空闲即返回」形成信息时差。修复：
    - **缓冲层**（`src/channel/tl-wait-gate.ts` 纯状态）：`waitWithAllIdleCheck` 在飞期间 `sendToTl` 的非回复消息改入 `tlWaitGate` 扩展侧缓冲（不进 pi 的 nextTurn 队列——该队列无公开 drain API，缓冲决策必须在消息到达时做出）；corrId 回复仍由 waiter 消费进工具结果（优先级不变）；无等待在飞时 S2 nextTurn 语义零变化。
    - **并入工具结果（v2，用户裁决，替代 v1 的 steer 注入）**：门控打开（或 deadline 到期）后，`waitWithAllIdleCheck` drain 缓冲并把每条消息以 `[from message] 主题…\n内容` 段落拼进工具返回值（位于回复之后、下一步计划之前，无任何元信息包头）。依据：强制 all-idle 门控覆盖成员的整个工作窗口，非回复消息只可能在门控激活期间到达——无需独立注入，随结果一并返回更干净（少 N 条独立历史消息、零额外投递路径）。**Esc 中断安全**（agent-loop.js `executeToolCallsSequential` 实读）：已完成的工具结果在 abort-break **之前**就已 push 进上下文——含缓冲消息的结果照常落历史，下回合可见。
    - **v1 机制留档（已废弃）**：曾以无 deliverAs 的 `pi.sendMessage`（工具执行期 agent run 恒 active → steer 分支）在工具结果之后同一回合注入独立 custom message——真实 AgentSession E2E 验证过注入位置（toolResult 之后、final assistant 之前），v2 简化后移除该路径与测试，机制知识留档于此（若未来需要工具执行期主动向 TL 递送消息可复用）。
    - **生命周期泄漏防护**：beginWait/endWait 的 try/finally 完全在 `waitWithAllIdleCheck` 内（endWait 先于 flush，两者间无 await——同步块内无 interleaved 入桶）；gate 在飞期间到达的最后一批消息（如成员 idle 前最后一报）恰好在门控打开时被 flush 携带。无 `tlWaitGate` 接线的 legacy 路径零行为变化（flush 直接跳过，测试锁定）。并发等待（并行 tool call）容忍：计数器不归零不算结束，首个打开的门控 drain 全部缓冲。
    - **fire-and-forget**：flush 投递失败（异步 reject / 同步 throw）fail-open，不影响工具结果返回（TL 可经 get_member_log 兜底）。
    - **范围**：仅 `sendToTl` 的 team-message 路径；系统通知（崩溃/拒收/压缩/清理）与 team-route 错误保持即时；批屏障期间（beginWait 之前）到达的消息仍走 S2 nextTurn（屏障静默且短暂）。
    - **接线**：`createMessageChannel` 创建并返回 `tlWaitGate`；`index.ts` 注入 `tlToolsDeps`；`SendAndWaitCtx` 新增 `pi?`/`tlWaitGate?`。
    - **测试**：gate 单测 5 例（计数/缓冲/原子 drain）；message-channel S3 3 例（缓冲不 sendMessage、gate 关闭后 nextTurn 不变、corrId 回复优先）；tl-tools 2 例（门控打开后并入结果：`[from message]` 段落顺序/零 sendMessage/无元信息/details.bufferedMessages、无接线零变化）。全量 1312 通过。

40. **临时设置（per-session settings）** — 用户要求：`/team setting` 的设置按当前 pi 会话生效，**只有 `/team resume` 恢复本团队会话时恢复**（跨 /new、跨进程）；永不写全局 settings.yaml。形态：进程内单值 overlay（`src/settings/session-settings.ts`，DeepPartial<TeamSettings>）+ 团队会话锚定的快照文件（`<sessionDir>/session-settings.yaml`，tmp+rename 原子写、fail-open）。
    - **核心不变量**：① 内存 overlay 是唯一权威；快照只是 resume 恢复通道，从不反向污染全局。② 快照只在团队会话活跃期间写入（setSessionSetting 在 activeSessionDir 置位时即时写盘）。③ resume 仅当内存为空时加载（本会话显式设置优先，S5）。④ clear/clearAll 联动清绑定快照（防「清了又复活」，S7）；binding 与团队会话生命周期联动（start → binding=dir，stop → binding=null——stop 后清除纯内存、快照冻结为最近活跃期，S6）。⑤ 失效机制：session_start reconcile（sessionId 派生信号，事件丢失免疫）+ session_shutdown 无条件清内存（双保险）；两者都只清内存、不清快照。reconcile 在会话变化时同时清 binding/activeSessionDir（防跨会话误删，审查 #1）。
    - **合并层**：`loadEffectiveSettings(rootDir)` = 磁盘全局 + overlay 深字段级补丁（两层：顶层 + autoCompact/messageCoalescing 内部字段；undefined = 不覆盖；structuredClone 隔离）。index.ts `getEffectiveSettings()` 是唯一生产入口（消费点 6 处）；member-lifecycle 的 options.settings 缺省回退也走 loadEffectiveSettings（合并感知，杜绝 R4）。**静态扫描守卫**（`src/static-scan.test.ts`）：全仓除白名单（settings.ts / session-settings.ts / setting-handler.ts）外禁止裸 `loadSettings(`，人为新增绕过 → 测试红。
    - **优先级链（不变）**：成员 YAML `model` > 团队 YAML `defaults.model` > 临时/全局 `memberModel` > follow（TL 当前模型）> 不指定。
    - **热切换说明**：memberModel/memberThinkingLevel 在成员 spawn 时解析——**仅影响之后启动的成员**（memberThinkingLevel follow 模式另取 TL 思考强度快照，见决策 #35；start_member 结果附注来源「（设置来源：临时）/（设置来源：恢复自团队会话）」，仅当 overlay 含 spawn 相关键）；autoCompact/messageCoalescing/waitTimeoutMinutes 每派发/屏障时解析——**即时生效**（getAutoCompact/getCoalescing per-dispatch）。
    - **场景表 S1-S8**：
      | 场景 | 行为 |
      |---|---|
      | S1 同进程：设临时 → /team stop → /team resume 同团队 | 内存保留（未 /new），快照不参与；设置生效 ✓ |
      | S2 同进程：设临时 → /new → /team resume 同团队 | 内存被 reconcile 清 → 从快照恢复 ✓（用户要求核心） |
      | S3 跨进程：设临时 → 退出 pi → 重启 → /team resume | 新进程内存空 → 从快照恢复 ✓（用户要求核心） |
      | S4 /new 后 /team start 新团队（非 resume） | 不加载快照 → 临时设置不生效（其他会话不受影响） |
      | S5 resume 前本会话已显式设过临时设置 | 内存非空 → 保留内存，不加载快照（本会话最新意图优先） |
      | S6 活跃期改临时 → stop → /new → resume | 快照为最近活跃期状态 → 恢复该状态（stop 后改的纯内存，随 /new 失效） |
      | S7 设临时 → ⑦清除全部 → resume | 内存+快照均已清 → 不恢复（防复活） |
      | S8 团队 A 活跃期设临时 → 团队 B 活跃期改设置 | 各团队快照独立（按 sessionDir）→ 各自 resume 恢复各自状态 |
    - **生命周期表（九场景）**：
      | 场景 | 内存 overlay | 快照文件 |
      |---|---|---|
      | /new（reason:new） | reconcile 清空（sessionId 变化） | 保留 |
      | /fork | 同上（新 sessionId） | 保留 |
      | /resume（pi 会话恢复） | 同上 | 保留 |
      | /team stop | 保留（此后变更纯内存，S6） | 保留最近活跃期（binding=null） |
      | /team resume | 内存空 → 加载目标会话快照（S2/S3/S5），isSnapshotRestored 置位 | 读 |
      | /team start（非 resume） | 保留（同 sessionId）或已清（异） | 不读（S4） |
      | /team delete | 不变 | 随会话目录删除 |
      | 进程退出（session_shutdown） | clearSessionSettingsMemory 无条件清空 | 保留（跨进程 resume，S3） |
      | 扩展 reload | 模块状态重置（同新进程） | 保留 |
    - **UI（阶段 4）**：/team setting 顶层作用域开关（●仅当前会话（临时）/ 全局，一次 select 往返切换重显菜单，默认临时）；五项子菜单「当前值」恒显示 merge 后生效值 + [临时] 徽标；⑦ 清除全部（仅 overlay 非空时显示）= 内存+快照双清（S7）；模型项在团队 YAML 指定 model 时附注「此设置不生效」；通知按场景附注（活跃期含 resume 恢复提示 / 会话外含重启失效提示）；sessionId 不可用 → 临时入口禁用（fail-open 强制全局）。临时作用域子菜单**字段级 pin**（审查 #1 修复）：persist 经 diffOverlayPatch 只写与全局不同的字段（undefined = 跟随全局；diff 空 → 解除 pin），未触及字段不烘焙（全局后续变更可传播），清除不留幻影 pin。
    - **可观测性（阶段 5）**：start_member 结果附注「（设置来源：临时）」/「（设置来源：恢复自团队会话）」（仅 overlay 含 spawn 相关键 memberModel/memberThinkingLevel/**allowPeerMessaging**；isSnapshotRestored 由 loadSessionSettingsSnapshot 成功应用时置位，随 overlay 清空动作复位）。
    - **测试**：全量 1410 通过（阶段 1-5，含审查回归 4 轮）；文档记录见 DESIGN.md §27。

41. **成员互发消息开关（allowPeerMessaging，P1-P4）** — 需求：设置控制是否允许 member 之间互发；禁用时 member 只能回复 TL。四层四阶段方案（详见 DESIGN.md §28）：
    - **P1 设置数据层**：`TeamSettings.allowPeerMessaging?: boolean`（DEFAULT 显式 `true` = 允许，现状全互连拓扑）；`src/settings/resolve-peer-messaging.ts` 纯函数 resolver（`=== false → "tl-only"`，fail-open 异常→allowed）+ 导出 `PeerMessagingMode` 共享词汇；`sanitizeSnapshotData` 登记该键（未登记则 `/team resume` 静默丢失）；近似意图非法值（如引号包裹字符串）console.warn 一次/文件路径防意图被静默吞掉。
    - **P2 路由强制层（禁令实际生效点）**：`src/channel/router.ts` 单点拦截——`from ∈ memberSet ∧ (to="all" ∨ memberSet.has(to)) ∧ !isPeerMessagingAllowed()`（per-route resolver，getCoalescing 同构即时生效；缺省=恒允许 fail-open）；`from="tl"` 豁免为最高优先级红线（TL 派发/广播照常）、`to="tl"` 分支先行 return（成员→TL 与 corr 回复链不受影响）、unknown 目标语义不混写；拦截点在 coalescer/压缩 pending 上游（零入队）。覆盖双进队路径（team_send_message 工具 + assistant 正文 `<team-message>` 标签备份——同经 messageQueue→route()）。`onPeerBlocked`：TL 即时 team-route ⚠ 通知 + sender 改道回执（`dispatchPromptTextToMember`，锚定改道指引；per-from 上限 3 次防刷屏；crashed/stopped 静默放弃）。**D6 加固**：event-handler tool 路径 `teamMsg.from` 三处交叉校验统一以真实 memberName 为准（防御纵深）。
    - **P3 成员体验层（spawn 快照）**：`TEAM_PEER_MESSAGING = peerMessaging ?? "allowed"` env（member-process/member-lifecycle 推导，仅 tl-only 写字段，与 model/thinking 管线同构；auto-restart 复用已存 config）；`member.ts` tl-only 态：validTargets 收缩 `["tl"]`（to=all 同禁——all 分支只广播成员不含 TL，放行即 n-1 条互发通道）、工具/to 描述/拒绝文案两态、系统提示词删名册行（防凭空构造成员名）/换交流行/删讨论行、强制规则（必须回复 TL）两态不变；两态文案单一事实来源 `src/prompts/member-collab-rules.ts`（D4 防漂移），**初始交付允许态输出与旧内联模板逐字节一致；决策 #43 后显式更新 golden 纳入任务边界及报告路径约束，互发语义不变**；start_member 附注仅 tl-only 态出现。
    - **P4 UI/文档**：`/team setting` 顶层「成员互发消息（当前：…）」+ 标量两段式子菜单（● 标记当前值）；消息合并子菜单在互发禁用态附 no-op 退化注记（beta F7：合并输入源枯竭）。
    - **边界声明**：本机制管消息通道拓扑，不封文件通道信息流（共享上下文/成员日志，R5）；团队 YAML 角色描述含「与 X 讨论」字样时宜同步改写（R7）；allow 态 `to:"all"` 不含 TL 的既有语义澄清见 DESIGN.md §28.5。

42. **Agent 自主会话开关（allowAgentInitiatedSessions，阶段①-⑤）** — 需求：设置控制 agent 是否可自主启动团队会话（`start_team_session`，ADR-0003）；仅禁用启动相，手动入口（`/team start`、`/team dynamic`）与运行中会话不受影响，默认开启 = 现状。双层门控单次交付（详见 DESIGN.md §29）：
    - **设置数据层（阶段①）**：`TeamSettings.allowAgentInitiatedSessions?: boolean`（DEFAULT 显式 `true` = 允许，现状向后兼容）；`src/settings/resolve-agent-session.ts` 纯函数 resolver（`=== false → 禁止`，fail-open 异常→允许——不对称论证：误允许可经菜单修正，误禁止静默剥夺 agent 委派能力更难察觉）；`sanitizeSnapshotData` 登记该键（未登记则 `/team resume` 静默丢失，验收第一项）；近似意图非法值（如引号包裹字符串）console.warn 一次/文件路径（复刻 #41 warn-once 模式）。
    - **L2 execute 门控（阶段②，正确性硬闸门）**：`src/tools/agent-session-tools.ts` 的 `execute()` **首步**检查（D6：先于 task 空校验与活跃校验，同函数体内同步完成无 TOCTOU）；禁用 → 拒绝文案（「请勿再次调用」抑制重试 + 手动入口/菜单重开的建设性出路）+ **零副作用**（不 bootstrap、不置 Goal、不建目录、不动 activeTools）；deps 注入 `getSettings?: () => TeamSettings`（D5：与 TlToolsDeps 同构，per-call 动态求值 late-evaluation，缺省/异常 fail-open）；`stop_team_session` 完全不动（与开关正交）。
    - **L1 可见性门控（阶段③，禁用语义完备性层）**：`enforceSessionToolVisibility` 新增 `startTeamSessionVisible?: boolean`（D8 具体入参非泛型，调用点字面 boolean 经合并层每回合求值）——统一不变式（D3）：可见性 ⇔ 开关值、与会话状态无关；disabled ⇒ 两分支（会话活跃/无会话）结束均不在 activeTools（发现即移除，陈旧列表重注入再移除），enabled ⇒ 补回（E8 往返下一回合边界即恢复，含无会话分支）；补回/移除只经 setActiveTools，registerTools 永不为它触发（F1 加载时注册既成事实，注册缺失属加载层缺陷不静默补注册）；E9 已知窗口（启动即禁用 → 首回合前短暂 active，暴露面为零，L2 兜底结构性无害）记录于模块注释。F2 效果：disabled 时工具与 promptSnippet/promptGuidelines 同步从系统提示消失（pi 按 activeTools 收集 prompt 表面）——**不补 promptGuidelines 禁用态说明**（两面皆无价值）。
    - **UI（阶段④）**：`/team setting` 顶层「Agent 自主团队会话（当前：…）」插在成员互发消息之后 + 标量两段式子菜单（● 标记当前值），经 `persistFor` 作用域分流（临时字段级 pin / 全局 settings.yaml，决策 #40 机制）；⑦ 清除全部经通用机制覆盖该键。
    - **语义边界**：仅影响启动相——运行中的 agent 会话不终止（E4）、`stop_team_session` 不受影响（收尾是安全方向，正交）、`/team resume` 不受影响（E5）、prose 建议不受拦截（agent 可建议用户手动入口）；成员进程结构性无关（TEAM_ROLE 早退，零改动）；白名单正交（start_team_session 在白名单中的存在意义是活跃会话内重入友好错误）；禁用态 LLM 幻觉调用非活跃工具 → pi 短路报晦涩 Tool not found——接受为已知残差（F2 消除诱导源后概率进一步下降）。
    - **红线与演进空间**：开关逻辑绝不进入共享 `bootstrapDynamicSession`/`startSession` 无差别拦截（守护测试锁定：禁用态 /team dynamic 正常开会 + 对照组 L2 仍拒绝）——两者同时服务用户路径与 agent 路径；bootstrap 第三层加固（origin==="agent" 分支内检查）不做（YAGNI，假想调用方 + 塞检查进共享 bootstrap 的失败模式恰是红线防的事故类别），概念留档「gate 跟随 origin 而非调用方」（DESIGN.md §29.6），未来出现第三个 agent-origin 调用方时再评估；三态 confirm 演进空间以注释/ADR 留档（真到三态时新增键 + 迁移，waitTimeoutMinutes 先例）。
    - **测试**：新增 39 例（resolver 8 + settings 5 + 快照 3 + L2 7 + L1 7 + 红线守护 1 + 菜单 8，TDD 先红后绿）；文档记录见 DESIGN.md §29。

43. **任务派发边界协议（目标与非目标）** — 针对 Member 发散与越界，采用提示词双侧约束，不增加工具参数或运行时关键词校验：
    - `src/prompts/task-dispatch-protocol.ts` 单一来源：每个 `tasks[].content` 明确**目标、非目标、修改范围、验收标准**，首次、补派、返工一致；简单任务可用短句，非目标须针对本次任务。三种 TL 模式（预定义、dynamic 两阶段、agent-initiated 两阶段）与 `team_send_and_wait.promptGuidelines` 共用。
    - 范围包含测试与报告产出；只读任务默认不写文件，需要报告落盘时须明确允许路径。实现范围未知时先派只读侦察。长详情仍引用独立任务文件，消息保留四项摘要，不将任务详情塞进 `.shared-context.md` 或仅放在 `nextSteps`。
    - Member 两种互发模式共用边界规则：范围外只报告；必要扩围先说明阻塞原因与最小范围，带 corr 回复 TL 后**结束当前回合等待明确授权**（避免 all-idle 等待死锁）；角色职责/共享上下文/同伴建议不自动授权扩围。TL 核对用户目标与约束后明确批准或拒绝，批准时重述四项边界。
    - 验收后回报结果、实际修改文件与验证结果，结束当前任务，不追加优化；**不停止成员进程**。既有无条件「报告必须写文件」指引同步收窄为授权路径，golden 显式更新。
    - 本机制是行为引导，不是文件权限隔离，也不保证模型绝不越界。接口、消息路由、等待门控与运行时守卫不变；详见 DESIGN.md §30。

44. **TL 编排辅助工具放行（ask_user_question / todo）** — 团队会话白名单此前只含团队管理工具与只读/文档工具，两件第三方编排辅助工具被硬阻断：`ask_user_question`（`@juicesharp/rpiv-ask-user-question`，结构化问卷）与 `todo`（`@juicesharp/rpiv-todo`，任务清单）。两者均不写项目/工作区文件（todo 状态为进程内 per-session + 会话分支回放；ask_user_question 仅 UI 交互，其 external-editor 功能只在系统临时目录 `os.tmpdir()` 建临时文件、用后清理），属于编排/沟通而非「亲自做 Member 的工作」，因此：
    - **两阶段白名单均放行**（`DESIGN_PHASE_WHITELIST` + `EXECUTION_PHASE_WHITELIST`）。设计阶段同样放行：结构化提问与设计流程跟踪不触碰代码工作，「设计阶段禁止代码工作」的意图不受影响。
    - **加入 `tl-read-guard.ts` 的 `MANAGEMENT_TOOLS`**：不消耗派发前预算、sticky 拦截期间仍可用——TL 先建 4 条 todo 再派发是正确行为，不能被守卫拦下。
    - **不做提示词/README 推广（用户裁决）**：第三方工具与本扩展相互独立，发现性由工具自身的 promptSnippet/promptGuidelines 承担（pi 按 activeTools 自动注入）——本扩展的预定义提示词、dynamic 设计/执行两阶段提示词与 README 均不列举这两件工具（负例测试锁定，防无意回写）。
    - **agent 来源会话不受影响**（已旁路白名单）；未安装对应插件时白名单条目为惰性（工具不存在，无行为）。测试：index.test.ts 双阶段放行 + 守卫预算不消耗 + sticky 期可用 + 预定义提示词负例；tl-read-guard.test.ts 显式豁免用例；dynamic-mode.test.ts 两阶段负例。

45. **团队定义云同步（ADR-0008，阶段 1–5 已交付 + 进行中反馈）** — `teams/` 目录自身作为 git 工作区，与用户手工创建的**私有**远端仓库双向同步；`/team sync` 一条命令走完「先算（只读）→ 再问（零改动）→ 最后改（一次落盘）」。要点：
    - **不自动合并**：文件级三方比较（git blob id 令牌，含属性/换行过滤）→ 真值表 13 行；冲突按形态给三个或两个选项；「两边都留」= 本机版本继续 + 云端版本导入为新团队（唯一名、内部 `name` 改写、过校验、随同步传播）。
    - **提交树以云端树为基**（`read-tree` → 精确路径增删 → `write-tree` → `commit-tree` 双父）；全程不执行 `merge`（实测：单父会孤儿化本地历史；`merge -s ours` 会删掉云端独有文件）。
    - **产物离开 `teams/`**：归档到 `<rootDir>/sync-conflicts/`（命名 = 路径安全化 + 原路径短哈希 + 时间戳，同秒不同路径不撞名；覆盖前留档；写失败即中止）；`/team list`、下一轮同步、云端都看不到它。
    - **配置独立**：`<rootDir>/sync.yaml`（机器级，不进临时设置/快照）；拒绝任何内嵌密码的地址；`maskRemoteUrl` 展示脱敏。
    - **允许的唯一中间态**：「本地已提交未推送」（摘要标注 + 修法，重跑收敛）；其余失败一律回滚到「未做任何改动」（文件回滚日志 + 新建留档清除 + 引用不动）。
    - **启动提醒**：`session_start`（成员进程早退之后）挂载 `detect.ts`——进程级一次 latch、`reload` 跳过、处理器同步返回（网络在自捕获游离 promise + 硬超时；pi 0.83.0 确实 `await` 该处理链）、只报「云端有 N 个提交」、暂态静默 / 持久缺陷提示一次、非 TUI 静默降级。
    - **静态守卫**：`src/static-scan-child-process.test.ts` 白名单（`sync/git-runner.ts`、`process/member-process.ts`、`setup/member-lifecycle.ts`、`tools/tl-tools.ts`）——同步模块必须经统一 git 执行器；既有 `loadSettings` 守卫保持绿（同步模块零 `loadSettings` 调用）。

46. **成员浮窗总览页（决策 #52 起改为色块时间轴；原图标轨迹只作历史）** — `alt+t` 每次打开默认总览，显式 `overview/member(name)` 页面身份，不伪造成员 tab。总览按名册稳定排序，↑↓/PgUp/PgDn/Home/End 选择成员、Enter 进入会话，←→ 在总览与成员页间循环；总览不执行单成员发送/中断/压缩，ctrl+b 全员中断仍可用。**总览形态（现行）**：刻度行占正文第一行（右端「现在」，空闲冻结时改成该时刻并写 `停在 N 分钟前`）、成员行数 = 正文高度 − 1（`timelineCapacity` 单点供渲染/可见行/PgUp·PgDn/选择跟随）、每行 `标记+名称+状态词(6/4 列)+占用(4 格条+百分比=12 列)+时间轴`、lane 起点只由宽度决定；颜色与词表见决策 #52 与 DESIGN.md §17。上下文仍用水平占用条和百分比，null/未知显示中性点条加 `?`、失败旧值加 `~`、停止/崩溃显示 `—`。每块/每工具调用一条记录，不逐 delta 追加。压缩历史只认成员侧 compaction_start、成功 get_state.isCompacting=true，或孤立结束携带成功 `result.summary`；控制面 compacting 同时用于 stats 预检占位，绝不能据此写压缩历史。总览通过只读 isCompacting 区分真实压缩和预检。无开始依据且无成功结果的 compaction_end 不补造记录，真实压缩失败仍按开始记录更新。`member-overview-store.ts` 每成员 64 条环形缓冲（容量不变）并保存 P1 时间轴证据；关联索引同步淘汰，不保留正文/参数；`index.ts` 在会话期持续采集，浮窗关闭不清空，stop/shutdown 清空，resume 不从磁盘重建（从零观测 = 斜纹）。创建成员捕获 sessionId 与 handle 身份，旧来源显示事件不进入新总览；包装成功 start（含 auto-restart）发出显示专用 process_started。总览只读取可见成员，固定总览标签+当前成员水平窗口，窄屏保留选择反馈。stats 打开时立即查询，轮询结束 5 秒后再排，最多四路，关闭/换句柄后不写回。删除浮窗全员状态汇总行，notice/newBelow 迁到提示行，常规 chrome 8→7，小高度退化为选中成员摘要+退出提示。外部 team-status-widget（仍用 emoji）、控制面与派发规则不改。**被取代并已删除**：新在左图标序列、最多 20 图标、`(N)` 隐藏计数、无刻度行、emoji 图标、单字徽标（连同 `buildOverviewTrail`/`buildOverviewLines` 与它们的 62 条用例）。详见 `docs/design-member-inspector-overview.md`（§7.5 列被取代裁决）与 DESIGN.md §17；`src/index-overview.test.ts` 覆盖会话级接线。

47. **会话切换提示：常驻状态声明 + 有界进入通知 + 退场一致性（决策 #24 的进场侧对偶，阶段 0–4 收口）** — 长对话里执行 `/team start` 后，TL 常继续像普通编码助手一样自己读代码分析而不派发。核查发现进场侧与退场侧不对称：退场侧有一次性权威横幅（决策 #24，措辞权威化后经真实端到端验证生效），进场侧既没有「切换事件」也没有任何权威声明——团队提示词每回合都在注入，但整段话没有一句压过历史惯性（且系统提示词正文不落会话历史，模型只能看到历史里的自身行为）。两层结构：**声明**回答「我现在是什么角色」（每回合都在），**通知**回答「切换刚刚发生」（有界）。完整设计、判定表、生命周期与限制见 DESIGN.md §34。不加新状态机、不改守卫阈值、不改可见性/上限策略、不新增模型调用：
   - **常驻状态声明**（`src/prompts/session-transition-notice.ts` 的 `buildTeamStateDeclaration`，单一事实来源）：置于团队提示词块**标题之后、第一动作协议之前**（`index.ts` 预定义团队块；`dynamic-mode.ts` 两阶段各自对应变体）。三变体：`predefined` 与 `execution` **逐字节一致**（同工具面同派发协议，两份文案只会漂移，测试 `toBe` 锁定）；`design` 独立（含确认门：用户明确确认前不要注册/启动/派发——否则提示模型越过自家硬门；设计态不渲染团队名：此时名字可能尚未指定，而真实名已由动态提示词的 `### 当前团队：X` 行渲染，不重复）。agent 自主会话（`start_team_session`）**不注入**（agent 自己发起、已知情）。注入位置刻意不动（仍在系统提示词末尾、同一条通道），以便把任何实测收益归因于措辞而非位置；`Record<>` 派发使未来新增变体成为编译错误，`??` 回退保证未知运行时值不会在提示词组装中抛错（抛错会丢掉整段团队提示词）。
   - **文案纪律（审查修订）**：历史断言必须双重限定——只针对 ①**进入本会话之前**的记录，②**与本提示冲突**的做法；不得声称「历史里所有自分析记录都发生在进入之前」（同一团队会话内有设计阶段合法 read、`.md` 写入、resume 恢复的历史，绝对化断言为假，会导致模型整段折扣提示）。它是授权声明，不是事实断言；并去掉「一律」等绝对量词。
   - **第一动作协议改写为一条有序链**：`write_shared_context` → `start_member`（`/team start` 只写定义不启动进程）→ `team_send_and_wait` 派发。旧版同一条规则里出现两个「你的第一个工具调用必须是…」（共享上下文 vs 派发）且完全漏掉 `start_member`，直接派发必命中「目标成员不存在或未启动」，等于让模型先吃一次错误。保留 1-2 文件例外与运行时威慑说明。
   - **`write_shared_context` 加入 `tl-read-guard.ts` 的 `MANAGEMENT_TOOLS`**（正确性修复）：它曾是非管理工具，粘滞态下会被拦截，而 `start_member` 在共享上下文写入前被硬门控——协议的三个步骤会互相锁死，TL 唯一出路只剩回复用户。现在不消耗派发前预算、sticky 期间仍可用（测试锁定）。
   - **阶段 1（已交付）：进场消息级通知** — `src/prompts/session-transition-notice.ts` 新增 `buildSessionEntryNotice`（dispatch/design 两变体文案）+ `decideEntryNotice`（纯判定：`inject`/`stop`/`none`）+ 常量 `SESSION_ENTRY_NOTICE_CUSTOM_TYPE = "team-session-notice"`、`SESSION_ENTRY_NOTICE_MAX_TURNS = 2`。`before_agent_start` 命中时把通知作为 `message` 返回，与团队提示词**共同**返回（不是替换）；pi 将其映射为 user 角色、位置在用户消息**之后**（不重写用户原话），并持久化为 `custom_message` 会话条目（请求级断言：`src/index-session-entry.agent-session.test.ts`，真实 pi AgentSession 夹具，同时锁定「`/team start` 本身零模型请求」）。判定顺序：会话不活跃 → `none`（与退场横幅结构性互斥）；计数耗尽 → `none`；`/team resume` 恢复横幅在场 → `none`（不叠加更具体的一次性横幅）；已运转（共享上下文已写 **且** 至少一个成员已启动）→ `stop`（清零提前停止）；否则 `inject` 并递减。
   - **生命周期六条动作（武装 1 + 不武装 2 + 清零 3）**：`/team start` 置 2（`start-handler`）；用户来源的 `bootstrapDynamicSession` 置 2（`origin === "agent"` 不置位——自主会话由 agent 自己发起，告知「你刚进入」是噪音）；`teardownTeamSession` 无条件清零；`session_start(reason:"new")` 清零；陈旧会话清理（`entries.length <= 1` 且会话活跃）清零。`/team resume` 刻意不置位（恢复横幅已覆盖且更具体）。通知构建包**局部** try/catch：失败 → 本次不注入、计数不减、一次 `console.warn`（团队提示词照常注入，不因通知失败整体丢失）。
   - **文案纪律**：首行声明来源（「不是用户输入 / 不要回复本条」）；声明权威并按「进入之前」+「与本提示冲突」限定历史；给出有序动作链（dispatch）或确认门（design，不含执行态派发链）；保留 1-2 文件例外与「闲聊不强行派发」例外。`decideEntryNotice` 按阶段在**注入时**求值变体。
   - **退场侧痕迹判定已计入通知（最小修复，从阶段 2 前拉）**：`index.ts` 的 `historyHasTeamTraces` 改用 `TEAM_TRACE_CUSTOM_TYPES = {team-message, SESSION_ENTRY_NOTICE_CUSTOM_TYPE}`（常量从 prompt 模块导入，不硬编码——硬编码字符串会静默失效）。理由：「进入 → 只讨论、一次团队工具都没调 → /team stop」是本需求最典型的会话形态，若不认通知，退场横幅会在这最需要它的场景被抑制。
   - **阶段 2（已交付）：退场侧一致性** — 横幅新增**条件式**交叉引用（「若历史里出现过以「【系统通知｜团队会话状态】」开头的系统通知，它同样已失效」——「以…开头」避免引号内再嵌锚点、也不重复「系统通知」）：锚点必须是历史里**真实存在**的串（通知首行前缀常量 `SESSION_ENTRY_NOTICE_ANCHOR`，转述句模型在历史里搜不到），且横幅正文**不得出现**内部标识符 `team-session-notice`（断言锁定）；条件式因为 `/team resume` 等路径可能从未注入过通知，无条件断言是假的。互斥不变式：进入通知要求 `session.active`、退场横幅要求 `!session.active`，同一 `before_agent_start` 内判定——运行时用例只断言「活跃→只有通知 / stop 后→只有横幅」，**结构半边由 `decideEntryNotice({sessionActive:false, remaining:2}) === "none"` 单独锁定**（teardown 也清零计数，故运行时观察无法区分两个原因）。退场和恢复通知现在与进场通知使用同一消息通道，见 DESIGN.md §34.5；不再向系统前缀重复写入。
   - **阶段 4（已交付）：文档 + 静态守卫** — DESIGN.md §34 完整章节（两层结构、判定表、生命周期、退场一致性、限制）；本决策条目补齐理由与未做项；Source Map 登记新模块/测试与守卫。静态守卫（`src/static-scan.test.ts`）扫描 `index.ts`（退场横幅）+ `src/prompts/*.ts`（全部提示词模块）的绝对化历史断言。**判定 = 四特征同句**：历史名词（历史/记录）+ 量词（所有/全部/一切/都/均/一律/无一例外）+ 断言谓词（发生在/发生于/属于/视作）+ 进入范围词（进入/切换）——只按「历史 + 量词」共现会误报合法文案（「历史里的所有做法都属于普通模式」「所有历史记录均由 extension 维护」），零豁免下误报会变成「必须改对文本」。排除 `*.test.ts`；**零文件级豁免**（退场横幅句缺进入范围词，本就不命中）；命中即改写文案，正确做法不是加白名单。**范围取舍**：不扩到 `src/tools/*.ts`（工具描述/拒绝文案不做历史断言）与 `orchestration-playbook.md`（方法论）；合法措辞与历史断言同形，扩面会让守卫变噪音。切句边界为 。！？、**；**、换行（分号两侧是两个独立断言）→ 跨行绝对断言可能漏报，属「宁漏报不误报」的刻意取舍；**已知残留**：句内跨逗号共现仍可能误报，命中即人工复核，不细分到逗号（短句切分既易组合出特征、也易漏掉真正的长句断言）。
   - **为何用消息而非改写用户输入 / 即时投递**：`before_agent_start` 返回 `message` 是两版 pi（0.83.0 / 1.5.0）都支持的唯一形态，落在用户消息**之后**且不改写原话；`input` 事件加前缀会永久改写输入（进入 transcript / 复制 / fork），无参 `sendMessage` 在流式期间会 steer 打断当前回答、且消费时无法判断会话是否仍活跃；`event.messageType` 在 0.83.0 不存在，故**不依赖**它区分提醒回合。
   - **用户裁决（本轮定稿，改动前需重新确认）**：进入通知上限**最多 2 回合**（团队运转即提前停止，`SESSION_ENTRY_NOTICE_MAX_TURNS = 2`）；通知 **`display: false`**（用户不可见，不进聊天记录；改为不可见前逐一实读 pi 0.83.0 / 1.5.0 dist 确认三件事——仍进模型上下文（`convertToLlm` 的 custom → user 不读 display）、仍持久化为 `custom_message`（`message_end` 恒调 `appendCustomMessageEntry`，痕迹判定与退场横幅依赖它）、TUI 不渲染（`addMessageToChat` 的 `if (message.display)` 闸门 + 历史回放同样按 display 过滤）；端到端证据见 `src/index-session-entry.agent-session.test.ts`（含第 2、3 回合 replay 断言）；**人工核验方式**：会话条目 JSONL 中该条 `customType = "team-session-notice"` 且 `display: false`）；**阶段 3（流式窗口覆盖）不做**；**不收紧** 1-2 文件例外（守卫阈值仍为 3）。
   - **已知限制**：流式窗口（M1）未覆盖——`/team start` 在流式输出中执行时该回合已被 arm 的 prompt 走 steer/followUp，系统提示词不重建，通知顺延到下一回合（损害有界、自我修复）；覆盖需改写输入或打断当前回答，属条件触发的阶段 3（用户裁定不做）。纯文本自分析（不调工具直接给结论）任何提醒与守卫都触达不到，只能靠人工抽样判定。有效性证据来自退场侧同形先例，进场侧仍待真实模型抽样（闲聊/纯问答/「先别动」负例）。
   - **动态执行阶段的 dispatch 变体实际不可达（防御性保留）**：`start_member` 硬门控要求共享上下文已写入，成功即同时满足「已运转」→ 判定先返回 `stop`；`handle` 只在 teardown 清除，单会话内成员计数单调不减。
   - **附带修订**：AGENTS.md 决策 #17 与 DESIGN.md §10 的管理工具清单同步补充 `write_shared_context`（与守卫实现一致，防后人按旧说明改回去）。
   - **进场通知的 `details` 同时是旧会话的兜底指针**（决策 #56）：`custom_message` 的 `details` 里已带 `kind:"session-entry"` + `teamName` + `sessionId`，因此升级前开过的会话也能被 `findTeamSessionPointers` 读出候选——这也是「旧会话不做启动扫描」的前提。

48. **TL「亲自分析限制」可配置 + 可关闭（决策 #48，阶段 1–5 收口）** — 需求：运行时有两个把「TL 别自己埋头干活」强制的限制器（执行阶段派发前 sticky 拦截默认每回合 3 次；动态团队设计阶段 read 每 4 次软提醒），数字写死在源码里、设置里看不到也改不了。本决策把它暴露为**一个设置项**，并保证「提示词说的 = 运行时做的」与「拦截文案指的入口 = 菜单里真的存在」。完整语义、提示词三态、菜单容量策略、排障判别表与发布检查清单见 DESIGN.md §35。
    - **形态**：`tlSelfWorkGuard?: { enabled, threshold }`（DEFAULT `{true, 3}` = 改造前行为，缺省即现状）；内部三处校验同闭区间 `[2, Number.MAX_SAFE_INTEGER]`（`settings.ts` 解析 / 快照 `sanitizeSnapshotData` / 菜单输入）——上界存在的理由：`1e30` 等价于「永不拦截」，静默接受＝静默放宽约束。
    - **覆盖范围**：总开关**同时**覆盖两个按阶段互斥的限制器（关闭后不计数、不拦截、不弹通知、不留状态栏）；**次数只作用于执行阶段**，设计阶段节奏固定 `DESIGN_READ_GUARD_THRESHOLD = 4`（不提供第二个数字）。
    - **生效与失败方向**：`agent_start`（回合边界）解析并 `configure()`——当前回合仍按旧值；解析包 try/catch（工具调用事件抛错会阻断每次工具调用），**异常回默认（开启 + 默认次数）**，绝不保留上一次配置（上一次若是关闭，保留＝异常期间约束保持关闭，与 resolver 方向相反）。`configure()`：同状态不重置计数，**由关变开清零计数并清 sticky**（关闭期间不计数）；`enabled` fail-safe（只认字面 `false`），非法 `threshold` 回默认。
    - **提示词一致性**：`buildFirstActionProtocolPrompt({enabled, threshold})`（参数必填）；关闭态删掉「持续拦截」段但保留行为规则/1-2 文件例外/`start_member` 硬门控；`buildDynamicModePrompt` 的 `selfWorkGuard` **必填**（禁止默认值冒充真实配置），设计阶段「每 4 次」句按开关条件化（关闭 → 「读取次数不受提醒限制。」，同段前句「有频率提醒」一并条件化）；agent 自主会话提示词不含任何「会拦截」措辞（回归锁）。
    - **菜单与指针契约**：顶层项名固定为 `TL 亲自分析限制（当前：开启 · 每回合 3 次）`/`（当前：关闭）`，位置在「消息合并」之后、「成员互发消息」之前；**项名必须保留该短语前缀**——守卫拦截文案、豁免清单与首次拦截通知都按 `/team setting →「TL 亲自分析限制」` 引用，改名即死指针。子菜单：开关 / 每回合允许次数 / 恢复默认次数（保留开关状态）；四处通知统一含「下一回合生效（当前回合仍按旧值）」。容量：顶层当前 11 项（临时覆盖时 12 项）、最长标签约 74 列、整屏约 14 行，**再新增任何顶层项必须先迁 `scrollSelect`**。
    - **明确不做**：不改粘滞行为模型（不做「只拦一次」或「只警告」中间档）；不改计数口径与解锁时机（调用派发工具即解锁，而非派发成功）；不给设计阶段单独的次数设置；不加团队级/成员级粒度；`.md` 读取永不计数（既有安全阀）；agent 自主会话不受影响。
    - **残余限制**：设置读取异常期间菜单显示磁盘值（可能为「关闭」）而运行时按「开启 + 3」工作——两者短暂不一致，属「误拦响亮、误放宽安静」的既定取舍（方案 §4.6）；次数调到极大不等于关闭（仍会计数与状态栏警示）。
    - **发布口径**（详见 DESIGN.md §35.8）：`57c60db`（`write_shared_context` 豁免修复）先进 `origin/main`；**阶段 2、3、4 必须同一版本**（只发其一会出现「设置生效但提示词仍写超过 3 次」或反向）；发布说明提示「升级后重启 pi 进程」（`/reload` 能否加载改动后 TS 未验证）。

49. **成员重启：默认尝试续接 + `fresh` 干净重启 + 归档 + 只删归档的清理入口** — 背景：成员重启此前是一个盲区——重复调用 `start_member` 会起第二个同名进程；「重启后上下文还在吗」只能靠猜；没有「丢弃跑偏上下文」的手段；崩溃通知不提重启。交付：默认尝试续接语义显式化（实际是否续接以启动结果实测为准）+ `fresh` + 可恢复归档 + `/team clean` + 可发现性文案与文档。
    - **重复启动保护（阶段 1）**：判定只看**进程句柄自身的状态**（不看成员操作状态表——它可能残留已停止成员的条目；不看进程管理器——崩溃循环冻结会把仍在运行的成员报成错误态）：`running` → 拒绝（附 PID + 三条出路）；`stopped + PID 非空` → 拒绝（正在停止中——把 stop 与 start 放进同一条消息并行执行时必现）；其余放行。两层：`start_member` 工具层（早于共享上下文门控与 `buildMemberConfig`，**命中零副作用**）+ `createAndRegisterMember` 顶部结构性兜底（早于操作状态重置，`/team resume` 同样受保护）。并发安全靠**同步段**：检查 → 建目录 → 登记句柄 → `start()` 的同步前缀（spawn 后立即置 running）之间不得插入 `await`。
    - **归档布局与语义（阶段 2）**：`<团队会话目录>/.member-resets/<成员>/<YYYYMMDD-HHMMSS[-n]>/`，保持相对路径与原文件名（恢复 = 一次普通移动）；归档根与成员目录**同级**——扩展的续接探测是递归的，留在成员目录内（哪怕改后缀）仍会被当成「有历史」，同级是**结构性**排除。归档用**同步文件 API**且**先于启动**；任何错误只进 `failed`，**不阻断启动**（这一次的干净由配置层的 `fresh` 保证：fresh 优先于自动探测与显式 `resume: true`，`resume: false` 保持「≡ 未指定」）。被否替代：幂等成功（抹掉事实）、自动先停再起（未授权破坏）、自动保留上限/按时间过期（静默删除不可逆证据）、不归档直接删、归档放系统临时目录（跨盘移动失败 + 系统清理）、`fresh` 顺便删归档或 `delete --archives`（把不可逆动作塞进别处）。
    - **清理入口（阶段 3）**：`/team clean [团队名]` = 唯一只删归档的入口（三段式：只读扫描 → 预览 + 确认「删除后不可恢复」→ 逐条删除 + 汇总）；**会话进行中也允许**（不碰任何活数据）；无归档时只提示一句、不弹确认。扫描为**有界深度**（`.member-resets` 相对 `sessions/` 最多 4 层，覆盖两种标准形状与「成员名含一个分隔符」产生的非标准层级），**上限内完备**：每个时间戳形状目录要么可删、要么进 `skipped` 报告（含非标准层级，此时不说「没有可清理的归档」）——无静默漏见；更深的归档根不在扫描范围（已知限制）。只删**形状完全匹配**的目录，符号链接/不合规时间戳/`<数据目录>/sessions` 之外的路径一律跳过并报告；删除前用 `lstat` + `realpath` 复核（父目录被换成链接也拦得住），空父目录顺手清理、非空保留。默认覆盖所有团队（不按 cwd 过滤）+ 可选团队名。
    - **可发现性（阶段 4，只报事实）**：工具说明/指引写明默认**尝试**续接（实际结果以附注为准）与 `fresh` 边界；启动结果附**会话事实**——启动前扫目录 + 仅当「未 fresh 且有文件」时启动后查一次 `get_state`（3s，失败不阻断）：`已续接（历史 N 条）` / `⚠ 未续接（查到 0 条，必须是告警语）` / `无法确认（查询失败）` / `全新会话（无历史）` / `全新会话（已归档 N 个 → 路径）` / `⚠ 未能归档 M 个`；**请求了续接 ≠ 续接成功**（扩展递归扫、pi 只扫顶层，两者不一致会说假话）；`stop_member` 仅在确有会话文件时追加保留/续接提示；崩溃通知追加「重启方式」一句；两处系统提示词（预定义 / dynamic 执行阶段）从各自硬编码副本改为注入 `src/prompts/member-restart-guidance.ts` 的同一常量（三类可判定重启理由 + 默认尝试续接 + `fresh` 代价与边界），工具清单行补 `fresh?`；`/team resume` 横幅改为条件式（不再断言「完整上下文已保留」）；agent 自主会话提示词**不注入**（已很长，工具说明已覆盖）。
    - **不变式**（E1-E10，均有测试覆盖）：守卫先于归档；归档先于启动；归档同步执行；归档失败不阻断；配置层 `fresh` 优先于自动探测；被拒绝的调用零副作用；结构性守卫早于操作状态重置；`hasSessionFiles` 导出位置不变（三处整模块替身依赖它）；`/team clean` 只删形状合规且真实路径位于 `sessions/` 内的归档；**派发失败绝不留下「工作中」**。
    - **向已停止成员派发不再卡死（阶段 5，三层）**：① 工具层 `team_send_and_wait` 入队前校验显式目标（句柄存在且非 running → 立即拒绝，零副作用）；② 发送层 `dispatchPromptTextToMember` 派发前检查（明确非运行 → 不写「工作中」+ 通知未送达 + 标记等待失败；覆盖广播/合并包 flush/压缩补发）；③ 发送抛错时把「工作中」**恢复为写入前的值**（比较后写，不覆盖进程退出写入的真实状态）。句柄不存在（从未启动）与查询依赖未接线均保持旧行为（fail-open）。
    - **文档**：DESIGN.md §5（`/team clean`）/§6（`start_member` / `stop_member`）/§12（自动重启关闭 + 重启语义）/§13（归档布局与清理）+ README 工具表/特性行 + AGENTS 命令表/工具表/Source Map + `docs/adr/0004` 增量说明。

50. **动态 / 自主团队命名（决策 #50，阶段 1–6 收口）** — 动态团队与 agent 自主会话此前一律叫 `_dynamic_<ts>`，状态栏/`/team status`/`/team resume`/成员提示词里都是时间戳。本决策给团队一个可读名字。完整语义、改名事务 14 个编号步骤（`rename-team.ts` Step 1-14，8-10 为目录搬迁一组）、恢复自愈与限制见 DESIGN.md §36；不可逆裁决的论证见 `docs/adr/0009-dynamic-team-naming.md`。
    - **一个名字（数据模型）**：`TeamDefinition.name` 仍是唯一权威（不新增 `displayName`、不新增清单字段、`manifest.version` 不变）；用户可见名 = 清单名 = `TEAM_NAME` = 目录名，目录为 `sessions/<团队名>/<sessionId>/`。未命名 = 名字仍是兜底名 `_dynamic_<ts>`（命名规则要求首字符为字母/数字，用户不可能构造），**不需要新增状态字段**。
    - **命名规则**（`src/team/team-name.ts`，纯逻辑）：NFC → trim → 连续空白折 `-` → 白名单（中文/其他语言字母/十进制数字/`-`/`_`）→ 首尾必须字母或数字 → **最多 20 显示列**（中文按 2 列，与状态栏标题预算 `min(20, 宽度/4)` 对齐）→ 拒绝 Windows 保留设备名；**不做 NFKC**（不静默改字），拒绝时回显具体原因 + 规则全文；`describeTeamNameRules()` 单一来源。
    - **改名窗口**：活跃 ∧ 动态会话 ∧ `dynamicPhase === "design"` ∧ 无 running 成员（防御纵深）。冻结点是**启动成员**（`start_member`）：成员的 `TEAM_NAME`、绝对共享上下文路径、`--session-dir` 与已下发提示词在 spawn 时固化；注册成员（`add_dynamic_member`）不影响。阶段在第一个成员**成功启动**时翻为 execution 并写入清单（resume 从清单恢复），因此**崩溃/停止成员不会重新打开窗口**（工具先判阶段，返回 `phase-execution`）；唯一不被阻断的成员相关失败是 `start_member` 启动失败（阶段未翻转）。执行阶段仍可调用工具，但会被拒绝并说明真实原因与出路（结束会话后重开、启动成员前命名）。幂等（同名 → moved=false）、撞名（预定义团队，大小写不敏感）与目标目录已存在一律零副作用。
    - **事务顺序**（`src/session/rename-team.ts`）：校验 → 搬目录（`sessions/<旧>/<sessionId>` → `sessions/<新>/<sessionId>`，收拾空父目录）→ 内存改名（保留 sessionId/startedAt/origin/sharedContextWritten/成员表）→ 清单写入（`syncActiveManifest` 返回 boolean；失败回滚目录+内存，回滚也失败 → `partial`）→ `onTeamRenamed` 钩子（重绑临时设置目录 + 刷新状态栏；**目录已搬的所有路径都触发**）→ 共享上下文 stub 条件重写。拒绝码：`inactive` / `not-dynamic` / `phase-execution` / `member-running` / `invalid` / `taken` / `io` / `partial`。
    - **共享上下文 stub 判定是结构化的**：以旧团队名 + stub 结构（标题/自动创建警示/四个占位章节，**仅成员名册块允许变化**；description 行允许 resume 漂移）判定，不拿当前团队状态做整文件逐字节比对（bootstrap 时 0 成员生成，之后 `add_dynamic_member` 只改名册）。结果枚举 `rewritten / not-stub / missing / undecidable / write-failed` 如实返回，TL 写过的内容逐字节不动、附注重新 `write_shared_context`。
    - **两条入口**：agent 入口 `start_team_session({task, teamName?})` 创建即命名，名字非法/撞名/缺省 → 兜底名照常开会并在结果说明原因（任务委派优先）；用户入口 `/team dynamic` **不接受名字参数**（用户已确认不需要，多余参数忽略），启动通知提示「可以告诉 TL 你希望的团队名称」，由 TL 在设计阶段调用 `set_team_name` 改名。
    - **工具与接线**：`set_team_name` 是**模式工具**（与 `add_dynamic_member` 同生命周期：bootstrap / `/team resume` 注册并激活；**不改变 9 个会话工具**，`SESSION_TOOL_NAMES` 不变）；两阶段白名单都放行（执行阶段放行是为让拒绝理由来自工具而非泛化白名单错误）；`tl-read-guard` 的 `MANAGEMENT_TOOLS` 与 `EXEMPT_ACTIONS_LINE` 同步（双向不变式）；`teardown` 与 `index` 的三个清理集合移除（`_shutdownToRemove` / `_freshToRemove` / teardown toRemove），`TEAM_TRACE_TOOL_NAMES` 登记。
    - **显示与提示**：状态栏对兜底名显示「未命名团队」（`UNNAMED_TEAM_DISPLAY`），0 成员设计行也显示名字；widget 的 `getTeamName` getter 每次 `refresh()` 只读一次并同时用于渲染去重键与标题；`/team status` 与 `/team resume` 仍显示真实名。命名是**建议**、不是开工条件（不做硬门控，提示词不得写「不命名会被拦截」）；一次性提醒只在「未命名动态会话的首个 `add_dynamic_member`」出现。
    - **恢复自愈**：`/team resume` 以**目录名**为权威团队名——目录名与清单 `teamName` 不一致时打警告、按目录名恢复（成员路径/临时设置快照路径随之正确），恢复后的清单就地修正；匹配也接受目录名。
    - **明确不做**：不改 `/team delete`（仍以 YAML 团队定义为入口，不清理动态会话目录）；不加 `/team dynamic <名字>` 参数；不做执行阶段改名（需要时唯一可行路线是 ADR-0009 的方案 B）；无数据迁移（旧 `_dynamic_*` 会话按未命名处理）。
    - **测试与守卫**：命名规则矩阵/列宽/保留名/合成名不变量；事务成功/幂等/7 类拒绝零副作用/失败注入回滚/partial 重绑；stub 结构判定（名册变化、description 漂移、TL 内容不动、不可读）；resume 注册激活 + 自愈 + 改名后临时设置经 stop→resume 仍生效；白名单/守卫/清理集合；提示词结构断言 + 负例锁（无硬门控措辞、阶段 E 枚举与 playbook 模板一致防漂移）。

51. **团队会话输入框的流动渐变边框（决策 #51，阶段 1–3 收口）** — 团队会话期间输入框上下两条横线由本扩展着色。它曾经是「按宽度等分 6 段、段间硬切、逐行重建」的静态彩条，且长输入出现滚动提示时整条退化成单色。现在它是**逐列着色的平滑渐变，并按时间缓慢流动**：主题 6 段色经 OKLCH 排序去重成色环，**固定 48 字符一圈、每字符一个颜色**（约 4.8 秒一圈、每秒推进 10 个字符）。完整机制、参数、成本实测、生命周期、关闭方式、边界与待真机验收清单见 DESIGN.md §37。
    - **只换颜色不动字符**（阶段 1）：`paintBorderLine` 从基类渲染结果剥色后逐字符上色（`─` 取渐变、其余字符取 accent），同色相邻字符合并为一段，行尾补 `\x1b[39m`（不发射 `\x1b[0m`，不污染同行其它属性）。宽度、光标、自动补全、滚动提示天然不受影响；上边框恒为 `lines[0]`，下边框从末尾向上找「仅由边框字符组成且含至少一个 `─`」的行（补全行在边框之后，绝不能盲改最后一行）。
    - **bash 模式交回 pi**：`isBashModeText` 等价上游 `text.trimStart().startsWith("!")`（只扫前导空白，O(1) 不复制），命中即返回基类结果——边框保持 pi 的 `bashMode` 单色提示。判定与颜色都以 pi 为单一事实来源，本扩展不另读一份 `bashMode` 主题色。
    - **颜色数学独立成纯模块**（阶段 2）：`border-gradient.ts` 解析 `theme.getFgAnsi` 的 `38;2`/`38;5` 为 RGB，自实现 Ottosson 的 sRGB↔OKLab/OKLCH 矩阵（与 pi-tui `oklab.js` 同源）；256 色量化逐行复刻 pi-tui `colors.js`（6×6×6 立方 + 24 级灰阶 + 加权距离 + 灰度仅用于极差 <10 的近中性色），保证与 pi 自身观感一致。**锚点先预处理再插值**：6 个主题语义色转 OKLCH → 按色相排序 → **OKLab ΔE < 0.02 去重并保留高彩度者**（`prepareAnchors`；只看色相会把同色相的暗红/亮红误并；接缝同规则；去重后少于 3 枚 ⇒ 回退为平均 L/C/色相派生的 6 枚等间距环，避免整条单色；内置 1.5.x 主题 `accent` ≡ `syntaxType` ⇒ 6→5）→ **OKLCH 内线性插值**（不是 smoothstep：长周期下会让锚点停驻；不是逐通道 sRGB：长色相腿会穿过灰段），色相沿排序方向单调推进（末段 +360° 继续上行，不回折），转回 sRGB 时越界**只降彩度**（保 L 与色相，浅色主题不会被裁暗）。**空间周期固定 48 字符**（`CYCLE_CHARS`；16 是 16 字符标签的尺度，铺到 120 列边框等于 15 色相圈/行）：同一相位下列 0 与列 48 同色、列 24 不同，宽 96 与宽 200 的前两周期逐字节相同，120 列实测 **2.208–2.771 色相圈/行**、**单列 ΔE 0.054–0.090**（内置 dark；`syntaxType = accent` 变体 0.050–0.085、合成锚点集 0.048–0.061）、真彩 48 种颜色且相邻列不同色；256 色量化后 **18–21 种颜色 / 46–55 段、最长同色段 6–7 列**（量化合并，见 §37.4）。以上为 **1440 相位扫描包络**，相位 0 单值见 §37.4 表。旧版 32 色标量化与 16 字符周期均已取消。锚点每次渲染现读（无缓存 → 换主题立即生效）；取色与发射共用 `getColorMode()`，不混模式；解析失败的锚点回中性灰 `#888`。
    - **流动与心跳**（阶段 3）：颜色是时间的纯函数（`phase = (now / CYCLE_MS) % 1`），所以「流动」只需有人请求重绘。`border-animator.ts` 提供**进程级单例**心跳（100ms = 10 fps：由「每帧恰好 1 字符」反推——10 字符/秒 × 0.1s；`unref` 不持事件循环），全部编辑器实例共享一个定时器（pi 每次会话新建实例且从不销毁旧实例，实例自带定时器会泄漏）。**看门狗**：连续 `>1000ms` 没有真实渲染（编辑器被别的扩展替换、或被 selector/对话框占位）就只跳过请求、不销毁定时器，任意一次真实渲染立即恢复——浮窗（overlay）不卸载编辑器，因此不会触发暂停（已知成本，见 §37）。
    - **生命周期与关闭**：心跳只在团队会话期间运行——`setTeamMode(active)` 同步 `animator.setActive(active && borderAnimationEnabled())`；`/team stop` 与 `session_shutdown`（含 `/reload`）先 `setTeamMode(false)` 再换回默认编辑器（顺序有接线测试锁定）。环境变量 `TOP_NOTCH_TEAM_BORDER_ANIMATION=0|false|off` 关闭动效（保留静态渐变，不创建定时器）；不提供 `/team setting` 菜单开关（顶层菜单容量阈值，已裁决）。
    - **bash × 心跳不变式**：bash 分支位于 `noteRendered()` 之后、上色之前——心跳照常请求重绘（看门狗保持喂食），但两行输出恒定 ⇒ 终端按行差分零字节写出；删掉 `!` 后下一帧自然恢复渐变（相位按当前时间接上，不从零开始），无需额外状态机。
    - **fail-open**：取锚点/上色的整段包 `try/catch`，且「先算完两条线再赋值」——`theme.getFgAnsi` 对未知色名会 throw，而 pi 的 `render` 循环没有边界保护，异常会直接 `process.exit(1)`；失败时保留基类渲染（不上色）而不是留下半着色帧。
    - **成本与帧率裁决**（本机实测：仓库 pin 的 pi-coding-agent **内置 dark 主题**、16→**48 字符周期 + OKLCH**、每字符一色、10 fps；字节用 `Buffer.byteLength(…, "utf8")` 计——**不是** `String.length`，`─` 是 3 字节，按字符计会低估真彩约 10%、256 色约 21%）：120 列真彩 **5168–5198 B/帧 ⇒ 50.5–50.8 KB/s**（相位 0：5174 B ⇒ 50.5）、256 色 **1718–1928 B ⇒ 16.8–18.8 KB/s**（相位 0：1834 B ⇒ 17.9）；200 列真彩 **8612–8650 B ⇒ 84.1–84.5 KB/s**（相位 0：8624 B ⇒ 84.2）、256 色 **2892–3208 B ⇒ 28.2–31.3 KB/s**（相位 0：3004 B ⇒ 29.3）；区间为 1440 相位包络（80ms 帧下 200 列真彩 105.6 KB/s，降到 100ms 后约 −20%）。`syntaxType = accent` 变体（模拟 1.5.x 内置主题，ΔE 去重 6→5、无恒定色段）为 120 列真彩 5170–5204 B/帧 ⇒ 50.5–50.8 KB/s、200 列 8616–8658 B/帧 ⇒ 84.1–84.6 KB/s（相位 0：5182 / 8638 B）。**着色成本**：2×120 列 **25.9 µs/帧**（4 步 gamut 二分 + 按列号余数缓存 + 两行共用 painter）；20 步二分且不缓存时实测 149.7 µs/帧（审查机 532 µs）。**上色增量**（`render()` 对基类）：**0.051 ms/帧**（短输入）/ **0.085 ms/帧**（8000 行历史）。`CYCLE_MS = CYCLE_CHARS / CHARS_PER_SECOND = 4800ms`（4.8 秒一圈），`FRAME_MS = 1000 / CHARS_PER_SECOND = 100`（每帧恰好 1 字符），三者关系有单测锁定。**帧间隔 100ms 的由来**：相位由时间驱动（10 字符/秒），100ms 下每帧恰好 1 字符，滚动仍均匀；这是仍均匀的最粗采样。**「≥160 列回退 32 色标」已考虑并否决**（宽屏正是需要每字符一色的场景）。上色增量 0.051 ms/帧（短输入）、0.085 ms/帧（8000 行历史；CPU 非瓶颈，字节才是）。真机会话 CPU 与字节率、鼠标选择/tmux/SSH 观感待用户验收（清单见 DESIGN.md §37.7）。

52. **总览色块时间轴 + 三字状态词 + 颜色表（决策 #52，阶段 1–4 收口）** — 成员浮窗总览页从「每成员一行 emoji 图标序列」改为**共享时间轴的色块网格**：纵轴成员、横轴时间，**同一列在所有行代表同一时间段**（旧的图标序列无法表达「何时 / 多久 / 是否并行」）。完整契约与预算表见 DESIGN.md §17，被取代的旧裁决清单见 `docs/design-member-inspector-overview.md` §7.5。
    - **数据层（P1，`member-overview-store.ts`）**：`OverviewAction` 增 `at`（到达时刻）与 `endedAt`（离开 active 时写一次）；直接以终态追加的记录（complete / crashed / stopped / 补记压缩）`endedAt === at`，让三类点事件各占一格；时间戳走**全局单调钳制**（`lastStamp = max(lastStamp, clock())`），回拨时事件压到当前瞬间、跨成员顺序不颠倒。新增 `getTimelineInfo`（`knownFrom` = 首次观测 / 截断后 = 最老保留记录；`truncated`；`turns` 闭合回合上限 16；`openTurnStart`）与 `getLastActivityAt`（供冻结锚点，成员移除不降水位）。时钟可注入（`{ clock }`），生产用 `Date.now`。进程死亡后迟到的 `agent_start` **不复活**成员（只认 `process_start`/`process_started`）。
    - **纯函数层（P2）**：`member-overview-palette.ts`（语义 → ANSI 三层回退：主题 token → 固定 RGB 真彩/256 → 基础 16 色 → 无色；`mode:"none"` 不发色，16 色只在模式无法识别时启用）、`member-overview-badge.ts`（11 状态 × 2 档词表：3 字/6 列与 2 字/4 列，单一事实来源；`TIER_MIN_LANE = {3:20, 2:14}`；状态词判定「控制面 → 阶段 → 等待中/工作中」）、`member-overview-timeline.ts`（步长 `{1,2,3,5}` 秒里选使 `格数×步长` 最接近 180 s 的一档、并列取更小；`cell(k) = [anchor−(格数−1−k)·step, anchor−(格数−2−k)·step)`（半开区间）即**最右格起点 = anchor**、「现在」落在该格内（`anchor ≤ now < anchor+step`）、右端刻度标「现在」；空闲超窗冻结 `anchor = floor(lastActivityAt/step)·step` + `frozenAt`；一列一格、单遍落格，**候选按优先级排序后先到先占、占满即停**；字形 `█` 段首/`▓` 续块、压缩 `█`/`▒`、`!` 崩溃、`-` 停止、`·` 回合结束、`▁` 忙碌静默、`░` 未观测、空格空闲；同色相邻合并、行尾仅一个 `\x1b[39m`、绝不发 `\x1b[0m`；刻度行每 10 列一份 `HH:MM:SS`、右端「现在」；`?` 图例 9 类、放不下从右删整项；D 级兜底 = 2 字状态 + 最近记录色块（每记录一个 `█`、无轴、无 `(N)`、零 emoji））。**格内优先级**：崩溃 > 停止 > 压缩 > 工具失败 > 写入 > 读取 > 其他工具 > 输出 > 思考 > 回合结束 > 忙碌静默 > 空闲 > 未观测。`OpClass` 共 **13 类**：方案正文 11 类 + `failed`（失败色需要可断言的类）+ `idle`（空白字形，保持 `paintLane()` 全函数）。
    - **接线层（P3）**：总览正文 = `buildTimelineLines`（轴占首正文行、成员行 = 正文高度 − 1）；显示签名 = `timelineSignature`（档位 + 窗口 anchor + 行数据，首帧播种，行与锚点都不变 → 0 重绘）；推进定时器按格边界对齐（`timelineStepFor` 只读宽度、不收集行），只在浮窗打开且停在总览页时存在，离开/`close()` 立即清除并 `unref()`；冻结时底栏前缀 `停在 N 分钟前`；`?`（经 `decodeCommandChar`）就地切换颜色说明，不新增行；行首状态词用 `statusClass` 上色，与色带同源。
    - **诚实性（P4 重划）**：未观测（`knownFrom` 之前）画 `░`，观测到但无记录画空白，二者不互相冒充；**时间轴上起点在窗口右缘之后的记录不画**（回拨残留在未来的戳不会堆成「刚刚爆发」），起点在窗内的区间画到右缘；NaN/±Infinity/负数时间戳丢弃，不产生 NaN 列号；`/resume`/`/reload` 后从零观测，不复活旧历史。
    - **命令键协议**：`?` 这类命令键也必须经解码（决策 #14 字符路径纪律）。`decodeCommandChar` 在 `decodePrintableKey` 之上补两件事：接受 kitty `:<event>` 后缀（pi 请求 flags=7，按键形如 `CSI 47;2:1u`）并**拒绝事件类型 3（release）**；把「Shift + 基础符号」归一（`/` → `?`），**kitty 与 xterm modifyOtherKeys 同一假设**（`CSI 47;2u` 与 `CSI 27;2;47~` 都是 `?`），字母/ctrl/alt 不改写。
    - **能力与成本**：`timelineCapacity(height, inner)` 是容量唯一来源（渲染、可见行收集、PgUp/PgDn、选择跟随四处同源；24 行终端 = 轴 + 12 成员）；24 成员 × 64 记录、inner 178、真彩单帧 **12 206 B**，20 帧中位数 **1.63 ms/帧（无色）/ 2.20 ms/帧（真彩）**（空闲机；并行负载下 3.9–11.4 ms/帧），同数据下被替换的图标轨迹为 **3.38 ms/帧**；每帧行收集 1 次，定时器不收集行、零 RPC。
    - **已知限制**：无派发时刻数据源（`等待中` 只能推断）；7 类色相是实测上限（压缩不占色相、`failed` 与崩溃同色相）；无跨会话回放；纯文本自分析落在「回合在跑」的细横条；16 色非正常路径；3 字状态不细分工具；**冻结提示的分钟数不自走**（签名不变就不重绘，只在下次其它原因重绘时更新）；同格合并丢精确历史（进成员页）；D 级按记录数而非时间，未来戳在 D 级仍会出现；**命令键忽略 kitty alternate（shifted）码位**（`CSI 49:33;2u` 取基础码位 `49`；今天无可见差异，下一次加「Shift + 数字/符号」类命令键时必须处理）。
    - **台账**：`buildOverviewTrail`/`buildOverviewLines`/`ICONS`/`MAX_TRAIL_ICONS`/`actionTotal`/`currentAction` 与 62 条用例已删除；`OverviewRow.actionCount`/`started`、`MemberInspectorDeps.getActionCount`/`getStartedMembers`、`MemberOverviewStore.getActionCount`、`index.ts` 的 `overviewStarted` 同批删除。不要按旧设计改回去。

53. **闲置成员自动释放（自动休眠 + 派发时唤醒，决策 #53，阶段 1–3 收口）** — 成员干完活空闲后进程一直常驻（每成员进程树约 60–220 MB）。本决策给它加自动休眠：空闲超过阈值且**确实没有在途工作**时结束成员进程；派发任务时自动拉起并续接会话。完整语义、失败矩阵、显示词面与手工验收见 DESIGN.md §38；ADR 见 `docs/adr/0010-idle-member-release.md`。
    - **状态表示**：不新增运行状态——休眠成员的运行状态就是 `stopped`（进程确实没了），另有纯状态登记表 `src/process/member-sleep.ts`（disposition 五态 `running/released/releasing/waking/dead`、空闲计时、outbox、失败计数、单飞 promise）。显示/等待/统计沿用 stopped 的正确行为，只补**词面**。
    - **判定**（单一入口 `src/process/idle-release.ts`）：11 条同步前置条件（会话活跃 / 开关 / 名册与句柄 / disposition=running / ops=idle / 无未闭合 corrId / 合并桶空 / 压缩积压与租约空 / 无 wait 在飞 / 失败计数 < 2 / 达阈值）+ `get_state` 权威探测（isStreaming / isCompacting / pendingMessageCount；**字段缺失=版本不支持→不释放并每会话提示一次**）+ 探测后复检。依赖未接线或任何「无法确认」一律不释放。空闲计时**事件驱动**（`agent_end`/`agent_settled` 盖章、**仅白名单活动事件**清零、60s 扫描兜底；RPC 响应与周期性 `extension_ui_request`（实测空闲时约每 2s 一次）以及未知事件都不算活动——否则计时被每秒级重置，阈值永远达不到）。
    - **释放**：句柄 `stop()`（不用 `manager.stop()`，保留释放窗口内的崩溃可见性）→ `StopOutcome`；`exited=false` 不标记休眠；异常退出不标记 + 一条通知；正常退出标记休眠、清单只清 pid（保留 startedMembers）、每会话首次提示。SIGKILL 升级判据只看进程自身 `exitCode/signalCode`（`child.killed` 在 SIGTERM 成功后就为 true，会变成死代码），并允许对「句柄已 stopped 但进程可能仍在退出」的成员再次发信号。
    - **唤醒**：工具层在批屏障**之前**并行唤醒显式目标（≤3，失败整批拒绝零副作用；顺序：唤醒→屏障→corrId→入队→等待）；发送层在 `dispatchWithAutoCompact` 第一行 + `dispatchPromptToMember` 拦截休眠/释放中/唤醒中的接收者 → outbox + 后台唤醒（同步返回，不阻塞队列）。单飞 + 配置重建 + `--session <绝对路径>` 续接 + `get_state` 就绪/续接校验（路径不一致/条数倒退 → 如实通知，不算失败）+ 20s 预算与迟到回收（**收养账本**：完成/收养的句柄不得被迟到回调停掉）+ 会话身份/epoch 复核。成功同一 tick 内原子取走 outbox 并 FIFO 重放（在显示刷新之前），此后「已提交」判定让新消息直接派发。失败：一条通知（60s 合并）+ outbox 结算未送达 + 状态回滚 + 失败计数。
    - **人工路径**：`start_member` 打到休眠成员 = 唤醒且 `manual: true`（**跳过耗尽守卫**，否则人工恢复被自己堵死）；`fresh:true` / `stop_member` 后再 `start_member` 是另两条明路，三处文案都必须写出；`stop_member` 打到休眠成员视为成功并清登记。耗尽后仅停止**自动**唤醒。
    - **设置**：`idleRelease: { enabled: true, idleMinutes: 30 }`（阶段 3 起默认开启；1–1440，0/小数不接受）。`/team setting` 顶层第 11 项（「等待上限」之后）——**再新增顶层项必须先迁 `scrollSelect`**；子菜单：开关 / 空闲阈值 / 恢复默认（保留开关状态）。临时作用域字段级 pin；读取异常与非法值 → **不释放**（保守方向，与「放开能力」类开关相反）；关闭 = 与升级前逐字节一致（零探测/零 RPC/零消息，定时器空转 `unref`）。
    - **显示词面**（四处 + 状态栏）：状态栏 💤（无百分比、轮询跳过、与 ⏹ 区分）、浮窗总览「休眠中/休眠」（复用 idle 色）、`/team status`「💤 休眠（空闲 N 分钟）」、`list_members`/`wait_and_get_member_status`「休眠（…无需 start_member）」；均不得出现「已停止」；显示依赖抛错 fail-open。
    - **可观测性**：成功路径零 TL 消息；失败/未续接/释放中崩溃各一条 `team-route`；意外分支一行 `console.warn`；`TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG=1` → 每次释放/唤醒决策一行到 stderr。
    - **发布口径**：默认值与成员生命周期都变了，**升级后必须重启 `pi` 进程**（`/reload` 重新加载改动的 TS 未验证）；新默认只对重启后新开的团队会话生效。
    - **明确不做**：不回收 TL 进程；不改 `/team resume` 语义（休眠成员会被重启，内存回高位）；不做保热 K、休眠跨 resume 保留、休眠日志读取、统计（阶段 4）；不冻结进程（SIGSTOP 不释放内存）。

54. **团队工具网关默认开启（固定 `team` 入口，前缀缓存不随模式切换失效）** — 上一轮把网关做成可选原型（默认关闭、`TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE=1` 开），实际跑起来从未生效：最近 60 个会话里 22 次自主团队会话全部是直连工具名调用，环境里也没有该变量。用真实 pi 0.83 `AgentSession` 夹具捕退出站请求后确认，直连形态下一次完整自主会话（`start_team_session` → `add_dynamic_member` → `set_team_name` → `stop_team_session`）**断 6 次前缀**；因此把网关改为默认。
    - **默认值与开关**：`src/tools/team-gateway-mode.ts` 的 `isTeamGatewayEnabled(env)` —— 缺省 = 开启；`TOP_NOTCH_TEAM_TEAM_GATEWAY=0|false|off`（大小写/首尾空白不敏感）退回直连工具名；旧变量 `TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE` 继续兼容（`1` 强制开、`0` 关，新变量优先）；未识别的值不改变默认（关闭必须显式，拼写错误不会静默退化成旧形态）。扩展加载时读取一次（`index.ts` 内 `createTeamGateway(...)` 条件接线）。
    - **实测（为什么值得改默认）**：同一条序列直连形态断 **6 次前缀**，网关形态 **0 次**。6 次断裂点：进入时 tools 5→17（+12 个团队工具、+7.3k 字符 snippet/guidelines）、下一回合系统提示词 +团队块、注册成员改名册、改名改团队名、退出时工具面缩回、下一回合系统提示词还原（总长 3906→13369→3906 字符）。网关形态同一序列 13 个请求的 tools（5 个，含 `team`，3221 字符）与 systemPrompt（3017 字符）逐字节一致，messages 严格追加。普通模式静态开销也更小（直连要常驻 `start_team_session` 的长描述：4454 字符）。
    - **不变量**：网关不改变授权——固定入口不是许可，`resolve()` 每次调用重新校验当前模式/会话来源/`allowAgentInitiatedSessions`/原工具 `prepareArguments` 与参数 schema，再经 `tool_call` 守卫把 `team` 解析回原工具名走原有白名单与控制面；不执行模型提供的任意工具名。会话工具可见性（决策 #21）、L1/L2 策略门控（决策 #42）与退场横幅的痕迹判定（决策 #24）均按 `team`/`team-mode-snapshot` 适配（`TEAM_TRACE_TOOL_NAMES`、`historyHasTeamTraces`）。
    - **测试形态**：`vitest.config.ts` 的 `setupFiles`（`src/test/setup-env.ts`）把 `TOP_NOTCH_TEAM_TEAM_GATEWAY` 固定为 `0`——既有 3100+ 用例继续覆盖受支持的直连路径；网关默认由 `team-gateway-mode.test.ts`（开关矩阵）、`index.test.ts`「team gateway default」（默认只注册 `team`；`=0` 时只注册 `start_team_session`）与 `index-session-entry.agent-session.test.ts`「keeps one prefix across an agent-initiated lifecycle」（请求级：0 断裂 + 严格追加 + 改名状态快照恰好一份 + 相邻快照 hash 不同）覆盖。
    - **工具结果预算（决策 #55 补）：快照追加的降级**：完整快照动辄几十 KB（实测入口快照 51 679 B：团队提示词 37.7 KB + 操作表 14 KB），而宿主的上下文压缩会把超过阈值的**工具结果**整段换成指针（本机 context-mode `REPLACE_TRIGGER_BYTES = 4096`）。因此 execute 包装先算字节：放得下 → 拼完整快照 + 记 `experimentalTeamModeHash`；放不下 → 只拼**紧凑状态行**（当前模式 + `action(参数名)` 表 + "完整状态与规则：下一回合的状态通知"）+ 记 `teamModeCompactHash`。`context` 处理器用 `latestTeamModeStateHash`（含紧凑）避免本回合内临时补快照（那会直接丢前缀缓存）；`before_agent_start` 只用 `latestTeamModeHash`（仅完整快照），所以下一回合仍会补上完整快照消息。代价：超大快照下当前回合只拿得到操作名与参数名，完整规则延后一回合。
    - **可发现性（2026-12-08 补）**：网关把 12 个工具收成一个入口后，「怎么创建一个独立子会话」这个能力从**工具定义**降级成**消息里的状态快照**——`start_team_session` 的说明只在 `before_agent_start` 追加的通知里。实测后果：`second-opinion` 技能（要求「创建一个独立子会话」，且刻意不点名插件/工具名）触发时，一次会话花了 **8 次工具调用** grep 源码才找到入口（`locate team.md` → `grep start_team_session`），另外几次直接改用 `pi -p` 子进程、根本没开团。样本统计（作者脚本扫描 `~/.pi/agent/sessions`，判定 = 工具调用名为 `start_team_session`，或 `team` 且 `action === "start_team_session"`）：网关转默认前 **17/19**、之后 **1/3**（n=3）。**归因限度（复核 P1）**：12-02 起还叠加了「成员回复 600 字符上限」这一独立变量，且模型自己的拒绝理由写的是「团队太重」「600 太短」而非「找不到入口」——这组样本只能说明该窗口内开团率下降，**不能把下降单独归给可发现性**；两条原因并存（见决策 #55）。修复只动**工具定义**这一格：`team` 的 `description` / `promptSnippet` 现在点名本网关承载 `start_team_session`（启动团队会话，成员由 `start_member` 拉起）。授权差异仍只走追加快照，因此不破坏前缀不变式——`team-gateway.test.ts` 用「授权全开 / 全关两种网关的 description + promptSnippet + promptGuidelines 逐字节相同」锁定，且夹具**真的注册一个虚拟工具**（否则授权差异不产生不同操作表，等值断言是空断言，复核 P4），并断言操作表内容不渗进工具定义。
    - **静态描述的代价（复核 P7）**：`team` 的描述与模式无关，所以禁用自主开团（`allowAgentInitiatedSessions=false`）或处于手动团队会话时，它仍然提到 `start_team_session`；L1 只移除虚拟工具的 prompt 面与 activeTools，不改 `team` 自身描述。模型可能照描述尝试一次并被 L2 拒绝（零副作用、有明确拒绝文案）。这是换取前缀不变式的既定取舍。
    - **尺寸耦合（同上补）**：普通模式快照加长后越过 3600 B，`stop_team_session` 的工具结果不再内联完整快照 → 退场回合改由 `before_agent_start` 把「普通模式快照 + 退场横幅」作为**消息**送达（同样只追加消息、前缀不变，且消息不会被宿主替换成指针，属预期降级）。`latestTeamModeHash` 查「最新」而非「任意历史出现」是刻意的：A→B→A 必须再声明一次 A，否则历史里最新的状态仍是 B。请求级用例原先断言「最后一份快照必然是改名后的团队」，实际锁的是这个尺寸边界，已改为锁契约：改名状态恰好一次、相邻快照 hash 不同、**退场后模型拿得到完整普通状态**（「当前是普通模式」+「参数定义：」都出现，且在改名状态之后）——完整状态走哪条通道是尺寸相关的，工具结果没带（`details.experimentalTeamModeHash` 缺失）时必须由快照消息送达（复核 P3：只断言「普通模式出现」时，把退场快照消息整段删掉测试仍全绿）。
    - **已知代价**：第三方扩展/白名单只能看到 `team`，不能按原工具名单独筛选；模型必须用 `team({"action":...,"args":{...}})` 间接调用（action 与参数定义由最新快照列出）；快照消息占用 token（每次状态变化追加一条，按 hash 去重，不进系统提示词）；不承诺所有提供商的缓存命中。
    - **明确不做**：不把 team 入口拆成多个固定工具（工具列表大小就等于旧形态的部分开销）；不为手动/自主会话分别配置（工具面必须全进程一致，否则进团队仍会断）；不改 `TEAM_ROLE` 早退（成员进程零影响）。

55. **成员回复能被 TL 直接看到（corrId 后继消息 + 结果字节预算 + 成员回复硬上限）** — 用户现场：“成员回复 tl 消息调用 team_send_message，但 TL 的 team_send_and_wait 好像没收到回复”。用真实会话日志核对后确认，回复**确实进了**工具结果，被两件事挡住：（a）宿主的上下文压缩把过大的工具结果整段替换——本机 context-mode 的 `REPLACE_TRIGGER_BYTES = 4096`（扫描最近 80 个会话：直连 295/629、网关 26/51 的结果被替换成「片段 + ctx_search 指针」，TL 看不到正文，多的需再调 ctx_search）；（b）`response-waiter` 「第一条匹配即消费」，成员先发的 151 字「确认收到」抢走了 corrId 槽位，真正的 2206 字结果成了 `[from message]`（该会话 TL 的下一步思考就是「The reply is truncated/empty」）。与网关无关（直连形态同样存在）。
    - **corrId 后继消息归入回复**：门控打开后，等待期缓冲里 `correlationId` 命中本次任一任务 corr 的消息按到达顺序渲染为 `[<from> reply]` 段（同一次派发的多次回报都是对这次任务的回答，不丢 A/B 段）；其余才是 `[<from> message]`，`details.bufferedMessages` 也只数后者。
    - **内联预算 + 归档**：`RESULT_INLINE_BYTE_BUDGET = 3600`（UTF-8 字节，留 ~500 B 余量）；超出时把**完整结果原文**写入 `<会话目录>/replies/replies-<时间戳>-<随机>.md`，内联每段按字节裁剪为「头 60% + 尾 40%」（`clipTextToBytes`/`truncateReplyPart`，不切码点/代理对；`truncateReplyPart` 保证输出不超预算，预算比标记还小时硬切），并附路径 + `read` 指引。**`nextSteps` 同一条预算**：不够时分给 footer 的额度会被头尾裁剪并记 `details.nextStepsTruncated`——否则「长 nextSteps / 多段」会把结果重新推过阈值（复核发现的反例），裁剪后仍有硬钳制不越界。`details.replyArchive`/`details.replyTruncated` 给结构化事实；**归档失败 → 不裁剪**（绝不静默丢内容）但记 `details.replyArchiveFailed`，此时结果可能被宿主替换。未超预算 → 零文件、逐字节不变。归档目录与成员会话同级（`hasSessionFiles` 只扫 `.jsonl`、`/team clean` 只扫 `.member-resets`，均不受影响）。
    - **成员回复硬上限 `MEMBER_REPLY_MAX_CHARS = 600`**（提示词与拒绝同源插值；**只约束 `to: "tl"`**——成员互发不影响 TL 工具结果大小，不为本次目标改变互发行为）：`team_send_message` 超限**直接拒绝发送**并给出「写文件 + 回路径/摘要」的重写指引（`details.replyTooLong`，文案含「不要重发原文」抑制死循环）；TL 派发协议同步要求成员回复克制；**`start_team_session` 的描述与 guidelines 也写明「长报告写文件 + 回复给路径与摘要」**（2026-12-08：复核类任务曾因这条上限被模型判为「拿不到报告」而放弃开团）。口径：600 汉字 ≈ 1.8 KB，**一人回复可内联全文，两人以上就可能走归档裁剪**——上限是把历史常见的 2 KB+ 降到 ~1 KB 量级，不是「多成员也能完整内联」。已知旁路：`agent_end` auto-reply（用成员最后一条 assistant 全文）与 `<team-message>` 正文备份不经此工具，长度不受限，只能由上面的预算兜底。
    - **同一条预算也约束网关的状态快照追加（决策 #54 补）**：完整快照实测 51 679 B，塞进工具结果必被宿主整段替换。放得下就拼完整快照（记完整哈希），放不下只拼紧凑状态行（当前模式 + `action(参数名)` 表）并记 `teamModeCompactHash`——`context` 处理器认它（本回合不再临时补快照，否则丢前缀缓存），`before_agent_start` 不认它（下一回合仍补完整快照消息）。
    - **corrId 字段兜底（复核 P1）**：首条回复被 waiter 消费时 `lastPendingCorrId` 会被删，成员随后的真结果只剩正文里的 `<corr:…>` 标签。`sendToTl` 在缓冲前把解析出的 corrId 写回 `msg.correlationId`，`waitWithAllIdleCheck` 再以 `extractCorrelationId(m.content)` 兜底——两层合起来才让「先确认、后结果」真正归入 `[reply]`（单测伪造 `correlationId` 会绕开这个前提）。
    - **已知限制**：预算按字节计，不感知具体宿主的压缩阈值（换宿主可能偏保守）；裁剪后的信息量取决于模型怎么写（头尾策略对「结论在中间」的长文有损）；成员被拒后需一轮重写（拒绝文案已给足重写方式）；归档文件随会话目录保留，目前无自动清理（与成员会话同生命周期）。
    - **测试**：`tl-tools-reply.test.ts`（corr 归类 + 多段不丢 + 预算/归档/失败不裁剪/小结果零变化 + 裁剪原语）、`member.test.ts`（超限拒绝/恰在上限放行）、`member-collab-rules.test.ts`（长度规则行逐字 + 同一常量）；既有 S3 旁路消息用例继续锁 `[from message]` 语义（无 corr 的缓冲不受影响）。

56. **中断团队会话的恢复提示（决策 #56，阶段 1–4 交付）** — 用户现场：「团队会话开着、机器重启后，根本不知道还能恢复」。现状是恢复能力齐备（清单 `status:"active"` 恰好等于「没干净结束、可恢复」+ `/team resume` 完整），但**没有任何发现路径**。本决策补三件东西：会话内指针（定位）、清单所有权（防误报）、双通道呈现（底栏 + 记录条目 + 模型侧一次性通知）。完整语义、判定表、通道证据、生命周期与残余风险见 DESIGN.md §39；不可逆取舍见 `docs/adr/0012-interrupted-team-session-hint.md`。
    - **不扫目录**（性能与正确性双因）：本机全量枚举 8720 个清单 **143 ms**（枚举 31 + 解析 112，每次启动都付），且按 `piSessionId` 这种非路径字段**只能读文件才能匹配**；按指针读 1–5 个清单约 0.014 ms。更关键的是「按 cwd 找最近一个 active」会猜错（本机单 cwd 最多 1638 个 active）——错误命令比不提示更糟。
    - **会话内指针（阶段 2）**：`pi.appendEntry("team-session-link", {v:1, teamName, sessionId})` 写进 pi 会话文件（`type:"custom"`，不进模型上下文、不渲染），四个写点：`/team start`、动态 bootstrap（`/team dynamic` 与 `start_team_session`）、`/team resume`（重启成员之前）、改名成功后的 `onTeamRenamed`。读取器 `findTeamSessionPointers` 只认结构化字段（`data` 与进场通知的 `details`），**不认 `role:"custom"`**（那是 `convertToLlm` 之后的形状，读不回来）；按 `sessionId` 去重取最新 `teamName`，最近 5 条、最新在前。空 `sessionId` no-op、写失败 fail-open。
    - **所有权字段（阶段 1）**：清单新增可选 `piSessionId`（`version` 保持 1）。两个实现纪律：①**不能**放进 `ManifestRuntimeContext`（`resetManifestRuntimeContext()` 整体重建该对象，`/team stop` → `/team start` 的第二个团队会话会丢身份），必须独立模块级变量；②写入用**当前值覆盖**，绝不回退旧值——否则「A 中断 → B `/team resume` → 再打开 A」会重新误报，而那条命令会 `SIGTERM` 掉 B 正在跑的成员。
    - **判定（阶段 3）**：`status !== "active"` → 不提示（用户主动结束过）；`piSessionId` 存在且 ≠ 当前 pi 会话 → 不提示（已被别的会话恢复走）；所有权缺失（旧清单）→ 提示（无法判断按可恢复处理）。触发点只挂 `session_start`，reason ∈ `{startup, resume}`——CLI 恢复（`pi --session`）的 reason 是 **`startup`**，只判 `resume` 会漏主场景；`new`/`fork`/`reload`/非 TUI（`-p`/json/rpc）一律零提示。**不设进程级一次性开关**（同一进程内先 `/resume` 到 X 再 `/resume` 到 Y 会漏），去重放在记录条目的签名上。
    - **呈现双通道**：底栏（键 `team-resume-hint`）只放最短且永远可执行的命令（`/team resume --all`，精确到会话号的命令只在条目里，避免窄终端截断后复制到坏命令）；记录条目是 `type:"custom"` + **加载期注册**的 `registerEntryRenderer`（在 `session_start` 里注册就晚了——启动历史回放已经画完），单条给 `/team resume <会话号> --all`，多条列 3 条 + 「另有 N 个更早的会话」（N=候选−3，只覆盖 5 条读取窗口）。文案纪律：说「没有执行 `/team stop` 就中断」，不说崩溃/意外终止；不承诺上下文完整恢复；不断言成员进程已停止；有存活成员 pid 时多加一句「另一个 pi 窗口」的警告。
    - **底栏寿命 = 一次性提醒（用户回合即失效）**：底栏是启动时的提醒，不是常驻徽标——用户开启一轮对话（`before_agent_start`）就说明不打算恢复（或已看过），提示必须消失；否则不恢复的用户除了 `/team stop`（会话都没在跑，想不到）与退出 pi 之外没有清除通道（`/reload` 会连扩展 UI 状态一起重置，但属开发动作），会一直挂在底栏。实现：`session_start` 的 `setFooter` 置模块级「已呈现」标记，清除统一经 `clearInterruptedHintFooter`（复用给 `onSessionStart` / `onSessionEnd` / `session_shutdown` 三处无条件清点），只在确实呈现过时发一次 `setStatus(key, undefined)`（每次调用都触发底栏重绘，普通回合不该白付）。**清除顺序是先清 UI、后复位标记**：`setStatus` 抛错时标记保留，下一回合重试——失败方向必须是「多清一次」而不是「放弃清」；呈现方向相反（先置标记再写 UI：`setStatus` 先改状态再渲染，渲染抛错时提示已呈现，标记必须为 true 才会被下回合清掉）。历史记录条目保留——那是记录，不是催促。
    - **成本口径**：主路径 1 次直读；改名回退最多列 **32** 个团队目录且命中即停（最坏 1+32 次小 json，实测 <1 ms；本机 696 目录全扫约 9.5 ms/指针，与「启动不扫目录」矛盾）。读上限 `MAX_HINT_POINTERS_READ = 5`，展示上限 `MAX_LISTED_SESSIONS = 3`，两个数刻意不合并。
    - **模型侧一次性通知（阶段 4）**：`session_start` 的检测经 `onDetected` 旁路回调武装 `teamCtx.interruptedNoticePending`（同一份检测、零额外读盘）；`before_agent_start` 优先级链 **退场横幅 → 中断提示 → 恢复横幅 → 进场通知**：退场横幅或中断提示命中时会**清掉后续标记**（`interruptedNoticePending` / `resumedFrom` / `entryNoticeTurnsRemaining`）；进场通知不走标记清理，而是由 `decideEntryNotice` 的 `hasResumeBanner` 在本回合抑制（恢复横幅在场则不叠加）。中断提示注入三条件同时满足（标记仍在 ∧ 此刻真不活跃 ∧ 历史确有团队痕迹）。`display:false`，不进 `TEAM_TRACE_CUSTOM_TYPES`（否则给退场横幅多开一个触发源）。文案首行声明来源 + 「不要回复本条」，不写死任何错误字符串（网关与直连报错形态不同）。
    - **失败方向全 fail-open**：清单读不到/损坏、指针读不到、渲染失败、`appendEntry` 抛错、检测整体抛错（`session_start` 有外层 try/catch，抛错会打断 pi 的会话初始化链）都只等于「这次不提示」。
    - **明确不做**：不自动恢复、不弹阻塞确认框；不加「忽略/关闭」入口（会撞决策 #48 的顶层菜单容量约束，文案已给「忽略即可」）；不提示 `/fork` 出来的会话；不做进程所有权协议（`ownerPid` + 释放时间）：pid 会复用、跨平台无稳定做法，收益是「多一句警告」，已用 `memberPids` 存活探测降级措辞代替；不为旧会话做启动扫描（只能靠进场通知兜底，覆盖不到就接受不提示）。
    - **发布口径**：功能行为变了（新增提示与一次性通知），且扩展是 TS 源码——**升级后必须重启 `pi` 进程**（`/reload` 能否重新加载改动的 TS 未验证）。

57. **等待门控改为事件驱动的「全员停下」（决策 #57，阶段 1–4 已交付，方案 `plan-team-send-and-wait-immediate`）** — 用户现场：`team_send_and_wait` 在所有成员都结束后仍固定多等 9–12 秒。根因是旧门控用「连续 4 次 × 3 秒都看到状态表空闲」去赌 settlement window（`agent_end` 后 pi 还可能退避重试 / 压缩 / 续跑）里不会再动——既慢又只是概率正确。完整语义、判定表、预算与验收口径见 DESIGN.md §40；不可逆取舍见 `docs/adr/0013-wait-gate-quiescence.md`。
    - **两路信号 + 一条「已停」定义**：① `memberOpsStates`（working/compacting 算忙）；② `src/channel/member-run-tracker.ts` 的成员运行生命周期（`agent_start` 起、`agent_settled` / 进程退出止；`agent_end` 之后仍算活跃并置 `awaitingContinuation`，用于漏收 `agent_start` 时不误判）。已停 ⇔ 状态表不忙 **且** `isQuiescent`（`!runActive || postAnswerCompaction`）；无记录视为已停（状态表是另一路证据）。
    - **事件驱动门控（`src/channel/quiescence-gate.ts`）**：立即判一次 → 订阅「已停」翻转即重判 → 每 1 秒兜底复查（只防漏事件，不承担正确性）→ 状态已非活跃但运行仍标记活跃超 5 秒时向成员问一次 `get_state`（探针，三条件全清才算已停）。定时器 `unref`、settle 时幂等退订；deadline 返回 `{timedOut, stuckMembers}` 诊断，绝不无限挂起。
    - **D1 阈值压缩豁免**：`agent_end` 之后、`reason === "threshold"` 的压缩由 pi 以 `willRetry=false` 调用，压缩本身不会重跑本轮（前提：无排队 follow-up，见 DESIGN.md §40.10）→ 算已停；回合内压缩与 `overflow` / `manual` 仍算在跑（保守方向：宁可多等）。映射表逐行由单测锁定。
    - **D2 两个等待工具同一门控**：`team_send_and_wait` 与 `wait_and_get_member_status` 都走 `waitForAllMembersStopped`（注入 `quiescence` 时用新门控；未注入时保持旧 4×3s 轮询——既有 30 处测试锁定兜底路径不退化）。`wait_and_get_member_status` 的快速通道改为「状态表不忙 **且** 全员已停」。
    - **代回复取用**：门控正常打开（非超时）时，对未回复目标调用 `flushAutoReply` 取最后一段 assistant 文本并渲染为 `[name reply]`；取用前比对 `lastPendingCorrId === 本次 corrId`（不把上一任务的定时器文本算作本次答复）；空文本返回 null（不凭空造回答）。超时分支不取用。
    - **D4 延迟预算与验收**：最后一名成员真正停下 → 工具返回的中位 < 100 ms；仅事件缺失走探针的异常分支允许秒级（探针门限 5 秒 + 复查节奏，< 6 秒）；不含模型时延与成员实际工作时间。
    - **单一总预算（复审补丁）**：第一个 `await` 前算一次 deadline，pre-drain / 门控 / post-drain 只消费剩余时间（最坏不再是 3× 预算）；预算耗尽时门控走 `immediateOnly`（只判一次、不订阅、不建定时器）并返回超时诊断。`getSettings` 读取在 `try` 内，抛错时 `finally` 仍执行 `endWait`（`tlWaitGate` 计数不泄漏）。
    - **接线**：`index.ts` 创建进程级跟踪器；`member-lifecycle.ts` 在主事件处理器之后追加原始事件观察者（`onMemberRawEvent`，第二个 `handle.onEvent`，不影响既有注册顺序）；`index.ts` 注入 `quiescence`（探针用 `queryMemberRuntimeState`）与 `flushAutoReply`；teardown / session end / shutdown 清空跟踪表。
    - **阶段 3 补丁**：`agent_end{willRetry:true}` 不排代回复（最后一段文本是错误响应，下一次成功回合重新判定）；空文本不产生代回复（不凭空造占位内容），由「未收到回复」如实呈现；未回复原因按「是否超时 + 成员状态」区分（超时优先「等待超时，成员仍在运行」；idle →「已结束但未通过 team_send_message 回复」；crashed/stopped/无状态 → 保留「可能已停止或崩溃」）。
    - **明确不做（D3）**：不加等待调试开关（方案原稿有此条，用户裁决不实现；环境变量表也不新增任何等待调试项）。

58. **团队会话允许 TL 使用 codemode（决策 #58）** — 用户裁决：团队会话期间 TL 可以使用 `codemode`（pi 内置的 JS 脚本工具），**设计阶段与执行阶段都允许**。此前两个阶段的白名单都没有它，`tool_call` 守卫直接 block。完整语义、证据与边界见 DESIGN.md §41。
    - **放行不构成绕过**：脚本里每次 `tools.<name>()` 都经 `ctx.executeTool()`，而嵌套调用会再走一遍同一批 `tool_call` 处理器（pi 1.7+ 均有该机制；1.8.0 实读 `_executeNestedToolCall` → `runToolCall(..., beforeToolCall: (context) => this._beforeToolCall(context, parentId))`；`nested-tool-calls.js` / `codemode/tool.js` 注释均明写 hooks「apply exactly as for direct calls」）。因此白名单对嵌套调用**逐次**生效：设计阶段脚本内 `tools.bash` / `tools.edit` 照样被拦，执行阶段 `tools.ctx_execute` / `mcp` 照样被拦，`.md` 扩展名检查与 `.shared-context.md` 重定向照旧；沙箱无 fs / 网络 / 定时器，脚本不能再开脚本。
    - **拦截的两层语义（独立复核修正）**：扩展 API 层被 block **不 reject**，返回 `isError: true`；但 codemode 的 `toScriptValue()` 把它转成脚本内**抛错**（`execute.js`），未捕获即**中断整个脚本**（已执行调用不回滚）。所以脚本里的「被拦后继续」必须自己 `try/catch` / `Promise.allSettled`，设计阶段「第 4 次 read 被拦→再调一次即放行」在脚本内需重跑脚本或脚本内重试。
    - **不豁免预派发预算**：`codemode` 不进 `MANAGEMENT_TOOLS`——脚本里读代码/跑命令就是「亲自分析」，与直接调用同等计数；嵌套调用本身也逐次计数（设计阶段 read 软提醒同理），一个脚本不会变成免检通道。派发（含脚本内调用 `team_send_and_wait`）后照常解锁。
    - **提示词只改设计阶段**：设计阶段提示词的「你只能做的操作」清单逐条列举本阶段允许的工具，加 `✅ codemode` 一行：脚本定位是「过滤/汇总输出、减少往返」与「每次调用同过白名单、绕不过本阶段限制」，并写明**被拦的调用会抛错**（与运行时事实一致）；**不写「批量 read」**（独立复核修正：那正是 read 软限制要抑制的行为，且第 4 次嵌套 read 会抛错中断脚本）。执行阶段提示词不列举通用工具，因此不加，也不推广脚本化分析。
    - **已知边界**：`models.classify` / `models.generateImages` 不经工具调用，白名单管不到（只把脚本内容发往已配置凭证的 provider，不读写项目文件）；codemode 需在 pi 侧启用（`defaultTools` / `--tools +codemode`），未启用时条目惰性；旧运行时（pi 0.83.0）没有 codemode，白名单条目惰性；`codemode.mode:"only"` 下团队工具只能脚本调用，脚本内派发同样解锁。
    - **测试**：`src/index.test.ts` 两阶段 × 嵌套调用 × 预算/sticky 6 例；`src/session/tl-read-guard.test.ts` 豁免矩阵（codemode 不豁免）；`src/prompts/dynamic-mode.test.ts` 设计阶段清单、抛错说明与「无批量 read」负例。**覆盖结构**：删白名单两条后 3 红 3 绿——绿的三例锁「嵌套与直接同判」不变式；pi 层路由无仓库测试可覆盖（devDep 0.83.0），只能靠一次性探针与 dist 实读。


## Dependency Injection Pattern

The codebase uses an explicit Dependency Injection (DI) pattern to decouple modules and enable testability. Every subsystem receives its dependencies through a typed interface, rather than importing them directly.

| DI Interface | Module | Dependencies |
|-------------|--------|-------------|
| `TlToolsDeps` | `tools/tl-tools.ts` | `pi`, `manager`, `responseWaiter`, `memberOpsStates`, `lastPendingCorrId`, `messageQueue`, `createMember?`, `buildMemberConfig?`, `getMemberLog?`, `isDynamicSession?`, `addMemberToSession?`, `onDynamicMemberAdded?`, `onDynamicPhaseTransition?`, `getAutoCompact?`, `getSettings?`, `getHandle?`, `autoCompact?`, `tlWaitGate?`, `getSleepDisposition?`, `ensureAwake?`（`{manual}` 透传）, `onMemberStarted?`, `onMemberStopped?`, `getSleepReleasedAt?`（决策 #53）, `quiescence?` / `flushAutoReply?`（决策 #57：事件驱动「已停」信号 + 代回复取用） |
| `MemberLifecycleDeps` | `setup/member-lifecycle.ts` | `pi`, `memberOpsStates`, `messageQueue`, `responseWaiter`, `lastPendingCorrId`, `recentlyProcessedMessages`, `processManager?`, `memberHandles?`, `autoCompact?`, `coalescer?`, `onMemberActivity?`, `onMemberRawEvent?`（决策 #57：主处理器之后的运行生命周期观察者，仅提供时追加第二个 `handle.onEvent`） |
| `MessageChannelDeps` | `setup/message-channel.ts` | `pi`, `memberOpsStates`, `lastPendingCorrId`, `memberHandles`, `onRouteNotification?`, `getAutoCompact?`, `getCoalescing?`, `sleep?`（发送层休眠拦截，决策 #53） |
| `EventHandlerDeps` | `channel/event-handler.ts` | `pi`, `memberOpsStates`, `messageQueue`, `responseWaiter`, `lastPendingCorrId`, `recentlyProcessedMessages`, `processManager?`, `onMemberActivity?`, `memberHandles?`, `autoCompact?`, `coalescer?`, `sleep?`（压缩补发的休眠拦截） |
| `SendToMemberDeps` | `channel/event-handler.ts` | `pi`, `memberOpsStates`, `memberHandles`, `getAutoCompact?`, `autoCompact?`, `coalescer?`, `getCoalescing?`, `sleep?` |
| `MemberInspectorDeps` | `ui/member-inspector.ts` | `getMembers`, `getHandle`, `memberOpsStates`, `getActivity?`, `getRecentActions?`, `isCompacting?`, `getTimelineInfo?`, `getLastActivityAt?`、`isReleased?`、`ensureAwake?`（决策 #53：浮窗直发先唤醒；显示依赖抛错 fail-open） |
| `IdleReleaseDeps` / `MemberWakeDeps` | `process/idle-release.ts` / `process/member-wake.ts` | 释放：`getSession`/`getSettings`/`getHandle`/`memberOpsStates`/`lastPendingCorrId`/`coalescer?`/`autoCompact?`/`tlWaitGate?`/`registry`/`probe`/`notifyTl`/`notifyUser`/`markManifestReleased`/`onReleased`；唤醒：另加 `buildConfig`/`createMember`/`queryState`/`syncManifestStarted`/`cancelWait`/`redispatch`/`onWoken?`/`budgetMs?` |
| `SyncCommandDeps` | `sync/command.ts` | `rootDir?`, `runGit?`, `now?`, `statusTimeoutMs?`, `getEditingTeamName?`（编辑模式确认的唯一注入点，由 `commands/team.ts` 传 `teamCtx.editingTeamName`） |
| `DetectOptions` | `sync/detect.ts` | `rootDir?`, `runGit?`, `loadConfig?`, `networkTimeoutMs?`, `hardTimeoutMs?`（生产不设置 → 统一执行器 + 真实 `sync.yaml`；`index.ts` 经 `setCloudDetectOptionsForTests` 暴露测试注入点） |
| `DetectSession` | `sync/detect.ts` | `mode?`, `hasUI?`, `reason?`, `notify`（`session_start` 挂载点只传这些，检测逻辑与 UI 解耦） |

Benefits:
- **Testability**: each module can be tested with mocked dependencies
- **Isolation**: modules don't reach into other modules' internals via global imports
- **Clarity**: the DI interfaces document exactly what each subsystem needs

## Message Channel Flow

```
Member A calls team_send_message({to: "mover", content: "..."})
  → RPC stdout emits tool_execution_end
  → event-handler.ts (createMemberEventHandler)
    → Dedup check (Map-based, auto-pruning)
    → Auto-populate <corr:...> for TL-directed messages
    → messageQueue.enqueue(TeamMessage)
  → messageQueue (serial FIFO, event-driven drain)
    → router.route(msg)
      ├── to="mover"  → handle.sendCommand({type:"prompt", streamingBehavior:"followUp", ...}) on Member B's stdin
      ├── to="tl"     → responseWaiter.resolveIfWaiting(corrId, ...) OR buffer
      │                 （to=tl 先行 return，除：不受互发禁令影响，决策 #41）
      │                 ← 拦截分支（决策 #41）：from∈memberSet ∧ (to=all ∨ memberSet.has(to))
      │                   ∧ 禁互发 → onPeerBlocked（TL ⚠ 通知 + sender 改道回执 ≤3 次）→ 不入下游
      │                 （unknown to 不走拦截，仍走 onUnknownTarget）
                          → team_send_and_wait 等待在飞（S3，决策 #39）：入 tlWaitGate 扩展侧缓冲，
                            门控打开后并入 team_send_and_wait 工具结果一并返回（[from message] 段落）
                          → 否则 pi.sendMessage({customType:"team-message", ...}, {deliverAs:"nextTurn"})  ← S2：下一次任意回合统一注入，零 steer（决策 #36）
      ├── to="all"    → broadcast to all (skip self)
      └── unknown     → pi.sendMessage ("无法路由消息到未知成员")

Process exit + auto-restart flow:
  Member process exits unexpectedly
  → child.on("exit") → notifyHandlers({type:"process_exit", memberName, exitCode, wasRunning})
  → event-handler.ts
    → Update memberOpsStates ("crashed" / "stopped" via state machine)
    → Notify TL (crash/stop message)
    → Invoke processManager.handleExit(memberName, exitCode) ← NEW bridge
      → Crash tracking (sliding window, exponential backoff 1s/2s/4s/8s/16s)
      → Auto-restart timer or crash-loop freeze
      → onRestarting / onCrashLoopDetected callbacks

Backup path: assistant text outputs matching
  `<team-message to="..." subject="...">...</team-message>`
are also parsed via parseTeamMessageTag() (non-greedy regex, length guard) and enqueued.

Prompt delivery semantics:
  Channel prompts carry streamingBehavior:"followUp" — pi itself queues the
  prompt when the member is still streaming (incl. the post-agent_end settlement
  window: listener drain / auto-retry / auto-compaction continuation, during
  which memberOpsStates already shows "idle"), so dispatches are never lost to
  "Agent is already processing" rejections. No effect when the member is idle.
  Fire-and-forget rejections (response events with no RPC id, e.g. member
  model/auth failure) are surfaced by createMemberEventHandler: any pending
  team_send_and_wait is resolved with [消息未送达] + TL notified via team-route.

team_send_and_wait flow:
  TL calls team_send_and_wait({tasks: [{to, content}], nextSteps}) →
    → responseWaiter.waitForResponse(corrId)
    → Message enqueued with <corr:...> tag
    → 先排空消息队列（任务确实派发出去，避免在派发前就宣布结束）
    → Member replies → responseWaiter.resolveIfWaiting(corrId, ...) → 结果仅记录，等待继续
    → All-idle gate（强制门控，决策 #38 + #57）：等待在「全员停下」时结束——
      状态表不忙（非 working/compacting）且运行生命周期已停（agent_settled /
      进程退出 / 已交回答后的阈值压缩）；与 wait_and_get_member_status 同一门控。
      立即判定一次 → 订阅「已停」翻转即重判 → 1s 兜底复查 → 5s 探针（事件缺失时）。
      回复本身不结束等待（回复的 member 可能仍在收尾，非目标 member 可能仍在处理）。
    → 门控打开后再排空一次队列（回复入账），对未回复目标取用代回复（[name reply]）
    → deadline（waitTimeoutMinutes，默认 15 分钟）与 pre/post drain 共享同一总预算；
      耗尽时只判一次并返回 partial + 卡死成员诊断
```

## Team Definition Format

Stored at `~/.pi/top-notch-team/teams/<name>.yaml`:

```yaml
name: "refactoring"
description: "负责大型代码重构任务"
defaults:
  model: "anthropic/claude-sonnet-4"
members:
  - name: "analyzer"
    label: "代码分析员"
    systemPrompt: "你是一个代码分析专家..."
    # model: "..."  # optional override
```

Validation rules in `src/team/schema.ts`.

## Development Workflow

### 1. Test-driven development (TDD)
- 先写测试用例描述预期行为，再写实现代码
- 新增功能需添加对应的 `*.test.ts` 文件
- 测试文件放在源码同目录下（如 `src/team/store.test.ts`）

### 2. 已有测试必须全部通过
- 不涉及本次改动的已有功能，其测试用例必须保持绿色
- 提交前运行 `npm test` 确认 0 failure
- 如果现有测试因修改而红，检查是破坏性变更还是测试过时需要更新

### 3. 文档同步更新
- 每次新增或修改功能，检查以下文档是否需要对应更新：
  - `AGENTS.md` — 源文件映射、命令参考、设计决策
  - `DESIGN.md` — 架构、流程、接口说明
  - `docs/adr/` — 当决策满足 ADR 条件（高逆成本、外人意外、真正权衡）
- 修改接口签名（`TeamContext`、工具参数等）时必须同步更新文档中的类型定义
- 新增 UI 组件时需在 Source Map 中登记

## Testing

```bash
npm test                         # Run all tests (vitest)
npm run test:watch               # Watch mode
npm run typecheck                # tsc --noEmit (strict + all enabled flags)
npm run check:goal-reminder      # Goal lifecycle/wording/prompt static scan (goal-tools + goal-pure + docs)
printf '' | timeout 10 ./node_modules/.bin/pi --mode json --no-tools -e ./index.ts  # 0.83.0 CLI smoke
```

静态架构守卫：`src/static-scan-boundary.test.ts`（依赖环 0、禁止边清单、叶子 I/O 白名单与负例）与 `src/type-debt.test.ts`（any/断言/ts 指令棘轮与负例）；`src/static-scan.test.ts`、`src/static-scan-child-process.test.ts` 继续守卫提示词绝对化断言、loadSettings 合并层与 child_process 白名单。测试覆盖面较广（状态机、member-process 含 resume 参数、manifest、resume-handler、event-handler、response-waiter、message-channel、member、save-team-definition、config、UI widget、member-inspector、agent-session-tools、agent-initiated-mode 提示词等）。测试以 `*.test.ts` 形式与源码同目录存放，具体数量以 `npm test` 实时输出为准。

| Test Level | What | How |
|-----------|------|-----|
| Unit | schema, store, message-queue, router, config, state-machine, response-waiter | Pure functions, no mocking |
| Integration | commands, tl-tools, index, member-process, manager, event-handler, member-lifecycle, message-channel | Mock ExtensionAPI / child_process |
| E2E | `./node_modules/.bin/pi --mode json --no-tools -e ./index.ts` smoke; `src/tools/goal-tools.agent-session.test.ts` high-fidelity lifecycle | Installed pi 0.83.0 runtime; provider transport is deterministic/fake in the AgentSession fixture |

## Environment Variables

| Variable | Where | Purpose |
|----------|-------|---------|
| `TOP_NOTCH_TEAM_ROOT` | Tests / config | Override data directory (~/.pi/top-notch-team) |
| `TOP_NOTCH_TEAM_TEAM_GATEWAY` | TL process | 团队工具网关开关（决策 #54）：`0` / `false` / `off`（大小写与首尾空白不敏感）退回直连工具名；**缺省/其它值 = 开启**（固定 `team` 入口，模式切换不改写工具定义与系统提示词，前缀缓存不失效）。启动（扩展加载）时读取（DESIGN.md §34.6） |
| `TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE` | TL process | 旧网关变量（兼容保留）：`1` / `true` / `on` 强制开启、`0` / `false` / `off` 关闭；与新变量同时存在时新变量优先。新配置请用 `TOP_NOTCH_TEAM_TEAM_GATEWAY` |
| `TEAM_ROLE` | Member process | Member identifier |
| `TEAM_ROLE_LABEL` | Member process | Human-readable role name |
| `TEAM_NAME` | Member process | Team name |
| `TEAM_MEMBERS` | Member process | JSON-serialized member name array (e.g. `'["analyzer","mover"]'`). Parsed via `JSON.parse` with comma-delimited fallback for backward compatibility. |
| `TEAM_MEMBER_DESCRIPTION` | Member process | System prompt for role |
| `TEAM_SESSION_DIR` | Member process | Session file storage path (`sessions/<team-name>/<sessionId>/<memberName>/`) |
| `TEAM_SHARED_CONTEXT_PATH` | Member process | Shared context file path (`sessions/<team-name>/<sessionId>/.shared-context.md`) |
| `TEAM_PEER_MESSAGING` | Member process | Peer-messaging policy snapshot (决策 #41：`"allowed" \| "tl-only"`，缺省 "allowed"；tl-only 收缩 validTargets / 工具描述两态 / 提示词两态) |
| `TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG` | TL process | `1` 时每次闲置释放/唤醒决策输出一行到 stderr（`[idle-release] …`）；不影响行为与聊天区（决策 #53，DESIGN.md §38.11） |
| `TOP_NOTCH_TEAM_BORDER_ANIMATION` | TL process | 边框动效开关（决策 #51）：`0` / `false` / `off`（大小写与首尾空白不敏感）关闭流动，保留静态渐变且不创建定时器；缺省/空值/其它值 = 开启。这是本扩展唯一新增的持续重绘源（成本、边界与真机验收清单见 DESIGN.md §37）|

## Commands Reference

| Command | Description |
|---------|-------------|
| `/team create` | Natural language team creation via TL dialogue |
| `/team dynamic` | Dynamic team mode — TL designs team on the fly based on user requirements |
| `/team edit <name>` | Natural language team modification via TL dialogue; installs edit-mode widget (⟳ `onEditStart`/`onEditEnd` hooks) |
| `/team start <name>` | Start team session with a pre-defined YAML team, activate TL tools |
| `/team resume [标识\|--all]` | 恢复中断或已停止的团队会话：按 session.json 清单重建状态，成员以 `--continue` 带完整上下文重启。默认仅列当前目录（cwd）的会话，`--all` 显示全部（ADR-0004）。**中断后的启动提示**（决策 #56）：再次打开一个「没执行 `/team stop` 就中断」的 pi 会话时，底部状态栏显示 `⚠ 团队会话未恢复 — /team resume --all`，会话记录里追加一条带精确命令（`/team resume <会话号> --all`）的提示块；已 `stopped`、已被别的 pi 会话恢复走、`/new`/`/fork`/`/reload` 与非 TUI 模式一律不提示。底栏提示是**一次性提醒**：用户开启下一轮对话即消失（历史记录条目保留）。 |
| `/team stop` | Stop all members, deactivate TL tools（会话目录保留并标记 stopped，可用 /team resume 恢复；`/team delete` 以 YAML 团队定义为入口，不清理动态会话目录） |
| `/team list` | List all team definitions |
| `/team show <name>` | Display team definition details |
| `/team done`             | Finish and exit current create or edit mode |
| `/team cancel`           | Alias for `/team done` (backward compatibility) |
| `/team delete <name>` | Delete a team definition (with confirmation) |
| `/team clean [团队名]` | 清理成员重启归档（`start_member({fresh:true})` 的产物）：只删除 `sessions/<团队>[/<会话>]/.member-resets/<成员>/<时间戳>/`，不影响团队定义、会话历史、共享上下文与成员会话目录。先只读扫描并预览（团队/会话/归档数 + 合计大小），确认后才删除（单个失败不中断并逐条报告）；无归档时只提示一句、不弹确认。会话进行中也可用。越界/符号链接/形状不合规条目一律跳过并报告（方案 §3.3.4） |
| `/team status` | Show active session + member process statuses；休眠成员显示 `💤 休眠（进程已释放，空闲 N 分钟，派发任务时自动唤醒）`（决策 #53；不显示成「已停止」） |
| `/team sync` | 与云端私有仓库双向同步团队定义（ADR-0008）：首次运行引导配置 `sync.yaml`；无冲突同步零额外确认；冲突逐个决策（TUI 内置可滚动差异视图 / RPC 降级为选项 + 两侧信息）；被放弃的一侧留档到 `sync-conflicts/`；「两边都留」把云端版本导入为新团队。唯一允许的中间态是「本地已提交未推送」（摘要明确标注，重跑收敛）。**创建模式守卫**：create 落盘时目标 `teams/<name>.yaml` 已存在 → 拒绝创建并引导 `/team edit`（防止覆盖同步下载的同名团队）。**进行中反馈**：执行期间底部状态栏（键 `cloud-sync`）显示当前阶段与已用秒数，等待你确认/决策时显示等待态（无秒数），结束自动清除；不新增聊天区输出（`notify` 序列与文案不变，DESIGN.md §33.9） |
| `/team sync status` | 查看云同步状态（不推送、不改团队文件与工作区；读取云端并更新 `.git` 内对象/远端跟踪引用，**不写 FETCH_HEAD**）：配置/分支/远端落后或领先/本机未提交与未推送/归档计数/非法 YAML/仓库需处理（`index.lock`）。**进行中反馈**：实际发起网络检查时底部状态栏显示「正在检查云端状态…（Ns）」，结束（成功/失败）自动清除；未配置/未启用/尚未接入分支不设置状态 |
| `/team setting` | Interactive settings menu — 顶层作用域开关（决策 #40）：默认「仅当前会话（临时）」，切换「全局」后直写 settings.yaml。临时作用域写入 overlay（不触碰 settings.yaml），「当前值」恒显示 merge 后生效值，覆盖键带 [临时] 徽标；⑦ 一键清除全部临时设置（内存+快照双清，仅 overlay 非空时显示）。九项子菜单（含阶段 3 新增「闲置成员释放」）：member default model (follow / fixed；团队 YAML 指定 model 时附注不生效) + member thinking level (成员思考强度三段式：默认 / 跟随 TL（当前：TL 级别，未知时显示「TL 级别未知」）/ 指定级别…二级 7 级别；对象形态 {mode:follow|fixed, level?}，follow = spawn 时快照 TL 思考强度) + auto-compaction (toggle / percent & token thresholds / timeout) + wait budget (等待上限, 0=永不超时 — 顶层通用预算：等待门控与批屏障共享；门控在全员停下时立即结束，预算只是兜底，且 pre/post drain 与门控共用同一总预算，决策 #57) + message coalescing (消息合并: 开关/批量上限/字符上限，S1 阶段 2；互发禁用态子菜单附 no-op 退化注记) + **TL 亲自分析限制**（决策 #48：「开启 / 关闭」+ 每回合允许次数（整数 ≥ 2，默认 3，`0`/`1` 不接受）/ 恢复默认次数（3 次）；顶层项名固定为「TL 亲自分析限制」——守卫拦截文案与首次拦截通知按该名字引用，改名即死指针；关闭态只显示「关闭」不显示次数；开关**同时**覆盖执行阶段派发前拦截与设计阶段 read 提醒，次数**只作用于执行阶段**（设计阶段节奏固定 4 次）；通知统一写「下一回合生效（当前回合仍按旧值）」；临时作用域只 pin 实际改动的子字段；顶层当前 11 项（临时覆盖时 12 项），**再新增任何顶层项必须先迁 `scrollSelect`**） + **闲置成员释放**（决策 #53：顶层项在「等待上限」之后，子菜单 开关 / 空闲阈值（1–1440 分钟）/ 恢复默认（30 分钟，保留开关状态）；默认开启 + 30 分钟；临时作用域字段级 pin；关闭 = 与升级前逐字节一致；**再新增顶层项必须先迁 scrollSelect**）+ 成员互发消息 (P4 决策 #41: 「允许 / 仅限回复 TL」标量两段式，● 标记当前值；TL 侧即时生效，成员侧仅影响之后启动的成员) + Agent 自主团队会话 (决策 #42: 「允许 / 禁止」标量两段式，● 标记当前值；仅影响 agent 自主启动相，运行中会话不终止，手动 /team start、/team dynamic 不受影响；下一回合边界即生效，无需重启). 通知按场景附注「（仅当前 pi 会话生效；/team resume 本团队会话时将恢复）」/「（仅当前 pi 会话生效，重启后失效）」；sessionId 不可用时临时入口禁用（fail-open）。Also allowed during a session |
| `/team help` | Display usage help for all subcommands |

## TL Tools (session-scoped registration + activation; exception below)

> **调用形态（决策 #54，默认开启）**：模型侧只看到一个固定工具，上表的工具名即 `action` 名、参数即 `args`：`team({"action":"team_send_and_wait","args":{...}})`。当前可用的 action 与其参数定义由最新状态快照列出（会话外只剩 `start_team_session` 等已授权的操作）。`TOP_NOTCH_TEAM_TEAM_GATEWAY=0` 退回直连工具名。

> **例外（ADR-0003）**：`start_team_session` 在**扩展加载时注册**、会话外可见（见下表）；`stop_team_session` 会话作用域注册、仅自主会话激活。

| Tool | Description |
|------|-------------|
| `start_team_session(task)` | **加载时注册**（决策 #21 唯一例外）。agent 自主启动动态团队会话（`origin: "agent"`）：`task` 必填——自动置 Goal + 注入自主版设计阶段提示词。全程无确认门；读/分析自由（无派发管制守卫），**可自由 read 与编辑文件（任意扩展名，写纪律见系统提示词；ADR-0003 修订）**，`.shared-context.md` 仍须经 `write_shared_context` 写入。已有活跃会话时返回错误。成员进程结构性无法调用（`TEAM_ROLE` 早退）。**受设置门控（决策 #42，双层）**：`allowAgentInitiatedSessions=false` 时 execute 首步拒绝且零副作用（L2 正确性硬闸门），且每回合边界从 activeTools 移除、promptSnippet/promptGuidelines 同步消失（L1 完备性层）；切换下一回合边界即生效；运行中会话不终止、stop_team_session 与 /team resume 不受影响。**描述契约（2026-12-08）**：`Use this when...` 段明确「单成员团队在需要独立上下文时同样合法」（独立复核 / second opinion / 对抗式审查自己结论），劝退范围收窄为「自己能做且不需要独立一方的小任务」；并要求长报告由成员**写文件 + 回复路径与摘要**（成员回 TL 有 `MEMBER_REPLY_MAX_CHARS = 600` 上限，决策 #55），避免模型因「拿不到长报告」而放弃用团队做复核。网关形态下该能力由 `team` 的 description 点名（决策 #54 可发现性）。 |
| `stop_team_session()` | 结束 agent 自主会话（停成员、摘 widget、保留会话目录供 `/team resume`；`/team delete` 以 YAML 团队定义为入口，不清理动态会话目录）。仅在自主会话按需注册，且**仅自主会话出现在活跃工具集**；对 `origin: "user"` 的会话拒绝执行（手动会话归用户 `/team stop`）。与 `/team stop` 共享 `teardownTeamSession()`。 |

| Tool | Description |
|------|-------------|
| `write_shared_context(content)` | Write the team shared context to the session's `.shared-context.md` (overwrite). **Must be called before the first `start_member` — start_member is blocked until then.** Sets the session `sharedContextWritten` flag; direct `write`/`edit` of `.shared-context.md` is intercepted and redirected here. Call again to update, then notify members to re-read. |
| `add_dynamic_member(name, label, systemPrompt, model?)` | Register a member in `/team dynamic` mode. Name is the identifier, label is Chinese display name, systemPrompt is role definition. Only available in dynamic mode. |
| `set_team_name(name)` | **模式工具**（与 `add_dynamic_member` 同生命周期：动态 bootstrap / `/team resume` 注册并激活；**不属于、也不改变那 9 个会话工具**）。给动态/自主会话的团队起一个可读名字，改名**迁移会话目录** `sessions/<旧名>/<sessionId> → sessions/<新名>/<sessionId>` 并同步清单、临时设置绑定、状态栏与之后启动成员的 `TEAM_NAME`。窗口 = 设计阶段且无成员进程 running；**名字在第一个 `start_member` 成功后冻结**（注册成员不影响），执行阶段调用会被工具拒绝并给出真实出路。名字规则：中文/字母/数字/`-`/`_`，≤20 显示列，不得与预定义团队同名（决策 #50）。 |
| `set_goal(text, criteria)` | Set a session goal with verifiable completion criteria. The system reminds the TL only after one run is fully settled (with no automatic retry, compaction, or queued continuation) while the goal remains active (not yet closed); `agent_end` alone never sends a reminder. **可见性**：仅团队会话（`/team start`/`/team dynamic`）期间可见——`onSessionStart` 注册，`before_agent_start` 回合边界强制（见决策 #10）。 |
| `finish_goal()` | Mark the current goal as completed and stop the reminder system. Call when all goal criteria are met, or when an unresolvable blocker is encountered. **仅条件全部满足或遇到不可解决阻塞时调用**——条件未满足且仍可推进时不得调用，继续派发任务；仅口头宣称完成不会停止提醒（提醒系统只认真实的 finish_goal 调用）。promptSnippet 区分于 set_goal（Finish 语义）。 |
| `start_member(name, fresh?)` | **打到休眠成员 = 唤醒**（`ensureAwake(manual: true)`，跳过「自动唤醒已暂停」守卫；结果附注「已唤醒（此前处于休眠）」并说明续接情况；不产生第二个进程）（决策 #53）。Launch a Member's pi RPC process (dynamic mode: the first call triggers the design→execution phase transition). **重启默认尝试续接**该成员持久化的会话（实际是否续接见会话附注，不承诺上下文已保留）；`fresh: true` 丢弃该成员的对话（旧会话文件归档到 `<会话目录>/.member-resets/<成员>/<时间戳>/`，可恢复、`/team clean` 清理），**不回滚**已改写文件、不动共享上下文。**重复启动被拒绝**（已 running → 返回 PID + 三条出路；`stopped + PID 非空` → 「正在停止中」；命中零副作用；`createAndRegisterMember` 内另有结构性兜底）。结果含**会话事实附注**（决策 #49）：`已续接（历史 N 条）` / `⚠ 未续接（查询到 0 条）` / `无法确认` / `全新会话（无历史）` / `全新会话（已归档 N 个 → 路径）` / `⚠ 未能归档 M 个`，并带 `details.sessionMode` 等结构化字段；另附 tl-only 态「成员间互发：禁用」与设置来源（决策 #41）。 |
| `stop_member(name)` | **打到休眠成员视为成功**并清除休眠登记（此后派发不再自动唤醒它，需 start_member）（决策 #53）。Gracefully terminate a Member process。**仅当该成员确有会话文件**时结果追加「会话已保留；再次 start_member 会尝试续接它（实际是否续接见启动结果；需要全新上下文时传 fresh: true）」（决策 #49） |
| `list_members()` | Show all member statuses；休眠成员显示 `💤 名字: 休眠（进程已释放，派发任务时自动唤醒，无需 start_member）`（决策 #53） |
| `get_member_log(name, lines?, maxContentLength?)` | 休眠成员**不唤醒**：返回「处于休眠（空闲 N 分钟）…会话记录仍保留在磁盘」的说明（零 RPC）（决策 #53）。Query Member's recent session via RPC. `maxContentLength` truncates each message content (default 200 chars). Truncation uses `slice(0, max-3) + "..."` so total length = maxContentLength. |
| `wait_and_get_member_status()` | 等待全员停下后查看所有 Member 的运行状态（休眠成员显示 💤 休眠说明，决策 #53）。No parameters. 「全员停下」= 状态表不忙（非 working/compacting）**且** 运行生命周期已停（决策 #57；已交回答后的阈值压缩算已停）；与 `team_send_and_wait` 同一门控。快速通道：全员不忙且已停时立即返回，否则立即判定 + 订阅翻转 + 1s 兜底复查 + 5s 探针。 |
| `team_send_and_wait({tasks: [{to, content}], nextSteps})` | **休眠目标在批屏障之前被并行唤醒（≤3）；任一唤醒失败 → 整批拒绝、零副作用**（决策 #53）。Send message(s) to **one or more** team members and WAIT until ALL members are **stopped**（决策 #38 + #57：回复到达不结束等待——必须等全员停下：状态表不忙 **且** 运行生命周期已停，已交回答后的阈值压缩算已停；事件驱动门控立即判定 + 订阅翻转 + 1s 兜底复查 + 5s 探针，真正停下后毫秒级返回）；门控前后各排空一次队列，并对未回复目标取用代回复（`[name reply]`）；等待期间到达的非回复 member→TL 消息并入工具结果一并返回（`[from message]` 段落，决策 #39 v2）. tasks 支持批量发送到不同 member 实现并发执行。Returns partial results if some members fail. nextSteps 在 wait 结束后随结果返回。**派发前目标校验（决策 #49 阶段 5）**：显式目标句柄明确非运行（stopped/error）→ 立即返回可执行提示，零副作用（不入队、不注册等待、不写状态）；句柄不存在/查询未接线保持旧行为。
>
> **批屏障（统一开始）**：多 task 批次（tasks.length > 1）中若有成员需自动压缩，整批 prompt 在**最后一个需要的压缩完成后才统一派发**——一个都不先跑（压缩完成后任务间仍并发执行）。屏障对 TL **完全静默**（TL 无需感知压缩屏障，只感知更长的等待），受批预算限制（默认 15 分钟，`/team setting` 可调，0=不限）。单任务批次与 autoCompact 关闭时完全走旧路径，零预检。
>
> **⚠ `tasks` 必须是原始 JSON 数组，不要传 JSON 字符串。** LLM 有时会错误地将数组二次序列化（`"tasks": "[{...}]"`），这会导致框架校验失败。
> 工具参数 schema 已使用 `oneOf` 同时接受 `array` 和 `string` 类型，框架校验不会拦截。
> 工具内部已添加 `parseTasks()` 防御性解析，能自动处理字符串编码的数组和单对象包裹情况；严格 `JSON.parse` 失败时（输出截断、content 含裸换行）还会逐对象 salvage，恢复完整任务、丢弃截断尾部，并在结果前附恢复提示。
> - 原始数组 ✓：`"tasks": [{ "to": "planner", "content": "..." }]`
> - 字符串编码 ✗：`"tasks": "[{"to": "planner", ...}]"`（框架放行 + 自动 JSON.parse 恢复）
> - 单对象包裹 ✓（自动修正）：`"tasks": { "to": "planner", "content": "..." }`
> - 截断/含裸换行的字符串 ✓（salvage）：完整任务正常派发，丢弃的尾部会在结果中提醒
>
> **Batch vs Sequential 决策规则：**
> - **Batch**（多个 tasks[] 条目）→ 任务相互独立时使用。各 Member 同时工作，耗时 ≈ 最慢的单任务。
> - **Sequential**（逐个调用）→ 任务 B 依赖任务 A 的输出时使用。耗时 = 所有任务时间之和。
> - **混合策略**：先 batch A+B 并行，再 sequential C（依赖前序结果）。最高效。 |

## Design Time Tools (create/edit team)

These tools are dynamically registered and only available during their respective modes:
- `create_team_definition` — **only during `/team create`** (registered on enter, deactivated on cancel/success)
- `update_team_definition` — **only during `/team edit <name>`** (registered on enter, deactivated on cancel)

| Tool | Description |
|------|-------------|
| `create_team_definition` | Creates a new team YAML. Accepts full member data (name, label, systemPrompt, model) + optional workflow. Validates and writes to disk. |
| `update_team_definition` | Updates an existing team YAML. **Merge mode**: for unchanged members, TL may omit `systemPrompt` — value auto-fills from stored YAML. Omit a member from `members` to delete it. Workflow/defaults not provided preserve existing values. This avoids large payloads that could cause model output truncation. |

### Team Session Guards (Whitelist-based)

During an active team session (including `/team dynamic`), a `tool_call` event handler enforces tool restrictions using a **whitelist** (not a blocklist). Any tool not on the whitelist is blocked at runtime. **白名单仅约束 `origin: "user"` 会话**——agent 来源会话（start_team_session）早退旁路白名单与扩展名检查（ADR-0003 修订，见决策 #22）。

**网关形态（决策 #54，默认开启）**：模型侧只有 `team` 一个入口，`tool_call` 处理器先用 `gateway.resolve()` 把 `team({action,args})` 解析回原工具名再走下表；解析失败（未知与当前状态未授权的 action、参数不符 schema）在入口处直接 block，不进入白名单判定。授权与拦截语义不因网关改变。

**Design phase whitelist (`DESIGN_PHASE_WHITELIST`):**
```
add_dynamic_member, start_member, stop_member, list_members,
get_member_log, wait_and_get_member_status, team_send_and_wait,
set_goal, finish_goal, write_shared_context,
start_team_session, stop_team_session,   ← ADR-0003（重入报错/放弃委派）
ask_user_question, todo,                 ← 第三方编排辅助（决策 #44）：不写项目文件，白名单放行；提示词不列举
codemode,                                ← 决策 #58：脚本内嵌套调用同样逐次过白名单（见 Key points）
read (unrestricted),
write (only .md files — checked per-call)   ← 仅约束 user 来源会话；agent 来源早退旁路（ADR-0003 修订，见决策 #22)
```

**Execution phase whitelist (`EXECUTION_PHASE_WHITELIST`):**
```
start_member, stop_member, list_members, get_member_log,
wait_and_get_member_status, team_send_and_wait,
set_goal, finish_goal, add_dynamic_member, write_shared_context,
start_team_session, stop_team_session,   ← ADR-0003
ask_user_question, todo,                 ← 第三方编排辅助（决策 #44）：不写项目文件，白名单放行；提示词不列举
read, bash, web_search, fetch_content, get_search_content,
codemode,                                ← 决策 #58：嵌套调用同样逐次判定，不构成绕过
write, edit (both only .md files — checked per-call)   ← 仅约束 user 来源会话；agent 来源早退旁路（ADR-0003 修订，见决策 #22）
ctx_search, ctx_stats, ctx_doctor, ctx_insight,
ctx_index, ctx_fetch_and_index,
true_sight_search, true_sight_get_facts, true_sight_filter,
true_sight_related, true_sight_graph_viz, true_sight_report,
true_sight_coverage, true_sight_validate, true_sight_review,
true_sight_synthesize, true_sight_ingest,
true_sight_diff_impact, true_sight_verify_evidence
```

Key points:
- **No more blocklist gaps** — tools like `ctx_execute`, `ctx_execute_file`, `ctx_batch_execute`, `mcp`, `ctx_upgrade` are NOT on either whitelist, so they're automatically blocked. No need to manually track every tool that could write files.
- **codemode 放行不构成绕过（决策 #58）** — `codemode` 在**两个阶段**白名单内（动态设计阶段同样放行），但脚本里的每次 `tools.<name>()` 都会再走一遍同一批 `tool_call` 处理器（pi 1.7+：`ctx.executeTool` → `_beforeToolCall(context, parentToolCallId)`），所以白名单对嵌套调用逐次生效：设计阶段脚本内 `tools.bash` / `tools.edit` 照样被拦，执行阶段 `tools.ctx_execute` / `mcp` 照样被拦，`.md` 检查与 `.shared-context.md` 重定向也照旧。注意脚本侧被拦是**抛错**（未捕获即中断脚本）。它**不豁免**预派发预算（嵌套调用同样计数）。详见 DESIGN.md §41。
- **`write`/`edit` are on both whitelists** — but an additional per-call check restricts them to `.md` files only. **仅 user 来源会话**：agent 来源会话早退旁路白名单与扩展名检查（ADR-0003 修订，见决策 #22）。
- **`.shared-context.md` 专属拦截** — `write`/`edit` 的目标若是 `.shared-context.md`，无论哪个阶段都会被 block 并重定向到 `write_shared_context` 工具（保证 start_member 门控标记准确）。
- **TL 预派发守卫（执行阶段，可配置）** — `read`/`bash`/`web_search` 等虽在白名单中，但 `src/session/tl-read-guard.ts` 会对"turn 内未派发任务且**除 `.md` 读取外的**非管理工具调用超过阈值"的情况**持续拦截**（sticky block）：派发前每次此类调用都被 block（首次含用户可见通知），直到 `team_send_and_wait` 发生。防止 TL 亲自分析代码而不派发，且无法用 grep/rg 绕过。**阈值默认 3，可在 `/team setting →「TL 亲自分析限制」` 调成整数 ≥ 2 或整体关闭（决策 #48）；配置在回合边界注入，下一回合生效，关闭后不计数不拦截**。详见 DESIGN.md §10 / §35。**仅 `origin: "user"` 会话生效**——自主会话（ADR-0003 修订）移除此守卫、设计阶段 read 软限制**与代码写入守卫**（读与分析自由、可自由编辑任意文件，写纪律见系统提示词）。
- **编排辅助工具豁免预派发守卫（决策 #44）** — 第三方工具 `ask_user_question`（rpiv-ask-user-question）与 `todo`（rpiv-todo）加入 `tl-read-guard.ts` 的 `MANAGEMENT_TOOLS`：结构化提问与任务清单是编排/沟通而非「亲自做 Member 的工作」，**不消耗派发前预算、sticky 拦截期间仍可用**（TL 先建 4 条 todo 再派发是正确行为）。两者均不写项目/工作区文件（todo 为进程内 per-session 状态；ask_user_question 仅 UI 交互），因此在设计阶段同样放行；未安装对应插件时白名单条目惰性无行为。发现性不做提示词推广——交给工具自身 promptSnippet/promptGuidelines。
- The design phase whitelist lifts to the execution phase whitelist on the first `start_member` call.

The design phase guard is active from the moment `/team dynamic` is entered. It lifts when the first `start_member` call succeeds, transitioning to the execution phase.

### Dynamic Mode Flow

```
/team dynamic
  → mkdir sessions/<team-name>/（未命名时 = sessions/_dynamic_<ts>/）
  → startSession({name:"<team-name>", members:[]})
  → isDynamicSession = true
  → dynamicPhase = "design"
  → 激活 TL 工具 + 设计阶段严格守卫 + widget（显示"设计阶段"）
  → 注入设计阶段提示词

═══ 设计阶段（TL 被阻断：仅允许管理工具 + read（软限制）+ .md 写入 + codemode（脚本内嵌套调用同样过白名单），其余工具被白名单拦截）═══

TL 按编排方法论 Playbook（orchestration-playbook.md，注入设计阶段提示词）推进六阶段：
  A. 需求对齐 — grilling 式逐个问题深挖（目标/范围/验收标准/约束/非目标）
  B. 任务拆分 — 按交付物拆，画依赖图，标注输入/输出/验收标准
  C. 工作流编排与质量加固 — 识别薄弱环节，选用交叉验证/对抗辩论/开发-审核循环等模式
  D. 团队设计 — 从工作流推导角色
  E. 方案确认门 — 展示完整计划书（含团队名（建议））；用户明确确认前禁止 add_dynamic_member / start_member
  F. 落地执行 — 命名（建议；set_team_name，启动成员前）→ 注册成员 → 写 shared-context → 启动成员

TL: add_dynamic_member({name, label, systemPrompt, model?})
  → addMemberToSession() 刷新 currentSession
  → router / widget 更新

TL: write_shared_context(content)（团队成员、术语、工作流、协作规则）
  → 写入 .shared-context.md + 置位 sharedContextWritten
  → 此前调用 start_member 会被工具层拦截

═══ 阶段门：start_member 首次调用自动进入执行阶段 ═══

TL: start_member("coder")
  → buildMemberConfig 从 session 找到成员
  → 创建进程
  → onDynamicPhaseTransition() → dynamicPhase = "execution"
  → 设计阶段守卫解除，恢复工具权限
  → 下次 before_agent_start 注入执行阶段提示词

═══ 执行阶段（标准团队会话守卫）═══

TL: team_send_and_wait(...)
  → 消息通道正常流转

TL: 监控进展、协调异常、write_shared_context 更新共享上下文（更新后通知成员重新阅读）

/team stop
  → stopAll() → manifest=stopped (保留 sessions/<team-name>/<sessionId>/) → endSession() → dynamicPhase = "design"
  → 可用 /team resume 恢复（以目录名为权威团队名）；/team delete 只处理 YAML 团队定义
```


### Escape (中断) 处理

当用户在团队会话期间按下 Escape（`app.interrupt`），pi 会取消 TL 当前的 LLM 回合。但成员进程（独立的 `pi --mode rpc` 子进程）会继续在后台运行。

`agent_settled` 事件处理器（位于 `index.ts`）负责检测这种情况并提醒用户：

1. **Escape 按下 + 成员仍在运行**（`ctx.signal?.aborted === true`）：
   - 在 TUI 底部状态栏设置醒目的警告：`⚠ N 个成员仍在运行 — 使用 /team stop 结束会话`
   - 通过 `ctx.ui.notify()` 显示一条浮动通知
   - 不会自动停止成员进程（避免中断正在进行的工作）

2. **TL 正常结束 + 成员仍在运行**：
   - 在状态栏显示一条柔和的提示：`团队成员运行中 — 使用 /team stop 结束会话`
   - 不显示弹出通知

3. **所有成员停止后**：
   - 自动清除状态栏

用户可以在看到提醒后选择：
- 输入新消息让 TL 继续派发任务
- 使用 `/team stop` 结束整个团队会话
- 不处理，让成员在后台自行运行

## ADRs

- `docs/adr/0001-members-as-independent-pi-rpc-processes.md` — Core architecture
- `docs/adr/0002-tl-as-central-message-router.md` — Message channel design
- `docs/adr/0003-agent-initiated-team-sessions.md` — Agent-initiated sessions via load-time `start_team_session`
- `docs/adr/0004-team-session-resume.md` — Team session resume: member session persistence + manifest + /team resume
- `docs/adr/0005-pi-upstream-truncation-marking.md` — Upstream framework truncation marking proposal (finalize-time detection + length-protection extension + oneOf error de-noising; non-blocking, for pi upstream issue)
- `docs/adr/0006-pi-upstream-abort-compaction-rpc.md` — Upstream `abort_compaction` RPC proposal (`agent-session.abortCompaction()` exists but is not reachable over RPC; ~3-line wiring in rpc-mode.js; non-blocking, for pi upstream issue)
- `docs/adr/0007-pi-upstream-context-usage-reason.md` — Upstream `getContextUsage()` structured-reason proposal (`percent:null` after compaction is a legal state, indistinguishable from config-missing `undefined` by consumers; reason field primary / estimate alternative; non-blocking, for pi upstream issue)
- `docs/adr/0008-team-definition-cloud-sync.md` — 团队定义云同步：git 私有仓库为后端、`teams/` 即工作区、提交树以云端树为基、不自动合并、冲突产物离开 `teams/`、配置独立文件、允许的唯一中间态
- `docs/adr/0010-idle-member-release.md` — 闲置成员自动释放（决策 #53）：逐成员阈值、复用 stopped + 独立休眠登记、句柄 stop 与退出确认、`--session` 续接、工具层/发送层双层唤醒点、outbox 独立于压缩 pending、失败方向保守与人工恢复明路、默认开启 30 分钟（关闭 = 升级前行为）；含被否决的替代方案与限制
- `docs/adr/0009-dynamic-team-naming.md` — 动态/自主团队命名：一个名字（可见名=清单名=TEAM_NAME=目录名）、设计期且无成员运行才可改名（冻结点是启动成员）、命名是建议不做硬门控；含被否决的双名与固定父目录方案及切换条件
- `docs/adr/0011-default-team-gateway.md` — 团队工具网关默认开启（决策 #54）：固定 `team` 入口 + 追加式状态快照，实测直连形态一次自主会话断 6 次前缀、网关 0 次；开关变量与兼容规则、被否决的四种替代方案、未放松的不变量
- `docs/adr/0012-interrupted-team-session-hint.md` — 中断团队会话的恢复提示（决策 #56）：指针放在 pi 会话里而不是启动扫描、只加所有权字段不加进程锁、不自动恢复；含被否决方案与切换条件
- `docs/adr/0013-wait-gate-quiescence.md` — 等待门控用成员运行生命周期而不是时间窗（决策 #57）：运行生命周期 vs settlement window、阈值压缩豁免（D1）、不改「全员」语义、被否决的替代方案与切换条件、上游压缩语义等升级检查项

## Design Document

See [DESIGN.md](./DESIGN.md) for the full design specification (41 sections), including the Goal reminder lifecycle, the TL self-work limit（§35：可配置 + 可关闭、排障判别表、发布检查清单）, dynamic/agent team naming（§36：命名规则、设计期改名事务、恢复自愈）, the flowing border（§37：边框着色与心跳、成本预算、生命周期、关闭方式、待真机验收清单）, idle member release（§38：自动休眠与派发时唤醒的 11 条判定、释放/唤醒流程、四处休眠词面、设置与手工验收）, interrupted team session hints（§39：指针定位、所有权判定、双通道呈现、32 目录回退上界、发布口径）, wait gate（§40：运行生命周期、阈值压缩豁免、代回复取用点、探针兜底、延迟预算与升级检查项）, codemode 放行（§41：嵌套调用白名单语义与证据、预算计数、提示词与版本边界）and release verification checklists.
