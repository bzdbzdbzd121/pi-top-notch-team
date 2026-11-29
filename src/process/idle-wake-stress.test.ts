/**
 * 验收 7（阶段 2，方案 §5）：双进程不变量压测。
 *
 * 「同名进程数恒为 1」在单测里用**存活句柄计数**度量：每个被 createMember 创建并
 * 成功 start 的假句柄登记进 liveHandles，stop 时移除；任何时刻该计数 >1 就意味着
 * 生产上会出现两个追加同一会话文件的进程。
 *
 * 覆盖两条真实链路：
 *  1. 50 次「释放 → 派发（发送层拦截 → 唤醒）」循环；
 *  2. 并发「派发 + start_member（manual ensureAwake）」。
 *
 * 假 createMember 镜像 createAndRegisterMember 的重复启动守卫（running 或
 * stopped+PID → 抛错），唤醒的 create-failed 分支因此会被真实触发。
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { createMemberSleepRegistry } from "./member-sleep";
import { createIdleReleaseService } from "./idle-release";
import { createMemberWakeService } from "./member-wake";
import type { MemberProcessConfig, MemberProcessHandle } from "./member-process";
import type { RuntimeProbe } from "./member-session";
import type { MemberOperationalState } from "../session/context";
import type { TeamMessage } from "../channel/types";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


const NAME = "coder";
const THRESHOLD_MINUTES = 1;
const tmpRoot = mkdtempSync(join(tmpdir(), "idle-wake-stress-"));
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }));

interface FakeProcess {
  handle: MemberProcessHandle;
  pid: number;
}

function createStressHarness() {
  const sessionFile = join(tmpRoot, "coder-session.jsonl");
  writeFileSync(sessionFile, "{}\n", "utf-8");

  const registry = createMemberSleepRegistry();
  const handles = new Map<string, MemberProcessHandle>();
  const opsStates = new Map<string, MemberOperationalState>([[NAME, "idle"]]);
  const liveHandles = new Set<MemberProcessHandle>();
  const createdPids: number[] = [];
  const messages = new Map<string, TeamMessage>();
  const redispatched: string[] = [];
  let nextPid = 1000;
  let now = 1_000_000_000_000;

  const makeProcess = (): FakeProcess => {
    const pid = ++nextPid;
    let status: "running" | "stopped" = "stopped";
    const handle = {
      name: NAME,
      start: vi.fn(async () => {
        status = "running";
        liveHandles.add(handle);
      }),
      stop: vi.fn(async () => {
        status = "stopped";
        liveHandles.delete(handle);
        return { exited: true, exitCode: 0, exitSignal: null, escalated: false };
      }),
      getState: vi.fn(() => ({
        name: NAME,
        pid: status === "running" ? pid : null,
        status,
      })),
      onEvent: vi.fn(),
      sendCommand: vi.fn(),
      sendCommandAndWait: vi.fn(),
    } as unknown as MemberProcessHandle;
    return { handle, pid };
  };

  // 镜像 createAndRegisterMember：重复启动守卫（running / stopped+PID 已非空）。
  const createMember = vi.fn((config: MemberProcessConfig) => {
    const current = handles.get(config.name);
    const state = current?.getState();
    if (state?.status === "running") {
      throw new Error(`成员 "${config.name}" 已在运行，拒绝重复创建进程`);
    }
    if (state?.status === "stopped" && state.pid) {
      throw new Error(`成员 "${config.name}" 正在停止中`);
    }
    const process = makeProcess();
    createdPids.push(process.pid);
    handles.set(config.name, process.handle);
    opsStates.set(config.name, "idle"); // createAndRegisterMember 的复位
    return process.handle;
  });

  const probe: RuntimeProbe = {
    isStreaming: false,
    isCompacting: false,
    pendingMessageCount: 0,
    messageCount: 5,
    sessionFile,
  };

  const release = createIdleReleaseService({
    now: () => now,
    getSession: () => ({ active: true, sessionId: "s1", members: [NAME] }),
    getSettings: () => ({ ...structuredClone(DEFAULT_SETTINGS), idleRelease: { enabled: true, idleMinutes: THRESHOLD_MINUTES } }),
    getHandle: (name) => handles.get(name),
    memberOpsStates: opsStates,
    lastPendingCorrId: new Map(),
    coalescer: { has: () => false },
    autoCompact: { hasInFlightCompaction: () => false, pendingCount: () => 0 },
    tlWaitGate: { isWaitActive: () => false },
    registry,
    probe: async () => probe,
    notifyTl: vi.fn(),
    notifyUser: vi.fn(),
    markManifestReleased: vi.fn(),
    onReleased: vi.fn(),
  });

  const wake = createMemberWakeService({
    getSession: () => ({ active: true, sessionId: "s1" }),
    registry,
    getHandle: (name) => handles.get(name),
    memberOpsStates: opsStates,
    buildConfig: (name, resumeSessionFile) => {
      const config = { name, sessionDir: "/sessions/coder" } as MemberProcessConfig;
      return resumeSessionFile ? { ...config, resumeSessionFile } : config;
    },
    createMember,
    queryState: async () => probe,
    syncManifestStarted: vi.fn(),
    notifyTl: vi.fn(),
    cancelWait: vi.fn(),
    redispatch: (_receiver, message) => {
      redispatched.push(message.id);
    },
    now: () => now,
  });

  const dispatch = vi.fn((id: string) => {
    // 发送层：休眠/唤醒中 → 入 outbox + 后台唤醒；否则直接派发（测试里只记一笔）。
    const message = { id, from: "tl", to: NAME, content: "task", timestamp: now } as TeamMessage;
    messages.set(id, message);
    return wake.interceptDispatch(NAME, message);
  });

  return {
    registry,
    handles,
    opsStates,
    liveHandles,
    createdPids,
    release,
    wake,
    dispatch,
    createMember,
    redispatched,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    sessionFile,
  };
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 1));
  }
}

describe("验收 7：50 次「释放 → 唤醒」循环，同名进程恒为 1", () => {
  it("每轮释放后 0 个存活进程，派发唤醒后恰好 1 个；守卫从未因双进程报错", async () => {
    const h = createStressHarness();
    // 首轮启动（模拟 /team resume 或人工启动后的状态）
    h.registry.noteReleased(NAME, { sessionFile: h.sessionFile, messageCount: 5, at: 0 });
    const first = await h.wake.ensureAwake(NAME);
    expect(first.ok).toBe(true);
    expect(h.liveHandles.size).toBe(1);

    for (let i = 0; i < 50; i++) {
      // 1) 空闲超阈值 → 释放
      h.advance(THRESHOLD_MINUTES * 60_000 + 1000);
      h.registry.clearIdle(NAME);
      h.registry.stampIdle(NAME, h.now() - THRESHOLD_MINUTES * 60_000 - 1000);

      const released = await h.release.runOnce(h.now());
      expect(released.released, `iteration ${i}`).toEqual([NAME]);
      expect(h.liveHandles.size, `after release #${i}`).toBe(0);
      expect(h.handles.get(NAME)!.getState().status, `after release #${i}`).toBe("stopped");

      // 2) 派发 → 发送层拦截 → 后台唤醒 → outbox FIFO 送达
      const taken = h.dispatch(`task-${i}`);
      expect(taken, `iteration ${i}`).toBe(true);
      await waitFor(() => h.handles.get(NAME)!.getState().status === "running", `wake #${i}`);
      await waitFor(() => h.redispatched.includes(`task-${i}`), `redispatch #${i}`);

      // 双进程不变量：任何时刻存活句柄 ≤ 1，且当前句柄就是存活的那一个
      expect(h.liveHandles.size, `after wake #${i}`).toBe(1);
      expect(h.liveHandles.has(h.handles.get(NAME)!), `identity #${i}`).toBe(true);
      expect(h.registry.isReleased(NAME, h.handles.get(NAME))).toBe(false);
      expect(h.opsStates.get(NAME), `state #${i}`).toBe("idle");
    }

    // 50 轮共创建 51 个进程（首次 + 50 次唤醒），但每个时刻只有一个存活。
    expect(h.createdPids.length).toBe(51);
    expect(new Set(h.createdPids).size).toBe(51); // 无 pid 复用/重复创建
    expect(h.liveHandles.size).toBe(1);
  });
});

describe("验收 7：并发「派发 + start_member」，同名进程恒为 1", () => {
  it("同 tick 的派发与人工启动共享单飞，只创建一个进程；重复 20 轮仍恒为 1", async () => {
    const h = createStressHarness();
    h.registry.noteReleased(NAME, { sessionFile: h.sessionFile, messageCount: 5, at: 0 });
    const initial = await h.wake.ensureAwake(NAME);
    expect(initial.ok).toBe(true);

    for (let i = 0; i < 20; i++) {
      // 释放（人工停也行；这里走释放扫描，保证休眠标记存在）
      h.advance(THRESHOLD_MINUTES * 60_000 + 1000);
      h.registry.clearIdle(NAME);
      h.registry.stampIdle(NAME, h.now() - THRESHOLD_MINUTES * 60_000 - 1000);
      const released = await h.release.runOnce(h.now());
      expect(released.released, `iteration ${i}`).toEqual([NAME]);
      expect(h.liveHandles.size).toBe(0);

      // 并发：派发路径（intercept → 后台 ensureAwake）与 start_member（manual）
      const dispatched = h.dispatch(`concurrent-${i}`);
      expect(dispatched).toBe(true);
      const manual = h.wake.ensureAwake(NAME, { manual: true });
      const [manualOutcome] = await Promise.all([
        manual,
        waitFor(() => h.redispatched.includes(`concurrent-${i}`), `redispatch #${i}`),
      ]);

      expect(manualOutcome.ok, `iteration ${i}`).toBe(true);
      expect(h.liveHandles.size, `iteration ${i}`).toBe(1);
      expect(h.createMember).toHaveBeenCalledTimes(i + 2); // 初次 + 每轮 1 次
      expect(
        h.handles.get(NAME)!.getState().status,
        `iteration ${i}`
      ).toBe("running");
    }
  });
});
