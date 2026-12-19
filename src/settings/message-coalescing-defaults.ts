/**
 * 成员消息合并（S1 coalescer）默认上限与限制类型——零依赖叶子模块。
 *
 * settings 侧 resolver 与 channel 侧 coalescer 都从这里取，避免 settings → channel
 * 的反向依赖。message-coalescer.ts 继续再导出这些符号以保持既有导入路径兼容。
 */

/** Default limits when nothing is configured (方案裁决: ≤5 条 + ≤4000 字符软上限). */
export const DEFAULT_MAX_BATCH_SIZE = 5;
export const DEFAULT_MAX_BATCH_CHARS = 4000;

/** Effective coalescing limits. */
export interface CoalesceLimits {
  maxBatchSize: number;
  maxBatchChars: number;
}

export const DEFAULT_COALESCE_LIMITS: CoalesceLimits = {
  maxBatchSize: DEFAULT_MAX_BATCH_SIZE,
  maxBatchChars: DEFAULT_MAX_BATCH_CHARS,
};
