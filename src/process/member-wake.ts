import { existsSync } from "node:fs";
import { idleReleaseDebug, isIdleReleaseDebugEnabled } from "./idle-release-debug";
import type { TeamMessage } from "../channel/types";
import type { MemberOperationalState } from "../session/context";
import { transitionState } from "../session/state-machine";
import type { MemberProcessConfig, MemberProcessHandle } from "./member-process";
import type { RuntimeProbe } from "./member-session";
import {
  MAX_WAKE_FAILURES,
  type MemberSleepRegistry,
  type WakeOutcome,
} from "./member-sleep";

export type { WakeOutcome } from "./member-sleep";

/**
 * 唤醒服务（方案 §3.3 / §4.4-§4.8 / 附录 D）。
 *
 * 职责：把「休眠」成员重新拉起并续接会话，然后把唤醒期间积压的待发消息按
 * FIFO 走正常派发路径送出。触发点有两层：
 *  - 工具层（team_send_and_wait 的显式目标）：`ensureAwake`，失败整批拒绝零副作用；
 *  - 发送层（广播 / 成员互发 / 合并包 / 压缩补发）：`interceptDispatch`，
 *    入 outbox + 后台唤醒，不阻塞消息队列（尤其不阻塞成员→TL 的回复）。
 *
 * 核心纪律：
 *  - **单飞**：同一成员同一时刻只有一个唤醒在飞（登记表持有 promise），后到者复用；
 *  - **乐观标记**：`createMember` 之后立刻把状态写成 working（创建会复位为 idle），
 *    否则等待门控可能提前放行、释放扫描也可能把唤醒中的成员当成空闲；
 *  - **会话身份复核**：每个 await 边界之后复核 `active + sessionId`，会话结束就
 *    停掉新起的进程（不留孤儿）；
 *  - **迟到回收**：启动预算（20s）到点按失败处理；若进程随后仍起来，立即停掉；
 *  - **失败必可见**：恰一条 TL 通知 + 待发消息全部结算为未送达 + 状态回滚 stopped。
 */

export interface WakeSessionSnapshot {
  active: boolean;
  sessionId?: string;
}

export interface MemberWakeDeps {
  getSession: () => WakeSessionSnapshot;
  registry: MemberSleepRegistry;
  getHandle: (name: string) => MemberProcessHandle | undefined;
  memberOpsStates: Map<string, MemberOperationalState>;
  /**
   * 用当前名册与当前生效设置重新构建成员配置（不是复用旧句柄的快照）。
   * `resumeSessionFile` 非空时，配置里会带上它（member-process 优先用 `--session`）。
   */
  buildConfig: (name: string, resumeSessionFile?: string) => MemberProcessConfig | null;
  /**
   * 与 start_member 同一条创建入口（重复启动守卫 → 状态复位 idle → 登记句柄
   * → 挂事件处理器）。抛错 = 创建失败。
   */
  createMember: (config: MemberProcessConfig) => MemberProcessHandle;
  /** 就绪/续接探测（生产 = queryMemberRuntimeState，5s 预算）。null = 无法确认。 */
  queryState: (handle: MemberProcessHandle) => Promise<RuntimeProbe | null>;
  /** 唤醒成功后把 pid 写回清单（startedMember 补丁）。 */
  syncManifestStarted: (name: string, pid: number | null) => void;
  /** TL 可见通知（team-route）。成功路径零调用。 */
  notifyTl: (text: string) => void;
  /**
   * 结算某条待发消息的等待链（corrId 为空 = 非等待链消息，无需结算）。
   * corrId 一并传入，避免误删同成员更新的 corrId。
   */
  cancelWait: (name: string, corrId: string | undefined, reason: string) => void;
  /** 把待发消息重新送回正常派发路径（router.route 且 to 已是具体接收者）。 */
  redispatch: (receiver: string, message: TeamMessage) => void;
  /** 显示层刷新（唤醒成功后）。 */
  onWoken?: (name: string) => void;
  now?: () => number;
  /** 启动预算（默认 20 秒，方案 §3.3 步骤 6）。 */
  budgetMs?: number;
}

export interface EnsureAwakeOptions {
  /**
   * 人工显式启动（start_member 打到休眠成员）= true。
   * 唯一区别：**跳过「连续失败耗尽」守卫**——否则人工恢复路径会被自己堵死
   * （阶段 2 审查 M1：自动唤醒停了之后，TL 唯一能做的 start_member 又落到
   * 同一个守卫上，成员永久不可用）。成功即清零失败计数（人工资格的恢复）。
   */
  manual?: boolean;
}

export interface MemberWakeService {
  /**
   * 确保成员可用（单飞）：
   * running → alreadyRunning（并完成收养收尾）；dead → not-released（保持既有拒绝语义）；
   * releasing → 等释放结果再决定；waking → 复用同一 promise；released → 拉起。
   */
  ensureAwake(name: string, options?: EnsureAwakeOptions): Promise<WakeOutcome>;
  /**
   * 发送层拦截：目标是休眠 / 释放中 / 唤醒中 → 消息进 outbox + 后台唤醒，
   * 返回 true（已接管）。返回 false = 交给原有派发路径（含「未运行」拒绝文案）。
   */
  interceptDispatch(receiver: string, message: TeamMessage): boolean;
  /**
   * 生命周期观察：`process_exit` / `process_error` 时静默结算该成员 outbox
   * （等待链结算为未送达）；真正的失败通知由唤醒流程自己发，避免重复。
   */
  onMemberEvent(name: string, event: any): void;
  /**
   * 会话结束/新会话：递增 epoch 让在飞唤醒在下一个 await 边界中止（停掉迟到进程）。
   * outbox 与休眠登记由 registry.clearAll() 统一清空。
   */
  clearAll(): void;
}

export function createMemberWakeService(deps: MemberWakeDeps): MemberWakeService {
  const budgetMs = deps.budgetMs ?? 20_000;
  const currentNow = (): number => deps.now?.() ?? Date.now();

  /** 会话结束/新会话的守卫：clearAll() 递增，在飞唤醒在每个 await 边界复核。 */
  let epoch = 0;

  /**
   * 收养/放弃账本（阶段 2 审查 M2）：记录「已由某次唤醒正式收尾（completeWake /
   * adoptRunning）」的句柄。超时后的迟到回收回调只在句柄**既没被收养、也没被
   * 换成新句柄**时才允许停进程——否则会把刚判定可用、刚按其重放完 outbox 的
   * 进程杀掉（消息落进将死进程 = 丢一次执行）。
   */
  const adoptedHandles = new WeakSet<MemberProcessHandle>();

  /**
   * 失败通知冷却（阶段 2 审查 S2）：同一成员的失败/耗尽通知 60s 内只发一条，
   * 中间被压下的次数并入下一条（广播到 N 个休眠成员或耗尽态连续派发时防刷屏）。
   */
  const WAKE_FAILURE_NOTIFY_COOLDOWN_MS = 60_000;
  const notifyState = new Map<string, { lastAt: number; suppressed: number }>();

  function safe(fn: () => void): void {
    try {
      fn();
    } catch {
      /* 观察者/通知异常绝不中断唤醒流程 */
    }
  }

  function warn(message: string): void {
    try {
      console.warn(`[top-notch-team] member-wake: ${message}`);
    } catch {
      /* fail-open */
    }
  }

  function snapshotSession(): WakeSessionSnapshot {
    try {
      return deps.getSession();
    } catch {
      return { active: false };
    }
  }

  function sessionStillCurrent(captured: WakeSessionSnapshot, capturedEpoch: number): boolean {
    if (capturedEpoch !== epoch) return false;
    const current = snapshotSession();
    return current.active && current.sessionId === captured.sessionId;
  }

  function stopQuietly(handle: MemberProcessHandle | undefined): void {
    if (!handle) return;
    try {
      void handle.stop().catch(() => {
        /* fail-open */
      });
    } catch {
      /* fail-open */
    }
  }

  /** 释放前记录的会话文件（仍存在才用 `--session`；不存在回退 `--continue`/全新）。 */
  function resolveResumeFile(name: string): string | undefined {
    const file = deps.registry.sessionFile(name);
    if (!file) return undefined;
    try {
      return existsSync(file) ? file : undefined;
    } catch {
      return undefined;
    }
  }

  /** 取出该成员全部待发消息并结算等待链（返回结算条数；drain 是原子的）。 */
  function settleOutbox(name: string, reason: string): number {
    let entries: ReturnType<MemberSleepRegistry["drainOutbox"]>;
    try {
      entries = deps.registry.drainOutbox(name);
    } catch {
      return 0;
    }
    for (const entry of entries) {
      safe(() => deps.cancelWait(name, entry.message.correlationId, reason));
    }
    return entries.length;
  }

  function notifyWakeFailure(name: string, reason: string, lost: number): void {
    const now = currentNow();
    const previous = notifyState.get(name);
    if (previous && now - previous.lastAt < WAKE_FAILURE_NOTIFY_COOLDOWN_MS) {
      previous.suppressed += 1;
      return;
    }
    const mergedNote =
      previous && previous.suppressed > 0 ? `（其间 ${previous.suppressed} 次失败通知已合并）` : "";
    notifyState.set(name, { lastAt: now, suppressed: 0 });
    const lostNote = lost > 0 ? `；${lost} 条待发消息已结算为未送达` : "";
    // 可执行出路（阶段 2 审查 M1）：自动唤醒停了也必须说清怎么人工恢复。
    safe(() =>
      deps.notifyTl(
        `⚠️ 成员 "${name}" 自动唤醒失败（${reason}）${lostNote}${mergedNote}。` +
          `可手动 start_member("${name}") 重试（手动启动不受自动唤醒暂停限制）；` +
          `仍不行时用 start_member({name: "${name}", fresh: true}) 丢弃其对话重新开始，或先 stop_member 再 start_member。`
      )
    );
  }

  /** 状态回滚：只在仍是 working 时写 stopped，不覆盖进程退出写入的真实状态。 */
  function restoreStopped(name: string): void {
    if (deps.memberOpsStates.get(name) === "working") {
      deps.memberOpsStates.set(name, transitionState("working", { type: "stopped" }));
    }
  }

  /** 计数型失败（真实尝试过唤醒）。 */
  function failWake(name: string, reason: string, reasonText: string): WakeOutcome {
    deps.registry.noteWakeFailure(name);
    restoreStopped(name);
    const lost = settleOutbox(name, reasonText);
    notifyWakeFailure(name, reasonText, lost);
    warn(`成员 "${name}" 唤醒失败：${reasonText}`);
    return { ok: false, reason, message: reasonText };
  }

  /** 未尝试的拒绝（不计失败次数）：会话结束 / 成员不是休眠态。 */
  function refuseWake(name: string, reason: string, reasonText: string): WakeOutcome {
    restoreStopped(name);
    const lost = settleOutbox(name, reasonText);
    if (lost > 0) notifyWakeFailure(name, reasonText, lost);
    return { ok: false, reason, message: reasonText };
  }

  /**
   * 操作状态收尾：
   *  - 收养（settleWorkingToIdle=false）：只把「停止/崩溃」纠正为 idle ——
   *    别人的唤醒刚成功时，成员可能正在处理已被重放的任务，不能把 working 改成 idle。
   *  - 本次唤醒成功（settleWorkingToIdle=true）：清掉自己写的乐观 working 标记。
   */
  function settleUsableState(name: string, settleWorkingToIdle: boolean): void {
    const current = deps.memberOpsStates.get(name);
    if (current === "compacting") return;
    if (current === "working") {
      if (settleWorkingToIdle) {
        deps.memberOpsStates.set(name, transitionState("working", { type: "task_completed" }));
      }
      return;
    }
    deps.memberOpsStates.set(name, transitionState(current ?? "idle", { type: "started" }));
  }

  /**
   * 共同收尾（M2）：清休眠标记、失败计数、空闲计时、清单 pid、操作状态。
   * 迟到回收账本在这里登记句柄（已收养/已完成 → 不许再被超时回调停掉）。
   */
  function finalizeUsable(
    name: string,
    handle: MemberProcessHandle,
    options: { settleWorkingToIdle: boolean }
  ): void {
    adoptedHandles.add(handle);
    deps.registry.noteWakeSuccess(name);
    deps.registry.clearReleased(name);
    deps.registry.clearIdle(name);
    // 刚唤醒的成员从此刻开始重新计时空闲（避免用休眠前的时间戳立刻再被释放）。
    deps.registry.stampIdle(name, currentNow());
    settleUsableState(name, options.settleWorkingToIdle);
    safe(() => deps.syncManifestStarted(name, handle.getState().pid ?? null));
    // 成员恢复可用 → 清掉失败通知的冷却窗口：下一次真的失败要能立刻通知
    // （否则会被上一轮的冷却静默合并）。
    notifyState.delete(name);
  }

  /**
   * 收养：成员其实已经在运行（另一次唤醒刚成功 / 人工资格启动后进程已起来）。
   * 必须走完整收尾（M2 第二面）——否则休眠标记、失败计数、空闲计时、清单 pid
   * 与操作状态会留在「已停止」的旧值上（wait 门控、释放扫描与显示都会看错）。
   * 成功路径零通知（这不是失败）。
   */
  function adoptRunning(name: string, handle: MemberProcessHandle): WakeOutcome {
    finalizeUsable(name, handle, { settleWorkingToIdle: false });
    // 收养 = 成员已可用：把唤醒期间积压的消息按 FIFO 放出去（早退分支不会
    // 走到 ensureAwake 的兜底重放，这里必须自己取一次）。
    replay(takeOutbox(name));
    safe(() => deps.onWoken?.(name));
    return { ok: true, alreadyRunning: true };
  }

  /** 原子取走并清空 outbox（唤醒提交时调用一次，保证新旧消息不乱序）。 */
  function takeOutbox(name: string): ReturnType<MemberSleepRegistry["drainOutbox"]> {
    try {
      return deps.registry.drainOutbox(name);
    } catch {
      return [];
    }
  }

  /** 按 FIFO 重放一批已取出的消息（同步循环，保序）。 */
  function replay(entries: ReturnType<MemberSleepRegistry["drainOutbox"]>): void {
    for (const entry of entries) {
      safe(() => deps.redispatch(entry.receiver, entry.message));
    }
  }

  /**
   * 唤醒成功收尾：先完成登记/状态/清单收尾，再**同步**取走并重放 outbox。
   * 顺序刻意如此（阶段 2 审查 S3）：取 outbox 必须发生在唤醒提交的同一 tick 内、
   * 在 onWoken（会触发显示刷新，可能间接触发新的派发）之前——否则「waking 已清、
   * outbox 未取」窗口里到达的消息会抢在积压消息之前。
   */
  function completeWake(name: string, handle: MemberProcessHandle): void {
    finalizeUsable(name, handle, { settleWorkingToIdle: true });
    replay(takeOutbox(name));
    safe(() => deps.onWoken?.(name));
  }

  async function runWake(name: string): Promise<WakeOutcome> {
    const captured = snapshotSession();
    const capturedEpoch = epoch;

    // 已在运行 = 另一次唤醒刚完成（单飞决定与真正开跑之间没有 await，但
    // 「释放已结算 → 再唤起」路径重新进入本函数时可能撞上）。此时不能再走
    // createMember：重复启动守卫会抛错，把一次成功误报成唤醒失败。
    // 但也不能直接早退（M2）：必须走与成功路径等价的收尾（休眠标记/失败计数/
    // 空闲计时/清单 pid/操作状态），否则成员「进程在跑、状态却停在 stopped」。
    const currentHandle = deps.getHandle(name);
    if (currentHandle?.getState().status === "running") {
      return adoptRunning(name, currentHandle);
    }

    const resumeFile = resolveResumeFile(name);
    let config: MemberProcessConfig | null = null;
    try {
      config = deps.buildConfig(name, resumeFile);
    } catch (err) {
      warn(`成员 "${name}" 配置重建抛错：${err instanceof Error ? err.message : String(err)}`);
      config = null;
    }
    if (!config) {
      return failWake(name, "no-definition", "成员定义不存在（团队名册可能已变更）");
    }

    if (!sessionStillCurrent(captured, capturedEpoch)) {
      return refuseWake(name, "session-ended", "会话已结束");
    }

    let handle: MemberProcessHandle;
    try {
      handle = deps.createMember(config);
    } catch (err) {
      // 注意（刻意行为）：若释放的 exited:false 极端路径留下「stopped + PID 非空」，
      // createAndRegisterMember 的重复启动守卫会按「正在停止中」拒绝——这里如实
      // 报为唤醒失败，不绕过守卫去硬起第二个进程（宁可失败，也不出双写者）。
      return failWake(
        name,
        "create-failed",
        `无法创建成员进程：${err instanceof Error ? err.message : String(err)}`
      );
    }

    // 乐观标记必须在创建之后（createMember 会把操作状态复位为 idle）。
    deps.memberOpsStates.set(
      name,
      transitionState(deps.memberOpsStates.get(name) ?? "idle", { type: "task_started" })
    );

    // ── 启动（20s 预算）──
    const startPromise = handle.start();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), budgetMs);
      if (typeof (timer as NodeJS.Timeout).unref === "function") {
        (timer as NodeJS.Timeout).unref();
      }
    });
    let startResult: "started" | "timeout" | "rejected";
    try {
      startResult = await Promise.race([
        startPromise.then(() => "started" as const),
        timeout,
      ]);
    } catch (err) {
      startResult = "rejected";
      warn(`成员 "${name}" 启动抛错：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (startResult === "timeout") {
      // 迟到回收（方案 §3.3）：预算到点按失败处理；若进程随后仍然起来，
      // 只要**没人收养它、也没被换成新句柄**，就立即停掉（不留无人使用的常驻进程）。
      // 收养账本（M2）：另一条路径可能已经观察到它 running 并返回 alreadyRunning、
      // 按其重放了 outbox —— 这时再停就是「刚判定可用就杀」，消息落进将死进程。
      void startPromise
        .then(() => {
          if (adoptedHandles.has(handle)) return;
          if (deps.getHandle(name) !== handle) return;
          stopQuietly(handle);
        })
        .catch(() => {
          /* 启动失败无需回收 */
        });
      return failWake(name, "start-timeout", `启动超时（${Math.round(budgetMs / 1000)} 秒未就绪）`);
    }
    if (startResult === "rejected") {
      stopQuietly(handle);
      return failWake(name, "start-failed", "进程启动失败（spawn 失败或启动即退出）");
    }

    if (!sessionStillCurrent(captured, capturedEpoch)) {
      stopQuietly(handle);
      return refuseWake(name, "session-ended", "会话已结束");
    }

    // ── 就绪与续接校验（get_state，5s 预算由 queryState 实现）──
    let probe: RuntimeProbe | null = null;
    try {
      probe = await deps.queryState(handle);
    } catch {
      probe = null;
    }
    if (!sessionStillCurrent(captured, capturedEpoch)) {
      stopQuietly(handle);
      return refuseWake(name, "session-ended", "会话已结束");
    }
    if (!probe) {
      // 不把任务发往一个还没准备好的进程；停掉新句柄（保持休眠，下次可重试）。
      stopQuietly(handle);
      return failWake(name, "probe-failed", "就绪探测失败（进程无响应）");
    }

    // 续接校验：路径不一致或消息条数倒退 → 已唤醒但未续接（如实告知，不算失败）。
    const releasedCount = deps.registry.messageCountAtRelease(name);
    let contextLoss = false;
    if (resumeFile && probe.sessionFile && probe.sessionFile !== resumeFile) {
      contextLoss = true;
    }
    if (
      typeof releasedCount === "number" &&
      releasedCount > 0 &&
      typeof probe.messageCount === "number" &&
      probe.messageCount < releasedCount
    ) {
      contextLoss = true;
    }

    completeWake(name, handle);

    if (contextLoss) {
      warn(
        `成员 "${name}" 已唤醒但续接不一致（resumeFile=${String(resumeFile)}, probe=${String(probe.sessionFile)}）`
      );
      safe(() =>
        deps.notifyTl(
          `⚠️ 成员 "${name}" 已唤醒，但未能续接休眠前的会话（会话文件不匹配或消息条数减少）。` +
            `当前上下文可能不是休眠前的完整对话；需要完整上下文时可用 get_member_log 核对后再决定是否重派任务。`
        )
      );
    }

    const resume: WakeOutcome["resume"] = resumeFile
      ? "session"
      : config.resume
        ? "continue"
        : "fresh";
    return { ok: true, resume, contextLoss };
  }

  const service: MemberWakeService = {
    async ensureAwake(name: string, options?: EnsureAwakeOptions): Promise<WakeOutcome> {
      const handle = deps.getHandle(name);
      const disposition = deps.registry.disposition(name, handle);
      const manual = options?.manual === true;

      // nit2：所有「已在运行」判定走同一条收养收尾路径。
      if (disposition === "running" && handle) return adoptRunning(name, handle);
      if (disposition === "dead") {
        return refuseWake(name, "not-released", "成员不是休眠状态（已停止或崩溃），请用 start_member");
      }
      if (!manual && deps.registry.wakeFailures(name) >= MAX_WAKE_FAILURES) {
        // M1：自动路径停在这里，但**必须给出人工恢复的明路**。
        return refuseWake(
          name,
          "wake-failures-exhausted",
          `已连续唤醒失败 ${deps.registry.wakeFailures(name)} 次，已停止自动唤醒；` +
            `手动 start_member("${name}") 不受此限制（成功即恢复），` +
            `或传 fresh: true 丢弃其对话重新开始，或先 stop_member 再 start_member`
        );
      }
      if (disposition === "releasing") {
        const releasePromise = deps.registry.releasePromise(name);
        if (releasePromise) {
          const epochBefore = epoch;
          const released = await releasePromise;
          // S1：会话结束（clearAll 结算为 session-ended）或换会话 → 直接放弃，
          // 不在已结束的会话上继续拉起进程。
          if (epochBefore !== epoch || !snapshotSession().active) {
            return refuseWake(name, "session-ended", "会话已结束");
          }
          if (!released.released) {
            return refuseWake(
              name,
              "release-failed",
              `成员释放未完成（${released.reason ?? "未知原因"}），暂不能唤醒`
            );
          }
          // 等待期间可能已被另一条路径唤醒（例如 start_member）→ 收养并收尾。
          const currentHandle = deps.getHandle(name);
          if (currentHandle && deps.registry.disposition(name, currentHandle) === "running") {
            return adoptRunning(name, currentHandle);
          }
        }
      }

      // singleFlightWake：waking 在飞时直接复用同一 promise（不重复启动）。
      const outcome = await deps.registry.singleFlightWake(name, () => runWake(name));
      if (isIdleReleaseDebugEnabled()) {
        idleReleaseDebug(
          `唤醒 ${name}：${outcome.ok ? `ok${outcome.alreadyRunning ? "(alreadyRunning)" : ""}${outcome.contextLoss ? "(contextLoss)" : ""}` : `失败(${outcome.reason ?? "unknown"})`}`
        );
      }
      if (outcome.ok) {
        // 兜底重放：正常路径已在 completeWake 内同步取走并重放；这里只兜
        // 「提交与飞行结算之间」理论上可能残留的条目（幂等，空则无操作）。
        replay(takeOutbox(name));
      } else {
        // 兜底结算：失败结算与 waking 清除之间若恰好有消息入队，不留孤儿。
        settleOutbox(name, outcome.message ?? "唤醒失败");
      }
      return outcome;
    },

    interceptDispatch(receiver: string, message: TeamMessage): boolean {
      const handle = deps.getHandle(receiver);
      const disposition = deps.registry.disposition(receiver, handle);
      if (disposition !== "released" && disposition !== "releasing" && disposition !== "waking") {
        return false;
      }
      // 唤醒已提交（S3）：进程已起来且休眠标记已清 —— 此时重放正在同一 tick 内
      // 进行，直接放行让派发落在积压消息之后；若仍按「唤醒中」入队，积压的
      // outbox 已被取走，新消息会变成没人重放的孤儿。
      let running = false;
      try {
        running = handle?.getState().status === "running";
      } catch {
        running = false;
      }
      if (
        disposition === "waking" &&
        running &&
        deps.registry.releasedAt(receiver) === undefined
      ) {
        return false;
      }
      deps.registry.enqueue(receiver, receiver, message);
      // 后台唤醒：不阻塞消息队列（成员→TL 的回复也走同一个队列）。
      void service.ensureAwake(receiver).catch(() => {
        /* ensureAwake 内部已兜底 */
      });
      return true;
    },

    onMemberEvent(name: string, event: any): void {
      if (!event) return;
      if (event.type !== "process_exit" && event.type !== "process_error") return;
      // 进程已退出：唤醒不可能再成功，静默结算待发消息的等待链
      // （失败通知由唤醒流程自己发，避免同一次失败两条通知）。
      settleOutbox(name, "成员进程已退出");
    },

    clearAll(): void {
      epoch++;
      // 新会话不继承上一会话的通知冷却窗口（否则新会话的第一次失败会被静默合并）。
      notifyState.clear();
    },
  };

  return service;
}
