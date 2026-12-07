import type { TeamSettings } from "../settings/settings";
import { resolveIdleRelease } from "../settings/resolve-idle-release";
import { idleReleaseDebug, isIdleReleaseDebugEnabled } from "./idle-release-debug";
import type { MemberOperationalState } from "../session/context";
import type { MemberProcessHandle, StopOutcome } from "./member-process";
import type { RuntimeProbe } from "./member-session";
import { MAX_WAKE_FAILURES, type MemberSleepRegistry } from "./member-sleep";

export type { ReleaseOutcome } from "./member-sleep";

/**
 * 闲置成员自动释放（方案 §3.1 / §3.2；决策 #53）。
 *
 * 职责：判断「这个成员现在可以安全释放」并安全地把它停掉。
 * 默认开启 + 30 分钟（阶段 3）；关闭后不探测、不发 RPC、不发消息，行为与升级前一致。
 *
 * 两条硬纪律：
 *  1. **失败方向一律「不释放」**。任何一条件无法确认（探测失败、依赖未接线、
 *     版本缺字段）都跳过本轮，下一轮（60 秒后）再试。
 *  2. **必须观察到退出事件**才允许标记休眠。旧 `stop()` 的超时分支会先发
 *     SIGKILL 再无条件清空 pid，此时进程可能仍在退出；据此标记休眠会让下一次
 *     派发在旧进程还活着时再起一个（双写者）。
 */

/** 一次扫描的成员视图（由 index.ts 从 TeamSessionState 派生）。 */
export interface IdleReleaseSession {
  active: boolean;
  sessionId?: string;
  /** 当前团队名册（成员名）。 */
  members: string[];
}

export interface IdleReleaseDeps {
  now?: () => number;
  timer?: { setInterval: typeof setInterval; clearInterval: typeof clearInterval };
  /** 扫描周期（默认 60_000：最多晚 1 分钟触发，成本恒定，测试可控）。 */
  pollMs?: number;
  getSession: () => IdleReleaseSession;
  getSettings: () => TeamSettings;
  getHandle: (name: string) => MemberProcessHandle | undefined;
  memberOpsStates: Map<string, MemberOperationalState>;
  lastPendingCorrId: Map<string, string>;
  /**
   * 合并桶只读查询。缺省 = 无法确认 → 不释放（保守方向；生产恒接线）。
   */
  coalescer?: { has(name: string): boolean };
  /**
   * 压缩积压与在飞租约只读查询。缺省 = 无法确认 → 不释放。
   * 释放绝不清空非空 pending（那会把压缩后待补发的消息当垃圾丢掉）。
   */
  autoCompact?: {
    hasInFlightCompaction(name: string): boolean;
    pendingCount(name: string): number;
  };
  /** `team_send_and_wait` 等待在飞查询。缺省 = 无法确认 → 不释放。 */
  tlWaitGate?: { isWaitActive(): boolean };
  registry: MemberSleepRegistry;
  /** 权威探测（生产 = member-session 的 queryMemberRuntimeState）。 */
  probe: (handle: MemberProcessHandle) => Promise<RuntimeProbe | null>;
  /** TL 可见通知（team-route）。成功路径零调用。 */
  notifyTl: (text: string) => void;
  /** 用户可见浮动提示（首次休眠、版本不支持提示；无 UI 环境 fail-open）。 */
  notifyUser: (text: string) => void;
  /** 清单：清掉该成员的 pid，保留在已启动名册（/team resume 仍会重启）。 */
  markManifestReleased: (name: string) => void;
  /** 显示层刷新（状态栏/浮窗）。 */
  onReleased: (name: string) => void;
}

export interface IdleScanResult {
  released: string[];
  skipped: Array<{ name: string; reason: string }>;
}

export interface IdleReleaseService {
  /** 启动周期性扫描（幂等；会话开始钩子调用）。关闭开关时定时器照样存在但空转。 */
  start(): void;
  /** 停止扫描（幂等；会话结束/关闭钩子调用）。也会中止在飞扫描的后续判定。 */
  stop(): void;
  /** 立即扫描一轮（测试与手动入口）。 */
  runOnce(now?: number): Promise<IdleScanResult>;
  /**
   * 事件驱动的空闲计时（前置修正，阶段 2）：
   *  - `agent_end` → 从此刻重新计时空闲（回合真的结束了）；
   *  - 其它任何成员事件（agent_start / tool / message / compaction / 进程事件）
   *    → 清零。
   * 为什么必须事件驱动：只靠 60s 扫描盖章时，「空闲超阈值 → 短任务 → 下一次扫描」
   * 之间若没有扫描，旧起点不会被清，扫描会立刻把刚干完活的成员释放掉。
   * 扫描时的盖章保留为兜底（成员启动后从不产生事件也能计时）。
   */
  onMemberEvent(name: string, event: any): void;
}

/** 退出码 0（正常收尾）或 143（128+SIGTERM 的 shell 约定）视为正常退出。 */
const NORMAL_EXIT_CODES = new Set([0, 143]);

/**
 * 真正代表「成员在干活」的事件类型（白名单）。
 *
 * 不能用「除 agent_end 外全部清零」的黑名单：成员 pi 在被安装的扩展影响下会周期性发出
 * 非活动事件，实测 `extension_ui_request` 约每 2 秒一次（全局扩展的状态查询），状态栏/浮窗
 * 还会产生 `response`（get_session_stats / get_messages）。把这类事件当活动清零，
 * `idleSince` 会被每秒级重置，阈值永远达不到——症状就是「到时间也不自动休眠」。
 * 未知事件一律忽略：真正的误判由释放前的 ops/probe 双闸门兼底。
 */
const ACTIVITY_EVENT_TYPES = new Set([
  "agent_start",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "compaction_start",
  "compaction_started",
  "compaction_end",
  "auto_retry_start",
  "auto_retry_end",
  "queue_update",
  "user_bash",
  "process_started",
  "process_exit",
  "process_error",
]);

/**
 * 「这次停止是否是正常收尾」：本次 stop 发的 SIGTERM/SIGKILL 也算正常。
 * 已知限制（方案 §6.3）：外部 SIGKILL（如系统 OOM）与本次升级的 SIGKILL 不可区分，
 * 会被当作正常休眠——概率极低，影响仅少一条崩溃通知。
 */
function isNormalExit(outcome: StopOutcome): boolean {
  if (outcome.exitSignal === "SIGTERM" || outcome.exitSignal === "SIGKILL") return true;
  return outcome.exitCode !== null && NORMAL_EXIT_CODES.has(outcome.exitCode);
}

export function createIdleReleaseService(deps: IdleReleaseDeps): IdleReleaseService {
  const pollMs = deps.pollMs ?? 60_000;
  const timerApi = deps.timer ?? { setInterval, clearInterval };

  let timerHandle: ReturnType<typeof setInterval> | null = null;
  let scanning = false;
  /** stop()/start() 递增：在飞扫描在 await 边界发现变化就放弃（会话已切换/结束）。 */
  let epoch = 0;

  /** 首次休眠的用户提示：每会话一次（会话标识变化则重新允许）。 */
  let releaseNoticeSessionId: string | null | undefined;
  /** 「当前 pi 版本无法确认排队任务」提示：每会话一次。 */
  let probeUnsupportedNotifiedForSession: string | null | undefined;

  const warn = (message: string): void => {
    try {
      console.warn(`[top-notch-team] idle-release: ${message}`);
    } catch {
      /* fail-open */
    }
  };

  const safe = (fn: () => void): void => {
    try {
      fn();
    } catch {
      /* 观察者/通知异常绝不中断释放流程 */
    }
  };

  function sessionStillCurrent(capturedSessionId: string | undefined, capturedEpoch: number): boolean {
    if (capturedEpoch !== epoch) return false;
    try {
      const session = deps.getSession();
      return session.active && session.sessionId === capturedSessionId;
    } catch {
      return false;
    }
  }

  /**
   * 同步前置条件（方案附录 C 第 1–11 条）。不插 await：读到的值即刻用于决策。
   * 返回 `{ reason }` = 跳过；返回 `{ handle }` = 通过（并直接把句柄交给调用方，
   * 避免二次查找与「两处判定」的读起来不一致）。
   */
  function checkSyncConditions(
    name: string,
    now: number,
    idleMinutes: number
  ): { reason: string } | { handle: MemberProcessHandle } {
    const handle = deps.getHandle(name);
    if (!handle) return { reason: "no-handle" };
    // 物理事实：句柄必须真的在运行（休眠登记残留不算）。
    if (deps.registry.disposition(name, handle) !== "running") return { reason: "not-running" };
    if (deps.memberOpsStates.get(name) !== "idle") return { reason: "not-idle" };
    if (deps.lastPendingCorrId.has(name)) return { reason: "pending-response" };
    if (!deps.coalescer) return { reason: "coalescing-unknown" };
    if (deps.coalescer.has(name)) return { reason: "coalescing-pending" };
    if (!deps.autoCompact) return { reason: "compaction-unknown" };
    if (deps.autoCompact.hasInFlightCompaction(name)) return { reason: "compaction-in-flight" };
    if (deps.autoCompact.pendingCount(name) > 0) return { reason: "compaction-pending" };
    if (!deps.tlWaitGate) return { reason: "wait-gate-unknown" };
    if (deps.tlWaitGate.isWaitActive()) return { reason: "wait-in-flight" };
    if (deps.registry.wakeFailures(name) >= MAX_WAKE_FAILURES) {
      return { reason: "wake-failures-exhausted" };
    }
    const since = deps.registry.idleSince(name);
    if (since === undefined) return { reason: "idle-untracked" };
    if (now - since < idleMinutes * 60_000) return { reason: "idle-below-threshold" };
    return { handle };
  }

  /** 探测后复检：只查可以被外部改动打破的条件（句柄/状态/在途工作）。 */
  function checkPostProbeConditions(name: string): string | undefined {
    const handle = deps.getHandle(name);
    if (!handle) return "not-idle-anymore";
    if (deps.registry.disposition(name, handle) !== "running") return "not-idle-anymore";
    if (deps.memberOpsStates.get(name) !== "idle") return "not-idle-anymore";
    if (deps.lastPendingCorrId.has(name)) return "not-idle-anymore";
    if (!deps.coalescer || !deps.autoCompact || !deps.tlWaitGate) return "not-idle-anymore";
    if (deps.coalescer.has(name)) return "not-idle-anymore";
    if (deps.autoCompact.hasInFlightCompaction(name)) return "not-idle-anymore";
    if (deps.autoCompact.pendingCount(name) > 0) return "not-idle-anymore";
    if (deps.tlWaitGate.isWaitActive()) return "not-idle-anymore";
    return undefined;
  }

  async function releaseOne(
    name: string,
    handle: MemberProcessHandle,
    probe: RuntimeProbe,
    now: number,
    capturedSessionId: string | undefined,
    capturedEpoch: number
  ): Promise<{ released: boolean; reason?: string }> {
    if (!deps.registry.beginRelease(name)) return { released: false, reason: "release-in-flight" };

    let outcome: StopOutcome;
    try {
      // 刻意用句柄 stop()，不用 manager.stop()：后者在真正停进程前就把操作状态写成
      // stopped，释放窗口内真崩溃会被误当成正常停止（方案 §4.3）。
      outcome = await handle.stop();
    } catch (err) {
      deps.registry.finishRelease(name, { released: false, reason: "exit-unconfirmed" });
      warn(
        `成员 "${name}" 停止请求抛错，放弃本轮释放：${err instanceof Error ? err.message : String(err)}`
      );
      return { released: false, reason: "exit-unconfirmed" };
    }

    if (!sessionStillCurrent(capturedSessionId, capturedEpoch)) {
      // 会话在释放窗口内结束/切换：进程已停，但不留休眠标记（防跨会话残留）。
      deps.registry.finishRelease(name, { released: false, reason: "session-ended" });
      return { released: false, reason: "session-ended" };
    }

    if (!outcome.exited) {
      deps.registry.finishRelease(name, { released: false, reason: "exit-unconfirmed" });
      warn(
        `成员 "${name}" 未观察到退出事件（已发送 SIGTERM${outcome.escalated ? " 并升级 SIGKILL" : ""}），放弃标记休眠（成员保持已停止）`
      );
      return { released: false, reason: "exit-unconfirmed" };
    }

    // 「本来就没了」不是崩溃：两次 stop 之间进程自己走了且没留下退出信息时，
    // 无法判断正常/异常，按退出未确认处理（不重复发崩溃通知——真实崩溃的
    // 退出码会在进程退出事件里被观察到，走下面的异常分支）。
    const noProcessInfo =
      outcome.exitCode === null && outcome.exitSignal === null && !outcome.escalated;
    if (noProcessInfo) {
      deps.registry.finishRelease(name, { released: false, reason: "exit-unconfirmed" });
      warn(`成员 "${name}" 在释放前已不在运行，未观察到退出信息，放弃标记休眠`);
      return { released: false, reason: "exit-unconfirmed" };
    }

    if (!isNormalExit(outcome)) {
      deps.registry.finishRelease(name, { released: false, reason: "crashed-during-release" });
      warn(
        `成员 "${name}" 在释放过程中异常退出（exitCode=${String(outcome.exitCode)}, exitSignal=${String(outcome.exitSignal)}），保留崩溃可见性`
      );
      safe(() =>
        deps.notifyTl(
          `⚠️ 成员 "${name}" 在闲置释放过程中异常退出（退出码 ${String(outcome.exitCode)}，信号 ${String(outcome.exitSignal)}）。` +
            `未标记为休眠；请检查该成员是否需要重启。`
        )
      );
      return { released: false, reason: "crashed-during-release" };
    }

    if (isIdleReleaseDebugEnabled()) {
      idleReleaseDebug(`释放成功：${name}（sessionFile=${String(probe.sessionFile)}）`);
    }
    deps.registry.noteReleased(name, {
      ...(probe.sessionFile ? { sessionFile: probe.sessionFile } : {}),
      ...(typeof probe.messageCount === "number" ? { messageCount: probe.messageCount } : {}),
      at: now,
    });
    deps.registry.finishRelease(name, { released: true });
    deps.registry.clearIdle(name);

    safe(() => deps.markManifestReleased(name));
    safe(() => deps.onReleased(name));

    // 首次休眠的用户提示：每会话一次（占用内存的功能需要一次可见解释）。
    const noticeKey = capturedSessionId ?? null;
    if (releaseNoticeSessionId !== noticeKey) {
      releaseNoticeSessionId = noticeKey;
      safe(() =>
        deps.notifyUser(
          `💤 成员 "${name}" 已休眠（进程已释放），派发任务时会自动唤醒；` +
            `可在 /team setting → 闲置成员释放 中调整或关闭。`
        )
      );
    }
    return { released: true };
  }

  async function scanOnce(now: number): Promise<IdleScanResult> {
    const result: IdleScanResult = { released: [], skipped: [] };

    let settings: TeamSettings;
    try {
      settings = deps.getSettings();
    } catch {
      // 设置读取异常 → 本轮不释放（与 resolver 同方向：结束进程需要确定性）。
      return result;
    }
    const resolved = resolveIdleRelease(settings);
    if (!resolved.enabled) {
      if (isIdleReleaseDebugEnabled()) idleReleaseDebug("扫描跳过：开关关闭");
      return result;
    }

    let session: IdleReleaseSession;
    try {
      session = deps.getSession();
    } catch {
      return result;
    }
    if (!session.active || session.members.length === 0) return result;

    const capturedSessionId = session.sessionId;
    const capturedEpoch = epoch;

    // 1) 维护空闲起点：状态不是 idle 就清掉；首次观察到 idle 盖章（已有值不覆盖）。
    //    已知精度限制（方案 §6.3）：起点只在下一次扫描时盖章，短于一个轮询周期
    //    （60s）的工作突发若恰好落在两次扫描之间，不会清掉起点 → 有效空闲窗最长
    //    短一个周期。方向是「更早释放」，但释放前置条件（探测/在途工作）仍会拦住；
    //    若需精确到事件，阶段 3 可改为 agent_end 事件驱动清零。
    for (const name of session.members) {
      if (deps.memberOpsStates.get(name) === "idle") deps.registry.stampIdle(name, now);
      else deps.registry.clearIdle(name);
    }

    // 2) 逐个成员判定 + 释放（串行：释放是重操作，且 stop 调用次数要可控）。
    for (const name of session.members) {
      const checked = checkSyncConditions(name, now, resolved.idleMinutes);
      if ("reason" in checked) {
        result.skipped.push({ name, reason: checked.reason });
        continue;
      }
      const handle = checked.handle;

      let probe: RuntimeProbe | null;
      try {
        probe = await deps.probe(handle);
      } catch {
        probe = null;
      }

      if (!sessionStillCurrent(capturedSessionId, capturedEpoch)) {
        result.skipped.push({ name, reason: "session-ended" });
        return result;
      }
      if (!probe) {
        result.skipped.push({ name, reason: "probe-failed" });
        continue;
      }
      if (probe.isStreaming) {
        result.skipped.push({ name, reason: "probe-streaming" });
        continue;
      }
      if (probe.isCompacting) {
        result.skipped.push({ name, reason: "probe-compacting" });
        continue;
      }
      if (probe.pendingMessageCount === undefined) {
        // 版本无法确认：安全方向降级——不释放，并提示一次（不是静默失效）。
        result.skipped.push({ name, reason: "probe-unsupported" });
        const noticeKey = capturedSessionId ?? null;
        if (probeUnsupportedNotifiedForSession !== noticeKey) {
          probeUnsupportedNotifiedForSession = noticeKey;
          safe(() =>
            deps.notifyUser(
              "当前 pi 版本无法确认成员的排队任务，闲置自动释放已停用（不会释放任何成员）。"
            )
          );
        }
        continue;
      }
      if (probe.pendingMessageCount > 0) {
        result.skipped.push({ name, reason: "probe-pending-messages" });
        continue;
      }

      const postReason = checkPostProbeConditions(name);
      if (postReason) {
        result.skipped.push({ name, reason: postReason });
        continue;
      }

      const outcome = await releaseOne(
        name,
        handle,
        probe,
        now,
        capturedSessionId,
        capturedEpoch
      );
      if (outcome.released) result.released.push(name);
      else result.skipped.push({ name, reason: outcome.reason ?? "release-failed" });
    }

    if (isIdleReleaseDebugEnabled()) {
      idleReleaseDebug(
        `扫描完成：released=[${result.released.join(", ")}]` +
          (result.skipped.length > 0
            ? ` skipped=[${result.skipped.map((s) => `${s.name}:${s.reason}`).join(", ")}]`
            : "")
      );
    }
    return result;
  }

  const service: IdleReleaseService = {
    start() {
      epoch++;
      if (timerHandle) return;
      timerHandle = timerApi.setInterval(() => {
        // runOnce 内部已兜底（catch → 空结果 + warn）；这里再挂一层是防御未来
        // 改动引入的 unhandled rejection（现代 Node 默认会终止进程）。
        void service.runOnce().catch(() => {
          /* 见上 */
        });
      }, pollMs);
      // 不持有事件循环：会话结束后残留的定时器不得让进程无法退出。
      const maybe = timerHandle as unknown as { unref?: () => void };
      if (typeof maybe?.unref === "function") maybe.unref();
    },

    stop() {
      epoch++;
      if (!timerHandle) return;
      timerApi.clearInterval(timerHandle);
      timerHandle = null;
    },

    onMemberEvent(name: string, event: any) {
      if (!event || typeof event !== "object" || typeof event.type !== "string") return;
      const now = deps.now?.() ?? Date.now();
      // 两个权威的「回合结束」信号都盖章。`agent_end` 之后 pi 还会发
      // `agent_settled`（自动重试/压缩续跑均已结束），用它兼底更接近“真的闲了”。
      // stampIdle 只在无起点时写入，重复盖章不会把计时往后推。
      if (event.type === "agent_end" || event.type === "agent_settled") {
        deps.registry.stampIdle(name, now);
        return;
      }
      // 只有真正的活动事件才清零。RPC 响应（get_state / get_session_stats / get_messages）、
      // 周期性 extension_ui_request、extension_error 及未知事件都不算成员在干活。
      if (!ACTIVITY_EVENT_TYPES.has(event.type)) return;
      deps.registry.clearIdle(name);
    },

    async runOnce(nowOverride?: number) {
      // 不重叠：上一轮还在探测/停止时直接跳过（60 秒后自然重试）。
      if (scanning) return { released: [], skipped: [] };
      scanning = true;
      try {
        // now 求值也在 try 内：时钟注入抛错不得让 scanning 永久为 true（扫描静默死掉）。
        const now = nowOverride ?? deps.now?.() ?? Date.now();
        return await scanOnce(now);
      } catch (err) {
        // 定时器回调里的逃逸异常会变成 unhandled rejection（现代 Node 默认终止
        // 进程）；这里兜底成「本轮放弃」，只留一行 warn。
        warn(`本轮扫描异常，已跳过：${err instanceof Error ? err.message : String(err)}`);
        return { released: [], skipped: [] };
      } finally {
        scanning = false;
      }
    },
  };

  return service;
}
