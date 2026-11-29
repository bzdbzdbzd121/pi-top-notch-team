import type { MemberProcessHandle } from "./member-process";
import type { TeamMessage } from "../channel/types";

/**
 * 休眠登记表 + 待发队列（纯状态，零 IO、零定时器、零 import 副作用）。
 *
 * 背景（方案 §4.2 / §4.9）：休眠成员的运行状态就是 `stopped`（进程确实没了），
 * 另有一张独立的「休眠登记」标记「这是插件主动退下的、可以自动唤醒」。
 * 运行状态表保持物理事实，显示/等待/统计都按 stopped 处理；只有「能不能派发、
 * 能不能唤醒」需要三态区分（运行 / 休眠 / 其它），由 `disposition()` 单一来源提供。
 *
 * 为什么 outbox 存「接收者 + 消息副本」：广播消息的 to 是 "all"，原样重放会再次
 * 广播给所有人；入队时把 to 改写为具体接收者（冒烟测试锁定）。
 */

/** 成员的派发视角状态：「运行 / 休眠（可唤醒）/ 释放中 / 唤醒中 / 其它（拒绝）」。 */
export type MemberDisposition = "running" | "released" | "releasing" | "waking" | "dead";

/**
 * 连续唤醒失败达到该次数后停止自动休眠/唤醒该成员，直到人工 `start_member` 成功
 * （方案 §3.3 第 9 步 / §3.5）。收敛成常量：同一数字同时被释放判定与唤醒流程消费，
 * 写死在两处会漂移（决策 #48 的教训）。
 */
export const MAX_WAKE_FAILURES = 2;

/** 一次释放尝试的结果（方案 §5 阶段 1 验收 3）。 */
export interface ReleaseOutcome {
  /** true = 进程已确认退出且退出方式正常，已标记休眠。 */
  released: boolean;
  /** 未标记休眠的原因（released=true 时缺省）。 */
  reason?:
    | "exit-unconfirmed"
    | "crashed-during-release"
    | "not-idle-anymore"
    | "session-ended";
}

/** 一次唤醒的结果（阶段 2 消费；阶段 1 只由登记表承载单飞语义）。 */
export interface WakeOutcome {
  ok: boolean;
  /** 机器可读原因码（工具层/诊断分流用）。 */
  reason?: string;
  /** 给人看的一行原因（工具结果与通知文案用；reason 的补充，不替代）。 */
  message?: string;
  alreadyRunning?: boolean;
  resume?: "session" | "continue" | "fresh";
  /** 已唤醒但续接校验不一致（如实告知，不算失败）。 */
  contextLoss?: boolean;
}

/** outbox 条目：接收者与改写后的消息副本。 */
export interface OutboxEntry {
  receiver: string;
  message: TeamMessage;
}

export interface MemberSleepRegistry {
  disposition(name: string, handle?: MemberProcessHandle): MemberDisposition;
  /**
   * 派生值（= disposition === "released"），不是裸集合——避免残留标记把运行中成员
   * 显示成休眠。句柄可选：不传时无法判定物理事实，只有显式登记才算休眠。
   */
  isReleased(name: string, handle?: MemberProcessHandle): boolean;

  /** 盖章空闲起点（扫描器观察到 idle 时调用；已有值不覆盖）。 */
  stampIdle(name: string, now: number): void;
  /** 清掉空闲起点（成员离开 idle 时调用）。 */
  clearIdle(name: string): void;
  idleSince(name: string): number | undefined;

  /** 开始一次释放。false = 已有释放/唤醒在飞，或成员已标记休眠。 */
  beginRelease(name: string): boolean;
  /**
   * 结束释放并结算结果（唤醒流程可 await 到同一个 outcome）。
   * 契约（阶段 2 消费，见方案 §3.2/§3.3）：
   *  - 结算后条目**保留**在 releasing 表里，`releasePromise()` 之后仍返回同一个
   *    已结算 promise（唤醒在释放刚结束时才能拿到结果；重复调用幂等）；
   *  - 下一次 `beginRelease()` 会替换该条目（新一次释放不继承旧结果）。
   */
  finishRelease(name: string, outcome: ReleaseOutcome): void;
  /** 正在释放（含已结算）的 promise；无释放记录 → undefined。 */
  releasePromise(name: string): Promise<ReleaseOutcome> | undefined;

  noteReleased(
    name: string,
    info: { sessionFile?: string; messageCount?: number; at: number }
  ): void;
  /** 清除休眠标记与释放信息（手动启动/停止/恢复/改名清理）。 */
  clearReleased(name: string): void;
  /** 释放前记录的会话文件绝对路径（唤醒续接用）。 */
  sessionFile(name: string): string | undefined;
  /** 释放前的消息条数（唤醒续接的下限校验）。 */
  messageCountAtRelease(name: string): number | undefined;
  /** 休眠开始时刻（显示「空闲 N 分钟」）。 */
  releasedAt(name: string): number | undefined;
  /** 会话目录改名/搬迁后清空缓存的会话文件路径（设计阶段本不该有休眠成员，防御）。 */
  clearSessionFiles(): void;

  /** 单飞唤醒：同一成员同一时刻只有一个唤醒在飞；后到者复用同一 promise。 */
  singleFlightWake(name: string, run: () => Promise<WakeOutcome>): Promise<WakeOutcome>;
  wakeFailures(name: string): number;
  noteWakeFailure(name: string): void;
  noteWakeSuccess(name: string): void;

  /**
   * 唤醒期间待发消息入队（to 改写为 receiver）。
   * 返回值恒为 true：当前不存在拒绝入队的条件（溢出丢的是最旧一条，不是新消息）；
   * 保留布尔返回是为了阶段 2 若新增「超限拒绝」策略时不用改接口。
   */
  enqueue(name: string, receiver: string, message: TeamMessage): boolean;
  /** 原子取走该成员的全部待发消息（FIFO）。 */
  drainOutbox(name: string): OutboxEntry[];
  outboxSize(name: string): number;

  /**
   * 会话结束/新会话：清空全部登记（防跨会话残留）。
   * 契约：在飞释放（未结算）会先以 `{ released:false, reason:"session-ended" }`
   * 结算，再清空——唤醒侧 await 这个 promise 时**不会永久悬挂**（阶段 2 审查
   * S1：早先「永不结算」的契约会留下悬挂 promise 与闭包常驻）。
   */
  clearAll(): void;
}

export interface MemberSleepRegistryOptions {
  /** outbox 每条上限（默认 100：溢出丢最旧并回调，防唤醒期间无限堆积）。 */
  maxOutbox?: number;
  /** 溢出回调（生产用于给 TL 一条提示；纯状态模块不自己做 IO）。 */
  onOutboxOverflow?: (name: string, dropped: OutboxEntry) => void;
}

export const DEFAULT_MAX_OUTBOX = 100;

export function createMemberSleepRegistry(
  options: MemberSleepRegistryOptions = {}
): MemberSleepRegistry {
  const maxOutbox = options.maxOutbox ?? DEFAULT_MAX_OUTBOX;

  const released = new Set<string>();
  const releasing = new Map<
    string,
    { promise: Promise<ReleaseOutcome>; settle: (outcome: ReleaseOutcome) => void; settled: boolean }
  >();
  const waking = new Map<string, Promise<WakeOutcome>>();
  const idleSinceMap = new Map<string, number>();
  const sessionFiles = new Map<string, string>();
  const messageCounts = new Map<string, number>();
  const releasedAtMap = new Map<string, number>();
  const wakeFailureCounts = new Map<string, number>();
  const outbox = new Map<string, OutboxEntry[]>();

  function clearReleaseInfo(name: string): void {
    released.delete(name);
    sessionFiles.delete(name);
    messageCounts.delete(name);
    releasedAtMap.delete(name);
  }

  const registry: MemberSleepRegistry = {
    disposition(name, handle) {
      // 在飞的动作优先（释放中/唤醒中不能被看成可再次释放或可直接派发）。
      if (waking.has(name)) return "waking";
      const release = releasing.get(name);
      if (release && !release.settled) return "releasing";

      let running = false;
      try {
        running = handle?.getState().status === "running";
      } catch {
        // 读不到句柄状态 → 按「不在运行」处理（保守：宁可拒绝派发/不释放）
        running = false;
      }
      if (running) {
        // 物理事实优先：顺带清理残留的休眠标记（例如 /team resume 后未清）。
        if (released.has(name) || sessionFiles.has(name) || releasedAtMap.has(name)) {
          clearReleaseInfo(name);
        }
        return "running";
      }
      if (released.has(name)) return "released";
      return "dead";
    },

    isReleased(name, handle) {
      return registry.disposition(name, handle) === "released";
    },

    stampIdle(name, now) {
      if (!idleSinceMap.has(name)) idleSinceMap.set(name, now);
    },

    clearIdle(name) {
      idleSinceMap.delete(name);
    },

    idleSince(name) {
      return idleSinceMap.get(name);
    },

    beginRelease(name) {
      const existing = releasing.get(name);
      if (existing && !existing.settled) return false;
      if (waking.has(name)) return false;
      if (released.has(name)) return false;
      let settle!: (outcome: ReleaseOutcome) => void;
      const promise = new Promise<ReleaseOutcome>((resolve) => {
        settle = resolve;
      });
      releasing.set(name, {
        promise,
        settle: (outcome) => settle(outcome),
        settled: false,
      });
      return true;
    },

    finishRelease(name, outcome) {
      const entry = releasing.get(name);
      if (!entry || entry.settled) return;
      entry.settled = true;
      entry.settle(outcome);
    },

    releasePromise(name) {
      return releasing.get(name)?.promise;
    },

    noteReleased(name, info) {
      released.add(name);
      if (info.sessionFile) sessionFiles.set(name, info.sessionFile);
      else sessionFiles.delete(name);
      if (typeof info.messageCount === "number") messageCounts.set(name, info.messageCount);
      else messageCounts.delete(name);
      releasedAtMap.set(name, info.at);
    },

    clearReleased(name) {
      clearReleaseInfo(name);
    },

    sessionFile(name) {
      return sessionFiles.get(name);
    },

    messageCountAtRelease(name) {
      return messageCounts.get(name);
    },

    releasedAt(name) {
      return releasedAtMap.get(name);
    },

    clearSessionFiles() {
      sessionFiles.clear();
    },

    singleFlightWake(name, run) {
      const inflight = waking.get(name);
      if (inflight) return inflight;
      const promise = Promise.resolve()
        .then(run)
        .finally(() => {
          // 只清自己那条（防御：并发替换不应误删新条目）
          if (waking.get(name) === promise) waking.delete(name);
        });
      waking.set(name, promise);
      return promise;
    },

    wakeFailures(name) {
      return wakeFailureCounts.get(name) ?? 0;
    },

    noteWakeFailure(name) {
      wakeFailureCounts.set(name, (wakeFailureCounts.get(name) ?? 0) + 1);
    },

    noteWakeSuccess(name) {
      wakeFailureCounts.delete(name);
    },

    enqueue(name, receiver, message) {
      const bucket = outbox.get(name) ?? [];
      if (bucket.length >= maxOutbox) {
        const dropped = bucket.shift()!;
        try {
          options.onOutboxOverflow?.(name, dropped);
        } catch {
          // 观察者异常不得影响入队
        }
      }
      bucket.push({ receiver, message: { ...message, to: receiver } });
      outbox.set(name, bucket);
      return true;
    },

    drainOutbox(name) {
      const bucket = outbox.get(name);
      if (!bucket || bucket.length === 0) return [];
      outbox.delete(name);
      return bucket;
    },

    outboxSize(name) {
      return outbox.get(name)?.length ?? 0;
    },

    clearAll() {
      // 先结算在飞释放（session-ended），再清空——避免唤醒侧的 await 永久悬挂。
      for (const entry of releasing.values()) {
        if (!entry.settled) {
          entry.settled = true;
          entry.settle({ released: false, reason: "session-ended" });
        }
      }
      released.clear();
      releasing.clear();
      waking.clear();
      idleSinceMap.clear();
      sessionFiles.clear();
      messageCounts.clear();
      releasedAtMap.clear();
      wakeFailureCounts.clear();
      outbox.clear();
    },
  };

  return registry;
}
