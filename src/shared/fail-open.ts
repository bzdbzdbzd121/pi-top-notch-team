/**
 * fail-open 小工具（零依赖叶子模块）。
 *
 * safeCall：观察者/通知异常不中断主流程。
 * createWarn：带模块前缀的 console.warn 包装，日志失败同样 fail-open。
 * （idle-release 与 member-wake 的 sessionStillCurrent 捕获值形态不同，各自保留。）
 */
export function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    /* 观察者/通知异常绝不中断主流程 */
  }
}

export function createWarn(prefix: string): (message: string) => void {
  return (message: string): void => {
    try {
      console.warn(`[top-notch-team] ${prefix}: ${message}`);
    } catch {
      /* fail-open */
    }
  };
}
