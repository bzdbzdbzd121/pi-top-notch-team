import { byRecencyDesc, formatTimestamp, type HintCandidate } from "../session/interrupted-hint";

/**
 * 模型侧一次性提示（恢复提示方案阶段 4）。
 *
 * 用户看到底栏/记录条目后，可能先「聊两句」而不是立刻 `/team resume`。此时 TL 的
 * 历史里有团队工具调用与进场通知，但团队提示词不注入（会话不活跃）、退场横幅也不会
 * 出现（那个标记只由本进程内的 teardown 置位，进程重启就丢）。结果 TL 可能继续以
 * Team Lead 自居、调用已停用的团队工具，或声称成员在跑——与用户刚看到的状态矛盾。
 *
 * 这条提示只在**用户回合边界搭车**注入一次（`before_agent_start`），`display:false`，
 * 不进聊天区、不触发回合、不加入 `TEAM_TRACE_CUSTOM_TYPES`（它不该给退场横幅
 * 多开一个触发源）。
 */

export const TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE = "team-session-interrupt-notice";

/**
 * 首行锚点：声明这条消息的来源。与进场通知同样的理由——模型最容易犯的错是
 * 「回复这条系统通知」而不是处理用户消息。
 */
export const INTERRUPTED_NOTICE_ANCHOR = "【系统通知｜团队会话状态】";

export interface InterruptedNoticeInput {
  sessions: readonly HintCandidate[];
  detectedAt: number;
}

export interface InterruptedNotice {
  customType: string;
  content: string;
  display: false;
}

/**
 * 文案纪律（方案 §5 阶段 4）：
 * - 首行声明来源 + 不要回复本条；
 * - 只陈述事实（团队会话没有在运行、团队工具当前不可用），不写死具体错误字符串
 *   （网关与直连形态的报错不同）；
 * - 给出用户可执行的那条命令（单条给会话号，多条给列表命令）；
 * - 不做绝对化的历史断言（静态守卫按四特征同句扫 src/prompts/*，命中即改文案）。
 */
export function buildInterruptedNotice(input: InterruptedNoticeInput): InterruptedNotice {
  // 候选顺序来自指针（最新在前），但那是「最近一次进入」而不是「最近一次活跃」——
  // 仍要按 lastActiveAt 排序；直接取 sessions[0] 会把活跃时间最早的那条说成最近。
  const sessions = [...input.sessions].sort(byRecencyDesc);
  const count = sessions.length;
  const single = count === 1 ? sessions[0] : null;
  const command = single ? `/team resume ${single.sessionId} --all` : "/team resume --all";
  const which = single
    ? `团队会话「${single.displayName}」（会话号 ${single.sessionId}，最后活跃：${formatTimestamp(single.lastActiveAt)}）`
    : `${count} 个团队会话（最近的是「${sessions[0]?.displayName ?? "未知"}」，最后活跃：${formatTimestamp(sessions[0]?.lastActiveAt ?? Number.NaN)}）`;

  const content = `${INTERRUPTED_NOTICE_ANCHOR}本条不是用户输入，也不是新任务——不要回复本条，直接处理用户的上一条消息。

这个 pi 会话属于${which}，但它**当前没有在运行**：上次没有执行 /team stop 就中断了，磁盘上仍标记为可恢复。
因此团队工具（team_send_and_wait、start_member、stop_member、list_members、get_member_log、wait_and_get_member_status、write_shared_context、set_goal、finish_goal）现在**不可用**；你现在是**普通模式**，不是 Team Lead。

要恢复这条团队会话，请让用户执行：
${command}

恢复之前的做法：
- 不要声称成员进程正在运行，也不要表示已经派发过任务——它们都没有在跑；
- 需要团队能力时，把上面的命令告诉用户（或让用户用 /team resume --all 打开列表）；
- 普通问答、需求讨论与只读分析可以照常进行，不要让用户等恢复才开始。

（检测时间：${formatTimestamp(input.detectedAt)}；本条只出现一次。当前状态以底部状态栏为准。）
`;

  return {
    customType: TEAM_INTERRUPTED_NOTICE_CUSTOM_TYPE,
    content,
    display: false,
  };
}
