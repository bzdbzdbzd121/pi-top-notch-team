import { errorMessage } from "../shared/errors";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  loadSettings,
  type TeamSettings,
} from "./settings";
import { isPlainObject } from "../shared/type-guards";
import {
  parseAutoCompactField,
  parseBooleanField,
  parseIdleReleaseField,
  parseMemberModelField,
  parseMemberThinkingField,
  parseMessageCoalescingField,
  parseTlSelfWorkGuardField,
  parseWaitTimeoutField,
  TEAM_SETTINGS_FIELD_KEYS,
} from "./validate-fields";

/**
 * 临时设置（per-session settings）数据层。
 *
 * 形态：进程内单值 overlay（当前 pi 会话的临时设置）+ 团队会话锚定的快照文件
 * （resume 恢复通道）。见 AGENTS.md 决策 #40 与最终方案（rev2）。
 *
 * 核心不变量：
 *  1. 内存 overlay 是唯一权威；快照只是 /team resume 的恢复通道，从不反向污染全局。
 *  2. 快照只在团队会话活跃期间写入（写盘接线在消费点层，见阶段 3）。
 *  3. /team resume 仅在内存 overlay 为空时从目标会话目录加载。
 *  4. 清除动作（clear/clearAll）同时清除内存与绑定快照（防「清了又复活」）。
 *     binding 与团队会话生命周期联动（setActiveSessionDir）：start → binding=dir
 *     （本会话 clear 只作用于本会话快照，S8）；stop → binding=null（clear 纯内存，
 *     快照冻结为最近活跃期状态，S6）。S7「clear 不复活」只约束活跃期 clear。
 *  5. 失效机制：session_start 时 reconcile（派生信号，事件丢失免疫）+ session_shutdown
 *     清内存补充通道（双保险）。两者都只清内存、不清快照（快照保留供 resume）；
 *     但 reconcile 在会话变化时同时清 binding（仅内存）——跨会话残留的 binding 会让
 *     新会话的无关清除动作误删旧会话快照（审查 #1）。
 */

const SNAPSHOT_FILE = "session-settings.yaml";

/**
 * 深字段级补丁类型：overlay 顶层与内部字段均可部分提供（undefined 字段 = 不覆盖）。
 * merge 语义要求两层的字段级补丁，故不能用浅 Partial<TeamSettings>。
 * 注意：条件分支必须用 `object | undefined` 判型——可选项的 T[K] 含 undefined，
 * 直接 `T[K] extends object` 对可选项恒为 false（非分发求值），深化会失效。
 */
export type DeepPartial<T> = {
  [K in keyof T]?: (T[K] extends object | undefined ? DeepPartial<NonNullable<T[K]>> : T[K]) | undefined;
};

/** 单值 overlay：深 Partial 字段级补丁。 */
let sessionSettings: DeepPartial<TeamSettings> = {};
/** 最近一次 reconcile / 快照恢复时记录的 pi sessionId；session_start 对比变化则清除。 */
let sessionSettingsSessionId: string | null = null;
/** 最近一次快照写入的团队会话目录（binding）。null = 未绑定（清除动作不触碰磁盘）。 */
let bindingSessionDir: string | null = null;
/**
 * 当前活跃团队会话的会话目录（阶段 3 注入，index.ts 在 onSessionStart/onSessionEnd 维护）。
 * 不变量 2：快照只在团队会话活跃期间写入——set 仅在 activeSessionDir 非空时写盘；
 * stop 后（置 null）变更纯内存（S6），快照保持「最近活跃期状态」。
 */
let activeSessionDir: string | null = null;

/**
 * 快照恢复标记：loadSessionSettingsSnapshot 成功应用数据时置位（阶段 5 可观测性——
 * start_member 结果区分「（临时）」与「（恢复自团队会话）」来源）。随 overlay 的
 * 清空动作（clearAll/clearMemory/reconcile 会话变化）复位；普通 set/clear 不复位
 * （恢复值仍与后续编辑共存，来源标注保持准确）。
 */
let snapshotRestored = false;

/** 快照文件路径：<sessionDir>/session-settings.yaml（与 manifest 同目录，/team delete 时随目录删除）。 */
export function getSessionSettingsSnapshotPath(sessionDir: string): string {
  return join(sessionDir, SNAPSHOT_FILE);
}

/**
 * 注入/清除当前活跃团队会话目录（阶段 3 写盘钩子）。
 * 团队会话启动（/team start、/team dynamic、/team resume）→ 传入会话目录；
 * 会话结束（/team stop、stop_team_session、pi 会话切换 teardown）→ 传入 null。
 * 仅影响 set 的即时写盘；clear/clearAll 仍走 binding 语义（不变量 4）。
 *
 * binding 与团队会话生命周期联动（审查 #1）：start → binding=dir（本会话的
 * clear/clearAll 只作用于本会话快照，S8）；stop → binding=null（clear 纯内存，
 * 快照冻结为最近活跃期状态，S6）。S7「clear 不复活」只约束活跃期 clear。
 */
export function setActiveSessionDir(sessionDir: string | null): void {
  activeSessionDir = sessionDir;
  bindingSessionDir = sessionDir;
}

/** 返回当前 overlay 的深拷贝（外部修改不影响内部状态）。 */
export function getSessionSettings(): Readonly<DeepPartial<TeamSettings>> {
  return structuredClone(sessionSettings);
}

/**
 * 写入一个临时设置字段（深拷贝入内存）。undefined 视为无效调用（no-op，符合 undefined=不覆盖约定）。
 * 团队会话活跃期间（activeSessionDir 非空）即时写快照（不变量 2，resume 恢复通道）。
 */
export function setSessionSetting<K extends keyof TeamSettings>(
  key: K,
  value: DeepPartial<TeamSettings[K]>
): void {
  if (value === undefined) {
    return;
  }
  sessionSettings[key] = structuredClone(value) as DeepPartial<TeamSettings>[K];
  if (activeSessionDir) {
    saveSessionSettingsSnapshot(activeSessionDir);
  }
}

/**
 * 恢复单个字段为全局值（删内存键）；已绑定快照时同步移除快照中的该字段，
 * 若 overlay 已空则删除整个快照文件（不变量 4：防「清了又复活」）。
 */
export function clearSessionSetting(key: keyof TeamSettings): void {
  delete sessionSettings[key];
  if (bindingSessionDir) {
    if (Object.keys(sessionSettings).length === 0) {
      clearBindingSnapshot();
    } else {
      saveSessionSettingsSnapshot(bindingSessionDir);
    }
  }
}

/** 一键回滚：清空内存 overlay + 删除绑定快照（S7：clear 后 resume 不复活）。 */
export function clearAllSessionSettings(): void {
  sessionSettings = {};
  snapshotRestored = false;
  clearBindingSnapshot();
}

/**
 * 只清内存、不清快照（session_shutdown 补充通道用）。
 * 注意：不得与 clearAllSessionSettings 混用——shutdown 后快照必须保留供 /team resume 恢复。
 */
export function clearSessionSettingsMemory(): void {
  sessionSettings = {};
  snapshotRestored = false;
}

/**
 * 生命周期守卫（主失效通道）：session_start 时传入当前 pi sessionId。
 * 与记录值不同且 overlay 非空 → 清空内存 overlay（不删快照），返回 true。
 * 会话变化时**无论 overlay 是否为空**都把 bindingSessionDir 置 null（仅内存、不碰磁盘）
 * ——防止跨会话残留导致新会话的无关清除动作误删旧会话快照（审查 #1）。
 * 空串（会话标识不可用）→ no-op fail-open（不清除、不改写记录、不清 binding）。
 */
export function reconcileSessionSettings(sessionId: string): boolean {
  if (!sessionId) {
    return false;
  }
  const prev = sessionSettingsSessionId;
  sessionSettingsSessionId = sessionId;
  if (prev === sessionId) {
    return false;
  }
  bindingSessionDir = null;
  // 防御层：跨 pi 会话残留的活跃目录一并清除（正常路径由 onSessionEnd 置空）
  activeSessionDir = null;
  if (Object.keys(sessionSettings).length === 0) {
    return false;
  }
  sessionSettings = {};
  snapshotRestored = false;
  return true;
}

/**
 * 合并层唯一入口（阶段 5 收敛）：磁盘全局 + 内存 overlay 深合并。
 * 所有全局设置读取点必须经此函数或 index.ts 的 getEffectiveSettings（即本函数的
 * 薄封装）——静态扫描守卫（src/static-scan.test.ts）强制除白名单模块外无裸
 * loadSettings 调用，防止新增消费点绕过合并层导致临时设置静默失效（R4）。
 */
export function loadEffectiveSettings(rootDir: string): TeamSettings {
  return resolveEffectiveSettings(loadSettings(rootDir), sessionSettings);
}

/**
 * 纯函数：global 打底、overlay 深字段级补丁（两层：顶层字段 + 内部字段逐一覆盖）。
 * overlay 中 undefined 视为不覆盖；全部 structuredClone，杜绝引用共享，不改动输入。
 * 显式按 9 个字段合并（不再经 Record 双重断言）。
 */
function mergeShallowObject<T extends object>(base: T | undefined, patch: object): T {
  const out: Record<string, unknown> = {};
  if (base !== undefined) {
    for (const [k, v] of Object.entries(base)) out[k] = structuredClone(v);
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined) out[k] = structuredClone(v);
  }
  return out as T;
}

export function resolveEffectiveSettings(
  global: TeamSettings,
  overlay: DeepPartial<TeamSettings>
): TeamSettings {
  const result: TeamSettings = structuredClone(global);

  if (overlay.memberModel !== undefined) {
    result.memberModel = mergeShallowObject(result.memberModel, overlay.memberModel);
  }
  if (overlay.autoCompact !== undefined) {
    result.autoCompact = mergeShallowObject(result.autoCompact, overlay.autoCompact);
  }
  if (overlay.waitTimeoutMinutes !== undefined) {
    result.waitTimeoutMinutes = structuredClone(overlay.waitTimeoutMinutes);
  }
  if (overlay.memberThinkingLevel !== undefined) {
    result.memberThinkingLevel = mergeShallowObject(result.memberThinkingLevel, overlay.memberThinkingLevel);
  }
  if (overlay.messageCoalescing !== undefined) {
    result.messageCoalescing = mergeShallowObject(result.messageCoalescing, overlay.messageCoalescing);
  }
  if (overlay.allowPeerMessaging !== undefined) {
    result.allowPeerMessaging = structuredClone(overlay.allowPeerMessaging);
  }
  if (overlay.allowAgentInitiatedSessions !== undefined) {
    result.allowAgentInitiatedSessions = structuredClone(overlay.allowAgentInitiatedSessions);
  }
  if (overlay.tlSelfWorkGuard !== undefined) {
    result.tlSelfWorkGuard = mergeShallowObject(result.tlSelfWorkGuard, overlay.tlSelfWorkGuard);
  }
  if (overlay.idleRelease !== undefined) {
    result.idleRelease = mergeShallowObject(result.idleRelease, overlay.idleRelease);
  }
  return result;
}

/** 快照允许的顶层键集合（登记守卫断言 9 个 TeamSettings 键全覆盖）。 */
export const SNAPSHOT_FIELD_KEYS = TEAM_SETTINGS_FIELD_KEYS;

/**
 * 快照内容字段级校验（与全局 loadSettings 共用 validate-fields 的同一套字段
 * 校验函数；差异仅在处置策略）：
 * 只保留已知顶层键中语义合法的字段，非法字段/非法值整体丢弃（fail-open 不变）。
 * 未知键与 null 不进入 overlay（overlay 类型无 null 魔法；undefined = 不覆盖）。
 * 导出供行为矩阵与字段登记守卫测试直接调用。
 */
export function sanitizeSnapshotData(data: Record<string, unknown>): DeepPartial<TeamSettings> {
  const out: DeepPartial<TeamSettings> = {};

  const mm = parseMemberModelField(data.memberModel);
  if (mm.isPlain && Object.keys(mm.value).length > 0) {
    out.memberModel = mm.value;
  }

  const ac = parseAutoCompactField(data.autoCompact);
  if (ac.isPlain && Object.keys(ac.value).length > 0) {
    out.autoCompact = ac.value;
  }

  const wt = parseWaitTimeoutField(data.waitTimeoutMinutes);
  if (wt.value !== undefined) {
    out.waitTimeoutMinutes = wt.value;
  } else if (!wt.present && ac.legacyBatchMaxWaitMinutes !== undefined) {
    out.waitTimeoutMinutes = ac.legacyBatchMaxWaitMinutes;
  }

  const mtl = parseMemberThinkingField(data.memberThinkingLevel);
  if (mtl.value) {
    out.memberThinkingLevel = mtl.value;
  }

  const mc = parseMessageCoalescingField(data.messageCoalescing);
  if (mc.isPlain && Object.keys(mc.value).length > 0) {
    out.messageCoalescing = mc.value;
  }

  // allowPeerMessaging / allowAgentInitiatedSessions：非 boolean 丢弃 = 不覆盖，
  // 跟随全局。**必须登记**——未登记则 /team resume 静默丢失该键。
  const apm = parseBooleanField(data.allowPeerMessaging);
  if (apm.value !== undefined) {
    out.allowPeerMessaging = apm.value;
  }
  const aais = parseBooleanField(data.allowAgentInitiatedSessions);
  if (aais.value !== undefined) {
    out.allowAgentInitiatedSessions = aais.value;
  }

  // tlSelfWorkGuard：TL 亲自分析限制（对象两字段；非 boolean / 越界次数丢弃 =
  // 不覆盖，跟随全局）。**必须登记**——未登记则 /team resume 静默丢失该键。
  const sg = parseTlSelfWorkGuardField(data.tlSelfWorkGuard);
  if (sg.isPlain && Object.keys(sg.value).length > 0) {
    out.tlSelfWorkGuard = sg.value;
  }

  // idleRelease：闲置成员自动释放（对象两字段；非 boolean / 越界分钟丢弃 =
  // 不覆盖，跟随全局）。**必须登记**。
  const ir = parseIdleReleaseField(data.idleRelease);
  if (ir.isPlain && Object.keys(ir.value).length > 0) {
    out.idleRelease = ir.value;
  }

  return out;
}

/**
 * 团队活跃期 overlay 变更后调用：把当前 overlay 原子写盘到 <sessionDir>/session-settings.yaml
 * （tmp+rename），成功后更新 binding。fs 失败 fail-open（内存照常生效，仅 resume 恢复能力
 * 降级），返回是否写入成功。失败时清理 .tmp 残留（审查 #3）。
 */
// 刻意不并入 shared/atomic-file.ts：固定 .tmp 命名、无 fsync、失败 fail-open
// 返回 false 并 console.warn（与同步抛错的同构实现语义不同）。
export function saveSessionSettingsSnapshot(sessionDir: string): boolean {
  const filePath = getSessionSettingsSnapshotPath(sessionDir);
  const tmpPath = `${filePath}.tmp`;
  try {
    if (!existsSync(sessionDir)) {
      mkdirSync(sessionDir, { recursive: true });
    }
    writeFileSync(tmpPath, stringifyYaml(sessionSettings, { lineWidth: 120 }), "utf-8");
    renameSync(tmpPath, filePath);
    bindingSessionDir = sessionDir;
    return true;
  } catch (err) {
    try {
      // rename 失败时清理已写入的 .tmp，避免残留文件堆积
      rmSync(tmpPath, { force: true });
    } catch {
      // 清理失败 fail-open
    }
    console.warn(
      `[top-notch-team] Failed to write session settings snapshot: ${
        errorMessage(err)
      }`
    );
    return false;
  }
}

/**
 * /team resume 时调用（startResumedMember 之前）：内存 overlay 为空才从目标会话目录
 * 读快照并加载（本会话显式设置优先，S5）。加载成功后：
 *  - sessionSettingsSessionId 更新为当前 pi sessionId（防 reload 误清）；
 *  - binding 绑定到该会话目录（后续清除动作写回同一快照，防「清了又复活」）。
 * 内容经字段级校验（sanitizeSnapshotData，非法字段丢弃）；文件缺失/解析失败/
 * 无有效字段均 fail-open（忽略不报错），返回是否加载。
 */
export function loadSessionSettingsSnapshot(sessionDir: string, currentSessionId: string): boolean {
  if (Object.keys(sessionSettings).length > 0) {
    return false;
  }
  const filePath = getSessionSettingsSnapshotPath(sessionDir);
  if (!existsSync(filePath)) {
    return false;
  }
  try {
    const data = parseYaml(readFileSync(filePath, "utf-8"));
    if (!isPlainObject(data)) {
      return false;
    }
    const loaded = sanitizeSnapshotData(data);
    if (Object.keys(loaded).length === 0) {
      return false;
    }
    sessionSettings = loaded;
    snapshotRestored = true;
    if (currentSessionId) {
      sessionSettingsSessionId = currentSessionId;
    }
    bindingSessionDir = sessionDir;
    return true;
  } catch {
    return false;
  }
}

/** 清除绑定快照：删除文件 + binding 置空。clear/clearAll 联动（不变量 4）。 */
function clearBindingSnapshot(): void {
  if (bindingSessionDir) {
    try {
      const filePath = getSessionSettingsSnapshotPath(bindingSessionDir);
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true });
      }
    } catch {
      // 删除失败 fail-open：残留快照只影响 resume 恢复，不阻塞清除
    }
    bindingSessionDir = null;
  }
}

/** 快照恢复标记读取（阶段 5 可观测性：start_member 来源附注用）。 */
export function isSnapshotRestored(): boolean {
  return snapshotRestored;
}

/**
 * 测试专用：完全重置模块状态（overlay / recorded sessionId / binding / active dir /
 * snapshotRestored），不触碰磁盘。生产路径用 clearAllSessionSettings /
 * clearSessionSettingsMemory / reconcile / setActiveSessionDir 管理状态。
 */
export function resetSessionSettingsState(): void {
  sessionSettings = {};
  sessionSettingsSessionId = null;
  bindingSessionDir = null;
  activeSessionDir = null;
  snapshotRestored = false;
}
