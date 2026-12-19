import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

/**
 * 原子写共享实现（阶段 3）：覆盖 team/store、sync/config、sync/apply 三处同构实现。
 *
 * 保留各处差异：mode（config 用 0600；带 mode 时先清理同 pid 残留临时文件，
 * 保证新建文件权限生效）、临时文件命名、失败清理方式（unlink / rm-force）。
 *
 * 明确不合并：
 *  - session/manifest.ts：无 fsync，rename 失败回退直接覆盖（失败语义不同）；
 *  - settings/session-settings.ts：固定 `.tmp`、无 fsync、失败返回 false + warn（fail-open）；
 *  - settings/settings.ts 的 saveSettings：直接 writeFileSync（已知可靠性缺口，另立项）。
 */

export interface WriteFileAtomicOptions {
  /** 新建临时文件的权限（如 0o600）；提供时先清理同路径残留临时文件以保证 mode 生效。 */
  mode?: number;
  /** 临时文件命名（默认 `${target}.tmp-${pid}`）。 */
  tmpName?: (target: string, pid: number) => string;
  /** 写入后尽力 fsync（默认 true；失败不影响写入语义）。 */
  fsync?: boolean;
  /** 失败时临时文件清理方式（默认 "unlink"；config 用 "rm-force"）。 */
  cleanup?: "unlink" | "rm-force";
}

/** 尽力而为地把文件数据刷到磁盘（fsync 失败不改变写入语义，只影响掉电持久性）。 */
export function syncFileBestEffort(path: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    /* best-effort */
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort */
      }
    }
  }
}

/**
 * 同目录临时文件 + fsync（可选）+ 原子 rename（POSIX 语义）。
 * 任一步失败都会清理临时文件并原样上抛，旧文件保持不变。
 */
export function writeFileAtomic(
  filePath: string,
  content: string | Buffer,
  options: WriteFileAtomicOptions = {}
): void {
  const tmpPath = (options.tmpName ?? ((target, pid) => `${target}.tmp-${pid}`))(
    filePath,
    process.pid
  );
  const doFsync = options.fsync ?? true;
  const cleanup = options.cleanup ?? "unlink";
  try {
    if (options.mode !== undefined) {
      // mode 仅对新建文件生效：先清掉可能残留的同 pid 临时文件（config 0600 语义）。
      rmSync(tmpPath, { force: true });
    }
    writeFileSync(tmpPath, content, options.mode !== undefined ? { mode: options.mode } : undefined);
    if (doFsync) syncFileBestEffort(tmpPath);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (cleanup === "rm-force") rmSync(tmpPath, { force: true });
      else unlinkSync(tmpPath);
    } catch {
      /* 临时文件可能尚未创建；保留原始错误 */
    }
    throw err;
  }
}
