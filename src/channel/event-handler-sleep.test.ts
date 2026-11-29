import { describe, it, expect, vi } from "vitest";
import {
  createSendToMember,
  dispatchPromptToMember,
  type DispatchSleepGate,
} from "./event-handler";
import { createResponseWaiter } from "./response-waiter";
import type { MemberProcessHandle } from "../process/member-process";
import type { MemberOperationalState } from "../session/context";
import type { TeamMessage } from "./types";

function makeHandle(status: "running" | "stopped"): MemberProcessHandle {
  return {
    name: "coder",
    start: vi.fn(),
    stop: vi.fn(),
    getState: vi.fn(() => ({ name: "coder", pid: status === "running" ? 1 : null, status })),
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

function makeDeps(options: {
  status: "running" | "stopped";
  intercept: DispatchSleepGate["interceptDispatch"];
}) {
  const pi = { sendMessage: vi.fn() } as any;
  const memberOpsStates = new Map<string, MemberOperationalState>([["coder", "stopped"]]);
  const memberHandles = new Map<string, MemberProcessHandle>([["coder", makeHandle(options.status)]]);
  const lastPendingCorrId = new Map<string, string>();
  const responseWaiter = createResponseWaiter();
  const sleep: DispatchSleepGate = { interceptDispatch: options.intercept };
  return { pi, memberOpsStates, memberHandles, lastPendingCorrId, responseWaiter, sleep };
}

describe("发送层休眠拦截（阶段 2 验收 2/6）", () => {
  it("休眠接收者：拦截先于「未运行」早退（不静默丢弃、不误发未送达通知）", () => {
    const intercept = vi.fn(() => true);
    const deps = makeDeps({ status: "stopped", intercept });
    const send = createSendToMember({
      pi: deps.pi,
      memberOpsStates: deps.memberOpsStates,
      memberHandles: deps.memberHandles,
      lastPendingCorrId: deps.lastPendingCorrId,
      responseWaiter: deps.responseWaiter,
      sleep: deps.sleep,
    });
    const msg = makeMessage();

    send("coder", msg);

    expect(intercept).toHaveBeenCalledWith("coder", msg);
    // 旧的「未运行」路径不得触发：消息已被唤醒队列接管
    expect(deps.pi.sendMessage).not.toHaveBeenCalled();
    expect(deps.memberHandles.get("coder")!.sendCommand).not.toHaveBeenCalled();
    expect(deps.memberOpsStates.get("coder")).toBe("stopped");
  });

  it("拦截返回 false（已停止/崩溃）→ 旧路径零变化：未送达通知 + 不写 working", () => {
    const deps = makeDeps({ status: "stopped", intercept: () => false });
    const send = createSendToMember({
      pi: deps.pi,
      memberOpsStates: deps.memberOpsStates,
      memberHandles: deps.memberHandles,
      lastPendingCorrId: deps.lastPendingCorrId,
      responseWaiter: deps.responseWaiter,
      sleep: deps.sleep,
    });

    send("coder", makeMessage());

    expect(deps.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(String(deps.pi.sendMessage.mock.calls[0][0].content)).toContain("未送达");
    expect(deps.memberOpsStates.get("coder")).toBe("stopped");
  });

  it("未注入 sleep → 完全旧行为（关闭开关零改动）", () => {
    const deps = makeDeps({ status: "stopped", intercept: () => true });
    const send = createSendToMember({
      pi: deps.pi,
      memberOpsStates: deps.memberOpsStates,
      memberHandles: deps.memberHandles,
      lastPendingCorrId: deps.lastPendingCorrId,
      responseWaiter: deps.responseWaiter,
      // sleep 缺省
    });

    send("coder", makeMessage());

    expect(deps.pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(String(deps.pi.sendMessage.mock.calls[0][0].content)).toContain("未送达");
  });

  it("压缩结束后补发（dispatchPromptToMember）同样被拦截（原始信封可重放）", () => {
    const intercept = vi.fn(() => true);
    const deps = makeDeps({ status: "stopped", intercept });
    const msg = makeMessage({ id: "pending-1", content: "queued during compaction" });

    dispatchPromptToMember(
      {
        pi: deps.pi,
        memberOpsStates: deps.memberOpsStates,
        memberHandles: deps.memberHandles,
        lastPendingCorrId: deps.lastPendingCorrId,
        responseWaiter: deps.responseWaiter,
        sleep: deps.sleep,
      },
      "coder",
      msg
    );

    expect(intercept).toHaveBeenCalledWith("coder", msg);
    expect(deps.memberHandles.get("coder")!.sendCommand).not.toHaveBeenCalled();
    expect(deps.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("运行时（running）目标不进入拦截后的旧行为：正常工作标记 + followUp 派发", () => {
    const intercept = vi.fn(() => false);
    const deps = makeDeps({ status: "running", intercept });
    const send = createSendToMember({
      pi: deps.pi,
      memberOpsStates: deps.memberOpsStates,
      memberHandles: deps.memberHandles,
      lastPendingCorrId: deps.lastPendingCorrId,
      responseWaiter: deps.responseWaiter,
      sleep: deps.sleep,
    });
    deps.memberOpsStates.set("coder", "idle");

    send("coder", makeMessage());

    // 两处拦截点：dispatchWithAutoCompact 入口（先于压缩检查）+ 底层文本派发
    // （dispatchPromptToMember）。双检是有意为之——压缩检查期间成员可能刚被休眠，
    // 第二次仍能把它接进 outbox，而不是让消息被「未运行」拒掉。
    expect(intercept.mock.calls.length).toBeGreaterThanOrEqual(1);
    const handle = deps.memberHandles.get("coder")!;
    expect(handle.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "prompt", streamingBehavior: "followUp" })
    );
    expect(deps.memberOpsStates.get("coder")).toBe("working");
  });
});
