import { getSessionState } from "../session/state";
import {
  createMemberOverviewStore,
  type MemberOverviewStore,
  type OverviewAction,
  type TimelineInfo,
} from "../ui/member-overview-store";

export interface OverviewSessionController {
  /** 同步当前团队会话的名册；会话切换时重建 store（旧会话证据不复活）。 */
  syncOverviewSession(): void;
  /** 清空 store 并释放会话锚点。 */
  clearOverview(): void;
  /** 转发成员 RPC 事件（成员死亡后的 process_started 等由装配层调用）。 */
  onEvent(memberName: string, event: unknown): void;
  getRecentActions(name: string): readonly OverviewAction[];
  getTimelineInfo(name: string): TimelineInfo;
  getLastActivityAt(): number | undefined;
  isCompacting(name: string): boolean;
}

/**
 * 成员浮窗总览 store 的会话生命周期装配（阶段 6 从 index.ts 拆出）。
 * 状态由本控制器单一持有；会话结束清空，浮窗关闭不清空。
 */
export function createOverviewSessionController(): OverviewSessionController {
  let overviewStore: MemberOverviewStore | null = null;
  let overviewSessionId: string | null = null;

  const clearOverview = (): void => {
    overviewStore?.clear();
    overviewStore = null;
    overviewSessionId = null;
  };

  const syncOverviewSession = (): void => {
    const session = getSessionState();
    if (!session.active || !session.teamDefinition) return;
    if (!overviewStore || overviewSessionId !== session.sessionId) {
      clearOverview();
      overviewStore = createMemberOverviewStore();
      overviewSessionId = session.sessionId;
    }
    const names = session.teamDefinition.members.map((member) => member.name);
    overviewStore.syncMembers(names);
  };

  return {
    syncOverviewSession,
    clearOverview,
    onEvent: (memberName, event) => {
      overviewStore?.onEvent(memberName, event);
    },
    getRecentActions: (name) => overviewStore?.getRecentActions(name) ?? [],
    getTimelineInfo: (name) =>
      overviewStore?.getTimelineInfo(name) ?? { truncated: false, turns: [] },
    getLastActivityAt: () => overviewStore?.getLastActivityAt(),
    isCompacting: (name) => overviewStore?.isCompacting(name) ?? false,
  };
}
