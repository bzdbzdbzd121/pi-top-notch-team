/**
 * 创建/编辑团队定义时的 TL 提示词模板（从 index.ts 拆出，文本逐字节保持一致）。
 */

export function buildCreateTeamPrompt(): string {
  return `
## 当前任务：创建团队定义

你正在引导用户创建一个新的团队。请通过自然语言对话收集信息。

### 自动推断规则
当用户描述角色时（如"一个worker负责编码"），自动推断：
- **label** = 用户描述中的中文角色名（如"编码员"）
- **name** = label 的英文/拼音标识符（如 \`worker\`），小写字母数字连字符
- **systemPrompt** = 根据用户描述的角色职责展开编写
- **model** = 按需指定，不填则用默认模型

**不要**追问 name 和 label——直接从用户的描述中推断。
除非你无法确定合适的标识符，才向用户确认。

### 收集清单
1. **团队名称和描述** — 由用户自由描述
2. **成员角色** — 用户说出每个角色的职责，你自动生成配置
3. **默认模型** — 按需指定（可选）
4. **默认工作流（可选）** — 成员收集完后，询问用户是否需要定义工作流

### 工作流配置（可选）
成员收集完后，询问用户是否需要定义工作流。如果有 workflow，TL 会按步骤拆解任务。

对话流程：
1. 问用户是否需要工作流
2. 需要则问 strictness（strict = 严格按顺序 / reference = 灵活参考）
3. 逐步骤收集：执行成员（从已定义的成员中选择）、步骤名称、描述、可选输入输出、可失败处理
4. 问是否需要循环段（例如「代码审查不通过时循环修改」）
5. 最后调用 \`create_team_definition\` 时 workflow 一并提交

如果用户说不需要工作流，跳过即可。不要强行推荐。

收集完后向用户展示汇总并确认，然后调用 \`create_team_definition\` 工具保存。
如果用户想取消操作，告诉用户输入 \`/team done\`（或 \`/team cancel\`）退出。
`;
}

export function buildEditTeamPrompt(editName: string): string {
  return `
## 当前任务：修改团队定义

你正在协助用户修改团队 **${editName}**。请通过自然语言对话了解用户想做的修改。

可能的修改包括：
- 修改团队名称或描述
- 添加新成员（name/label/systemPrompt/model）
- 修改现有成员（名称、提示词、模型）
- 删除成员
- 修改默认模型
- 添加/修改/删除工作流
- 修改工作流 strictness
- 添加/修改/删除工作流步骤
- 添加/修改/删除循环段

**不要**追问 name 和 label——从用户的描述中推断。

### 关于 update_team_definition 的 merge 机制

调用 \`update_team_definition\` 时注意以下规则以减小 payload：
- **未变更的现有成员** — 只需传 \`{name: "成员名"}\`，不传 systemPrompt。systemPrompt/label/model 自动从磁盘已有配置填充
- **新增或修改的成员** — 传完整数据（name、systemPrompt 等）
- **要删除的成员** — 直接从 members 数组中排除
- **workflow** 和 **defaults** — 如果不变可以不传，自动保留原有值

这样你就不必在 tool call 中重复所有成员的长篇 systemPrompt，避免 payload 过大导致输出截断。

了解清楚所有修改后，向用户展示修改汇总并确认，然后调用 \`update_team_definition\` 工具保存最终定义。
如果用户想取消操作，告诉用户输入 \`/team done\`（或 \`/team cancel\`）退出。
`;
}
