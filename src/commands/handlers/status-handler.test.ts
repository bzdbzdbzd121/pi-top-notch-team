/**
 * /team status 的休眠词面（阶段 2 验收 10）：休眠成员显示「💤 休眠（空闲 N 分钟）」
 * 而不是「已停止」——后者是用户主动停的，不会自动回来。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleStatus } from "./status-handler";
import { startSession, endSession } from "../../session/state";

const team = {
  name: "test-team",
  description: "Test",
  members: [
    { name: "asleep", label: "休眠员", systemPrompt: "x" },
    { name: "stopped", label: "停止员", systemPrompt: "x" },
  ],
};

function makeCtx() {
  return { ui: { notify: vi.fn() } } as any;
}

describe("/team status — 休眠词面（阶段 2 验收 10）", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "status-handler-sleep-"));
    process.env.TOP_NOTCH_TEAM_ROOT = rootDir;
    startSession(team as any, { sessionId: "s1" });
  });

  afterEach(() => {
    endSession();
    delete process.env.TOP_NOTCH_TEAM_ROOT;
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("休眠成员：💤 + 休眠 + 空闲分钟数，且不出现「已停止」", async () => {
    const ctx = makeCtx();
    const releasedAt = Date.now() - 12 * 60_000;

    await handleStatus(ctx, () => [
      { name: "asleep", status: "stopped", pid: null, asleep: true, releasedAt },
      { name: "stopped", status: "stopped", pid: null },
    ]);

    const text = ctx.ui.notify.mock.calls[0][0] as string;
    const asleepLine = text.split("\n").find((l) => l.includes("休眠员"))!;
    expect(asleepLine).toContain("💤");
    expect(asleepLine).toContain("休眠");
    expect(asleepLine).toContain("空闲 12 分钟");
    expect(asleepLine).not.toContain("已停止");
    // 用户主动停止的成员仍是原有 ⚪ + stopped 文案（两种语义不得混同）
    const stoppedLine = text.split("\n").find((l) => l.includes("停止员"))!;
    expect(stoppedLine).toContain("stopped");
    expect(stoppedLine).not.toContain("💤");
  });

  it("未标记 asleep（旧状态提供者）→ 渲染完全不变", async () => {
    const ctx = makeCtx();

    await handleStatus(ctx, () => [
      { name: "asleep", status: "stopped", pid: null },
      { name: "stopped", status: "stopped", pid: 42 },
    ]);

    const text = ctx.ui.notify.mock.calls[0][0] as string;
    expect(text).not.toContain("💤");
    expect(text).toContain("(PID: 42)");
  });
});
