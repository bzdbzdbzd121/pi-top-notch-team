import { describe, it, expect, vi, beforeEach } from "vitest";
import { registerTlTools, planBatchCompaction, WAIT_IDLE_CHECK_INTERVAL_MS, WAIT_IDLE_REQUIRED_CONSECUTIVE } from "./tl-tools";
import type { BatchCompactionPlan } from "./tl-tools";
import { createAutoCompactRuntime } from "../channel/auto-compact";
import type { AutoCompactRuntime } from "../channel/auto-compact";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessManager } from "../process/manager";
import type { MemberProcessHandle } from "../process/member-process";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { MessageQueue } from "../channel/message-queue";
import type { TeamMessage } from "../channel/types";
import type { MemberOperationalState } from "../session/context";
import type { ResolvedAutoCompact } from "../settings/resolve-auto-compact";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { DEFAULT_WAIT_TIMEOUT_MINUTES } from "../settings/resolve-wait-timeout";

// ── Test helpers ────────────────────────────────────────────

const defaultCfg: ResolvedAutoCompact = {
  enabled: true,
  thresholdPercent: 80,
  thresholdTokens: undefined,
  timeoutMinutes: 10,
  percentIsDefaultFallback: false,
};

function usageResponse(percent: number, tokens?: number): any {
  return {
    type: "response",
    command: "get_session_stats",
    success: true,
    data: { contextUsage: { percent, tokens, contextWindow: 200000 } },
  };
}

function createMockPi(): ExtensionAPI {
  const tools: any[] = [];
  return {
    registerTool: vi.fn((def: any) => {
      tools.push(def);
    }),
    getAllTools: vi.fn().mockReturnValue(tools),
    getActiveTools: vi.fn().mockReturnValue(tools.map((t: any) => t.name)),
    setActiveTools: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
}

function createMockManager(): ProcessManager {
  return {
    listStatus: vi.fn().mockReturnValue([]),
    getStatus: vi.fn().mockReturnValue(null),
    stop: vi.fn().mockResolvedValue(undefined),
    stopAll: vi.fn().mockResolvedValue(undefined),
    handleExit: vi.fn(),
    addHandle: vi.fn(),
    setOperationalState: vi.fn(),
    getOperationalState: vi.fn(),
    getOperationalStateMap: vi.fn(() => new Map()),
  };
}

function createMockResponseWaiter(): ResponseWaiter {
  return {
    // Immediately resolve — the all_done path wins the race in waitWithAllIdleCheck.
    waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "x", content: "done" }),
    resolveIfWaiting: vi.fn().mockReturnValue(false),
    cancelAll: vi.fn(),
    cancelByCorrId: vi.fn(),
    clearCorrelation: vi.fn(),
  };
}

interface HandleBehavior {
  stats?: () => any;
  compact?: () => any;
}

function createMemberHandle(name: string, order: string[], behavior: HandleBehavior = {}): MemberProcessHandle {
  return {
    name,
    start: vi.fn(),
    stop: vi.fn(),
    getState: vi.fn(() => ({ name, pid: 1, status: "running" as const })),
    onEvent: vi.fn(),
    sendCommand: vi.fn((_cmd: any) => {
      order.push(`prompt:${name}`);
    }),
    sendCommandAndWait: vi.fn((cmd: any) => {
      if (cmd.type === "get_session_stats") {
        order.push(`stats:${name}`);
        return Promise.resolve(behavior.stats ? behavior.stats() : usageResponse(10, 1000));
      }
      if (cmd.type === "compact") {
        order.push(`compact:${name}`);
        return Promise.resolve(
          behavior.compact ? behavior.compact() : { type: "response", command: "compact", success: true, data: {} }
        );
      }
      return Promise.reject(new Error("unexpected command"));
    }),
  } as unknown as MemberProcessHandle;
}

interface SetupOptions {
  cfg?: ResolvedAutoCompact;
  states?: Record<string, MemberOperationalState>;
  /** Map member name → handle behavior. Members absent here get NO handle (getHandle → undefined). */
  handles?: Record<string, HandleBehavior>;
  /** Total wait budget in minutes (top-level waitTimeoutMinutes). 0 = unlimited. Absent = default. */
  budgetMinutes?: number;
  /** Extra deps to inject. */
  deps?: Record<string, any>;
}

function setupBarrier(opts: SetupOptions = {}) {
  const order: string[] = [];
  const pi = createMockPi();
  const memberOpsStates = new Map<string, MemberOperationalState>();
  for (const [k, v] of Object.entries(opts.states ?? {})) memberOpsStates.set(k, v);
  const handles = new Map<string, MemberProcessHandle>();
  for (const [k, v] of Object.entries(opts.handles ?? {})) handles.set(k, createMemberHandle(k, order, v));
  const responseWaiter = createMockResponseWaiter();
  const messageQueue = createMockMessageQueue(order);
  const lastPendingCorrId = new Map<string, string>();
  const autoCompact = createAutoCompactRuntime(memberOpsStates);

  let executeFn: Function = () => {};
  pi.registerTool = vi.fn((def: any) => {
    if (def.name === "team_send_and_wait") {
      executeFn = def.execute;
    }
  });

  registerTlTools({
    pi,
    manager: createMockManager(),
    responseWaiter,
    memberOpsStates,
    lastPendingCorrId,
    messageQueue,
    getAutoCompact: () => opts.cfg ?? defaultCfg,
    getSettings: () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      waitTimeoutMinutes: opts.budgetMinutes ?? DEFAULT_WAIT_TIMEOUT_MINUTES,
    }),
    getHandle: (name: string) => handles.get(name),
    autoCompact,
    ...opts.deps,
  });

  return { executeFn, order, pi, memberOpsStates, messageQueue, lastPendingCorrId, handles, autoCompact, responseWaiter };
}

function createMockMessageQueue(order: string[]): MessageQueue {
  return {
    enqueue: vi.fn((msg: TeamMessage) => {
      order.push(`enqueue:${msg.to}`);
    }),
    length: vi.fn().mockReturnValue(0),
    drain: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  };
}

/** Enqueued payloads for a given target, in order. */
function enqueuedFor(queue: MessageQueue, to: string): TeamMessage[] {
  return (queue.enqueue as ReturnType<typeof vi.fn>).mock.calls
    .map((c: any[]) => c[0] as TeamMessage)
    .filter((m) => m.to === to);
}

// ── planBatchCompaction (pure function) ────────────────────

describe("planBatchCompaction", () => {
  it("classifies idle members into toQuery", () => {
    const plan = planBatchCompaction(["a", "b"], (n) => (n === "a" ? "idle" : "idle"), defaultCfg);
    expect(plan).toEqual({ toQuery: ["a", "b"], toWait: [], skip: [] });
  });

  it("classifies compacting members into toWait (never re-compact, E3)", () => {
    const plan = planBatchCompaction(["a", "b"], (n) => (n === "a" ? "compacting" : "idle"), defaultCfg);
    expect(plan.toWait).toEqual(["a"]);
    expect(plan.toQuery).toEqual(["b"]);
  });

  it("classifies working/crashed/stopped members into skip", () => {
    const states: Record<string, MemberOperationalState> = { a: "working", b: "crashed", c: "stopped" };
    const plan = planBatchCompaction(
      ["a", "b", "c", "d"],
      (n) => states[n] ?? "idle",
      defaultCfg
    );
    expect(plan).toEqual({ toQuery: ["d"], toWait: [], skip: ["a", "b", "c"] });
  });

  it("treats members with no recorded state as idle", () => {
    const plan = planBatchCompaction(["a"], () => "idle", defaultCfg);
    expect(plan.toQuery).toEqual(["a"]);
  });

  it("handles an empty target set", () => {
    const plan = planBatchCompaction([], () => "idle", defaultCfg);
    expect(plan).toEqual({ toQuery: [], toWait: [], skip: [] });
  });
});

// ── Batch alignment barrier (via team_send_and_wait execute) ──

describe("team_send_and_wait batch barrier (phase 3)", () => {
  let order: string[];
  let pi: ExtensionAPI;
  let memberOpsStates: Map<string, MemberOperationalState>;
  let messageQueue: MessageQueue;
  let lastPendingCorrId: Map<string, string>;
  let executeFn: Function;
  let autoCompact: AutoCompactRuntime;
  let setup: ReturnType<typeof setupBarrier>;

  /**
   * 推过 all-idle 门控的去抖窗口（4 次连续 3s 检查 + 余量），使等待门控
   * 在 fake timers 下 resolve。前置 0ms advance 保证屏障的微任务链先跑完
   * （waitForAllIdle 的 interval 已创建）再去推时间。
   */
  async function settleAllIdleGate() {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(
      WAIT_IDLE_CHECK_INTERVAL_MS * (WAIT_IDLE_REQUIRED_CONSECUTIVE + 2)
    );
  }

  /**
   * 在 fake timers 下运行 team_send_and_wait execute 并推过 all-idle 门控
   * （等待现在必须等到全员空闲才结束——与 wait_and_get_member_status 一致）。
   * 屏障阶段的 stats/compact 均为立即 resolve 的 mock，微任务链在首次
   * advance(0) 内跑完；随后推时间去驱动门控去抖。
   */
  async function executeAndSettle(args: { tasks: unknown; nextSteps: string }): Promise<any> {
    vi.useFakeTimers();
    try {
      const execPromise = executeFn("call-1", args);
      await settleAllIdleGate();
      return await execPromise;
    } finally {
      vi.useRealTimers();
    }
  }

  beforeEach(() => {
    vi.useRealTimers();
    setup = setupBarrier();
    ({ executeFn, order, pi, memberOpsStates, messageQueue, lastPendingCorrId } = setup);
  });

  it("orders: B's prompt dispatch never precedes A's compact completion (call-order array)", async () => {
    // A over threshold (needs compaction), B below threshold (no compaction).
    // Barrier: stats A+B in parallel → compact A → COMMIT enqueue A+B.
    setup = setupBarrier({
      states: { a: "idle", b: "idle" },
      handles: {
        a: { stats: () => usageResponse(95, 190000) },
        b: { stats: () => usageResponse(50, 100000) },
      },
    });
    ({ executeFn, order, pi, memberOpsStates, messageQueue, lastPendingCorrId } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    // Strict call-order assertion (no sleeps): every prompt enqueue happens
    // AFTER a's compaction finished; b is never prompted before a is compacted.
    expect(order).toEqual(["stats:a", "stats:b", "compact:a", "enqueue:a", "enqueue:b"]);
  });

  it("compacts serially when both members are over threshold (B's compact never precedes A's)", async () => {
    setup = setupBarrier({
      states: { a: "idle", b: "idle" },
      handles: {
        a: { stats: () => usageResponse(95, 190000) },
        b: { stats: () => usageResponse(90, 180000) },
      },
    });
    ({ executeFn, order } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    // stats run in parallel, compactions strictly serial (at most one compact
    // RPC at a time — no PD separation, concurrent prefill is the problem).
    expect(order).toEqual(["stats:a", "stats:b", "compact:a", "compact:b", "enqueue:a", "enqueue:b"]);
  });

  it("invariant E1: messageQueue stays empty until ALL compactions complete", async () => {
    vi.useFakeTimers();
    try {
      let resolveCompactA: (v: any) => void;
      const compactAPromise = new Promise((r) => { resolveCompactA = r; });
      setup = setupBarrier({
        states: { a: "idle", b: "idle" },
        handles: {
          a: { stats: () => usageResponse(95, 190000), compact: () => compactAPromise },
          b: { stats: () => usageResponse(90, 180000) },
        },
      });
      ({ executeFn, order, messageQueue } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      // Microtask drain: stats (parallel) → compact:a (serial) started.
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toContain("compact:a");

      // Mid-compaction: NOTHING may be enqueued yet (all-idle can never fire
      // early — the wait logic starts only after the barrier commits).
      expect(order.filter((e) => e.startsWith("enqueue:"))).toEqual([]);

      resolveCompactA!({ type: "response", command: "compact", success: true, data: {} });
      await settleAllIdleGate();
      await execPromise;

      expect(order).toEqual(["stats:a", "stats:b", "compact:a", "compact:b", "enqueue:a", "enqueue:b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("per-member fail-open: a failed compaction still dispatches (with skip), others continue compacting", async () => {
    setup = setupBarrier({
      states: { a: "idle", b: "idle" },
      handles: {
        a: { stats: () => usageResponse(95, 190000), compact: () => ({ type: "response", command: "compact", success: false, error: "boom" }) },
        b: { stats: () => usageResponse(90, 180000) },
      },
    });
    ({ executeFn, order, pi, memberOpsStates, messageQueue } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    // Both members attempted a compaction → both messages carry the marker.
    // B still gets compacted after A's failure (D1: per-member fail-open).
    expect(order).toEqual(["stats:a", "stats:b", "compact:a", "compact:b", "enqueue:a", "enqueue:b"]);
    expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBe(true);
    expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBe(true);
    // The barrier is fully silent to the TL — no [批屏障] notices even on
    // compaction failure (the batch dispatches as-is, fail-open).
    const notices = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[0].content as string);
    expect(notices.some((n) => n.includes("[批屏障]"))).toBe(false);
    // finally-reset invariant: both members back to idle after the barrier
    expect(memberOpsStates.get("a")).toBe("idle");
    expect(memberOpsStates.get("b")).toBe("idle");
  });

  it("barrier is fully silent: zero notices when compaction is needed and succeeds", async () => {
    setup = setupBarrier({
      states: { a: "idle", b: "idle" },
      handles: { a: { stats: () => usageResponse(95, 190000) } },
    });
    ({ executeFn, pi } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    const notices = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[0].content as string);
    expect(notices.some((n) => n.includes("[批屏障]"))).toBe(false);
  });

  it("maxWait budget exceeded: stops remaining compactions, un-attempted member gets NO skip", async () => {
    vi.useFakeTimers();
    try {
      let resolveCompactA: (v: any) => void;
      const compactAPromise = new Promise((r) => { resolveCompactA = r; });
      setup = setupBarrier({
        budgetMinutes: 1, // 1-minute total budget
        states: { a: "idle", b: "idle" },
        handles: {
          a: { stats: () => usageResponse(95, 190000), compact: () => compactAPromise },
          b: { stats: () => usageResponse(90, 180000) },
        },
      });
      ({ executeFn, order, pi, messageQueue } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(["stats:a", "stats:b", "compact:a"]); // b not compacted yet

      // A's compaction eats the whole budget
      await vi.advanceTimersByTimeAsync(61_000);
      resolveCompactA!({ type: "response", command: "compact", success: true, data: {} });
      await settleAllIdleGate();
      await execPromise;

      // B never compacted → B's message carries NO skip (inline path gets a
      // second chance naturally). A attempted → skip.
      expect(order.filter((e) => e.startsWith("compact:"))).toEqual(["compact:a"]);
      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBe(true);
      expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBeUndefined();
      const notices = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[0].content as string);
      expect(notices.some((n) => n.includes("[批屏障]"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a compacting member to reach idle instead of re-compacting (E3), then aligns", async () => {
    vi.useFakeTimers();
    try {
      setup = setupBarrier({
        states: { a: "compacting", b: "idle" }, // a: inline compaction already in flight
        handles: { b: { stats: () => usageResponse(95, 190000) } },
      });
      ({ executeFn, order, pi, memberOpsStates, messageQueue } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(0);

      // a is compacting → NO stats/compact for a; the barrier waits (1s poll)
      expect(order).toEqual([]);
      // The wait is silent — the barrier is internal to the tool call
      const notices = (pi.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((c: any[]) => c[0].content as string);
      expect(notices.some((n) => n.includes("[批屏障]"))).toBe(false);

      // a's in-flight compaction finishes (simulated by the inline path resetting state)
      memberOpsStates.set("a", "idle");
      await vi.advanceTimersByTimeAsync(1000);
      await settleAllIdleGate();
      await execPromise;

      // b compacted (over threshold); both enqueued only after a is idle;
      // a never re-compacted and carries no skip (not attempted by the barrier)
      expect(order).toEqual(["stats:b", "compact:b", "enqueue:a", "enqueue:b"]);
      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBeUndefined();
      expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Phase 2: toWait member whose compaction_end arrives during the wait IS attempted (settled via event)", async () => {
    // attempted 语义修正（alpha P2）：skipAutoCompact 仅在实际收到压缩结束
    // 信号（compact 响应或 compaction_end）的成员上打标。toWait 成员的压缩
    // 经事件结清 → 打标——其消息直接派发，不再触发冗余的第二次压缩检查。
    vi.useFakeTimers();
    try {
      setup = setupBarrier({
        states: { a: "compacting", b: "idle" },
        handles: { b: { stats: () => usageResponse(10, 1000) } }, // below threshold
      });
      ({ executeFn, order, memberOpsStates, messageQueue, autoCompact } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(0);

      // a's compaction ends via the event (branch: markCompactionEnd + close → idle)
      autoCompact.markCompactionEnd("a");
      memberOpsStates.set("a", "idle");
      await vi.advanceTimersByTimeAsync(1000);
      await settleAllIdleGate();
      await execPromise;

      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBe(true);
      expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBeUndefined();
      expect(memberOpsStates.get("a")).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("Phase 2: compact lease timeout keeps the member compacting and NOT attempted (unsettled → no marker)", async () => {
    // 超时未结清：不计 attempt、不打标（由等待流程接管——批消息在 commit
    // 阶段经 sendToMember 的 compacting 分支入 pending，compaction_end 或
    // 轮询兜底 flush；不再跳过压缩检查）。E1：enqueue 仍在屏障之后。
    vi.useFakeTimers();
    try {
      let rejectCompact!: (e: Error) => void;
      const compactGate = new Promise((_, rej) => { rejectCompact = rej; });
      setup = setupBarrier({
        states: { a: "idle", b: "idle" },
        handles: {
          a: { stats: () => usageResponse(95, 190000), compact: () => compactGate },
          b: { stats: () => usageResponse(10, 1000) }, // below threshold
        },
      });
      ({ executeFn, order, memberOpsStates, messageQueue } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(0);

      // a's compact lease times out (member-side compaction may still run)
      rejectCompact!(new Error('Command to "a" timed out after 600000ms'));
      // a 保持 compacting（active）→ 门控去抖永不满足；统一等待预算（15 分钟）
      // 到期后以超时诊断结束等待（而非永久挂起）。
      await vi.advanceTimersByTimeAsync(15 * 60_000 + WAIT_IDLE_CHECK_INTERVAL_MS);
      await execPromise;

      // a stays compacting (NOT reset — the flush is the waiting flow's job),
      // not attempted → its message carries NO skipAutoCompact.
      expect(memberOpsStates.get("a")).toBe("compacting");
      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBeUndefined();
      expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBeUndefined();
      // E1: the batch still commits only after the barrier's compacts settled
      // (stats run in parallel, then the serial compact).
      expect(order).toEqual(["stats:a", "stats:b", "compact:a", "enqueue:a", "enqueue:b"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Phase 2: timeout settled by compaction_end during the barrier → member IS attempted (no second compact)", async () => {
    // 事件在屏障期间到达（在飞守卫记录心跳、分支不复位）；租约随后超时。
    // 屏障按心跳计数将 a 判为已结清 → 打标：a 的批消息带 skipAutoCompact
    // （直接派发路径），杜绝第二个压缩。
    vi.useFakeTimers();
    try {
      let rejectCompact!: (e: Error) => void;
      const compactGate = new Promise((_, rej) => { rejectCompact = rej; });
      setup = setupBarrier({
        states: { a: "idle", b: "idle" },
        handles: {
          a: { stats: () => usageResponse(95, 190000), compact: () => compactGate },
        },
      });
      ({ executeFn, order, memberOpsStates, messageQueue, autoCompact } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(0);

      // The member-side compaction finished; the branch processed the event
      // while the lease was in flight (heartbeat recorded, state unchanged).
      autoCompact.markCompactionEnd("a");
      rejectCompact!(new Error('Command to "a" timed out after 600000ms')); // response delayed past lease
      await settleAllIdleGate();
      await execPromise;

      // Settled via compaction_end → attempted → a's message IS marked.
      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBe(true);
      // 审查建议 3: settledByHeartbeat lets the barrier close the lifecycle
      // IN-LOOP — a is idle at COMMIT, so its message dispatches directly
      // (no fallback-watcher round for the deferred heartbeat).
      expect(memberOpsStates.get("a")).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("WAIT releases when a toWait member crashes mid-compaction — no hang, even with unlimited budget", async () => {
    vi.useFakeTimers();
    try {
      setup = setupBarrier({
        budgetMinutes: 0, // unlimited — must NOT hang forever
        states: { a: "compacting", b: "idle" },
        handles: { b: { stats: () => usageResponse(95, 190000) } },
      });
      ({ executeFn, order, memberOpsStates, messageQueue } = setup);

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual([]); // waiting on a's in-flight compaction

      // a's process dies mid-compaction (process_exit → crashed). The barrier
      // must release: compaction is meaningless for a crashed member.
      memberOpsStates.set("a", "crashed");
      await vi.advanceTimersByTimeAsync(1000);
      await settleAllIdleGate();
      await execPromise;

      expect(order).toEqual(["stats:b", "compact:b", "enqueue:a", "enqueue:b"]);
      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBeUndefined();
      expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("member inter-sends queued during a barrier compaction are flushed after it (D2 orphan fix)", async () => {
    vi.useFakeTimers();
    try {
      let resolveCompactA: (v: any) => void;
      const compactAPromise = new Promise((r) => { resolveCompactA = r; });
      setup = setupBarrier({
        states: { a: "idle", b: "idle" },
        handles: {
          a: { stats: () => usageResponse(95, 190000), compact: () => compactAPromise },
          b: { stats: () => usageResponse(50, 100000) },
        },
      });
      const {
        executeFn,
        order,
        pi,
        memberOpsStates,
        messageQueue,
        lastPendingCorrId,
        handles,
        autoCompact,
        responseWaiter,
      } = setup;

      // Build a real sendToMember sharing the SAME runtime + states as the barrier
      // (this is what the router does for member inter-sends / Inspector direct).
      const { createSendToMember } = await import("../channel/event-handler");
      const sendToMember = createSendToMember({
        pi,
        memberOpsStates,
        memberHandles: handles,
        responseWaiter,
        lastPendingCorrId,
        getAutoCompact: () => defaultCfg,
        autoCompact,
      });

      const execPromise = executeFn("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      // Microtask drain: stats (parallel) → compact:a (serial, held) started.
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toContain("compact:a");

      // Member b → a inter-send arrives while a is compacting inside the barrier:
      // queued into the shared pending, NOT dispatched.
      sendToMember("a", { id: "inter-1", from: "b", to: "a", content: "inter-send", timestamp: Date.now() });
      expect(order.filter((e) => e.startsWith("prompt:"))).toEqual([]);

      // Barrier compaction finishes (endCompaction resets state only) → COMMIT enqueues.
      resolveCompactA!({ type: "response", command: "compact", success: true, data: {} });
      await settleAllIdleGate();
      await execPromise;
      expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBe(true);

      // Simulate the queue drain delivering a's marked batch message to sendToMember.
      // The direct-dispatch path must flush the queued inter-send FIRST (FIFO),
      // otherwise it would be silently stranded until a's next compaction cycle.
      sendToMember("a", { id: "batch-1", from: "tl", to: "a", content: "task-a", timestamp: Date.now(), skipAutoCompact: true });

      const prompts = (handles.get("a")!.sendCommand as ReturnType<typeof vi.fn>).mock.calls
        .map((c: any[]) => c[0].message as string);
      expect(prompts[0]).toContain("inter-send");
      expect(prompts[1]).toContain("task-a");
      expect(prompts).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dedupes same-member multi-tasks: one stats query + one compaction for the member", async () => {
    setup = setupBarrier({
      states: { a: "idle", b: "idle" },
      handles: {
        a: { stats: () => usageResponse(95, 190000) },
        b: { stats: () => usageResponse(50, 100000) },
      },
    });
    ({ executeFn, order, messageQueue } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a1" },
        { to: "a", content: "task-a2" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    expect(order.filter((e) => e === "stats:a")).toHaveLength(1);
    expect(order.filter((e) => e === "compact:a")).toHaveLength(1);
    // both a-tasks carry the marker (a attempted)
    expect(enqueuedFor(messageQueue, "a").map((m) => m.skipAutoCompact)).toEqual([true, true]);
    expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBeUndefined();
  });

  it("single-task path: zero pre-check (no stats), message carries NO marker", async () => {
    setup = setupBarrier({
      states: { a: "idle" },
      handles: { a: { stats: () => usageResponse(95, 190000) } },
    });
    ({ executeFn, order, messageQueue } = setup);

    await executeAndSettle({
      tasks: [{ to: "a", content: "task-a" }],
      nextSteps: "next",
    });

    expect(order).toEqual(["enqueue:a"]);
    expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBeUndefined();
  });

  it("disabled auto-compaction: zero pre-check even for batches", async () => {
    setup = setupBarrier({
      cfg: { ...defaultCfg, enabled: false },
      states: { a: "idle", b: "idle" },
      handles: { a: { stats: () => usageResponse(95, 190000) } },
    });
    ({ executeFn, order, messageQueue } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    expect(order).toEqual(["enqueue:a", "enqueue:b"]);
    expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBeUndefined();
    expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBeUndefined();
  });

  it("to:\"all\" entries are rejected by existing validation — broadcasts are not batch semantics (E13)", async () => {
    setup = setupBarrier({
      states: { a: "idle" },
      handles: { a: { stats: () => usageResponse(95, 190000) } },
    });
    ({ executeFn, order, messageQueue } = setup);

    const result = await executeAndSettle({
      tasks: [
        { to: "all", content: "broadcast" },
        { to: "a", content: "task-a" },
      ],
      nextSteps: "next",
    });

    // "all" is not a member — the existing unknown-target validation rejects
    // the batch BEFORE any barrier work: zero pre-check, zero enqueue. The
    // barrier never sees broadcast entries (they are filtered out of the
    // explicit target set by construction).
    expect(order).toEqual([]);
    expect(result.content[0].text).toContain("不存在或未启动");
    expect(messageQueue.enqueue).not.toHaveBeenCalled();
  });

  it("member with no handle is skipped by the barrier (fail-open), others proceed", async () => {
    setup = setupBarrier({
      states: { a: "idle", b: "idle" },
      handles: { b: { stats: () => usageResponse(95, 190000) } }, // a has NO handle
    });
    ({ executeFn, order, messageQueue } = setup);

    await executeAndSettle({
      tasks: [
        { to: "a", content: "task-a" },
        { to: "b", content: "task-b" },
      ],
      nextSteps: "next",
    });

    expect(order.filter((e) => e.startsWith("stats:"))).toEqual(["stats:b"]);
    expect(enqueuedFor(messageQueue, "a")[0].skipAutoCompact).toBeUndefined();
    expect(enqueuedFor(messageQueue, "b")[0].skipAutoCompact).toBe(true);
  });

  it("等待收尾清掉未回复成员的 corrId 残留（闲置释放判定不留假在途）", async () => {
    setup = setupBarrier({ states: { a: "idle" }, handles: { a: {} } });
    ({ executeFn, messageQueue, lastPendingCorrId } = setup);
    // 该成员永不回复：等待门控只收集到空结果。
    setup.responseWaiter.waitForResponse = vi.fn(
      () => new Promise<never>(() => {})
    ) as any;

    const result = await executeAndSettle({
      tasks: [{ to: "a", content: "task-a" }],
      nextSteps: "next",
    });

    expect(result.content[0].text).toContain("未收到回复");
    expect(setup.responseWaiter.cancelByCorrId).toHaveBeenCalledTimes(1);
    // 关键：残留的 corrId 必须清掉，否则释放扫描会永远把该成员当成「有在途任务」。
    expect(lastPendingCorrId.has("a")).toBe(false);
  });

  it("S3：同成员在等待收尾前又被派发（新 corrId）→ 不误删新 corrId", async () => {
    setup = setupBarrier({ states: { a: "idle" }, handles: { a: {} } });
    ({ executeFn, messageQueue, lastPendingCorrId } = setup);
    setup.responseWaiter.waitForResponse = vi.fn(
      () => new Promise<never>(() => {})
    ) as any;

    // 模拟「本次等待收尾前，同成员又起了一次派发」：最新 corrId 已被覆盖。
    const originalEnqueue = messageQueue.enqueue as any;
    (messageQueue.enqueue as any) = vi.fn((msg: any) => {
      originalEnqueue(msg);
      lastPendingCorrId.set(msg.to, "newer-corr");
    });

    await executeAndSettle({
      tasks: [{ to: "a", content: "task-a" }],
      nextSteps: "next",
    });

    // 收尾清理只能删自己那条 corrId，不能把更新的值一并删掉（否则下一次等待
    // 的配对信息丢失、闲置释放判定也会误判）。
    expect(lastPendingCorrId.get("a")).toBe("newer-corr");
  });

  it("non-barrier paths produce NO marked messages (summarizer hard requirement)", async () => {
    // Legacy call without DI (no getAutoCompact/getHandle/autoCompact): batch
    // messages must go through the exact legacy path — no marker anywhere.
    const orderLegacy: string[] = [];
    const piLegacy = createMockPi();
    const states = new Map<string, MemberOperationalState>([["a", "idle"], ["b", "idle"]]);
    let execLegacy: Function = () => {};
    piLegacy.registerTool = vi.fn((def: any) => {
      if (def.name === "team_send_and_wait") execLegacy = def.execute;
    });
    const mqLegacy = createMockMessageQueue(orderLegacy);
    registerTlTools({
      pi: piLegacy,
      manager: createMockManager(),
      responseWaiter: createMockResponseWaiter(),
      memberOpsStates: states,
      lastPendingCorrId: new Map<string, string>(),
      messageQueue: mqLegacy,
      // NOTE: no getAutoCompact / getHandle / autoCompact
    });

    // all-idle 门控：legacy 路径同样必须等到全员空闲才结束等待。
    vi.useFakeTimers();
    try {
      const execPromise = execLegacy("call-1", {
        tasks: [
          { to: "a", content: "task-a" },
          { to: "b", content: "task-b" },
        ],
        nextSteps: "next",
      });
      await vi.advanceTimersByTimeAsync(
        WAIT_IDLE_CHECK_INTERVAL_MS * (WAIT_IDLE_REQUIRED_CONSECUTIVE + 2)
      );
      await execPromise;
    } finally {
      vi.useRealTimers();
    }

    expect(orderLegacy).toEqual(["enqueue:a", "enqueue:b"]);
    expect(enqueuedFor(mqLegacy, "a")[0].skipAutoCompact).toBeUndefined();
    expect(enqueuedFor(mqLegacy, "b")[0].skipAutoCompact).toBeUndefined();
  });
});
