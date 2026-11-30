/**
 * 测试默认环境（决策 #54：团队工具网关默认开启）。
 *
 * 既有测试套件大量断言「直连工具名」下的注册/激活/可见性行为（决策 #21 的
 * 会话工具可见性纪律、决策 #42 的 L1 策略门控、决策 #47 的提示词注入等）。
 * 直连路径仍是受支持的配置（`TOP_NOTCH_TEAM_TEAM_GATEWAY=0`），因此整套测试
 * 固定关闭网关，继续保持那些断言的覆盖度。
 *
 * 网关默认开启这条路径由两处专门覆盖，均在创建扩展前清除本变量：
 * - `src/tools/team-gateway-mode.test.ts` — 开关解析（默认开启 / 显式关闭 / 旧变量兼容）
 * - `src/index.test.ts`、`src/index-session-entry.agent-session.test.ts` — 接线与请求级断言
 */
process.env.TOP_NOTCH_TEAM_TEAM_GATEWAY = "0";
