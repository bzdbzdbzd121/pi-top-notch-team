/**
 * 浮窗直发对休眠成员的语义（阶段 2，方案 §4.11 交互点 8/9）：
 *  - 休眠 → 先唤醒，成功后发送；失败如实提示（不静默丢用户输入）；
 *  - 空闲成员发送前标记 working（释放扫描不会立刻把它当空闲休眠）；
 *  - 控制命令（abort/compact）对休眠成员 no-op + 提示。
 */
import { describe, it, expect, vi } from "vitest";
import { MemberInspectorComponent } from "./member-inspector";
import { MemberInspectorState } from "./member-inspector-state";

const ENTER = "\r";
const CTRL_A = "\x01"; // abort
const CTRL_O = "\x0f"; // compact

function makeTui() {
  return { requestRender: vi.fn() };
}

function makeTheme() {
  return { fg: (_c: string, t: string) => t, bold: (t: string) => t };
}

function makeHandle() {
  return {
    sendCommand: vi.fn(),
    sendCommandAndWait: vi.fn(async () => ({
      type: "response",
      command: "get_messages",
      success: true,
      data: { messages: [] },
    })),
  };
}

interface Options {
  released?: boolean;
  opStates?: Record<string, "idle" | "working" | "compacting" | "crashed" | "stopped">;
  wakeOutcome?: { ok: boolean; reason?: string; message?: string };
  handle?: ReturnType<typeof makeHandle>;
}

function makeComponent(options: Options = {}) {
  const handle = options.handle ?? makeHandle();
  const opStates = new Map(Object.entries(options.opStates ?? { a: "stopped" }));
  const ensureAwake = vi.fn(async () => options.wakeOutcome ?? { ok: true });
  const deps: any = {
    getMembers: () => [{ name: "a", label: "分析员" }],
    getHandle: () => handle,
    memberOpsStates: opStates,
    isReleased: () => options.released === true,
    ensureAwake,
  };
  const tui = makeTui();
  const state = new MemberInspectorState([{ name: "a", label: "分析员" }]);
  state.openMember("a");
  const comp = new MemberInspectorComponent(tui, makeTheme(), vi.fn(), deps, state);
  return { comp, state, handle, opStates, ensureAwake, deps };
}

function type(comp: MemberInspectorComponent, text: string) {
  for (const ch of text) comp.handleInput(ch);
}

describe("浮窗直发 — 休眠成员（阶段 2）", () => {
  it("休眠成员：先提示正在唤醒，唤醒成功后发送，失败不发送", async () => {
    const { comp, state, handle, ensureAwake } = makeComponent({
      released: true,
      opStates: { a: "stopped" },
    });
    state.openInput();
    type(comp, "hello");
    comp.handleInput(ENTER);

    expect(ensureAwake).toHaveBeenCalledWith("a");
    expect(state.notice).toContain("正在唤醒");
    expect(handle.sendCommand).not.toHaveBeenCalled();

    await Promise.resolve();
    await Promise.resolve();
    expect(handle.sendCommand).toHaveBeenCalledWith(
      expect.objectContaining({ type: "prompt", message: expect.stringContaining("hello") })
    );
    expect(state.notice).toContain("已发送");
  });

  it("唤醒失败：如实提示原因，绝不静默丢弃用户输入", async () => {
    const { comp, state, handle, ensureAwake } = makeComponent({
      released: true,
      opStates: { a: "stopped" },
      wakeOutcome: { ok: false, reason: "probe-failed", message: "就绪探测失败" },
    });
    state.openInput();
    type(comp, "hello");
    comp.handleInput(ENTER);

    await Promise.resolve();
    await Promise.resolve();

    expect(ensureAwake).toHaveBeenCalled();
    expect(handle.sendCommand).not.toHaveBeenCalled();
    expect(state.notice).toContain("唤醒失败");
    expect(state.notice).toContain("就绪探测失败");
  });

  it("未接线唤醒能力 → 明确提示（不假装已发送）", () => {
    const { comp, state, deps, handle } = makeComponent({ released: true });
    delete deps.ensureAwake;
    state.openInput();
    type(comp, "hello");
    comp.handleInput(ENTER);

    expect(handle.sendCommand).not.toHaveBeenCalled();
    expect(state.notice).toContain("未接线唤醒能力");
  });

  it("空闲成员直发：发送前标记 working（释放扫描不会把它当空闲休眠）", () => {
    const { comp, state, opStates } = makeComponent({
      released: false,
      opStates: { a: "idle" },
    });
    state.openInput();
    type(comp, "hello");
    comp.handleInput(ENTER);

    expect(opStates.get("a")).toBe("working");
  });

  it("空闲成员发送失败：working 标记回滚（比较后写，不覆盖真实状态）", () => {
    const handle = makeHandle();
    handle.sendCommand.mockImplementation(() => {
      throw new Error("write failed");
    });
    const { comp, state, opStates } = makeComponent({
      released: false,
      opStates: { a: "idle" },
      handle,
    });
    state.openInput();
    type(comp, "hello");
    comp.handleInput(ENTER);

    expect(opStates.get("a")).toBe("idle");
    expect(state.notice).toContain("发送失败");
  });

  it("控制命令对休眠成员 no-op + 提示（零 RPC）", () => {
    const { comp, state, handle } = makeComponent({ released: true, opStates: { a: "stopped" } });

    comp.handleInput(CTRL_A);
    expect(handle.sendCommand).not.toHaveBeenCalled();
    expect(state.notice).toContain("处于休眠");

    comp.handleInput(CTRL_O);
    expect(handle.sendCommand).not.toHaveBeenCalled();
  });
});
