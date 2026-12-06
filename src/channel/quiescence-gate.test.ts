import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  waitForQuiescence,
  decideProbeStopped,
  QUIESCENCE_PROBE_AFTER_MS,
  QUIESCENCE_RECHECK_MS,
  type QuiescenceProbeSnapshot,
  type QuiescenceSignal,
} from "./quiescence-gate";
import { createMemberRunTracker } from "./member-run-tracker";
import type { MemberOperationalState } from "../session/context";

// ── Helpers ────────────────────────────────────────────────

interface FakeSignal extends QuiescenceSignal {
  setQuiescent(name: string, value: boolean): void;
  subscriberCount(): number;
}

/**
 * Fake lifecycle signal: a per-member quiescent bit + real subscribe semantics.
 * `setQuiescent` flips the bit and notifies subscribers (like a tracker event).
 */
function createFakeSignal(opts?: { probe?: (name: string) => Promise<boolean | null> }): FakeSignal {
  const states = new Map<string, boolean>();
  const subscribers = new Set<() => void>();
  return {
    isQuiescent: (name) => states.get(name) ?? true,
    subscribe: (cb) => {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
    probe: opts?.probe,
    setQuiescent(name, value) {
      states.set(name, value);
      for (const cb of [...subscribers]) cb();
    },
    subscriberCount: () => subscribers.size,
  };
}

/** Real tracker adapted to the signal interface (production shape). */
function trackerSignal(): { signal: QuiescenceSignal; tracker: ReturnType<typeof createMemberRunTracker> } {
  const tracker = createMemberRunTracker();
  return {
    tracker,
    signal: {
      isQuiescent: (name) => tracker.isQuiescent(name),
      subscribe: (cb) => tracker.subscribe(cb),
    },
  };
}

/** Collects whether a pending promise has settled (without awaiting it). */
function watch<T>(promise: Promise<T>): { settled: () => boolean; value: () => T | undefined } {
  let done = false;
  let result: T | undefined;
  void promise.then((r) => {
    done = true;
    result = r;
  });
  return { settled: () => done, value: () => result };
}

const flushMicrotasks = () => vi.advanceTimersByTimeAsync(0);

describe("waitForQuiescence — 已停判定", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("全员已停 → 立即返回：不创建任何定时器，也不推进 0ms 以上", async () => {
    const states = new Map<string, MemberOperationalState>([
      ["analyzer", "idle"],
      ["worker", "crashed"],
    ]);
    const signal = createFakeSignal();

    const result = await waitForQuiescence(states, signal, 60_000);

    expect(result).toEqual({ timedOut: false, stuckMembers: [], elapsedMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
    // Subscription is removed before the caller sees the result.
    expect(signal.subscriberCount()).toBe(0);
  });

  it("状态表 idle 但运行仍活跃（重试退避）→ 继续等；agent_settled 后立即放行", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);
    const signal = createFakeSignal();
    signal.setQuiescent("worker", false); // agent_end, settlement window

    const promise = waitForQuiescence(states, signal, 60_000);
    const seen = watch(promise);

    await vi.advanceTimersByTimeAsync(QUIESCENCE_RECHECK_MS);
    expect(seen.settled()).toBe(false);

    signal.setQuiescent("worker", true); // agent_settled
    const result = await promise;
    expect(result.timedOut).toBe(false);
    expect(seen.settled()).toBe(true);
  });

  it("已交回答后的阈值压缩 → 立即放行；溢出压缩 → 继续等，压缩结束 + settle 才放行", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);

    // (a) threshold compaction after agent_end is "stopped" — a gate started
    // while it is running resolves immediately.
    const threshold = trackerSignal();
    threshold.tracker.onEvent("worker", { type: "agent_start" });
    threshold.tracker.onEvent("worker", { type: "agent_end" });
    threshold.tracker.onEvent("worker", { type: "compaction_start", reason: "threshold" });
    await expect(
      waitForQuiescence(states, threshold.signal, 60_000)
    ).resolves.toMatchObject({ timedOut: false, stuckMembers: [] });

    // (b) overflow compaction may still produce a real answer → keep waiting
    const overflow = trackerSignal();
    overflow.tracker.onEvent("worker", { type: "agent_start" });
    overflow.tracker.onEvent("worker", { type: "agent_end" });
    overflow.tracker.onEvent("worker", { type: "compaction_start", reason: "overflow" });
    const p2 = waitForQuiescence(states, overflow.signal, 60_000);
    const seen = watch(p2);
    await vi.advanceTimersByTimeAsync(QUIESCENCE_RECHECK_MS);
    expect(seen.settled()).toBe(false);

    overflow.tracker.onEvent("worker", { type: "compaction_end" });
    await vi.advanceTimersByTimeAsync(QUIESCENCE_RECHECK_MS);
    expect(seen.settled()).toBe(false);

    overflow.tracker.onEvent("worker", { type: "agent_settled" });
    await expect(p2).resolves.toMatchObject({ timedOut: false, stuckMembers: [] });
  });

  it("成员崩溃/停止 → 立即返回（不挂到预算）", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "working"]]);
    const { signal, tracker } = trackerSignal();
    tracker.onEvent("worker", { type: "agent_start" });

    const promise = waitForQuiescence(states, signal, 60_000);
    // process_exit clears the run lifecycle and the state table says stopped.
    states.set("worker", "stopped");
    tracker.onEvent("worker", { type: "process_exit" });

    await expect(promise).resolves.toMatchObject({ timedOut: false, stuckMembers: [], elapsedMs: 0 });
  });

  it("预算到期 → timedOut + 卡死名单（状态在跑 / 运行在跑都算）", async () => {
    const states = new Map<string, MemberOperationalState>([
      ["worker", "working"],
      ["analyzer", "idle"],
      ["reviewer", "idle"],
    ]);
    const signal = createFakeSignal();
    signal.setQuiescent("analyzer", false); // state idle, run still active
    signal.setQuiescent("reviewer", true);

    const promise = waitForQuiescence(states, signal, 30_000);
    const seen = watch(promise);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(seen.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;
    expect(result.timedOut).toBe(true);
    expect(result.stuckMembers).toEqual(["worker", "analyzer"]);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(30_000);
  });

  it("空名册 → 立即返回", async () => {
    const result = await waitForQuiescence(new Map(), createFakeSignal(), 60_000);
    expect(result).toEqual({ timedOut: false, stuckMembers: [], elapsedMs: 0 });
  });

  it("immediateOnly：不订阅/不建定时器；未停 → timedOut 诊断，已停 → 正常放行", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "working"]]);
    const signal = createFakeSignal();

    const pending = await waitForQuiescence(states, signal, 60_000, { immediateOnly: true });
    expect(pending).toEqual({ timedOut: true, stuckMembers: ["worker"], elapsedMs: 0 });
    expect(signal.subscriberCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    states.set("worker", "idle");
    const stopped = await waitForQuiescence(states, signal, 60_000, { immediateOnly: true });
    expect(stopped).toEqual({ timedOut: false, stuckMembers: [], elapsedMs: 0 });
  });
});

describe("waitForQuiescence — 探针兜底", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("运行标记卡住 5 秒 → 探针说没在跑 → 放行（只询问一次）", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);
    const probe = vi.fn().mockResolvedValue(true);
    const signal = createFakeSignal({ probe });
    signal.setQuiescent("worker", false);

    const promise = waitForQuiescence(states, signal, 60_000);
    const seen = watch(promise);

    await vi.advanceTimersByTimeAsync(QUIESCENCE_PROBE_AFTER_MS - QUIESCENCE_RECHECK_MS);
    expect(probe).not.toHaveBeenCalled();
    expect(seen.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(QUIESCENCE_RECHECK_MS);
    const result = await promise;
    expect(result.timedOut).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("worker");
  });

  it("探针确认后成员又开始新回合 → 旧的释放标记作废，不提前放行", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);
    // The probe answers "stopped", but a new run has already started before the
    // answer lands (state table becomes busy again).
    const probe = vi.fn(async () => {
      states.set("worker", "working");
      return true;
    });
    const signal = createFakeSignal({ probe });
    signal.setQuiescent("worker", false);

    const promise = waitForQuiescence(states, signal, 60_000);
    const seen = watch(promise);

    await vi.advanceTimersByTimeAsync(QUIESCENCE_PROBE_AFTER_MS);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(seen.settled()).toBe(false); // busy by state → not released

    // The new run ends, but the run lifecycle is still (incorrectly) active.
    // The stale "probe said stopped" verdict must NOT release the gate.
    states.set("worker", "idle");
    await vi.advanceTimersByTimeAsync(QUIESCENCE_RECHECK_MS);
    expect(seen.settled()).toBe(false);

    signal.setQuiescent("worker", true);
    await expect(promise).resolves.toMatchObject({ timedOut: false });
  });

  it("探针说在跑 → 继续等（不再重复询问），到预算才放行", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);
    const probe = vi.fn().mockResolvedValue(false);
    const signal = createFakeSignal({ probe });
    signal.setQuiescent("worker", false);

    const promise = waitForQuiescence(states, signal, 30_000);
    const seen = watch(promise);

    await vi.advanceTimersByTimeAsync(QUIESCENCE_PROBE_AFTER_MS);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(seen.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe).toHaveBeenCalledTimes(1); // at most one probe per member per wait
    expect(seen.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(15_000);
    await expect(promise).resolves.toEqual({
      timedOut: true,
      stuckMembers: ["worker"],
      elapsedMs: 30_000,
    });
  });

  it("探针失败（拒绝）→ 不改变判定，继续等到预算", async () => {
    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);
    const probe = vi.fn().mockRejectedValue(new Error("get_state timeout"));
    const signal = createFakeSignal({ probe });
    signal.setQuiescent("worker", false);

    const promise = waitForQuiescence(states, signal, 20_000);
    const seen = watch(promise);

    await vi.advanceTimersByTimeAsync(QUIESCENCE_PROBE_AFTER_MS);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(seen.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(15_000);
    await expect(promise).resolves.toMatchObject({ timedOut: true, stuckMembers: ["worker"] });
  });
});

describe("decideProbeStopped — 探针三条件矩阵", () => {
  const rows: Array<[string, QuiescenceProbeSnapshot | null, boolean | null]> = [
    ["流式中", { isStreaming: true, isCompacting: false, pendingMessageCount: 0 }, false],
    ["压缩中", { isStreaming: false, isCompacting: true, pendingMessageCount: 0 }, false],
    ["有排队消息", { isStreaming: false, isCompacting: false, pendingMessageCount: 2 }, false],
    ["三项全清", { isStreaming: false, isCompacting: false, pendingMessageCount: 0 }, true],
    // 版本缺字段 = 无法确认（不能当 0）；查询失败 = 无法确认。
    ["缺 pendingMessageCount", { isStreaming: false, isCompacting: false }, null],
    ["查询失败", null, null],
  ];

  it.each(rows)("%s → %s", (_label, snapshot, expected) => {
    expect(decideProbeStopped(snapshot)).toBe(expected);
  });
});

describe("waitForQuiescence — 定时器与订阅生命周期", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("定时器 unref（不持有事件循环）且 settle 后清理：退订 + 清定时器", async () => {
    const unrefInterval = vi.fn();
    const unrefTimeout = vi.fn();
    let tick: (() => void) | undefined;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((cb: () => void) => {
      tick = cb;
      return { unref: unrefInterval, ref: vi.fn() } as any;
    }) as any);
    vi.spyOn(globalThis, "setTimeout").mockImplementation((((cb: () => void) => {
      return { unref: unrefTimeout, ref: vi.fn() } as any;
    }) as any) as any);

    const states = new Map<string, MemberOperationalState>([["worker", "idle"]]);
    const signal = createFakeSignal();
    signal.setQuiescent("worker", false);

    const promise = waitForQuiescence(states, signal, 60_000);
    expect(unrefInterval).toHaveBeenCalledTimes(1);
    expect(unrefTimeout).toHaveBeenCalledTimes(1);
    expect(signal.subscriberCount()).toBe(1);

    signal.setQuiescent("worker", true);
    const result = await promise;

    expect(result.timedOut).toBe(false);
    // 订阅已退订：等待返回后再翻转也不会再次回调（无订阅者）。
    expect(signal.subscriberCount()).toBe(0);
    // 已清理的兜底回调再被调用也不会重复结算或抛错。
    expect(() => tick?.()).not.toThrow();
  });
});
