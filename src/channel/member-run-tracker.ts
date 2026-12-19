/**
 * 成员运行状态跟踪器（决策 #57 / 方案 `plan-team-send-and-wait-immediate` §7.1）。
 *
 * 为什么需要它：`memberOpsStates` 的 `idle` 只说明「状态栏看起来空闲」——`agent_end`
 * 之后 pi 还可能退避重试、压缩或续跑（settlement window）。`team_send_and_wait` 过去
 * 靠「连续 4 次 × 3 秒都看到空闲」去赌这段时间里不会再动，代价是 9–12 秒的固定延迟，
 * 而且只是概率正确。本模块把「这个成员是否还会自己产出新东西」收敛成三项布尔量，
 * 供等待门控（阶段 2）按事件驱动的「已停」判定使用。
 *
 * 纯状态纪律：零 import、零 IO、不读时钟、无定时器；事件路径 O(1)（只做几次
 * 布尔判断与一次 Map 读写），未识别 / 重复的事件零分配。快照对象是冻结的共享常量，
 * 状态迁移直接换引用，因此 `stats()` 的值在事件前后可做引用比较。
 *
 * 「已停」的最终定义（每个成员单独判断；成员状态表是另一路信号，由调用方合并）：
 *
 *     已停 ⇔ !runActive || postAnswerCompaction
 *
 * 即「运行未活跃」或「只剩已交出回答后的阈值压缩」——两种情况下这个成员都不会再
 * 产出新内容。没有记录 = 没有正在进行的运行，同样视为已停。
 */

/** 成员原始 RPC 事件中本模块消费的字段（其余字段忽略）。 */
export type RunEvent = {
  type?: string;
  /** `compaction_start`：`"manual" | "threshold" | "overflow"`（pi 实际发出的值）。 */
  reason?: string | undefined;
  /**
   * `agent_end`：pi 是否会在退避后重试本轮。阶段 1 的映射表不消费它（重试由
   * `agent_start` 重新置位表达）；代回复守卫属于阶段 2 的消费点。
   */
  willRetry?: boolean | undefined;
};

/** 单个成员的运行生命周期快照（冻结的共享常量，勿原地修改）。 */
export interface MemberRunSnapshot {
  /** 有运行正在进行（含重试 / 压缩 / 续跑）：`agent_start` 起，`agent_settled` 止。 */
  runActive: boolean;
  /** 本轮已 `agent_end`，可能在续跑（settlement window）。 */
  awaitingContinuation: boolean;
  /** 已交出回答，只剩「回合结束后的阈值压缩」——不产生新回答，算已停。 */
  postAnswerCompaction: boolean;
}

export interface MemberRunTracker {
  /** 事件 → 状态迁移；未知事件与无变化的迁移不分配、不通知。 */
  onEvent(name: string, event: RunEvent): void;
  /** `!runActive || postAnswerCompaction`；无记录成员为 true。 */
  isQuiescent(name: string): boolean;
  /** 探针确认成员确实没在跑后强制清零（无记录成员 no-op，不建条目）。 */
  markSettled(name: string): void;
  /** 删除单个成员（会话结束 / 成员移除）；运行中的成员删除视作一次「已停」翻转。 */
  clear(name: string): void;
  /** 清空全部（teardown）；有成员由未停翻转为已停时只回调一次。 */
  clearAll(): void;
  /** 订阅「已停」值翻转；返回幂等的退订函数。 */
  subscribe(cb: () => void): () => void;
  /** 调试用快照副本（值对象与内部共享，冻结）。 */
  stats(): Record<string, MemberRunSnapshot>;
  /** 当前跟踪的成员数。 */
  size(): number;
}

// ── 四个互斥状态（唯一事实来源见方案 §7.1 的映射表）───────

/** `agent_start` 之后、`agent_end` 之前。 */
const RUNNING: MemberRunSnapshot = Object.freeze({
  runActive: true,
  awaitingContinuation: false,
  postAnswerCompaction: false,
});

/** `agent_end` 之后：本轮已结束，可能在重试 / 压缩 / 续跑。 */
const AWAITING_CONTINUATION: MemberRunSnapshot = Object.freeze({
  runActive: true,
  awaitingContinuation: true,
  postAnswerCompaction: false,
});

/** `agent_end` 之后只剩阈值压缩：已交出回答，算已停。 */
const POST_ANSWER_COMPACTION: MemberRunSnapshot = Object.freeze({
  runActive: true,
  awaitingContinuation: true,
  postAnswerCompaction: true,
});

/** `agent_settled` / 进程退出：整轮彻底跑完。 */
const SETTLED: MemberRunSnapshot = Object.freeze({
  runActive: false,
  awaitingContinuation: false,
  postAnswerCompaction: false,
});

/**
 * 观察者隔离（对齐 N4）：订阅者抛错绝不冒泡回成员事件处理器，也不阻断其它订阅者。
 * 先提交状态再通知，所以回调看到的一定是已生效的新状态。
 */
function notifyEach(subscribers: Iterable<() => void>): void {
  for (const cb of subscribers) {
    try {
      cb();
    } catch {
      // fail-open：等待门控自身有兜底复查，这里吞掉异常即可。
    }
  }
}

export function createMemberRunTracker(): MemberRunTracker {
  const states = new Map<string, MemberRunSnapshot>();
  const subscribers = new Set<() => void>();

  // 重入保护（review 建议）：订阅者可能在回调里再次触发状态迁移（嵌套通知）。
  // 不递归，而是记下「还要再通知一轮」并在当前轮结束后补发——避免栈递归，
  // 也避免嵌套通知被丢弃。`[...subscribers]` 快照让回调里的退订不影响本轮。
  let notifying = false;
  let notifyAgain = false;
  function notify(): void {
    if (notifying) {
      notifyAgain = true;
      return;
    }
    notifying = true;
    try {
      do {
        notifyAgain = false;
        notifyEach([...subscribers]);
      } while (notifyAgain);
    } finally {
      notifying = false;
    }
  }

  /** 已停判定（唯一实现）：无记录 = 无运行证据。 */
  const quiescent = (state: MemberRunSnapshot | undefined): boolean =>
    state === undefined || !state.runActive || state.postAnswerCompaction;

  /** 提交状态（或删除），仅在「已停」值翻转时通知。 */
  function commit(name: string, next: MemberRunSnapshot | undefined): void {
    const before = states.get(name);
    if (before === next) return;
    if (next === undefined) states.delete(name);
    else states.set(name, next);
    if (quiescent(before) !== quiescent(next)) notify();
  }

  return {
    onEvent(name, event) {
      switch (event?.type) {
        case "agent_start":
          // 新的一轮（首次运行或重试 / 续跑）开始：清 awaiting 与阈值压缩标记。
          commit(name, RUNNING);
          return;
        case "agent_end":
          // runActive=true 是刻意冗余：漏收 agent_start 时也不会把运行误判成已停。
          commit(name, AWAITING_CONTINUATION);
          return;
        case "agent_settled":
        case "process_exit":
        case "process_error":
          commit(name, SETTLED);
          return;
        case "compaction_start": {
          const current = states.get(name);
          // 只豁免「回合已结束 + 阈值压缩」：pi 以 willRetry=false 调用它，不续跑本轮。
          // 回合内压缩与 overflow / manual 仍算在跑（保守方向：宁可多等）。
          if (current?.awaitingContinuation && event.reason === "threshold") {
            commit(name, POST_ANSWER_COMPACTION);
          }
          return;
        }
        case "compaction_end": {
          const current = states.get(name);
          // 压缩结束即恢复「等待 settle」；其它字段不变。
          if (current?.postAnswerCompaction) commit(name, AWAITING_CONTINUATION);
          return;
        }
        default:
          // 未知事件（message / turn / tool / response…）：不碰表、零分配。
          return;
      }
    },

    isQuiescent(name) {
      return quiescent(states.get(name));
    },

    markSettled(name) {
      if (states.has(name)) commit(name, SETTLED);
    },

    clear(name) {
      commit(name, undefined);
    },

    clearAll() {
      if (states.size === 0) return;
      let flipped = false;
      for (const state of states.values()) {
        if (!quiescent(state)) {
          flipped = true;
          break;
        }
      }
      states.clear();
      if (flipped) notify();
    },

    subscribe(cb) {
      // Set 语义：同一个回调重复订阅只算一次，一次退订即移除（等待门控每次
      // 等待都创建独立的 check 闭包，不依赖重复订阅语义）。
      subscribers.add(cb);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        subscribers.delete(cb);
      };
    },

    stats() {
      // 空原型：成员名 "__proto__" / "constructor" 不得改写结果对象的原型，
      // 也不能把它们从快照里弄丢。
      const out: Record<string, MemberRunSnapshot> = Object.create(null);
      for (const [name, state] of states) out[name] = state;
      return out;
    },

    size() {
      return states.size;
    },
  };
}
