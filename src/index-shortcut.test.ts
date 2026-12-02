import { it, expect, vi, beforeEach } from "vitest";

// ── Integration smoke: index.ts default export wiring ──────
// Verifies the Member Inspector shortcut is registered at extension init
// and that the handler is gated on an active team session (decision #7:
// no reaction outside a team session).

// index.ts's default export returns early when TEAM_ROLE is set (member
// process mode). Tests may run inside a member process (e.g. when the test
// suite is executed by a team member agent), so the env var must be cleared
// — same pattern as index.test.ts / index.agent-settled.test.ts.
beforeEach(() => {
  delete process.env.TEAM_ROLE;
});

function makeMockPi() {
  return {
    registerShortcut: vi.fn(),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerTool: vi.fn(),
    on: vi.fn(),
    getActiveTools: () => [],
    setActiveTools: vi.fn(),
    sendMessage: vi.fn(),
  };
}

it("index.ts default export registers alt+t shortcut", { timeout: 20_000 }, async () => {
  const mod = await import("../index");
  const pi = makeMockPi();
  mod.default(pi as any);

  expect(pi.registerShortcut).toHaveBeenCalledWith(
    "alt+t",
    expect.objectContaining({ handler: expect.any(Function) })
  );
});

it("shortcut handler does nothing when no team session is active", { timeout: 20_000 }, async () => {
  const mod = await import("../index");
  const pi = makeMockPi();
  mod.default(pi as any);

  const { handler } = pi.registerShortcut.mock.calls.find(
    ([k]) => k === "alt+t"
  )![1];

  const ctx = { ui: { custom: vi.fn() } };
  await handler(ctx);
  // No active session → overlay must not open
  expect(ctx.ui.custom).not.toHaveBeenCalled();
});
