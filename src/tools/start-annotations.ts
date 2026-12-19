import { getSessionSettings, isSnapshotRestored } from "../settings/session-settings";
import type { MemberThinkingSetting } from "../settings/resolve-thinking";
import type { PeerMessagingMode } from "../settings/resolve-peer-messaging";
import type { DuplicateStartBlock } from "../process/duplicate-start";
import {
  formatBytes,
  type ArchiveResult,
  type ResumedSessionProbe,
} from "../process/member-session";

/**
 * 阶段 5 可观测性：start_member 结果附注设置来源。仅当 overlay 含成员 spawn 相关
 * 键（memberModel / memberThinkingLevel——autoCompact/coalescing/waitTimeout 不
 * 影响本次 spawn）时附注；来源区分「（设置来源：临时）」与快照恢复的
 * 「（设置来源：恢复自团队会话）」（isSnapshotRestored 由 loadSessionSettingsSnapshot
 * 成功应用时置位）。
 */
export function tempSourceAnnotation(): string {
  const overlay = getSessionSettings();
  if (
    overlay.memberModel === undefined &&
    overlay.memberThinkingLevel === undefined &&
    // P3：互发策略也影响 spawn（TEAM_PEER_MESSAGING env 快照）——包含在此来源标注内
    overlay.allowPeerMessaging === undefined
  ) {
    return "";
  }
  return isSnapshotRestored() ? "（设置来源：恢复自团队会话）" : "（设置来源：临时）";
}

/**
 * start_member 结果「成员间互发」附注（P3，两态）：仅禁止态附注（快照语义：
 * 仅影响之后启动的成员）；allowed 态不附注（避免噪音，方案明确）。
 */
export function describePeerMessagingSpawnAnnotation(
  peerMessaging: PeerMessagingMode | undefined
): string {
  return peerMessaging === "tl-only" ? "；成员间互发：禁用（只能回复 TL）" : "";
}

/**
 * start_member 结果「思考强度」附注（三态，P2）：
 *   - follow + TL 级别 + 模型支持 → `思考强度：<level>（跟随 TL，模型支持该级别）`
 *   - follow + TL 级别 + 模型不支持 → `思考强度：跟随 TL，但模型不支持该级别，保持默认`
 *   - follow + TL 级别未知 → `思考强度：跟随 TL（TL 级别未知，保持默认）`
 *   - 非 follow（默认/fixed）→ 既有格式 `思考强度：<resolved ?? 默认>`（向后兼容）
 */
export function describeSpawnThinkingAnnotation(
  setting: MemberThinkingSetting | undefined,
  tlLevel: string | undefined,
  resolved: string | undefined
): string {
  if (setting?.mode === "follow") {
    if (!tlLevel) return "思考强度：跟随 TL（TL 级别未知，保持默认）";
    return resolved
      ? `思考强度：${resolved}（跟随 TL，模型支持该级别）`
      : "思考强度：跟随 TL，但模型不支持该级别，保持默认";
  }
  return `思考强度：${resolved ?? "默认"}`;
}

/**
 * 重复启动拒绝文案（阶段 1，方案 §3.1.3）：不发生启动，也不返回「错误」。
 * 工具结果本来就没有独立错误标记（本项目对校验失败也一律返回文本），更重要的是
 * 行为引导——一个「失败」的措辞会诱发模型换写法重试（直接 stop 再 start、或编一个
 * 成员名），而这里其实什么都没发生，需要的是「事实 + 三条出路」。
 */
export function formatDuplicateStartText(name: string, block: DuplicateStartBlock): string {
  const pid = block.pid ?? "未知";
  if (block.reason === "stopping") {
    return (
      `成员 "${name}" 正在停止中 (PID: ${pid})，本次未启动。` +
      `请等 stop_member 返回后再调用 start_member。`
    );
  }
  return (
    `成员 "${name}" 已在运行 (PID: ${pid})，本次未重复启动（避免两个同名进程同时运行）。\n` +
    `- 继续使用它：直接 team_send_and_wait 派发任务。\n` +
    `- 重启并保留上下文：先 stop_member，再 start_member。\n` +
    `- 重启并丢弃上下文：先 stop_member，再 start_member({name:"${name}", fresh:true})。\n` +
    `- 如果这是上一个团队会话遗留的进程（例如刚 /team start 了另一个团队）：先 stop_member 停止它，再启动。`
  );
}

/**
 * fresh 归一化（阶段 2，方案 §3.2.1 ①）：只认 true / "true"（LLM 可能把布尔写成
 * 字符串，框架的转换层不一定救得回来）；其余值——null / false / 缺省 / 其它字符串
 * ——一律视为未请求（默认尝试续接语义不能被一个含糊值改变）。
 */
export function normalizeFreshParam(raw: unknown): boolean {
  return raw === true || raw === "true";
}

/**
 * 阶段 4（方案 §3.4.2）：启动结果里的「会话事实」素材。
 * 判定依据都是可观测事实：启动前目录里有没有 `.jsonl`、本次是否 fresh、归档成败，
 * 以及（仅在请求了续接时）启动后向成员进程查询一次 `get_state` 的结果。
 */
export interface StartSessionFacts {
  memberName: string;
  fresh: boolean;
  /** 启动前快照（递归列出的 `.jsonl`）里是否有会话文件 */
  hadSessionFiles: boolean;
  archive: ArchiveResult | null;
  /** 仅当「未 fresh 且有文件」时查询（D6：请求了续接才需要实测） */
  probe?: ResumedSessionProbe | undefined;
  sessionDir: string;
}

/**
 * 纯函数：会话附注行（七种事实分支，不猜）。
 * 关键纪律：**请求了续接不等于续接成功**——查不到就写「无法确认」；
 * 「有文件但查询到 0 条」是告警，不是成功（不得出现「已续接」）。
 */
export function formatStartSessionAnnotation(facts: StartSessionFacts): string[] {
  const lines: string[] = [];
  const archive = facts.archive;

  if (facts.fresh) {
    if (archive && archive.moved.length > 0) {
      lines.push(
        `会话：全新会话（已归档 ${archive.moved.length} 个旧会话文件 → ${archive.archiveDir}，` +
          `可手工移回恢复；可随时用 /team clean 清理）。`
      );
      if (archive.memberArchiveCount >= 2) {
        lines.push(
          `该成员累计 ${archive.memberArchiveCount} 个归档，合计 ${formatBytes(archive.memberArchiveBytes)}。`
        );
      }
      lines.push("该成员不记得此前的对话，且它已改写的文件不会回滚。");
    } else if (!archive || archive.failed.length === 0) {
      lines.push("会话：全新会话（该成员此前没有可续接的历史）。");
    }

    if (archive && archive.failed.length > 0) {
      const reasons = [...new Set(archive.failed.map((failure) => failure.reason))].join("；");
      const head = archive.moved.length > 0 ? "⚠ 另有" : "⚠ 会话：全新会话，但有";
      lines.push(
        `${head} ${archive.failed.length} 个旧会话文件未能归档（原因：${reasons}）。` +
          `如果本成员此后没有产生新的会话记录就退出，下次启动可能续接旧会话。` +
          `旧文件位置：${facts.sessionDir}。`
      );
    }
    return lines;
  }

  if (!facts.hadSessionFiles) {
    lines.push("会话：全新会话（该成员此前没有可续接的历史）。");
    return lines;
  }

  const probe = facts.probe;
  if (!probe || probe.status === "unknown") {
    lines.push("会话：已请求续接此前的会话，但无法确认（成员未返回会话状态）。");
  } else if (probe.status === "resumed") {
    lines.push(
      `会话：已续接此前的会话（历史 ${probe.messageCount ?? 0} 条消息）。` +
        `需要丢弃上下文时用 start_member({name:"${facts.memberName}", fresh:true})。`
    );
  } else {
    lines.push(
      "⚠ 会话：未续接（成员以全新会话启动）。可能原因：会话文件与当前工作目录不一致，" +
        "或文件只在子目录里（pi 只扫目录顶层）。旧上下文不可用，请重新交代必要背景。"
    );
  }
  return lines;
}

/** 纯函数：启动结果的结构化字段（方案附录 B）。 */
export function startSessionDetails(facts: StartSessionFacts): Record<string, unknown> {
  const archive = facts.archive;
  const sessionMode = facts.fresh
    ? "fresh"
    : !facts.hadSessionFiles
      ? "new"
      : (facts.probe?.status ?? "unknown");
  return {
    sessionMode,
    resumeRequested: !facts.fresh && facts.hadSessionFiles,
    archivedFiles: archive?.moved.length ?? 0,
    ...(archive?.archiveDir ? { archiveDir: archive.archiveDir } : {}),
    ...(archive && archive.failed.length > 0
      ? { archiveFailures: archive.failed.length }
      : {}),
    ...(archive
      ? {
          memberArchiveCount: archive.memberArchiveCount,
          memberArchiveBytes: archive.memberArchiveBytes,
        }
      : {}),
    ...(typeof facts.probe?.messageCount === "number"
      ? { messageCount: facts.probe.messageCount }
      : {}),
  };
}
