import { manifestPath, sessionsRoot } from "./paths";
import { readdirSync } from "node:fs";
import { isSyntheticTeamName, UNNAMED_TEAM_DISPLAY } from "../team/team-name";
import { findTeamSessionPointers, type TeamSessionPointer } from "./team-link";
import type { TeamSessionManifest } from "./manifest";

/**
 * 中断团队会话提示（恢复提示方案阶段 3）——纯函数 + DI。
 *
 * 场景：pi 会话里开过团队会话，进程没执行 `/team stop` 就结束了（机器重启、
 * kill、/new、/resume 切走都会这样）。团队会话在磁盘上仍标记 `status:"active"`
 * = 可恢复，而用户没有任何发现路径。本模块在 `session_start` 时就地给出
 * 「团队会话未恢复 + 可执行命令」。
 *
 * 三条纪律：
 * 1. **不扫目录**。定位只靠会话内的指针（阶段 2）+ 按会话号直读 1 个清单；
 *    全量扫描本机 8720 个清单约 143 ms，且每次启动都要付。
 * 2. **不误报**。`stopped`（用户主动结束）、所有权属于别的 pi 会话（已被
 *    /team resume 走了）都不提示——后者若提示会给出一条会破坏他人工作的命令。
 * 3. **不影响启动**。任何一步抛错都只是「这次不提示」（调用方还要包 try/catch，
 *    `session_start` 抛错会打断 pi 的会话初始化链）。
 *
 * 纯函数边界：所有 IO（读清单、列目录、探活 pid、写条目、写底栏）都由 DI 注入。
 */

/** 自定义条目类型（`type:"custom"`，不进模型上下文、不渲染成消息）。 */
export const TEAM_RESUME_HINT_CUSTOM_TYPE = "team-resume-hint";

/** 底栏状态键（与既有 team-members-running / cloud-sync 等键同排共存）。 */
export const TEAM_RESUME_HINT_STATUS_KEY = "team-resume-hint";

/**
 * 一次检测最多读几个会话的清单（= 传给 `findTeamSessionPointers` 的上限）。
 *
 * 读取上限与展示上限是**两个数**（方案 §3.4 的「条目最多列 3 条 + 另有 N 个」要能
 * 出现，就必须读得比展示的多）。5 是启动路径的读盘预算：每个指针 1 次小 json 读取，
 * 更早的指针不读（不猜它是否还 active）。
 */
export const MAX_HINT_POINTERS_READ = 5;

/**
 * 条目里最多列出几条会话（超出用「另有 N 个更早的会话」收尾）。
 * 与读取上限**解耦**：只影响展示，不限制检测。N = 命中候选数 − 3，因此 N ≤ 2
 * （只覆盖上面那个读取窗口，不会声称看到过更早的历史）。
 */
export const MAX_LISTED_SESSIONS = 3;

/**
 * 改名回退查找的硬上界：最多列这么多团队目录，且命中即停。
 *
 * 主路径是 1 次直读（`团队名/会话号`）。只有改名把目录搬走后才走回退，那时需要
 * 逐个目录读清单——本机 696 个团队目录实测约 9.5 ms/指针，与「不扫目录」的启动
 * 口径矛盾。因此回退只看前 32 个目录（最坏 1 + 32 次小 json 读取，实测 < 1 ms），
 * 超出窗口的目录一律当「找不到」（改名当下会补写新指针，正常路径进不了这里）。
 */
export const MAX_FALLBACK_DIRS = 32;

/** 触发检测的 session_start reason。CLI 恢复（`pi --session`）的 reason 是
 *  `startup`，进程内 `/resume` 才是 `resume`——只判 resume 会漏掉主场景。 */
export const HINT_TRIGGER_REASONS: ReadonlySet<string> = new Set(["startup", "resume"]);

export interface HintCandidate {
  sessionId: string;
  /** 目录名（`/team resume` 的权威团队名）；合成名显示「未命名团队」。 */
  displayName: string;
  lastActiveAt: number;
  startedMembers: number;
  liveMemberPids: number;
}

export type HintDecision =
  | { kind: "candidate"; manifest: TeamSessionManifest }
  | { kind: "skip"; reason: "stopped" | "owned-elsewhere" | "missing" };

/**
 * 判定一条清单是否值得提示。
 *
 * 判定表（方案附录 D）：
 *   status !== active                      → skip stopped
 *   piSessionId 存在且 ≠ 当前 pi 会话       → skip owned-elsewhere
 *   piSessionId 缺失（升级前的旧清单）      → candidate（无法判断所有权）
 *   清单缺失/解析失败                       → skip missing
 */
export function decideInterrupted(
  manifest: TeamSessionManifest | null,
  currentPiSessionId: string
): HintDecision {
  if (!manifest) return { kind: "skip", reason: "missing" };
  if (manifest.status !== "active") return { kind: "skip", reason: "stopped" };
  if (manifest.piSessionId && manifest.piSessionId !== currentPiSessionId) {
    return { kind: "skip", reason: "owned-elsewhere" };
  }
  return { kind: "candidate", manifest };
}

export interface ResolvePointerDeps {
  rootDir: string;
  pointer: TeamSessionPointer;
  /** 生产 = manifest.readManifestFile */
  readManifest: (path: string) => TeamSessionManifest | null;
  /** 生产 = listTeamDirsUnderSessions(rootDir)；只在改名回退路径上调用 */
  listTeamDirs: () => string[];
}

/**
 * 指针 → 清单。
 *
 * 先按「团队名/会话号」直接读（主路径，1 次）。读不到、或读到的清单不是这个
 * 会话号（改名后目录已搬走），再按会话号在团队目录里做一次**有界**查找：
 * 最多看 `MAX_FALLBACK_DIRS = 32` 个团队目录，且命中即停。
 *
 * 成本口径（实际最坏值，可据此判断该不该改数）：
 * - 主路径：1 次 `readManifest`（单个小 json，约 0.014 ms），不列目录。
 * - 回退路径：1 次直读 + 1 次 `readdirSync(sessions)` + ≤32 次 `readManifest`，
 *   实测 < 1 ms；本机 696 个目录若全扫则约 9.5 ms/指针，与「启动不扫目录」的
 *   口径矛盾，故设硬上界。超出窗口 = 当找不到（改名成功时会补写新指针，
 *   正常路径不会落到这里）。
 *
 * 返回的 `displayName` 永远是**目录名**——与 `/team resume`「目录名权威」一致。
 */
export function resolvePointerManifest(
  deps: ResolvePointerDeps
): { manifest: TeamSessionManifest; displayName: string } | null {
  const { pointer, rootDir } = deps;
  const directPath = manifestPath(rootDir, pointer.teamName, pointer.sessionId);
  const direct = deps.readManifest(directPath);
  if (direct && direct.sessionId === pointer.sessionId) {
    return { manifest: direct, displayName: pointer.teamName };
  }

  // 回退路径（改名搬目录后）：有界窗口 + 命中即停。见 MAX_FALLBACK_DIRS 的成本口径。
  let dirs: string[];
  try {
    dirs = deps.listTeamDirs();
  } catch {
    return null;
  }
  let scanned = 0;
  for (const dir of dirs) {
    if (scanned >= MAX_FALLBACK_DIRS) break; // 硬上界：窗口外的目录不读
    if (dir === pointer.teamName) continue; // 已读过
    scanned++;
    const found = deps.readManifest(manifestPath(rootDir, dir, pointer.sessionId));
    if (found && found.sessionId === pointer.sessionId) {
      return { manifest: found, displayName: dir };
    }
  }
  return null;
}

export interface CountLivePidsDeps {
  memberPids: Record<string, number>;
  /** 生产 = isPidAlive（process.kill(pid, 0) 包 try/catch） */
  isAlive: (pid: number) => boolean;
}

/** 存活的成员进程数。探活抛错（EPERM 等）按「不活」处理，绝不炸。 */
export function countLiveMemberPids(deps: CountLivePidsDeps): number {
  let alive = 0;
  for (const pid of Object.values(deps.memberPids ?? {})) {
    if (typeof pid !== "number") continue;
    try {
      if (deps.isAlive(pid)) alive++;
    } catch {
      // 探测失败按「不活」处理：宁可少一句警告，不可少一条提示
    }
  }
  return alive;
}

/**
 * `2026-12-02 03:10`（本地时间，分钟粒度——秒对用户无意义）。
 * 非有限值（NaN / ±Infinity，损坏的清单字段）→「未知」：宁可不给时间，也不把
 * `NaN-NaN-NaN NaN:NaN` 印到用户面前。
 */
export function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms)) return "未知";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 最近的在前；非有限时间当「无活跃时间」排到最后（不进比较，避免 NaN 传染顺序）。
 * 导出供文案层复用：候选顺序来自指针（`findTeamSessionPointers` 已是**最新在前**），
 * 但「指针顺序」不等于「活跃顺序」——清单的 `lastActiveAt` 才是活跃时间，任何
 * 「最近的是 X」的断言都必须先按这个比较器排序，不能直接取 sessions[0]。
 */
export function byRecencyDesc(a: HintCandidate, b: HintCandidate): number {
  const leftFinite = Number.isFinite(a.lastActiveAt);
  const rightFinite = Number.isFinite(b.lastActiveAt);
  // 两个都非法：显式 0。-Inf − (-Inf) = NaN 会让 sort 的比较结果不可用（顺序随机化）。
  if (!leftFinite && !rightFinite) return 0;
  const left = leftFinite ? a.lastActiveAt : Number.NEGATIVE_INFINITY;
  const right = rightFinite ? b.lastActiveAt : Number.NEGATIVE_INFINITY;
  return right - left;
}

function membersPhrase(startedMembers: number): string {
  return startedMembers > 0 ? `上次已启动 ${startedMembers} 个` : "上次未启动成员";
}

function totalLivePids(candidates: readonly HintCandidate[]): number {
  return candidates.reduce((sum, c) => sum + c.liveMemberPids, 0);
}

/**
 * 条目正文。单条走「一句话 + 命令」，多条列清单（最多 3 条 + 其余条数）。
 *
 * 措辞纪律（方案 §3.4）：只说「没有执行 /team stop 就中断」，不说崩溃/意外终止
 * （正常退出也落在这个状态）；不承诺恢复完整上下文；不断言成员进程已停止。
 */
export function formatHintEntryText(
  candidates: readonly HintCandidate[],
  detectedAt: number
): string {
  if (candidates.length === 0) return "";
  const sorted = [...candidates].sort(byRecencyDesc);
  const lines: string[] = ["⚠ 团队会话没有正常结束", ""];

  if (sorted.length === 1) {
    const c = sorted[0];
    lines.push(
      `团队会话「${c.displayName}」（会话号 ${c.sessionId}）上次没有执行 /team stop 就中断了，`,
      `磁盘上仍标记为可恢复（最后活跃：${formatTimestamp(c.lastActiveAt)}）。`,
      "",
      "恢复这条团队会话：",
      `/team resume ${c.sessionId} --all`,
      ""
    );
  } else {
    const listed = sorted.slice(0, MAX_LISTED_SESSIONS);
    lines.push(
      `共 ${sorted.length} 个团队会话上次没有执行 /team stop 就中断了，磁盘上仍标记为可恢复。`,
      ""
    );
    listed.forEach((c, i) => {
      lines.push(
        `${i + 1}. 团队会话「${c.displayName}」（会话号 ${c.sessionId}）— 最后活跃：${formatTimestamp(c.lastActiveAt)}`,
        `   恢复：/team resume ${c.sessionId} --all`
      );
    });
    const rest = sorted.length - listed.length;
    if (rest > 0) {
      lines.push(`另有 ${rest} 个更早的会话，运行 /team resume --all 查看。`);
    }
    lines.push("");
  }

  const membersLine = sorted.length === 1
    ? membersPhrase(sorted[0].startedMembers)
    : `本次涉及的会话中，${membersPhrase(Math.max(...sorted.map((c) => c.startedMembers)))}`;

  lines.push(
    "说明：",
    `- 恢复会重启该会话的成员进程（${membersLine}），并尝试续接它们各自的对话；`,
    "  中断前正在执行的任务不会自动继续。"
  );

  const live = totalLivePids(sorted);
  if (live > 0) {
    lines.push(
      `- ⚠ 成员进程看起来仍在运行（${live} 个）；若你还在另一个 pi 窗口中使用该团队会话，`,
      "  请先确认再恢复（恢复会先清理残留成员进程）。"
    );
  }

  lines.push(
    `- 本条是 ${formatTimestamp(detectedAt)} 检测到的记录，不会随之后的恢复而更新；`,
    "  不需要时忽略即可，它不会自动恢复任何东西。"
  );

  return lines.join("\n");
}

/** 条目数据（写进 `pi.appendEntry` 的 data）。 */
export function buildHintEntry(
  candidates: readonly HintCandidate[],
  detectedAt: number
): { data: TeamResumeHintData; text: string } {
  const sorted = [...candidates].sort(byRecencyDesc);
  return {
    data: {
      v: 1,
      detectedAt,
      signature: hintSignature(sorted),
      sessions: sorted.map((c) => ({
        sessionId: c.sessionId,
        displayName: c.displayName,
        lastActiveAt: c.lastActiveAt,
        startedMembers: c.startedMembers,
        liveMemberPids: c.liveMemberPids,
      })),
    },
    text: formatHintEntryText(sorted, detectedAt),
  };
}

export interface TeamResumeHintData {
  v: 1;
  detectedAt: number;
  /** 排序后的会话号集合：同一组会话只写一条（压缩挤掉后会重新写）。 */
  signature: string;
  sessions: Array<{
    sessionId: string;
    displayName: string;
    lastActiveAt: number;
    startedMembers: number;
    liveMemberPids: number;
  }>;
}

/**
 * 底栏文案：刻意最短且永远可执行（`/team resume --all` 会弹可筛选列表）。
 * 精确到会话号的命令只在条目里——窄终端截断后用户会复制到一个坏命令。
 */
export function buildFooterText(candidates: readonly HintCandidate[]): string {
  if (candidates.length === 0) return "";
  if (candidates.length === 1) return "⚠ 团队会话未恢复 — /team resume --all";
  return `⚠ ${candidates.length} 个团队会话未恢复 — /team resume --all`;
}

/** 条目去重签名：排序后的会话号集合（顺序无关）。 */
export function hintSignature(candidates: readonly HintCandidate[]): string {
  return candidates.map((c) => c.sessionId).sort().join(",");
}

/** 上下文条目里是否已有同签名的提示（用于「同组会话只写一条」）。 */
export function findHintEntryWithSignature(
  entries: readonly unknown[],
  signature: string
): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const e = entry as Record<string, unknown>;
    if (e.customType !== TEAM_RESUME_HINT_CUSTOM_TYPE) return false;
    const data = e.data;
    if (!data || typeof data !== "object") return false;
    return (data as Record<string, unknown>).signature === signature;
  });
}

// ── 检测（纯函数 + DI）────────────────────────────────────

export interface DetectHintDeps {
  rootDir: string;
  entries: readonly unknown[];
  currentPiSessionId: string | null | undefined;
  readManifest: (path: string) => TeamSessionManifest | null;
  listTeamDirs: () => string[];
  isAlive: (pid: number) => boolean;
  now: number;
}

export interface HintDetection {
  candidates: HintCandidate[];
  signature: string;
}

/**
 * 从会话条目里的指针出发，找出「值得提示」的团队会话。
 *
 * 无指针（升级前的旧会话且没有进场通知）→ 立刻返回，**不读任何清单**：
 * 不做兜底扫描，因为扫描无法判断哪一条属于这个 pi 会话，猜错就是错误命令。
 *
 * 读盘上界：最近 `MAX_HINT_POINTERS_READ = 5` 个指针 ×（主路径 1 次直读 | 改名回退
 * ≤1+32 次）。展示上限是另一个数（`MAX_LISTED_SESSIONS = 3`），所以候选 4–5 个时
 * 条目里会出现「另有 N 个更早的会话」——N 只覆盖这个读取窗口，不声称看到过更早历史。
 */
export function detectInterruptedHints(deps: DetectHintDeps): HintDetection {
  const empty: HintDetection = { candidates: [], signature: "" };
  if (!deps.currentPiSessionId) return empty;

  const pointers = findTeamSessionPointers(deps.entries, MAX_HINT_POINTERS_READ);
  if (pointers.length === 0) return empty;

  const candidates: HintCandidate[] = [];
  for (const pointer of pointers) {
    let resolved: ReturnType<typeof resolvePointerManifest>;
    try {
      resolved = resolvePointerManifest({
        rootDir: deps.rootDir,
        pointer,
        readManifest: deps.readManifest,
        listTeamDirs: deps.listTeamDirs,
      });
    } catch {
      continue; // 单个指针失败不影响其它指针
    }
    if (!resolved) continue;

    const decision = decideInterrupted(resolved.manifest, deps.currentPiSessionId);
    if (decision.kind !== "candidate") continue;

    candidates.push({
      sessionId: pointer.sessionId,
      displayName: isSyntheticTeamName(resolved.displayName)
        ? UNNAMED_TEAM_DISPLAY
        : resolved.displayName,
      lastActiveAt: resolved.manifest.lastActiveAt,
      startedMembers: (resolved.manifest.startedMembers ?? []).length,
      liveMemberPids: countLiveMemberPids({
        memberPids: resolved.manifest.memberPids ?? {},
        isAlive: deps.isAlive,
      }),
    });
  }

  return { candidates, signature: hintSignature(candidates) };
}

// ── 展示（接线层调用一次，整体 try/catch）─────────────────

export interface ShowHintDeps extends DetectHintDeps {
  /** ctx.mode。只有 TUI 有底栏与聊天区（-p / json / rpc 静默）。 */
  mode: string | undefined;
  /** session_start 事件的 reason。 */
  reason: string | undefined;
  /** 当前是否已有活跃团队会话（有 → 无需提示）。 */
  sessionActive: boolean;
  /** buildContextEntries()：去重基准（压缩后条目消失 → 允许补写）。 */
  contextEntries: readonly unknown[];
  setFooter: (text: string | undefined) => void;
  appendEntry: (customType: string, data: unknown) => void;
  /**
   * 检测结果的旁路消费者（阶段 4 用它置一次性模型提示标记）。**每次检测都会调用**
   * （含空数组），这样调用方只需在一处同步「有没有候选」这一事实。
   */
  onDetected?: (candidates: readonly HintCandidate[], detectedAt: number) => void;
}

export interface ShowHintResult {
  candidates: number;
  appended: boolean;
}

/**
 * 检测并呈现（底栏 + 记录条目）。
 *
 * 去重基准是 `buildContextEntries()` 而不是 `getEntries()`：被压缩挤掉的条目
 * 应该允许补写，否则用户在一次压缩之后就再也看不到提示。
 */
export function maybeShowInterruptedHint(deps: ShowHintDeps): ShowHintResult {
  const nothing: ShowHintResult = { candidates: 0, appended: false };
  if (deps.mode !== "tui") return nothing;
  if (!deps.reason || !HINT_TRIGGER_REASONS.has(deps.reason)) return nothing;
  if (deps.sessionActive) return nothing;

  const detection = detectInterruptedHints(deps);
  deps.onDetected?.(detection.candidates, deps.now);
  if (detection.candidates.length === 0) {
    deps.setFooter(undefined); // 清掉上一会话残留的底栏
    return nothing;
  }

  deps.setFooter(buildFooterText(detection.candidates));

  if (findHintEntryWithSignature(deps.contextEntries, detection.signature)) {
    return { candidates: detection.candidates.length, appended: false };
  }

  const { data } = buildHintEntry(detection.candidates, deps.now);
  deps.appendEntry(TEAM_RESUME_HINT_CUSTOM_TYPE, data);
  return { candidates: detection.candidates.length, appended: true };
}

// ── 生产环境的具体实现（薄封装，仅供接线层使用）───────────

/** `<rootDir>/sessions` 下的团队目录名。读不到返回 []（fail-open）。 */
export function listTeamDirsUnderSessions(rootDir: string): string[] {
  try {
    return readdirSync(sessionsRoot(rootDir), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** pid 存活探测（`process.kill(pid, 0)`）。EPERM 也算存在。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EPERM";
  }
}
