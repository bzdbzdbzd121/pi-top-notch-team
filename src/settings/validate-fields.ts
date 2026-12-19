/**
 * 设置字段级纯校验/归一化——单一来源（阶段 3）。
 *
 * 只负责判断字段值与归一化结果，不决定「回默认 / 清空 / 丢弃 / 告警」策略：
 *  - loadSettings（全局文件）：对每个字段按既有策略回落/清空并 warn-once；
 *  - sanitizeSnapshotData（/team resume 快照）：只保留合法子字段，非法/缺失丢弃
 *    （不覆盖全局、不告警）。
 * `value` 中永远只含合法归一化后的字段；`invalid*` 等标记供调用方决定是否告警。
 */
import type {
  AutoCompactSetting,
  IdleReleaseSetting,
  MemberModelSetting,
  MessageCoalescingSetting,
  TeamSettings,
  TlSelfWorkGuardSetting,
} from "./types";
import { parseMemberThinkingSetting, type MemberThinkingSetting } from "./resolve-thinking";
import { MIN_TL_SELF_WORK_GUARD_THRESHOLD } from "./tl-self-work-guard-constants";
import {
  MAX_IDLE_RELEASE_MINUTES,
  MIN_IDLE_RELEASE_MINUTES,
  normalizeIdleReleaseMinutes,
} from "./idle-release-constants";

/** 9 个 TeamSettings 顶层字段的规范键清单（登记守卫的单一来源）。 */
export const TEAM_SETTINGS_FIELD_KEYS = [
  "memberModel",
  "autoCompact",
  "waitTimeoutMinutes",
  "memberThinkingLevel",
  "messageCoalescing",
  "allowPeerMessaging",
  "allowAgentInitiatedSessions",
  "tlSelfWorkGuard",
  "idleRelease",
] as const satisfies readonly (keyof TeamSettings)[];

/** 编译期登记守卫：TeamSettings 新增顶层键但未加入上面的清单时编译失败。 */
type MissingSettingFieldKey = Exclude<
  keyof TeamSettings,
  (typeof TEAM_SETTINGS_FIELD_KEYS)[number]
>;
const _allSettingFieldKeysListed: MissingSettingFieldKey extends never ? true : never = true;
void _allSettingFieldKeysListed;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export interface ObjectFieldShape {
  /** 原始数据中是否出现该键（raw !== undefined）。 */
  present: boolean;
  /** typeof raw === "object" && raw !== null（数组计入——匹配全局路径历史行为）。 */
  isObjectLike: boolean;
  /** 是否为纯对象（非 null、非数组——匹配快照路径历史行为）。 */
  isPlain: boolean;
}

// ── memberModel ────────────────────────────────────────────

export interface MemberModelFieldResult extends ObjectFieldShape {
  value: Partial<MemberModelSetting>;
}

export function parseMemberModelField(raw: unknown): MemberModelFieldResult {
  const result: MemberModelFieldResult = {
    present: raw !== undefined,
    isObjectLike: isObjectLike(raw),
    isPlain: isPlainObject(raw),
    value: {},
  };
  if (!isObjectLike(raw)) return result;
  if (raw.mode === "follow" || raw.mode === "fixed") {
    result.value.mode = raw.mode;
  }
  if (typeof raw.model === "string" && raw.model.length > 0) {
    result.value.model = raw.model;
  }
  return result;
}

// ── autoCompact（含旧键 batchMaxWaitMinutes 迁移值提取）─────

export interface AutoCompactFieldResult extends ObjectFieldShape {
  value: Partial<AutoCompactSetting>;
  /** 旧键 autoCompact.batchMaxWaitMinutes 的合法迁移值（[0, MAX_SAFE_INTEGER] 整数）。 */
  legacyBatchMaxWaitMinutes?: number;
}

export function parseAutoCompactField(raw: unknown): AutoCompactFieldResult {
  const result: AutoCompactFieldResult = {
    present: raw !== undefined,
    isObjectLike: isObjectLike(raw),
    isPlain: isPlainObject(raw),
    value: {},
  };
  if (isObjectLike(raw)) {
    if (typeof raw.enabled === "boolean") result.value.enabled = raw.enabled;
    if (isIntInRange(raw.thresholdPercent, 1, 100)) {
      result.value.thresholdPercent = raw.thresholdPercent;
    }
    if (isPositiveInt(raw.thresholdTokens)) {
      result.value.thresholdTokens = raw.thresholdTokens;
    }
    if (isPositiveInt(raw.timeoutMinutes)) {
      result.value.timeoutMinutes = raw.timeoutMinutes;
    }
    if (isIntInRange(raw.batchMaxWaitMinutes, 0, Number.MAX_SAFE_INTEGER)) {
      result.legacyBatchMaxWaitMinutes = raw.batchMaxWaitMinutes;
    }
  }
  return result;
}

// ── waitTimeoutMinutes ─────────────────────────────────────

export interface WaitTimeoutFieldResult {
  present: boolean;
  /** 合法值为 [0, MAX_SAFE_INTEGER] 内整数（0 = 不限）。 */
  value?: number;
}

export function parseWaitTimeoutField(raw: unknown): WaitTimeoutFieldResult {
  const present = raw !== undefined;
  if (isIntInRange(raw, 0, Number.MAX_SAFE_INTEGER)) {
    return { present, value: raw };
  }
  return { present };
}

// ── memberThinkingLevel ────────────────────────────────────

export interface MemberThinkingFieldResult {
  present: boolean;
  value?: MemberThinkingSetting;
  /** 出现但无法解析为合法形态（含旧字符串迁移失败）。 */
  invalid: boolean;
}

export function parseMemberThinkingField(raw: unknown): MemberThinkingFieldResult {
  const present = raw !== undefined;
  const value = parseMemberThinkingSetting(raw);
  return { present, value, invalid: present && value === undefined };
}

// ── messageCoalescing ──────────────────────────────────────

export interface MessageCoalescingFieldResult extends ObjectFieldShape {
  value: Partial<MessageCoalescingSetting>;
}

export function parseMessageCoalescingField(raw: unknown): MessageCoalescingFieldResult {
  const result: MessageCoalescingFieldResult = {
    present: raw !== undefined,
    isObjectLike: isObjectLike(raw),
    isPlain: isPlainObject(raw),
    value: {},
  };
  if (isObjectLike(raw)) {
    if (typeof raw.enabled === "boolean") result.value.enabled = raw.enabled;
    if (isPositiveInt(raw.maxBatchSize)) result.value.maxBatchSize = raw.maxBatchSize;
    if (isPositiveInt(raw.maxBatchChars)) result.value.maxBatchChars = raw.maxBatchChars;
  }
  return result;
}

// ── 标量 boolean 开关 ──────────────────────────────────────

export interface BooleanFieldResult {
  present: boolean;
  value?: boolean;
  /** 出现但非 boolean（含 null）——全局路径需要 warn-once。 */
  invalid: boolean;
}

export function parseBooleanField(raw: unknown): BooleanFieldResult {
  const present = raw !== undefined;
  if (typeof raw === "boolean") return { present, value: raw, invalid: false };
  return { present, value: undefined, invalid: present };
}

// ── tlSelfWorkGuard ────────────────────────────────────────

export interface TlSelfWorkGuardFieldResult extends ObjectFieldShape {
  value: Partial<TlSelfWorkGuardSetting>;
  /** 出现但非对象（null/字符串/数字/布尔等）——全局路径 warn 形态错。 */
  invalidShape: boolean;
  /** 对象形态下 enabled 出现且非 boolean（含 null）——全局路径 warn。 */
  invalidEnabled: boolean;
  /** 对象形态下 threshold 为 null/undefined（显式清空 = 默认次数，非非法，不 warn）。 */
  thresholdExplicitDefault: boolean;
  /** 对象形态下 threshold 出现且越界/非整数——全局路径回默认 + warn。 */
  invalidThreshold: boolean;
}

export function parseTlSelfWorkGuardField(raw: unknown): TlSelfWorkGuardFieldResult {
  const result: TlSelfWorkGuardFieldResult = {
    present: raw !== undefined,
    isObjectLike: isObjectLike(raw),
    isPlain: isPlainObject(raw),
    value: {},
    invalidShape: raw !== undefined && !isObjectLike(raw),
    invalidEnabled: false,
    thresholdExplicitDefault: false,
    invalidThreshold: false,
  };
  if (!isObjectLike(raw)) return result;
  const obj = raw;
  if (typeof obj.enabled === "boolean") {
    result.value.enabled = obj.enabled;
  } else if (obj.enabled !== undefined) {
    result.invalidEnabled = true;
  }
  const t = obj.threshold;
  if (t === null || t === undefined) {
    result.thresholdExplicitDefault = true;
  } else if (isIntInRange(t, MIN_TL_SELF_WORK_GUARD_THRESHOLD, Number.MAX_SAFE_INTEGER)) {
    result.value.threshold = t;
  } else {
    result.invalidThreshold = true;
  }
  return result;
}

// ── idleRelease ────────────────────────────────────────────

export interface IdleReleaseFieldResult extends ObjectFieldShape {
  /** 合法子字段：enabled(boolean)、idleMinutes(合法区间整数)。 */
  value: Partial<IdleReleaseSetting>;
  /** 出现但不是纯对象（null / 数组 / 标量）——全局路径 warn 形态错。 */
  invalidShape: boolean;
  /** 对象形态下 enabled 出现、非 null 且非 boolean——全局路径 warn。 */
  invalidEnabled: boolean;
  /** 对象形态下 idleMinutes 出现（非 null/undefined）时的归一化结果（全局路径应用它）。 */
  normalizedMinutes?: number;
  /** 归一化结果与原始值不同（全局路径 warn 越界/非整数）。 */
  minutesChanged: boolean;
}

export function parseIdleReleaseField(raw: unknown): IdleReleaseFieldResult {
  const result: IdleReleaseFieldResult = {
    present: raw !== undefined,
    isObjectLike: isObjectLike(raw),
    isPlain: isPlainObject(raw),
    value: {},
    invalidShape: raw !== undefined && !isPlainObject(raw),
    invalidEnabled: false,
    minutesChanged: false,
  };
  if (!isPlainObject(raw)) return result;
  if (typeof raw.enabled === "boolean") {
    result.value.enabled = raw.enabled;
  } else if (raw.enabled !== undefined && raw.enabled !== null) {
    result.invalidEnabled = true;
  }
  const minutes = raw.idleMinutes;
  if (minutes !== null && minutes !== undefined) {
    const normalized = normalizeIdleReleaseMinutes(minutes);
    result.normalizedMinutes = normalized;
    result.minutesChanged = normalized !== minutes;
    if (isIntInRange(minutes, MIN_IDLE_RELEASE_MINUTES, MAX_IDLE_RELEASE_MINUTES)) {
      result.value.idleMinutes = minutes;
    }
  }
  return result;
}

// ── 共享校验表（字段登记守卫据此断言 9 字段全覆盖）───────────

export const SETTINGS_FIELD_VALIDATORS = {
  memberModel: parseMemberModelField,
  autoCompact: parseAutoCompactField,
  waitTimeoutMinutes: parseWaitTimeoutField,
  memberThinkingLevel: parseMemberThinkingField,
  messageCoalescing: parseMessageCoalescingField,
  allowPeerMessaging: parseBooleanField,
  allowAgentInitiatedSessions: parseBooleanField,
  tlSelfWorkGuard: parseTlSelfWorkGuardField,
  idleRelease: parseIdleReleaseField,
} as const satisfies Record<keyof TeamSettings, (raw: unknown) => unknown>;
