import { join } from "node:path";

/**
 * 团队会话目录布局的纯路径计算（单一来源，阶段 3）。
 * 只做路径拼接，不做读写/创建；既有 getSharedContextPath 签名保留为薄包装。
 */

/** `<rootDir>/sessions` */
export function sessionsRoot(rootDir: string): string {
  return join(rootDir, "sessions");
}

/** `<rootDir>/sessions/<team>[/<sessionId>]`（sessionId 缺省/空串时退回团队级目录） */
export function sessionDir(
  rootDir: string,
  teamName: string,
  sessionId?: string | null
): string {
  return join(sessionsRoot(rootDir), teamName, ...(sessionId ? [sessionId] : []));
}

/** `<rootDir>/sessions/<team>/<sessionId>/session.json` */
export function manifestPath(
  rootDir: string,
  teamName: string,
  sessionId: string
): string {
  return join(sessionDir(rootDir, teamName, sessionId), "session.json");
}

/** `<rootDir>/sessions/<team>[/<sessionId>]/.shared-context.md` */
export function sharedContextPath(
  rootDir: string,
  teamName: string,
  sessionId: string | null
): string {
  return join(sessionDir(rootDir, teamName, sessionId), ".shared-context.md");
}

/** `<rootDir>/sessions/<team>[/<sessionId>]/<memberName>` */
export function memberSessionDir(
  rootDir: string,
  teamName: string,
  sessionId: string | null,
  memberName: string
): string {
  return join(sessionDir(rootDir, teamName, sessionId), memberName);
}
