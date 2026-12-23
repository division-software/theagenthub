import { closeSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Hooks, the launcher and commands write the config folder's files at the same time; these keep a file whole. */

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Replaces a file in one step, so a reader finds the old content or the new, never part of it. */
export function writeFileAtomic(path: string, data: string, mode?: number): void {
  // A symlink (dotfiles kept in a repo) stays one: what it points to is replaced.
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    /* a new file */
  }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: mode ?? existingMode(target) });
    for (let i = 0; ; i++) {
      try {
        renameSync(tmp, target);
        return;
      } catch (err) {
        // Windows refuses while another process has the file open.
        const code = (err as NodeJS.ErrnoException).code;
        if (i >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || process.platform !== "win32") throw err;
        pause(25);
      }
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function existingMode(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return 0o666;
  }
}

/**
 * Runs `fn` while holding a lock file, for a read, a change and a write that belong together. The work takes a
 * moment, so it waits for its turn; after 3 seconds it goes ahead anyway, since losing the write would be worse.
 */
export function withFileLock<T>(lock: string, fn: () => T): T {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      held = true;
    } catch (err) {
      // Held by another process (Windows says EPERM while a lock is being removed). Anything else won't change by waiting.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && !(code === "EPERM" && process.platform === "win32")) break;
      try {
        // Left by a process that was killed.
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {
        /* released just now */
      }
      pause(10);
    }
  }
  try {
    return fn();
  } finally {
    if (held) rmSync(lock, { force: true });
  }
}
