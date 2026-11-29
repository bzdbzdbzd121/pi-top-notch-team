import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createMemberSleepRegistry,
  DEFAULT_MAX_OUTBOX,
  type MemberSleepRegistry,
} from "./member-sleep";
import type { MemberProcessHandle } from "./member-process";
import type { TeamMessage } from "../channel/types";

function fakeHandle(status: "running" | "stopped" | "error" = "running"): MemberProcessHandle {
  return {
    name: "coder",
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockReturnValue({ name: "coder", pid: 1, status }),
    onEvent: vi.fn(),
    sendCommand: vi.fn(),
    sendCommandAndWait: vi.fn(),
  } as unknown as MemberProcessHandle;
}

function makeMessage(overrides: Partial<TeamMessage> = {}): TeamMessage {
  return {
    id: "m1",
    from: "tl",
    to: "coder",
    content: "do it",
    timestamp: 1,
    ...overrides,
  } as TeamMessage;
}

describe("member-sleep registry — disposition 矩阵", () => {
  let registry: MemberSleepRegistry;

  beforeEach(() => {
    registry = createMemberSleepRegistry();
  });

  it("dead：无标记、句柄不存在", () => {
    expect(registry.disposition("coder")).toBe("dead");
    expect(registry.disposition("coder", fakeHandle("stopped"))).toBe("dead");
  });

  it("running：句柄在跑", () => {
    expect(registry.disposition("coder", fakeHandle("running"))).toBe("running");
  });

  it("released：已登记休眠且句柄未在跑", () => {
    registry.noteReleased("coder", { at: 100 });
    expect(registry.disposition("coder", fakeHandle("stopped"))).toBe("released");
    expect(registry.isReleased("coder", fakeHandle("stopped"))).toBe(true);
  });

  it("running 优先于 released，并顺带清理残留标记（物理事实优先）", () => {
    registry.noteReleased("coder", { sessionFile: "/s/c.jsonl", messageCount: 3, at: 100 });
    expect(registry.disposition("coder", fakeHandle("running"))).toBe("running");
    // 残留标记被清掉（否则显示层会把运行中成员画成休眠）
    expect(registry.isReleased("coder", fakeHandle("stopped"))).toBe(false);
    expect(registry.sessionFile("coder")).toBeUndefined();
    expect(registry.releasedAt("coder")).toBeUndefined();
  });

  it("releasing：释放进行中（未结算）；结算后不再是 releasing", () => {
    expect(registry.beginRelease("coder")).toBe(true);
    expect(registry.disposition("coder", fakeHandle("running"))).toBe("releasing");
    registry.finishRelease("coder", { released: false, reason: "exit-unconfirmed" });
    expect(registry.disposition("coder", fakeHandle("stopped"))).toBe("dead");
  });

  it("waking 优先于 releasing（唤醒在飞时不能被看成可释放）", () => {
    registry.noteReleased("coder", { at: 1 });
    void registry.singleFlightWake("coder", () => new Promise(() => {}));
    expect(registry.disposition("coder", fakeHandle("running"))).toBe("waking");
  });
});

describe("member-sleep registry — 空闲计时", () => {
  it("盖章只记第一次；clearIdle 后重新盖章", () => {
    const registry = createMemberSleepRegistry();
    registry.stampIdle("coder", 1000);
    registry.stampIdle("coder", 2000);
    expect(registry.idleSince("coder")).toBe(1000);
    registry.clearIdle("coder");
    expect(registry.idleSince("coder")).toBeUndefined();
    registry.stampIdle("coder", 3000);
    expect(registry.idleSince("coder")).toBe(3000);
  });
});

describe("member-sleep registry — 释放登记", () => {
  it("beginRelease 互斥：已有未结算释放 → false；结算后可再开始", () => {
    const registry = createMemberSleepRegistry();
    expect(registry.beginRelease("coder")).toBe(true);
    expect(registry.beginRelease("coder")).toBe(false);
    registry.finishRelease("coder", { released: true });
    expect(registry.beginRelease("coder")).toBe(true);
  });

  it("beginRelease 拒绝：唤醒在飞 / 已休眠", () => {
    const registry = createMemberSleepRegistry();
    void registry.singleFlightWake("wake-in-flight", () => new Promise(() => {}));
    expect(registry.beginRelease("wake-in-flight")).toBe(false);

    registry.noteReleased("asleep", { at: 1 });
    expect(registry.beginRelease("asleep")).toBe(false);
  });

  it("finishRelease 结算 promise（唤醒侧 await 同一结果），重复结算幂等", async () => {
    const registry = createMemberSleepRegistry();
    registry.beginRelease("coder");
    const promise = registry.releasePromise("coder");
    expect(promise).toBeDefined();
    registry.finishRelease("coder", { released: true });
    registry.finishRelease("coder", { released: false, reason: "session-ended" });
    await expect(promise!).resolves.toEqual({ released: true });
  });

  it("noteReleased 记录会话文件/条数/时刻；clearReleased 全部清掉", () => {
    const registry = createMemberSleepRegistry();
    registry.noteReleased("coder", { sessionFile: "/s/c.jsonl", messageCount: 12, at: 999 });
    expect(registry.sessionFile("coder")).toBe("/s/c.jsonl");
    expect(registry.messageCountAtRelease("coder")).toBe(12);
    expect(registry.releasedAt("coder")).toBe(999);
    registry.clearReleased("coder");
    expect(registry.isReleased("coder", fakeHandle("stopped"))).toBe(false);
    expect(registry.sessionFile("coder")).toBeUndefined();
    expect(registry.messageCountAtRelease("coder")).toBeUndefined();
    expect(registry.releasedAt("coder")).toBeUndefined();
  });

  it("noteReleased 无会话文件/条数时清掉旧值（不残留上一轮）", () => {
    const registry = createMemberSleepRegistry();
    registry.noteReleased("coder", { sessionFile: "/s/c.jsonl", messageCount: 12, at: 1 });
    registry.noteReleased("coder", { at: 2 });
    expect(registry.sessionFile("coder")).toBeUndefined();
    expect(registry.messageCountAtRelease("coder")).toBeUndefined();
    expect(registry.releasedAt("coder")).toBe(2);
  });

  it("clearSessionFiles 只清路径（改名钩子用）", () => {
    const registry = createMemberSleepRegistry();
    registry.noteReleased("coder", { sessionFile: "/s/c.jsonl", messageCount: 12, at: 1 });
    registry.clearSessionFiles();
    expect(registry.sessionFile("coder")).toBeUndefined();
    expect(registry.messageCountAtRelease("coder")).toBe(12);
    expect(registry.releasedAt("coder")).toBe(1);
  });
});

describe("member-sleep registry — 单飞唤醒与失败计数", () => {
  it("并发 3 次只跑一次 run，且共享同一个 promise", async () => {
    const registry = createMemberSleepRegistry();
    let calls = 0;
    const run = vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return { ok: true };
    });
    const results = await Promise.all([
      registry.singleFlightWake("coder", run),
      registry.singleFlightWake("coder", run),
      registry.singleFlightWake("coder", run),
    ]);
    expect(calls).toBe(1);
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    // 结束后可再次唤醒（不是永久单飞）
    await registry.singleFlightWake("coder", async () => ({ ok: true }));
    expect(calls).toBe(1); // 第二次用的是匿名 run，没加 calls
    expect(registry.disposition("coder", fakeHandle("running"))).toBe("running");
  });

  it("run 抛错时 promise 拒绝且唤醒标记被清理（不锁死）", async () => {
    const registry = createMemberSleepRegistry();
    await expect(
      registry.singleFlightWake("coder", async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(registry.disposition("coder", fakeHandle("stopped"))).toBe("dead");
  });

  it("失败计数递增，成功清零", () => {
    const registry = createMemberSleepRegistry();
    expect(registry.wakeFailures("coder")).toBe(0);
    registry.noteWakeFailure("coder");
    registry.noteWakeFailure("coder");
    expect(registry.wakeFailures("coder")).toBe(2);
    registry.noteWakeSuccess("coder");
    expect(registry.wakeFailures("coder")).toBe(0);
  });
});

describe("member-sleep registry — outbox", () => {
  it("FIFO 顺序 + 原子取出（取走后尺寸归零）", () => {
    const registry = createMemberSleepRegistry();
    registry.enqueue("coder", "coder", makeMessage({ id: "a" }));
    registry.enqueue("coder", "coder", makeMessage({ id: "b" }));
    expect(registry.outboxSize("coder")).toBe(2);
    const drained = registry.drainOutbox("coder");
    expect(drained.map((e) => e.message.id)).toEqual(["a", "b"]);
    expect(registry.outboxSize("coder")).toBe(0);
    expect(registry.drainOutbox("coder")).toEqual([]);
  });

  it("入队改写 to 为具体接收者（广播原样重放会再次广播给所有人）", () => {
    const registry = createMemberSleepRegistry();
    registry.enqueue("coder", "coder", makeMessage({ to: "all" }));
    const [entry] = registry.drainOutbox("coder");
    expect(entry.receiver).toBe("coder");
    expect(entry.message.to).toBe("coder");
  });

  it("上限默认 100：溢出丢最旧并回调（不无限堆积）", () => {
    const onOutboxOverflow = vi.fn();
    const registry = createMemberSleepRegistry({ onOutboxOverflow });
    expect(DEFAULT_MAX_OUTBOX).toBe(100);
    for (let i = 0; i < DEFAULT_MAX_OUTBOX + 2; i++) {
      registry.enqueue("coder", "coder", makeMessage({ id: `m${i}` }));
    }
    expect(registry.outboxSize("coder")).toBe(DEFAULT_MAX_OUTBOX);
    const drained = registry.drainOutbox("coder");
    expect(drained[0].message.id).toBe("m2"); // m0、m1 被丢弃
    expect(onOutboxOverflow).toHaveBeenCalledTimes(2);
    expect(onOutboxOverflow.mock.calls[0][1].message.id).toBe("m0");
  });

  it("自定义上限与回调抛错不影响入队（观察者隔离）", () => {
    const registry = createMemberSleepRegistry({
      maxOutbox: 1,
      onOutboxOverflow: () => {
        throw new Error("observer boom");
      },
    });
    registry.enqueue("coder", "coder", makeMessage({ id: "a" }));
    expect(registry.enqueue("coder", "coder", makeMessage({ id: "b" }))).toBe(true);
    expect(registry.drainOutbox("coder").map((e) => e.message.id)).toEqual(["b"]);
  });
});

describe("member-sleep registry — 契约（阶段 2 消费）", () => {
  it("契约：releasing 条目结算后保留，releasePromise 仍返回已结算 promise", async () => {
    const registry = createMemberSleepRegistry();
    registry.beginRelease("coder");
    registry.finishRelease("coder", { released: true });
    const again = registry.releasePromise("coder");
    expect(again).toBeDefined();
    await expect(again!).resolves.toEqual({ released: true });
    // 新一次释放替换旧结果（不继承）
    registry.clearReleased("coder");
    registry.beginRelease("coder");
    let settled: unknown = "pending";
    void registry.releasePromise("coder")!.then((o) => (settled = o));
    await Promise.resolve();
    expect(settled).toBe("pending");
  });

  it("契约：clearAll 以 session-ended 结算在飞释放（唤醒侧 await 不会永久悬挂）", async () => {
    const registry = createMemberSleepRegistry();
    registry.beginRelease("coder");
    const promise = registry.releasePromise("coder")!;

    registry.clearAll();

    // 阶段 2 审查 S1：早先「永不结算」会留下悬挂 promise 与闭包常驻 → 现在必须结算。
    await expect(promise).resolves.toEqual({ released: false, reason: "session-ended" });
    // 结算是幂等的：后续 finishRelease 不再改变结果
    registry.finishRelease("coder", { released: true });
    await expect(promise).resolves.toEqual({ released: false, reason: "session-ended" });
    expect(registry.releasePromise("coder")).toBeUndefined();
  });
});

describe("member-sleep registry — clearAll", () => {
  it("清空全部登记（会话结束/新会话防跨会话残留）", async () => {
    const registry = createMemberSleepRegistry();
    registry.noteReleased("a", { sessionFile: "/s/a.jsonl", messageCount: 1, at: 1 });
    registry.stampIdle("b", 10);
    registry.noteWakeFailure("c");
    registry.enqueue("d", "d", makeMessage());
    registry.beginRelease("e");
    void registry.singleFlightWake("f", () => new Promise(() => {}));

    registry.clearAll();

    expect(registry.isReleased("a", fakeHandle("stopped"))).toBe(false);
    expect(registry.sessionFile("a")).toBeUndefined();
    expect(registry.idleSince("b")).toBeUndefined();
    expect(registry.wakeFailures("c")).toBe(0);
    expect(registry.outboxSize("d")).toBe(0);
    expect(registry.releasePromise("e")).toBeUndefined();
    expect(registry.disposition("f", fakeHandle("stopped"))).toBe("dead");
  });
});
