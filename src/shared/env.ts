/**
 * 环境变量值通用的规范化（trim + 小写），不决定各开关的默认值/语义。
 * 网关开关与边框动画开关各自保留自己的解析规则。
 */
export function normalizeEnvValue(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}
