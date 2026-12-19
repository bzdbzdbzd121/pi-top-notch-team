import type { TeamDefinition } from "../team/definition";

/**
 * 成员名册行拼接（单一来源）：动态 / 自主 / 预定义三种 TL 提示词共用。
 * 输出逐字节与各调用点原有模板一致：`  - name（label ?? name）— prompt 前 80 字`。
 * 空名册行为由调用方通过 emptyFallback 指定（动态/自主模式有占位提示，预定义模式为空串）。
 */
export function formatMemberRosterLines(
  team: Pick<TeamDefinition, "members">,
  emptyFallback = ""
): string {
  if (team.members.length === 0) return emptyFallback;
  return team.members
    .map(
      (m) =>
        `  - ${m.name}（${m.label ?? m.name}）— ${m.systemPrompt.slice(0, 80)}`
    )
    .join("\n");
}
