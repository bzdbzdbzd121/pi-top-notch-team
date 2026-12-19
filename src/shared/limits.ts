/**
 * 跨模块共享的硬性上限常量——零依赖叶子模块。
 *
 * MAX_COMMAND_SIZE 同时被 member-process（命令大小守卫）与 message-coalescer
 * （合并包字节预算上限）引用；放叶子后 coalescer 不再传递引入 child_process /
 * fs / 会话模块。member-process.ts 继续再导出该常量以保持既有导入路径兼容。
 */

/** Maximum allowed serialized command size in bytes (1 MB). */
export const MAX_COMMAND_SIZE = 1024 * 1024;
