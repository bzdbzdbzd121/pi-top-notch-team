import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  registerTlTools,
  WAIT_IDLE_CHECK_INTERVAL_MS,
  WAIT_IDLE_REQUIRED_CONSECUTIVE,
  RESULT_INLINE_BYTE_BUDGET,
  clipTextToBytes,
  truncateReplyPart,
} from "./tl-tools";
import { createTlWaitGate } from "../channel/tl-wait-gate";
import { startSession, endSession } from "../session/state";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessManager } from "../process/manager";
import type { ResponseWaiter } from "../channel/response-waiter";
import type { MessageQueue } from "../channel/message-queue";
import type { MemberOperationalState } from "../session/context";

/**
 * team_send_and_wait 的「回复能否被 TL 直接看到」契约（用户现场问题）：
 *
 * 1. 宿主的上下文压缩在工具结果超过阈值（本机 context-mode `REPLACE_TRIGGER_BYTES`
 *    = 4096 B）时会把整个结果换成「最相关片段 + ctx_search 指针」，TL 就看不到回复
 *    正文。因此结果恒控制在 `RESULT_INLINE_BYTE_BUDGET` 内：超了就把完整内容归档，
 *    内联只保留头尾。
 * 2. `response-waiter` 是「第一条匹配即消费」：成员先发一句「确认收到」就会占掉
 *    corrId 槽位，真正的结果随后只能当旁路消息。同一 corrId 的后续消息必须归入
 *    回复段。
 */

function createMockPi(): ExtensionAPI {
  const tools: any[] = [];
  return {
    registerTool: vi.fn((def: any) => {
      tools.push(def);
    }),
    getAllTools: vi.fn().mockReturnValue(tools),
    getActiveTools: vi.fn().mockReturnValue(tools.map((t: any) => t.name)),
    setActiveTools: vi.fn(),
  } as any;
}

function createMockManager(): ProcessManager {
  const opsMap = new Map<string, any>();
  return {
    listStatus: vi.fn().mockReturnValue([]),
    getStatus: vi.fn().mockReturnValue(null),
    stop: vi.fn().mockResolvedValue(undefined),
    stopAll: vi.fn().mockResolvedValue(undefined),
    handleExit: vi.fn(),
    addHandle: vi.fn(),
    setOperationalState: vi.fn((name, state) => opsMap.set(name, state)),
    getOperationalState: vi.fn((name) => opsMap.get(name)),
    getOperationalStateMap: vi.fn(() => opsMap),
  };
}

function createMockMessageQueue(): MessageQueue {
  return {
    enqueue: vi.fn(),
    length: vi.fn().mockReturnValue(0),
    drain: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
  };
}

const idleAll = (states: Map<string, MemberOperationalState>) => {
  for (const [name] of states) states.set(name, "idle");
};

describe("team_send_and_wait reply delivery", () => {
  let rootDir: string;
  let pi: ExtensionAPI;
  let manager: ProcessManager;
  let memberOpsStates: Map<string, MemberOperationalState>;
  let lastPendingCorrId: Map<string, string>;
  let messageQueue: MessageQueue;
  let executeFn: (id: string, args: any) => Promise<any>;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "tl-replies-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    pi = createMockPi();
    manager = createMockManager();
    memberOpsStates = new Map();
    lastPendingCorrId = new Map();
    messageQueue = createMockMessageQueue();
    endSession();
  });

  afterEach(() => {
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function register(responseWaiter: ResponseWaiter, gate = createTlWaitGate()) {
    pi.registerTool = vi.fn((def: any) => {
      if (def.name === "team_send_and_wait") executeFn = def.execute;
    });
    registerTlTools({
      pi,
      manager,
      responseWaiter,
      memberOpsStates,
      lastPendingCorrId,
      messageQueue,
      tlWaitGate: gate,
    });
    return gate;
  }

  /** Gate opens only after the debounced all-idle window. */
  async function runWithGateOpen<T>(start: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    const promise = start();
    await vi.advanceTimersByTimeAsync(
      WAIT_IDLE_CHECK_INTERVAL_MS * (WAIT_IDLE_REQUIRED_CONSECUTIVE + 2)
    );
    return await promise;
  }

  function openSession(teamName = "reply-team") {
    startSession({ name: teamName, description: "reply test", members: [] } as any);
  }

  it("renders a later message with the same corrId as a reply, not as a side message", async () => {
    openSession();
    memberOpsStates.set("worker", "idle");
    memberOpsStates.set("analyst", "idle");
    idleAll(memberOpsStates);

    const responseWaiter = {
      waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "worker", content: "确认收到" }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as ResponseWaiter;
    const gate = register(responseWaiter);

    const result = await runWithGateOpen(async () => {
      const pending = executeFn("call-corr", {
        tasks: [{ to: "worker", content: "Do it" }],
        nextSteps: "next",
      });
      // corrId is registered synchronously before the wait starts.
      const corrId = lastPendingCorrId.get("worker")!;
      expect(corrId).toBeTruthy();
      // The member's real deliverable arrives after its acknowledgement. 真实链路里
      // 这条消息**没有** correlationId 字段（lpc 在首条回复被消费时删掉了），
      // 只剩正文里的 <corr:…> 标签 —— 这里按现场形态构造。
      gate.buffer({ id: "m1", from: "worker", to: "tl", content: "真正的结果：/tmp/report.md\n\n<corr:" + corrId + ">", timestamp: Date.now() } as any);
      // A genuinely unrelated message stays a side message.
      gate.buffer({ id: "m2", from: "analyst", to: "tl", content: "顺手发现的问题", timestamp: Date.now() } as any);
      return pending;
    });

    const text = result.content[0].text as string;
    expect(text).toContain("[worker reply] 确认收到");
    expect(text).toContain("[worker reply] 真正的结果：/tmp/report.md");
    expect(text).not.toContain("[worker message] 真正的结果");
    expect(text).toContain("[analyst message] 顺手发现的问题");
    // Only the genuinely unrelated message counts as buffered.
    expect(result.details.bufferedMessages).toBe(1);
    expect(text.indexOf("[worker reply] 真正的结果")).toBeLessThan(text.indexOf("[analyst message]"));
  });

  it("archives an oversized result and keeps the inline text within the budget", async () => {
    openSession();
    memberOpsStates.set("worker", "idle");

    const longReply = "结论：三处根因并列。".repeat(400) + "尾部清单：验收项 1./2./3.";
    const responseWaiter = {
      waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "worker", content: longReply }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as ResponseWaiter;
    register(responseWaiter);

    const result = await runWithGateOpen(() =>
      executeFn("call-long", {
        tasks: [{ to: "worker", content: "Do it" }],
        nextSteps: "next",
      })
    );

    const text = result.content[0].text as string;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(RESULT_INLINE_BYTE_BUDGET);
    // Host compression triggers above 4096 B — stay under it.
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(4096);
    expect(text).toContain("已省略");
    expect(text).toContain("完整回复");

    const archive = result.details.replyArchive as string;
    expect(archive).toBeTruthy();
    expect(result.details.replyTruncated).toBe(true);
    expect(text).toContain(archive);
    expect(existsSync(archive)).toBe(true);
    const archived = readFileSync(archive, "utf8");
    // The archive keeps the untouched original reply (nothing is lost).
    expect(archived).toContain(longReply);
    expect(archived).toContain("[worker reply]");
  });

  it("keeps the full text when archiving is unavailable (never silently drops content)", async () => {
    // No active session → no session directory to archive into.
    endSession();
    memberOpsStates.set("worker", "idle");

    const longReply = "结论：三处根因并列。".repeat(400);
    const responseWaiter = {
      waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "worker", content: longReply }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as ResponseWaiter;
    register(responseWaiter);

    const result = await runWithGateOpen(() =>
      executeFn("call-nofallback", {
        tasks: [{ to: "worker", content: "Do it" }],
        nextSteps: "next",
      })
    );

    const text = result.content[0].text as string;
    expect(text).toContain(longReply);
    expect(text).not.toContain("已省略");
    expect(result.details.replyArchive).toBeUndefined();
  });


  it("keeps the result within budget even with a very long nextSteps (footer is clipped)", async () => {
    openSession();
    memberOpsStates.set("worker", "idle");

    const longReply = "结论：长回复。".repeat(300);
    const longNextSteps = "下一步：按顺序核对产出的每一份文件并确认验收项。".repeat(120); // ~3.6 KB
    const responseWaiter = {
      waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "worker", content: longReply }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as ResponseWaiter;
    register(responseWaiter);

    const result = await runWithGateOpen(() =>
      executeFn("call-long-footer", {
        tasks: [{ to: "worker", content: "Do it" }],
        nextSteps: longNextSteps,
      })
    );

    const text = result.content[0].text as string;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(RESULT_INLINE_BYTE_BUDGET);
    expect(result.details.nextStepsTruncated).toBe(true);
    // 归档里保留未被裁剪的 nextSteps（TL 仍可取回完整计划）。
    const archived = readFileSync(result.details.replyArchive as string, "utf8");
    expect(archived).toContain(longNextSteps);
  });

  it("reports replyArchiveFailed when archiving is impossible for an oversized result", async () => {
    // No active session → no session dir → archive fails. 结果必然超预算，但不裁剪。
    endSession();
    memberOpsStates.set("worker", "idle");

    const longReply = "结论：超长。".repeat(400);
    const responseWaiter = {
      waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "worker", content: longReply }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as ResponseWaiter;
    register(responseWaiter);

    const result = await runWithGateOpen(() =>
      executeFn("call-archive-fail", {
        tasks: [{ to: "worker", content: "Do it" }],
        nextSteps: "next",
      })
    );

    expect(result.details.replyArchiveFailed).toBe(true);
    expect(result.details.replyArchive).toBeUndefined();
    expect(result.content[0].text).toContain(longReply); // 不静默丢内容
  });

  it("budgets a multi-member batch: every reply is clipped, one archive holds all", async () => {
    openSession();
    memberOpsStates.set("alpha", "idle");
    memberOpsStates.set("beta", "idle");

    const longAlpha = "α结论：根因一。".repeat(300);
    const longBeta = "β结论：根因二。".repeat(300);
    const byName = new Map([
      ["alpha", longAlpha],
      ["beta", longBeta],
    ]);
    let callIndex = 0;
    const responseWaiter = {
      waitForResponse: vi.fn((_corrId: string) => {
        // corrIds are opaque; map by call order (tasks are dispatched in order).
        const names = [...byName.keys()];
        const contents = [...byName.values()];
        const index = Math.min(callIndex++, names.length - 1);
        return Promise.resolve({ status: "response", from: names[index], content: contents[index] });
      }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as unknown as ResponseWaiter;
    register(responseWaiter);

    const result = await runWithGateOpen(() =>
      executeFn("call-batch", {
        tasks: [
          { to: "alpha", content: "A" },
          { to: "beta", content: "B" },
        ],
        nextSteps: "next",
      })
    );

    const text = result.content[0].text as string;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(RESULT_INLINE_BYTE_BUDGET);
    expect(text).toContain("[alpha reply]");
    expect(text).toContain("[beta reply]");
    // 每段各自裁剪一次（段内标记），另有一条总说明。
    expect((text.match(/（省略 \d+ 字符/g) ?? []).length).toBe(2);
    const archived = readFileSync(result.details.replyArchive as string, "utf8");
    expect(archived).toContain(longAlpha);
    expect(archived).toContain(longBeta);
  });

  it("small results stay untouched (no archive, no truncation marker)", async () => {
    openSession();
    memberOpsStates.set("worker", "idle");

    const responseWaiter = {
      waitForResponse: vi.fn().mockResolvedValue({ status: "response", from: "worker", content: "short reply" }),
      resolveIfWaiting: vi.fn().mockReturnValue(false),
      cancelAll: vi.fn(),
      cancelByCorrId: vi.fn(),
      clearCorrelation: vi.fn(),
    } as ResponseWaiter;
    register(responseWaiter);

    const result = await runWithGateOpen(() =>
      executeFn("call-short", {
        tasks: [{ to: "worker", content: "Do it" }],
        nextSteps: "next",
      })
    );

    expect(result.content[0].text).toContain("[worker reply] short reply");
    expect(result.details.replyArchive).toBeUndefined();
    expect(result.content[0].text).not.toContain("已省略");
  });
});

describe("reply clipping primitives", () => {
  it("clips by UTF-8 bytes without splitting code points", () => {
    const text = "中".repeat(10); // 3 bytes each
    const clipped = clipTextToBytes(text, 7);
    expect(clipped.text).toBe("中中");
    expect(clipped.omittedChars).toBe(8);
    expect(Buffer.byteLength(clipped.text, "utf8")).toBeLessThanOrEqual(7);
  });

  it("keeps head and tail when a reply is truncated", () => {
    const head = "开头结论";
    const tail = "结尾清单";
    const part = `[worker reply] ${head}${"填充".repeat(500)}${tail}`;
    const truncated = truncateReplyPart(part, 400);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(400);
    expect(truncated.startsWith("[worker reply] 开头结论")).toBe(true);
    expect(truncated).toContain("省略");
    expect(truncated.endsWith(tail)).toBe(true);
  });

  it("returns the part unchanged when it fits the budget", () => {
    const part = "[worker reply] ok";
    expect(truncateReplyPart(part, 400)).toBe(part);
  });

  it("never exceeds the budget even when it is smaller than the marker", () => {
    const part = "[worker reply] " + "填充".repeat(200);
    for (const budget of [1, 10, 40, 66, 67, 100]) {
      expect(Buffer.byteLength(truncateReplyPart(part, budget), "utf8")).toBeLessThanOrEqual(budget);
    }
  });

  it("does not split surrogate pairs", () => {
    const text = "😀".repeat(10); // 4 bytes each
    const clipped = clipTextToBytes(text, 9);
    expect(clipped.text).toBe("😀😀");
    expect(clipped.text.length % 2).toBe(0);
  });
});
