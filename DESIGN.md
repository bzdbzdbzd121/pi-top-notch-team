# pi-top-notch-team — Design Document

## 1. Overview

pi-top-notch-team is a pi agent extension that enables multi-agent collaboration on complex, long-running tasks. Users define teams of specialized agent roles. When a team session starts, the user's current pi session becomes the **Team Lead (TL)**, which orchestrates **Member** agents — each running as an independent `pi --mode rpc` subprocess.

The TL clarifies requirements with the user, breaks down tasks into a plan, spawns Member processes, and coordinates them via a real-time message channel. Members work independently with their own session context and can communicate with each other through the channel. The user decides when the session ends.

## 2. Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    User's pi session                      │
│                                                           │
│  ┌──────────────────────────────────────────────────┐    │
│  │          pi-top-notch-team extension              │    │
│  │                                                    │    │
│  │  ┌─────────────┐  ┌──────────────┐  ┌──────────┐  │    │
│  │  │  Commands   │  │  TL Tools    │  │ Message  │  │    │
│  │  │  (14 cmds)  │  │ (session +   │  │ Router   │  │    │
│  │  │             │  │ autonomous) │  │          │  │    │
│  │  └─────────────┘  └──────────────┘  └─────┬────┘  │    │
│  │                                            │       │    │
│  │  ┌─────────────────────────────────────────┴───┐   │    │
│  │  │            Member Process Manager           │   │    │
│  │  │  (spawn / monitor / restart / terminate)    │   │    │
│  │  └────┬──────────────┬──────────────┬──────────┘   │    │
│  └───────┼──────────────┼──────────────┼──────────────┘    │
│          │              │              │                    │
└──────────┼──────────────┼──────────────┼────────────────────┘
           │              │              │
    stdin/ │ stdout       │              │
           │              │              │
  ┌────────▼──┐   ┌───────▼───┐   ┌─────▼──────┐
  │ pi --mode │   │ pi --mode │   │ pi --mode  │
  │ rpc       │   │ rpc       │   │ rpc        │
  │ Member A  │   │ Member B  │   │ Member C   │
  │ (analyzer)│   │ (mover)   │   │ (verifier) │
  └───────────┘   └───────────┘   └────────────┘
       │                │                │
       └────────────────┼────────────────┘
                        │
              Message Channel (routed via TL)
```

### Communication Flows

| Direction | Mechanism |
|-----------|-----------|
| TL → Member A | TL writes `prompt` JSONL command to Member A's RPC stdin |
| Member A → TL (result) | Member A's RPC process emits events to stdout; TL reads `tool_execution_end` and other events |
| Member A → Member B | Member A calls `team_send_message` tool → `tool_execution_end` event emitted → TL reads from A's stdout → global queue → TL writes `prompt` to B's stdin |

## 3. Package Structure

This project is a **pi package** installable via `pi install ./pi-top-notch-team` or `pi install git:github.com/user/pi-top-notch-team`. The `package.json` declares a `pi` manifest that points pi to the extension entry points.

### Layout

```
pi-top-notch-team/
├── DESIGN.md
├── CONTEXT.md
├── docs/
│   └── adr/
│       ├── 0001-members-as-independent-pi-rpc-processes.md
│       ├── 0002-tl-as-central-message-router.md
│       ├── 0003-agent-initiated-team-sessions.md
│       ├── 0004-team-session-resume.md
│       ├── 0005-pi-upstream-truncation-marking.md
│       ├── 0006-pi-upstream-abort-compaction-rpc.md
│       ├── 0007-pi-upstream-context-usage-reason.md
│       ├── 0008-team-definition-cloud-sync.md
│       └── 0009-dynamic-team-naming.md
├── package.json              ← pi package manifest (see below)
├── scripts/
│   ├── check-goal-reminder.mjs ← Stage 3 static lifecycle/wording/release guard (scans goal-tools.ts + goal-pure.ts + index/prompts/docs)
│   └── run-cloud-sync-smoke.mjs ← 云同步端到端冒烟脚本
├── tsconfig.json
├── index.ts                  ← Extension entry point — TL side (auto-discovered via pi manifest)
├── member.ts                 ← Extension entry point — Member side (auto-discovered via pi manifest)
├── src/
│   ├── commands/
│   │   ├── team.ts             ← Single /team command (15 subcommands + autocomplete)
│   │   └── status.ts           ← StatusProvider type export
│   ├── tools/
│   │   ├── tl-tools.ts         ← 6 TL process management tools 门面 + DI；旧导出保留
│   │   ├── start-annotations.ts / task-args.ts / reply-budget.ts ← 启动附注、参数解析、回复预算与归档
│   │   ├── send-and-wait.ts / batch-compaction.ts ← 等待门控与 execute 编排、批对齐压缩屏障
│   │   ├── goal-tools.ts       ← Goal system: set_goal/finish_goal + settled-boundary reminder delivery（状态单一所有者）
│   │   ├── goal-pure.ts        ← 无状态提醒文案/prompt/marker/messageText/候选匹配纯函数
│   │   ├── agent-session-tools.ts / shared-context-tool.ts / team-name-tool.ts / team-gateway.ts ← 会话工具、共享上下文、命名与默认开启的工具网关
│   │   ├── team-gateway-names.ts / tool-names.ts / agent-session-tool-names.ts / team-name-tool-names.ts ← 工具名常量叶子（session 层可引用）
│   │   └── goal-tools.test.ts / goal-tools.agent-session.test.ts ← Goal 单测与真实 AgentSession 集成测试
│   │   (team_send_message is in member.ts directly)
│   ├── channel/
│   │   ├── message-queue.ts / router.ts / types.ts / response-waiter.ts ← 队列、路由、消息类型、相关匹配
│   │   ├── event-handler.ts    ← Member RPC event handler 门面（旧导出保留）
│   │   └── dedup.ts / team-message-tag.ts / auto-reply.ts / prompt-dispatch.ts / compaction-cleanup.ts / send-to-member.ts ← 阶段 6 拆出的去重/标签/代回复/派发/压缩收口/派发编排
│   ├── process/
│   │   ├── manager.ts / member-process.ts / member-session.ts / member-sleep.ts / idle-release.ts / member-wake.ts ← 进程生命周期、会话、休眠、释放与唤醒
│   │   └── types.ts / rpc-types.ts / duplicate-start.ts ← 句柄类型叶子、RPC 类型模型、重复启动判定
│   ├── setup/
│   │   ├── member-lifecycle.ts / message-channel.ts / dynamic-session-bootstrap.ts ← 成员生命周期、消息通道、动态会话 bootstrap
│   │   ├── tool-call-guard.ts / gateway-wiring.ts / overview-wiring.ts / member-runtime-wiring.ts / session-lifecycle.ts ← 阶段 6 拆出的守卫与接线（index.ts 组合根装配）
│   │   └── member-extension-path.test.ts ← 成员扩展路径解析守卫
│   ├── team/
│   │   ├── definition.ts       ← Team definition YAML types & validation
│   │   ├── store.ts            ← Read/write team definition files
│   │   └── schema.ts           ← YAML schema for validation
│   ├── session/
│   │   ├── state.ts            ← Team session state tracking (structuredClone deep copy)
│   │   ├── context.ts          ← TeamContext shared mutable state interface
│   │   ├── session-tool-visibility.ts / tl-read-guard.ts / team-traces.ts / teardown.ts / manifest.ts / rename-team.ts ← 可见性、TL 限制、痕迹检测、终结、清单与改名
│   │   ├── team-link.ts / interrupted-hint.ts / session-ui.ts ← 恢复指针、中断提示与 UI 窄接口
│   │   └── state-machine.ts    ← Pure function: MemberOperationalState transitions
│   ├── ui/
│   │   ├── member-inspector.ts / member-inspector-state.ts ← 浮窗组件与状态类；阶段 6 拆出 text-wrap.ts / live-message.ts / session-chain.ts / body-builder.ts（旧导出保留）
│   │   └── team-status-widget.ts / member-overview-*.ts / border-*.ts / team-mode-editor.ts 等总览、边框与编辑组件
│   ├── shared/                 ← 零业务依赖辅助（atomic-file/env/errors/fail-open/limits/timers/type-guards/utf8）
│   ├── settings/               ← 设置读写、类型/常量叶子、校验共享纯函数、各 resolver
│   ├── prompts/                ← 预定义/dynamic/agent-initiated 提示词与共享片段（definition-mode.ts 等）
│   ├── sync/                   ← 云同步（配置、计划、应用、冲突决策、统一 git 执行器）
│   ├── config.ts               ← getRootDir() env var override
│   ├── static-scan.test.ts / static-scan-child-process.test.ts / static-scan-boundary.test.ts / type-debt.test.ts ← 静态守卫、依赖边界守卫与类型债棘轮（§42）
│   ├── test/
│   │   ├── fixtures/           ← Test YAMLs + mock-extension-api (with mock Theme)
│   │   └── helpers/mocks.ts    ← 共享测试工厂（阶段 4）
│   └── smoke.test.ts           ← Test infrastructure smoke test
```

### package.json

```json
{
  "name": "pi-top-notch-team",
  "version": "0.1.0",
  "description": "Multi-agent team collaboration for pi agent",
  "keywords": ["pi-package"],
  "type": "module",
  "pi": {
    "extensions": [
      "./index.ts",
      "./member.ts"
    ]
  },
  "scripts": {
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "check:goal-reminder": "node scripts/check-goal-reminder.mjs"
  },
  "dependencies": {
    "yaml": "^2.7.0"
  },
  "peerDependencies": {
    "@earendil-works/pi-coding-agent": "^0.83.0",
    "@earendil-works/pi-tui": "^0.83.0"
  },
  "devDependencies": {
    "typebox": "^1.2.1",
    "typescript": "^5.9.0",
    "vite": "^7.3.6",
    "vitest": "^3.2.0"
  }
}
```

- Both `index.ts` (TL extension) and `member.ts` (Member extension) are declared in the `pi.extensions` array. When pi loads the package, both are registered. The TL extension checks whether it is running in RPC mode (via `ctx.mode`) to determine which features to activate — see §3a.
- Runtime dependencies (e.g., `yaml` for YAML parsing) go in `dependencies`.

### §3a: Extension Mode Detection

Since TL and Member are declared as two separate extensions, but both are loaded into every pi session, each must detect its role at runtime:

| Scenario | `ctx.mode` | Role |
|----------|-----------|------|
| User's interactive session | `"tui"`, `"rpc"`, `"json"`, `"print"` | **TL** — registers /team command with 15 subcommands, waits for `/team start`, `/team dynamic`, or `start_team_session` to activate session tools |
| Member RPC process | `"rpc"` | **Member** — registers `team_send_message` tool, injects team system prompt via env vars |

**Detection logic:**
- `index.ts` (TL side): registers the /team command at load; registers team tools **only on session start** (`onSessionStart` → `ensureSessionToolsRegistered`) and enforces registration+activation at every `before_agent_start` turn boundary (`enforceSessionToolVisibility`). Because pi has no unregister API, tools remain registered after the first session; outside a session they are removed from `activeTools` and therefore not visible or callable. No mode check needed.
- `member.ts` (Member side): checks `process.env.TEAM_ROLE` at startup. If not set, exits early (no tools registered).

**Detection logic in `member.ts`:**

```typescript
export default function (pi: ExtensionAPI) {
  const role = process.env.TEAM_ROLE;
  const teamName = process.env.TEAM_NAME;

  // Only activate if this process was launched as a Member
  if (!role || !teamName) {
    return; // Early exit — no tools registered
  }

  // Register team_send_message tool
  // Inject team system prompt via before_agent_start
}
```

## 4. Team Definition (YAML Schema)

### Location

```
~/.pi/top-notch-team/teams/<team-name>.yaml
```

### Schema

```yaml
# Team name (used as identifier in commands like /team start <name>)
name: "refactoring"

# Human-readable description
description: "负责大型代码重构任务"

# Defaults applied to all Members (optional)
defaults:
  model: "anthropic/claude-sonnet-4"

# Member roles (at least 1)
members:
  - name: "analyzer"            # Unique within team; used as identifier
    label: "代码分析员"            # Human-readable role name (optional)
    systemPrompt: |              # System prompt defining role behavior
      你是一个代码分析专家。你擅长理解代码结构...
    # model: "..."              # Override default model for this Member (optional)
```

### Validation Rules

- `name`: required, lowercase alphanumeric + hyphens, unique per team file, filename-safe
- `description`: required, non-empty
- `defaults.model`: optional, valid model string
- `members`: required, array, at least 1 entry
- `members[].name`: required, same rules as team name, unique within team
- `members[].label`: optional, defaults to `name`
- `members[].systemPrompt`: required, non-empty
- `members[].model`: optional, overrides `defaults.model`

Validation is run at `/team create` time via a validation script (`src/team/schema.ts`).

### Workflow (optional)

Teams may define a **default workflow** that the TL references when coordinating members:

```yaml
workflow:
  # Execution mode: "strict" (must follow order) or "reference" (flexible guide)
  strictness: "reference"
  # Optional description
  description: "标准开发流程：设计 → 编码 → 审查 → 循环"
  # Ordered list of stages
  stages:
    - member: "tl"                    # "tl" for TL-operated stages
      name: "需求对齐"
      description: "与用户对齐需求和方案"
      output: "需求文档"
    - member: "architect"
      name: "架构设计"
      description: "架构方案细化设计"
      input: "需求文档"
      output: "详细设计文档"
      constraints: "考虑可扩展性和技术选型"
    - member: "coder"
      name: "编码开发"
      input: "单个任务"
      output: "代码 + 测试"
      constraints: "TDD，单步提交"
      onFailure:
        returnToStage: "编码开发"     # Stage to return to on failure
        condition: "审查不通过"       # Condition that triggers the fallback
    - member: "reviewer"
      name: "代码审查"
      input: "代码实现"
      output: "审查报告"
  # Optional while-loop sections: repeat stages while condition is true
  loops:
    - condition: "还有未完成的任务"
      stages: ["编码开发", "代码审查"]
```

### Workflow Validation Rules

- `workflow`: optional object
- `strictness`: required, one of `"strict"` | `"reference"`
- `stages`: required, non-empty array
- `stages[].member`: required, must match a `TeamMember.name` (or `"tl"`)
- `stages[].name`: required, unique within main flow
- `stages[].description`: required, non-empty
- `stages[].input` / `stages[].output` / `stages[].constraints`: optional strings
- `stages[].onFailure`: optional object with `returnToStage` (string) and `condition` (non-empty string)
- `loops`: optional array
- `loops[].condition`: required, non-empty (natural language while-condition)
- `loops[].stages`: required, string array — each entry must reference a main-flow stage name

## 5. Commands

All subcommands are registered as a single `/team` command via `registerCommand("team", ...)`. The handler dispatches based on the first argument. Tab completion for team names is supported on `/team start`, `/team show`, `/team delete`, and `/team edit` via `getArgumentCompletions` and a custom autocomplete provider that suppresses file path suggestions.

### `/team create`

**Flow:**
1. User types `/team create`
2. `teamCtx.isCreatingTeam = true`, installs **create-mode widget** (bordered widget `🆕 CREATE MODE` above editor)
3. Extension injects instructions via `before_agent_start` — includes workflow configuration dialogue prompts
4. TL converses with user, auto-derives name/label
4. After member collection, TL asks if user wants a default workflow
5. If yes: TL asks strictness → collects stages (member/name/description/input/output/constraints/onFailure) → asks about loops → confirms
6. On confirmation, TL calls `create_team_definition` tool with optional `workflow` field
7. Tool validates and saves YAML
8. No team session started

### `/team edit <name>`

**Flow:**
1. User types `/team edit <name>`
2. Reads existing team definition
3. Sets `editingTeamName`, installs **edit-mode widget** (bordered widget `✏ EDIT MODE — <name>` above editor)
4. Injects instructions via `before_agent_start` — includes workflow modification prompts
5. TL discusses changes with user (member changes, workflow changes: add/remove/modify stages, loops, strictness)
6. On confirmation, TL calls `update_team_definition` tool with optional `workflow` field
7. Tool reads existing YAML, merges changes:
   - Members in params with missing `systemPrompt` auto-fill from stored data
   - Members not in params (existing but omitted) are deleted
   - Omit a member from `members` array to delete it
   - workflow/defaults not in params preserve existing values
   - Merged result validates and overwrites YAML
8. If workflow was removed, the field is simply omitted from the YAML

Widget is removed on: cancel, `/team start`, `/team stop`, session restart.

### `/team done` / `/team cancel`

- Ends current create or edit operation
- Resets `isCreatingTeam` and `editingTeamName` flags
- Removes create-mode widget (if creating) or edit-mode widget (if editing)
- `/team done` is the primary command; `/team cancel` kept as backward-compatible alias

**Flow:**
1. User types `/team create`
2. `teamCtx.isCreatingTeam = true`, installs create-mode widget (🆕 CREATE MODE)
3. `before_agent_start` injects creation instructions: TL auto-infers `name`/`label` from user's role description
4. TL converses with user, collects info, builds team data
5. TL calls `create_team_definition` tool → validates YAML schema → saves to `~/.pi/top-notch-team/teams/<name>.yaml`
6. `isCreatingTeam` set to `false`
7. No team session is started

### `/team dynamic`

The dynamic mode is split into two phases: **design** and **execution**.

**Phase 1: Design phase** — entered on `/team dynamic`
- `teamCtx.dynamicPhase` is set to `"design"`
- A **whitelist-based** tool guard activates: only team management tools + `read` (soft-limited) + `write` (`.md` only) + third-party orchestration aids (`ask_user_question`, `todo` — whitelisted only, never listed in our prompts; decision #44) are allowed. All other tools (including `bash`, `web_search`, `fetch_content`, `edit`, `ctx_*`, `mcp`, etc.) are blocked at runtime. （user 来源会话路径——agent 来源会话早退旁路白名单，见 §18）
- TL can only discuss with the user, register members with `add_dynamic_member`, and write `.shared-context.md`
- This forces TL to focus on requirements alignment and team design rather than exploring code

**Flow:**
1. Check no active session exists
2. Create the session directory `sessions/<team-name>/`（未命名时 `<team-name>` = `_dynamic_<ts>`）
3. Create in-memory `TeamDefinition` with 0 members, name = that fallback name（设计阶段可经 `set_team_name` 改名，见 §36）
4. `startSession(emptyTeam)` — start session with empty team
5. `teamCtx.isDynamicSession = true`, `teamCtx.dynamicPhase = "design"`
6. Activate TL tools: `pi.setActiveTools([...current, ...tlToolNames])`
7. Install team status widget (displays "设计阶段" with 0 members)
8. `before_agent_start` handler checks `teamCtx.isDynamicSession` and injects **design phase** dynamic mode prompt (see §10)
9. Notify user that dynamic mode is active

**Lifecycle during design phase**

The TL follows the **Orchestration Playbook** (`src/prompts/orchestration-playbook.md`, injected into the design-phase prompt — see §10), a six-stage methodology with explicit completion criteria per stage:

1. **A. Requirements alignment (grilling)** — TL interviews the user one question at a time (with recommended answers), walking a question tree: goal → scope → acceptance criteria → constraints → non-goals. Cannot read/explore code.
2. **B. Task decomposition** — decompose by deliverables, draw the dependency graph (parallel/sequential/join points). Large workloads must be designed as multi-round batches (pilot batch first, inter-batch verification and adjustment).
3. **C. Workflow orchestration & quality reinforcement** — assumes agents make mistakes by default; high-risk stages get reinforcement patterns (parallel redundancy + cross-validation, adversarial debate, develop-review loop, spike-first, human checkpoints).
4. **D. Team design** — roles derived from the workflow.
5. **E. Plan confirmation gate** — TL presents a full plan document (goal, task DAG, workflow with reinforcement rationale, team roster, risks). **Hard rule: no `add_dynamic_member` / `start_member` calls until the user explicitly confirms** (prompt-enforced, not guard-enforced).
6. **F. Landing** — register members with `add_dynamic_member`, write structured Shared Context (§14) including workflow definition and failure fallback, then call `start_member` → **phase transition**

**Phase 2: Execution phase** — entered automatically on first `start_member` success
- `start_member` tool calls `onDynamicPhaseTransition()` callback → `teamCtx.dynamicPhase = "execution"`
- The design-phase tool guard lifts; execution phase whitelist applies (team management + read-only analysis tools + `write`/`edit` on `.md` only + third-party orchestration aids `ask_user_question`/`todo`, whitelisted only — decision #44)（user 来源会话路径；agent 来源会话早退旁路，见 §18）
- TL regains access to `bash`/`read`/`web_search`/`fetch_content`/`ctx_search`/`true_sight_*` for monitoring and coordination, but tools like `ctx_execute`/`mcp` remain blocked
- The `before_agent_start` handler switches to **execution phase** prompt injection
- TL starts remaining Members, dispatches work via `team_send_and_wait`, monitors progress
- Shared Context is updated as needed
- TL reports completion; user runs `/team stop`
- `/team stop` preserves the session directory `sessions/<team-name>/<sessionId>/`（未命名形态即 `sessions/_dynamic_<ts>/<sessionId>/`）、marks its manifest stopped, and resets `dynamicPhase` to `"design"`; `/team resume` restores it（以目录名为权威团队名），`/team delete` only takes YAML team definitions as its entry point

### `/team start <name>`

**Flow:**
1. Read team definition from `~/.pi/top-notch-team/teams/<name>.yaml`
2. Start session state via `startSession(team)`
3. Update router's member list: `router.updateMembers(team.members.map(m => m.name))`
4. Activate TL tools: `pi.setActiveTools([...current, ...tlToolNames])`
5. `before_agent_start` handler checks `session.active` and injects TL system prompt (see §10)
6. Notify user that team is ready

**Lifecycle after `/team start`** (see also: CONTEXT.md):
1. TL clarifies requirements with the user (possibly multiple rounds)
2. TL breaks down tasks, creates a plan, and writes the **Shared Context** (§14)
3. TL calls `start_member` to launch Member RPC processes
4. TL sends Shared Context to Members along with initial task assignments
5. TL and Members communicate via the message channel; TL monitors progress
6. TL updates Shared Context as needed and notifies Members
7. TL reports completion to user when all tasks are done
8. User decides when to run `/team stop`

### `/team stop`

**Flow:**
1. `processManager.stopAll()` — stops all Member RPC processes (SIGTERM → SIGKILL, with `Promise.allSettled` for fault tolerance)
2. `teamCtx.clearHandles()` — clear member process handle map
3. `router.updateMembers([])` — clear message channel targets
4. `pi.setActiveTools([...filter out tlToolNames])` — deactivate TL tools
5. `markManifestStopped(team, sessionId)` — mark `session.json` as `stopped`; **the session directory is PRESERVED** (member contexts + shared context stay resumable via `/team resume`; see ADR-0004). Dynamic sessions reset `teamCtx.isDynamicSession = false`
6. `endSession()` + `resetGoal()` + `resetManifestRuntimeContext()` — clear in-memory state. **Before that**, if a session was active, `teamCtx.sessionEndedNotice = true` — a one-shot notice consumed by the next `before_agent_start`
7. `before_agent_start` handler remains registered but checks `session.active` to skip injection — except the **one-shot session-ended banner**: when `sessionEndedNotice` is set and no session is active, the next turn's prompt gets a ⚠ banner (「团队会话已结束…团队工具已停用…请以普通模式继续」) so the TL stops acting as Team Lead and stops calling deactivated team tools (which would otherwise fail with the cryptic `Tool xxx not found`). It rides the next user-initiated turn — **no new conversation is triggered**. Consumed exactly once; cleared silently if a new session starts first. **Edge-case guards** (stale notice in replaced conversations): `session_start` with `reason: "new"` drops a pending notice (a fresh `/new` conversation has no team history); at consumption, `historyHasTeamTraces()` checks the current entries for durable team traces (assistant `toolCall` named after a team tool, or a `custom_message` entry whose `customType` is in `TEAM_TRACE_CUSTOM_TYPES` — `team-message` plus the entry notice `team-session-notice`, decision #47; the entry notice is the only trace in the common "entered, discussed, never dispatched" shape) and skips the banner when none exist — this covers `/resume` of a *different non-team* conversation, while `/fork`/`/resume` of a team conversation copy the traces and keep the banner (exactly what the TL needs there). No session manager → fail-open (inject). **措辞权威化（真实 E2E 复现后修正）**：细粒度检测发现横幅**一直在注入**，但 TL 仍答「仍是我 Team Lead」——被对话历史里成功的团队工具调用干扰、误以为系统提示过时。横幅改为明确「以本提示为准，对话历史中任何团队会话的痕迹均已失效」+ 解释历史工具调用发生在 stop 之前，实测 TL 从「是，仍是我 Team Lead」转为「不是，团队会话已结束」（见 AGENTS.md 决策 #24）

### `/team resume [团队名或sessionId前缀]`

恢复中断（TL 进程退出/被杀、/new、pi 会话切换）或已停止的团队会话（ADR-0004）。

**Prerequisites (persisted at session runtime):**
- Member pi sessions are always persisted (incremental append-only `.jsonl` under `sessions/<team>/<sessionId>/<member>/`); spawn never passes `--no-session`
- `session.json` manifest: roster (the only durable copy for dynamic teams), origin, dynamicPhase, sharedContextWritten, Goal, startedMembers, memberPids, status (`active` = interrupted / `stopped` = clean stop)

**Flow:**
1. Scan `sessions/*/*/session.json` (incl. `_dynamic_*`), sort by `lastActiveAt` desc; **filter to the current working directory by default** (manifest records the creating TL's cwd — mirrors `pi --resume` project scoping; `--all` lists every directory with cwd shown in labels); arg filters by team name or sessionId prefix; multiple matches → `scrollSelect` picker (label = `teamName (sessionId)`, description = 类型/状态/成员数/时间[/cwd]) — the scrollable+filterable component with a `maxVisible` window, since the built-in `ctx.ui.select` renders ALL options without scrolling and overflows the screen when many sessions are resumable
2. Orphan cleanup: for each `memberPids` entry, verify via `/proc/<pid>/environ` (TEAM_NAME + session path) and SIGTERM survivors (Linux-only, best-effort)
3. Rehydrate: `startSession(teamFromManifest, {sessionId, origin})` — manifest roster is authoritative (YAML supplies description/workflow only); restore `sharedContextWritten`, Goal, `isDynamicSession`/`dynamicPhase`/`agentInitiatedTask`
4. `onSessionStart`（widget + 会话工具注册 + 重注册 team-mode 编辑器工厂——`onSessionEnd` 曾用 `setEditorComponent(undefined)` 将其清除，不重新注册则输入框边框不变色）+ 激活工具（动态团队 + `add_dynamic_member`，agent 来源 + `stop_team_session`）
5. Restart every `startedMembers` entry with `--continue` (full context restore); failures reported, TL may retry via `start_member`
6. Re-stamp manifest `active` with fresh pids; set `teamCtx.resumedFrom` for a one-shot TL prompt banner (next `before_agent_start`): context preserved, in-flight tasks NOT replayed, pending corrIds invalid — TL re-checks member status and re-dispatches

**Resume semantics:** members restore to the last completed entry of their persisted session; work in flight at interruption time is lost (the process died mid-turn) and members come back idle. Task orchestration is rebuilt by the TL, matching pi's own resume model.

### `/team list`

- Scan `~/.pi/top-notch-team/teams/*.yaml`
- Display each team's name and description

### `/team show <name>`

- Read and parse the YAML file
- Display formatted output: name, description, default model, each member's name, label, and prompt preview

### `/team delete <name>`

- Confirm with user
- Delete the YAML file
- Notify user

### `/team clean [团队名]`

只删除成员重启归档（`start_member({fresh:true})` 的产物），不碰任何活数据。**会话进行中也允许**（只删 `.member-resets`，与成员会话目录、名册、共享上下文、消息通道无关）。

**Flow:**
1. 只读扫描 `<数据目录>/sessions/` 下的所有 `.member-resets`（支持 `<团队>/<会话>/.member-resets/…` 与旧扁平布局 `<团队>/.member-resets/…`），统计团队数 / 会话数 / 归档目录数 / 合计字节；**预览 = 干跑，零写操作**。扫描为**有界深度**（`.member-resets` 相对 `sessions/` 最多 4 层，覆盖两种标准形状与「成员名含一个路径分隔符」产生的非标准层级）；**完备性（上限内）**：遇到的每个时间戳形状目录要么进入可删除清单，要么进入 `skipped` 并报告（含非标准层级）——不存在静默漏见的第三种状态；更深的归档根（多级分隔符）不在扫描范围（记入已知限制，不假装覆盖）
2. 预览（`notify`，最多列 6 条路径，其余折叠为「另有 K 个」）：`成员重启归档（范围：全部团队）` + 计数行 + 目录行 + 「只清理 .member-resets 下的归档；团队定义、会话历史、共享上下文不受影响。」
3. `ctx.ui.confirm("确认清理成员重启归档", "将删除 N 个归档目录（合计 X），删除后不可恢复。")`；取消 → 「已取消清理」
4. 逐条删除（同步），空的 `<成员>` 目录与空 `.member-resets` 顺手清理，非空父目录保留；汇总「✅ 已清理 N 个归档目录，释放 X」，失败逐条列出并以 warning 呈现

**安全约束（误删/越界防护）**
- 只删形状完全匹配的目录：`.../sessions/<团队>[/<会话>]/.member-resets/<成员>/<时间戳>/`；时间戳必须匹配 `^\d{8}-\d{6}(-\d+)?$`，成员/会话段不得含路径分隔符；不匹配的条目**跳过并报告**，绝不按父目录整体删除
- 符号链接：归档根 / 成员目录 / 时间戳条目为链接 → 跳过并报告；删除前用 `lstat` + `realpath` 复核，确认仍在 `<数据目录>/sessions` 之内（父目录被换成链接也拦得住）
- 单个目录删除失败（占用/权限）只影响该条，其余继续，逐条列出原因
- 无归档 → 单条提示，不弹确认框
- `/team clean <团队>` 先确认团队存在（定义文件或会话目录任一存在），不存在 → 明确提示且不动其他团队

### `/team status`

- Check if a team session is currently active
- If active, list each Member's process state with status icons (🟢 running / ⚪ stopped / 🔴 error)
- If not active, display "无活跃团队会话"

### `/team help`

- Display usage help listing all subcommands and their descriptions

### `/team setting`

- Interactive settings menu (via `ctx.ui.select`) for global team-session settings. Also available during an active session (affects only subsequently started members).
- Currently supports: **成员默认模型** (default model for members)
  - `跟随当前配置` (follow) — a member spawned later uses the TL's current model at spawn time (tracked via `session_start` + `model_select` events in `index.ts`)
  - `指定模型` (fixed) — pick one of pi's available (logged-in) models from `ctx.modelRegistry.getAvailable()`
- Also supports: **自动压缩** (Auto-Compaction, see §8 Message Channel → Auto-Compaction on dispatch)
  - Second-level menu: `开关切换` / `设置百分比阈值` / `设置 token 阈值` / `清除百分比阈值` / `清除 token 阈值` / `设置超时（分钟）`; loops until Esc
  - The top-level menu label shows the effective configuration summary (e.g. `开启 · 阈值 80%（默认）· 超时 10 分钟`); clearing all thresholds while enabled triggers a one-time notice that the 80% default fallback applies
- Persisted to `<rootDir>/settings.yaml` (`src/settings/settings.ts`), e.g. `memberModel: { mode: fixed, model: "anthropic/claude-sonnet-4-5" }`. Missing/corrupt file falls back to `{ mode: follow }`; `fixed` without a model auto-falls back to `follow`.
- **Model resolution precedence** (`src/settings/resolve-model.ts`, pure function): member YAML `model` > team YAML `defaults.model` > global fixed > global follow (TL current model) > no override (member pi uses its own default).
- The resolved model is passed to the member process as the `--model provider/id` CLI flag at spawn (`MemberProcessConfig.model` in `member-process.ts`). This also wires up the previously inert team-YAML `defaults.model` / `member.model` fields. Already-running members keep the model they were spawned with.
- The model picker uses `src/ui/scroll-select.ts` — a reusable `ctx.ui.custom` component with a `maxVisible` scroll window (default 10, same as pi's `/model` selector), `(n/total)` scroll indicator, PgUp/PgDn support, and a fuzzy-search input (`fuzzyFilter` from pi-tui). pi's built-in `ctx.ui.select` renders ALL options without scrolling, which is unusable for 100+ available models. Small menus (top-level, mode picker) still use `ctx.ui.select`. The `/team resume` session picker also uses `scrollSelect` for the same reason (many resumable sessions would overflow the screen).
- Also supports: **成员思考强度** (`memberThinkingLevel?` in settings.yaml; `src/settings/resolve-thinking.ts`)
  - **设置形态对象化两态**（与 memberModel 同构，键名保留）：`{mode:"follow"|"fixed", level?}`——`undefined`/`{mode:"fixed"}` 缺 level = 默认（不指定）；`{mode:"fixed", level}` = 固定级别；`{mode:"follow"}` = 跟随 TL（spawn 时快照 TL 实际生效级别）。旧字符串形态（P1 迁移前存量 settings.yaml / resume 快照）由 `parseMemberThinkingSetting` 迁移守卫转对象（原始 YAML 值判断，决策 #34 教训），内存态迁移不主动回写磁盘。
  - **三段式菜单**（P3，R8：首项必须保留「默认」）：① `默认（不指定 — 使用 pi 对该模型的默认思考级别）` ② `跟随 TL（当前：<ctx.thinkingLevel 实时值>；未知时显示「TL 级别未知」）` ③ `指定级别…`（二级进 `off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` 选择，当前 fixed 级别带 `●`）。顶层菜单「当前：」经 `describeMemberThinkingSetting(setting, tlLevel)` 显示 merge 后生效值（follow 带当前级别）；子菜单标题同。保存后 settings.yaml / overlay 为新对象形态。
  - **Semantics (支持则用，不支持保持现状)**：配置后，成员启动时若其生效模型支持该级别 → spawn 参数加 `--thinking <level>`；不支持（或无法判定支持集）→ 不传 flag，member pi 使用自己的默认思考级别链（per-model 覆盖 > 全局默认 > 模型自身默认）。**刻意不做就近 clamp**——pi 自身的 `setThinkingLevel` 会 clamp 到最近支持级别，与「保持现状」语义不符；且成员侧 pi 也会 clamp，预检 fail-open 保证「传了什么、生效什么」完全可预测，因此支持性检测在 TL 侧完成，不支持时根本不传 flag。follow 模式下 TL 级别未知（session runtime 未提供/事件未到）同样 fail-open 不传。
  - **TL 级别跟踪（follow 信号源，D4）**：`index.ts` 模块级 `tlThinkingLevel`（与 `tlCurrentModel` 逐行同构）——`session_start` 从 `ctx.thinkingLevel`（ExtensionContext 顶层字段）初始化 + `thinking_level_select` 单监听增量更新（仅实际变化时 emit；模型切换联动走 setThinkingLevel 路径，clamp 后变化则 emit、不变则缓存值本就正确——单事件已完备）。`getThinkingLevel()` 仅命令 ctx 可用，不作设计依赖。buildMemberConfig 两调用点（`start_member` 工具 + `/team resume` 的 `startResumedMember`）均传 `tlThinkingLevel`；菜单显示用命令 ctx 实时值。**实时跟随（向运行中成员广播 `set_thinking_level` RPC）为文档化未来增强**——rpc-mode.js 已存在命令、`get_state` 已返回 thinkingLevel。
  - **Support-set semantics**（逐字复刻 pi-ai `getSupportedThinkingLevels`，版本锚定 pi 0.83.x dist bundle；不 import pi-ai——非本包依赖且 jiti alias 深导入有拼坏前科，见 §17）：非 reasoning 模型仅 `off`；reasoning 模型 `off/minimal/low/medium/high` 默认支持（`thinkingLevelMap` 映射为 `null` 者除外），`xhigh/max` 仅当 `thinkingLevelMap` 存在对应条目。`isMemberThinkingLevel` 校验保持严格不变——`follow` 是模式不是级别，绝不混入级别值域。
  - **Wiring**: `index.ts` 在 `session_start` 缓存 `ctx.modelRegistry`；`buildMemberConfig` 新增 `lookupSupportedThinkingLevels?(modelRef)` 选项——按 `provider/modelId` 在 `getAvailable()` 查模型后返回支持集（查不到/注册表不可用 fail-open）。两个调用点均传入：`start_member` 工具与 `/team resume` 的 `startResumedMember`；崩溃 auto-restart 复用已存 config，flag 自然保留。无生效模型覆盖（source=none）时不检测；团队 YAML `model: "provider/id:high"` 后缀逃生口不受影响（含后缀的 id 匹配不到注册表 → fail-open）。仅影响之后启动的成员。
  - `start_member` 结果附注三态（`describeSpawnThinkingAnnotation`，P2）：跟随成功「思考强度：<level>（跟随 TL，模型支持该级别）」/ 跟随降级「思考强度：跟随 TL，但模型不支持该级别，保持默认」/ TL 级别未知「思考强度：跟随 TL（TL 级别未知，保持默认）」；非 follow 保持既有格式「思考强度：<level|默认>」。
- Also supports: **TL 亲自分析限制**（`tlSelfWorkGuard?`；`src/settings/resolve-tl-self-work-guard.ts` + `src/settings/tl-self-work-guard-constants.ts`，决策 #48）
  - 顶层项 `TL 亲自分析限制（当前：开启 · 每回合 3 次）`（关闭态只显示 `（当前：关闭）`，**不输出次数**，避免「关闭 · 每回合 N 次」自相矛盾）；临时覆盖带 `[临时]`；位置在「消息合并」之后、「成员互发消息」之前。**项名是稳定契约**：守卫拦截文案、豁免清单与首次拦截通知都按 `/team setting →「TL 亲自分析限制」` 引用，改名即死指针
  - 子菜单三项（循环式，Esc 返回）：`开关（● 当前，选中切换）` / `每回合允许次数（整数 ≥ 2，默认 3）` / `恢复默认次数（3 次，保留开关状态）`；非法输入（`0`/`1`/非整数/超出安全整数上限如 `1e30`）不落盘 + 警告（含「下限 2」与「要关闭请用开关」）
  - 语义：开关**同时**覆盖执行阶段派发前拦截与设计阶段 read 频率提醒；**次数只作用于执行阶段**（设计阶段节奏固定 4 次）；四处通知统一含「**下一回合生效（当前回合仍按旧值）**」
  - 完整设计（数据形态、三处校验、提示词三态、异常方向、菜单容量策略、排障判别表、发布检查清单）见 **§35**


## 6. TL Process Management Tools

Nine session-scoped TL tools are registered while a team session is active (six process tools, `write_shared_context`, `set_goal`, and `finish_goal`). They are active and visible only during a team session; because pi has no unregister API, once registered they remain in the registry after teardown and are removed from `activeTools` outside the session, so they are not visible or callable. `add_dynamic_member` is additionally available in dynamic mode; `start_team_session` is the deliberate load-time exception described in §18.

### `write_shared_context`

```typescript
write_shared_context({ content: "# Shared Context\n..." })
```

- **The only sanctioned way to write the team shared context** (`.shared-context.md`)
- Writes `content` (full Markdown, overwrite semantics) to the session's shared-context path via `src/tools/shared-context-tool.ts`
- On success calls `markSharedContextWritten()` — the session flag that **gates `start_member`**: until this tool has been called at least once, every `start_member` call returns an error telling the TL to write the shared context first
- fs write failure → error returned, flag **not** set (fail-open, gate stays closed)
- Direct `write`/`edit` calls targeting `.shared-context.md` are intercepted by the `tool_call` guard and redirected here (keeps the flag accurate)
- Registered on-demand at session start (`ensureSessionToolsRegistered`), activated during team sessions via `teamCtx.tlToolNames`; on both phase whitelists

### `add_dynamic_member` (dynamic mode only)

```typescript
add_dynamic_member({ name: "coder", label: "编码员", systemPrompt: "...", model?: "..." })
```

- Only functional when `teamCtx.isDynamicSession` is `true` (i.e., during `/team dynamic`)
- Adds a `TeamMember` to the in-memory `TeamDefinition` via `addMemberToSession()`
- Refreshes the session state so `buildMemberConfig` can find the member later
- Updates `router.updateMembers()` with the new member list
- Triggers `onDynamicMemberAdded` callback for widget refresh
- Parameters: `name` (identifier), `label` (Chinese display name), `systemPrompt` (role definition), `model` (optional override)
- Error if called outside dynamic mode

### `TlToolsDeps`

```typescript
interface TlToolsDeps {
  pi: ExtensionAPI;
  manager: ProcessManager;
  responseWaiter: ResponseWaiter;
  memberOpsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  messageQueue: MessageQueue;
  createMember?: CreateMemberFn;
  buildMemberConfig?: BuildConfigFn;
  getMemberLog?: GetMemberLogFn;
  /** Called after a member is successfully started (for dynamic mode phase transitions). */
  onDynamicPhaseTransition?: () => void;
}
```

- `onDynamicPhaseTransition` is called after each successful `start_member` execution. In `index.ts`, it checks if `isDynamicSession && dynamicPhase === "design"` and flips to `"execution"`.

### `start_member`

```typescript
start_member({ name: "analyzer" })                 // 首次启动（无旧会话 → 全新）
start_member({ name: "analyzer" })                 // 重启 → 默认尝试续接已有的会话（实际以结果附注为准）
start_member({ name: "analyzer", fresh: true })    // 重启并丢弃该成员的对话上下文
```

- 重复启动守卫（方案 §3.1）：先读进程句柄状态——`running` → 拒绝（附 PID 与三条出路）；`stopped + PID 非空`（正在停止中）→ 拒绝；`stopped + PID 空` /`error`/`idle`/无句柄 → 放行。命中时**零副作用**（不建目录、不写名册、不归档、不触发阶段切换）。同一条消息里并行的两次 `start_member` 只会有一次通过（检查→建目录→登记句柄→`start()` 同步前缀内无 `await`）。`createAndRegisterMember` 内部另有一层结构性兜底（早于操作状态重置，`/team resume` 同样受保护）
- 共享上下文门控（既有）：`write_shared_context` 未调用前拒绝
- Reads the team definition for the named Member's config
- `fresh`（阶段 2）：`true` 时配置层不产生 `resume` 标记（优先级高于自动探测与显式 `resume: true`），并在启动前把成员会话目录下的全部 `.jsonl` 归档到 `<团队会话目录>/.member-resets/<成员>/<YYYYMMDD-HHMMSS[-n]>/`（同步文件 API、失败不阻断启动）
- Resolves the working directory (same as user's CWD)
- Spawns: `pi --mode rpc -e <member-extension-path> --session-dir <session-dir>`
- Sets environment variables on the subprocess (see §8)
- Connects to RPC stdin/stdout
- Adds the Member to the process manager's tracking
- Registers RPC event listener for `tool_execution_end` to detect `team_send_message`
- 结果会话附注（阶段 4，只报事实）：启动前扫目录 + （仅「未 fresh 且有文件」时）启动后一次 `get_state`（3s 超时，失败不阻断）→ `已续接（历史 N 条）` / `⚠ 未续接（查询到 0 条）` / `无法确认（查询失败）` / `全新会话（此前无可续接历史）` / `全新会话（已归档 N 个 → 路径）` / `⚠ 有 M 个未能归档`；`details` 带 `sessionMode` / `resumeRequested` / `archivedFiles` / `archiveDir` / `archiveFailures` / `memberArchiveCount` / `memberArchiveBytes` / `messageCount`
- 工具说明与 promptGuidelines 写明：默认**尝试**续接（实际是否续接以结果附注为准）、`fresh` 的代价与边界（不回滚文件、不动共享上下文）、已运行会被拒绝

### `stop_member`

```typescript
stop_member({ name: "analyzer" })
```

- Sends SIGTERM to the Member's process
- If process doesn't exit within grace period, sends SIGKILL
- Removes from process manager tracking
- 结果：`{ name: "analyzer", status: "stopped" }`；**仅当该成员确有会话文件**时追加「此前的会话已保留；再次 start_member 会尝试续接它（实际是否续接见启动结果；需要全新上下文时传 fresh: true）」——对没有历史的成员不说假话

### `list_members`

```typescript
list_members()
```

- Returns array of all Member process statuses:
```json
[
  { "name": "analyzer", "pid": 12345, "status": "running" },
  { "name": "mover", "pid": 12346, "status": "running" },
  { "name": "verifier", "pid": null, "status": "stopped" }
]
```

### `get_member_log`

```typescript
get_member_log({ name: "analyzer", lines: 10, maxContentLength: 200 })
```

- Reads the Member's session file via `get_messages` RPC command
- Returns last N messages from that session
- `maxContentLength` truncates each message (default 200 chars) using `slice(0, max-3) + "..."` so total length = maxContentLength
- Useful for TL to check what a Member has been working on

### `wait_and_get_member_status`

```typescript
wait_and_get_member_status()
```

- Returns the operational status (idle/working/compacting/crashed/stopped) of all members
- **Blocks** until all members are **stopped** before returning (same gate as `team_send_and_wait`: state table not busy AND run lifecycle settled — decision #38 + #57). The gate evaluates immediately, re-evaluates on every "quiescent" flip, and keeps a 1s fallback recheck plus a 5s probe for missing events; a member whose answer was already delivered and is only doing post-answer threshold compaction counts as stopped. Latency once everyone is truly stopped is milliseconds (see §40)
- Quick path: if all members are already idle, returns immediately without polling
- If no members have been started, returns immediately
- Use before `get_member_log` to determine if a member is busy or crashed

### `team_send_and_wait`

```typescript
// Single member:
team_send_and_wait({
  tasks: [{ to: "analyzer", content: "分析这段代码" }],
  nextSteps: "收到分析结果后指派 mover 执行重构",
})

// Batch mode — multiple members concurrently:
team_send_and_wait({
  tasks: [
    { to: "security-reviewer", content: "审查 XSS 风险" },
    { to: "perf-reviewer", content: "审查性能瓶颈" },
    { to: "style-reviewer", content: "审查命名规范" },
  ],
  nextSteps: "汇总所有审查意见",
})
```

- **Blocks** the tool until ALL members are **stopped** (mandatory gate, same detection as `wait_and_get_member_status`: state table not busy AND run lifecycle settled — decision #38 + #57). The gate evaluates immediately, re-evaluates on every "quiescent" flip, rechecks every 1s as a fallback, and probes a member once after 5s when events are missing. Replies arriving early do NOT end the wait — a member that replied may still be finishing its turn, and non-targeted members may still be processing earlier dispatches. Once everyone is truly stopped the tool returns in milliseconds (see §40)
- **Batch mode**: multiple `{to, content}` entries in the `tasks` array are **sent concurrently** via the message queue. Replies are collected as they arrive and returned together when the gate opens
- **Partial results**: if some members become idle without replying (e.g. crash), the tool returns results from completed members with ⚠ markers for failures
- **Batch vs Sequential decision rule**:
  - **Batch** when tasks are **independent** — no task's output is needed to craft another task's instruction. All members work simultaneously. Wall-clock time ≈ slowest single task.
  - **Sequential** (one call per task) when task B's instructions **depend** on task A's result. Each task waits for the previous one. Wall-clock time = sum of all task durations.
  - **Mixed strategy**: batch independent discovery tasks (A+B), then use combined outputs to craft a dependent task (C). This is often the most efficient pattern.
- **Correlation matching**: each task gets its own `<corr:...>` tag for independent matching. Supports chain workflows: Member A can forward the tag to Member B
- **同一 corrId 的后续消息归入回复（用户现场问题修复）**：`response-waiter` 是「第一条匹配即消费」，成员先发一句「确认收到」就会占掉 corrId 槽位，真正的结果随后到达只能当旁路消息——TL 会误判「成员没回」。现在等待期缓冲里**同类 corrId 的消息**（`TeamMessage.correlationId` 命中本次任务的 corr）在门控打开后按到达顺序渲染为 `[<from> reply]` 段；只有真正无关的消息才是 `[<from> message]`，`details.bufferedMessages` 也只数后者（多段回答不丢：A 段 + B 段场景靠顺序拼接而非「后者覆盖」）
- **结果内联预算与归档（本轮修复）**：工具结果会被宿主的上下文压缩整段替换——本机 context-mode 的 `REPLACE_TRIGGER_BYTES = 4096`：超过就把结果索引，只回「最相关片段 + 一条 ctx_search 指针」，TL 看不到回复正文（实测约一半调用的结果被替换）。现在结果被压进 `RESULT_INLINE_BYTE_BUDGET = 3600` UTF-8 字节（**能归档时**才有这个保证；归档失败则有意识地返回全文，见下）：超出时把**完整结果原文**写入 `<会话目录>/replies/replies-<时间戳>-<随机>.md`，内联部分每段按字节裁剪为「头 60% + 尾 40%」（不切断码点/代理对），并附归档路径与 `read` 指引；`nextSteps` 也参与预算分配（不够时同样头尾裁剪并记 `details.nextStepsTruncated`），否则「长 nextSteps / 多段」会把结果重新推过阈值。`details.replyArchive` / `details.replyTruncated` 给结构化事实。归档失败（无会话目录、写入异常）→ **不裁剪**，返回全文并记 `details.replyArchiveFailed`（绝不静默丢内容，但此时结果可能被宿主替换，TL 有据可查不变量已破）；结果未超预算 → 零文件、逐字节不变。归档目录与成员会话同级，`/team clean` 只处理 `.member-resets`，不会动它
- **Auto-injection**: if a member's reply is directed to `"tl"` but lacks a `<corr:...>` tag, the TL extension automatically appends the most recent pending correlation ID for that member. This ensures responses are matched even if the member AI forgets to include the tag
- **Wait budget**: by default the gate has a 15-minute diagnostic deadline (`waitTimeoutMinutes`; `0` restores unlimited waiting). The pre-gate drain, the gate and the post-gate drain share this ONE total budget (decision #57); once the budget is spent the gate performs a single immediate evaluation and returns the diagnostic instead of opening a new window. On expiry it returns partial results plus suspected stuck members and recovery guidance instead of hanging forever. `/team stop` also cancels all pending waits
- **派发前目标校验（阶段 5）**：每个显式目标先查进程句柄——**明确未在运行**（`stopped` / `error`）→ 立即返回「无法派发：目标成员 "x" 当前未在运行（已停止或崩溃）。请先 `start_member("x")` 后再派发；本次没有发送任何任务」，**零副作用**（不入队、不注册 corrId、不写状态）。句柄不存在（从未启动）保持既有「不存在或未启动」语义；查询依赖未接线/查询抛错 → fail-open
- **发送层检查与失败恢复（阶段 5）**：真正派发前（`dispatchPromptTextToMember`）同理拦截（覆盖广播、合并包 flush、压缩补发等不经工具校验的路径，不写乐观的「工作中」）；发送抛错时把「工作中」**恢复为写入前的值**（先比较再写，不覆盖进程退出写入的真实状态），并标记等待失败 + 通知 TL
- **Cancellation**: on `/team stop`, all pending waits are cancelled

**防截断协议（P3）**：promptGuidelines 内置 5 条，从源头降低截断概率（长 content 是校验失败首要诱因）。P1/P2 已保证截断形态不再以误导性框架错误出现（schema 放宽 + prepareArguments 规范化 + 截断语义提示），本协议在此基础上降低**截断发生的概率**：

1. **长 content 拆分** — content 超 ~800 字符时拆分为多次调用，或指示成员读取文件路径。**任务详情不写入 `.shared-context.md`**：该文件全员共享且 `write_shared_context` 全量覆盖，一次性任务详情写入会污染其他成员上下文，批处理并发覆盖存在竞态（D6 裁决）——引用成员私有或独立文件路径。
2. **键序** — tasks 条目**先写 to 再写 content**：键序决定截断后幸存字段（输出被截断时靠后的字段丢失，γ 独立实证）。
3. **tool call 数量** — 每回合控制在 1-2 个：同批多个 tool call 挤占输出预算，后面的 tool call 更容易被截断（β 场景）。
4. **短重试** — 收到 Validation failed（缺 to/content）→ 立即用更短的 content 重试，**不要原样重发**（原样重发 → 再截断 → 再失败的死循环，β）。
5. **未知成员疑截断** — 收到"未知成员"错误 → 先怀疑 to 被截断（常见截半形态如 `"c"`），重发完整成员名。

定位为引导性 best practice 而非强制架构（γ）：截断 vs 模型漏生成无法从落盘参数区分，两条路径修复手段相同。

**Difference from `team_send_message`:**

| tool | behavior |
|------|----------|
| `team_send_message` | Fire-and-forget. Message sent, tool returns immediately. |
| `team_send_and_wait` | Messages sent, tool blocks until ALL members are idle (replies collected as they arrive). Combined response content returned as tool result, NOT injected into TL context via `pi.sendMessage()`. |

## 7. Member Tool: `team_send_message`

Registered by `member.ts` extension loaded in each Member's pi RPC process.

```typescript
team_send_message({
  to: "mover",                    // target member name, or "tl" for Team Lead
  subject: "分析结果",             // optional subject
  content: "依赖分析完成..."        // message body
})
```

- The `execute` function returns the message data as the tool result
- **长度硬上限（`MEMBER_REPLY_MAX_CHARS = 600`，**仅约束 `to: "tl"`**；成员互发不受影响）**：回复会被内联进 TL 的 `team_send_and_wait` 工具结果，而宿主的上下文压缩在结果超阈值时会把整个结果换成指针（见 §6 `team_send_and_wait` 的内联预算）。因此回复 TL 的 `content` 超 600 字符**直接拒绝发送**并给出「写入文件 + 回路径与摘要」的重写指引（`details.replyTooLong`）；提示词侧同一常量插值，成员提前知道上限。口径：600 汉字 ≈ 1.8 KB，**一人回复可内联全文，两人以上就可能走归档裁剪**——上限的作用是把历史常见的 2 KB+ 降到 ~1 KB 量级，不是「多成员也能完整内联」。上限只约束成员→TL 的一条消息，不影响成员内部工作与文件产出
- The TL detects this via `tool_execution_end` event where `toolName === "team_send_message"`
- TL extracts `{ from: "<sender>", to, subject, content }` from the event's result
- TL enqueues the message into the message queue for routing

## 8. Message Channel

### Architecture

```
Member A's RPC stdout
  │
  ▼
event-handler.ts (createMemberEventHandler)
  ├── agent_start → transitionState("working")
  ├── agent_end   → transitionState("idle")
  ├── tool_execution_end (team_send_message)
  │     → extract msg → dedup (recentlyProcessedMessages)
  │     → auto-populate correlationId → enqueue
  ├── process_exit / process_error
  │     → transitionState("crashed" / "stopped")
  │     → notify TL
  │     → processManager.handleExit() (auto-restart bridge)
  │        ├── Crash tracking (sliding window)
  │        ├── Exponential backoff timer (1s/2s/4s/8s/16s)
  │        └── Crash-loop detection → freeze member
  └── backup: parse <team-message> tags from assistant text

Message Queue (FIFO)
  │
  ▼
Router (processes one message at a time; 决策 #41 拦截分支见图后说明)
  │
  ├── from === to            → self-skip, 不路由
  ├── to === "tl"            → （先行 return，不受互发禁令影响）
  │     → ResponseWaiter.check(msg.correlationId or scan content for <corr:...>)
  │       ├── MATCH → resolve pending wait (skip pi.sendMessage())
  │       └── NO MATCH → team_send_and_wait 等待在飞（S3，决策 #39）：
  │                     入 tlWaitGate 扩展侧缓冲，门控打开后并入
  │                     team_send_and_wait 工具结果一并返回（[from message] 段落）
  │                     否则 → inject into TL's session via pi.sendMessage(msg, {deliverAs:"nextTurn"})
  │                     (S2 阶段 1：进 _pendingNextTurnMessages，下一次任意回合统一注入，零 steer)
  │
  ├── to === "<member>"     → S1 coalescer (阶段 2): 无 corrId ∧ 非 "all" ∧ 接收方
  │                           working/桶非空 → 入 per-receiver 桶（agent_end 回合
  │                           边界合并派发，单次 working 周期）；否则立即派发 prompt
  │                           （含 corrId 到达且桶非空时先 flush 合并包再派发，FIFO 保序）
  ├── to === "all"          → write prompt to ALL Members' RPC stdin (不合并)
  └── to === unknown        → log warning, drop

### Peer-messaging 拦截分支（决策 #41，P4 — 详见 §28）

位置：`from === to` 早退与 `to === "tl"` 先行 return 之后、`to === "all"` / `memberSet.has(to)` 分支之前。两个进队口（`team_send_message` 工具路径与 assistant 正文 `<team-message>` 标签备份路径）都经 `messageQueue → router.route()`，单点拦截天然全覆盖。

```ts
const peerBlocked =
  config.isPeerMessagingAllowed !== undefined &&
  !config.isPeerMessagingAllowed() &&
  memberSet.has(from) &&                      // 发送方是成员：TL 派发（from="tl"）与未知来源豁免
  (to === "all" || memberSet.has(to));        // 仅作用于有效互发目标
if (peerBlocked) {
  config.onPeerBlocked?.(from, to);
  return;                                     // 不进入下游 coalescer / 压缩 pending / 派发
}
```

### Message Types

```typescript
interface TeamMessage {
  id: string;          // uuid
  from: string;        // sender member name or "tl"
  to: string;          // target member name, "tl", or "all"
  subject?: string;
  content: string;
  timestamp: number;   // Date.now()
  correlationId?: string;  // for send_and_wait matching
}
```

### Routing to a Member

Messages addressed to a member are written to the member's RPC stdin as a `prompt` command carrying `streamingBehavior: "followUp"`. The TL-side operational state (`memberOpsStates`) is derived from `agent_start`/`agent_end` events and cannot exactly track pi's streaming window: pi keeps `isStreaming` true through the post-`agent_end` settlement phase (listener drain, auto-retry, auto-compaction continuation — potentially tens of seconds), while the state machine already shows `idle`. With `followUp`, a prompt that arrives while the member is still streaming is queued by pi itself (the ground truth) and delivered when the current run finishes, instead of being rejected with `Agent is already processing` and silently lost. When the member is idle the flag has no effect.

Channel prompts are sent fire-and-forget (`sendCommand`, no RPC id attached). If the member's RPC layer still rejects a prompt (e.g. member model/auth failure), the error response arrives as a plain event with no id. `createMemberEventHandler` matches `{type:"response", command:"prompt", success:false, id:undefined}`: it resolves any pending `team_send_and_wait` for that member with a `[消息未送达]` reason and notifies the TL via a `team-route` message. Responses carrying an id belong to `sendCommandAndWait` callers (stats / compact / Member Inspector), which consume their own errors and are skipped.

### S1 message coalescing (消息合并, 阶段 2)

Member→member messages WITHOUT a wait chain (no `correlationId` ∧ not `to:"all"` ∧ not an Inspector direct message — direct messages bypass the channel entirely) are merged per receiver at the dispatch layer (`src/channel/message-coalescer.ts`, pure state + flusher hook; `createSendToMember` registers the flusher, the event handler flushes/drains the SAME shared instance):

- **Bucket** (`Map<receiver, CoalescedEntry[]>`): cross-sender, per-message sender annotation preserved. Enqueue only when the receiver is `working` or the bucket is already non-empty — an idle receiver with an empty bucket still gets immediate dispatch (zero added latency).
- **Flush points**: ① receiver `agent_end` (the turn boundary — the batch concept: busy-arriving messages were going to wait for the current turn anyway, so merging adds zero delay); ② a corrId message arriving while the bucket is non-empty (flush the merged package FIRST, then dispatch the corrId message — both go into pi's followUp queue, FIFO preserved, gamma D6); ③ after `compaction_end` close+flush (defensive, idempotent); ④ process_exit / process_error / teardown → drain + notify the TL with the dropped count (no retry — no wait chain, no retry contract; also eliminates any idle+bucket stall state).
- **Merged package format**: `[消息通道 - 来自 <sender>]（合并包：共 N 条未处理消息，请在一个回合内全部处理）` + numbered per-message lines `【消息 i/N｜来自 <sender>】<content>` (subject preserved) + `处理要求：逐条处理；如需分别回复，请在回复中注明对应消息编号`. One merge = one working cycle — state machine / wait tools / widget / inspector need zero changes.
- **Limits & degradation**: `takePrefixForFlush` (pure) takes the longest prefix ≤ `maxBatchSize` (default 5) messages AND ≤ `maxBatchChars` (default 4000) chars; leftovers stay in the bucket for the next flush point; a single oversized message is taken alone (dispatched unmerged); the char budget is capped below the hard `MAX_COMMAND_SIZE` (1MB) guard.
- **corrId red line (structural)**: corrId messages never enter the bucket — a wait chain merged into a batch would deadlock (the wait never closes) and multi-corrId batches break the single `lastPendingCorrId`. `skipAutoCompact` messages always carry a corrId, so they bypass too.
- **Compaction interaction**: two orthogonal buckets — during `compacting` messages go through the EXISTING `queueDuringCompaction`/`flushPending` path (per-message, all locked invariants untouched); a merged package goes through the FULL dispatch path (`dispatchWithAutoCompact`: compacting branch + ONE auto-compaction check + pending drain + dispatch), so a package that triggers compaction enters the compaction pending as a single message and dispatches whole afterwards.
- **Settlement window** (agent_end → TL sees idle, pi still streaming): messages arriving then match "idle + empty bucket" → immediate followUp dispatch (queued by pi, FIFO). Correct and accepted (alpha B-3).
- **Settings**: `TeamSettings.messageCoalescing { enabled?, maxBatchSize?, maxBatchChars? }` (default enabled), `/team setting` menu entry; disabled → the pre-S1 per-message path (fail-open, 场景 I).

### Routing to TL

The TL is the user's pi session, not an RPC process. Messages addressed to `"tl"` are delivered with `pi.sendMessage(msg, { deliverAs: "nextTurn" })` (S2 阶段 1, 决策 #36): the message goes into pi's `_pendingNextTurnMessages` and is injected into the TL's context at the start of the **next arbitrary turn** — never steering a streaming TL turn, never spawning a turn while idle. Version-verified against peerDep 0.83.0 (dist/core/agent-session.js `sendCustomMessage` nextTurn branch at ~1075-1077, injection at prompt() ~876-880; `SendMessageHandler` type includes `"nextTurn"`). Wait replies are consumed by `resolveIfWaiting` before this path (zero impact); system notifications (crash/rejection/compaction/teardown) and `team-route` routing errors stay immediate. Consequence (accepted semantics): while the TL is idle, member messages are held until the next turn instead of appearing instantly.

**S3 amendment (阶段 3, 决策 #39 — wait-gate buffered, returned INSIDE the tool result)**: while a `team_send_and_wait` wait is in flight, non-reply member→TL messages buffer in the extension-side `tlWaitGate` (`src/channel/tl-wait-gate.ts`) instead of pi's nextTurn queue (which has no public drain API — the buffering decision must be made at message-arrival time). When the mandatory all-idle gate opens (decision #38), `waitWithAllIdleCheck` drains the gate and appends each buffered message to the tool result as an `[from message]` section (subject included, no meta headers) after the reply parts and before the nextSteps footer — the TL reads replies and wait-period messages in ONE history entry, zero separate injections. Rationale (user ruling): the mandatory all-idle gate spans the members' entire working window, so non-reply messages can only arrive while the gate is active — there is nothing to deliver outside a wait. Esc-abort safe (verified in agent-loop.js `executeToolCallsSequential`): a completed tool result is pushed into context BEFORE the abort-break, so the result (buffered messages included) survives to the next turn. Design history: v1 delivered via a plain `pi.sendMessage` without `deliverAs` (steer branch — during tool execution the agent run is active and the steering queue drains after tool results / before the next completion; verified against the real AgentSession, then removed in v2 in favor of the simpler in-result return). No-wait periods (late post-settlement messages, Inspector-driven replies) keep pure S2 nextTurn semantics; the batch-barrier window (before `beginWait`) also stays S2.

### Auto-Compaction on dispatch

When the router delivers a message to a member (`createSendToMember`, implemented in `channel/send-to-member.ts` and re-exported by `channel/event-handler.ts`) and the member is currently `idle`, Auto-Compaction runs before the prompt is sent:

```
dispatch to idle member
  → transitionState(compaction_started)          [synchronous — closes double-dispatch race]
  → get_session_stats (3s timeout)
  → shouldCompact(usage, cfg)?                   [percent OR tokens, either configured one triggers]
      → yes: compact RPC (await up to timeoutMinutes, default 10)
  → transitionState(compaction_completed) → send prompt → working
  → flush messages queued during compaction
```

- **Fail-open**: stats query failure, compaction failure, or timeout all end with the prompt dispatched anyway + a TL notification. Success is silent — the TL is only notified when a configured compaction did *not* happen.
- **At most one compaction per dispatch** — no post-compaction re-check loop.
- **`compacting` operational state** (`idle`/`working`/`compacting`/`crashed`/`stopped`): the compaction turn's own RPC `agent_start`/`agent_end` events are shielded in the state machine (`task_started`/`task_completed` on `compacting` are no-ops), so the all-idle wait logic treats compacting as busy with no changes to the wait code. Shown as 🗜 in the team status widget and Member Inspector (with a `（压缩中）` footer hint); the widget polls context usage at the active interval while any member is compacting.
- **Queueing**: messages routed to a member while it is compacting are held in a per-member pending list and flushed (in order, via the normal prompt path) after compaction completes. Member Inspector direct input during compaction is sent as `follow_up`/`steer` (busy semantics).
- **Scope**: only the message-channel dispatch path is covered — Member Inspector direct `prompt` messages bypass Auto-Compaction (the user can compact manually via the inspector's compact control).
- **Configuration** (global `/team setting`, no team-YAML override): `autoCompact: { enabled (default true), thresholdPercent? (1–100), thresholdTokens? (positive int), timeoutMinutes (default 10, ≥1) }`；顶层通用等待预算 `waitTimeoutMinutes?`（default 15, 0 = unlimited，独立于自动压缩——wait 工具 all-idle deadline 与批屏障共享，见 §1.3） in `<rootDir>/settings.yaml`. Enabled-but-no-thresholds falls back to 80% (flagged `percentIsDefaultFallback` so the settings menu shows `80%（默认）`). Resolution + threshold check are pure functions in `src/settings/resolve-auto-compact.ts` (`resolveAutoCompact` / `shouldCompact` / `describeAutoCompactSetting`); the config is re-read from disk on every dispatch so mid-session changes take effect immediately.

### Shared runtime + skipAutoCompact + batch barrier (阶段 1–3)

**Shared runtime** (`src/channel/auto-compact.ts`): all compaction primitives (`queryStats`/`shouldCompact`/`beginCompaction`/`compactNow`/`endCompaction`/`queueDuringCompaction`/`flushPending`) and the per-member pending queue live in ONE `AutoCompactRuntime` instance created by `createMessageChannel` and injected into both the inline dispatch path (`SendToMemberDeps.autoCompact`) and the batch barrier (`TlToolsDeps.autoCompact`). Results are discriminated unions (`{ ok: true, stats? } | { ok: false, error }`) carrying the real RPC failure reason. `queueDuringCompaction` refuses (returns false) when the member is not `compacting` — a defensive invariant against orphaned messages.

**skipAutoCompact** (`TeamMessage.skipAutoCompact?: boolean`, phase 2): the ONLY signal that the compaction decision was already made elsewhere. When set, the inline path skips its stats/compact check entirely and dispatches directly — prevents a second compaction when usage is still over threshold after a compact (E12) and enforces at most one compaction per dispatch. Only the batch barrier produces marked messages; member inter-sends / Inspector direct / unbatched TL messages never carry the marker.

**Batch barrier** (`sendAndWaitExecute`, phase 3) — unified start for parallel batches: when `tasks.length > 1` and auto-compaction is enabled, ALL prompts of the batch are dispatched only after the LAST needed compaction completes — none may start early. Architecture invariant E1: the whole barrier runs BEFORE corrId registration and enqueue, so no wait detection can fire early (test-locked: messageQueue stays empty until all compactions end).

```
sendAndWaitExecute(tasks)  [tasks.length > 1 && autoCompact enabled && DI wired]
  → planBatchCompaction(deduped explicit targets)   [pure: idle→query / compacting→wait / other→skip]
  → WAIT: compacting members polled to idle (1s; within batch budget)   [E3: never re-compact]
  → PREPARE: parallel get_session_stats (3s each, per-member fail-open)
  → S: members over threshold
  → WAIT (toWait): polled out of compacting — SILENT (the barrier is internal;
      the TL only experiences a longer wait); releases when
      every toWait member is OUT of compacting (idle/crashed/stopped — a crashed
      or stopped member never reaches idle and must not hang the poll)
  → COMPACT: S serial — beginCompaction (sync) → compactNow → endCompaction (finally reset)
      per-member fail-open: failure → continue (silent); member still marked (skip)
      maxWait budget exceeded → stop the NOT-YET-STARTED compactions, dispatch batch as-is (silent)
      (a compaction already in flight runs to its own timeout — expected)
  → COMMIT: register all corrIds → enqueue all messages
      skipAutoCompact: true ONLY on members that got a compaction attempt
      (success or failure); budget-skipped / non-S members carry no marker
      → inline path gives them a natural second chance
  → waitWithAllIdleCheck (unchanged)
```

- **Serial compactions**: at most one compact RPC at a time — without PD separation, concurrent compactions are concurrent prefill bursts, the exact problem this feature solves.
- **Compacting members** (inline-path compaction already in flight, or a previous batch left running after Esc): counted into the wait set, polled out of compacting (idle/crashed/stopped all release — a dead compaction cannot be aligned), never re-compacted (D3 — replaces any lock-based approach).
- **Silent by design**: the barrier is FULLY silent to the TL — no `[批屏障]` notices are sent (wait start, compaction start, per-member failure, and budget overrun are all invisible; the TL only experiences a longer wait inside `team_send_and_wait`, and the batch dispatches as-is in every case). Fail-open behavior is unchanged; the inline dispatch path keeps its own existing failure notification.
- **maxWait budget** (顶层 `waitTimeoutMinutes`, default 15 min, 0 = unlimited — 通用等待预算，与 wait 工具 all-idle deadline 共享): total budget shared by the WAIT phase and all compactions. On exhaustion: the not-yet-started compactions are skipped, the batch is dispatched as-is (silent). Members not yet attempted carry no marker.
- **Scope**: barrier covers only the tasks[] explicit targets; `to:"all"` is rejected by the existing unknown-target validation (broadcasts are not batch semantics); member inter-sends and Inspector direct messages never participate (manual intervention wins). Single-task batches and disabled auto-compaction take the legacy path with zero pre-check.

### Detecting Member-to-Member Messages

The TL extension listens for `tool_execution_end` events on each Member's RPC stdout stream. When the tool name is `team_send_message`, the TL:

1. Extracts the message from the event's `result.content`
2. Wraps it into a `TeamMessage` with the sender's name
3. Enqueues it

A secondary text-based fallback parse also scans the Member's assistant text output for `<team-message>` tags, to catch cases where the LLM writes out a message instead of calling the tool.

## 9. Member Awareness (Environment Variables)

When TL spawns a Member's pi RPC process, it sets these environment variables:

```bash
TEAM_ROLE=analyzer              # member name from YAML
TEAM_ROLE_LABEL=代码分析员        # human-readable label
TEAM_NAME=refactoring           
TEAM_MEMBERS='["analyzer","mover","verifier"]'   # JSON-serialized array of member names
TEAM_MEMBER_DESCRIPTION="你负责分析代码依赖关系..."   # system prompt content
TEAM_SESSION_DIR=~/.pi/top-notch-team/sessions/refactoring/<sessionId>/analyzer/  # session storage (isolated per session)
TEAM_SHARED_CONTEXT_PATH=~/.pi/top-notch-team/sessions/refactoring/<sessionId>/.shared-context.md  # shared context file path
```

The `member.ts` extension reads these in `session_start`, then in `before_agent_start` injects a system prompt preamble that covers: team identity, member role description, team member list, collaboration rules (including `team_send_message` usage, task completion reply requirement, and file-based deliverable output for reports/plans/designs). Members are also instructed to preserve `<corr:...>` tags when replying to TL, and are given the Shared Context file path when available.

完整的注入提示词代码见 `member.ts` 中的 `before_agent_start` 处理器。提示词涵盖：团队身份、角色描述、成员列表、协作规则（消息通道使用、完成后回复TL、文件式产出物传递、corr 标签保留），以及**沟通风格要求**（简洁精炼、剔除客套、保留术语原样）。

## 10. TL System Prompt Injection

The `before_agent_start` handler injects different prompts depending on the session type and phase:

- **Normal team session** (`/team start <name>`): Full TL prompt with team info, delegation principles, workflow stages
- **Dynamic mode — design phase** (`/team dynamic`, phase="design"): A stripped-down prompt that focuses only on requirements discussion and team design. Explicitly lists forbidden actions. TL is told its "code abilities are in sleep mode". Defines a six-stage design process (A–F) with completion criteria, and appends the full **Orchestration Playbook** loaded from `src/prompts/orchestration-playbook.md` (runtime file read relative to the module, cached, with an inline fallback summary if missing). Includes the plan confirmation gate: TL is forbidden from calling `add_dynamic_member`/`start_member` before explicit user confirmation
- **Dynamic mode — execution phase** (after first `start_member`): Similar to the normal team session prompt, with delegation principles and workflow guidance. Adds batched-dispatch guidance: when the workflow defines batches, TL dispatches batch-by-batch (verify each batch before sending the next) and reports progress as "批次 N/M"

两种模式（预定义团队与 dynamic 执行阶段）都会注入**同一个**共享提示词块 `MEMBER_RESTART_GUIDANCE`（`src/prompts/member-restart-guidance.ts`，决策 #49）：三类可判定的重启理由（崩溃 / 长时间无响应 / 明显跑偏）+ 默认**尝试**续接（实际是否续接以结果附注为准）+ `fresh` 的代价与边界（不回滚文件、不动共享上下文）。此前两处各有一份逐字相同的硬编码副本，只改一处会留下相反指引；测试锁定两处注入的是同一常量。工具清单行同步为 `start_member(name, fresh?)`。agent 自主会话提示词**不注入**（已很长，工具说明与指引已覆盖）。

The prompt builder function `buildDynamicModePrompt(team, phase)` in `src/prompts/dynamic-mode.ts` returns different content based on the `phase` parameter.

When `/team start` creates a team session, the extension sets up a `before_agent_start` handler that injects a structured prompt with the following sections:

- **角色定义**: "你现在是一个 Team Lead"
- **常驻状态声明**: 团队块标题之后、第一动作协议之前注入 `buildTeamStateDeclaration`（`src/prompts/session-transition-notice.ts`，决策 #47）——声明「本段是当前唯一有效的状态说明」、历史里进入本会话之前的做法属于普通模式不构成本回合授权，并给出阶段正确的下一步（预定义/动态执行阶段为派发，设计阶段为确认门）。历史断言只限定于「进入之前」+「与本提示冲突」，不否定会话内的合法 read/.md 写入/resume 历史
- **团队信息**: 名称、描述、成员列表
- **核心原则：委派优先**: 明确 TL 的职责是委派而非执行，能交给 Member 做的事绝不自己做。成员完成任务后不得主动停止其进程。TL 可以编写 .md 文档（共享上下文、ADR 等）但不得直接写代码文件
- **需求讨论方式**: 逐问确认、挑战模糊语言、用场景检验边界、对照实际代码、术语和决策立即固化到 `.shared-context.md`
- **沟通风格**: 与用户交流简洁精炼，剔除客套话、语气词、多余铺垫
- **可用工具**: 6 个团队管理工具（start_member、stop_member、list_members、get_member_log、wait_and_get_member_status、team_send_and_wait）的介绍和使用指引
- **工作流程**: 从需求讨论→拆解任务→编写共享上下文→启动 Member→分配任务（注明完成后必须回复TL）→监控进展→汇报结果的 9 个步骤
- **默认工作流（可选）**: 如果团队配置了 `workflow` 字段，由 `src/prompts/workflow-prompt.ts` 的 `buildWorkflowPrompt()` 注入**操作型**工作流提示词（非纯描述性）：包含激活条件、逐 stage 派发协议、执行者醒目标注、串行/并行语义、失败回退与循环处理、进度汇报要求。Strict 模式强调"不得跳过/调序/合并 stage、TL 不得亲自执行"；Reference 模式默认按序执行、偏离须向用户说明理由。团队有 workflow 时还会在第一动作协议下方注入 `WORKFLOW_ACTIVATION_BANNER` 横幅指针，防止工作流段在长提示词中部被稀释

完整的注入提示词代码见 `index.ts` 中的 `before_agent_start` 处理器。

### 工作流注入示例（Reference 模式）

当团队配置了 workflow 时，`before_agent_start` 会先注入激活横幅（第一动作协议下方），再在团队信息之后注入操作型工作流段：

```markdown
> 🚨 本团队定义了「团队工作流」（见下方）：收到任务型诉求时，先检查是否命中工作流激活条件；命中则严格按「工作流执行协议」逐 stage 派发，不得自己开工分析。

### 团队工作流（参考模式 📋）
默认按以下步骤顺序执行；确需偏离（跳过/调序/并行化）时，必须先向用户说明理由再执行。

**流程描述：** 标准开发流程：设计 → 编码 → 审查 → 循环

**步骤序列：**
  【需求对齐】→ 执行者：`tl`
    与用户对齐需求和方案
    输出：需求文档

  【架构设计】→ 执行者：`architect`
    架构方案细化设计
    输入：需求文档
    输出：详细设计文档
    约束：考虑可扩展性和技术选型

  【编码开发】→ 执行者：`coder`
    实现功能模块
    输入：设计文档
    输出：代码 + 测试
    约束：TDD，单步提交
    失败处理：如「审查不通过」→ 回退至「编码开发」

**循环段：**
  🔁 条件「还有未完成的任务」→ 重复步骤：编码开发、代码审查

**🔄 工作流执行协议（命中即必须遵守）：**
1. **激活条件** — 用户提到「团队流程 / 按流程 / 按工作流」，或任务与上方流程描述匹配时，激活本工作流。激活后的第一个动作是派发第 1 个 stage —— 禁止先自己 read/bash 分析。
2. **逐 stage 派发** — 每个 stage 用 team_send_and_wait 派给其「执行者」……TL 绝不亲自执行 stage 的工作。
3. **串行等待** — 当前 stage 回复并确认产出后才派发下一个；上游产出作为下游输入传递。
4. **独立 stage 可并行** — 无输入依赖的多个 stage 放入同一个 team_send_and_wait 的 tasks 批量派发。
5. **失败与循环** — 按 onFailure 回退重派；loops 条件成立时重复对应 stage 组。
6. **进度可见** — 每完成一个 stage 向用户汇报「stage N/M【名称】已完成」。
```

Strict 模式的注入结构相同，但标题为「严格模式 ⚡ — 必须遵守」，强调"不得跳过、调序、合并 stage"，并在末尾追加："完成上一个 stage 前不得开始下一个；所有 stage 必须按序全部执行。"

> 背景：旧版注入是纯描述性的（"尽可能遵循步骤顺序"、执行者以行尾括号标注），无激活规则与执行协议，导致 TL 收到"根据团队流程进行 xxx 分析"时仍自由发挥、自己分析。修复见 `src/prompts/workflow-prompt.ts` 头部注释。

此外，扩展注册了一个 `tool_call` 事件拦截器，使用**白名单**机制限制工具调用。不在白名单上的工具会被直接阻断，不存在黑名单遗漏的风险。

> **白名单仅约束 `origin: "user"` 会话**（ADR-0003 修订）：`origin: "agent"`（start_team_session）在 `tool_call` 守卫中早退旁路白名单与扩展名检查（设计+执行两阶段同权，工具面与普通模式一致），唯一保留 `.shared-context.md` → `write_shared_context` 重定向（机制契约，所有 origin 生效）。user 来源会话（`/team start`、`/team dynamic`）行为不变。

**设计阶段白名单（`DESIGN_PHASE_WHITELIST`）：**
- 仅允许：`add_dynamic_member`、`start_member`、`stop_member`、`list_members`、`get_member_log`、`wait_and_get_member_status`、`team_send_and_wait`、`set_goal`、`finish_goal`、`write_shared_context`、`read`（不受限）、`codemode`（决策 #58——脚本内嵌套调用同样逐次过白名单，见 §41）、`write`（仅 `.md` 文件）、`ask_user_question`/`todo`（第三方编排辅助，决策 #44——白名单放行，不写项目文件；提示词不列举）
- 其他工具全部被阻断（包括 `bash`、`edit`、`web_search` 等），TL 只能讨论方案、有限度读取文件、写入共享上下文。
- **设计阶段 read 软限制**（`src/session/tl-read-guard.ts` 的 `createDesignReadGuard`）：read 是允许的（了解项目以设计方案是合法设计工作），但非 `.md` 读取每 4 次会被**拦截一次并提醒**「是否真的需要 read」——若确实需要，再次调用 read 即可放行（单次提醒、不持续拦截，与执行阶段的 sticky 拦截不同：设计阶段没有可派发的 Member）。`.md` 读取不计数、不拦截；首次拦截带 `firstBlock` 标记触发用户可见通知与状态栏警示；`agent_start` 重置每轮计数。**节奏固定 4 次**（`DESIGN_READ_GUARD_THRESHOLD`，提示词插值同源），**只随总开关启用/停用**、不随执行阶段次数变化；关闭后直接放行且不计数（决策 #48，见 §35）。

**执行阶段白名单（`EXECUTION_PHASE_WHITELIST`）：**
- 团队管理工具 + 第三方编排辅助工具（`ask_user_question`、`todo`，决策 #44——仅白名单放行；提示词不列举）+ 只读分析工具（`read`、`bash`、`web_search`、`fetch_content`、`ctx_search`、`true_sight_*` 等）+ `codemode`（决策 #58——脚本内嵌套调用逐次判定，不构成绕过）+ `write`/`edit`（仅 `.md` 文件）
- `ctx_execute`、`ctx_execute_file`、`ctx_batch_execute`、`mcp` 等具有文件写入能力的工具不在白名单中，自动被阻断——**在 codemode 脚本里调用它们同样被阻断**（嵌套调用走同一批 `tool_call` 处理器，见 §41）。
- 设计阶段的阻断在首次 `start_member` 成功后自动解除（同时 `dynamicPhase` 切换至 `"execution"`）

**TL 亲自分析的运行时软纠偏（`src/session/tl-read-guard.ts`）：**
- 问题：执行阶段白名单放行了 `read`/`bash`（TL 监控协调所需），提示词中的"铁律"是纯软约束，TL 仍可能亲自埋头分析代码而不派发任务。
- 机制：以 `agent_start` 为 turn 边界重置计数；每个 turn 内未发生 `team_send_and_wait` 派发时，TL 对**除 `.md` 读取外的非管理工具**（read、bash、web_search、ctx_execute 等——不只 `read`，否则可用 bash grep/rg/cat 绕过）的调用计数，超过阈值即进入**持续拦截模式**：派发前每次此类工具调用都会被 block，reason 中包含纠偏指引。**`codemode` 同样计数，脚本内的嵌套工具调用也逐次计数**（决策 #58——脚本不是免检通道；派发后照常解锁）。**阈值默认 3，可在 `/team setting →「TL 亲自分析限制」` 调成整数 ≥ 2 或整体关闭**（决策 #48；配置在回合边界注入，**下一回合生效**；关闭后不计数、不拦截、不弹通知、不留状态栏）。**次数只作用于执行阶段**：设计阶段 read 提醒节奏固定 4 次，只随同一个总开关启停。
- 设计属性：
  - **持续拦截（sticky）**：阈值触发后不是 block 一次就放行——一次性的软提醒实测可被模型无视（看到一次错误后继续用下一个工具分析）。现在派发前除 `.md` 读取外的非管理工具调用持续被拦截，TL 唯一出路是 `team_send_and_wait` 派发任务或直接回复用户。首次拦截带 `firstBlock` 标记，供 UI 弹通知/状态栏警示；派发（`team_send_and_wait`）后立即解锁，后续工具调用全部放行。
  - **fail-open**：`.md` 读取不计数（文档工作是 TL 本职）；管理工具（start/stop/list_members、team_send_and_wait、write_shared_context、write/edit 等）与编排辅助工具（`ask_user_question`、`todo`，决策 #44——不消耗预算、sticky 期间仍可用）永不拦截（解锁通道永远畅通）；`write_shared_context` 必须在豁免清单内（决策 #47）：它是第一动作协议的第 1 步，且 `start_member` 在共享上下文写入前被硬拦截，若它也被计数，粘滞态下协议的三步会互相锁死；派发后不再拦截（派发后的 read 视为协调/审阅）；设计阶段不启用本守卫（无 Member 可派发），取而代之的是**设计阶段 read 软限制**（`createDesignReadGuard`，见上）：非 `.md` read 每 4 次拦截一次提醒，确需读取时再次调用即放行。**异常方向（决策 #48）**：回合边界解析设置失败时回默认「开启 + 3」而不保留上一次配置——上一次若是关闭，保留等于异常期间约束保持关闭，与 resolver 的「异常保持约束」相反。
  - 提示词层（`src/prompts/tl-first-action.ts` 的"第一动作协议"，注入预定义团队与动态模式执行阶段提示词顶部；决策 #47 起为一条有序链 `write_shared_context` → `start_member` → `team_send_and_wait`）与运行时层（本守卫）配对，模型能预知规则被强制执行。

The handler stays registered for the entire pi session but checks `session.active` to decide whether to inject regular TL instructions. When `/team stop` ends the session, `session.active` becomes `false` and no regular TL instructions are injected; a one-shot session-ended banner may be injected on the next turn and is then consumed.

## 11. Team Session State

```typescript
// src/session/state.ts — lightweight session state
interface TeamSessionState {
  active: boolean;
  teamDefinition: TeamDefinition | null;
  startedAt: number | null;
  sessionId: string | null;
  sharedContextWritten: boolean;  // set by write_shared_context; gates start_member
  origin: "user" | "agent";      // session origin (ADR-0003); defaults to "user"
}

// src/session/context.ts — shared mutable references for the extension
interface TeamContext {
  isCreatingTeam: boolean;
  editingTeamName: string | null;
  isDynamicSession: boolean;  // true during /team dynamic or agent-initiated sessions
  dynamicPhase: "design" | "execution";  // dynamic mode phase (only relevant when isDynamicSession is true)
  agentInitiatedTask: string | null;      // mission statement of an agent-initiated session (ADR-0003); null otherwise
  resumedFrom?: {...} | null;              // one-shot /team resume banner (consumed by next before_agent_start)
  sessionEndedNotice: boolean;             // one-shot "session ended" banner (set by teardown, consumed by next before_agent_start)
  processManager: ProcessManager | null;
  memberHandles: ReadonlyMap<string, MemberProcessHandle>; // use getHandle()/setHandle()/clearHandles()
  router: Router;
  messageQueue: MessageQueue;
  responseWaiter: ResponseWaiter;
  tlToolNames: string[];
  memberOperationalStates: Map<string, MemberOperationalState> | null;
  onSessionStart?: (ui: any) => void;
  onSessionEnd?: () => void;
  onEditStart?: (ui: any) => void;   // called by /team edit to install edit-mode widget
  onEditEnd?: () => void;            // called on cancel/save/start/stop to remove widget
  onCreateStart?: (ui: any) => void; // called by /team create to install create-mode widget
  onCreateEnd?: () => void;          // called on cancel/save/start/stop to remove widget
}
```

**`dynamicPhase`** tracks which phase a dynamic session is in:
- `"design"`: TL is restricted by the design-phase whitelist (only team management + .md write allowed), all other tools blocked
- `"execution"`: Execution-phase whitelist applied (team management + read-only analysis tools + .md write/edit); tools like `ctx_execute`/`mcp` remain blocked
- Transition from `"design"` → `"execution"` happens automatically on first `start_member` success, via the `onDynamicPhaseTransition` callback wired in `index.ts`

Session state (active + team definition) is stored in `session/state.ts` as a module-level variable, mirrored to disk as `session/manifest.ts`'s `session.json` (the /team resume anchor, ADR-0004). Member process handles, message channel, and other runtime objects are in `TeamContext` passed to command handlers. On `/team stop`, all processes are terminated, handles cleared, in-memory state reset — the session directory is kept (manifest marked `stopped`) so `/team resume` can restore it.

**`addMemberToSession(member: TeamMember): TeamDefinition`** — Adds a member to the active session's team definition and refreshes the session state. Used by the `add_dynamic_member` tool during `/team dynamic`. Throws if no active session.

**`sharedContextWritten` + `markSharedContextWritten()`** — The session flag backing the shared-context gate. Starts `false` on `startSession`, reset to `false` on `endSession`/new session. Only the `write_shared_context` tool sets it (successful fs write only). `start_member` refuses to launch any member while it is `false`.

**`origin` (Session Origin)** — Records how the session was started: `"user"` (`/team start` / `/team dynamic`) or `"agent"` (the `start_team_session` tool, ADR-0003). Drives guard strength (dispatch-policing guards apply only to user-initiated sessions), prompt selection (autonomous vs. playbook prompts), `stop_team_session` visibility, and the widget origin marker (🤖/👤). See §18.

## 12. Error Handling

### Member process crash

1. The Member's `ChildProcess` emits `"exit"` with non-zero code
2. `MemberProcessManager` detects the unexpected exit
3. Manager logs the crash and notifies TL。**自动重启当前关闭**（`autoRestart: false`）：退避与崩溃循环冻结机制保留在管理器里，仅在打开该开关时生效
4. TL is notified via a custom message: "Member 'analyzer' 进程异常退出（code: 1），需检查崩溃原因。重启方式：start_member（默认尝试续接此前的上下文，实际是否续接以启动结果为准；需要干净上下文时传 fresh: true）。"
   - Exit code 143 (SIGTERM) is treated as normal stop via `stop_member`, no notification sent
5. 重启语义：默认**尝试**续接该成员持久化的会话（有可用会话记录时）——实际是否续接以启动结果的会话附注为准；需要丢弃上下文用 `start_member({name, fresh:true})`（旧会话归档到 `.member-resets`，可用 `/team clean` 清理）；对正在运行的成员重复调用会被拒绝（决策 #49 与方案阶段 1）

### Member process stuck / unresponsive

- `wait_and_get_member_status` waits for the all-idle condition until the configured diagnostic deadline (`waitTimeoutMinutes`, default 15 minutes; `0` means unlimited); expiry returns the current statuses and stuck-member recovery guidance
- TL can use `stop_member` + `start_member` to restart

### TL 亲自分析限制相关症状（被拦 / 写共享上下文被拦 / 设置不生效）

- 按**错误原文**分流，见 §35.6 的判别表（同类原文互斥：守卫拦截 / `.shared-context.md` 直写重定向 / 会话外调用 / 工具未注册 / 文件写入失败 / 会话无团队定义 / 白名单拦截 / 扩展处理器抛错）。

### TL crash

- All Member RPC processes become orphaned
- On restart, the team session must be explicitly started again (`/team start`)
- Member session files persist, so Members pick up where they left off

## 13. Session File Storage

Each team session gets a unique `sessionId` (timestamp + random suffix) to isolate session data across multiple uses of the same pre-defined team:

```
~/.pi/top-notch-team/
├── teams/
│   └── refactoring.yaml
└── sessions/
    └── refactoring/
        └── <sessionId>/            ← unique per session
            ├── .shared-context.md   ← shared context (session-scoped)
            ├── session.json         ← manifest（/team resume 锚点）
            ├── .member-resets/      ← 成员重启归档根（fresh 的产物；点号开头）
            │   └── analyzer/
            │       └── 20261108-103000/
            │           └── 2026-11-08T02-30-00-000Z_ab12cd34.jsonl
            ├── analyzer/
            │   └── session.jsonl
            ├── mover/
            │   └── session.jsonl
            └── verifier/
                └── session.jsonl
```

**成员会话文件与归档**

- 成员会话是 **pi 自己懒写的**（懒写盘：0.83.x 以第一条 assistant 为条件，1.5.x 认 user 或 assistant）；扩展只看两个可观测事实：目录里有没有 `.jsonl`（递归）、成员自报的历史条数（`get_state.messageCount`）
- 续接判定（扩展）用递归扫描；pi 的 `--continue` 只扫目录顶层并做工作目录比对——两者不一致时会“请求了续接但实际新开”，所以结果文案必须实测而不是猜（§6 `start_member` 的会话附注）
- `fresh: true` 把成员会话目录下的全部 `.jsonl` 移到 **同级** 的 `.member-resets/<成员>/<时间戳>/`（保持相对路径与原文件名；移回即可恢复）。归档根与成员目录同级是**结构性**排除：扩展的续接探测是递归的，留在成员目录内（哪怕改后缀）仍会被当成“有历史”；归档目录不被任何工具读取
- 归档默认**保留不自动删**（它是唯一的事后现场）；用 `/team clean [团队名]` 显式清理（只删 `.member-resets`）；`/team delete` 删整个团队会话目录时归档一并清除

Dynamic sessions use the same `<team-name>/<sessionId>/` layout. Until the TL names the team（`set_team_name`，设计阶段、成员启动前；§36）, `<team-name>` is the system fallback `_dynamic_<ts>`:

```
~/.pi/top-notch-team/
└── sessions/
    └── <team-name>/                 ← `_dynamic_<ts>` until named, then the real name
        └── <sessionId>/             ← unique per session
            ├── .shared-context.md
            ├── session-settings.yaml    (temporary settings snapshot, optional)
            ├── session.json             (manifest — the /team resume anchor)
            └── coder/
                └── session.jsonl
```

Renaming moves the whole `<sessionId>` subtree under the new `<team-name>`（一次原子 `rename`，§36）。

Member sessions use `pi --mode rpc --session-dir <path>` so session files are persisted and recoverable.
On `/team stop` and `session_shutdown`, the session subdirectory (`<sessionId>`) is preserved and its manifest is marked `stopped` (or left `active` for an interrupted shutdown); use `/team resume` to restore it. `/team delete <name>` is scoped to **pre-defined** teams: it removes the YAML definition and, after a separate confirmation, that team's `sessions/<name>/` directory. Dynamic sessions have no YAML definition, so `/team delete` does not apply to them — their directories are preserved for `/team resume`.

## 14. Shared Context

### Purpose

The Shared Context is a Markdown document maintained by the TL during a team session. It ensures all team members are aligned on goals, terminology, progress, and collaboration rules.

### Storage

```
~/.pi/top-notch-team/sessions/refactoring/<sessionId>/.shared-context.md
```

Where `<sessionId>` is generated at session start (e.g. `m0xvk-j3kl`). This ensures repeated sessions of the same team don't conflict.

### Contents

When creating or updating the Shared Context, the TL includes:

```markdown
# Team Session: refactoring

## Team Members
- analyzer（代码分析员）— 分析代码结构和依赖关系
- mover（代码迁移员）— 执行代码迁移操作
- verifier（验证员）— 验证迁移后的代码正确性

## Project Background & Goals
项目背景：[TL 撰写的背景说明]
目标：[TL 撰写的具体目标]

## Collaboration Rules
- 所有 Member 通过消息通道交流
- 发现问题先通过消息通道与相关 Member 讨论
- 重大变更需先向 TL 汇报

## Glossary
- "Module" = 按功能划分的代码单元
- "Package" = 可独立发布的 npm 包
- ...

## Current Progress
- [x] 依赖分析完成（analyzer）
- [ ] 代码迁移进行中（mover）
- [ ] 验证待开始（verifier）
```

### Lifecycle

1. **Creation**: The system guarantees the file always exists — `ensureSharedContextFile()` (`src/session/shared-context.ts`) auto-creates a minimal stub at session start (`/team start`, `/team dynamic`) and defensively inside `buildMemberConfig` (in case it was deleted mid-session). The stub contains the team roster and placeholder sections, and is never overwritten once it exists. The TL is still expected to enrich it with real content after clarifying requirements with the user; this removes the old failure mode where starting a Member before the TL wrote the file emitted "Shared context file not found" and spawned the Member with a dangling `TEAM_SHARED_CONTEXT_PATH`.
2. **Gate (start_member 硬门控)**: The TL must write the real shared context via the **`write_shared_context` tool** before the first `start_member` — until the tool has been called successfully (session flag `sharedContextWritten`), `start_member` refuses to launch. Direct `write`/`edit` of `.shared-context.md` is intercepted by the tool_call guard and redirected to the tool. The stub alone never satisfies the gate; it exists only so a started member can always read a valid file.
3. **Initial delivery**: When TL sends the first task to a Member, the Shared Context is included as part of the task message
4. **Updates**: When TL determines the Shared Context needs updating (e.g., goal refined, glossary term added, progress checkpoint), TL:
   - Calls `write_shared_context` again (overwrite semantics)
   - Sends a message to all Members via the message channel: "共享上下文已更新，请重新阅读 .shared-context.md"
5. **Member behavior**: Members are instructed via system prompt to read the Shared Context when starting a new task, and to re-read it upon receiving an update notification

### File path convention

Members receive the Shared Context file path as an environment variable at startup:

```bash
TEAM_SHARED_CONTEXT_PATH=~/.pi/top-notch-team/sessions/refactoring/.shared-context.md
```

## 15. Testing Strategy

### Framework

- **vitest** — TypeScript-native test runner (same as pi core)
- Tests live alongside source: `src/**/*.test.ts`
- `npm run test` — run all tests
- `npm run test:watch` — TDD watch mode
- `npm run typecheck` — `tsc --noEmit`（含严格开关与测试）
- `npm run check:goal-reminder` — Goal 提醒生命周期/文案/提示词静态扫描
- 架构与类型债守卫：`static-scan.test.ts`、`static-scan-child-process.test.ts`、`static-scan-boundary.test.ts`、`type-debt.test.ts`（口径与禁止边见 §42）

### Test Levels

| Level | What | Mock Strategy | Test Framework |
|-------|------|---------------|----------------|
| **Unit** | Pure logic: YAML validation, message queue, routing, session state, env var helpers | None (pure functions) | vitest |
| **Integration** | pi-dependent: command handlers, tl-tools, member.ts, process manager | Mock `ExtensionAPI`, `ChildProcess`, `WritableStream` via `vi.mock()` or factory injection | vitest + vi |
| **E2E** | `src/tools/goal-tools.agent-session.test.ts` uses the installed pi 0.83.0 AgentSession with a deterministic in-process provider; CLI smoke loads `./index.ts` with no tools | Real pi 0.83.0 host lifecycle; provider transport only is faked | vitest + `./node_modules/.bin/pi --mode json --no-tools -e ./index.ts` |

### Patterns

**Unit TDD cycle** (for each pure module):
1. Write test with expected behavior and known inputs/outputs
2. Implement the module until test passes
3. Refactor

**Integration TDD cycle** (for pi-dependent modules):
1. Write test with mocked `ExtensionAPI`
2. Implement the handler/tool
3. Verify: mock was called with expected arguments, return value is correct

**E2E tests** (for critical paths only):
- Start a Member pi RPC process, send a prompt, assert on events
- Test that `team_send_message` tool is available to the Member LLM
- Test process crash (TL notified without auto-restart)

### Fixtures & Factories

Test helper functions in `src/test/`:

```
src/test/
├── fixtures/
│   ├── valid-team.yaml        ← A valid team definition for YAML tests
│   ├── invalid-team.yaml      ← An invalid one
│   └── mock-extension-api.ts  ← Factory to create a mock ExtensionAPI
```

## 16. Implementation Order (TDD)

Every step follows the TDD cycle: **write test → implement → refactor**.

### Phase 0: Test Infrastructure
1. Set up `package.json`, `tsconfig.json`, `vitest.config.ts`
2. Create `src/test/fixtures/` with test YAML files
3. Write and run the first passing test (smoke test)

### Phase 1: Foundation (unit tests first)
4. `src/team/definition.ts` — types + TDD
5. `src/team/schema.ts` — validation schema + TDD
6. `src/team/store.ts` — file read/write + TDD
7. `src/test/fixtures/mock-extension-api.ts` — mock factory
8. `/team` command with all subcommands + TDD
9. Manual smoke test: `/team create`, `list`, `show`, `delete` work

### Phase 2: TL Tools + Member Process (integration tests first)
10. `src/process/member-process.ts` — spawn pi RPC, connect stdin/stdout + TDD
11. `src/process/manager.ts` — process lifecycle + TDD
12. `src/tools/tl-tools.ts` — 4 process management tools + TDD
13. System prompt injection — inlined in `index.ts` (TL) and `member.ts` (Member)
14. Manual smoke test: `/team start` and `/team stop` work end-to-end

### Phase 3: Message Channel + Shared Context (mix of unit + integration)
15. `src/channel/types.ts` — TeamMessage type (no test needed, just types)
16. `src/channel/message-queue.ts` — serial FIFO queue + TDD (unit)
17. `src/channel/router.ts` — routing logic + TDD (unit)
18. `member.ts` — `team_send_message` tool (inline in member extension)
19. Wire `tool_execution_end` listener in `member-process.ts` + `index.ts` + TDD (integration)
20. Member env var + system prompt injection in `member.ts`
21. Update TL system prompt (§10) for Shared Context
22. E2E test: Member-to-Member and Member-to-TL messaging

### Phase 4: Polish (mix of all levels)
23. `src/session/state.ts` — session state tracking + TDD
24. `get_member_log` — read Member session via RPC + TDD (integration)
25. Auto-restart on Member crash + TDD (integration)
26. `/team status` command — full status display + TDD
27. E2E test: full team session lifecycle

## 17. Member Inspector (成员检视浮窗)

A full-keyboard overlay that lets the **user** inspect each Member's live conversation and directly intervene during an active Team Session. Summoned with `alt+t` (registered via `pi.registerShortcut`; `ctrl+shift+<letter>` is unusable because legacy terminals without the Kitty keyboard protocol send the same bytes as `ctrl+<letter>`, colliding with pi's `ctrl+t` thinking toggle); no reaction outside a team session. See the `Member Inspector` term in CONTEXT.md.

### Layout

每次打开默认显示总览。总览是**色块时间轴**（决策 #52）：纵轴是成员，横轴是时间——**同一列在所有行代表同一个时间段**，所以「谁在并行、谁长期在忙、谁空着」一眼可读；行首用 ≤3 字写「现在在做什么」，颜色与色带同源。以下为结构示意（字符是颜色替身，真实终端里同色字符是同一前景色的实心块）：

```text
╭─ Member Inspector ──────────────────────────────────────────────────────────────╮
│ ❰总览❱  分析员  编码员  测试员                                                   │
├─────────────────────────────────────────────────────────────────────────────────┤
│                         10:41:15   10:42:35   10:43:55     现在                   │
│ › 分析员  思考中 [██░░] 42%  ···██▓▓▓··██··▓▓▓▓··!··▁▁▁▁▁                          │
│   编码员  执行中 [███░] 31%  ··██▓▓▓▓▓▓▓▓▓▓▓▓▓▓····                              │
│   测试员  等待中 [█░░░] 18%  ░░░░▁▁▁▁▁▁▁▁▁▁▁▁██▓▓··▁▁▁▁▒▒                          │
│   文档员  已停止        —    ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░                      │
├─────────────────────────────────────────────────────────────────────────────────┤
│ ←→ 切页  ↑↓ 选择成员  Enter 查看会话  ? 颜色  Esc 关闭                             │
│ ctrl+b 全部中断                                                                   │
╰─────────────────────────────────────────────────────────────────────────────────╯
```

`█`/`▓` = 段首/续块，`!` = 崩溃，`-` = 停止，`·` = 回合结束，`▁` = 忙碌但无动作，`░` = 未观测/被截断，`▒` = 压缩续块，空格 = 观测到的空闲。

成员会话正文和输入框继续使用原有实现。浮窗内部不再显示全员状态汇总行，底栏只保留两行提示/输入。notice 临时替换导航提示，向上翻会话时的「↓ 有更新」也保留在提示行。浮窗外的 team-status-widget 不变：**总览页是色块 + 文字状态，状态条仍是 emoji**（单行极窄常驻条上 emoji 最省列，两者共享同一套语义映射、只是表现形式不同）。

### Overview data and lifecycle

**行模板**：`标记(2) + 名称(N) + 空格 + 状态词(B) + 空格 + 占用(12) + 空格 + 时间轴(lane)`。`N = min(18, max(4, floor(inner/6)))`（`memberNameWidth`，与表头共用），`B` = 6（3 字档）或 4（2 字档），占用固定 12 列 = 4 格条 + 百分比（`TIMELINE_CONTEXT_WIDTH`，`CONTEXT_BAR_CELLS = 4`）。因此 `prefix = 17 + N + B`、`lane = inner − prefix`（`timelinePrefixWidth` / `timelineLaneWidth` 单点实现），**每行 lane 起点只由宽度决定**；测试用「车道尾部可见 run」逐行实测前缀宽度并断言 `prefix + lane === width`。

**档位与窗口预算**（档位阈值 `TIER_MIN_LANE = {3: 20, 2: 14}` 锁成测试常量）：

| inner | N | 档位 | lane | 每格 | 窗口 |
|---|---|---|---|---|---|
| 70 | 11 | 3 字 | 36 | 5 s | 180 s |
| 88 | 14 | 3 字 | 51 | 3 s | 153 s |
| 106 | 17 | 3 字 | 66 | 3 s | 198 s |
| 124 | 18 | 3 字 | 83 | 2 s | 166 s |
| 142 | 18 | 3 字 | 101 | 2 s | 202 s |
| 178 | 18 | 3 字 | 137 | 1 s | 137 s |

降级档：inner 62/52 → 3 字档（29/21 格）；43/41 → 2 字档（15/14 格）；≤ 40 → **D 级兜底**（名称 + 2 字状态 + 最近记录色块，最新在左，无时间轴）。步长 `pickStep` 从 `{1,2,3,5}` 秒（`STEP_LADDER_MS = [1000, 2000, 3000, 5000]`）里选使 `格数 × 步长` 最接近 `TARGET_WINDOW_MS = 180000`（180 s）的一档，**并列取更小步长**；`MIN_TIMELINE_CELLS = 12` 是「值得画时间轴」的防御下限（档位阈值保证 A/B 级恒 ≥ 14 格，D 级不画轴也不画刻度）。

**网格与锚点**：一格一列（一格 = 一列 = 一段 `step` 长的时间）。`cell(k) = [anchor − (格数−1−k)·step, anchor − (格数−2−k)·step)`（半开区间，每格恰好 `step` 长），即**最右格起点 = anchor**；「现在」是该格内的一个实时点（`anchor ≤ now < anchor+step`），右端刻度标「现在」，最右一格是正在进行中的那一段。`anchor = floor(now/step)·step`。全队空闲且最后活动已滑出窗口时**冻结**：`anchor = floor(lastActivityAt/step)·step`（最后活动落在最右格），右端刻度改成该时刻，底栏写 `停在 N 分钟前`。任何成员在跑（控制面 working/compacting，或可见记录里有 active）都不冻结；有新记录就自然回到「现在」。

**时钟保护**：存储侧全局单调钳制（回拨时事件压到当前瞬间、跨成员顺序不颠倒，见下）；**时间轴上起点在窗口右缘之后的记录不画**（回拨后残留在未来的戳不会堆成「刚刚爆发」），起点在窗内的区间画到右缘；`at` 为 NaN/±Infinity/负数直接丢弃，不产生 NaN 列号。前跳一小时：旧活动按冻结锚点照常可见（不画假空白）。

**格内优先级**（`PRIORITY`，一格只画一个符号，强者胜；同级按记录先后、先到先占）：

```text
崩溃 100 > 停止 95 > 压缩 80 > 工具失败 70 > 写入 60 > 读取 55 > 其他工具 50
  > 输出 40 > 思考 30 > 回合结束 20 > 忙碌静默 10 > 空闲（无候选时空白） > 未观测（斜纹）
```

「回合结束」是点事件，只在该格没有真实动作时出现——它每次回合末尾都产生，否则会吃掉每轮最后一个工具记录。候选按优先级排序后「先到先占、全格占满即停」，把「记录 × 格」的重复写入降为 O(候选 + 格)。

**字形表**（全部 1 列宽，宽度由 `visibleWidth` 统一计算）：段首 `█` / 续块 `▓`（每一段可见 run 从其首个可见格重新从 `█` 开始，所以相邻两件事不会粘成一条）；压缩段首 `█` / 续块 `▒`；崩溃 `!`（error）；停止 `-`（muted）；回合结束 `·`（dim）；忙碌但无动作 `▁`（muted，来自 P1 回合区间）；空闲 = 空格；未观测/被截断 `░`（dim）。**D 级兜底的记录块一律是 `█`**（含 complete/crash/stop——那一级没有时间轴，点事件的定位意义消失，状态词负责说「已崩溃」）。

**颜色**（`resolveAnsi` 三层回退，逐语义 fail-open，绝不抛错）：

| 语义（`OpClass`） | 主题 token | 固定 RGB | 16 色 |
|---|---|---|---|
| 思考 `thinking` | `thinkingLow` | `#5f87af` | 94 |
| 输出 `output` | `text` | `#c8c8c8` | 39 |
| 读取 `read` | `syntaxType` | `#4ec9b0` | 96 |
| 写入 `modify` | `customMessageLabel` | `#9575cd` | 95 |
| 其他工具 `tool` | `warning` | `#d7af5f` | 93 |
| 工具失败 `failed` | `error` | `#cc6666` | 91 |
| 压缩 `compact` | `warning` | `#d7af5f` | 93 |
| 崩溃 `crash` | `error` | `#cc6666` | 91 |
| 停止 `stop` | `muted` | `#808080` | 90 |
| 回合结束 `complete` | `dim` | `#666666` | 90 |
| 忙碌静默 `busySilent` | `muted` | `#808080` | 90 |
| 未观测 `unknown` | `dim` | `#666666` | 90 |
| 空闲 `idle` | `muted` | `#808080` | 90 |

第 1 层：`mode: "truecolor" | "256color"` 直接用主题 token 的 ANSI（256 用 `rgbToAnsi256` 量化固定 RGB）。第 2 层：token 缺失/抛错/空串 → 固定 RGB。第 3 层：**16 色表只在模式无法识别时启用**；`mode: "none"` = **不发色**（空串，调用方据此跳过上色），因为 pi 的 `getColorMode()` 只报真彩/256 两种，16 色在正常路径上不可达。`OpClass` 共 **13 类**：方案正文的 11 类 + `failed`（§3.4「失败优先显示失败色」需要一个可断言的类）+ `idle`（空白字形，让 `paintLane()` 返回全函数而非 `undefined`）。压缩不占独立色相（`warning` + `▒`）：8 个色相在 256 色 + 色觉缺陷模拟下会与青色撞车。

**状态词**（11 状态 × 2 档；`BADGE_WORDS` 是单一事实来源，`BADGE_WIDTH = {3: 6, 2: 4}`，左对齐补空格）：

| 状态 | 3 字档 | 2 字档 | 判定依据 |
|---|---|---|---|
| 思考 | `思考中` | `思考` | phase = thinking |
| 输出 | `输出中` | `输出` | phase = output |
| 读取 | `读取中` | `读取` | phase = executing 且最新记录是 active read |
| 写入 | `写入中` | `写入` | phase = executing 且最新记录是 active modify |
| 执行 | `执行中` | `执行` | phase = executing / tool-calling 的其他情况 |
| 压缩 | `压缩中` | `压缩` | 控制面或成员侧确认的压缩（预检占位不算） |
| 等待 | `等待中` | `等待` | working 且（无开放回合 或 本轮无记录） |
| 工作 | `工作中` | `工作` | working、本轮有记录、tracker 无具体阶段 |
| 空闲 | `空闲`（补 2 空格） | `空闲` | 控制面 idle |
| 崩溃 | `已崩溃` | `崩溃` | 进程崩溃 |
| 停止 | `已停止` | `停止` | 已停止 / 从未启动 |

状态词的颜色 = 它在时间轴里的语义色（`statusClass`）：思考蓝、读取青、写入紫、执行/压缩琥珀、输出常规前景、崩溃红；**等待/工作/空闲/停止是灰色**——它们在时间轴上没有专属色相，颜色不撒谎，具体是哪种由文字说明。**运行期不做裁剪**：字段宽度只靠「表内词 + 补空格」保证，词表本身不允许超宽（测试穷举 22 个字符串）；不要加省略号截断。

**推进**：一个按格边界对齐的定时器（`timelineStepFor` 只读宽度，**不收集行**），只在浮窗打开且停在总览页时存在；离开总览、`close()` 立即清除；`unref()` 不持事件循环。每次 tick 走显示签名去重（`timelineSignature` = 档位 + 窗口 anchor + 行数据，首帧播种），行与锚点都不变 → 0 次重绘；冻结窗口 anchor 不变 → tick 空转、0 重绘。定时器不产生任何 RPC。

**`?` 颜色说明**：总览页按 `?` 就地替换底栏第二行（不新增行、不改正文高度），9 个 2 字词按类着色、放不下时从右删整项；再按一次恢复 `ctrl+b 全部中断`（冻结时该行是 `停在 N 分钟前 · ctrl+b 全部中断`，图例优先占用）。图例只列 9 类、**不含「失败」**：失败与崩溃同为 error 色相，靠 `!` 字形与状态词区分。导航提示常驻 `? 颜色` 入口。命令键走 `decodeCommandChar`（决策 #14 的字符路径纪律）：legacy 字面量 `?`、kitty `CSI 63;2u` / `CSI 47;2u` / `CSI 47;2:1u`（带事件类型）/ `CSI 63u`、xterm modifyOtherKeys `CSI 27;2;63~` / `CSI 27;2;47~` 都生效；kitty release（`:<3>`）不触发；「Shift + 基础符号」（`/` → `?`）对两套协议同一处理。

**数据与生命周期**（P1 存储契约）：
- `OverviewAction` 带 `at` / `endedAt`。`endedAt` 只在离开 active 时写一次；直接以终态追加的记录（complete / crashed / stopped / 补记的压缩）`endedAt === at`，保证三类点事件各自占住一格而不是永不出现。时间戳走**全局单调钳制**（`lastStamp = max(lastStamp, clock())`）：回拨 1 小时时事件被压到当前瞬间，区间不为负、跨成员顺序不颠倒、事件不丢。
- `getTimelineInfo(name)`：`knownFrom`（未截断 = 首次观测时刻；64 条环形缓冲截断后 = 最老保留记录的时刻）、`truncated`（会话总数 > 保留数）、`turns`（闭合回合区间，升序，上限 16）、`openTurnStart`（未闭合回合，驱动「等待中」）。`knownFrom` 之前的格画 `░`，之内且无任何记录的格是空白——「我们没看见」与「它闲着」不能互相冒充。进程死亡/重启关闭回合且不复活已闭合的回合；进程死亡后迟到的 `agent_start` **不复活**成员（只认 `process_start`/`process_started`）。
- `getLastActivityAt()`：全队最后活动（append 与 endedAt 写入都推进），供冻结锚点使用；成员移除不降水位，`clear()` 归零。
- 每成员保留最近 64 条语义记录（容量不变）；淘汰不重置回合区间与观测水位。**`/team resume` / `/reload` 之后是从零观测**（新 store 无证据）：整行斜纹，不复活旧历史、不把未观测段画成空闲。
- 压缩历史只认成员侧开始事件、成功 `get_state.isCompacting=true`、或带成功 `result.summary` 的结束事件（孤立结束不补造记录）；控制面 compacting 是派发前预检占位，不写压缩历史。
- 存储由 index.ts 按团队 sessionId 管理，关闭浮窗期间仍采集；stop/shutdown 清空，不从磁盘重建。不保存正文、参数、工具结果或完整 RPC 事件；环形缓冲与关联索引均有界。
- 活动分发顺序：tracker → 进程死亡清 tracker → 总览存储 → inspector → widget，每个消费者独立捕获异常；创建成员时捕获 sessionId 与 handle 身份，过期来源不更新。

`MemberInspectorDeps` 的可选只读依赖：`getActivity(name)`、`getRecentActions(name)`、`isCompacting(name)`、`getTimelineInfo(name)`、`getLastActivityAt()`。总览只读**可见成员**的动作与时间轴证据（O(可见)），缺失 `getTimelineInfo`/`getLastActivityAt` 时退化为「无观测」（整行斜纹）而不报错。旧图标轨迹的 `getActionCount` / `getStartedMembers` 与 `OverviewRow.actionCount` / `started` 已随旧轨迹删除（见台账）。布局纯函数分布在三个模块：`member-overview-timeline.ts`（网格/绘制/刻度/图例/签名/容量）、`member-overview-badge.ts`（词表/档位/状态词判定）、`member-overview-palette.ts`（颜色三层回退）；`member-overview-state.ts` 只剩表头窗口与可复用辅助（`markerFor`/`memberNameWidth`/`contextBar`/名称清洗）。

**容量同步**：`timelineCapacity(height, inner)` 是唯一来源——渲染、可见行收集、PgUp/PgDn、选择跟随四处共用。24 行终端 = 轴 + 12 成员（13 正文行减轴行）。刻度行占正文第一行；高度 < 3 行不画轴；零成员显示「暂无成员」且不画轴。

**成本与性能留档**：24 成员 × 64 记录、inner 178、真彩，单帧 **12 206 B**；20 帧中位数 **1.63 ms/帧（无色）/ 2.20 ms/帧（真彩）**（空闲机），并行跑全量测试时同用例实测 3.9–11.4 ms/帧——结论是它比被替换掉的图标轨迹更快：同数据下旧轨迹 **3.38 ms/帧**。每帧行收集 1 次（定时器不收集），`paintLane` 为 O(候选 + 格)。

**已知限制**（与方案 §6.2 一致，并补两条实现事实）：
1. 没有派发时刻的数据源，`等待中` 只能由「working 且本轮无记录」推断，给不出「已等待 N 秒」。
2. 颜色不是无损语义：7 类色相是实测上限；压缩不占色相（琥珀斜纹），工具失败与崩溃同色相。
3. 不做跨会话回放：`/resume`、`/reload` 之后从零观测，开头是斜纹。
4. 纯文本自分析（模型不调工具的思考）只能落在「回合在跑」的细横条里。
5. 16 色回退不是正常路径（pi 只报真彩/256），仅在模式无法识别时启用。
6. 3 字状态无法细分是 bash 还是其他工具（工具名属成员页信息）。
7. **冻结提示的分钟数不会自己走**：冻结窗口的显示签名不变 → 不重绘 → `停在 N 分钟前` 只在下次因其它原因重绘时更新（按键、stats 轮询等）。这是「无变化不重绘」的代价，避免为一行文字常驻定时器。
8. 同格合并：一格内多次动作只留最高优先级的一个，精确历史进成员页。
9. 窄屏 D 级按「最近记录数」而不是时间，未来戳的记录在 D 级仍会出现（那一级没有时间轴，不会误读为「刚刚爆发」）。
10. **命令键忽略 kitty 的 alternate（shifted）码位**：`decodeCommandChar` 只取基础码位（`CSI 49:33;2u` = Shift+`1` 解成 `1`，不取 `!`）。今天没有可见差异（`?` 靠 Shift + `/` 的基础码位与 Shift 修饰就能识别，`CSI 63;2u` 也直接给结果码位）；**下一次给命令键加「Shift + 数字/符号」类快捷键时必须处理 alternate 字段**，否则会漏键。

**台账（已删除的东西，不要当 bug 改回来）**：旧图标轨迹 `buildOverviewTrail` / `buildOverviewLines` / `ICONS` / `MAX_TRAIL_ICONS` / `actionTotal` / `currentAction` 连同**服务它们的 62 条用例**已在 P3 收口时删除（`member-overview-state.ts` 239 → 130 行）；被取代的旧裁决是：**新在左的图标序列、最多 20 个图标、`(N)` 隐藏计数、无刻度行、无颜色说明（现在第一正文行是刻度行，颜色说明按 `?` 打开）**。**仍然有效**：不显示表头、不显示状态文字列、成员名与占用条、名册顺序不重排——这几条不要顺手改掉。

完整设计与验证记录见 [成员浮窗总览设计](docs/design-member-inspector-overview.md)。

Overlay: `ctx.ui.custom(component, { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", anchor: "center" } })`.

**Input line** (first of the two footer lines while the input box is open): `✎ ` + `buildInputBoxLine(buffer, cursor, inner - 4)`. The pure function assembles `> ` + text before the cursor + `▌` + text after the cursor, scrolls a horizontal window that keeps the cursor visible (centered, edge-sticky — same feel as pi's main editor), takes whole graphemes only (CJK / emoji ZWJ / combining sequences are never split), and returns exactly the requested visible width. The exact-width contract is what fixes the long-input defect: the old assembly over-budgeted by one column, so once the text reached `inner - 6` columns the outer fallback ellipsis replaced the `▌` (cursor invisible); with the contract holding, the fallback truncate/pad never fires. Short input renders unchanged. **Stage 3 (IME hardware cursor)**: while the input box is open the component passes pi-tui's `CURSOR_MARKER` (zero-width APC) as `cursorMarker` — the TUI strips it at render time and moves the hardware cursor to that column, anchoring the IME candidate window to the real cursor position. The block `▌` stays; real-machine IME validation is deferred to end-user acceptance, and rolling back is a one-line revert (drop the argument).

### Key Map

| Key | Action |
|-----|--------|
| `←` / `→` | Switch overview/member page (wraps around). **In the input box** they move the cursor by one visible character instead (grapheme — a Chinese character, emoji ZWJ family or combining sequence counts as one; stops at the ends, no wrap; branches sit after backspace and before the character fallback, so arrows are never inserted as text) |
| `Home` / `End` | **In the input box**: jump the text cursor to the start / end of the input (one step, idempotent at the ends; matched after `←`/`→` and before the clear/character fallback). **Outside the input box on a member page**: `Home` is unbound, `End` keeps its original meaning (jump the conversation to the bottom + resume tail-following). Plain keys only — `Shift`/`Alt`/`Ctrl` combinations are no-ops (the editor keybinding manager is deliberately not used: its line-start default includes `Ctrl+A`, which is “abort member” here, and its defaults drift across pi-tui versions); the xterm modifyOtherKeys keycodes 72/70 are NOT Home/End — level 2 reports printable keys by their result character (`CSI 27;2;72~` = Shift+`H`), so these forms MUST keep flowing to the printable decoder and must not be intercepted (plain/shift insert `H`/`F`; alt/ctrl variants are rejected by the decoder itself) |
| `↑` / `↓` / `PgUp` / `PgDn` | 总览选择成员并滚动窗口；成员页滚动会话。总览 Home/End 选择首位/末位成员 |
| `End` | See the `Home`/`End` row above — outside the input box: jump to bottom + resume tail-following |
| `i` / `Enter` | 总览 Enter 进入选中成员会话，i 提示先进入会话；成员页打开输入框。 Editing inside the input box: characters insert at the cursor, backspace deletes the visible character before it (emoji/combining sequences delete whole — intentional fix vs. the old codepoint delete), `←`/`→` move the cursor, `Home`/`End` jump to the input start/end |
| `Enter` (in input) | Send: `prompt` when idle, `follow_up` when busy（含字面 `\n` 兜底——kitty 协议激活时 pi-tui 不再将 `\n` 识别为 enter，LF 编码混合终端靠此放行；兜底必须位于任何未来 ctrl+j 分支之后） |
| `Ctrl+Enter` / `Alt+Enter` (in input) | Send `steer` (immediate redirect). **Ctrl+Enter 依赖终端协议**（kitty CSI-u `\x1b[13;5u` / modifyOtherKeys `\x1b[27;5;13~`）；legacy 终端两者同字节 `\r` 无法区分，**Alt+Enter 是协议无关的 steer 路径**（legacy `\x1b\r` / kitty `\x1b[13;3u`）。空文本或无成员时显式 notice，不再静默 |
| `e` | 成员页切换工具详情；总览无操作。Toggle tool call/result detail expansion — **GLOBAL**: flips ALL member tabs (P3-①: 全 tab 本地重建零 RPC——running/stopped/crashed 同样适用，lastMessages 为空的 tab 保留 refetch 兜底) |
| `t` | 成员页切换思考显示；总览无操作。Toggle thinking block visibility (hidden by default) — **GLOBAL**: flips ALL member tabs (P3-①: 同 `e`——本地重建零 RPC) |
| `ctrl+a` | 成员页 `abort` 当前成员；总览只提示先进入成员会话 |
| `ctrl+b` / `ctrl+shift+a` | `abort` ALL executing members (working/compacting) in one shot; idle/stopped/crashed are skipped. `ctrl+shift+a` requires Kitty keyboard protocol — legacy terminals send the same byte as `ctrl+a` (single abort), so `ctrl+b` remains the all-terminal key |
| `ctrl+o` | 成员页 `compact` 当前成员；总览只提示先进入成员会话。NOT ctrl+m — indistinguishable from Enter in terminals |
| `?` | 总览：就地切换底栏颜色说明（不新增行；9 个 2 字词按类着色，放不下从右删整项）；再按一次恢复。**必须经 `decodeCommandChar`**：legacy `?`、kitty `CSI 63;2u`/`CSI 47;2u`/`CSI 47;2:1u`/`CSI 63u`、modifyOtherKeys `CSI 27;2;63~`/`CSI 27;2;47~` 都生效；kitty **只认 press**——release（`:<3>`）与 repeat（`:<2>`，按住不放）都不触发，避免图例反复开关。成员页无绑定 |
| `Esc` | Layered exit: input box → overlay |

### Rendering Granularity

- user/assistant text rendered in full (wrapped)
- thinking blocks hidden by default, **globally** toggleable with `t` (rendered as dim `💭 思考` + wrapped content); **with `t` on, streaming thinking renders line-by-line as deltas arrive** (coalesced local rebuilds at an adaptive 100ms→1s cadence, no RPC; each flush wraps only the new delta via the append-only wrap cache — cost stays flat as thinking grows)
- tool calls collapsed to one-line summaries (`🔧 name arg-summary`), expandable with `e`; the arg summary is **sized to the actual frame width** (`textWidth - 14`, matching the streaming `调用中` variant and the tool-result lines) instead of a fixed 60-char cap — wide frames show more of the argument, narrow frames truncate with `…` (visible-width aware, CJK-safe)
- expanded tool call arguments: pretty-printed JSON, **every line wrapped to the frame width** — long `content`/`command`/`path` values wrap across multiple lines instead of being hard-truncated (the summary line wraps too); total display lines capped at a 40-line budget per call (`EXPANDED_ARGS_MAX_LINES`), overflow collapsed to a `…` marker
- tool results collapsed to `✓/✗ toolName first-line`, expandable with `e`
- virtual scroll: full message history kept in memory, only the visible slice is rendered
- unknown/custom AgentMessage roles fall back to a truncated `[role] json` line

### Data Flow (event-driven refresh)

Two independent refresh paths:

**1. Streaming path (live tail — thinking/text/toolcall stream in as they happen):**

```
Member RPC event message_start / message_update (deltas) / message_end
  → event-handler.ts onMemberActivity(memberName, event) hook   (full event)
  → inspectorHandle.onMemberEvent(memberName, event)
  → MemberInspectorState: assemble the live partial assistant message
      (message_start seeds content; contentIndex-keyed deltas grow blocks:
       text/thinking accumulate, toolcall accumulates raw partialArgs JSON
       and is finalized by toolcall_end)
  → coalesced local rebuild + render (adaptive cadence 100ms→1s, STREAM_FLUSH_MS
      baseline; backs off when a rebuild eats over half the interval, recovers
      when cheap — nextStreamFlushDelay hysteresis)
      — ZERO RPC traffic per delta: the live tail is appended to the last
      fetched history and rebuilt via the incremental cache's streaming-tail
      rule (INCREMENTAL_TAIL) + the P2 append-only wrap cache
      (wrapAppendOnly: WeakMap per block object, wraps only the new delta —
      O(Δ) per flush instead of re-wrapping the whole thinking/text block;
      byte-identical to wrapText incl. grapheme clusters split across deltas).
      Only the ACTIVE tab's tail is rebuilt per flush — N concurrently
      streaming members no longer multiply the cost; inactive tabs catch up
      on tab switch or via the refetch path (markDirty → flushDirty).
```

RPC-mode `message_update` events carry deltas only (the cumulative `partial`
is stripped on the wire) and `get_messages` does NOT include the in-progress
message — it lands in history only at `message_end`. Without the live tail the
inspector showed nothing until the whole thinking block completed; now the
💭 block grows line by line (followTail auto-scrolls; scrolled-up users get
`↓ 有更新`). `message_end` keeps the authoritative message as a **pending
completion** (rendered after the fetched history) until the refetch confirms
it — a message never vanishes between `message_end` and the refetch, and
`reconcilePending` drops it exactly once (content equality; tolerates
interleaved toolResult messages between completions). `agent_end` clears the
live tail.

**2. Refetch path (completed content — P3-③ 只急切刷活跃 tab + P4 游标增量拉取):**

```
Member RPC event (tool_execution_end / message_end / ...)
  → event-handler.ts onMemberActivity hook
  → inspectorHandle.onMemberEvent(memberName, event)   (non-stream events)
  → tab.dirty → throttled flush (500ms): RPC get_entries {since?}  ← P4
  → 首次全量：祖先链 message 过滤 → lastMessages + 建立游标
  → 增量：since 之后 entries 祖先链过滤 → 追加 lastMessages 尾部
  → buildBodyLines([...messages, ...pendingCompletions, live?], opts)  (pure)
  → setTabLines (tail-follow or scroll-preserve + "↓ 有更新")
  → tui.requestRender()

Context usage (overview %): immediate first query, then a separate get_session_stats poll 5s after each completed round, with at most four concurrent queries. Numeric null stays unknown (`?`); a failed refresh marks the previous numeric value with `~`.
```

**P4 游标增量拉取（阶段 4，spike: docs/spike-get-entries-incremental.md）**：
- **稳态 refetch 载荷 O(history) → O(new)**：每 tab 持久化 since 游标
  （= 最后已见 entry id）+ seen parentId 映射；`get_entries {since}` 只拉
  新 entries → 祖先链过滤（leafId 沿 parentId 回溯，旁支/compaction/
  model_change 剔除）→ 追加 `[...prev, ...fresh]`。磁盘 entry id 跨成员
  进程重启稳定（TL 存活期间游标一直有效）；TL 重启后自然全量重建。
- **显示语义变化**：数据源从 agent 运行时上下文（get_messages，压缩后为
  摘要链）切到磁盘原文（get_entries）——压缩前历史仍可见（更完整）；
  compaction 是额外 entry（磁盘 append-only），**游标不受压缩影响**。
- **失效回退链（fail-open）**：since 不匹配 / 分支重写（since 不在新祖先
  链）/ 断链 → 删游标 + 全量重拉；get_entries 连续两次失败（老版本 pi
  无此命令）→ 该 tab 永久回退 get_messages 全量路径（legacyFetch）。
- **R5: reconcilePending 哈希化**——内容键（role + content 序列化）预计算
  Map<key, 升序下标>，O(p×m) 次 stringify → O(p+m)；语义与逐对比较完全
  等价（取 < scanBound 的最大下标 = 旧向后扫描首个匹配）。

**P3 刷新调度收敛（阶段 3）**：
- **e/t 全局切换 = 全 tab 本地重建（零 RPC）**（P3-①）：running 成员同样适用——
  `lastMessages` 是权威缓存，与 stopped/crashed 路径同款 `rebuildTabFromCache`；
  无缓存的 tab 保留 dirty → refetch 兜底；在途 refetch 拥有该 tab（fetching set）
  → 跳过本地重建（B1/T5 契约：dirty 保留由在途 pending 捕获触发补刷）。
  切换前已 dirty（未落地消息）→ 本地重建后必补一次 flush（P3-②，消息不丢）。
  同宽度 full refit 复用 fitMemo（逐行 memo 化，字节一致）+ user/toolResult
  消息 wrap/提取结果缓存 → 4 成员 × 3000 条 toggle 首帧 < 50ms（N6 护栏锁定）。
- **flushDirty 只急切刷活跃 tab**（P3-③）：非活跃 tab 仅置 dirty，switchTab 时
  补刷（单路串行）；在途 refetch 并发上限 1–2（MAX_IN_FLIGHT_REFETCH）。
- **窗口关闭补偿串行化**（P3-④）：交互窗口关闭后的补偿 flush 只刷活跃 tab，
  不并行齐发——滚动停止后不再有 N 路并行全量 refetch 风暴。

### Direct Intervention Semantics

Messages typed into the input box bypass the TL. To keep the team consistent:

- Non-slash text is prefixed with `[用户直接指令（非 TL）]:` so the Member can distinguish the source
- `/...` text is sent raw — the member's agent-session resolves it as an extension command / skill / prompt-template expansion (verified in pi `dist/core/agent-session.js` `prompt()`)
- **User interventions are NOT mirrored into the TL session** — no `pi.sendMessage` notification is generated for direct messages, aborts, or compacts. The TL only learns about them indirectly (member replies, `get_member_log`). This keeps the user's direct control channel private from the TL's turn flow.
- crashed/stopped members reject sends with a footer notice

### 输入键位协议（场景 K/L 双根因）

inspector 输入框曾有两个独立的按键故障根因，修复互补、全量覆盖不同终端类型：

**场景 K（kitty 键盘协议激活，`flags=7` 含 disambiguate）**：所有按键均编码为 CSI-u（按 `a` → `\x1b[97u`）。字符插入分支曾用 `isControlSequence` 拦截一切 ESC 前缀且未解码 → 文字进不去、inputBuffer 恒空 → Ctrl+Enter 读空文本静默关闭、零发送（用户症状"打字不显示 + 发不出去"）。修复：插入分支先经 `decodePrintableKey` 解码（见下方解码纪律）。

**场景 L（legacy 无协议终端）**：Ctrl+Enter 与 Enter 同字节 `\r`，`matchesKey("ctrl+enter")` 零 legacy 回退（原理上不可能——任何回退都会让普通 Enter 误触发 steer）→ 落入 Enter 分支按 auto 发送（steer 语义丢失）；kitty 激活 + LF 编码混合终端下 `\n` 被吞键（pi-tui 的 enter 匹配为 `data==="\r" || (!_kittyProtocolActive && data==="\n")`——kitty 激活后 `\n` 被视为 shift+enter 映射）。修复：alt+enter 双绑定 + `\n` 字面单字节兜底。

#### CSI-u 解码纪律（防再犯硬性约定）

**任何字符插入路径必须经 `decodePrintableKey`（或等价解码）**——inspector 与 pi 主输入框（editor.js）的不一致是本轮 bug 温床：主输入框解码了、inspector 没有。实现注记：**本地实现 `src/ui/pi-key-decode.ts`**——`decodeKittyPrintable` 从主入口 `@earendil-works/pi-tui` 导入（loader 可别名/虚拟模块映射的裸包名），`decodeModifyOtherKeysPrintable` 回退按上游 `dist/keys.js` 原样复刻（0.83.0 与 0.84.2 逐字节一致，diff 验证）。⚠ 不能深导入 `@earendil-works/pi-tui/dist/keys.js`：pi 扩展加载器（`dist/core/extensions/loader.js`）用 jiti alias 前缀替换解析依赖（`@earendil-works/pi-tui` → 包 main `dist/index.js`），子路径导入被拼接到 main 后 → `<...>/pi-tui/dist/index.js/dist/keys.js` → Cannot find module → 整个扩展 Failed to load extension（2025-08 实测复现：Node 模式 `pi --mode json -e ./index.ts` 报错，本地实现后零错误）。安全性（实测）：仅纯字符/Shift 字符的 CSI-u 被解码；ctrl/alt 修饰序列与 legacy 原字符返回 undefined → 走原兜底路径；解码分支位于 ctrl+enter/enter 键匹配分支之后（顺序双保险）。

#### 键位协议约束表

| 按键 | kitty CSI-u 终端 | modifyOtherKeys 终端 | legacy 终端 | 备注 |
|------|-----------------|---------------------|-------------|------|
| `Ctrl+Enter` | steer（`\x1b[13;5u`） | steer（`\x1b[27;5;13~`） | **不可用**（与 Enter 同字节） | 请用 Alt+Enter |
| `Alt+Enter` | steer（`\x1b[13;3u`） | steer（`\x1b[27;3;13~`，CSI 27;mod;key~） | steer（`\x1b\r`） | 协议无关，全终端可用 |
| `Enter` | auto | auto | auto（`\r`） | 永远可发送（fail-safe） |

已知失效窗口（均 fail-safe，消息仍可经 Enter 发送）：macOS Option 未设 Meta（alt 修饰不上报）、Windows 系统级 Alt+Enter 全屏拦截、kitty 激活但 alt 走 legacy 前缀的混合终端（`\x1b\r` 在 kitty 激活时被识别为 shift+enter、不匹配 alt+enter——此类终端请用 Ctrl+Enter）。

残留限制（显式声明）：kitty 激活 + LF 编码混合终端下 Enter 发送 `\n` 由兜底按 auto 处理（消息发出、非 steer）；Ctrl+Enter 在 legacy 终端按 auto（消息发出、非 steer），需立即转向请用 Alt+Enter。

#### 防误修复说明

**不要为 `ctrl+enter` 添加 legacy 字节回退**（如把 `\r` 也匹配为 ctrl+enter）——legacy 终端下 Ctrl+Enter 与 Enter 同字节，任何回退都会让普通 Enter 误触发 steer。原理不可能，只能依赖终端协议或 Alt+Enter。

#### 用户说明（一次性保守提示）

- 忙碌成员：Enter = 排队（follow_up）、Ctrl+Enter/Alt+Enter = 立即转向（steer）；**空闲成员两者相同**（都是 prompt）——不要在空闲时测试按键差异。
- 裁定方法（10 秒判定所属场景）：① 按 `i` 后打字**是否显示**——不显示 = 场景 K（kitty 激活未解码）；② `od -An -tx1` 观察按 Ctrl+Enter 的字节——`1b 5b 31 33 3b 35 75` = kitty 协议（K）、`0d` = legacy（L）；③ 按发送后**以 footer notice 文本为准**：「输入为空」= 未发出（打字没进 buffer，K 场景空文本路径）；「✓ 已发送/已排队/已 steer」= 已发出（L 降级——注意 K 场景空文本时输入框同样会关闭，不能只看输入框状态）；无 notice 且输入框未关闭 = 吞键。
- 保守建议：不确定终端类型时，**Alt+Enter 或 Enter 永远可用**（steer 或 auto 都保证消息发出）。

### Files

| File | Role |
|------|------|
| `src/ui/member-inspector-state.ts` | Inspector 状态类 `MemberInspectorState` + 门面再导出；阶段 6 拆出 `text-wrap.ts` / `live-message.ts` / `session-chain.ts` / `body-builder.ts` 纯算法模块（旧导出全部保留） |
| `src/ui/member-inspector.ts` | TUI glue: overlay component, key dispatch, refresh engine, timeline tick, send/control logic |
| `src/ui/member-overview-timeline.ts` | 总览时间轴纯函数：档位/窗口/锚点/落格/字形/刻度/图例/签名/容量 |
| `src/ui/member-overview-badge.ts` | 11 状态 × 2 档词表、字段宽度、档位判定、状态词判定与配色映射 |
| `src/ui/member-overview-palette.ts` | 语义 → ANSI 三层回退（token → 固定 RGB → 16 色 → 无色） |
| `src/ui/member-overview-state.ts` | 总览表头窗口 + 可复用辅助（marker/名称列/上下文栏/名称清洗） |
| `src/ui/member-overview-store.ts` | 会话级语义动作存储 + P1 时间轴证据（at/endedAt/水位/回合/最后活动） |
| `src/channel/event-handler.ts` | `onMemberActivity` hook in `EventHandlerDeps`（门面；去重/标签/代回复/派发/压缩收口/派发编排拆分至 `channel/` 同目录模块，旧导出保留） |
| `index.ts` | `registerShortcut("alt+t")`, hook wiring, `/team stop` auto-close |

### Auto-close

`/team stop` (via `teamCtx.onSessionEnd`) closes the overlay if open.

### Shortcut hint

On session start (`teamCtx.onSessionStart` + the `before_agent_start` safety net), a persistent footer status is set via `ctx.ui.setStatus("team-inspector-hint", "alt+t 打开成员检视浮窗")` — same footer area as the "团队成员运行中" status but a separate key, so the two coexist. Cleared on session end.

## 18. Agent-initiated Team Sessions (自主会话, ADR-0003)

The agent can start a team session **itself** — without the user typing `/team dynamic` — to delegate a complex task to Members.

### Entry & lifecycle

```
TL calls start_team_session(task)          ← registered at extension LOAD (the single
  │                                           deliberate exception to session-scoped
  │                                           registration, decision #21)
  ├─ guard: allowAgentInitiatedSessions=false → policy rejection, ZERO side
  │          effects (决策 #42 L2 execute gate — checked FIRST, before task
  │          validation and re-entry guard; see §29)
  ├─ guard: session already active → error (re-entry)
  ├─ bootstrapDynamicSession(origin "agent", { teamName })   src/setup/dynamic-session-bootstrap.ts
  │    ├─ resolve name: 合法且不撞名 → 用指定名；非法/撞名/缺省 → `_dynamic_<ts>` + nameIssue
  │    ├─ mkdir sessions/<team-name>/
  │    ├─ startSession(emptyTeam, { origin: "agent" })
  │    ├─ ensureSharedContextFile (stub)
  │    ├─ teamCtx: isDynamicSession=true, dynamicPhase="design"
  │    ├─ ensureAddDynamicMemberTool + ensureSetTeamNameTool
  │    └─ onSessionStart → activate session tools + add_dynamic_member + set_team_name + stop_team_session
  ├─ teamCtx.agentInitiatedTask = task
  ├─ setGoalInternal(task, derived criteria)   ← Goal reminders keep the TL on track
  └─ notify: "🤖 Agent 已自主启动团队会话：<task>"

… autonomous design → set_team_name (optional, design phase) → add_dynamic_member → write_shared_context → start_member …
… (phase flips to execution as usual) dispatch → monitor → report …

TL calls stop_team_session()               ← session-scoped; ACTIVATED only in
  ├─ guard: origin !== "agent" → refuse        agent-initiated sessions
  │          (user-initiated lifecycle stays user-owned, /team stop)
  └─ teardownTeamSession()                   src/session/teardown.ts — shared with
                                               /team stop: stop members, deactivate
                                               tools, widgets off, preserve resumable
                                               dirs — disk cleanup via /team delete
                                               applies only to pre-defined teams
                                               (dynamic sessions have no YAML
                                               definition; restore via /team resume);
                                               endSession + resetGoal
```

### Session Origin drives three behaviors

| Behavior | `origin: "user"` | `origin: "agent"` |
|----------|------------------|-------------------|
| TL prompt | Playbook dynamic-mode prompt (grilling + confirmation gate + first-action protocol) | Autonomous prompt (`src/prompts/agent-initiated-mode.ts`) — no grilling, no gate, no first-action protocol; mission = `agentInitiatedTask` |
| Dispatch-policing guards | tl-read-guard (execution) + design read soft limit (design) — enforced | Both skipped in the `tool_call` handler (early exit); **write guards lifted too (ADR-0003 revision)**: full tool surface in both phases, only the `.shared-context.md` → `write_shared_context` redirect remains |
| `stop_team_session` | Registered but never activated (removed from active set by `enforceSessionToolVisibility`) | Activated at bootstrap; teardown available to the TL |

Rationale (the core design philosophy): in a user-initiated session the user's expectation is "do this *as a team*", so guards enforce the team workflow; in an agent-initiated session the team is the agent's own chosen means — the user only cares about the result, so the agent gets process freedom. **Write guards are user-origin-only (ADR-0003 revision)**: agent sessions lift them in both phases — the write guard is a policy, not a hard invariant (member↔member concurrent writes were never restricted); it never eliminated the overwrite hazard, only narrowed it; and it was already bypassable via `bash` (`cat > file`) in agent sessions, so lifting write/edit converges the bypass back into sanctioned tools. The escape hatch always exists: don't start a session, or `stop_team_session` and edit directly.

### Boundaries

- **Nesting is structurally impossible** — `index.ts` returns early when `TEAM_ROLE` is set, so member processes never see `start_team_session`.
- **Re-entry** returns an error while any session is active.
- **Policy-gated entry (决策 #42, since 阶段①-④)** — the entry is controlled by the `allowAgentInitiatedSessions` setting (default `true` = unchanged behavior): disabled ⇒ the tool is removed from the active set at every turn boundary (prompt surface vanishes with it, L1) and its execute rejects with zero side effects (L2); disabling only blocks NEW starts — running sessions are not terminated, `stop_team_session`/`/team resume` and in-session guards are unchanged. Full design, boundaries and the bootstrap third-layer evolution note: §29.
- **Visibility** — bootstrap fires a `🤖` notify with the task summary, and the team status widget carries a persistent origin marker (🤖 agent / 👤 user) in its title.
- **User oversight is unchanged** — widget, Member Inspector (`alt+t`), Esc, `/team stop` all work regardless of origin.

### Files

| File | Role |
|------|------|
| `src/tools/agent-session-tools.ts` | `start_team_session` (load-time) + `stop_team_session` (session-scoped, agent-only activation); `getSettings` dep + first-step policy gate (§29.2, L2) |
| `src/tools/agent-session-tool-names.ts` | Tool name constants (leaf module — avoids import cycles) |
| `src/setup/dynamic-session-bootstrap.ts` | Shared bootstrap behind `/team dynamic` and `start_team_session` (+ `ensureAddDynamicMemberTool`) — kept settings-free by red line (§29.6) |
| `src/session/teardown.ts` | Shared teardown behind `/team stop` and `stop_team_session` |
| `src/prompts/agent-initiated-mode.ts` | Autonomous design/execution phase prompts (mission-anchored) |
| `src/session/state.ts` | `SessionOrigin` + `origin` field on `TeamSessionState` |
| `src/session/session-tool-visibility.ts` | `AGENT_SESSION_TOOL_NAMES` + `agentInitiated` dep — origin-conditional activation; `startTeamSessionVisible` policy gate (§29.3, L1) |
| `index.ts` | Load-time registration, origin-branched guards/prompt, whitelist additions |

## 19. 细粒度活动状态显示层（Activity Tracker + 事件驱动渲染）

### 背景与根因

团队会话中输入框上方的 member 状态栏原先只能显示回合级粗粒度状态（`working` 是 agent_start→agent_end 全程一个 🔧），刷新靠 5s/30s 轮询搭车——状态变化最多滞后 5~30s。**问题是"数据通路没接到 widget"，不是"没有数据"**：成员 RPC 的流式增量事件（thinking/toolcall/text delta + tool_execution_*，含 toolName）已实时到达 TL 进程（Member Inspector 已在消费），只需新增一个独立于粗粒度逻辑状态机的**细粒度显示层**（纯函数 + per-member Map），把 `onMemberActivity` 改为多播喂给 widget。

### 双状态机职责划分（控制面 vs 显示面）

| | 控制面（既有） | 显示面（新增） |
|---|---|---|
| 模块 | `memberOpsStates` / `state-machine.ts` | `src/channel/activity-tracker.ts` |
| 职责 | wait/all-idle 门控、批屏障、auto-compact | 仅喂 widget 的阶段 |
| 状态 | idle/working/compacting/crashed/stopped | thinking/tool-calling/executing/output/working/idle |
| 事件源 | 逻辑事件（task_started…） | 成员 RPC 流式事件（agent_*/message_*/tool_execution_*） |
| 权威关系 | **进程级（crashed/stopped）与压缩态（compacting）以逻辑层为权威**，widget 渲染时 overlay | 其余阶段以显示面为准 |

两状态机并行、互不写入（红线：`memberOpsStates` / `state-machine.ts` / `tl-tools.ts` 零改动）；"两个状态机不一致"不是 bug——控制面驱动门控，显示面驱动展示。

### 数据来源（全部已存在，零新增通道）

| 事件 | 用途 |
|------|------|
| `agent_start` / `agent_end` | 回合边界：置 thinking（初始态）/ 权威归零 idle |
| `message_update`（`assistantMessageEvent.type`: thinking/text/toolcall 的 start/delta/end） | 阶段切换主信号源 |
| `message_end` | 清除全部流式标志（防卡死第一保险，落 working 非 idle） |
| `tool_execution_start/update/end` | executing 阶段（v2：start/update 合并，无 toolName——纯减法简化后两事件同构） |
| `process_exit` / `process_error` | 由逻辑层 overlay 呈现 crashed/stopped；集成层 P3 清理 tracker 条目 |
| `get_session_stats`（保留轮询） | 仅上下文百分比（降频：活跃 15s / 空闲 30s） |

### 状态规则（applyActivityEvent，纯函数）

| 事件 | 动作 |
|------|------|
| `agent_start` | 清空 streams（防上回合残留污染）→ 置 thinking（D1：默认起点，无思考模型由工作态兜底） |
| `message_update` delta | 置对应流标志（thinking/text/toolcall） |
| `message_update` *_end | 清对应流标志（D6：不写死降级，由优先级推导自然落位） |
| `tool_execution_start` / `tool_execution_update`（合并 case） | streams.executing = true（v2：无名字逻辑后同构——start/update 一视同仁，per-activity update 绝不清理任何状态；P1/P2/A1 与 D10 随名字逻辑删除） |
| `tool_execution_end` | 清 executing → 自然回到仍活跃的流（D5）或落 working（D3） |
| `message_end` | 清全部流标志 → working，**绝不落 idle**（D4：回合内多消息间隙不得误报空闲） |
| `agent_end` | 权威归零 idle（D9：直接归零不延迟——节流窗口自然掩盖瞬闪） |
| 未知事件 | 幂等忽略（process_* 由逻辑层负责） |

**阶段推导 `derivePhase(state, now)`（惰性，渲染时计算）**：
1. 回合外（agent_end 后）→ idle
2. 回合内按优先级取活跃流：`executing > tool-calling > output > thinking`；无活跃流 → working（流标志全部为假时以存储 phase 为权威——agent_start 的初始 thinking 无法由流标志表达）
3. 陈旧判定（D7）：thinking/tool-calling/output 的 `lastDeltaAt` 超过 30s 且无新事件 → 降级 working；**executing 豁免**（长工具执行合法无 delta）；惰性化——判定只在读取时发生，无 Timer、无扫描

**多流优先级理由（D5）**：现代模型多块并行流式是常态，简单"最近事件定阶段"每秒抖动数次；工具执行是外部副作用（最重）、thinking 是内部过程（最轻）。流活跃标志结构（start 置位 / end 清位 / message_end 全清）是优先级的基础（乙指出的实现缺口）。

### agent_end 后旧 delta 丢弃门

agent_end 是权威归零点；之后到达的流事件属于已结束回合（延迟投递），一律丢弃直到下一次 agent_start。实现为状态内 `ended` 标记（agent_end 置位 / agent_start 复位）——**未启动成员（fresh 条目）不受门控**（漏 agent_start 时首个事件仍能建立状态，不卡死）。

### 接线（index.ts）

```
成员 RPC 事件 → event-handler（N4 调用点 try/catch 兜底）
  → onMemberActivity 多播（每消费者独立 try/catch，N4）
      ├── Member Inspector（现状，不动）
      ├── activityTracker.onEvent（O(1) Map 更新）
      ├── P3：process_exit/process_error → tracker.delete(memberName)
      └── teamStatusWidget.onMemberEvent（N1 签名过滤 + 节流调度）
  → 逻辑层状态机更新（不受 observer 异常影响）
```

tracker 生命周期随 widget install/uninstall（onSessionStart / onSessionEnd / before_agent_start 安全网双处），无泄漏。

### 显示方案（team-status-widget）——v2 最终矩阵（用户确认）

每成员段 = `图标 + label + 百分比`，无耗时、无工具名。布局改为**固定单行**，去掉外框与英文横幅，保留来源徽标和团队名称；不显示总人数或状态人数统计。

```text
👤 开发团队 │ 💥 测试员 —  💭 分析员 45%  🔧 编码员 30%  … 另5人
```

- 成员用三个 O(N) 稳定桶排列：`crashed` → `working/compacting` → `idle/stopped`。同桶沿用团队名册顺序，细粒度流阶段切换不改变同桶顺序，不自动轮播。
- `setWidget` 改传组件工厂；`render(width)` 用真实可见列宽排版。完整成员条目之间用两个空格，不拆开条目换行；放不下的尾部用 `… 另N人` 表示，计数精确对应隐藏成员。完整名单仍通过 `alt+t` Inspector 查看。
- 团队名最多 20 列（且不超过可用宽度的四分之一），成员名最多 12 列，使用 pi-tui `truncateToWidth(..., "…")` 处理中文、emoji 与组合字符。名称中的换行和 tab 转为空格。窄屏先让出团队标题空间，再按需缩短首位成员名称，保留图标与百分比；极窄到连首位成员与溢出提示都放不下时，仅截短显示溢出提示。零成员设计态也只占一行。
- 组件工厂携带完整成员显示快照；终端缩放时本地重排，无需新 RPC/成员事件，也不新增定时器。渲染时按工厂提供的 theme 着色，`invalidate()` 无样式缓存可清。N1 渲染闸门比较完整快照的 styled 段（包含隐藏成员），不把某一宽度下的截断结果当作权威数据；原有 N1 调度闸门、节流、轮询与进程死亡强制调度不变。

| 显示态 | 图标 | 文案 | 颜色 |
|--------|------|------|------|
| thinking | 💭 | `label 百分比` | accent |
| tool-calling | 🔧 | `label 百分比`（参数生成，ms 级） | warning |
| executing | 🔧 | `label 百分比`（v2：与 tool-calling 同图标同色——靠阶段语义区分，视觉不区分） | warning |
| output | ✏ | `label 百分比`（v2.2：💬 → ✏，U+270F，去 VS16，success 不变） | success |
| working | 💭 | `label 百分比`（中性兜底，不误报；无 tracker 数据时也显示 💭 而非 ✅——dispatch→agent_start 窗口；v2.2：💦 → 💭，默认色；**与 thinking 同 💭 靠颜色区分——默认 vs accent，styled 闸门捕获双向切换**） | 默认 |
| idle | ✅ | `label 百分比` | muted |
| compacting / crashed / stopped | 🗜 / 💥 / ⏹ | 维持现状（逻辑层权威 overlay） | 维持现状 |

- **渲染优先级**：`compacting > crashed/stopped > 细粒度 phase > working 兜底 > idle`
- 不显示思考/输出内容与工具参数（隐私 + 单行放不下；内容查看走 alt+t Inspector）
- 整行重建（O(N)，不做段级局部重绘，D8）；单行布局测试覆盖 0–160 列、中文/emoji/ANSI/组合字符、resize-only 重排、稳定排序、隐藏成员崩溃提升与精确溢出计数。
- **v2 同图标同色语义**：tool-calling ↔ executing 切换 styled 输出完全相同 → 渲染闸门正确跳过 setWidget（视觉无差异 = 无需重绘，恰是 N1 语义）；两 phase 保持结构独立（多流优先级 D5 与签名区分），未来恢复显示差异时结构无需重建
- **v2.2 同图标异色语义**：working 💭（默认色）与 thinking 💭（accent）同图标——颜色是唯一区分；渲染闸门键为 styled 行（含颜色），正确捕获 working↔thinking 双向切换（B1 颜色盲区守卫测试锁定，见 §20 N1 行）
- **浮窗同步（R3）**：Member Inspector 曾以 `stateIcon()` 同步 working → 💭（旧文档误称其为 footer 消费点；该函数无调用，阶段 1 已删除；与 thinking 同 💭 靠颜色区分）；toolCall 摘要行 🔧 与 thinking 💭 标签语义一致不改
- **list_members（D5 用户裁决）**：文本输出 working 图标 💦——**独立保持不改**（v2.1/v2.2 均未点名，状态栏兜底与浮窗已两次变更为 💭）

### 防卡死三层兜底

1. `message_end` 清全部流标志（落 working 不落 idle——误报空闲违背核心诉求，故不采纳 message_end→idle）
2. `agent_end` 权威归零 idle（双保险）
3. 30s 陈旧判定（豁免 executing/compacting，回退 working 非 idle）——经 N2 轮询 refresh 闭环执行

### 事件驱动刷新（N1 双层去重 + 节流）

- **调度侧签名过滤**：每事件计算该成员的显示签名 `logical|phase`（v2：耗时/工具名已删，签名即逻辑层 overlay 状态 + 细粒度 phase）；未变不调度渲染（流式期间 phase 窗口间几乎不变，消除"节流器被持续踢醒"）
- **合并节流**：120ms 合并窗口 + `nextStreamFlushDelay` 自适应退避（上限 1s；复用 Inspector 模式），~10 次/s 仅为安全上限
- **渲染侧闸门**：flush 时比较 styled 行（raw+颜色）与上次输出，未变跳过 setWidget（setWidget 是无状态快照全量重建 + 无条件 requestRender，上游实证为最大成本项；**B1**：比较必须含颜色——raw 比较有颜色盲区；v2 图标矩阵下各 phase 图标互异，颜色盲区场景结构性消失，styled 比较仍是稳健超集且正确去重 tool-calling↔executing 同图标同色对）

### 显示层关键边界（审查沉淀）

- **P3**：process_exit/process_error 必须 `tracker.delete(memberName)`——executing 豁免 stale 的成员崩溃后若不清理会永久显示 🔧（executing）；auto-restart 由下一次 agent_start 重建条目
- **S1**：进程死亡事件**强制调度**渲染（绕过签名闸门）——idle 成员（无 tracker 条目）崩溃时 P3 delete 是 no-op、签名不变不调度，若不强制则崩溃显示滞后至 30s 轮询；flush ≥120ms 后逻辑层已更新，显示正确
- **B1**：渲染闸门比较必须含颜色（styled 行）——同图标不同色对（working 💭 默认 vs thinking 💭 accent，v2.2 起为活跃场景；pre-v2 的 working 🔧 vs tool-calling 🔧 同属此型）raw 完全相同但 styled 不同；同图标同色对（tool-calling ↔ executing，均 🔧 warning）styled 相同被正确去重
- working 兜底色为"默认"（不调 theme.fg）；`ThemeColor` 无 "default" token，直接输出原始文本

### v2 简化与决策演变（用户确认最终方案）

| 项 | 阶段 2 状态 | v2 状态 |
|----|------------|---------|
| 耗时微文案（增强 A） | thinking/output 显示 `12s`、executing 显示 `1m20s`（phaseSince 派生，零 Timer） | **撤销**：显示只保留 icon+label+百分比；`phaseSince` 字段与 `formatDuration` 删除；签名秒取整维度删除 |
| 工具名显示（D10） | executing 显示截断 toolName + 省略号（`bash -…`） | **撤销**：`toolName`/`toolNameTruncated`/`TOOL_NAME_MAX_CHARS`/`truncateToolName` 删除；P1/P2/A1 审查修复随名字逻辑一并删除；start/update 分支合并 |
| working 兜底图标 | 🔧（默认色，与 tool-calling 同图标不同色） | **🧱（默认色）**——🔧 让位给工具阶段；与 tool-calling 的区分从"同图标不同色"变为"不同图标不同色"（更清晰） |
| executing 图标 | ⚙（warning） | **🔧（warning，与 tool-calling 同）**——视觉不区分、结构仍独立；快速工具 <120ms 窗口吞没场景信息损失降为零（R1 次生症状消解） |
| output 图标 | 📤（success） | **✍（success）** |
| 签名（N1 调度侧） | `logical\|phase\|toolName\|秒取整时长` | **`logical\|phase`**——事件路径不再读时钟 |
| 浮窗（Member Inspector） | footer working 🔧 | **🧱**（原 stateIcon，已删除；toolCall 摘要行 🔧 / thinking 💭 标签语义一致不改） |
| list_members 文本 | working 🔧 | **💦**（D5 用户裁决——文本消息与状态栏区分） |
| bugfix 方案（耗时/工具名修复、sticky） | 未实施（git 实证），零回滚 | **废弃**：仅文档记录决策演变；R1 次生症状（快速工具 executing 不渲染）在 v2 下信息损失降为零 |
| 保留不动 | 节流/渲染闸门/轮询（N2/N3）/防卡死三层兜底/N6 护栏/overlay 优先级/百分比 | 全部保留 |
| **v2.1 图标微调（用户二次确认）** | v2 状态：working 兜底 🧱、output ✍ | **output 💬（success 不变）、working 兜底 💦（默认色）——状态栏/浮窗 stateIcon（后删除）/list_members 三处统一 💦**；仅字符替换，颜色/结构/闸门语义零变化 |
| **v2.2 图标微调（用户三次确认）** | v2.1 状态：working 兜底 💦、output 💬 | **working 兜底 💦→💭（默认色）——与 thinking 💭 同图标靠颜色区分（默认 vs accent），渲染闸门（styled 含颜色）正确捕获 working↔thinking 双向切换（B1 颜色盲区守卫测试）；output 💬→✏（U+270F，去 VS16，success 不变）；浮窗 stateIcon（后删除）同步 💭；list_members 保持 💦 不改**；仅字符替换，颜色/结构/闸门语义零变化 |

测试影响（v2 落实）：删除 D10（5 例）/P1/P2/A1（4 例）/phaseSince（2 例）/耗时格式（1 例）/秒边界（1 例）共 13 例；新增 start/update 等价断言、tool-calling↔executing 同视觉闸门去重断言、显示纯净断言（无 `\d+`/省略号/工具名）；N6 风暴护栏保持（setWidget 有界且非零）。

## 20. 性能评估与优化（N1–N6 / P1–P13 / O1–O4）

> 本方案（成员状态栏实时化）的配套性能评估结论：**方案本身性能安全，无架构级优化需求**——事件侧每事件 O(1)（μs 级）、内存 KB 级零累积、对现有通道（消息队列/路由/批屏障/auto-compact/派发）零叠加、轮询 RPC 净减 2/3（活跃期 5s→15s）。全部新增成本量化后 <1% CPU + ~2KB 内存。

### 四维度成本模型与量化

| 维度 | 结论 | 量化依据 |
|------|------|----------|
| 事件处理 | 每事件 ~0.5–1μs（Map.get + 字段写，无字符串构建） | 8 成员并发风暴 400–800 事件/s ≈ 4ms/s CPU（<0.5%）；tracker 接入点在 onMemberActivity 回调，**不在 notifyHandlers 数组内**——每事件 handler 遍历 O(H) 不变；JSON.parse 是现状成本（Inspector 已承受），方案不增加解析次数。**集成测试实测：4000 事件 1.2ms（0.30μs/事件）** |
| 渲染 | **唯一主要成本项**：setWidget →（无条件）requestRender → doRender 全屏重绘 | 上游实证：setWidget 全量销毁重建组件 + 无条件 requestRender + pi-tui doRender（16ms 节流合并）。**组件侧实测：buildDisplay+setWidget 7.3μs/帧（v2 简化后，N=500）**；真实 doRender 全屏遍历为 pi-tui 内部实现（依赖真实 TUI 环境，未直接实测），N1 收益论证不依赖精确帧成本（D4：真实值在百 μs–ms 级，方向共识成立） |
| 内存 | MemberActivity ~200B/成员，20 成员 <5KB；零累积（不存 delta 内容/历史），uninstall 清空 | 与 Inspector 的 MB 级缓存本质不同 |
| 轮询 | 净收益：活跃期 5s→15s，RPC 往返减 2/3；连带 sendCommandAndWait 临时 handler 匹配次数减 67% | N3 并行化后单次轮询最坏 ≤3s（max 语义），不再有 3N s 串行漂移 |

### 稳态认知（最坏 vs 稳态双口径）

- **最坏口径**：10 次/s（120ms 节流窗口的安全上限）——仅作预算上限
- **稳态口径（认知修正，v2 更新）**：正确实现渲染去重后，渲染频率由**阶段切换**驱动，而非 delta 频率——稳态约 **1–3 次/s**（阶段切换 5–10 次/回合 + 15s 轮询百分比变化）；v2 删耗时/工具名后签名进一步简化为 `logical|phase`，tool-calling↔executing 同图标同色对的 setWidget 也消失（渲染频率只降不升）；N6 风暴实测 setWidget 有界（4000 事件仅 1 次，且 ≥1 非零）

### N1–N6 决策与依据

| # | 优化 | 做法 | 依据 | 预期收益 |
|---|------|------|------|----------|
| **N1** | 渲染去重双层闸门（收益最大） | ① 调度侧签名过滤（`logical|phase`，v2 删耗时/工具名维度，未变不调度）；② 渲染侧 **styled 行比较**（raw+颜色，未变跳过 setWidget） | 流式期间签名几乎不变；setWidget 是"无状态快照"全量重建 + 无条件 requestRender（实证）；B1 修正：raw 比较颜色盲区；v2 下 tool-calling↔executing 同图标同色 styled 相同被正确去重 | TUI 重绘从 ~10 次/s 降至 1–3 次/s（doRender 次数降 ~70–90%），唯一达"可感知 CPU/I/O"量级的成本项 |
| **N2** | 轮询完成后保留 refresh()（表述修正） | `pollContextUsage` 完成（无论百分比是否变化）仍调用 refresh()；是否 setWidget 由 N1 渲染侧闸门把关 | 长无事件期百分比冻结（v2 删耗时后百分比是唯一轮询驱动内容）；陈旧判定需渲染闭环；轮询是唯一时间驱动兜底源 | 正确性：百分比规律刷新、第三层防卡死生效；零成本 |
| **N3** | 轮询并行化 | 串行 for-await 改 `Promise.allSettled` 并行（各自 try/catch） | 实证串行 + 3s 超时 = 最坏 3N s（N=8 → 24s）；降频后周期 < 耗时 → 调度漂移；顺带修复 abort 后仍重排的定时器泄漏 | 单次轮询最坏 3N s → ≤3s（max 语义）；周期确定化 |
| **N4** | 多播异常隔离 | onMemberActivity 多播中每个消费者独立 try/catch + event-handler 调用点兜底 | onMemberActivity 调用点在 if 链**之前**，observer 抛错会中断后续状态机更新 | 状态机更新不被显示层异常中断（单测锁定：throw 后 agent_start/end 仍推进） |
| **N5** | tracker 事件路径硬性 O(1)（验收硬标准） | onEvent 只写 streams 布尔 + 时间戳 + toolName + Map set；不构建字符串（D10 截断为唯一有界例外）、不调 theme/visibleWidth/UI、不拷贝大对象；模块零 import（不 import pi-tui/pi） | 事件风暴 400–800/s 下任何非 O(1) 操作线性放大 | 每事件成本锁定 ~1μs（实测 0.30μs）；防回归由静态扫描测试 + 代码审查双锁 |
| **N6** | 性能护栏测试（CI 硬断言） | 集成测试注入 mock 高频事件（8 成员 × 500 事件），断言：① setWidget 调用有界（≤100）且非零（B1 修复后 S3 互补断言）；② 内容未变不触发 / 内容变化必触发双向断言（语义化避开时长进位歧义）；③ tracker 处理总耗时 < 50ms（实测 1.2ms）；④ performance.now() 实测单帧成本留档（buildDisplay+setWidget 8.5μs/帧；真实 doRender 为上游全屏遍历，依赖真实 TUI，记录实证链：setWidget→requestRender→doRender 16ms 节流）；⑤ uninstall 无定时器泄漏（vi.getTimerCount() === 0） | delta 频率未实测（依赖真实模型不稳定），CI 断言把"事件驱动不退化"锁进可验证硬约束 | 事件风暴下不退化成为回归护栏；消除 doRender 量化缺口 |

### P1–P13 伪优化排除清单

| # | 伪优化 | 排除依据 |
|---|--------|----------|
| P1 | 段级局部重绘（仅重绘变化段） | 单行段宽联动（toolName 截断推移后续段），段级宽度跟踪复杂度远超 O(N) 整行重建（N≤8 μs 级）；与 TUI 行级模型冲突 |
| P2 | 事件批处理/队列化消费 | tracker 每事件 O(1)，批处理只增延迟与复杂度；异步化破坏 FIFO 顺序与 Inspector 实时性；合并职责已由渲染节流承担 |
| P3 | worker/异步渲染 | widget 渲染 μs 级，移出主线程的通信成本 > 渲染成本本身 |
| P4 | JSONL 解析微优化 / 缓冲合并 JSON.parse | 现状瓶颈不在 TL 侧解析（1–5ms/s）；改动共享热路径影响 Inspector；收益 <1ms/s，回归风险大 |
| P5 | visibleWidth/宽度缓存 | 每段 2 次 × 8 段 × 10 次/s <0.4ms/s；文本内容变化导致命中率极低；引入失效管理 |
| P6 | per-member 独立节流器/渲染队列 | 全局单合并窗口已天然批处理；分队列增加 N 个定时器，零收益 |
| P7 | **delta 抽样（跳过部分事件降频）** | 破坏流标志 start/end 配对语义 → 阶段错误/卡死；正确性换不存在的性能问题（最容易被人捡回去的伪优化） |
| P8 | 二进制协议替换 JSONL | 单事件 μs 级零收益；破坏顺序语义，协议复杂度爆炸 |
| P9 | 轮询期间暂停 tracker | 职责错误：tracker 是显示层唯一事件源，暂停即显示冻结 |
| P10 | 陈旧阈值调低（30s→5s） | thinking_delta 正常持续到达，5s 无 delta 基本不可能；调低只扩大误伤面（executing 已豁免） |
| P11 | 节流窗口降到 <100ms | 终端 60fps（16ms 帧），100ms 已远超视觉需求；N1 后窗口大小几乎无关 |
| P12 | 打字机/动画效果 | 需求未要求；直接放大渲染量（每帧 setWidget） |
| P13 | derivePhase 记忆化缓存 | 几个 boolean 判断 O(1)，缓存 + 失效追踪复杂度 > 收益 |

### O1–O4 可选优化定位

| # | 优化 | 状态 |
|---|------|------|
| O1 | 1s 时长实时 tick | **随 v2 撤销**（耗时显示已删，此优化失去载体）；如需恢复耗时显示，1s tick 仍默认不做（违背"无定时器"纪律） |
| O2 | 增强 B（agent_end 惰性百分比查询，取消活跃期轮询） | **保留可选**——RPC 再省 ~98%（活跃期），非用户可见价值；若实施须保留 30s 空闲轮询兜底（long-idle 不刷新 + resume 首查延迟两个失效条件） |
| O3 | 合并窗口参数一次性实测校准 | 阶段 2 落地后按真实流式频率采样校准一次（一次性测量非持续监控）；120ms 起始窗口 + `nextStreamFlushDelay` 退避为 Inspector 先例估计值 |
| O4 | 超宽缓解（成员 >8–10 时 toolName 截断更激进） | **需用户反馈**——UX 非性能问题；单行溢出导致 TUI 换行/布局成本，截断参数调优零风险 |

### 修订变更摘要（原方案 → 性能修订版）

| 变更 | 原方案 | 修订版 |
|------|--------|--------|
| 「轮询不再承担刷新职责」表述 | 易误读为不 refresh | **明确：轮询完成后保留 refresh()**（N2，三方独立确认的必要修正；时长/百分比/陈旧判定闭环） |
| 渲染刷新 | 合并节流 100–150ms（10 次/s 封顶即稳态） | **双层去重（N1）**：稳态 1–3 次/s（阶段切换 + 15s 轮询），10/s 仅为安全上限；v2 后 tool-calling↔executing 重绘亦消失 |
| 轮询实现 | 串行 for-await（既有缺陷未触及） | **并行化 Promise.allSettled（N3）**：单次最坏 3N s → ≤3s |
| onMemberActivity 多播 | 顺序分发，无隔离 | **消费者级异常隔离（N4）**：tracker 抛错不中断状态机更新 |
| tracker 纪律 | O(1) 目标 | **验收硬标准（N5）**：无字符串构建/不碰 UI/不 import pi-tui；toolName 截断预计算（D10） |
| 性能验证 | 无专项断言 | **N6 性能护栏**：事件风暴断言 + 双向去重断言 + 单帧成本实测 + 无泄漏 |
| 其余（数据来源、状态设计、显示方案、D1–D13 裁决、阶段边界） | — | 全部不变（D1–D13 裁决记录见 §19 与上表；N 系列为实现细节与验收标准，不构成新裁决、不与之冲突） |
| 可选增强 | O1 时长 tick / 增强 B | 维持可选（**O1 随 v2 撤销**——耗时显示删除后失去载体；增强 B 保留 30s 兜底；O3 窗口参数一次性校准；O4 超宽缓解） |
| **v2 纯减法简化（用户确认）** | 状态栏含耗时 + 工具名（D10 截断） | **只保留图标+label+百分比**：tracker 删 3 字段（toolName/toolNameTruncated/phaseSince）+ D10/P1/P2/A1 + start/update 合并；widget 删 formatDuration/时长/工具名渲染，签名 `logical|phase`；图标矩阵最终态（working 💭 默认 / tool-calling+executing 🔧 warning / output ✏ success，v2.2 微调后）；浮窗 stateIcon（后删除）💭；list_members 💦（D5，独立保持）；节流/闸门/轮询/防卡死/N6 全部保留；bugfix 方案废弃零回滚（仅文档记录，见 §19 决策演变表） |
| 输入键位协议修复（场景 K/L，§17） | 字符插入无 CSI-u 解码；Ctrl+Enter 无 legacy 回退 | 插入路径经 `decodePrintableKey`（O(1) 单次正则，每键一次，性能零影响、无渲染路径变更）；alt+enter 双绑定 + `\n` 兜底；完整键位约束表/解码纪律/防误修复说明见 §17 |

### 风险与对策（性能视角）

| 风险 | 对策 |
|------|------|
| 渲染去重引入"内容变了但未重绘"正确性缺陷 | 渲染侧 **styled 行比较**（B1 修正后含颜色，免键集遗漏风险）+ N6 "内容变化必触发"反向断言锁定 |
| 时长显示在去重后冻结 | 秒取整进调度侧签名 + N2 轮询 refresh 提供时间驱动触发（**v2：耗时已删，此项消除**；百分比由 N2 轮询 + 渲染闸门驱动） |
| 事件风暴下节流器被持续"踢醒" | N1 调度侧签名过滤（不变化不调度），消除"调度频率=事件频率"风险 |
| 多播异常中断状态机更新 | N4 消费者级 try/catch + event-handler 调用点兜底 |
| 轮询周期漂移导致百分比刷新不规律 | N3 并行化 + N2 完成后 refresh，周期确定化 |
| 崩溃成员永久显示 executing | P3 tracker.delete + S1 进程死亡强制调度渲染（≤120ms 显示 💥/⏹） |
| 单行超宽（成员 >8–10）导致 TUI 换行/布局成本 | 已知 UX 边界（非性能问题），toolName 截断缓解；O4 需用户反馈 |
| doRender 单帧成本量化缺口（三方均未实测） | N6 中 performance.now() 实测组件侧留档（7.3μs/帧，v2 简化后）；N1 收益论证不依赖精确帧成本 |

## 21. 自动压缩超时事件驱动出口（Phase 1 止血）

> 背景：member 触发自动压缩后压缩超时 → TL 端 fail-open 立即派发 → 成员端同步拒收（`"Cannot submit a prompt while compaction is in progress"`，压缩检查位于 followUp 排队逻辑之前）→ 拒收分支只 resolve corrId 不纠正状态 → `working` 成为无清算事件的黑洞状态 → `wait_and_get_member_status` 无限卡死。根因：**TL 用本地倒计时（租约）判断压缩结束，但真实状态只有成员端知道（心跳）**。Phase 1 为止血 + 防御纵深（独立可交付）；Phase 2 根治（超时后不派发、事件驱动补发、批路径接线）按方案另行实施。

### 设计原则

1. **权威信号回归**：压缩生命周期由成员端 `compaction_end` 事件（心跳）权威驱动；TL 端 `timeoutMinutes` 仅作「停止主动等待」的租约，到期 ≠ 压缩失败。
2. **状态诚实**：压缩真实进行中 → 状态恒为 `compacting`，绝不预置虚假 `working`；拒收后按 `get_state` 实际结果恢复（compacting/idle 二选一）。
3. **防御纵深**：wait 工具 deadline 兜底——无论根因修不修，用户永不无限卡。
4. **诚实通信**：通知与实际结果一致（删除「已直接派发任务」假陈述）；不依赖 LLM 听从引导性文案。

### 1.1 compaction_end 消费分支（F7 盲区修复，事件驱动支点）

- 收到 `compaction_end` → `autoCompact.endCompaction(name)`（compacting→idle）→ `flushPending(name)` 派发积压消息（→working→agent_end→idle 全链路）。working 成员不受影响（提示词正在处理，绝不可被事件重置）。
- **在飞租约守卫（审查修订，重要）**：上游事实——成员端**先 emit `compaction_end`、后写 compact 响应**（agent-session.js 发射事件 → rpc-mode.js 写响应），事件流对 toJsonEvent 透传。因此每次租约内成功的压缩，TL 都会在 compactNow 响应到达之前处理事件。runtime 新增在飞跟踪：`compactNow` 入口登记、settle（成功/失败/超时）后清除（`hasInFlightCompaction`）；分支开头 `if (hasInFlightCompaction(name)) return`（并 `markCompactionEndDuringLease` 记录心跳）——在飞期间由持有流程（内联 finally / 批屏障）负责退出与**按序**补发。
  - (a) 顺序反转：无守卫时分支先 flush 派发 pending B、finally 才派发触发压缩的当前消息 A → 成员端收到 B 先于 A，违反「reset → 派发当前消息 → FIFO 补发积压」锁定顺序（内联场景必然触发，批屏障恰好正确）。
  - (b) 双重压缩窗口：事件与响应若跨 chunk 到达，分支提前复位 compacting→idle，亚毫秒窗口内新派发重新 beginCompaction → 第二个 compact RPC，结构上破坏「at most one compaction per dispatch」。
  - 仅「无在飞租约」（超时后心跳，finally 已结束）才执行 endCompaction+flush+通知。超时路径语义不受影响。
- **near-miss 陈旧 mark 抑制（审查建议 1）**：compaction_end 在租约在飞期间到达（压缩实际已完成、响应因大结果延迟晚于租约）→ 超时 catch 检查 `compactionEndDuringLease`（按租约起始时间戳）→ 不记录 mark。否则 mark 残留到下一次正常压缩的 compaction_end，误报「压缩已于 N 分钟后结束」（分钟数还基于旧时间戳）。记录与读取均按租约作用域（settle 清除 + leaseStart 双保险）。
- **超时痕迹桥接**：runtime 新原语 `markCompactionTimeout(name)` / `takeCompactionTimeout(name)`（per-member Map）。`compactNow` 在本地租约超时（sendCommandAndWait reject 消息含 `timed out`）时记录时间戳；非超时失败（RPC 错误响应/其他 reject——成员端压缩已结算）不记录。`compaction_end` 分支消费一次即清 → 超时场景通知 TL「压缩已于 N 分钟后结束，积压消息已自动补发」；正常路径保持静默（成功静默原则）。
- **时序收敛性**（单管道 FIFO）：拒收→get_state 查询与 compaction_end 到达顺序无论先后均收敛——get_state 先到：compaction_confirmed→compacting→compaction_end→idle ✓；compaction_end 先到：endCompaction（working 不动）→get_state false→task_completed→idle ✓。**true 恒先于事件**（查询时仍在压缩 → 响应在成员端先于 compaction_end 写出），陈旧 true 晚于事件在管道上不可能；**false 可后至**（查询时已结束）——后至 false 是正常闭合路径（working→idle）。

### 1.2 拒收分支状态纠正（get_state 判定，beta 形态）

- prompt 拒收分支（`success===false && id===undefined`）在 resolve + 通知后追加 `get_state` 查询（3s 超时 fail-open，runtime 新原语 `queryCompactionState`，复用 queryStats 模式）：
  - `isCompacting === true` → 置 `compacting`（状态机新事件 `compaction_confirmed`：working→compacting 纠正黑洞；crashed/stopped 不动）。出口由 1.1 提供；后续新消息经 sendToMember 的 compacting 分支自动入 pending → **双重压缩循环从结构上消灭**（拒收时压缩大概率仍在跑，拉回 idle 会让 TL 重派触发第二个并行 compact）。
  - `isCompacting === false` → 置 `idle`（`task_completed` 事件，保持纯函数纪律；重派安全）。
  - 查询失败 → `idle` + 通知（保守选择）。
  - handle/runtime 未接线 → no-op（legacy 最小配置行为不变）。
- **陈旧答案不覆盖新状态（审查建议 2）**：查询窗口（≤3s）内若真实回合开始（agent_start/agent_end）或进程退出（process_exit/process_error），handler 内 per-member `stateGeneration` 递增；纠正应用前校验「状态仍为拒收快照 + 代际未变」，否则整体跳过（含保守通知）。否则陈旧 `isCompacting=false` 会把 running turn 覆盖为假 idle（wait 工具提前释放），陈旧 true 会把新 prompt 覆盖为假 compacting（无出口）。`compaction_end` 刻意不计入代际：单管道 FIFO 下 **true 答案恒先于事件到达**（成员查询时仍在压缩 → 响应先写出；陈旧 true 晚于事件在管道上不可能），**false 答案可能后至**（查询时压缩已结束）——后至 false 恰好是正常闭合路径（working→idle），计入代际会误杀它；且计入会让已结算租约的心跳流程困死在 working（endCompaction 对 working 是 no-op，只有查询答案能闭合）。
- 通知文案诚实化：「消息未送达（已丢失，请稍后重试）…已查询成员实际状态并按实际恢复」。

### 1.3 waitForAllIdle deadline + 诊断（beta C，防御纵深）

- `waitForAllIdle(memberOpsStates, deadlineMs?)` 返回 `{ timedOut, stuckMembers }`；deadline 默认 15 分钟（`DEFAULT_WAIT_TIMEOUT_MINUTES`，`src/settings/resolve-wait-timeout.ts`），`resolveWaitIdleDeadlineMs(getSettings?)` 解析顶层 `waitTimeoutMinutes`（0 = 不限保持现状），无配置时用默认（deadline 是防御纵深，与 auto-compact 开关正交）。
- 到期返回诊断：疑似卡死成员（working/compacting）+ 建议操作（`stop_member` / `/team stop` 后 `/team resume`）。`wait_and_get_member_status` 与 `team_send_and_wait` 的 all-idle 等待门控同时受益（后者 partial 结果追加诊断块）。
- `setInterval` 加 `unref`（与批屏障 `waitForMembersIdle` 一致——Esc 中断后无轮询泄漏）。
- wait 结束后**重读状态**输出（不再用 pre-wait 快照——成员可能在等待期间完成转换，状态栏必须反映 post-wait 现实）。

### 接线与测试

- DI：`EventHandlerDeps` 新增 `autoCompact?`（共享 runtime）与 `memberHandles?`（get_state 查询 + flush 派发）；`MemberLifecycleDeps` 同步新增并转发；`index.ts` 注入。
- 共享派发提取为模块级 `dispatchPromptToMember`（`PromptDispatchDeps`：pi/memberOpsStates/memberHandles/lastPendingCorrId/responseWaiter）——内联路径与 compaction_end flush 路径同一套发送语义（working 标记 + followUp + sendCommand 异常 fail-open）。
- 测试（37 个新用例，含审查修订 7 个）：拒收状态恢复四态（compacting/idle/查询失败+通知/无接线 no-op）、诚实文案断言、compaction_end 分支（正常静默+flush/超时通知+单次消费/无 runtime no-op/working 不动）、双重压缩防护（compacting 成员新消息→入 pending→compaction_end→自动派发，期间零 RPC）、状态机 `compaction_confirmed` 转换表（working/idle→compacting、compacting 幂等、crashed/stopped 不动）、runtime 新原语（超时标记/非超时不标记/单次消费）、wait deadline（诊断内容/0=不限/unref 存在性/工具级回归）、team_send_and_wait deadline 诊断；**审查修订用例**：在飞租约守卫集成用例（compaction_end 先于 compact 响应到达→不提前复位/不提前补发→响应 settle 后 A→B→C 顺序锁定 + 窗口内新派发零二次压缩）、在飞租约生命周期（true/false）、near-miss 陈旧 mark 抑制、陈旧答案不覆盖（agent_start 窗口内 skip / 保守回退 skip）。

## 22. 自动压缩超时根治（Phase 2：事件驱动派发，三出口闭合）

> 依赖 Phase 1（§21：compaction_end 消费分支 + 拒收 get_state 判定 + wait deadline）。Phase 1 止血：拒收后状态纠正 + wait 兜底；Phase 2 根治：**超时后不派发**，由成员端心跳权威驱动补发，消息零丢失。核心抽象延续「租约 vs 心跳」——TL 本地计时器只是租约，`compaction_end` 才是心跳。

### 2.1 内联路径超时语义重定义（runAutoCompactAndDispatch）

- `compactNow` 结果增加 `timedOut` 判别（`CompactResult`）：本地租约超时 = 压缩可能仍在成员端运行 → **不再 fail-open 派发**（Phase 1 证明：派发必被拒收 → 消息丢失 + working 黑洞）；保持 `compacting`，消息经 `queueDuringStuckCompaction` 入 pending，由心跳 flush。
- 非超时失败（RPC error 响应）＝成员端已结算 → endCompaction → 直接派发（安全）。
- 成功路径不变：endCompaction → 派发当前消息 → FIFO 补发 pending（锁定顺序，正常时序零回归）。
- 超时通知：`压缩超过 N 分钟未完成，任务已排队，将在压缩结束后自动派发`。
- **入队竞态闭合**（alpha）：入队前检查状态——已非 compacting（close 已先跑并 flush 空队列）→ 直接派发，杜绝孤儿。

### 2.2 二次超时兜底 + 轮询兜底（三出口之②）

- runtime 新原语 `waitCompactionIdle(name, handle, budgetMs)`：每 30s 轮询 `get_state.isCompacting`（3s 单次超时，fail-open 按已结束），释放条件 = 操作状态离开 compacting（进程退出，2.3 已接管 pending）或查询 false/失败；预算耗尽 → `{ok:false}`。定时器 unref。
- 兜底 watcher（`startFallbackWatcher`，per-channel dedupe）：仅在**无在飞租约**的 compacting（＝租约已超时的卡住压缩）启动——入口：内联超时分支 + sendToMember compacting 分支（覆盖批屏障消息/Inspector 直发/成员互发）。释放 → `closeCompactionAndFlush`（消费 mark + endCompaction + flush + 超时场景通知）；预算耗尽 → `abandonPendingMessages`（清空 pending + resolve 各 corrId [已放弃] + 通知「请 stop_member 或 /team stop 后 /team resume」）。
- **新租约守卫**：watcher 结算时若 `hasInFlightCompaction`（成员已回 idle 并开始了新压缩周期）→ 不 close 不 abandon——新周期的持有流程接管。
- 预算 = `timeoutMinutes` 一个租约周期（与批屏障等待预算 waitTimeoutMinutes 语义统一）。
- 四场景闭合：正常结束（心跳）✓ / 事件丢失（轮询）✓ / 进程退出（2.3 + 状态释放）✓ / 永不结束（预算放弃）✓。

### 2.3 process_exit/process_error 清 pending（三出口之③）

- 退出/崩溃/主动停止分支统一 `drainPendingOnProcessExit`：清空 pending + resolve 各 corrId（[消息未送达]）+ 静默消费超时 mark（新进程的心跳不误报）+ 通知 TL 消息概要（重启后重派）。

### 2.4 批屏障接线 + attempted 语义修正（alpha P2）

- 屏障 compact 超时：**保持 compacting、不 endCompaction、不计 attempt**——批消息在 commit 阶段经 sendToMember 的 compacting 分支入 pending（自动触发兜底 watcher），心跳/轮询 flush。等待计入 `waitTimeoutMinutes` 预算（compact 已从预算中消耗自身 timeout）。
- **attempted 语义修正**：`skipAutoCompact` 仅绑定「压缩已结清」——compact 响应（成功/非超时失败）**或** compaction_end 事件（runtime 心跳计数 `markCompactionEnd`/`getCompactionEndCount`，屏障按 toWait 等待期/compact 循环期计数增量判定）→ 打标；超时未结清 → 不打标（由等待流程接管，消息不再跳过压缩检查）。
- 事件结清打标同时闭合 E12 竞态：超时成员的 compaction_end 在屏障期间到达（在飞守卫延迟处理）→ 成员被打标 → commit 时消息带 marker 直接派发，杜绝第二个压缩。
- 正常成功路径时序零回归（压缩 2 分钟成功 → compaction_end 在飞守卫记录 → 响应 settle → endCompaction → A→B FIFO）。

### 2.5 测试与不变式核对

- 新增 17 用例：超时→保持 compacting→compaction_end→flush→派发成功不被拒（F11 补齐，全程仅 1 个 compact RPC = E12）；事件丢失→30s 轮询兜底补发；二次超时→放弃+corrId resolve+人工干预通知；进程崩溃/主动停止/process_error→pending 清空+resolve+mark 静默消费；批屏障超时（不打标+状态保持+E1 enqueue 顺序）、屏障期事件结清（打标）、toWait 事件结清（打标）；waitCompactionIdle 全形态（状态释放零 RPC/查询 false/30s 节奏/失败 fail-open/预算耗尽）；心跳计数。
- **E1**：屏障整体仍在 corrId 注册与 enqueue 之前（含超时变体，enqueue 恒在 compact settle 后）；corrId 注册先于 enqueue（commit 阶段既有顺序）；压缩期 pending FIFO；成功路径时序不回归（A→B 顺序锁定测试保持绿色）。
- **E12**：at most one compaction per dispatch——超时链全程 1 个 compact RPC；事件结清打标杜绝 commit 后第二次压缩检查。
- **E15**：gap race 重检保留（stats 与 compact 间成员离开 idle → 跳过不打标，inline 自然接管）。
- 既有「超时→fail-open→继续派发」用例按新语义更新（不再派发）。

### 验收对照

压缩超时后成员状态恒为 compacting（诚实）✓；wait 类工具 deadline 诊断 + 压缩结束自动恢复 ✓（Phase 1）；四场景（成功/失败/事件丢失/进程重启）积压消息零丢失补发 ✓；压缩永不结束 → 放弃+通知+无永久孤儿+无工具无限卡 ✓；批路径与内联一致（同一 queue/watcher 机制）✓；E1/E12/E15 核对通过 ✓；全量测试绿色 ✓。

## 23. Phase 3：上游 abort_compaction ADR + 审查建议三修

### 23.1 交付物（ADR-0006，无本地代码）

`docs/adr/0006-pi-upstream-abort-compaction-rpc.md` — 上游 `abort_compaction` RPC 提案。核心证据（pi 0.84.2 dist 实读）：`agent-session.abortCompaction()` 已存在（~1488），在飞压缩响应 abort（~1429 抛 "Compaction cancelled"），`abort` RPC 不触碰压缩 controller，`compact`/`get_state` 命令入口已具——成本 ~3 行接线。abort 后 compaction_end 照常发出，扩展侧心跳分支零改动消费。二次超时通知文案的升级路径（「请 stop_member」→「可先 abort_compaction」）记录在 ADR 中，依赖上游合入后另行评估。

### 23.2 审查建议 1：waitCompactionIdle 重排 unref

`pollOnce` 内 `timer = setTimeout(...)` 重排处未 unref——初始定时器 unref 了，重排的没有；Esc 中断后卡死压缩的轮询链持有事件循环至预算耗尽。修复：提取 `schedulePoll()` 辅助（`setTimeout` + `typeof unref === "function"` 守卫），初始与每次重排统一走它。测试：fake-clock 包装 globalThis.setTimeout 记录每次创建的 timer 的 unref 调用，断言 3 次调度（初始 + 30s/60s 两次重排）全部 unref（90s 预算耗尽轮不重排）。

### 23.3 审查建议 2：超时路径消息顺序反转（front 插队）

场景：触发消息 A 触发压缩检查 → B、C 在压缩期间到达（compacting 分支 queueDuringCompaction push → [B, C]）→ A 的租约超时 → queueDuringStuckCompaction 追加 → [B, C, A]，flush 顺序 B、C、A，与成功路径「A 先、pending FIFO 后」不一致。修复：`queueDuringCompaction(name, msg, front?)` 增加 front 参数（unshift）；内联超时分支传 `front=true`（A 插队头部 → [A, B, C]）；压缩期间新到达消息（compacting 分支/屏障 commit 后经 sendToMember）保持默认尾部——**只有触发消息插队，其余仍 FIFO**，与成功路径顺序完全对齐。测试：runtime 级 front/false 两向 + 全链路 sendCommand 顺序断言。

### 23.4 审查建议 3：near-miss ~30s 有界延迟（settledByHeartbeat）

场景：心跳（compaction_end）在租约内到达（in-flight 守卫仅记录、分支不复位）→ 租约随后超时 → 消息入 pending + watcher 启动 → 需等首轮轮询（30s）才 close+flush——但心跳已证明压缩结束，30s 纯延迟。修复：`compactNow` 超时 catch 中 near-miss（`heartbeatSeen`）时返回 `settledByHeartbeat: true`（仅此分支置位；timeout mark 依旧抑制）：

- **内联路径**：`!ok && timedOut && !settledByHeartbeat` 才是超时排队分支；settledByHeartbeat 落入静默 settled 路径（endCompaction → 派发 A → flush），零 notify、零 pending、零 watcher；
- **批屏障**：in-loop 结算判定改为 `ok || !timedOut || settledByHeartbeat` → endCompaction + 打标——commit 时成员已 idle，批消息直接派发，零 watcher 轮询；
- 非近失超时（无心跳）行为完全不变（保持 compacting + 入队 + watcher）。

测试：runtime 置位/缺位两向、内联近失全链（零通知/零 pending/立即派发）、批屏障近失断言更新（状态 compacting→idle）。既有 near-miss mark 抑制测试更新为同时断言 settledByHeartbeat。

### 验收对照

超时触发消息在积压队列中的位置与成功路径一致（A 先、FIFO 后）✓；near-miss 场景取消 30s watcher 延迟（内联与批路径均即时结算）✓；非近失超时行为零回归（F11 全链/事件丢失轮询/二次超时放弃测试保持绿色）✓；轮询定时器全链 unref（Esc 中断零泄漏）✓；ADR-0006 交付（上游事实带行号证据）✓；全量测试绿色（1114 通过）✓。

## 24. 压缩后 get_session_stats percent:null 语义分流（问题二 Phase 1）

### 24.1 根因（上游契约 vs 本地误判）

pi 上游 `getContextUsage()`（0.83.x/0.84.x dist 实读，agent-session.js ~2542）：模型/contextWindow 缺失 → `undefined`；存在最新压缩条目且其后无有效 assistant usage（stopReason 非 aborted/error 且 `calculateContextTokens(usage) > 0`）→ **刻意返回 `{ tokens: null, contextWindow, percent: null }`**（注释原文："context token count is unknown until the next LLM response"——压缩前 usage 反映压缩前大上下文、不可信）；否则 → 估算数值。压缩失败不写 compaction 条目（appendCompaction 仅在成功路径，~1432 行），故 **null ⟺ 最近压缩成功且无后续有效回复**，绝非异常。

本地误判：`queryStats` 的 `typeof usage.percent !== "number"` 把合法「未知」与真失败（RPC 超时/断连、undefined）混为一谈 → 误导性「无法查询成员上下文用量」fail-open 通知。功能零损失（fail-open 下消息照常派发；压缩后上下文必然低），伤害 100% 在感知层。

### 24.2 修复（语义三分，仅感知层）

```
usage.percent === null        → { ok: true, stats: { percent: 0, tokens: 0 } }  // 合法未知 → 已知低，静默跳过
!usage || typeof percent !== number → { ok: false, error: "成员未返回上下文用量数据" }  // 真异常，保留通知
正常                            → { ok: true, stats: { percent, tokens: usage.tokens ?? 0 } }
```

- percent:0 是语义化猜测而非事实——防御性注释写明上游契约、版本、字段粒度边界（当前 percent/tokens 同时 null；混合形态需字段级判别，勿锁死假设）。
- `shouldCompact` 与调用点零改动（0 < 任何阈值 → false）；批屏障共享 runtime 自动受益（预检 ok:true → needs=false → 消息不带 skipAutoCompact → 内联再查一次 → 仍静默；双查询为两次本地管道 RPC，无害保留）。
- 通知文案诚实化：stats 失败分支改为「（原因：<RPC 原因或"成员未返回上下文用量数据">）」。
- 恢复窗口 = 压缩完成到首个有效 assistant 回复之间，窗口内每笔查询命中 null；主来源 = pi 自动压缩（agent_end 后 _checkCompaction）/ resume（--continue 最新条目为压缩边界）/ abort / 无 usage 提供商。

### 24.3 测试矩阵（7 条，TDD）

| # | 场景 | 断言 |
|---|------|------|
| 1 | `{tokens:null, contextWindow:200000, percent:null}` | `{ok:true, stats:{percent:0, tokens:0}}` + shouldCompact false |
| 2 | `contextUsage: undefined`（无模型/无 contextWindow） | 仍 `{ok:false}`（真异常保留） |
| 3 | percent 其他非 number 形态（undefined/字符串） | 仍 `{ok:false}`（锁定不放宽） |
| 4 | 端到端：压缩后窗口下一笔任务 | 零通知 + 正常派发 + 仅一次 stats 查询 + 无 compact RPC |
| 5 | 窗口闭合回归：成员处理任务后 percent 正常 92% | 超阈值仍触发压缩（compact RPC 恰 1 次） |
| 6 | resume 场景：--continue 恢复（压缩边界）首笔任务 | 零通知 + 正常派发 + 零 compact RPC |
| 7 | 既有「percent 非 number → 失败」用例 | 保持绿色（锁定） |

全量测试通过（本阶段新增 6 用例 + 1 更新）；压缩决策行为与修复前完全一致（fail-open 语义、批屏障路径、跳过语义均不变）。

### 未采纳（记录，属 Phase 2 或永久否决）

- 冷却标记跳过查询 / 重试 / tokens 历史累计兜底 / 批屏障双查询优化——见方案「未采纳说明」。
- 显示层 percent null 显示"?"（widget/inspector `Math.round(null)===0`）与 ADR-0007（上游 reason 字段为主、估算值为备选）属 **Phase 2**，本阶段未实施。

## 25. 显示层 percent null 判空 + ADR-0007（问题二 Phase 2）

### 25.1 显示层同根症状（gamma 发现）

`Math.round(null) === 0`：widget 与 inspector footer 对 `contextUsage.percent === null`（压缩后合法「未知」，§24）未判空 → 状态栏/浮窗持久显示误导性 "0%"。修复（两处渲染点 + 两处类型定义）：

```ts
// team-status-widget.ts ~204（widget 成员行）
extraRaw += info.percent === null ? " ?" : ` ${Math.round(info.percent)}%`;
// inspector footer（percent 判空；相关显示状态在 ui/member-inspector-state.ts 与 ui/body-builder.ts 门面）
seg += t.contextInfo.percent === null ? " ?" : ` ${Math.round(t.contextInfo.percent)}%`;
```

- `MemberContextInfo.percent` 类型 `number` → `number | null`（两处定义同步；tokens 同放宽——上游同时 null）。
- 测试：widget 集成用例（get_session_stats 返回 percent:null → 行含 "?" 且不含 "0%"）；inspector-state 纯函数用例（footer 行 "💭 分析员 ?" 且不含 "0%"）；既有数值渲染用例（42% / 45%→47% 轮询）保持绿色锁定。

### 25.2 ADR-0007（上游提案，非阻塞）

`docs/adr/0007-pi-upstream-context-usage-reason.md` — 上游 `getContextUsage()` 的 null 形态（压缩后未知，合法）与 undefined 形态（模型/contextWindow 缺失，配置异常）在 RPC 层无类型标注，消费者只能 `typeof percent !== "number"` 一刀切 → 误报或依赖对上游实现细节的推测。提案：

- **主推 reason 字段**：null 分支返回 `{ tokens: null, contextWindow, percent: null, reason: "post-compaction" }`——一行成本、RPC 层零改动、显式语义、全体消费者通用；null 字段保持保守（不提供可能不准确的估算值）。
- **备选估算值**：null 分支改用 `estimateContextTokens(this.messages)`（compaction.js:131，无 usage 时退化逐条 chars/4 估算）——下游零判别，但与上游「only trust usage」保守原则冲突（需论证估算用于阈值决策的误差可接受）。
- 两者非互斥，并列提交上游裁决；本仓库 Phase 1/2 已正确工作，ADR 仅作文档提案。

### 验收对照

显示层 percent null 显示 "?"（无 0% 误导）✓（widget + inspector 两处）；数值仍原样百分比 ✓（既有用例锁定）；ADR-0007 记录完成（含实现位置与成本说明）✓；未引入其他本地功能变更 ✓（严格 Phase 2 范围）；全量测试绿色 ✓。

## 26. Goal Reminder Lifecycle（阶段 1–3 收口）

本节是 Goal reminder 的实现契约。Goal reminder 只约束 TL 自己的 outer `AgentSession` 生命周期，不等待 Member idle，也不改变消息路由、Member 状态机或自动压缩算法。当前高保真夹具固定使用安装的 pi `0.83.0`；`sendUserMessage` 的 API 形态和事件时序以该版本为准，不能把其他版本的实现细节当作本地保证。

### 26.1 核心不变式

- `agent_end` 是低层回合的中间结束点，只记录本 outer run 的最新 candidate，**绝不发送提醒**。
- `agent_settled` 是唯一提醒投递边界。retry、native compaction、queued continuation 等 post-run 工作结束前，任何回调都不能进入提醒 API。settled listener 内仅使用一次 `setTimeout(0)` 隔离 listener 重入，不把 timer 当作生命周期判断或重试机制。
- 只有 session active、Goal 存在且未完成、candidate 身份仍匹配、run 未 abort、settled context 可读且未 abort、`ctx.isIdle() === true` 时才调用普通 `pi.sendUserMessage(prompt)`；不传 `deliverAs: "followUp"`。忙态保留单 candidate，等待下一次合法 settled，而不是向忙碌 TL 排队。
- `finish_goal` 是完成状态的权威来源；完成、reset、teardown、session/Goal rollover 或取消都会使旧 candidate 失效。

### 26.2 RunState 与身份令牌

`goal-tools.ts` 的模块级状态分成 Goal、outer run、candidate 和投递确认四层：

| 层 | 关键字段 | 作用 |
|---|---|---|
| Goal | `activeGoal`, `goalGeneration` | 目标文本、可验证条件、完成状态；替换 Goal 时递增 generation |
| Session | `sessionId`, `sessionEpoch` | 防止旧团队会话的 late event 污染新会话 |
| RunState | `runId`, `signals`, `sawAgentEnd`, `settled`, `aborted`, `candidate`, `sessionActivatedMidRun`/`activatedSessionId`/`activatedSessionEpoch` | 将 retry/compaction/queued continuation 归并到同一个 outer run，并在 reset barrier 解除前拒绝旧 continuation；后三字段记录会话在 run 中途激活（`start_team_session` 工具调用），豁免发起会话的那一轮的身份守卫，active→active 会话切换不置位 |
| Marker association | `suppressReminderCandidate`, `stalePromptPending`, `sawUserPrompt` | 关联已确认 reminder continuation；stale marker 只在首个用户 prompt 上判定 |
| Submission | `pendingSubmission`, `acknowledgedSubmission`, `uncertainSubmissions` | 区分待 ACK、已关联下一 run、void 无 ACK 的不确定投递 |

`resetGoal()`、session 变化和 `finish_goal` 先捕获仍可能在宿主中继续的旧 run/marker，再清除当前 candidate；reset barrier 在旧 run 的 `agent_settled` 到达前关闭新 run 接纳。旧 signal 以 `WeakSet` tombstone 保存，避免无界保留 signal 对象。

### 26.3 从 `agent_end` 到唯一投递出口

```mermaid
sequenceDiagram
    participant Host as pi 0.83.0 AgentSession
    participant Goal as goal-tools
    participant TL as TL run

    TL->>Host: prompt / queued continuation / retry
    Host-->>Goal: agent_start（建立或复用 outer RunState）
    Host-->>Goal: agent_end（只记录 candidate）
    Note over Host,Goal: post-run retry、compaction、queued continuation 仍可能继续
    Host-->>Goal: agent_settled（唯一 delivery boundary）
    Goal->>Goal: setTimeout(0) + identity/abort/idle re-check
    alt valid settled idle run
        Goal->>Host: sendUserMessage(prompt + hidden marker)
        Host-->>Goal: before_agent_start(prompt)（marker ACK，可延迟）
        Host-->>Goal: agent_start / message_start / agent_end / agent_settled
        Goal->>Goal: suppress this confirmed reminder continuation once
    else busy, aborted, stale, completed, or invalid identity
        Goal-->>Goal: retain or discard candidate; no follow-up enqueue
    end
```

`agent_settled` 的上下文再次读取 signal 与 `isIdle`。`isIdle` 返回 false 时 candidate 留在单槽 pending，后续 settled 才重试；如果 callback 期间发生 Goal/session 变化或新的 run，则发送前再次校验，避免 check→send race。post-run completion 与 Member idle 无关，成员继续运行不会阻止 TL reminder 的合法投递。

### 26.4 API-only cooldown 与失败语义

冷却窗口为 10 秒，`lastReminder.at` 只在所有 guard 通过、即将调用 `sendUserMessage` 的同步点写入一次。`before_agent_start` ACK、延迟 ACK、1 秒 no-ACK watchdog 都不刷新 cooldown。这样 cooldown 锚定唯一可观察的 API submission 点，不受 native preflight 或 provider 延迟影响。

`sendReminderSafely` 兼容三类适配器结果：

1. 安装 pi 0.83.0 的 `sendUserMessage` 返回 `void`：启动 1000ms 有界诊断 watchdog；无 ACK 仅转入 `uncertainSubmissions` 并通知用户，**不恢复 candidate、不自动重发**。在 marker 被确认或 Goal/session reset 前，新的 reminder submission 被阻止。
2. 测试/适配器返回 Promise：resolve 视为接受，reject 恢复仍有效 candidate、清除本次 cooldown 并发出失败诊断。
3. 同步抛错：同样恢复 candidate 并诊断；任何失败路径都不使用 `followUp` 规避生命周期边界。

### 26.5 Marker ACK、stale rollover 与消息角色

每个 reminder prompt 追加 HTML 注释 marker `<!-- top-notch-team:goal-reminder:<id> -->`。marker 不显示给用户，但用于关联 fire-and-forget 请求：只有携带完整 prompt 的 `before_agent_start` 能确认 `pendingSubmission` 或 `uncertainSubmissions`；没有 prompt 的 `agent_start` 不是 ACK。

Goal/session rollover 会把仍可能被宿主接受的 pending、uncertain、acknowledged marker 放入精确 `staleRolloverMarkers` Map。Map key 是真实 marker ID，value 只保存 `markerSeen`、来源 `goalGeneration` 与 `sessionEpoch`，最多保留 64 个未解决 marker；达到上限时暂缓新的 reminder submission，`session_shutdown` 清理所有 marker、timer 和 submission。这里的上限是资源保护，不是 marker 过期或自动重试策略。

`before_agent_start` 看到本次 rollover 捕获的完整 marker 后只标记该 marker；`agent_start` 设置 provisional stale association，但不直接 abort。`message_start` 只检查当前 outer run 的**首个 `role === "user"` message**：

- 首个用户 prompt 是该 captured marker → consume 该 marker、抑制 stale run 并 abort 当前 stale prompt；
- 首个用户 prompt 是普通文本 → 清除 provisional association，fresh run 正常完成；
- assistant、toolResult、后续 user message、未被本次 rollover 捕获的历史 marker 或已 consume ID → 不参与 stale 判定，不会 abort fresh run。

这一区分是必要的：AgentCore 会为 assistant response、tool/result 发送 `message_start`，模型或工具可能原样回显 HTML 注释；不能把 response-side 文本当作用户 prompt。marker 协议只负责 ACK、stale 隔离和重复提交防护，不是独立 watchdog，也不提供 outbox 或跨 session 持久提醒。

### 26.6 用户可见契约与工具文案

`set_goal` description、prompt guideline、tool result 及 TL 注入均使用同一语义：

> 系统只会在 TL 的一次运行完全结算（不会再自动重试、自动压缩或处理排队续跑）且 Goal 仍处于激活状态（尚未关闭）时提醒你检查进度；`agent_end` 只是中间结束点，不会触发提醒。完成目标后请调用 `finish_goal` 工具。

英文 description 使用等价表述：`The system reminds you only after the TL run is fully settled (without automatic retry, compaction, or queued continuation) and the goal remains active (not yet closed).` 不得写成“TL 停止时提醒”或把 `agent_end` 描述成发送边界。`finish_goal` 只标记完成并停止当前 Goal reminder；它不会隐式停止 Team Session 或 Member 进程。

### 26.6a 提醒正文决策结构与强制关闭协议

`buildReminderText` 不以“实际工作尚未完成”为前提——系统只陈述 Goal 仍处于激活状态（尚未调用 `finish_goal`），要求 TL 逐条核对完成条件后，**执行下列唯一匹配的分支**：

1. **全部完成条件已满足** → 调用 `finish_goal` 关闭目标、不再派发任务；
2. **不可解决的阻塞** → 调用 `finish_goal` 并向用户说明；
3. **需要用户提供关键信息或做决策才能继续** → 向用户提出一个具体问题并等待回复，不要调用 `finish_goal`；
4. **仅当确有未满足的完成条件且可继续推进** → 才调用 `team_send_and_wait` 派发下一轮。

分支 3 为“目标尚未过时但需要用户输入”提供出口，避免弱模型在不确定时误选继续派发或误关闭。

三种 TL 提示词变体（预定义团队 index.ts、dynamic-mode.ts 的 design/execution 两阶段、agent-initiated-mode.ts）的收尾流程统一注入共享片段 `GOAL_CLOSING_PROTOCOL_PROMPT`（`src/prompts/goal-closing-protocol.ts`，单一事实来源防漂移，调用处直接注入、不重复“若已设定目标”前缀），且**收尾顺序统一为「汇总并验证（不结束回合）→ 立即 finish_goal → 向用户最终汇报」**——finish_goal 必须置于最终汇报之前，封堵弱模型“汇报后直接结束回合、永不关闭 Goal”的路径。`finish_goal` 的 promptSnippet（`Finish the active goal — call when all criteria met or an unresolvable blocker`）与 promptGuidelines（仅条件满足/阻塞时调用、**仅当条件未满足且仍可推进时不得调用**、文字宣称不算关闭）均区分于 `set_goal`。

### 26.7 Verification and release boundary

高保真测试 `src/tools/goal-tools.agent-session.test.ts` 使用真实 `AgentSession`、`ExtensionRunner`、`ExtensionAPI.sendUserMessage` void wrapper 与 `VERSION === "0.83.0"` 断言，仅 provider transport 使用进程内 deterministic fake。覆盖正常 settled、queued continuation、native auto-compaction、post-run retry、延迟 marker ACK、无 ACK/孤立 `agent_start`、abort、Goal replacement 与 session rollover。

单元测试 `src/tools/goal-tools.test.ts` 覆盖 run/session/Goal 代际、reset barrier、busy/idle、finish、cooldown、sync/Promise/void failure、精确 marker quarantine 上限，以及 assistant/toolResult/后续 user 回显旧 marker的角色过滤。

发布前执行：

```bash
npx tsc --noEmit
npm test
npm run check:goal-reminder
printf '' | timeout 10 ./node_modules/.bin/pi --mode json --no-tools -e ./index.ts
```

最后一条命令必须以状态码 0 结束、stderr 为空，并输出一个 `{"type":"session", ...}` JSON 行；CLI 与高保真测试均应使用安装的 pi 0.83.0（不要用系统 PATH 中的其他 pi 版本）。静态检查只扫描 Goal reminder source/docs；Member channel 的 `followUp` 仍是有意保留的独立语义。阶段 3 不引入 outbox、完整 watchdog、Member idle gate、消息路由或新的 ADR。

---

## 27. Per-session Settings（临时设置，决策 #40）

用户需求：`/team setting` 的设置按当前 pi 会话生效，**只有 `/team resume` 恢复本团队会话时恢复**（跨 /new、跨进程）；永不写全局 `settings.yaml`。实现分 5 阶段（数据层 → 消费点接线 → resume 恢复通道 → UI → 守卫+可观测性+文档）。

### 27.1 形态与核心不变量

```
当前 pi 会话                     团队会话锚定
┌─────────────────────┐         ┌──────────────────────────────┐
│ 内存 overlay（权威）  │ ←写入→  │ <sessionDir>/session-settings.yaml │
│ DeepPartial<TeamSettings>│ 活跃期即时 │ （resume 恢复通道，tmp+rename 原子写，fail-open）│
└─────────────────────┘         └──────────────────────────────┘
```

不变量：
1. **内存 overlay 是唯一权威**；快照只是 resume 恢复通道，从不反向污染全局（永不写 settings.yaml）。
2. **快照只在团队会话活跃期间写入**：`setSessionSetting` 在 `activeSessionDir` 置位时即时写盘（写盘钩子在消费点层）。
3. **resume 仅当内存为空时加载**（本会话显式设置优先，S5）；加载成功后 sessionSettingsSessionId 记录当前 pi sessionId（防 reload 误清）、binding 绑定该目录。
4. **clear/clearAll 联动清绑定快照**（防「清了又复活」，S7）；binding 与团队会话生命周期联动（start → binding=dir；stop → binding=null——stop 后清除纯内存、快照冻结为最近活跃期，S6）。
5. **失效机制双通道**：session_start `reconcileSessionSettings(sessionId)`（派生信号、事件丢失免疫）+ session_shutdown `clearSessionSettingsMemory()` 无条件清内存（互补）。两者只清内存、不清快照。reconcile 在会话变化时同时清 binding/activeSessionDir（仅内存）——跨会话残留 binding 会让新会话的无关清除误删旧会话快照（审查 #1 修复）。

### 27.2 合并层与防退化守卫

```ts
// src/settings/session-settings.ts —— 合并层唯一入口（阶段 5 收敛）
export function loadEffectiveSettings(rootDir: string): TeamSettings {
  return resolveEffectiveSettings(loadSettings(rootDir), sessionSettings);
}
```

- 深字段级 merge：顶层字段 + autoCompact/messageCoalescing 内部字段逐一覆盖；overlay 中 undefined = 不覆盖；全部 structuredClone（输入永不改动、输出无共享引用）。
- index.ts `getEffectiveSettings()` = `loadEffectiveSettings(getRootDir())` 的薄封装，6 个消费点（getAutoCompact×2 / getCoalescing / getSettings / buildMemberConfig×2）全部经它。
- member-lifecycle `options.settings` 缺省回退也走 `loadEffectiveSettings`（合并感知）——杜绝「忘记传 settings 静默回退全局」的 R4 漏洞。
- **静态扫描守卫**（`src/static-scan.test.ts`）：扫描全仓生产 .ts（排除 *.test.ts / test 目录）中的 `\bloadSettings\(`，白名单仅 { settings.ts（定义层）、session-settings.ts（merge+快照，方案白名单）、setting-handler.ts（设置编辑器）}；人为新增绕过消费点 → 测试红。`loadEffectiveSettings(` 子串安全不误报。

### 27.3 resume 恢复通道（用户要求核心）

```
/team resume（startResumedMember 之前）
  → loadSessionSettingsSnapshot(<sessionDir>, currentPiSessionId)
      ├─ 内存非空 → 跳过（S5，不置 isSnapshotRestored）
      ├─ 文件缺失/解析失败/无有效字段 → fail-open（忽略不报错）
      └─ 成功 → overlay = 字段级校验后的快照内容 + snapshotRestored=true + binding=dir
  → startResumedMember → buildMemberConfig(settings: getEffectiveSettings()) → spawn 反映恢复值
```

场景表 S1-S8（与 AGENTS.md 决策 #40 一致）：S1 同进程 stop→resume 内存保留；S2 /new→resume 从快照恢复；S3 跨进程 resume 从快照恢复（S2/S3 为用户要求核心）；S4 非 resume 新团队不加载；S5 内存非空不加载；S6 快照 = 最近活跃期状态（stop 后变更纯内存）；S7 clear 后 resume 不复活（内存+快照双清）；S8 各团队快照独立（按 sessionDir）。

生命周期表（九场景）：/new、/fork、/resume、/team stop、/team resume、/team start、/team delete、进程退出、扩展 reload——见 AGENTS.md 决策 #40（内存与快照两列的完整行为）。

### 27.4 UI（/team setting 作用域层）

- 顶层菜单：① 设置作用域（●仅当前会话（临时）/ 全局，一次 select 往返切换并重显菜单，默认临时；sessionId 不可用 → 禁用入口 fail-open 强制全局）；②-⑥ 五项设置恒显示 merge 后生效值 + [临时] 徽标（overlay 有该键时）；模型项在团队 YAML 指定 model 时附注「此设置不生效」；⑦ 清除全部临时设置（仅 overlay 非空时显示）= 内存 + 绑定快照双清（S7）。
- 子菜单路由：临时作用域 → 工作对象 = effective，persist 经 `diffOverlayPatch` **字段级 pin**（审查 #1 修复）——标量键 working ≠ global 才 pin（undefined → 解除）；对象键逐子字段比较，仅不同且非 undefined 的字段入 patch（undefined = 跟随全局，兄弟 pin 不受影响），patch 空 → clearSessionSetting（不留幻影 pin）。未触及字段不烘焙（全局后续变更可传播）。全局作用域 → 直改磁盘对象 saveSettings。configure* 函数体零改动，仅 save 目标参数化。
- 通知：活跃期「（仅当前 pi 会话生效；/team resume 本团队会话时将恢复）」；会话外「（仅当前 pi 会话生效，重启后失效）」；全局无后缀。
- 顶层循环每轮重读 overlay（审查 #2）——badge/⑦ 可见性不读过期快照。

### 27.5 优先级链与热切换

优先级链（不变）：成员 YAML `model` > 团队 YAML `defaults.model` > 临时/全局 `memberModel` > follow（TL 当前模型）> 不指定。

热切换：memberModel/memberThinkingLevel 在 spawn 时解析（**仅影响之后启动的成员**；memberThinkingLevel follow 模式另取 TL 思考强度快照——`index.ts` `tlThinkingLevel`，见 §5 成员思考强度）；autoCompact/messageCoalescing/waitTimeoutMinutes 每派发/屏障时解析（**即时生效**）。

### 27.6 可观测性（阶段 5）

- start_member 结果附注「（设置来源：临时）」/「（设置来源：恢复自团队会话）」（仅当 overlay 含 spawn 相关键 memberModel/memberThinkingLevel；autoCompact 等无关键不附注）。
- `isSnapshotRestored()` 由 loadSessionSettingsSnapshot 成功应用时置位；随 clearAllSessionSettings / clearSessionSettingsMemory / reconcile（会话变化清 overlay）/ resetSessionSettingsState 复位；普通 set/clear 不复位（恢复值仍与后续编辑共存，来源标注保持准确）。

### 27.7 验证与发布边界

- 阶段 1-5 全量 1410 通过（含 4 轮审查回归）；`npx tsc --noEmit` 干净。
- 守卫验收：静态扫描正例（全仓零违规）+ 负例（人为新增消费点 → 红）+ 子串安全 + 测试文件豁免。
- 快照文件格式：YAML（JSON 亦为合法 YAML）；stringify 跳过 undefined 字段；load 端字段级 sanitize（非法字段丢弃，全非法 → 视为无有效内容 fail-open）。
- 阶段 6（可选，未实现）：实时跟随（model_select 跟踪扩展）+ 临时提升为全局（overlay → settings.yaml 后清内存+清快照）。

## 28. 成员互发消息开关（决策 #41，P1-P4）

**需求**：设置中控制是否允许 member 之间互发消息；不允许时 member 只能回复 TL（成员侧系统提示词同步两态）。最终方案四层四阶段：设置数据层（P1）→ TL 路由强制层（P2）→ 成员体验层（P3）→ UI/文档（P4）。

### 28.1 设置源与 resolver（P1）

- `TeamSettings.allowPeerMessaging?: boolean`，`DEFAULT_SETTINGS` 显式入列 `true`（默认允许 = 现状全互连拓扑；工程默认 deny 属静默全景破坏性变更，deny 的动机——防回音室/可观测/信息隔离——以文档呈现、用户确认门裁决）。
- `loadSettings` 严格 boolean 解析（非法值丢弃回退默认）；近似意图非法值（引号包裹字符串 `"false"` 等）console.warn 一次/文件路径——防禁用意图被静默吞掉（warn 只补信号不改行为；loadSettings 每 dispatch 高频调用，模块级 Set 去重防刷屏）。
- `src/settings/resolve-peer-messaging.ts`：`resolvePeerMessaging(settings)` = `=== false → "tl-only"`，否则 `"allowed"`；内部 try/catch fail-open（异常 → allowed：禁令缺失时保持现状可用性，与压缩/合并机制同姿态）。`describePeerMessagingSetting`：「允许」/「仅限回复 TL」。导出 `PeerMessagingMode` 类型为 P2/P3 共享词汇。
- `session-settings.sanitizeSnapshotData()` 登记该键 boolean 校验——**未登记则 `/team resume` 静默丢失**（决策 #40 S3 场景破坏）；临时/全局双作用域经 `loadEffectiveSettings` 标量深合并自动贯通（`diffOverlayPatch` 标量分支泛型，零改动）。

### 28.2 TL 路由强制层（P2，禁令实际生效点）

- 拦截分支见 §8（单点、fail-closed、覆盖工具+标签双进队路径）；`isPeerMessagingAllowed` 为 per-route resolver（getCoalescing 同构，per-route 实时查询 → 设置切换即时生效；缺省 = 恒允许 fail-open；resolver 自身异常 fail-open 在 P1 层闭合）。
- `from="tl"` 豁免为最高优先级红线（TL 派发 / TL 广播同走 all/memberSet 分支，禁用态必须照常通过）；`to === "tl"` 分支先行 return（禁用态成员→TL、corr 回复链不受影响，resolver 恒不被调用）。
- unknown 目标语义解耦：拦截条件第二括号保证只作用于有效互发目标，未知 to 仍走 `onUnknownTarget`，两分支文案不混写。
- **coalescer 零入队**：拦截点位于 coalescer 入桶与压缩 pending 的上游（`sendToMember` 是唯一入桶点，route 在其之前 return）；corrId 仅存在于 `to==="tl"` 路径（先行 return，不受拦截影响）。
- `onPeerBlocked`（message-channel.ts 接线）：① TL 即时 team-route ⚠ 通知（onUnknownTarget 同构；MVP 恒发，刷屏为已知噪音，输入端由回执上限收口）；② sender 改道回执——新提取的 `dispatchPromptTextToMember`（dispatchPromptToMember 的文本变体，working 标记 + followUp 保序 + 失败 notify 语义 1:1 复用；不传 coalescer，失败通知不误带合并注记），文案锚定 `[系统通知（消息通道）] 你发送给 <to> 的消息未送达——该团队已禁用成员互发（只能回复 TL）。后续请直接回复 TL 说明协作需求。`回执不进 messageQueue、不计 corrId；**per-from 上限 3 次**（Map 计数 + 整体剪枝，达上限后仅 TL 通知），防循环重试刷屏；crashed/stopped 成员回执静默放弃（TL 通知已有）。
- **D6 防绕过加固（防御纵深）**：`event-handler.ts` tool 路径 `teamMsg.from` 三处（dedup/corr/入队）交叉校验统一以真实 `memberName` 为准——member.ts `const from = role` 硬绑定使当前 LLM 无法谎报（冒名绕过链不可达），加固封堵未来演化路径；标签备份路径本就用真实 memberName。

### 28.3 成员体验层（P3，spawn 快照）

- 生效时点契约：TL 侧 per-route 动态查询（**切换即时生效**）；成员侧 spawn 快照（`TEAM_PEER_MESSAGING` env，memberModel/memberThinkingLevel 管线同构，**仅影响之后启动的成员**；崩溃 auto-restart 复用已存 config 自然保留）。窗口期行为：新成员「看不见也发不出」、旧成员「看得见但发被拦并以回执改道」，由 TL 通知兜底。
- `member.ts`（缺省 "allowed"，非法 env 值 fail-open）：tl-only 态 `validTargets = ["tl"]`（`to:"all"` 同禁——all 分支只广播成员不含 TL，放行 all 即放行 n-1 条互发通道）；工具 description `Send a message to the Team Lead. Member-to-member messaging is disabled.`；`to` 参数 description 只写 `"tl"`（schema 即提示词面 / 渐进披露：不展示的目标几乎不被调用）；非法目标拒绝返回可行动指引；系统提示词删「团队其他成员：…」名单行（防凭空构造成员名）、交流行换「只能与 Team Lead 交流（成员间互发已禁用；与其他成员协作须经 TL 中转）」、删「发现问题可以先通过消息通道与相关成员讨论」行；**强制规则（每次任务完成后必须且只能回复 TL）两态不变**。
- 两态文案单一事实来源 `src/prompts/member-collab-rules.ts`（D4，tl-first-action.ts 先例）：`buildMemberCollabRules`（规则行两态）+ 工具描述/to 描述/拒绝文案三个纯函数；初始交付允许态输出与旧内联模板**逐字节一致**（member.test.ts golden 等值双测锁定）；§30 显式更新 golden 纳入共用任务边界及报告路径约束，互发规则不变。
- `start_member` 结果附注（沿 thinking 附注先例）：tl-only 态附「；成员间互发：禁用（只能回复 TL）」；allowed 态不附注（避免噪音）；`tempSourceAnnotation` 键集纳入 allowPeerMessaging（overlay 含该键时显示「（设置来源：临时/恢复自团队会话）」）。
- P2 评审遗留采纳：`peerMessaging` 类型收窄为 `PeerMessagingMode`（MemberProcessConfig 字段与附注函数参数）；prompt 模块注释与测试注释西里尔/意地绪语词修正为中文；collab-rules 测试第二用例死变量与恒真三元清理。

### 28.4 UI（P4）

- `/team setting` 顶层新增「成员互发消息（当前：允许/仅限回复 TL [临时]）」；子菜单标量两段式（允许 / 仅限回复 TL，● 标记当前值；DEFAULT 显式 true，「当前值」恒有值，无 R8 三段式问题）。标量 diff-pin 走现成泛型分支。通知含生效时点（TL 侧即时 / 成员侧仅影响之后启动的成员）与场景后缀（决策 #40 模式）。
- **coalescer no-op 联动注记（beta F7）**：消息合并子菜单标题在互发禁用态附「合并输入源近乎枯竭，机制自动退化为 no-op」，防「设置了却无效果」困惑。

### 28.5 边界声明（R5/R7）与语义澄清（alpha C5）

- **R5 完备性边界**：本方案管的是**消息通道拓扑**，不封文件通道信息流——共享上下文文件（全团队可读）、成员 session 日志、git 等仍可传递信息。若团队需要严格信息隔离，须另行限制文件读写面。
- **R7 团队 YAML 冲突提醒**：团队角色描述（systemPrompt）含「与 X 讨论/协作」字样时，禁互发团队的政策会导致成员尝试 → 被拦 + 回执。禁互发的团队作者应相应改写角色描述与 workflow（改为经 TL 中转）。
- **allow 态 `to:"all"` 既有语义澄清**：`route()` 的 all 分支广播给**全部其他成员、不含 TL**（成员的 all 广播到不了 TL；TL 需单独 `to:"tl"`，或由 TL 主动向成员派发）——防后续需求误读。
- members 命名 "tl" 的病态边界：router from/to 的既有歧义（如成员名恰为 "tl" 时 all 分支 skip-self 语义），与本需求无关，仅记录既有事实。
- **演进空间**：拓扑词汇（`"allowed" | "tl-only"` 枚举）可承载 proxy 子模式；团队 YAML defaults 覆盖（与 model 解析链同构）为二期；per-member 能力矩阵出现时标量升级对象零成本。TL 审批制代理转（TL 代转发成员间消息）留档未采纳（TL 上下文成本最大、与「TL 只调度」纪律冲突，如确需可审计通道可为特定团队显式配置开启）。

## 29. Agent 自主会话开关（决策 #42，阶段①-⑤）

**需求**：设置控制 agent 是否可自主启动团队会话（`start_team_session`，ADR-0003）。用户已确认的管辖范围：仅禁用 agent 自主启动；手动入口（`/team start`、`/team dynamic`）不受影响；默认开启 = 现状。最终方案（三分析员并行分析 + 互审 + 汇总裁决）：**双层门控单次交付**——L2 execute 门控（正确性硬闸门）先行、L1 activeTools 可见性门控（禁用语义完备性层）叠加；设置层五件套完整复刻决策 #41 模板，命名 `allowAgentInitiatedSessions`（与 ADR-0003 术语 agent-initiated sessions 逐字对齐）。

### 29.1 设置数据层（阶段①）

- `TeamSettings.allowAgentInitiatedSessions?: boolean`，`DEFAULT_SETTINGS` 显式 `true`（默认允许 = 现状，向后兼容）。字段注释载明：仅影响启动相，不影响运行中会话的收尾与恢复；三态（"confirm" 确认门）演进空间以注释/ADR 留档——真到三态时新增键 + 迁移（waitTimeoutMinutes 先例），本键不焊死语义。
- `loadSettings` 严格 boolean 解析；近似意图非法值（`"false"`/`0`/`null`）丢弃回退默认 + 每文件路径一次性 console.warn（复刻 #41 warn-once 模式，防禁用意图被静默吞掉）。新键无迁移需求。
- `src/settings/resolve-agent-session.ts`：`resolveAgentSessionAllowed(settings)` = `!== false → true`（`=== false` → 禁止；undefined/true/访问异常/null settings → 允许，fail-open）。**不对称论证**（写入 resolver 注释）：误允许可经 /team setting 修正，误禁止静默剥夺 agent 委派能力更难察觉。`describeAgentSessionSetting`：「允许」/「禁止」。resolver 只收 settings 参数，零裸 loadSettings（R4 天然合规）。
- `sanitizeSnapshotData` 登记该键 boolean 校验（紧跟 allowPeerMessaging 登记点）——**未登记则 /team resume 静默丢失**（验收 checklist 第一项）；标量 diff-pin 走 `diffOverlayPatch` 现成泛型分支（零改动）。

### 29.2 L2 execute 门控（阶段②，正确性硬闸门）

- `AgentSessionToolsDeps` 新增 `getSettings?: () => TeamSettings`（D5 裁决：与 TlToolsDeps.getSettings 同构；per-call 动态求值——late-evaluation 纪律，绝不在注册点缓存；缺省/异常 = 允许 fail-open，现有测试与 embedder 零破坏）。
- `execute()` **首步**策略检查（D6 裁决：先于 task 空校验、先于活跃会话校验、先于 bootstrap/setGoalInternal——disabled 对任何参数成立，判定确定性最好；禁用+空 task 场景返回策略错误而非参数错误，避免信息错位）。检查与拒绝同函数体内同步完成，无 TOCTOU 窗口。
- `entryAllowed()` 在 resolver 自身 fail-open 之上再兜 getSettings 闭包本身抛错（防御纵深，测试锁定）。
- 拒绝文案（信息一次给足）：「请勿再次调用」抑制重试 + 建设性出路（告知用户该功能已被禁用 → /team start、/team dynamic 手动启动，或 /team setting 重开；否则直接自行完成任务）。prose 建议不受拦截（A5）——拒绝文案利用此点给出路。details 带 `disabledBySettings: true`。
- **零副作用**（最锋利测试设计）：拒绝时不 bootstrap、不置 Goal、不建 sessions 目录、不动 activeTools、不 notify。
- `stop_team_session` 完全不动（与开关正交——收尾是安全方向；其 active 性由会话 origin 决定）。
- index.ts 接线：`registerStartTeamSessionTool({ pi, teamCtx, getSettings: () => getEffectiveSettings() })`（合并层唯一入口，R4 合规；index.test.ts 接线锁消费点计数同步）。

### 29.3 L1 可见性门控（阶段③，禁用语义完备性层）

- **F2 证据（D1 裁决依据）**：pi 0.83.0 dist 实读——`_rebuildSystemPrompt` 仅按 activeTools 收集 promptSnippet/promptGuidelines。execute-only（无 L1）下禁用态系统提示每回合仍注入「Delegate complex multi-part tasks…」邀请函与 5 条委派 guidelines（2026-12-08 起 snippet 为「Delegate multi-part or independent-review tasks…」，guidelines 6 条）——系统提示教 LLM 委派而调用被拒，是禁用语义的完备性缺陷。L1 使 disabled 时工具与 prompt 表面**同步消失，无残渣**。
- `SessionToolVisibilityDeps` 新增 `startTeamSessionVisible?: boolean`（D8 裁决：具体入参非泛型——无第二个 policy-gated 工具时泛型是负资产，YAGNI 一致性；缺省/undefined/true = 可见 fail-open）。index.ts 调用点传 `resolveAgentSessionAllowed(getEffectiveSettings())`（before_agent_start 每回合实时求值，字面 boolean）。
- **D3 统一不变式**：可见性 ⇔ 开关值、与会话状态无关——
  - disabled ⇒ 两个分支（session-active / no-session）结束时该工具均不在 activeTools（发现即移除，与 SESSION_TOOL_NAMES leaked 处理同路；陈旧列表重注入 → 下回合边界再移除）；
  - enabled（true/undefined）⇒ 结束时在 activeTools（E8：disabled→enabled 往返后补回，**无会话分支同样补回**——「禁用→启用往返下一回合边界即恢复」承诺的结构前提；既有 12 例测试按统一契约更新而非破坏覆盖：9 例标题随契约更新 + 3 例仅改断言）。
- **实现约束**：补回/移除只经 setActiveTools，**registerTools 永不为它触发**——该工具是加载时注册的既成事实（F1），注册缺失属加载层缺陷，静默补注册会掩盖问题（未注册场景仅名单进入活跃列表，pi setActiveTools 对未知名 no-op；与 session tools 的 required→registerTools 逻辑隔离）。`changed` 标志正确反映实际变更，正确状态幂等 no-op。
- **E9 已知窗口**（记录，无需代码）：进程启动时已禁用 → 加载期 registerTool 自动激活 → 首个 before_agent_start 之前工具短暂 active。实际暴露面为零（首回合前 LLM 无调用机会、回合边界即纠正），L2 兜底使其结构性无害。写入模块注释与测试注释。
- **已知残差**：禁用期间 LLM 幻觉调用非活跃工具 → pi agent-loop 短路报晦涩 `Tool not found`（决策 #24 记录的行为）——低概率、无害、到达不了 execute；F2 消除诱导源后概率进一步下降。接受。
- 模块注释语义改写：session tools 不变式（Invariant 1）之外新增 Invariant 2——「start_team_session（加载时注册例外）受策略门控可见性约束，disabled ⇒ 不可见（含活跃会话期间）」。

### 29.4 UI（阶段④）

- `/team setting` 顶层新增「Agent 自主团队会话（当前：允许/禁止 [临时]）」插在「成员互发消息」之后（同为标量布尔分组相邻，位置测试锁定）；顶层项显示 merge 后生效值 + 临时徽标（既有 badge 管线自动覆盖）。
- `configureAgentSession`：标量两段式子菜单（● 允许 / ● 禁止标记当前值），经 `persistFor("allowAgentInitiatedSessions")` 作用域分流——临时（overlay 字段级 pin，diff 空 → 解除 pin，无幻影徽标）/全局（settings.yaml）+ 场景附注管线（决策 #40：活跃期「/team resume 将恢复」/ 会话外「重启后失效」）全部复用零新发明。写入值为布尔字面量（审查员留档提示遵守）。
- 语义边界在子菜单标题与通知中明示：仅影响启动相；运行中会话不终止；手动入口不受影响；下一回合边界即生效，无需重启。
- ⑦ 清除全部经 overlay 通用机制覆盖该键（无特判，测试锁定）。
- **promptGuidelines 不补禁用态说明**（阶段③审查建议评估结论）：F2 实证 disabled 时 guidelines 根本不进 LLM 上下文——补写两面皆无价值（enabled 时该文案对现状用户无意义且占输出预算；disabled 时无人读到）；E9 窗口由 L2 兜底。
- **可观测性结论**：无用户侧 UI 变化——方案语义边界表将「禁用态 LLM 幻觉调用非活跃工具」接受为已知残差；用户侧指引由 L2 拒绝文案承载。

### 29.5 语义边界总表（守护测试锁定）

| 面 | 行为 | 锁定方式 |
|----|------|----------|
| `/team start` / `/team dynamic` | 零影响 | 守护测试：禁用态（settings.yaml + L2 deps 双禁用）/team dynamic 正常 bootstrap（origin user、design 阶段）+ add_dynamic_member 实际注册成员 + 对照组 start_team_session 仍被 L2 拒绝且不扰动 user 会话 |
| 运行中的 agent 会话（开关切换） | 会话继续运行直至收尾（E4） | 文档 + L1 测试（agent 会话禁用后 stop_team_session 仍可见） |
| `stop_team_session` | 永不受影响 | 测试锁定（禁用态 stop 照常报无活跃会话错误；其 active 性由 origin 决定） |
| `/team resume` | 不受影响（含 agent-origin 会话） | resume 路径不经 start_team_session 工具（E5） |
| 成员进程 | 结构性无关（TEAM_ROLE 早退） | 零改动（改动面小于决策 #41，无 env、无成员侧两态） |
| prose 建议 | 不受拦截（A5） | 拒绝文案引导 agent 建议用户手动入口 |
| 临时设置跨 resume | 快照恢复该键 | sanitize 登记 + S3 往返测试 |
| 手工编辑 settings.yaml | 下一回合边界生效 | per-call resolver（late-evaluation） |

### 29.6 红线与 bootstrap 第三层演进空间

- **红线**：开关逻辑绝不进入共享 `bootstrapDynamicSession`/`startSession` 无差别拦截——两者同时服务用户路径（origin "user"）与 agent 路径（origin "agent"），无差别门控会误伤手动入口。守护测试锁定（§29.5 第一行）。
- **bootstrap 第三层加固不做**（D4 裁决，2:1）：agent 可达路径已被 L1+L2 闭合；第三层防的「第三个 agent-origin 调用方」（MCP 暴露等）是假想场景（YAGNI）；向共享 bootstrap 塞设置检查的失败模式（origin 守卫写错 → 误伤 /team dynamic）恰是红线要防的事故类别。**概念留档**：gate 跟随 **origin** 而非调用方——若未来出现第三个 agent-origin 调用方，在其调用点套用 `resolveAgentSessionAllowed` 检查（概念自洽：origin==="agent" 分支内检查），并重估守护测试面。
- **未采纳留档**：三态 confirm 模式（用户裁决二元范围；confirm 有阻塞等待语义 + RPC 无 UI 降级路径）——演进空间：真到三态时新增键 + 迁移（waitTimeoutMinutes 先例），boolean 命名不焊死语义；方案 A/E（加载时条件注册/注册点读设置）被 pi 无 unregisterTool API + late-evaluation 纪律双重否决（「关了再开」需重启违反即时生效）；方案 H（纯提示词抑制）被决策 #17 自身教训否决。

### 29.7 测试面（39 新例，TDD 先红后绿）

resolver 矩阵 8（undefined/true/false/getter 异常/null·undefined settings + describe 三态）+ settings 解析矩阵 5（DEFAULT 锁定/往返/非法值丢弃/warn-once per 文件路径/resolver 联动）+ 快照 3（S3 往返/非 boolean 丢弃/仅非法值 load false）+ L2 门控 7（禁用拒绝零副作用/启用回归/未注入放行/闭包抛错放行/D6 顺序×2/stop 正交）+ L1 门控 7（两分支移除/E8 补回×2/registerTools 隔离/未注册场景/幂等三态/user 会话双 forbidden）+ 红线守护 1 + 菜单 8。既有 session-tool-visibility 12 例按统一契约更新（9 例标题随契约更新 + 3 例仅改断言；总数 14→21 与 +7 新例吻合）。

## 30. 任务派发边界协议（决策 #43）

**目的**：减少 Member 自行扩展需求、顺手重构、修复无关问题。采用 TL 派发与 Member 执行两侧的提示词约束，保留 `team_send_and_wait({tasks: [{to, content}], nextSteps})` 接口，不做关键词校验、额外必填字段或文件权限控制。

### 30.1 TL 派发协议

`src/prompts/task-dispatch-protocol.ts` 导出 `TASK_DISPATCH_GUIDELINES` 及其生成的 `TASK_DISPATCH_PROTOCOL_PROMPT`。前者供工具 `promptGuidelines` 展开，每条都注明工具名（pi 将 guidelines 平铺注入）；后者供预定义团队（index.ts）、dynamic 和 agent-initiated 两阶段提示词注入。单一来源防止三模式漂移，也覆盖首个 start_member 成功后同回合继续派发的窗口。

每个任务的 `content` 明确四项，首次、补派、返工同样适用：

| 项目 | 要求 |
|---|---|
| 目标 | 本次具体交付物，不把整个项目愿景当作当前任务 |
| 非目标 | 本次容易误做但明确不做的事项，不堆砌通用禁令 |
| 修改范围 | 允许修改的文件/模块，包含测试及报告产出；分析任务标明只读、不修改 |
| 验收标准 | 可验证的完成条件及回报内容，达标即停止本次任务 |

简单任务用几句短话即可。范围尚不清楚时先派只读侦察，不凭空列文件、不授予无限修改权限。长详情沿用防截断协议：引用成员私有或独立任务文件，四项边界摘要保留在当前消息；不写入全员共享且全量覆盖的 `.shared-context.md`，也不能只放在 TL 自用的 `nextSteps`。

例：

```text
目标：修复设置保存后不生效的问题。
非目标：不重构设置模块、不改 UI、不新增配置项、不修复无关问题。
修改范围：设置读取/保存链路及对应测试；其他模块需先向 TL 申请。
验收标准：新增回归测试且相关测试通过；回报根因、实际修改文件和验证结果。
```

### 30.2 Member 执行与扩围

`buildMemberCollabRules` 的 allowed/tl-only 两态共用 `TASK_BOUNDARY_RULES`：

1. 以当前任务四项边界执行；角色职责、共享上下文或其他成员建议不自动授予扩大任务的权限。影响执行的边界不清先问 TL。
2. 范围外问题只报告、不自行修复。必须扩围才能继续时，向 TL 报告阻塞原因与最小扩展范围，附本次 corr 标签（如有），**结束当前回合等待明确授权**，不边等边改、不虚报完成。结束回合使 all-idle 门控能返回，TL 才能处理申请；无需新消息类型或等待机制。
3. TL 核对用户目标与约束后明确批准或拒绝；批准时重述四项边界，不将必要扩围等同于无限授权。
4. 验收后向 TL 回报结果、实际修改文件、验证结果（未验证项如实说明），结束当前回合，等待新任务；不追加优化、不停止成员进程。

**只读与报告的冲突消解**：原「报告/方案/设计文档必须写入文件」在 Member 与三模式 TL 指引中统一收窄：只在 TL 明确允许的报告路径落盘；只读任务未授权路径则回复摘要，不自行写文件。需要较长报告的只读分析任务，可显式授权唯一报告路径，其余保持只读。

### 30.3 验证与边界

- 新增协议测试覆盖四项语义、补派/返工、短消息、只读报告、范围未知侦察、扩围/停止与长详情规则；dynamic/agent 两阶段都逐字包含共享片段一次。
- index 集成测试锁定预定义团队注入；工具定义测试锁定同源 guidelines 和原参数契约，旧短消息仍可通过校验及既有派发测试。
- Member 单测覆盖 allowed/tl-only 两态边界；集成 golden 显式更新报告约束与新增边界，保留互发、corr 与必须回复 TL 的原语义。
- 无新增设置、环境变量、运行时门控或路由改动；不是沙箱，不保证模型绝不越界。提示词规则的存在由测试保证，实际遵循度仍需真实任务观察。
- 部署后 TL `/reload` 或重启加载；已经运行的 Member 需重启或重新加载其扩展才能取得新规则。不要为更新规则中断在飞任务。

## 31. TL 编排辅助工具放行（决策 #44：ask_user_question / todo）

**目的**：让 TL 在团队会话中可用两件第三方编排辅助工具——`ask_user_question`（`@juicesharp/rpiv-ask-user-question`，结构化问卷）与 `todo`（`@juicesharp/rpiv-todo`，任务清单）。此前白名单只含团队管理工具与只读/文档工具，两者被 `tool_call` 守卫硬阻断。

### 31.1 判定依据

两者均不写项目/工作区文件：`todo` 状态为进程内 per-session 槽位 + 会话分支回放（无 fs 写入）；`ask_user_question` 仅 UI 交互（唯一 fs 接触是 external-editor 功能在系统临时目录 `os.tmpdir()` 建临时文件、用后清理）。因此不属于「亲自做 Member 的工作」，与 `write`/`edit`（受限 .md）和团队管理工具同类，属编排/沟通。

### 31.2 改动点

- **白名单**：`index.ts` 的 `DESIGN_PHASE_WHITELIST` 与 `EXECUTION_PHASE_WHITELIST` 均加入两工具——放行是功能诉求（不被守卫硬阻断）；设计阶段同样放行，因为结构化提问与设计流程跟踪不触碰代码工作。
- **预派发守卫**：`src/session/tl-read-guard.ts` 的 `MANAGEMENT_TOOLS` 加入两工具——不消耗派发前预算、sticky 拦截期间仍可用。TL 先建 4 条 todo 再派发是正确行为，不能被守卫拦下。
- **不做提示词/README 推广（用户裁决）**：第三方工具与本扩展相互独立，发现性由工具自身的 promptSnippet/promptGuidelines 承担（pi 按 activeTools 自动注入）——本扩展的预定义提示词、dynamic 设计/执行两阶段提示词与 README 均不列举这两件工具（负例测试锁定，防无意回写）。
- **不做**：不为两工具做专门配置项；未安装插件时白名单条目为惰性（工具不存在，零行为）；agent 来源会话本就旁路白名单，天然可用。

### 31.3 验证

- `src/index.test.ts`：设计/执行两阶段放行；守卫预算不消耗（多次调用后仍恰好 3 次 read 通过）；sticky 期间两工具仍可用而 read 继续被拦；预定义提示词负例（不列举）。
- `src/session/tl-read-guard.test.ts`：显式豁免用例（sticky 下不拦截、不计数）。
- `src/prompts/dynamic-mode.test.ts`：两阶段提示词负例（不列举）。

## 32. 云同步（Team Definition Cloud Sync）——阶段 1–4 已交付

**目的**：让团队定义（`teams/*.yaml`）多机一致并可云备份。整体机制（见方案定稿）：`teams/` 目录本身作为 git 工作区，与一个手工创建的**私有**远端仓库对应；`/team sync` 一条命令完成双向同步，启动时提醒云端更新，冲突不自动合并。**交付进度（阶段 5 收口）**：阶段 1（基础设施）、阶段 2（`/team sync` 与 status）、阶段 3（启动提醒）、阶段 4（冲突决策与留档）均已交付；阶段 5 补齐文档、`child_process` 静态守卫与端到端冒烟。整体架构与关键决策见 `docs/adr/0008-team-definition-cloud-sync.md`；完整流程、失败语义与测试矩阵见 §33。

### 32.1 模块与契约

- `src/sync/config.ts` —— 机器级配置 `<rootDir>/sync.yaml`（独立于 `settings.yaml` 与临时设置/快照机制）。
  - 形态：`{ enabled: boolean; remoteUrl: string; branch: string }`；`enabled` 严格 `=== true` 才算启用；`branch` 空 = 自动探测。
  - 地址白名单：`https://`、`ssh://`、`git@host:path`（scp 形态）、`file://`、本地绝对路径（含 Windows 盘符，防御性）。拒绝：以 `-` 开头的值（命令选项注入）、一切内嵌密码、https/file 的 userinfo、其它协议、控制字符。
  - 读取（fail-open）：文件缺失/不可读/YAML 解析失败/根非对象 → `null`（视为未配置）；**读取时执行地址校验**，非法值清空该字段并 `console.warn`（其余字段保留）；合法值去首尾空白。
  - 写入：拒绝非法地址（显式报错）；未知键保留（只覆盖本插件管理的三个键）；同目录临时文件 + rename 原子替换，`mode 0600` + 尽力 fsync。
  - `maskRemoteUrl()` 展示脱敏：https/http 遮蔽全部 userinfo，其它 scheme 只遮蔽密码；userinfo 只在 authority（`://` 到首个 `/?#`）内识别，路径中的 `@` 不误判。
- `src/sync/git-runner.ts` —— 统一 git 执行器（生产代码中唯一允许直接 `child_process` 的同步模块）。
  - 环境硬化：`LC_ALL=C`、`GIT_TERMINAL_PROMPT=0`、`GIT_PAGER=cat`、`GIT_EDITOR=true`；清除 `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_OBJECT_DIRECTORY`/`GIT_COMMON_DIR`/`GIT_ALTERNATE_OBJECT_DIRECTORIES`/`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`GIT_CEILING_DIRECTORIES` 与动态注入的 `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`；调用点 `env` 在清除**之后**应用（临时索引）；未显式配置时默认 `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`。
  - 调用语义：统一 `git -C <dir>`；硬超时（默认 30s）→ SIGTERM → SIGKILL → 兜底 settle；单流输出上限（默认 1 MiB）超限即 kill；`splitNullTerminated()` 解析 `-z`；结果为 `{ ok, stdout, stderr, code, timedOut, outputLimitExceeded, spawnError?, command }`——**spawn 同步抛错（如 cwd 是文件）也走结构化结果，不 reject**；`command` 中的 URL userinfo 已脱敏。
  - `classifyGitError()`（纯函数）返回 `{ kind: transient|persistent|manual|unknown, reason, message, fix }`；spawn 错误按码分流（ENOENT→git-missing、ENOTDIR/EISDIR→workdir-missing、EACCES/EPERM→spawn-denied、其余→spawn-failed）；文本判据覆盖 git 缺失、鉴权、SSH 主机指纹、仓库不存在、DNS/连接/TLS、超时、`index.lock`、可疑所有权、游离 HEAD、未完成合并/变基/拣选、非仓库目录、工作目录缺失、远端读取兜底。
- `src/sync/lock.ts` —— 进程级同步锁 `<rootDir>/sync.lock`。
  - 原子创建：先写候选文件（完整 JSON，`0600`）→ `linkSync` 抢占目标（`EEXIST` 即已被持有）→ 删候选；不支持硬链接时降级 `wx` 直写，并由「不可解析文件新鲜度宽限（2s）」兜底。**锁文件一旦出现即内容完整**，不存在被并发读者误判陈旧的空文件窗口。
  - 陈旧判定：锁信息不可读且**新鲜（2s 宽限内）** → 保守视为被持有（不夺取）；不可读且超过宽限 → 按陈旧夺取；stat 失败 → 保守视为新鲜；来自其它主机 → 保守视为不陈旧；本机且 pid 已死 → 陈旧可夺取（rename 抢占 + 复验身份 + 重建）。
  - 陈旧夺取**必须复验身份**：rename 抢占后读取 retire 文件，与「判为陈旧的那个 holder」对比（pid+startedAt+token，兼容旧格式只比 pid+startedAt）；不一致（期间已被他人接手为新锁）→ `linkSync` 把活锁挂回原路径（降级复制兼容）并放弃夺取（返回 held），绝不删除他人活锁；极端情况下原路径已被新锁占据（EEXIST）→ 保留 `.stale-*` 残留（内含被误夺锁内容，供恢复/诊断）不删。
  - 释放：幂等；以 `pid + random token` 校验身份，不误删被他人接手的锁。
  - **残留物（登记阶段 2 恢复清理）**：`*.candidate-*`（kill -9 留下的候选文件，0600）、`.stale-*`（误夺恢复失败的残留）、`sync.yaml.tmp-<other-pid>`（其它进程的临时文件）——均不匹配 `*.yaml`，不影响团队列表，由阶段 2 的「硬杀残留检测与清理」统一处理。
- `src/sync/classify.ts` —— 三方比较真值表（纯函数，零 IO）：输入 `{ path, base, local, remote }` 内容令牌（生产用 git blob id），输出 §7.C 全 13 行分类；冲突选项集按真值表顺序（both-modified/add-add 三选项；delete/modify 与 modify/delete 各自两选项）；首次接入 `base=null` 退化为四类。
- `src/team/store.ts` —— `writeTeam` 改为同目录临时文件（`*.tmp-<pid>`，不匹配 `*.yaml`）+ rename 原子替换 + 尽力 fsync；任一步失败清理临时文件、旧文件内容不变。

### 32.2 边界与结构性排除

- **不写 `settings.yaml`、不进临时设置/`/team resume` 快照**（机器级语义，结构性排除）：`/team setting` 里的「云同步（机器级）」入口恒写 `sync.yaml`，不参与作用域分流。
- 所有调用点同时用 `--` 终止选项解析（双保险）。
- 恢复清理覆盖残留物：`sync-index-<pid>-*`、`*.tmp-<pid>`、`sync.yaml.tmp-<other-pid>`、`*.candidate-*`、`.stale-*`——孤儿判定 = 写入 pid 已死或 mtime 超宽限；**从不删除 `index.lock`**（那份锁只报告、不代删）。
- `index.lock` 语义：仅当 `git rev-parse --absolute-git-dir` 得到的目录里存在 `index.lock` 时，`/team sync` **安全中止**并提示「确认没有其它 git/sync 进程在运行（不要删除正在被使用的锁）；若确认是上次异常退出的残留，可手动删除 `.git/index.lock` 后重试」；`/team sync status` 只报告「仓库：需处理（存在 index.lock）」。

### 32.3 验证

- `src/sync/config.test.ts`：地址校验矩阵（正/反例）、往返、损坏 fail-open、未知键保留、读取时非法值清空、warn-once 复位、写入拒绝非法值、临时写入失败清理、脱敏矩阵（含路径 `@`）、原子写与 `0600`。
- `src/sync/git-runner.test.ts`：环境硬化（含动态 `GIT_CONFIG_*`）、超时 kill、maxBuffer、`-z`、真实 git 集成、cwd 为文件/不存在不 reject、失败分类表与 spawn 码分流、命令串脱敏。
- `src/sync/lock.test.ts`：获取/释放/幂等、陈旧夺取、跨主机保守、空锁新鲜期保守持有与过期夺取、`linkSync` 插桩的原子性回归、**注入式时序回归（读取与 rename 之间锁被接手 → 不抢活锁；EEXIST 极端路径保留残留）**、硬链接降级、旧格式兼容、token 身份。
- `src/sync/classify.test.ts`：13 行全覆盖 + 行号防漏守卫 + 首次接入退化。
- `src/team/store.atomic.test.ts`：注入 fs 失败（rename/写半截/首次创建）原文件不变 + 临时文件清理 + fsync。

## 33. 云同步：完整流程、失败语义与测试矩阵（阶段 2–5 收口）

> 关键决策与理由见 `docs/adr/0008-team-definition-cloud-sync.md`；模块清单与契约见 §32.1。本节是**行为规范**：流程、真值表、失败语义、启动检测、归档与导入规则、测试矩阵、与其它子系统的边界。

### 33.1 三段式流程（`/team sync`）

```
① 先算（只读；可能写 .git，不写工作区/团队文件）
   配置/首次接入引导（写 sync.yaml）
   → 进程锁（sync.lock；陈旧锁按 pid 判定，夺取后复验身份）
   → index.lock 预检（存在 → 安全中止，绝不代删）
   → inspectRepo（teams/ 是否为仓库、origin、HEAD、嵌套仓库警告）
   → ensureRemoteAndBranch（init / remote add|set-url / 分支发现与对齐；换地址需显式确认 + 备份引用）
   → fetchRemote（硬超时；FETCH_HEAD = 云端 tip）
   → buildSyncPlan（三方比较 → 计划 + 快照 + TOCTOU 指纹）
② 再问（零改动）
   计划摘要展示
   → 冲突存在时：编辑模式确认（若正在 /team edit 受影响的团队）→ 逐个冲突决策（TUI 差异视图 / RPC 降级）
     → 最终计划确认（完整变更清单：下载/上传/删除/逐项决策/新团队导入/非团队文件覆盖/归档位置）
   → 无冲突时：仅「删除」与「首次接入的上传」需要确认（其余零额外确认）
③ 最后改（唯一写工作区与引用的阶段）
   verifyPlanFingerprints（FETCH_HEAD / 本地分支 / 指纹路径逐一复验；不一致 → 中止，零改动）
   → 落盘（原子替换 / 删除 / 冲突决策落地 / 归档 / 导入）+ 内存回滚日志
   → 临时索引：read-tree 云端树 → 精确路径 add / update-index --force-remove → write-tree → commit-tree 双父
   → update-ref + push --no-verify（无 upstream 时 -u）→ reset --mixed（索引对齐 HEAD）
   → 结果摘要
```

- **唯一允许的中间态**：`本地已提交未推送`（摘要标注 + 原因/修法）。其余失败路径统一回滚：工作区文件还原、本次新建的留档清除、分支引用与索引不动、报「已回滚，未做任何改动」。
- **快进路径**：最终树与云端树完全相同且本地 tip 是云端提交的祖先（本次只有下载）→ 分支直接指向云端提交，不制造空提交。
- **临时索引**：`GIT_INDEX_FILE=<gitDir>/sync-index-<pid>-<ts>`，用后清理；`GIT_LITERAL_PATHSPECS=1` 保证团队名里的 glob 字符按字面处理。

### 33.2 三方比较真值表（`classify.ts`，纯函数）

`B` = 基准（merge-base 的树；首次接入为空树）、`L` = 本机工作区内容、`R` = 云端内容；内容比较用 git blob id（经属性/换行过滤，避免假冲突）。

| # | 存在性 | 内容关系 | 分类 | 提问 |
|---|---|---|---|---|
| 1 | B/L/R 均存在 | L=R | 无变化 | 否 |
| 2 | L 存在，R/B 存在 | L≠B，R=B | 仅本机改 → 上传 | 否 |
| 3 | R 存在，L/B 存在 | R≠B，L=B | 仅云端改 → 下载 | 否 |
| 4 | L 存在，B 缺失，R 存在 | L=R | 两边新增且相同 | 否 |
| 5 | L 存在，B 缺失，R 存在 | L≠R | add/add 冲突 | 是（三选项） |
| 6 | L/R 存在，B 存在 | L≠B，R≠B，L≠R | 两边都改 | 是（三选项） |
| 7 | L 缺失，R 存在，B 存在 | R≠B | 本机删 + 云端改 | 是（恢复云端 / 保持删除） |
| 8 | L 存在，R 缺失，B 存在 | L≠B | 本机改 + 云端删 | 是（保留本机 / 接受删除） |
| 9 | L 缺失，R 存在，B 存在 | R=B | 仅本机删 → 云端删除 | 否 |
| 10 | L 存在，R 缺失，B 存在 | L=B | 仅云端删 → 本机删除 | 否 |
| 11 | L/R 缺失，B 存在 | — | 两边都删（提交树删除） | 否 |
| 12 | L 存在，R/B 缺失 | — | 仅本机新增 → 上传 | 否 |
| 13 | R 存在，L/B 缺失 | — | 仅云端新增 → 下载 | 否 |

补充：`L` 取**工作区**内容（含未提交修改，故未提交编辑同样被正确分类上传）；非团队文件（`README.md` 等）不逐项决策，按「云端为准」覆盖（覆盖前留档 + 摘要提示）；本地已跟踪但云端没有的非管理路径保留（避免孤儿化）；远端树中的危险路径（绝对路径 / `..` / 反斜杠 / 空段）在**任何落盘之前**过滤并提示。

### 33.3 冲突决策与产物

| 形态 | 选项 | 生效动作 | 被放弃的一侧 → 留档 |
|---|---|---|---|
| 两边都改 / add-add | 保留本地 | 本机文件不动、提交树取本机版本 | 云端版本 |
| | 采用远端 | 写云端内容、提交树取云端版本 | 本机版本 |
| | 两边都留 | 本机版本继续；云端版本导入为新团队 | 云端版本（归档 + 导入副本） |
| 本机删 + 云端改 | 恢复云端 | 写云端内容 | —（本机无内容） |
| | 保持删除 | 提交树移除该路径 | 云端版本 |
| 本机改 + 云端删 | 保留本机 | 本机文件不动、重新上传 | —（云端无内容） |
| | 接受删除 | 删除本机文件、提交树移除 | 本机版本 |

- **归档**：`<rootDir>/sync-conflicts/<路径安全化>-<原路径短哈希>[-序号].<YYYYMMDD-HHmmss>`（阶段 2 的非团队文件留档与阶段 4 的冲突留档共用同一规则）。短哈希保证**同一秒内不同路径绝不撞名**；路径安全化保留中文、只折路径分隔符与 Windows 非法字符（并规避保留设备名 CON/PRN/AUX/NUL/COM1-9/LPT1-9）；同路径同秒重复归档追加序号，绝不覆盖既有留档。归档写失败 → **中止整个同步**并回滚（宁可失败，不丢被放弃的一侧）；回滚时清理本次新建的留档。
- **导入新团队**（两边都留）：名字 = `<slug>-remote-<YYYYMMDD>`，只含字母数字与连字符，且必须避开**本机磁盘 + 基准树 + 远端树**里已有的全部团队名（大小写不敏感归一；同一轮内的多个导入也互不冲突），冲突时追加 `-2`、`-3`…；内容 = 云端版本 YAML 且内部 `name` 同步改写，**必须通过 `validateTeamDefinition`** 才写入 `teams/`（校验失败 → 只留档 + 摘要里明确报告「未导入」）；写入后随本次提交推送。
- **归档目录不参与任何机制**：不在 `teams/` 内，故不出现在 `/team list`、不参与下一轮同步、不会被当成团队；`/team sync status` 的「归档：N 个冲突留档待清理」按同一命名谓词计数。
- **TUI 差异视图**（`src/ui/sync-diff-view.ts`）：一冲突一屏；差异由系统临时目录 + `git diff --no-index --no-color` 生成（exit 1 = 有差异；单侧缺失按空内容；读取失败/生成失败 → 降级为「仅两侧信息」并给出人工命令）。组件按 `render(width)` 重排（保留滚动位置与高亮动作）。
- **RPC 降级**（§4.8）：两侧大小/修改时间 + 人工查看命令（`git --git-dir '<gitDir>' show '<sha>:<file>'`，注意工作区就是 `teams/` 本身，**树路径不带 `teams/` 前缀**；路径加引号可直接粘贴）。**无 UI 模式**（json/print）：明确拒绝写操作 + 人工命令，不发生静默 no-op。

### 33.4 失败语义

| 分类（`classifyGitError`） | 启动检测 | `/team sync` |
|---|---|---|
| 未配置 / 未启用 | 静默 | 引导配置 |
| git 不可用（ENOENT） | 提示一次 + 安装指引 | 报错 + 修法 |
| 认证 / 权限 / 仓库不存在 / SSH 指纹 | 提示一次 + 修法 | 报错 + 修法 |
| 网络暂态（DNS / 连接 / TLS / 超时） | 静默 | 报错 + 建议重试 |
| 并发 / 锁（`index.lock`、锁不可得） | 静默 | 「另一实例正在同步或上次异常退出」+ 处理动作 |
| 需人工（游离 HEAD、未完成合并/变基、可疑所有权、多分支歧义） | 静默（下次命令处理） | 中止 + 诊断 + 安全出路 |
| 未知 | 静默 | 原始 stderr（截尾保护）+ 失败命令 |

**通知文案（定稿）**：云端有更新 → `☁ 云端有 N 个提交尚未同步到本机（运行 /team sync 查看并同步）`；持久缺陷 → `☁ 云同步暂不可用：<原因>。<修法>（运行 /team sync status 查看详情）`。启动通知**不兼报**本机未备份改动（D13；本机未备份只在 `/team sync status` 显示）。

### 33.5 启动检测（`src/sync/detect.ts`）

- 挂载点：`session_start`，位于 `TEAM_ROLE` 早退之后（成员进程结构性零网络）。
- **进程级一次**：模块级 latch；`/new`、`/fork`、`/resume` 不重复；`reason === "reload"` 显式跳过且**不消费** latch（下一次真实启动仍检测）。
- **非阻塞**：处理器同步返回，网络工作在自捕获的游离 promise 中（整体硬超时 20s、网络命令 15s、定时器 unref）。已对照 pi 0.83.0（声明的最低版本）dist 复核：**启动路径**在 `agent-session.js:1761` 用 `await this._extensionRunner.emit(this._sessionStartEvent)`（默认 `reason: "startup"`，事件见同文件 `:151`）；**重载分支**在 `:2070`（`emit({ type: "session_start", reason: "reload" })`）——两类都被上游 **await**，因此处理器内不得 await 网络；同时 0.83.0 的 `ExtensionContext` 已提供 `mode`（`tui|rpc|json|print`）与 `hasUI`。
- **判据**：配置未启用 → 返回；数据目录不存在 → 静默（cwd 缺失的 spawn ENOENT 与「没装 git」同码，先判目录可避免误报）；git 不可用 → 持久提示；无仓库 → 静默（首次接入走命令）；origin 缺失 → 静默；origin 与配置不一致 → 提示一次（绝不自动改写）；`ls-remote --heads` → 分类；空远端 → 静默；`fetch --no-write-fetch-head` → 图关系比较（`rev-list --left-right --count`，**不是**「SHA 不同」）；落后 > 0 才通知。
- **非 TUI**（`mode !== "tui"`）→ 静默降级：不检测、不通知、不抛错（通知无处可去，顺带省掉一次网络访问）。

### 33.6 与其它子系统的边界

- **设置系统**：`sync.yaml` 不经 `loadSettings`（静态守卫保持绿）；`/team setting` 的「云同步（机器级）」入口恒写 `sync.yaml`，不参与临时设置/快照分流。
- **团队会话**：`/team sync` 在团队会话期间可用（`SESSION_ALLOWED`）；同步只动 `teams/*.yaml` 与 `.git`，不触碰会话目录/成员进程。
- **create/edit 模式**：create 落盘时目标 `teams/<name>.yaml` 已存在 → **拒绝创建**并引导 `/team edit <name>`（用 `existsSync` 判定，非法 YAML 也算存在——它可能正是刚同步下来的团队）；`/team edit` 进行中而同步会改动该团队的本机文件时，应用前必须明确确认（拒绝 → 零改动）。edit 路径本身不受守卫影响。
- **成员进程**：成员侧 `TEAM_ROLE` 早退，不注册任何 TL 处理器（零检测、零同步）。
- **`/team sync status` 的「只读」精确口径**：它**不推送、不改团队文件与工作区**；但它会**读取云端并更新 `.git` 内对象/远端跟踪引用**（`fetch --no-write-fetch-head`，**不写 `FETCH_HEAD`**，因而不与进行中的 `/team sync` 互相干扰）。命令帮助、README 与 `/team setting` 菜单文案统一按此口径书写，不使用「完全只读 / 不动分支引用」这类不可核验的表述。

### 33.7 测试矩阵（最终形态）

| 层 | 内容 | 位置 |
|---|---|---|
| 纯函数单测 | 真值表 13 行 + 行号防漏守卫；冲突形态/选项集/生效动作/被放弃侧；导入唯一名与 YAML 改写校验；归档命名（含同秒不撞名、Windows 保留名、路径安全化）；地址校验与脱敏；错误分类；文案与摘要格式；锁身份判定 | `sync/classify.test.ts`、`sync/decide.test.ts`、`sync/apply.test.ts`、`sync/config.test.ts`、`sync/git-runner.test.ts`、`sync/lock.test.ts`、`sync/command.test.ts`、`ui/sync-diff-view.test.ts` |
| 编排测试（假执行器） | 应用序列（提交树构造、父提交选择、删除处理）、TOCTOU 中止、回滚、startup 检测分类与降级、检出命令可执行性 | `sync/detect.test.ts`、`sync/apply.test.ts`、`sync/command.test.ts` |
| 集成测试（真实 git，零网络） | 首次接入三类起点、双向无冲突、删除传播、空远端、分支发现与对齐、推送被拒后重跑、取消零改动、非法 YAML、异形文件名（反斜杠/中文/空格）、危险路径树注入、二进制文件、备份恢复、四种冲突形态 × 各选项、归档与新团队导入（含唯一名与校验失败）、编辑模式确认、create 守卫 | `sync/command.integration.test.ts`、`commands/team.test.ts`、`commands/save-team-definition.test.ts` |
| 测试卫生（零真实网络） | ① `TOP_NOTCH_TEAM_ROOT` 指临时目录（不读真实数据目录）；② **硬护栏**：集成测试把 `GIT_ALLOW_PROTOCOL=file` 钉死——任何 https/ssh 远端尝试会立即失败，所有「云端」均为本地裸仓库路径；③ 启动检测注入假执行器；④ 一次性人工核对（历史记录）：PATH 前置包装 git 记录 `ls-remote/fetch/push` 调用，全量运行无任何外部地址调用 | 同上 + `sync/detect.test.ts` |
| 静态守卫 | `child_process` 白名单（同步模块必须经统一 git 执行器）+ `src/sync/` 目录专项；既有 `loadSettings` 守卫 | `static-scan-child-process.test.ts`、`static-scan.test.ts` |
| 手工冒烟（可复跑） | 真实 pi 加载 + 四类流程（无冲突同步 / 冲突决策 / 断网重跑 / 备份恢复），真实 git + 本地裸仓库 + 临时 `TOP_NOTCH_TEAM_ROOT`，零网络 | `node scripts/run-cloud-sync-smoke.mjs`（`--flow` / `--load` 可单跑）→ 测试本体 `src/sync/smoke.cloud-sync.test.ts`（默认 `describe.skipIf`，仅 `SYNC_SMOKE=1` 运行）；记录 `/tmp/sync-stage5-smoke.log`、`/tmp/sync-stage5-pi-load.log`（含命令与 EXIT 码） |

### 33.8 平台与已知限制

- **平台**：Linux（git 2.53）完成机制验证；Windows/macOS **未实测**，按其行为做防御性设计（行尾交给 git 语义、大小写不敏感名字归一、保留设备名规避、路径安全化）。README 明确标注。
- **备份强度 = 执行 `/team sync` 的频率**：不自动推送、不轮询、不提醒本机未备份改动。
- **非团队文件「云端为准」**：本机改动不上传、会被云端版本覆盖（覆盖前留档 + 提示）。
- **不支持多远端/多分支/多人协作**；远端分支歧义明确报错。
- **`shellQuote` 只按 POSIX 规则转义**（单引号包裹 + `'\''`）：给出的人工命令面向 POSIX shell；Windows 用户请在 Git Bash/WSL 中执行（README 标注）。

### 33.9 进行中反馈（进度模块，`src/sync/progress.ts`）

云同步的网络窗口最坏可达分钟级（**网络类** git 调用（`ls-remote`/`fetch`）硬超时 120s，常量 `NETWORK_GIT_TIMEOUT_MS`；本地 git 调用为 30s，常量 `DEFAULT_GIT_TIMEOUT_MS`；`/team sync status` 的单次网络检查 15s），此前全程无任何进行中输出。本机制是**唯一**的进行中反馈通道：形态为**底部状态栏**（键名 `cloud-sync`），**不新增任何聊天区输出**——`ctx.ui.notify` 的调用序列与文案与改动前逐条一致（测试锁定）。

**阶段词表**（`SyncStage`；`（Ns）`= 当前阶段已用秒数）：

| 阶段 | 文本 | 何时 |
|---|---|---|
| `prepare` | `☁ 云同步：准备中…（Ns）` | 取得进程锁之后的第一个动作（早于任何网络调用） |
| `connect` | `☁ 云同步：连接云端…（Ns）` | 远端与分支准备（`ensureRemoteAndBranch`：init / remote / 分支发现，含 `ls-remote`） |
| `fetch` | `☁ 云同步：获取云端更新…（Ns）` | `fetchRemote` |
| `compare` | `☁ 云同步：比对差异…（Ns）` | `buildSyncPlan`（三方比较与快照）；冲突路径生成差异前再置一次 |
| `apply` | `☁ 云同步：应用并推送…（Ns）` | `applySync`（落盘 + 提交树 + 推送）；v1 为粗粒度，推送子阶段列为后续可选增强 |
| `checking` | `☁ 云同步：正在检查云端状态…（Ns）` | `/team sync status` 的网络检查段（仅该分支） |

**秒数与刷新**：秒数按**时间戳差值**计算（非累加，避免定时器漂移与「把思考时间算进同步耗时」在等待态的问题）；1 秒 `unref` 计时器（不阻止进程退出，无定时器泄漏），`end()` 后计时器停止。

**等待态**（`SyncWaitKind`，**不含秒数**）：`☁ 云同步：⏸ 等待你的确认` / `☁ 云同步：⏸ 等待你的决策（i/n）`。**每个对话框打开前**切换（换地址确认、编辑模式确认、冲突逐个决策、删除与首次上传的计划确认、最终计划确认）；用户作答后**不做隐式恢复**——由下一个阶段挂点显式设置新阶段，故不会出现「已继续但停留在等待态」；`i/n` 计数非法时（不满足 `1 ≤ i ≤ n`，如总数未知）退化为无计数形态 `☁ 云同步：⏸ 等待你的决策`（与 `progress.ts` 的 `validCount` 判定一致）。

**出口闭合**：`/team sync` 的进度在**取得进程锁之后**开启；终态提示前显式 `end()`（幂等），既有 `finally` 再兜底一次 → 覆盖成功 / 无事可做 / 应用失败 / 任一对话框取消 / `index.lock` 中止 / 内部异常。锁被占用、非交互拒绝、配置引导等**在开启之前**返回的出口不设置状态（该键从未出现）。`/team sync status` 只在**实际发起网络检查**的分支开启，并在该分支的 `finally` 清除（成功与失败两条路径一致）；未配置 / 未启用 / 尚未接入等分支不设置状态，也不新增任何 UI 调用。

**唯一通道与回退预案**：反馈只出现在底部状态栏 —— 若终端/客户端不渲染状态栏，本机制等于不可见（这正是「唯一反馈通道」定位的风险面）。**真机可见性验证**列为发布前待确认项：本仓库环境无交互终端，按用户已确认的裁决（§6.3 第 5 项）改用**集成测试替代**（注入假 git 执行器断言调用顺序与状态瞬间值），并在发布说明中标注「状态栏可见性待真机确认」。若真机确认不可见/不可靠 → 回退预案 = 改为在聊天区发阶段行（每次阶段切换一条 info + 终态为警告前先发一条中性收束行）；该形态与已确认形态不同，**必须再次确认后**才实施。旁证：状态栏写入后会请求重绘，且本项目已在「agent 回合结束后」用同一机制显示成员运行提醒。

**非目标与已知限制**：不承诺耗时（文案不含「约 N 秒」）；不提供取消（Esc 不中止同步，Ctrl+C 连按两次退出 pi 为既有行为）；后台启动检测不加进度（无人在场，通知次数另有测试锁定）；不改「计划摘要被结果行就地替换」的既有行为；RPC 客户端是否渲染状态栏事件未验证（取决于客户端）；状态栏拥挤时阶段词可能被截断（词表关键词前置以降低概率）。`/team sync` 与 `/team sync status` 共用同一状态栏键，但二者不会并发（前者持有进程锁，后者只读且短超时）。

## 34. 会话切换提示（进入 / 退出团队会话，决策 #47）

**问题**：在已经聊了若干轮的会话里执行 `/team start` 或 `/team dynamic` 后，TL 常继续按普通编码助手模式自己读代码、自己分析，而不是派发任务。两侧并不对称：退场侧有一次性权威横幅（决策 #24，措辞权威化后经真实端到端验证生效），进场侧既没有「切换事件」也没有任何权威声明——团队提示词每个回合都在注入，但整段话没有一句压过历史惯性。另有两点事实约束：系统提示词正文**不落会话历史**（模型看不到上一回合的团队块），而它**看得到**历史里自己刚才直接分析代码的记录。

**方案（两层）**：

| 层 | 载体 | 回答的问题 | 生命周期 |
|---|---|---|---|
| 常驻状态声明 | 团队提示词块**标题之后、第一动作协议之前**（每次 `before_agent_start` 重建） | 「我现在是什么角色」 | 每个回合都在 |
| 进入通知（消息级） | `before_agent_start` 返回的 `message`（`customType: "team-session-notice"`） | 「切换刚刚发生」 | 最多 2 个回合，团队运转即停 |

### 34.1 常驻状态声明（`src/prompts/session-transition-notice.ts`）

- `buildTeamStateDeclaration(variant, teamName)`：`predefined` 与 `execution` **逐字节一致**（同工具面同派发协议，两份文案只会漂移，测试 `toBe` 锁定）；`design` 独立——设计阶段有硬确认门，派发指令会推模型越过自家门（或得到「还没有启动任何成员」）。注入点：`index.ts` 预定义团队块、`dynamic-mode.ts` 两阶段。`Record<>` 派发使新增变体成为编译错误，`??` 回退保证提示词组装不会因未知值抛错。
- **agent 自主会话不注入**：会话由 agent 自己发起，告知「你刚进入」只是噪音。
- **注入位置刻意不动**（仍在系统提示词末尾、同一通道）：退场侧的实证是「同一通道，改措辞才生效」，把位置也一起改会失去归因能力。

### 34.2 进入通知（有界，最多 2 回合）

- **传递方式**：`before_agent_start` 返回 `message`（`Pick<CustomMessage, "customType" | "content" | "display" | "details">`，pi 0.83.0 与 1.5.0 均支持）。pi 将 custom 消息映射为 **user 角色**，位置在用户消息**之后**（生成前最后一段用户角色内容），并持久化为 `custom_message` 会话条目。**不改写用户原话**（`input` 事件加前缀会永久改写输入，进入 transcript / 复制 / fork），**不用即时 `sendMessage`**（流式期间会 steer 打断当前回答，且消费时无法判断会话是否仍活跃），**不依赖 `event.messageType`**（0.83.0 无该字段）。
- **`display: false`（用户裁决，最终定稿）**：通知**不进聊天记录**（不给用户增加噪音），但注入行为、上限、判定、痕迹计入全部不变。`display` 只控制 TUI 渲染，不影响模型可见性与持久化——切换前逐一实读两版 pi dist 确认，因为痕迹判定依赖持久化，不能假设：
  | 结论 | 0.83.0 | 1.5.0 |
  |---|---|---|
  | (a) 仍进模型上下文（user 角色） | `core/messages.js` 的 `convertToLlm` `case "custom"` → `{role:"user"}`，不读 `display`；`core/agent-session.js` prompt 路径在 `emitBeforeAgentStart` 之后 `messages.push({ role: "custom", … })`，恒入本轮 messages | 同（同样两处符号） |
  | (b) 仍持久化为 `custom_message` | `core/agent-session.js` 的 `message_end` 分支（`if (event.message.role === "custom")`）恒调 `appendCustomMessageEntry(customType, content, display, details)`，`display` 只被存储 | 同（同一调用处） |
  | (c) TUI 不渲染 | `modes/interactive/interactive-mode.js` 的 `addMessageToChat` `case "custom"`：`if (message.display)` 闸门；历史回放经 `sessionEntryToContextMessages` → `createCustomMessage(display)` → 同一闸门 | 同（同一闸门）；回放事件另以 `entry.type === "custom_message" && entry.display` 先行过滤 |

  > 引用按符号锚定（`appendCustomMessageEntry` 调用处 / `addMessageToChat` 的 `if (message.display)`），不按行号——dist 行号随补丁版本漂移。

  端到端证据不止于读码：`src/index-session-entry.agent-session.test.ts`（真实 AgentSession + 真实 `/team start`）在 `display: false` 下同时断言 (a) 出站请求里通知仍是 user 角色且位于用户消息之后、(b) 会话条目里仍有 `custom_message`（`display === false`）、`/team start` 零模型请求。
- **首行锚点**：正文以常量 `SESSION_ENTRY_NOTICE_ANCHOR = 「【系统通知｜团队会话状态】」` 开头。它是**唯一**允许被外部引用的字符串（退场横幅用它指向通知）；内部 `customType` 标识符 `team-session-notice` 不得进入模型可见文本。
- **文案硬要求**：① 声明来源（不是用户输入 / 不要回复本条）；② 声明权威且历史断言**双重限定**（只针对进入本会话之前的记录 + 与本提示冲突的做法）；③ 给出**有序动作链**而不是口号（dispatch：`write_shared_context` → `start_member` → `team_send_and_wait`，保留 1-2 文件例外与「闲聊不强行派发」例外；design：对齐 → 计划书 → 明确确认后才落地）。窗口回合数由 `SESSION_ENTRY_NOTICE_MAX_TURNS` 派生，禁止在正文里硬编码数字。

### 34.3 判定逻辑（`decideEntryNotice`，纯函数）

| 条件（按优先级） | 结果 | 说明 |
|---|---|---|
| `!sessionActive` | `none` | 会话不活跃永不注入；退出横幅要求 `!active`，故两者结构互斥 |
| `remaining <= 0` | `none` | 窗口耗尽 |
| `hasResumeBanner` | `none` | `/team resume` 有更具体的一次性横幅，不叠加 |
| `sharedContextWritten && startedMemberCount > 0` | `stop` | 团队已运转 → 清零提前停止 |
| 其他 | `inject` | 注入并递减 |

**相位在注入时求值**（`isDynamicSession && dynamicPhase === "design"` → design 变体），不是置位时：动态会话可能中途转执行阶段。**动态执行阶段分支实际不可达**（防御性保留）：`start_member` 硬门控要求共享上下文已写入，成功即同时满足「已运转」→ 决策先返回 `stop`；`handle` 只在 teardown 清除，因此单会话内 `startedMemberCount` 单调不减。

### 34.4 六条生命周期动作（武装 1 + 不武装 2 + 清零 3）

| 时机 | 动作 |
|---|---|
| `/team start`、`/team dynamic`（用户来源） | 置为 2（每次进入重新武装） |
| `start_team_session`（`origin === "agent"`） | **不置位** |
| `/team resume` | **不置位**（恢复横幅已覆盖且更具体） |
| `teardownTeamSession`（`/team stop` / `stop_team_session`） | **无条件清零**（防止「刚进入」残留到退出之后） |
| `session_start(reason: "new")` | 清零（全新对话不该收到上一段对话的通知） |
| 陈旧会话清理（`entries.length <= 1` 且会话活跃） | 清零（第二入口兜底） |

**构建失败隔离**：`index.ts` 的判断分支内局部 `try/catch`——构建失败 → 本次不注入、**计数不减**、一次 `console.warn`；团队提示词照常注入（提示词组装没有外层 try/catch，通知失败绝不能连带丢掉整段团队提示词）。

### 34.5 退场与恢复通知：不改写系统提示词

- `/team stop` 与 `stop_team_session` 共享退场通知；`/team resume` 使用更具体的恢复通知，不再叠加进场通知。`before_agent_start` 一次性消费标记，将通知追加在下一轮用户消息之后（`display: false` 的 `custom_message`）。通知持久化，后续请求在原位置带上它，不改写历史，也不额外启动模型回合。
- 退场前仍用 `historyHasTeamTraces` 检查当前对话。进场和恢复通知都算团队痕迹：即使在团队模式中只讨论、没有调用团队工具，退出时也应提示；仅有旧退场通知不算。退场通知只记录当次退出，说明旧工具调用不代表仍在团队模式，并以条件句引用进场通知的实际锚点。若再次进场，以更新的状态为准。
- `stop_team_session` 只在自主会话按需注册。Pi 可能在注册时自动激活工具；不在手动会话注册，可避免首轮系统提示词误含该工具说明、第二轮又删掉。团队与普通模式仍有不同的活跃工具和常驻提示词，本修复只消除切换后同一模式内多余的前缀变化。

### 34.6 默认形态：固定的 `team` 工具入口（决策 #54）

Pi 侧只注册一个固定的 `team({action, args})`；原团队操作在扩展内部登记为虚拟工具，模型侧的 tools 数组恒为同一份。状态、操作说明和参数定义以**追加消息**传递，不再改写系统提示词或工具定义。**默认开启**（`src/tools/team-gateway-mode.ts` 的 `isTeamGatewayEnabled`）；`TOP_NOTCH_TEAM_TEAM_GATEWAY=0|false|off` 退回直连工具名，旧变量 `TOP_NOTCH_TEAM_EXPERIMENTAL_PREFIX_CACHE` 仍兼容（`1` 开、`0` 关，新变量优先）。不改服务端或成员进程。

**为什么默认开启（实测）**：用真实 pi 0.83 `AgentSession` 夹具捕退出站请求，一次完整自主团队会话（`start_team_session` → `add_dynamic_member` → `set_team_name` → `stop_team_session`）在直连形态下**断 6 次前缀**（每次都是 tools 或 systemPrompt 变化，必须重算整段 prefill）：

| 请求 | tools | systemPrompt（字符） | 变化 |
|---|---|---|---|
| 普通模式基线 | 5 | 3906 | — |
| 进入（工具返回后的同一回合） | 17 | 11203 | 工具 +7.3k 字符的 snippet/guidelines |
| 下一回合（自主模式提示词落地） | 17 | 13369 | 系统提示词 +团队块 |
| 注册成员后的下一回合 | 17 | 13353 | 系统提示词改名册 |
| 改名后的下一回合 | 17 | 13357 | 系统提示词改团队名 |
| 退出（工具返回后的同一回合） | 5 | 13357 | 工具面缩回（提示词仍是 override） |
| 下一回合（回普通模式） | 5 | 3906 | 系统提示词还原 |

同一序列在网关形态下 13 个请求的 tools（5 个，含 `team`，3221 字符）与 systemPrompt（3017 字符）**逐字节相同**，messages 严格追加。普通模式的静态开销也更小（直连形态要常驻 `start_team_session` 的长描述：4454 字符）；团队模式省掉 ~9k 字符的工具定义与 ~7k 字符的 snippet。验收：`src/index-session-entry.agent-session.test.ts`「keeps one prefix across an agent-initiated lifecycle」。

- 用户发起的模式变化在下一轮追加 `custom_message`；同一回合内，工具引发的状态变化随工具结果保存（`createTeamGateway` 的 execute 包装：状态哈希变了就把新快照拼到结果 `content` 末尾）。扩展按会话标识和状态内容计算摘要，只在压缩后保留的上下文中查重，不用完整历史。快照被压缩掉时，手动压缩完成即补存一条；自动压缩等当前回合结算再补存，不额外启动模型回合。结算前若 Pi 已重试，`context` 只给当前请求临时补足状态。恢复已压缩的对话时，首轮也按同一规则查漏补存。已有相同快照时不追加，不改写旧消息。

**工具结果的字节预算（重要）**：完整快照动辄几十 KB（实测入口快照 51 679 B：团队提示词 37.7 KB + 操作表 14 KB），而宿主的上下文压缩会把超过阈值的**工具结果**整段换成指针（本机 context-mode `REPLACE_TRIGGER_BYTES = 4096`）——直接塞进去等于什么都看不到。因此 execute 包装先算字节数：`结果文本 + 完整快照 ≤ RESULT_INLINE_BYTE_BUDGET(3600)` → 拼完整快照并记 `experimentalTeamModeHash`；否则只拼**紧凑状态行**（当前模式 + `action(参数名)` 操作表 + 「完整状态与规则：下一回合的状态通知」）并记 `teamModeCompactHash`。两个键分工：`context` 处理器用 `latestTeamModeStateHash`（含紧凑）判断「本请求已知状态」以免临时补快照（那会直接丢前缀缓存）；`before_agent_start` 只用 `latestTeamModeHash`（仅完整快照），所以下一回合仍会把完整快照作为**消息**补上（消息不受工具结果预算限制）。

**可发现性（2026-12-08 补）**：网关把 12 个团队工具收敛成一个入口后，模型要「创建一个独立子会话」时只看得到一个说 `Run a team operation` 的黑盒——`start_team_session` 的说明只活在**消息**里（状态快照），不在工具定义里。实测后果：调用 `second-opinion` 技能要求独立子会话时，一个会话花 8 次工具调用去 grep 源码才找到入口（`locate team.md` → `grep start_team_session`），另外几次直接改用 `pi -p` 子进程、根本不开团。修复放在**工具定义**这一格：`team` 的 `description`/`promptSnippet` 现在点名本网关承载 `start_team_session`（启动团队会话，成员由 `start_member` 逐一拉起——不能写成「一次调用即起进程」）。这段文本模式无关（授权差异仍只走追加的快照），因此不违反前缀不变式；`team-gateway.test.ts` 用「授权全开 vs 全关两种网关的 description/snippet/guidelines 逐字节相同」锁住这一点，**并要求夹具真的注册一个虚拟工具**——否则授权差异不产生不同操作表，等值断言是空断言（复核 P4 实测：把 action 名拼进描述的实现也能通过无夹具版本）。

**归因限度（复核 P1）**：网关转默认（11-30 19:31）与成员回复 600 字符上限（12-02 01:04）落在同一个观测窗口；样本里开团率从 17/19 降到 1/3（n=3），但模型自己的拒绝理由写的是「团队太重」和「600 太短」，不是「找不到入口」。所以这里的因果表述只能是「可发现性是一个可复现的机制」，不能写成「下降的实测根因」；两条原因并存（见决策 #55 与 AGENTS.md #54）。

**静态描述的代价（复核 P7）**：`team` 的描述模式无关，因此禁用自主开团或处于手动团队会话时它仍提到 `start_team_session`；L1 只移除虚拟工具的 prompt 面与 activeTools，不改 `team` 自身描述。模型可能照描述尝试一次并被 L2 拒绝（零副作用）。这是换取前缀不变式的既定取舍。

同时暴露一个**尺寸耦合**：普通模式快照加长后越过 3600 B，`stop_team_session` 的工具结果不再内联完整快照，退场那一回合改由 `before_agent_start` 把「普通模式快照 + 退场横幅」作为**消息**送达。两条路都只追加消息、前缀逐字节不变，且消息不受宿主替换工具结果的影响，属预期降级（`latestTeamModeHash` 用「最新」而非「任意历史出现」是刻意的：A→B→A 时必须再声明一次 A，否则历史里最新的状态仍是 B）。原先的请求级断言「最后一份快照必然是改名后的团队」实际锁的是这个尺寸边界，已改为锁契约：改名状态恰好出现一次、相邻快照 hash 不同、最后请求里「当前是普通模式」出现在改名状态之后。
- 固定入口不是授权。调用先校验当前模式、会话来源、全局/临时自主开团设置和原工具参数，再经过原有 TL 守卫（`tool_call` 把 `team` 解析回原工具名）并调用原实现；不执行模型提供的任意工具名。常规工具不经此入口。
- **限制**：其他扩展在外部只看到 `team`，不能按原工具名单独筛选（`getAllTools` 只对本扩展的 Proxy 暴露虚拟工具）；工具定义、模型、压缩或其他扩展主动改写前缀均可能使缓存失效；模式状态块仍占用 token，尤其是多次进出团队时。
- **测试形态**：整套测试经 `vitest.config.ts` 的 `setupFiles`（`src/test/setup-env.ts`）固定 `TOP_NOTCH_TEAM_TEAM_GATEWAY=0`，继续覆盖受支持的直连路径；网关路径由 `team-gateway-mode.test.ts`（开关解析）、`index.test.ts`「team gateway default」（接线：默认只注册 `team`）与 `index-session-entry.agent-session.test.ts`（请求级：跨模式与自主会话生命周期 0 断裂）覆盖。

### 34.7 静态守卫与测试

- `src/static-scan.test.ts` 新增绝对化历史断言扫描：范围 `index.ts`（退场横幅）+ `src/prompts/*.ts`（全部提示词模块），排除 `*.test.ts`。**判定规则 = 四特征同句**（历史名词 历史/记录；量词 所有/全部/一切/都/均/一律/无一例外；断言谓词 发生在/发生于/属于/视作；进入范围词 进入/切换）——只按「历史 + 量词」共现会把「历史里的所有做法都属于普通模式」「所有历史记录均由 extension 维护」这类合法文案判成违规，而零豁免策略会把误报升级为「必须改对文本」。**零文件级豁免**：退场横幅「成功调用都发生在会话结束之前」缺进入范围词，本就不命中；将来若命中应改写文案而非加例外。**扫描范围取舍**：不扩到 `src/tools/*.ts`（工具描述 / promptGuidelines / 拒绝文案讲的是工具用法与拦截原因，不做历史断言）与 `orchestration-playbook.md`（编排方法论）；这些文本的合法措辞与历史断言高度同形，扩面会把守卫变成噪音源。**切句边界**为 。！？、**；** 与换行（分号两侧是两个独立断言，跨分号组合出的四特征不判违规）；跨行绝对断言可能漏报——宁漏报不误报的刻意取舍。**已知残留误报**：句内**跨逗号**共现仍可能把两条独立断言拼成四特征齐全（如「历史里的记录都属于普通模式，切换后以本提示为准」会命中）。不细分到逗号是有意为之：短句切分更易组合出特征、也更易漏掉真正的长句断言，而零豁免下每次误报都是强制改文案；命中即人工复核该句是否需要双限定。
- `src/prompts/session-transition-notice.test.ts`：三变体内容与互斥、`decideEntryNotice` 判定表、两份通知文案的硬要求与纪律矩阵、窗口数字与常量联动、锚点前缀。
- `src/index.test.ts`「session entry notice」：验收 1–9、11（含 builder 抛错的降级与「失败不消耗计数」）；「session-ended banner」新增痕迹/交叉引用/互斥用例。
- `src/index-session-entry.agent-session.test.ts`：**请求级**断言（真实 pi AgentSession 夹具）——通知在出站请求中位于用户消息之后、系统提示仍含团队块、会话条目持久化为 `custom_message`（`display === false` 仍持久化，这是 (b) 的运行时证据）、`/team start` 本身零模型请求。
- `src/session/teardown.test.ts`：teardown 清零与「空转 stop 不武装」。

### 34.7 已知限制

1. **提醒不等于保证**：若根因是「知道但不想做」，只能降低概率；硬约束仍来自 `write_shared_context` → `start_member` 门控、运行时守卫与派发边界协议（决策 #43）。
2. **纯文本自分析无法拦截**：守卫只对工具调用生效；模型不调工具直接给结论时任何提醒都触达不到（验收口径含人工抽样）。
3. **流式窗口（M1）未覆盖**：`/team start` 在流式输出中执行时，该回合已被 arm 的 prompt 走 steer/followUp，不会重建系统提示词；通知顺延到下一个回合（不丢失）。覆盖需改写用户输入或打断当前回答，属阶段 3（默认不做）。
4. **效果未经真实模型抽样验证**：机制有效性的证据是退场侧的同形先例（措辞权威化后生效），进场侧仍需端到端抽样确认（闲聊/纯问答/「先别动」负例各 3 次）。

## 35. TL 亲自分析限制（可配置 + 可关闭，阶段 1–5 收口，决策 #48）

用户诉求：团队模式下「TL 不许自己埋头干活」有两个运行时限制器——执行阶段的派发前 sticky 拦截（默认每回合 3 次）与动态团队设计阶段的 read 频率提醒（固定每 4 次）——数字写死在源码里，设置里看不到也改不了。本特性把它暴露为 `/team setting` 的一个设置项，并守住两条契约：**提示词说的 = 运行时做的**，**拦截文案指的入口 = 菜单里真的存在**。

### 35.1 形态与语义

- 键：`tlSelfWorkGuard?: { enabled, threshold }`（`<rootDir>/settings.yaml`）；DEFAULT `{ enabled: true, threshold: 3 }` = 改造前行为（**缺省即现状**，不动它时行为逐位不变）。
- **总开关**同时覆盖两个按阶段互斥的限制器：执行阶段派发前拦截 + 设计阶段 read 频率提醒。两者结构上不会同时生效，共用开关不会出现「两套阈值打架」；关闭后不计数、不拦截、不弹通知、不留状态栏。
- **次数只作用于执行阶段**：设计阶段节奏**固定 4 次**（`DESIGN_READ_GUARD_THRESHOLD`，提示词插值同源），不提供第二个数字（避免「两个数字各管一段」）。「把次数调到很大」不等于关闭——仍会计数、仍可能有状态栏警示，想彻底不拦请用开关。
- 生效时点：**下一回合边界**。`agent_start` 读一次生效设置并 `configure()`；当前回合仍按旧值（命令处理器可以在模型响应过程中运行，所以菜单通知与本文都明写这一点）。
- 用户面区间：整数 **≥ 2**（默认 3）。不支持 `0`（与同菜单「等待上限 `0` = 不限」的约定方向相反，也正是这个原因不把 `0` 当关闭开关）与 `1`（会让提示词「允许读取 1-2 个文件」的例外当场失效）。
- **三处校验同一闭区间 `[2, Number.MAX_SAFE_INTEGER]`**：`settings.ts` 解析、`session-settings.ts` 快照 `sanitizeSnapshotData`、菜单输入。上界不是洁癖：`1e30` 这类值实际等价于「永不拦截」，静默接受等于静默放宽约束。
- 非法值处理：`enabled` 仅接受 boolean（其余丢弃 → 保持开启），`threshold` 越界/非整数丢弃 → 回默认 3。两层行为不同，如实说明：**解析层**（`settings.ts` 读盘）按 `(filePath, kind)` **warn-once 去重**——同文件同类问题只打一次 `console.warn`（`loadSettings` 每回合高频调用，不去重会刷屏）；**菜单输入**是**每次 `notify` 提示、不做去重**——用户是交互式改设置，每次非法输入都应立刻看到反馈。两处的警告文案都带下限与「要关闭请用开关」，避免「我明明关了」静默失效。

### 35.2 覆盖范围与必须保留的既有性质

| 限制器 | 何时生效 | 节奏 | 越界行为 | 计数对象 |
|---|---|---|---|---|
| 派发前拦截（sticky） | 团队会话**执行阶段**（预定义团队全程；动态团队在首次 `start_member` 之后） | 每回合 `threshold` 次（默认 3，**可配**） | **粘滞**：之后每次**除 `.md` 读取外的**非管理工具调用都被拦，直到本回合派发 | 除 `.md` 读取外的非管理工具（read/bash/web_search/ctx_execute 等） |
| 设计阶段 read 提醒 | 动态团队**设计阶段** | **固定 4 次**（不随次数设置变） | **软**：拦一次并提醒，再调一次放行 | 仅非 `.md` 的 `read` |

改造必须保留（均有测试锁定）：`.md` 文档读取**永不计数**且判断发生在计数之前（粘滞态仍可读 `DESIGN.md` / `.shared-context.md`，这是既有安全阀）；**派发即解锁**（调用 `team_send_and_wait` 即放行，衡量的是「有没有选择派发」而不是「派发是否成功」）；管理工具（含 `write_shared_context`、`start_member`、write/edit 与编排辅助 `ask_user_question`/`todo`）不计数、不拦截。

### 35.3 运行时接线与失败方向

- `agent_start`：`resetTurn()` → 仅团队会话活跃时 `resolveTlSelfWorkGuard(getEffectiveSettings())` → `configure()`（执行阶段取 `{enabled, threshold}`，设计阶段只取 `enabled`）。非团队会话不读设置，零额外开销。
- 解析**必须在回合开始事件内**且包 try/catch：该事件处理器抛错只记一条扩展错误；工具调用事件的处理器抛错会被包成 `Extension failed, blocking execution`，等于每次工具调用都被阻断。放错位置的代价远大于选错失败方向。
- **异常回默认（开启 + 默认次数）**，**不得**保留上一次成功解析的配置：上一次若是 `enabled: false`，保留等于「异常期间约束保持关闭」，与 resolver 的「异常保持约束」方向相反。回落复用 `resolveTlSelfWorkGuard()` 的无参形态（自带 try/catch），不重复一份默认值知识。
- `configure()` 语义：同状态重复注入**不**重置本回合计数；**由关变开时清计数并清 sticky**（关闭期间不计数，重新开启必须从零预算开始，否则残留 sticky 会在开启后的第一次调用上静默拦截且不弹通知）。两个限制器对称复位。`enabled` 入参 fail-safe（只认字面 `false`），非法 `threshold` 回默认。
- 成本：每个用户回合**至多 3 次**小文件读取——回合开始解析 / 工具可见性门控（`startTeamSessionVisible`）/ 提示词构建（`getSelfWorkGuardForPrompt`，仅预定义与动态两处注入点使用）。刻意**不**在工具调用事件里逐次读盘（高频路径 + 无异常兜底）。

### 35.4 提示词一致性（阶段 3）

- `src/prompts/tl-first-action.ts`：常量 → `buildFirstActionProtocolPrompt({ enabled, threshold })`（**参数必填**）。开启态写真实上限：「……超过 N 次时，**除 .md 文档读取外的**非管理工具会被**持续拦截**」；关闭态整段不输出（也不写「已关闭」这类配置陈述——对模型无价值且引入配置耦合）。三态都保留行为规则（「派发之前禁止 read / bash 代码文件」）、「允许读取 1-2 个文件」例外与「未写入前 `start_member` 会被系统拦截」（与开关无关，永远成立）。
- `src/prompts/dynamic-mode.ts`：`buildDynamicModePrompt(team, phase, sessionId, { selfWorkGuard })`——`selfWorkGuard` **必填**（禁止默认值冒充真实配置；缺字段直接抛错），执行阶段用上述构建函数；设计阶段「每 4 次」句按开关条件化（关闭 → 「读取次数不受提醒限制。」），并把同段落前一句「有频率提醒，见下」一并条件化（否则关闭态仍留一句假话）；节奏数字由常量插值。
- **叶模块纪律（纠正早前表述）**：`src/session/tl-read-guard.ts` 仅有 1 个 import——零依赖常量文件 `src/settings/tl-self-work-guard-constants.ts`（guard 不再传递引入 `fs`/`yaml`）。仓内**不存在**「tl-read-guard 零 import」的静态测试，早期方案里「有静态测试锁定零 import」的描述不准确；真正的锁是「豁免名单不变式」与「会话工具 ⊆ 豁免名单」两组用例。
- agent 自主会话（ADR-0003）旁路两个限制器，其提示词**不含**任何「会拦截」措辞（`agent-initiated-mode.test.ts` 回归锁，防止将来误把第一动作协议注入该来源）。

### 35.5 菜单（阶段 4）

- 顶层：`TL 亲自分析限制（当前：开启 · 每回合 3 次）`；关闭态 `（当前：关闭）`（不输出次数）；临时覆盖带 `[临时]`。位置在「消息合并」之后、「成员互发消息」之前。
- 子菜单（循环式，Esc 返回）：`开关：开启（● 当前，选中切换）` / `每回合允许次数（当前：N 次，最小 2）` / `恢复默认次数（3 次）`。**恢复默认只改次数，保留开关状态**（关闭态不会被顺手开启）。
- 通知四处（开启 / 关闭 / 改次数 / 恢复默认）统一含「**下一回合生效（当前回合仍按旧值）**」；开关项说明「设计阶段 read 提醒同时关闭/恢复」，改次数说明「仅影响执行阶段」，恢复默认说明开关状态保持。作用域沿用既有分流：全局直写 `settings.yaml`；临时经字段级 diff 只 pin 实际改动的子字段（切开关只写 `enabled`，不把 `threshold` 一并固定）。
- 指针统一形态 `/team setting →「TL 亲自分析限制」`（守卫拦截文案、豁免清单、首次拦截通知三处同形）——**顶层项名必须保留该短语前缀**。
- **容量策略**：顶层当前 11 项（有临时设置时 12 项），最长标签约 74 列、含标题整屏约 14 行——常规终端（≥ 80×24）完整可见，故仍用 `ctx.ui.select`。**再新增任何顶层项都必须先迁 `src/ui/scroll-select.ts` 的 `scrollSelect`**（决策 #53 已把这一项当作容量上限用尽）：内置 select 不做滚动，短终端会截断（同 `/team resume` 与模型选择器的先例）。

### 35.6 排障判别表（错误原文 → 来源 → 处置）

下表每行互斥——同一时刻只会出现其中一类原文，取一条即可定位。前 6 行是用户可见的拦截/失败原文（守卫拦截、直写重定向、会话外调用、工具未注册、文件写入失败、会话无团队定义），后 2 行是白名单与环境/实现缺陷类：

| 看到的原文（关键片段） | 来源 | 处置 |
|---|---|---|
| `🚫 仍未派发任务却继续调用工具` / `⚠ 检测到你在尚未派发任何任务` | 派发前限制器 | 正常拦截。若出现在 `write_shared_context` / `start_member` 上 = 回归（进程早于豁免修复启动，或构建不含修复）→ 重启进程 / 更新构建后复测 |
| `共享上下文必须通过 write_shared_context 工具写入` | `.shared-context.md` 直写重定向 | 设计行为：模型用了 `write`/`edit` 而非专用工具；不算故障 |
| `write_shared_context 只能在活跃的团队会话中使用` | 工具自身的活跃检查 | `/team stop` 之后仍尝试写入；已有退场横幅兜底 |
| `Tool write_shared_context not found` | 框架对非活跃工具的短路 | 会话外调用，或工具未在活跃集内；扩展无法改写该文案，属已知限制 |
| `写入共享上下文失败：…` | 文件系统写入失败 | **与守卫无关**。它不会置位「已写入」标记，因此 `start_member` 会被持续拒绝——症状与「不能启动任务」完全一致，最易误判 |
| `无法写入共享上下文：当前会话没有团队定义。` | 工具自身的会话检查 | 会话状态异常；结束并重开会话 |
| `动态团队模式设计阶段不得使用 X` / `团队会话期间不得使用 X` | 工具白名单 | 与计数无关；**白名单不受本设置影响**（`ctx_execute` 等仍被拦） |
| `Extension failed, blocking execution: …` | 扩展处理器抛错 | 属实现缺陷；本特性要求解析包 try/catch，并有「坏配置不阻断工具」用例锁定 |

### 35.7 残余限制

1. **设置读取异常期间显示与运行会短暂不一致**（方案 §4.6 的既定取舍）：异常回默认让运行时按「开启 + 默认次数」工作，而菜单 / `settings.yaml` 仍显示磁盘值（可能是「关闭」）。选择前者的理由——误拦是响亮的（当场弹文案、可立刻修正），误放宽是安静的（TL 悄悄自己干活，不会归因到「设置读取异常」）。
2. 「次数调到极大」事实上接近不拦，但仍计数、仍可能有状态栏警示——想彻底不拦请用开关。
3. 次数上限极高（如 `Number.MAX_SAFE_INTEGER`）与关闭等价，但语义不同：前者仍会计数。
4. agent 自主会话不受这两个限制器约束，设置对其无效果；纯文本自分析任何运行时守卫都触达不到（既有局限）。
5. 未发布风险：`57c60db`（`write_shared_context` 计入豁免）若不进发布分支，从发布渠道安装的用户仍会复现「写共享上下文被拦 → `start_member` 硬门控 → 卡死」，见 §35.8。

### 35.8 发布检查清单

- [ ] `57c60db`（`write_shared_context` 豁免修复）已合并进 `origin/main`（发布分支）——否则第二件事（「想更新共享上下文却被拦」）在发布渠道仍然复现。
- [ ] **阶段 2、3、4 在同一版本内发布**（阶段 5 文档可紧随）。只发阶段 2 → 设置生效但提示词仍写「超过 3 次」；只发阶段 3/4 → 提示词/菜单承诺「可配置」而运行时仍固定 3。
- [ ] 文档三处已更新：`README.md`（设置表 + `/team setting` 关键词）、`DESIGN.md`（§5 / §10 / §12 / 本节）、`AGENTS.md`（决策 #17 补可配置、决策 #48、Source Map、Commands Reference）。
- [ ] 发布说明提示「**升级后重启 pi 进程**」——扩展只在进程启动时载入；`/reload` 能否加载改动后的 TypeScript 尚未验证，不作为升级手段。
- [ ] **可执行门槛全绿**：`npm test`（全量）、`npx tsc --noEmit`、`npm run check:goal-reminder`，以及两个静态扫描（`src/static-scan.test.ts` 的 `loadSettings(` 白名单与绝对化历史断言、`src/static-scan-child-process.test.ts` 的 `child_process` 白名单）——任一项红即不得发版。
- [ ] 真机目视顶层菜单（11 项，有临时设置时 12 项）在目标终端不截断。

### 35.9 测试与守卫

- `src/settings/resolve-tl-self-work-guard.test.ts`：resolver 矩阵（缺省/空对象/关闭/自定义/越界/异常 getter/null settings）+ describe 两态。
- `src/settings/settings.test.ts`：缺省 / 往返 / 非法值矩阵 / warn-once 按 `(filePath, kind)` 去重 / 上界（`MAX_SAFE_INTEGER` 接受、+1 与 `1e30` 回退）。
- `src/settings/session-settings.test.ts`：快照登记往返 + 字段级 merge + 非法字段丢弃。
- `src/session/tl-read-guard.test.ts`：关闭不计数不拦、`configure` 改阈值不重置计数、关→开复位对称、`enabled` fail-safe、`.md` 安全阀、豁免文案与 `MANAGEMENT_TOOLS` 双向一致、豁免不变式（协议依赖工具永不计数）。
- `src/index.test.ts`（守卫可配置块，含临时数据目录隔离）：关闭 6 读零通知零状态栏 / 阈值 5 / 坏 YAML 回默认且不阻断 / 回合边界生效 / 设计阶段两态 / 链式回归（粘滞 → `write_shared_context` → `start_member` → 派发 → read）。
- `src/index-guard-fallback.test.ts`：设置读取抛错 → 回落「开启 + 默认」且不抛；恢复后下一回合按文件配置（回落非粘性）。
- `src/prompts/tl-first-action.test.ts` / `dynamic-mode.test.ts` / `agent-initiated-mode.test.ts`：三态文案矩阵、设计阶段两态、必填参数、旁路来源回归锁。
- `src/commands/handlers/setting-handler.test.ts`「TL 亲自分析限制 (阶段 4)」：顶层三态与位置、子菜单结构与标题、全局/临时作用域、非法输入矩阵、恢复默认保留开关、Esc；**指针契约**用例把导出的 `OPT_SELF_WORK` 与守卫 `EXEMPT_ACTIONS_LINE`、`index.ts` 首次拦截通知逐字对齐（任一处改字即红）。
- 静态守卫：`src/static-scan.test.ts` 的 `loadSettings(` 白名单（resolver 不得裸调用）与绝对化历史断言扫描（`index.ts` + `src/prompts/*.ts`）保持绿。

## 36. 动态 / 自主团队命名（决策 #50，阶段 1–6 收口）

**目的**：动态团队（`/team dynamic`）与 agent 自主会话（`start_team_session`）此前一律叫 `_dynamic_<ts>`，状态栏、`/team status`、`/team resume` 与成员提示词里都是时间戳。现在团队可以在开工前拥有一个可读名字。不可逆裁决的论证与备选方案见 `docs/adr/0009-dynamic-team-naming.md`；本节是行为规范。

### 36.1 语义与数据模型

- **一个名字**：`TeamDefinition.name` 是唯一权威。用户可见名 = 清单 `teamName` = 成员进程 `TEAM_NAME` = 目录名；目录为 `sessions/<团队名>/<sessionId>/`。不新增 `displayName`、不新增清单字段，`manifest.version` 不变。
- **未命名** = 名字仍是兜底名 `_dynamic_<ts>`。命名规则要求首字符是字母或数字，用户不可能构造该形态，因此"是否未命名"可靠推导，**不需要状态字段**。
- 归一化只做两件无损的事：Unicode NFC、连续空白折成 `-`；**不做 NFKC**（`①`→`1`、`㎏`→`kg` 属静默改字）。归一化改变了输入时，工具结果回显最终名。

### 36.2 命名规则（`src/team/team-name.ts`）

- 允许：中文、其他语言的字母、十进制数字、`-`、`_`；必须以字母或数字开头并结尾。
- 拒绝：路径分隔符、`.`、控制字符与换行、emoji、非十进制数字符号（如 `①`）、超长、Windows 保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`，大小写不敏感）。
- **上限 20 显示列**（中文按 2 列计），与状态栏标题预算 `min(20, 终端宽度/4)` 对齐；20 列上限由 `TEAM_NAME_MAX_WIDTH` 单一来源插值。
- 拒绝时回显**具体原因 + 规则全文**（`describeTeamNameRules()` 单一来源，错误文案与提示词共用）；控制字符以 `U+XXXX` 形式呈现。
- 与已存在的**预定义团队**同名（大小写不敏感）被拒绝：同名会让同一个可读标识同时指向两个团队。

### 36.3 两条入口

- **agent 自主会话（主入口）**：`start_team_session({task, teamName?})`。名字合法且不撞名 → 会话直接建在该名字下（零搬迁）；非法/撞名/缺省 → 兜底名照常开会，结果文本写明最终名、来源（显式/兜底）与没用上给定名的原因（任务委派优先，绝不因命名失败拒绝开会）。创建时的命名是"在新目录建会话"，不是改名。
- **用户入口 `/team dynamic`**：**不接受名字参数**（用户已确认不需要；`/team dynamic 名字` 与今天一致，多余参数被忽略，不产生命名副作用）。启动通知提示「团队暂未命名，可以告诉 TL 你希望的团队名称」；用户直接告诉 TL，由 TL 在设计阶段调用 `set_team_name`。

### 36.4 改名窗口与事务（`src/session/rename-team.ts`）

**窗口** = 会话活跃 ∧ 动态会话 ∧ `dynamicPhase === "design"` ∧ 无成员进程处于 running（防御纵深）。**冻结点是启动成员**：成员的 `TEAM_NAME`、绝对共享上下文路径、`--session-dir` 与已下发的系统提示词在 spawn 时固化；注册成员（`add_dynamic_member`）只改内存名册，不影响任何进程。阶段在第一个成员**成功启动**时翻为 `execution` 并写入清单（`/team resume` 从清单恢复），而 `applyTeamName` **先判阶段、后判 running**，所以**崩溃或主动停止的成员不会重新打开窗口**（返回 `phase-execution`）；唯一不被阻断的成员相关失败是 `start_member` 启动失败（阶段未翻转、残留 handle 非 running）。执行阶段仍可调用 `set_team_name`（白名单刻意放行），但工具会以"执行阶段/名称已冻结"拒绝并给真实出路（结束会话后重开、在启动成员前命名）。

**步骤对照**：下面 6 段是"步骤组"，对应 `src/session/rename-team.ts` 的 **14 个编号步骤**（Step 1-14；其中 Step 8-10 是一组目录搬迁动作：建父目录 / `rename` / 收拾旧父目录）。不以"15 步"表述（方案原文的第 15 项是本函数返回，实现中不是独立步骤）。

**顺序（不可重排）**：

1. 前置校验（同步、零副作用）：活跃 → 动态 → 设计阶段 → 无 running 成员 → 名字规则 → **幂等**（归一后同名 → 成功且 `moved=false`，无文件系统动作）→ 撞名检查（预定义团队；目标目录已存在则拒绝，绝不覆盖）。撞名列表读取失败返回可读 io 文案，不抛异常。
2. `mkdir sessions/<新名>` → `rename sessions/<旧名>/<sessionId>` → `sessions/<新名>/<sessionId>`（同文件系统一次原子操作；失败则清理空的新父目录并返回 io，状态未变）→ 旧父目录若空则尽力清理。
3. 内存改名（构造新状态对象，保留 `sessionId`/`startedAt`/`origin`/`sharedContextWritten`/成员表）。
4. 清单写入（`syncActiveManifest` 返回 `boolean`；失败 → 目录与内存回滚，回滚再失败 → `partial`，文案说明 `/team resume` 会按目录名自愈）。
5. `onTeamRenamed` 钩子：重绑临时设置目录（`sessions/<新名>/<sessionId>`）+ 刷新状态栏。**目录已搬的所有路径都触发**（含 partial），否则之后写临时设置会在旧名下 `mkdirSync` 出杂散目录，`/team resume` 读不到快照。
6. 共享上下文 stub 条件重写（见 36.5）。

拒绝码：`inactive` / `not-dynamic` / `phase-execution` / `member-running` / `invalid` / `taken` / `io` / `partial`；每条都带可直接行动的下一步。

### 36.5 共享上下文 stub 的判定与重写

判定是**结构化**的，不是把整个文件与旧 stub 做文本比对：以**旧团队名** + stub 结构（首行 `# Shared Context — <旧名>`、`- 名称：<旧名>`、自动创建警示句、四个未改动的「（待 TL 补充）」占位章节）比对；**只有成员名册块允许变化**（bootstrap 时 0 成员生成，之后 `add_dynamic_member` 只改名册），description 行允许 resume 漂移（`/team resume` 会把 description 重建为「（恢复的团队会话）」）。TL 真正写入的内容不会匹配。

重写结果以枚举如实返回：`rewritten`（已用新名重写）/ `not-stub`（不是系统 stub，未改写）/ `missing`（文件不存在）/ `undecidable`（不可读，无法判定）/ `write-failed`（识别为 stub 但写入失败）。工具按结果输出说明，不虚构"TL 已写入"。

### 36.6 显示与提示词

- 状态栏对兜底名显示「未命名团队」（`UNNAMED_TEAM_DISPLAY`），0 成员设计行也显示名字（`👤 未命名团队 │ 设计阶段 · 设计团队中`）；`/team status` 与 `/team resume` 仍显示真实名（便于排查与定位）。
- widget 用 `getTeamName` getter：每次 `refresh()` 只读一次，同一个值同时用于渲染去重键与标题（名字变化恰好触发一次 `setWidget`；名字与成员都不变则不重复渲染）。
- 提示词：设计阶段落地顺序为 `set_team_name`（建议，启动成员前）→ `add_dynamic_member` → `write_shared_context` → `start_member`；playbook 计划书模板含「### 团队名（建议）」，阶段 E 的字段枚举与模板一致（有防漂移断言）。命名是**建议**、不是开工条件，提示词不得出现"不命名会被拦截"这类假话；一次性提醒只在「未命名动态会话的首个 `add_dynamic_member`」出现。

### 36.7 恢复自愈（`/team resume`）

以**目录名**为权威团队名：清单文件实际所在目录 `sessions/<dirName>/<sessionId>/session.json` 的 `<dirName>` 优先于清单里的 `teamName`。不一致时（改名后清单写入丢失、进程被杀、历史手工改动）打一条警告、按目录名恢复（成员路径与临时设置快照路径随之正确），恢复完成后的清单写入会把 `teamName` 修正；按名称匹配时也接受目录名。这让"清单与目录分叉"从"成员上下文全丢 + 临时设置丢失"降级为"一条警告 + 自动修复"。

### 36.8 限制与非目标

- **执行阶段不能改名**（见 36.4）；需要执行期改名时唯一可行路线是 ADR-0009 的方案 B（只改显示名 + 接受成员自述滞后）。
- `/team delete` 仍只以 YAML 团队定义为入口，不清理动态会话目录（既有行为，本方案不改）。
- 不加 `/team dynamic <名字>` 参数；无数据迁移（旧 `_dynamic_*` 会话按未命名处理，恢复路径不变）。
- 提示词建议只是引导，不能保证模型一定命名；未命名会话一切功能正常，只是显示为「未命名团队」。

### 36.9 测试与守卫

- `src/team/team-name.test.ts`：合法/拒绝矩阵、归一化回显（NFC 生效、NFKC 不生效）、20 列边界（ASCII/中文/混合）、Windows 保留名、`isSyntheticTeamName` 不变量。
- `src/session/rename-team.test.ts`：成功三处一致、幂等、7 类拒绝零副作用、失败注入（moveDir 抛错 / 清单失败回滚 / 回滚再失败 partial 且重绑钩子）、先注册成员再命名、resume 描述漂移、stub 结构判定两向、`buildMemberConfig` 路径。
- `src/tools/team-name-tool.test.ts`：成功/幂等/归一化回显、stub 结果文案（rewritten/not-stub/missing/undecidable）、拒绝文案与下一步、注册幂等、冻结点为 `start_member`。
- `src/commands/handlers/resume-handler.test.ts`：注册并激活工具、目录名权威自愈、改名后临时设置经 stop→resume 仍生效且旧目录未重建。
- `src/index.test.ts`：两阶段白名单放行、执行阶段不计入派发预算/sticky 期可用、`session_shutdown` 与 `/new` 清理路径移除工具。
- 提示词：`dynamic-mode.test.ts` / `agent-initiated-mode.test.ts` / `session-transition-notice.test.ts` / `team-dynamic.test.ts`（结构断言 + 负例锁 + 阶段 E 防漂移 + 一次性提醒）。

## 37. 团队会话输入框的流动渐变边框（决策 #51，阶段 1–3 收口）

团队会话期间，输入框的上下两条横线由本扩展着色。它经历三次演进：**按宽度等分 6 段硬切的静态彩条**（长输入出现滚动提示时整条退化成单色）→ **逐列着色的平滑渐变**（仍静止）→ **按时间缓慢流动**。当前形态：**主题色环 + OKLCH 线性插值 + 固定 48 字符一圈、每字符一个颜色**（约 4.8 秒一圈、每秒推进 10 个字符）。本章记录机制、参数、成本、生命周期、关闭方式与边界。

### 37.1 机制

```
TeamModeEditor.render(width)
  ├─ lines = super.render(width)            // pi 自己的编辑器渲染（正文/光标/补全/滚动提示）
  ├─ animator.noteRendered()                // 喂看门狗（在任何早退之前）
  ├─ 非团队态 / 行数 < 2 → 原样返回
  ├─ bash 模式（文本 trimStart 后以 "!" 开头）→ 原样返回（pi 的单色提示）
  └─ try:
       锚点 = 6 个主题语义色 → getFgAnsi → parseAnsiFg（失败 → 中性灰 #888）
       phase = animator.active ? (now / CYCLE_MS) % 1 : 0
       每列 c：颜色 = ansiAtCyclePosition(c / CYCLE_CHARS + phase)   // 每字符一色
       lines[0]       = paintBorderLine(剥色(lines[0]), ctx)      // 上边框恒为第 0 行
       lines[bottom]  = paintBorderLine(剥色(lines[bottom]), ctx) // 从末尾向上找边框行
     catch: 保留基类渲染（不上色）
```

要点：

- **空间周期是字符数，不是终端宽度**。列 `c` 的循环位置 = `(c / CYCLE_CHARS + phase) % 1`，`CYCLE_CHARS = 48`。48 不是照搬 login 的 16：pi 的 shimmer 周期 16（4 个品牌色 × `CHARS_PER_COLOR = 4`）配的是**约 16 字符宽的一行标签**（约 1 圈/行）；同一周期铺到 120 列边框上会重复 7.5 次、色相绕 15 圈/行，观感是彩色噪点。48 列在 120 列线上是 **2.208–2.771 圈/行**（1440 相位扫描包络；相位 0 为 2.41）。每列色相步进中位 **7.10–8.24°**，**各段跨度不等**：锚点间距不均，包络内最小 0.012°、最大 17.900°。因此同一相位下列 0 与列 48 同色、列 24 不同；宽 96 与宽 200 的前两个周期逐字节相同。`+ phase` 让图案随时间向低列号移动（pi 的登录 shimmer 用 `index − offset`，方向相反；本仓库按决策公式取 `+`）。
- **锚点先预处理：sRGB → OKLCH、按色相排序、按感知距离去重**（`prepareAnchors`）。主题 6 个语义色转成 OKLCH 后按色相升序排列，**OKLab ΔE < 0.02（约 1 JND）视为同色并合并，保留彩度更高的那枚**。用 ΔE 而不是只看色相：暗红与亮红同色相但明度差很大（ΔE 远大于阈值），只看色相会把亮红丢掉。接缝（359°/1°）按同一规则处理。
- **退化为单色时回退等色相环**：若去重后锚点少于 `MIN_RING_ANCHORS = 3`（主题把多个 token 设成同色），直接画会是一条几乎单色的边框；此时用锚点的平均 L / 平均 C / 彩度加权平均色相生成 `FALLBACK_RING_SIZE = 6` 枚等间距色相环。空输入同样走这条回退（L/C 取中性灰）。
- **每帧只算 48 个颜色**：颜色按 `CYCLE_CHARS` 周期性重复，`createBorderPainter` 按列号余数缓存每枚颜色，两只边框共用同一个 painter ⇒ 120 列两行从 240 次取色降到 48 次（无损：同相位下第 c 列与第 c−48 列的颜色完全相同）。gamut 越界时只做 **4 步**二分（彩度解到 1/16，远小于 1 个 8 位通道步进）；20 步版本每次都要多付约 20 倍矩阵运算，实测把着色从 26 µs 拉到 150 µs/帧（见 §37.4）。
- **插值在 OKLCH 内线性完成，色相单调不回折**：每个锚点段用线性 `t`（不是 smoothstep——长周期下 smoothstep 会让锚点附近停驻、段中飞过），L/C 线性混合，色相沿排序方向单调推进（最后一段加 360° 继续上行，因此整圈不回折）。结果再转回 sRGB；**越界时只降彩度**（二分到 sRGB 域内，保持 L 与色相），所以浅色主题不会被裁成暗色。线性 OKLCH 同时消除逐通道 sRGB 混合在长色相腿上穿过低彩度的「灰段」。
- **每字符现算颜色，不做色标量化**。旧版把整条线分成 32 个色标（每段 3–4 列同色），代价是宽终端上出现块状；现在逐列取色，256 色终端仍靠量化把颜色压进调色板，相邻同色仍会合并成一段（见下）。
- **只换颜色不动字符**。边框行只含单列字符（`─`、空白、`↑`/`↓`、数字、`more`、`.`/`…`），因此「字符序号 = 列号」。若未来上游把宽字符塞进边框，列号必须改用 `visibleWidth` 累计（代码内有注释标记）。
- **下边框识别**：`^[─\s↑↓mor.e…\d]+$` 且至少含一个 `─`（纯空白的内容 padding 行不算边框）。自动补全候选行由基类渲染在**下边框之后**追加，所以从末尾向上扫、命中即着色并停止——绝不盲改最后一行（历史缺陷：每敲一键吃掉一个补全候选）。
- **同色合并**：逐列取色后把相邻同色字符合并为一段。排序去重后真彩下相邻列不再同色（§37.4 主表 120 列 = 120 段）；256 色下量化会定期把相邻色调压到同一档（全相位实测 120 列 46–55 段、18–21 种颜色、最长同色段 6–7 列），合并是必要的去冗余。行尾补 `\x1b[39m`（只发前景色，不发 `\x1b[0m`，避免清掉同一行其它属性）。
- **取色与发射同源**：锚点来自 `theme.getFgAnsi()`（每次渲染现读，不缓存 → 切主题立即生效），模式来自 `theme.getColorMode()`；渐变段只发射当前模式的序列（真彩 `38;2;`、256 色 `38;5;`），提示文字则用 `accent` 的原始序列（主题若把该 token 设为索引色或终端默认色，它可能是 `38;5;N` 或 `\x1b[39m`），因此不会出现「按真彩取色、按 256 发射」的错配。
- **256 色量化**：逐行复刻 pi-tui `colors.js`（6×6×6 色立方 `[0,95,135,175,215,255]` + 24 级灰阶 `8+10i`，每通道取最近档，加权距离 `0.299/0.587/0.114`，灰度仅用于「通道极差 <10 且灰度严格更近」）。因此同一 RGB 在 pi 的其它组件与边框上会量化成同一个索引。

### 37.2 参数（单一来源）

| 常量 | 值 | 位置 | 说明 |
|---|---|---|---|
| `CYCLE_CHARS` | 48 | `border-gradient.ts` | 空间周期：一圈调色板覆盖的字符数（与终端宽度无关）。48 而非常见的 16：16 是 16 字符标签的尺度，铺到 120–200 列边框上等于 7.5–12 圈重复（~15 色相圈/行）；48 在 120 列上是 2.208–2.771 圈/行（1440 相位包络） |
| `MIN_ANCHOR_DELTA_E` | 0.02 | `border-gradient.ts` | 锚点去重阈值：OKLab ΔE < 0.02（约 1 JND）视为同色并保留彩度更高者；同色相但明度差异大的颜色不会被合并 |
| `MIN_RING_ANCHORS` / `FALLBACK_RING_SIZE` | 3 / 6 | `border-gradient.ts` | 去重后少于 3 枚锚点 ⇒ 用平均 L/C/色相生成 6 枚等间距色相环，避免整条边框退化成单色 |
| `CHARS_PER_SECOND` | 10 | `border-animator.ts` | 图案每秒推进的字符数（取自 pi 1.5.x `provider-brand.js` 的 `const CHARS_PER_SECOND = 10`） |
| `CYCLE_MS` | 4800（派生） | `border-animator.ts` | `CYCLE_CHARS / CHARS_PER_SECOND × 1000` = 48/10 s，**4.8 秒一圈**；100ms 帧下每帧恰好位移 10×0.1 = **1 字符**（pi 自己 50ms 帧、0.5 字符/帧：同速、采样更粗；1 字符/帧是本速度下仍均匀滚动的最粗采样） |
| `FRAME_MS` | 100 | 同上 | 心跳间隔（**10 fps**）：由「每帧恰好 1 字符」反推，而非按帧率预算选；缩短只增字节（终端按行差分，每帧重写两条边框），加长会跳列 |
| `STALE_MS` | 1000 | 同上 | 看门狗阈值：超过该时长没有真实渲染即暂停请求 |
| `BORDER_ANIMATION_ENV` | `TOP_NOTCH_TEAM_BORDER_ANIMATION` | `border-animator.ts` | `0`/`false`/`off` 关闭动效（常量定义与 `borderAnimationEnabled` 读取都在该文件） |

空间周期与速度是两个独立常量：周期定观感尺度，速度定流动快慢。帧间隔由「每帧 1 字符」绑定到速度上（`FRAME_MS = 1000 / CHARS_PER_SECOND`），因此若调速度必须同时重算帧间隔，否则会跳列或重复采样同一字符。

### 37.3 生命周期

| 事件 | 动作 |
|---|---|
| 编辑器构造（`setEditorComponent` 工厂） | `animator.attachTui(tui)`（心跳指向最新实例） |
| `/team start` / `/team dynamic` / `/team resume`（`onSessionStart`） | 重新注册工厂 → 实例化 → `setTeamMode(true)` → `setActive(true)`（除非动效被禁用） |
| `/team stop`、`session_shutdown`（含 `/reload`、`/new`、`/resume`） | `setTeamMode(false)` → `setActive(false)` 清定时器，**然后**才 `setEditorComponent(undefined)` 换回默认编辑器（顺序有接线测试） |
| 对话框/selector 占位（编辑器被移出布局） | 渲染停止 → `>1000ms` 后心跳只跳过请求；关闭对话框后首次渲染立即恢复 |
| 浮窗（`alt+t`、overlay） | 编辑器**仍在每帧渲染** ⇒ 看门狗不触发，动画继续（已知成本，见 37.6） |
| 外部扩展替换编辑器 | 渲染停止 → 看门狗暂停请求；定时器仍在（每帧一次时钟读 + 比较），不再产生整屏重绘 |

**单例的理由**：pi 每次会话新建编辑器实例，且从不销毁旧实例（只清容器数组）。实例自带定时器在「别的扩展替换编辑器」时就无法感知并会持续以 10 fps 驱动整屏重绘。模块级单例 + 看门狗从结构上排除该路径；重复 `setActive(true)`/`dispose()` 均幂等。

### 37.4 成本（本扩展新增的一处持续重绘源）

本扩展此前在空闲期几乎不重绘（成员状态栏 widget 在有变化时才刷新）。动效新增的是**空闲期从约 0 到 10 fps**，因此把预算写清楚（下表为本轮按 10 fps 复测的实测值，不是由旧数字推算）：

**测量方法（可复现，单位是 UTF-8 字节，不是 JS 字符数）**

- **扫描口径**：表中区间是 **1440 相位扫描包络**（`phase = k/1440`，k = 0…1439；相位 0 的定值单列在括号里），每次量两条边框行；宽 120/200；每列取色与 `paintBorderLine` 走同一条生产路径。
- **主题**：仓库 pin 的 `pi-coding-agent` 0.83 **内置 `dark.json`**（真实主题；hex 经 `vars` 解析，6 个 token 色相与明度互不相同 ⇒ 排序去重后仍 6 枚锚点）。另测一个 **`syntaxType = accent` 变体**，模拟 pi 1.5.x 内置 `dark`/`light` 主题的同色相邻锚点：ΔE 去重后 6 → 5，**不存在恒定色段**（这正是去重的作用），字节与段数见下表。
- **计数**：每条边框行用 `Buffer.byteLength(line, "utf8")`。**不能用 `String.length`**：`─`（U+2500）是 3 字节，只按字符数计会低估真彩约 10%、256 色约 21%。
- **节拍**：真实单例心跳 + fake timers；模拟 1 秒（`FRAME_MS=100` ⇒ 10 帧；对照行用 `frameMs: 80` ⇒ 12.5 帧/秒），每帧在 `requestRender` 回调里渲染并累计两条边框行的字节数（终端按行差分 ⇒ 每帧重写两行）。
- 数字随机器的颜色而异：下表是内置 dark 主题的真实取值。

| 项目（内置 dark 主题，48 字符周期，OKLCH，100ms / 10 fps） | 实测 | 备注 |
|---|---|---|
| 120 列真彩 | 4694 字符/帧 → **5168–5198 B/帧 ⇒ 50.5–50.8 KB/s**（相位 0：5174 B ⇒ 50.5） | 120 段（每列一色），48 种颜色，2.208–2.771 色相圈/行（相位 0：2.41） |
| 200 列真彩 | 7824 字符 → **8612–8650 B/帧 ⇒ 84.1–84.5 KB/s**（相位 0：8624 B ⇒ 84.2） | 200 段，4.008–4.338 圈/行（相位 0：4.22） |
| 120 列 256 色 | 1354 字符 → **1718–1928 B/帧 ⇒ 16.8–18.8 KB/s**（相位 0：1834 B ⇒ 17.9） | 46–55 段（量化合并），18–21 种颜色，最长同色段 6–7 列 |
| 200 列 256 色 | 2204 字符 → **2892–3208 B/帧 ⇒ 28.2–31.3 KB/s**（相位 0：3004 B ⇒ 29.3） | 78–92 段，18–21 种颜色 |
| 120 列真彩（`syntaxType = accent` 变体，模拟 1.5.x 内置主题） | **5170–5204 B/帧 ⇒ 50.5–50.8 KB/s**（相位 0：5182 B） | 120 段（去重已消除平段），2.275–2.689 圈/行（相位 0：2.34） |
| 200 列真彩（同上变体） | **8616–8658 B/帧 ⇒ 84.1–84.6 KB/s**（相位 0：8638 B） | 200 段，4.005–4.278 圈/行（相位 0：4.18） |
| 单列色差（OKLab 欧氏 ΔE） | 内置 dark：**0.054–0.090**（相位 0：0.090；其 L 跨 0.53–0.97）；`syntaxType = accent` 变体 **0.050–0.085**（相位 0：0.055）；合成锚点集 **0.048–0.061**（相位 0：0.053） | 分析报告内置 1.5.x 主题口径 0.028（其 ΔE 含彩度加权色相差，且那套主题 L 恒定，不可直接横比）；用例锁定合成集 ≤ 0.06 |
| 着色函数本身（2×120 列，含取色与拼串） | **25.9 µs/帧**（4 步二分 + 余数缓存 + 两行共用 painter） | 上一版逐通道 sRGB 混色 24.9 µs；本轮的 20 步二分且无缓存为 149.7 µs（审查机 532 µs） |
| 上色增量成本（编辑器 `render()` 对比基类） | **0.051 ms/帧**（短输入） / **0.085 ms/帧**（8000 行历史） | 中位数；整屏重绘主要是上游成本，CPU 不是瓶颈，字节才是 |
| 心跳自身 | 每帧一次时钟读 + 一次比较（暂停时） / 一次 `requestRender()` | 代码即证据 |
| bash 模式额外字节 | **0 B/s**（两行输出恒定 ⇒ TUI 行差分无写出） | 编辑器用例断言渲染结果与基类逐字节相同 |

**超预算的处理方式（用户裁决）**：每字符一色是明确要的观感，因此**不以降色或大幅降帧来掩盖成本**。裁决结果：

- **帧间隔 80ms → 100ms（10 fps）**：已采纳。相位仍由时间驱动（10 字符/秒），100ms 下**每帧恰好 1 字符**，滚动仍均匀；流量降约 20%（内置 dark 主题、200 列真彩：105.6 → 84.2 KB/s，UTF-8 字节）。若真机发现 48 字符周期下有可见跳步，回报后再定（不自调周期）。
- **「≥160 列回退 32 色标」已考虑并否决**：正是宽屏才需要每字符一色，回退会在宽屏重新引入用户抱怨的块状。
- 关闭动效：`TOP_NOTCH_TEAM_BORDER_ANIMATION=0`（保留静态渐变，零定时器），或结束团队会话（`/team stop`）。帧间隔仍是常量 `FRAME_MS`，未来要再调节只需改这一处（并保持 `FRAME_MS = 1000 / CHARS_PER_SECOND` 的「1 字符/帧」关系，或同步调速度）。

### 37.5 关闭方式与不做的开关

已裁决**不加 `/team setting` 菜单项**（当时顶层菜单尚有余量、源码注释写明「再增项超过阈值须迁 `scrollSelect`」；这份余量后来被决策 #53 的「闲置成员释放」用尽——现在再新增任何顶层项都必须先迁 `scrollSelect`），加一项开关会把菜单迁移、设置解析、临时设置快照登记与测试矩阵一并拉进本次范围。在保持团队会话的前提下，关闭动效的入口只有环境变量；对不知道该变量的用户，`/team stop` 也会立即恢复默认边框（那是结束会话，不是切换开关）。

### 37.6 边界与已知限制

- **只有上下两条横线**参与（编辑器本身没有竖边框）。
- **bash 模式**交回 pi 的单色提示（主题 token `bashMode`），本扩展不另读一份颜色；判定规则与上游一致，若上游改判定方式本扩展会误判——判定集中在 `isBashModeText` 一处并注明上游依据。
- **思考等级的边框语义色**在团队态下仍被覆盖（bash 模式已恢复，其余未恢复）。
- **浮窗/覆盖层期间不暂停动画**：`ctx.ui.custom({overlay:true})` 不卸载编辑器，「是否被渲染」无法用来省成本。暂停的判据是**连续超过 `STALE_MS`（1000ms）没有被渲染**，与原因无关——selector/对话框占位、编辑器被其它扩展替换，都会触发；浮窗不卸载编辑器，所以不触发。
- **退出动效后无菜单入口**（见 37.5）。
- **256 色终端可见色阶**：48 字符一圈在 256 色量化后只剩 **18–21 种可分辨颜色**（内置 dark，全相位 120 列 46–55 段、**最长同色段 6–7 列**），所以低色深终端上逐列渐变会退化成几列的色阶——这是量化固有的，不是周期问题（真彩下 48 种 / 120 段）。
- **锚点随主题而变**：环取自主题的 6 个语义色。若某主题把这些 token 设成低彩度或同色，排序去重后环会更短甚至只剩 1 枚（此时边框是单色，符合主题事实，不会凭空造彩虹）。
- **鼠标选择/复制、tmux copy-mode、SSH、256 色可读性**未在本仓验证（见 37.7）。
- **同一时刻任何来源的重绘得到同一画面**（颜色是时间的纯函数），所以动画速度与帧率解耦；但弱性能终端上帧率低时看起来更“跳”。

### 37.7 待真机验收清单（本仓环境无法执行，交由用户）

自动化已覆盖：宽度矩阵（真实 `visibleWidth`）、真实 pi-tui 0.83 滚动提示形状（保真性用例对撞真实 `Editor` 输出）、自动补全保持、bash 边界与交回、非团队态逐字节相同、fail-open、心跳恰 1 个定时器/幂等/`unref`/每 tick 恰 1 次 `requestRender`/看门狗暂停恢复/双实例仍 1 个/`dispose` 归零、`/team start`、`/team stop`、`session_shutdown` 接线、环境变量关闭、bash × 心跳（渲染恒定 + 退出恢复渐变）。

需人工完成（逐项记录）：

1. **目视**：流动方向一致、无逐格跳动；深色/浅色主题、256 色终端（`env -u COLORTERM TERM=xterm-256color`）、tmux、SSH 各一次。
2. **交互**：长输入滚动提示、自动补全、`!ls` → 单色 → 删 `!` → 恢复渐变（从当前相位接上）→ 提交 `!echo hi` 后仍恢复、`alt+t` 浮窗（动画继续）、`/team setting` 菜单（编辑器被占位 → 约 1 秒后心跳暂停、关闭后自动恢复）、窗口缩放、`/team stop` → `/team start`。
3. **成本**：静置 60 秒 A/B 对比进程 CPU（开/关动效）与终端**字节**率（务必按字节计，不是字符数）。实测（§37.4，内置 dark 主题、48 字符周期、10 fps、UTF-8；区间为 1440 相位包络，括号内是相位 0 单值）：120 列真彩 50.5–50.8 KB/s（50.5）/ 256 色 16.8–18.8 KB/s（17.9）；200 列真彩 84.1–84.5 KB/s（84.2）/ 256 色 28.2–31.3 KB/s（29.3）；着色 25.9 µs/帧、编辑器增量 ≤0.085 ms/帧；**连贯性检查**：色相 2.208–2.771 圈/行（120 列，相位 0 为 2.41）与 4.008–4.338 圈/行（200 列）、单列 ΔE 0.054–0.090、真彩无同色平段；**跳步检查**：每帧 1 字符时滚动是否均匀（若跳跃明显，回报后再定，不自调周期）。
4. **生命周期**：`/team stop` 后 30 秒 CPU 回到基线；`/reload` 后无残留定时器（进程 CPU + 测试双确认）。
5. **鼠标/复制**：逐帧重写边框是否打断选择/复制或 tmux copy-mode。

## 38. 闲置成员自动释放（自动休眠 + 派发时唤醒，决策 #53，阶段 1–3 收口）

### 38.1 要解决什么

团队会话里每个成员都是独立的 `pi --mode rpc` 子进程；成员干完活进入空闲后进程常驻，直到 `/team stop`。本功能给成员加**自动休眠**：空闲超过阈值且「确实没有任何在途工作」时结束其进程；下次有任务派给它时自动重新拉起并续接原会话。实测每个成员进程树约 60–220 MB（PSS，均值约 160 MB），5 人团队整体休眠可释放 0.5–1.0 GB。仅释放成员进程；TL 自己的 `pi` 进程不在范围内。

对 TL 的接口零变化：没有新工具、没有新参数、不要求先检查成员是否休眠。成功路径不给 TL 发任何消息（`list_members` 的「休眠」只是信息）；**失败必须可见**（唤醒失败/未送达都有可执行提示）。

### 38.2 空闲计时（事件驱动 + 扫描兜底）

- `agent_end` 与 `agent_settled` → 从此刻重新计时空闲（回合真的结束了；`stampIdle` 只在无起点时写入，重复盖章不会把计时往后推）。
- **只有白名单内的真正活动事件才清零**（`agent_start` / `turn_start` / `turn_end` / message / tool_execution_* / compaction_* / auto_retry_* / `queue_update` / `user_bash` / `process_*`）。未知事件一律忽略。
- **非活动事件不清零**：`response`（状态栏每 15–30 秒轮询 `get_session_stats`、Inspector 的 `get_messages`、本服务自己的 `get_state` 探测）、`extension_ui_request`（实测：成员 pi 空闲时约每 2 秒一次，来自全局扩展的状态查询）、`extension_error`。曾按「除 `agent_end` 外全部清零」处理，结果 `idleSince` 被每秒级重置、扫描每次重新盖章，`now - idleSince` 永远小于阈值——**实测症状就是「到时间也不自动休眠」**。回归用例锁定「周期 extension_ui_request + 轮询响应不清零 + 阈值可达」。
- 每 60 秒一次扫描（`unref`，不持有事件循环）：状态不是 idle 就清零；首次观察到 idle 且无起点时盖章（兜底：从不产生事件的成员也能计时）。
- 阈值判定：`now - idleSince >= idleMinutes * 60_000`。
- **为一句话**：只靠 60s 扫描盖章时，「空闲超阈值 → 短任务 → 下一次扫描」之间旧起点不会被清，扫描会立刻释放刚干完活的成员。事件驱动把精度提到回合边界；扫描盖章保留为兜底，已知精度限制是「短于一个轮询周期的工作突发最多多算一个周期」（方向偏保守/偏早，其它前置条件仍会拦）。

### 38.3 休眠判定（缺一不可）

同步段（不插 await）：

1. 会话活跃且 sessionId 未变；
2. `settings.idleRelease.enabled`（阶段闸门 `IDLE_RELEASE_AVAILABLE` 也必须在）；
3. 成员在当前名册中，且句柄存在；
4. `disposition === "running"`（物理事实：句柄真的在跑）；
5. 操作状态 `idle`；
6. 没有未闭合的 corrId（`lastPendingCorrId`）；
7. 合并桶为空；
8. 压缩积压为空且无在飞压缩租约；
9. 没有 `team_send_and_wait` 等待在飞（全局保守排除）；
10. 连续唤醒失败 < `MAX_WAKE_FAILURES`（2）；
11. 空闲时长达到阈值。

异步权威探测（`get_state`，3s）：`isStreaming` / `isCompacting` / `pendingMessageCount` 必须全部为「否」。**字段缺失（pi 版本不提供）→ 不释放，并每会话提示一次**（安全方向降级，不是静默失效）。探测失败 → 本轮跳过。

探测后复检 1/3/4/5/6/7/8（期间可能刚被派发/开始压缩/进入等待）。释放只由这单一入口发起，失败方向一律「不释放」。

依赖未接线（合并/压缩/等待门无法确认）同样不释放——「无法确认」按「不释放」处理。

### 38.4 状态表示：复用 `stopped` + 独立「休眠」登记

不新增第六种运行状态：休眠成员的运行状态就是 `stopped`（进程确实没了），另有一张休眠登记表（`src/process/member-sleep.ts`，纯状态）记录「这是插件主动退下的、可以自动唤醒」。

- 复用 `stopped` 的副作用恰好正确：显示层不查询已死进程、上下文显示「—」、等待门控视为非活跃、「成员仍在运行」的 Esc 提示不再误报。
- 唯一需要补的是**词面**（§38.9）：四处面向用户/TL 的文本把「休眠」覆盖到 `stopped` 之上。
- 五种派发视角（唯一判定来源 `disposition()`）：`running` / `released`（休眠）/ `releasing` / `waking` / `dead`（用户停止、崩溃）。`running` 优先于 `released`（物理事实优先，顺带清理残留标记）。

### 38.5 释放流程

1. 扫描到满足条件的成员 → 权威探测 → 复检；
2. `registry.beginRelease()`（同一时刻只允许一次）；
3. 调用**句柄** `stop()`（刻意不用 `manager.stop()`：后者在真正停进程前就写 `stopped`，释放窗口内真崩溃会被当成正常停止、崩溃通知消失）；
4. `stop()` 返回 `StopOutcome { exited, exitCode, exitSignal, escalated }`：
   - `exited=false`（SIGKILL 后再等 2 秒仍未见退出事件）→ 放弃标记休眠（进程可能仍在退出，据此起新进程会出现双写者）；
   - 已退出且退出方式正常（0/143，或本次 SIGTERM/SIGKILL）→ 标记休眠（记录 sessionFile / 消息条数 / 时刻），清单只清 pid（**保留**在 startedMembers，`/team resume` 仍会重启它），刷新显示，每会话首次休眠给用户一条提示；
   - 已退出但异常（其它退出码/信号）→ 不标记休眠 + 一条 TL 通知（保留崩溃可见性）。
5. `SIGKILL` 升级判据只看进程自身的 `exitCode/signalCode`（**不能看 `child.killed`**：Node 在 SIGTERM 发送成功后就置 true，会导致升级永不发生）；升级用自带标志，并允许对「句柄已 stopped 但进程可能仍在退出」的成员再次发信号（否则该进程再也无法被任何停止路径回收）。

已知限制：外部 SIGKILL（如系统 OOM）与本次升级的 SIGKILL 不可区分，会被当作正常休眠（概率极低，影响仅少一条崩溃通知）。

### 38.6 唤醒流程

触发点两层：
- **工具层**（`team_send_and_wait` 的显式目标）：在批压缩屏障**之前**并行唤醒（上限 3）；任一失败 → 整批拒绝、零副作用（不入队、不注册等待）。顺序不变式：唤醒 → 屏障 → 注册 corrId → 入队 → 等待。
- **发送层**（广播、成员互发、合并包补发、压缩补发）：`dispatchWithAutoCompact` 第一行 + `dispatchPromptToMember`（保留原始信封）拦截休眠/释放中/唤醒中的接收者 → 入该成员的待发队列（outbox）+ 后台唤醒，**同步返回**（不阻塞消息队列，尤其不阻塞成员→TL 的回复）。文本派发 `dispatchPromptTextToMember` 不拦截：它只有裸文本，重放无法还原信封；其调用方只有互发拦截回执（收件人是消息发送者，必然在运行）。

唤醒动作（单飞，同一成员同一时刻只有一个）：
1. 记录会话身份与 epoch；
2. 释放前记录的会话文件存在 → 配置里带 `resumeSessionFile`（member-process 用 `--session <绝对路径>`，与 cwd 无关，规避 `--continue` 的 cwd 过滤静默开新会话）；文件不在 → 回退 `--continue`/全新；不归档（那是 `fresh` 的语义）；
3. 用**当前**名册与**当前**生效设置重建配置（模型/思考强度/互发策略/名册都是最新的）；
4. 新句柄走与 `start_member` 相同的创建入口（重复启动守卫 → 状态复位 idle → 登记句柄 → 挂事件处理器）；
5. **立刻把操作状态写成 working**（在创建之后，避免被复位的 idle 覆盖）——等待门控不提前放行、释放扫描不误判；
6. 启动（20 秒预算）；超时 → 按失败处理，并登记「迟到回收」：进程随后起来时，**只要没人收养它、也没被换成新句柄**就立即停掉（收养账本：完成/收养的句柄登记在案，迟到回调不得杀）；
7. `get_state` 就绪/续接校验（5 秒）：拿不到 → 失败（停掉新进程，不把任务发往未就绪进程）；会话文件路径不一致或消息条数少于释放前 → 已唤醒但未续接（如实通知，不算失败）；
8. 成功：清休眠标记、清零失败计数、空闲计时从此刻重算、操作状态 `stopped/crashed → idle`（working/compacting 不动）、清单写回 pid；**在同一 tick 内**原子取走 outbox 并 FIFO 重放（在显示刷新回调之前），保证积压消息不被「唤醒已完成」后到达的新消息插队；此后「已提交」判定（进程 running + 休眠标记已清）让新消息直接派发而不入队；
9. 失败：一条 TL 通知（同一成员 60 秒内合并，防刷屏）+ outbox 全部结算为未送达（corrId 带值比较删除）+ 状态回滚 `stopped` + 失败计数 +1。`≥ MAX_WAKE_FAILURES`（2）后停止**自动**唤醒该成员，直到人工恢复。

收养（`alreadyRunning`）：成员其实已在运行（另一次唤醒刚成功 / 人工启动）→ 不走创建，但必须完成与成功路径等价的收尾（清标记、清零失败计数、空闲计时、清单 pid、状态纠正），并重放 outbox。

### 38.7 人工路径与耗尽态

- `start_member` 打到休眠成员 = 唤醒（`manual: true`）：**跳过「自动唤醒已暂停」守卫**（否则人工恢复入口会被自己堵死），成功即清零失败计数。
- `start_member({fresh:true})` 丢弃旧上下文重开；`stop_member` 打到休眠成员视为成功并清休眠登记（此后派发不再自动唤醒它）；两者成功后同样清零计数。
- `stop_member` 后普通 `start_member` 走普通启动路径（`onMemberStarted` 清标记与计数）。
- 失败/耗尽文案都必须含可执行出路：手动 `start_member`（不受暂停限制）/ `fresh:true` / 先 `stop_member` 再 `start_member`。

### 38.8 与既有机制的关系

| 机制 | 关系 |
|---|---|
| 等待门控（决策 #38） | 休眠 = `stopped` = 非活跃；唤醒先写 working，门控不会提前放行 |
| 自动压缩（决策 #16/#29/#30） | 释放前置要求积压为空且无在飞租约；释放绝不清空非空 pending；唤醒后首个任务可能触发一次压缩（既有语义） |
| 消息合并（决策 #37） | 释放前置要求合并桶为空；合并包在接收方休眠时走发送层 outbox |
| 批压缩屏障 | 唤醒在屏障之前；屏障看到的是「已唤醒、idle」的成员 |
| `/team resume` | 休眠成员仍在 startedMembers → 会被重启；恢复后清空休眠登记（不保留休眠态，内存回高位） |
| 清单 | 释放：`releasedMember` 只清 pid；唤醒：`startedMember` 写回 pid |
| Goal / 守卫 / 云同步 | 不改；成功路径零消息 |
| 会话结束 | teardown 最开头停扫描器 + 中止在飞唤醒（epoch）+ 清登记 + 清 corrId 表；迟到启动被停掉 |

### 38.9 显示词面

| 位置 | 休眠呈现 |
|---|---|
| 状态栏 widget | 💤 + 「 —」（与用户主动停止的 ⏹ 区分），不显示百分比、轮询跳过该成员（零 RPC） |
| 成员浮窗总览行 | 状态词「休眠中 / 休眠」（窄档 2 字），复用 idle 中性色；上下文列「—」 |
| `/team status` | `💤 休眠（进程已释放，空闲 N 分钟，派发任务时自动唤醒）` |
| `list_members` / `wait_and_get_member_status` | `💤 名字: 休眠（进程已释放，派发任务时自动唤醒，无需 start_member）` |
| 浮窗直发 | 先唤醒再发送（提示「正在唤醒…」；失败如实提示）；控制命令对休眠成员 no-op |
| `get_member_log` | 不唤醒，返回说明（会话记录仍完整在磁盘） |

四处显示均不得出现「已停止」（那是用户主动停的，不会自动回来）。时间轴历史仍把休眠画成「停止段」（事实），不新增历史事件类型。

### 38.10 设置

- 结构与默认值（阶段 3 起）：`idleRelease: { enabled: true, idleMinutes: 30 }`（1–1440；0/小数不接受；要关闭用开关）。
- `/team setting` 顶层项「闲置成员释放（当前：开启 · 空闲 30 分钟 / 关闭）」，位置固定在「等待上限」之后（第 11 项；**再新增顶层项必须先迁 `scrollSelect`**）。子菜单：开关 / 空闲阈值 / 恢复默认（30 分钟，保留开关状态）。
- 临时作用域字段级 pin（决策 #40）：只把与全局不同的字段写进 overlay（开关与阈值各自独立），`/team resume` 由会话快照恢复。
- **三种「读不到」要分开看**（`loadSettings` 的实际行为）：
  - **文件缺失** = 「尚未配置」→ 默认值（开启 + 30 分钟）；
  - **文件存在但损坏/不可读/不是 YAML 映射**（解析抛错、`parseYaml` 得到列表或标量）→ 其它设置项仍回默认（既有语义不变），**但 `idleRelease.enabled` 置 false**，并 warn 一次/文件路径（扫描器每 60s 读一次，不能刷屏）。理由：这是「结束进程」，读不到配置时维持现状更安全，与 `allowPeerMessaging` / `allowAgentInitiatedSessions` 等「放开能力」开关的 fail-open 方向相反；
  - settings 对象**访问抛错**（注入的 getter 异常）→ resolver 同样返回关闭。
  - 唯一例外是**会话内的显式临时设置**（决策 #40 overlay）：它叠在磁盘配置之上，如果用户在本次会话里明确设过 `enabled: true`，即使文件损坏也按开启生效——那是用户刚表达的意图，不是「读不到配置时的猜测」。
- 非法值的方向（如实描述实现）：`enabled` 只认字面 `true`/`false`——**`null` 与缺省都视为「未配置」，按默认「开启」处理且不告警**；其它非布尔值（如字符串 `"false"`、`0`）同样回默认「开启」，但会 warn 一次/文件（不静默、也不当成关闭；要关闭请写布尔 `false` 或用菜单）。`idleMinutes` 只接受 `[1,1440]` 内的整数——`null`/缺省 = 未配置（默认 30，不告警），**越界/小数/非数字回退默认 30**（不 clamp 到边界）并 warn 一次/文件。整个 `idleRelease` 不是普通对象（数组/字符串等）时整块忽略、回默认，同样 warn 一次。
- 关闭开关 = 与升级前逐字节一致：不探测、不发 RPC、不发消息；扫描定时器仅空转（`unref`）。

### 38.11 可观测性

- 用户可见：状态栏 💤、浮窗总览词、`/team status`、`list_members`/`wait`、每会话首次休眠的浮动提示（含 `/team setting → 闲置成员释放` 指向）。
- TL 可见：休眠文案；失败时一条 `team-route` 通知（唤醒失败 / 释放窗口内崩溃 / 未续接）；成功路径零消息。
- 日志：意外分支（退出未确认、释放中崩溃、续接不一致、迟到进程回收）各一行 `console.warn`。
- 调试：`TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG=1` → 每次释放/唤醒决策一行到 stderr（`[idle-release] …`），不影响行为与聊天区。

### 38.12 测试矩阵（摘要）

- 纯状态：`disposition` 全矩阵、空闲计时、outbox FIFO/上限/接收者改写、失败计数、单飞、clearAll 结算在飞释放。
- 扫描/判定：11 条前置条件逐条阻断、探测四态（含字段缺失提示一次）、探测后复检、阈值边界、事件驱动计时回归（超阈值→短任务→不释放、RPC 轮询响应不清零 + 轮询下阈值可达）、释放执行（stop 一次 / exited:false / 崩溃分流 / 建完清单）。
- 唤醒：单飞、成功（配置重建 + `--session` + 状态/清单/计数收尾 + outbox FIFO）、失败（恰一条通知 + 结算 + 回滚 + 可重试）、就绪探测超时、启动超时+迟到回收（未被收养才停）、会话边界（start 前/后、probe 前/后、epoch）、收养收尾、耗尽后 manual 恢复。
- 接线：工具层顺序（唤醒→屏障→corrId→入队→等待，队列在唤醒完成前为空）、唤醒失败零副作用、发送层拦截先于「未送达」、广播多目标（3 个休眠目标各一份）、part-success 文案、index 级 `{manual}` 透传、闭环生命周期（start/stop/shutdown）。
- 显示：状态栏 💤（无百分比、零 RPC、与 ⏹ 区分）、总览「休眠」、`/team status`、「未接线时零变化」、显示依赖抛错 fail-open。
- 压测：50 次「释放 → 唤醒」+ 20 轮并发「派发 + start_member」，存活句柄恒为 1。
- 回归：关闭开关时全量既有用例（旧路径零改动）。

### 38.13 已知限制

- 阈值近似：最长可能晚 1 分钟触发；短于一个轮询周期的工作突发最多多算一个周期（§38.2）。
- 成员进程内状态（MCP 连接、内存索引、未落盘临时变量）在唤醒后重建。
- `/team resume` 不保留休眠态（恢复后内存回高位）。
- 无跨会话回放/统计；休眠成员日志不能直接读取（`get_member_log` 只说明）。
- `RuntimeProbe.pendingMessageCount`：**`0.83.0`（本仓 peer 下限）与 `1.7.0` 均已确认**（前者见 `node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js` 的 `get_state` 返回体）——`< 0.83.0` 未核实；字段缺失时功能停用并对该会话提示一次（安全方向降级）。
- 成员会话文件在「从未跑过回合」时可能尚未落盘，此时唤醒按全新会话启动（本来也无上下文）。
- 外部 SIGKILL 与本次升级不可区分（§38.5）。
- **子进程残留按信号区分**：成员进程以普通 `stdio` 管道 spawn（**未设 `detached`**，因此与 TL 同进程组），停止只对**主进程 pid** 发信号（`child.kill(sig)`，不向进程组广播）。于是：**SIGTERM**（正常路径）→ 主进程自行清理它跟踪的子进程；**SIGKILL**（超时升级）→ 主进程来不及清理，**其子进程残留**；**未被跟踪的 detached 守护进程**（成员侧扩展若这么干）→ 任何信号都收不到、一律残留。后两类按「外部进程」看待，`/team stop` 同样收不到。
- **会话目录搬家后，只有唤醒路径可靠续接**：普通 `start_member` 与 `/team resume` 走 `--continue`，pi 在「显式会话目录 + 会话头 cwd 与当前 cwd 不一致」时会**静默开新会话**（实测）。所以改了团队名（目录 `sessions/<旧>/<sid>` → `sessions/<新>/<sid>`）或整体搬移/复制会话目录之后，普通重启可能悄悄丢上下文。唤醒路径不受影响：它用 `--session <绝对路径>`（与 cwd 无关），并在 `get_state` 校验会话文件路径与消息条数。
- **唤醒与释放扫描之间不做全局屏障注册表**：唤醒成功即重置空闲计时，释放还需要 11 条前置条件，所以正常节奏下不会被重复释放。但若把阈值调到 1 分钟、批次里又有别的成员需要长压缩（批屏障期间本成员已 idle），扫描器可以合法地再次释放这个刚唤醒的成员——这不是丢消息（派发层会再唤醒一次 + outbox 兜底），只是多一次冷启动。刻意不引入全局「保护集合」：它要为「屏障」这一有界阶段引入跨模块注册表，收益不抵复杂度。

### 38.14 手工验收（发布说明用，真实进程）

**发布说明必须包含一句**：本功能改变了默认设置与成员生命周期，**升级后请重启 `pi` 进程**（`/reload` 是否重新加载改动的 TS 未经本版本验证）；重启后新开的团队会话即采用新默认（闲置释放开启、阈值 30 分钟）。

下列脚本自包含（Linux、仓库根执行），用于真机确认「确实省内存、进程树确实退干净、派发确实能唤醒、失败确实可见」：

```bash
set -u
MEMBER_MATCH='--mode rpc'                       # 成员进程的命令行特征

member_pids()   { pgrep -af -- "$MEMBER_MATCH" | awk '{print $1}'; }
member_count()  { member_pids | wc -l; }
main_rss_mb() {                                 # 只统计「成员主进程」的 RSS（不含子进程；量级足够）
  local total=0 p
  for p in $(member_pids); do
    total=$(( total + $(ps -o rss= -p "$p" 2>/dev/null || echo 0) ))
  done
  echo $(( total / 1024 ))
}
tree_rss_mb() {                                 # 主进程 + 其直接子进程（进程树视角，含 sidecar/MCP）
  local total=0 p c
  for p in $(member_pids); do
    total=$(( total + $(ps -o rss= -p "$p" 2>/dev/null || echo 0) ))
    for c in $(pgrep -P "$p" 2>/dev/null || true); do
      total=$(( total + $(ps -o rss= -p "$c" 2>/dev/null || echo 0) ))
    done
  done
  echo $(( total / 1024 ))
}

# 0) 基线
npm ci && npm test && npx tsc --noEmit

# 1) 开一个 4 人团队会话（另开终端；2 人的小团队也能跑，只是省内存的观感弱一些）
#    pi -e ./index.ts        →  /team start <team>
#    在会话里把阈值临时调到 1 分钟：/team setting → 闲置成员释放 → 空闲阈值 → 1

# 2) 先记录基线（4 个成员各跑完一个小任务、全部 idle 后）。同时存一份进程树供事后比对：
member_pids > /tmp/member-pids-before.txt
echo "基线 成员数=$(member_count) 主进程≈$(main_rss_mb) MB 进程树≈$(tree_rss_mb) MB"
#    记下待观察的那个成员 pid 和它当前的子进程 pid（**必须在休眠前记**：
#    主进程退出后子进程会被 init 收养，事后再用 pgrep -P 查父进程只会得到空）
WATCH_PID=$(member_pids | head -1)
WATCH_CHILDREN=$(pgrep -P "$WATCH_PID" 2>/dev/null || true)
echo "观察目标 pid=$WATCH_PID 子进程=[$(echo $WATCH_CHILDREN)]"
#    可选（装了 pstree 更适合肉眼核对）：
#    pstree -p "$WATCH_PID"

# 3) 等阈值 + 1 分钟，再测一次
sleep 150
echo "休眠后 成员数=$(member_count) 主进程≈$(main_rss_mb) MB 进程树≈$(tree_rss_mb) MB"

# 3a) 进程树核对（关键：不只是主进程没了，它拉起的子进程也要一起没了）
#     · 主进程必须消失：
ps -p "${WATCH_PID:-0}" >/dev/null 2>&1 && echo "✗ 主进程仍在" || echo "✓ 主进程已退出"
#     · 休眠前记下的子进程必须一个不剩（逐个查 pid——父进程没了之后它们会被 init
#       收养，`pgrep -P "$WATCH_PID"` 这时**永远是空**，不能拿它当验收依据）：
for c in $WATCH_CHILDREN; do
  ps -p "$c" >/dev/null 2>&1 && echo "✗ 子进程 $c 仍存活" || echo "✓ 子进程 $c 已退出"
done
#     · 反向核对：按父进程现查一遍（应当无输出；有输出说明还有成员在跑）
pgrep -P "${WATCH_PID:-0}" 2>/dev/null && echo "（仍有直属子进程在运行）" || echo "✓ 无直属子进程"
#     · 旧脚本的 sidecar/MCP 思路：按命令行特征全局扫一遍。装过 MCP/sidecar 类扩展时，
#       这些进程通常带项目路径或扩展名，替换下面的特征即可（无匹配 = 无残留）：
#     pgrep -af -- 'context-mode|mcp-server|<你的 sidecar 特征>' || echo "✓ 无 sidecar 残留"
#     · 已知边界（§38.13）：SIGKILL 升级后成员自己的子进程可能残留；detached 守护进程
#       一律残留——看到残留先确认是不是这两类，再判定为缺陷。
#     会话内同时应看到：状态栏 💤、/team status 显示「💤 休眠」、浮窗总览显示「休眠」

# 4) 派发到其中一个休眠成员（选一个需要读文件的小任务）
#    /team status   → 该成员恢复「运行中」
#    get_member_log → 能看到休眠前的历史（条数不倒退 = 续接成功）
#    计时（可选，期望 1 秒级）：派发前后各记一次时间戳
date +%s.%N          # 派发前
date +%s.%N          # 首次看到成员回复 / 状态变「工作中」后
#    TL 会话内不应出现「休眠/唤醒/未送达」类团队消息（成功路径零消息）

# 5) 失败注入：把该成员团队 YAML 的 model 改成不存在的 `foo/bar`（或断网）后
#    再派发一次。期望：一条原因清晰的 team-route 通知、任务未静默丢失、
#    成员不残留「工作中」；`start_member` 可人工恢复（不受失败计数限制）

# 6) 收尾
#    /team stop   → 主进程与子进程都无残留（member_count = 0；如仍怀疑，用
#                   `pgrep -af -- "$MEMBER_MATCH"` 复核命令行特征）
#    /team resume → 全部成员被重启（含此前休眠过的；休眠态不跨 resume 保留）
```

调试开关（排查「到底有没有释放/唤醒」）：

```bash
TOP_NOTCH_TEAM_IDLE_RELEASE_DEBUG=1 pi -e ./index.ts   # stderr 每次决策一行 [idle-release] …
```

---

## 39. 中断团队会话的恢复提示（决策 #56，阶段 1–4 交付）

### 39.1 要解决什么

团队会话有一个「沉默的可恢复态」：进程被 kill、机器重启、`/new`、`/fork`、`/resume` 切走，都不会改清单的 `status`（只有 `/team stop` 才写 `stopped`）。因此磁盘上的 `active` 恰好等于「没有干净结束，可以恢复」。恢复能力本身早就齐备（`/team resume` 支持团队名 / 目录名 / 会话号前缀，`--continue` 重启成员，`/proc` 校验清理孤儿），**缺的只是发现路径**：`/team status` 在没有活跃会话时只回「当前无活跃团队会话」，全仓没有一处提示「你还有一条可恢复的团队会话」。

本机制补三件事：**会话内指针**（这条 pi 会话属于哪个团队会话）、**清单所有权**（防止旧会话误报）、**双通道呈现**（人看的底栏 + 记录条目，模型看的一次性通知）。

### 39.2 定位：为什么不在启动时扫清单

| 做法 | 成本 / 问题 |
|---|---|
| 全量枚举 + 解析全部清单 | 本机实测 **143 ms**（枚举 31 + 解析 112，热缓存），**每次启动都付**；`piSessionId` 不是路径字段，不读文件就无法匹配，「扫到命中为止」不成立 |
| 按 cwd 找「最近一个 active」 | 猜错：本机单 cwd 最多 **1638** 个 active；跨目录打开会话时 cwd 也对不上。错误命令比不提示更糟 |
| 从历史文本正则抓 `.shared-context.md` 路径 | 依赖网关快照或工具调用文本，改名即失效，且要扫大量工具结果 |
| **采纳**：会话内结构化指针 | 按指针读 1–5 个清单，单次约 **0.014 ms**；只认结构化字段 |

### 39.3 数据落点

**清单所有权（阶段 1）**：`TeamSessionManifest.piSessionId?: string`（`version` 保持 1，旧清单读出来是 `undefined` =「无法判断所有权」）。两条实现纪律，不遵守会静默失效：

1. **不能**放进 `ManifestRuntimeContext`。
   `resetManifestRuntimeContext()` 把那个对象整体重建为三个固定字段；`/team stop` → `/team start` 的第二个团队会话会丢身份。用**独立模块级变量**（与 `tlCurrentModel` 同模式），`index.ts` 的 `session_start` 每次注入当前 pi 会话 id。
2. **写入用当前值覆盖**，绝不 `existing?.piSessionId ?? 当前值`。
   回退语义是「保留旧所有者」，会让「A 中断 → B `/team resume` → 之后恢复 A」重新误报——而那条命令的恢复流程会先清理成员进程，等于 `SIGTERM` 掉 B 正在跑的工作。

**会话内指针（阶段 2）**：`pi.appendEntry("team-session-link", { v: 1, teamName, sessionId })`。

- `type:"custom"` 条目：不进模型上下文（`sessionEntryToContextMessages` 对 custom 返回空）、不渲染、随会话文件持久化。
- 四个写点：`/team start`、动态 bootstrap（`/team dynamic` 与 `start_team_session`）、`/team resume`（重启成员之前）、改名成功后的 `onTeamRenamed`。
- 读取器 `findTeamSessionPointers(entries, limit=5)`：认 `type:"custom"` + `data.v === 1`，以及 `type:"custom_message"` + `customType:"team-session-notice"` + `details.kind === "session-entry"`（**旧会话兜底**：进场通知的 `details` 早已带 teamName/sessionId）。**不认 `role:"custom"`**——那是 `convertToLlm` 之后的形状，读不回来。按 `sessionId` 去重取最新 `teamName`（改名后旧名指针仍在），最近 5 条、**最新在前**。
- `getEntries()` 返回的是**含已 rewind/分支的完整条目流**：指针本身不带状态，是否提示必须由消费者按清单另行过滤（`decideInterrupted` 就是那个过滤器）。
- 空 `sessionId` no-op；写入失败 fail-open（指针只是「怎么回去」的线索）。

### 39.4 判定表

| # | 场景 | 清单 status | 所有权 | 呈现 |
|---|---|---|---|---|
| 1 | 团队会话中 `kill -9` pi → `pi --session <会话>` | active | 匹配/缺失 | 提示（底栏 + 记录 + 模型通知） |
| 2 | 正常退出（Ctrl+D / `/quit`）→ 同上 | active | 匹配/缺失 | 同上 |
| 3 | 进程内 `/resume` 切回该 pi 会话 | active | 匹配/缺失 | 同上 |
| 4 | `/team stop` 后退出 → 再打开 | stopped | — | 不提示 |
| 5 | 已在别的 pi 会话里 `/team resume` → 再打开旧会话 | active | 不匹配 | 不提示 |
| 6 | `/new` | active（旧会话的） | — | 不提示（显式跳过 + 新会话无指针） |
| 7 | `/fork` | active（父会话的） | 不匹配 | 不提示（显式跳过 + 所有权双保险） |
| 8 | `/reload` | active | 匹配 | 不提示（开发动作；下次真实启动仍会提示） |
| 9 | 会话里没有指针（升级前且无进场通知） | active | — | 不提示（**零读取**；不做兜底扫描） |
| 10 | 有指针但清单被删/损坏 | — | — | 不提示 |
| 11 | 同一 pi 会话在两处打开，另一处团队会话在跑 | active | 匹配 | 提示，措辞升级（存活探测命中时加「另一个窗口」警告） |
| 12 | `-p` / `--mode json` / rpc 启动 | active | 匹配 | 不提示（只有 TUI 有底栏与聊天区） |
| 13 | 团队成员进程内部 | — | — | 不可能（成员进程早退，不注册这些处理） |

纯函数拆分（全部可穷举测试）：

- `decideInterrupted(manifest, currentPiSessionId)` → `candidate` / `skip:{stopped|owned-elsewhere|missing}`
- `resolvePointerManifest({rootDir, pointer, readManifest, listTeamDirs})` → `{manifest, displayName} | null`，`displayName` 恒为**目录名**（与 `/team resume`「目录名权威」一致）
- `countLiveMemberPids({memberPids, isAlive})`、`formatTimestamp`（非有限值 → 「未知」）、`byRecencyDesc`（非有限时间排末尾，导出给文案层复用——候选顺序是**指针出现顺序**，任何「最近的是 X」都必须先排序）
- `buildHintEntry` / `buildFooterText` / `hintSignature` / `findHintEntryWithSignature`
- `maybeShowInterruptedHint(deps)`：守卫 + 去重 + 写条目 + 写底栏

### 39.5 成本上界

| 路径 | 最坏成本 |
|---|---|
| 主路径（指针团队名未改名） | **1 次** `readManifest`（单个小 json，约 0.014 ms），不列目录 |
| 改名回退 | 1 次直读 + 1 次 `readdirSync(sessions)` + **≤32 次** `readManifest`（`MAX_FALLBACK_DIRS = 32`，命中即停），实测 < 1 ms |
| 读上限 | `MAX_HINT_POINTERS_READ = 5` 个指针；每个指针走上面两条路径之一 |
| 写上限 | ≤1 条 `appendEntry`（同签名不重写） |

本机 696 个团队目录若全扫约 **9.5 ms/指针**，与「启动不扫目录」的口径矛盾，故设 32 目录硬上界；超出窗口当「找不到」（改名成功时会补写新指针，正常路径进不了回退）。**读上限与展示上限刻意是两个数**：`MAX_LISTED_SESSIONS = 3` 只影响条目列出几条，候选 4–5 个时出现「另有 N 个更早的会话」（N = 候选 − 3 ≤ 2，只覆盖读取窗口，不声称看到过更早历史）；合并成一个数会让该分支变成死代码。

### 39.6 通道选择与证据

**为什么不用 `ctx.ui.notify`（启动期聊天区行）**（0.83.0 发行包实测）：

1. `session_start` 在历史渲染**之前**（`interactive-mode.js`：`rebindCurrentSession()` 之后才 `renderInitialMessages()`），此刻写进聊天区的行会落在整段历史**上方**——长会话里等于看不见。
2. `notify(info)` → `showStatus`，最后两个子节点正好是上一条状态行时会**就地替换文本**，`/resume` 成功后 pi 自己打的那行 `Resumed session` 正好可能顶掉。
3. 压缩会 `chatContainer.clear()`，通知行随之消失。

**为什么用自定义条目**：`pi.appendEntry` + `pi.registerEntryRenderer` 的组合同时满足四个要求——不进模型上下文、持久化在会话文件、启动时经 `renderInitialMessages()` 渲染、`/resume` 时经 `entry_appended` 立即渲染；文本可被选中复制（命令要能直接粘）。**渲染器必须在扩展工厂加载期注册**：放在 `session_start` 里就错过启动历史回放，提示会静默消失。

**为什么底栏只放最短命令**：`/team resume --all` 永远可执行且会弹可筛选列表；精确到会话号的命令只出现在条目里——窄终端截断后用户会复制到一个坏命令。

**模型侧一次性通知（阶段 4）**：用户先聊两句而不是立刻恢复时，TL 的历史里有团队工具调用与进场通知，而团队提示词不注入（会话不活跃）、退场横幅也不会出现（那个标记只由本进程 teardown 置位）。没有这条通知，TL 会继续以 Team Lead 自居、调用已停用的团队工具或声称成员在跑——与用户刚看到的状态矛盾。

- `customType = "team-session-interrupt-notice"`，`display: false`；**不加入** `TEAM_TRACE_CUSTOM_TYPES`（那会给退场横幅多开一个触发源）。
- `before_agent_start` 优先级链：**退场横幅 → 中断提示 → 恢复横幅 → 进场通知**。退场横幅或中断提示命中时清掉后续标记（`interruptedNoticePending` / `resumedFrom` / `entryNoticeTurnsRemaining`）——两句互相矛盾的状态声明同时进上下文，价格比缺一句更高；进场通知不是标记清理，而是 `decideEntryNotice` 用 `hasResumeBanner` 在本回合抑制（恢复横幅在场则不叠加）。
- 注入三条件同时满足：标记仍在 ∧ 此刻真不活跃 ∧ 历史确有团队痕迹。只搭用户回合边界，不触发回合、不改写系统提示词（否则断缓存前缀）。
- 文案纪律：首行声明来源 + 「不要回复本条」；说明事实（团队会话没在运行、团队工具不可用、现在是普通模式）；给出可执行命令；不写死任何错误字符串（网关与直连报错形态不同）；不做绝对化历史断言（静态守卫按四特征同句扫 `src/prompts/*`）。

### 39.7 生命周期与清点

| 时机 | 动作 |
|---|---|
| `session_start`（reason ∈ {startup, resume}） | 检测 → 写底栏 + 记录条目（同签名去重）；武装/清除 `interruptedNoticePending` |
| `before_agent_start` | 消费一次性标记（一次即清）；底栏提示若仍呈现，本回合摘掉（见下「底栏寿命」） |
| `/team start`、`/team dynamic`、`start_team_session`、`/team resume`（`onSessionStart`） | 清底栏 + 清标记（团队会话已开会/恢复） |
| teardown（`/team stop`、`stop_team_session`，`onSessionEnd`） | 同上 |
| `session_shutdown`（含 `/reload`） | 同上（无团队会话时底栏也可能存在，所以必须无条件清） |
| 检测为空 | 清底栏 + 清标记（顺手清掉上一会话的残留） |

**去重基准是 `buildContextEntries()` 而不是 `getEntries()`**：被压缩挤掉的条目应该允许补写，否则用户在一次压缩之后就再也看不到提示。

**底栏寿命（一次性提醒，用户回合即失效）**：底栏是启动时的提醒，不是常驻徽标。用户开启一轮对话就说明不打算恢复这个团队会话（或已经看过提示），因此 `before_agent_start` 在呈现过之后的第一回合把它摘掉——否则「确实不恢复」的用户除了执行 `/team stop`（会话都没在跑，用户不会想到）或退出 pi 之外没有别的清除通道（`/reload` 会连扩展 UI 状态一起重置，但那是开发动作），提示会永久挂在底栏。实现用模块级「已呈现」标记：呈现点只有 `session_start` 的 `setFooter`，清除统一经 `clearInterruptedHintFooter`；只有确实呈现过才发一次 `setStatus(key, undefined)`（每次调用都触发一次底栏重绘，没有提示的普通回合不该白付一次）。**清除顺序是先清 UI、后复位标记**：`setStatus` 抛错时标记保留，下一回合重试——失败方向必须是「多清一次」，否则这个 bug 会在本进程内永久复发。**呈现方向相反（先置标记、再写 UI）**：pi 的 `setStatus` 先改 footer 状态、再 `requestRender`，渲染抛错时提示其实已经呈现，标记必须是 true 才会被下一回合清掉；两个方向的不对称是故意的，都指向同一个目标——宁可多清一次，不可放弃清。历史里的记录条目保留——那是记录，不是催促（也确实删不掉）。

**记录条目与底栏的分工**：底栏是**启动时刻**的判断结果（呈现与清除都按当次判定，不承诺长期有效），寿命到用户开始新对话为止；记录条目是历史留痕，只做同签名去重、被压缩挤掉后允许补写。

**不设进程级一次性开关**：同一进程内先 `/resume` 到会话 X（提示）、再 `/resume` 到会话 Y（也中断了），一次性开关会让 Y 静默。

### 39.8 失败方向

所有失败都只等于「这次不提示」，绝不阻断启动（`session_start` 抛错会打断 pi 的会话初始化链，因此检测整体包在 `try/catch` 里）：

- 拿不到 pi 会话 id（`--no-session`）→ 整个检测跳过；
- 指针读不到 → 不提示、不扫描；
- 清单读不到/损坏 → 不提示；
- 单个指针解析抛错 → 跳过该指针，其余继续；
- `appendEntry` 抛错 → 会话照常就绪（指针/条目都只是线索）；
- 渲染器拿到不合规数据 → 返回 `undefined`，pi 跳过该条目。

### 39.9 并发与双窗口残余风险

- **同一 pi 会话在两个终端打开**：所有权字段区分不了（会话 id 相同）。已做的是存活探测（`process.kill(pid, 0)` 读清单里的 `memberPids`）→ 只**降级措辞**（加一句「若你还在另一个 pi 窗口中使用，请先确认再恢复」），不做抑制。**误报方向安全（多一句提醒），漏报方向已知**：成员全部休眠时 pid 已从清单删除（决策 #53），探不到就不加那行，但不会因此漏掉提示。
- **不做进程所有权协议**（`ownerPid` + 释放时间戳）：2 个新字段 + 一条 `session_shutdown` 写路径 + 三处清理点；pid 会被复用，要严格还得读进程启动时间（Linux 之外无稳定做法），否则「pid 复用 → 判定仍活着 → 静默漏报」。收益只有一句措辞。
- **`/fork` 出来的会话不提示**：fork 复制了指针但换了 pi 会话 id，两边都提示会诱发双恢复；所有权字段本身也会挡住，显式跳过是双保险。

### 39.10 明确不做

不自动恢复（不替用户启动成员、不弹阻塞确认框）；不新增 `/team setting` 菜单项（会撞决策 #48 的顶层菜单容量阈值，文案已给「忽略即可」）；不为旧会话做启动扫描；不追加「已恢复」的记录条目（底栏不承担长期状态展示，条目文案已自述会过期）；不改 `/team resume` 的匹配与恢复语义。

### 39.11 测试矩阵（摘要）

| 层 | 覆盖 |
|---|---|
| 清单（阶段 1） | 写入 / `/team stop` 后保留 / 跨会话覆盖 / `resetManifestRuntimeContext` 不清 / 无 id 时缺省且不回退 / 旧清单读取；接线级：`session_start` → 清单带 id、shutdown 后再开会话仍带 |
| 指针（阶段 2） | 真实 `SessionManager.appendCustomEntry` 往返（`type:"custom"` + `data`）/ 抛错 fail-open / 空 id no-op / 两形状 / 最新在前去重 / 上限 5 / `v!==1` 丢弃 / `role:"custom"` 与纯文本不误认；四写点各「恰好一条且 sessionId 与会话目录一致」 |
| 判定与文案（阶段 3） | 判定表 5 行 / 指针解析 5 形态（含 32 目录上界、跳过不占配额、命中即停）/ 存活探测 / 文案（命令、未命名团队、3 条上限 + 另有 N 个、存活告警、禁词）/ 签名顺序无关 / NaN 时间 |
| 接线（阶段 3） | startup/resume 提示；`new`/`fork`/`reload`/`-p`/已开会/`stopped`/所有权不匹配 → 零提示；无指针时 `readManifestFile`+`listSessionManifests` **0 次调用**；同签名只写一条 / 压缩挤掉后补写；`appendEntry`/`buildContextEntries` 抛错不影响启动；五处清底栏（团队会话开始 / 结束 / shutdown / 无候选时的残留清理 / 首回合消费）；首回合只清一次、后续回合零额外 `setStatus`；清除抛错时标记保留、下一回合重试；呈现抛错时标记仍置位（下一回合仍能清）；性能护栏（不调全量列表、中位数 < 20 ms） |
| 模型通知（阶段 4） | 首回合注入一次 / 次回合不新增；先 `/team resume` 不注入且清标记；两标记并存只注入退场横幅；无痕迹不注入；痕迹集合未扩项；请求级（真实 AgentSession）注入前 **0 次模型请求** |
| 请求级（阶段 3） | 恢复带指针 + active 清单的会话：**0 次模型请求**、条目落盘、不进下一次出站 `messages`、用户回合后底栏被摘除（真实 runner，含与一次性通知同回合共存） |

### 39.12 发布口径

**发布说明必须包含两句**：

1. 行为变化：再次打开「没执行 `/team stop` 就中断」的 pi 会话时，底部状态栏会出现 `⚠ 团队会话未恢复 — /team resume --all`，会话记录里追加一条带精确命令的提示块；TL 下一回合会被告知「团队会话没有恢复、团队工具当前不可用」；**用户开启下一轮对话后底栏提示自动消失**（记录条目保留）。
2. **升级后请重启 `pi` 进程**——扩展是 TypeScript 源码，`/reload` 能否重新加载改动的 TS 未经本版本验证。

**真机验收（发布前逐项过）**：① `pi --session <中断会话>`（reason `startup`）→ 底栏 + 记录条目可见、命令可直接执行；② 进程内 `/resume` → 同上，条目在历史末尾；③ `/new`、`/fork`、`/reload`、`-p` → 零底栏、零条目、零异常；④ `stopped`、清单缺失、所有权不匹配 → 不提示；⑤ 跨会话迁移：A 中断 → B `/team resume` → 打开 A 不提示；⑥ 无指针旧会话 → 零提示且不读盘；⑦ 同组会话重复启动只有一条记录（压缩掉后会补一条）；⑧ 有存活成员时多一行警告，成员全部休眠时不加该行、也不声称「已停止」；⑨ `-p` 模式下不出现任何提示文本；⑩ TL 第一回合的回复改为「团队会话没有恢复」而不是继续扮演 Team Lead；⑪ 提示出现后随便发一条消息 → 底栏提示消失、记录条目仍在，之后各回合不再出现该底栏提示。

## 40. 等待门控：事件驱动「全员停下」（决策 #57，阶段 1–4）

### 40.1 要解决的问题与「已停」定义

`team_send_and_wait` 与 `wait_and_get_member_status` 过去都靠「连续 4 次 × 3 秒都看到状态表空闲」去抖。状态表的 `idle` 只说明「状态栏看起来空闲」——`agent_end` 之后 pi 还可能退避重试、压缩或续跑（settlement window）。这个窗口既带来 9–12 秒的固定延迟，又只是概率正确：重试退避（默认 2/4/8 秒）的空隙恰好落在采样相位时，工具会在成员仍在工作时返回。

新门控把「不会再自己产出新东西」拆成两路信号，每个成员单独判定：

```
已停 ⇔ 状态表不忙（不是 working / compacting）
      且 运行生命周期已停（!runActive || postAnswerCompaction）
```

- **信号一（主）**：`src/channel/member-run-tracker.ts` 的成员运行生命周期（纯状态：零 import、零 IO、不读时钟、事件路径 O(1) 零分配）。
- **信号二（辅）**：现有 `memberOpsStates`（`working` / `compacting` 算忙）。
- 跟踪器没有记录 = 没有正在进行的运行证据 → `isQuiescent` 为 true（状态表仍是另一路证据）。

### 40.2 运行生命周期：`agent_end` vs `agent_settled`

| 事件 | `runActive` | `awaitingContinuation` | `postAnswerCompaction` | 说明 |
|---|---|---|---|---|
| `agent_start` | true | false | false | 新回合（含重试 / 续跑）开始 |
| `agent_end` | **true（刻意冗余）** | true | false | 本轮结束，但结算窗口可能还有重试 / 压缩 / 续跑；漏收 `agent_start` 时也不把「正在跑」误判成「已停」 |
| `agent_settled` | false | false | false | 整轮彻底跑完（pi 在 run 的 finally 发出） |
| `compaction_start{reason:"threshold"}` 且 `awaitingContinuation` | 不变 | 不变 | **true** | 已交回答、只剩回合后的上下文整理 → 算已停 |
| `compaction_start`（其它 reason / 回合内） | 不变 | 不变 | 不变 | 仍算在跑 |
| `compaction_end` | 不变 | 不变 | false | 压缩结束，回到等待 settle |
| `process_exit` / `process_error` | false | false | false | 进程没了，settle 可能永远不会来 |

映射表由 `src/channel/member-run-tracker.test.ts` 逐行锁定（含「漏收 `agent_start` 不误判」「回合内压缩不豁免」「`overflow` / `manual` 不豁免」「`compaction_end` 无标记时同引用」）。订阅回调只在「已停」值翻转时触发；订阅者抛错被隔离（N4），嵌套通知在当前轮结束后补发一轮。

### 40.3 阈值压缩豁免（D1）

`agent_end` 之后、`reason === "threshold"` 的压缩是 pi 在回合结束后整理上下文，固定以 `willRetry=false` 调用：**压缩本身不会重跑本轮**。若把它算作「还在工作」，重上下文成员会从「等 12 秒」退化成「等一分钟」。**豁免成立的前提**是没有排队中的 follow-up——本仓用 `followUp` 派发，压缩结束后 pi 会继续处理排队消息、成员重新进入运行，见 §40.10 第 7 条。

保守边界：只豁免 `threshold`。`overflow`（可能重跑本轮产出真答案）与 `manual`（手动压缩）一律仍算在跑；回合内的 `threshold` 压缩也不豁免。将来 pi 若改变语义，最坏结果是「多等」（安全方向），见 40.10 的升级检查项。

### 40.4 门控流程与代回复取用点

`src/channel/quiescence-gate.ts` 的 `waitForQuiescence(memberOpsStates, signal, deadlineMs, options?)`：

1. 订阅「已停」翻转，**立即判定一次**；
2. 每次翻转立即重判；
3. 每 `QUIESCENCE_RECHECK_MS = 1000` 做一次兜底复查（只防漏事件，不承担正确性）；
4. 状态已非活跃、运行仍标记活跃超过 `QUIESCENCE_PROBE_AFTER_MS = 5000` → 探针（40.5）；
5. deadline 到期 → `{timedOut, stuckMembers, elapsedMs}` 诊断；
6. 所有结算路径都清定时器、退订（幂等；定时器 `unref()`，Esc 中断不持事件循环）。`options.immediateOnly` = 共享预算已耗尽时只判一次、不订阅、不建定时器。

`team_send_and_wait` 的完整顺序（`waitWithAllIdleCheck`）：

```
注册 corrId → 入队
→ beginWait（S3 缓冲）
→ 计算本次等待的唯一总预算（第一个 await 之前）
→ 排空消息队列（任务确实派发出去了）
→ 门控（waitForAllMembersStopped）
→ 再排空一次队列（回复入账）
→ endWait（finally）
→ drain S3 缓冲 / 取用代回复 / 清 corrId / 拼结果
```

**代回复取用点**：门控正常打开（非超时）时，对未回复目标调用 `flushAutoReply(name)`（`index.ts` 实现：有**待发**定时器且最后一段 assistant 文本非空才返回文本，并取消定时器）。取用前比对 `lastPendingCorrId.get(to) === 本次 corrId`——同一成员被并发派发新任务时，旧任务的定时器文本不算本次答复。结果渲染为 `[name reply] <文本>`，与正常回复同格式、不进入 partial。超时分支不取用（成员可能仍在跑，那段文本不是最终答案）。空文本不产生回复（不凭空造占位内容）。

### 40.5 探针兜底

只在「状态表已非活跃、运行仍标记活跃超过 5 秒」时向该成员询问一次 `get_state`（每个卡住窗口最多一次；成员转忙后窗口作废、重新计时，同一等待内可以再问一次；抛错按「无法确认」处理）：

| 探针结果 | 判定 |
|---|---|
| 句柄不存在 / 非 `running`（stopped / error） | 已停 |
| `isStreaming` / `isCompacting` 为真，或 `pendingMessageCount > 0` | 仍在跑（与闲置释放 `idle-release` 三项同口径） |
| 三项全清 | 已停 |
| 查询失败 / 版本缺 `pendingMessageCount` | 无法确认 → 继续等（预算兜底） |

判定实现在 `src/channel/quiescence-gate.ts` 的 `decideProbeStopped`（纯函数，矩阵测试）。探针确认后只在**本次等待**内释放该成员，不改写跟踪器状态。若探针说「没在跑」之后成员又开始新回合（状态表转忙），旧的释放标记作废，不会提前放行。

### 40.6 延迟预算与验收口径（D4）

- 最后一名成员真正停下（settle / 进程退出 / 阈值压缩）→ 工具返回：**中位 < 100 ms**；
- 仅事件缺失、走探针的异常分支允许秒级：探针门限 5 秒 + 1 秒复查节奏，**< 6 秒**；
- 以上均不含模型时延，也不含「成员本来就在干活」的时间；
- 实测方法：真实会话中观察「最后一名成员 settle → 工具返回」的耗时；探针分支可人为构造（不喂 `agent_settled`）。

### 40.7 单一总预算与失败方向

pre-gate drain、门控、post-gate drain 共用**一份** `waitTimeoutMinutes`（默认 15 分钟，0 = 不限）：在第一个 `await` 前算一次 deadline，后续只消费剩余时间（最坏不再是 3× 预算）。

- 队列处理器挂死：`drainQueueWithBudget` 按剩余预算 race 一个 unref 定时器，超时只放弃等待，不取消底层 drain；
- 预算耗尽：门控 `immediateOnly` 只判一次并返回 `timedOut` 诊断；post-drain 不再等待；
- `getSettings` 抛错：预算读取在 `try` 内，`finally` 仍执行 `endWait`（`tlWaitGate` 计数不泄漏），异常继续向上传播。

### 40.8 两个等待工具同一门控（D2）

`team_send_and_wait` 与 `wait_and_get_member_status` 都调用 `waitForAllMembersStopped`：注入 `quiescence` 时走新门控，未注入时保持旧 4×3s 轮询（既有 30 处 `WAIT_IDLE_*` 用例锁定兜底路径不退化）。`wait_and_get_member_status` 的快速通道改为「状态表不忙 **且** 全员已停」才跳过等待。

接线：`index.ts` 创建进程级跟踪器；`member-lifecycle.ts` 在主事件处理器**之后**追加第二个 `handle.onEvent` 观察者（`onMemberRawEvent`；主处理器每个分支都可能提前 return，内插桩容易漏）；`index.ts` 注入 `quiescence`（探针用 `queryMemberRuntimeState`）与 `flushAutoReply`；`/team stop`、session end、`session_shutdown` 清空跟踪表。

### 40.9 阶段 3 口径：willRetry / 空文本 / 未回复文案

- `agent_end{willRetry:true}` **不排**代回复（`shouldScheduleAutoReply` 纯函数）：此时最后一段文本是错误响应，pi 会退避重跑本轮；下一次成功回合的 `agent_end` 重新判定。
- 代回复文本必须非空（`hasAutoReplyText`，两处判空共用：event-handler 的定时器与 index 的 `flushAutoReply`）。空白/缺失文本不产生回复、不造占位文案，由「未收到回复」如实呈现。
- `⚠ 未收到回复` 前缀保留（模型识别失败形态与既有断言依赖），括号原因由 `describeUnrepliedReason(state, timedOut)` 决定：
  - 超时优先：「等待超时，成员仍在运行」（即使目标成员瞬时 idle/crashed，本次等待确实超时了）；
  - 非超时 + `working`/`compacting`（门控后 post-drain 又派发）：「成员仍在运行」，不谎称超时；
  - `idle`：「成员已结束但未通过 team_send_message 回复，可用 get_member_log 查看」；
  - `crashed` / `stopped` / 无状态：保留「成员可能已停止或崩溃」。

### 40.10 已知限制与升级检查项

**已知限制**：

1. 只消除「全员停下之后多等」的延迟；成员真正在干活的时间不受影响。
2. 等待窗口缩短后，等待期到达的旁路消息可能不再并入本次结果，改走「下一回合可见」（内容不丢）；需要窗口内投递时用 `get_member_log`。
3. 手动压缩（浮窗 ctrl+o）不进入跟踪器：等待中恰逢手动压缩可能提前返回，随后派发被 pi 拒绝时走既有拒收分支纠正（与旧实现同级风险）。
4. 批压缩屏障仍是 1 秒轮询（发生在等待之前，量级 ≤1 秒），本方案不动。
5. 成员持续互发消息时「全员停下」本来就可能不出现——这是语义，不是缺陷。
6. 超时诊断中的原因按 `timedOut` 优先用运行措辞：超时的确切责任成员见同一结果末尾的卡死名单。
7. **阈值压缩豁免的前提与 follow-up 排队**：豁免只保证「压缩本身不重跑本轮」。若压缩结束时 pi 侧还有排队中的 follow-up（本仓派发用 `streamingBehavior:"followUp"`），压缩结束后会继续处理这些消息（`agent.continue`），成员重新进入 `working`。门控可能在该续跑开始前放行：目标成员尚未回复时结果按 partial 呈现（未回复原因可能显示「已结束」），续跑产生的回复随后到达（下一回合可见），内容不丢；如需等该续跑，重新派发一次 `team_send_and_wait`。

**升级检查项（peerDep 升级时复核）**：

1. `compaction_start` 的 `reason` 仍为 `"threshold" | "overflow" | "manual"`，且阈值压缩仍不续跑（当前 1.8.0 / 0.83.0 均为 `_runAutoCompaction("threshold", false)`）。若语义变化：最坏是提前返回，需要把阈值压缩从豁免名单移除。
2. `agent_settled` 仍在 run 的 finally 发出，且经 RPC 原样转发（否则门控退化到 1 秒复查 + 探针，仍能工作但延迟上升到 ~5 秒）。
3. `agent_end` 仍携带 `willRetry`（阶段 3 守卫依赖它；缺失时等价于 `false`，会在重试退避期间错误代回复）。
4. `get_state` 仍返回 `isStreaming` / `isCompacting` / `pendingMessageCount`（探针三条件；缺字段 = 无法确认，会持续等到预算）。

### 40.11 测试与覆盖说明

- `member-run-tracker.test.ts`：事件映射矩阵、漏收 `agent_start`、回合内/overflow/manual 不豁免、清理、订阅仅翻转回调（含提错隔离、嵌套通知）、stats 原型安全、纯模块纪律；
- `quiescence-gate.test.ts`：立即放行、状态表 idle 但运行活跃、阈值/溢出压缩、崩溃/停止、预算诊断、探针四态与作废、unref/退订、三条件矩阵、`immediateOnly`；
- `tl-tools.test.ts`：门控优先、旧路径 4×3s 回归锁、drain 前后顺序、代回复取用/值比对/超时不取、预算共享与耗尽、`wait_and_get_member_status` 同门控、未回复文案矩阵；
- `event-handler.test.ts`：`willRetry` 守卫、重试成功用真答案、空文本不代回复；
- `index.test.ts`：跟踪器与探针生产接线（`agent_start → agent_settled`、真实 `get_state`、非 running 句柄）、空文本不凭空造回答。

**覆盖说明（不得省略）**：既有 5 个测试文件里 30 处 `WAIT_IDLE_*` 用例走的是「未注入信号」的兜底路径——它们保持绿只证明**旧路径没退化**，不证明生产路径。生产路径由门控用例 + 两条接线用例覆盖。

## 41. 团队会话允许 TL 使用 codemode（决策 #58）

**需求**：团队会话期间 TL 无法调用 `codemode`（pi 内置的 JS 脚本工具）——两个阶段的白名单都没有它，`tool_call` 守卫直接 block。用户裁决：**设计阶段与执行阶段都允许**（动态团队的设计阶段同样放行）。

### 41.1 为什么安全：嵌套调用走同一批 `tool_call` 处理器

codemode 的每次 `tools.<name>()` 都不自己执行工具，而是调用 `ctx.executeTool()`（`dist/extensions/codemode/execute.js`）。pi 的 `ExtensionToolContext.executeTool()` 文档与实现都写明它经过「same validation, hooks, and permission checks as model-issued calls」：

- `AgentSession._executeNestedToolCall()` 用 `runToolCall(..., beforeToolCall: (context) => this._beforeToolCall(context, parentId))` 执行嵌套调用，`_beforeToolCall` 就是 `tool_call` 事件的派发点（`dist/core/agent-session.js`）。
- `dist/core/nested-tool-calls.js` 与 `dist/extensions/codemode/tool.js` 的注释同样明写：嵌套调用「emits `tool_execution_*` events with `parentToolCallId`」「`tool_call`/`tool_result` hooks … apply exactly as for direct calls」。
- **拦截的两层语义（不要混写）**：
  - 扩展 API 层：被 block 时 `executeTool` **不 reject**，返回 `isError: true` + 拦截文案（契约：unknown tools / validation errors / blocked calls 均以此形态返回）。
  - 脚本层：codemode 的 `toScriptValue()` 把 `isError` 转成脚本内 **抛错**（`dist/extensions/codemode/execute.js`）——未捕获即中断整个脚本（已执行的调用不回滚）。需要「被拦后继续」时只能由脚本自己 `try/catch` 或 `Promise.allSettled`。

因此白名单对嵌套调用**逐个**生效：

| 脚本里的调用 | 设计阶段 | 执行阶段 |
|---|---|---|
| `tools.read`（含非 `.md`） | 放行（计入 read 软提醒节奏 4） | 放行（计入派发预算） |
| `tools.bash` | ❌ 白名单拦截 | 放行 |
| `tools.edit` | ❌ 拦截（`edit` 不在设计阶段白名单） | ❌ 拦截（仅 `.md`） |
| `tools.write`（非 `.md`） | ❌ 拦截（设计阶段只允许写 `.md`） | ❌ 拦截（仅 `.md`） |
| `tools.write`（`.shared-context.md`） | ❌ 重定向到 `write_shared_context` | 同左 |
| `tools.ctx_execute` / `mcp` | ❌ 拦截 | ❌ 拦截 |
| `tools.team({action,args})`（网关形态） | 同直接调用（解析 → 白名单 → 授权） | 同左 |

沙箱本身没有 fs / 网络 / 定时器，脚本也不能再启动别的脚本（pi 的 `codemode` 文档明写）。所以放行 codemode **不新增能力**，只是把「本阶段已允许的工具」按脚本组合（过滤/汇总输出、`Promise.allSettled` 并发以减少往返）。

范围：这条规则只影响 `origin: "user"` 会话（`/team start`、`/team dynamic`）——agent 自主会话（ADR-0003）一直早退旁路白名单，codemode 在那里本来就是放开的。

**实测（一次性验证，不入仓库测试）**：在 1.8.0 的真实 `AgentSession` + 假 provider 里加载**真实 `codemode` 工具**，并注册一个与团队守卫同机制的 `tool_call` 处理器（拦 `bash`、放行 `read`）：顶层 `codemode` 事件 `parentToolCallId` 为空；嵌套 `bash` / `read` 事件带 `parentToolCallId`；脚本内 `tools.bash` 被拦后**在脚本里抛错**、命令确实未执行（标记文件不存在），`tools.read` 正常返回文件正文。同一管线另用 stub 工具复验过。仓库 devDependency 是 pi 0.83.0（无 codemode、无 `ctx.executeTool`），所以这条行为由运行时 pi（1.7+ 均有该机制；运行验证在 1.8.0）提供；仓库测试只能在处理器层锁定「内层调用与直接调用同等判定」。

### 41.2 与 TL 亲自分析限制的关系

- `codemode` **不**进 `MANAGEMENT_TOOLS`：脚本里读代码/跑命令就是「亲自分析」，与直接调用同等消耗每回合预算。
- 嵌套调用本身也逐次计数（`tool_call` 处理器对每个嵌套调用都会执行），所以「一个脚本」不会变成一次性的免检通道；设计阶段的 read 软提醒同理（每 4 次非 `.md` read 拦一次）。**脚本内的软提醒有差异**：被拦的嵌套 read 在脚本里是抛错并中断脚本，「再次调用即放行」需要重跑脚本或在脚本内重试，不是同一脚本内的自动续跑（见 §41.1 两层语义）。
- 派发（`team_send_and_wait`，包括在脚本内调用）后照常解锁——解锁通道不因 codemode 变窄。

### 41.3 提示词

- **设计阶段提示词**（`src/prompts/dynamic-mode.ts`）：「你只能做的操作」清单**逐条**列举本阶段允许的工具，漏掉一个仍在白名单里的工具会让提示词与运行时不符（决策 #48 的「提示词说的 = 运行时做的」）。因此加一行 `✅ codemode — 写 JS 脚本调用本阶段已允许的工具（过滤/汇总输出、减少往返；被拦的调用会抛错，未捕获即中断整个脚本）。脚本只用于编排与过滤，不是绕过本阶段限制或批量分析代码的通道：脚本里每次工具调用都走同一份白名单，tools.bash / tools.edit / tools.write（非 .md）照样被拦，脚本绕不过本阶段的限制。`
  - **不把「批量 read」当卖点**（独立复核修正）：那正是 read 软限制要抑制的行为，而且脚本内第 4 次 read 会被拦并抛错中断脚本——写了也是错。脚本的定位是「过滤/汇总已允许工具的产出」与「减少往返」，不是扩大读取面。
  - **休眠句保留**：「你的代码能力在此阶段处于休眠状态——你不能分析或修改项目代码」是阶段意图（分析留给执行阶段的 Member），不改写；新行用「不是批量分析代码的通道」与它对齐，而不是把休眠句改成「可以只读查证」。
- **执行阶段提示词不加**：该段不列举通用工具（`read`/`bash`/`ctx_search` 同样不列举），发现性由 pi 的工具声明自身承担；也不在提示词里推广脚本化分析——那会与「铁律：不做 Member 能做的事」冲突。

### 41.4 已知边界

1. `models.classify` / `models.generateImages` 不经工具调用，白名单管不到（它们只把脚本提供的内容发往已配置凭证的 provider，不读写项目文件）。在意这类出网需另行设计，本决策未做。
2. **codemode 需在 pi 侧启用**（`~/.pi/agent/settings.json` 的 `defaultTools` 加入 `codemode`，或启动时 `--tools +codemode`）；未启用时工具根本不在工具面上，白名单条目惰性无行为——放行不等于自动开启。
3. **代价面**：codemode 自身的输出预算（pi 的 `max_output_tokens`，默认 10000）与本扩展的工具结果预算（决策 #55）无关——两者互不替代。另有**声明体积**：1.8.0 实测 codemode 的工具描述 1406 字符（`codemode.mode:"on"` 时还会把已声明工具的脚本调用说明并入描述，`codemode.inlineBudget` 默认 3000 token 估计）——团队会话本就长，本决策未为此做取舍。
4. 网关形态（决策 #54）下脚本内调团队工具必须写 `tools.team({ action, args })`；网关的解析/授权在 `tool_call` 处理器里执行，与直接调用完全同一条路径（网关内部用 `def.execute()` 直接执行目标，不经 `ctx.executeTool`，不会二次计数）。
5. **`codemode.mode: "only"`**：其他工具不再直接声明，团队工具只能经脚本调用（`tools.team(...)`）。白名单判定不变；且 `recordDispatch()` 在 `tool_call` 处理器里先于白名单判定执行，所以脚本内调 `team_send_and_wait` 同样能解锁派发前预算。
6. 旧运行时（pi 0.83.0）没有 codemode，白名单条目惰性无行为；机制本身在 pi 1.7.0 已存在（`dist/extensions/codemode`、`executeTool`、`parentToolCallId` 均有，能力盘查），运行验证在 1.8.0 完成。

### 41.5 测试

- `src/index.test.ts`「codemode in the team whitelist (decision #58)」6 例：两阶段放行；执行阶段嵌套调用逐条判定（`read`/`bash`/`write(.md)` 放行，`ctx_execute`/非 `.md` 写入/`.shared-context.md` 拦截）；预算消耗与 sticky；设计阶段嵌套 `bash`/`edit`/非 `.md` 写入仍被拦；设计阶段嵌套 `read` 计入软提醒节奏。
  - **覆盖结构（独立复核修正，不得高估）**：删掉两条 `"codemode",` 后实测 **3 红 3 绿**——红的是「执行阶段放行」「预算消耗」「设计阶段放行」，随白名单条目变化；绿的三例锁的是「处理器不因 `parentToolCallId` 区别对待」这一不变式（与条目无关）。**pi 层路由（嵌套调用是否真走 `tool_call`）没有任何仓库测试能覆盖**（devDep 0.83.0 无此管线），只能靠 §41.1 的一次性探针与 dist 实读。
- `src/session/tl-read-guard.test.ts`：豁免矩阵新增用例锁定「codemode 不豁免、派发后解锁」。
- `src/prompts/dynamic-mode.test.ts`：设计阶段「你只能做的操作」清单含 `✅ codemode`、嵌套白名单说明、抛错说明，并以负例锁定「不得写批量 read」。


## 42. 架构守卫与类型债棘轮（阶段 7）

阶段 7 把重构后的结构约束固化为自动测试；业务行为、文案、提示词与协议时序零变化。CI（`.github/workflows/ci.yml`）依次运行 `npm run typecheck`、`npm run check:goal-reminder`、`npm test`。

### 42.1 依赖边界守卫（`src/static-scan-boundary.test.ts`）

- 扫描范围：生产源码 `index.ts`、`member.ts`、`src/**/*.ts`（排除 `*.test.ts`、`src/test/**`）；使用 TypeScript AST 解析相对路径的静态 import/export、动态 import 与 import type。
- `import type`、全 `type` 命名导入、`export type` 记为类型边，其余为运行时值边；Tarjan SCC 断言运行时图环 = 0、全图（值+类型）SCC = 0。
- 关键禁止边：
  - `settings` 不依赖 `channel`/`process`/`ui`/`tools` 的运行时实现；
  - 纯状态模块（`channel/message-coalescer.ts`、`activity-tracker.ts`、`member-run-tracker.ts`、`quiescence-gate.ts`、`message-queue.ts`、`response-waiter.ts`、`tl-wait-gate.ts`）不依赖 `process/member-process`；
  - `session` 不依赖 `tools/*` 实现；例外仅为已记录的 `src/session/teardown.ts` 导入 `src/tools/goal-tools.ts` 的 `resetGoal`（按文件对+符号精确放行；消除后删除例外并收紧为 0）；session 仅可引用工具名常量叶子（`tool-names.ts`、`team-name-tool-names.ts`、`agent-session-tool-names.ts`、`team-gateway-names.ts`）；
  - `tools`/`setup` 不依赖 `commands`；
  - `sync` 不依赖 `ui` 的运行时值（type-only 边允许）。
- 叶子/纯状态模块（`src/shared/*` 等显式清单）不得引用 `fs`/`fs/promises`/`child_process`；唯一白名单例外是 `src/shared/atomic-file.ts`（共享原子写原语）；`static-scan-child-process.test.ts` 继续守卫全局 `child_process` 白名单。
- 负例夹具锁定：人为新增运行时环/类型环、逐类禁止边、叶子 I/O 引用均使扫描结果非空（守卫真实可红）；测试同时验证白名单路径存在且非空壳。

### 42.2 类型债棘轮（`src/type-debt.test.ts`）

- 口径写入测试注释：生产源码范围排除测试目录；`any` 使用 TypeScript AST `AnyKeyword` 计数（不含注释/字符串）；`as unknown as`/`catch (...: any)`/`@ts-ignore`/`@ts-expect-error` 使用固定正则原始扫描（宁可误报不漏报）。
- 当前唯一豁免：`src/tools/tl-tools.ts`（2 处）与 `member.ts`（1 处）的 TypeBox 运行时 schema 边界，均带理由注释；总 any 数精确为 3。白名单按文件精确计数，新增或减少都需同步更新（只降不升）；其余三类要求 0 处。
- 负例夹具证明新增任一类型债（或在白名单文件多一处 any）立即变红；`*.test.ts` 与 `src/test/**` 豁免。

### 42.3 拆分后的门面与单一状态所有权

- `index.ts` 保留组合根与 `pi.on` 顺序；网关、成员运行时、总览、会话生命周期与工具调用守卫装配在 `src/setup/*`；提示词模板在 `src/prompts/definition-mode.ts`，历史痕迹检测在 `src/session/team-traces.ts`。
- `tools/tl-tools.ts` 保留工具注册/DI 门面与旧导出；参数解析、启动附注、回复预算、等待门控/execute 编排、批屏障分别在 `tools/{task-args,start-annotations,reply-budget,send-and-wait,batch-compaction}.ts`；`SendAndWaitCtx` 定义在 `batch-compaction.ts` 以避免与 `send-and-wait.ts` 的类型环。
- `channel/event-handler.ts` 保留事件处理门面与旧导出；辅助逻辑在 `channel/{dedup,team-message-tag,auto-reply,prompt-dispatch,compaction-cleanup,send-to-member}.ts`。
- `ui/member-inspector-state.ts` 保留状态类 `MemberInspectorState` 与门面再导出；算法在 `ui/{text-wrap,live-message,session-chain,body-builder}.ts`。
- `tools/goal-tools.ts` 的 15+ 模块级状态与定时器保持单一所有者；仅无状态提醒纯函数拆到 `tools/goal-pure.ts`；`scripts/check-goal-reminder.mjs` 合并扫描两模块，检查项与负例强度不变。
- `tools/team-gateway-names.ts` 承载 `TEAM_GATEWAY`/`TEAM_MODE_SNAPSHOT` 常量叶子，`team-gateway.ts` 再导出兼容，`session/team-traces.ts` 不再依赖工具实现模块。
- `setting-handler.ts` / `member-inspector.ts` 的交互与文案密集，按方案列为可选未拆分项（未改变行为/文案/菜单顺序）。
