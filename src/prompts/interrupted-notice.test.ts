import { describe, it, expect } from "vitest";
import {
  buildInterruptedNotice,
  TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE,
  INTERRUPTED_NOTICE_ANCHOR,
} from "./interrupted-notice";

const T = new Date(2026, 11, 2, 3, 10).getTime();

const one = [
  {
    sessionId: "mx4zzc6x-z5rn",
    displayName: "think-tank-dev",
    lastActiveAt: T,
    startedMembers: 2,
    liveMemberPids: 0,
  },
];

describe("buildInterruptedNotice", () => {
  it("is an invisible custom message that declares its own source first", () => {
    const notice = buildInterruptedNotice({ sessions: one, detectedAt: T });

    expect(notice.customType).toBe(TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE);
    expect(notice.display).toBe(false);
    const firstLine = notice.content.split("\n")[0];
    expect(firstLine.startsWith(INTERRUPTED_NOTICE_ANCHOR)).toBe(true);
    expect(firstLine).toContain("不要回复本条");
    expect(firstLine).toContain("不是用户输入");
  });

  it("states the fact, the missing capability and the executable command", () => {
    const { content } = buildInterruptedNotice({ sessions: one, detectedAt: T });

    expect(content).toContain("没有在运行");
    expect(content).toContain("team_send_and_wait");
    expect(content).toContain("不可用");
    expect(content).toContain("/team resume mx4zzc6x-z5rn --all");
    // 普通模式下的做法要给出，否则模型只会说「我不能」
    expect(content).toContain("普通");
    // 只出现一次：不让模型以为要重复处理
    expect(content).toContain("只出现一次");
  });

  it("multiple candidates point at the list command instead of guessing one", () => {
    const { content } = buildInterruptedNotice({
      sessions: [one[0], { ...one[0], sessionId: "s-2", displayName: "other-team" }],
      detectedAt: T,
    });

    expect(content).toContain("/team resume --all");
    expect(content).not.toContain("/team resume s-2 --all");
    expect(content).toContain("2 个");
  });

  it("names the actually-most-recent session regardless of input order", () => {
    const older = { ...one[0], displayName: "older-team", lastActiveAt: T };
    const newer = { ...one[0], sessionId: "s-2", displayName: "newer-team", lastActiveAt: T + 60_000 };

    // 故意把「最新活跃」的那条放在数组末尾（检测路给出的是指针最新在前，这里反向构造），
    // 锁住「必须按活跃时间排序」而不是取下标
    expect(buildInterruptedNotice({ sessions: [older, newer], detectedAt: T }).content)
      .toContain("最近的是「newer-team」");
    // 反过来也一样：取的是时间，不是下标
    expect(buildInterruptedNotice({ sessions: [newer, older], detectedAt: T }).content)
      .toContain("最近的是「newer-team」");
  });

  it("a non-finite lastActiveAt never wins the 最近 slot", () => {
    const broken = { ...one[0], sessionId: "s-bad", displayName: "broken-team", lastActiveAt: Number.NaN };
    const real = { ...one[0], displayName: "real-team", lastActiveAt: T };

    const { content } = buildInterruptedNotice({ sessions: [real, broken], detectedAt: T });
    expect(content).toContain("最近的是「real-team」");
    expect(content).not.toContain("NaN");
  });

  it("keeps the wording discipline (no absolute history assertion, no hardcoded error string)", () => {
    const { content } = buildInterruptedNotice({ sessions: one, detectedAt: T });

    // 绝对化历史断言会被静态守卫拦下；提示本身也不该这样断言
    for (const forbidden of ["所有记录", "全部记录", "一律", "无一例外"]) {
      expect(content).not.toContain(forbidden);
    }
    // 不写死具体错误字符串（网关模式下错误形态不同）
    expect(content).not.toContain("not found");
    expect(content).not.toContain("Tool ");
  });
});
