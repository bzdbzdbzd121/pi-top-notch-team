import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemberRunTracker, type MemberRunTracker } from "./member-run-tracker";

// ── Fixtures ───────────────────────────────────────────────

/**
 * Raw member RPC event factories. Event names are the ones pi actually emits
 * (`compaction_start` / `compaction_end`); `auto_compaction_*` does not exist.
 */
const ev = {
  agentStart: () => ({ type: "agent_start" }),
  agentEnd: (willRetry?: boolean) => ({ type: "agent_end", willRetry }),
  agentSettled: () => ({ type: "agent_settled" }),
  compactionStart: (reason?: string) => ({ type: "compaction_start", reason }),
  compactionEnd: () => ({ type: "compaction_end" }),
  processExit: () => ({ type: "process_exit" }),
  processError: () => ({ type: "process_error" }),
};

function snapshot(tracker: MemberRunTracker, name = "coder") {
  return tracker.stats()[name];
}

/** Shortcut: replay an event sequence from a fresh tracker. */
function run(...events: { type?: string }[]): MemberRunTracker {
  const tracker = createMemberRunTracker();
  for (const event of events) tracker.onEvent("coder", event);
  return tracker;
}

// ── Event → state mapping（与方案 §7.1 表格逐行对应）────────

describe("member-run-tracker — 事件映射矩阵", () => {
  it("无记录成员视为已停：没有运行证据，不需要先收到任何事件", () => {
    const tracker = createMemberRunTracker();
    expect(tracker.isQuiescent("coder")).toBe(true);
    expect(tracker.size()).toBe(0);
  });

  it("agent_start → 运行中，未停；agent_settled 才清零", () => {
    const started = run(ev.agentStart());
    expect(started.isQuiescent("coder")).toBe(false);
    expect(snapshot(started)).toEqual({
      runActive: true,
      awaitingContinuation: false,
      postAnswerCompaction: false,
    });

    started.onEvent("coder", ev.agentSettled());
    expect(started.isQuiescent("coder")).toBe(true);
    expect(snapshot(started)).toEqual({
      runActive: false,
      awaitingContinuation: false,
      postAnswerCompaction: false,
    });
  });

  it("agent_end 同时置 runActive 与 awaitingContinuation：漏收 agent_start 也不会误判成已停", () => {
    // Only agent_end observed — agent_start was lost on the wire.
    const tracker = run(ev.agentEnd());
    expect(tracker.isQuiescent("coder")).toBe(false);
    expect(snapshot(tracker)).toEqual({
      runActive: true,
      awaitingContinuation: true,
      postAnswerCompaction: false,
    });
  });

  it("agent_end 带 willRetry 也不放行：重试仍属于本轮运行", () => {
    const tracker = run(ev.agentStart(), ev.agentEnd(true));
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("agent_end 之后的阈值压缩算已停（已交出回答，不会再产出新内容）", () => {
    const tracker = run(ev.agentStart(), ev.agentEnd(), ev.compactionStart("threshold"));
    expect(snapshot(tracker)).toEqual({
      runActive: true,
      awaitingContinuation: true,
      postAnswerCompaction: true,
    });
    expect(tracker.isQuiescent("coder")).toBe(true);
  });

  it("回合内的阈值压缩不豁免：还在跑的这一轮会继续产出", () => {
    const tracker = run(ev.agentStart(), ev.compactionStart("threshold"));
    expect(snapshot(tracker)?.postAnswerCompaction).toBe(false);
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("agent_end 之后的溢出压缩不算已停（保守方向，宁多等不早返回）", () => {
    const tracker = run(ev.agentStart(), ev.agentEnd(), ev.compactionStart("overflow"));
    expect(snapshot(tracker)?.postAnswerCompaction).toBe(false);
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("手动压缩与缺 reason 的压缩都不豁免：只有 threshold 才是回合后的整理", () => {
    const manual = run(ev.agentStart(), ev.agentEnd(), ev.compactionStart("manual"));
    expect(manual.isQuiescent("coder")).toBe(false);

    const missing = run(ev.agentStart(), ev.agentEnd(), ev.compactionStart());
    expect(missing.isQuiescent("coder")).toBe(false);
  });

  it("compaction_end 清 postAnswerCompaction：运行仍标记活跃，回到未停", () => {
    const tracker = run(
      ev.agentStart(),
      ev.agentEnd(),
      ev.compactionStart("threshold"),
      ev.compactionEnd()
    );
    expect(snapshot(tracker)).toEqual({
      runActive: true,
      awaitingContinuation: true,
      postAnswerCompaction: false,
    });
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("阈值压缩期间 agent_start（续跑）清 postAnswerCompaction → 未停", () => {
    const tracker = run(
      ev.agentStart(),
      ev.agentEnd(),
      ev.compactionStart("threshold"),
      ev.agentStart()
    );
    expect(snapshot(tracker)).toEqual({
      runActive: true,
      awaitingContinuation: false,
      postAnswerCompaction: false,
    });
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("process_exit / process_error 清零（从 awaiting 与从阈值压缩两条路径）", () => {
    const exited = run(ev.agentStart(), ev.agentEnd(), ev.processExit());
    expect(exited.isQuiescent("coder")).toBe(true);
    expect(snapshot(exited)?.runActive).toBe(false);

    const errored = run(
      ev.agentStart(),
      ev.agentEnd(),
      ev.compactionStart("threshold"),
      ev.processError()
    );
    expect(errored.isQuiescent("coder")).toBe(true);
    expect(snapshot(errored)).toEqual({
      runActive: false,
      awaitingContinuation: false,
      postAnswerCompaction: false,
    });
  });

  it("未知事件与重复事件不改变状态，也不分配新快照（同引用）", () => {
    const tracker = run(ev.agentStart());
    const before = snapshot(tracker);
    for (const type of ["message_start", "message_update", "turn_end", "tool_execution_end", "response"]) {
      tracker.onEvent("coder", { type });
    }
    expect(snapshot(tracker)).toBe(before);

    tracker.onEvent("coder", ev.agentStart());
    expect(snapshot(tracker)).toBe(before);
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("compaction_end 在没有阈值压缩标记时是 no-op（同引用）", () => {
    const tracker = run(ev.agentStart(), ev.agentEnd());
    const before = snapshot(tracker);
    tracker.onEvent("coder", ev.compactionEnd());
    expect(snapshot(tracker)).toBe(before);
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("阈值压缩期间到达的 agent_end 清 postAnswerCompaction（回到等待 settle）", () => {
    const tracker = run(ev.agentStart(), ev.agentEnd(), ev.compactionStart("threshold"));
    expect(tracker.isQuiescent("coder")).toBe(true);

    tracker.onEvent("coder", ev.agentEnd());
    expect(snapshot(tracker)).toEqual({
      runActive: true,
      awaitingContinuation: true,
      postAnswerCompaction: false,
    });
    expect(tracker.isQuiescent("coder")).toBe(false);
  });

  it("成员之间互不影响", () => {
    const tracker = createMemberRunTracker();
    tracker.onEvent("a", ev.agentStart());
    tracker.onEvent("b", ev.agentSettled());
    expect(tracker.isQuiescent("a")).toBe(false);
    expect(tracker.isQuiescent("b")).toBe(true);
  });
});

// ── markSettled / 清理 ────────────────────────────────────

describe("member-run-tracker — markSettled 与清理", () => {
  it("markSettled 强制清零（探针确认后放行）", () => {
    const tracker = run(ev.agentStart(), ev.agentEnd());
    tracker.markSettled("coder");
    expect(tracker.isQuiescent("coder")).toBe(true);
    expect(snapshot(tracker)).toEqual({
      runActive: false,
      awaitingContinuation: false,
      postAnswerCompaction: false,
    });
  });

  it("markSettled 对无记录成员是 no-op，不创建条目", () => {
    const tracker = createMemberRunTracker();
    tracker.markSettled("ghost");
    expect(tracker.isQuiescent("ghost")).toBe(true);
    expect(tracker.size()).toBe(0);
  });

  it("clear 删除单个成员；clearAll 清空全部；重复调用无副作用", () => {
    const tracker = createMemberRunTracker();
    tracker.onEvent("a", ev.agentStart());
    tracker.onEvent("b", ev.agentStart());

    tracker.clear("a");
    expect(tracker.isQuiescent("a")).toBe(true);
    expect(snapshot(tracker, "a")).toBeUndefined();
    expect(tracker.size()).toBe(1);

    tracker.clearAll();
    expect(tracker.size()).toBe(0);
    tracker.clearAll();
    tracker.clear("never-seen");
    expect(tracker.size()).toBe(0);
  });
});

// ── 订阅：只在"已停"值翻转时回调 ───────────────────────────

describe("member-run-tracker — 订阅", () => {
  it("仅在已停值翻转时回调：启动、阈值压缩豁免、恢复运行、settle 各一次", () => {
    const tracker = createMemberRunTracker();
    const cb = vi.fn();
    tracker.subscribe(cb);

    tracker.onEvent("coder", ev.agentStart()); // 已停 true → false：翻转
    expect(cb).toHaveBeenCalledTimes(1);

    tracker.onEvent("coder", ev.agentEnd()); // false → false：不回调
    expect(cb).toHaveBeenCalledTimes(1);

    tracker.onEvent("coder", ev.compactionStart("threshold")); // false → true：翻转
    expect(cb).toHaveBeenCalledTimes(2);

    tracker.onEvent("coder", ev.compactionEnd()); // true → false：翻转
    expect(cb).toHaveBeenCalledTimes(3);

    tracker.onEvent("coder", ev.agentSettled()); // false → true：翻转
    expect(cb).toHaveBeenCalledTimes(4);

    tracker.onEvent("coder", ev.agentSettled()); // 重复 settle：不回调
    tracker.onEvent("coder", { type: "message_end" });
    expect(cb).toHaveBeenCalledTimes(4);
  });

  it("clear 运行中的成员也算一次翻转；clearAll 批量清空只回调一次", () => {
    const tracker = createMemberRunTracker();
    const cb = vi.fn();
    tracker.subscribe(cb);

    tracker.onEvent("a", ev.agentStart());
    tracker.onEvent("b", ev.agentStart());
    expect(cb).toHaveBeenCalledTimes(2);

    tracker.clear("a"); // 翻转一次
    cb.mockClear();
    tracker.clearAll(); // b 由未停 → 已停，批量只回调一次
    expect(cb).toHaveBeenCalledTimes(1);

    tracker.clearAll(); // 空表：不回调
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("unsubscribe 停止回调且幂等；不影响其它订阅者", () => {
    const tracker = createMemberRunTracker();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribe = tracker.subscribe(first);
    tracker.subscribe(second);

    unsubscribe();
    unsubscribe();

    tracker.onEvent("coder", ev.agentStart());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("订阅者嵌套触发状态翻转：不递归，当前轮结束后补发一轮通知", () => {
    const tracker = createMemberRunTracker();
    let fired = false;
    const first = vi.fn(() => {
      if (!fired) {
        fired = true;
        tracker.onEvent("b", ev.agentStart()); // nested flip during notification
      }
    });
    const second = vi.fn();
    tracker.subscribe(first);
    tracker.subscribe(second);

    tracker.onEvent("a", ev.agentStart());

    // Pass 1: first + second. Pass 2 (deferred nested notify): first + second.
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    expect(tracker.isQuiescent("a")).toBe(false);
    expect(tracker.isQuiescent("b")).toBe(false);
  });

  it("同一回调重复订阅只算一次，一次退订即移除（Set 语义）", () => {
    const tracker = createMemberRunTracker();
    const cb = vi.fn();
    const unsubscribe = tracker.subscribe(cb);
    tracker.subscribe(cb);

    tracker.onEvent("coder", ev.agentStart());
    expect(cb).toHaveBeenCalledTimes(1);

    unsubscribe();
    tracker.onEvent("coder", ev.agentSettled());
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("订阅者抛错不影响跟踪状态，也不阻断其它订阅者（N4 观察者隔离）", () => {
    const tracker = createMemberRunTracker();
    const after = vi.fn();
    tracker.subscribe(() => {
      throw new Error("observer boom");
    });
    tracker.subscribe(after);

    expect(() => tracker.onEvent("coder", ev.agentStart())).not.toThrow();
    expect(tracker.isQuiescent("coder")).toBe(false);
    expect(after).toHaveBeenCalledTimes(1);
  });
});

// ── stats / size ──────────────────────────────────────────

describe("member-run-tracker — stats", () => {
  it("stats 对特殊成员名安全：__proto__ 不会污染结果对象，也不会丢条目", () => {
    const tracker = createMemberRunTracker();
    tracker.onEvent("__proto__", ev.agentStart());

    const stats = tracker.stats();
    expect(Object.prototype.hasOwnProperty.call(stats, "__proto__")).toBe(true);
    expect(stats["__proto__"]).toEqual({
      runActive: true,
      awaitingContinuation: false,
      postAnswerCompaction: false,
    });
    // 普通对象原型未被改写。
    expect(({} as Record<string, unknown>).runActive).toBeUndefined();
    expect(tracker.isQuiescent("__proto__")).toBe(false);
  });

  it("stats 返回成员快照副本；修改返回值不影响跟踪表", () => {
    const tracker = run(ev.agentStart());
    const first = tracker.stats();
    expect(first).toEqual({
      coder: { runActive: true, awaitingContinuation: false, postAnswerCompaction: false },
    });
    expect(tracker.stats()).not.toBe(first);
    expect(tracker.size()).toBe(1);

    delete first.coder;
    expect(tracker.size()).toBe(1);
    expect(tracker.isQuiescent("coder")).toBe(false);
  });
});

// ── 纪律锁定 ─────────────────────────────────────────────

describe("member-run-tracker — 纯模块纪律", () => {
  it("零 import、不读时钟、不创建定时器", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "member-run-tracker.ts"),
      "utf8"
    );
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bDate\s*\.\s*now\b|\bperformance\s*\.\s*now\b|new\s+Date\b/);
    expect(source).not.toMatch(/\bsetTimeout\b|\bsetInterval\b|\bprocess\s*\.\s*hrtime\b/);
  });
});
