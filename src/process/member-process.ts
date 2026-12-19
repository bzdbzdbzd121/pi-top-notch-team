import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { listMemberSessionFiles } from "./member-session";
import type { PeerMessagingMode } from "../settings/resolve-peer-messaging";

/** Maximum allowed serialized command size in bytes (1 MB). */
export const MAX_COMMAND_SIZE = 1024 * 1024;

/**
 * Check whether a member session dir already contains a persisted pi session
 * (`*.jsonl`, possibly nested one level in pi's per-cwd subdirectory). Used to
 * decide whether `--continue` is safe: with no prior session file pi's
 * continueRecent would have nothing to resume and the member would exit.
 *
 * 阶段 2（方案附录 C 的 E8）：委托 member-session 的同一份遍历实现——「能不能
 * 续接」与「fresh 归档哪些文件」必须基于同一个集合。**保留本导出位置**：
 * src/setup/member-lifecycle.test.ts 与 src/index.test.ts、src/index-overview.test.ts、
 * src/index-resume-hint.test.ts、src/index-idle-release.test.ts、
 * src/index-interrupted-notice.test.ts、src/index-editor-wiring.test.ts
 * 共 7 处整模块替身都提供这个字段，挪走导入点会让替身静默失效。
 */
export function hasSessionFiles(sessionDir: string): boolean {
  return listMemberSessionFiles(sessionDir).length > 0;
}

/** Maximum number of pending writes before dropping oldest entries (OOM guard). */
export const MAX_PENDING_WRITES = 1000;

/** Compute the UTF-8 byte length of a string. */
function utf8ByteLength(str: string): number {
  return Buffer.byteLength(str, "utf-8");
}

/**
 * 发信号并容忍失败（进程已退出/无权限/已释放）。停止路径不能因信号抛错而留下
 * 监听器或让调用方看到异常——退出确认由 exit 事件决定，不依赖 kill 的返回值。
 */
function killProc(proc: ChildProcess, signal: NodeJS.Signals): void {
  try {
    proc.kill(signal);
  } catch {
    /* fail-open */
  }
}

export interface MemberProcessConfig {
  name: string;
  role: string;
  roleLabel: string;
  teamName: string;
  teamMembers: string[];
  memberDescription: string;
  sessionDir: string;
  sharedContextPath?: string;
  memberExtensionPath: string;
  cwd: string;
  /** Model override passed to pi via `--model provider/id` (e.g. "anthropic/claude-sonnet-4-5"). */
  model?: string;
  /**
   * Thinking level passed to pi via `--thinking <level>` (off…max). Only set
   * when the global memberThinkingLevel setting is configured AND the member's
   * resolved model supports that level (see src/settings/resolve-thinking.ts);
   * otherwise absent → member pi uses its own default thinking level.
   */
  thinking?: string;
  /** Override the pi command path (for testing or custom installs). */
  piCommand?: string;
  /**
   * Peer-messaging policy snapshot (P3 member experience layer): "tl-only" narrows the member-side send surface
   * (validTargets, tool descriptions, prompts). Only the blocked state is written; allowed is never set
   * (same structure as the model/thinking precedent), and member-process uses "allowed" as the default env value.
   */
  peerMessaging?: PeerMessagingMode;
  /**
   * Resume the member's previous pi session (`--continue`) instead of starting
   * fresh. Used by /team resume and by crash auto-restart so member context
   * survives process death. Only honored when persisted session files exist.
   */
  resume?: boolean;
  /**
   * 唤醒时精确续接：指定会话文件绝对路径（存在时用 `--session`，优先于 `--continue`）。
   * 方案 §4.5：`--continue` 在显式 sessionDir 且会话头 cwd 不匹配时静默开新会话；
   * `--session <path>` 与 cwd 无关。文件不存在时回退到 `--continue` / 全新会话
   * （`--session` 遇到不存在的路径也会静默新建会话，所以必须先用 existsSync 守卫）。
   */
  resumeSessionFile?: string;
}

export type MemberStatus = "stopped" | "running" | "error";

export interface MemberState {
  name: string;
  pid: number | null;
  status: MemberStatus;
}

/**
 * 一次停止尝试的结果。现有调用方全部忽略返回值（行为不变）；释放流程依赖它
 * ——只有「退出事件已观察到」才能当进程真的没了（方案 §4.3）。
 */
export interface StopOutcome {
  /** 退出事件已观察到（否则进程可能仍在退出）。 */
  exited: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  /** 本次停止是否真的发过 SIGKILL（自带标志判断，不看 child.killed）。 */
  escalated: boolean;
}

export interface MemberProcessHandle {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<StopOutcome>;
  getState(): MemberState;
  onEvent(handler: (event: any) => void): void;
  sendCommand(command: object): void;
  /** Send a command and wait for a matching response event. */
  sendCommandAndWait(
    command: object,
    matchFn: (event: any) => boolean,
    timeoutMs?: number
  ): Promise<any>;
}

/**
 * Wraps a single Member's pi --mode rpc subprocess.
 */
export function createMemberProcess(
  config: MemberProcessConfig,
  spawnFn: typeof spawn = spawn
): MemberProcessHandle {
  const {
    name,
    role,
    roleLabel,
    teamName,
    teamMembers,
    memberDescription,
    sessionDir,
    sharedContextPath,
    memberExtensionPath,
    cwd,
    model,
    thinking,
    piCommand = "pi",
  } = config;

  // P3 member experience layer: peer-messaging policy env snapshot (default allowed; member.ts side has the same default semantics)
  const peerMessaging = config.peerMessaging;

  let child: ChildProcess | null = null;
  let status: MemberStatus = "stopped";
  let pid: number | null = null;
  let startingInProgress = false;
  // Becomes true after the first successful start. Subsequent (re)starts then
  // resume the persisted session so a crash auto-restart does not lose context.
  let startedOnce = false;
  const eventHandlers: Array<(event: any) => void> = [];

  // Write queue for handling backpressure (drain event)
  let pendingWrites: string[] = [];
  let drainPending = false;

  function enqueueWrite(data: string): void {
    if (pendingWrites.length >= MAX_PENDING_WRITES) {
      pendingWrites.shift();
      console.warn(
        `[top-notch-team] pendingWrites for ${name} overflow: dropped 1 entry (${pendingWrites.length} remaining)`
      );
    }
    pendingWrites.push(data);
  }

  function writeOrQueue(data: string): void {
    if (!child || !child.stdin || child.stdin.destroyed) {
      throw new Error(`Member "${name}" is not running`);
    }

    const ok = child.stdin.write(data);
    if (!ok) {
      enqueueWrite(data);
      if (!drainPending) {
        drainPending = true;
        child.stdin.once("drain", () => {
          drainPending = false;
          flushPendingWrites();
        });
      }
    }
  }

  function flushPendingWrites(): void {
    if (!child || !child.stdin || child.stdin.destroyed) {
      pendingWrites = [];
      drainPending = false;
      return;
    }

    while (pendingWrites.length > 0) {
      const data = pendingWrites[0];
      const ok = child.stdin.write(data);
      if (ok) {
        pendingWrites.shift();
      } else {
        drainPending = true;
        child.stdin.once("drain", () => {
          drainPending = false;
          flushPendingWrites();
        });
        break;
      }
    }
  }

  function assertCommandSize(command: object): void {
    const json = JSON.stringify(command);
    const byteLen = utf8ByteLength(json);
    if (byteLen > MAX_COMMAND_SIZE) {
      throw new Error(
        `Command to member "${name}" exceeds MAX_COMMAND_SIZE (${byteLen} > ${MAX_COMMAND_SIZE} bytes)`
      );
    }
  }

  function notifyHandlers(event: any) {
    for (const handler of eventHandlers) {
      try {
        handler(event);
      } catch (err) {
        console.warn(`[team] Handler error for event ${event.type}:`, err);
      }
    }
  }

  const handle: MemberProcessHandle = {
    get name() {
      return name;
    },

    getState(): MemberState {
      return { name, pid, status };
    },

    onEvent(handler: (event: any) => void) {
      eventHandlers.push(handler);
    },

    sendCommand(command: object) {
      if (!child || !child.stdin || child.stdin.destroyed) {
        throw new Error(`Member "${name}" is not running`);
      }
      assertCommandSize(command);
      writeOrQueue(JSON.stringify(command) + "\n");
    },

    sendCommandAndWait(
      command: object,
      matchFn: (event: any) => boolean,
      timeoutMs: number = 15000
    ): Promise<any> {
      if (!child || status !== "running") {
        return Promise.reject(new Error(`Member "${name}" is not running`));
      }

      const id = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const cmd = { ...command, id };

      // Validate command size
      try {
        assertCommandSize(cmd);
      } catch (err) {
        return Promise.reject(err);
      }

      const data = JSON.stringify(cmd) + "\n";

      return new Promise((resolve, reject) => {
        let settled = false;

        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Command to "${name}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        function handler(event: any) {
          if (settled) return;
          try {
            if (event.type === "response" && event.id === id && matchFn(event)) {
              settled = true;
              cleanup();
              resolve(event);
            }
          } catch (err) {
            settled = true;
            cleanup();
            reject(err);
          }
        }

        function cleanup() {
          clearTimeout(timeout);
          const idx = eventHandlers.indexOf(handler);
          if (idx >= 0) eventHandlers.splice(idx, 1);
        }

        eventHandlers.push(handler);

        // Write command (with drain handling)
        try {
          writeOrQueue(data);
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
          // If already settled, cleanup is still safe to call (idempotent)
        }
      });
    },

    async start(): Promise<void> {
      if (status === "running" || startingInProgress) {
        return;
      }
      startingInProgress = true;

      try {
        // Reset write queue from any previous session
        pendingWrites = [];
        drainPending = false;

      const env: Record<string, string> = {
        TEAM_ROLE: role,
        TEAM_ROLE_LABEL: roleLabel,
        TEAM_NAME: teamName,
        TEAM_MEMBERS: JSON.stringify(teamMembers),
        TEAM_MEMBER_DESCRIPTION: memberDescription,
        // P3: peer-messaging policy snapshot (allowed | tl-only; plan literal peerMessaging ?? "allowed")
        TEAM_PEER_MESSAGING: peerMessaging ?? "allowed",
      };

      if (sharedContextPath) {
        env.TEAM_SHARED_CONTEXT_PATH = sharedContextPath;
      }

      let resolveReady: () => void;
      let rejectReady: (err: Error) => void;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });

      try {
        // NOTE: never pass `--no-session` here — member sessions MUST persist
        // (append-only .jsonl under sessionDir) so they survive crashes and can
        // be resumed via `--continue`.
        const args = [
          "--mode", "rpc",
          "--session-dir", sessionDir,
          "-e", memberExtensionPath,
        ];
        // Resume the persisted session. 唤醒优先用精确会话文件（--session）：它与 cwd 无关，
        // 不会因会话头 cwd 不匹配而静默开新会话；文件不存在 → 回退 --continue /
        // 全新会话（成员从没跑过回合时会话文件可能尚未落盘）。
        // 三条互斥：--session > --continue > 不带 flag。
        if (config.resumeSessionFile && existsSync(config.resumeSessionFile)) {
          args.push("--session", config.resumeSessionFile);
        } else if ((config.resume || startedOnce) && hasSessionFiles(sessionDir)) {
          args.push("--continue");
        }
        if (model) {
          args.push("--model", model);
        }
        if (thinking) {
          args.push("--thinking", thinking);
        }
        child = spawnFn(piCommand, args, {
          cwd,
          env: { ...process.env, ...env },
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        status = "error";
        pid = null;
        child = null;
        throw new Error(
          `Failed to spawn pi for member "${name}": ${err instanceof Error ? err.message : String(err)}`
        );
      }

      pid = child.pid ?? null;
      status = "running";

      // Parse JSONL from stdout
      let buffer = "";
      let readyResolved = false;

      child.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf-8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const event = JSON.parse(trimmed);
            // Resolve ready promise on first valid JSON event (indicates RPC is up)
            if (!readyResolved) {
              readyResolved = true;
              resolveReady();
            }
            notifyHandlers(event);
          } catch {
            // Not valid JSON, skip (only log first few for debugging)
            if (trimmed.length < 200 && !trimmed.startsWith("{")) {
              console.warn(`[member:${name}] Non-JSON output from pi RPC: ${trimmed.slice(0, 100)}`);
            }
          }
        }
      });

      child.on("exit", (code, signal) => {
        const wasRunning = status === "running";
        status = "stopped";
        pid = null;
        // Reject ready promise if process exited before becoming ready
        if (!readyResolved) {
          readyResolved = true;
          rejectReady(new Error(`Member "${name}" process exited (code: ${code}) before RPC was ready`));
        }
        // Notify handlers so the manager can trigger auto-restart.
        // exitSignal 是可选的补充字段（现有消费方忽略即可）：Node 在「被信号杀死」时
        // exitCode 为 null，只看 code 会把 SIGSEGV 当成正常退出；释放流程靠它分流
        // 「我们发的 SIGTERM/SIGKILL」与「释放窗口内的真崩溃」。
        notifyHandlers({
          type: "process_exit",
          memberName: name,
          exitCode: code,
          exitSignal: signal ?? null,
          wasRunning,
        });
      });

      child.on("error", () => {
        const wasRunning = status === "running";
        status = "error";
        pid = null;
        if (!readyResolved) {
          readyResolved = true;
          rejectReady(new Error(`Failed to start member "${name}"`));
        }
        notifyHandlers({
          type: "process_error",
          memberName: name,
          wasRunning,
        });
      });

      // Wait for RPC process to be ready (first JSON line on stdout)
      await readyPromise;
      // Mark after a successful start so later restarts resume the session.
      startedOnce = true;
      } finally {
        startingInProgress = false;
      }
    },

    async stop(): Promise<StopOutcome> {
      // If start is in progress, wait for it to complete before stopping
      if (startingInProgress) {
        console.warn(
          `[top-notch-team] stop() called while "${name}" is starting, waiting...`
        );
        while (startingInProgress) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }

      // 只认子进程自身的退出事实（exitCode/signalCode）。不能看 `status`：前一次
      // stop 已把它写成 stopped，但进程可能仍未退出（SIGKILL 后在 D 状态或正在
      // 收尾）——那种情况下必须允许再次发信号，否则该进程再也无法被任何停止路径
      // 回收。也不能看 `child.killed`：Node 在 SIGTERM 发送成功后就把它置 true
      // （实测），据此判断会让 SIGKILL 升级变成死代码。
      const proc = child;
      const procMayBeAlive =
        proc !== null &&
        (proc.exitCode ?? null) === null &&
        (proc.signalCode ?? null) === null;
      if (!procMayBeAlive) {
        status = "stopped";
        // 没有活进程可等：对调用方而言「进程已经不在了」是真的。
        // 若已知退出信息（两次 stop 之间进程自己退了）就一并带上，供释放流程分流。
        return {
          exited: true,
          exitCode: proc?.exitCode ?? null,
          exitSignal: proc?.signalCode ?? null,
          escalated: false,
        };
      }

      // Mark as stopped BEFORE sending the signal, so the exit handler
      // sees wasRunning=false and correctly distinguishes intentional
      // stop from a crash.
      status = "stopped";

      // Capture this stop's exit details (code/signal) while waiting.
      let exitInfo: { code: number | null; signal: string | null } | null = null;
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const onExit = (code: number | null, signal: string | null) => {
        exitInfo = { code, signal: signal ?? null };
        resolveExit();
      };
      // 1. Register exit listener BEFORE sending the signal
      proc.once("exit", onExit);

      // 2. Then send SIGTERM
      killProc(proc, "SIGTERM");

      // 3. Race: wait for graceful exit or timeout → SIGKILL
      let escalated = false;
      let escalateTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          escalateTimer = setTimeout(() => {
            // 不重复升级（自带标志），且只在进程仍未退出时发 SIGKILL。
            if (!exitInfo && (proc.exitCode ?? null) === null && (proc.signalCode ?? null) === null) {
              killProc(proc, "SIGKILL");
              escalated = true;
            }
            resolve();
          }, 3000);
        }),
      ]);
      if (escalateTimer) clearTimeout(escalateTimer);

      // 4. SIGKILL 后仍可能没有立刻退出：再等 2 秒确认退出事件。
      //    绝不能像旧实现那样「超时后无条件清空 pid」当作已退出——此时进程
      //    可能仍在退出，据此启动新进程会出现两个写者追加同一会话文件。
      if (!exitInfo) {
        let graceTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, 2000);
          }),
        ]);
        if (graceTimer) clearTimeout(graceTimer);
      }

      // 只摘掉本次注册的监听器（exited:false 也不留残留监听器）。
      proc.off("exit", onExit);

      if (!exitInfo) {
        // 未观察到退出事件：保留 pid/child（调用方据此放弃标记休眠）。
        return { exited: false, exitCode: null, exitSignal: null, escalated };
      }

      const observed = exitInfo as { code: number | null; signal: string | null };
      pid = null;
      child = null;
      return {
        exited: true,
        exitCode: observed.code,
        exitSignal: observed.signal,
        escalated,
      };
    },
  };

  return handle;
}
